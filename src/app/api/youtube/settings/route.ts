import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { fetchMyChannel } from '@/lib/youtube/upload'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * YouTube channel connection (one-time setup).
 *
 *  GET    — connection status (never returns the secrets themselves)
 *  POST   — save credentials { clientId, clientSecret, refreshToken } and
 *           immediately verify them against the real YouTube API (the channel
 *           name/title is stored for honest UI display)
 *  DELETE — disconnect (clears the stored credentials; scheduled uploads stop)
 *
 * The credentials live in the on-disk SQLite db, so the connection survives
 * server restarts — every future upload is fully headless.
 */
export async function GET() {
  try {
    const s = await db.youtubeSettings.findUnique({ where: { id: 'singleton' } })
    if (!s) return NextResponse.json({ connected: false })
    return NextResponse.json({
      connected: true,
      channelId: s.channelId,
      channelTitle: s.channelTitle,
      defaultPrivacy: s.defaultPrivacy,
      connectedAt: s.connectedAt
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to read YouTube settings.' },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  let body: {
    clientId?: string
    clientSecret?: string
    refreshToken?: string
    defaultPrivacy?: string
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const clientId = body.clientId?.trim() ?? ''
  const clientSecret = body.clientSecret?.trim() ?? ''
  const refreshToken = body.refreshToken?.trim() ?? ''
  if (!clientId || !clientSecret || !refreshToken) {
    return NextResponse.json(
      { error: 'Client ID, Client Secret and Refresh Token are all required.' },
      { status: 400 }
    )
  }
  const defaultPrivacy =
    body.defaultPrivacy === 'unlisted' || body.defaultPrivacy === 'private'
      ? body.defaultPrivacy
      : 'public'

  // Verify against the real API BEFORE saving anything misleading.
  try {
    const channel = await fetchMyChannel({ clientId, clientSecret, refreshToken })
    await db.youtubeSettings.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        clientId,
        clientSecret,
        refreshToken,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        defaultPrivacy
      },
      update: {
        clientId,
        clientSecret,
        refreshToken,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        defaultPrivacy,
        connectedAt: new Date()
      }
    })
    return NextResponse.json({
      ok: true,
      channelId: channel.channelId,
      channelTitle: channel.channelTitle
    })
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Verification failed — check the credentials.'
      },
      { status: 400 }
    )
  }
}

export async function DELETE() {
  try {
    await db.youtubeSettings.deleteMany({ where: { id: 'singleton' } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Disconnect failed.' },
      { status: 500 }
    )
  }
}
