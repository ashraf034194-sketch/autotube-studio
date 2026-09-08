// ── AutoTube Flow Bridge auto-dispatch engine ─────────────────────────────────
//
// The missing "autopilot" half of the Google Flow handoff. When a run pauses
// in 'awaiting_images' and the Flow Bridge (mini-services/flow-bridge) is
// reachable, this engine:
//
//   1. walks the pending image slots in order,
//   2. sends each prompt to the bridge, which drives the REAL Flow UI in the
//      logged-in Chromium (or, in clearly-labelled simulation mode, produces
//      placeholder frames),
//   3. pulls the generated image bytes back and saves them into the slot via
//      saveFlowImage (ffmpeg JPEG normalization, exactly like manual uploads),
//   4. mirrors progress onto the autopilot job (the pause UI fills up live),
//   5. when every slot is filled, calls POST /api/autopilot/flow-finish
//      internally so video assembly resumes WITHOUT any user click.
//
// Flow has no public API and the bridge consumes the user's OWN logged-in
// Flow account at natural speed — nothing is bypassed. If the bridge is
// offline or not logged in, the run simply stays in 'awaiting_images' and
// the manual handoff (copy prompts → generate in Flow → upload) still works.

import { characterSearchTerms, getFlowImageJob, reviveImageJobFromRun, saveFlowImage } from '@/app/api/images/route'
import { POST as flowFinishPOST } from '@/app/api/autopilot/flow-finish/route'
import { mirrorToAutopilot } from '@/app/api/autopilot/flow-upload/route'
import { getFlowSettings } from '@/lib/flow-settings'
import { extractKeywordPairs } from '@/lib/keywords-local'
import { STAGE_LABELS_SEARCH } from '@/lib/autopilot/types'
import { startSearchAuto } from '@/lib/autopilot/search-auto'
import { veoGenerateImage, veoStatus, VeoError } from '@/lib/veo'
import {
  callRoute,
  getAutopilotJob,
  INTERNAL_BASE,
  jsonPOST,
  logOfficeEvent,
  type AutopilotJobInternal
} from '@/lib/autopilot/store'
import {
  bridgeAgentConfigGet,
  bridgeBatchStart,
  bridgeBatchStartV2,
  bridgeBatchStatus,
  bridgeControl,
  bridgeEnqueue,
  bridgeImage,
  bridgeJobStatus,
  bridgeTask,
  bridgeV2Queue,
  getBridgeStatus,
  type BridgeBatchStatus
} from '@/lib/flow-bridge'

export interface FlowAutoLogEntry {
  t: number
  msg: string
}

export type FlowAutoStatus =
  | 'starting'
  | 'running'
  | 'completed'
  | 'partial'
  | 'error'
  | 'stopped'

export interface FlowAutoRun {
  autopilotId: string
  imageJobId: string
  status: FlowAutoStatus
  /** 'veo' = the VEO/Gemini API path (direct generation, no Flow browser).
   *  The classic bridge modes stay: 'real' | 'simulation' | 'unknown'. */
  mode: 'real' | 'simulation' | 'unknown' | 'veo'
  total: number
  doneCount: number
  failedCount: number
  currentSlot: number | null
  currentPrompt: string | null
  lastError: string | null
  logs: FlowAutoLogEntry[]
  startedAt: number
  doneAt: number | null
  stopRequested: boolean
  finishing: boolean
  /** Per-slot failure budget — a slot that keeps failing is marked error and
   *  skipped instead of re-enqueueing forever (live-observed infinite loop). */
  slotAttempts: Map<number, number>
  /** RAPID-FIRE BATCH (Task 34): last time the bridge refused a batch start
   *  (older bridge / busy / auth) — throttles re-attempts for 60s while the
   *  sequential fallback keeps working. */
  batchRefusedAt?: number
  /** HANDS-OFF FALLBACK: the real-photos fallback already fired for this run
   *  (guards against retry loops once the image job switched to search mode). */
  fallbackTried?: boolean
}

/** One auto-run per autopilot job (key = autopilotId). Cached on globalThis
 *  so HMR module re-evaluation cannot fork the state across routes. */
const gAuto = globalThis as unknown as { __flowAutoRuns?: Map<string, FlowAutoRun> }
export const flowAutoRuns: Map<string, FlowAutoRun> = (gAuto.__flowAutoRuns ??=
  new Map<string, FlowAutoRun>())

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Keep finished auto-runs around for 1 hour so the UI can show the outcome. */
const AUTO_RUN_TTL_MS = 60 * 60 * 1000
export function cleanupExpiredAutoRuns(): void {
  const now = Date.now()
  for (const [id, run] of flowAutoRuns) {
    if (run.status !== 'running' && run.status !== 'starting' && run.doneAt && now - run.doneAt > AUTO_RUN_TTL_MS) {
      flowAutoRuns.delete(id)
    }
  }
}

function log(run: FlowAutoRun, msg: string): void {
  run.logs.push({ t: Date.now(), msg })
  if (run.logs.length > 100) run.logs.shift()
  console.log(`[flow-auto ${run.autopilotId.slice(0, 8)}] ${msg}`)
}

/** Per-slot failure budget: after 3 failures the slot is marked error so the
 *  engine moves on (the hands-off fallback later fills it with real photos).
 *  Without this the worker re-enqueues the SAME pending slot forever — the
 *  live-observed infinite loop that ground one slot 12+ times. */
function budgetSlotFailure(
  run: FlowAutoRun,
  imageJob: NonNullable<ReturnType<typeof getFlowImageJob>>,
  index: number
): void {
  const attempts = (run.slotAttempts.get(index) ?? 0) + 1
  run.slotAttempts.set(index, attempts)
  if (attempts >= 3) {
    const slot = imageJob.slots.find((s) => s.index === index)
    if (slot && slot.status === 'pending') {
      slot.status = 'error'
      slot.error = `Generation failed ${attempts} times — ${(run.lastError ?? 'unknown error').slice(0, 120)}`
    }
    log(run, `Slot ${index + 1}: failed ${attempts} times — marked failed, moving on (real photos will cover it).`)
  }
}

export function getFlowAutoRun(autopilotId: string): FlowAutoRun | undefined {
  return flowAutoRuns.get(autopilotId)
}

/** Public shape for GET /api/flow-bridge/auto (no internal flags). */
export function serializeRun(run: FlowAutoRun): Record<string, unknown> {
  return {
    autopilotId: run.autopilotId,
    status: run.status,
    mode: run.mode,
    total: run.total,
    doneCount: run.doneCount,
    failedCount: run.failedCount,
    currentSlot: run.currentSlot,
    currentPrompt: run.currentPrompt,
    lastError: run.lastError,
    logs: run.logs.slice(-12),
    startedAt: run.startedAt,
    doneAt: run.doneAt,
    finishing: run.finishing
  }
}

/**
 * Start (or re-attach to) the auto-generation engine for an awaiting run.
 * Validates everything up-front so failures come back as actionable errors.
 */
export async function startFlowAuto(
  autopilotId: string
): Promise<{ ok: boolean; error?: string; alreadyRunning?: boolean }> {
  cleanupExpiredAutoRuns()

  const existing = flowAutoRuns.get(autopilotId)
  if (existing && (existing.status === 'running' || existing.status === 'starting')) {
    return { ok: true, alreadyRunning: true }
  }

  const job = getAutopilotJob(autopilotId)
  if (!job) return { ok: false, error: 'Autopilot run not found (it may have expired).' }
  if (job.status !== 'awaiting_images') {
    return { ok: false, error: `This run is not waiting for images (status: ${job.status}).` }
  }
  if (!job.live.images.jobId) return { ok: false, error: 'This run has no image job.' }
  let imageJob = getFlowImageJob(job.live.images.jobId)
  if (!imageJob && (job.live.images.prompts?.length ?? 0) > 0) {
    // RESTART-SAFE REVIVAL: the in-memory image job died with the process,
    // but the run row carries the prompts + slot statuses (received images
    // are on disk). Rebuild it instead of refusing — the run resumes exactly
    // at the image stage, no remake, no duplicated history.
    try {
      if (reviveImageJobFromRun(job)) {
        imageJob = getFlowImageJob(job.live.images.jobId) ?? undefined
        console.log(
          `[flow-auto] image job ${job.live.images.jobId} revived from the run row (restart-safe resume).`
        )
      }
    } catch {
      /* fall through to the honest refusal below */
    }
  }
  if (!imageJob || !imageJob.prompts || imageJob.status !== 'awaiting') {
    return { ok: false, error: 'The image job is not ready for generation (prompts missing).' }
  }

  // A restart (e.g. after the studio was reconnected) retries the slots the
  // previous attempt marked failed — reset them so the engine walks them.
  for (const slot of imageJob.slots) {
    if (slot.status === 'error') {
      slot.status = 'pending'
      slot.error = undefined
    }
  }

  // ── VEO API PATH (owner request 2026-10: "VEO ki integration images
  // generation k liye — API key bad ma add karen gy") ──
  // When a VEO/Gemini API key is configured (db/veo-config.json), images
  // generate DIRECTLY through the API — the Flow bridge (browser, Google
  // login, cookie dance) is not needed at all. No key yet → the classic
  // bridge gates below apply completely unchanged.
  const veo = veoStatus()
  let status: Awaited<ReturnType<typeof getBridgeStatus>> | null = null
  if (!veo.active) {
    status = await getBridgeStatus()
    if (!status.ok || status.offline) {
      return {
        ok: false,
        error:
          'Flow Bridge is offline — run `bun run dev` inside mini-services/flow-bridge (this machine), or use the manual handoff below.'
      }
    }

    // LOGIN GATE (strict AI mode): a bridge that is UP but not logged
    // into Google Flow must NOT grind through per-slot failures — reject
    // here so the callers keep the run HONESTLY PAUSED for the one-time
    // Google Flow connection. Simulation mode needs no login.
    if ((status.mode ?? 'real') !== 'simulation' && status.loginState !== 'ready') {
      return {
        ok: false,
        error:
          'Google login required — the AI studio is not connected right now. Connect Google Flow once (about 2 minutes) and this run resumes automatically. Strict AI mode: real photos are never substituted.'
      }
    }
  }

  const run: FlowAutoRun = {
    autopilotId,
    imageJobId: job.live.images.jobId,
    status: 'starting',
    mode: veo.active ? 'veo' : (status?.mode ?? 'unknown'),
    total: imageJob.total,
    doneCount: 0,
    failedCount: 0,
    currentSlot: null,
    currentPrompt: null,
    lastError: null,
    logs: [],
    startedAt: Date.now(),
    doneAt: null,
    stopRequested: false,
    finishing: false,
    slotAttempts: new Map<number, number>()
  }

  // ── ONE LIVE ENGINE PER STUDIO (owner rule 2026-09-08: "flow agents
  //  porani history use kar rahe hain") ── live-observed: an OLDER paused
  //  run's engine kept firing its OLD prompts alongside the newest run —
  //  two engines fought over the single Flow agent and the bridge's queue
  //  interleaved their batches (old prompts regenerating). A new engine
  //  start now stops every OTHER engine first: the newest run owns the
  //  Flow agent, full stop.
  for (const [otherId, other] of flowAutoRuns) {
    if (otherId === autopilotId) continue
    if (other.status === 'running' || other.status === 'starting') {
      other.stopRequested = true
      console.log(
        `[flow-auto] stopping the OLDER image engine of run ${otherId} — one Flow agent engine at a time (no old-history mixing).`
      )
    }
  }

  flowAutoRuns.set(autopilotId, run)
  log(run, `Engine started — ${run.total} slots, bridge mode "${run.mode}".`)
  void worker(run)
  return { ok: true }
}

export function stopFlowAuto(autopilotId: string): { ok: boolean; error?: string } {
  const run = flowAutoRuns.get(autopilotId)
  if (!run) return { ok: false, error: 'No auto-generation run for this job.' }
  if (run.status !== 'running' && run.status !== 'starting') {
    return { ok: false, error: `The auto-run already finished (${run.status}).` }
  }
  run.stopRequested = true
  log(run, 'Stop requested — halting after the current image.')
  return { ok: true }
}

// ── worker ───────────────────────────────────────────────────────────────────

/** Shared pause-state guard: the autopilot job must still be awaiting images. */
function runContext(
  run: FlowAutoRun
): {
  job: AutopilotJobInternal
  imageJob: NonNullable<ReturnType<typeof getFlowImageJob>>
} | null {
  const job = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
  if (!job || job.status !== 'awaiting_images') {
    log(run, 'The autopilot job left the awaiting state — engine halting.')
    run.status = 'stopped'
    return null
  }
  const imageJob = getFlowImageJob(run.imageJobId)
  if (!imageJob) {
    run.status = 'error'
    run.lastError = 'The image job expired while auto-generating.'
    return null
  }
  return { job, imageJob }
}

/**
 * STRICT 20-AT-A-TIME BATCH ENGINE (owner workflow, 2026-09-08) —
 * "Ava or Rex mil kar kaam karen ge" (Ava and Rex work TOGETHER).
 *
 * The owner's exact manual workflow, enforced app-side:
 *   • Ava hands Rex EXACTLY ONE batch of prompts (batchSize, default 20 —
 *     read live from the bridge's Agent config so the knob stays in one place).
 *     Rex never gets more than one batch at a time — the Flow load stays low.
 *   • Rex enables Flow's Agent mode and submits the WHOLE BLOCK at once
 *     (one prompt per line) — EXACTLY those 20 images, never more; the
 *     bridge's agent engine retries broken tiles within the batch.
 *   • As each image lands it is saved and mirrored instantly — the batch's
 *     images show up in "Received images (hover to remove)" continuously.
 *   • The moment the batch resolves, Rex announces "Batch N complete —
 *     X/Y images received" in the office feed, and only THEN does Ava hand
 *     over the next batch.
 *   • Failed/unresolved images REJOIN the next batch (the owner's rule:
 *     a failed image must be regenerated no matter what) until the honest
 *     per-slot budget (3 rounds) marks them failed — no infinite loops.
 *
 * Returns true when the batch path ran (win or lose — the run's outcome is
 * decided by the shared finalization), false when the bridge refused and the
 * caller should fall back to one-by-one generation.
 */
async function startBatchEngine(
  run: FlowAutoRun,
  imageJob: NonNullable<ReturnType<typeof getFlowImageJob>>,
  pendingSlots: Array<{ index: number }>
): Promise<boolean> {
  // Throttle re-attempts after a refusal (older bridge / busy / auth).
  if (run.batchRefusedAt && Date.now() - run.batchRefusedAt < 60_000) return false

  // The owner's batch size (20) — read live from the bridge Agent config so
  // the studio knob stays the single source of truth. Falls back to 20 when
  // the bridge is unreachable; clamped to 1..100 like the bridge does.
  let size = 20
  try {
    const cfg = await bridgeAgentConfigGet()
    if (cfg.ok && cfg.config && Number.isFinite(cfg.config.batchSize)) {
      size = Math.min(100, Math.max(1, Math.round(cfg.config.batchSize)))
    }
  } catch {
    /* unreachable bridge — the start call below reports it honestly */
  }

  // The work queue: pending slots in order. Failed slots rejoin the tail
  // after each batch (hard retry), so `queue` is dynamic — but a slot only
  // gets 3 rounds before budgetSlotFailure marks it honestly failed.
  const queue: Array<{ index: number }> = pendingSlots.map((s) => ({ index: s.index }))
  const initialBatches = Math.max(1, Math.ceil(queue.length / size))
  let batchNo = 0
  let refused = false

  while (queue.length > 0) {
    if (run.stopRequested) break
    const ctx = runContext(run)
    if (!ctx) break
    const { imageJob: ij } = ctx

    // STALE-WATCHER GUARD: a newer engine start REPLACED this run in the
    // registry — stop silently (no error narration, no browser close).
    if (flowAutoRuns.get(run.autopilotId) !== run) {
      log(run, 'A newer engine instance took over this run — old batch engine stops.')
      return true
    }

    // ── Ava hands Rex EXACTLY ONE batch ──
    const batchSlots = queue.splice(0, size)
    batchNo++
    const items = batchSlots
      .map((slot) => ({
        id: `${run.imageJobId}-${slot.index}`,
        index: slot.index,
        prompt: ij.prompts[slot.index] ?? ''
      }))
      .filter((it) => it.prompt.length > 0)

    // A batch with a single prompt is handled faster one-by-one — hand the
    // slot back and let the sequential fallback do it (matches the old rule).
    if (items.length < 2 && batchNo === 1 && queue.length === 0) {
      queue.push(...batchSlots)
      return false
    }
    if (items.length === 0) {
      // Every prompt in this slice was empty — mark them honestly failed
      // (same story the one-by-one path tells for a no-prompt slot).
      for (const slot of batchSlots) {
        const s = ij.slots.find((x) => x.index === slot.index)
        if (s && s.status === 'pending') {
          s.status = 'error'
          s.error = 'No prompt was written for this slot.'
        }
      }
      continue
    }

    const retryTag = batchNo > initialBatches ? ' (retry round)' : ''
    log(
      run,
      `Ava → Rex: Batch ${batchNo}/${initialBatches}${retryTag} — handing ${items.length} prompt${items.length === 1 ? '' : 's'} to the Flow Agent (Agent mode ON, whole block at once).`
    )
    // The handoff event rides REX's desk so the office's flying-paper
    // animation departs AVA's desk and lands on REX's (the visual story of
    // "Ava or Rex mil kar kaam karen ge").
    logOfficeEvent(
      ctx.job,
      'images',
      'handoff',
      `Ava → Rex: batch ${batchNo}/${initialBatches} — ${items.length} prompt${items.length === 1 ? '' : 's'} written, handed to Rex (Flow Agent ON, exactly ${items.length} image${items.length === 1 ? '' : 's'}).`
    )

    // ── Fire THIS batch only (one V2 job per batch) ──
    const r = await bridgeBatchStartV2(items.map(({ id, prompt }) => ({ id, prompt })))
    if (!r.ok || !r.jobId) {
      // LEGACY path (pre-v2 bridge): the old in-memory batch — same strict
      // one-batch pacing, watched via bridgeBatchStatus.
      let legacyOk = false
      try {
        const legacy = await bridgeBatchStart(items.map(({ id, prompt }) => ({ id, prompt })))
        legacyOk = legacy.ok
      } catch {
        legacyOk = false
      }
      if (!legacyOk) {
        run.batchRefusedAt = Date.now()
        refused = true
        log(
          run,
          `Rapid-fire batch unavailable (${r.error ?? 'bridge refused'}) — remaining ${queue.length + items.length} slot${queue.length + items.length === 1 ? '' : 's'} generate one-by-one.`
        )
        queue.unshift(...batchSlots) // give the slots back to the one-by-one path
        break
      }
    }

    run.currentSlot = null
    run.currentPrompt = null

    // ─│ Per-batch watcher ─│ (shared with the old engine: item
    // resolution, zero-product backstop, login/rejection death handling)
    const jobId = r.jobId ?? null
    const resolvedDone = new Set<string>()
    const resolvedGone = new Set<string>() // error / saved-failed / run-moved-on
    let sampleItemError: string | null = null // first tile's words (all-failed story)
    const batchDeadline =
      Date.now() +
      (run.mode === 'simulation'
        ? Math.max(5 * 60_000, 10_000 * items.length)
        : Math.max(25 * 60_000, 25_000 * items.length + 5 * 60_000))
    let pollFails = 0
    // ZERO-PRODUCTIVITY BACKSTOP (defense-in-depth for older bridges): the
    // batch is executing but ZERO images have landed → cut it short so the
    // honest strict-mode pause engages instead of grinding the whole budget.
    const ZERO_PRODUCT_MS = 7 * 60_000
    let activeSince: number | null = null

    for (;;) {
      if (run.stopRequested) break
      const wctx = runContext(run)
      if (!wctx) break
      const { imageJob: wij } = wctx

      if (flowAutoRuns.get(run.autopilotId) !== run) {
        log(run, 'A newer engine instance took over this run — old watcher stops (no error, no browser close).')
        return true
      }

      // V2: poll the persistent JOB; legacy: the in-memory batch. Shapes are
      // adapted so the item handling below is shared verbatim.
      let bst: BridgeBatchStatus
      if (jobId) {
        const v2 = await bridgeJobStatus(jobId)
        const terminal = ['done', 'error', 'stalled', 'canceled'].includes(v2.phase ?? '')
        bst = {
          ok: v2.ok,
          active: v2.ok && !terminal,
          phase: v2.phase,
          total: v2.total,
          submitted: v2.submitted,
          done: v2.done,
          failed: v2.failed,
          error: v2.error ?? null,
          stalled: v2.stalled,
          items: v2.items,
          batches: v2.batches ?? null
        }
      } else {
        bst = await bridgeBatchStatus()
      }
      if (!bst.ok) {
        pollFails++
        const offline = await getBridgeStatus()
        if (!offline.ok || offline.offline) {
          run.status = 'error'
          run.lastError =
            'Flow Bridge went offline mid-batch — remaining slots stay pending (manual upload still works).'
          break
        }
        if (pollFails >= 5) {
          run.status = 'error'
          run.lastError = bst.error ?? 'Lost track of the rapid-fire batch.'
          break
        }
      } else {
        pollFails = 0
        const phase = bst.phase ?? ''
        if (phase === 'starting' || phase === 'submitting' || phase === 'collecting') {
          if (activeSince === null) activeSince = Date.now()
        } else {
          activeSince = null // queued/idle — not executing this job yet
        }
        if (
          activeSince !== null &&
          (bst.done ?? 0) === 0 &&
          run.doneCount === 0 &&
          Date.now() - activeSince > ZERO_PRODUCT_MS
        ) {
          run.status = 'error'
          run.lastError =
            'Generation stalled with zero images — the Flow session may have ended OR Google is blocking generations from this account. This run stays paused for AI images (strict AI mode); check the AI studio connection.'
          log(
            run,
            `ZERO images after ${Math.round(ZERO_PRODUCT_MS / 60_000)} minutes of execution — the run stays paused (strict AI mode).`
          )
          break
        }
        const statusMap = new Map((bst.items ?? []).map((i) => [i.id, i]))
        for (const it of items) {
          if (resolvedDone.has(it.id) || resolvedGone.has(it.id)) continue
          const item = statusMap.get(it.id)
          if (!item) continue

          if (item.status === 'done') {
            const bytes = await bridgeImage(it.id)
            const jobNow = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
            if (bytes && jobNow && jobNow.status === 'awaiting_images') {
              const save = await saveFlowImage(
                run.imageJobId,
                it.index,
                bytes,
                `flow-bridge-${it.index + 1}.png`
              )
              if (save.ok) {
                resolvedDone.add(it.id)
                run.doneCount++
                wij.currentLabel = `Batch ${batchNo}/${initialBatches}${retryTag} — Rex: Flow Agent generating — ${wij.completed}/${wij.total} AI images landed`
                mirrorToAutopilot(jobNow, 'bridge')
                log(run, `Slot ${it.index + 1}/${run.total} — image landed and saved (batch ${batchNo}).`)
              } else {
                resolvedGone.add(it.id)
                run.failedCount++
                run.lastError = save.error || 'Saving the image failed.'
                log(run, `Slot ${it.index + 1}: save failed — ${run.lastError}`)
              }
            } else if (jobNow && jobNow.status !== 'awaiting_images') {
              resolvedGone.add(it.id) // run moved on — runContext halts next tick
            }
            // bytes temporarily unavailable → retry on the next poll (rare)
          } else if (item.status === 'error') {
            resolvedGone.add(it.id)
            run.failedCount++
            const errText = item.error ?? 'Generation failed in the batch.'
            if (!sampleItemError) sampleItemError = errText
            run.lastError = errText
            log(run, `Slot ${it.index + 1}: ${errText}`)
          }
        }

        // Batch lifecycle ended (all images landed / failed / stalled)?
        if (
          bst.phase === 'done' ||
          bst.phase === 'error' ||
          bst.phase === 'stalled' ||
          bst.phase === 'canceled' ||
          bst.active === false
        ) {
          if (bst.error) {
            run.lastError = bst.error
            if (/login required|prompt box was not found|may not be secure|session ended/i.test(bst.error)) {
              run.status = 'error'
              log(run, `Batch died — ${bst.error}`)
            } else if (
              /rejected this generation|unusual activity|failed to generate|sorry,|generation failed/i.test(
                bst.error
              )
            ) {
              // GOOGLE REJECTION: the session is FINE — Google refused the
              // generation itself (per-job flavor, live-observed: "Failed
              // Sorry, this video failed to generate"). Surface Google's own
              // words; strict mode.
              run.status = 'error'
              log(run, `Google rejected the generation — ${bst.error}`)
            } else if ((bst.stalled === true || bst.phase === 'stalled') && run.doneCount === 0) {
              run.lastError =
                'Generation stalled with zero images — the Flow session may have ended OR Google is blocking generations from this account. This run stays paused for AI images (strict AI mode); check the AI studio connection.'
              run.status = 'error'
              log(run, `Batch stalled with zero images — ${bst.error}`)
            } else if (resolvedDone.size === 0 && run.doneCount === 0) {
              // ZERO-PROGRESS JOB ERROR (feed-spam root cause, live-observed
              // 2026-09-09): "Flow's Agent composer was not found or the
              // block did not land" matched NONE of the death patterns, so
              // the engine fell through to "Batch N complete — 0/20
              // requeued" and burned EVERY remaining batch in minutes,
              // announcing each one — while nothing could ever land. When a
              // job-level error ends a batch with ZERO images ever received,
              // pause strictly instead; the next engine start (user connect /
              // watchdog) owns the retry.
              run.status = 'error'
              log(run, `Batch died with zero images — ${bst.error}`)
            }
          }
          break
        }
      }

      if (resolvedDone.size + resolvedGone.size >= items.length) break // every item accounted for
      if (Date.now() > batchDeadline) {
        log(run, `Batch ${batchNo} deadline reached — unresolved slots rejoin the next batch (hard retry).`)
        break
      }
      await sleep(1500)
    }

    // ─│ Rex announces: "Batch N complete" ─│
    const received = resolvedDone.size
    if (
      run.status !== 'error' &&
      received === 0 &&
      resolvedGone.size >= items.length &&
      run.doneCount === 0 &&
      sampleItemError
    ) {
      // EVERY tile failed with ZERO images ever landing and no job-level
      // error (per-tile Google rejections, live-observed: "Sorry, this
      // video failed to generate" × 20). The retry ladder would announce
      // every remaining batch for nothing — Google is refusing this
      // account's generations right now. Strict pause with Google's own
      // words; the hard-retry resumes when the account recovers (next
      // engine start).
      run.status = 'error'
      run.lastError = sampleItemError
      log(run, `Batch ${batchNo} failed with zero images — ${sampleItemError}`)
    }
    if (run.status !== 'error') {
      const missing = items.length - received
      log(
        run,
        `Rex: Batch ${batchNo} complete — ${received}/${items.length} images received${missing > 0 ? ` · ${missing} will regenerate in the next batch` : ''}.`
      )
      logOfficeEvent(
        ctx.job,
        'images',
        'done',
        `Rex: batch ${batchNo} complete — ${received}/${items.length} images received${missing > 0 ? `, ${missing} requeued for regeneration` : ''}.`
      )
    }

    // HARD RETRY (owner rule: a failed image must be regenerated no matter
    // what): every unresolved item rejoins the queue as a fresh round. The
    // per-slot budget (budgetSlotFailure, 3 rounds) is the honest cap — a
    // slot that keeps failing is marked error so the run can finish.
    const unresolved = items.filter((it) => !resolvedDone.has(it.id))
    for (const it of unresolved) {
      if (run.status === 'error') break
      budgetSlotFailure(run, ij, it.index)
      const slot = ij.slots.find((s) => s.index === it.index)
      if (slot && slot.status === 'pending') queue.push({ index: it.index })
    }

    // A run-level error (login death / Google rejection / stall) ends the
    // whole engine — strict mode: the run waits for the user, honestly.
    if (run.status === 'error') break
  }

  // Refused → the remaining queue slots go back to the worker's one-by-one
  // path (it re-reads the still-pending slots fresh on every iteration).
  return !refused
}

/**
 * VEO API ENGINE (owner request 2026-10: "VEO ki integration images
 * generation k liye") — the DIRECT generation path.
 *
 * When a VEO/Gemini API key is configured (db/veo-config.json), Rex
 * generates through the API instead of driving the Flow browser: no login,
 * no cookie dance, no Agent-mode clicking. The owner's batch narrative is
 * preserved exactly — Ava hands Rex ONE batch of prompts (same batch size
 * knob), images land in the slots as they arrive (save → mirror → log), Rex
 * announces "Batch N complete — X/Y images received (VEO API)", failed
 * images rejoin the next batch (hard retry), and a slot that keeps failing
 * is marked honestly after its 3-round budget.
 *
 * Returns true when the VEO path owned the run (win, partial or honest
 * error), false when the key is fatally broken AND a working Flow bridge
 * session exists — the caller then falls back to the classic paths.
 */
async function startVeoEngine(
  run: FlowAutoRun,
  imageJob: NonNullable<ReturnType<typeof getFlowImageJob>>,
  pendingSlots: Array<{ index: number }>
): Promise<boolean> {
  const st = veoStatus()
  if (!st.active) return false

  // Same batch size knob as the Flow agent (single source of truth). An
  // offline bridge simply means the default 20.
  let size = 20
  try {
    const cfg = await bridgeAgentConfigGet()
    if (cfg.ok && cfg.config && Number.isFinite(cfg.config.batchSize)) {
      size = Math.min(100, Math.max(1, Math.round(cfg.config.batchSize)))
    }
  } catch {
    /* bridge unreachable — VEO runs fine without it */
  }

  const queue: Array<{ index: number }> = pendingSlots.map((s) => ({ index: s.index }))
  const initialBatches = Math.max(1, Math.ceil(queue.length / size))
  const CONCURRENCY = 6 // parallel API calls inside one batch
  let batchNo = 0
  let consecutiveZero = 0

  log(
    run,
    `VEO API active (${st.model}) — ${queue.length} image${queue.length === 1 ? '' : 's'} generate directly, no Flow browser needed.`
  )

  while (queue.length > 0) {
    if (run.stopRequested) break
    const ctx = runContext(run)
    if (!ctx) break
    const { imageJob: ij, job } = ctx

    // STALE-WATCHER GUARD (same rule as the batch engine).
    if (flowAutoRuns.get(run.autopilotId) !== run) {
      log(run, 'A newer engine instance took over this run — old VEO engine stops.')
      return true
    }

    // ── Ava hands Rex EXACTLY ONE batch ──
    const batchSlots = queue.splice(0, size)
    batchNo++
    const items = batchSlots
      .map((slot) => ({
        index: slot.index,
        prompt: ij.prompts[slot.index] ?? ''
      }))
      .filter((it) => it.prompt.length > 0)
    if (items.length === 0) {
      for (const slot of batchSlots) {
        const s = ij.slots.find((x) => x.index === slot.index)
        if (s && s.status === 'pending') {
          s.status = 'error'
          s.error = 'No prompt was written for this slot.'
        }
      }
      continue
    }

    const retryTag = batchNo > initialBatches ? ' (retry round)' : ''
    log(
      run,
      `Ava → Rex: Batch ${batchNo}/${initialBatches}${retryTag} — ${items.length} prompt${items.length === 1 ? '' : 's'} to the VEO API (${st.model}).`
    )
    logOfficeEvent(
      job,
      'images',
      'handoff',
      `Ava → Rex: batch ${batchNo}/${initialBatches} — ${items.length} prompt${items.length === 1 ? '' : 's'} handed to Rex (VEO API ${st.model}, exactly ${items.length} image${items.length === 1 ? '' : 's'}).`
    )

    run.currentSlot = null
    run.currentPrompt = null

    // ── Rex generates the batch (parallel pool, one image per slot) ──
    let received = 0
    let fatalMsg: string | null = null
    let nextIdx = 0
    const pool = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      for (;;) {
        if (fatalMsg || run.stopRequested) return
        const i = nextIdx++
        if (i >= items.length) return
        const it = items[i]
        run.currentSlot = it.index
        let landed = false
        for (let attempt = 1; attempt <= 2 && !landed && !fatalMsg; attempt++) {
          try {
            const img = await veoGenerateImage(it.prompt)
            const jobNow = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
            if (!jobNow || jobNow.status !== 'awaiting_images') return // run moved on
            const save = await saveFlowImage(
              run.imageJobId,
              it.index,
              img.bytes,
              `veo-${it.index + 1}.png`
            )
            if (save.ok) {
              landed = true
              received++
              run.doneCount++
              mirrorToAutopilot(jobNow, 'veo')
              log(run, `Slot ${it.index + 1}/${run.total} — VEO API image generated and saved.`)
            } else {
              run.failedCount++
              run.lastError = save.error || 'Saving the image failed.'
              log(run, `Slot ${it.index + 1}: save failed — ${run.lastError}`)
            }
          } catch (err) {
            if (err instanceof VeoError && err.fatal) {
              fatalMsg = err.message
              return
            }
            const msg = err instanceof Error ? err.message : String(err)
            if (attempt >= 2) {
              run.failedCount++
              run.lastError = msg
              log(run, `Slot ${it.index + 1}: VEO API failed — ${msg.slice(0, 180)}`)
            } else {
              await sleep(2500) // transient blip (network/quota) — one retry
            }
          }
        }
        if (!landed) budgetSlotFailure(run, ij, it.index)
      }
    })
    await Promise.all(pool)
    run.currentSlot = null
    run.currentPrompt = null

    // ── FATAL KEY/MODEL ERROR — honest decision ──
    if (fatalMsg) {
      const bridge = await getBridgeStatus()
      if (
        bridge.ok &&
        !bridge.offline &&
        ((bridge.mode ?? 'real') === 'simulation' || bridge.loginState === 'ready')
      ) {
        log(
          run,
          `VEO API key problem — ${fatalMsg.slice(0, 160)} — falling back to the Flow bridge path for the remaining slots.`
        )
        return false // the classic paths take over honestly
      }
      run.status = 'error'
      run.lastError = `VEO API: ${fatalMsg.slice(0, 200)}`
      log(run, run.lastError)
      logOfficeEvent(
        job,
        'images',
        'error',
        `VEO API generation failed — ${fatalMsg.slice(0, 180)} (fix the key in the VEO API settings, or connect Google Flow and rerun).`
      )
      job.live.images.currentLabel = 'VEO API error — run paused for AI images (strict AI mode)'.slice(0, 240)
      return true
    }

    const unresolved = items.filter((it) => {
      const slot = ij.slots.find((s) => s.index === it.index)
      return !slot || slot.status === 'pending'
    })
    log(
      run,
      `Rex: Batch ${batchNo} complete — ${received}/${items.length} images received via the VEO API${unresolved.length > 0 ? `, ${unresolved.length} requeued for regeneration` : ''}.`
    )
    logOfficeEvent(
      job,
      'images',
      'done',
      `Rex: batch ${batchNo} complete — ${received}/${items.length} images received (VEO API)${unresolved.length > 0 ? `, ${unresolved.length} requeued` : ''}.`
    )

    // HARD RETRY (owner rule): unresolved slots rejoin the next batch — the
    // 3-round per-slot budget (budgetSlotFailure above) is the honest cap.
    for (const it of unresolved) queue.push({ index: it.index })

    // QUOTA GRIND GUARD: two consecutive zero-image batches (persistent
    // quota/429) — stop honestly instead of hammering the API for hours.
    if (received === 0) {
      consecutiveZero++
      if (consecutiveZero >= 2) {
        run.status = 'error'
        run.lastError = `VEO API generated no images for 2 batches in a row — ${(
          run.lastError ?? 'check the quota / key in Google AI Studio'
        ).slice(0, 180)}`
        log(run, run.lastError)
        return true
      }
    } else {
      consecutiveZero = 0
    }

    if (run.status === 'error') break
  }

  // Refused (fatal + bridge fallback) → false; otherwise the VEO engine
  // owned the run — the worker's shared finalization settles the outcome.
  return true
}

async function worker(run: FlowAutoRun): Promise<void> {
  try {
    run.status = 'running'
    for (;;) {
      if (run.stopRequested) break

      // STALE-WATCHER GUARD: a newer engine start replaced this instance —
      // exit silently (no error narration, no terminal side effects).
      if (flowAutoRuns.get(run.autopilotId) !== run) {
        log(run, 'A newer engine instance took over this run — this engine stops.')
        return
      }

      // The autopilot job must still be paused and waiting.
      const ctx = runContext(run)
      if (!ctx) break
      const { imageJob } = ctx

      const pendingSlots = imageJob.slots.filter((s) => s.status === 'pending')
      if (pendingSlots.length === 0) break // every slot filled — success path

      // ── VEO API PATH: key active → generate directly, no Flow browser.
      // Fatal key errors fall through to the classic paths (honest log) so
      // a working bridge session still finishes the run.
      if (veoStatus().active) {
        const veoRan = await startVeoEngine(run, imageJob, pendingSlots)
        if (veoRan) break // the VEO engine owned the run to its end
      }

      // ── RAPID-FIRE PATH (Task 34): 2+ pending slots → one parallel batch ──
      if (pendingSlots.length >= 2) {
        const batchRan = await startBatchEngine(run, imageJob, pendingSlots)
        if (batchRan) break // the batch watcher owned the run to its end
      }

      // ── SEQUENTIAL FALLBACK: one slot at a time (single leftover slot, or
      // the bridge refused the batch — older bridge / busy / throttled) ──
      const next = pendingSlots[0]
      const prompt = imageJob.prompts[next.index]
      if (!prompt) {
        run.failedCount++
        log(run, `Slot ${next.index + 1} has no prompt — skipping.`)
        // Mark it failed so we don't loop forever on a broken slot.
        const slot = imageJob.slots[next.index]
        slot.status = 'error'
        slot.error = 'No prompt was written for this slot.'
        continue
      }

      run.currentSlot = next.index
      run.currentPrompt = prompt
      // NOTE: no colons in the task id — the bridge extracts ids from URL
      // paths, and ":" gets percent-encoded there (img-…:0 became img-…%3A0).
      const taskId = `${run.imageJobId}-${next.index}`

      const enq = await bridgeEnqueue(taskId, prompt)
      if (!enq.ok) {
        run.failedCount++
        run.lastError = enq.error || 'The bridge refused the task.'
        log(run, `Slot ${next.index + 1}: enqueue failed — ${run.lastError}`)
        const st = await getBridgeStatus()
        if (!st.ok || st.offline) {
          run.status = 'error'
          run.lastError = 'Flow Bridge went offline — remaining slots stay pending (manual upload still works).'
          break
        }
        budgetSlotFailure(run, imageJob, next.index)
        continue
      }

      // Poll the bridge until this task resolves (per-task timeout).
      const perTaskTimeout = run.mode === 'simulation' ? 60_000 : 6 * 60_000
      const deadline = Date.now() + perTaskTimeout
      let taskDone = false
      let taskError: string | null = null
      for (;;) {
        if (run.stopRequested) break
        const t = await bridgeTask(taskId)
        if (!t.ok) {
          taskError = t.error || 'Lost track of the bridge task.'
          break
        }
        if (t.status === 'done') {
          taskDone = true
          break
        }
        if (t.status === 'error') {
          taskError = t.error || 'Generation failed in the bridge.'
          break
        }
        if (Date.now() > deadline) {
          taskError = 'Timed out waiting for the bridge task.'
          break
        }
        await sleep(1500)
      }

      if (taskDone) {
        const bytes = await bridgeImage(taskId)
        const jobNow = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
        if (bytes && jobNow && jobNow.status === 'awaiting_images') {
          const save = await saveFlowImage(
            run.imageJobId,
            next.index,
            bytes,
            `flow-bridge-${next.index + 1}.png`
          )
          if (save.ok) {
            run.doneCount++
            mirrorToAutopilot(jobNow, 'bridge')
            log(run, `Slot ${next.index + 1}/${run.total} — image generated and saved.`)
          } else {
            run.failedCount++
            run.lastError = save.error || 'Saving the image failed.'
            log(run, `Slot ${next.index + 1}: save failed — ${run.lastError}`)
          }
        } else if (!bytes) {
          run.failedCount++
          run.lastError = 'Could not download the image bytes from the bridge.'
          log(run, `Slot ${next.index + 1}: ${run.lastError}`)
        }
      } else if (taskError) {
        run.failedCount++
        run.lastError = taskError
        log(run, `Slot ${next.index + 1}: ${taskError}`)
        const st = await getBridgeStatus()
        if (!st.ok || st.offline) {
          run.status = 'error'
          run.lastError = 'Flow Bridge went offline mid-run — remaining slots stay pending (manual upload still works).'
          break
        }
        // Login-required in real mode is fatal for the rest of the batch —
        // no point failing every remaining slot with the same error. The
        // "prompt box not found" flavor is the SAME death when the browser
        // sits logged-OUT on the marketing page (loginState 'unknown' — never
        // 'needs-login'), so it is confirmed against the live bridge state.
        if (
          run.mode === 'real' &&
          /login required|login now|prompt box was not found|may not be secure|session ended/i.test(taskError)
        ) {
          const stLogin = await getBridgeStatus()
          if ((stLogin.mode ?? 'real') !== 'simulation' && stLogin.loginState !== 'ready') {
            run.status = 'error'
            run.lastError =
              'Google login required — the AI studio session ended mid-run. Reconnect Google Flow once and this run resumes automatically (strict AI mode: real photos are never substituted).'
            break
          }
        }
        budgetSlotFailure(run, imageJob, next.index)
      }

      run.currentSlot = null
      run.currentPrompt = null
    }

    // ── finalization ────────────────────────────────────────────────────────
    if (run.status === 'running') {
      const imageJob = getFlowImageJob(run.imageJobId)
      const job = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
      const completed = imageJob?.completed ?? 0
      const total = imageJob?.total ?? run.total

      if (imageJob && job && job.status === 'awaiting_images' && completed >= total && total > 0) {
        // FULL AUTOPILOT: every slot filled → resume video assembly now.
        run.finishing = true
        mirrorToAutopilot(job, 'bridge')
        log(run, `All ${completed} images generated — resuming video assembly automatically.`)
        const fin = await callRoute(
          flowFinishPOST,
          jsonPOST(
            `${INTERNAL_BASE}/api/autopilot/flow-finish`,
            { autopilotId: run.autopilotId },
            job.userId
          )
        )
        if (fin.ok) {
          run.status = 'completed'
          log(run, 'Video assembly resumed — the run is back to "running".')
        } else {
          run.status = 'error'
          run.lastError = String(fin.json.error ?? 'flow-finish failed.')
          log(run, `Auto-finish failed — ${run.lastError}`)
        }
        run.finishing = false
      } else if (run.stopRequested) {
        run.status = 'stopped'
        log(run, `Stopped — ${completed}/${total} images were generated. Press "Assemble video" or restart auto-generation.`)
      } else if (completed > 0) {
        run.status = 'partial'
        log(run, `${completed}/${total} AI images generated — the run waits for reconnection (strict AI mode) or manual handoff.`)
      } else {
        run.status = 'error'
        if (!run.lastError) run.lastError = 'No images were generated.'
      }
    }

    // ── HONEST TERMINAL REASON (2026-09 owner complaint) ──────────────────
    // A GOOGLE REJECTION ("Failed — We noticed some unusual activity…") is
    // NOT a connection problem — the session is alive. The office feed must
    // carry Google's own words so the user sees the REAL reason instead of
    // the old blanket (false) "session is not connected" story.
    if (run.status === 'error' && run.lastError && /rejected this generation|unusual activity/i.test(run.lastError)) {
      const jobForOffice = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
      if (jobForOffice) {
        logOfficeEvent(
          jobForOffice,
          'images',
          'error',
          `AI image generation was rejected by Google Flow — ${run.lastError.replace(/^Google Flow rejected this generation:\s*/i, '').slice(0, 200)} (the studio session is still connected; retry the run or check the account in Google Flow).`
        )
        jobForOffice.live.images.currentLabel = `Google Flow rejected the generation (unusual activity) — run paused for AI images (strict AI mode)`.slice(
          0,
          240
        )
      }
      log(run, 'Google Flow rejected the generation — the run stays paused (strict AI mode; no real-photo substitution).')
      return
    }

    // ── FALLBACK (login death OR unfinished slots) — EXPLICIT OPT-IN ONLY ──
    // STRICT AI MODE (owner rule 2026-09, default): whatever went wrong
    // (session died, Flow UI changed, generation keeps failing), the run
    // STAYS PAUSED for the Google Flow connection — real photos are NEVER
    // substituted silently. Only when the user EXPLICITLY re-enabled
    // autoFallback (db/flow-settings.json) are the remaining slots handed
    // to the Google-photos engine. Slots the engine marked 'error' are
    // reset to pending first — the photo engine walks pending slots only.
    // Runs the user stopped deliberately are left alone.
    if (
      !run.fallbackTried &&
      ((run.status === 'error' &&
        /login required|prompt box was not found|may not be secure|session ended/i.test(
          run.lastError ?? ''
        )) ||
        run.status === 'partial')
    ) {
      run.fallbackTried = true
      const jobForOffice = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
      const reason =
        run.status === 'partial'
          ? 'some AI images could not be generated'
          : (run.lastError ?? 'the AI studio stopped mid-run').slice(0, 90)
      try {
        const fb = await tryFlowFallback(run.autopilotId, reason)
        if (fb.ok) {
          run.status = 'stopped'
          run.lastError = null
          log(run, 'Photo engine took over (autoFallback explicitly ON) — the remaining slots are being filled with real photos.')
          if (jobForOffice) {
            logOfficeEvent(
              jobForOffice,
              'images',
              'info',
              'Photo engine took over (autoFallback is explicitly ON for this studio) — real Google photos are downloading for the remaining slots.'
            )
          }
          // The SEARCH run is now the live engine — drop this flow-run shell
          // from the registry so GET /api/flow-bridge/auto reports the search
          // run (with the honest "finishing with real photos" badge) instead.
          flowAutoRuns.delete(run.autopilotId)
        } else {
          // STRICT MODE (the default): no photo substitution — the run waits
          // for the Google Flow session. Honest narration everywhere; the
          // browser-side auto-start + recovery watchdog resume the AI engine
          // the moment the bridge is logged in again.
          log(
            run,
            'Strict AI mode — the run stays paused for the Google Flow session. Connect Google Flow once and it resumes automatically (no real photos are substituted).'
          )
          if (jobForOffice) {
            logOfficeEvent(
              jobForOffice,
              'images',
              'info',
              run.doneCount > 0
                ? `The AI studio stopped after ${run.doneCount} image(s) — this run is waiting for the Google Flow session to come back (strict AI mode: only AI images). Connect once and it resumes by itself.`
                : `The AI studio could not generate images — ${reason}. This run is waiting for Google Flow (strict AI mode: only AI images; connect once and it resumes by itself).`
            )
            jobForOffice.live.images.currentLabel = `Waiting for Google Flow — ${reason} (strict AI mode: only AI images; reconnect to resume)`.slice(0, 240)
          }
        }
      } catch (err) {
        log(run, `Fallback check failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  } catch (err) {
    run.status = 'error'
    run.lastError = err instanceof Error ? err.message : String(err)
    log(run, `Engine crashed — ${run.lastError}`)
  } finally {
    if (run.status === 'starting') run.status = 'stopped'
    run.currentSlot = null
    run.currentPrompt = null
    run.doneAt = Date.now()
    // The next stage (video assembly) needs the RAM that the bridge's Chromium
    // holds — close the background browser ONLY when the run actually
    // COMPLETED (assembly is about to start). On a strict pause / error /
    // partial the browser MUST STAY ALIVE: closing it (the old behavior)
    // murdered the bridge's live engine mid-batch the moment a STALE watcher
    // wound down (live-observed: "browser context closed" → zero-tile abort
    // → false dead-session diagnosis). The persistent profile keeps the
    // login either way; a later completed run re-frees the RAM.
    if (run.status === 'completed') {
      // CROSS-RUN SAFETY (live-observed browser murder): this run finished,
      // but ANOTHER run's engine may still be driving the bridge's Chromium
      // (the 6-image run completing closed the browser MID-BATCH of the
      // 235-image run → zombie 'submitting' job → merge spam). Only free
      // the RAM when no other engine run is live AND the bridge reports no
      // active queue job. The persistent profile keeps the login either way.
      let othersBusy = false
      for (const other of flowAutoRuns.values()) {
        if (other !== run && (other.status === 'running' || other.status === 'starting')) {
          othersBusy = true
          break
        }
      }
      if (!othersBusy) {
        try {
          const v2q = await bridgeV2Queue()
          if (v2q.ok && (v2q.queue?.active ?? 0) > 0) othersBusy = true
        } catch {
          /* bridge unreachable — closing is still safe */
        }
      }
      if (!othersBusy) void bridgeControl('close-browser').catch(() => {})
      else log(run, 'Another run is still using the AI studio browser — leaving it open.')
    }
  }
}

// ── Opt-in fallback: Flow run → real-photo search engine ────────────────────
//
// STRICT AI MODE (owner rule 2026-09, default OFF): a FLOW-source run whose
// bridge is not logged in (or offline) STAYS PAUSED and waits for the
// Google Flow connection — it is NEVER silently converted. tryFlowFallback
// only runs when the user EXPLICITLY re-enabled autoFallback
// (db/flow-settings.json). It converts the run's image job IN PLACE to
// search mode. CRITICAL (owner complaint "kon c images otha k add kar
// din"): the per-slot queries are derived from the ALREADY-WRITTEN,
// script-relevant AI PROMPTS (each prompt describes its exact scene —
// "a minimalist stickman figure observing the most exciting bet…"), NOT
// from a fresh generic keyword re-extraction that loses the script's
// meaning and fetches random stock photos. Slots stay untouched (pending
// slots get real photos; already-done AI slots stay). The character lock
// is re-anchored onto every query. Then the Google-photos fetch engine
// (src/lib/autopilot/search-auto.ts) starts.
export async function tryFlowFallback(
  autopilotId: string,
  reason: string
): Promise<{ ok: boolean; error?: string; fallback?: boolean }> {
  const settings = getFlowSettings()
  if (!settings.autoFallback) {
    return {
      ok: false,
      error: `${reason} — strict AI mode is ON (default): this run waits for the Google Flow connection instead of using real photos. Connect Google Flow once and it resumes automatically.`
    }
  }

  const job = getAutopilotJob(autopilotId)
  if (!job) return { ok: false, error: 'Autopilot run not found (it may have expired).' }
  if (job.status !== 'awaiting_images') {
    return { ok: false, error: `This run is not waiting for images (status: ${job.status}).` }
  }
  if (!job.live.images.jobId) return { ok: false, error: 'This run has no image job.' }
  const imageJob = getFlowImageJob(job.live.images.jobId)
  if (!imageJob) return { ok: false, error: 'The image job expired — nothing to fall back on.' }

  // Slots the engine marked 'error' are reset to pending first — the photo
  // engine walks pending slots only (moved here from the worker caller so
  // strict mode never even touches the slots).
  for (const slot of imageJob.slots) {
    if (slot.status === 'error') {
      slot.status = 'pending'
      slot.error = undefined
    }
  }

  // ── SCRIPT-RELEVANT QUERIES (owner complaint fix) ──────────────────────
  // The flow job already carries one full image prompt per slot, each
  // anchored to its exact narration chunk and written with the run's style
  // DNA + character lock. Compacting THOSE into short search queries keeps
  // the photos on-topic. The generic chunk-keyword extraction is only a
  // fallback for legacy jobs with no prompts.
  const is4k = job.settings.resolution === '4k'
  const lockTerms = imageJob.characterPrompt
    ? characterSearchTerms(imageJob.characterPrompt)
    : ''

  let primaries: string[]
  let alternates: string[]
  let characters: string[]
  let querySource: 'ai-prompts' | 'chunk-keywords'
  if (imageJob.prompts.length > 0 && imageJob.prompts.every((p) => p.trim().length > 0)) {
    querySource = 'ai-prompts'
    // Each AI prompt → a compact photo query: cut the style suffix (the part
    // after the first comma is usually the style/lighting tail), keep the
    // concrete subject words. The engine call compacts further per query.
    primaries = imageJob.prompts.map((p) => promptToSearchQuery(p))
    alternates = imageJob.prompts.map((p) => {
      const second = p.split(/,|;/)[1]?.trim()
      return second ? promptToSearchQuery(second) : `${promptToSearchQuery(p)} photo`
    })
    // Characters are still re-derived from the chunks (person-first, B2/B11)
    // so the character-first ladder keeps working.
    const chunkSource = (imageJob.chunks?.length
      ? imageJob.chunks
      : imageJob.prompts.map((p) => ({ text: p }))
    ).map((c) => ({ text: c.text }))
    characters = extractKeywordPairs(chunkSource).characters
  } else {
    querySource = 'chunk-keywords'
    const chunkSource = (imageJob.chunks?.length
      ? imageJob.chunks
      : imageJob.prompts.map((p) => ({ text: p }))
    ).map((c) => ({ text: c.text }))
    const kw = extractKeywordPairs(chunkSource)
    primaries = kw.primaries
    alternates = kw.alternates
    characters = kw.characters
  }

  imageJob.mode = 'search'
  imageJob.targetWidth = is4k ? 3840 : 1920
  imageJob.targetHeight = is4k ? 2160 : 1080
  imageJob.prompts = lockTerms
    ? primaries.map((q) => `${lockTerms} ${q}`.slice(0, 200))
    : primaries
  imageJob.altPrompts = lockTerms
    ? alternates.map((q) => `${lockTerms} ${q}`.slice(0, 200))
    : alternates
  imageJob.characters = characters
  imageJob.currentLabel = lockTerms
    ? `AI studio unavailable (${reason}) — finishing with real photos, every search anchored to your described character`
    : `AI studio unavailable (${reason}) — finishing with real Google photos`
  imageJob.status = 'awaiting'

  // TRUTHFUL STAGE LABEL + LIVE SOURCE: the run's images stage must stop
  // saying "Google Flow · image handoff" the moment the photo engine takes
  // over — the UI stage rail, the desk cards and the snapshot grids then all
  // report the real source ('search' → real photos).
  const imagesStage = job.stages.find((s) => s.key === 'images')
  if (imagesStage) {
    imagesStage.label = STAGE_LABELS_SEARCH.images
  }
  job.live.images.source = 'search'

  console.log(
    `[flow-auto ${autopilotId.slice(0, 8)}] FALLBACK (autoFallback explicitly ON) — ${reason}: image job converted to search mode ` +
      `(${querySource === 'ai-prompts' ? 'queries derived from the script-anchored AI prompts' : 'chunk keyword pairs'}, ${primaries.length} queries, target ${imageJob.targetWidth}×${imageJob.targetHeight}, ` +
      `${imageJob.completed}/${imageJob.total} AI images kept${lockTerms ? `, CHARACTER LOCK preserved ("${lockTerms}")` : ''}) — starting the real-photo engine.`
  )

  const res = await startSearchAuto(autopilotId)
  if (res.ok) {
    // Drop any dead flow-run shell so GET /api/flow-bridge/auto reports THIS
    // engine (with the honest fallback badge) instead of a stale error.
    const shell = flowAutoRuns.get(autopilotId)
    if (shell && shell.status !== 'running' && shell.status !== 'starting') {
      flowAutoRuns.delete(autopilotId)
    }
    return { ok: true, fallback: true }
  }
  return { ok: false, error: `${reason} — photo fallback also unavailable: ${res.error}` }
}

/** One AI image prompt → a short photo-search query (owner complaint fix:
 *  random unrelated photos). Keeps the prompt's CONCRETE SUBJECT — the
 *  words before the style tail (first comma / semicolon) — drops prompt
 *  boilerplate ("cinematic", "photorealistic", "no text overlay", "no
 *  watermark", color palettes…) and glue, and clips to 6 words. */
const PROMPT_BOILERPLATE = new Set([
  'a', 'an', 'the', 'of', 'with', 'and', 'in', 'on', 'at', 'into', 'by',
  'cinematic', 'photorealistic', 'photoreal', 'realistic', 'style', 'styled',
  'light', 'lighting', 'lit', 'mood', 'mood', 'composition', 'framing',
  'shot', 'medium', 'wide', 'closeup', 'close', 'angle', 'palette',
  'color', 'colors', 'colour', 'colours', 'tone', 'tones', 'deep', 'stark',
  'soft', 'dramatic', 'text', 'overlay', 'watermark', 'no', 'noext', 'none',
  'without', 'text', 'vector', 'art', 'illustration', 'drawing', 'flat',
  '2d', '3d', 'render', 'rendering', 'scene', 'view', 'portrait', 'photo',
  'photograph', 'image', 'picture', 'high', 'quality', 'detail', 'detailed',
  'resolution', 'hd', '4k', '8k', 'background', 'front', 'side', 'full'
])
export function promptToSearchQuery(prompt: string): string {
  // The subject lives before the first comma/semicolon; the tail is style.
  const subject = prompt.split(/,|;/)[0] ?? prompt
  const words = subject
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  const kept = words.filter((w) => w.length > 2 && !PROMPT_BOILERPLATE.has(w))
  const query = (kept.length >= 2 ? kept : words.filter((w) => w.length > 2)).slice(0, 6).join(' ')
  return query.trim().length >= 3 ? query.trim() : prompt.slice(0, 60).trim()
}
