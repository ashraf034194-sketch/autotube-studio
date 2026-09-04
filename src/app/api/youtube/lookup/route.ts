import { NextRequest, NextResponse } from 'next/server'
import { lookupChannel } from '@/lib/youtube/lookup'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/youtube/lookup  { input: "channel URL | @handle | Channel ID" }
 *
 * Identifies the channel from PUBLIC data only (no login, no permission):
 * returns { channelId, handle, title, avatar, subscribers, url, source }.
 * Used by the "channel URL + one click" connect flow so the user can SEE
 * which channel was found before pressing Connect.
 */
export async function POST(req: NextRequest) {
  // Session-gated (any signed-in account may look up public channels).
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  let body: { input?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const input = body.input?.trim()
  if (!input) {
    return NextResponse.json(
      { error: 'Paste your channel link, @handle, or Channel ID.' },
      { status: 400 }
    )
  }
  if (input.length > 300) {
    return NextResponse.json({ error: 'That input is too long.' }, { status: 400 })
  }

  try {
    const channel = await lookupChannel(input)
    return NextResponse.json({ ok: true, channel })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Channel lookup failed.' },
      { status: 400 }
    )
  }
}
