// ── Real-web-photo fetch engines ('search' image source) ─────────────────────
//
// Z.AI POLICY (updated 2026-12): the FREE engines below stay primary — the
// pipeline can always fetch photos with ZERO keys and ZERO AI quota. NEW:
// the ZAI web-image-search service (z-ai image-search CLI) joins the
// always-available pool as a BONUS source of real web photos (OSS-rehosted
// originals with real dimensions + content captions — thousands of results
// for major entities like "Cristiano Ronaldo"). It is strictly
// NON-BLOCKING: any rate-limit (429) trips a 10-minute cooldown and the free
// engines keep answering alone — the original "stuck waiting for AI
// capacity" failure mode cannot recur.
//
// Engine ladder (first usable wins, probed once per process run):
//   1. GOOGLE CUSTOM SEARCH JSON API  — the official Google Images API
//      ("direct Google"). Active when a key + engine-id (cx) are provided
//      (run settings or GOOGLE_CSE_KEY / GOOGLE_CSE_CX env). Returns direct
//      original image URLs + real dimensions; supports large + wide filters.
//   2. GOOGLE LIVE BROWSER            — drives a real headless Chromium tab
//      (agent-browser CLI) against google.com/search?udm=2 with "larger than
//      2MP + wide aspect" filters — the "agent opens Google and picks
//      images" flow. Google hard-blocks datacenter IPs with a /sorry CAPTCHA
//      page; the engine detects that ONCE per run and falls through honestly.
//      On clean (residential) networks it works.
//   3. ALWAYS-AVAILABLE POOL (merged, all keyless, first usable wins):
//      a. English-Wikipedia article images (curated entity photography)
//      b. Wikimedia Commons search (paged deep per occurrence)
//      c. ZAI WEB-IMAGE SEARCH — bonus pool of real web photos with real
//         dimensions + content captions (RULE 1 metadata evidence)
//      d. BING web-photo index (paged deep per occurrence)
//
// Every candidate is later verified LOCALLY (dimensions, aspect, sharpness,
// OCR clean-check — see scripts/image_qa.py) before it can enter the video.

import { execFile } from 'child_process'
import { promisify } from 'util'
import { readFileSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'

const execFileAsync = promisify(execFile)

export type PhotoEngineTag =
  | 'google-cse'
  | 'google-browser'
  | 'bing'
  | 'wikimedia'
  | 'wikipedia'
  | 'zai-image-search'
  | 'bing+wikimedia'
  | 'wikimedia+bing'
  | 'wikipedia+wikimedia'
  | 'wikipedia+bing'
  | 'wikipedia+wikimedia+bing'
  | 'zai-image-search+bing'
  | 'wikimedia+zai-image-search'
  | 'wikimedia+zai-image-search+bing'
  | 'wikipedia+zai-image-search'
  | 'wikipedia+zai-image-search+bing'
  | 'wikipedia+wikimedia+zai-image-search'
  | 'wikipedia+wikimedia+zai-image-search+bing'

export interface PhotoCandidate {
  /** Direct original image URL (server-side download target). */
  url: string
  title?: string
  /** Source page/domain of the photo. */
  source: string
  /** Known width (0 = unknown — verified locally after download). */
  width: number
  /** Known height (0 = unknown — verified locally after download). */
  height: number
  /** Which engine produced this candidate. */
  engine: PhotoEngineTag
}

export interface FetchContext {
  /** Google Custom Search JSON API key (optional — enables direct Google). */
  cseKey?: string
  /** Programmable Search Engine id (cx) for the API above. */
  cseCx?: string
  /** Log sink (engine decisions / blocks — surfaced in the run UI). */
  log?: (msg: string) => void
}

export interface FetchResult {
  candidates: PhotoCandidate[]
  engine: PhotoEngineTag
  note?: string
}

// ── shared helpers ───────────────────────────────────────────────────────────

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** Domains whose photos are very often watermarked / not real photos. */
const BAD_DOMAINS = /(?:shutterstock|alamy|dreamstime|istockphoto|123rf|depositphotos|stockphoto|freepik|vecteezy|pngtree|watermark|fotosearch|agefotostock|mostphotos|stockfresh|storyblocks|clipart|gettyimages|fotolia|stockillustrations|vecteezy)/i

/** Title/url patterns that reveal NON-photo (AI art / illustrations / renders). */
const AI_ART_PATTERNS = /(?:ai\s?art|midjourney|stable\s?diffusion|dall[- ]?e|deep\s?dream|ai\s?generated|generative\s?ai|digital\s?art|digital\s?illustration|3d\s?render|cgi|vector|illustration|drawing|cartoon|anime|rendered|artstation|deviantart|wallpaper.*anime)/i

/** Title/url patterns that reveal graphics that are NOT photographs (posters,
 * logos, templates, charts — the "unrelated mix" the user reported). */
const NON_PHOTO_PATTERNS = /(?:\blogo\b|\btemplate\b|\bbanner\b|\bposter\b|\binfographic\b|\bmeme\b|\bicon[s]?\b|\bscreenshot\b|\bdiagram\b|\bclipart\b|\bsprite\b)/i

/** Noise tokens stripped from URL slugs before query-overlap scoring. */
const SLUG_NOISE = new Set([
  'images', 'image', 'img', 'photo', 'photos', 'picture', 'pictures', 'pic',
  'jpg', 'jpeg', 'png', 'webp', 'thumb', 'thumbnail', 'thumbs', 'large',
  'small', 'medium', 'full', 'size', 'sizes', 'file', 'files', 'media', 'cdn',
  'static', 'assets', 'asset', 'upload', 'uploads', 'download', 'downloads',
  'wp', 'content', 'uploads', 'sites', 'default', 'files', 'hq', 'hd', 'res',
  'imgres', 'getfile', 'w', 'h', 'com', 'net', 'org', 'www', 'web', 'page'
])

/** Content tokens from a URL slug — ".../wp-content/uploads/climber-mountain-sunrise.jpg"
 * → ["climber", "mountain", "sunrise"]. URLs often mirror the photo's actual
 * subject (publishers name their files), so this is a strong relevance signal. */
function urlSlugTokens(url: string): string[] {
  try {
    const u = new URL(url)
    const raw = `${u.pathname} ${u.pathname}`
    return Array.from(
      new Set(
        raw
          .toLowerCase()
          .replace(/\.(jpe?g|png|webp)$/i, ' ')
          .replace(/[-_/.]+/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length > 2 && !SLUG_NOISE.has(w) && !/^\d+$/.test(w))
      )
    )
  } catch {
    return []
  }
}

export function candidateIsLikelyRealPhoto(c: PhotoCandidate): boolean {
  const dom = domainOf(c.url)
  if (BAD_DOMAINS.test(dom) || BAD_DOMAINS.test(c.source)) return false
  const title = c.title ?? ''
  if (AI_ART_PATTERNS.test(title) || AI_ART_PATTERNS.test(dom)) return false
  if (NON_PHOTO_PATTERNS.test(title)) return false
  // direct image extensions only
  if (!/\.(jpe?g|png|webp)(\?|$)/i.test(c.url)) return false
  return true
}

/** RELEVANCE (2026-10 fix for "mixed/unrelated images"): how many of the
 * query's content words actually appear in the candidate's title OR URL slug?
 * 0 = metadata says the photo is probably about something else. */
export function queryOverlapCount(c: PhotoCandidate, query: string): number {
  const q = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2)
  const title = (c.title ?? '').toLowerCase()
  const slug = urlSlugTokens(c.url).join(' ')
  let hits = 0
  for (const w of q) {
    if (title.includes(w) || slug.includes(w)) hits++
  }
  return hits
}

/** RELEVANCE (2026-10 hard reject): a candidate whose title AND URL slug
 * have ZERO overlap with the query tokens is EXCLUDED entirely — same hard
 * reject as the NON_PHOTO_PATTERNS gate. The old -12 demotion still let
 * off-topic photos through once the in-topic ones were exhausted. Judged
 * ONLY when there is text evidence (title or slug tokens): with neither, the
 * metadata can't prove the photo off-topic, so it stays in play (local QA
 * still gates quality). */
export function candidateMatchesQuery(c: PhotoCandidate, query: string): boolean {
  const q = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2)
  if (q.length === 0) return true // no comparable tokens — can't judge
  const title = (c.title ?? '').toLowerCase().trim()
  const slug = urlSlugTokens(c.url).join(' ')
  if (!title && !slug) return true // no text evidence at all — can't judge
  for (const w of q) {
    if (title.includes(w) || slug.includes(w)) return true
  }
  return false
}

/** Salience ranking of a candidate for the query (title/slug word overlap +
 * domain trust + resolution). Zero-overlap candidates never reach this score
 * — candidateMatchesQuery hard-rejects them upstream (rankCandidates) — so
 * width/domain bonuses can no longer float an off-topic photo to the top. */
export function candidateMatchScore(c: PhotoCandidate, query: string): number {
  let score = 0
  const q = query.toLowerCase().split(/\s+/).filter(Boolean)
  const title = (c.title ?? '').toLowerCase()
  const slug = urlSlugTokens(c.url).join(' ')
  for (const w of q) {
    if (w.length <= 2) continue
    if (title.includes(w)) score += 10
    else if (slug.includes(w)) score += 7
  }
  // Wallpaper sites = real photos but often desktop-abstract; fine, minor demote.
  if (/wallpaper/i.test(c.source)) score -= 2
  // Known-good photo hosts
  if (/(wikipedia|wikimedia|unsplash|pexels|flickr|smugmug|500px|nationalgeographic|natgeo|nasa|gov|edu|press|news|magazine)/i.test(c.source)) {
    score += 6
  }
  if (c.width >= 1920) score += 8
  else if (c.width >= 1500) score += 4
  return score
}

// ── Engine 1: Google Custom Search JSON API (official, direct Google) ────────

/** AUDIT fix (CSE dead-cache + missing-cx honesty): a 403/429 from the
 *  Custom Search API (bad key, or the 100/day free quota exhausted) previously
 *  re-failed EVERY one of ~2,000 ladder queries with a full round-trip. Cache
 *  "CSE dead" for 10 minutes (process-level) and skip straight to the next
 *  engine. Also: a key WITHOUT a cx is logged ONCE (was silent) — the ladder
 *  log line then honestly reflects that direct Google is not active. */
const gCse = globalThis as unknown as { __cseDeadUntil?: number; __cseNoCxLogged?: boolean }

async function fetchViaGoogleCse(
  query: string,
  ctx: FetchContext
): Promise<PhotoCandidate[] | null> {
  const key = ctx.cseKey?.trim()
  const cx = ctx.cseCx?.trim()
  if (!key || !cx) {
    if (key && !cx && !gCse.__cseNoCxLogged) {
      gCse.__cseNoCxLogged = true
      ctx.log?.(
        'Google API key set but no engine id (cx) — direct Google is skipped until both are provided.'
      )
    }
    return null
  }
  if (gCse.__cseDeadUntil && Date.now() < gCse.__cseDeadUntil) return null

  const params = new URLSearchParams({
    key,
    cx,
    q: query,
    searchType: 'image',
    imgSize: 'xxlarge', // ≥ 1200px long edge per Google's size buckets
    imgar: 'wide', // landscape aspect
    fileType: 'jpg',
    num: '10',
    safe: 'active'
  })
  const url = `https://www.googleapis.com/customsearch/v1?${params.toString()}`
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(20_000)
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
      if (res.status === 403 || res.status === 429 || res.status === 400) {
        gCse.__cseDeadUntil = Date.now() + 10 * 60_000
        ctx.log?.(
          `Google API unavailable (${res.status}: ${body.error?.message?.slice(0, 80) ?? 'unknown'}) — pausing direct Google for 10 minutes, using the web-photo index.`
        )
      } else {
        ctx.log?.(
          `Google API key rejected (${res.status}: ${body.error?.message?.slice(0, 80) ?? 'unknown'}) — falling back to the browser/Bing engines.`
        )
      }
      return null
    }
    const data = (await res.json()) as {
      items?: {
        link?: string
        title?: string
        image?: { width?: number; height?: number }
        displayLink?: string
      }[]
    }
    const out: PhotoCandidate[] = []
    for (const it of data.items ?? []) {
      if (!it.link) continue
      out.push({
        url: it.link,
        title: it.title,
        source: it.displayLink ?? domainOf(it.link),
        width: it.image?.width ?? 0,
        height: it.image?.height ?? 0,
        engine: 'google-cse'
      })
    }
    if (out.length === 0) {
      ctx.log?.('Google API returned no image results for this query.')
      return []
    }
    return out
  } catch (err) {
    ctx.log?.(
      `Google API unreachable (${err instanceof Error ? err.message.slice(0, 80) : 'network error'}) — falling back.`
    )
    return null
  }
}

// ── Engine 2: live Google in a real browser tab (agent-browser CLI) ──────────

const AB_BIN = '/usr/local/bin/agent-browser'

interface GoogleBrowserProbe {
  checkedAt: number
  usable: boolean
  reason?: string
}

/** STABILITY (2026-09 crash post-mortem): the browser engine drove a live
 *  Chromium from inside the fetch path — ~60-90s per query serialized behind
 *  the engine gate, and the persistent Chromium daemons (~300-500MB each) on
 *  a 4GB/no-swap box pushed the whole sandbox into a kernel OOM kill that
 *  murdered next-server mid-run (36/400 images, run state lost). The Bing
 *  index alone is fast (~1.3s/query) and always reachable, so the browser
 *  engine is now OPT-IN via AUTOTUBE_BROWSER_ENGINE=1 — without it, this
 *  engine never spawns a browser at all. */
const BROWSER_ENGINE_ENABLED = process.env.AUTOTUBE_BROWSER_ENGINE === '1'

const gProbe = globalThis as unknown as { __googleBrowserProbe?: GoogleBrowserProbe }
/** usable → re-check often; BLOCKED → stay off for 12h (the /sorry block is
 *  IP-based and long-lived; re-probing every 10 min only re-spawned the
 *  memory-hungry Chromium and stalled the serialized queue 35s a time). */
const GOOGLE_PROBE_TTL_MS = 10 * 60 * 1000
const GOOGLE_PROBE_NEG_TTL_MS = 12 * 60 * 60 * 1000

async function probeGoogleBrowser(ctx: FetchContext): Promise<GoogleBrowserProbe> {
  const now = Date.now()
  const cached = gProbe.__googleBrowserProbe
  if (
    cached &&
    now - cached.checkedAt <
      (cached.usable ? GOOGLE_PROBE_TTL_MS : GOOGLE_PROBE_NEG_TTL_MS)
  )
    return cached

  let usable = false
  let reason: string | undefined
  try {
    const { stdout } = await execFileAsync(
      AB_BIN,
      [
        '--session',
        'autotube-google',
        'open',
        'https://www.google.com/search?q=nature+landscape&udm=2&hl=en&gl=us',
        '--timeout',
        '25000'
      ],
      { timeout: 35_000, maxBuffer: 2 * 1024 * 1024 }
    )
    const out = String(stdout)
    if (out.includes('/sorry/')) {
      reason = 'Google is blocking this network with a CAPTCHA (/sorry page)'
    } else if (out.includes('✓')) {
      usable = true
    } else {
      reason = 'Google page did not load in the browser'
    }
  } catch (err) {
    reason = `browser engine unavailable (${err instanceof Error ? err.message.slice(0, 60) : 'error'})`
  }
  const probe: GoogleBrowserProbe = { checkedAt: now, usable, reason }
  gProbe.__googleBrowserProbe = probe
  if (usable) ctx.log?.('Live Google browser engine ONLINE — fetching photos directly from google.com.')
  else ctx.log?.(`Live Google browser engine unavailable — ${reason}.`)
  return probe
}

/** Drive the real Google Images tab and harvest original image URLs.
 *  Strategy: open the filtered results page, scroll to trigger lazy-load,
 *  then click the top grid thumbnails one by one — after each click Google's
 *  side panel shows the ORIGINAL image (loaded from the source site); the
 *  page JS harvests the largest non-Google img src. */
async function fetchViaGoogleBrowser(
  query: string,
  ctx: FetchContext
): Promise<PhotoCandidate[] | null> {
  // Default OFF — see the STABILITY note above. Zero browser spawns in the
  // normal search pipeline; the ladder goes CSE (if key) → Bing directly.
  if (!BROWSER_ENGINE_ENABLED) return null
  const probe = await probeGoogleBrowser(ctx)
  if (!probe.usable) return null

  const session = 'autotube-google'
  const q = encodeURIComponent(query)
  const searchUrl = `https://www.google.com/search?q=${q}&udm=2&hl=en&gl=us&tbs=isz:lt,islt:2mp,iar:w`
  try {
    await execFileAsync(
      AB_BIN,
      ['--session', session, 'open', searchUrl, '--timeout', '25000'],
      { timeout: 35_000, maxBuffer: 2 * 1024 * 1024 }
    )
    await sleep(1500)
    // Lazy-load more results
    await execFileAsync(
      AB_BIN,
      ['--session', session, 'scroll', 'down', '1200'],
      { timeout: 15_000, maxBuffer: 1024 * 1024 }
    )
    await sleep(1200)
    await execFileAsync(
      AB_BIN,
      ['--session', session, 'scroll', 'down', '1200'],
      { timeout: 15_000, maxBuffer: 1024 * 1024 }
    )
    await sleep(1200)

    // Click through the first grid thumbnails; harvest the side-panel image.
    const harvested: PhotoCandidate[] = []
    const seen = new Set<string>()
    for (let i = 0; i < 8; i++) {
      const clickRef = `#search img:nth-of-type(${i + 1})`
      try {
        await execFileAsync(
          AB_BIN,
          ['--session', session, 'click', clickRef],
          { timeout: 10_000, maxBuffer: 1024 * 1024 }
        )
      } catch {
        continue // not every nth-of-type exists / is clickable
      }
      await sleep(900)
      // Largest non-Google image = the panel's original preview.
      const js =
        `(() => { const imgs = Array.from(document.images);` +
        ` const good = imgs.filter(im => im.naturalWidth > 500 && /^https?:/.test(im.src) ` +
        ` && !/google|gstatic|googleusercontent/.test(im.src));` +
        ` good.sort((a,b) => (b.naturalWidth*b.naturalHeight)-(a.naturalWidth*a.naturalHeight));` +
        ` const im = good[0]; return im ? JSON.stringify({src: im.src, w: im.naturalWidth, h: im.naturalHeight}) : ''; })()`
      const { stdout } = await execFileAsync(
        AB_BIN,
        ['--session', session, 'eval', js],
        { timeout: 12_000, maxBuffer: 2 * 1024 * 1024 }
      )
      const m = String(stdout).match(/\{[\s\S]*\}/)
      if (!m) continue
      try {
        const d = JSON.parse(m[0]) as { src: string; w: number; h: number }
        if (d.src && !seen.has(d.src)) {
          seen.add(d.src)
          harvested.push({
            url: d.src,
            source: domainOf(d.src),
            width: d.w,
            height: d.h,
            engine: 'google-browser'
          })
        }
      } catch {
        /* skip unparsable */
      }
      if (harvested.length >= 6) break
    }
    if (harvested.length === 0) {
      ctx.log?.('Google browser tab loaded but no original photo URLs could be harvested.')
      return []
    }
    return harvested
  } catch (err) {
    ctx.log?.(
      `Google browser fetch failed (${err instanceof Error ? err.message.slice(0, 80) : 'error'}) — falling back.`
    )
    return null
  }
}

// ── Engine 3: Bing web-photo index (always reachable, no key, no quota) ──────

/** ENGINE HEALTH (audit fix): the fetch engines previously reported a
 *  rate-limit/outage as an EMPTY result list — indistinguishable from "no
 *  photos match", so a dead engine ground every slot through 3 futile
 *  queries (hours, worst case) instead of tripping a circuit breaker. This
 *  process-level streak counts CONSECUTIVE NETWORK/HTTP failures (not empty
 *  result sets) so search-auto can abort a futile sweep early. */
const gHealth = globalThis as unknown as {
  __photoEngineHealth?: {
    consecutiveFailures: number
    lastFailureAt: number
    lastReason: string | null
  }
}
const engineHealth = (gHealth.__photoEngineHealth ??= {
  consecutiveFailures: 0,
  lastFailureAt: 0,
  lastReason: null
})

/** Read the engine health streak (for the search engine's circuit breaker). */
export function getPhotoEngineHealth(): {
  consecutiveFailures: number
  lastFailureAt: number
  lastReason: string | null
} {
  return {
    consecutiveFailures: engineHealth.consecutiveFailures,
    lastFailureAt: engineHealth.lastFailureAt,
    lastReason: engineHealth.lastReason
  }
}

function noteEngineFailure(reason: string): void {
  engineHealth.consecutiveFailures++
  engineHealth.lastFailureAt = Date.now()
  engineHealth.lastReason = reason
}

function noteEngineSuccess(): void {
  engineHealth.consecutiveFailures = 0
  engineHealth.lastReason = null
}

/** Fetch real web-photo candidates from Bing's image index. The async JSON
 *  endpoint returns the ORIGINAL image URL (murl) per tile; wide-aspect and
 *  size filters are applied server-side. Dimensions are verified locally
 *  after download. */
async function fetchViaBing(
  query: string,
  targetWidth: number,
  ctx: FetchContext,
  page = 1
): Promise<PhotoCandidate[]> {
  const sizeFilter =
    targetWidth >= 3840
      ? 'filterui:imagesize-wallpaper' // large bucket for 4K targets
      : 'filterui:imagesize-custom_1920_1080'
  const q = encodeURIComponent(query)
  // PER-OCCURRENCE DIVERSITY: `first` pages deeper into the same query's
  // result set (1 → 36 → 71 → …) — the Nth slot about the same entity gets
  // page N, not the same page-1 photos every other slot already claimed.
  const first = Math.max(1, (page - 1) * 35 + 1)
  const buildUrl = (withSizeFilter: boolean, page1 = true): string =>
    `https://www.bing.com/images/async?q=${q}&first=${page1 ? first : first + 35}&count=35&mmasync=1` +
    `&qft=+filterui:aspect-wide${withSizeFilter ? `+${sizeFilter}` : ''}`
  const headers = {
    'User-Agent': BROWSER_UA,
    'Accept-Language': 'en-US,en;q=0.9'
  }

  // AUDIT fix: one 5s retry became EXPONENTIAL backoff with jitter
  // (5s → 15s → 45s). A dead/rate-limited engine must surface as a failure
  // (noteEngineFailure), not as an empty result set.
  const attempt = async (url: string, attemptNo = 0): Promise<Response> => {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(20_000)
    })
    if ((res.status === 429 || res.status === 503) && attemptNo < 3) {
      const backoff = Math.min(5_000 * Math.pow(3, attemptNo), 45_000)
      const jitter = Math.floor(Math.random() * 1_000)
      ctx.log?.(`Web-photo index busy (HTTP ${res.status}) — backing off ${Math.round((backoff + jitter) / 1000)}s…`)
      await sleep(backoff + jitter)
      return attempt(url, attemptNo + 1)
    }
    return res
  }

  const parseTiles = (html: string): PhotoCandidate[] => {
    const out: PhotoCandidate[] = []
    // Each tile: <a class="iusc" ... m="{json}">
    const re = /class="iusc"[^>]*m="([^"]+)"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(html)) !== null) {
      try {
        const d = JSON.parse(
          m[1]
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&amp;/g, '&')
        ) as {
          murl?: string
          purl?: string
          t?: string
          desc?: string
        }
        if (!d.murl) continue
        out.push({
          url: d.murl,
          title: d.t ?? d.desc,
          source: domainOf(d.purl ?? d.murl),
          width: 0, // not in the async payload — verified locally post-download
          height: 0,
          engine: 'bing'
        })
      } catch {
        /* skip unparsable tile */
      }
    }
    return out
  }

  try {
    let res = await attempt(buildUrl(true))
    if (!res.ok) {
      noteEngineFailure(`HTTP ${res.status}`)
      throw new Error(`HTTP ${res.status}`)
    }
    let out = parseTiles(await res.text())

    // AUDIT fix (starved generic queries): the custom 1920×1080 size filter
    // is restrictive — generic queries ("United States") can return as few
    // as 1 tile on it. When the filtered page is starved, retry WITHOUT the
    // size filter (aspect-wide only) and merge — local QA re-checks real
    // dimensions anyway, so nothing undersized can slip through.
    if (out.length < 4) {
      try {
        const res2 = await attempt(buildUrl(false))
        if (res2.ok) {
          const extra = parseTiles(await res2.text())
          const seen = new Set(out.map((c) => c.url))
          for (const c of extra) if (!seen.has(c.url)) out.push(c)
        }
      } catch {
        /* best-effort widening — the filtered result stands */
      }
    }

    if (out.length === 0) {
      // Distinguish a parse-broken page (an HTML change on Bing's side) from
      // a genuinely empty result: a 200 with zero parsable tiles usually
      // means markup drift — count it as an engine failure so the circuit
      // breaker can trip after a streak.
      noteEngineFailure('200 OK but zero parsable tiles (markup drift?)')
      ctx.log?.('The web-photo index returned no results for this query.')
      return out
    }
    noteEngineSuccess()
    return out
  } catch (err) {
    noteEngineFailure(err instanceof Error ? err.message.slice(0, 60) : 'error')
    ctx.log?.(
      `Web-photo index unreachable (${err instanceof Error ? err.message.slice(0, 60) : 'error'}).`
    )
    return []
  }
}

// ── Engine 4: Wikimedia Commons (keyless, free-licensed, entity-rich) ────────
//
// RULE 1 (script-relevant images): for REAL-WORLD entities (people, companies,
// places, products, events) Wikimedia Commons has curated, correctly-labeled,
// high-resolution photography with excellent search precision — "Elon Musk"
// returns actual photos of Elon Musk, not watermarked stock or random cats.
// The engine is merged with the web-photo index results so the overlap-ranking
// + VLM relevance layer get the best of both pools; the titles here echo the
// query almost verbatim, which also makes the metadata relevance gate strong.

const WIKIMEDIA_API = 'https://commons.wikimedia.org/w/api.php'
/** Wikimedia etiquette: a descriptive UA identifying the application. */
const WIKIMEDIA_UA = 'AutoTube-Studio/1.0 (video image pipeline; node-fetch; contact: dev@autotube.local)'

// ── Engine 5: English-Wikipedia article image pool ──────────────────────────
//
// RULE 1 (script-relevant images, robustness fix): Commons search (engine 4)
// rate-limits hard on some days (HTTP 403/429 bursts) and the Bing index then
// serves mostly <1200px files — the slot pool runs dry and the run stalls at
// awaiting_images. The English Wikipedia API is a separate endpoint that
// stays available: every REAL-WORLD entity (person, company, place, product)
// has an ARTICLE whose images are curated, correctly-labeled and echo the
// entity in the title — exactly the precision RULE 1 wants. Two-step
// resolution, one API call each:
//   1. generator=images on the query's article (follows redirects).
//   2. If the direct title is a DISAMBIGUATION page ("Tesla Roadster",
//      "Gigafactory" — only SVG icons) or misses, list=search finds the real
//      articles and their pools are merged (top 6 titles, one call).
// Candidates keep REAL width/height so the metadata size gate pre-filters
// correctly, and the per-file engine tag stays 'wikipedia' for telemetry.

const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php'

interface WikiImageInfo {
  thumburl?: string
  url?: string
  thumbwidth?: number
  thumbheight?: number
  width?: number
  height?: number
  mime?: string
}

/** Fetch the image pool of the given article titles (pipe-joined, ≤20). */
async function wikipediaArticlePool(
  titles: string[],
  thumbWidth: number,
  ctx: FetchContext
): Promise<PhotoCandidate[]> {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    redirects: '1',
    generator: 'images',
    gimlimit: '40',
    titles: titles.slice(0, 20).join('|'),
    prop: 'imageinfo',
    iiprop: 'url|size|mime',
    iiurlwidth: String(thumbWidth)
  })
  try {
    const res = await fetch(`${WIKIPEDIA_API}?${params.toString()}`, {
      headers: { 'User-Agent': WIKIMEDIA_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (!res.ok) {
      ctx.log?.(`Wikipedia article pool unavailable (HTTP ${res.status}) — continuing with the other engines.`)
      return []
    }
    const data = (await res.json()) as {
      query?: { pages?: Record<string, { title?: string; imageinfo?: WikiImageInfo[] }> }
    }
    const out: PhotoCandidate[] = []
    for (const page of Object.values(data.query?.pages ?? {})) {
      const info = page.imageinfo?.[0]
      if (!info?.thumburl && !info?.url) continue
      // JPEG/PNG only (photos) — this is also what kills disambiguation-page
      // SVG icons without any special-casing.
      if (info.mime && !/^image\/(jpeg|png)$/.test(info.mime)) continue
      const w = info.thumbwidth ?? info.width ?? 0
      const h = info.thumbheight ?? info.height ?? 0
      if (w < 1200 || h <= 0) continue
      // Same geometry gate as local QA (landscape 1.05–3.2 for the 16:9
      // cover-crop) — portrait files would die at QA anyway.
      const ar = w / h
      if (ar < 1.05 || ar > 3.2) continue
      const title = (page.title ?? '').replace(/^File:/, '').replace(/\.(jpe?g|png|webp|tiff?)$/i, '')
      out.push({
        url: info.thumburl ?? info.url!,
        title,
        source: 'en.wikipedia.org',
        width: w,
        height: h,
        engine: 'wikipedia'
      })
    }
    // Photos first: JPEG is the photo format; PNG from wiki articles is more
    // often a logo/map/diagram (the relevance + non-photo gates decide
    // finally, but rank-ordering keeps the best candidates in front).
    out.sort((a, b) => {
      const aJpeg = /\.jpe?g/i.test(a.url) ? 0 : 1
      const bJpeg = /\.jpe?g/i.test(b.url) ? 0 : 1
      return aJpeg - bJpeg
    })
    return out
  } catch (err) {
    ctx.log?.(
      `Wikipedia article pool unreachable (${err instanceof Error ? err.message.slice(0, 60) : 'error'}) — continuing with the other engines.`
    )
    return []
  }
}

async function fetchViaWikipediaArticles(
  query: string,
  targetWidth: number,
  ctx: FetchContext
): Promise<PhotoCandidate[]> {
  const thumbWidth = Math.max(1600, Math.min(targetWidth, 2560))
  // 1 — the query's own article (redirect-aware)
  let pool = await wikipediaArticlePool([query], thumbWidth, ctx)
  if (pool.length > 0) return pool
  // 2 — disambiguation / exact-title miss: resolve the real articles behind
  //     the query and merge their pools (one search call + one pool call).
  try {
    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      list: 'search',
      srsearch: query,
      srlimit: '6'
    })
    const res = await fetch(`${WIKIPEDIA_API}?${params.toString()}`, {
      headers: { 'User-Agent': WIKIMEDIA_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (res.ok) {
      const data = (await res.json()) as { query?: { search?: { title: string }[] } }
      const titles = (data.query?.search ?? []).map((s) => s.title)
      if (titles.length > 0) {
        pool = await wikipediaArticlePool(titles, thumbWidth, ctx)
      }
    }
  } catch {
    /* best-effort search resolution — the other engines continue */
  }
  return pool
}

async function fetchViaWikimedia(
  query: string,
  targetWidth: number,
  ctx: FetchContext,
  page = 1
): Promise<PhotoCandidate[]> {
  const thumbWidth = Math.max(1600, Math.min(targetWidth, 2560))
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrsearch: `${query} filetype:bitmap`,
    gsrnamespace: '6',
    gsrlimit: '25',
    // PER-OCCURRENCE DIVERSITY: page N of the same search returns the (N-1)*25
    // onward files — a fresh photo pool for the Nth slot about this entity
    // without changing the subject (Commons holds thousands of files for a
    // major entity; page 1 was exhausted long before the 60th duplicate).
    gsroffset: String(Math.max(0, (page - 1) * 25)),
    prop: 'imageinfo',
    iiprop: 'url|size|mime',
    iiurlwidth: String(thumbWidth)
  })
  try {
    const res = await fetch(`${WIKIMEDIA_API}?${params.toString()}`, {
      headers: { 'User-Agent': WIKIMEDIA_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (!res.ok) {
      ctx.log?.(`Wikimedia Commons unavailable (HTTP ${res.status}) — continuing with the other engines.`)
      return []
    }
    const data = (await res.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            title?: string
            imageinfo?: {
              url?: string
              thumburl?: string
              thumbwidth?: number
              width?: number
              height?: number
              mime?: string
            }[]
          }
        >
      }
    }
    const out: PhotoCandidate[] = []
    for (const page of Object.values(data.query?.pages ?? {})) {
      const info = page.imageinfo?.[0]
      if (!info?.thumburl && !info?.url) continue
      // JPEG/PNG only (the download pipeline + real-photo gate expect photos).
      if (info.mime && !/^image\/(jpeg|png)$/.test(info.mime)) continue
      const w = info.width ?? 0
      const h = info.height ?? 0
      // Landscape only — the target is a 16:9 cover-crop; portrait files die
      // at local QA anyway, so don't waste the download.
      if (w > 0 && h > 0 && h > w) continue
      const tw = info.thumbwidth ?? thumbWidth
      const th = w > 0 ? Math.round((tw * h) / w) : 0
      const title = (page.title ?? '').replace(/^File:/, '').replace(/\.(jpe?g|png|webp|tiff?)$/i, '')
      out.push({
        url: (info.thumburl ?? info.url) as string,
        title,
        source: 'commons.wikimedia.org',
        width: tw,
        height: th,
        engine: 'wikimedia'
      })
    }
    if (out.length === 0) {
      // Engine telemetry — a zero-file result is worth surfacing (the merged
      // ladder then relies on the web-photo index alone).
      ctx.log?.(`Wikimedia Commons returned 0 usable landscape photos for "${query}".`)
    }
    return out
  } catch (err) {
    ctx.log?.(
      `Wikimedia Commons unreachable (${err instanceof Error ? err.message.slice(0, 60) : 'error'}) — continuing with the other engines.`
    )
    return []
  }
}

// ── Politeness: bounded concurrency instead of full serialization ─────────
//
// SPEED (2026-09 crash post-mortem): the old gate serialized ALL engine
// requests through one promise chain — 8 workers × ~400 unique queries ×
// ~1.5s each ≈ 10+ minutes of pure queueing (and any probe/browser stall
// froze every worker behind it). Three concurrent engine requests with
// ≥200ms launch spacing ≈ steady 2 req/s — well within Bing's tolerance —
// and one slow request no longer parks the whole pool.
const gGate = globalThis as unknown as {
  __engineSem?: { active: number; queue: (() => void)[]; lastLaunch: number }
}
const engineSem = (gGate.__engineSem ??= { active: 0, queue: [], lastLaunch: 0 })
const ENGINE_MAX_CONCURRENT = 3
const ENGINE_LAUNCH_GAP_MS = 200

/** Bounded-concurrency engine slot. Permits are TRANSFERRED directly to the
 *  next queued waiter on release (no over-admission races). */
function queued<T>(fn: () => Promise<T>): Promise<T> {
  return (async () => {
    if (engineSem.active >= ENGINE_MAX_CONCURRENT) {
      // wait for a released permit — it is handed to us, active stays correct
      await new Promise<void>((resolve) => engineSem.queue.push(resolve))
    } else {
      engineSem.active++
    }
    try {
      // space launches ≥200ms apart (search-engine politeness)
      const since = Date.now() - engineSem.lastLaunch
      if (since < ENGINE_LAUNCH_GAP_MS) await sleep(ENGINE_LAUNCH_GAP_MS - since)
      engineSem.lastLaunch = Date.now()
      return await fn()
    } finally {
      const next = engineSem.queue.shift()
      if (next) next() // permit transferred — active count unchanged
      else engineSem.active--
    }
  })()
}

// ── Engine 3c: ZAI web-image search (bonus pool, never blocking) ─────────────
//
// `z-ai image-search` (the ZAI in-house image-search service) queries the
// REAL web for a natural-language query and re-hosts each hit on OSS —
// stable, reachable direct URLs with real dimensions and a short content
// CAPTION per photo. This is the "thousands of results on Google" pool the
// owner asked for: for major entities (Cristiano Ronaldo, Queen Elizabeth…)
// it returns fresh unique photos long after the free engines' page-1..12
// pools are exhausted by the no-repeat rule.
//
// FAILURE SAFETY (the reason this stays non-blocking): any 429 / rate-limit
// trips a 10-minute process-wide cooldown — the ladder answers from the free
// engines alone, exactly as before. A timeout or transient error returns an
// empty pool for THIS query only. The pipeline can never get stuck waiting
// on this service.
const gZaiImg = globalThis as unknown as {
  __zaiImgSearchDeadUntil?: number
  __zaiImgSearch429Count?: number
}
const ZAI_IMG_TIMEOUT_MS = 100_000 // the service probes reachability + uploads to OSS — up to ~90s
const ZAI_IMG_COUNT = 12

async function fetchViaZaiImageSearch(query: string, ctx: FetchContext): Promise<PhotoCandidate[]> {
  if (Date.now() < (gZaiImg.__zaiImgSearchDeadUntil ?? 0)) return []
  const outFile = `${tmpdir()}/zai-img-${randomUUID()}.json`
  try {
    await execFileAsync(
      'z-ai',
      ['image-search', '-q', query, '--count', String(ZAI_IMG_COUNT), '--gl', 'us', '-o', outFile],
      { timeout: ZAI_IMG_TIMEOUT_MS }
    )
    const raw = JSON.parse(readFileSync(outFile, 'utf8')) as {
      success?: boolean
      error?: string
      results?: {
        original_url?: string
        caption?: string
        source?: string
        original_width?: string
        original_height?: string
      }[]
    }
    if (raw.success === false) {
      // An honest empty (query too narrow / upstream filtered) is NOT an
      // outage — but a rate-limit answer here still cools the engine down.
      if (/429|too many/i.test(String(raw.error ?? ''))) {
        gZaiImg.__zaiImgSearchDeadUntil = Date.now() + 10 * 60_000
        ctx.log?.('ZAI web-image search is rate-limited — cooling down 10 minutes (free engines keep fetching).')
      }
      return []
    }
    const out: PhotoCandidate[] = []
    for (const r of raw.results ?? []) {
      if (!r.original_url) continue
      const w = parseInt(String(r.original_width ?? ''), 10)
      const h = parseInt(String(r.original_height ?? ''), 10)
      out.push({
        url: r.original_url,
        // The caption is a CONTENT description ("Cristiano Ronaldo
        // celebrating…") — strong RULE 1 metadata evidence for the relevance
        // gate, same role a Bing page title plays.
        title: r.caption,
        source: r.source || 'zai-image-search',
        width: Number.isFinite(w) ? w : 0,
        height: Number.isFinite(h) ? h : 0,
        engine: 'zai-image-search'
      })
    }
    return out
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/429|too many/i.test(msg)) {
      gZaiImg.__zaiImgSearchDeadUntil = Date.now() + 10 * 60_000
      gZaiImg.__zaiImgSearch429Count = (gZaiImg.__zaiImgSearch429Count ?? 0) + 1
      ctx.log?.('ZAI web-image search is rate-limited — cooling down 10 minutes (free engines keep fetching).')
    }
    // Timeouts / spawn errors: an empty pool for THIS query — never a ladder
    // failure (the free engines answer in the same merge).
    return []
  } finally {
    try {
      unlinkSync(outFile)
    } catch {
      /* best effort */
    }
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/** PRE-DOWNLOAD metadata size gate. Google CSE (pagemap) and the live
 *  browser harvest carry real width×height; a candidate whose metadata
 *  already says it is too small for the target could never pass local QA (or
 *  would upscale badly in the 16:9 cover-crop) — so DON'T download it.
 *  Width is the binding dimension for a landscape cover-crop (mirrors the
 *  local QA gate, which is also width-based): reject when
 *  width < targetWidth × 0.75 (e.g. < 1440 for a 1920 target). Candidates
 *  WITHOUT dimensions (0×0, e.g. Bing tiles) pass — verified post-download. */
export function passesMetadataSizeGate(c: PhotoCandidate, targetWidth: number): boolean {
  if (c.width <= 0 && c.height <= 0) return true // no metadata — download + verify locally
  const minWidth = targetWidth * 0.75
  if (c.width > 0 && c.width < minWidth) return false
  // Width unknown but a height is present (rare): only reject when the height
  // itself proves a thumbnail (a tall photo could still be wide).
  if (c.width <= 0 && c.height > 0 && c.height < minWidth) return false
  return true
}

/** Fetch real-photo candidates for one query through the engine ladder:
 *  Google API (if key) → live Google browser (if not blocked) → Bing index.
 *  Google attempts ONCE per query per engine; falls through with honest
 *  notes. Candidates whose engine metadata already fails the size gate are
 *  dropped BEFORE any download; if an engine's whole result set is
 *  undersized the ladder falls through to the next engine. */
export async function fetchRealPhotoCandidates(
  query: string,
  opts: { targetWidth?: number; ctx: FetchContext; page?: number }
): Promise<FetchResult> {
  const targetWidth = opts.targetWidth ?? 1920
  const ctx = opts.ctx
  // Engine result-page index (1-based, clamped 1–12). Page N pages deeper
  // into the SAME query's results (Bing `first`, Commons `gsroffset`) — used
  // by search-auto's per-occurrence ladder so repeated entities draw from
  // deep, fresh pools instead of the same page-1 photos. Commons plain
  // searches hold THOUSANDS of files for a major entity — offsets 100–275
  // (pages 5–12) were measured full of high-res landscape photos while page
  // 1–4 was exhausted by the first ~80 slots.
  const page = Math.max(1, Math.min(opts.page ?? 1, 12))

  return queued(async () => {
    const sizeGate = (cands: PhotoCandidate[]): PhotoCandidate[] => {
      const pass = cands.filter((c) => passesMetadataSizeGate(c, targetWidth))
      const dropped = cands.length - pass.length
      if (dropped > 0) {
        ctx.log?.(
          `Skipped ${dropped} undersized candidate(s) before download (metadata < ${Math.round(targetWidth * 0.75)}px wide).`
        )
      }
      return pass
    }

    // 1 — official Google Custom Search API (direct Google)
    const cse = sizeGate((await fetchViaGoogleCse(query, ctx)) ?? [])
    if (cse.length > 0) {
      return { candidates: cse, engine: 'google-cse' as const }
    }

    // 2 — live Google in the headless browser tab
    const gBrowser = sizeGate((await fetchViaGoogleBrowser(query, ctx)) ?? [])
    if (gBrowser.length > 0) {
      return { candidates: gBrowser, engine: 'google-browser' as const }
    }

    // 3 — always-reachable pools (launch spacing in queued() already
    // politeness-spaces every engine request), merged so the overlap ranking
    // and the VLM relevance layer choose from the best of all four:
    //   a. English-Wikipedia article images (RULE 1: curated, correctly-
    //      labeled entity photography with REAL dimensions — ranked first)
    //   b. Wikimedia Commons search (curated entity files; rate-limits some
    //      days — the Wikipedia pool covers those gaps)
    //   c. ZAI web-image search (bonus real-web pool; rate-limited days are
    //      covered by the free engines — see fetchViaZaiImageSearch)
    //   d. the Bing web-photo index (scene-level photos, no key, no quota)
    const [wikiArticles, wikimedia, zai, bing] = await Promise.all([
      fetchViaWikipediaArticles(query, targetWidth, ctx).catch(() => [] as PhotoCandidate[]),
      fetchViaWikimedia(query, targetWidth, ctx, page).catch(() => [] as PhotoCandidate[]),
      fetchViaZaiImageSearch(query, ctx).catch(() => [] as PhotoCandidate[]),
      fetchViaBing(query, targetWidth, ctx, page).catch(() => [] as PhotoCandidate[])
    ])
    const wikiGated = sizeGate(wikiArticles)
    const wikimediaGated = sizeGate(wikimedia)
    const zaiGated = sizeGate(zai)
    const bingGated = sizeGate(bing)
    // Wikipedia + Commons + ZAI captions echo the entity almost verbatim →
    // the overlap ranking naturally prefers them; Bing candidates stay in the
    // pool for scene-level variety.
    const merged = [...wikiGated, ...wikimediaGated, ...zaiGated, ...bingGated]
    const seen = new Set<string>()
    const deduped = merged.filter((c) => {
      if (seen.has(c.url)) return false
      seen.add(c.url)
      return true
    })
    const parts = [
      wikiGated.length > 0 ? 'wikipedia' : null,
      wikimediaGated.length > 0 ? 'wikimedia' : null,
      zaiGated.length > 0 ? 'zai-image-search' : null,
      bingGated.length > 0 ? 'bing' : null
    ].filter((p): p is string => p !== null)
    if (deduped.length > 0) {
      const noteSources = parts.join(' + ')
      return {
        candidates: deduped,
        engine: (parts.length > 1 ? parts.join('+') : parts[0]) as PhotoEngineTag,
        note: `Google API/browser unavailable for this query — curated sources: ${noteSources}.`
      }
    }
    return {
      candidates: [],
      engine: 'bing' as const,
      note: 'No usable real-photo candidates from any always-available engine for this query.'
    }
  })
}

/** Download one original photo (server-side, browser UA + referer). Hard 8s
 *  timeout — a stalled host must not hold a parallel worker hostage (the
 *  next ranked candidate is usually just as good). */
// GLOBAL DOWNLOAD CONCURRENCY (Task 20-a follow-up): 8 search workers each
// evaluating a 3-candidate batch in parallel would put ~24 concurrent 4-8MB
// downloads on the wire at once — every download then slows 3-4× under
// contention and some hit the 8s hard timeout (wasting the bytes already
// moved). A shared 12-permit semaphore (globalThis so HMR cannot fork it)
// keeps each individual download fast enough to finish inside its timeout.
const gDlSem = globalThis as unknown as { __photoDlQueue?: { active: number; queue: (() => void)[] } }
const dlGate = gDlSem.__photoDlQueue ?? (gDlSem.__photoDlQueue = { active: 0, queue: [] })
const DL_MAX = 12

async function withDownloadSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (dlGate.active >= DL_MAX) {
    await new Promise<void>((resolve) => dlGate.queue.push(resolve))
  }
  dlGate.active++
  try {
    return await fn()
  } finally {
    dlGate.active--
    const next = dlGate.queue.shift()
    if (next) next()
  }
}

export async function downloadPhoto(url: string): Promise<Buffer> {
  return withDownloadSlot(async () => {
    // Wikimedia-family hosts (upload/thumb/commons.wikimedia.org) enforce
    // their UA policy on THUMBNAIL traffic: generic browser UAs from
    // datacenter IPs get 403/429. The descriptive application UA
    // (WIKIMEDIA_UA) is exactly what their policy asks for — use it for
    // every *.wikimedia.org download (the API-side fetches already do).
    let isWikimedia = false
    try {
      isWikimedia = /(^|\.)wikimedia\.org$/i.test(new URL(url).hostname)
    } catch {
      /* unparsable URL — fall through with the browser UA */
    }
    const res = await fetch(url, {
      headers: {
        'User-Agent': isWikimedia ? WIKIMEDIA_UA : BROWSER_UA,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        ...(isWikimedia ? {} : { Referer: `https://${domainOf(url)}/` })
      },
      signal: AbortSignal.timeout(8_000)
    })
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < 30_000) throw new Error('The downloaded photo is too small to use.')
    return buf
  })
}
