import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import { generateViralThumbnail, resolveThumbnailPath } from '@/lib/youtube/thumbnail'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 180

/**
 * Viral AI thumbnail for one finished video.
 *
 *  POST { videoJobId, text?, concept? }
 *      → AI background (from the SEO pack's concept) + giant outlined ALL-CAPS
 *        text overlay → 1280×720 JPEG (<2MB) on disk.
 *      → { ok, path, url, bytes, version }   — path goes into the schedule
 *        form and is uploaded with the video by the scheduler.
 *
 *  GET ?jobId=…&v=… → the JPEG itself (for <img> previews). Paths are
 *  resolved ONLY through resolveThumbnailPath — no directory traversal.
 *
 * Pure generation — works before the channel is connected (content prep).
 */
export async function POST(req: NextRequest) {
  let body: { videoJobId?: string; text?: string; concept?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const videoJobId = body.videoJobId?.trim() ?? ''
  if (!videoJobId) {
    return NextResponse.json({ error: 'Missing videoJobId.' }, { status: 400 })
  }

  try {
    const thumb = await generateViralThumbnail({
      videoJobId,
      text: body.text,
      concept: body.concept
    })
    return NextResponse.json({ ok: true, ...thumb })
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Thumbnail generation failed — try again.'
      },
      { status: 500 }
    )
  }
}

export async function GET(req: NextRequest) {
  const jobId = req.nextUrl.searchParams.get('jobId') ?? ''
  const version = req.nextUrl.searchParams.get('v') ?? ''
  const filePath = resolveThumbnailPath(jobId, version)
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).size < 1024) {
    return NextResponse.json({ error: 'Thumbnail not found.' }, { status: 404 })
  }
  const bytes = fs.readFileSync(filePath)
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'public, max-age=3600'
    }
  })
}
