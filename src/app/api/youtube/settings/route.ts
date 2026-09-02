import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appClientCredentials } from '@/lib/youtube/oauth'
import { fetchMyChannel } from '@/lib/youtube/upload'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * YouTube channel connection status.
 *
 *  GET    — connection status (never returns the secrets themselves) +
 *           appConfigured (one-click connect available?)
 *  POST   — ADVANCED manual connect { clientId, clientSecret, refreshToken }.
 *           The normal path is one-click OAuth (/api/youtube/oauth/start) —
 *           this stays for users who already have tokens from elsewhere.
 *  DELETE — disconnect (clears stored credentials; scheduled uploads stop)
 *
 * The credentials live in the on-disk SQLite db, so the connection survives
 * server restarts — every future upload is fully headless.
 */
export async function GET() {
  try {
    const [s, appConfigured] = await Promise.all([
      db.youtubeSettings.findUnique({ where: { id: 'singleton' } }),
      Promise.resolve(appClientCredentials() !== null)
    ])
    if (!s) return NextResponse.json({ connected: false, appConfigured })
    return NextResponse.json({
      connected: true,
      appConfigured,
      authMode: s.authMode,
      channelId: s.channelId,
      channelTitle: s.channelTitle,
      channelUrl: s.channelUrl,
      handle: s.handle,
      avatar: s.avatar,
      subscribers: s.subscribers,
      googleEmail: s.googleEmail,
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
  if (!refreshToken) {
    return NextResponse.json(
      { error: 'Manual connect needs at least a Refresh Token (use one-click connect for the easy path).' },
      { status: 400 }
    )
  }
  // Client ID/Secret: use the given ones, else the app's env credentials.
  const envCreds = appClientCredentials()
  const effectiveClientId = clientId || envCreds?.clientId || ''
  const effectiveClientSecret = clientSecret || envCreds?.clientSecret || ''
  if (!effectiveClientId || !effectiveClientSecret) {
    return NextResponse.json(
      { error: 'Client ID + Client Secret are required for manual connect (or set GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET).' },
      { status: 400 }
    )
  }
  const defaultPrivacy =
    body.defaultPrivacy === 'unlisted' || body.defaultPrivacy === 'private'
      ? body.defaultPrivacy
      : 'public'

  // Verify against the real API BEFORE saving anything misleading.
  try {
    const channel = await fetchMyChannel({
      clientId: effectiveClientId,
      clientSecret: effectiveClientSecret,
      refreshToken
    })
    await db.youtubeSettings.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        authMode: 'manual',
        clientId: effectiveClientId,
        clientSecret: effectiveClientSecret,
        refreshToken,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        defaultPrivacy
      },
      update: {
        authMode: 'manual',
        clientId: effectiveClientId,
        clientSecret: effectiveClientSecret,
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
