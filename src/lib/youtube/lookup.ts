// ── Public YouTube channel lookup (NO login, NO user permission) ────────────
//
// The user types a channel URL / @handle / channel ID. Public info (title,
// avatar, subscriber count) is fetched so the UI can show "we found THIS
// channel" before the one-click Google "Allow" step:
//
//   strategy 1 — YouTube Data API v3 with YOUTUBE_API_KEY (exact + fast)
//   strategy 2 — read the public channel page HTML (og:title / og:image /
//                canonical UC id / subscriberCountText) — no key needed
//   strategy 3 — parse-only (looks like a valid ID/handle, title unknown)
//
// Uploading still needs the owner's one-time "Allow" (Google security) —
// this lookup is only for identification + honest UI display.

export interface ChannelLookupResult {
  channelId: string | null
  handle: string | null
  title: string
  avatar: string | null
  subscribers: string | null
  url: string
  source: 'api' | 'page' | 'parsed'
  note?: string
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

// ── input parsing ───────────────────────────────────────────────────────────

const UC_ID_RE = /^UC[\w-]{20,}$/

export interface ParsedInput {
  kind: 'id' | 'handle' | 'legacy' | 'unknown'
  channelId: string | null
  handle: string | null
  legacyName: string | null
  url: string
}

/** Accepts full URLs, @handles, /c/ or /user/ legacy URLs, or a raw UC id. */
export function parseChannelInput(raw: string): ParsedInput {
  const input = raw.trim()
  if (!input) return { kind: 'unknown', channelId: null, handle: null, legacyName: null, url: '' }

  // Bare channel ID
  if (UC_ID_RE.test(input)) {
    return {
      kind: 'id',
      channelId: input,
      handle: null,
      legacyName: null,
      url: `https://www.youtube.com/channel/${input}`
    }
  }

  // Bare @handle
  if (input.startsWith('@')) {
    return {
      kind: 'handle',
      channelId: null,
      handle: input.slice(1),
      legacyName: null,
      url: `https://www.youtube.com/${input}`
    }
  }

  // URL (with or without protocol)
  const withProto = /^https?:\/\//i.test(input) ? input : `https://${input}`
  try {
    const u = new URL(withProto)
    const host = u.hostname.replace(/^www\.|^m\./, '')
    if (!host.endsWith('youtube.com') && host !== 'youtu.be') {
      return { kind: 'unknown', channelId: null, handle: null, legacyName: null, url: '' }
    }
    const parts = u.pathname.split('/').filter(Boolean)

    // /channel/UCxxxx
    const chIdx = parts.indexOf('channel')
    if (chIdx !== -1 && parts[chIdx + 1] && UC_ID_RE.test(parts[chIdx + 1])) {
      return {
        kind: 'id',
        channelId: parts[chIdx + 1],
        handle: null,
        legacyName: null,
        url: `https://www.youtube.com/channel/${parts[chIdx + 1]}`
      }
    }
    // /@handle
    const atPart = parts.find((p) => p.startsWith('@'))
    if (atPart) {
      return {
        kind: 'handle',
        channelId: null,
        handle: atPart.slice(1),
        legacyName: null,
        url: `https://www.youtube.com/${atPart}`
      }
    }
    // /c/name or /user/name (legacy custom URLs)
    const cIdx = parts.findIndex((p) => p === 'c' || p === 'user')
    if (cIdx !== -1 && parts[cIdx + 1]) {
      return {
        kind: 'legacy',
        channelId: null,
        handle: null,
        legacyName: parts[cIdx + 1],
        url: `https://www.youtube.com/${parts[cIdx]}/${parts[cIdx + 1]}`
      }
    }
    // youtube.com/handle (bare path = handle in some formats)
    if (parts.length === 1 && /^[\w.-]{3,40}$/.test(parts[0])) {
      return {
        kind: 'handle',
        channelId: null,
        handle: parts[0],
        legacyName: null,
        url: `https://www.youtube.com/@${parts[0]}`
      }
    }
    return { kind: 'unknown', channelId: null, handle: null, legacyName: null, url: '' }
  } catch {
    return { kind: 'unknown', channelId: null, handle: null, legacyName: null, url: '' }
  }
}

// ── strategy 1: Data API (needs YOUTUBE_API_KEY) ───────────────────────────

interface ApiChannel {
  id?: string
  snippet?: {
    title?: string
    customUrl?: string
    thumbnails?: { default?: { url?: string }; medium?: { url?: string }; high?: { url?: string } }
  }
  statistics?: { subscriberCount?: string }
}

async function viaApi(parsed: ParsedInput): Promise<ChannelLookupResult | null> {
  const key = process.env.YOUTUBE_API_KEY?.trim()
  if (!key) return null

  const base = 'https://www.googleapis.com/youtube/v3/channels'
  const params = new URLSearchParams({ part: 'snippet,statistics', key })
  if (parsed.channelId) params.set('id', parsed.channelId)
  else if (parsed.handle) params.set('forHandle', `@${parsed.handle}`)
  else if (parsed.legacyName) params.set('forUsername', parsed.legacyName)
  else return null

  try {
    const res = await fetch(`${base}?${params.toString()}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(10_000)
    })
    if (!res.ok) return null
    const data = (await res.json()) as { items?: ApiChannel[] }
    const ch = data.items?.[0]
    if (!ch?.id) return null
    const subs = ch.statistics?.subscriberCount
    return {
      channelId: ch.id,
      handle: ch.snippet?.customUrl?.replace(/^@/, '') ?? parsed.handle,
      title: ch.snippet?.title ?? 'YouTube channel',
      avatar:
        ch.snippet?.thumbnails?.medium?.url ??
        ch.snippet?.thumbnails?.high?.url ??
        ch.snippet?.thumbnails?.default?.url ??
        null,
      subscribers: subs ? formatSubscribers(Number(subs)) : null,
      url: `https://www.youtube.com/channel/${ch.id}`,
      source: 'api'
    }
  } catch {
    return null
  }
}

function formatSubscribers(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0 subscribers'
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M subscribers`
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}K subscribers`
  return `${count} subscribers`
}

// ── strategy 2: read the public channel page ───────────────────────────────

async function viaPage(parsed: ParsedInput): Promise<ChannelLookupResult | null> {
  const pageUrl =
    parsed.url ||
    (parsed.channelId ? `https://www.youtube.com/channel/${parsed.channelId}` : null)
  if (!pageUrl) return null

  try {
    const res = await fetch(pageUrl, {
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: 'CONSENT=YES+cb; SOCS=CAI' // skip the EU consent interstitial
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(12_000)
    })
    if (!res.ok) return null
    const html = await res.text()
    if (html.length < 2000) return null

    const ogTitle = matchFirst(html, /<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)
    const ogImage = matchFirst(html, /<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)
    const canonicalId = matchFirst(html, /"channelId":"(UC[\w-]{20,})"/) ??
      matchFirst(html, /href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{20,})"/)
    // Subscribers — the channel's OWN count lives in the page header
    // ("subtitle":"@handle • 21.2M subscribers"); other "N subscribers"
    // strings on the page belong to unrelated channel chips, so the header
    // pattern wins, with the legacy header + chips as fallbacks.
    const subsText =
      matchFirst(html, /"subtitle":\{"content":"[^"]*?([\d.,]+\s?[KMB]?\s?subscribers)[^"]*"\}/) ??
      matchFirst(html, /"subscriberCountText":\{[^}]*"simpleText":"([^"]+subscribers[^"]*)"/) ??
      matchFirst(html, /"subscriberCountText":\{"accessibility":\{"accessibilityData":\{"label":"([^"]+)"/)

    const title = decodeEntities(ogTitle ?? '')
    if (!title && !canonicalId) return null

    return {
      channelId: canonicalId ?? parsed.channelId,
      handle: parsed.handle,
      title: title || 'YouTube channel',
      avatar: ogImage ? decodeEntities(ogImage) : null,
      subscribers: subsText ? decodeEntities(subsText) : null,
      url: canonicalId ? `https://www.youtube.com/channel/${canonicalId}` : pageUrl,
      source: 'page'
    }
  } catch {
    return null
  }
}

function matchFirst(html: string, re: RegExp): string | null {
  const m = html.match(re)
  return m?.[1] ?? null
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

// ── public entry ────────────────────────────────────────────────────────────

export async function lookupChannel(rawInput: string): Promise<ChannelLookupResult> {
  const parsed = parseChannelInput(rawInput)
  if (parsed.kind === 'unknown') {
    throw new Error(
      'Could not read a channel from that input — paste the channel link (youtube.com/@handle), the @handle, or the Channel ID (starts with UC…).'
    )
  }

  // strategy 1 (exact, when an API key is configured)
  const api = await viaApi(parsed)
  if (api) return api

  // strategy 2 (public page — usually works, may be blocked on some networks)
  const page = await viaPage(parsed)
  if (page) return page

  // strategy 3 — accept the parsed input, mark unverified
  const fallbackTitle = parsed.handle
    ? `@${parsed.handle}`
    : parsed.legacyName
      ? parsed.legacyName
      : parsed.channelId!
  return {
    channelId: parsed.channelId,
    handle: parsed.handle,
    title: fallbackTitle,
    avatar: null,
    subscribers: null,
    url: parsed.url,
    source: 'parsed',
    note: 'Channel link looks valid, but public info could not be loaded right now — you can still connect it with one click.'
  }
}
