// ── AutoTube Flow Bridge — V2 persistent job queue (Task 35) ──────────────────
//
// WHY THIS EXISTS (the 10,000-user requirement)
//   The Task-34 engine kept every batch in process memory (globalThis) and
//   executed ONE batch at a time on ONE Flow tab. That is fine for a single
//   user but cannot survive restarts (jobs vanish), cannot isolate users (one
//   250-image run blocks everyone), and cannot report honest queue positions.
//
//   This module is the queue HALF of the scale architecture:
//     • SQLite (WAL) persistence — jobs/items survive crashes & restarts;
//       boot recovery requeues interrupted work.
//     • Per-user fairness — one active job per user; FIFO + priority across
//       users (a heavy user never starves the others).
//     • Fast endpoints — enqueue is a few indexed INSERTs (<50ms); status is
//       a read. 10,000 concurrent pollers are cheap reads in WAL mode.
//     • Honest introspection — queue depth, waiting users, throughput,
//       position-in-line, stall watchdog state.
//
//   The EXECUTOR half stays in index.ts: user 'default' runs on the
//   battle-tested persistent-profile engine (live view, healing, cookie
//   dance); other users run on per-user pool contexts (maxPoolContexts) —
//   horizontal scale = one context per connected Google account.
//
// No Prisma here on purpose: the bridge is an independent bun service.

import { Database } from 'bun:sqlite'
import fs from 'fs'
import path from 'path'

const ROOT = import.meta.dir
const DB_PATH = path.join(ROOT, 'flow-queue.db')
const SESSIONS_DIR = path.join(ROOT, 'sessions')

// ─── schema ───────────────────────────────────────────────────────────────────
export interface QueueJobRow {
  job_id: string
  user_id: string
  /** queued | starting | submitting | collecting | done | error | stalled | canceled */
  phase: string
  priority: number
  created_at: number
  deadline_at: number
  last_progress_at: number | null
  error: string | null
}

export interface QueueItemRow {
  task_id: string
  job_id: string
  prompt: string
  /** queued | running | done | error */
  status: string
  error: string | null
  file: string | null
  ext: string | null
  created_at: number
  done_at: number | null
}

export interface UserSession {
  email: string | null
  /** This user's Flow PROJECT url (each Google account has its own projects). */
  projectUrl: string | null
  savedAt: number
  cookies: unknown[]
}

const TERMINAL_PHASES = new Set(['done', 'error', 'stalled', 'canceled'])
const EXECUTING_PHASES = new Set(['starting', 'submitting', 'collecting'])
const APPENDABLE_PHASES = new Set(['queued', 'starting', 'submitting', 'collecting'])

// Hot-reload safety: one Database handle per process (bun --hot re-evaluates
// the entry file — reopening SQLite each time would leak handles).
const g = globalThis as unknown as { __flowQueueDb?: Database }
const db: Database = (g.__flowQueueDb ??= openDb())

function openDb(): Database {
  const d = new Database(DB_PATH, { create: true })
  d.exec('PRAGMA journal_mode = WAL;')
  d.exec('PRAGMA synchronous = NORMAL;')
  d.exec('PRAGMA busy_timeout = 5000;')
  d.exec(`CREATE TABLE IF NOT EXISTS jobs (
    job_id            TEXT PRIMARY KEY,
    user_id           TEXT NOT NULL DEFAULT 'default',
    phase             TEXT NOT NULL DEFAULT 'queued',
    priority          INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    deadline_at       INTEGER NOT NULL,
    last_progress_at  INTEGER,
    error             TEXT
  )`)
  d.exec(`CREATE TABLE IF NOT EXISTS items (
    task_id    TEXT PRIMARY KEY,
    job_id     TEXT NOT NULL,
    prompt     TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'queued',
    error      TEXT,
    file       TEXT,
    ext        TEXT,
    created_at INTEGER NOT NULL,
    done_at    INTEGER
  )`)
  d.exec('CREATE INDEX IF NOT EXISTS idx_items_job ON items(job_id)')
  d.exec('CREATE INDEX IF NOT EXISTS idx_items_done ON items(done_at)')
  d.exec('CREATE INDEX IF NOT EXISTS idx_jobs_phase ON jobs(phase)')
  d.exec('CREATE INDEX IF NOT EXISTS idx_jobs_user_phase ON jobs(user_id, phase)')
  return d
}

// ─── users ────────────────────────────────────────────────────────────────────
/** userIds become directory names — keep them boring. */
export function sanitizeUserId(raw: unknown): string | null {
  const s = String(raw ?? '').trim().toLowerCase()
  return /^[a-z0-9_-]{1,64}$/.test(s) ? s : null
}

// ─── enqueue / append ─────────────────────────────────────────────────────────
export interface EnqueueResult {
  jobId: string
  merged: boolean
  total: number
  position: number
}

/** The image-job prefix of a task id — the app mints ids as
 *  `${imageJobId}-${slotIndex}`, so the prefix identifies the RUN that owns
 *  the item ("img-1788…-abc12-3" → "img-1788…-abc12"). */
function taskPrefix(taskId: string): string {
  return taskId.replace(/-[0-9]+$/, '')
}

/**
 * Enqueue a batch (or MERGE into the user's appendable job). Never blocks on
 * the browser — a handful of indexed writes, so the HTTP response is ~O(1)
 * even with thousands of items queued per second.
 *
 * CROSS-RUN MERGE GUARD (owner rule 2026-09-08, live-observed): the app's
 * strict engine hands the bridge EXACTLY ONE batch of N prompts per job —
 * but a NEW run enqueuing while an older run's job was still appendable got
 * MERGED into it (one job then carried two runs' items: the engine kept
 * generating the OLD run's prompts — the owner's "porani history" — and
 * the job stopped being exactly-N). A job may now only take items from the
 * SAME image job (same task-id prefix). Anything else gets its own job.
 */
export function enqueueBatch(
  userId: string,
  items: Array<{ id: string; prompt: string }>,
  priority: number
): EnqueueResult {
  const now = Date.now()
  const appendable = db
    .query<QueueJobRow>(
      `SELECT * FROM jobs WHERE user_id = ? AND phase IN ('queued','starting','submitting','collecting')
       ORDER BY (phase = 'queued'), created_at DESC LIMIT 1`
    )
    .get(userId)
  if (appendable) {
    const existing = db
      .query<{ task_id: string }>('SELECT task_id FROM items WHERE job_id = ? ORDER BY rowid LIMIT 1')
      .get(appendable.job_id)
    const sameRun =
      !existing || items.every((it) => taskPrefix(it.id) === taskPrefix(existing.task_id))
    if (sameRun) {
      insertItems(appendable.job_id, items)
      extendDeadline(appendable.job_id, Math.max(appendable.deadline_at, now + 90_000 + 60_000 * items.length))
      return {
        jobId: appendable.job_id,
        merged: true,
        total: itemCount(appendable.job_id),
        position: 0
      }
    }
    console.warn(
      `[flow-queue] cross-run merge REFUSED — job ${appendable.job_id} belongs to run "${taskPrefix(
        existing?.task_id ?? '?'
      )}" while the new items belong to "${taskPrefix(items[0]?.id ?? '?')}" (strict exactly-N batches, no old-history mixing)`
    )
    // fall through: the new run gets its OWN job
  }

  const jobId = `job-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  db.run(
    `INSERT INTO jobs (job_id, user_id, phase, priority, created_at, deadline_at, last_progress_at)
     VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
    [jobId, userId, priority, now, now + 90_000 + 60_000 * items.length, now]
  )
  insertItems(jobId, items)
  const position =
    (
      db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM jobs WHERE phase = 'queued' AND created_at <= ?`).get(now) ?? { c: 0 }
    ).c || 1
  return { jobId, merged: false, total: items.length, position }
}

/** Insert items, skipping ones already done/live in THIS job; error/canceled
 *  items from older jobs are re-queued into the new job (retry semantics). */
function insertItems(jobId: string, items: Array<{ id: string; prompt: string }>): void {
  const now = Date.now()
  for (const it of items) {
    const existing = itemRow(it.id)
    if (existing && existing.status === 'done') {
      // ADOPT the already-landed image into THIS job (status done + file
      // kept, prompt refreshed): a retry enqueue for a task whose image
      // already exists on disk must NOT build an EMPTY job — the app's
      // batch watcher polls THIS job's items, and a zero-item job resolves
      // instantly as "0/N images received" while the images sit on disk
      // unretrieved (live-observed 2026-10: bridge restart with 20/29
      // images landed, the 9-slot retries created empty jobs, the run
      // burned its whole retry budget for nothing).
      db.run(`UPDATE items SET job_id = ?, prompt = ? WHERE task_id = ?`, [jobId, it.prompt, it.id])
      continue
    }
    if (existing && existing.job_id === jobId && (existing.status === 'queued' || existing.status === 'running')) continue
    db.run(
      `INSERT INTO items (task_id, job_id, prompt, status, created_at)
       VALUES (?, ?, ?, 'queued', ?)
       ON CONFLICT(task_id) DO UPDATE SET
         prompt = excluded.prompt, job_id = excluded.job_id,
         status = 'queued', error = NULL, file = NULL, ext = NULL, done_at = NULL`,
      [it.id, jobId, it.prompt, now]
    )
  }
}

// ─── reads ────────────────────────────────────────────────────────────────────
export function jobRow(jobId: string): QueueJobRow | null {
  return db.query<QueueJobRow>('SELECT * FROM jobs WHERE job_id = ?').get(jobId) ?? null
}

export function jobItems(jobId: string): QueueItemRow[] {
  return db.query<QueueItemRow>('SELECT * FROM items WHERE job_id = ? ORDER BY created_at, task_id').all(jobId)
}

export function pendingItems(jobId: string): QueueItemRow[] {
  return db
    .query<QueueItemRow>(`SELECT * FROM items WHERE job_id = ? AND status IN ('queued','running') ORDER BY created_at, task_id`)
    .all(jobId)
}

export function itemRow(taskId: string): QueueItemRow | null {
  return db.query<QueueItemRow>('SELECT * FROM items WHERE task_id = ?').get(taskId) ?? null
}

export function itemCount(jobId: string): number {
  return (db.query<{ c: number }>('SELECT COUNT(*) AS c FROM items WHERE job_id = ?').get(jobId) ?? { c: 0 }).c
}

/** Landed-image count for a job — the watchdog's PRODUCTIVITY measure.
 *  Immune to the keep-alive touches that keep last_progress_at fresh even
 *  while NOTHING lands (the owner-observed dead-session grind: 454-image
 *  job, 0 images, 14+ minutes of "progress"). */
export function doneCount(jobId: string): number {
  try {
    const r = db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items WHERE job_id = ? AND status = 'done'").get(jobId)
    return r?.c ?? 0
  } catch {
    return 0
  }
}

/** The job an executor currently runs for this user (null when idle). */
export function executingJobFor(userId: string): QueueJobRow | null {
  return (
    db
      .query<QueueJobRow>(
        `SELECT * FROM jobs WHERE user_id = ? AND phase IN ('starting','submitting','collecting')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(userId) ?? null
  )
}

// ─── write-through mirrors (the executors call these on every state change) ──
export function itemSubmitted(taskId: string): void {
  try {
    db.run(`UPDATE items SET status = 'running' WHERE task_id = ? AND status = 'queued'`, [taskId])
    const job = owningJob(taskId)
    if (job) db.run('UPDATE jobs SET last_progress_at = ? WHERE job_id = ?', [Date.now(), job])
  } catch (err) {
    console.warn('[flow-queue] itemSubmitted failed:', err instanceof Error ? err.message : String(err))
  }
}

export function itemDone(taskId: string, file: string, ext: string): void {
  try {
    db.run(`UPDATE items SET status = 'done', file = ?, ext = ?, done_at = ?, error = NULL WHERE task_id = ?`, [
      file,
      ext,
      Date.now(),
      taskId
    ])
    const job = owningJob(taskId)
    if (job) db.run('UPDATE jobs SET last_progress_at = ? WHERE job_id = ?', [Date.now(), job])
  } catch (err) {
    console.warn('[flow-queue] itemDone failed:', err instanceof Error ? err.message : String(err))
  }
}

export function itemError(taskId: string, error: string): void {
  try {
    db.run(`UPDATE items SET status = 'error', error = ?, done_at = ? WHERE task_id = ? AND status != 'done'`, [
      error.slice(0, 500),
      Date.now(),
      taskId
    ])
  } catch (err) {
    console.warn('[flow-queue] itemError failed:', err instanceof Error ? err.message : String(err))
  }
}

function owningJob(taskId: string): string | null {
  return (db.query<{ job_id: string }>('SELECT job_id FROM items WHERE task_id = ?').get(taskId) ?? null)?.job_id ?? null
}

export function setJobPhase(jobId: string, phase: string, error?: string): void {
  try {
    db.run('UPDATE jobs SET phase = ?, error = ? WHERE job_id = ?', [phase, error?.slice(0, 800) ?? null, jobId])
  } catch (err) {
    console.warn('[flow-queue] setJobPhase failed:', err instanceof Error ? err.message : String(err))
  }
}

/** Terminal transitions only — a watchdog 'stalled' verdict must survive the
 *  engine's own graceful-exit 'done' write. */
export function finishJob(jobId: string, phase: 'done' | 'error', error?: string): void {
  const row = jobRow(jobId)
  if (!row) return
  if (TERMINAL_PHASES.has(row.phase)) return // watchdog/terminal verdict stands
  setJobPhase(jobId, phase, error)
}

export function touchJobProgress(jobId: string): void {
  try {
    db.run('UPDATE jobs SET last_progress_at = ? WHERE job_id = ?', [Date.now(), jobId])
  } catch {
    /* best effort */
  }
}

export function extendDeadline(jobId: string, deadlineAt: number): void {
  try {
    db.run('UPDATE jobs SET deadline_at = MAX(deadline_at, ?) WHERE job_id = ?', [deadlineAt, jobId])
  } catch {
    /* best effort */
  }
}

/** Fail every non-terminal item (batch death / stall / cancel). Returns count. */
export function failPendingItems(jobId: string, error: string): number {
  const pending = pendingItems(jobId)
  for (const it of pending) itemError(it.task_id, error)
  return pending.length
}

// ─── scheduler support ─────────────────────────────────────────────────────────
/** Claim the next FAIR job: FIFO + priority, but never a user who already has
 *  an executor running (one active job per user — the 10k-user fairness rule). */
export function claimNextJob(activeUserIds: Set<string>): QueueJobRow | null {
  const rows = db
    .query<QueueJobRow>(`SELECT * FROM jobs WHERE phase = 'queued' ORDER BY priority DESC, created_at ASC LIMIT 50`)
    .all()
  for (const row of rows) {
    if (activeUserIds.has(row.user_id)) continue
    setJobPhase(row.job_id, 'starting')
    return { ...row, phase: 'starting' }
  }
  return null
}

// ─── status payloads ──────────────────────────────────────────────────────────
export interface QueueStats {
  depth: number
  active: number
  activeUsers: string[]
  waitingUsers: number
  oldestQueuedAt: number | null
  doneLast5m: number
  doneTotal: number
}

export function queueStats(activeUsers: string[]): QueueStats {
  try {
    const depth = (db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM jobs WHERE phase = 'queued'`).get() ?? { c: 0 }).c
    const active = (
      db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM jobs WHERE phase IN ('starting','submitting','collecting')`).get() ?? { c: 0 }
    ).c
    const waitingUsers = (
      db.query<{ c: number }>(`SELECT COUNT(DISTINCT user_id) AS c FROM jobs WHERE phase = 'queued'`).get() ?? { c: 0 }
    ).c
    const oldest = db.query<{ m: number | null }>(`SELECT MIN(created_at) AS m FROM jobs WHERE phase = 'queued'`).get()
    const doneLast5m = (
      db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM items WHERE status = 'done' AND done_at > ?`).get(Date.now() - 300_000) ?? { c: 0 }
    ).c
    const doneTotal = (db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM items WHERE status = 'done'`).get() ?? { c: 0 }).c
    return {
      depth,
      active,
      activeUsers,
      waitingUsers,
      oldestQueuedAt: oldest?.m ?? null,
      doneLast5m,
      doneTotal
    }
  } catch {
    return { depth: 0, active: 0, activeUsers, waitingUsers: 0, oldestQueuedAt: null, doneLast5m: 0, doneTotal: 0 }
  }
}

export function jobStatusPayload(jobId: string): Record<string, unknown> | null {
  const row = jobRow(jobId)
  if (!row) return null
  const items = jobItems(jobId)
  const done = items.filter((i) => i.status === 'done').length
  const failed = items.filter((i) => i.status === 'error').length
  const submitted = items.filter((i) => i.status !== 'queued').length
  return {
    ok: true,
    jobId: row.job_id,
    userId: row.user_id,
    phase: row.phase,
    priority: row.priority,
    total: items.length,
    submitted,
    done,
    failed,
    pending: items.length - done - failed,
    stalled: row.phase === 'stalled',
    error: row.error ?? null,
    lastProgressAt: row.last_progress_at,
    createdAt: row.created_at,
    deadlineAt: row.deadline_at,
    items: items.map((i) => ({ id: i.task_id, status: i.status, error: i.error }))
  }
}

// ─── boot recovery ────────────────────────────────────────────────────────────
/** Crash safety: jobs caught mid-execution when the process died are requeued
 *  (done items keep their images; running items go back to queued). The job a
 *  LIVE engine owns (hot reload) is excluded. Returns the number requeued. */
export function requeueInterruptedJobs(excludeJobId: string | null): number {
  let n = 0
  try {
    const rows = db
      .query<QueueJobRow>(`SELECT * FROM jobs WHERE phase IN ('starting','submitting','collecting')`)
      .all()
    for (const row of rows) {
      if (excludeJobId && row.job_id === excludeJobId) continue
      db.run(`UPDATE items SET status = 'queued' WHERE job_id = ? AND status = 'running'`, [row.job_id])
      setJobPhase(row.job_id, 'queued', null)
      n++
    }
    // also finish jobs whose items are all terminal but phase never settled
    const stale = db.query<QueueJobRow>(`SELECT * FROM jobs WHERE phase IN ('queued')`).all()
    for (const row of stale) {
      if (pendingItems(row.job_id).length === 0 && itemCount(row.job_id) > 0) {
        setJobPhase(row.job_id, 'done')
      }
    }
  } catch (err) {
    console.warn('[flow-queue] recovery failed:', err instanceof Error ? err.message : String(err))
  }
  if (n > 0) console.log(`[flow-queue] boot recovery — requeued ${n} interrupted job(s)`)
  return n
}

/** QUEUE HYGIENE (owner rule 2026-09-08): terminal jobs (done / error /
 *  stalled / canceled) older than the window are deleted with their items —
 *  the 1135 dead items of old history should not linger in the queue view
 *  forever. Done items' files stay on disk (served until purged); the app
 *  saves every image it needs the moment it lands, so the 6h window is far
 *  beyond any real consumer. Called at boot and from the scheduler. */
export function purgeTerminalJobs(olderThanMs = 6 * 3_600_000): number {
  let n = 0
  try {
    const cutoff = Date.now() - olderThanMs
    const rows = db
      .query<{ job_id: string; created_at: number }>(
        `SELECT job_id, created_at FROM jobs WHERE phase IN ('done','error','stalled','canceled')`
      )
      .all()
    for (const row of rows) {
      if (row.created_at >= cutoff) continue
      db.run('DELETE FROM items WHERE job_id = ?', [row.job_id])
      db.run('DELETE FROM jobs WHERE job_id = ?', [row.job_id])
      n++
    }
    if (n > 0) console.log(`[flow-queue] purged ${n} terminal job(s) older than ${Math.round(olderThanMs / 3_600_000)}h`)
  } catch (err) {
    console.warn('[flow-queue] purge failed:', err instanceof Error ? err.message : String(err))
  }
  return n
}

// ─── per-user session store (multi-tenant Flow accounts) ─────────────────────
// Each 10k-user brings their OWN Google Flow account: sessions/{userId}.json
// holds their Cookie-Editor export + their Flow project URL. The default user
// keeps the legacy session-cookies.json + persistent profile flow.
export function saveUserSession(userId: string, session: UserSession): void {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true })
  fs.writeFileSync(path.join(SESSIONS_DIR, `${userId}.json`), JSON.stringify(session, null, 2))
}

export function loadUserSession(userId: string): UserSession | null {
  try {
    const raw = fs.readFileSync(path.join(SESSIONS_DIR, `${userId}.json`), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<UserSession>
    if (!parsed || !Array.isArray(parsed.cookies)) return null
    return {
      email: typeof parsed.email === 'string' ? parsed.email : null,
      projectUrl: typeof parsed.projectUrl === 'string' && parsed.projectUrl.startsWith('https://flow.google.com/') ? parsed.projectUrl : null,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      cookies: parsed.cookies
    }
  } catch {
    return null
  }
}

export function listUserSessions(): Array<{ userId: string; email: string | null; savedAt: number; hasProjectUrl: boolean }> {
  try {
    return fs
      .readdirSync(SESSIONS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const userId = f.slice(0, -5)
        const s = loadUserSession(userId)
        return { userId, email: s?.email ?? null, savedAt: s?.savedAt ?? 0, hasProjectUrl: !!s?.projectUrl }
      })
  } catch {
    return []
  }
}
