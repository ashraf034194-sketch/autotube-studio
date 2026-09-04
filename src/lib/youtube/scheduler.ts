// ── Scheduled YouTube auto-upload — background scheduler ─────────────────────
//
// Started ONCE per server process from src/instrumentation.ts (Next.js
// register() hook) and runs on a 30s interval — completely independent of any
// browser/laptop. Jobs and credentials live in SQLite (Prisma), so they
// survive dev-server restarts; the next tick simply picks the work back up.
//
// Per tick:
//   • reset stale "uploading" rows (crashed mid-upload) back to pending
//   • pick DUE pending rows (scheduledAt <= now) not already in flight
//   • upload (streamed, resumable protocol) → mark done / error with retry
//
// Retries: up to 5 attempts with growing spacing (3 min × attempt) — a
// transient network/API hiccup never kills a scheduled upload permanently.

import { db as prisma } from '../db'
import { uploadVideo } from './upload'
import { resolveUploadCredentials } from './oauth'

const TICK_MS = 30_000
const MAX_ATTEMPTS = 5
const MAX_CONCURRENT_UPLOADS = 2
const STALE_UPLOADING_MS = 6 * 60_000
const RETRY_BASE_MS = 3 * 60_000

const gSched = globalThis as unknown as {
  __ytSchedulerStarted?: boolean
  __ytInFlight?: Set<string>
}

function log(msg: string): void {
  console.log(`[youtube] ${msg}`)
}

async function dueForRetry(lastAttemptAt: Date | null, attempts: number): boolean {
  if (attempts <= 0) return true
  if (!lastAttemptAt) return true
  return Date.now() - lastAttemptAt.getTime() >= RETRY_BASE_MS * Math.min(attempts, 5)
}

/** Try ONE scheduled upload row end-to-end and persist the outcome.
 *  The row's OWNER decides which connected channel uploads it (per-user
 *  YoutubeSettings + per-user credentials). */
async function processUploadRow(row: {
  id: string
  userId: string
  videoJobId: string
  filePath: string
  title: string
  description: string | null
  tags: string | null
  privacy: string
  categoryId: string
  thumbnailPath: string | null
  attempts: number
}): Promise<void> {
  const settings = await prisma.youtubeSettings.findUnique({ where: { userId: row.userId } })
  if (!settings) return // disconnected since the row was created — leave pending

  try {
    const creds = await resolveUploadCredentials(row.userId)
    const result = await uploadVideo(
      creds,
      {
        filePath: row.filePath,
        title: row.title,
        description: row.description ?? undefined,
        tags: (row.tags ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        privacy:
          row.privacy === 'unlisted' || row.privacy === 'private'
            ? (row.privacy as 'unlisted' | 'private')
            : 'public',
        categoryId: row.categoryId,
        thumbnailPath: row.thumbnailPath ?? undefined
      }
    )
    await prisma.scheduledUpload.update({
      where: { id: row.id },
      data: {
        status: 'done',
        youtubeVideoId: result.videoId,
        youtubeUrl: result.url,
        uploadedAt: new Date(),
        error: null,
        attempts: row.attempts + 1,
        lastAttemptAt: new Date()
      }
    })
    log(
      `Uploaded "${row.title}" (${row.videoJobId}) → ${result.url}${result.thumbnailSet ? ' + thumbnail' : ''}`
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const attempts = row.attempts + 1
    const final = attempts >= MAX_ATTEMPTS
    await prisma.scheduledUpload.update({
      where: { id: row.id },
      data: {
        status: final ? 'error' : 'pending',
        error: message.slice(0, 500),
        attempts,
        lastAttemptAt: new Date()
      }
    })
    log(
      `Upload attempt ${attempts}/${MAX_ATTEMPTS} failed for "${row.title}": ${message.slice(0, 160)}${final ? ' — giving up (check credentials/quota).' : ' — will retry.'}`
    )
  }
}

async function tick(): Promise<void> {
  const inFlight = (gSched.__ytInFlight ??= new Set<string>())
  try {
    // 1 — a row stuck "uploading" for 6+ minutes means a dead process or a
    //     crashed upload: hand it back to the pending pool (attempts kept).
    const stale = await prisma.scheduledUpload.findMany({
      where: { status: 'uploading', updatedAt: { lt: new Date(Date.now() - STALE_UPLOADING_MS) } }
    })
    for (const s of stale) {
      await prisma.scheduledUpload.update({ where: { id: s.id }, data: { status: 'pending' } })
      log(`Recovered a stuck upload (${s.title}) — back to pending.`)
    }

    // 2 — due pending rows, oldest first
    const due = await prisma.scheduledUpload.findMany({
      where: {
        status: 'pending',
        scheduledAt: { lte: new Date() },
        attempts: { lt: MAX_ATTEMPTS }
      },
      orderBy: { scheduledAt: 'asc' },
      take: 10
    })

    for (const row of due) {
      if (inFlight.has(row.id)) continue
      if (!row.filePath || !(await fileExists(row.filePath))) {
        await prisma.scheduledUpload.update({
          where: { id: row.id },
          data: {
            status: 'error',
            error: 'Video file not found on disk — it may have expired before the scheduled time.',
            attempts: row.attempts + 1,
            lastAttemptAt: new Date()
          }
        })
        log(`Missing file for scheduled upload "${row.title}" — marked error.`)
        continue
      }
      if (!dueForRetry(row.lastAttemptAt, row.attempts)) continue // backoff
      if (inFlight.size >= MAX_CONCURRENT_UPLOADS) break

      // claim atomically (status=uploading) so the next tick skips it
      const claimed = await prisma.scheduledUpload
        .updateMany({
          where: { id: row.id, status: 'pending' },
          data: { status: 'uploading', updatedAt: new Date() }
        })
        .catch(() => ({ count: 0 }))
      if (claimed.count === 0) continue
      inFlight.add(row.id)
      log(`Starting upload "${row.title}" (${row.variant}, attempt ${row.attempts + 1}).`)
      void processUploadRow(row).finally(() => inFlight.delete(row.id))
    }
  } catch (err) {
    log(`scheduler tick error: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const fs = await import('fs')
    return fs.existsSync(path) && fs.statSync(path).size > 1024
  } catch {
    return false
  }
}

/** Idempotent (globalThis-guarded) start. Called from instrumentation.ts. */
export function startYoutubeScheduler(): void {
  if (gSched.__ytSchedulerStarted) return
  gSched.__ytSchedulerStarted = true
  log('Scheduler watching for scheduled uploads (every 30s) — uploads run server-side, no laptop needed.')
  setInterval(() => void tick(), TICK_MS)
  // first tick soon after boot (catch up on anything due while we were down)
  setTimeout(() => void tick(), 5_000)
}
