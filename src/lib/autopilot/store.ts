// ── AutoTube Autopilot — shared job store & stage helpers ─────────────────────
//
// Extracted from src/app/api/autopilot/route.ts so that the new Flow-handoff
// endpoints (POST /api/autopilot/flow-upload, POST /api/autopilot/flow-finish)
// share the SAME in-memory job Map as the orchestrator. Google Flow has no
// public API, so the pipeline PAUSES at the image stage ('awaiting_images'):
// prompts are ready, the user generates images in Flow, uploads them, then
// video assembly resumes via runVideoStage().

import { NextRequest, NextResponse } from 'next/server'
import { POST as videoPOST, GET as videoGET } from '@/app/api/video/route'
import { bridgeControl } from '@/lib/flow-bridge'
import { finalizeScheduledPublish } from './publish-finalize'
import {
  STAGE_LABELS,
  type AutopilotJob,
  type AutopilotSettings,
  type AutopilotStage,
  type AutopilotStageKey,
  type OfficeAgentKey,
  type OfficeEvent
} from '@/lib/autopilot/types'

// ── Job store ────────────────────────────────────────────────────────────────

/**
 * Server-side resume context stored on a job when it pauses at the Flow
 * handoff. NEVER sent to the client (audioBase64 is large) — only used by
 * runVideoStage when the user finishes uploading.
 */
export interface FlowResumeContext {
  /** Full voiceover audio as base64 (for /api/video audioBase64). */
  audioBase64: string
  mimeType: string
  audioDuration: number
  /** Rewritten narration script (captions + variable pacing). */
  script: string
  /** WORD-SYNCED TRIPLE-LOCK (2026-09): the voiceover's OWN chunk timings
   *  (text + exact startMs/endMs + exact per-word timings) — forwarded to
   *  /api/video so clip durations + karaoke captions lock to the real audio
   *  instead of a character-count approximation. */
  chunks?: { text: string; startMs: number; endMs: number; words?: { text: string; startMs: number; endMs: number }[] }[]
  /** The Flow-mode image job id. */
  imageJobId: string
}

export interface AutopilotJobInternal extends AutopilotJob {
  resume?: FlowResumeContext
}

// Shared job store — cached on globalThis so Next dev HMR re-evaluation (new
// module instances after edits) keeps ONE live Map instead of forking state
// between route modules. In production there is a single instance anyway.
const gJobs = globalThis as unknown as { __autopilotJobs?: Map<string, AutopilotJobInternal> }
export const autopilotJobs: Map<string, AutopilotJobInternal> = (gJobs.__autopilotJobs ??=
  new Map<string, AutopilotJobInternal>())

/** Completed/failed runs are kept 4 hours; awaiting-Flow runs get 12 hours
 *  (the manual Flow round-trip can take 30-60+ minutes for big batches). */
const JOB_TTL_MS = 4 * 60 * 60 * 1000
const AWAITING_TTL_MS = 12 * 60 * 60 * 1000

export function getAutopilotJob(id: string): AutopilotJobInternal | undefined {
  return autopilotJobs.get(id)
}

export function cleanupExpiredAutopilotJobs(): void {
  const now = Date.now()
  for (const [id, job] of autopilotJobs) {
    const ttl = job.status === 'awaiting_images' ? AWAITING_TTL_MS : JOB_TTL_MS
    if (job.status !== 'running' && now - (job.doneAt ?? job.createdAt) > ttl) {
      autopilotJobs.delete(id)
    }
  }
}

// ── Stage bookkeeping ────────────────────────────────────────────────────────

export function makeStages(): AutopilotStage[] {
  return (Object.keys(STAGE_LABELS) as AutopilotStageKey[]).map((key) => ({
    key,
    label: STAGE_LABELS[key],
    status: 'pending' as const,
    detail: null,
    progress: null
  }))
}

// ── The Agent Office feed ────────────────────────────────────────────────────
//
// One honest, append-only server-side log of what every desk started /
// finished / handed over / failed. Ring-buffered (last MAX_OFFICE_EVENTS)
// so a 250-image run can never bloat the snapshot. The event id counter
// lives on globalThis so hot-reload never resets ordering mid-run.

const MAX_OFFICE_EVENTS = 60
const gOffice = globalThis as unknown as { __officeEventSeq?: number }

/** "Clocking in" lines — what each desk says when work begins (flow mode). */
const OFFICE_START_FLOW: Record<AutopilotStageKey, string> = {
  rewrite: 'Clocking in — polishing your script into YouTube shape',
  voiceover: 'In the voice booth — recording the narration chunk by chunk',
  prompts: 'Writing the visual prompt for every scene of the script',
  images: 'Running the image farm — scenes generate in parallel',
  video: 'At the editing desk — assembling the final cut'
}

/** Search-mode voice (real photos instead of AI generation). */
const OFFICE_START_SEARCH: Record<AutopilotStageKey, string> = {
  ...OFFICE_START_FLOW,
  prompts: 'Scouting the keywords that will find real photos',
  images: 'Photo scouts dispatched — fetching real photos in parallel'
}

/** Handoff lines — logged on the RECEIVING desk when work moves down the
 *  chain ("polished script → the voice booth"). */
const OFFICE_HANDOFF_FLOW: Record<AutopilotStageKey, string> = {
  rewrite: 'Job handed to the script desk',
  voiceover: 'Polished script handed to the voice booth',
  prompts: 'Narration handed to the art director',
  images: 'Visual plan handed to the image farm',
  video: 'Images + narration handed to the editing suite'
}

const OFFICE_HANDOFF_SEARCH: Record<AutopilotStageKey, string> = {
  ...OFFICE_HANDOFF_FLOW,
  prompts: 'Narration handed to the photo scouts',
  images: 'Keywords handed to the photo scouts'
}

export function logOfficeEvent(
  job: AutopilotJob,
  agent: OfficeAgentKey,
  kind: OfficeEvent['kind'],
  text: string
): void {
  const seq = (gOffice.__officeEventSeq ??= 0) + 1
  gOffice.__officeEventSeq = seq
  const events = (job.office ??= [])
  events.push({ id: seq, t: Date.now(), agent, kind, text })
  if (events.length > MAX_OFFICE_EVENTS) events.splice(0, events.length - MAX_OFFICE_EVENTS)
}

export function findStage(job: AutopilotJob, key: AutopilotStageKey): AutopilotStage {
  return job.stages.find((s) => s.key === key)!
}

export function beginStage(job: AutopilotJob, key: AutopilotStageKey, detail: string): void {
  const s = findStage(job, key)
  s.status = 'active'
  s.detail = detail
  s.progress = null
  s.startedAt = Date.now()
  // ── Agent Office: the desk starts working, and if the previous desk in
  // the chain just finished, this moment IS the visible handoff.
  const search = job.settings.imageSource === 'search'
  logOfficeEvent(job, key, 'start', (search ? OFFICE_START_SEARCH : OFFICE_START_FLOW)[key])
  const chain: AutopilotStageKey[] = ['rewrite', 'voiceover', 'prompts', 'images', 'video']
  const prevKey = chain[chain.indexOf(key) - 1]
  if (prevKey) {
    const prev = job.stages.find((st) => st.key === prevKey)
    if (prev && prev.status === 'done') {
      logOfficeEvent(
        job,
        key,
        'handoff',
        (search ? OFFICE_HANDOFF_SEARCH : OFFICE_HANDOFF_FLOW)[key] ?? 'Work handed down the line'
      )
    }
  }
}

export function updateStage(
  job: AutopilotJob,
  key: AutopilotStageKey,
  detail: string,
  progress?: number | null
): void {
  const s = findStage(job, key)
  if (s.status === 'active') {
    s.detail = detail
    if (progress !== undefined) s.progress = progress
  }
}

export function finishStage(job: AutopilotJob, key: AutopilotStageKey, detail: string): void {
  const s = findStage(job, key)
  s.status = 'done'
  s.detail = detail
  s.progress = 100
  s.doneAt = Date.now()
  // ── Agent Office: the desk wraps up (the detail line is already the
  // perfect human summary — "Script polished — 812 words → 779").
  logOfficeEvent(job, key, 'done', detail)
}

export function failJob(job: AutopilotJobInternal, key: AutopilotStageKey, message: string): void {
  const s = findStage(job, key)
  s.status = 'error'
  s.detail = message
  s.doneAt = Date.now()
  job.status = 'failed'
  job.failedStage = key
  job.error = message
  job.doneAt = Date.now()
  logOfficeEvent(job, key, 'error', message)
  console.error(`[autopilot ${job.id}] FAILED at "${key}": ${message}`)
}

// ── Internal route-call helpers (same-process, no HTTP self-calls) ───────────

export const INTERNAL_BASE = 'http://autopilot.internal'

export function jsonGET(url: string): NextRequest {
  return new NextRequest(new URL(url), { method: 'GET' })
}

export function jsonPOST(url: string, body: unknown): NextRequest {
  return new NextRequest(new URL(url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
}

export async function callRoute(
  handler: (req: NextRequest) => Promise<NextResponse>,
  req: NextRequest
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const res = await handler(req)
  let json: Record<string, unknown>
  try {
    json = (await res.json()) as Record<string, unknown>
  } catch {
    json = {}
  }
  return { ok: res.ok, status: res.status, json }
}

// ── Formatting helpers ───────────────────────────────────────────────────────

export function formatDur(totalSeconds?: number): string {
  if (!totalSeconds || !Number.isFinite(totalSeconds)) return '—'
  const secs = Math.max(0, Math.round(totalSeconds))
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`
}

export function formatEta(seconds: number): string {
  if (seconds >= 90) return `${Math.round(seconds / 60)} min`
  return `${Math.round(seconds)}s`
}

// ── Stage 5 — video assembly (resumed after the Flow handoff) ────────────────

const POLL = { video: 2000 }
const DEADLINE = { video: 2 * 60 * 60 * 1000 } // matches the video route's own 2h TTL

/**
 * Run stage 5 (video assembly) to completion on the CURRENT job, using the
 * resume context stored when the pipeline paused at the Flow handoff. Called
 * by POST /api/autopilot/flow-finish once the user has uploaded ≥ 1 image.
 */
export async function runVideoStage(job: AutopilotJobInternal): Promise<void> {
  const resume = job.resume
  if (!resume) {
    failJob(job, 'video', 'Internal error: resume context missing for the video stage.')
    return
  }
  try {
    beginStage(job, 'video', 'Preparing clips, captions and music…')
    // FREE THE RAM first: video assembly (ffmpeg + sharp) needs headroom and
    // the bridge's background Chromium holds hundreds of MB. Live-observed:
    // a 21-image 1080p assembly OOM-killed the whole dev server while the
    // Chromium sat idle. Closing it is invisible — the persistent profile
    // keeps the login and it relaunches on demand.
    void bridgeControl('close-browser').catch(() => {})
    const videoStart = await callRoute(
      videoPOST,
      jsonPOST(`${INTERNAL_BASE}/api/video`, {
        imageJobId: resume.imageJobId,
        imageCount: job.artifacts.imageCount ?? 0,
        audioBase64: resume.audioBase64,
        audioDuration: resume.audioDuration,
        mimeType: resume.mimeType,
        script: resume.script,
        chunks: resume.chunks,
        captionsEnabled: job.settings.captions,
        transitionsEnabled: job.settings.transitions,
        titleCardEnabled: job.settings.titleCard,
        textHighlightsEnabled: job.settings.highlights,
        outroEnabled: job.settings.outro,
        musicSource: job.settings.music === 'none' ? 'none' : 'library',
        musicTrack: job.settings.music === 'none' ? undefined : job.settings.music,
        resolution: job.settings.resolution
      })
    )
    const videoStartData = videoStart.json as { jobId?: string } | undefined
    if (!videoStart.ok || !videoStartData?.jobId) {
      throw new Error(
        (videoStart.json.error as string) ||
          `The video service refused the request (status ${videoStart.status}).`
      )
    }
    job.live.video.jobId = videoStartData.jobId

    const videoDone = await new Promise<{
      videoDuration?: number
      fileSize?: number
      videoWidth?: number
      videoHeight?: number
      titleCardText?: string
      outroCtaText?: string
      kenBurnsApplied?: boolean
      musicLabel?: string
      captionsApplied?: boolean
      wordSyncApplied?: boolean
      variablePacingApplied?: boolean
      transitionsApplied?: boolean
      titleCardApplied?: boolean
      textHighlightsApplied?: boolean
      textHighlightsCount?: number
      outroApplied?: boolean
      resolution?: string
    }>((resolve, reject) => {
      const deadline = Date.now() + DEADLINE.video
      const tick = async (): Promise<void> => {
        if (Date.now() > deadline) {
          reject(new Error('The video assembly stage timed out.'))
          return
        }
        const poll = await callRoute(
          videoGET,
          jsonGET(`${INTERNAL_BASE}/api/video?jobId=${encodeURIComponent(videoStartData!.jobId!)}`)
        )
        const data = poll.json as
          | {
              status: 'processing' | 'done' | 'error'
              stage: string
              progress: number
              etaSeconds?: number
              error?: string
              videoDuration?: number
              fileSize?: number
              videoWidth?: number
              videoHeight?: number
              titleCardText?: string
              outroCtaText?: string
              kenBurnsApplied?: boolean
              musicLabel?: string
              captionsApplied?: boolean
              wordSyncApplied?: boolean
              variablePacingApplied?: boolean
              transitionsApplied?: boolean
              titleCardApplied?: boolean
              textHighlightsApplied?: boolean
              textHighlightsCount?: number
              outroApplied?: boolean
              resolution?: string
            }
          | undefined

        if (!poll.ok || !data) {
          reject(new Error((poll.json.error as string) || 'Lost track of the video job.'))
          return
        }

        job.live.video.status = data.status
        job.live.video.stage = data.stage
        job.live.video.progress = data.progress
        job.live.video.etaSeconds = data.etaSeconds
        job.live.video.videoDuration = data.videoDuration
        job.live.video.fileSize = data.fileSize
        job.live.video.videoWidth = data.videoWidth
        job.live.video.videoHeight = data.videoHeight
        job.live.video.titleCardText = data.titleCardText
        job.live.video.outroCtaText = data.outroCtaText

        if (data.status === 'error') {
          job.live.video.error = data.error ?? 'Video assembly failed.'
          reject(new Error(job.live.video.error))
          return
        }

        if (data.status === 'processing') {
          const eta =
            typeof data.etaSeconds === 'number' && data.etaSeconds > 0
              ? ` · ~${formatEta(data.etaSeconds)} left`
              : ''
          updateStage(job, 'video', `${data.stage} — ${data.progress}%${eta}`, data.progress)
          setTimeout(tick, POLL.video)
        } else {
          resolve(data)
        }
      }
      void tick()
    })

    // ═══ COMPLETED ═══
    const features: string[] = []
    if (videoDone.kenBurnsApplied) features.push('Ken Burns motion')
    if (videoDone.wordSyncApplied) features.push('Word-synced karaoke captions')
    else if (videoDone.captionsApplied) features.push('Burn-in captions')
    if (videoDone.variablePacingApplied) features.push('Variable pacing')
    if (videoDone.transitionsApplied) features.push('Smart transitions')
    if (videoDone.titleCardApplied) features.push('Title card')
    if (videoDone.textHighlightsApplied) {
      features.push(`Text highlights ×${videoDone.textHighlightsCount ?? '?'}`)
    }
    if (videoDone.outroApplied) features.push('Outro card')
    if (videoDone.musicLabel) features.push(`${videoDone.musicLabel} music`)

    job.artifacts.video = {
      jobId: videoStartData.jobId,
      fileUrl: `/api/video/file?jobId=${encodeURIComponent(videoStartData.jobId)}`,
      downloadUrl: `/api/video/download?jobId=${encodeURIComponent(videoStartData.jobId)}`,
      videoDuration: videoDone.videoDuration,
      fileSize: videoDone.fileSize,
      videoWidth: videoDone.videoWidth,
      videoHeight: videoDone.videoHeight,
      titleCardText: videoDone.titleCardText,
      outroCtaText: videoDone.outroCtaText,
      featuresApplied: features
    }
    finishStage(
      job,
      'video',
      `Finished video ready — ${formatDur(videoDone.videoDuration ?? resume.audioDuration)}${videoDone.videoWidth ? ` · ${videoDone.videoWidth}×${videoDone.videoHeight}` : ''}${videoDone.fileSize ? ` · ${(videoDone.fileSize / 1024 / 1024).toFixed(1)} MB` : ''}.`
    )
    job.status = 'completed'
    job.doneAt = Date.now()
    logOfficeEvent(
      job,
      'system',
      'info',
      job.publishPlan
        ? 'Final cut delivered — the publisher takes it from here'
        : 'Job delivered — the video is ready to download'
    )

    // Pre-set publish plan → finalize NOW, fully server-side (SEO pack +
    // viral thumbnail + persistent file copy + the ScheduledUpload row).
    // The user may already be gone — nothing below needs a browser. Capture
    // the script BEFORE the resume context is freed below.
    if (job.publishPlan) {
      const script = resume.script
      const videoJobId = videoStartData.jobId
      const duration = videoDone.videoDuration
      void finalizeScheduledPublish(job, videoJobId, script, duration)
    }

    job.resume = undefined // free the audio buffer
    console.log(
      `[autopilot ${job.id}] COMPLETED (Flow handoff) — ${job.artifacts.imageCount ?? '?'} images, video job ${videoStartData.jobId}`
    )
  } catch (err) {
    failJob(job, 'video', err instanceof Error ? err.message : String(err))
  }
}
