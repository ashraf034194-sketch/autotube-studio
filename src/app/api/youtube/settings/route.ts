import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { appClientCredentials, playgroundClientCredentials } from '@/lib/youtube/oauth'
import { fetchMyChannel } from '@/lib/youtube/upload'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * YouTube channel connection status — PER ACCOUNT.
 *
 * Every user connects THEIR OWN channel (one YoutubeSettings row per user,
 * keyed by userId). Nobody else's credentials are ever readable.
 *
 *  GET    — this account's connection status (never returns the secrets)
 *           + appConfigured (one-click connect available?)
 *  POST   — connect with a key. THREE modes, auto-detected:
 *             1. ZERO-SETUP (default): { refreshToken } only — the key from
 *                Google's own OAuth Playground.
 *             2. ENV app client: { refreshToken } with GOOGLE_CLIENT_ID /
 *                GOOGLE_CLIENT_SECRET set → authMode "manual" + env creds.
 *             3. ADVANCED: { clientId, clientSecret, refreshToken }.
 *  DELETE — disconnect this account's channel
 *
 * The credentials live in the on-disk SQLite db, so the connection survives
 * server restarts — every future upload is fully headless.
 */
export async function GET() {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  try {
    const [s, appConfigured] = await Promise.all([
      db.youtubeSettings.findUnique({ where: { userId } }),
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
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  let body: {
    clientId?: string
    clientSecret?: string
    refreshToken?: string
    defaultPrivacy?: string
    channelUrl?: string
    handle?: string
    avatar?: string
    subscribers?: string
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const refreshToken = body.refreshToken?.trim() ?? ''
  if (!refreshToken) {
    return NextResponse.json(
      { error: 'Paste your Google key (refresh token) — get one in 4 clicks from developers.google.com/oauthplayground, no setup needed.' },
      { status: 400 }
    )
  }
  const defaultPrivacy =
    body.defaultPrivacy === 'unlisted' || body.defaultPrivacy === 'private'
      ? body.defaultPrivacy
      : 'public'

  // Detect the connection mode:
  //   provided pair  → manual
  //   env app client → manual (stored pair empty; env-first at upload time)
  //   nothing else   → ZERO-SETUP Playground key (Google's own public client)
  const providedId = body.clientId?.trim() ?? ''
  const providedSecret = body.clientSecret?.trim() ?? ''
  const envCreds = appClientCredentials()
  let clientId: string
  let clientSecret: string
  let authMode: 'manual' | 'playground'
  if (providedId && providedSecret) {
    clientId = providedId
    clientSecret = providedSecret
    authMode = 'manual'
  } else if (envCreds) {
    clientId = ''
    clientSecret = ''
    authMode = 'manual'
  } else {
    const pg = playgroundClientCredentials()
    clientId = pg.clientId
    clientSecret = pg.clientSecret
    authMode = 'playground'
  }
  const effectiveEnvCreds = envCreds ?? null

  // Optional display context from the lookup card (channel URL the user
  // typed / found — purely informational).
  const ctx = {
    channelUrl: body.channelUrl?.trim() || null,
    handle: body.handle?.trim() || null,
    avatar: body.avatar?.trim() || null,
    subscribers: body.subscribers?.trim() || null
  }

  // Verify against the real API BEFORE saving anything misleading.
  try {
    // "insufficient authentication scopes" (403) means: the key authorizes
    // uploads but NOT channel-read. The refresh inside fetchMyChannel
    // already succeeded → the key IS valid — connect instead of failing,
    // using the lookup card's channel info for display. Uploads (the whole
    // point) work with just the youtube.upload scope.
    let channelId: string | null = null
    let channelTitle = ctx.handle ? `Your channel (${ctx.handle})` : 'Your channel'
    let scopeLimited = false
    try {
      const channel = await fetchMyChannel({
        clientId: clientId || effectiveEnvCreds?.clientId || '',
        clientSecret: clientSecret || effectiveEnvCreds?.clientSecret || '',
        refreshToken,
        // zero-setup keys refresh via Google's own Playground proxy
        ...(authMode === 'playground' ? { viaPlayground: true } : {})
      })
      channelId = channel.channelId
      channelTitle = channel.channelTitle
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (!/insufficient authentication scopes/i.test(msg)) throw err
      scopeLimited = true
    }
    await db.youtubeSettings.upsert({
      where: { userId },
      create: {
        id: userId,
        userId,
        authMode,
        clientId: authMode === 'manual' ? clientId || null : null,
        clientSecret: authMode === 'manual' ? clientSecret || null : null,
        refreshToken,
        channelId,
        channelTitle,
        ...ctx,
        defaultPrivacy
      },
      update: {
        authMode,
        clientId: authMode === 'manual' ? clientId || null : null,
        clientSecret: authMode === 'manual' ? clientSecret || null : null,
        refreshToken,
        channelId,
        channelTitle,
        ...ctx,
        defaultPrivacy,
        connectedAt: new Date()
      }
    })
    return NextResponse.json({
      ok: true,
      authMode,
      channelId,
      channelTitle,
      scopeLimited
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Verification failed — check the key.'
    // Google rejects the (rotated) Playground client with invalid_client —
    // point the user to the other connect paths instead of a dead end.
    const hint = /invalid_client|unauthorized_client/i.test(message)
      ? ' Google changed the Playground key — use the 1-click Connect (free, no card) instead.'
      : ''
    return NextResponse.json(
      { ok: false, error: `${message.slice(0, 400)}${hint}` },
      { status: 400 }
    )
  }
}

export async function DELETE() {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  try {
    await db.youtubeSettings.deleteMany({ where: { userId } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Disconnect failed.' },
      { status: 500 }
    )
  }
}
