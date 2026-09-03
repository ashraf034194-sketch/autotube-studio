// ── AutoTube Flow Bridge ─────────────────────────────────────────────────────
//
// WHY THIS EXISTS
//   Google Flow (https://labs.google/fx/tools/flow) has NO public API. A web
//   page also cannot control another browser tab (cross-origin sandbox), so
//   "our app drives the real Flow tab" needs a browser it owns. This service
//   keeps a REAL Chromium open with a persistent Google profile:
//
//     • The user logs into Google ONCE through the app's live view (this
//       bridge's page, remote-controlled click-by-click).
//     • After that, POST /api/generate automates the real Flow UI: type the
//       prompt, submit, capture the generated asset when Flow downloads it.
//     • The app's autopilot pulls the finished image bytes back and fills its
//       image slots — the whole video pipeline runs hands-off.
//
//   GOOGLE SIGN-IN HARDENING ("This browser or app may not be secure" FIX):
//   Google blocks sign-in from browsers that look automated. Two markers made
//   our Chromium look automated: the default user-agent contained
//   "HeadlessChrome/..." and navigator.webdriver was true. The launch() options
//   now (1) report a normal "Chrome/<real-version>" UA, (2) disable the
//   AutomationControlled blink feature, and (3) strip webdriver via an init
//   script — verified live: Google's sign-in form accepts this browser (fake
//   email → normal "Couldn't find this account", NOT the security block).
//
//   Credits/limits: generation happens inside the user's OWN logged-in Flow
//   account at Flow's natural speed — nothing is bypassed, no API keys exist.
//   If Google blocks the automated sign-in or Flow's DOM changes, the bridge
//   reports it honestly (selectors.json is editable without code changes,
//   and the live view allows manual assist).
//
//   COOKIE-TRANSFER LOGIN (datacenter IPs): Google blocks direct sign-in from
//   datacenter IPs, so the app offers the Cookie-Editor route — the user
//   exports cookies from THEIR OWN signed-in flow.google.com tab and POSTs the
//   JSON to /api/cookies. The bridge injects them, verifies Google accepts
//   them, and persists the session in session-cookies.json (re-injected at
//   every launch behind a stale-inject guard; re-synced from the live profile
//   every 10 minutes while logged in — cookie VALUES never leave this disk).
//
//   A clearly-labelled SIMULATION mode (ffmpeg placeholders) exists to verify
//   the whole app pipeline without touching Google — it never pretends to be
//   real Flow output.
//
// PORT: 3031 (fixed). Run with: bun run dev  (bun --hot auto-restart).

import { chromium, type BrowserContext, type Page, type ElementHandle, type Download } from 'playwright-core'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFile, execFileSync } from 'child_process'
import * as q from './queue'

const PORT = 3031
const ROOT = import.meta.dir
const PROFILE_DIR = path.join(ROOT, 'flow-profile')
const DOWNLOAD_DIR = path.join(ROOT, 'downloads')
const SELECTORS_PATH = path.join(ROOT, 'selectors.json')
// The persisted cookie-transfer session. These are Google account SECRETS —
// never returned over HTTP; only its presence and email are reported.
const SESSION_COOKIES_PATH = path.join(ROOT, 'session-cookies.json')

const VIEWPORT = { width: 1280, height: 800 }

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf'
]

// ─── selectors.json (editable without touching code) ─────────────────────────
function loadSelectors(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(SELECTORS_PATH, 'utf-8'))
  } catch {
    return {}
  }
}
function selList(key: string): string[] {
  const v = loadSelectors()[key]
  return Array.isArray(v) ? (v as string[]) : []
}
function selNum(key: string, dflt: number): number {
  const v = loadSelectors()[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt
}
function selStr(key: string, dflt: string): string {
  const v = loadSelectors()[key]
  return typeof v === 'string' && v ? v : dflt
}

// ─── state (survives bun --hot reloads via globalThis) ───────────────────────
interface Task {
  id: string
  prompt: string
  status: 'queued' | 'running' | 'done' | 'error'
  error?: string
  file?: string
  ext?: string
  mode: 'real' | 'simulation'
  createdAt: number
  doneAt?: number
}

interface Waiter {
  id: string
  resolve: (file: string) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

// ─── RAPID-FIRE BATCH (Task 34) ───────────────────────────────────────────────
// The manual "Flow agent" workflow a power user performs: fire ALL prompts at
// the prompt box back-to-back (Flow queues them itself), then harvest the
// images from the media grid as they land. One image at a time (the old
// sequential worker) wastes the whole queue parallelism — the batch engine
// submits every prompt within seconds and collects finished tiles while the
// rest are still generating.
//
//   POST /api/generate-batch  { items: [{id, prompt}, …] }  → one job, N images
//   GET  /api/generate-batch/status                          → live progress
//
// Item statuses live in the SAME S.tasks registry the single-task API uses,
// so GET /api/generate/:id + GET /api/image/:id work unchanged for callers.
interface BatchJob {
  /** v2 queue job this batch executes (null only for a pre-v2 in-flight batch) */
  jobId: string | null
  /** ordered task ids — FIFO assignment maps landed images back to prompts */
  ids: string[]
  /** index of the next id that has not been submitted yet */
  submitIdx: number
  phase: 'starting' | 'submitting' | 'collecting' | 'done' | 'error'
  startedAt: number
  /** soft deadline — extended by each submit; capped by batchMaxMs */
  deadline: number
  /** every img src already accounted for (before-snapshot + collected) */
  seen: Set<string>
  /** consecutive polls with all items terminal — grace for late appends */
  terminalPolls: number
  stopped: boolean
  error?: string
}

interface BridgeState {
  mode: 'real' | 'simulation'
  context: BrowserContext | null
  page: Page | null
  launching: Promise<void> | null
  tasks: Map<string, Task>
  queue: string[]
  activeId: string | null
  workerBusy: boolean
  lastError: string | null
  lastShot: { buf: Buffer; at: number } | null
  loginCache: { value: 'unknown' | 'needs-login' | 'ready'; at: number }
  waiters: Waiter[]
  served: boolean
  router: ((req: Request) => Promise<Response>) | null
  // Google sign-in block self-healing (see healBlockedProfile)
  healing: boolean
  lastHeal: number
  healCount: number
  // cookie-transfer session: detected account email + last disk sync time
  sessionEmail?: string | null
  sessionValid?: boolean
  lastSessionSync?: number
  // rapid-fire batch (Task 34) — active parallel generation job, if any
  batch?: BatchJob | null
  // last time the session probe navigated an 'unknown' page to the project
  // (Task 34: flips a live saved session to 'ready' without user action)
  lastSessionProbe?: number
  // last time a /api/control navigation ran (login / open-app / goto) — the
  // idle CPU guard must NOT blank a page the user is actively looking at
  lastUserNav?: number
  // ── V2 SCALABLE QUEUE (Task 35) ──
  /** users whose job an executor currently owns (the fairness gate) */
  activeJobUsers?: Set<string>
  /** scheduler interval started (cold boot; hot reload keeps it via globalThis) */
  schedulerOn?: boolean
  /** hot-reload-safe scheduler tick ref (always the newest module's fn) */
  schedulerTick?: () => void
  /** per-user pool contexts (NON-default users) — LRU-evicted, capped */
  pool?: Map<string, PoolCtx>
  /** whole-payload cache for /api/status (10k pollers → 1 build / 2.5s) */
  statusCache?: { at: number; payload: Record<string, unknown> } | null
}

/** One per-user Chromium context in the multi-tenant pool (Task 35). */
interface PoolCtx {
  userId: string
  context: BrowserContext
  page: Page
  lastUsed: number
}

const g = globalThis as unknown as { __flowBridge?: BridgeState }
const S: BridgeState = (g.__flowBridge ??= {
  mode: 'real',
  context: null,
  page: null,
  launching: null,
  tasks: new Map(),
  queue: [],
  activeId: null,
  workerBusy: false,
  lastError: null,
  lastShot: null,
  loginCache: { value: 'unknown', at: 0 },
  waiters: [],
  served: false,
  router: null,
  healing: false,
  lastHeal: 0,
  healCount: 0,
  sessionEmail: null,
  sessionValid: false,
  lastSessionSync: 0
})

// Hot-reload safety: a bridge process upgraded from the pre-batch code keeps
// its globalThis state WITHOUT the new fields — attach them lazily.
if (S.batch === undefined) S.batch = null
if (S.lastSessionProbe === undefined) S.lastSessionProbe = 0
if (S.lastUserNav === undefined) S.lastUserNav = 0
if (S.activeJobUsers === undefined) S.activeJobUsers = new Set<string>()
if (S.pool === undefined) S.pool = new Map<string, PoolCtx>()
if (S.statusCache === undefined) S.statusCache = null

// Mode persistence (Task 35): a cold restart must not forget the operator's
// simulation switch — otherwise a recovered sim job would launch real
// browsers against Google. mode.txt survives restarts.
const MODE_PATH = path.join(ROOT, 'mode.txt')
if (!S.served) {
  try {
    if (fs.existsSync(MODE_PATH)) {
      const m = fs.readFileSync(MODE_PATH, 'utf-8').trim()
      if (m === 'simulation' || m === 'real') S.mode = m
    }
  } catch {
    /* corrupt/missing — keep the default 'real' */
  }
}

// Boot-time session hint: if a cookie-transfer session was saved earlier, its
// email shows up in /api/status even before any browser launch.
try {
  if (fs.existsSync(SESSION_COOKIES_PATH)) {
    const saved = JSON.parse(fs.readFileSync(SESSION_COOKIES_PATH, 'utf-8')) as { email?: unknown }
    if (saved && typeof saved.email === 'string' && saved.email) S.sessionEmail = saved.email
  }
} catch {
  /* corrupt file — /api/cookies reports it; boot must never crash */
}

// ─── helpers ─────────────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Playwright's cookie shape (the exact input of context.addCookies). */
type PwCookie = Parameters<BrowserContext['addCookies']>[0][number]

/**
 * Zombie-browser guard. Playwright calls on a WEDGED Chromium can hang forever
 * (their internal timeouts never fire when the pipe is dead), which would
 * wedge the whole HTTP API. Every QUICK page read races a short deadline; on a
 * TRUE timeout the dead context is killed so the next action relaunches a
 * fresh browser. A quick REJECTION (e.g. "Execution context was destroyed"
 * mid-navigation) must NOT kill anything — hence the timedOut flag.
 */
async function withTimeout<T>(p: Promise<T>, ms: number, what: string, opts: { killOnTimeout?: boolean } = {}): Promise<T> {
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          timedOut = true
          rej(new Error(`${what} hung after ${ms}ms`))
        }, ms)
      })
    ])
  } catch (err) {
    // ONLY a true timeout kills the (zombie) browser — a quick rejection
    // (e.g. "Execution context was destroyed" during navigation) must NOT.
    if (timedOut && opts.killOnTimeout !== false) void killDeadBrowser()
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Close a wedged context — its 'close' handler nulls S.context/S.page. */
async function killDeadBrowser(): Promise<void> {
  try {
    console.warn('[flow-bridge] browser looks wedged (zombie) — closing it; it relaunches on the next action')
    await S.context?.close()
  } catch {
    /* already dead — the close handler already nulled S.context/S.page */
  }
}

/** Percent-decoded path segment (URL-encoded ids like "a%3Ab" → "a:b"). */
function safeDecode(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function findChromium(): string | null {
  const env = process.env.FLOW_BRIDGE_CHROME
  if (env && fs.existsSync(env)) return env
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright')
  const candidates: string[] = []
  for (const dir of fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => d.startsWith('chromium-')).sort().reverse() : []) {
    candidates.push(path.join(cache, dir, 'chrome-linux64', 'chrome'))
    candidates.push(path.join(cache, dir, 'chrome-linux', 'chrome'))
  }
  for (const c of candidates) if (fs.existsSync(c)) return c
  return null
}

function findFont(): string | null {
  for (const f of FONT_CANDIDATES) if (fs.existsSync(f)) return f
  return null
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
  })
}

/** Stable 6-hex color from a string (simulation placeholders look distinct). */
function hashColor(id: string): string {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  const hue = h % 360
  // HSL → cheap hex via hsl string is not supported by lavfi; derive manually.
  const f = (n: number) => {
    const k = (n + hue / 30) % 12
    const a = 0.28
    const v = 0.32 - a * Math.max(-1, Math.min(Math.min(k - 3, 9 - k), 1))
    return Math.round(v * 255)
      .toString(16)
      .padStart(2, '0')
  }
  return `${f(0)}${f(8)}${f(4)}`
}

// ─── browser lifecycle ───────────────────────────────────────────────────────
/**
 * Google sign-in hardening — build a NORMAL Chrome user-agent from the actual
 * binary version. Playwright's default headless UA contains "HeadlessChrome",
 * which is THE signal Google uses to show "This browser or app may not be
 * secure / Couldn't sign you in". Presenting the real version (e.g.
 * Chrome/151.0.0.0) makes the browser look like a regular user's Chrome.
 * (selectors.json "userAgentOverride" can replace this entirely if ever needed.)
 */
function hardenUserAgent(exe: string): string {
  try {
    const out = execFileSync(exe, ['--version'], { encoding: 'utf-8', timeout: 5000 }).trim()
    const m = /(\d+)\./.exec(out)
    if (m) {
      return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m[1]}.0.0.0 Safari/537.36`
    }
  } catch {
    /* fall back to the constant below */
  }
  return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
}

async function launch(target: 'flow' | 'signin' = 'flow'): Promise<void> {
  if (S.context) return
  const exe = findChromium()
  if (!exe) {
    S.lastError = 'No Chromium binary found (expected ~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome). Set FLOW_BRIDGE_CHROME or install Playwright browsers.'
    console.error('[flow-bridge]', S.lastError)
    return
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true })
  console.log('[flow-bridge] launching Chromium (persistent profile:', PROFILE_DIR, ')')
  try {
    // Google sign-in hardening (fixes "This browser or app may not be secure"):
    //   • userAgent: normal "Chrome/<version>" — no "HeadlessChrome" marker
    //   • --disable-blink-features=AutomationControlled — removes navigator.webdriver
    //   • init script below — belt-and-braces webdriver strip on every page/frame
    // Verified against the live sign-in flow: Google accepts this browser (the
    // identifier step returns normal account errors, not the security block).
    S.context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: true,
      executablePath: exe,
      viewport: VIEWPORT,
      acceptDownloads: true,
      userAgent: selStr('userAgentOverride', hardenUserAgent(exe)),
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled'
      ]
    })
    try {
      await S.context.addInitScript(() => {
        try {
          Object.defineProperty(Navigator.prototype, 'webdriver', {
            get: () => undefined,
            configurable: true
          })
        } catch {
          /* non-fatal — AutomationControlled already removes it at the source */
        }
      })
    } catch {
      /* non-fatal */
    }
    S.page = S.context.pages()[0] ?? (await S.context.newPage())
    S.page.on('download', (d) => void onDownload(d))
    S.context.on('close', () => {
      S.context = null
      S.page = null
      // loginCache is intentionally PRESERVED: the profile survives closes, so
      // the last known login state stays valid (runReal re-verifies anyway).
      console.warn('[flow-bridge] browser context closed — it will relaunch on next use')
    })

    // ── cookie-transfer session restore (see POST /api/cookies) ────────────
    // A previously imported Cookie-Editor session makes this profile logged-in
    // again with ZERO sign-in UI. STALE-INJECT GUARD: if the profile ALREADY
    // holds Google session cookies (SID/HSID/…), those are Google's ROTATED,
    // fresher set — re-injecting the older saved export would KILL the login
    // (live-observed bug), so the injection is skipped entirely.
    try {
      if (fs.existsSync(SESSION_COOKIES_PATH)) {
        const saved = JSON.parse(fs.readFileSync(SESSION_COOKIES_PATH, 'utf-8')) as {
          savedAt?: number
          email?: string | null
          cookies?: unknown[]
        }
        if (saved && Array.isArray(saved.cookies) && saved.cookies.length > 0) {
          const GOOGLE_SESSION_NAMES = new Set([
            'SID',
            '__Secure-1SID',
            'HSID',
            'SSID',
            'SAPISID',
            '__Secure-1PAPISID',
            '__Secure-3PAPISID',
            'SIDCC',
            '__Secure-1SIDCC',
            '__Secure-3SIDCC'
          ])
          const existing = await S.context.cookies()
          const hasFresherSession = existing.some(
            (c) => typeof c.domain === 'string' && c.domain.includes('google') && GOOGLE_SESSION_NAMES.has(c.name)
          )
          if (hasFresherSession) {
            console.log('[flow-bridge] profile already holds Google session cookies — skipped stale re-inject')
          } else {
            await clearGoogleCookies()
            await S.context.addCookies(saved.cookies as PwCookie[])
            S.sessionEmail = typeof saved.email === 'string' ? saved.email : null
            console.log(
              `[flow-bridge] injected saved cookie-transfer session (${saved.cookies.length} cookies — ${
                S.sessionEmail ?? 'unknown account'
              })`
            )
          }
        }
      }
    } catch (err) {
      console.warn('[flow-bridge] session cookie restore skipped:', err instanceof Error ? err.message : String(err))
    }
    try {
      // IDLE COST = ZERO (Task 34): the old default loaded the Flow landing
      // page here — a heavy animated marketing page that burned ~75% CPU and
      // ~1GB RAM on a 4GB box (live-observed OOM-kills of this process, plus
      // 20× slowdown of everything else). The page now parks on about:blank;
      // every real action (login, open-app, batch, probe) navigates
      // explicitly to where it needs to be.
      await S.page.goto(
        target === 'signin'
          ? selStr(
              'googleSigninUrl',
              'https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fflow.google.com%2F&hl=en'
            )
          : 'about:blank',
        { waitUntil: 'domcontentloaded', timeout: 45_000 }
      )
      console.log('[flow-bridge] initial page loaded:', S.page.url())
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      S.lastError = `Could not open the initial page: ${msg.slice(0, 150)}`
      console.warn('[flow-bridge]', S.lastError)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    S.lastError = `Chromium failed to launch: ${msg.slice(0, 150)}`
    console.error('[flow-bridge]', S.lastError)
  }
}

async function ensureBrowser(target: 'flow' | 'signin' = 'flow'): Promise<void> {
  if (S.context && S.page) return
  if (!S.launching) S.launching = launch(target).finally(() => (S.launching = null))
  await S.launching
  if (!S.page) throw new Error(S.lastError || 'Browser is not running.')
}

// ─── download capture (the actual image hand-off from Flow) ──────────────────
async function onDownload(d: Download): Promise<void> {
  const waiter = S.waiters[S.waiters.length - 1]
  const id = waiter?.id ?? S.activeId ?? `orphan-${Date.now()}`
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })
  const suggested = d.suggestedFilename() || 'image.png'
  const ext = (path.extname(suggested).toLowerCase() || '.png').replace('.', '')
  const file = path.join(DOWNLOAD_DIR, `${id}.${ext}`)
  try {
    await d.saveAs(file)
    console.log(`[flow-bridge] download captured → ${file} (${suggested})`)
    const t = S.tasks.get(id)
    if (t) {
      t.file = file
      t.ext = ext
    }
    if (waiter) {
      clearTimeout(waiter.timer)
      S.waiters.pop()
      waiter.resolve(file)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[flow-bridge] download save failed:', msg)
    if (waiter) {
      clearTimeout(waiter.timer)
      S.waiters.pop()
      waiter.reject(new Error(`Saving the Flow download failed: ${msg.slice(0, 120)}`))
    }
  }
}

function waitForDownload(id: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      const i = S.waiters.indexOf(waiter)
      if (i >= 0) S.waiters.splice(i, 1)
      reject(
        new Error(
          `No image download arrived within ${Math.round(timeoutMs / 1000)}s — generation may have failed or Flow's UI changed. Check the live view; you can also drive Flow manually there and press the download button (the bridge captures ANY download while a task waits).`
        )
      )
    }, timeoutMs)
    const waiter: Waiter = { id, resolve, reject, timer }
    S.waiters.push(waiter)
  })
}

// ─── live view ───────────────────────────────────────────────────────────────
async function screenshot(): Promise<Buffer | null> {
  if (!S.page) return null
  const now = Date.now()
  if (S.lastShot && now - S.lastShot.at < 700) return S.lastShot.buf
  try {
    // A slow capture must NEVER kill the browser (killOnTimeout:false) — worst
    // case we serve the previous frame.
    const buf = (await withTimeout(S.page.screenshot({ type: 'jpeg', quality: 72 }), 12_000, 'live-view screenshot', {
      killOnTimeout: false
    })) as Buffer
    S.lastShot = { buf, at: now }
    return buf
  } catch {
    return S.lastShot?.buf ?? null
  }
}

/**
 * Self-heal for Google's "This browser or app may not be secure" block.
 *
 * Google blocks sign-in when the browser profile looks automated/abusive.
 * The launch hardening (clean UA, no webdriver) prevents the browser-side
 * block; but a profile that has been through repeated blocked attempts keeps
 * tripping the check — the ONLY reliable cure for that is a fresh profile.
 * This closes the browser, wipes the profile directory and relaunches the
 * hardened browser straight onto the sign-in page (the live view updates; the
 * user re-enters their email once). A working login is never destroyed: the
 * heal only runs when Google's block PAGE is actually visible.
 *
 * Guards: reentrancy flag, 2-minute cooldown, max 3 auto-heals without a
 * successful login in between (rate-limit-style server blocks can't be fixed
 * by wiping — after 3, we surface an honest error instead of looping).
 */
async function healBlockedProfile(force = false): Promise<void> {
  if (S.healing) return
  if (!force && Date.now() - S.lastHeal < 120_000) return
  if (!force && S.healCount >= 3) {
    S.lastError =
      'Google keeps blocking sign-in from this browser. This is usually a temporary rate-limit on the network — wait ~15–60 minutes and press "Sign in with Google" again (it lifts on its own), or use the QR-code / phone-tap sign-in, or run the bridge on your own machine.'
    return
  }
  S.healing = true
  try {
    console.log('[flow-bridge] Google sign-in block detected — resetting profile (fresh hardened browser)…')
    if (S.context) await S.context.close().catch(() => {})
    S.context = null
    S.page = null
    await sleep(800) // let Chromium fully exit and release the profile lock before wiping
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true })
    await ensureBrowser('signin')
    S.loginCache = { value: 'unknown', at: 0 }
    S.lastHeal = Date.now()
    if (force) S.healCount = 0
    else S.healCount++
    S.lastError = null
    console.log('[flow-bridge] profile reset complete — fresh Google sign-in page is open')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    S.lastError = `Profile reset failed: ${msg.slice(0, 150)}`
    console.warn('[flow-bridge]', S.lastError)
  } finally {
    S.healing = false
  }
}

async function loginState(): Promise<'unknown' | 'needs-login' | 'ready'> {
  if (!S.page) return 'unknown'
  if (Date.now() - S.loginCache.at < 5000) return S.loginCache.value
  let value: 'unknown' | 'needs-login' | 'ready' = 'unknown'
  try {
    const url = S.page?.url() ?? ''
    if (url.includes('accounts.google.com')) {
      // On Google's sign-in pages the ONLY honest answer is needs-login —
      // EXCEPT the security block page, which self-heals below.
      value = 'needs-login'
      const content = await withTimeout(S.page.content(), 10_000, 'login-state probe (sign-in page)')
      if (/This browser or app may not be secure|Try using a different browser/i.test(content)) {
        void healBlockedProfile()
      }
    } else if (url.includes('flow.google.com/about')) {
      // The /about marketing page is PUBLIC — being on it proves NOTHING
      // about the login (a dead session lands exactly here after relaunch;
      // live-observed false 'ready' that started the engine signed-out).
      value = 'unknown'
    } else if (url.includes('flow.google.com')) {
      // Inside the actual Flow app (project/workspace) — Google SSO accepted.
      value = 'ready'
    } else if (url.includes('labs.google') || !/^https?:/i.test(url)) {
      // Marketing landing page / blank tab — no signal either way.
      value = 'unknown'
    } else {
      const content = await withTimeout(S.page.content(), 10_000, 'login-state probe')
      value = /sign in|log in|sign-in/i.test(content) ? 'needs-login' : 'ready'
    }
  } catch {
    value = 'unknown'
  }

  // ── SESSION PROBE (Task 34) ──
  // A freshly relaunched browser sits on the landing page ('unknown') even
  // when the SAVED cookie-transfer session is alive — the app then shows
  // "AI studio paused" although generation would work. One honest navigation
  // per minute (never mid-generation) resolves it: a live session lands on
  // the project page, a dead one bounces to /about.
  if (
    value === 'unknown' &&
    Date.now() - (S.lastSessionProbe ?? 0) > 60_000 &&
    !S.batch &&
    !S.workerBusy &&
    !S.activeId &&
    fs.existsSync(SESSION_COOKIES_PATH)
  ) {
    S.lastSessionProbe = Date.now()
    const projectUrl = selStr('flowProjectUrl', '')
    if (projectUrl) {
      try {
        await withTimeout(
          S.page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }),
          25_000,
          'session probe (saved session + unknown login state)'
        )
        // Let Google's client-side bounce settle — a DEAD session redirects
        // to /about (or accounts.google.com) 0.5-2s AFTER domcontentloaded,
        // so classifying immediately false-positives 'ready' (live-observed).
        await sleep(1800)
        const url2 = S.page?.url() ?? ''
        if (url2.includes('accounts.google.com')) {
          value = 'needs-login'
          console.log('[flow-bridge] session probe: bounced to Google sign-in — session is DEAD')
        } else if (url2.includes('flow.google.com/project')) {
          value = 'ready'
          console.log('[flow-bridge] session probe: saved session is LIVE (project page reached)')
        } else if (url2.includes('flow.google.com/about')) {
          value = 'needs-login'
          console.log('[flow-bridge] session probe: saved session is DEAD (bounced to /about)')
        }
        // IDLE CPU PARK: marketing pages burn ~75% CPU while sitting idle.
        // A dead session has nothing to show — park on about:blank (zero CPU)
        // until the user reconnects or a batch navigates.
        if (value === 'needs-login') {
          try {
            await withTimeout(
              S.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10_000 }),
              12_000,
              'idle park after dead-session probe'
            )
          } catch {
            /* best effort */
          }
        }
      } catch {
        /* probe is best-effort — the cached 'unknown' stands */
      }
    }
  }

  if (value === 'ready') S.healCount = 0 // a working login resets the heal budget
  S.loginCache = { value, at: Date.now() }
  return value
}

async function statusPayload(): Promise<Record<string, unknown>> {
  // V2 response cache (Task 35): thousands of pollers → at most ONE expensive
  // build per 2.5s (login probe + fingerprint + cookie sync). Rebuilds early
  // whenever the login state was invalidated (loginCache.at = 0) or refreshed
  // (at newer than the cache) — e.g. right after a cookie import.
  const loginAt = S.loginCache?.at ?? 0
  if (S.statusCache && Date.now() - S.statusCache.at < 2500 && loginAt !== 0 && loginAt < S.statusCache.at) {
    return S.statusCache.payload
  }
  let done = 0
  let failed = 0
  for (const t of S.tasks.values()) {
    if (t.status === 'done') done++
    else if (t.status === 'error') failed++
  }
  // Live fingerprint check — proves the Google sign-in hardening is active
  // (a clean "Chrome/<v>" UA and webdriver===undefined are what Google needs
  // to NOT show "This browser or app may not be secure").
  let fingerprint: { ua: string | null; webdriver: boolean | null } | null = null
  if (S.page) {
    try {
      fingerprint = await withTimeout(
        S.page.evaluate(() => ({
          ua: navigator.userAgent,
          webdriver: navigator.webdriver
        })),
        12_000,
        'fingerprint probe'
      )
    } catch {
      fingerprint = null
    }
  }
  const ls = await loginState()

  // ── IDLE CPU GUARD (Task 34) ──
  // The Flow landing + /about marketing pages run heavy animations that burn
  // ~75% CPU (renderer + GPU) while the bridge sits idle — starving ffmpeg
  // and slowing EVERYTHING (live-observed: sim images 20× slower). While
  // idle (no batch, no worker, no active task, no user navigation in the
  // last 90s) and not logged in, park the page on about:blank. The connect
  // flow and every generation re-navigate explicitly, so nothing is lost.
  if (
    ls !== 'ready' &&
    !S.batch &&
    !S.workerBusy &&
    !S.activeId &&
    S.page &&
    Date.now() - (S.lastUserNav ?? 0) > 90_000
  ) {
    const url = S.page.url() ?? ''
    if (/labs\.google|flow\.google\.com\/about/.test(url)) {
      try {
        await withTimeout(
          S.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10_000 }),
          12_000,
          'idle CPU park'
        )
        console.log('[flow-bridge] idle CPU guard: parked the marketing page on about:blank')
      } catch {
        /* best effort */
      }
    }
  }

  // Refresh session-cookies.json from the live profile at most every 10 min
  // (fire-and-forget + fully guarded — can never break this endpoint).
  void syncSessionCookiesIfHealthy()
  const payload = {
    ok: true,
    mode: S.mode,
    v2: true, // the scalable queue API is available (POST /api/v2/batch …)
    browserRunning: !!(S.context && S.page),
    chromiumFound: !!findChromium(),
    pageUrl: S.page?.url() ?? null,
    loginState: ls,
    sessionValid: ls === 'ready' && !!S.sessionEmail,
    sessionEmail: S.sessionEmail ?? null,
    fingerprint,
    queue: { pending: S.queue.length, activeId: S.activeId, done, failed },
    v2queue: q.queueStats([...(S.activeJobUsers ?? [])]),
    pool: {
      live: S.pool?.size ?? 0,
      cap: Math.max(0, selNum('maxPoolContexts', 2)),
      users: [...(S.pool?.keys() ?? [])]
    },
    lastError: S.lastError,
    service: 'autotube-flow-bridge'
  }
  S.statusCache = { at: Date.now(), payload }
  return payload
}

// ─── cookie-transfer login (the datacenter-IP path to Google Flow) ───────────
//
// Google blocks direct sign-in from datacenter IPs ("This browser or app may
// not be secure"). The ONLY working route here: the user signs into
// flow.google.com in THEIR OWN browser, exports the session with the
// Cookie-Editor extension, and pastes that JSON to POST /api/cookies. The
// bridge injects the cookies into its Chromium → Google Flow is logged in →
// generation works. session-cookies.json persists the win across restarts and
// is re-synced from the live profile every 10 minutes while logged in.

/** Accept both shapes users paste: the raw export array OR {"cookies":[…]}. */
function extractCookieArray(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body
  if (body && typeof body === 'object') {
    const inner = (body as Record<string, unknown>).cookies
    if (Array.isArray(inner)) return inner
  }
  return null
}

/** Friendly, actionable validation; returns null when the export is usable. */
function validateCookieExport(arr: unknown[]): string | null {
  if (arr.length === 0)
    return 'This cookie export is empty. Open the Cookie-Editor extension on your signed-in flow.google.com tab, press Export, and paste the whole result here.'
  for (let i = 0; i < arr.length; i++) {
    const e = arr[i]
    if (!e || typeof e !== 'object')
      return `Entry #${i + 1} of the export is not a cookie object — the JSON looks altered or truncated. Re-export from Cookie-Editor and paste it unchanged.`
    const c = e as Record<string, unknown>
    if (typeof c.name !== 'string' || !c.name || typeof c.value !== 'string' || typeof c.domain !== 'string' || !c.domain)
      return `Entry #${i + 1} of the export is missing its name, value or domain. Re-export from the Cookie-Editor extension on your signed-in flow.google.com tab (do not hand-edit the JSON).`
  }
  if (!arr.some((e) => String((e as Record<string, unknown>).domain).toLowerCase().includes('google')))
    return 'No Google cookies found in this export. Make sure you exported from a tab where you are signed in to Google (flow.google.com or google.com), then paste it here.'
  return null
}

/** Cookie-Editor export entry → Playwright addCookies entry. */
function mapCookieEditorExport(arr: unknown[]): PwCookie[] {
  return arr.map((e) => {
    const c = e as Record<string, unknown>
    let domain = String(c.domain ?? '')
    if (c.hostOnly === true) domain = domain.replace(/^\./, '')
    const out: PwCookie = {
      name: String(c.name ?? ''),
      value: String(c.value ?? ''),
      domain,
      path: typeof c.path === 'string' && c.path ? c.path : '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly)
    }
    const ss = typeof c.sameSite === 'string' ? c.sameSite.toLowerCase() : ''
    if (ss === 'lax') out.sameSite = 'Lax'
    else if (ss === 'strict') out.sameSite = 'Strict'
    else if (ss === 'none') {
      // Chromium rejects SameSite=None without Secure — force it.
      out.sameSite = 'None'
      out.secure = true
    }
    // "no_preference" / "unspecified" / anything else → omit the field.
    if (typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate) && c.expirationDate > 0) {
      out.expires = c.expirationDate
    }
    return out
  })
}

/** Clear Google cookies (domain-filtered; full clear fallback for old
 *  playwright). Works on the default context OR any pool context. */
async function clearGoogleCookies(ctx: BrowserContext | null = S.context): Promise<void> {
  if (!ctx) return
  try {
    await ctx.clearCookies({ domain: 'google.com' })
  } catch {
    await ctx.clearCookies() // acceptable — this is a dedicated profile
  }
}

/**
 * Persist the LIVE profile's cookies back to session-cookies.json (throttled
 * to once per 10 minutes). Google rotates session cookies while you browse —
 * the file must track the rotation, or a future profile wipe would restore a
 * stale (rejected) set. Fully guarded: can NEVER break /api/status.
 */
async function syncSessionCookiesIfHealthy(): Promise<void> {
  try {
    if (!S.context || !S.page) return
    if (Date.now() - (S.lastSessionSync ?? 0) <= 600_000) return
    const ls = await loginState()
    if (ls !== 'ready') return
    S.lastSessionSync = Date.now()
    const raw = await withTimeout(S.context.cookies(), 12_000, 'session cookie snapshot')
    fs.mkdirSync(path.dirname(SESSION_COOKIES_PATH), { recursive: true })
    fs.writeFileSync(
      SESSION_COOKIES_PATH,
      JSON.stringify({ savedAt: Date.now(), email: S.sessionEmail ?? null, cookies: raw }, null, 2)
    )
    console.log(
      `[flow-bridge] session cookies synced back to disk (${raw.length} cookies — ${S.sessionEmail ?? 'unknown account'})`
    )
  } catch (err) {
    console.warn('[flow-bridge] session cookie sync skipped:', err instanceof Error ? err.message : String(err))
  }
}

/** POST /api/cookies — the cookie-transfer dance (see the section header). */
async function importCookies(mapped: PwCookie[]): Promise<Response> {
  try {
    await withTimeout(ensureBrowser(), 90_000, 'browser launch for the cookie import')
    if (!S.page || !S.context) return json({ ok: false, error: S.lastError || 'Browser is not running.' }, 503)

    // b. Land on Flow first so the cookie jar is in Google territory.
    await withTimeout(
      S.page.goto('https://flow.google.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 }),
      60_000,
      'opening flow.google.com for the cookie import'
    )
    // c. Drop any old/dead Google cookies from earlier attempts.
    await withTimeout(clearGoogleCookies(), 15_000, 'clearing old Google cookies')
    // d. Inject the fresh export.
    await withTimeout(S.context.addCookies(mapped), 15_000, 'injecting the cookie export')
    // e. Activate them on www.google.com and let the account chip render.
    await withTimeout(
      S.page.goto('https://www.google.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 }),
      45_000,
      'activating the cookies on google.com'
    )
    await sleep(2500)

    // f. Logged in? Look for the account email chip / Sign out / Google Account.
    const probe = await withTimeout(
      S.page.evaluate(() => {
        const text = document.body ? document.body.innerText : ''
        const m = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.exec(text)
        return {
          email: m ? m[0] : null,
          signOut: !!document.querySelector('a[href*="Sign out"]'),
          accountChip: !!document.querySelector('[aria-label*="Google Account" i]')
        }
      }),
      12_000,
      'reading the Google account state'
    )
    const email = probe && typeof probe.email === 'string' && probe.email ? probe.email : null
    if (email || probe?.signOut || probe?.accountChip) {
      // g. WIN — persist, remember the email, invalidate caches, hop into Flow.
      fs.mkdirSync(path.dirname(SESSION_COOKIES_PATH), { recursive: true })
      fs.writeFileSync(SESSION_COOKIES_PATH, JSON.stringify({ savedAt: Date.now(), email, cookies: mapped }, null, 2))
      S.sessionEmail = email
      S.sessionValid = true
      S.loginCache = { value: 'ready', at: 0 }
      S.lastError = null
      console.log('[flow-bridge] cookie transfer SUCCEEDED — logged in as', email ?? '(account chip)')
      try {
        await withTimeout(
          S.page.goto(selStr('flowProjectUrl', 'https://flow.google.com/project/ef576136-322b-4e5a-955b-1513555f672f'), {
            waitUntil: 'domcontentloaded',
            timeout: 30_000
          }),
          40_000,
          'opening the Flow project'
        )
      } catch {
        /* non-fatal — the cookies are the win, the project hop is a bonus */
      }
      return json({ ok: true, loginState: 'ready', email })
    }

    // h. REJECTED — clean the dead cookies out, keep the browser healthy.
    try {
      await withTimeout(clearGoogleCookies(), 15_000, 'clearing rejected cookies')
    } catch {
      /* best effort */
    }
    // Park back on the Flow landing page — NOT www.google.com: its SIGNED-OUT
    // homepage can still read as "ready" to loginState's content heuristic,
    // which would both misreport status and trigger a junk session sync.
    try {
      await withTimeout(
        S.page.goto(selStr('flowLandingUrl', 'https://labs.google/fx/tools/flow'), {
          waitUntil: 'domcontentloaded',
          timeout: 30_000
        }),
        40_000,
        'returning to the Flow landing page'
      )
    } catch {
      /* non-fatal */
    }
    S.sessionEmail = null
    S.sessionValid = false
    S.loginCache = { value: 'needs-login', at: 0 }
    console.warn('[flow-bridge] cookie transfer REJECTED by Google (export dead, stale or partial)')
    return json(
      {
        ok: false,
        error:
          'Google rejected this cookie export. Sign into flow.google.com in YOUR OWN browser, open the Cookie-Editor extension, press Export, and paste the FRESH result here (exports expire ~2 hours after leaving your browser).'
      },
      400
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return json({ ok: false, error: `Cookie import failed: ${msg.slice(0, 200)}` }, 500)
  }
}

// ─── generation — simulation mode ────────────────────────────────────────────
async function runSimulation(t: Task): Promise<void> {
  // ~1.2–2.7s per image, so the pipeline feels like a real queue.
  await sleep(1200 + (t.id.length * 137) % 1500)
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })
  const file = path.join(DOWNLOAD_DIR, `${t.id}.jpg`)
  const label = `SIMULATION ${t.id.slice(-4)} - placeholder, not real Flow output`
  const safe = label.replace(/[':\\%]/g, ' ')
  const font = findFont()
  const vf = font
    ? `drawtext=fontfile=${font}:text='${safe}':fontcolor=white@0.92:fontsize=36:x=(w-text_w)/2:y=(h-text_h)/2`
    : null
  const args = ['-y', '-f', 'lavfi', '-i', `color=c=0x${hashColor(t.id)}:s=1344x768:d=1`]
  if (vf) args.push('-vf', vf)
  args.push('-frames:v', '1', '-q:v', '3', file)
  await new Promise<void>((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 30_000 }, (err) => (err ? reject(err) : resolve()))
  })
  if (!fs.existsSync(file) || fs.statSync(file).size < 1000) throw new Error('ffmpeg produced no placeholder image.')
  t.file = file
  t.ext = 'jpg'
}

// ─── generation — real Flow UI automation ────────────────────────────────────
async function firstVisible(page: Page, selectors: string[], timeoutMs: number): Promise<ElementHandle | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    for (const s of selectors) {
      try {
        const el = (await page.$(s)) as ElementHandle | null
        if (el && (await el.isVisible().catch(() => false))) return el
      } catch {
        /* selector invalid for this page — try the next one */
      }
    }
    if (Date.now() > deadline) return null
    await sleep(250)
  }
}

/** Magic-byte sniff → file extension for captured image bytes. */
function sniffImageExt(b64: string): string {
  if (b64.startsWith('/9j/')) return 'jpg'
  if (b64.startsWith('iVBOR')) return 'png'
  if (b64.startsWith('R0lGOD')) return 'gif'
  if (b64.startsWith('UklGR')) return 'webp'
  return 'png'
}

/** Snapshot every loaded, real <img> src on the page (tile detection). */
async function snapshotImageSrcs(page: Page): Promise<Set<string>> {
  try {
    const srcs = (await page.evaluate(() =>
      Array.from(document.images)
        .filter((i) => i.complete && i.naturalWidth > 4)
        .map((i) => i.currentSrc || i.src)
        .filter(Boolean)
    )) as string[]
    return new Set<string>(srcs)
  } catch {
    return new Set<string>()
  }
}

interface CapturedImage {
  b64: string
  ext: string
}

/**
 * STILL-IMAGE mode switch (Task 33): Flow's output pill defaults to VIDEO
 * ("Video · 360p · 8s") — minutes per asset and the wrong type for a video
 * slideshow. Clicks the pill and picks the Image option. Best-effort and
 * non-fatal: every failure is logged and the run continues (worst case Flow
 * produces video tiles whose poster frames still get captured).
 */
async function ensureImageMode(page: Page): Promise<boolean> {
  try {
    const pill = await page.evaluate(() => {
      const match = (label: string): boolean =>
        /^(image|photo|still)s?\b/i.test(label) || /^(video|veo)\b/i.test(label)
      const walk = (el: Element): string | null => {
        const own = el.children.length === 0 ? (el.textContent ?? '').trim() : ''
        const label = (el.getAttribute('aria-label') ?? own).trim()
        if (label && match(label)) return label
        for (const c of Array.from(el.children)) {
          const hit = walk(c)
          if (hit) return hit
        }
        return null
      }
      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"], [class*="mode" i]')
      )
      for (const b of candidates) {
        const r = b.getBoundingClientRect()
        if (r.width < 2 || r.height < 2) continue
        if (r.y < window.innerHeight * 0.5) continue // the bottom input bar
        const hit = walk(b)
        if (hit) return hit
      }
      return null
    })
    if (!pill) {
      console.warn('[flow-bridge] image-mode: output pill not found — continuing as-is')
      return false
    }
    if (/^(image|photo|still)/i.test(pill)) return true // already still-image
    // Open the mode menu by clicking the pill.
    const opened = await page.evaluate(() => {
      const match = (label: string): boolean => /^(video|veo)\b/i.test(label)
      const walk = (el: Element): HTMLElement | null => {
        const own = el.children.length === 0 ? (el.textContent ?? '').trim() : ''
        const label = (el.getAttribute('aria-label') ?? own).trim()
        if (label && match(label)) return el as HTMLElement
        for (const c of Array.from(el.children)) {
          const hit = walk(c)
          if (hit) return hit
        }
        return null
      }
      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"], [class*="mode" i]')
      )
      for (const b of candidates) {
        const r = b.getBoundingClientRect()
        if (r.width < 2 || r.height < 2) continue
        if (r.y < window.innerHeight * 0.5) continue
        const hit = walk(b)
        if (hit) {
          const clickable = (hit.closest('button, [role="button"]') as HTMLElement | null) ?? hit
          clickable.click()
          return clickable
        }
      }
      return null
    })
    if (!opened) return false
    await sleep(700)
    // Pick the "Image" option from the opened menu/listbox.
    const picked = await page.evaluate(() => {
      const opts = Array.from(
        document.querySelectorAll(
          '[role="menuitem"], [role="option"], [role="menuitemradio"], [role="menuitemcheckbox"], button, [role="button"]'
        )
      )
      for (const o of opts) {
        const r = o.getBoundingClientRect()
        if (r.width < 2 || r.height < 2) continue
        const label = ((o.getAttribute('aria-label') ?? '') + ' ' + (o.textContent ?? ''))
          .trim()
          .toLowerCase()
        if (/^(an? )?(image|photo|still)s?\b/.test(label) && label.length < 60) {
          ;(o as HTMLElement).click()
          return label
        }
      }
      return null
    })
    await sleep(700)
    if (!picked) {
      console.warn('[flow-bridge] image-mode: menu opened but no Image option matched')
      await page.keyboard.press('Escape').catch(() => undefined)
      return false
    }
    console.log(`[flow-bridge] image-mode: switched to "${picked}"`)
    return true
  } catch (err) {
    console.warn(
      '[flow-bridge] image-mode best-effort failed:',
      err instanceof Error ? err.message : String(err)
    )
    return false
  }
}

/**
 * Wait for a NEW loaded tile image (src not in the before-set), then fetch
 * its bytes IN-PAGE (blob:/https: are same-origin inside the page) — no
 * download button, no hover games. Returns null on timeout.
 */
async function waitForNewImage(
  before: Set<string>,
  timeoutMs: number
): Promise<CapturedImage | null> {
  const rejected = new Set<string>()
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const srcs = (await S.page!.evaluate(() =>
        Array.from(document.images)
          .filter((i) => i.complete && i.naturalWidth > 200 && (i.currentSrc || i.src))
          .map((i) => i.currentSrc || i.src)
      )) as string[]
      const fresh = srcs.find((s) => !before.has(s) && !rejected.has(s))
      if (fresh) {
        const b64 = await S.page!.evaluate(async (url: string) => {
          try {
            const res = await fetch(url, { credentials: 'include' })
            if (!res.ok) return null
            const blob = await res.blob()
            return await new Promise<string | null>((resolve) => {
              const fr = new FileReader()
              fr.onload = () => {
                const s = String(fr.result)
                const i = s.indexOf(',')
                resolve(i >= 0 ? s.slice(i + 1) : null)
              }
              fr.onerror = () => resolve(null)
              fr.readAsDataURL(blob)
            })
          } catch {
            return null
          }
        }, fresh)
        if (b64 && b64.length > 3000) {
          return { b64, ext: sniffImageExt(b64) }
        }
        rejected.add(fresh) // spinner/placeholder or failed fetch — keep waiting
      }
    } catch {
      /* transient — keep polling */
    }
    if (Date.now() > deadline) return null
    await sleep(900)
  }
}

async function runReal(t: Task): Promise<void> {
  await ensureBrowser()
  if (!S.page) throw new Error(S.lastError || 'Browser is not running.')

  const ls = await loginState()
  if (ls === 'needs-login') {
    throw new Error(
      'Google login required — press "Sign in with Google" in the app (email, phone-tap, or QR code), then retry. The bridge browser is hardened to pass Google\u2019s security check; if your network still blocks it, run the bridge on your own machine.'
    )
  }

  // Be in the PROJECT workspace (prompt box + media grid + mode pill). The
  // public marketing pages have none of these — hop to the project URL from
  // selectors.json; a bounce to /about means the session died → honest
  // login-required error (the app's fallback engine takes over from there).
  let url = S.page?.url() ?? ''
  if (!url.includes('flow.google.com/project')) {
    const projectUrl = selStr('flowProjectUrl', '')
    if (projectUrl) {
      try {
        await withTimeout(
          S.page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
          35_000,
          'opening the Flow project'
        )
      } catch {
        /* fall back to the app root below */
      }
    }
    url = S.page?.url() ?? ''
    if (/flow\.google\.com\/about/.test(url)) {
      // Signed-out sessions bounce to the public marketing page.
      throw new Error(
        'Google login required — the Flow session ended. Reconnect Google Flow from the app (one-time, ~2 minutes), or this run can finish with real photos instead.'
      )
    }
    if (!url.includes('flow.google.com')) {
      try {
        await S.page.goto(selStr('flowAppUrl', 'https://flow.google.com/'), { waitUntil: 'domcontentloaded', timeout: 30_000 })
      } catch {
        /* stay where we are — the selectors below may still find a prompt box */
      }
    }
  }

  // STILL-IMAGE output (Task 33): Flow defaults to VIDEO output (minutes per
  // asset, wrong type for a slideshow). Best-effort, non-fatal switch.
  await ensureImageMode(S.page!)

  // Snapshot the currently loaded tile images — the NEW generation is the
  // <img> that appears after submit and was not in this set.
  const before = await snapshotImageSrcs(S.page!)

  // Optional mode pre-toggle (e.g. "ingredients / image mode") — best effort.
  for (const s of selList('ingredientToggleSelectors')) {
    try {
      const el = (await S.page.$(s)) as ElementHandle | null
      if (el && (await el.isVisible().catch(() => false))) {
        await el.click({ timeout: 3000 })
        break
      }
    } catch {
      /* best effort only */
    }
  }

  const box = await firstVisible(S.page!, selList('promptBoxSelectors'), 8000)
  if (!box) {
    throw new Error(
      "Flow's prompt box was not found — Flow's UI may have changed. Edit promptBoxSelectors in mini-services/flow-bridge/selectors.json, or drive Flow manually from the live view (downloads are still captured while a task waits)."
    )
  }

  await box.click({ timeout: 5000 })
  try {
    await box.fill('', { timeout: 3000 })
  } catch {
    /* contenteditable quirk — keyboard fallback below clears it */
  }
  try {
    await box.fill(t.prompt, { timeout: 5000 })
  } catch {
    await S.page.keyboard.press('Control+A')
    await S.page.keyboard.press('Delete')
    await S.page.keyboard.type(t.prompt, { delay: 6 })
  }

  await sleep(selNum('settleMs', 900))
  await S.page.keyboard.press('Enter')

  // Also try an explicit submit button (Enter is usually enough, but be safe).
  const btn = await firstVisible(S.page!, selList('submitButtonSelectors'), 2500)
  if (btn) {
    try {
      await btn.click({ timeout: 3000 })
    } catch {
      /* Enter already submitted — ignore */
    }
  }

  // ── CAPTURE (Task 33): the generated tile's <img> is fetched IN-PAGE
  // (blob:/https: are same-origin there) and written straight to disk — no
  // download button needed. The browser-download event stays as a fallback
  // (manual clicks in the live view also land there while a task waits).
  const shot = await waitForNewImage(before, selNum('generateTimeoutMs', 150_000))
  if (shot) {
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })
    const file = path.join(DOWNLOAD_DIR, `${t.id}.${shot.ext}`)
    fs.writeFileSync(file, Buffer.from(shot.b64, 'base64'))
    if (fs.statSync(file).size >= 2000) {
      t.file = file
      t.ext = shot.ext
      console.log(
        `[flow-bridge] image ${t.id} captured in-page (${Math.round(shot.b64.length / 1024)} KB b64)`
      )
      return
    }
    console.warn(`[flow-bridge] image ${t.id} in-page capture too small — trying the download fallback`)
  }
  const file = await waitForDownload(t.id, 25_000)
  if (!fs.existsSync(file) || fs.statSync(file).size < 1000) {
    throw new Error(
      'The generated image could not be captured — Flow may still be busy or its UI changed. Check the live view; downloads are still captured while a task waits.'
    )
  }
  t.file = file
  t.ext = path.extname(file).slice(1).toLowerCase() || 'png'
}

// ─── RAPID-FIRE BATCH ENGINE (Task 34) ────────────────────────────────────────
//
// Mirrors the manual "Flow agent" workflow: submit EVERY prompt back-to-back
// (Flow's own queue parallelizes generation), then harvest tiles from the
// media grid as they land. Total time ≈ submission time (~1-2s per prompt) +
// the LAST image's generation time — instead of N × full generation.

/** In-page byte fetch of an <img> src → base64 (same-origin blob/https). */
async function fetchImageB64(page: Page | null, url: string): Promise<string | null> {
  if (!page) return null
  try {
    const b64 = (await page.evaluate(async (u: string) => {
      try {
        const res = await fetch(u, { credentials: 'include' })
        if (!res.ok) return null
        const blob = await res.blob()
        return await new Promise<string | null>((resolve) => {
          const fr = new FileReader()
          fr.onload = () => {
            const s = String(fr.result)
            const i = s.indexOf(',')
            resolve(i >= 0 ? s.slice(i + 1) : null)
          }
          fr.onerror = () => resolve(null)
          fr.readAsDataURL(blob)
        })
      } catch {
        return null
      }
    }, url)) as string | null
    return b64 && b64.length > 3000 ? b64 : null
  } catch {
    return null
  }
}

/** One rapid-fire submission: focus box → type → Enter (NO wait for the image). */
async function submitPromptOnce(page: Page | null, prompt: string): Promise<boolean> {
  if (!page) return false
  const box = await firstVisible(page, selList('promptBoxSelectors'), 6000)
  if (!box) return false
  try {
    await box.click({ timeout: 5000 })
  } catch {
    /* box may re-render — keyboard path below still works */
  }
  try {
    await box.fill('', { timeout: 3000 })
  } catch {
    /* contenteditable quirk — keyboard fallback clears it */
  }
  try {
    await box.fill(prompt, { timeout: 5000 })
  } catch {
    try {
      await page.keyboard.press('Control+A')
      await page.keyboard.press('Delete')
      await page.keyboard.type(prompt, { delay: 4 })
    } catch {
      return false
    }
  }
  await sleep(selNum('batchSettleMs', 350))
  try {
    await page.keyboard.press('Enter')
  } catch {
    return false
  }
  // Explicit submit button (Enter is usually enough; be safe, never blocking).
  const btn = await firstVisible(page, selList('submitButtonSelectors'), 1500)
  if (btn) {
    try {
      await btn.click({ timeout: 2500 })
    } catch {
      /* Enter already submitted */
    }
  }
  return true
}

/** Harvest pass: every NEW real tile on the page is fetched in-page and
 *  assigned FIFO to the oldest submitted-but-imageless task. */
async function collectPass(page: Page | null, job: BatchJob): Promise<void> {
  if (!page) return
  let srcs: string[] = []
  try {
    srcs = (await page.evaluate(() =>
      Array.from(document.images)
        .filter((i) => i.complete && i.naturalWidth > 200 && (i.currentSrc || i.src))
        .map((i) => i.currentSrc || i.src)
    )) as string[]
  } catch {
    return // transient evaluate failure — next poll retries
  }
  for (const src of srcs) {
    if (job.seen.has(src)) continue
    job.seen.add(src)
    const b64 = await fetchImageB64(page, src)
    if (!b64) continue // spinner/placeholder or failed fetch — discard (never retried)
    // FIFO: first task in submission order still waiting for its image.
    const target = job.ids
      .map((id) => S.tasks.get(id))
      .find((t) => t && t.status === 'running')
    if (!target) return // all submitted tasks already have images — extra tiles ignored
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })
    const ext = sniffImageExt(b64)
    const file = path.join(DOWNLOAD_DIR, `${target.id}.${ext}`)
    fs.writeFileSync(file, Buffer.from(b64, 'base64'))
    if (fs.statSync(file).size >= 2000) {
      target.file = file
      target.ext = ext
      target.status = 'done'
      target.doneAt = Date.now()
      // V2 write-through mirror: the queue DB is the durable source of truth
      if (job.jobId) {
        q.itemDone(target.id, file, ext)
        q.touchJobProgress(job.jobId)
      }
      const done = job.ids.filter((i) => S.tasks.get(i)?.status === 'done').length
      console.log(
        `[flow-bridge] batch: image ${target.id} captured (${done}/${job.ids.length})`
      )
    }
    // undersized write → leave the task 'running'; the next fresh tile claims it
  }
}

/** The batch engine — owns the Flow tab until every item lands or times out. */
async function runBatch(): Promise<void> {
  const job = S.batch
  if (!job) return
  // V2 (Task 35): this batch executes a persistent queue job — every state
  // change mirrors into SQLite so progress survives restarts, /api/v2/job/*
  // reads are cheap, and the stall watchdog can see live progress.
  const jobId = job.jobId

  // ── SIMULATION: fast placeholder frames, no browser needed ──
  if (S.mode === 'simulation') {
    // The page is never used in sim mode — park it so a spinning marketing
    // page cannot starve the ffmpeg workers (live-observed 20× slowdown).
    if (S.page) {
      try {
        await withTimeout(
          S.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10_000 }),
          12_000,
          'sim-mode CPU park'
        )
      } catch {
        /* best effort */
      }
    }
    job.phase = 'submitting'
    if (jobId) q.setJobPhase(jobId, 'submitting')
    for (const id of job.ids) {
      if (job.stopped) break
      const t = S.tasks.get(id)
      if (!t || t.status === 'done' || t.status === 'error') continue
      t.status = 'running'
      if (jobId) q.itemSubmitted(id)
      try {
        await runSimulation(t)
        t.status = 'done'
        if (jobId) q.itemDone(id, t.file ?? '', t.ext ?? 'jpg')
      } catch (err) {
        t.status = 'error'
        t.error = err instanceof Error ? err.message : String(err)
        if (jobId) q.itemError(id, t.error)
      }
      await sleep(250)
    }
    job.phase = 'done'
    if (jobId) q.finishJob(jobId, 'done')
    S.batch = null
    return
  }

  // ── REAL: browser + login + project workspace + image mode, ONCE ──
  job.phase = 'starting'
  try {
    await ensureBrowser()
    if (!S.page) throw new Error(S.lastError || 'Browser is not running.')
    const ls = await loginState()
    if (ls === 'needs-login') {
      throw new Error(
        'Google login required — press "Sign in with Google" in the app, then retry. This run can also finish with real photos instead.'
      )
    }
    // Be inside the PROJECT workspace (same logic as runReal).
    let url = S.page.url() ?? ''
    if (!url.includes('flow.google.com/project')) {
      const projectUrl = selStr('flowProjectUrl', '')
      if (projectUrl) {
        try {
          await withTimeout(
            S.page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
            35_000,
            'opening the Flow project'
          )
        } catch {
          /* fall back to the app root below */
        }
      }
      url = S.page.url() ?? ''
      if (/flow\.google\.com\/about/.test(url)) {
        throw new Error(
          'Google login required — the Flow session ended. Reconnect Google Flow from the app (one-time, ~2 minutes).'
        )
      }
      if (!url.includes('flow.google.com')) {
        try {
          await S.page.goto(selStr('flowAppUrl', 'https://flow.google.com/'), {
            waitUntil: 'domcontentloaded',
            timeout: 30_000
          })
        } catch {
          /* stay — the prompt-box selectors may still find a box */
        }
      }
    }
    await ensureImageMode(S.page!)
    job.seen = await snapshotImageSrcs(S.page!)
    job.deadline = Math.max(job.deadline, Date.now() + 60_000)
    console.log(`[flow-bridge] batch START — ${job.ids.length} prompts, rapid-fire mode`)

    // ── main loop: submit what's queued, collect what landed ──
    job.phase = 'submitting'
    let consecutiveBoxFails = 0
    for (;;) {
      if (job.stopped) break

      // 0) v2 queue appends: items that joined this job since the last pass
      //    merge into the live batch (chunked submissions / multi-run merges).
      if (jobId) {
        const fresh = q
          .pendingItems(jobId)
          .map((r) => r.task_id)
          .filter((tid) => !job.ids.includes(tid))
        if (fresh.length > 0) {
          for (const tid of fresh) {
            const row = q.itemRow(tid)
            if (row && !S.tasks.get(tid)) {
              S.tasks.set(tid, {
                id: tid,
                prompt: row.prompt,
                status: 'queued',
                mode: S.mode,
                createdAt: row.created_at
              })
            }
            job.ids.push(tid)
          }
          job.terminalPolls = 0
          console.log(`[flow-bridge] batch APPEND (v2 queue) — +${fresh.length} → ${job.ids.length} total`)
        }
      }

      // 1) submit every not-yet-submitted item (late appends included)
      while (job.submitIdx < job.ids.length) {
        if (job.stopped) break
        const id = job.ids[job.submitIdx]
        const t = S.tasks.get(id)
        if (!t || t.status === 'done' || t.status === 'error') {
          job.submitIdx++
          continue
        }
        if (t.status === 'queued') {
          let submitted = false
          const retries = Math.max(1, selNum('batchSubmitRetries', 3))
          for (let r = 0; r < retries && !submitted && !job.stopped; r++) {
            submitted = await submitPromptOnce(S.page, t.prompt)
            if (!submitted) await sleep(1500)
          }
          if (submitted) {
            t.status = 'running'
            if (jobId) q.itemSubmitted(id)
            consecutiveBoxFails = 0
            // each submission gets its own landing window
            job.deadline = Math.max(job.deadline, Date.now() + selNum('batchItemCollectMs', 150_000))
            if (jobId) q.extendDeadline(jobId, job.deadline)
            console.log(
              `[flow-bridge] batch: submitted ${id} (${job.submitIdx + 1}/${job.ids.length}) — "${t.prompt.slice(0, 60)}…"`
            )
          } else {
            t.status = 'error'
            t.error =
              "Flow's prompt box was not found — Flow's UI may have changed (or the session ended). Edit promptBoxSelectors in mini-services/flow-bridge/selectors.json."
            if (jobId) q.itemError(id, t.error)
            consecutiveBoxFails++
          }
        }
        job.submitIdx++
        await sleep(selNum('batchSettleMs', 350))
        // 3 misses in a row smells like a dead session — check login honestly
        if (consecutiveBoxFails >= 3) {
          const ls2 = await loginState()
          if (ls2 !== 'ready') {
            throw new Error(
              'Google login required — the Flow session ended mid-batch. Reconnect Google Flow from the app (one-time, ~2 minutes).'
            )
          }
          consecutiveBoxFails = 0 // session fine — keep trying the remaining items
        }
      }

      // 2) harvest freshly-landed tiles
      await collectPass(S.page, job)

      // 3) terminal check (with a short grace so late appends still join)
      const pending = job.ids.filter((id) => {
        const t = S.tasks.get(id)
        return t && t.status !== 'done' && t.status !== 'error'
      })
      if (pending.length === 0) {
        job.terminalPolls++
        if (job.terminalPolls >= Math.max(2, selNum('batchGracePolls', 5))) break
      } else {
        job.terminalPolls = 0
      }

      // 4) phase + deadlines — the hard cap SCALES with the batch size (a
      // 250-image run at Flow's natural pace needs an hour, not 15 minutes).
      job.phase = job.submitIdx >= job.ids.length ? 'collecting' : 'submitting'
      if (jobId) q.setJobPhase(jobId, job.phase)
      const hardCap = Math.max(
        selNum('batchMaxMs', 900_000),
        120_000 + job.ids.length * 15_000
      )
      if (Date.now() > Math.min(job.deadline, job.startedAt + hardCap)) {
        for (const id of pending) {
          const t = S.tasks.get(id)
          if (t) {
            t.status = 'error'
            t.error = 'Timed out waiting for this image to land in Flow (batch deadline).'
            if (jobId) q.itemError(id, t.error)
          }
        }
        console.warn(
          `[flow-bridge] batch deadline hit — ${pending.length} images never landed`
        )
        break
      }
      await sleep(selNum('batchPollMs', 700))
    }
    job.phase = 'done'
    if (jobId) q.finishJob(jobId, 'done')
    const done = job.ids.filter((id) => S.tasks.get(id)?.status === 'done').length
    console.log(`[flow-bridge] batch DONE — ${done}/${job.ids.length} images in ${Math.round((Date.now() - job.startedAt) / 1000)}s`)
  } catch (err) {
    job.phase = 'error'
    job.error = err instanceof Error ? err.message : String(err)
    // remaining non-terminal tasks fail with the batch's honest reason
    for (const id of job.ids) {
      const t = S.tasks.get(id)
      if (t && t.status !== 'done' && t.status !== 'error') {
        t.status = 'error'
        t.error = job.error
        if (jobId) q.itemError(id, t.error)
      }
    }
    if (jobId) q.setJobPhase(jobId, 'error', job.error)
    S.lastError = job.error
    console.warn(`[flow-bridge] batch FAILED: ${job.error.slice(0, 200)}`)
  } finally {
    S.batch = null // the next batch may start immediately
  }
}

// ─── V2 SCHEDULER · WATCHDOG · MULTI-TENANT POOL (Task 35 — 10k users) ───────
//
// The scale half wrapped around the rapid-fire engine:
//   • SCHEDULER (400ms tick): claims the next queued job with PER-USER
//     fairness (one active job per user — a 250-image run only occupies ITS
//     owner's executor; everyone else flows in parallel).
//   • WATCHDOG: a job with ZERO progress (no submissions, no images) for
//     jobStallMs fails its pending items HONESTLY → the app's autoFallback
//     finishes the video with real photos. Closes the live-observed "0/22 for
//     minutes while the bridge is up" gap: the engine used to grind silently.
//   • POOL: non-default users each get their OWN Chromium context (their own
//     Google Flow account via sessions/{userId}.json) — LRU-evicted when
//     idle, capped by selectors.json maxPoolContexts. Horizontal scale = one
//     context per connected account; raise the cap as RAM allows.
//
// The default user keeps the battle-tested persistent-profile engine (live
// view, sign-in healing, cookie dance) — zero behavior change for them.

function startScheduler(): void {
  if (S.schedulerOn) return
  S.schedulerOn = true
  setInterval(() => {
    try {
      ;(S.schedulerTick ?? schedulerTick)()
    } catch (err) {
      console.warn('[flow-bridge] scheduler tick failed:', err instanceof Error ? err.message : String(err))
    }
  }, 400)
  console.log('[flow-bridge] v2 scheduler online — 400ms fairness tick, watchdog armed')
}

function schedulerTick(): void {
  // 1) STALL WATCHDOG (default-engine jobs — pool jobs watch in-loop)
  const live = S.batch
  if (live?.jobId) {
    const row = q.jobRow(live.jobId)
    if (row && (row.phase === 'submitting' || row.phase === 'collecting')) {
      const stallMs = Math.max(60_000, selNum('jobStallMs', 150_000))
      const lastProgress = Math.max(row.last_progress_at ?? 0, live.startedAt)
      if (Date.now() - lastProgress > stallMs) {
        const msg =
          'Google Flow generation stalled — the session likely ended or the account hit its quota. Reconnect Google Flow; this run can still finish with real photos.'
        const pending = q.pendingItems(live.jobId)
        for (const it of pending) {
          const t = S.tasks.get(it.task_id)
          if (t && t.status !== 'done' && t.status !== 'error') {
            t.status = 'error'
            t.error = msg
          }
          q.itemError(it.task_id, msg)
        }
        q.setJobPhase(live.jobId, 'stalled', msg)
        live.stopped = true // the engine loop exits gracefully
        S.lastError = msg
        console.warn(
          `[flow-bridge] WATCHDOG: job ${live.jobId.slice(0, 12)} stalled — ${pending.length} pending items failed honestly (app autoFallback takes over)`
        )
      }
    }
  }

  // 2) POOL LRU — idle per-user contexts free their RAM
  const idleMs = Math.max(60_000, selNum('poolIdleCloseMs', 600_000))
  for (const [uid, ctx] of S.pool ?? new Map<string, PoolCtx>()) {
    if (Date.now() - ctx.lastUsed > idleMs && !q.executingJobFor(uid)) {
      console.log(`[flow-bridge] pool LRU: closing the idle context for user "${uid}"`)
      S.pool?.delete(uid)
      void ctx.context.close().catch(() => {})
    }
  }

  // 3) CLAIM — the fairness gate (one executor per user)
  const active = S.activeJobUsers ?? new Set<string>()
  const claim = q.claimNextJob(active)
  if (!claim) return
  active.add(claim.user_id)
  if (claim.user_id === 'default') {
    void runDefaultJob(claim).catch((err) => console.warn('[flow-bridge] default job crashed:', err))
  } else {
    void runPoolJob(claim)
      .catch((err) => console.warn('[flow-bridge] pool job crashed:', err))
      .finally(() => active.delete(claim.user_id))
  }
}

/** Execute a queued job on the DEFAULT engine (persistent profile + live view). */
async function runDefaultJob(row: q.QueueJobRow): Promise<void> {
  const active = S.activeJobUsers ?? new Set<string>()
  // busy engine → hand the job back to the queue (the claim gate normally
  // prevents this; the guard survives hot-reload edge cases)
  if (S.batch && ['starting', 'submitting', 'collecting'].includes(S.batch.phase)) {
    q.setJobPhase(row.job_id, 'queued')
    return
  }
  active.add('default')
  try {
    const items = q.pendingItems(row.job_id)
    if (items.length === 0) {
      q.finishJob(row.job_id, 'done')
      return
    }
    // mirror the job's items into the live engine registry
    for (const it of items) {
      const known = S.tasks.get(it.task_id)
      if (known && (known.status === 'done' || known.status === 'running')) continue
      S.tasks.set(it.task_id, {
        id: it.task_id,
        prompt: it.prompt,
        status: 'queued',
        mode: S.mode,
        createdAt: it.created_at
      })
    }
    S.batch = {
      jobId: row.job_id,
      ids: items.map((i) => i.task_id),
      submitIdx: 0,
      phase: 'starting',
      startedAt: Date.now(),
      deadline: Math.max(row.deadline_at, Date.now() + 90_000),
      seen: new Set<string>(),
      terminalPolls: 0,
      stopped: false
    }
    q.setJobPhase(row.job_id, 'starting')
    await runBatch()
  } finally {
    active.delete('default')
  }
}

/** Shared enqueue: SQLite job + (default user) the live-engine mirror.
 *  NEVER blocks on the browser — O(1) writes, the scheduler does the rest. */
function enqueueForUser(userId: string, clean: Array<{ id: string; prompt: string }>): q.EnqueueResult {
  const r = q.enqueueBatch(userId, clean, 0)
  if (userId === 'default') {
    // mirror into S.tasks so the engine can walk the items
    for (const it of clean) {
      const known = S.tasks.get(it.id)
      if (known && (known.status === 'done' || known.status === 'queued' || known.status === 'running')) continue
      S.tasks.set(it.id, {
        id: it.id,
        prompt: it.prompt,
        status: 'queued',
        mode: S.mode,
        createdAt: Date.now()
      })
    }
    const liveBatch = S.batch && ['starting', 'submitting', 'collecting'].includes(S.batch.phase) ? S.batch : null
    const liveRow = liveBatch?.jobId ? q.jobRow(liveBatch.jobId) : null
    const mergeable = !!(liveBatch && (!liveRow || !['done', 'error', 'stalled', 'canceled'].includes(liveRow.phase)))
    if (mergeable && liveBatch) {
      for (const it of clean) {
        const t = S.tasks.get(it.id)
        if (t && (t.status === 'queued' || t.status === 'running') && !liveBatch.ids.includes(it.id)) {
          liveBatch.ids.push(it.id)
        }
      }
      liveBatch.deadline = Math.max(
        liveBatch.deadline,
        Math.min(Date.now() + 90_000 + 60_000 * clean.length, liveBatch.startedAt + selNum('batchMaxMs', 900_000))
      )
      liveBatch.terminalPolls = 0
      console.log(`[flow-bridge] batch MERGE — +${clean.length} items → ${liveBatch.ids.length} total`)
    } else if (!liveBatch) {
      const row = q.jobRow(r.jobId)
      if (row) void runDefaultJob(row).catch(() => {})
    } else {
      // the engine is winding down (watchdog/terminal) — the job stays queued
      // and the scheduler dispatches it the moment the engine frees
      console.log(`[flow-bridge] engine winding down — job ${r.jobId.slice(0, 12)} waits for the scheduler`)
    }
  }
  return r
}

/** Task-shaped view of a queue row (post-restart lookups). */
function qTaskFallback(id: string): Task | null {
  const row = q.itemRow(id)
  if (!row) return null
  return {
    id: row.task_id,
    prompt: row.prompt,
    status: row.status as Task['status'],
    error: row.error ?? undefined,
    file: row.file ?? undefined,
    ext: row.ext ?? undefined,
    mode: 'real',
    createdAt: row.created_at,
    doneAt: row.done_at ?? undefined
  }
}

const POOL_GOOGLE_SESSION_NAMES = new Set([
  'SID',
  '__Secure-1SID',
  'HSID',
  'SSID',
  'SAPISID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  'SIDCC',
  '__Secure-1SIDCC',
  '__Secure-3SIDCC'
])

/** Launch (or reuse) the per-user pool context. */
async function ensurePoolPage(userId: string, forceCookies?: PwCookie[]): Promise<PoolCtx> {
  const existing = S.pool?.get(userId)
  if (existing) return existing
  const cap = Math.max(0, selNum('maxPoolContexts', 2))
  if (cap === 0) {
    throw new Error('The multi-account pool is disabled on this bridge (maxPoolContexts = 0) — only the default Flow account runs jobs.')
  }
  while ((S.pool?.size ?? 0) >= cap) {
    let oldest: PoolCtx | null = null
    for (const c of S.pool?.values() ?? []) if (!oldest || c.lastUsed < oldest.lastUsed) oldest = c
    if (!oldest) break
    S.pool?.delete(oldest.userId)
    await oldest.context.close().catch(() => {})
  }
  const exe = findChromium()
  if (!exe) throw new Error('No Chromium binary found for pool contexts.')
  const dir = path.join(ROOT, 'pool-profiles', `u-${userId}`)
  fs.mkdirSync(dir, { recursive: true })
  console.log(`[flow-bridge] pool: launching the context for user "${userId}"`)
  const context = await chromium.launchPersistentContext(dir, {
    headless: true,
    executablePath: exe,
    viewport: VIEWPORT,
    acceptDownloads: false,
    userAgent: selStr('userAgentOverride', hardenUserAgent(exe)),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-blink-features=AutomationControlled']
  })
  try {
    await context.addInitScript(() => {
      try {
        Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true })
      } catch {
        /* non-fatal */
      }
    })
  } catch {
    /* non-fatal */
  }
  const page = context.pages()[0] ?? (await context.newPage())
  context.on('close', () => {
    S.pool?.delete(userId)
  })
  // session restore — same stale-inject guard as the default profile
  try {
    const inject = forceCookies ?? (q.loadUserSession(userId)?.cookies as PwCookie[] | undefined)
    if (inject && inject.length > 0) {
      const hasFresher = forceCookies
        ? false
        : (await context.cookies()).some(
            (c) => typeof c.domain === 'string' && c.domain.includes('google') && POOL_GOOGLE_SESSION_NAMES.has(c.name)
          )
      if (hasFresher) {
        console.log(`[flow-bridge] pool: profile for "${userId}" already holds a session — skipped the stale re-inject`)
      } else {
        await clearGoogleCookies(context)
        await context.addCookies(inject)
        console.log(`[flow-bridge] pool: injected the saved session for user "${userId}" (${inject.length} cookies)`)
      }
    }
  } catch (err) {
    console.warn(`[flow-bridge] pool: cookie restore for "${userId}" skipped:`, err instanceof Error ? err.message : String(err))
  }
  const entry: PoolCtx = { userId, context, page, lastUsed: Date.now() }
  S.pool?.set(userId, entry)
  return entry
}

/** Execute a job on the user's OWN pool context (their own Flow account). */
async function runPoolJob(row: q.QueueJobRow): Promise<void> {
  q.setJobPhase(row.job_id, 'starting')
  // SIMULATION: fast placeholders, no browser (mirrors the default engine's
  // sim path — verifies the whole v2 queue without touching Google).
  if (S.mode === 'simulation') {
    q.setJobPhase(row.job_id, 'submitting')
    for (;;) {
      const items = q.pendingItems(row.job_id)
      if (items.length === 0) break
      const it = items[0]
      const t: Task = S.tasks.get(it.task_id) ?? {
        id: it.task_id,
        prompt: it.prompt,
        status: 'queued',
        mode: 'simulation',
        createdAt: it.created_at
      }
      t.status = 'running'
      S.tasks.set(it.task_id, t)
      q.itemSubmitted(it.task_id)
      try {
        await runSimulation(t)
        t.status = 'done'
        q.itemDone(it.task_id, t.file ?? '', t.ext ?? 'jpg')
      } catch (err) {
        t.status = 'error'
        t.error = err instanceof Error ? err.message : String(err)
        q.itemError(it.task_id, t.error)
      }
      await sleep(250)
    }
    q.finishJob(row.job_id, 'done')
    return
  }
  const job: BatchJob = {
    jobId: row.job_id,
    ids: [],
    submitIdx: 0,
    phase: 'starting',
    startedAt: Date.now(),
    deadline: Math.max(row.deadline_at, Date.now() + 90_000),
    seen: new Set<string>(),
    terminalPolls: 0,
    stopped: false
  }
  try {
    const ctx = await ensurePoolPage(row.user_id)
    ctx.lastUsed = Date.now()
    const sess = q.loadUserSession(row.user_id)
    const projectUrl = sess?.projectUrl ?? selStr('flowProjectUrl', '')
    let url = ctx.page.url() ?? ''
    if (!url.includes('flow.google.com/project')) {
      if (!projectUrl) {
        throw new Error(`No Flow project URL saved for user "${row.user_id}" — re-import their cookies with projectUrl.`)
      }
      await withTimeout(
        ctx.page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
        35_000,
        `opening user ${row.user_id}'s Flow project`
      )
      url = ctx.page.url() ?? ''
    }
    if (/flow\.google\.com\/about/.test(url) || url.includes('accounts.google.com')) {
      throw new Error(`The Flow session for user "${row.user_id}" is signed out — re-import their Cookie-Editor export.`)
    }
    await ensureImageMode(ctx.page)
    job.seen = await snapshotImageSrcs(ctx.page)
    console.log(`[flow-bridge] pool job ${row.job_id.slice(0, 12)} START (user ${row.user_id}) — rapid-fire mode`)
    job.phase = 'submitting'
    q.setJobPhase(row.job_id, 'submitting')

    let consecutiveBoxFails = 0
    for (;;) {
      if (job.stopped) break
      // v2 appends join live
      for (const pr of q.pendingItems(row.job_id)) {
        if (!job.ids.includes(pr.task_id)) {
          if (!S.tasks.get(pr.task_id)) {
            S.tasks.set(pr.task_id, {
              id: pr.task_id,
              prompt: pr.prompt,
              status: 'queued',
              mode: 'real',
              createdAt: pr.created_at
            })
          }
          job.ids.push(pr.task_id)
          job.terminalPolls = 0
        }
      }
      // submit
      while (job.submitIdx < job.ids.length) {
        if (job.stopped) break
        const id = job.ids[job.submitIdx]
        const t = S.tasks.get(id)
        if (!t || t.status === 'done' || t.status === 'error') {
          job.submitIdx++
          continue
        }
        if (t.status === 'queued') {
          let submitted = false
          const retries = Math.max(1, selNum('batchSubmitRetries', 3))
          for (let r = 0; r < retries && !submitted && !job.stopped; r++) {
            submitted = await submitPromptOnce(ctx.page, t.prompt)
            if (!submitted) await sleep(1500)
          }
          if (submitted) {
            t.status = 'running'
            q.itemSubmitted(id)
            consecutiveBoxFails = 0
            job.deadline = Math.max(job.deadline, Date.now() + selNum('batchItemCollectMs', 150_000))
            q.extendDeadline(row.job_id, job.deadline)
          } else {
            t.status = 'error'
            t.error = "The Flow prompt box was not found for this user's session."
            q.itemError(id, t.error)
            consecutiveBoxFails++
          }
        }
        job.submitIdx++
        await sleep(selNum('batchSettleMs', 350))
        if (consecutiveBoxFails >= 3) {
          throw new Error(`The Flow session for user "${row.user_id}" ended mid-batch — re-import their cookies.`)
        }
      }
      await collectPass(ctx.page, job)
      job.phase = job.submitIdx >= job.ids.length ? 'collecting' : 'submitting'
      q.setJobPhase(row.job_id, job.phase)
      ctx.lastUsed = Date.now()

      const pending = job.ids.filter((id) => {
        const t = S.tasks.get(id)
        return t && t.status !== 'done' && t.status !== 'error'
      })
      if (pending.length === 0) {
        job.terminalPolls++
        if (job.terminalPolls >= Math.max(2, selNum('batchGracePolls', 5))) break
      } else {
        job.terminalPolls = 0
      }

      // in-loop stall watchdog (mirrors the scheduler's default-engine one)
      const rowNow = q.jobRow(row.job_id)
      const stallMs = Math.max(60_000, selNum('jobStallMs', 150_000))
      if (rowNow?.last_progress_at && job.submitIdx >= job.ids.length && Date.now() - rowNow.last_progress_at > stallMs) {
        const msg = `Google Flow generation stalled for user "${row.user_id}" — the session likely ended or the quota is exhausted.`
        for (const id of pending) {
          const t = S.tasks.get(id)
          if (t) {
            t.status = 'error'
            t.error = msg
          }
          q.itemError(id, msg)
        }
        q.setJobPhase(row.job_id, 'stalled', msg)
        job.stopped = true
        break
      }

      const hardCap = Math.max(selNum('batchMaxMs', 900_000), 120_000 + job.ids.length * 15_000)
      if (Date.now() > Math.min(job.deadline, job.startedAt + hardCap)) {
        for (const id of pending) {
          const t = S.tasks.get(id)
          if (t) {
            t.status = 'error'
            t.error = 'Timed out waiting for this image (pool batch deadline).'
          }
          q.itemError(id, 'Timed out waiting for this image (pool batch deadline).')
        }
        break
      }
      await sleep(selNum('batchPollMs', 700))
    }
    q.finishJob(row.job_id, 'done')
    const done = job.ids.filter((id) => S.tasks.get(id)?.status === 'done').length
    console.log(`[flow-bridge] pool job ${row.job_id.slice(0, 12)} DONE — ${done}/${job.ids.length} images`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    q.failPendingItems(row.job_id, msg)
    q.setJobPhase(row.job_id, 'error', msg)
    console.warn(`[flow-bridge] pool job ${row.job_id.slice(0, 12)} FAILED: ${msg.slice(0, 200)}`)
  }
}

/** POST /api/cookies with userId — the multi-tenant import (that user's OWN
 *  Google account): save → launch their pool context → verify → their project. */
async function importUserCookies(userId: string, mapped: PwCookie[], projectUrlRaw: unknown): Promise<Response> {
  const projectUrl =
    typeof projectUrlRaw === 'string' && projectUrlRaw.startsWith('https://flow.google.com/') ? projectUrlRaw : null
  try {
    // a live context for this user holds the OLD (now stale) session — close it
    const old = S.pool?.get(userId)
    if (old) {
      S.pool?.delete(userId)
      await old.context.close().catch(() => {})
    }
    q.saveUserSession(userId, { email: null, projectUrl, savedAt: Date.now(), cookies: mapped })
    const ctx = await ensurePoolPage(userId, mapped)
    await withTimeout(
      ctx.page.goto('https://www.google.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 }),
      45_000,
      `activating user ${userId}'s cookies on google.com`
    )
    await sleep(2500)
    const probe = await withTimeout(
      ctx.page.evaluate(() => {
        const text = document.body ? document.body.innerText : ''
        const m = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.exec(text)
        return {
          email: m ? m[0] : null,
          signOut: !!document.querySelector('a[href*="Sign out"]'),
          accountChip: !!document.querySelector('[aria-label*="Google Account" i]')
        }
      }),
      12_000,
      `reading user ${userId}'s Google account state`
    )
    const email = probe && typeof probe.email === 'string' && probe.email ? probe.email : null
    if (email || probe?.signOut || probe?.accountChip) {
      q.saveUserSession(userId, { email, projectUrl, savedAt: Date.now(), cookies: mapped })
      if (projectUrl) {
        try {
          await withTimeout(
            ctx.page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
            40_000,
            `opening user ${userId}'s Flow project`
          )
        } catch {
          /* non-fatal — the cookies are the win */
        }
      }
      console.log(`[flow-bridge] multi-tenant cookie transfer SUCCEEDED — user "${userId}" logged in as ${email ?? '(account chip)'}`)
      return json({ ok: true, loginState: 'ready', email, userId })
    }
    // rejected — clean the dead cookies, keep the bridge healthy
    try {
      await clearGoogleCookies(ctx.context)
    } catch {
      /* best effort */
    }
    S.pool?.delete(userId)
    await ctx.context.close().catch(() => {})
    return json(
      {
        ok: false,
        error: `Google rejected this cookie export for user "${userId}". Have them re-export from their signed-in flow.google.com tab (exports expire ~2 hours) and paste the fresh result.`
      },
      400
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return json({ ok: false, error: `Cookie import for user "${userId}" failed: ${msg.slice(0, 200)}` }, 500)
  }
}

// ─── queue worker (one generation at a time — Flow's natural pace) ────────────
function ensureWorker(): void {
  if (S.workerBusy) return
  S.workerBusy = true
  void (async () => {
    try {
      for (;;) {
        const id = S.queue.shift()
        if (!id) break
        const t = S.tasks.get(id)
        if (!t) continue
        S.activeId = id
        t.status = 'running'
        console.log(`[flow-bridge] generating ${id} (${S.mode}) — "${t.prompt.slice(0, 70)}…"`)
        try {
          if (S.mode === 'simulation') await runSimulation(t)
          else await runReal(t)
          if (t.status !== 'error') t.status = 'done'
        } catch (err) {
          t.status = 'error'
          t.error = err instanceof Error ? err.message : String(err)
          S.lastError = t.error
          console.warn(`[flow-bridge] task ${id} FAILED: ${t.error.slice(0, 200)}`)
        }
        t.doneAt = Date.now()
        S.activeId = null
        await sleep(500) // breather between generations (be a good citizen)
      }
    } finally {
      S.workerBusy = false
    }
  })()
}

// ─── HTTP router ─────────────────────────────────────────────────────────────
const ALLOWED_KEYS = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'Home', 'End',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'
])

async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const p = url.pathname

  // GET /api/status — bridge health + login + queue snapshot. NOTE: does NOT
  // auto-launch the browser (the app polls this every 2.5s — auto-launch here
  // would immediately resurrect a deliberately-closed browser and waste RAM).
  // The browser launches at bridge boot and on demand (login / open-app /
  // generate / close-browser + status polling only reports).
  if (req.method === 'GET' && p === '/api/status') {
    return json(await statusPayload())
  }

  // GET /api/frame — current live-view screenshot (JPEG)
  if (req.method === 'GET' && p === '/api/frame') {
    const buf = await screenshot()
    if (!buf) return new Response('No live page yet', { status: 503 })
    return new Response(new Uint8Array(buf), {
      headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }
    })
  }

  // GET /api/debug/boxes?q=text — LIVE DOM inspection for selector tuning
  // (dev tool). Returns visible elements whose own-ish text or aria-label
  // contains the query, with their rects. Excluded: huge containers (>60% of
  // the viewport) so matches stay actionable.
  if (req.method === 'GET' && p.startsWith('/api/debug/boxes')) {
    if (!S.page) return json({ error: 'Browser is not running.' }, 503)
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 100)
    const boxes = await S.page.evaluate((needle: string) => {
      const res: Array<Record<string, unknown>> = []
      const walk = (el: Element): void => {
        const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 90)
        const aria = el.getAttribute('aria-label')
        if (
          needle.length > 0 &&
          (text.toLowerCase().includes(needle) || (aria ?? '').toLowerCase().includes(needle))
        ) {
          const r = el.getBoundingClientRect()
          if (r.width > 2 && r.height > 2 && r.width * r.height < window.innerWidth * window.innerHeight * 0.6) {
            res.push({
              tag: el.tagName.toLowerCase(),
              text: text.slice(0, 70),
              aria: aria ?? null,
              children: el.children.length,
              rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
            })
          }
        }
        for (const c of Array.from(el.children)) walk(c)
      }
      walk(document.body)
      return res.slice(0, 50)
    }, q)
    return json({
      ok: true,
      query: q,
      url: S.page.url(),
      viewport: { w: VIEWPORT.width, h: VIEWPORT.height },
      count: boxes.length,
      boxes
    })
  }

  // POST /api/cookies — the cookie-transfer login (Cookie-Editor export →
  // bridge Chromium). Accepts the raw export array OR {"cookies": […]}.
  if (req.method === 'POST' && p === '/api/cookies') {
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return json(
        { ok: false, error: 'Invalid JSON body — paste the Cookie-Editor export exactly as copied (it is a JSON array).' },
        400
      )
    }
    const arr = extractCookieArray(body)
    if (!arr) {
      return json(
        {
          ok: false,
          error:
            "That doesn't look like a Cookie-Editor export. Open the Cookie-Editor extension on your signed-in flow.google.com tab, press Export, and paste the whole JSON result here."
        },
        400
      )
    }
    const validationError = validateCookieExport(arr)
    if (validationError) return json({ ok: false, error: validationError }, 400)
    // MULTI-TENANT (Task 35): a userId routes the export to that user's OWN
    // Flow account (pool context + sessions/{userId}.json). No userId → the
    // default persistent-profile dance (unchanged).
    const bodyObj = (body ?? {}) as Record<string, unknown>
    const userId = bodyObj && typeof bodyObj === 'object' ? q.sanitizeUserId(bodyObj.userId) : null
    if (userId && userId !== 'default') {
      return await importUserCookies(userId, mapCookieEditorExport(arr), bodyObj.projectUrl)
    }
    return await importCookies(mapCookieEditorExport(arr))
  }

  // GET /api/cookies — is a saved cookie-transfer session on disk? NEVER
  // returns cookie values (they are account secrets).
  if (req.method === 'GET' && p === '/api/cookies') {
    const hasSaved = fs.existsSync(SESSION_COOKIES_PATH)
    let savedAt: number | null = null
    let email: string | null = null
    if (hasSaved) {
      try {
        const saved = JSON.parse(fs.readFileSync(SESSION_COOKIES_PATH, 'utf-8')) as { savedAt?: unknown; email?: unknown }
        if (typeof saved.savedAt === 'number') savedAt = saved.savedAt
        if (typeof saved.email === 'string') email = saved.email
      } catch {
        /* corrupt file — report it as saved but without details */
      }
    }
    return json({ ok: true, hasSaved, savedAt, email })
  }

  // POST /api/control — login navigation, remote clicks/typing, mode switch
  if (req.method === 'POST' && p === '/api/control') {
    let body: Record<string, unknown>
    try {
      body = (await req.json()) as Record<string, unknown>
    } catch {
      return json({ error: 'Invalid JSON body.' }, 400)
    }
    const action = String(body.action ?? '')
    try {
      if (action === 'login' || action === 'open-app') {
        await ensureBrowser()
        if (!S.page) return json({ error: S.lastError || 'Browser is not running.' }, 503)
        S.lastUserNav = Date.now()
        const target = action === 'login'
          ? selStr('flowLandingUrl', 'https://labs.google/fx/tools/flow')
          : selStr('flowAppUrl', 'https://flow.google.com/')
        await S.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 })
        S.loginCache = { value: 'unknown', at: 0 }
        return json({ ok: true, url: S.page?.url() ?? null })
      }
      if (action === 'google-signin') {
        // "Sign in with Google" — jump straight to GOOGLE'S OWN sign-in page
        // (skipping the Flow marketing landing page). This surfaces every
        // method Google itself supports for this browser: email+password,
        // "Try another way" → phone prompt (tap Yes on your phone, no
        // password typed here), passkey / QR-code sign-in (scan the QR shown
        // in the app's live view with your phone — no email, no password),
        // and the account chooser ("Continue as …") when the profile already
        // knows an account. AccountChooser falls back to the normal sign-in
        // form when nothing is remembered, so one URL covers all cases.
        await ensureBrowser()
        if (!S.page) return json({ error: S.lastError || 'Browser is not running.' }, 503)
        S.lastUserNav = Date.now()
        const target = selStr(
          'googleSigninUrl',
          'https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fflow.google.com%2F&hl=en'
        )
        await S.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 })
        S.loginCache = { value: 'unknown', at: 0 }
        return json({ ok: true, url: S.page?.url() ?? null })
      }
      if (action === 'goto') {
        // Restricted navigation — only flow.google.com pages (dev/debug aid:
        // jump straight to the project workspace from the live view).
        const target = String(body.url ?? '')
        if (!/^https:\/\/flow\.google\.com\//.test(target)) {
          return json({ error: 'Only https://flow.google.com/… URLs are allowed.' }, 400)
        }
        await ensureBrowser()
        if (!S.page) return json({ error: S.lastError || 'Browser is not running.' }, 503)
        S.lastUserNav = Date.now()
        await S.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 })
        S.loginCache = { value: 'unknown', at: 0 }
        return json({ ok: true, url: S.page?.url() ?? null })
      }
      if (action === 'reset-login') {
        // Manual "Reset & retry" — same cure as the automatic self-heal, but
        // user-initiated (bypasses the cooldown, resets the heal budget).
        // Only offered while sign-in is needed; a working login is never
        // present when Google's block page is showing.
        await healBlockedProfile(true)
        return json({ ok: true, url: S.page?.url() ?? null })
      }
      if (action === 'close-browser') {
        // Frees the Chromium RAM (video assembly needs it). The persistent
        // profile keeps the Google login; ensureBrowser() relaunches on the
        // next login/open-app/generate action.
        if (S.context) {
          await S.context.close().catch(() => {})
        }
        S.context = null
        S.page = null
        return json({ ok: true, browserRunning: false })
      }
      if (action === 'reload' || action === 'back') {
        if (!S.page) return json({ error: 'Browser is not running.' }, 503)
        try {
          if (action === 'reload')
            await withTimeout(S.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }), 12_000, 'page reload')
          else await withTimeout(S.page.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 }), 12_000, 'page back')
        } catch {
          /* non-fatal — a killed zombie relaunches on the next action */
        }
        S.loginCache = { value: 'unknown', at: 0 }
        return json({ ok: true, url: S.page?.url() ?? null })
      }
      if (action === 'click') {
        if (!S.page) return json({ error: 'Browser is not running.' }, 503)
        const x = Number(body.x)
        const y = Number(body.y)
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
          return json({ error: 'x/y must be normalized 0..1.' }, 400)
        }
        await withTimeout(
          S.page.mouse.click(Math.round(x * VIEWPORT.width), Math.round(y * VIEWPORT.height)),
          12_000,
          'remote click'
        )
        S.loginCache = { value: 'unknown', at: 0 }
        return json({ ok: true })
      }
      if (action === 'type') {
        if (!S.page) return json({ error: 'Browser is not running.' }, 503)
        const text = String(body.text ?? '')
        if (!text || text.length > 500) return json({ error: 'text required (max 500 chars).' }, 400)
        // 25ms/char means up to ~12.5s of LEGITIMATE typing — the budget
        // scales with the text length so a zombie still gets killed fast.
        await withTimeout(S.page.keyboard.type(text, { delay: 25 }), 12_000 + text.length * 30, 'remote typing')
        return json({ ok: true })
      }
      if (action === 'key') {
        if (!S.page) return json({ error: 'Browser is not running.' }, 503)
        const key = String(body.key ?? '')
        if (!ALLOWED_KEYS.has(key)) return json({ error: 'Key not allowed.' }, 400)
        await withTimeout(S.page.keyboard.press(key), 12_000, 'remote key press')
        S.loginCache = { value: 'unknown', at: 0 }
        return json({ ok: true })
      }
      if (action === 'mode') {
        const mode = String(body.mode ?? '')
        if (mode !== 'simulation' && mode !== 'real') return json({ error: "mode must be 'simulation' or 'real'." }, 400)
        S.mode = mode
        try {
          fs.writeFileSync(MODE_PATH, mode)
        } catch {
          /* best effort — in-memory mode still works */
        }
        console.log(`[flow-bridge] mode switched to ${mode}`)
        return json({ ok: true, mode: S.mode })
      }
      return json({ error: `Unknown action "${action}".` }, 400)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return json({ error: msg.slice(0, 200) }, 500)
    }
  }

  // POST /api/generate — enqueue { id, prompt }
  if (req.method === 'POST' && p === '/api/generate') {
    let body: { id?: string; prompt?: string }
    try {
      body = (await req.json()) as { id?: string; prompt?: string }
    } catch {
      return json({ error: 'Invalid JSON body.' }, 400)
    }
    const id = String(body.id ?? '')
    const prompt = String(body.prompt ?? '')
    if (!/^[A-Za-z0-9:_-]{1,120}$/.test(id)) return json({ error: 'id must match ^[A-Za-z0-9:_-]{1,120}$.' }, 400)
    if (!prompt || prompt.length > 4000) return json({ error: 'prompt required (max 4000 chars).' }, 400)

    const existing = S.tasks.get(id)
    const dbExisting = q.itemRow(id)
    if ((existing && existing.status === 'done') || dbExisting?.status === 'done') {
      return json({ ok: true, alreadyDone: true })
    }
    if (
      (existing && (existing.status === 'queued' || existing.status === 'running')) ||
      (dbExisting && (dbExisting.status === 'queued' || dbExisting.status === 'running'))
    ) {
      return json({ ok: true, alreadyQueued: true })
    }

    // V2 QUEUE (Task 35): single tasks ride the SAME persistent queue — one
    // executor per user, crash-safe, watchdog'd. The old sequential worker
    // (a second writer fighting the batch engine for the prompt box) retired.
    const r = enqueueForUser('default', [{ id, prompt }])
    return json({ ok: true, merged: r.merged, total: r.total, queued: r.position, mode: S.mode, jobId: r.jobId })
  }

  // POST /api/generate-batch — rapid-fire parallel submission (Task 34):
  // { items: [{ id, prompt }, …] } → every prompt fired back-to-back at the
  // real Flow prompt box (Flow's own queue parallelizes generation), images
  // harvested as they land. Item statuses stay in S.tasks so the existing
  // GET /api/generate/:id + GET /api/image/:id callers work unchanged.
  if (req.method === 'POST' && p === '/api/generate-batch') {
    let body: { items?: Array<{ id?: string; prompt?: string }> }
    try {
      body = (await req.json()) as { items?: Array<{ id?: string; prompt?: string }> }
    } catch {
      return json({ error: 'Invalid JSON body.' }, 400)
    }
    const raw = Array.isArray(body.items) ? body.items.slice(0, 300) : []
    if (raw.length === 0) return json({ error: 'items[] required (max 300 per batch).' }, 400)

    const clean: { id: string; prompt: string }[] = []
    for (const it of raw) {
      const id = String(it?.id ?? '')
      const prompt = String(it?.prompt ?? '')
      if (!/^[A-Za-z0-9:_-]{1,120}$/.test(id)) {
        return json({ error: `Invalid id "${id.slice(0, 40)}" — must match ^[A-Za-z0-9:_-]{1,120}$.` }, 400)
      }
      if (!prompt || prompt.length > 4000) {
        return json({ error: `Prompt required for ${id} (max 4000 chars).` }, 400)
      }
      clean.push({ id, prompt })
    }

    // V2 QUEUE (Task 35): the batch becomes a persistent SQLite job — crash
    // safe, watchdog'd, honestly position-reported — and (for the default
    // user) the live rapid-fire engine mirrors it. The HTTP response returns
    // in O(1): no browser blocking, no 120s fetch + AbortSignal pattern.
    const knownDone = (id: string): boolean => {
      const t = S.tasks.get(id)
      if (t && (t.status === 'done' || t.status === 'queued' || t.status === 'running')) return true
      return q.itemRow(id)?.status === 'done'
    }
    const todo = clean.filter((it) => !knownDone(it.id))
    if (todo.length === 0) return json({ ok: true, alreadyDone: true, total: 0 })
    const r = enqueueForUser('default', todo)
    return json({ ok: true, merged: r.merged, total: r.total, mode: S.mode, jobId: r.jobId, position: r.position })
  }

  // GET /api/generate-batch/status — live progress of the active batch
  // (idle when none). One poll returns every item's status — far less chatty
  // than N per-task polls.
  if (req.method === 'GET' && p === '/api/generate-batch/status') {
    // V2 (Task 35): the queue DB is the source of truth — status survives
    // restarts and reflects watchdog verdicts ('stalled' reports as phase
    // 'error' with the stall message so older app builds treat it as
    // terminal; /api/v2/job/:id passes the phase through raw).
    const row = q.executingJobFor('default')
    if (!row) {
      return json({ ok: true, active: false, phase: 'idle', lastError: S.lastError })
    }
    const items = q.jobItems(row.job_id).map((i) => ({ id: i.task_id, status: i.status, error: i.error }))
    return json({
      ok: true,
      active: true,
      phase: row.phase === 'stalled' ? 'error' : row.phase,
      jobId: row.job_id,
      total: items.length,
      submitted: items.filter((i) => i.status !== 'queued').length,
      done: items.filter((i) => i.status === 'done').length,
      failed: items.filter((i) => i.status === 'error').length,
      error: row.error ?? null,
      items
    })
  }

  // GET /api/generate/:id — task status (id is decodeURIComponent'd so
  // ids containing "::" or other URL-escaped characters still match)
  if (req.method === 'GET' && p.startsWith('/api/generate/')) {
    const id = safeDecode(p.slice('/api/generate/'.length))
    const t = S.tasks.get(id) ?? qTaskFallback(id)
    if (!t) return json({ error: 'Unknown task id.' }, 404)
    return json({
      ok: true,
      id: t.id,
      status: t.status,
      error: t.error ?? null,
      mode: t.mode,
      hasImage: !!(t.file && fs.existsSync(t.file)),
      createdAt: t.createdAt,
      doneAt: t.doneAt ?? null
    })
  }

  // GET /api/image/:id — the generated image bytes
  if (req.method === 'GET' && p.startsWith('/api/image/')) {
    const id = safeDecode(p.slice('/api/image/'.length))
    const t = S.tasks.get(id) ?? qTaskFallback(id)
    if (!t || !t.file || !fs.existsSync(t.file)) return json({ error: 'No image for this task yet.' }, 404)
    const buf = fs.readFileSync(t.file)
    const ext = (t.ext || 'png').toLowerCase()
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png'
    return new Response(new Uint8Array(buf), {
      headers: { 'content-type': mime, 'cache-control': 'no-store' }
    })
  }

  // ── V2 SCALABLE QUEUE API (Task 35 — the 10k-user surface) ──

  // POST /api/v2/batch — enqueue {userId?, items:[{id,prompt}]}. Returns in
  // O(1) (a few SQLite writes): {jobId, merged, total, position}. Generation
  // happens on the scheduler — this call NEVER waits for a browser.
  if (req.method === 'POST' && p === '/api/v2/batch') {
    let body: Record<string, unknown>
    try {
      body = (await req.json()) as Record<string, unknown>
    } catch {
      return json({ error: 'Invalid JSON body.' }, 400)
    }
    const userId = q.sanitizeUserId(body.userId) ?? 'default'
    const raw = Array.isArray(body.items) ? (body.items as Array<{ id?: unknown; prompt?: unknown }>).slice(0, 300) : []
    if (raw.length === 0) return json({ error: 'items[] required (max 300 per call).' }, 400)
    const clean: { id: string; prompt: string }[] = []
    for (const it of raw) {
      const id = String(it?.id ?? '')
      const prompt = String(it?.prompt ?? '')
      if (!/^[A-Za-z0-9:_-]{1,120}$/.test(id)) {
        return json({ error: `Invalid id "${id.slice(0, 40)}" — must match ^[A-Za-z0-9:_-]{1,120}$.` }, 400)
      }
      if (!prompt || prompt.length > 4000) {
        return json({ error: `Prompt required for ${id} (max 4000 chars).` }, 400)
      }
      clean.push({ id, prompt })
    }
    const r = enqueueForUser(userId, clean)
    return json({ ok: true, jobId: r.jobId, merged: r.merged, total: r.total, position: r.position, userId })
  }

  // POST /api/v2/job/:jobId/cancel — fail pending items + stop the engine
  if (req.method === 'POST' && p.startsWith('/api/v2/job/') && p.endsWith('/cancel')) {
    const jobId = safeDecode(p.slice('/api/v2/job/'.length).replace(/\/cancel$/, ''))
    const row = q.jobRow(jobId)
    if (!row) return json({ ok: false, error: 'Unknown job id.' }, 404)
    const n = q.failPendingItems(jobId, 'Canceled by the client.')
    q.setJobPhase(jobId, 'canceled', 'Canceled by the client.')
    if (S.batch?.jobId === jobId && S.batch) S.batch.stopped = true
    return json({ ok: true, canceled: n })
  }

  // GET /api/v2/job/:jobId — full live progress (one cheap SQLite read)
  if (req.method === 'GET' && p.startsWith('/api/v2/job/')) {
    const jobId = safeDecode(p.slice('/api/v2/job/'.length))
    const payload = q.jobStatusPayload(jobId)
    if (!payload) return json({ ok: false, error: 'Unknown job id.' }, 404)
    return json(payload)
  }

  // GET /api/v2/queue (alias /api/v2/status) — honest scale telemetry
  if (req.method === 'GET' && (p === '/api/v2/queue' || p === '/api/v2/status')) {
    return json({
      ok: true,
      v2: true,
      queue: q.queueStats([...(S.activeJobUsers ?? [])]),
      pool: { live: S.pool?.size ?? 0, cap: Math.max(0, selNum('maxPoolContexts', 2)) },
      scheduler: S.schedulerOn === true,
      maxBatchItems: 300
    })
  }

  // GET / — tiny service banner
  if (req.method === 'GET' && (p === '/' || p === '')) {
    return json({
      ok: true,
      service: 'autotube-flow-bridge',
      port: PORT,
      endpoints: [
        'GET /api/status',
        'GET /api/v2/status',
        'GET /api/cookies',
        'POST /api/cookies',
        'GET /api/frame',
        'POST /api/control',
        'POST /api/generate',
        'POST /api/generate-batch',
        'GET /api/generate-batch/status',
        'GET /api/generate/:id',
        'GET /api/image/:id',
        'POST /api/v2/batch',
        'GET /api/v2/job/:jobId',
        'POST /api/v2/job/:jobId/cancel',
        'GET /api/v2/queue'
      ]
    })
  }

  return json({ error: 'Not found.' }, 404)
}

// keep the router reference fresh across bun --hot reloads
S.router = handleRequest
// same for the scheduler tick — the interval's closure must always reach the
// NEWEST module instance's functions after a hot reload
S.schedulerTick = schedulerTick

if (!S.served) {
  Bun.serve({
    port: PORT,
    // 255s idle timeout: legitimate slow requests (Chrome relaunch, cookie
    // dance) outlive Bun's 10s default and would be cut mid-flight otherwise.
    idleTimeout: 255,
    fetch: (req) => (S.router ? S.router(req) : Promise.resolve(json({ error: 'starting…' }, 503)))
  })
  S.served = true
  console.log(`[flow-bridge] listening on :${PORT} — mode=${S.mode}`)
  void ensureBrowser().catch((e) => console.warn('[flow-bridge] initial browser launch failed:', e))

  // ── V2 queue (Task 35): crash recovery (COLD boot only — a hot reload keeps
  // the live engine's job untouched) ──
  const recovered = q.requeueInterruptedJobs(S.batch?.jobId ?? null)
  if (recovered > 0) console.log(`[flow-bridge] queue recovery — ${recovered} interrupted job(s) requeued`)
}
// The scheduler starts on EVERY module evaluation (idempotent via
// S.schedulerOn) — a hot reload must not leave it dead until the next cold
// boot, or queued jobs would never be claimed.
startScheduler()
