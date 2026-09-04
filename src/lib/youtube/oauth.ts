// ── Google OAuth 2.0 for the "channel URL + 1 click" connect flow ────────────
//
// The END USER never sees a Client ID, Client Secret or a Token. They:
//   1. type their channel URL / @handle / channel ID,
//   2. click "Connect channel" — Google's official consent page opens,
//   3. pick their Google account and press "Allow" (ONE time),
//   4. Google redirects back to /api/youtube/oauth/callback, which stores
//      the long-lived refresh token server-side. Every future upload is
//      headless (refresh token → access token, no browser needed ever).
//
// The app's own OAuth client (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET env,
// set ONCE by the admin) performs the handshake — exactly how TubeBuddy /
// vidIQ connect channels. A "manual" fallback (paste creds) still exists in
// the UI's advanced section for exotic setups.
//
// NOTE: uploading to a channel without the owner's one-time "Allow" is
// impossible by design — Google blocks it so strangers can't post to
// channels they don't own. Public channel INFO (name, avatar, subscribers)
// however needs no login at all — that's what /api/youtube/lookup reads.

import { randomUUID } from 'crypto'
import { db } from '@/lib/db'

const OAUTH_BASE = () => process.env.YOUTUBE_OAUTH_BASE || 'https://oauth2.googleapis.com'
const AUTH_PAGE = () => process.env.YOUTUBE_AUTH_PAGE || 'https://accounts.google.com/o/oauth2/v2/auth'

/** Scopes: youtube.upload (videos.insert) + youtube.force-ssl (thumbnails.set,
 * channel read). access_type=offline + prompt=consent guarantee a refresh
 * token even on repeat connects. */
export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.force-ssl'
]

// ── pending OAuth handshakes (state → context, 10 min TTL) ─────────────────
// Lives on globalThis: start + callback hit the same server process.

interface PendingAuth {
  state: string
  /** The signed-in account that started the handshake — the channel lands
   *  on THIS user's settings row. */
  userId: string
  channelId?: string
  channelTitle?: string
  handle?: string
  avatar?: string
  subscribers?: string
  channelUrl?: string
  createdAt: number
}
const gAuth = globalThis as unknown as { __ytPendingAuth?: Map<string, PendingAuth> }
const pendingAuth = (gAuth.__ytPendingAuth ??= new Map<string, PendingAuth>())

const PENDING_TTL_MS = 10 * 60_000

function sweepPending(): void {
  const now = Date.now()
  for (const [key, value] of pendingAuth) {
    if (now - value.createdAt > PENDING_TTL_MS) pendingAuth.delete(key)
  }
}

export interface PendingAuthInput {
  userId: string
  channelId?: string
  channelTitle?: string
  handle?: string
  avatar?: string
  subscribers?: string
  channelUrl?: string
}

export function rememberPendingAuth(input: PendingAuthInput): string {
  sweepPending()
  const state = randomUUID()
  pendingAuth.set(state, { state, ...input, createdAt: Date.now() })
  return state
}

export function takePendingAuth(state: string | null): PendingAuth | null {
  if (!state) return null
  sweepPending()
  const pending = pendingAuth.get(state)
  if (!pending) return null
  if (Date.now() - pending.createdAt > PENDING_TTL_MS) {
    pendingAuth.delete(state)
    return null
  }
  return pending
}

// ── the app's own OAuth client credentials ─────────────────────────────────

export function appClientCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim()
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim()
  if (clientId && clientSecret) return { clientId, clientSecret }
  // fall back to credentials saved by the manual "advanced" mode
  return null
}

// ── ZERO-SETUP path — Google's own OAuth Playground client ─────────────────
//
// developers.google.com/oauthplayground is Google's OFFICIAL tool. A user can
// mint a refresh token for THEIR OWN Google account there WITHOUT creating a
// Google Cloud project, an OAuth client, or any billing/bank card — just
// their Google login + one "Allow". Token refreshes go through the
// Playground's own public backend proxy (upload.ts → refreshViaPlayground),
// which attaches Google's Playground client credentials itself — so NO
// client secret is ever needed or stored on our side. The id below is the
// Playground's real public client (verified live from its authorize_uri);
// env-overridable if Google ever rotates it.
const PLAYGROUND_CLIENT_ID =
  process.env.GOOGLE_PLAYGROUND_CLIENT_ID?.trim() || '407408718192.apps.googleusercontent.com'
const PLAYGROUND_CLIENT_SECRET = process.env.GOOGLE_PLAYGROUND_CLIENT_SECRET?.trim() || ''

export function playgroundClientCredentials(): { clientId: string; clientSecret: string } {
  return { clientId: PLAYGROUND_CLIENT_ID, clientSecret: PLAYGROUND_CLIENT_SECRET }
}

/** Resolve upload credentials by connection mode: zero-setup (Playground)
 * tokens always refresh with the Playground client; oauth/manual use env
 * (app client) first, then the stored pair. Per-USER: every account's
 * scheduled uploads ride that account's OWN connected channel. */
export async function resolveUploadCredentials(userId?: string): Promise<{
  clientId: string
  clientSecret: string
  refreshToken: string
}> {
  let settings:
    | {
        authMode: string
        clientId: string | null
        clientSecret: string | null
        refreshToken: string
      }
    | null = null
  try {
    settings = userId
      ? await db.youtubeSettings.findUnique({ where: { userId } })
      : await db.youtubeSettings.findFirst()
  } catch {
    settings = null
  }
  if (!settings?.refreshToken) {
    throw new Error('YouTube channel is not connected.')
  }
  // zero-setup connection — always refresh with the Playground client
  if (settings.authMode === 'playground') {
    const pg = playgroundClientCredentials()
    return {
      clientId: pg.clientId,
      clientSecret: '',
      refreshToken: settings.refreshToken,
      // refresh goes through Google's own Playground backend proxy —
      // no client secret exists or is needed on our side
      viaPlayground: true
    }
  }
  const envCreds = appClientCredentials()
  const clientId = envCreds?.clientId ?? settings.clientId ?? ''
  const clientSecret = envCreds?.clientSecret ?? settings.clientSecret ?? ''
  if (!clientId || !clientSecret) {
    throw new Error(
      'App credentials missing — set GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET (one-time app setup), or use the advanced manual connect.'
    )
  }
  return { clientId, clientSecret, refreshToken: settings.refreshToken }
}

// ── consent URL + code exchange ─────────────────────────────────────────────

/** Build the Google consent-screen URL the user's browser is sent to. */
export function buildConsentUrl(redirectUri: string, state: string): string {
  const envCreds = appClientCredentials()
  if (!envCreds) {
    throw new Error('App is not configured for one-click connect (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).')
  }
  const params = new URLSearchParams({
    client_id: envCreds.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: YOUTUBE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state,
    include_granted_scopes: 'true'
  })
  return `${AUTH_PAGE()}?${params.toString()}`
}

export interface ExchangedTokens {
  accessToken: string
  refreshToken: string | null
  expiresIn: number
  scope: string
}

/** Exchange the one-time authorization code for tokens. */
export async function exchangeCode(code: string, redirectUri: string): Promise<ExchangedTokens> {
  const envCreds = appClientCredentials()
  if (!envCreds) {
    throw new Error('App is not configured for one-click connect (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).')
  }
  const res = await fetch(`${OAUTH_BASE()}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: envCreds.clientId,
      client_secret: envCreds.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    }),
    signal: AbortSignal.timeout(30_000)
  })
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    scope?: string
    error_description?: string
    error?: string
  }
  if (!res.ok || !data.access_token) {
    throw new Error(
      `Google sign-in failed (${res.status}): ${data.error_description ?? data.error ?? 'unknown error'}`
    )
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresIn: typeof data.expires_in === 'number' ? data.expires_in : 3600,
    scope: data.scope ?? ''
  }
}
