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

import { characterSearchTerms, getFlowImageJob, saveFlowImage } from '@/app/api/images/route'
import { POST as flowFinishPOST } from '@/app/api/autopilot/flow-finish/route'
import { mirrorToAutopilot } from '@/app/api/autopilot/flow-upload/route'
import { getFlowSettings } from '@/lib/flow-settings'
import { extractKeywordPairs } from '@/lib/keywords-local'
import { STAGE_LABELS_SEARCH } from '@/lib/autopilot/types'
import { startSearchAuto } from '@/lib/autopilot/search-auto'
import {
  callRoute,
  getAutopilotJob,
  INTERNAL_BASE,
  jsonPOST,
  logOfficeEvent,
  type AutopilotJobInternal
} from '@/lib/autopilot/store'
import {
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
  mode: 'real' | 'simulation' | 'unknown'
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
  const imageJob = getFlowImageJob(job.live.images.jobId)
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

  const status = await getBridgeStatus()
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

  const run: FlowAutoRun = {
    autopilotId,
    imageJobId: job.live.images.jobId,
    status: 'starting',
    mode: status.mode ?? 'unknown',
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
 * RAPID-FIRE BATCH (Task 34) — the parallel "Flow agent" path.
 *
 * Fires EVERY pending prompt at the bridge in ONE call; the bridge types them
 * back-to-back into the real Flow prompt box (Flow's own queue parallelizes
 * generation) and harvests finished tiles as they land. This watcher mirrors
 * each landed image into the autopilot run the moment it is saved.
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

  const items = pendingSlots
    .map((slot) => ({
      id: `${run.imageJobId}-${slot.index}`,
      index: slot.index,
      prompt: imageJob.prompts[slot.index] ?? ''
    }))
    .filter((it) => it.prompt.length > 0)
  if (items.length < 2) return false

  // ── V2 QUEUE (Task 35) — the persistent path: O(1) enqueue (never blocks
  // on a browser), jobs survive bridge restarts, and a stall watchdog fails
  // zero-progress batches honestly so the photo fallback can engage. Older
  // bridges fall back to the legacy in-memory batch. Chunks (bridge caps at
  // 300/call) merge server-side into the same job.
  const CHUNK = 100
  let jobId: string | null = null
  const queued: string[] = []
  const v2first = await bridgeBatchStartV2(items.slice(0, CHUNK).map(({ id, prompt }) => ({ id, prompt })))
  if (v2first.ok && v2first.jobId) {
    jobId = v2first.jobId
    queued.push(...items.slice(0, CHUNK).map((i) => i.id))
    for (let i = CHUNK; i < items.length; i += CHUNK) {
      const r = await bridgeBatchStartV2(items.slice(i, i + CHUNK).map(({ id, prompt }) => ({ id, prompt })))
      if (r.ok) {
        queued.push(...items.slice(i, i + CHUNK).map((x) => x.id))
      } else {
        log(
          run,
          `Queue chunk ${Math.floor(i / CHUNK) + 1} refused (${r.error ?? 'unknown'}) — ${items.length - queued.length} slots fall back to one-by-one after this batch.`
        )
        break
      }
    }
  } else {
    // LEGACY path (pre-v2 bridge): the old in-memory batch + 120s fetch.
    let st: Awaited<ReturnType<typeof bridgeBatchStart>> = { ok: false }
    for (let i = 0; i < items.length; i += CHUNK) {
      const chunk = items.slice(i, i + CHUNK).map(({ id, prompt }) => ({ id, prompt }))
      const r = await bridgeBatchStart(chunk)
      if (i === 0) st = r
      if (!r.ok) {
        run.batchRefusedAt = Date.now()
        log(
          run,
          `Rapid-fire batch unavailable (${r.error ?? 'bridge refused'}) — generating one-by-one instead.`
        )
        return false
      }
    }
    queued.push(...items.map((i) => i.id))
    if (st.merged) {
      // fallthrough to the shared log below
    }
  }

  run.currentSlot = null
  run.currentPrompt = null
  log(
    run,
    jobId
      ? `Rapid-fire batch engaged — ${queued.length} prompts queued on the bridge's persistent queue (job ${jobId.slice(0, 10)}${queued.length < items.length ? `, ${items.length - queued.length} held back` : ''}).`
      : `Rapid-fire batch engaged — all ${items.length} prompts fired at Flow in parallel (agent-style).`
  )

  const resolved = new Set<string>()
  // Watcher budget SCALES with the batch: a 250-image run at Flow's natural
  // pace legitimately needs an hour+ (per-item ~20s + startup headroom).
  const deadline =
    Date.now() +
    (run.mode === 'simulation'
      ? Math.max(5 * 60_000, 10_000 * items.length)
      : Math.max(25 * 60_000, 25_000 * items.length + 5 * 60_000))
  let pollFails = 0
  // ZERO-PRODUCTIVITY BACKSTOP (owner-observed: a dead Flow session ground a
  // 454-image run for 14+ minutes with zero images made or downloaded). The
  // bridge now fails such jobs in ~2.5-5 min (agentFirstImageMs +
  // jobFirstImageHardMs); this app-side guard is the defense-in-depth for
  // OLDER bridges and the legacy in-memory batch path, whose keep-alive
  // touches can otherwise mask the stall for the whole watcher budget.
  // The clock only runs while THIS job is actively executing (a QUEUED job
  // legitimately waits behind another run's job under per-user fairness).
  const ZERO_PRODUCT_MS = 7 * 60_000
  let activeSince: number | null = null

  for (;;) {
    if (run.stopRequested) break
    const ctx = runContext(run)
    if (!ctx) break
    const { imageJob: ij } = ctx

    // STALE-WATCHER GUARD (live-observed kill chain): a newer engine start
    // REPLACED this run in the registry — this watcher's job is dead, and
    // its terminal handling (browser close, error narration) must NOT fire
    // and murder the LIVE engine's browser mid-batch.
    if (flowAutoRuns.get(run.autopilotId) !== run) {
      log(run, 'A newer engine instance took over this run — old watcher stops (no error, no browser close).')
      return true
    }

    // V2: poll the persistent JOB (one cheap SQLite read); legacy: the
    // in-memory batch. The v2 shape is adapted so the item handling below
    // is shared verbatim — including the Task-39 agent-batch telemetry
    // (batches), which names the live batch in the progress label.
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
      // ZERO-PRODUCTIVITY BACKSTOP: the bridge reports the batch executing
      // but ZERO images have landed since execution started. Older bridges
      // keep touching progress while scrolling forever; without this guard
      // the watcher sits through its whole (hours-long, scaled) budget for
      // a dead session. Cut it short → the session-ended error → strict
      // mode keeps the run honestly paused for reconnection (or, when the
      // user explicitly enabled autoFallback, the photo engine finishes).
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
        if (resolved.has(it.id)) continue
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
              resolved.add(it.id)
              run.doneCount++
              ij.currentLabel = bst.batches
                ? `${bst.batches.label} — ${ij.completed}/${ij.total} AI images landed`
                : `Rapid-fire generation — ${ij.completed}/${ij.total} AI images landed`
              mirrorToAutopilot(jobNow, 'bridge')
              log(run, `Slot ${it.index + 1}/${run.total} — image landed and saved (batch).`)
            } else {
              resolved.add(it.id)
              run.failedCount++
              run.lastError = save.error || 'Saving the image failed.'
              budgetSlotFailure(run, ij, it.index)
              log(run, `Slot ${it.index + 1}: save failed — ${run.lastError}`)
            }
          } else if (jobNow && jobNow.status !== 'awaiting_images') {
            resolved.add(it.id) // run moved on — runContext halts next tick
          }
          // bytes temporarily unavailable → retry on the next poll (rare)
        } else if (item.status === 'error') {
          resolved.add(it.id)
          run.failedCount++
          const errText = item.error ?? 'Generation failed in the batch.'
          run.lastError = errText
          log(run, `Slot ${it.index + 1}: ${errText}`)
          budgetSlotFailure(run, ij, it.index)
        }
      }

      // Batch lifecycle ended (all images landed / timed out / failed / the
      // watchdog stalled it)?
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
          } else if (/rejected this generation|unusual activity/i.test(bst.error)) {
            // GOOGLE REJECTION (2026-09 UI): the session is FINE — Google
            // refused the generation itself. Surface Google's own words; the
            // run waits for the user (retry / reconnect / investigate),
            // never the false "session not connected" story.
            run.status = 'error'
            log(run, `Google rejected the generation — ${bst.error}`)
          } else if ((bst.stalled === true || bst.phase === 'stalled') && run.doneCount === 0) {
            // Watchdog stall with ZERO images — honest strict-mode phrasing:
            // reconnect to resume (autoFallback only engages when the user
            // explicitly turned it back on).
            run.lastError =
              'Generation stalled with zero images — the Flow session may have ended OR Google is blocking generations from this account. This run stays paused for AI images (strict AI mode); check the AI studio connection.'
            run.status = 'error'
            log(run, `Batch stalled with zero images — ${bst.error}`)
          }
        }
        break
      }
    }

    if (queued.length > 0 ? resolved.size >= queued.length : resolved.size >= items.length) break // every queued item accounted for
    if (Date.now() > deadline) {
      log(run, 'Batch deadline reached — unresolved slots stay pending.')
      break
    }
    await sleep(1500)
  }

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
