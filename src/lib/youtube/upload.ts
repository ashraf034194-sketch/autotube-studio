// ── YouTube Data API v3 — headless upload client ─────────────────────────────
//
// Works fully server-side with a long-lived REFRESH TOKEN (obtained once by
// the user). No browser, no laptop, no sign-in at upload time.
//
// Flow (see https://developers.google.com/youtube/v3/guides/videos_insert):
//   1. exchange refresh token → short-lived access token (cached ~55 min)
//   2. POST the video METADATA with uploadType=resumable → session Location
//   3. PUT the file BYTES (streamed — a 200MB video never sits in RAM) to the
//      session URL → done, the response carries the new video id
//   4. best-effort: set a thumbnail from a frame of the video
//
// The API base URLs can be overridden via YOUTUBE_OAUTH_BASE / YOUTUBE_API_BASE
// env vars — used by the standalone mock E2E test (mini-services/youtube-mock)
// so the exact upload code path is verified end-to-end without real quota.

import fs from 'fs'
import { Readable } from 'stream'
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

const OAUTH_BASE = () => process.env.YOUTUBE_OAUTH_BASE || 'https://oauth2.googleapis.com'
const API_BASE = () => process.env.YOUTUBE_API_BASE || 'https://www.googleapis.com'
/** Google's own OAuth Playground (the zero-setup connect path). */
const PLAYGROUND_BASE = () =>
  process.env.YOUTUBE_PLAYGROUND_BASE || 'https://developers.google.com/oauthplayground'

export interface YoutubeCredentials {
  clientId: string
  clientSecret: string
  refreshToken: string
  /** ZERO-SETUP mode: the refresh token was issued to Google's own OAuth
   *  Playground client — refresh it via the Playground's public backend
   *  proxy (no client secret exists on our side). */
  viaPlayground?: boolean
}

export interface YoutubeUploadSpec {
  filePath: string
  title: string
  description?: string
  tags?: string[]
  privacy: 'public' | 'unlisted' | 'private'
  categoryId?: string
  /** OPTIONAL — AI-generated viral thumbnail (1280×720 JPEG ≤2MB) from
   *  /api/youtube/thumbnail. Used instead of the frame-extract fallback. */
  thumbnailPath?: string
}

export interface UploadedVideo {
  videoId: string
  url: string
  thumbnailSet: boolean
}

// ── access token (cached per refresh token) ─────────────────────────────────

interface CachedToken {
  token: string
  expiresAt: number
}
const gTok = globalThis as unknown as { __ytTokenCache?: Map<string, CachedToken> }
const tokenCache = (gTok.__ytTokenCache ??= new Map<string, CachedToken>())

/** Exchange the refresh token for a fresh access token. Cached until ~1 min
 *  before expiry so a scheduler tick never pays the round-trip twice.
 *
 *  Zero-setup (Playground) keys are refreshed through Google's own
 *  Playground backend proxy (POST /refreshAccessToken) — that endpoint
 *  attaches the Playground's client credentials itself, so no secret is
 *  ever needed or stored. Regular keys go directly to oauth2.googleapis.com. */
export async function getAccessToken(creds: YoutubeCredentials): Promise<string> {
  const key = creds.refreshToken
  const cached = tokenCache.get(key)
  if (cached && Date.now() < cached.expiresAt) return cached.token

  if (creds.viaPlayground) {
    return refreshViaPlayground(key)
  }

  const res = await fetch(`${OAUTH_BASE()}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: 'refresh_token'
    }),
    signal: AbortSignal.timeout(30_000)
  })
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string
    expires_in?: number
    error_description?: string
    error?: string
  }
  if (!res.ok || !data.access_token) {
    throw new Error(
      `Token exchange failed (${res.status}): ${data.error_description ?? data.error ?? 'unknown OAuth error'}`
    )
  }
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600
  tokenCache.set(key, {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000
  })
  return data.access_token
}

// ── zero-setup refresh — Google's own OAuth Playground proxy ──────────────

/** Refresh a Playground-issued key via the Playground's public backend.
 *  This is the exact call the Playground page's own "Refresh access token"
 *  button makes — Google's backend signs it with the Playground client. */
async function refreshViaPlayground(refreshToken: string): Promise<string> {
  const res = await fetch(`${PLAYGROUND_BASE()}/refreshAccessToken`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'google-oauth-playground',
      Referer: `${PLAYGROUND_BASE()}/`,
      Origin: new URL(PLAYGROUND_BASE()).origin
    },
    body: JSON.stringify({
      token_uri: `${OAUTH_BASE()}/token`,
      refresh_token: refreshToken
    }),
    signal: AbortSignal.timeout(30_000)
  })
  const data = (await res.json().catch(() => ({}))) as {
    success?: boolean
    access_token?: string
    expires_in?: number
    error?: string
    Response?: { 'Status-Code'?: number }
  }
  const proxyStatus = data.Response?.['Status-Code'] ?? res.status
  if (!data.access_token || (proxyStatus && proxyStatus >= 400)) {
    throw new Error(
      `Token exchange failed (${proxyStatus}): ${data.error ?? 'unknown OAuth error'}`
    )
  }
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600
  tokenCache.set(refreshToken, {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000
  })
  return data.access_token
}

// ── channel lookup (connection test + honest channel name in the UI) ────────

/** Channel for an ACCESS token directly (used by the OAuth callback right
 *  after the code exchange — no refresh round-trip needed). */
export async function fetchMyChannelWithToken(
  accessToken: string
): Promise<{ channelId: string; channelTitle: string }> {
  const res = await fetch(`${API_BASE()}/youtube/v3/channels?part=snippet&mine=true`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30_000)
  })
  const data = (await res.json().catch(() => ({}))) as {
    items?: { id?: string; snippet?: { title?: string } }[]
    error?: { message?: string }
  }
  if (!res.ok) {
    throw new Error(`Channel lookup failed (${res.status}): ${data.error?.message ?? 'unknown'}`)
  }
  const ch = data.items?.[0]
  if (!ch?.id) throw new Error('No channel found for this Google account.')
  return { channelId: ch.id, channelTitle: ch.snippet?.title ?? 'Your channel' }
}

export async function fetchMyChannel(
  creds: YoutubeCredentials
): Promise<{ channelId: string; channelTitle: string }> {
  const token = await getAccessToken(creds)
  return fetchMyChannelWithToken(token)
}

// ── resumable video upload ──────────────────────────────────────────────────

/** ReadableStream body for a file (streamed — the 4GB box never buffers a
 *  200MB upload in memory). Node's undici fetch accepts a web ReadableStream
 *  with duplex 'half'. */
function fileWebStream(filePath: string): ReadableStream<Uint8Array> {
  const nodeStream = fs.createReadStream(filePath)
  return Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
}

/** Upload ONE video. Returns the new video id + watch url. */
export async function uploadVideo(
  creds: YoutubeCredentials,
  spec: YoutubeUploadSpec
): Promise<UploadedVideo> {
  const accessToken = await getAccessToken(creds)
  const fileSize = fs.statSync(spec.filePath).size
  if (fileSize < 1024) throw new Error('Video file is missing or empty.')

  // Step 1 — declare the upload (metadata JSON) and get the session URL.
  const metadata = {
    snippet: {
      title: spec.title.slice(0, 100),
      description: (spec.description ?? '').slice(0, 4900),
      tags: (spec.tags ?? []).slice(0, 30),
      categoryId: spec.categoryId ?? '27'
    },
    status: {
      privacyStatus: spec.privacy,
      selfDeclaredMadeForKids: false
    }
  }
  const initRes = await fetch(
    `${API_BASE()}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(fileSize),
        'X-Upload-Content-Type': 'video/mp4'
      },
      body: JSON.stringify(metadata),
      signal: AbortSignal.timeout(60_000)
    }
  )
  const sessionUrl = initRes.headers.get('location')
  if (!initRes.ok || !sessionUrl) {
    const errText = await initRes.text().catch(() => '')
    throw new Error(
      `Upload could not start (${initRes.status}): ${errText.slice(0, 300) || 'no session URL'}`
    )
  }

  // Step 2 — PUT the bytes to the session URL (streamed, exact length).
  const upRes = await fetch(sessionUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(fileSize)
    },
    body: fileWebStream(spec.filePath),
    // @ts-expect-error — Node undici requires duplex for streaming bodies
    duplex: 'half',
    signal: AbortSignal.timeout(30 * 60_000) // 30 min cap for big files
  })
  const uploaded = (await upRes.json().catch(() => ({}))) as {
    id?: string
    error?: { message?: string }
  }
  if (!upRes.ok || !uploaded.id) {
    throw new Error(
      `Upload failed (${upRes.status}): ${uploaded.error?.message ?? 'no video id returned'}`
    )
  }

  // Step 3 — best-effort thumbnail: the AI-generated viral one when present,
  // else a frame extracted from the video. Failure is non-fatal (an unverified
  // channel simply can't set custom thumbnails — the video still uploads).
  let thumbnailSet = false
  try {
    if (spec.thumbnailPath) {
      thumbnailSet = await setThumbnailFromFile(accessToken, uploaded.id, spec.thumbnailPath)
    }
    if (!thumbnailSet) {
      thumbnailSet = await setThumbnailFromVideoFrame(accessToken, uploaded.id, spec.filePath)
    }
  } catch {
    /* thumbnail optional — quota/scope differences are fine */
  }
  return { videoId: uploaded.id, url: `https://www.youtube.com/watch?v=${uploaded.id}`, thumbnailSet }
}

/** POST a ready-made JPEG (the AI viral thumbnail) to the video. */
async function setThumbnailFromFile(
  accessToken: string,
  videoId: string,
  imagePath: string
): Promise<boolean> {
  const fsPromises = await import('fs')
  if (!fsPromises.existsSync(imagePath)) return false
  const stat = fsPromises.statSync(imagePath)
  if (stat.size < 1024 || stat.size > 2 * 1024 * 1024) return false // YouTube's 2MB limit
  const body = fsPromises.readFileSync(imagePath)
  const res = await fetch(
    `${API_BASE()}/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'image/jpeg',
        'Content-Length': String(body.length)
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(60_000)
    }
  )
  return res.ok
}

/** Extract a thumbnail frame with ffmpeg and attach it to the video
 *  (fallback when no AI thumbnail was generated). */
async function setThumbnailFromVideoFrame(
  accessToken: string,
  videoId: string,
  videoPath: string
): Promise<boolean> {
  const fsPromises = await import('fs')
  const tmp = `${videoPath}.thumb.jpg`
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-ss', '1', '-i', videoPath, '-frames:v', '1', '-vf', 'scale=1280:-1', tmp],
      { timeout: 60_000 }
    )
    const stat = fsPromises.statSync(tmp)
    if (stat.size < 1024) return false
    const body = fsPromises.readFileSync(tmp)
    const res = await fetch(
      `${API_BASE()}/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'image/jpeg',
          'Content-Length': String(body.length)
        },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(60_000)
      }
    )
    return res.ok
  } finally {
    try {
      fsPromises.unlinkSync(tmp)
    } catch {
      /* best-effort cleanup */
    }
  }
}
