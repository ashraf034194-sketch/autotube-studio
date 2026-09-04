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
    for (const job of rows) {
      if (!isRedrivableStatus(job.status)) continue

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
      if (inMemory) continue // this process is actively driving it
      // ORPHAN: a restart (or crash) killed the driver. Re-drive from the
      // saved transcript — the script + publish plan survive, so the end
      // promise (video made + upload at the scheduled time) holds.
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
