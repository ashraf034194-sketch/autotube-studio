import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { db } from '@/lib/db'
import type { PublishPlan } from '@/lib/autopilot/types'
// ── Direct route-handler imports (same process, shared disk artifacts) ───────
//
// The autopilot orchestrator drives the EXISTING battle-tested pipeline
// stages by importing their POST/GET handlers and invoking them with
// constructed NextRequest objects. Every underlying job store lives in
// module memory of this same import graph, and all heavy artifacts
// (images / MP4) are written to shared disk roots
// (/tmp/autotube-images, /tmp/autotube-videos) which the public file
// routes (/api/image, /api/video/file, /api/video/download) serve
// straight from disk. No HTTP self-calls, no port coupling, no keys.
import { POST as rewritePOST, GET as rewriteGET } from '@/app/api/rewrite/route'
import { POST as voiceoverPOST, GET as voiceoverGET } from '@/app/api/voiceover/route'
import { POST as imagesPOST, GET as imagesGET } from '@/app/api/images/route'
import {
  STYLE_OPTIONS,
  LIGHTING_OPTIONS,
  COMPOSITION_OPTIONS
} from '@/lib/flow-studio/types'
import {
  STAGE_LABELS_SEARCH,
  type AutopilotSettings,
  type AutopilotSnapshot,
  type AutopilotStageKey,
  type ImageSource,
  type ScriptMode
} from '@/lib/autopilot/types'
import { startFlowAuto, tryFlowFallback } from '@/lib/autopilot/flow-auto'
import { startSearchAuto } from '@/lib/autopilot/search-auto'
import { startAutopilotRecovery } from '@/lib/autopilot/recovery'
import { loadAllRunRows, loadRunRow, persistRunNow, resolveRunIdByVideoJobId, cancelPersist, saveResumeSidecar, deleteResumeSidecar } from '@/lib/autopilot/persist'
import { stopSearchAuto } from '@/lib/autopilot/search-auto'
import { stopFlowAuto } from '@/lib/autopilot/flow-auto'
import { cancelVideoJob } from '@/lib/video-assembly'
import fs from 'fs'
import path from 'path'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import {
  autopilotJobs,
  beginStage,
  callRoute,
  cleanupExpiredAutopilotJobs,
  enterQuotaWait,
  failJob,
  finishStage,
  getAutopilotJob,
  isQuotaFailure,
  INTERNAL_BASE,
  jsonGET,
  jsonPOST,
  logOfficeEvent,
  makeStages,
  updateStage,
  type AutopilotJobInternal
} from '@/lib/autopilot/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ── Night-shift self-start ───────────────────────────────────────────────────
// instrumentation.ts boots the recovery scheduler at server start, but a
// dev-server process that was already running when instrumentation changed
// never re-runs register(). Starting it here too (globalThis-guarded →
// exactly once per process) guarantees the 30s recovery tick lives in ANY
// process that can serve autopilot requests.
startAutopilotRecovery()

// ── Constants ─────────────────────────────────────────────────────────────────

const MIN_CHARS = 50

/** Allowed voices (mirror of /api/voiceover's ALLOWED_VOICES). */
const ALLOWED_VOICES = new Set([
  'en-US-ChristopherNeural',
  'en-US-AndrewNeural',
  'en-US-BrianNeural',
  'en-US-AriaNeural',
  'en-US-MichelleNeural',
  'en-GB-RyanNeural',
  'en-GB-SoniaNeural'
])

const ALLOWED_SPEEDS = new Set([0.85, 1.0, 1.15, 1.3])
const ALLOWED_MUSIC = new Set(['none', 'ego-chall', 'vibe-check', 'wait-too-long', 'wildfire', 'would-it-matter'])
const ALLOWED_RESOLUTIONS = new Set(['1080p', '4k'])
const ALLOWED_SOURCES = new Set(['flow', 'search'])
const ALLOWED_SCRIPT_MODES = new Set(['rewrite', 'asis'])

// Per-stage poll cadence + hard deadlines. Stages 1-3 only — the video stage
// (and its deadline) live in the store's runVideoStage, resumed after the
// Flow handoff.
const POLL = { rewrite: 1000, voiceover: 1200, images: 2000 }
const DEADLINE = {
  rewrite: 15 * 60 * 1000,
  voiceover: 12 * 60 * 1000,
  // Prompts only (Style DNA + batched prompt-gen); the actual images come
  // from the USER's Google Flow session, so there is nothing to wait for
  // here beyond prompt writing (LLM retry-queue worst case ≈ 8 min).
  images: 20 * 60 * 1000
}

// ── Visual direction (Flow Prompt Studio integration) ───────────────────────

/**
 * Build the visual-direction string from the Flow Prompt Studio option
 * catalogs (style / lighting / composition). This string steers the Style
 * DNA + every batch image prompt inside /api/images — i.e. the SAME
 * structured option catalogs that power the Flow Studio composer now
 * drive the automated pipeline's image prompts.
 */
export function buildVisualDirection(settings: AutopilotSettings): string {
  const parts: string[] = []

  if (settings.visualStyle === 'custom') {
    const custom = settings.customStyle.trim()
    if (custom) parts.push(`${custom} style`)
  } else {
    const style = STYLE_OPTIONS.find((o) => o.id === settings.visualStyle)
    if (style?.promptText) parts.push(style.promptText)
  }

  const lighting = LIGHTING_OPTIONS.find((o) => o.id === settings.lighting)
  if (lighting?.promptText) parts.push(lighting.promptText)

  if (settings.composition === 'custom') {
    const custom = settings.customComposition.trim()
    if (custom) parts.push(custom)
  } else {
    const comp = COMPOSITION_OPTIONS.find((o) => o.id === settings.composition)
    if (comp?.promptText) parts.push(comp.promptText)
  }

  return parts.join(', ')
}

// ── The orchestrator (stages 1-3, then the Flow-handoff pause) ───────────────

class StageError extends Error {
  stage: 'rewrite' | 'voiceover' | 'prompts' | 'images' | 'video'
  constructor(
    stage: 'rewrite' | 'voiceover' | 'prompts' | 'images' | 'video',
    message: string
  ) {
    super(message)
    this.stage = stage
    this.name = 'StageError'
  }
}

interface ImageSlotRow {
  index: number
  status: 'pending' | 'done' | 'error'
  error?: string
  chunkText?: string
}

interface RewriteStartData { jobId: string; totalSections: number }
interface RewriteDoneData {
  status: 'done'
  rewritten: string
  originalWordCount: number
  rewrittenWordCount: number
  sectionCount: number
  vocabularyOverlap: number
}
interface VoiceoverStartData { jobId: string; total: number }
interface VoiceoverDoneData {
  status: 'done'
  audioBase64: string
  mimeType: string
  durationSeconds: number
  sizeBytes: number
  chunkCount: number
  voice: string
  speed: number
  chunks: {
    text: string
    startMs: number
    endMs: number
    /** EXACT per-word timings (Edge TTS WordBoundary) — karaoke captions. */
    words?: { text: string; startMs: number; endMs: number }[]
  }[]
}
interface ImagesStartData { jobId: string; total: number }

async function runAutopilot(job: AutopilotJobInternal, transcript: string): Promise<void> {
  try {
    // ═══ Stage 1 — REWRITE (or SKIP) ════════════════════════════════════════
    const originalWordCount = transcript.trim().split(/\s+/).length
    job.artifacts.originalWordCount = originalWordCount

    // The narration script the voiceover will read — either the LLM-polished
    // rewrite or, when the user chose "Skip rewrite", the VERBATIM pasted
    // script (zero LLM rewrite calls: no script-doctor latency, no provider
    // rate-limit waits at this stage).
    let finalScript: string

    if (job.settings.scriptMode === 'asis') {
      beginStage(job, 'rewrite', 'Skipping the script doctor — using your script as-is…')
      job.artifacts.rewrittenScript = transcript
      job.artifacts.rewrittenWordCount = originalWordCount
      job.artifacts.vocabularyOverlap = 100
      finishStage(
        job,
        'rewrite',
        `Your script is being used as-is — ${originalWordCount.toLocaleString()} words, zero LLM rewrite calls.`
      )
      finalScript = transcript
    } else {
      beginStage(job, 'rewrite', 'Starting the script doctor…')

      const rewriteStart = await callRoute(
      rewritePOST,
      jsonPOST(`${INTERNAL_BASE}/api/rewrite`, { transcript }, job.userId)
    )
    const startData = rewriteStart.json.data as RewriteStartData | undefined
    if (!rewriteStart.ok || !rewriteStart.json.success || !startData?.jobId) {
      throw new StageError(
        'rewrite',
        (rewriteStart.json.error as string) ||
          `The rewrite service refused the request (status ${rewriteStart.status}).`
      )
    }

    // Poll the rewrite job (single consumer — its GET consumes on terminal).
    const rewritten = await new Promise<RewriteDoneData>((resolve, reject) => {
      const deadline = Date.now() + DEADLINE.rewrite
      const tick = async (): Promise<void> => {
        if (Date.now() > deadline) {
          reject(new StageError('rewrite', 'The rewrite stage timed out. Please try again.'))
          return
        }
        const poll = await callRoute(
          rewriteGET,
          jsonGET(
            `${INTERNAL_BASE}/api/rewrite?jobId=${encodeURIComponent(startData.jobId)}`,
            job.userId
          )
        )
        const data = poll.json.data as
          | { status: 'processing'; completedSections: number; totalSections: number }
          | {
              status: 'waiting'
              completedSections: number
              totalSections: number
              waiting: { round: number; maxRounds: number; retryInSecsRemaining: number } | null
            }
          | RewriteDoneData
          | undefined

        if (!poll.json.success || !data) {
          reject(
            new StageError(
              'rewrite',
              (poll.json.error as string) || 'Lost track of the rewrite job.'
            )
          )
          return
        }

        if (data.status === 'processing') {
          updateStage(
            job,
            'rewrite',
            `Rewriting section ${data.completedSections + 1}/${data.totalSections}`,
            data.totalSections > 0
              ? Math.round((data.completedSections / data.totalSections) * 100)
              : null
          )
        } else if (data.status === 'waiting') {
          const w = data.waiting
          updateStage(
            job,
            'rewrite',
            w
              ? `Waiting for AI capacity — retrying in ${w.retryInSecsRemaining}s (round ${w.round}/${w.maxRounds})`
              : 'Waiting for AI capacity…',
            null
          )
        } else {
          resolve(data)
          return
        }
        setTimeout(tick, POLL.rewrite)
      }
      void tick()
    })

    job.artifacts.rewrittenScript = rewritten.rewritten
    job.artifacts.rewrittenWordCount = rewritten.rewrittenWordCount
    job.artifacts.vocabularyOverlap = rewritten.vocabularyOverlap
    finishStage(
      job,
      'rewrite',
      `Fresh script ready — ${rewritten.rewrittenWordCount.toLocaleString()} words, ${rewritten.vocabularyOverlap}% vocabulary overlap with the source.`
    )
      finalScript = rewritten.rewritten
    }

    // ═══ Stage 2 — VOICEOVER ════════════════════════════════════════════════
    beginStage(job, 'voiceover', 'Starting neural narration…')
    const voStart = await callRoute(
      voiceoverPOST,
      jsonPOST(
        `${INTERNAL_BASE}/api/voiceover`,
        {
          text: finalScript,
          voice: job.settings.voice,
          speed: job.settings.speed
        },
        job.userId
      )
    )
    const voStartData = voStart.json.data as VoiceoverStartData | undefined
    if (!voStart.ok || !voStart.json.success || !voStartData?.jobId) {
      throw new StageError(
        'voiceover',
        (voStart.json.error as string) ||
          `The voiceover service refused the request (status ${voStart.status}).`
      )
    }
    job.live.voiceover.totalChunks = voStartData.total

    const voiceover = await new Promise<VoiceoverDoneData>((resolve, reject) => {
      const deadline = Date.now() + DEADLINE.voiceover
      const tick = async (): Promise<void> => {
        if (Date.now() > deadline) {
          reject(new StageError('voiceover', 'The voiceover stage timed out.'))
          return
        }
        const poll = await callRoute(
          voiceoverGET,
          jsonGET(
            `${INTERNAL_BASE}/api/voiceover?jobId=${encodeURIComponent(voStartData.jobId)}`,
            job.userId
          )
        )
        const data = poll.json.data as
          | {
              status: 'processing'
              completedChunks: number
              totalChunks: number
              currentLabel: string | null
            }
          | VoiceoverDoneData
          | undefined

        if (!poll.json.success || !data) {
          reject(
            new StageError(
              'voiceover',
              (poll.json.error as string) || 'Lost track of the voiceover job.'
            )
          )
          return
        }

        if (data.status === 'processing') {
          job.live.voiceover.status = 'processing'
          job.live.voiceover.completedChunks = data.completedChunks
          job.live.voiceover.totalChunks = data.totalChunks
          job.live.voiceover.currentLabel = data.currentLabel
          updateStage(
            job,
            'voiceover',
            data.currentLabel ??
              `Synthesizing segment ${data.completedChunks}/${data.totalChunks}`,
            data.totalChunks > 0
              ? Math.round((data.completedChunks / data.totalChunks) * 100)
              : null
          )
        } else {
          job.live.voiceover.status = 'done'
          job.live.voiceover.completedChunks = data.chunkCount
          job.live.voiceover.durationSeconds = data.durationSeconds
          job.live.voiceover.sizeBytes = data.sizeBytes
          resolve(data)
          return
        }
        setTimeout(tick, POLL.voiceover)
      }
      void tick()
    })

    job.artifacts.voiceover = {
      voice: voiceover.voice,
      speed: voiceover.speed,
      durationSeconds: voiceover.durationSeconds,
      chunkCount: voiceover.chunkCount,
      sizeBytes: voiceover.sizeBytes
    }
    finishStage(
      job,
      'voiceover',
      `Narration ready — ${formatDurLocal(voiceover.durationSeconds)} across ${voiceover.chunkCount} segments (${(voiceover.sizeBytes / 1024 / 1024).toFixed(1)} MB).`
    )

    // ═══ Stage 3 + 4 — FLOW STUDIO PROMPTS → GOOGLE FLOW HANDOFF ═══════════
    //
    // One image job covers the keyword/prompt-writing UI stage:
    //   'styling'/'prompting' → stage 3 active (Flow mode: Style DNA +
    //                            per-chunk prompts; Search mode: short Google
    //                            search keywords — no Style DNA, much faster)
    //   'awaiting'            → stage 3 done, stage 4 active. The pipeline
    //                            PAUSES:
    //   • flow   — images are AI-generated in Google Flow (no public API):
    //              via the Flow Bridge automation or the manual handoff.
    //   • search — the Google Images fetch engine fills every slot with REAL
    //              photos (exact 1920×1080 / 3840×2160, 16:9) — no login, no
    //              generation; it auto-starts the moment the run pauses.
    // Video assembly then resumes via POST /api/autopilot/flow-finish.
    const isSearch = job.settings.imageSource === 'search'
    const characterLock = job.settings.characterPrompt.trim()
    beginStage(
      job,
      'prompts',
      characterLock
        ? isSearch
          ? 'Anchoring every photo search to your described character…'
          : 'Locking your described character into every image prompt…'
        : isSearch
          ? 'Analyzing the script — extracting & ranking the story’s visual entities…'
          : 'Flow Studio is designing the visual direction (Style DNA)…'
    )
    const visualDirection = isSearch ? undefined : buildVisualDirection(job.settings)
    const imgStart = await callRoute(
      imagesPOST,
      jsonPOST(
        `${INTERNAL_BASE}/api/images`,
        {
          chunks: voiceover.chunks,
          visualDirection,
          // The character lock rides along — the images route enforces it on
          // every prompt (flow) / every search query (search).
          ...(characterLock ? { characterPrompt: characterLock } : {}),
          mode: isSearch ? 'search' : 'flow',
          targetResolution: job.settings.resolution,
          // RULE 2 (exact 5-second image timing): the REAL narration duration
          // drives the image slot count — EXACTLY CEILING(duration/5) slots,
          // each displayed at most 5s by the timeline engine.
          durationSeconds: voiceover.durationSeconds
        },
        job.userId
      )
    )
    const imgStartData = imgStart.json as unknown as ImagesStartData | undefined
    if (!imgStart.ok || !imgStartData?.jobId) {
      throw new StageError(
        'prompts',
        (imgStart.json.error as string) ||
          `The image service refused the request (status ${imgStart.status}).`
      )
    }
    job.live.images.jobId = imgStartData.jobId
    job.artifacts.imageJobId = imgStartData.jobId

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + DEADLINE.images
      const tick = async (): Promise<void> => {
        if (Date.now() > deadline) {
          reject(new StageError('prompts', 'The prompt-writing stage timed out.'))
          return
        }
        const poll = await callRoute(
          imagesGET,
          jsonGET(
            `${INTERNAL_BASE}/api/images?jobId=${encodeURIComponent(imgStartData.jobId)}`,
            job.userId
          )
        )
        const data = poll.json as
          | {
              jobId: string
              status: 'styling' | 'prompting' | 'awaiting' | 'done' | 'error'
              total: number
              completed: number
              waiting: number
              failed: number
              progress: number
              currentLabel: string | null
              promptBatchesTotal: number | null
              promptBatchesDone: number | null
              styleDna: string | null
              slots: ImageSlotRow[]
              prompts: string[]
              error: string | null
            }
          | undefined

        if (!poll.ok || !data) {
          reject(
            new StageError(
              'prompts',
              (poll.json.error as string) || 'Lost track of the image job.'
            )
          )
          return
        }

        // Mirror the live image state for the UI.
        job.live.images.status = data.status
        job.live.images.total = data.total
        job.live.images.completed = data.completed
        job.live.images.failed = data.failed
        job.live.images.progress = data.progress
        job.live.images.currentLabel = data.currentLabel
        job.live.images.promptBatchesTotal = data.promptBatchesTotal
        job.live.images.promptBatchesDone = data.promptBatchesDone
        job.live.images.styleDna = data.styleDna
        job.live.images.slots = data.slots.map((s) => ({
          index: s.index,
          status: s.status,
          chunkText: s.chunkText,
          error: s.error
        }))
        job.artifacts.styleDna = data.styleDna ?? undefined

        if (data.status === 'error') {
          job.live.images.error = data.error ?? 'Image job failed.'
          reject(new StageError('prompts', job.live.images.error))
          return
        }

        if (data.status === 'styling') {
          updateStage(
            job,
            'prompts',
            isSearch
              ? 'Preparing search keywords (local extraction — no AI calls)…'
              : visualDirection
                ? `Flow Studio is blending your visual direction (${visualDirection}) into the Style DNA…`
                : 'Flow Studio is designing the visual style (Style DNA)…'
          )
        } else if (data.status === 'prompting') {
          const done = data.promptBatchesDone ?? 0
          const total = data.promptBatchesTotal ?? 0
          updateStage(
            job,
            'prompts',
            isSearch
              ? 'Building search keywords locally (no AI calls, no rate-limit waits)…'
              : `Writing image prompts — batch ${Math.min(done + 1, total || 1)}/${total || '?'} (20 chunks per batch)`,
            total > 0 ? Math.round((done / total) * 100) : null
          )
        } else if (data.status === 'awaiting' || data.status === 'done') {
          // Keywords/prompts are ready → finish stage 3, pause stage 4.
          if (data.prompts?.length) {
            job.artifacts.promptsSample = data.prompts.slice(0, 3)
            job.live.images.prompts = data.prompts
          }
          if (isSearch) {
            const size = job.settings.resolution === '4k' ? '3840×2160 4K' : '1920×1080 Full HD'
            finishStage(
              job,
              'prompts',
              `${data.total} search keyword pairs ready — extracted locally in milliseconds (zero AI calls). The fetch engine now downloads real matching photos (${size}).`
            )
            beginStage(
              job,
              'images',
              `Fetching real photos — ${data.total} keywords, exact ${size}, zero Z.ai in this path.`
            )
            job.live.images.currentLabel = `Keywords ready (local) — fetching ${data.total} real photos (${size})`
          } else {
            finishStage(
              job,
              'prompts',
              `${data.total} AI image prompts ready — every image anchored to its exact narration chunk.`
            )
            beginStage(
              job,
              'images',
              `Generating ${data.total} AI images with Google Flow — rapid-fire parallel batch, images land as they finish.`
            )
            job.live.images.currentLabel = `Generating ${data.total} AI images with Google Flow (parallel batch)`
          }

          // Store the resume context (server-side only) and pause the run.
          job.resume = {
            audioBase64: voiceover.audioBase64,
            mimeType: voiceover.mimeType,
            audioDuration: voiceover.durationSeconds,
            script: finalScript,
            // WORD-SYNCED TRIPLE-LOCK: the voiceover's own chunk timings +
            // per-word timings flow into the video stage (exact durations +
            // word-by-word karaoke captions).
            chunks: voiceover.chunks,
            imageJobId: imgStartData.jobId
          }
          job.status = 'awaiting_images'
          job.artifacts.imageCount = 0
          // RESTART-SAFE PAUSE: persist the resume context (voiceover audio +
          // word timings) to the sidecar so a server restart resumes EXACTLY
          // here instead of remaking the whole studio chain (old-history feed
          // duplication + 25 MB of re-generated TTS — the owner's live
          // complaint, 2026-09-09).
          if (job.resume) void saveResumeSidecar(job.id, job.resume)
          void persistRunNow(job)
          console.log(
            `[autopilot ${job.id}] AWAITING IMAGES (${isSearch ? 'google-search' : 'flow'}) — ${data.total} ${isSearch ? 'keywords' : 'prompts'} ready (image job ${imgStartData.jobId}); run paused`
          )
          // SERVER-SIDE AUTOPILOT — start the right engine the moment the run
          // pauses, no browser round-trip needed (works for every concurrent
          // user too — engines are keyed per run):
          //   • search mode → the Google Images fetch engine ALWAYS can run
          //     (plain service call — no bridge, no Google login). This is the
          //     fully hands-off fast path.
          //   • flow mode → the Flow Bridge engine when the bridge is online +
          //     logged in. STRICT MODE (owner rule 2026-09): when the bridge
          //     is not connected, the run STAYS PAUSED and waits for the
          //     one-time Google Flow connection — it is NEVER silently
          //     converted to real photos. The pause UI shows the connect
          //     card; the browser-side auto-start + the recovery watchdog
          //     resume the AI engine the moment the session is ready.
          try {
            if (isSearch) {
              const auto = await startSearchAuto(job.id)
              if (auto.ok) {
                console.log(`[autopilot ${job.id}] Google Images fetch engine started server-side`)
              }
            } else {
              const auto = await startFlowAuto(job.id)
              if (auto.ok) {
                console.log(`[autopilot ${job.id}] Flow-auto engine started server-side`)
              } else {
                // The Flow engine refused (bridge offline / not logged in / …).
                // STRICT default: photo fallback is OFF — the run waits for
                // the Google Flow connection (honest label, no mode change).
                const fb = await tryFlowFallback(job.id, auto.error ?? 'Flow engine unavailable')
                if (fb.ok) {
                  console.log(
                    `[autopilot ${job.id}] FALLBACK engaged — Google Images fetch engine started (real photos finish this run — autoFallback is explicitly ON)`
                  )
                } else {
                  console.log(
                    `[autopilot ${job.id}] STRICT AI MODE — run stays paused for Google Flow: ${fb.error}`
                  )
                  job.live.images.currentLabel = `Waiting for Google Flow — connect once to resume (strict AI mode: this video uses only AI images). ${auto.error ?? ''}`.slice(0, 240)
                  logOfficeEvent(job, 'images', 'info',
                    'AI images are waiting — the Google Flow session is not connected. Connect Google Flow once (about 2 minutes) and this run continues by itself. Strict mode: no real photos are ever substituted.'
                  )
                  void persistRunNow(job)
                }
              }
            }
          } catch {
            /* engine start is best-effort — the pause UI remains the fallback */
          }
          resolve()
          return
        }

        setTimeout(tick, POLL.images)
      }
      void tick()
    })
    // runAutopilot ENDS here in the happy path — stage 5 runs later, resumed
    // by POST /api/autopilot/flow-finish (→ runVideoStage in the store).
  } catch (err) {
    if (err instanceof StageError) {
      // ── Overnight patience: a daily-quota failure SLEEPS (resumeAt) and the
      // recovery scheduler re-drives the run when the quota resets — the
      // "close the laptop" promise survives a 21:00 quota exhaustion.
      if (isQuotaFailure(err.message)) {
        enterQuotaWait(job, err.stage, err.message)
        return
      }
      failJob(job, err.stage, err.message)
    } else {
      const message = err instanceof Error ? err.message : String(err)
      if (isQuotaFailure(message)) {
        const fallbackKey = beginFallbackKey(job)
        enterQuotaWait(job, fallbackKey, message)
        return
      }
      const fallbackKey: 'images' | 'prompts' =
        beginFallbackKey(job)
      failJob(job, fallbackKey, message)
    }
  }
}

// (2026-11) trace gen bump — force module re-eval
// ── Re-drive support (recovery scheduler) ───────────────────────────────────

/** Reset a revived run for a FULL re-drive: stages back to pending (with the
 *  mode-specific labels), live/artifacts cleared, status back to running.
 *  The transcript + publishPlan survive — the end promise (video made,
 *  upload at the exact scheduled time) is preserved. Exported for the
 *  recovery scheduler. */
export function resetForRedrive(job: AutopilotJobInternal, reason: string): void {
  job.stages = makeStages()
  if (job.settings.imageSource === 'search') {
    for (const s of job.stages) s.label = STAGE_LABELS_SEARCH[s.key]
  }
  if (job.settings.scriptMode === 'asis') {
    const rewriteStage = job.stages.find((s) => s.key === 'rewrite')
    if (rewriteStage) rewriteStage.label = 'Script (as-is — rewrite skipped)'
  }
  job.status = 'running'
  job.error = undefined
  job.failedStage = undefined
  job.doneAt = undefined
  job.resumeAt = undefined
  job.resume = undefined
  job.publish = undefined
  job.live = {
    voiceover: { status: 'processing', completedChunks: 0, totalChunks: 0, currentLabel: null },
    images: {
      jobId: null,
      source: job.settings.imageSource,
      status: 'idle',
      total: 0,
      completed: 0,
      failed: 0,
      progress: 0,
      currentLabel: null,
      promptBatchesTotal: null,
      promptBatchesDone: null,
      styleDna: null,
      slots: []
    },
    video: { jobId: null, status: 'idle', stage: null, progress: 0 }
  }
  job.artifacts = {
    originalWordCount: job.artifacts.originalWordCount
  }
  logOfficeEvent(job, 'system', 'info', reason)
  void persistRunNow(job)
}

/** Re-drive a run from its saved transcript (recovery scheduler entry).
 *  The job must already be in the shared Map. */
export function redriveRun(job: AutopilotJobInternal, reason: string): void {
  const transcript = job.transcript
  if (!transcript || transcript.trim().length < MIN_CHARS) {
    failJob(job, 'rewrite', 'This run lost its script and cannot be re-driven — please start it again from the wizard.')
    return
  }
  resetForRedrive(job, reason)
  console.log(`[autopilot ${job.id}] RE-DRIVE — ${reason}`)
  void runAutopilot(job, transcript)
}

function beginFallbackKey(job: AutopilotJobInternal): 'images' | 'prompts' {
  const images = job.stages.find((s) => s.key === 'images')
  return images && images.status === 'active' ? 'images' : 'prompts'
}

function formatDurLocal(totalSeconds?: number): string {
  if (!totalSeconds || !Number.isFinite(totalSeconds)) return '—'
  const secs = Math.max(0, Math.round(totalSeconds))
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`
}

// ── POST: start an autopilot run ─────────────────────────────────────────────

export async function POST(req: NextRequest) {
  // Per-account studio: a run ALWAYS belongs to the signed-in user.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredAutopilotJobs()

  let body: {
    transcript?: string
    settings?: Partial<AutopilotSettings>
    publishPlan?: { scheduledAt?: string; privacy?: string }
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const transcript = typeof body.transcript === 'string' ? body.transcript.trim() : ''
  if (transcript.length < MIN_CHARS) {
    return NextResponse.json(
      {
        error: `Please provide a script of at least ${MIN_CHARS} characters. The autopilot needs real content to work with.`
      },
      { status: 400 }
    )
  }
  // AUDIT fix (D9): the voiceover stage caps scripts at 32,000 chars — a
  // longer transcript previously passed POST, burned the rewrite stage, and
  // only failed LATE at voiceover with a raw error. Fail fast, friendly.
  if (transcript.length > 32_000) {
    return NextResponse.json(
      {
        error:
          `That script is ${transcript.length.toLocaleString()} characters — the voiceover limit is 32,000 (~45 minutes of narration). ` +
          'Split it into two runs, or trim it down.'
      },
      { status: 400 }
    )
  }

  // ── Settings validation (fail fast, friendly) ──
  const raw = body.settings ?? {}
  const voice =
    typeof raw.voice === 'string' && ALLOWED_VOICES.has(raw.voice)
      ? raw.voice
      : 'en-US-ChristopherNeural'
  const speed =
    typeof raw.speed === 'number' && ALLOWED_SPEEDS.has(raw.speed) ? raw.speed : 1.0
  const music =
    typeof raw.music === 'string' && ALLOWED_MUSIC.has(raw.music) ? raw.music : 'none'
  const resolution =
    typeof raw.resolution === 'string' && ALLOWED_RESOLUTIONS.has(raw.resolution)
      ? raw.resolution
      : '1080p'

  const visualStyle =
    typeof raw.visualStyle === 'string' &&
    (STYLE_OPTIONS.some((o) => o.id === raw.visualStyle) || raw.visualStyle === 'custom')
      ? raw.visualStyle
      : 'cinematic'
  const imageSource: ImageSource =
    typeof raw.imageSource === 'string' && ALLOWED_SOURCES.has(raw.imageSource)
      ? (raw.imageSource as ImageSource)
      : 'flow'
  const scriptMode: ScriptMode =
    typeof raw.scriptMode === 'string' && ALLOWED_SCRIPT_MODES.has(raw.scriptMode)
      ? (raw.scriptMode as ScriptMode)
      : 'rewrite'
  const lighting =
    typeof raw.lighting === 'string' && LIGHTING_OPTIONS.some((o) => o.id === raw.lighting)
      ? raw.lighting
      : 'cinematic-light'
  const composition =
    typeof raw.composition === 'string' &&
    (COMPOSITION_OPTIONS.some((o) => o.id === raw.composition) || raw.composition === 'custom')
      ? raw.composition
      : 'medium-shot'

  const settings: AutopilotSettings = {
    imageSource,
    scriptMode,
    // CHARACTER LOCK (owner request): optional in the Flow Studio box —
    // empty = normal behavior; non-empty = BINDING for the image pipeline
    // (same character in every image). Clamped to keep prompt budgets sane.
    characterPrompt:
      typeof raw.characterPrompt === 'string' ? raw.characterPrompt.slice(0, 600) : '',
    voice,
    speed,
    visualStyle,
    customStyle: typeof raw.customStyle === 'string' ? raw.customStyle.slice(0, 300) : '',
    lighting,
    composition,
    customComposition:
      typeof raw.customComposition === 'string' ? raw.customComposition.slice(0, 300) : '',
    music,
    resolution,
    captions: raw.captions !== false,
    transitions: raw.transitions !== false,
    titleCard: raw.titleCard !== false,
    highlights: raw.highlights !== false,
    outro: raw.outro !== false,
    // OPTIONAL direct-Google credentials for the search image source
    // (official Google Custom Search JSON API). Never required — the
    // engine ladder also has the live Google browser + web-photo index.
    googleApiKey:
      typeof raw.googleApiKey === 'string' ? raw.googleApiKey.trim().slice(0, 120) : undefined,
    googleCx:
      typeof raw.googleCx === 'string' ? raw.googleCx.trim().slice(0, 120) : undefined
  }

  // Custom style selected but left blank → honest early error (no guessing).
  if (visualStyle === 'custom' && !settings.customStyle.trim()) {
    return NextResponse.json(
      {
        error: 'Custom visual style selected but no description given — describe the look you want.'
      },
      { status: 400 }
    )
  }
  if (composition === 'custom' && !settings.customComposition.trim()) {
    return NextResponse.json(
      {
        error: 'Custom composition selected but no description given — describe the framing you want.'
      },
      { status: 400 }
    )
  }

  // ── Pre-set publish plan (the user picks the upload time BEFORE the run) ──
  // Full hands-off flow: settings + script + schedule → Start → the tab can
  // close; the run finishes server-side and the finalize step schedules the
  // upload (SQLite row → the boot-time scheduler uploads at the exact time).
  let publishPlan: PublishPlan | undefined
  if (body.publishPlan?.scheduledAt) {
    const parsed = new Date(body.publishPlan.scheduledAt)
    if (Number.isNaN(parsed.getTime())) {
      return NextResponse.json(
        { error: 'Invalid publish schedule — send scheduledAt as an ISO timestamp.' },
        { status: 400 }
      )
    }
    if (parsed.getTime() < Date.now() - 5 * 60_000) {
      return NextResponse.json(
        { error: 'The publish schedule is in the past — pick a future date and time.' },
        { status: 400 }
      )
    }
    // The channel must be connected BEFORE starting a scheduled run (honest
    // failure up front — same rule as the manual schedule route).
    // AUDIT fix (D2 — CRITICAL): this gate queried `findUnique({ where: {
    // id: 'singleton' } })` — but YoutubeSettings rows are created with
    // id = userId (settings route + oauth callback), so a 'singleton' row
    // NEVER exists and EVERY scheduled run was rejected with "Connect your
    // YouTube channel first" even for connected users (the finalize step
    // already queried by userId — the two gates disagreed).
    const yt = await db.youtubeSettings.findUnique({ where: { userId } })
    if (!yt) {
      return NextResponse.json(
        {
          error:
            'Connect your YouTube channel first — open the YouTube Connect page (one-time, zero-setup key).' +
            ' Then schedule the run.'
        },
        { status: 400 }
      )
    }
    const privacy: PublishPlan['privacy'] =
      body.publishPlan.privacy === 'unlisted' || body.publishPlan.privacy === 'private'
        ? body.publishPlan.privacy
        : body.publishPlan.privacy === 'public'
          ? 'public'
          : (yt.defaultPrivacy as PublishPlan['privacy']) || 'public'
    publishPlan = {
      scheduledAt: parsed.getTime(),
      privacy,
      createdAt: Date.now()
    }
  }

  // ── MULTI-USER + 3-RUN CAP (owner request: "user at a time 3 videos tak
  // generate kar sakta hai") ──
  // Every user gets their own jobs (keyed by id in the shared store), but a
  // single account may keep at most MAX_RUNS_PER_USER runs working at once.
  // "Working" = running | awaiting_images | waiting_quota (a quota-waiting run
  // still counts — it WILL resume and keep a slot busy). The count merges the
  // LIVE in-memory store and the persisted AutopilotRun rows (recovery
  // re-drives those server-side), deduped by run id — so browser-closed and
  // laptop-off runs still hold their slots honestly.
  // Heavy shared resources stay safe naturally:
  //   • image generation  — all engines enqueue into the ONE Flow Bridge,
  //                          which processes tasks strictly one at a time
  //   • video assembly    — the /api/video route caps concurrent ffmpeg jobs
  //                          (queued beyond the cap)
  //   • voiceover / LLM   — per-request, independent
  // Cleanup: stale runs expire via the TTL sweeper in GET.
  const MAX_RUNS_PER_USER = 3
  const ACTIVE_STATUSES = new Set(['running', 'awaiting_images', 'waiting_quota'])
  const activeIds = new Set<string>()
  for (const j of autopilotJobs.values()) {
    if (j.userId === userId && ACTIVE_STATUSES.has(j.status)) activeIds.add(j.id)
  }
  try {
    const rows = await db.autopilotRun.findMany({
      where: { userId, status: { in: ['running', 'awaiting_images', 'waiting_quota'] } },
      select: { id: true }
    })
    for (const r of rows) activeIds.add(r.id)
  } catch {
    /* DB hiccup — the in-memory count alone is a good gate */
  }
  if (activeIds.size >= MAX_RUNS_PER_USER) {
    return NextResponse.json(
      {
        error:
          `You already have ${activeIds.size} videos being made right now (the limit is ${MAX_RUNS_PER_USER} at a time). ` +
          'Wait for one to finish — check the Build page — then start the next one.'
      },
      { status: 429 }
    )
  }
  cleanupExpiredAutopilotJobs()

  const job: AutopilotJobInternal = {
    id: randomUUID(),
    userId,
    status: 'running',
    createdAt: Date.now(),
    settings,
    transcript,
    ...(publishPlan ? { publishPlan } : {}),
    stages: makeStages(),
    live: {
      voiceover: {
        status: 'processing',
        completedChunks: 0,
        totalChunks: 0,
        currentLabel: null
      },
      images: {
        jobId: null,
        source: imageSource,
        status: 'idle',
        total: 0,
        completed: 0,
        failed: 0,
        progress: 0,
        currentLabel: null,
        promptBatchesTotal: null,
        promptBatchesDone: null,
        styleDna: null,
        slots: []
      },
      video: {
        jobId: null,
        status: 'idle',
        stage: null,
        progress: 0
      }
    },
    artifacts: {}
  }
  autopilotJobs.set(job.id, job)

  // PERSIST THE RUN — the overnight promise starts here: the script + plan
  // go to SQLite BEFORE the pipeline runs, so even a crash/restart one second
  // later still leaves a re-drivable run behind.
  void persistRunNow(job)

  // Agent Office opens the job: the studio-wide line the whole floor sees.
  logOfficeEvent(
    job,
    'system',
    'info',
    `New job on the floor — the studio team is on it (${
      imageSource === 'search' ? 'real-photo mode' : 'AI-image mode'
    })`
  )

  // Search mode: relabel the prompts/images stages — keywords instead of
  // prompts, real Google photos instead of Flow AI generation.
  if (imageSource === 'search') {
    for (const s of job.stages) s.label = STAGE_LABELS_SEARCH[s.key]
  }
  // Skip-rewrite mode: honest stage-1 label — no "Rewriting script" claim.
  if (scriptMode === 'asis') {
    const rewriteStage = job.stages.find((s) => s.key === 'rewrite')
    if (rewriteStage) rewriteStage.label = 'Script (as-is — rewrite skipped)'
  }

  // Fire-and-forget — the browser polls GET /api/autopilot?id=
  void runAutopilot(job, transcript)

  console.log(
    `[autopilot ${job.id}] STARTED (${imageSource === 'search' ? 'Google Images mode — real photos, no sign-in' : 'Flow mode'}${scriptMode === 'asis' ? ', script as-is (rewrite skipped)' : ''}${settings.characterPrompt.trim() ? ', CHARACTER LOCK ON' : ''}) — ${transcript.length} chars, voice=${settings.voice}${imageSource === 'search' ? `, resolution=${settings.resolution}` : `, style=${settings.visualStyle}/${settings.lighting}/${settings.composition}`}, music=${settings.music}`
  )

  return NextResponse.json({ autopilotId: job.id })
}

// ── DELETE: remove a run (memory + SQLite row + artifacts) ──────────────────
//
// RULE 5 — projects must actually be deleted, INCLUDING runs that are
// actively generating:
//
//   1. ACTIVE runs are CANCELLED first: the fetch engines (search / flow)
//      get a stop request, the in-flight video ffmpeg is SIGKILLed, queued
//      assemblies are skipped, and the job status flips to 'cancelled' (a
//      TERMINAL status the recovery scheduler never re-drives and the
//      persist layer never re-INSERTs).
//   2. The SQLite row, the resume sidecar, the image-job directory, the
//      video-job directory (output MP4 + compressed variant + broll +
//      timeline.json) and any ScheduledUpload rows (+ their persistent
//      db/videos + db/thumbnails copies) are purged from disk/DB.
//   3. The run disappears from the projects list immediately.
//
// Best-effort semantics on each artifact (a missing file is not an error);
// the memory + row deletion is the source of truth.
const IMAGE_DIR_ROOT_LOCAL = process.env.AUTOTUBE_IMAGE_DIR || '/tmp/autotube-images'
const VIDEO_DIR_ROOT_LOCAL = process.env.AUTOTUBE_VIDEO_DIR || '/tmp/autotube-videos'
const RESUME_DIR_LOCAL = process.env.AUTOTUBE_RESUME_DIR || '/tmp/autotube-resume'

async function purgeRunArtifacts(job: AutopilotJobInternal | null, id: string): Promise<string[]> {
  const purged: string[] = []
  const rm = (p: string, label: string): void => {
    try {
      if (fs.existsSync(p)) {
        fs.rmSync(p, { recursive: true, force: true })
        purged.push(label)
      }
    } catch {
      /* best effort */
    }
  }
  // Resume sidecar (voiceover audio + word timings).
  rm(path.join(RESUME_DIR_LOCAL, `${id}.bin`), 'resume-audio')
  rm(path.join(RESUME_DIR_LOCAL, `${id}.meta.json`), 'resume-meta')
  void deleteResumeSidecar(id).catch(() => undefined)
  if (!job) return purged
  // Image job directory (every slot photo).
  const imageJobId = job.live?.images?.jobId ?? job.artifacts?.imageJobId
  if (imageJobId) rm(path.join(IMAGE_DIR_ROOT_LOCAL, imageJobId), `images:${imageJobId}`)
  // Video job directory (output.mp4, compressed variant, broll, timeline).
  const videoJobId = job.live?.video?.jobId ?? job.artifacts?.video?.jobId
  if (videoJobId) {
    cancelVideoJob(videoJobId)
    rm(path.join(VIDEO_DIR_ROOT_LOCAL, videoJobId), `video:${videoJobId}`)
  }
  // Persistent scheduled-upload copies + their DB rows (fail-open: the run's
  // own deletion must not be blocked by a publish hiccup).
  try {
    const uploadId = job.publish?.uploadId
    if (uploadId) {
      await db.$executeRawUnsafe(`DELETE FROM ScheduledUpload WHERE id = ?`, uploadId)
      purged.push(`scheduled-upload:${uploadId}`)
      rm(path.join(process.cwd(), 'db', 'videos', uploadId), `db-video:${uploadId}`)
      rm(path.join(process.cwd(), 'db', 'thumbnails', uploadId), `db-thumbnails:${uploadId}`)
    } else if (videoJobId) {
      // runs that never finished publishing may still carry rows keyed by the
      // video job id — clear those too.
      await db
        .$executeRawUnsafe(`DELETE FROM ScheduledUpload WHERE videoJobId = ?`, videoJobId)
        .catch(() => undefined)
    }
  } catch {
    /* best effort */
  }
  return purged
}

export async function DELETE(req: NextRequest) {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  const id = req.nextUrl.searchParams.get('id')
  if (!id) {
    return NextResponse.json({ error: 'Missing id query param.' }, { status: 400 })
  }
  let job = getAutopilotJob(id)
  // Ownership check across BOTH stores (memory + SQLite) — a row that is
  // not in memory may still exist on disk with a different owner.
  if (job && job.userId !== userId) {
    return NextResponse.json({ error: 'This run belongs to a different account.' }, { status: 404 })
  }
  if (!job) {
    const row = await loadRunRow(id)
    if (row && row.userId !== userId) {
      return NextResponse.json({ error: 'This run belongs to a different account.' }, { status: 404 })
    }
    job = row ?? undefined
  }
  const wasActive =
    !!job &&
    (job.status === 'running' || job.status === 'awaiting_images' || job.status === 'waiting_quota')

  // ── 1. CANCEL the active pipeline (RULE 5-A). Engines watch the job's
  //      status; the video ffmpeg is killed outright; the persist layer
  //      refuses to re-INSERT cancelled runs. ──
  if (job && wasActive) {
    job.status = 'cancelled'
    job.doneAt = Date.now()
    job.error = 'Deleted by the user — generation cancelled.'
    job.resumeAt = undefined
    job.resume = undefined
    try { stopSearchAuto(id) } catch { /* not running */ }
    try { stopFlowAuto(id) } catch { /* not running */ }
    // searchAutoRuns entry cleanup keeps the engine GET honest.
    try {
      const { searchAutoRuns } = await import('@/lib/autopilot/search-auto')
      searchAutoRuns.delete(id)
    } catch { /* best effort */ }
    console.log(`[autopilot ${id}] CANCELLED (active generation deleted by the owner)`)
  }

  // ── 2. Cancel any pending debounced persist BEFORE the delete hits SQLite
  //      (a flush would re-INSERT the row right after this returns). ──
  cancelPersist(id)
  autopilotJobs.delete(id)

  // ── 3. Purge artifacts (images / videos / sidecar / scheduled uploads). ──
  const purged = await purgeRunArtifacts(job ?? null, id)

  // ── 4. Delete the row itself. ──
  let rowDeleted = 0
  try {
    rowDeleted = await db.$executeRawUnsafe(`DELETE FROM AutopilotRun WHERE id = ?`, id)
  } catch {
    /* row may not exist — memory deletion still counts */
  }
  console.log(
    `[autopilot ${id}] DELETED (memory${rowDeleted > 0 ? ' + SQLite row' : ''}${wasActive ? ', generation cancelled' : ''}${purged.length > 0 ? `, artifacts purged: ${purged.join(', ')}` : ''})`
  )
  return NextResponse.json({ ok: true, rowDeleted, cancelled: wasActive, purged })
}

// ── GET: poll an autopilot run ───────────────────────────────────────────────

/** Current stage detail for a run: the ACTIVE stage's live one-liner, else
 *  the failed stage's message, else the LAST stage detail (a finished run's
 *  video summary). Mirrors exactly what makeStages/updateStage/finishStage
 *  keep on job.stages (the same details the ?id= snapshot returns). */
function runStageLabel(job: AutopilotJobInternal): string | null {
  const active = job.stages.find((s) => s.status === 'active')
  if (active?.detail) return active.detail
  const errored = job.stages.find((s) => s.status === 'error')
  if (errored?.detail) return errored.detail
  for (let i = job.stages.length - 1; i >= 0; i--) {
    const detail = job.stages[i]?.detail
    if (detail) return detail
  }
  return null
}

/** One lean row for the ?list=1 dashboard feed. Additive only — the ?id=
 *  single-run snapshot below is untouched; this reads the SAME job fields
 *  the snapshot exposes (stage details, live.images, artifacts.video URLs,
 *  publish state). */
interface RunSummary {
  id: string
  status: AutopilotJobInternal['status']
  imageSource: string
  createdAt: number
  doneAt: number | null
  stageLabel: string | null
  imagesCompleted: number
  imagesTotal: number
  error: string | null
  /** Finished runs: EXACTLY the artifacts.video.fileUrl the ?id= snapshot
   *  returns (built by runVideoStage: /api/video/file?jobId=…). */
  videoUrl: string | null
  /** The video-stage job id — lets the dashboard link this run to its
   *  ScheduledUpload row (videoJobId) for dedup. */
  videoJobId: string | null
  publishStatus: string | null
  publishTitle: string | null
  uploadId: string | null
}

function buildRunSummary(job: AutopilotJobInternal): RunSummary {
  const video = job.artifacts.video
  return {
    id: job.id,
    status: job.status,
    imageSource: job.settings.imageSource,
    createdAt: job.createdAt,
    doneAt: job.doneAt ?? null,
    stageLabel: runStageLabel(job),
    // Defensive: a legacy/corrupt row's live JSON may miss sub-objects —
    // degrade to zeros instead of 500ing the whole list.
    imagesCompleted: job.live?.images?.completed ?? 0,
    imagesTotal: job.live?.images?.total ?? 0,
    error: job.error ?? null,
    videoUrl: job.status === 'completed' && video ? video.fileUrl : null,
    videoJobId: video?.jobId ?? null,
    publishStatus: job.publish?.status ?? null,
    publishTitle: job.publish?.title ?? null,
    uploadId: job.publish?.uploadId ?? null
  }
}

export async function GET(req: NextRequest) {
  // Every read is scoped to the signed-in account.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredAutopilotJobs()

  // ── ?list=1 — recent in-memory runs for the dashboard "Your videos" feed ──
  // (Bug 3: after navigating away, finished runs were only discoverable via
  // the wizard's live screen, which forgets them after the 4h TTL.) The
  // ?id= single-run snapshot below is UNCHANGED.
  if (req.nextUrl.searchParams.get('list') === '1') {
    // Memory first, then SQLite rows the process lost (restart) — dedup by
    // id, memory wins. Terminal DB rows keep showing in "Your videos" for
    // 24h even after restarts; non-terminal rows show their saved stage
    // until the recovery scheduler re-drives them.
    const memJobs = [...autopilotJobs.values()]
      .filter((j) => j.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
    const memIds = new Set(memJobs.map((j) => j.id))
    const dbJobs = (await loadAllRunRows()).filter((j) => !memIds.has(j.id) && j.userId === userId)
    const jobs = [...memJobs, ...dbJobs]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 25)
    const summaries = jobs.map(buildRunSummary)

    // youtubeUrl: job.publish carries the ScheduledUpload row id (uploadId)
    // — resolve the real YouTube link in ONE prisma query for the whole page
    // (best-effort; the link also lives on the row the history endpoint
    // serves, so a miss here just shows it on the upload card instead).
    const uploadIds = summaries
      .map((s) => s.uploadId)
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
    const urlById = new Map<string, string>()
    if (uploadIds.length > 0) {
      try {
        const rows = await db.scheduledUpload.findMany({
          where: { id: { in: uploadIds }, userId },
          select: { id: true, youtubeUrl: true }
        })
        for (const row of rows) {
          if (row.youtubeUrl) urlById.set(row.id, row.youtubeUrl)
        }
      } catch {
        /* best-effort — youtubeUrl stays null */
      }
    }
    const runs = summaries.map((s) => ({
      ...s,
      youtubeUrl: s.uploadId ? (urlById.get(s.uploadId) ?? null) : null
    }))
    return NextResponse.json({ ok: true, runs })
  }

  // ── ?byVideoJobId= — resolve a run from its VIDEO-ASSEMBLY job id ──────
  // AUDIT fix (C1): the Projects page's scheduled-upload cards carry
  // videoJobId; the Build page polls id=<RUN id>. Resolving here (instead
  // of 404 "expired") makes "Open project" land on the real build screen.
  const byVideoJobId = req.nextUrl.searchParams.get('byVideoJobId')
  let id = req.nextUrl.searchParams.get('id')
  if (!id && byVideoJobId) {
    id = await resolveRunIdByVideoJobId(userId, byVideoJobId)
    if (!id) {
      return NextResponse.json(
        { error: 'No run found for that video job (it may have been pruned after 24 hours).' },
        { status: 404 }
      )
    }
  }
  if (!id) {
    return NextResponse.json({ error: 'Missing id query param.' }, { status: 400 })
  }
  let job = getAutopilotJob(id)
  if (!job) {
    // ── SQLite revival: the in-memory run is gone (server restarted / the
    // 4-12h TTL swept it), but the run's brain lives in the AutopilotRun
    // row. Revive it so the wizard's saved runId NEVER 404s — the recovery
    // scheduler re-drives non-terminal revivals within 30s. This kills the
    // morning-after "Your script back to wizard please try again".
    const revived = await loadRunRow(id)
    if (revived) {
      // The revived object is a THROWAWAY (NOT registered in the live Map —
      // only actively-driven runs live there); the recovery scheduler owns
      // re-driving non-terminal rows.
      job = revived
      console.log(
        `[autopilot ${id}] REVIVED from SQLite for a snapshot read (status=${job.status}) — the in-memory copy was lost to a restart/TTL`
      )
    }
  }
  if (!job) {
    return NextResponse.json(
      {
        error:
          'Autopilot run not found (it may have expired — finished runs are kept 4 hours, Flow-handoff runs 12 hours).'
      },
      { status: 404 }
    )
  }

  // Ownership: a run is ONLY ever served to the account that created it.
  if (job.userId !== userId) {
    return NextResponse.json(
      { error: 'This run belongs to a different account — sign in with the account that created it.' },
      { status: 404 }
    )
  }

  // ── RULE 4 (reconnection): step-level recovery state so the UI can show
  // "Reconnect / Resume Generation — continuing from image 16 of 20" and the
  // tests can prove a resumed run continued instead of restarting. Derived
  // from the persisted stages + slot statuses — no extra storage.
  const stepOrder: AutopilotStageKey[] = ['rewrite', 'voiceover', 'prompts', 'images', 'video']
  const stageByKey = new Map(job.stages.map((s) => [s.key, s]))
  const completedSteps = stepOrder.filter((k) => stageByKey.get(k)?.status === 'done')
  const activeStep = job.stages.find((s) => s.status === 'active')?.key ?? null
  const pendingSteps = stepOrder.filter(
    (k) => (stageByKey.get(k)?.status ?? 'pending') === 'pending' && !completedSteps.includes(k)
  )
  const slots = job.live?.images?.slots ?? []
  const nextPendingSlot = slots.findIndex((s) => s.status === 'pending')
  const nextAssetIndex =
    job.live?.images?.total && job.live.images.total > 0
      ? nextPendingSlot >= 0
        ? nextPendingSlot
        : slots.filter((s) => s.status === 'done').length
      : null
  const snap: AutopilotSnapshot = {
    id: job.id,
    status: job.status,
    createdAt: job.createdAt,
    doneAt: job.doneAt,
    settings: job.settings,
    ...(job.publishPlan ? { publishPlan: job.publishPlan } : {}),
    ...(job.publish ? { publish: job.publish } : {}),
    office: job.office ?? [],
    stages: job.stages,
    live: job.live,
    artifacts: job.artifacts,
    failedStage: job.failedStage,
    error: job.error,
    ...(job.resumeAt != null ? { resumeAt: job.resumeAt } : {}),
    ...(job.quotaWaits != null ? { quotaWaits: job.quotaWaits } : {}),
    recovery: {
      generationJobId: job.id,
      currentStep: activeStep ?? (job.status === 'awaiting_images' ? 'images' : null),
      completedSteps,
      pendingSteps,
      generatedAssets: job.live?.images?.completed ?? 0,
      totalAssets: job.live?.images?.total ?? 0,
      nextAssetIndex,
      voiceoverStatus: stageByKey.get('voiceover')?.status ?? 'pending',
      renderStatus: stageByKey.get('video')?.status ?? 'pending',
      connectionStatus:
        job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'
          ? 'closed'
          : job.status === 'awaiting_images'
            ? 'paused'
            : 'connected'
    }
  }
  return NextResponse.json(snap)
}
