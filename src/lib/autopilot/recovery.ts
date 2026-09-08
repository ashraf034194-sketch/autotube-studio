// ── AutoTube Autopilot — run-recovery scheduler (the night shift) ────────────
//
// THE OVERNIGHT PROMISE, PART 3: "Start the video, close the laptop — it
// still gets made & published."
//
// What actually broke the first real overnight test:
//   1. The daily AI quota (300/day) ran out ~21:00 → the rewrite stage
//      failed after 6 retry rounds and the run DIED.
//   2. The run lived only in the process's memory → a dev-server restart
//      evaporated it → the morning lookup 404'd → "back to wizard".
//
// The fix is this scheduler (same pattern as the YouTube upload scheduler,
// started from src/instrumentation.ts, 30s tick, no browser needed):
//   • QUOTA WAKE-UPS — every run in 'waiting_quota' whose resumeAt has
//     passed is re-driven automatically (in-process when alive, from its
//     SQLite row when the restart killed it).
//   • RESTART ORPHANS — rows stuck 'running'/'awaiting_images' that are NOT
//     being driven by this process are re-driven from their saved
//     transcript (stages restart, but the script + publish schedule — the
//     promise — survive).
//   • HYGIENE — terminal rows pruned after 24h; zombie non-terminal rows
//     after 7 days.
//
// Route-module imports are done LAZILY inside the tick so dev hot-reload
// always re-drives through the CURRENT code, never a stale module closure.

import { db } from '@/lib/db'
import { autopilotJobs, getAutopilotJob, type AutopilotJobInternal } from './store'
import { loadAllRunRows, persistRun, TERMINAL_ROW_TTL_MS } from './persist'

const TICK_MS = 30_000
const ZOMBIE_ROW_TTL_MS = 7 * 24 * 60 * 60 * 1000

const gRec = globalThis as unknown as {
  __autopilotRecoveryBusy?: boolean
  /** The CURRENT module instance's tick — refreshed on hot reload so a
 *  re-driven run uses the newest closures (persist/store code). */
  __autopilotRecoveryTick?: () => Promise<void>
  /** Generation counter: each module evaluation (dev hot reload) bumps it;
 *  older intervals see the mismatch and self-terminate. This is what lets
 *  the scheduler pick up NEW code in a running dev server without a
 *  restart — the first interval was bound to the old module forever. */
  __autopilotRecoveryGen?: number
}

function log(msg: string): void {
  console.log(`[autopilot-recovery] ${msg}`)
}

/** The non-terminal statuses a row can be re-driven from. */
function isRedrivableStatus(status: string): boolean {
  return status === 'running' || status === 'awaiting_images' || status === 'waiting_quota'
}

/** Drive ONE run forward. Lazy route import keeps hot-reloaded code current. */
async function driveRun(job: AutopilotJobInternal, reason: string): Promise<void> {
  // Register in the live Map FIRST so a concurrent tick can't double-drive.
  autopilotJobs.set(job.id, job)
  try {
    const route = await import('@/app/api/autopilot/route')
    route.redriveRun(job, reason)
  } catch (err) {
    log(
      `re-drive of ${job.id} failed: ${err instanceof Error ? err.message : String(err)} — will retry next tick.`
    )
    // Drop it from the Map so the next tick re-attempts from the row.
    autopilotJobs.delete(job.id)
  }
}

/** Resume a live in-process quota wait (the job object already has the
 *  resume context, e.g. a paused video stage with audio in memory). */
async function resumeLiveQuotaWait(job: AutopilotJobInternal): Promise<void> {
  if (job.resume) {
    // The run paused at the VIDEO stage with its audio + script intact —
    // resume exactly there, not from scratch.
    const store = await import('./store')
    job.status = 'running'
    job.resumeAt = undefined
    logOfficeSafe(job, 'The AI quota came back — resuming the final video assembly.')
    void store.runVideoStage(job)
    return
  }
  // Anything else: full re-drive from the transcript.
  await driveRun(job, 'The AI quota reset — the studio is back on the job.')
}

/** Best-effort office line without importing the full store (already
 *  imported above — tiny local helper for clarity). */
function logOfficeSafe(job: AutopilotJobInternal, text: string): void {
  try {
    job.office = job.office ?? []
    job.office.push({ id: Date.now(), t: Date.now(), agent: 'system', kind: 'info', text })
    if (job.office.length > 60) job.office.splice(0, job.office.length - 60)
  } catch {
    /* office feed is cosmetic */
  }
}

async function tick(): Promise<void> {
  if (gRec.__autopilotRecoveryBusy) return
  gRec.__autopilotRecoveryBusy = true
  try {
    const rows = await loadAllRunRows()
    if (rows.length === 0 && autopilotJobs.size === 0) return

    // ── 0. Memory→DB safety net: a live in-memory run without a row (e.g.
    //    created before persistence existed, or a persist write failed)
    //    gets one now — every 30s until it does. ──
    const rowIds = new Set(rows.map((j) => j.id))
    for (const job of autopilotJobs.values()) {
      if (isRedrivableStatus(job.status) && !rowIds.has(job.id)) {
        await persistRun(job)
        rowIds.add(job.id)
        log(`backfilled a DB row for in-memory run ${job.id} (status=${job.status})`)
      }
    }

    // ── 1. Prune stale rows (hygiene — raw SQL so a stale in-process
    //    PrismaClient build also works) ──
    const now = Date.now()
    for (const job of rows) {
      const terminal = job.status === 'completed' || job.status === 'failed'
      const age = now - job.createdAt
      if ((terminal && age > TERMINAL_ROW_TTL_MS) || age > ZOMBIE_ROW_TTL_MS) {
        await db
          .$executeRawUnsafe(`DELETE FROM AutopilotRun WHERE id = ?`, job.id)
          .catch(() => undefined)
      }
    }

    // ── 2. Quota wake-ups + restart orphans ──
    const REDRIVE_CAP = 3

    // ── ONE FLOW ENGINE PER STUDIO (owner rule 2026-09-08: "flow agents
    // porani history use kar rahe hain") ── live-observed: the recovery
    // scheduler re-drove EVERY paused flow run (old ones included) after a
    // restart, so OLD runs' prompts kept generating alongside the newest
    // run. Only the NEWEST paused flow run may be re-kicked / re-driven;
    // older ones stay honestly paused for the user to resume manually from
    // the UI. Search runs keep the old behavior — they never touch the Flow
    // agent. (In-memory jobs count too: a run created this very tick has no
    // DB row in `rows` yet, and it must still win the newest contest.)
    const tsOf = (v: unknown): number => {
      const t = v instanceof Date ? v.getTime() : Number(v)
      return Number.isFinite(t) && t > 0 ? t : 0
    }
    let newestFlowAt = 0
    let newestFlowRunId: string | null = null
    const consider = (j: { id: string; status: string; settings?: { imageSource?: string }; createdAt?: unknown }) => {
      if (j.status !== 'awaiting_images' || (j.settings?.imageSource ?? '') !== 'flow') return
      const at = tsOf(j.createdAt)
      if (at >= newestFlowAt) {
        newestFlowAt = at
        newestFlowRunId = j.id
      }
    }
    for (const j of rows) consider(j)
    for (const j of autopilotJobs.values()) consider(j)

    for (const job of rows) {
      if (!isRedrivableStatus(job.status)) continue
      const isOlderFlowRun =
        job.status === 'awaiting_images' &&
        (job.settings?.imageSource ?? '') === 'flow' &&
        newestFlowRunId !== null &&
        job.id !== newestFlowRunId
      if (isOlderFlowRun) continue // strict one-engine rule: the newest run owns the Flow agent

      const inMemory = getAutopilotJob(job.id)

      if (job.status === 'waiting_quota') {
        const due = (job.resumeAt ?? 0) <= now
        if (!due) continue // still sleeping
        if (inMemory) {
          // Live quota wait (the process survived the night) — resume in
          // place, keeping any in-memory resume context.
          await resumeLiveQuotaWait(inMemory)
        } else {
          // The restart killed the process mid-wait — full re-drive.
          await driveRun(job, 'The AI quota reset (after a server restart) — the studio is remaking your video automatically.')
        }
        continue
      }

      // status running / awaiting_images
      if (inMemory) {
        // This process is actively driving it — but AUDIT fix (D7/B3): an
        // in-memory run used to be INVISIBLE to recovery, so a dead search
        // engine left it parked in 'awaiting_images' forever (observed for
        // 2+ days). Watchdog: no live engine run + no progress for 3 min +
        // pending slots → re-kick the engine (max 2 auto re-kicks, then the
        // mirrored engine error shows the user exactly what to do).
        await kickStalledImageEngine(inMemory)
        continue
      }
      // ORPHAN: a restart (or crash) killed the driver. Re-drive from the
      // saved transcript — the script + publish plan survive, so the end
      // promise (video made + upload at the scheduled time) holds.
      //
      // AUDIT fix (D6 — the infinite redo loop): re-drives are CAPPED (3).
      // Each re-drive remade the ENTIRE pipeline (a 454-chunk voiceover,
      // ~24 MB of audio, every LLM prompt) and orphaned all previously
      // fetched images; on an unstable box (the dev-watchdog restarts on
      // every crash) this looped forever. Past the cap the run FAILS
      // honestly instead.
      if ((job.redriveCount ?? 0) >= REDRIVE_CAP) {
        log(
          `orphan ${job.id} hit the re-drive cap (${job.redriveCount}) — failing it honestly instead of remaking forever.`
        )
        await db
          .$executeRawUnsafe(
            `UPDATE AutopilotRun SET status = 'failed', error = ?, failedStage = 'images', updatedAt = ? WHERE id = ?`,
            'The server restarted too many times while this video was being made — the run was stopped so it would not restart from scratch forever. Start it again from the Create page (your script is in this run’s transcript field).',
            new Date().toISOString(),
            job.id
          )
          .catch(() => undefined)
        continue
      }
      job.redriveCount = (job.redriveCount ?? 0) + 1
      await persistRun(job)
      log(
        `orphan ${job.id} re-drive #${job.redriveCount}/${REDRIVE_CAP} — remaking the video automatically.`
      )
      await driveRun(
        job,
        'The studio power flickered (server restart) — your script and schedule are safe; remaking the video automatically.'
      )
    }
  } catch (err) {
    log(`tick error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    gRec.__autopilotRecoveryBusy = false
  }
}

// ── AUDIT D7/B3: stalled image-engine watchdog ───────────────────────────────
// State per run: last seen completed-image count, when it last changed, and
// how many automatic engine re-kicks this run has consumed (max 2 — after
// that the mirrored engine error / circuit-breaker message tells the user
// exactly what happened; the manual restart button stays available).
const gWatch = globalThis as unknown as {
  __imageEngineWatch?: Map<
    string,
    { lastCompleted: number; lastProgressAt: number; kicks: number }
  >
}
const watchState: Map<string, { lastCompleted: number; lastProgressAt: number; kicks: number }> =
  (gWatch.__imageEngineWatch ??= new Map())

const STALL_MS = 3 * 60 * 1000
const MAX_AUTO_KICKS = 2

async function kickStalledImageEngine(job: AutopilotJobInternal): Promise<void> {
  if (job.status !== 'awaiting_images') {
    if (job.status !== 'running') watchState.delete(job.id)
    return
  }
  const completed = job.live?.images?.completed ?? 0
  const total = job.live?.images?.total ?? 0
  if (total <= 0) return // image job not created yet — the pipeline is still pre-pause
  const st = watchState.get(job.id) ?? { lastCompleted: completed, lastProgressAt: Date.now(), kicks: 0 }
  if (completed !== st.lastCompleted) {
    st.lastCompleted = completed
    st.lastProgressAt = Date.now()
    watchState.set(job.id, st)
    return // progressing — healthy
  }
  watchState.set(job.id, st)
  if (Date.now() - st.lastProgressAt < STALL_MS) return // not stalled long enough

  // ── RECONNECT RESET (flow runs, before the budget gate): the engine died
  // waiting for the Google Flow session and the budget is spent → if the
  // session is BACK, this is a new episode (the user reconnected with
  // Cookie-Editor). Without this the run burned its kicks on REFUSED kicks
  // (bridge down) and the re-kick that finally COULD run was blocked
  // forever — the owner's exact live-observed deadlock.
  const isFlowRun = job.settings?.imageSource === 'flow'
  if (isFlowRun && st.kicks >= MAX_AUTO_KICKS) {
    const WAITING_PATTERNS =
      /login required|not connected|session ended|session likely ended|reconnect google flow|waiting for google flow|stalled with zero/i
    let diedText = String(job.live?.images?.error ?? job.live?.images?.currentLabel ?? '')
    if (!WAITING_PATTERNS.test(diedText)) {
      try {
        const flowAuto0 = await import('@/lib/autopilot/flow-auto')
        diedText = String(flowAuto0.getFlowAutoRun(job.id)?.lastError ?? '')
      } catch {
        /* best effort */
      }
    }
    if (WAITING_PATTERNS.test(diedText)) {
      try {
        const { getBridgeStatus } = await import('@/lib/flow-bridge')
        const bs = await getBridgeStatus()
        if (bs.ok && !bs.offline && (bs.mode === 'simulation' || bs.loginState === 'ready')) {
          st.kicks = 0
          watchState.set(job.id, st)
          log(`watchdog: the Google Flow session is BACK for ${job.id} — kick budget reset (new episode)`)
        }
      } catch {
        /* best effort — the gate below stays honest */
      }
    }
  }
  if (st.kicks >= MAX_AUTO_KICKS) return // budget truly spent (real engine starts)

  // ── STRICT MODE (owner rule 2026-09): a FLOW-source run must NEVER be
  // handed to the real-photo search engine by this watchdog — that was a
  // 5th silent-fallback path that bypassed the autoFallback gate entirely
  // (a Flow run stalled >3min woke up as random real photos). For flow
  // runs the only valid re-kick is the FLOW engine itself, and ONLY when
  // the bridge is actually connected + logged in (startFlowAuto validates
  // that itself). When the bridge is not ready the run stays honestly
  // paused — "connect Google Flow once" — and the browser-side auto-start
  // resumes it the moment the session returns.
  // KICK-BUDGET FAIRNESS (live-observed): a REFUSED kick (bridge not
  // connected) must NOT consume the budget — only a SUCCESSFUL engine
  // start consumes a kick (see the success branch below).
  try {
    if (isFlowRun) {
      const flowAuto = await import('@/lib/autopilot/flow-auto')
      const engineRun = flowAuto.getFlowAutoRun(job.id)
      if (engineRun && (engineRun.status === 'running' || engineRun.status === 'starting')) {
        st.lastProgressAt = Date.now() // engine is alive — the batch ladder is just slow
        watchState.set(job.id, st)
        return
      }
      // RECONNECT RESET (fast path — already done above before the gate; kept
      // here as a second chance in case the bridge became ready between the
      // two checks).
      if (st.kicks >= MAX_AUTO_KICKS) {
        const diedText = String(
          job.live?.images?.error ?? job.live?.images?.currentLabel ?? engineRun?.lastError ?? ''
        )
        if (
          /login required|not connected|session ended|session likely ended|reconnect google flow|waiting for google flow|stalled with zero/i.test(
            diedText
          )
        ) {
          const { getBridgeStatus } = await import('@/lib/flow-bridge')
          const bs = await getBridgeStatus()
          if (bs.ok && !bs.offline && (bs.mode === 'simulation' || bs.loginState === 'ready')) {
            st.kicks = 0
            log(`watchdog: the Google Flow session is BACK for ${job.id} — kick budget reset (new episode)`)
          }
        }
      }
      st.lastProgressAt = Date.now() // give the re-kick a fresh stall window
      watchState.set(job.id, st)
      const imageJobId = job.live?.images?.jobId
      const pending = (job.live?.images?.slots ?? []).filter((s) => s.status === 'pending').length
      if (!imageJobId || pending === 0) return
      const res = await flowAuto.startFlowAuto(job.id)
      if (res.ok) {
        st.kicks++ // ONLY a successful start consumes the budget
        watchState.set(job.id, st)
        log(
          `watchdog re-kicked the FLOW engine for ${job.id} (${pending} slot(s) pending, kick #${st.kicks})${res.alreadyRunning ? ' — engine was already running' : ''} (strict mode: AI images only)`
        )
      } else {
        // Honest pause — the bridge is not connected. No photo engine,
        // ever. And NO budget consumption (a refused kick never ran).
        log(
          `watchdog: flow run ${job.id} stays paused (strict AI mode) — ${res.error ?? 'bridge not ready'}`
        )
        // LABEL SELF-CORRECTION: mirror the CURRENT refusal reason into the
        // run's pause label. A label written in an earlier moment (e.g. a
        // false "Flow Bridge is offline" captured mid-probe, or a stale
        // reason from before a bridge restart) would otherwise keep showing
        // the user wrong advice forever — the UI reads this label verbatim
        // (live-observed: the run told the owner to start a service that
        // was already running, while the real blocker was the Google login).
        try {
          if (job.live?.images && res.error) {
            job.live.images.currentLabel = (
              'Waiting for Google Flow — connect once to resume (strict AI mode: this video uses only AI images). ' +
              res.error
            ).slice(0, 240)
            job.live.images.error = null
            const persist = await import('./persist')
            void persist.persistRun(job)
          }
        } catch {
          /* cosmetic — the log line above already carries the truth */
        }
      }
      return
    }
  } catch (err) {
    log(
      `watchdog flow kick failed for ${job.id}: ${err instanceof Error ? err.message : String(err)}`
    )
    return
  }

  // search-source runs (and ONLY search runs) may re-kick the photo engine.
  try {
    const searchAuto = await import('@/lib/autopilot/search-auto')
    const engineRun = searchAuto.getSearchAutoRun(job.id)
    if (engineRun && (engineRun.status === 'running' || engineRun.status === 'starting')) {
      st.lastProgressAt = Date.now() // engine is alive — the QA/backoff ladder is just slow
      watchState.set(job.id, st)
      return
    }
  } catch {
    /* module load issue — fall through to the kick attempt */
  }

  st.kicks++
  st.lastProgressAt = Date.now() // give the re-kick a fresh stall window
  watchState.set(job.id, st)
  const imageJobId = job.live?.images?.jobId
  const pending = (job.live?.images?.slots ?? []).filter((s) => s.status === 'pending').length
  if (!imageJobId || pending === 0) return
  try {
    const searchAuto = await import('@/lib/autopilot/search-auto')
    const res = await searchAuto.startSearchAuto(job.id)
    if (res.ok) {
      log(
        `watchdog re-kicked the photo engine for ${job.id} (${pending} slot(s) pending, kick #${st.kicks})${res.alreadyRunning ? ' — engine was already running' : ''}`
      )
    } else {
      log(`watchdog could not re-kick the engine for ${job.id}: ${res.error ?? 'unknown'}`)
    }
  } catch (err) {
    log(
      `watchdog kick failed for ${job.id}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

/** Start (or take over) the 30s recovery tick. Called from
 *  instrumentation.ts at boot AND from the autopilot route module (so a dev
 *  process that booted before an instrumentation edit still gets it — and so
 *  every hot reload hands the tick to the NEWEST module instance via the
 *  generation counter). Old generations' intervals self-terminate. */
export function startAutopilotRecovery(): void {
  gRec.__autopilotRecoveryTick = tick
  const gen = (gRec.__autopilotRecoveryGen = (gRec.__autopilotRecoveryGen ?? 0) + 1)
  log(`Night shift clocked in (gen ${gen}, every 30s) — quota wake-ups, restart orphans, no laptop needed.`)
  const timer = setInterval(() => {
    if (gRec.__autopilotRecoveryGen !== gen) {
      clearInterval(timer)
      return
    }
    const currentTick = gRec.__autopilotRecoveryTick ?? tick
    void currentTick()
  }, TICK_MS)
  // First pass soon after this generation starts: adopt anything lost.
  setTimeout(() => {
    if (gRec.__autopilotRecoveryGen !== gen) return
    const currentTick = gRec.__autopilotRecoveryTick ?? tick
    void currentTick()
  }, 8_000)
}
