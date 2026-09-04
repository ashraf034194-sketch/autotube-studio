// ── Video/image-job ownership — "har user ka apna sub khuch" ─────────────────
//
// Assembled MP4s and pipeline images are served by their own job ids
// (vid-<ts>-<rand> / img-<ts>-<rand>), which live on the worker job stores,
// not directly on the AutopilotRun. The link between them: an autopilot run's
// live.video.jobId / live.images.jobId / artifacts.imageJobId /
// artifacts.video.jobId. This helper decides whether a SIGNED-IN user owns a
// given job id:
//
//   1. in-memory autopilot runs (live + finished) belonging to the user
//   2. persisted AutopilotRun rows (survives restarts) — JSON LIKE match
//
// Raw SQL on purpose: behaves identically on fresh AND stale Prisma clients.
// The jobIds are charset-validated by the calling routes ([A-Za-z0-9_-]), so
// the LIKE patterns are injection-safe.

import { db } from '@/lib/db'
import { autopilotJobs } from './store'

export async function userOwnsVideoJob(jobId: string, userId: string): Promise<boolean> {
  // 1 — live/recent in-memory runs (video job, image job, artifacts)
  for (const job of autopilotJobs.values()) {
    if (job.userId !== userId) continue
    if (job.live?.video?.jobId === jobId) return true
    if (job.live?.images?.jobId === jobId) return true
    if (job.artifacts?.imageJobId === jobId) return true
    if (job.artifacts?.video?.jobId === jobId) return true
  }
  // 2 — persisted rows (restart-surviving proof of ownership). The LIKE
  // patterns match BOTH shapes: the inner "jobId" keys (live.images.jobId,
  // live.video.jobId, artifacts.video.jobId) and artifacts.imageJobId.
  try {
    const jobIdPattern = `%"jobId":"${jobId}"%`
    const imageJobPattern = `%"imageJobId":"${jobId}"%`
    const rows = (await db.$queryRawUnsafe(
      `SELECT id FROM AutopilotRun WHERE userId = ? AND (live LIKE ? OR artifacts LIKE ? OR artifacts LIKE ?) LIMIT 1`,
      userId,
      jobIdPattern,
      imageJobPattern,
      jobIdPattern
    )) as unknown[]
    return rows.length > 0
  } catch {
    return false
  }
}
