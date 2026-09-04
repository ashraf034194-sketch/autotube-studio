import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { userOwnsVideoJob } from '@/lib/autopilot/video-ownership'
import { getVideoOutputPath, getVideoCompressedOutputPath } from '@/lib/video-assembly'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Stream the finished MP4 with HTTP Range support so the <video> element can
 * seek freely. Path: /api/video/download?jobId=xxx
 *
 * Task 20-b: `&variant=compressed` streams the smaller re-encoded variant
 * (output-compressed.mp4, produced by POST /api/video/compress) instead of
 * the original — the filename gets a `-compressed` suffix. Default variant
 * (no param or anything else) stays the original output.mp4.
 */
export async function GET(req: NextRequest) {
  // Per-account: downloads are only served to the video's owner.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  const jobId = req.nextUrl.searchParams.get('jobId')
  if (!jobId) {
    return NextResponse.json({ error: 'Missing jobId query param.' }, { status: 400 })
  }

  // Ownership check BEFORE any file access.
  if (!(await userOwnsVideoJob(jobId, userId))) {
    return NextResponse.json(
      { error: 'This video belongs to a different account.' },
      { status: 404 }
    )
  }

  const compressed = req.nextUrl.searchParams.get('variant') === 'compressed'
  const filePath = compressed ? getVideoCompressedOutputPath(jobId) : getVideoOutputPath(jobId)
  const filename = compressed ? `autotube-${jobId}-compressed.mp4` : `autotube-${jobId}.mp4`
  if (!fs.existsSync(filePath)) {
    return NextResponse.json(
      compressed
        ? {
            error:
              'Compressed video not found. Start it with POST /api/video/compress first, and wait for status "done".'
          }
        : { error: 'Video file not found. The job may not be done yet or has expired.' },
      { status: 404 }
    )
  }

  const stat = fs.statSync(filePath)
  const fileSize = stat.size
  const range = req.headers.get('range')

  // No range → serve the whole file (200 OK). Browsers usually send range.
  if (!range) {
    const buf = fs.readFileSync(filePath)
    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(fileSize),
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600'
      }
    })
  }

  // Range request → 206 Partial Content
  const match = /bytes=(\d*)-(\d*)/.exec(range)
  if (!match) {
    return new NextResponse(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${fileSize}` }
    })
  }
  const start = match[1] ? parseInt(match[1], 10) : 0
  const end = match[2] ? parseInt(match[2], 10) : fileSize - 1
  if (start > end || start >= fileSize) {
    return new NextResponse(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${fileSize}` }
    })
  }
  const chunkSize = end - start + 1
  const fd = fs.openSync(filePath, 'r')
  const buf = Buffer.alloc(chunkSize)
  fs.readSync(fd, buf, 0, chunkSize, start)
  fs.closeSync(fd)

  return new NextResponse(new Uint8Array(buf), {
    status: 206,
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(chunkSize),
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600'
    }
  })
}
