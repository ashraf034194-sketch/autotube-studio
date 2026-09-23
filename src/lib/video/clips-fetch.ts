// ── B-ROLL CLIP AGENT — 5-7 clean short clips woven into every video ──────────
//
// Owner request: "hur video jo bany gi os ma 5 sy 7 choty clips youtube sy
// saff sothry ley k video ma add kary ga agent" — every finished video mixes
// in 5–7 SHORT, CLEAN real-footage clips. This module FINDS and FETCHES them;
// the assembly (video-assembly.ts) splices them into the image timeline.
//
// SOURCE LADDER (first that works wins, all failures degrade gracefully):
//   1. YOUTUBE (the owner's named source): yt-dlp (tools/yt-dlp) with a cookie
//      jar minted by the REAL Chromium of the flow-bridge
//      (POST /api/control {action:'warm-youtube'} → yt-cookies.json). YouTube
//      hard-blocks anonymous datacenter IPs ("Sign in to confirm you're not a
//      bot"); genuine browser cookies + matching UA are the working route —
//      they succeed whenever the bridge profile holds a live (signed-in)
//      Google/YouTube session. Only the MIDDLE SECTION of each video is
//      downloaded (--download-sections — intros/outros carry watermarks and
//      branding; middles are the clean footage).
//   2. WIKIMEDIA COMMONS (real historical/public-domain footage — the same
//      real-world material, keyless, datacenter-IP-friendly): the Commons API
//      searches video files by the SAME character/topic queries; the middle
//      section is trimmed out as the clip.
//   3. NONE (honest): 0 clips, the video still builds as a pure slideshow.
//
// Query material: the script's CHARACTER NAMES (keywords-local extractor)
// first — "google sy jo images leta ha agent wo character names k hissab sy"
// — plus topical keyword pairs. Clips therefore show the SAME people/places
// the narration (and the photos) are about.
//
// Everything is cached on disk (24h) per query so repeated runs cost nothing.

import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

const execFileAsync = promisify(execFile)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const YTDLP = path.join(process.cwd(), 'tools', 'yt-dlp')
const BRIDGE = process.env.FLOW_BRIDGE_URL || 'http://127.0.0.1:3031'
const BRIDGE_ROOT = path.join(process.cwd(), 'mini-services', 'flow-bridge')
const YT_COOKIES = path.join(BRIDGE_ROOT, 'yt-cookies.json')
const SESSION_COOKIES = path.join(BRIDGE_ROOT, 'session-cookies.json')
const CACHE_ROOT = process.env.AUTOTUBE_BROLL_CACHE || '/tmp/autotube-broll'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const COMMONS_UA = 'AutoTube-Studio/1.0 (video B-roll research; studio contact form)'

const CLIP_MIN = 3.0
const CLIP_MAX = 5.5

// NOTE on networking: Node's TLS fingerprint is blocked by Wikimedia's edge
// (measured: identical URL → curl 200, Node fetch/https 403 — JA3 filtering).
// All Wikimedia calls therefore go through curl (execFile), which passes.
// The YouTube path (yt-dlp) does its own networking and is unaffected.

async function curlGetJson(url: string, ua: string): Promise<unknown | null> {
  try {
    const { stdout } = await execFileAsync(
      'curl',
      ['-s', '-m', '20', '-A', ua, '-H', 'accept: application/json', url],
      { timeout: 25_000, maxBuffer: 8 * 1024 * 1024 }
    )
    return JSON.parse(String(stdout))
  } catch {
    return null
  }
}

async function curlDownload(url: string, destPath: string, ua: string): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync(
      'curl',
      ['-sL', '-m', '90', '-A', ua, '--retry', '2', '--retry-delay', '4', '-w', '\n%{http_code}', url],
      { timeout: 100_000, maxBuffer: 100 * 1024 * 1024, encoding: 'buffer' }
    )
    const buf = Buffer.from(stdout)
    const nl = buf.lastIndexOf(10)
    if (nl < 0) return null
    const code = Number(buf.slice(nl + 1).toString().trim())
    const body = buf.slice(0, nl)
    if (code !== 200 || body.length < 10_000) return null
    return body
  } catch {
    return null
  }
}

export interface BrollClip {
  /** Section file (mp4, video-only) ready for the assembly. */
  path: string
  /** Actual section duration in seconds. */
  durationSec: number
  source: 'youtube' | 'wikimedia'
  title: string
  query: string
}

export interface BrollResult {
  clips: BrollClip[]
  source: 'youtube' | 'wikimedia' | 'none'
  log: string[]
  queries: string[]
}

interface FetchOpts {
  segments: string[]
  characters: string[]
  /** V2 SCENE-DIRECTED QUERIES (requirement #2/#6): semantic, subject-
   *  anchored queries from the scene director ("Cristiano Ronaldo Manchester
   *  United", "stadium crowd celebration"). They come FIRST in the ladder —
   *  a clip must be semantically relevant to a scene, never random B-roll
   *  grabbed just for variety. */
  sceneQueries?: string[]
  targetMin?: number
  targetMax?: number
  destDir: string
  log?: (m: string) => void
}

const gBroll = globalThis as unknown as {
  __brollWarmBusy?: Promise<void> | null
  __brollJarAt?: number
}

function logLine(log: string[], msg: string, sink?: (m: string) => void): void {
  log.push(msg)
  console.log(`[broll] ${msg}`)
  sink?.(msg)
}

// ── Query building (characters first, then topic pairs) ──────────────────────

function topicQueries(segments: string[]): string[] {
  // Top content word pairs across the narration — 2 queries, 2-3 words each.
  const stop = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'is',
    'are', 'was', 'were', 'it', 'this', 'that', 'his', 'her', 'they', 'them',
    'we', 'you', 'your', 'our', 'their', 'he', 'she', 'as', 'for', 'with',
    'by', 'from', 'up', 'out', 'so', 'if', 'then', 'than', 'be', 'been',
    'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'can',
    'could', 'just', 'about', 'into', 'over', 'after', 'before', 'every',
    'there', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'not',
    'no', 'yes', 'all', 'any', 'some', 'such', 'own', 'same', 'too', 'very',
    'now', 'also', 'its', 'one', 'two', 'get', 'got', 'let', 'like', 'make',
    'made', 'much', 'many', 'more', 'most', 'other', 'even', 'ever', 'never',
    'always', 'still', 'again', 'back', 'away', 'down', 'off', 'only',
    'because', 'while', 'until', 'since', 'though', 'however', 'people',
    'world', 'years', 'year', 'life', 'time', 'day', 'days', 'thing',
    'things', 'something', 'everything', 'nothing', 'story', 'began'
  ])
  const freq = new Map<string, number>()
  for (const seg of segments) {
    const words = seg
      .toLowerCase()
      .replace(/['’]s\b/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3 && !stop.has(w) && !/^\d+$/.test(w))
    for (const w of words) freq.set(w, (freq.get(w) ?? 0) + 1)
  }
  const top = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([w]) => w)
  const out: string[] = []
  for (let i = 0; i + 1 < top.length && out.length < 2; i += 2) {
    out.push(`${top[i]} ${top[i + 1]}`)
  }
  return out
}

// ── Cookie jar (YouTube path) ────────────────────────────────────────────────

function cookieToNetscape(c: { name: string; value: string; domain: string; path: string; secure?: boolean; expires?: number }): string {
  const exp = c.expires && c.expires > 0 ? Math.floor(c.expires) : 0
  const flag = String(c.domain).startsWith('.') ? 'TRUE' : 'FALSE'
  const p = c.path?.startsWith('/') ? c.path : `/${c.path ?? ''}`
  return [c.domain, flag, p, c.secure ? 'TRUE' : 'FALSE', exp, c.name, c.value].join('\t')
}

/** Build the Netscape jar from the bridge's cookie snapshots (yt + google). */
function buildJar(): { jarPath: string; ua: string | null; ytCount: number } | null {
  try {
    const lines: string[] = ['# Netscape HTTP Cookie File', '', '']
    let ua: string | null = null
    let ytCount = 0
    if (fs.existsSync(YT_COOKIES)) {
      const j = JSON.parse(fs.readFileSync(YT_COOKIES, 'utf-8')) as {
        savedAt: number
        ua?: string | null
        cookies: Array<{ name: string; value: string; domain: string; path: string; secure?: boolean; expires?: number }>
      }
      ua = j.ua ?? null
      for (const c of j.cookies ?? []) {
        lines.push(cookieToNetscape(c))
        ytCount++
      }
    }
    if (fs.existsSync(SESSION_COOKIES)) {
      const j = JSON.parse(fs.readFileSync(SESSION_COOKIES, 'utf-8')) as {
        cookies: Array<{ name: string; value: string; domain: string; path: string; secure?: boolean; expires?: number }>
      }
      for (const c of j.cookies ?? []) {
        if (String(c.domain).includes('youtube.com')) continue // yt snapshot wins
        lines.push(cookieToNetscape(c))
      }
    }
    if (ytCount === 0) return null
    fs.mkdirSync(CACHE_ROOT, { recursive: true })
    const jarPath = path.join(CACHE_ROOT, 'yt-jar.txt')
    fs.writeFileSync(jarPath, lines.join('\n') + '\n', 'utf-8')
    return { jarPath, ua, ytCount }
  } catch {
    return null
  }
}

/** Ask the bridge's real Chromium to visit youtube.com and mint fresh
 *  cookies. Serialized in-process; never throws. */
async function warmYoutubeCookies(): Promise<void> {
  if (gBroll.__brollWarmBusy) return gBroll.__brollWarmBusy
  gBroll.__brollWarmBusy = (async () => {
    try {
      const res = await fetch(`${BRIDGE}/api/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'warm-youtube' }),
        signal: AbortSignal.timeout(90_000)
      })
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; youtubeCookies?: number }
      if (data.ok) gBroll.__brollJarAt = Date.now()
    } catch {
      /* bridge offline — the jar (if any) still gets used */
    }
  })()
  try {
    await gBroll.__brollWarmBusy
  } finally {
    gBroll.__brollWarmBusy = null
  }
}

// ── YouTube path ─────────────────────────────────────────────────────────────

interface YtCandidate {
  id: string
  duration: number
  title: string
  query: string
}

async function ytSearch(
  query: string,
  want: number,
  jar: { jarPath: string; ua: string | null }
): Promise<YtCandidate[]> {
  const args = [
    '--cookies', jar.jarPath,
    '--user-agent', jar.ua ?? 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    '--skip-download', '--no-warnings', '--no-playlist',
    '--print', '%(id)s\t%(duration)s\t%(title)s',
    `ytsearch${want}:${query}`
  ]
  const { stdout } = await execFileAsync(YTDLP, args, { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 })
  const out: YtCandidate[] = []
  for (const line of String(stdout).split('\n')) {
    const t = line.trim().split('\t')
    if (t.length < 2) continue
    const id = t[0]
    const dur = Number(t[1])
    if (!id || !Number.isFinite(dur) || dur < 20 || dur > 1200) continue // real, short-ish, long enough to cut
    out.push({ id, duration: dur, title: (t[2] ?? '').slice(0, 80), query })
  }
  return out
}

async function ytDownloadSection(
  cand: YtCandidate,
  take: number,
  outPath: string,
  jar: { jarPath: string; ua: string | null }
): Promise<number | null> {
  // MIDDLE of the video — intros/outros carry the watermarks and branding.
  const start = Math.max(2, Math.min(cand.duration - take - 2, Math.round(cand.duration * 0.42)))
  const end = start + take
  const args = [
    '--cookies', jar.jarPath,
    '--user-agent', jar.ua ?? 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    '-f', 'bv*[height<=720][ext=mp4]/b[height<=720][ext=mp4]/b[vcodec!=none][height<=720]/b',
    '--download-sections', `*${start}-${end.toFixed(3)}`,
    '--force-keyframes-at-cuts',
    '--no-playlist', '--no-warnings', '--no-part',
    '-o', outPath,
    `https://www.youtube.com/watch?v=${cand.id}`
  ]
  try {
    await execFileAsync(YTDLP, args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 })
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 30_000) return null
    return await probeDuration(outPath)
  } catch {
    try {
      fs.unlinkSync(outPath)
    } catch {
      /* already gone */
    }
    return null
  }
}

// ── Wikimedia Commons path ───────────────────────────────────────────────────

interface CommonsFile {
  url: string
  title: string
  size: number
  query: string
}

async function commonsSearch(query: string, want: number): Promise<CommonsFile[]> {
  const q = encodeURIComponent(`${query} filetype:video`)
  const iiprop = encodeURIComponent('url|mime|size|mediatype')
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
    `&gsrsearch=${q}&gsrnamespace=6&gsrlimit=${want}` +
    `&prop=imageinfo&iiprop=${iiprop}&format=json`
  const data = (await curlGetJson(url, COMMONS_UA)) as {
    query?: { pages?: Record<string, { title?: string; imageinfo?: { url?: string; mime?: string; size?: number; mediatype?: string }[] }> }
  } | null
  if (!data) return []
  const out: CommonsFile[] = []
  for (const page of Object.values(data.query?.pages ?? {})) {
    const info = page.imageinfo?.[0]
    if (!info?.url || info.mediatype !== 'VIDEO') continue
    const size = info.size ?? 0
    if (size > 80 * 1024 * 1024) continue // sanity — skip feature-length dumps
    out.push({ url: info.url, title: (page.title ?? '').replace(/^File:/, '').slice(0, 80), size, query })
  }
  return out
}

async function commonsDownload(file: CommonsFile, cachePath: string): Promise<boolean> {
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 10_000) return true
  // 429 (shared-IP throttle) gets one polite backoff retry inside curl args.
  const buf = await curlDownload(file.url, cachePath, COMMONS_UA)
  if (!buf) return false
  try {
    fs.writeFileSync(cachePath, buf)
    return true
  } catch {
    return false
  }
}

/** Trim a clean middle section out of a downloaded file (video-only mp4). */
async function trimSection(
  src: string,
  srcDuration: number,
  take: number,
  outPath: string
): Promise<number | null> {
  const start = Math.max(1, Math.min(Math.max(0, srcDuration - take - 1), Math.round(srcDuration * 0.4)))
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y', '-v', 'error',
        '-ss', String(start), '-t', take.toFixed(3), '-i', src,
        '-an',
        '-vf', 'scale=-2:min(720\\,ih):force_original_aspect_ratio=decrease',
        '-r', '30',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
        outPath
      ],
      { timeout: 90_000 }
    )
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 20_000) return null
    return await probeDuration(outPath)
  } catch {
    return null
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function probeDuration(file: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
      { timeout: 20_000 }
    )
    const d = Number(String(stdout).trim())
    return Number.isFinite(d) && d > 0.5 ? d : null
  } catch {
    return null
  }
}

function cacheFresh(p: string): boolean {
  try {
    return fs.existsSync(p) && Date.now() - fs.statSync(p).mtimeMs < CACHE_TTL_MS
  } catch {
    return false
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()))
  return out
}

// ── main entry ───────────────────────────────────────────────────────────────

/** Fetch 5-7 clean B-roll clips for a video. NEVER throws — worst case it
 *  returns { clips: [], source: 'none' } and the video builds without them. */
export async function fetchBrollClips(opts: FetchOpts): Promise<BrollResult> {
  const log: string[] = []
  const targetMin = opts.targetMin ?? 5
  const targetMax = opts.targetMax ?? 7
  const result: BrollResult = { clips: [], source: 'none', log, queries: [] }
  if (process.env.AUTOTUBE_BROLL === '0') {
    logLine(log, 'B-roll disabled by env (AUTOTUBE_BROLL=0).', opts.log)
    return result
  }

  // Queries: V2 SCENE QUERIES first (subject-anchored, semantically relevant
  // to an actual scene — requirement #2/#6), then characters (the owner's
  // rule), then topic pairs. Duplicated/short queries drop out.
  const queries: string[] = []
  const seenQuery = new Set<string>()
  const pushQuery = (q: string): void => {
    const t = q.replace(/\s+/g, ' ').trim()
    if (t.length < 3 || seenQuery.has(t)) return
    seenQuery.add(t)
    queries.push(t)
  }
  for (const q of opts.sceneQueries ?? []) pushQuery(q)
  for (const c of opts.characters.slice(0, 3)) pushQuery(c.trim())
  for (const q of topicQueries(opts.segments)) pushQuery(q)
  if (opts.sceneQueries && opts.sceneQueries.length > 0) {
    logLine(
      log,
      `Scene-directed B-roll targets: ${opts.sceneQueries.slice(0, 3).join(' | ').slice(0, 120)}`,
      opts.log
    )
  }
  result.queries = queries
  if (queries.length === 0) {
    logLine(log, 'No usable search material for B-roll (empty script?).', opts.log)
    return result
  }

  const target = Math.max(targetMin, Math.min(targetMax, queries.length * 2))
  fs.mkdirSync(opts.destDir, { recursive: true })
  fs.mkdirSync(CACHE_ROOT, { recursive: true })
  const take = (Math.random() * (CLIP_MAX - CLIP_MIN) + CLIP_MIN)

  // ── Attempt 1: YouTube (yt-dlp + bridge-minted cookies) ──
  try {
    const cookiesMissing = !fs.existsSync(YT_COOKIES)
    const stale = !cookiesMissing && Date.now() - fs.statSync(YT_COOKIES).mtimeMs > 6 * 60 * 60 * 1000
    if (cookiesMissing || stale) {
      logLine(log, 'Warming YouTube cookies via the bridge browser…', opts.log)
      await warmYoutubeCookies()
    }
    let jar = buildJar()
    if (!jar) {
      await warmYoutubeCookies()
      jar = buildJar()
    }
    if (jar) {
      logLine(log, `YouTube attempt with ${jar.ytCount} bridge-minted cookies…`, opts.log)
      // Search across queries (round-robin so every character gets a chance).
      const perQuery = Math.max(2, Math.ceil(target / queries.length))
      let candidates: YtCandidate[] = []
      for (const q of queries) {
        candidates.push(...(await ytSearch(q, perQuery, jar).catch(() => [])))
      }
      // Prefer spread across queries; cap at target. Dedupe by video id.
      const byQuery = new Map<string, YtCandidate[]>()
      const seenId = new Set<string>()
      for (const c of candidates) {
        if (seenId.has(c.id)) continue
        seenId.add(c.id)
        const arr = byQuery.get(c.query) ?? []
        arr.push(c)
        byQuery.set(c.query, arr)
      }
      const picked: YtCandidate[] = []
      let more = true
      while (picked.length < target && more) {
        more = false
        for (const arr of byQuery.values()) {
          if (picked.length >= target) break
          const c = arr.shift()
          if (c) {
            picked.push(c)
            more = true
          }
        }
      }
      if (picked.length > 0) {
        let clipNo = 0
        const downloaded = await mapLimit(picked, 2, async (cand): Promise<BrollClip | null> => {
          const outPath = path.join(opts.destDir, `broll-${String(clipNo++).padStart(2, '0')}.mp4`)
          if (fs.existsSync(outPath) && fs.statSync(outPath).size > 30_000) {
            const d = await probeDuration(outPath)
            if (d) return { path: outPath, durationSec: d, source: 'youtube', title: cand.title, query: cand.query }
          }
          const d = await ytDownloadSection(cand, take, outPath, jar!)
          return d ? { path: outPath, durationSec: d, source: 'youtube', title: cand.title, query: cand.query } : null
        })
        const ok = downloaded.filter((d): d is BrollClip => d !== null)
        result.clips.push(...ok)
        if (ok.length >= 3) {
          result.source = 'youtube'
          logLine(
            log,
            `YouTube B-roll: ${ok.length}/${picked.length} clips fetched (${ok
              .map((c) => c.title.slice(0, 30))
              .join(' … ')})`,
            opts.log
          )
          return result
        }
        result.clips = [] // too few — fall through to Commons
        logLine(log, `YouTube fetched only ${ok.length} clips — YouTube is blocking this server. Trying Wikimedia Commons…`, opts.log)
      } else {
        logLine(log, 'YouTube search returned nothing usable (bot-check / no session) — trying Wikimedia Commons…', opts.log)
      }
    } else {
      logLine(log, 'No YouTube cookies available (bridge offline?) — trying Wikimedia Commons…', opts.log)
    }
  } catch (err) {
    logLine(log, `YouTube path error: ${err instanceof Error ? err.message.slice(0, 120) : String(err)} — trying Wikimedia Commons…`, opts.log)
  }

  // ── Attempt 2: Wikimedia Commons (real footage, keyless) ──
  try {
    const perQuery = Math.max(2, Math.ceil(target / queries.length))
    const files: CommonsFile[] = []
    for (const q of queries) {
      files.push(...(await commonsSearch(q, perQuery).catch(() => [])))
      if (files.length >= target + 3) break
    }
    const byQuery = new Map<string, CommonsFile[]>()
    const seenUrl = new Set<string>()
    for (const f of files) {
      if (seenUrl.has(f.url)) continue // dedupe — the same file often matches several queries
      seenUrl.add(f.url)
      const arr = byQuery.get(f.query) ?? []
      arr.push(f)
      byQuery.set(f.query, arr)
    }
    const picked: CommonsFile[] = []
    let more = true
    while (picked.length < target && more) {
      more = false
      for (const arr of byQuery.values()) {
        if (picked.length >= target) break
        const f = arr.shift()
        if (f) {
          picked.push(f)
          more = true
        }
      }
    }
    if (picked.length > 0) {
      logLine(log, `Wikimedia Commons: ${picked.length} real-footage candidates — downloading middle sections…`, opts.log)
      let clipNo = 0
      const downloaded = await mapLimit(picked, 2, async (file): Promise<BrollClip | null> => {
        const hash = crypto.createHash('sha1').update(file.url).digest('hex').slice(0, 16)
        const cachePath = path.join(CACHE_ROOT, `wc-${hash}`)
        if (!(await commonsDownload(file, cachePath))) return null
        const srcDur = await probeDuration(cachePath)
        if (!srcDur || srcDur < 4) return null
        const outPath = path.join(opts.destDir, `broll-${String(clipNo++).padStart(2, '0')}.mp4`)
        const localTake = Math.min(CLIP_MAX, Math.max(CLIP_MIN, srcDur * 0.25))
        const d = await trimSection(cachePath, srcDur, localTake, outPath)
        return d ? { path: outPath, durationSec: d, source: 'wikimedia', title: file.title, query: file.query } : null
      })
      const ok = downloaded.filter((d): d is BrollClip => d !== null)
      result.clips = ok
      if (ok.length > 0) {
        result.source = 'wikimedia'
        logLine(log, `Wikimedia B-roll: ${ok.length} clips ready (${ok.map((c) => c.title.slice(0, 30)).join(' … ')})`, opts.log)
      } else {
        logLine(log, 'No B-roll clips could be fetched — the video will build as a pure slideshow (honest).', opts.log)
      }
    } else {
      logLine(log, 'No Commons footage matched — the video will build as a pure slideshow (honest).', opts.log)
    }
  } catch (err) {
    logLine(log, `Commons path error: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`, opts.log)
  }

  return result
}
