// ── AutoTube Autopilot — SQLite run persistence (raw-SQL) ────────────────────
//
// THE OVERNIGHT PROMISE, PART 1: "Start the video, close the laptop — it
// still gets made & published."
//
// The pipeline always ran server-side, but until now the RUN STATE lived only
// in the process's memory Map. A dev-server restart (hot reload, crash,
// sandbox reboot) evaporated it → the morning-after lookup 404'd → "Your
// script back to wizard please try again", and the video never existed.
//
// This module mirrors every run into the AutopilotRun SQLite table:
//   • the ORIGINAL transcript (the run's input — re-drive restarts from it)
//   • settings, publish plan, stage/office/live/artifacts JSON snapshots
//   • status + resumeAt (the quota-wait wake-up time)
// The recovery scheduler (recovery.ts) reads these rows on boot / every 30s
// and re-drives anything the process lost.
//
// WHY RAW SQL: the dev server's PrismaClient instance was created BEFORE the
// AutopilotRun model existed (db:push regenerates the client on disk, but a
// running process keeps its stale copy — db.autopilotRun would be undefined
// there). $executeRawUnsafe/$queryRawUnsafe work identically on the stale
// client and on any fresh one, so persistence needs no server restart. The
// table itself is already live in db/custom.db (prisma db push).

import type { AutopilotJob, AutopilotSettings, PublishPlan, PublishState, OfficeEvent, AutopilotStage, AutopilotStageKey } from '@/lib/autopilot/types'
import { db } from '@/lib/db'
import type { AutopilotJobInternal } from './store'

/** Terminal rows are kept 24h (visible in Projects after a restart), then
 *  pruned by the recovery tick. Non-terminal rows are never pruned here —
 *  they belong to the recovery scheduler until they finish. */
export const TERMINAL_ROW_TTL_MS = 24 * 60 * 60 * 1000

const VALID_STATUSES = new Set([
  'running',
  'awaiting_images',
  'waiting_quota',
  'completed',
  'failed'
])

const VALID_STAGE_KEYS = new Set<AutopilotStageKey>([
  'rewrite',
  'voiceover',
  'prompts',
  'images',
  'video'
])

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** DateTime columns can come back as Date, ISO string, or epoch number
 *  depending on which Prisma client build serves the raw row — normalize. */
function toMs(v: unknown): number | null {
  if (v == null) return null
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') {
    const p = Date.parse(v)
    return Number.isNaN(p) ? null : p
  }
  return null
}

/** Serialize a job into its DB row (never throws — persistence is
 *  best-effort and must never take the pipeline down with it). */
export async function persistRun(job: AutopilotJobInternal): Promise<void> {
  try {
    await db.$executeRawUnsafe(
      `INSERT INTO AutopilotRun
         (id, userId, transcript, settings, publishPlan, status, resumeAt, quotaWaits,
          redriveCount, stages, office, live, artifacts, publish, error, failedStage, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         userId = excluded.userId,
         transcript = excluded.transcript,
         settings = excluded.settings,
         publishPlan = excluded.publishPlan,
         status = excluded.status,
         resumeAt = excluded.resumeAt,
         quotaWaits = excluded.quotaWaits,
         redriveCount = excluded.redriveCount,
         stages = excluded.stages,
         office = excluded.office,
         live = excluded.live,
         artifacts = excluded.artifacts,
         publish = excluded.publish,
         error = excluded.error,
         failedStage = excluded.failedStage,
         updatedAt = excluded.updatedAt`,
      job.id,
      job.userId,
      job.transcript ?? '',
      JSON.stringify(job.settings),
      job.publishPlan ? JSON.stringify(job.publishPlan) : null,
      job.status,
      job.resumeAt != null ? new Date(job.resumeAt).toISOString() : null,
      job.quotaWaits ?? 0,
      job.redriveCount ?? 0,
      JSON.stringify(job.stages),
      JSON.stringify(job.office ?? []),
      JSON.stringify(job.live),
      JSON.stringify(job.artifacts),
      job.publish ? JSON.stringify(job.publish) : null,
      job.error ?? null,
      job.failedStage ?? null,
      new Date(job.createdAt).toISOString(),
      new Date().toISOString()
    )
  } catch (err) {
    console.error(
      `[autopilot-persist] failed to save run ${job.id}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

/** Debounced persistence: stage details update every 1-2s; writing SQLite on
 *  every tick would be chatty. Coalesces to one write per job per 3s, with a
 *  final flush via persistRunNow on terminal transitions. */
const PERSIST_DEBOUNCE_MS = 3000
const gTimers = globalThis as unknown as {
  __autopilotPersistTimers?: Map<string, ReturnType<typeof setTimeout>>
}
const timers: Map<string, ReturnType<typeof setTimeout>> =
  (gTimers.__autopilotPersistTimers ??= new Map())

export function persistRunSoon(job: AutopilotJobInternal): void {
  const existing = timers.get(job.id)
  if (existing) clearTimeout(existing)
  const t = setTimeout(() => {
    timers.delete(job.id)
    void persistRun(job)
  }, PERSIST_DEBOUNCE_MS)
  timers.set(job.id, t)
}

/** Immediate write + cancel any pending debounce. */
export async function persistRunNow(job: AutopilotJobInternal): Promise<void> {
  const existing = timers.get(job.id)
  if (existing) {
    clearTimeout(existing)
    timers.delete(job.id)
  }
  await persistRun(job)
}

/** AUDIT fix (D16 — the DELETE resurrect race): cancel a run's pending
 *  debounced persist WITHOUT writing. Called by DELETE /api/autopilot so a
 *  3s-late debounce flush cannot re-INSERT a just-deleted row (which also
 *  made the run count toward the 3-run cap). */
export function cancelPersist(jobId: string): void {
  const existing = timers.get(jobId)
  if (existing) {
    clearTimeout(existing)
    timers.delete(jobId)
  }
}

/** AUDIT fix (C1 — dead "Open project" links): resolve the run id that owns
 *  a VIDEO-ASSEMBLY job id. The Projects page stores videoJobId on
 *  scheduled-upload rows, but the Build page polls /api/autopilot?id=<RUN
 * id> — the namespace mismatch showed "That build expired" for existing
 *  projects. Mirrors video-ownership.ts's LIKE patterns (live.video.jobId /
 *  artifacts.video.jobId). Returns null when no run owns the video job. */
export async function resolveRunIdByVideoJobId(
  userId: string,
  videoJobId: string
): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(videoJobId)) return null
  try {
    const jobIdPattern = `%;"jobId":"${videoJobId}"%`
    const rows = (await db.$queryRawUnsafe(
      `SELECT id FROM AutopilotRun WHERE userId = ? AND (live LIKE ? OR artifacts LIKE ?) ORDER BY createdAt DESC LIMIT 1`,
      userId,
      jobIdPattern,
      jobIdPattern
    )) as { id: string }[]
    return rows[0]?.id ?? null
  } catch {
    return null
  }
}

/** Raw row shape (strings/Date|number per column — normalized in revive). */
interface RawRunRow {
  id: string
  userId?: string | null
  transcript: string
  settings: string
  publishPlan: string | null
  status: string
  resumeAt: unknown
  quotaWaits: number | null
  stages: string
  office: string
  live: string
  artifacts: string
  publish: string | null
  error: string | null
  failedStage: string | null
  redriveCount?: number | null
  createdAt: unknown
  updatedAt: unknown
}

/** Rebuild an in-memory job (without resume/audio context) from a DB row.
 *  Used by: GET ?id= (single-run revival), the recovery scheduler (orphans),
 *  and the ?list=1 merge. Returns null when the row is unusable. */
export function reviveRunFromRow(row: RawRunRow): AutopilotJobInternal | null {
  if (!VALID_STATUSES.has(row.status)) return null
  const settings = safeJson<AutopilotSettings>(row.settings, {
    imageSource: 'search',
    scriptMode: 'asis',
    // Character lock: older rows never stored this — revive with it OFF
    // (empty = the run behaves exactly as it did before the field existed).
    characterPrompt: '',
    voice: 'en-US-ChristopherNeural',
    speed: 1,
    visualStyle: 'cinematic',
    customStyle: '',
    lighting: 'cinematic-light',
    composition: 'medium-shot',
    customComposition: '',
    music: 'none',
    resolution: '1080p',
    captions: true,
    transitions: true,
    titleCard: true,
    highlights: true,
    outro: true
  })
  const stages = safeJson<AutopilotStage[]>(row.stages, []).filter((s) =>
    VALID_STAGE_KEYS.has(s.key)
  )
  // AUDIT fix (D17 — corrupt rows crashed re-drives): ensure ALL five stage
  // keys exist after filtering. A row whose stages JSON lost one entry
  // previously made findStage()'s non-null assertion throw inside
  // runVideoStage's error path → unhandled rejection from the recovery tick.
  const stageOrder: AutopilotStageKey[] = ['rewrite', 'voiceover', 'prompts', 'images', 'video']
  const byKey = new Map(stages.map((s) => [s.key, s]))
  const normalizedStages: AutopilotStage[] = stageOrder.map(
    (key) =>
      byKey.get(key) ?? {
        key,
        label: key,
        status: 'pending' as const,
        detail: null,
        progress: null
      }
  )
  if (stages.length === 0) return null

  const createdAt = toMs(row.createdAt) ?? Date.now()
  const resumeAt = toMs(row.resumeAt) ?? undefined

  // Defensive revive: a legacy/corrupt row's live JSON may parse but miss
  // sub-objects — merge defaults underneath so consumers never see undefined
  // live.images / live.voiceover / live.video.
  const liveDefaults: AutopilotJob['live'] = {
    voiceover: { status: 'error', completedChunks: 0, totalChunks: 0, currentLabel: null },
    images: {
      jobId: null,
      source: settings.imageSource,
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
  const liveParsed = safeJson<Partial<AutopilotJob['live']>>(row.live, {})

  const job: AutopilotJobInternal = {
    id: row.id,
    userId: row.userId ?? '',
    status: row.status as AutopilotJob['status'],
    createdAt,
    settings,
    publishPlan: row.publishPlan
      ? safeJson<PublishPlan | null>(row.publishPlan, null) ?? undefined
      : undefined,
    publish: row.publish
      ? safeJson<PublishState | null>(row.publish, null) ?? undefined
      : undefined,
    office: safeJson<OfficeEvent[]>(row.office, []),
    stages: normalizedStages,
    live: {
      voiceover: { ...liveDefaults.voiceover, ...liveParsed.voiceover },
      images: { ...liveDefaults.images, ...liveParsed.images },
      video: { ...liveDefaults.video, ...liveParsed.video }
    },
    artifacts: safeJson<AutopilotJob['artifacts']>(row.artifacts, {}),
    error: row.error ?? undefined,
    failedStage:
      row.failedStage && VALID_STAGE_KEYS.has(row.failedStage as AutopilotStageKey)
        ? (row.failedStage as AutopilotStageKey)
        : undefined,
    resumeAt,
    quotaWaits: row.quotaWaits ?? 0,
    redriveCount: row.redriveCount ?? 0,
    transcript: row.transcript
  }
  return job
}

/** Load ONE run row by id (for GET ?id= revival). Callers MUST verify
 *  ownership against the session user before serving the snapshot. */
export async function loadRunRow(id: string): Promise<AutopilotJobInternal | null> {
  try {
    const rows = (await db.$queryRawUnsafe(
      `SELECT * FROM AutopilotRun WHERE id = ? LIMIT 1`,
      id
    )) as RawRunRow[]
    const row = rows[0]
    if (!row) return null
    return reviveRunFromRow(row)
  } catch {
    return null
  }
}

/** Load every run row (recovery tick + list merge). Filter by userId at the
 *  call site — the recovery scheduler works for ALL users server-side. */
export async function loadAllRunRows(): Promise<AutopilotJobInternal[]> {
  try {
    const rows = (await db.$queryRawUnsafe(
      `SELECT * FROM AutopilotRun ORDER BY createdAt DESC`
    )) as RawRunRow[]
    const jobs: AutopilotJobInternal[] = []
    for (const row of rows) {
      const job = reviveRunFromRow(row)
      if (job) jobs.push(job)
    }
    return jobs
  } catch {
    return []
  }
}
