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
import { finalizeScheduledPublish, ensureCompletionPackage } from './publish-finalize'
import { persistRunNow, persistRunSoon } from './persist'
import { estimateQuotaResetAt, getGroqTerminal, getZaiQuotaState } from '@/lib/llm-wrapper'
import {
  STAGE_LABELS,
  type AutopilotArtifacts,
  type AutopilotJob,
  type AutopilotSettings,
  type AutopilotStage,
  type AutopilotStageKey,
  type OfficeAgentKey,
  type OfficeEvent
} from '@/lib/autopilot/types'
// Internal route-call helpers live in the leaf module (internal.ts) — worker
// routes import them from there to avoid an import cycle with this module.
import {
  INTERNAL_BASE,
  OWNER_HEADER,
  resolveCallerUserId,
  jsonGET,
  jsonPOST,
  callRoute
} from './internal'
export {
  INTERNAL_BASE,
  OWNER_HEADER,
  resolveCallerUserId,
  jsonGET,
  jsonPOST,
  callRoute
}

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
  /** Owning account — every read of this run checks the session against it. */
  userId: string
  resume?: FlowResumeContext
  /** The ORIGINAL pasted script (the run's input). Kept server-side only —
   *  never sent to the client, always persisted to the AutopilotRun row so
   *  the recovery scheduler can re-drive the run after a server restart. */
  transcript?: string
  /** AUDIT fix (D6): times the recovery scheduler has re-driven this run
   *  from scratch (persisted). Capped at 3 — beyond that the run fails
   *  honestly instead of looping full remakes forever. */
  redriveCount?: number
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

/**
 * Restart-safe monotonic office-event id.
 *
 * The counter lives on globalThis (hot-reload safe), but a FULL dev-server
 * restart resets it to zero while run rows keep their old events (ids 1..60).
 * A fresh counter then re-issued id 1, 2, … and collided with the revived
 * events → React "two children with the same key" crash (live-observed
 * 2026-09-09, agent-office.tsx feed). Flooring the id at Date.now() makes
 * every new id strictly greater than anything a previous process wrote
 * (clock is monotonic across restarts; two pushes in the same millisecond
 * still stay unique via the +1).
 */
export function nextOfficeEventId(): number {
  const seq = Math.max(Date.now(), (gOffice.__officeEventSeq ?? 0) + 1)
  gOffice.__officeEventSeq = seq
  return seq
}

export function logOfficeEvent(
  job: AutopilotJob | AutopilotJobInternal,
  agent: OfficeAgentKey,
  kind: OfficeEvent['kind'],
  text: string
): void {
  const events = (job.office ??= [])
  events.push({ id: nextOfficeEventId(), t: Date.now(), agent, kind, text })
  if (events.length > MAX_OFFICE_EVENTS) events.splice(0, events.length - MAX_OFFICE_EVENTS)
}

export function findStage(job: AutopilotJob | AutopilotJobInternal, key: AutopilotStageKey): AutopilotStage {
  return job.stages.find((s) => s.key === key)!
}

export function beginStage(job: AutopilotJobInternal, key: AutopilotStageKey, detail: string): void {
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
  persistRunSoon(job)
}

export function updateStage(
  job: AutopilotJobInternal,
  key: AutopilotStageKey,
  detail: string,
  progress?: number | null
): void {
  const s = findStage(job, key)
  if (s.status === 'active') {
    s.detail = detail
    if (progress !== undefined) s.progress = progress
  }
  persistRunSoon(job)
}

export function finishStage(job: AutopilotJobInternal, key: AutopilotStageKey, detail: string): void {
  const s = findStage(job, key)
  s.status = 'done'
  s.detail = detail
  s.progress = 100
  s.doneAt = Date.now()
  // ── Agent Office: the desk wraps up (the detail line is already the
  // perfect human summary — "Script polished — 812 words → 779").
  logOfficeEvent(job, key, 'done', detail)
  persistRunSoon(job)
}

export function failJob(job: AutopilotJobInternal, key: AutopilotStageKey, message: string): void {
  // RULE 5: a cancelled (deleted) run stays cancelled — a late failure from
  // a detached pipeline loop (e.g. the killed video job's poller rejecting)
  // must NOT flip it back to 'failed' and re-persist the deleted row.
  if (job.status === 'cancelled') {
    console.log(`[autopilot ${job.id}] late failure at "${key}" ignored — run was cancelled (deleted).`)
    return
  }
  const s = findStage(job, key)
  s.status = 'error'
  s.detail = message
  s.doneAt = Date.now()
  job.status = 'failed'
  job.failedStage = key
  job.error = message
  job.doneAt = Date.now()
  job.resumeAt = undefined
  logOfficeEvent(job, key, 'error', message)
  console.error(`[autopilot ${job.id}] FAILED at "${key}": ${message}`)
  void persistRunNow(job)
}

// ── Overnight patience — the daily-quota wait ─────────────────────────────
//
// THE OVERNIGHT PROMISE, PART 2: a run must never DIE because the shared
// daily AI quota (300/day) ran out at 21:00. It SLEEPS: status becomes
// 'waiting_quota', resumeAt holds the wake-up time (the server's reset
// header when present, else next UTC midnight), and the recovery scheduler
// re-drives the run automatically. The user can genuinely close the laptop.

/** Honest cap on quota-sleep cycles — a daily quota resets daily, so 40
 *  cycles (≈ minutes-hours apart) is far beyond any real-world wait. */
const MAX_QUOTA_WAITS = 40

/** Does a stage failure look like an exhausted AI capacity problem — the
 *  Z.ai daily quota (message OR shared state), or a Groq auth terminal
 *  verdict observed within the last 10 minutes)?
 *
 *  The shared-state shortcuts only apply when the message itself implicates
 *  an AI call — otherwise a NON-quota bug (e.g. a timeline validation
 *  failure) that happens to occur inside a hot-quota window gets mistaken
 *  for a capacity problem and sleeps until the reset instead of surfacing
 *  (2026-09-23 incident: "Media timeline validation failed" was misrouted
 *  to an overnight quota wait because the fail-soft title-card LLM calls
 *  had marked the Z.ai quota state minutes earlier). */
export function isQuotaFailure(message: string): boolean {
  if (
    /quota|insufficient balance|account balance is used up|Groq rejected the API key/i.test(
      message
    )
  ) {
    return true
  }
  const implicatesAiCall =
    /\b(llm|groq|z\.ai|gpt|model|provider|api key|tokens?)\b|title.?card|highlight|outro|seo|thumbnail|rewrite|caption|voiceover|image prompt/i.test(
      message
    )
  if (!implicatesAiCall) return false
  const grq = getGroqTerminal()
  if (grq && Date.now() - grq.at < 10 * 60_000) return true
  const st = getZaiQuotaState()
  return !!st && Date.now() - st.exhaustedAt < 10 * 60_000
}

/** The human "when" for the wait (shown in the stage detail + office). */
function formatWhen(epoch: number): string {
  return new Date(epoch).toLocaleString('en-US', {
    hour: 'numeric',
    minute: '2-digit'
  })
}

/** Put a run into the overnight quota wait instead of failing it. */
export function enterQuotaWait(job: AutopilotJobInternal, stageKey: AutopilotStageKey, message: string): void {
  const waits = (job.quotaWaits ?? 0) + 1
  if (waits > MAX_QUOTA_WAITS) {
    // Something is off with the quota-reset estimate (40+ cycles) — fail
    // honestly rather than loop forever.
    failJob(job, stageKey, 'The AI quota never recovered after many automatic retries — please start the run again.')
    return
  }
  // Groq key problems (401/403 auth terminal) can be fixed by the user in
  // minutes — re-check every 30 minutes instead of waiting for the daily
  // reset. The bundled Z.ai daily quota only resets at the quota window.
  const isEngineFix =
    /Groq rejected the API key|Groq refused this key|Groq HTTP 40[13]/i.test(message)
  const resumeAt = Math.max(
    isEngineFix ? Date.now() + 30 * 60_000 : estimateQuotaResetAt(),
    Date.now() + 5 * 60_000
  )
  job.status = 'waiting_quota'
  job.resumeAt = resumeAt
  job.quotaWaits = waits
  job.error = undefined
  job.failedStage = undefined
  job.doneAt = undefined

  const s = findStage(job, stageKey)
  s.status = 'active'
  s.detail = isEngineFix
    ? `The Groq engine key was rejected — the studio re-checks at ${formatWhen(resumeAt)} (server time). Fix the key on the Dashboard → AI Engine card (console.groq.com/keys) and the run picks it up by itself; you can close the laptop.`
    : `AI quota used up for today — auto-resume at ${formatWhen(resumeAt)} (server time). The run continues by itself; you can close the laptop.`
  s.progress = null

  logOfficeEvent(
    job,
    'system',
    'info',
    isEngineFix
      ? `The private AI engine's key was rejected (${message.slice(0, 90)}) — the studio re-checks every 30 minutes and continues automatically once a valid Groq key is connected. The video will still be made and published.`
      : `AI capacity for today is used up (${message.slice(0, 90)}) — the studio sleeps until ${formatWhen(resumeAt)} and then re-runs everything automatically. The video will still be made and published.`
  )
  console.log(
    `[autopilot ${job.id}] QUOTA WAIT (${waits}/${MAX_QUOTA_WAITS}) at "${stageKey}" — sleeping until ${new Date(resumeAt).toISOString()}; the recovery scheduler re-drives it.`
  )
  void persistRunNow(job)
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
 * Re-synthesize the voiceover for a LEGACY run whose resume context was lost
 * to a server restart (runs paused before the resume sidecar existed). TTS
 * only — the script is on the job, the images stay on disk, nothing else is
 * remade and no office history is duplicated. Returns the rebuilt resume
 * context, or null when the voiceover could not be made.
 */
async function synthesizeVoiceoverForResume(job: AutopilotJobInternal): Promise<FlowResumeContext | null> {
  const imageJobId = job.live.images.jobId
  if (!imageJobId) return null
  const script = (job.artifacts.rewrittenScript || job.transcript || '').trim()
  if (script.length < 40) return null
  try {
    const { POST: voiceoverPOST, GET: voiceoverGET } = await import('@/app/api/voiceover/route')
    const start = await callRoute(
      voiceoverPOST,
      jsonPOST(
        `${INTERNAL_BASE}/api/voiceover`,
        { text: script, voice: job.settings.voice, speed: job.settings.speed },
        job.userId
      )
    )
    const startData = start.json.data as { jobId?: string } | undefined
    if (!start.ok || !start.json.success || !startData?.jobId) return null
    job.live.voiceover.status = 'processing'
    job.live.voiceover.totalChunks = 0
    const deadline = Date.now() + 30 * 60_000
    for (;;) {
      if (Date.now() > deadline) return null
      await new Promise((r) => setTimeout(r, 2000))
      const poll = await callRoute(
        voiceoverGET,
        jsonGET(`${INTERNAL_BASE}/api/voiceover?jobId=${encodeURIComponent(startData.jobId)}`, job.userId)
      )
      const data = poll.json.data as
        | { status: 'processing'; completedChunks: number; totalChunks: number }
        | {
            status: 'done'
            audioBase64: string
            mimeType: string
            durationSeconds: number
            chunks: { text: string; startMs: number; endMs: number; words?: { text: string; startMs: number; endMs: number }[] }[]
          }
        | undefined
      if (!poll.json.success || !data) return null
      if (data.status === 'processing') {
        job.live.voiceover.completedChunks = data.completedChunks
        job.live.voiceover.totalChunks = data.totalChunks
        persistRunSoon(job)
        continue
      }
      const ctx: FlowResumeContext = {
        audioBase64: data.audioBase64,
        mimeType: data.mimeType,
        audioDuration: data.durationSeconds,
        script,
        chunks: data.chunks,
        imageJobId
      }
      // Keep it on disk too — a later restart must not re-record it again.
      try {
        const { saveResumeSidecar } = await import('./persist')
        void saveResumeSidecar(job.id, ctx)
      } catch {
        /* best-effort */
      }
      logOfficeEvent(
        job,
        'voiceover',
        'info',
        `Leo re-recorded the narration after the restart (${data.chunks.length} segments, images kept — nothing else was remade).`
      )
      job.live.voiceover.status = 'done'
      job.live.voiceover.completedChunks = data.chunks.length
      job.live.voiceover.totalChunks = data.chunks.length
      persistRunSoon(job)
      return ctx
    }
  } catch {
    return null
  }
}

/**
 * Run stage 5 (video assembly) to completion on the CURRENT job, using the
 * resume context stored when the pipeline paused at the Flow handoff. Called
 * by POST /api/autopilot/flow-finish once the user has uploaded ≥ 1 image.
 */
export async function runVideoStage(job: AutopilotJobInternal): Promise<void> {
  // ── RESTART-SAFE RESUME CONTEXT ──────────────────────────────────────────
  // 1. live in memory (normal path)
  // 2. the resume sidecar on disk (run paused, then the server restarted —
  //    written at the awaiting_images pause, see persist.ts)
  // 3. LEGACY runs (paused before the sidecar existed): re-synthesize the
  //    voiceover ONCE from the saved script. TTS only — no full studio
  //    remake, no duplicated office history, no orphaned images (the old
  //    answer to a missing resume was a whole-pipeline re-drive).
  let resume: FlowResumeContext | null | undefined = job.resume
  if (!resume) {
    try {
      const { loadResumeSidecar } = await import('./persist')
      resume = await loadResumeSidecar(job.id)
      if (resume) job.resume = resume
    } catch {
      /* fall through to re-synthesis */
    }
  }
  if (!resume) {
    updateStage(job, 'video', 'Re-recording the narration after the restart (the images are kept)…')
    resume = await synthesizeVoiceoverForResume(job)
  }
  if (!resume) {
    failJob(
      job,
      'video',
      'The narration audio was lost in a server restart and could not be re-recorded. Start the run again from the Create page — your script is saved in this run.'
    )
    return
  }
  job.resume = resume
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
      jsonPOST(
        `${INTERNAL_BASE}/api/video`,
        {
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
          resolution: job.settings.resolution,
          // V2 DOCUMENTARY ENGINE — the run's persistent primary subject
          // (mirrored by the image pipeline) anchors the scene director.
          primarySubject:
            (job.live.images as { primarySubject?: string } | undefined)?.primarySubject ?? undefined
        },
        job.userId
      )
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
      audioQc?: AutopilotArtifacts['audioQc']
      editSummary?: string[]
      sfxApplied?: string[]
    }>((resolve, reject) => {
      const deadline = Date.now() + DEADLINE.video
      const tick = async (): Promise<void> => {
        if (Date.now() > deadline) {
          reject(new Error('The video assembly stage timed out.'))
          return
        }
        const poll = await callRoute(
          videoGET,
          jsonGET(
            `${INTERNAL_BASE}/api/video?jobId=${encodeURIComponent(videoStartData!.jobId!)}`,
            job.userId
          )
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
              audioQc?: AutopilotArtifacts['audioQc']
              editSummary?: string[]
              sfxApplied?: string[]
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
    // V2 SCENE DIRECTION — the documentary edit summary (scenes · emotions ·
    // B-roll targets · transitions · sound design) is mirrored onto the
    // artifacts so the office report can show WHAT the editor decided.
    const editSummary = videoDone.editSummary
    const sfxApplied = videoDone.sfxApplied
    if (Array.isArray(editSummary) && editSummary.length > 0) {
      features.push(...editSummary)
    }
    if (Array.isArray(sfxApplied) && sfxApplied.length > 0) {
      features.push(`ambience: ${sfxApplied.join(' + ')}`)
    }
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
    // AUDIO QC TELEMETRY (production rules #13-16): the measured
    // narration-dominant mix proof rides the artifacts for the final report.
    if (videoDone.audioQc) {
      job.artifacts.audioQc = videoDone.audioQc
    }
    finishStage(
      job,
      'video',
      `Finished video ready — ${formatDur(videoDone.videoDuration ?? resume.audioDuration)}${videoDone.videoWidth ? ` · ${videoDone.videoWidth}×${videoDone.videoHeight}` : ''}${videoDone.fileSize ? ` · ${(videoDone.fileSize / 1024 / 1024).toFixed(1)} MB` : ''}.`
    )
    job.status = 'completed'
    job.doneAt = Date.now()
    void persistRunNow(job)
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
    //
    // NO plan (or the schedule fails) → the ALWAYS-RUN completion package
    // (production rules #17-27): the publishing state is checked, and when
    // the video was NOT actually uploaded/scheduled the complete YouTube SEO
    // package (title · description · tags · thumbnail + internal quality
    // scores) is generated automatically — the run never shows as
    // incomplete, and the user never has to connect YouTube first.
    const scriptForPublish = resume.script
    const videoJobIdForPublish = videoStartData.jobId
    const durationForPublish = videoDone.videoDuration
    if (job.publishPlan) {
      void finalizeScheduledPublish(job, videoJobIdForPublish, scriptForPublish, durationForPublish).finally(() => {
        // The scheduled flow stores its own package on success; when the
        // schedule FAILED (channel not connected / disk error), the
        // completion package still must exist — rules #19-20.
        void ensureCompletionPackage(job, videoJobIdForPublish, scriptForPublish, durationForPublish)
      })
    } else {
      void ensureCompletionPackage(job, videoJobIdForPublish, scriptForPublish, durationForPublish)
    }

    job.resume = undefined // free the audio buffer
    console.log(
      `[autopilot ${job.id}] COMPLETED (Flow handoff) — ${job.artifacts.imageCount ?? '?'} images, video job ${videoStartData.jobId}`
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Overnight patience: the video stage's LLM pieces (title card / outro
    // CTA text) can also hit the daily quota — sleep instead of dying.
    if (isQuotaFailure(message)) {
      enterQuotaWait(job, 'video', message)
      // NOTE: the resume context (audio + script) stays on the job — the
      // recovery scheduler re-drives THIS stage directly (not a full redo).
      return
    }
    failJob(job, 'video', message)
  }
}

