import { NextRequest, NextResponse } from 'next/server'
import { buildYoutubeSeoPack } from '@/lib/youtube/seo'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 120

/**
 * POST /api/youtube/seo — turn the finished video's narration script into a
 * complete YouTube SEO pack (title, description with ⏱ chapters, tags,
 * hashtags, category, thumbnail overlay text + background concept).
 *
 * Body: { script (required), durationSeconds?, topic? }
 * → { ok, source: 'llm' | 'fallback', pack }
 *
 * Pure content generation — no YouTube credentials needed, so this works even
 * before the channel is connected. The pack fills the publish form and feeds
 * /api/youtube/thumbnail.
 */
export async function POST(req: NextRequest) {
  let body: { script?: string; durationSeconds?: number; topic?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const script = body.script?.trim() ?? ''
  if (script.length < 50) {
    return NextResponse.json(
      { error: 'A narration script of at least 50 characters is required.' },
      { status: 400 }
    )
  }

  const durationSeconds =
    typeof body.durationSeconds === 'number' && body.durationSeconds > 0
      ? body.durationSeconds
      : undefined
  const topic = body.topic?.trim() || undefined

  try {
    const { pack, source } = await buildYoutubeSeoPack({ script, durationSeconds, topic })
    return NextResponse.json({ ok: true, source, pack })
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'SEO generation failed — try again in a moment.'
      },
      { status: 500 }
    )
  }
}
