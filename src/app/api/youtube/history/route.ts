import { NextResponse } from 'next/server'
import path from 'path'
import { db } from '@/lib/db'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { THUMBNAIL_ROOT } from '@/lib/youtube/thumbnail'
import { resolveRunIdByVideoJobId } from '@/lib/autopilot/persist'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Published-videos history for the dashboard "Your videos" feed (Bug 3:
 * "completion ke baad project kahan hai pata nahi" — finished videos were
 * only discoverable through the wizard's live screen, which forgets runs
 * after the in-memory TTL).
 *
 *  GET → the 20 most recent ScheduledUpload rows (SQLite — survives dev
 *        server restarts and the in-memory job TTL), newest first:
 *        { ok: true, uploads: [{ id, videoJobId, title, status, privacy,
 *          youtubeUrl, thumbnailUrl, createdAt, uploadedAt, scheduledAt,
 *          error }] }
 *
 * Thumbnails reuse the EXISTING serving route — /api/youtube/thumbnail?
 * jobId=…&v=… — which itself re-validates every (jobId, version) pair via
 * resolveThumbnailPath (safe charset + no directory traversal) and streams
 * the JPEG from disk. Here we only accept thumbnailPath values INSIDE
 * THUMBNAIL_ROOT (the same rule the schedule POST route applies) and derive
 * the version from the file name, so no new arbitrary-file route exists.
 * When there is no usable thumbnail the field is null and the UI renders a
 * gradient placeholder.
 */

/** Same shape/charset resolveThumbnailPath enforces on the serving route. */
const SAFE_JOBID = /^[A-Za-z0-9_-]{1,80}$/
const SAFE_VERSION = /^\d{1,15}$/

function thumbnailUrlFor(videoJobId: string, thumbnailPath: string | null): string | null {
  if (!thumbnailPath) return null
  const resolved = path.resolve(thumbnailPath)
  if (!resolved.startsWith(THUMBNAIL_ROOT + path.sep)) return null
  const version = path.basename(resolved, '.jpg')
  if (!SAFE_JOBID.test(videoJobId) || !SAFE_VERSION.test(version)) return null
  // EXACT URL format generateViralThumbnail returns (thumbnail.ts):
  return `/api/youtube/thumbnail?jobId=${encodeURIComponent(videoJobId)}&v=${encodeURIComponent(version)}`
}

export async function GET() {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  try {
    const rows = await db.scheduledUpload.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 20
    })
    const uploads = await Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        // videoJobId lets the dashboard link an upload row back to the
        // in-memory run that produced it (dedup in the merged feed).
        videoJobId: row.videoJobId,
        // AUDIT fix (C1): the run id that owns this video job — the Projects
        // page's "Open project" previously wrote videoJobId into the Build
        // page's RUN-id localStorage key and landed on a dead "expired"
        // card. Resolved via the same LIKE scan as GET ?byVideoJobId.
        autopilotId: await resolveRunIdByVideoJobId(userId, row.videoJobId),
        title: row.title,
        status: row.status,
        privacy: row.privacy,
        youtubeUrl: row.youtubeUrl ?? null,
        thumbnailUrl: thumbnailUrlFor(row.videoJobId, row.thumbnailPath),
        createdAt: row.createdAt,
        uploadedAt: row.uploadedAt ?? null,
        scheduledAt: row.scheduledAt,
        error: row.error ?? null
      }))
    )
    return NextResponse.json({ ok: true, uploads })
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load the upload history.'
      },
      { status: 500 }
    )
  }
}
