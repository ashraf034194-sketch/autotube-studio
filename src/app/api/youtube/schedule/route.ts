import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { db } from '@/lib/db'
import { getVideoCompressedOutputPath, getVideoOutputPath } from '@/lib/video-assembly'
import { THUMBNAIL_ROOT } from '@/lib/youtube/thumbnail'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Scheduled YouTube uploads.
 *
 *  GET              — list scheduled uploads (newest first, limit 25)
 *  POST             — schedule one: { videoJobId, variant?, title, description?,
 *                     tags?, privacy?, categoryId?, thumbnailPath?, scheduledAt?
 *                     (ISO — omit for "upload now") }. The video file must
 *                     already exist.
 *  DELETE ?id=…     — cancel a still-pending upload.
 *
 * The row is persisted in SQLite; the background scheduler
 * (src/lib/youtube/scheduler.ts, started at server boot) picks it up at the
 * scheduled time and performs the upload server-side — no browser, no laptop.
 */
export async function GET() {
  try {
    const rows = await db.scheduledUpload.findMany({
      orderBy: { createdAt: 'desc' },
      take: 25
    })
    return NextResponse.json({ uploads: rows })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to list scheduled uploads.' },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  let body: {
    videoJobId?: string
    variant?: string
    title?: string
    description?: string
    tags?: string
    privacy?: string
    categoryId?: string
    thumbnailPath?: string
    scheduledAt?: string
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const videoJobId = body.videoJobId?.trim() ?? ''
  if (!videoJobId) {
    return NextResponse.json({ error: 'Missing videoJobId.' }, { status: 400 })
  }
  const title = (body.title ?? '').trim().slice(0, 100)
  if (!title) {
    return NextResponse.json({ error: 'A video title is required (max 100 characters).' }, { status: 400 })
  }

  const variant = body.variant === 'compressed' ? 'compressed' : 'original'
  const filePath = variant === 'compressed' ? getVideoCompressedOutputPath(videoJobId) : getVideoOutputPath(videoJobId)
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 1024) {
    return NextResponse.json(
      {
        error:
          variant === 'compressed'
            ? 'Compressed video not found — create it first (Download → Compressed).'
            : 'Video file not found — the run may not be finished yet.'
      },
      { status: 404 }
    )
  }

  // Only allow scheduling when a channel is connected (honest failure up front).
  const settings = await db.youtubeSettings.findUnique({ where: { id: 'singleton' } })
  if (!settings) {
    return NextResponse.json(
      { error: 'Connect your YouTube channel first (one-time setup).' },
      { status: 400 }
    )
  }

  let scheduledAt: Date
  if (body.scheduledAt) {
    const parsed = new Date(body.scheduledAt)
    if (Number.isNaN(parsed.getTime())) {
      return NextResponse.json({ error: 'Invalid scheduledAt — send an ISO timestamp.' }, { status: 400 })
    }
    scheduledAt = parsed
  } else {
    scheduledAt = new Date() // upload on the next scheduler tick (~≤30s)
  }

  const privacy =
    body.privacy === 'unlisted' || body.privacy === 'private'
      ? body.privacy
      : body.privacy === 'public'
        ? 'public'
        : settings.defaultPrivacy

  const categoryId = ['1', '2', '10', '15', '17', '19', '20', '22', '23', '24', '25', '26', '27', '28', '29']
    .includes(body.categoryId ?? '')
    ? (body.categoryId as string)
    : '27'

  // Optional AI viral thumbnail — accept ONLY files inside the thumbnails
  // root (the upload lib re-checks size/limits at upload time).
  let thumbnailPath: string | null = null
  if (body.thumbnailPath) {
    const candidate = body.thumbnailPath.trim()
    const resolved = path.resolve(candidate)
    if (
      resolved.startsWith(THUMBNAIL_ROOT + path.sep) &&
      fs.existsSync(resolved) &&
      fs.statSync(resolved).size > 1024
    ) {
      thumbnailPath = resolved
    }
  }

  const row = await db.scheduledUpload.create({
    data: {
      videoJobId,
      filePath,
      variant,
      title,
      description: (body.description ?? '').slice(0, 4900) || null,
      tags: (body.tags ?? '').slice(0, 300) || null,
      privacy,
      categoryId,
      thumbnailPath,
      scheduledAt,
      status: 'pending'
    }
  })
  const when =
    scheduledAt.getTime() <= Date.now() + 60_000
      ? 'on the next tick (~30s)'
      : scheduledAt.toISOString()
  console.log(`[youtube] Scheduled "${title}" (${variant}) for ${when} — upload will run server-side.`)
  return NextResponse.json({ ok: true, upload: row })
}

export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id')
  if (!id) {
    return NextResponse.json({ error: 'Missing id query param.' }, { status: 400 })
  }
  const row = await db.scheduledUpload.findUnique({ where: { id } })
  if (!row) {
    return NextResponse.json({ error: 'Scheduled upload not found.' }, { status: 404 })
  }
  if (row.status === 'done') {
    return NextResponse.json({ error: 'This video is already on YouTube.' }, { status: 400 })
  }
  if (row.status === 'uploading') {
    return NextResponse.json({ error: 'Upload in progress — wait for it to finish.' }, { status: 400 })
  }
  await db.scheduledUpload.update({ where: { id }, data: { status: 'canceled', error: null } })
  return NextResponse.json({ ok: true })
}
