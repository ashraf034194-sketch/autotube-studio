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
/** YouTube cookie snapshot for the B-roll clip agent (yt-dlp) — written by
 *  POST /api/control {action:'warm-youtube'} after a real-Chrome YT visit. */
const YT_COOKIES_PATH = path.join(ROOT, 'yt-cookies.json')

const VIEWPORT = { width: 1280, height: 800 }

// ── timestamped logs (owner-observed: "71 minutes for 40 images" was
//    undiagnosable because engine events carried no clock) ────────────────────
const gLog = globalThis as unknown as { __flowLogTS?: boolean }
if (!gLog.__flowLogTS) {
  gLog.__flowLogTS = true
  const wrap = (orig: (...a: unknown[]) => void) => (...args: unknown[]) => {
    try {
      orig(`[${new Date().toISOString().slice(11, 19)}]`, ...args)
    } catch {
      /* logging must never throw */
    }
  }
  console.log = wrap(console.log.bind(console))
  console.warn = wrap(console.warn.bind(console))
  console.error = wrap(console.error.bind(console))
}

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
  phase: 'starting' | 'submitting' | 'collecting' | 'done' | 'error' | 'stalled'
  startedAt: number
  /** soft deadline — extended by each submit; capped by batchMaxMs */
  deadline: number
  /** every img src already accounted for (before-snapshot + collected) */
  seen: Set<string>
  /** consecutive polls with all items terminal — grace for late appends */
  terminalPolls: number
  stopped: boolean
  error?: string
  /** engine heartbeat — every batch/wait-poll/capture touches it; the merge
   *  gate refuses to append to a batch whose loop is not alive (zombie). */
  aliveAt?: number
  /** AGENT engine: every tile id EVER seen for this job (accumulated known
   *  set — replaces the per-batch full-grid walk). */
  knownAll?: Set<string>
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
  /** scheduler liveness token — a hot reload re-registers the interval and
   *  retires the old module's timer. S.schedulerOn alone could not detect a
   *  bun --hot reload that dropped the old interval: status said "online"
   *  while the watchdog was DEAD (live-observed: a zombie 'submitting' job
   *  never got aborted because nothing was ticking). */
  schedulerToken?: symbol
  /** per-user pool contexts (NON-default users) — LRU-evicted, capped */
  pool?: Map<string, PoolCtx>
  /** whole-payload cache for /api/status (10k pollers → 1 build / 2.5s) */
  statusCache?: { at: number; payload: Record<string, unknown> } | null
  /** in-flight background status rebuild (stale-while-revalidate guard) */
  statusRebuild?: Promise<void> | null
  /** AGENT-BATCH (Task 39): live per-batch progress, keyed by jobId —
   *  reported through GET /api/v2/job/:id as `batches` */
  agentProgress?: Map<string, AgentBatchProgress>
  /** AGENT-BATCH (Task 39): agent settings applied this browser session? */
  agentSettingsDone?: boolean
  /** UA the persistent context launched with (reused for yt-dlp cookie parity). */
  launchUA?: string
  /** HONEST LOGIN (2026-09-08): the last time a generation died with the
   *  login-required signature. The URL classifier can say 'ready' while the
   *  SPA shell renders from cache on a DEAD session (1135 items died this
   *  way while /api/status kept answering loginState:'ready' — the app's
   *  recovery watchdog then reset its kick budget and re-drove every paused
   *  run forever). A death NEWER than loginRevivedAt wins over the URL. */
  lastLoginDeathAt?: number
  /** proof the session works again: a successful cookie import, a completed
   *  Google sign-in, or a real image landing after a death. */
  loginRevivedAt?: number
  /** SINGLE-ENGINE MUTEX (owner rule 2026-09-08): set SYNCHRONOUSLY at
   *  runDefaultJob entry so the scheduler's claim and enqueueForUser's
   *  direct dispatch can never start TWO engines on the ONE shared page
   *  (live-observed: two engines started 1s apart, ping-ponged the page
   *  between /mock-list and the project, killed each other's evaluates
   *  with "Execution context destroyed", and both died with false
   *  "composer not found" errors). */
  engineBusy?: boolean
  /** ENGINE-MUTEX OWNERSHIP TOKEN (deadlock cure, 2026-10): each engine
   *  run increments this when it acquires the single-engine mutex; a run
   *  only releases the mutex in its finally when the token still matches.
   *  A zombie runBatch whose promise never resolves (hung browser call the
   *  browser-kill did not reject) is force-released by the scheduler — and
   *  thanks to the token, that zombie's LATE finally can never release a
   *  NEWER engine's mutex. */
  engineToken?: number
  /** When the scheduler FIRST saw the mutex held with no live batch (the
   *  30s grace before the force-release fires). */
  engineStuckSince?: number
  /** COOKIE-IMPORT LOCK: one import dance at a time — concurrent pastes
   *  (double-click / retry) share ONE page and their gotos used to cancel
   *  each other mid-flight (net::ERR_ABORTED). While set, the session
   *  probe, idle CPU park and engine start all STAND DOWN so no background
   *  navigator can abort the import's own navigation. */
  importing?: boolean
  importWaiters?: Array<() => void>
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
if (S.statusRebuild === undefined) S.statusRebuild = null
if (S.statusCache === undefined) S.statusCache = null
if (S.agentProgress === undefined) S.agentProgress = new Map<string, AgentBatchProgress>()
if (S.agentSettingsDone === undefined) S.agentSettingsDone = false
if (S.lastLoginDeathAt === undefined) S.lastLoginDeathAt = 0
if (S.loginRevivedAt === undefined) S.loginRevivedAt = 0
if (S.engineBusy === undefined) S.engineBusy = false
if (S.engineToken === undefined) S.engineToken = 0
if (S.engineStuckSince === undefined) S.engineStuckSince = undefined
if (S.importing === undefined) S.importing = false
if (S.importWaiters === undefined) S.importWaiters = []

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

// ─── AGENT-BATCH ENGINE CONFIG (Task 39) ──────────────────────────────────────
// The user's own manual Flow workflow, automated: a WHOLE BLOCK of prompts
// (one per line) pasted into the Agent input, agent settings applied once,
// the white Agent button pressed ONCE, scroll-wait until every image of the
// batch renders, per-image retry for broken tiles, Back, next batch.
//
// DEFAULTS live in selectors.json (editable without touching code); USER
// EDITS made from the app's Settings card are persisted to agent-config.json
// and override them. Nothing is hardcoded.
interface AgentConfig {
  enabled: boolean
  projectUrl: string
  /** FRESH PROJECT PER JOB (owner rule 2026-09-08: "flow agents purani
   *  history use kar rahe hain"): every job opens a BRAND-NEW Flow project
   *  instead of piling prompts into one ever-growing one. Kills BOTH
   *  old-history vectors — the agent conversation's accumulated context
   *  (repetitive scenes) and the 466-tile grid whose old images get
   *  re-captured as "fresh". The configured projectUrl stays as the
   *  fallback when project creation fails. */
  freshProject: boolean
  batchSize: number
  model: string
  aspectRatio: string
  confirmMode: string
  downloadRoot: string
  maxWaitPerBatchMs: number
  retryBroken: boolean
  retryMax: number
}

const AGENT_CONFIG_PATH = path.join(ROOT, 'agent-config.json')
let agentCfgCache: AgentConfig | null = null
let agentCfgCacheAt = 0

function agentConfigDefaults(): AgentConfig {
  return {
    enabled: selNum('agentEnabled', 1) === 1,
    projectUrl: selStr('flowProjectUrl', ''),
    freshProject: selNum('agentFreshProject', 1) === 1,
    batchSize: Math.min(100, Math.max(1, Math.round(selNum('agentBatchSize', 20)))),
    model: selStr('agentModel', 'Nano Banana 2 Lite'),
    aspectRatio: selStr('agentAspectRatio', '16:9'),
    confirmMode: selStr('agentConfirmMode', 'Never'),
    downloadRoot: selStr('agentDownloadRoot', 'downloads').replace(/[^A-Za-z0-9._-]/g, '') || 'downloads',
    maxWaitPerBatchMs: Math.min(3_600_000, Math.max(60_000, selNum('agentMaxWaitPerBatchMs', 600_000))),
    retryBroken: selNum('agentRetryBroken', 1) === 1,
    retryMax: Math.min(5, Math.max(0, Math.round(selNum('agentRetryMax', 2))))
  }
}

/** Current agent config: defaults from selectors.json + persisted user edits
 *  from agent-config.json (3s cache — the engine polls cheaply). */
function getAgentConfig(): AgentConfig {
  if (agentCfgCache && Date.now() - agentCfgCacheAt < 3_000) return agentCfgCache
  const dflt = agentConfigDefaults()
  let merged = dflt
  try {
    const saved = JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf-8')) as Record<string, unknown>
    merged = {
      enabled: typeof saved.enabled === 'boolean' ? saved.enabled : dflt.enabled,
      projectUrl: typeof saved.projectUrl === 'string' && saved.projectUrl ? saved.projectUrl : dflt.projectUrl,
      freshProject: typeof saved.freshProject === 'boolean' ? saved.freshProject : dflt.freshProject,
      batchSize:
        typeof saved.batchSize === 'number' && Number.isFinite(saved.batchSize)
          ? Math.min(100, Math.max(1, Math.round(saved.batchSize)))
          : dflt.batchSize,
      model: typeof saved.model === 'string' && saved.model ? saved.model : dflt.model,
      aspectRatio: typeof saved.aspectRatio === 'string' && saved.aspectRatio ? saved.aspectRatio : dflt.aspectRatio,
      confirmMode: typeof saved.confirmMode === 'string' && saved.confirmMode ? saved.confirmMode : dflt.confirmMode,
      downloadRoot:
        typeof saved.downloadRoot === 'string' && saved.downloadRoot
          ? saved.downloadRoot.replace(/[^A-Za-z0-9._-]/g, '') || 'downloads'
          : dflt.downloadRoot,
      maxWaitPerBatchMs:
        typeof saved.maxWaitPerBatchMs === 'number' && Number.isFinite(saved.maxWaitPerBatchMs)
          ? Math.min(3_600_000, Math.max(60_000, saved.maxWaitPerBatchMs))
          : dflt.maxWaitPerBatchMs,
      retryBroken: typeof saved.retryBroken === 'boolean' ? saved.retryBroken : dflt.retryBroken,
      retryMax:
        typeof saved.retryMax === 'number' && Number.isFinite(saved.retryMax)
          ? Math.min(5, Math.max(0, Math.round(saved.retryMax)))
          : dflt.retryMax
    }
  } catch {
    /* missing/corrupt overrides — defaults stand */
  }
  agentCfgCache = merged
  agentCfgCacheAt = Date.now()
  return merged
}

/** Merge + validate + persist a partial config edit from the app's Settings
 *  card. Returns the saved config (cached even if the disk write fails). */
function saveAgentConfig(patch: Record<string, unknown>): { config: AgentConfig; error?: string } {
  const cur = getAgentConfig()
  const next: AgentConfig = { ...cur }
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.freshProject === 'boolean') next.freshProject = patch.freshProject
  if (typeof patch.projectUrl === 'string') {
    const u = patch.projectUrl.trim()
    if (u && !/^https?:\/\//i.test(u)) return { config: cur, error: 'projectUrl must be a http(s) URL.' }
    next.projectUrl = u || cur.projectUrl
  }
  if (typeof patch.batchSize === 'number' && Number.isFinite(patch.batchSize)) {
    next.batchSize = Math.min(100, Math.max(1, Math.round(patch.batchSize)))
  }
  if (typeof patch.model === 'string' && patch.model.trim()) next.model = patch.model.trim().slice(0, 120)
  if (typeof patch.aspectRatio === 'string' && patch.aspectRatio.trim()) next.aspectRatio = patch.aspectRatio.trim().slice(0, 20)
  if (typeof patch.confirmMode === 'string' && patch.confirmMode.trim()) next.confirmMode = patch.confirmMode.trim().slice(0, 40)
  if (typeof patch.downloadRoot === 'string' && patch.downloadRoot.trim()) {
    next.downloadRoot = patch.downloadRoot.trim().replace(/[^A-Za-z0-9._-]/g, '') || 'downloads'
  }
  if (typeof patch.maxWaitPerBatchMs === 'number' && Number.isFinite(patch.maxWaitPerBatchMs)) {
    next.maxWaitPerBatchMs = Math.min(3_600_000, Math.max(60_000, patch.maxWaitPerBatchMs))
  }
  if (typeof patch.retryBroken === 'boolean') next.retryBroken = patch.retryBroken
  if (typeof patch.retryMax === 'number' && Number.isFinite(patch.retryMax)) {
    next.retryMax = Math.min(5, Math.max(0, Math.round(patch.retryMax)))
  }
  try {
    fs.writeFileSync(AGENT_CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf-8')
  } catch (err) {
    console.warn('[flow-bridge] agent-config persist failed:', err instanceof Error ? err.message : String(err))
  }
  agentCfgCache = next
  agentCfgCacheAt = Date.now()
  return { config: next }
}

/** Live per-batch progress, reported through GET /api/v2/job/:id so the app
 *  can show "Batch 2 of 6: generating images 21-40 via Google Flow…". */
interface AgentBatchProgress {
  index: number
  count: number
  size: number
  fromImage: number
  toImage: number
  label: string
  at: number
  /** fresh ok tiles the wait has SEEN (live-observed 2026-09-08: the 300s
   *  zero-image rule killed a batch that was generating 1 img/40s — done
   *  count stays 0 until capture, so seen-tiles is the honest productivity
   *  signal the scheduler's rule needs). */
  seenTiles?: number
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
    const launchUA = selStr('userAgentOverride', hardenUserAgent(exe))
    S.launchUA = launchUA
    S.context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: true,
      executablePath: exe,
      viewport: VIEWPORT,
      acceptDownloads: true,
      userAgent: launchUA,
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
    // NAVIGATION LOGGER (debugging the "/mock-list mystery", 2026-09-08): log
    // EVERY main-frame navigation so any unexpected page movement (idle guard,
    // status probe, second engine, mock back-button) is attributable.
    S.page.on('framenavigated', (f) => {
      try {
        if (f === S.page?.mainFrame()) console.log(`[flow-bridge] nav → ${f.url()}`)
      } catch {
        /* page closing */
      }
    })
    // CRASHED-PAGE RECOVERY (live-observed 2026-09-08): a renderer crash
    // leaves S.page set but unusable ("goto: Page crashed" on every action)
    // — ensureBrowser's early return then never relaunches. Null the refs
    // HERE so the next ensureBrowser builds a fresh Chromium.
    S.page.on('crash', () => {
      console.warn('[flow-bridge] page RENDERER CRASHED — refs dropped, browser relaunches on next use')
      S.page = null
      S.context = null
      try {
        void S.context?.close()
      } catch {
        /* already gone */
      }
      // best-effort: actually close the wedged context so Chromium exits
      killDeadBrowser()
    })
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
  // A CLOSED page (crash aftermath / cross-run close) must not satisfy the
  // early return — relaunch instead (durable crashed-page recovery).
  if (S.context && S.page && !S.page.isClosed?.()) return
  if (S.context && (!S.page || S.page.isClosed?.())) {
    console.warn('[flow-bridge] ensureBrowser: the page is closed/dead — relaunching the browser')
    await killDeadBrowser()
  }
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
  // A cookie import in flight may be reviving the session RIGHT NOW —
  // wiping the profile mid-dance aborts its navigation (net::ERR_ABORTED)
  // and destroys the fresh cookies. Defer: the next block detection re-heals.
  if (S.importing) {
    console.warn('[flow-bridge] profile heal deferred — a cookie import is in flight')
    return
  }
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

/** HONEST LOGIN (2026-09-08): a generation just died with the login-required
 *  signature — remember it. The URL classifier's 'ready' (SPA shell renders
 *  from cache on a dead session) must NEVER beat this proof until something
 *  revives the session (cookie import / sign-in / a real image landing). */
function markLoginDeath(): void {
  S.lastLoginDeathAt = Date.now()
  S.loginCache = { value: 'needs-login', at: Date.now() }
}

/** The session PROVEN alive again after a death (fresh cookie import,
 *  completed sign-in, or an image actually landing). */
function markLoginRevived(): void {
  S.loginRevivedAt = Date.now()
  if (S.loginCache.value === 'needs-login') S.loginCache = { value: 'ready', at: Date.now() }
}

async function loginState(): Promise<'unknown' | 'needs-login' | 'ready'> {
  if (!S.page) {
    // NO BROWSER + SAVED SESSION = ready. The persistent profile (and the
    // session-cookies.json the cookie-transfer wrote) keeps the Google
    // login across browser close/relaunch — every real action (batch,
    // probe) re-navigates and the post-goto check re-validates honestly
    // (a dead session bounces to /about → honest login-required error).
    // Before this rule a closed browser reported 'unknown' forever, which
    // made the app claim "AI studio session is not connected" minutes
    // after a SUCCESSFUL connect (the owner's exact complaint) — nothing
    // ever relaunched the browser to find out. A session PROVEN dead in
    // the last hour wins over the file (the file may be that same export).
    const provenDeadRecently =
      S.loginCache.value === 'needs-login' && Date.now() - S.loginCache.at < 60 * 60_000
    if (provenDeadRecently) return 'needs-login'
    let saved = false
    try {
      saved =
        fs.existsSync(SESSION_COOKIES_PATH) &&
        Array.isArray((JSON.parse(fs.readFileSync(SESSION_COOKIES_PATH, 'utf-8')) as { cookies?: unknown[] }).cookies)
    } catch {
      saved = false
    }
    if (saved) return 'ready'
    // no saved session at all — the pre-connect truth
    return S.loginCache.value === 'needs-login' ? 'needs-login' : 'unknown'
  }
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
      // HONEST-LOGIN GUARD: the SPA shell renders from cache even on a DEAD
      // session (live-observed: loginState 'ready' while 1135 items died
      // with login-required). A login death NEWER than any revival proof
      // wins over the URL — UNLESS the signed-in account chip is actually
      // rendered in the DOM (Google only draws the avatar for a live SSO
      // session). That DOM proof is the honest way back to 'ready' after an
      // interactive reconnect.
      value = S.lastLoginDeathAt && S.lastLoginDeathAt > (S.loginRevivedAt ?? 0) ? 'needs-login' : 'ready'
      if (value === 'needs-login') {
        try {
          const chip = await withTimeout(
            S.page.evaluate(() =>
              Array.from(document.querySelectorAll('button, a, img, [role="button"]')).some((el) => {
                const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('alt') || ''}`.toLowerCase()
                return label.includes('google account')
              })
            ),
            8000,
            'login-state account-chip probe'
          )
          if (chip === true) {
            markLoginRevived()
            value = 'ready'
            console.log('[flow-bridge] login-state: Google account chip visible — session revived')
          }
        } catch {
          /* keep the honest needs-login */
        }
      }
    } else if (url.includes('labs.google') || !/^https?:/i.test(url)) {
      // Marketing landing page / blank tab — no signal either way.
      value = 'unknown'
    } else {
      // ENGINE OWNERSHIP (live-observed 2026-09-08): while a batch runs, the
      // ENGINE owns the page — this branch's S.page.content() probe (10s CDP
      // call) fired every 5s from the status poller and PILED UP against the
      // engine's own evaluates, starving them into multi-minute hangs (the
      // mock config exposed it; any non-flow URL lands here). While the
      // engine is driving, answer from the cache — the engine's own login
      // gate + death handling keep the truth fresh.
      if (S.batch && S.loginCache.at > 0) {
        value = S.loginCache.value
      } else {
        const content = await withTimeout(S.page.content(), 10_000, 'login-state probe')
        value = /sign in|log in|sign-in/i.test(content) ? 'needs-login' : 'ready'
      }
    }
  } catch {
    value = 'unknown'
  }

  // ── SESSION PROBE (Task 34) ──
  // A freshly relaunched browser sits on the landing page ('unknown') even
  // when the SAVED cookie-transfer session is alive — the app then shows
  // "AI studio paused" although generation would work. One honest navigation
  // per minute (never mid-generation) resolves it: a live session lands on
  // the signed-in HOME, a dead one bounces to /about.
  // FRESH-OPEN PROBE (owner rule 2026-10: "hur bar jub ma isko open karo to
  // yeh fresh open ho na k porany projects k sath") — the probe NEVER opens
  // the configured old project; it touches the Flow HOME only. The /about
  // bounce is identical from either URL, so the classification stays honest.
  if (
    value === 'unknown' &&
    Date.now() - (S.lastSessionProbe ?? 0) > 60_000 &&
    !S.batch &&
    !S.workerBusy &&
    !S.activeId &&
    !S.importing &&
    fs.existsSync(SESSION_COOKIES_PATH)
  ) {
    S.lastSessionProbe = Date.now()
    const probeUrl = selStr('flowAppUrl', 'https://flow.google.com/')
    try {
      await withTimeout(
        S.page.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }),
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
      } else if (url2.includes('flow.google.com/about')) {
        value = 'needs-login'
        console.log('[flow-bridge] session probe: saved session is DEAD (bounced to /about)')
      } else if (url2.includes('flow.google.com')) {
        value = 'ready'
        console.log('[flow-bridge] session probe: saved session is LIVE (fresh Flow home reached)')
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

  if (value === 'ready') S.healCount = 0 // a working login resets the heal budget
  S.loginCache = { value, at: Date.now() }
  return value
}

async function statusPayload(): Promise<Record<string, unknown>> {
  // V2 response cache (Task 35): thousands of pollers → at most ONE expensive
  // build per 2.5s (login probe + fingerprint + cookie sync). Rebuilds early
  // whenever the login state was invalidated (loginCache.at = 0) or refreshed
  // (at newer than the cache) — e.g. right after a cookie import.
  //
  // STALE-WHILE-REVALIDATE (fix, live-observed): a busy/slow browser made the
  // probe build take 5–20s; /api/status then blocked past the app-side
  // timeout and the app answered a FALSE "bridge offline" while everything
  // was actually running. Now a stale-but-consistent cache is served
  // IMMEDIATELY and the rebuild happens in the background (one in-flight
  // build max — concurrent pollers share it). Only a login-state
  // invalidation/refresh still builds synchronously (rare, and the caller
  // needs the fresh loginState right away).
  const loginAt = S.loginCache?.at ?? 0
  const cacheConsistent = !!S.statusCache && loginAt !== 0 && loginAt < S.statusCache.at
  if (cacheConsistent && S.statusCache) {
    if (Date.now() - S.statusCache.at < 2500) return S.statusCache.payload
    if (!S.statusRebuild) {
      S.statusRebuild = (async () => {
        try {
          await buildStatusPayload()
        } catch {
          /* best effort — the stale cache stays served */
        } finally {
          S.statusRebuild = null
        }
      })()
    }
    return S.statusCache.payload
  }
  return await buildStatusPayload()
}

async function buildStatusPayload(): Promise<Record<string, unknown>> {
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
    !S.importing &&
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
    // NOTE: sessionEmail is OPTIONAL (a cookie-transfer can verify via the
    // account chip without a readable email) — loginState alone decides.
    sessionValid: ls === 'ready',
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

/** IMPORT-NAV ARMOR: the shared page has several background navigators
 *  (session probe, idle CPU park, engine start, live-view control) — any
 *  concurrent Page.navigate CANCELS the in-flight one (Chromium answers
 *  net::ERR_ABORTED; the owner hit exactly this on the cookie import). The
 *  import flags itself (S.importing) so the known navigators stand down, and
 *  this armor retries the transient aborts anyway — a stray navigation can
 *  no longer kill the cookie dance. */
async function gotoSturdy(page: Page, url: string, timeoutMs: number, label: string): Promise<void> {
  const maxAttempts = 3
  for (let attempt = 1; ; attempt++) {
    try {
      await withTimeout(
        page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }),
        timeoutMs + 15_000,
        label
      )
      return
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Only CANCELLATION-class failures retry — a genuine timeout or a dead
      // target stays an error (the withTimeout label keeps it honest).
      const aborted = /ERR_ABORTED|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_NAME_NOT_RESOLVED|net::ERR_/i.test(msg)
      if (!aborted || attempt >= maxAttempts) throw err
      console.warn(
        `[flow-bridge] ${label} was aborted mid-flight (${msg.slice(0, 90)}) — retrying (${maxAttempts - attempt} left)`
      )
      await sleep(1200 * attempt)
    }
  }
}

/** One import dance at a time (double-paste protection): a second paste
 *  WAITS for the first to finish, then runs with its own (fresher) cookies. */
async function acquireImportLock(): Promise<void> {
  if (!S.importing) {
    S.importing = true
    return
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 90_000) // bounded wait — never a hung request
    ;(S.importWaiters ??= []).push(() => {
      clearTimeout(timer)
      resolve()
    })
  })
  S.importing = true // handed off — stays locked until the last dancer leaves
}

function releaseImportLock(): void {
  const next = S.importWaiters?.shift()
  if (next) next()
  else S.importing = false
}

/** POST /api/cookies — the cookie-transfer dance (see the section header). */
async function importCookies(mapped: PwCookie[]): Promise<Response> {
  await acquireImportLock()
  try {
    await withTimeout(ensureBrowser(), 90_000, 'browser launch for the cookie import')
    if (!S.page || !S.context) return json({ ok: false, error: S.lastError || 'Browser is not running.' }, 503)
    // The idle CPU park stands down while S.importing is set, and this refresh
    // keeps it down for the 90s window even for a hot-reloaded older flag.
    S.lastUserNav = Date.now()

    // b. Land on Flow first so the cookie jar is in Google territory.
    await gotoSturdy(S.page, 'https://flow.google.com/', 45_000, 'opening flow.google.com for the cookie import')
    // c. Drop any old/dead Google cookies from earlier attempts.
    await withTimeout(clearGoogleCookies(), 15_000, 'clearing old Google cookies')
    // d. Inject the fresh export.
    await withTimeout(S.context.addCookies(mapped), 15_000, 'injecting the cookie export')
    // e. Activate them on www.google.com and let the account chip render.
    await gotoSturdy(S.page, 'https://www.google.com/', 30_000, 'activating the cookies on google.com')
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
      markLoginRevived() // fresh cookies = the death proof is obsolete
      console.log('[flow-bridge] cookie transfer SUCCEEDED — logged in as', email ?? '(account chip)')
      try {
        // FRESH OPEN (owner rule 2026-10: "hur bar jub ma isko open karo to
        // yeh fresh open ho na k porany projects k sath") — the connect hop
        // lands on the Flow HOME, never the old saved project. Batches create
        // their own brand-new projects (freshProject per batch).
        await gotoSturdy(
          S.page,
          selStr('flowAppUrl', 'https://flow.google.com/'),
          30_000,
          'opening Flow fresh (home)'
        )
      } catch {
        /* non-fatal — the cookies are the win, the fresh hop is a bonus */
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
  } finally {
    // Keep the page "recently user-navigated" so the idle CPU park does not
    // blank the very page the user is about to check in the live view.
    S.lastUserNav = Date.now()
    releaseImportLock()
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

/** In-page byte fetch of an <img> src → base64 (same-origin blob/https).
 *  The in-page fetch carries a HARD TIMEOUT (AbortSignal) — a stalled CDN
 *  connection used to hang the whole engine coroutine forever (live-
 *  observed: S.batch stuck 'submitting' on a canceled job, the scheduler
 *  claim leaked, every later job deadlocked). */
async function fetchImageB64(page: Page | null, url: string): Promise<string | null> {
  if (!page) return null
  try {
    const b64 = (await page.evaluate(async (u: string) => {
      try {
        const res = await fetch(u, { credentials: 'include', signal: AbortSignal.timeout(20_000) })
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

/** PARALLEL in-page fetch of MANY tile srcs at once (the capture-speed
 *  fix, live-measured: 20 sequential round-trips — plus 20 sequential
 *  element-screenshots when fetch failed — cost 1-3 minutes per batch).
 *  ONE evaluate fans every fetch out concurrently (Promise.allSettled);
 *  the screenshot fallback then only runs for the srcs this could not get. */
async function fetchTilesB64(page: Page | null, srcs: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!page) return out
  const uniq = [...new Set(srcs.filter((s) => s && !s.startsWith('data:')))]
  if (uniq.length === 0) return out
  try {
    // WALK-ARMOR sibling: the evaluate can hang on a zombie page (context
    // closed mid-call) — cap the whole fan-out; a timeout returns what we
    // have (the per-tile screenshot fallback owns the rest).
    const pairs = (await withTimeout(
      page.evaluate(async (urls: string[]) => {
      const one = async (u: string): Promise<[string, string | null]> => {
        try {
          const res = await fetch(u, { credentials: 'include', signal: AbortSignal.timeout(20_000) })
          if (!res.ok) return [u, null]
          const blob = await res.blob()
          const b64 = await new Promise<string | null>((resolve) => {
            const fr = new FileReader()
            fr.onload = () => {
              const s = String(fr.result)
              const i = s.indexOf(',')
              resolve(i >= 0 ? s.slice(i + 1) : null)
            }
            fr.onerror = () => resolve(null)
            fr.readAsDataURL(blob)
          })
          return [u, b64]
        } catch {
          return [u, null]
        }
      }
      const settled = await Promise.allSettled(urls.map(one))
      return settled.map((r) => (r.status === 'fulfilled' ? r.value : (['', null] as [string, null])))
    }, uniq),
      45_000,
      'the parallel image fetch fan-out',
      { killOnTimeout: true }
    )) as Array<[string, string | null]>
    for (const [u, b64] of pairs ?? []) if (u && b64 && b64.length > 3000) out.set(u, b64)  } catch {
    /* page closed mid-fan-out — the per-tile fallback handles the rest */
  }
  return out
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
    console.log(`[flow-bridge] SIMULATION batch — ${job.ids.length} placeholder image(s), no browser (${jobId ?? 'memory'})`)
    for (const id of job.ids) {
      if (job.stopped) break
      const t = S.tasks.get(id)
      if (!t || t.status === 'done' || t.status === 'error') continue
      t.status = 'running'
      if (jobId) q.itemSubmitted(id)
      // SIM HEARTBEAT: the enqueue zombie gate reads aliveAt — without this
      // touch a slow-but-healthy sim batch looks dead after 120s and gets
      // falsely aborted (live-observed 2026-10: 20-item sim batch, zero
      // items settled, aborted at 301s while the engine held the mutex).
      job.aliveAt = Date.now()
      try {
        // Per-item watchdog: runSimulation is internally bounded (sleep +
        // 30s ffmpeg timeout) but a wedged ffmpeg spawn must never freeze
        // the whole engine loop — cap each item at 90s and fail it honestly.
        await withTimeout(runSimulation(t), 90_000, `simulation image ${id}`, {
          killOnTimeout: false
        })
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

    // ── AGENT-BATCH ENGINE (Task 39) — the user's own manual workflow,
    // automated: block-paste N prompts into the Flow Agent input, press the
    // white Agent button ONCE, scroll-wait for every image, capture (fetch
    // + screenshot fallback), retry broken tiles, Back, next batch. Enabled
    // via agent-config (app Settings card / selectors.json defaults); when
    // disabled the battle-tested rapid-fire engine below runs unchanged.
    const agentCfg = getAgentConfig()
    if (agentCfg.enabled && agentCfg.projectUrl) {
      await runAgentBatches(job, agentCfg, S.page, agentCfg.projectUrl)
    } else {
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
    } // end of the rapid-fire (non-agent) branch
    job.phase = 'done'
    if (jobId) q.finishJob(jobId, 'done')
    const done = job.ids.filter((id) => S.tasks.get(id)?.status === 'done').length
    console.log(`[flow-bridge] batch DONE — ${done}/${job.ids.length} images in ${Math.round((Date.now() - job.startedAt) / 1000)}s`)
  } catch (err) {
    job.phase = 'error'
    job.error = err instanceof Error ? err.message : String(err)
    // HONEST LOGIN: a login-required death must also beat the URL
    // classifier (same rule as abortAgentJobDead above).
    if (/login required|session ended|may not be secure/i.test(job.error)) markLoginDeath()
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
    if (jobId) S.agentProgress?.delete(jobId)
    S.batch = null // the next batch may start immediately
  }
}

// ─── AGENT-BATCH ENGINE (Task 39) ─────────────────────────────────────────────
//
// The user's own manual Flow workflow, automated end-to-end (STEP 1/2/3 of the
// Google Flow agent spec):
//
//   STEP 1  — chunk the run's prompts into batches of `batchSize` (default 20).
//   STEP 2  — per batch:
//               open flow.google.com/project/{id} fresh
//               open the agent settings gear → Confirm=Never · 16:9 ·
//                 "Nano Banana 2 Lite" → Save   (all values configurable)
//               paste the WHOLE BLOCK into the Agent input (one prompt/line)
//               press the white Agent button ONCE
//               scroll-wait until every image of the batch renders (no broken
//                 tiles — lazy-load defeated by progressive scrolling)
//               capture each image (in-page fetch first; ELEMENT-SCREENSHOT
//                 fallback — the user's Chrome-extension technique — for
//                 CORS/protected URLs)
//               per-image retry: re-submit the single prompt of a broken tile
//               write {downloadRoot}/flow-batch-{n}/001.png… with sequence
//                 mapping back to the run's image slots
//               press Back → next batch
//   STEP 3  — all progress is per-item in the SQLite queue + a live `batches`
//             label ("Batch 2 of 6: generating images 21-40 via Google Flow…")
//             reported through GET /api/v2/job/:id.
//
// The engine is page-parameterized so POOL users (their own Google account
// Chromium) run the identical flow. All selectors live in selectors.json —
// nothing is hardcoded; the offline mock (GET /mock) exercises every branch.

interface AgentTileSnapshot {
  tileId: string
  status: 'ok' | 'broken' | 'pending'
  src: string
  domIndex: number
  /** The tile's own description text (2026-09 UI renders the agent-reworded
   *  prompt next to each image — the KEY to prompt↔image matching, because
   *  tiles land in COMPLETION order, NOT prompt order). */
  desc?: string
}


// ── PROMPT↔TILE MATCHING (the "kon c images otha k add kar din" fix) ────────
// Live-observed 2026-09: fresh tiles land in COMPLETION order, NOT prompt
// order (E2E: prompts [balloon, sailboat, pancakes] landed [pancakes,
// balloon, sailboat] — every image matched SOME prompt but slot N held the
// WRONG one). The UI renders the agent-reworded prompt as each tile's
// description text — token overlap between the tile description and the
// batch's prompts identifies the right pairing deterministically.
const MATCH_STOPWORDS = new Set([
  'the', 'and', 'with', 'over', 'from', 'this', 'that', 'image', 'photo',
  'style', 'a', 'an', 'of', 'on', 'in', 'at', 'for', 'into', 'scene',
  'favorite', 'redo', 'more_vert', 'more', 'vert', 'image', 'icon',
  'digital', 'painting', 'illustration', 'art'
])

function matchTokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !MATCH_STOPWORDS.has(w))
}

/** Fuzzy token pair: exact, or prefix ("stickman" matches "stick" — the
 *  agent's reworded descriptions shorten the prompt's words). */
function tokenHit(a: string, b: string): boolean {
  if (a === b) return true
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  return s.length >= 4 && l.startsWith(s)
}

/** Best-effort prompt index for each fresh tile. PARTIAL mappings count:
 *  confidently-matched tiles get their exact prompt; the REMAINING tiles
 *  fall back to relative DOM order over the remaining prompts (better than
 *  the all-or-nothing rule, which degraded whole 20-image batches to pure
 *  completion order when a single desc was too short). Returns null only
 *  when nothing about the batch is matchable (no descs at all). */
function matchTilesToPrompts(
  tiles: AgentTileSnapshot[],
  prompts: string[]
): Array<number | null> | null {
  if (tiles.length === 0 || prompts.length === 0) return null
  if (tiles.some((t) => !t.desc || t.desc.trim().length < 6)) {
    // some tile has no description — DOM-order for the whole batch
    return tiles.some((t) => t.desc && t.desc.trim().length >= 6) ? tiles.map((_, i) => i) : null
  }
  const promptTokens = prompts.map((p) => matchTokens(p))
  if (promptTokens.some((pt) => pt.length === 0)) return tiles.map((_, i) => i)
  // score every (tile, prompt) pair — normalized fuzzy token overlap
  const pairs: Array<{ t: number; p: number; score: number }> = []
  for (let ti = 0; ti < tiles.length; ti++) {
    const dt = matchTokens(tiles[ti].desc ?? '')
    for (let pi = 0; pi < prompts.length; pi++) {
      let hit = 0
      for (const w of dt) if (promptTokens[pi].some((x) => tokenHit(w, x))) hit++
      const score = hit / Math.max(1, Math.sqrt(promptTokens[pi].length * Math.max(1, dt.length)))
      pairs.push({ t: ti, p: pi, score })
    }
  }
  pairs.sort((a, b) => b.score - a.score)
  const tileToPrompt: Array<number | null> = tiles.map(() => null)
  const usedPrompt = new Set<number>()
  for (const pair of pairs) {
    if (pair.score < 0.1) break // below the confidence floor — stop assigning
    if (tileToPrompt[pair.t] !== null || usedPrompt.has(pair.p)) continue
    tileToPrompt[pair.t] = pair.p
    usedPrompt.add(pair.p)
  }
  // PARTIAL: unassigned tiles take the unassigned prompts in relative DOM
  // order (the batch's remaining images are at least from THIS batch).
  const leftoverPrompts = prompts.map((_, i) => i).filter((i) => !usedPrompt.has(i))
  let li = 0
  for (let ti = 0; ti < tiles.length && li < leftoverPrompts.length; ti++) {
    if (tileToPrompt[ti] === null) {
      tileToPrompt[ti] = leftoverPrompts[li]
      li++
    }
  }
  return tileToPrompt
}

/** Single-pair check: does this tile's description answer this prompt?
 *  (Used by the RECOVERY-first retry path — a "broken" tile that finished
 *  loading is matched to its item without re-submitting.) Requires ≥3 shared
 *  significant tokens or ≥40% of the prompt's tokens. */
function descMatchesPrompt(desc: string, prompt: string): boolean {
  if (!desc || desc.trim().length < 6) return false
  const dt = matchTokens(desc)
  const pt = matchTokens(prompt)
  if (dt.length === 0 || pt.length === 0) return false
  let hit = 0
  for (const w of dt) if (pt.some((x) => tokenHit(w, x))) hit++
  return hit >= Math.min(3, Math.max(1, Math.ceil(pt.length * 0.4)))
}

/** Click the first element whose visible text / aria-label / title matches. */
async function agentClickByText(page: Page, texts: string[], selector = 'button, a, [role="button"]'): Promise<boolean> {
  const lower = texts.map((t) => t.toLowerCase())
  try {
    const found = (await page.evaluate(
      ({ sel, lowerTexts }) => {
        const nodes = Array.from(document.querySelectorAll(sel))
        for (const node of nodes) {
          const el = node as HTMLElement
          if (!(el.offsetParent || el.getClientRects().length)) continue // invisible
          const label = `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.toLowerCase()
          if (lowerTexts.some((t) => label.includes(t))) {
            el.click()
            return true
          }
        }
        return false
      },
      { sel: selector, lowerTexts: lower }
    )) as boolean
    return found === true
  } catch {
    return false
  }
}

/** Wait for the Angular grid (cdk-virtual-scroll-viewport) to actually
 *  RENDER after page.goto — the SPA takes 2-5s and a fixed 1200ms sleep
 *  races it (live-observed: the known-walk then collected 0 tiles, every
 *  OLD tile looked "fresh", and the engine captured STALE images from
 *  previous batches). Resolves when the viewport exists AND either shows
 *  at least one tile img or reports the empty state (class is-empty). */
async function uiWaitForGrid(page: Page, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const ready = await page
      .evaluate(
        (sel: string) => {
          const vp = document.querySelector(sel)
          if (!vp) return false
          const cls = vp.getAttribute('class') || ''
          if (/is-empty/.test(cls)) return true
          return vp.querySelectorAll('img').length > 0
        },
        selStr('uiTileViewportSelector', 'cdk-virtual-scroll-viewport')
      )
      .catch(() => false)
    if (ready || Date.now() > deadline) return
    await sleep(400)
  }
}

/** Toggle the composer into AGENT mode (2026-09 UI): an exact-text "Agent"
 *  button. Agent mode is detected by its control set (aria "Agent
 *  instructions" / exact "Settings" tune button); normal mode shows the
 *  aria "Settings trigger" pill ("Video · 360p · 8s …"). Toggling twice
 *  would flip back to video mode, so the state is DETECTED first. */
async function uiEnsureAgentMode(page: Page): Promise<boolean> {
  const inAgentMode = await page
    .evaluate(
      ({ signals, normalSignals }: { signals: string[]; normalSignals: string[] }) => {
        const controls = Array.from(document.querySelectorAll('button, [role="button"], [aria-label]'))
          .map((b) => `${b.getAttribute('aria-label') || ''}`)
          .filter(Boolean)
        const hasAgent = signals.some((s) => controls.some((c) => c.toLowerCase() === s.toLowerCase()))
        const hasNormal = normalSignals.some((s) => controls.some((c) => c.toLowerCase().includes(s.toLowerCase())))
        return hasAgent && !hasNormal
      },
      { signals: selList('uiAgentModeSignals'), normalSignals: selList('uiNormalModeSignals') }
    )
    .catch(() => false)
  if (inAgentMode) return true
  const toggled = await page
    .evaluate((exactTexts: string[]) => {
      for (const node of Array.from(document.querySelectorAll('button, [role="button"]'))) {
        const el = node as HTMLElement
        if (!(el.offsetParent || el.getClientRects().length)) continue
        const text = (el.textContent || '').trim().toLowerCase()
        if (exactTexts.some((t) => text === t)) {
          el.click()
          return true
        }
      }
      return false
    }, selList('uiAgentToggleExactTexts').map((t) => t.toLowerCase()))
    .catch(() => false)
  if (toggled) await sleep(2000)
  return toggled
}

/** Apply the Agent settings (2026-09 UI): the tune button (aria "Settings")
 *  opens the Agent settings popover — Confirm before generating = Never,
 *  Image default aspect 16:9, scale x1, model from config. Every knob is
 *  best-effort (Flow's defaults are already 16:9 / x1 / Nano Banana 2 Lite
 *  when the config matches). Returns a short description of what applied. */
async function agentApplySettings(page: Page, cfg: AgentConfig): Promise<void> {
  if (!uiEnsureAgentMode(page)) {
    console.warn('[flow-bridge] agent: Agent mode toggle not found — continuing with the composer defaults (non-fatal)')
    return
  }
  // Open the tune popover (aria-label exactly "Settings" — NOT "Settings trigger").
  const opened = await page
    .evaluate((aria: string) => {
      for (const node of Array.from(document.querySelectorAll('button, [role="button"]'))) {
        const el = node as HTMLElement
        if (!(el.offsetParent || el.getClientRects().length)) continue
        if ((el.getAttribute('aria-label') || '').trim() === aria) {
          el.click()
          return true
        }
      }
      return false
    }, selStr('uiTuneButtonAria', 'Settings'))
    .catch(() => false)
  if (!opened) {
    console.warn('[flow-bridge] agent: settings (tune) button not found — Flow defaults stand (non-fatal)')
    return
  }
  await sleep(1800)

  const knobs: Array<{ texts: string[]; what: string }> = [
    // Confirm before generating = Never — the automation must never sit on a
    // confirmation dialog (config default "Never").
    { texts: selList('uiAgentConfirmNeverTexts'), what: `Confirm=${cfg.confirmMode}` },
    { texts: selList('uiAgentAspectTexts'), what: `Aspect=${cfg.aspectRatio}` },
    { texts: selList('uiAgentScaleTexts'), what: 'Scale=x1' }
  ]
  const applied: string[] = []
  for (const knob of knobs) {
    if (!knob.texts.length) continue
    const done = await page
      .evaluate(
        (texts: string[]) => {
          const vis = (el: Element) => !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
          // Find the element whose EXACT text matches, then click the nearest
          // clickable ancestor (Material radios wrap their label in spans —
          // clicking the span's radio host is what toggles them).
          const all = Array.from(document.querySelectorAll('*')).filter(vis)
          const exact = all.find((el) => {
            // only leaf-ish nodes (a container with all the panel text would match everything)
            const own = Array.from(el.childNodes)
              .filter((n) => n.nodeType === 3)
              .map((n) => n.textContent?.trim())
              .join(' ')
            const total = (el.textContent || '').trim()
            if (total !== texts[0]) return false
            return own.length === 0 || own === texts[0] || el.children.length === 0 || (el.textContent || '').trim().length < 40
          })
          if (!exact) return false
          const clickable = exact.closest(
            'mat-radio-button, [role="radio"], [role="option"], [role="menuitem"], button, label, [class*="option" i], [class*="radio" i]'
          )
          ;(clickable ?? exact).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
          return true
        },
        knob.texts.map((t) => t.toLowerCase())
      )
      .catch(() => false)
    if (done) applied.push(knob.what)
    await sleep(500)
  }
  // Model: open the model dropdown and pick the configured model (best effort).
  try {
    const modelPicked = await page
      .evaluate((model: string) => {
        const vis = (el: Element) => !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
        const triggers = Array.from(document.querySelectorAll('button, [role="button"], [role="combobox"]')).filter(vis)
        const trig = triggers.find((b) => (b.textContent || '').toLowerCase().includes(model.toLowerCase()))
        const target = trig ?? triggers.find((b) => /arrow_drop_down|model/i.test(b.textContent || ''))
        if (!target) return false
        ;(target as HTMLElement).click()
        return true
      }, cfg.model)
      .catch(() => false)
    if (modelPicked) {
      await sleep(900)
      const chosen = await agentClickByText(page, [cfg.model], '[role="option"], [role="menuitem"], [class*="option" i]')
      if (chosen) applied.push(`Model=${cfg.model}`)
    }
  } catch {
    /* one knob missing must never kill the batch */
  }
  // CLOSE the settings PANEL (2026-09 UI: it is a persistent right-side
  // sheet with a "Save" button — while it is open the composer is NOT in
  // the DOM at all (live-observed: submit failed with "composer not
  // found"). The success condition is the COMPOSER being visible again;
  // try Save → Escape → the panel's own back arrow (right-side x position —
  // never the project-wide top-left Back that leaves the project).
  for (let attempt = 0; attempt < 4; attempt++) {
    const composerVisible = await page
      .evaluate(
        (sels: string[]) => {
          for (const sel of sels) {
            for (const el of Array.from(document.querySelectorAll(sel))) {
              if ((el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length) return true
            }
          }
          return false
        },
        selList('uiComposerSelectors')
      )
      .catch(() => false)
    if (composerVisible) break
    // 1) the panel's "Save" button (commits the knobs, closes the sheet)
    const saved = await page
      .evaluate(() => {
        const vis = (el: Element) => !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
        for (const b of Array.from(document.querySelectorAll('button, [role="button"]')).filter(vis)) {
          const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase()
          const text = (b.textContent || '').trim().toLowerCase()
          if (text === 'save' || aria === 'save') {
            ;(b as HTMLElement).click()
            return true
          }
        }
        return false
      })
      .catch(() => false)
    if (!saved) {
      // 2) Escape
      try {
        await page.keyboard.press('Escape')
      } catch {
        /* non-fatal */
      }
    }
    await sleep(900)
    // 3) re-check; last resort — the panel's back arrow (right 40% of the page)
    const stillHidden = await page
      .evaluate(
        (sels: string[]) => {
          for (const sel of sels) {
            for (const el of Array.from(document.querySelectorAll(sel))) {
              if ((el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length) return false
            }
          }
          return true
        },
        selList('uiComposerSelectors')
      )
      .catch(() => true)
    if (stillHidden) {
      await page
        .evaluate(() => {
          const vis = (el: Element) => !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
          const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(vis) as HTMLElement[]
          for (const b of buttons) {
            const r = b.getBoundingClientRect()
            const rightSide = r.width > 0 && r.left > window.innerWidth * 0.6
            const aria = (b.getAttribute('aria-label') || '').toLowerCase()
            const text = (b.textContent || '').trim().toLowerCase()
            if (rightSide && (aria.includes('back') || text === 'arrow_back' || text === '←')) {
              b.click()
              return true
            }
          }
          return false
        })
        .catch(() => false)
      await sleep(800)
    }
  }
  // MODEL VERIFICATION (owner complaint 2026-09-08: "ab to yeh videos bana
  // ne lag gaya" — the run started producing VIDEOS). Flow's NORMAL-mode
  // composer defaults to a VIDEO engine ("Video · 360p · 8s" pill); if the
  // image-model pick above silently failed (dropdown not found / renamed),
  // every batch generates VIDEO TILES instead of images. One retry + an
  // honest log line: the office feed can say exactly what happened.
  try {
    const modelKey = cfg.model.trim().split(/\s+/).slice(0, 2).join(' ').toLowerCase() // "nano banana"
    if (modelKey.length >= 4) {
      const visible = (): Promise<boolean> =>
        page
          .evaluate((key: string) => {
            const vis = (el: Element) =>
              !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
            return Array.from(document.querySelectorAll('button, [role="button"], [class*="pill" i], span'))
              .filter(vis)
              .some((el) => ((el.textContent || '') as string).toLowerCase().includes(key))
          }, modelKey)
          .catch(() => false)
      if (!(await visible())) {
        console.warn(
          `[flow-bridge] agent: model "${cfg.model}" NOT visible after settings — retrying the pick once (video-model risk)`
        )
        // One retry: re-open the tune popover and re-run the model pick only.
        const reopened = await page
          .evaluate((aria: string) => {
            for (const node of Array.from(document.querySelectorAll('button, [role="button"]'))) {
              const el = node as HTMLElement
              if (!(el.offsetParent || el.getClientRects().length)) continue
              if ((el.getAttribute('aria-label') || '').trim() === aria) {
                el.click()
                return true
              }
            }
            return false
          }, selStr('uiTuneButtonAria', 'Settings'))
          .catch(() => false)
        if (reopened) {
          await sleep(1600)
          try {
            const again = await page
              .evaluate((model: string) => {
                const vis = (el: Element) =>
                  !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
                const triggers = Array.from(
                  document.querySelectorAll('button, [role="button"], [role="combobox"]')
                ).filter(vis)
                const trig =
                  triggers.find((b) => (b.textContent || '').toLowerCase().includes(model.toLowerCase())) ??
                  triggers.find((b) => /arrow_drop_down|model/i.test(b.textContent || ''))
                if (!trig) return false
                ;(trig as HTMLElement).click()
                return true
              }, cfg.model)
              .catch(() => false)
            if (again) {
              await sleep(900)
              const chosen = await agentClickByText(page, [cfg.model], '[role="option"], [role="menuitem"], [class*="option" i]')
              if (chosen) applied.push(`Model(retry)=${cfg.model}`)
            }
          } catch {
            /* non-fatal */
          }
          // close the panel again (Save / Escape)
          for (let attempt = 0; attempt < 3; attempt++) {
            const composerBack = await page
              .evaluate(() => {
                const vis = (el: Element) =>
                  !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
                for (const b of Array.from(document.querySelectorAll('button, [role="button"]')).filter(vis)) {
                  const text = (b.textContent || '').trim().toLowerCase()
                  const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase()
                  if (text === 'save' || aria === 'save') {
                    ;(b as HTMLElement).click()
                    return true
                  }
                }
                return false
              })
              .catch(() => false)
            if (!composerBack) {
              try {
                await page.keyboard.press('Escape')
              } catch {
                /* non-fatal */
              }
            }
            await sleep(900)
            const ok = await page
              .evaluate(
                (sels: string[]) => {
                  for (const sel of sels) {
                    for (const el of Array.from(document.querySelectorAll(sel))) {
                      if ((el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length)
                        return true
                    }
                  }
                  return false
                },
                selList('uiComposerSelectors')
              )
              .catch(() => true)
            if (ok) break
          }
        }
        const verified = await visible()
        console.log(
          verified
            ? `[flow-bridge] agent: model "${cfg.model}" now visible — image engine confirmed`
            : `[flow-bridge] agent: WARNING — model "${cfg.model}" still not visible; Flow's own default engine will run this batch`
        )
      }
    }
  } catch {
    /* verification must never kill the batch */
  }
  console.log(
    `[flow-bridge] agent settings: ${applied.length ? applied.join(' · ') : 'no knobs matched'} (tune panel closed via Save/Escape)`
  )
}

/** Paste a whole block of prompts (one per line) into the composer and press
 *  the real submit (2026-09 UI): ProseMirror contenteditable + the circular
 *  "Start generation" button (aria-label). The OLD text-matched submit path
 *  ("agent"/"generate" text buttons) CLICKED THE AGENT MODE TOGGLE by
 *  mistake — toggling the mode but never submitting — which is exactly the
 *  zero-tiles failure the owner reported. Submisssion is verified by
 *  re-reading the composer text before the button press. */
async function agentSubmitBlock(page: Page, prompts: string[]): Promise<boolean> {
  // Agent mode first (block paste + one image per line). When the toggle is
  // not found (offline mock / older UI), fall back to the ORIGINAL
  // box-selector path so the mock engine tests keep working.
  const agentMode = await uiEnsureAgentMode(page)
  let focused = false
  if (agentMode) {
    // Wait for the composer to actually RENDER (the settings panel may have
    // just closed; the SPA re-mounts the bottom bar) — up to 6s.
    for (let w = 0; w < 15 && !focused; w++) {
      focused = await page
        .evaluate((boxSels: string[]) => {
          for (const sel of boxSels) {
            for (const box of Array.from(document.querySelectorAll(sel))) {
              const el = box as HTMLElement
              if (el.offsetParent || el.getClientRects().length) {
                el.focus()
                return true
              }
            }
          }
          return false
        }, selList('uiComposerSelectors'))
        .catch(() => false)
      if (!focused) await sleep(400)
    }
  } else {
    // OLD PATH: any visible box from the legacy agentBoxSelectors.
    const box = await firstVisible(page, selList('agentBoxSelectors'), 6000).catch(() => null)
    if (box) {
      try {
        await box.click({ timeout: 4000 })
        focused = true
      } catch {
        focused = true // keyboard path still works
      }
    }
  }
  if (!focused) return false
  try {
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Delete')
    // insertText handles multi-line blocks natively (fill() can mangle \n in
    // contenteditable boxes).
    await page.keyboard.insertText(prompts.join('\n'))
  } catch {
    return false
  }
  await sleep(selNum('agentScrollSettleMs', 350))

  // Verify the block actually landed in the composer before submitting.
  const composerText = await page
    .evaluate(() => {
      const boxes = Array.from(document.querySelectorAll('.ProseMirror, [contenteditable="true"], textarea'))
      const box = boxes.find((b) => (b as HTMLElement).offsetParent || (b as HTMLElement).getClientRects().length)
      if (!box) return ''
      return (box.textContent || (box as unknown as HTMLTextAreaElement).value || '').trim()
    })
    .catch(() => '')
  const firstPrompt = (prompts[0] ?? '').slice(0, 40).toLowerCase()
  if (!composerText || !composerText.toLowerCase().includes(firstPrompt.slice(0, 20))) {
    console.warn(
      `[flow-bridge] agent: the block did not land in the composer (read "${composerText.slice(0, 60)}") — not submitting`
    )
    return false
  }

  // Press the REAL submit: the circular button with aria-label "Start
  // generation". Text-matching is deliberately NOT used in agent mode — the
  // "Agent" pill also matches submit texts and would toggle the mode. The
  // legacy text path only runs in the fallback (mock / old UI).
  const submitted = await page
    .evaluate(
      ({ ariaContains, oldSels, oldTexts, allowText }: { ariaContains: string[]; oldSels: string[]; oldTexts: string[]; allowText: boolean }) => {
        const vis = (el: Element) => !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
        const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(vis) as HTMLElement[]
        // 1) NEW UI: aria-label match ("Start generation" / "Generate").
        for (const b of buttons) {
          const aria = (b.getAttribute('aria-label') || '').toLowerCase()
          if (aria && ariaContains.some((t) => aria.includes(t))) {
            b.click()
            return 'aria:' + aria
          }
        }
        // 2) OLD UI / mock: submit button selectors (type=submit etc.).
        // NEVER click the settings GEAR: `button[aria-label*='Agent' i]`
        // matches BOTH the submit ("Agent") and the gear ("Agent
        // settings") — DOM order put the gear FIRST (live-observed E2E:
        // the submit "succeeded", the settings panel popped open instead,
        // zero tiles ever rendered). Skip settings/gear/back/cancel aria.
        for (const sel of oldSels) {
          for (const b of Array.from(document.querySelectorAll(sel))) {
            if (!vis(b)) continue
            const aria = (b.getAttribute('aria-label') || '').toLowerCase()
            if (/settings|gear|back|cancel|close/.test(aria)) continue
            ;(b as HTMLElement).click()
            return 'sel:' + sel
          }
        }
        // 3) LEGACY text path (mock/old UI ONLY — never in agent mode).
        if (allowText) {
          const skip = /settings|gear|back|cancel|close|help|menu/i
          for (const b of buttons) {
            const label = `${b.textContent || ''} ${b.getAttribute('aria-label') || ''}`.toLowerCase()
            if (skip.test(label)) continue
            if (oldTexts.some((t) => label.includes(t))) {
              b.click()
              return 'text:' + label.slice(0, 30)
            }
          }
        }
        // 4) Keyboard fallback (Enter submits in the old chat composer).
        return null
      },
      {
        ariaContains: selList('uiSubmitAriaContains'),
        oldSels: selList('agentSubmitSelectors'),
        oldTexts: selList('agentSubmitTexts').map((t) => t.toLowerCase()),
        allowText: !agentMode
      }
    )
    .catch(() => null)
  if (!submitted) {
    try {
      await page.keyboard.press('Enter')
    } catch {
      return false
    }
  }
  await sleep(600)
  return true
}

/** VIRTUAL-SCROLL-SAFE tile collection (2026-09 UI, live-observed bug):
 *  the Flow grid virtualizes tiles — a static DOM query only sees the
 *  current render window. The engine's "known tiles before submit"
 *  snapshot therefore MISSED tiles below the fold, and those OLD tiles
 *  looked "fresh" when the scroll pass rendered them — the engine then
 *  captured STALE images (E2E: a giraffe/fire-truck/chessboard batch
 *  returned pancake/sailboat/balloon images from the PREVIOUS run).
 *  This collector WALKS the entire scroll range, unioning every tile
 *  (new-UI img + old-UI [data-tile-id]) seen at ANY position, plus the
 *  failed-generation texts, then parks the scroll back at TOP (where the
 *  newest batch prepends). `knownSrcs`/`wantFresh` enable an early stop
 *  once enough fresh tiles have been seen (the wait loop's fast path). */
async function agentScrollCollect(
  page: Page,
  opts: { knownSrcs?: Set<string>; wantFresh?: number; maxPx?: number } = {}
): Promise<{ tiles: AgentTileSnapshot[]; failedTexts: string[]; softFailedTexts: string[]; walkedMs: number; timedOut?: boolean }> {
  // WALK ARMOR (live-observed 2026-09-08): the page.evaluate below can HANG
  // — for minutes on a live page (CDP pile-up) and FOREVER on a zombie page
  // (context closed mid-evaluate: the engine then sat in 'submitting' with
  // zero progress until the stall watchdog). EVERY walk is now capped at
  // walkTimeoutMs; a true timeout kills the wedged browser (the next
  // ensureBrowser relaunches fresh) and returns an honest empty walk.
  const walkTimeoutMs = Math.max(10_000, selNum("agentWalkTimeoutMs", 30_000)) // v6
  const capped = typeof opts.maxPx === 'number' && opts.maxPx > 0
  const stepPxRaw = Math.max(200, selNum('agentScrollStepPx', 600))
  const step = capped ? stepPxRaw * 2 : stepPxRaw
  const settleRaw = Math.max(100, selNum('agentScrollSettleMs', 350))
  const settle = capped ? Math.min(150, settleRaw) : settleRaw
  try {
    return await withTimeout(agentScrollCollectRaw(page, opts, capped, step, settle), walkTimeoutMs, 'the tile walk', {
      killOnTimeout: true
    })
  } catch {
    console.warn(`[flow-bridge] agent walk ARMORED: timed out after ${walkTimeoutMs}ms — returning an empty walk (the browser relaunches on next use)`)
    return { tiles: [], failedTexts: [], softFailedTexts: [], walkedMs: walkTimeoutMs, timedOut: true }
  }
}

async function agentScrollCollectRaw(
  page: Page,
  opts: { knownSrcs?: Set<string>; wantFresh?: number; maxPx?: number },
  capped: boolean,
  step: number,
  settle: number
): Promise<{ tiles: AgentTileSnapshot[]; failedTexts: string[]; softFailedTexts: string[]; walkedMs: number }> {
  // CAPPED WALK (the 71-minute crawl fix, live-measured: the full-grid walk
  // took ~105s at 466 tiles and ran at EVERY poll + every batch start).
  // Flow prepends the newest batch at the TOP (selectors.json ground
  // truth), so a top-region walk sees every fresh tile; the accumulated
  // known set only has to cover the same depth. maxPx caps the walk.
  const startedAt = Date.now()
  const empty = { tiles: [] as AgentTileSnapshot[], failedTexts: [] as string[], softFailedTexts: [] as string[], walkedMs: 0 }
  try {
    const raw = (await page.evaluate(
      async ({
        imgSel,
        viewportSel,
        failedPatterns,
        softPatterns,
        knownList,
        wantFresh,
        stepPx,
        settleMs,
        maxPx
      }: {
        imgSel: string
        viewportSel: string
        failedPatterns: string[]
        softPatterns: string[]
        knownList: string[]
        wantFresh: number
        stepPx: number
        settleMs: number
        maxPx: number
      }) => {
        const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
        const known = new Set(knownList)
        const seen = new Map<string, { tileId: string; src: string; w: number; desc: string; ok: boolean }>()
        const failedTexts: string[] = []
        const softFailedTexts: string[] = []

        const tileDesc = (im: HTMLImageElement): string => {
          let el: Element | null = im
          for (let d = 0; d < 6 && el; d++, el = el.parentElement) {
            const t = (el.textContent || '').trim().replace(/\s+/g, ' ')
            if (t.length > 8 && t.length < 220) {
              return t.replace(/^(favorite|redo|more_vert|image|star|download|delete|edit|close|add|share)[\s]*/gi, '').trim()
            }
          }
          return ''
        }

        const harvest = (): { freshOk: number; freshTotal: number } => {
          let freshOk = 0
          let freshTotal = 0
          // NEW UI: imgs in the virtual-scroll viewport.
          for (const im of Array.from(document.querySelectorAll(imgSel)) as HTMLImageElement[]) {
            const src = im.getAttribute('src') || im.currentSrc || ''
            if (!src) continue
            const desc = tileDesc(im)
            const ok = im.complete && im.naturalWidth > 100
            const prev = seen.get(src)
            if (!prev) {
              seen.set(src, { tileId: src, src, w: im.naturalWidth, desc, ok })
            } else {
              if (ok && !prev.ok) {
                prev.ok = true
                prev.w = im.naturalWidth
              }
              if (desc && !prev.desc) prev.desc = desc
            }
            if (!known.has(src)) {
              freshTotal++
              if (ok) freshOk++
            }
          }
          // OLD UI / mock: [data-tile-id] containers.
          for (const t of Array.from(document.querySelectorAll('[data-tile-id]'))) {
            const tileId = t.getAttribute('data-tile-id') || ''
            if (!tileId || seen.has(tileId)) continue
            const im = (t as HTMLElement).querySelector('img')
            const desc = (t.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)
            if (!im) {
              seen.set(tileId, { tileId, src: '', w: 0, desc, ok: false })
              continue
            }
            const im2 = im as HTMLImageElement
            const src = im2.currentSrc || im2.getAttribute('src') || ''
            const ok = im2.complete && im2.naturalWidth > 100
            seen.set(tileId, { tileId, src, w: im2.naturalWidth, desc, ok })
            if (src && !known.has(src)) {
              freshTotal++
              if (ok) freshOk++
            }
          }
          // Failed-generation tiles (text-only, live at the top).
          // HARD patterns (uiFailedTilePatterns: "unusual activity", "not
          // been charged") = ACCOUNT-LEVEL rejections → the whole job aborts.
          // SOFT patterns (uiSoftFailedTilePatterns: "image failed to
          // generate") = single-tile failures → NORMAL, retryable per-image;
          // the live-observed over-abort killed 176 healthy items because ONE
          // tile said "Sorry, this image failed to generate."
          if (failedTexts.length === 0) {
            try {
              const vp = document.querySelector(viewportSel)
              const text = vp?.textContent || ''
              const collect = (pats: string[], sink: string[]): void => {
                for (const pat of pats) {
                  const i = text.toLowerCase().indexOf(pat.toLowerCase())
                  if (i < 0) continue
                  // Extract the SENTENCE around the pattern — Material icon
                  // ligature junk (refreshundodelete_foreverimage…) is dropped.
                  const window = text.slice(Math.max(0, i - 90), i + 260)
                  const m = /([A-Z][^.!?]{10,200}[.!?])/.exec(window)
                  const clean = (m ? m[1] : window).replace(/\s+/g, ' ').trim()
                  if (clean.length > 10) sink.push(clean)
                }
              }
              collect(failedPatterns, failedTexts)
              collect(softPatterns, softFailedTexts)
            } catch {
              /* best effort */
            }
          }
          return { freshOk, freshTotal }
        }

        const scroller =
          Array.from(document.querySelectorAll('*'))
            .filter((el) => {
              const h = el as HTMLElement
              if (h.scrollHeight - h.clientHeight <= 100) return false
              if (h === document.body || h === document.documentElement) return false
              const st = getComputedStyle(h)
              return /(auto|scroll|overlay)/.test(st.overflowY)
            })
            .sort((a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight))[0] ||
          (document.scrollingElement as HTMLElement | null)
        const root = scroller ?? (document.scrollingElement as HTMLElement)
        const max = Math.min(
          Math.max(0, root.scrollHeight - root.clientHeight),
          maxPx > 0 ? maxPx : Number.MAX_SAFE_INTEGER
        )
        let stats = harvest() // top position
        if (wantFresh > 0 && stats.freshOk >= wantFresh) {
          return { seen: Array.from(seen.values()), failedTexts, softFailedTexts, stoppedEarly: true }
        }
        for (let y = 0; y <= max; y += stepPx) {
          root.scrollTop = Math.min(y, max)
          await wait(settleMs)
          stats = harvest()
          if (wantFresh > 0 && stats.freshOk >= wantFresh) break
        }
        // Park back at TOP (the newest batch prepends there) and re-harvest.
        root.scrollTop = 0
        await wait(150)
        harvest()
        return { seen: Array.from(seen.values()), failedTexts, softFailedTexts, stoppedEarly: false }
      },
      {
        imgSel: selStr('uiTileImgSelector', 'cdk-virtual-scroll-viewport img'),
        viewportSel: selStr('uiTileViewportSelector', 'cdk-virtual-scroll-viewport'),
        failedPatterns: selList('uiFailedTilePatterns'),
        softPatterns: selList('uiSoftFailedTilePatterns'),
        knownList: [...(opts.knownSrcs ?? new Set<string>())],
        wantFresh: opts.wantFresh ?? 0,
        stepPx: step,
        settleMs: settle,
        maxPx: capped ? (opts.maxPx as number) : 0
      }
    )) as {
      seen: Array<{ tileId: string; src: string; w: number; desc: string; ok: boolean }>
      failedTexts: string[]
      softFailedTexts: string[]
      stoppedEarly: boolean
    }
    const tiles: AgentTileSnapshot[] = raw.seen.map((r, i) => ({
      tileId: r.tileId,
      src: r.src,
      domIndex: i,
      status: r.ok ? 'ok' : r.w === 0 && !r.src ? 'pending' : 'broken',
      desc: r.desc
    }))
    return { tiles, failedTexts: raw.failedTexts ?? [], softFailedTexts: raw.softFailedTexts ?? [], walkedMs: Date.now() - startedAt }
  } catch (err) {
    // Honest diagnosis (this exact swallow hid a ReferenceError that made
    // every walk look like a dead browser): one line, throttled by the
    // caller's poll cadence, is cheap and priceless.
    console.warn(
      `[flow-bridge] agent walk failed: ${err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)}`
    )
    return empty
  }
}

/** Wait until `want` new tiles land and none are still pending. Each poll is
 *  a full VIRTUAL-SCROLL-SAFE walk (agentScrollCollect) — the union of every
 *  tile seen at any scroll position — so fresh detection can never mistake a
 *  below-the-fold OLD tile for a new one. Touches the queue every 30s so the
 *  Task-35 stall watchdog never kills a legitimately slow batch (real Flow:
 *  ~10-20s per image on the fast models).
 *
 *  ZERO-PRODUCTIVITY GUARD + HONEST FAILURE DETECTION: not a single fresh
 *  tile for `agentFirstImageMs` is EITHER a dead session OR Google rejecting
 *  the generation — the walk also collects Google's rejection text ("Failed
 *  — We noticed some unusual activity…") so the caller can fail HONESTLY
 *  with the real reason instead of the old blanket (false) "dead-session"
 *  diagnosis. `job` is passed so the watchdog's stop flag interrupts the
 *  wait. */
async function agentWaitForTiles(
  page: Page,
  job: BatchJob,
  known: Set<string>,
  want: number,
  deadline: number,
  jobId: string | null = null
): Promise<{
  ok: AgentTileSnapshot[]
  broken: AgentTileSnapshot[]
  all: AgentTileSnapshot[]
  dead?: boolean
  failedText?: string
}> {
  const pollMs = Math.max(300, selNum('batchPollMs', 700))
  const firstImageMs = Math.max(20_000, selNum('agentFirstImageMs', 150_000))
  const firstImageDeadline = Date.now() + firstImageMs
  const waitStartedAt = Date.now()
  // Capped top-region walk (the 71-min crawl fix): fresh tiles PREPEND at the
  // top of Flow's grid — a 12k px walk covers ~3 batches of tiles and takes
  // ~2-4s instead of the ~105s full-grid walk the old poll paid every cycle.
  const walkMaxPx = Math.max(2000, selNum('agentWaitPollMaxPx', 12_000))
  let instantEmptyWalks = 0
  let softLogged = false
  let armoredWalks = 0 // consecutive 30s-timeout walks — the page/browser is wedged
  let lastOkCount = 0 // for the progress-based deadline extension
  for (;;) {
    if (job.stopped) return { ok: [], broken: [], all: [], dead: false } // watchdog/external stop — exit NOW
    job.aliveAt = Date.now() // heartbeat — the merge gate + zombie gate watch this
    const snap = await agentScrollCollect(page, { knownSrcs: known, wantFresh: want, maxPx: walkMaxPx })
    if (snap.timedOut) {
      // The walk's evaluate hung past the armor cap AND the browser was
      // killed — grinding more walks on the dead page object just burns 30s
      // per poll (the live-observed death spiral). Two in a row → honest
      // dead-session abort; the items rejoin via the app's hard-retry and a
      // FRESH browser+engine takes over.
      if (++armoredWalks >= 2) {
        console.warn('[flow-bridge] agent: 2 armored (wedged) walks in a row — aborting the wait honestly (fresh engine takes over)')
        return { ok: [], broken: [], all: [], dead: true }
      }
    } else {
      armoredWalks = 0
    }
    if (snap.tiles.length === 0 && snap.walkedMs < 50) {
      // The evaluate threw INSTANTLY — the browser/context is GONE (cross-run
      // cleanup closed it / it crashed). Never grind silently (the observed
      // zombie: a hung CDP call left the job 'submitting' forever while the
      // app merged +100 items into a corpse). Three in a row → honest abort.
      if (++instantEmptyWalks >= 3) {
        console.warn('[flow-bridge] agent: the browser died mid-wait (3 instant-empty walks) — aborting the batch honestly')
        return { ok: [], broken: [], all: [], dead: true }
      }
    } else {
      instantEmptyWalks = 0
    }
    const fresh = snap.tiles.filter((t) => t.tileId && !known.has(t.tileId))
    const ok = fresh.filter((t) => t.status === 'ok')
    const broken = fresh.filter((t) => t.status === 'broken')
    const pending = fresh.length - ok.length - broken.length
    // PRODUCTIVITY TELEMETRY: tell the scheduler's zero-image rule how many
    // ok tiles the wait has SEEN — a slow-but-working generation (1 img/40s,
    // live-observed on the real Flow) must not be killed at 300s when its
    // images are visibly landing.
    if (jobId && ok.length > 0) {
      const prog = S.agentProgress?.get(jobId)
      if (prog && (prog.seenTiles ?? 0) < ok.length) {
        prog.seenTiles = ok.length
        S.agentProgress?.set(jobId, prog)
      }
    }
    // PROGRESS-BASED DEADLINE EXTENSION: every newly-landed ok tile buys the
    // batch more time (Google generates at its own pace). No tiles → the
    // original deadline stands (honest aborts keep working).
    if (ok.length > lastOkCount) {
      lastOkCount = ok.length
      deadline = Math.max(deadline, Date.now() + 120_000)
      if (jobId) q.touchJobProgress(jobId)
    }
    // DEBUG: one line per ~30s so the walk's actual view is visible.
    if (Date.now() - waitStartedAt > 30_000 && Date.now() % 30_000 < 3_300) {
      console.log(
        `[flow-bridge] agent wait debug — fresh=${fresh.length} ok=${ok.length} pending=${pending}, walkedMs=${snap.walkedMs}`
      )
    }
    // SOFT single-tile failures ("Sorry, this image failed to generate.")
    // are NORMAL and retryable per-image — log once per wait, never abort.
    if (snap.softFailedTexts.length > 0 && !softLogged) {
      softLogged = true
      console.warn(
        `[flow-bridge] agent: a tile failed on Google's side ("${snap.softFailedTexts[0].slice(0, 90)}") — the per-image retry path owns it`
      )
    }
    // FEED THE WATCHDOG ON EVERY WALK: each agentScrollCollect is REAL WORK
    // (a full virtual-scroll walk of the live grid — up to 26s on a large
    // project). The old 30s-gap touch rule starved during long walks and the
    // scheduler's stall watchdog killed LIVE batches as "engine silent"
    // (live-observed: batch 2 died at 150s mid-retry while 20 images were
    // captured).
    if (jobId) q.touchJobProgress(jobId)
    if (fresh.length >= want && pending === 0) return { ok, broken, all: fresh }
    if (Date.now() > deadline) return { ok, broken, all: fresh } // capture what landed; retry the rest
    if (fresh.length === 0) {
      // HONEST FAILURE DETECTION (2026-09 UI): Google renders rejected
      // generations as text tiles ("Failed — unusual activity…"). Report
      // Google's own words — NOT "session ended".
      if (snap.failedTexts.length > 0) {
        const text = snap.failedTexts[0].slice(0, 200)
        console.warn(`[flow-bridge] agent: generation REJECTED by Google Flow — "${text}"`)
        return { ok: [], broken: [], all: [], failedText: text }
      }
      if (Date.now() > firstImageDeadline) {
        console.warn(
          `[flow-bridge] agent: ZERO tiles after ${Math.round((Date.now() - waitStartedAt) / 1000)}s — dead-session signature, aborting the wait`
        )
        return { ok: [], broken: [], all: [], dead: true }
      }
    }

    await sleep(pollMs)
  }
}

/** Capture one tile: in-page byte fetch FIRST (the 2026-09 img src attribute
 *  is a SAME-ORIGIN /asb/… URL — fetch works, unlike the signed CDN
 *  currentSrc which CORS-blocks); element-screenshot fallback (works even
 *  for CORS/protected URLs). The OLD data-tile-id lookup is kept for the
 *  offline mock. */
async function agentCaptureTile(
  page: Page,
  tile: AgentTileSnapshot
): Promise<{ b64: string; ext: string; viaScreenshot: boolean } | null> {
  if (tile.src && !tile.src.startsWith('data:')) {
    const b64 = await fetchImageB64(page, tile.src)
    if (b64 && b64.length > 3000) {
      return { b64, ext: sniffImageExt(b64), viaScreenshot: false }
    }
  }
  // Screenshot fallback: locate the tile's <img> element and capture it.
  try {
    // NEW UI: match by src attribute (identity used by the snapshot).
    const handle = await page.evaluateHandle(
      ({ src, tileId }: { src: string; tileId: string }) => {
        const imgs = Array.from(document.querySelectorAll('cdk-virtual-scroll-viewport img'))
        if (src) {
          const bySrc = imgs.find((im) => (im.getAttribute('src') || '') === src || (im as HTMLImageElement).currentSrc === src)
          if (bySrc) return bySrc
        }
        // OLD UI / mock: [data-tile-id] container's img.
        const old = Array.from(document.querySelectorAll('[data-tile-id]')).find(
          (t) => t.getAttribute('data-tile-id') === tileId
        )
        return old?.querySelector('img') ?? null
      },
      { src: tile.src, tileId: tile.tileId }
    )
    const img = handle.asElement()
    if (img) {
      await img.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {})
      await sleep(80)
      const buf = (await img.screenshot({ timeout: 3000 })) as Buffer
      if (buf && buf.length >= 2000) {
        return { b64: buf.toString('base64'), ext: 'png', viaScreenshot: true }
      }
    }
  } catch {
    /* fall through to null */
  }
  return null
}

/** Press Back after a batch (the spec's STEP 2h). */
async function agentGoBack(page: Page): Promise<boolean> {
  try {
    const back = await firstVisible(page, selList('backButtonSelectors'), 2500)
    if (back) {
      await back.click({ timeout: 2500 })
      return true
    }
  } catch {
    /* text path below */
  }
  return agentClickByText(page, selList('backButtonTexts'))
}

/** FRESH PROJECT PER JOB (owner rule 2026-09-08: "flow agents purani history
 *  use kar raha ha"). Every job opens a BRAND-NEW Flow project so the agent
 *  conversation starts EMPTY — no old prompts steering the generations, no
 *  466 old tiles for the known-walk to misread, no stale captures. Flow's
 *  home lists the projects and has a "New project" control; after the click
 *  the app navigates to /project/{new-id}. All texts are configurable in
 *  selectors.json (agentNewProjectExactTexts / agentNewProjectTexts).
 *  Returns the fresh project URL, or null (honest fallback: the caller uses
 *  the configured projectUrl and logs why). */
async function agentNewProject(page: Page, homeUrl: string): Promise<string | null> {
  try {
    await withTimeout(
      page.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
      35_000,
      'opening Flow home to create a fresh project'
    )
    await sleep(1500)
    // A signed-out bounce kills the plan here — the caller's login gate
    // already reported it, so just return null (fallback project path).
    const bounced = (page.url() ?? '').includes('accounts.google.com')
    if (bounced) return null

    const exact = selList('agentNewProjectExactTexts').map((t) => t.toLowerCase())
    const fuzzy = selList('agentNewProjectTexts').map((t) => t.toLowerCase())
    const clicked = await page
      .evaluate(
        ({ exactTexts, fuzzyTexts }: { exactTexts: string[]; fuzzyTexts: string[] }) => {
          const vis = (el: Element) => !!(el as HTMLElement).offsetParent || (el as HTMLElement).getClientRects().length > 0
          const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [aria-label]')).filter(vis) as HTMLElement[]
          const label = (el: HTMLElement) =>
            `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim().toLowerCase()
          // 1) EXACT text/aria match — "New project" (no false positives).
          for (const el of nodes) {
            const l = label(el)
            if (l && exactTexts.includes(l)) {
              el.click()
              return 'exact'
            }
          }
          // 2) CONTAINS match (Google renames things) — carefully ordered.
          for (const el of nodes) {
            const l = label(el)
            if (l && fuzzyTexts.some((t) => l.includes(t)) && !/open|delete|remove|share|rename/i.test(l)) {
              el.click()
              return 'fuzzy'
            }
          }
          return null
        },
        { exactTexts: exact, fuzzyTexts: fuzzy }
      )
      .catch(() => null)
    if (!clicked) {
      console.warn(`[flow-bridge] agent: no "New project" control found on Flow home (${page.url()}) — falling back to the configured project`)
      return null
    }
    // Wait for the workspace URL (Flow creates + navigates, 1-10s).
    const deadline = Date.now() + 25_000
    for (;;) {
      const url = page.url() ?? ''
      if (/\/project\/[A-Za-z0-9-]{6,}/.test(url) || /\/mock\?/.test(url)) {
        console.log(`[flow-bridge] agent: FRESH project opened (${clicked} click) — ${url.split('?')[0]}`)
        return url.split('#')[0]
      }
      if (Date.now() > deadline) {
        console.warn(`[flow-bridge] agent: "New project" click did not navigate (still ${url}) — falling back to the configured project`)
        return null
      }
      await sleep(500)
    }
  } catch (err) {
    console.warn(
      `[flow-bridge] agent: fresh-project creation failed (${err instanceof Error ? err.message : String(err)}) — falling back to the configured project`
    )
    return null
  }
}

function setAgentProgress(jobId: string | null, p: AgentBatchProgress): void {
  if (!jobId) return
  S.agentProgress?.set(jobId, p)
  q.touchJobProgress(jobId) // feed the stall watchdog
}

/** Honest whole-job abort for the dead-session signature: fail EVERY
 *  non-terminal item with the reconnect message, mark the queue job
 *  'stalled' (terminal — the app watcher's session-ended branch matches it
 *  and strict mode keeps the run paused), and stop the engine loop.
 *  STRICT-MODE HONESTY: no "finish with real photos" promise (that only
 *  happens when the user explicitly re-enabled autoFallback).
 *  Shared by the batch wait, the retry path, and the watchdog. */
function abortAgentJobDead(job: BatchJob, jobId: string | null, where: string): void {
  const msg =
    'Google login required — the Flow session ended. Reconnect Google Flow from the app (one-time, ~2 minutes); the run stays paused for AI images (strict AI mode).'
  markLoginDeath() // HONEST LOGIN: this death beats the URL classifier until proven revived
  let failed = 0
  for (const id of job.ids) {
    const t = S.tasks.get(id)
    if (t && t.status !== 'done' && t.status !== 'error') {
      t.status = 'error'
      t.error = msg
      failed++
    }
  }
  if (jobId) {
    for (const it of q.pendingItems(jobId)) q.itemError(it.task_id, msg)
    q.setJobPhase(jobId, 'stalled', msg)
  }
  job.stopped = true // every engine loop exits gracefully
  job.phase = 'stalled'
  S.lastError = msg
  // UNWIND THE HUNG ENGINE (live-observed 2026-09-08): a job that died this
  // way usually leaves the engine loop wedged inside a page.evaluate that
  // will NEVER resolve (zombie page / CDP pile-up) — the single-engine mutex
  // then stays held and every later job waits forever. Killing the browser
  // REJECTS that evaluate, the engine's catch paths unwind, runBatch
  // returns, and the mutex releases. The next ensureBrowser relaunches.
  void killDeadBrowser()
  console.warn(
    `[flow-bridge] agent: ${where} — dead-session signature; ${failed} pending item(s) failed HONESTLY, job marked 'stalled' (browser reset to unwind the engine)`
  )
}

/** Honest whole-job abort for a GENERATION REJECTION (2026-09 UI): Google
 *  rendered "Failed — We noticed some unusual activity…" tiles. The session
 *  is ALIVE (project page loads, account chip visible) — the failure is on
 *  Google's side. The user must see Google's OWN words, never the false
 *  "session is not connected" story. Job marked 'error' (not 'stalled') so
 *  the app's session-ended regex does NOT match it. */
function abortAgentJobFailed(job: BatchJob, jobId: string | null, googleText: string): void {
  const msg = `Google Flow rejected this generation: ${googleText}`.slice(0, 300)
  let failed = 0
  for (const id of job.ids) {
    const t = S.tasks.get(id)
    if (t && t.status !== 'done' && t.status !== 'error') {
      t.status = 'error'
      t.error = msg
      failed++
    }
  }
  if (jobId) {
    for (const it of q.pendingItems(jobId)) q.itemError(it.task_id, msg)
    q.setJobPhase(jobId, 'error', msg)
  }
  job.stopped = true
  job.phase = 'error'
  S.lastError = msg
  console.warn(
    `[flow-bridge] agent: generation REJECTED by Google — ${failed} pending item(s) failed with Google's own message, job marked 'error'`
  )
}

/** THE AGENT-BATCH ENGINE — owns the page until every batch lands. */
async function runAgentBatches(job: BatchJob, cfg: AgentConfig, page: Page, projectUrl: string): Promise<void> {
  const jobId = job.jobId
  const isMock = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(projectUrl)

  // Honest login gate (mock URLs are offline engine tests — skip).
  if (!isMock) {
    const ls = await loginState()
    if (ls === 'needs-login') {
      throw new Error(
        'Google login required — the Flow session ended. Reconnect Google Flow from the app (one-time, ~2 minutes); the run stays paused for AI images (strict AI mode).'
      )
    }
  }

  // Items still to generate, in submission order.
  const pending = () => job.ids.map((id) => S.tasks.get(id)).filter((t) => t && t.status === 'queued') as Task[]
  const items0 = pending()
  if (items0.length === 0) return

  const size = Math.max(1, Math.min(100, cfg.batchSize))
  const batches = Math.ceil(items0.length / size)
  console.log(
    `[flow-bridge] AGENT ENGINE — ${items0.length} prompts in ${batches} batch(es) of ${size} (model "${cfg.model}", ${cfg.aspectRatio}, confirm=${cfg.confirmMode})${isMock ? ' [MOCK]' : ''}`
  )
  if (jobId) q.setJobPhase(jobId, 'submitting')
  job.phase = 'submitting'

  // ── FRESH PROJECT PER JOB (owner rule 2026-09-08: "flow agents porani
  //  history use kar rahe hain") — this job opens a BRAND-NEW Flow project.
  // One job = one batch of exactly `size` prompts from the app's strict
  // engine, so a fresh project per job == a fresh project PER BATCH: the
  // agent conversation starts empty (no old scenes steering generations)
  // and the grid holds ONLY this batch's tiles (no stale captures, no
  // 466-tile crawl). Fallback: the configured projectUrl, honestly logged. ──
  let jobUrl = projectUrl
  if (cfg.freshProject) {
    const home = isMock ? `${new URL(projectUrl).origin}/mock-list` : selStr('flowAppUrl', 'https://flow.google.com/')
    const fresh = await agentNewProject(page, home)
    if (fresh) {
      jobUrl = fresh
      console.log(`[flow-bridge] agent: this job runs in a FRESH project — zero old history (${jobUrl})`)
    } else {
      console.warn(
        `[flow-bridge] agent: fresh-project unavailable — using the configured project (old-history risk: ${projectUrl})`
      )
    }
  }

  let settingsApplied = false
  let doneTotal = 0

  for (let b = 0; b < batches; b++) {
    if (job.stopped) break
    const batchItems = pending().slice(0, size)
    if (batchItems.length === 0) break
    const fromImage = doneTotal + 1
    const toImage = doneTotal + batchItems.length

    setAgentProgress(jobId, {
      index: b + 1,
      count: batches,
      size: batchItems.length,
      fromImage,
      toImage,
      label: `Batch ${b + 1} of ${batches}: generating images ${fromImage}-${toImage} via Google Flow`,
      at: Date.now()
    })
    console.log(`[flow-bridge] agent batch ${b + 1}/${batches} — images ${fromImage}-${toImage} (${batchItems.length} prompts)`)
    job.aliveAt = Date.now()

    // SELF-HEAL (live-observed cross-run browser murder): another run's
    // completion, the idle guard, or a crash may have closed our Chromium
    // between batches. ensureBrowser() relaunches it cheaply (no-op when
    // alive); a relaunch forces the goto + settings path below.
    let freshPage = false
    if (!isMock) {
      const before = page
      try {
        await ensureBrowser()
      } catch {
        /* runBatch's catch reports it honestly */
      }
      if (S.page && S.page !== before) {
        page = S.page
        freshPage = true
      }
    }

    // Batch 0 (or a post-relaunch batch): open the project workspace fresh —
    // clean tile state + the honest login check + settings. Later batches
    // SKIP the goto (the crawl fix): a reload re-renders the whole 466-tile
    // SPA (5-15s) and re-races the grid; the composer survives between
    // batches and agentSubmitBlock re-ensures agent mode per batch anyway.
    // A failed submit on a later batch falls back to ONE goto + retry.
    const needGoto = b === 0 || freshPage
    if (needGoto) {
      await withTimeout(
        page.goto(jobUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
        35_000,
        `opening the Flow project (batch ${b + 1})`
      )
      await sleep(1200)

      // HONEST POST-GOTO CHECK (owner-observed false-submit): a signed-out or
      // expired session gets bounced OFF the project URL. Fail the job HERE
      // with the login-required message (strict mode: the run stays paused —
      // no silent photo substitution).
      const settledUrl = page.url() ?? ''
      if (!isMock && /flow\.google\.com\/about|accounts\.google\.com/i.test(settledUrl)) {
        throw new Error(
          'Google login required — the Flow session ended. Reconnect Google Flow from the app (one-time, ~2 minutes); the run stays paused for AI images (strict AI mode).'
        )
      }

      // RENDER WAIT: the Angular SPA grid must actually exist before the
      // known-walk — otherwise 0 tiles are "known" and every OLD tile looks
      // fresh (the stale-capture race, live-observed 3×).
      if (!isMock) await withTimeout(uiWaitForGrid(page), 15_000, 'waiting for the Flow grid', { killOnTimeout: false })

      // STEP 2: settings once per run (the tune knobs persist account-wide);
      // Agent MODE is re-ensured per batch by agentSubmitBlock. ARMORED: a
      // hung evaluate inside the settings walk must not wedge the engine.
      if (!settingsApplied) {
        await withTimeout(agentApplySettings(page, cfg), 45_000, 'applying the agent settings', { killOnTimeout: true })
        settingsApplied = true
      }
    }

    // Known set: ACCUMULATED across batches (job.knownAll) — one CAPPED
    // top-region walk per batch refreshes it (late-landing tiles from the
    // previous batch must become 'known' or the next wait would re-capture
    // them). The old per-batch FULL-grid walk was the crawl's #1 cost
    // (live-measured ~105s at 466 tiles, EVERY batch + every poll).
    const walkMaxPx = Math.max(2000, selNum('agentWaitPollMaxPx', 12_000))
    const knownMaxPx = Math.max(walkMaxPx, selNum('agentKnownWalkMaxPx', 20_000))
    let knownSnap = await agentScrollCollect(page, { maxPx: knownMaxPx })
    if (knownSnap.tiles.length === 0 && needGoto) {
      await sleep(1500)
      knownSnap = await agentScrollCollect(page, { maxPx: knownMaxPx })
    }
    const known = new Set(job.knownAll ?? new Set<string>())
    for (const t of knownSnap.tiles) known.add(t.tileId)
    job.knownAll = known
    console.log(
      `[flow-bridge] agent batch ${b + 1}: known refresh — ${knownSnap.tiles.length} tile(s) in the top region, ${known.size} total known${
        knownSnap.tiles.length ? ` — top: ${knownSnap.tiles.slice(0, 3).map((t) => (t.desc || t.src.slice(-20)).slice(0, 40)).join(' | ')}` : ''
      } (${knownSnap.walkedMs}ms)`
    )

    // Submit the whole block; every item becomes 'running'. ARMORED: an
    // unbounded CDP call on a half-dead browser hung here FOREVER before (a
    // zombie 'submitting' job the app merged +370 items into); withTimeout
    // kills the wedged browser and the batch fails honestly instead.
    const prompts = batchItems.map((t) => t.prompt)
    let submitted = false
    try {
      submitted = await withTimeout(agentSubmitBlock(page, prompts), 60_000, 'pasting the prompt block into Flow', {
        killOnTimeout: true
      })
    } catch {
      submitted = false
    }
    if (!submitted && b > 0) {
      // The no-goto path's safety net: the composer state may have gone
      // stale — one full workspace reset + retry before failing honestly.
      console.warn(`[flow-bridge] agent batch ${b + 1}: submit failed — resetting the workspace (goto) and retrying once`)
      try {
        await withTimeout(
          page.goto(jobUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
          35_000,
          `opening the Flow project (batch ${b + 1} retry)`
        )
        if (!isMock) await withTimeout(uiWaitForGrid(page), 15_000, 'waiting for the Flow grid (retry)', { killOnTimeout: false })
        const snap2 = await agentScrollCollect(page, { maxPx: knownMaxPx })
        for (const t of snap2.tiles) known.add(t.tileId)
        job.knownAll = known
        submitted = await withTimeout(agentSubmitBlock(page, prompts), 60_000, 'pasting the prompt block into Flow (retry)', {
          killOnTimeout: true
        })
      } catch {
        submitted = false
      }
    }
    if (!submitted) {
      const msg =
        "Flow's Agent composer was not found or the block did not land — Flow's UI may have changed (or the session ended). Check the live view / edit uiComposerSelectors in mini-services/flow-bridge/selectors.json."
      for (const t of batchItems) {
        t.status = 'error'
        t.error = msg
        if (jobId) q.itemError(t.id, msg)
      }
      throw new Error(msg)
    }
    for (const t of batchItems) {
      t.status = 'running'
      if (jobId) q.itemSubmitted(t.id)
    }

    // Wait for the whole block to render (scroll-wait; deadline per batch).
    const deadline = Date.now() + cfg.maxWaitPerBatchMs
    const landed = await agentWaitForTiles(page, job, known, batchItems.length, deadline, jobId)
    console.log(
      `[flow-bridge] agent batch ${b + 1}: wait returned — fresh=${landed.all.length} ok=${landed.ok.length} [${landed.all
        .slice(0, 6)
        .map((t) => `${t.status}:${(t.desc || t.src.slice(-16)).slice(0, 36)}`)
        .join(' | ')}]`
    )

    // GOOGLE REJECTION (2026-09 UI): "Failed — unusual activity…" tiles.
    // The SESSION is fine — abort with Google's own words, marked 'error'
    // (NOT 'stalled') so the app never says "session not connected".
    if (landed.failedText) {
      abortAgentJobFailed(job, jobId, landed.failedText)
      return
    }

    // ZERO-PRODUCTIVITY ABORT: not ONE tile landed in agentFirstImageMs —
    // the session is dead (or Flow's UI changed). Retrying every broken
    // item and walking the remaining batches would grind for HOURS (the
    // owner-observed 14-minute 0/454 run). Fail every pending item
    // honestly NOW so the run surfaces the real state immediately.
    if (landed.dead) {
      abortAgentJobDead(job, jobId, `batch ${b + 1} produced ZERO tiles`)
      return
    }

    // The batch folder (spec: pre-made folder per batch, sequence mapping).
    const batchDir = path.join(ROOT, cfg.downloadRoot, `flow-batch-${b + 1}`)
    fs.mkdirSync(batchDir, { recursive: true })

    // Capture: PROMPT-MATCHED assignment (2026-09 UI). Tiles land in
    // COMPLETION order — the old "DOM position p belongs to prompt p" rule
    // silently mispaired images (the owner's "images don't match my script"
    // complaint). Each tile renders the agent-reworded prompt as its
    // description — token overlap identifies the exact pairing. DOM-order
    // positional fallback (mock UI / missing or ambiguous descriptions).
    const captured: Array<{ item: Task; b64: string; ext: string; via: boolean }> = []
    const freshAll = landed.all.slice(0, batchItems.length)
    const tileToPrompt = matchTilesToPrompts(freshAll, batchItems.map((t) => t.prompt))
    console.log(
      `[flow-bridge] agent batch ${b + 1}: ${
        tileToPrompt
          ? `prompt-matched tile assignment via descriptions [${freshAll.map((_, i) => `${i}→${tileToPrompt[i]}`).join(', ')}]`
          : 'DOM-order tile assignment (descriptions unavailable/ambiguous)'
      }`
    )
    // PARALLEL capture (the crawl's #2 cost, live-measured): ONE in-page
    // fetch fan-out grabs every fresh tile's bytes concurrently; the slow
    // element-screenshot fallback only runs for srcs the fetch could not
    // get (CORS/protected). The old path did 20 sequential round-trips
    // (+20 sequential screenshots when fetch failed — 1-3 min per batch).
    job.aliveAt = Date.now()
    const fetchMap = await fetchTilesB64(page, freshAll.filter((t) => t.status === 'ok').map((t) => t.src))
    let fetchedCount = 0
    for (let p = 0; p < freshAll.length; p++) {
      const tile = freshAll[p]
      if (tile.status !== 'ok') continue // broken/pending → the retry path owns that item
      const itemIdx = tileToPrompt ? (tileToPrompt[p] ?? -1) : p
      if (itemIdx < 0 || itemIdx >= batchItems.length) continue
      const quick = fetchMap.get(tile.src)
      if (quick) {
        fetchedCount++
        captured.push({ item: batchItems[itemIdx], b64: quick, ext: sniffImageExt(quick), via: false })
        continue
      }
      // CAPTURE ARMOR: the evaluateHandle inside can hang on a zombie page —
      // cap each capture; a timeout skips the tile (the retry path owns it).
      let cap: Awaited<ReturnType<typeof agentCaptureTile>> = null
      try {
        cap = await withTimeout(agentCaptureTile(page, tile), 20_000, 'capturing a tile', { killOnTimeout: false })
      } catch {
        cap = null
      }
      if (!cap) continue
      captured.push({ item: batchItems[itemIdx], b64: cap.b64, ext: cap.ext, via: cap.viaScreenshot })
    }
    if (fetchMap.size > 0) {
      console.log(
        `[flow-bridge] agent batch ${b + 1}: parallel fetch landed ${fetchedCount}/${fetchMap.size} byte set(s) directly (${captured.length} capture(s) total)`
      )
    }

    // PERSIST IMMEDIATELY (before any retry): a later abort must never throw
    // away images this batch already captured (live-observed: 2/3 captured
    // images were discarded because the retry's dead-session abort returned
    // before the persist step — done: 0/3).
    const persistCaptured = (list: Array<{ item: Task; b64: string; ext: string; via: boolean }>) => {
      job.phase = 'collecting'
      if (jobId) q.setJobPhase(jobId, 'collecting')
      for (const c of list) {
        if (c.item.status === 'done' || c.item.status === 'error') continue
        const file = path.join(batchDir, `${String(++persistIdx).padStart(3, '0')}-${c.item.id}.${c.ext}`)
        try {
          fs.writeFileSync(file, Buffer.from(c.b64, 'base64'))
        } catch (err) {
          c.item.status = 'error'
          c.item.error = `Writing the image file failed: ${err instanceof Error ? err.message : String(err)}`
          if (jobId) q.itemError(c.item.id, c.item.error)
          continue
        }
        c.item.file = file
        c.item.ext = c.ext
        c.item.status = 'done'
        c.item.doneAt = Date.now()
        markLoginRevived() // an image LANDING is the strongest proof the session works
        if (jobId) {
          q.itemDone(c.item.id, file, c.ext)
          q.touchJobProgress(jobId)
        }
        doneTotal++
        console.log(
          `[flow-bridge] agent: image ${c.item.id} captured${c.via ? ' (screenshot path)' : ''} → ${path.relative(ROOT, file)} (${doneTotal}/${items0.length})`
        )
      }
    }
    let persistIdx = 0
    persistCaptured(captured)

    // STEP 2 (per-image retry) — RECOVERY FIRST: a "broken" tile of THIS
    // batch (src not in the pre-batch known set) may simply have finished
    // loading while the engine was walking (slow load, not dead). Only
    // after a re-walk confirms it is still missing does the engine
    // re-submit the single prompt. A retry that lands nothing does NOT
    // abort the job — the captured images are already persisted and the
    // item gets the honest never-rendered error below.
    const have = new Set(captured.map((c) => c.item.id))
    const missing = batchItems.filter((t) => !have.has(t.id) && t.status !== 'done')
    if (cfg.retryBroken && cfg.retryMax > 0 && missing.length > 0) {
      console.log(`[flow-bridge] agent batch ${b + 1}: retrying ${missing.length} broken/missing image(s)`)
      for (const t of missing) {
        if (job.stopped) break
        for (let attempt = 0; attempt <= cfg.retryMax; attempt++) {
          if (job.stopped) break
          // 1) RECOVERY: re-walk and look for an ok tile of THIS batch whose
          //    description matches the prompt.
          const recheck = await agentScrollCollect(page, { knownSrcs: known, maxPx: walkMaxPx })
          const cand = recheck.tiles
            .filter((x) => !known.has(x.tileId) && x.status === 'ok')
            .find((x) => descMatchesPrompt(x.desc ?? '', t.prompt))
          if (cand) {
            let cap: Awaited<ReturnType<typeof agentCaptureTile>> = null
            try {
              cap = await withTimeout(agentCaptureTile(page, cand), 20_000, 'capturing a recovered tile (recheck)', { killOnTimeout: false })
            } catch {
              cap = null
            }
            if (cap) {
              persistCaptured([{ item: t, b64: cap.b64, ext: cap.ext, via: cap.viaScreenshot }])
              break
            }
          }
          if (attempt >= cfg.retryMax) break // no re-submits left
          // 2) re-submit the single prompt
          const single = await agentSubmitBlock(page, [t.prompt])
          if (!single) continue
          const knownNow = new Set(recheck.tiles.map((x) => x.tileId))
          const retryDeadline = Math.min(deadline + 120_000, Date.now() + 180_000)
          const again = await agentWaitForTiles(page, job, knownNow, 1, retryDeadline, jobId)
          if (again.failedText) {
            abortAgentJobFailed(job, jobId, again.failedText)
            return // nothing more to do — Google is refusing the generations
          }
          if (again.dead) {
            // NOT necessarily a dead session — the agent may still be busy
            // from the main batch. Log it, let the next attempt's recovery
            // pass try again; never discard what is already persisted.
            console.warn(
              `[flow-bridge] agent: retry for ${t.id} produced ZERO tiles — the agent may be busy; continuing (captured images are already persisted)`
            )
            continue
          }
          if (again.ok.length === 0) continue
          const tile = again.ok.find((x) => descMatchesPrompt(x.desc ?? '', t.prompt)) ?? again.ok[0]
          let cap: Awaited<ReturnType<typeof agentCaptureTile>> = null
          try {
            cap = await withTimeout(agentCaptureTile(page, tile), 20_000, 'capturing a recovered tile', { killOnTimeout: false })
          } catch {
            cap = null
          }
          if (cap) {
            persistCaptured([{ item: t, b64: cap.b64, ext: cap.ext, via: cap.viaScreenshot }])
            break
          }
        }
      }
    }

    // Honest failure for anything the retries could not recover.
    for (const t of batchItems) {
      if (t.status === 'running') {
        t.status = 'error'
        t.error = 'This image never rendered in Flow (broken/timeout after retries).'
        if (jobId) q.itemError(t.id, t.error)
      }
    }

    // Next batch: the loop's page.goto(projectUrl) reopens the workspace
    // fresh (the 2026-09 UI has no per-batch "Back" — the top-left back
    // button leaves the PROJECT entirely; goto is the reliable reset).
    await sleep(600)
  }

  if (jobId) S.agentProgress?.delete(jobId)
  console.log(`[flow-bridge] AGENT ENGINE done — ${doneTotal}/${items0.length} images in ${Math.round((Date.now() - job.startedAt) / 1000)}s`)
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
  // HOT-RELOAD-PROOF registration: each module evaluation mints a token; the
  // newest module's interval ticks, older modules' intervals self-retire.
  // (Bun clears timers registered by the OLD module version on --hot, but the
  // globalThis guard made the NEW module skip re-registering — dead watchdog.)
  const token = Symbol('flow-scheduler')
  const reregistered = !!S.schedulerToken
  S.schedulerToken = token
  S.schedulerOn = true
  S.schedulerTick = schedulerTick
  setInterval(() => {
    if (S.schedulerToken !== token) return // retired by a newer module version
    try {
      ;(S.schedulerTick ?? schedulerTick)()
    } catch (err) {
      console.warn('[flow-bridge] scheduler tick failed:', err instanceof Error ? err.message : String(err))
    }
  }, 400)
  console.log(
    reregistered
      ? '[flow-bridge] v2 scheduler RE-REGISTERED after hot reload — watchdog continuity restored'
      : '[flow-bridge] v2 scheduler online — 400ms fairness tick, watchdog armed'
  )
}

function schedulerTick(): void {
  // 0) QUEUE HYGIENE — hourly purge of old terminal jobs (old-history rows; v2)
  const gPurge = globalThis as unknown as { __flowPurgeAt?: number }
  if (!gPurge.__flowPurgeAt || Date.now() - gPurge.__flowPurgeAt > 3_600_000) {
    gPurge.__flowPurgeAt = Date.now()
    q.purgeTerminalJobs()
  }

  // 1) STALL WATCHDOG (default-engine jobs — pool jobs watch in-loop)
  const live = S.batch
  if (live?.jobId) {
    const row = q.jobRow(live.jobId)
    if (row && (row.phase === 'submitting' || row.phase === 'collecting')) {
      const stallMs = Math.max(60_000, selNum('jobStallMs', 150_000))
      const lastProgress = Math.max(row.last_progress_at ?? 0, live.startedAt)
      if (Date.now() - lastProgress > stallMs) {
        abortAgentJobDead(live, live.jobId, `no touches for ${Math.round(stallMs / 1000)}s (engine silent)`)
      } else {
        // 1b) ZERO-IMAGE HARD RULE — PRODUCTIVITY, not liveness. The 30s
        // keep-alive touches keep last_progress_at fresh even while NOTHING
        // lands, masking rule 1 for a whole 10-minute batch budget (the
        // owner-observed grind: 454-image job, 0 images, 14+ minutes). A
        // job that has landed ZERO images this long after start is a dead
        // session — fail it honestly regardless of how "alive" it looks.
        const firstImageHardMs = Math.max(60_000, selNum('jobFirstImageHardMs', 300_000))
        // seenTiles: tiles the wait has SEEN but not yet captured (slow but
        // WORKING generation — live-observed: 1 img/40s on the real Flow, the
        // rule killed the batch at 300s while fresh=2 ok=2 was visible).
        const seenTiles = S.agentProgress?.get(live.jobId)?.seenTiles ?? 0
        if (
          q.doneCount(live.jobId) === 0 &&
          seenTiles === 0 &&
          Date.now() - Math.max(row.created_at ?? 0, live.startedAt) > firstImageHardMs
        ) {
          abortAgentJobDead(
            live,
            live.jobId,
            `ZERO images landed in ${Math.round((Date.now() - Math.max(row.created_at ?? 0, live.startedAt)) / 1000)}s despite fresh progress touches`
          )
        }
      }
    }
  }

  // 1c) ENGINE-MUTEX UNWIND (deadlock cure, live-observed 2026-10): the
  //     sim engine loop hung with ZERO items landed; the zombie abort
  //     settled the job and killed the browser, but the hung promise NEVER
  //     resolved — the single-engine mutex stayed held and every later job
  //     was REFUSED forever (queue depth frozen, "engine start REFUSED
  //     (mutex)" per enqueue, waitingUsers stuck). A healthy engine ALWAYS
  //     has a live S.batch while it holds the mutex. When the mutex is held
  //     but the batch is terminal or absent (and no DB job is executing)
  //     for 30s, the loop is dead: bump the ownership token, force-release
  //     the mutex and drop the terminal batch shell — the queued jobs
  //     restart on the very next tick. The zombie's own late finally is
  //     token-guarded and can never release a NEWER engine's mutex.
  if (S.engineBusy) {
    const liveB = S.batch
    const liveBusy = !!(liveB && ['starting', 'submitting', 'collecting'].includes(liveB.phase))
    const executing = q.executingJobFor('default')
    if (!liveBusy && !executing) {
      if (S.engineStuckSince === undefined) S.engineStuckSince = Date.now()
      else if (Date.now() - S.engineStuckSince > 30_000) {
        S.engineToken = (S.engineToken ?? 0) + 1 // invalidates the zombie's ownership
        S.engineBusy = false
        S.engineStuckSince = undefined
        if (S.batch) {
          S.batch.stopped = true // a live-but-wedged loop breaks at its next iteration
          S.batch = null // terminal shell — the job row is already settled
        }
        console.warn(
          '[flow-bridge] scheduler: force-released a DEAD engine mutex (zombie loop never unwound) — queued jobs restart now'
        )
      }
    } else {
      S.engineStuckSince = undefined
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

  // LEAK SELF-HEAL (live-observed deadlock): the early-return path in
  // runDefaultJob (engine busy) never released the claim schedulerTick had
  // added, leaving 'default' permanently "active" with NOTHING running —
  // every later job waited forever ("engine winding down" spam, waitingUsers
  // stuck at 1). If the default user is claimed but no batch is live and no
  // job row is executing, release the claim now.
  if (active.has('default')) {
    const live = S.batch
    const liveBusy = !!(live && ['starting', 'submitting', 'collecting'].includes(live.phase))
    if (!liveBusy && !q.executingJobFor('default')) {
      active.delete('default')
      console.log('[flow-bridge] scheduler: released a leaked default-user claim (self-heal)')
    }
  }

  // 3b) IMPORT DEFER — while a cookie import dances on the shared page, its
  //     navigation must never be aborted by an engine start; jobs stay queued
  //     and are claimed the moment the import finishes.
  if (S.importing) return
  const claim = q.claimNextJob(active)
  if (!claim) return
  active.add(claim.user_id)
  if (claim.user_id === 'default') {
    void runDefaultJob(claim)
      .catch((err) => console.warn('[flow-bridge] default job crashed:', err))
      .finally(() => active.delete(claim.user_id))
  } else {
    void runPoolJob(claim)
      .catch((err) => console.warn('[flow-bridge] pool job crashed:', err))
      .finally(() => active.delete(claim.user_id))
  }
}

/** Execute a queued job on the DEFAULT engine (persistent profile + live view). */
async function runDefaultJob(row: q.QueueJobRow): Promise<void> {
  const active = S.activeJobUsers ?? new Set<string>()
  // SINGLE-ENGINE MUTEX: the flag is set SYNCHRONOUSLY (before any await) so
  // a concurrent claim (scheduler tick) + direct dispatch (enqueueForUser)
  // can NEVER interleave two engine starts on the one shared page. The loser
  // hands its job back to the queue — the scheduler reclaims it the moment
  // the winner finishes.
  if (S.engineBusy || S.importing) {
    q.setJobPhase(row.job_id, 'queued')
    console.log(
      S.importing
        ? '[flow-bridge] engine start DEFERRED — a cookie import is in flight; job requeued:'
        : '[flow-bridge] engine start REFUSED (mutex) — job requeued:',
      row.job_id.slice(0, 18)
    )
    return
  }
  S.engineBusy = true
  // Ownership token — the finally below only releases the mutex when the
  // token still matches, so the scheduler's zombie force-release (or a
  // newer engine) can never be undone by this run's LATE unwind.
  const engineToken = (S.engineToken = (S.engineToken ?? 0) + 1)
  try {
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
  } finally {
    // TOKEN-GUARDED RELEASE: only the CURRENT owner releases the mutex. A
    // zombie run that was force-released (token bumped) must never release
    // a newer engine's lock when its hung promise eventually settles.
    if (S.engineToken === engineToken) S.engineBusy = false // the single-engine mutex releases — the next job may start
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
      // DB-AWARE MIRROR: a task whose image ALREADY landed (done row, e.g.
      // before a bridge restart wiped the in-memory map) mirrors as DONE
      // with its file — /api/image/:id then serves the existing bytes
      // directly. A bare 'queued' mirror would 404 an image that exists
      // on disk (live-observed 2026-10: empty retry jobs, "0/9 images").
      const row = q.itemRow(it.id)
      if (row && row.status === 'done' && row.file) {
        S.tasks.set(it.id, {
          id: it.id,
          prompt: it.prompt,
          status: 'done',
          mode: S.mode,
          createdAt: Date.now(),
          file: row.file,
          ext: row.ext ?? 'jpg'
        })
        continue
      }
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
    // ZOMBIE GATE (the 71-minute grind's enabler): the engine loop can hang
    // silently on a half-dead browser CDP call while its job row still says
    // 'submitting' — appends then merged into a corpse forever (live-
    // observed "+100 → 370 total" merge spam, zero new images). A merge now
    // requires a RECENT engine heartbeat; a stale one settles the zombie
    // honestly (fail-pending → 'stalled') so THIS enqueue creates a fresh
    // job the scheduler starts immediately.
    let mergeableBatch = liveBatch
    if (
      liveBatch &&
      Date.now() - Math.max(liveBatch.aliveAt ?? 0, liveBatch.startedAt) > 120_000 &&
      (!liveRow || !['done', 'error', 'stalled', 'canceled'].includes(liveRow.phase))
    ) {
      const silentFor = Math.round((Date.now() - Math.max(liveBatch.aliveAt ?? 0, liveBatch.startedAt)) / 1000)
      console.warn(
        `[flow-bridge] batch ZOMBIE detected (no engine heartbeat for ${silentFor}s) — settling it honestly, fresh items get a new job`
      )
      abortAgentJobDead(liveBatch, liveBatch.jobId, `engine loop unresponsive for ${silentFor}s (zombie heartbeat gate)`)
      S.batch = null
      mergeableBatch = null
    }
    const mergeable = !!(
      mergeableBatch &&
      (!liveRow || !['done', 'error', 'stalled', 'canceled'].includes(liveRow.phase))
    )
    if (mergeable && mergeableBatch) {
      // CROSS-RUN ENGINE GUARD (same rule as enqueueBatch's queue guard):
      // only items of the SAME image job (same task-id prefix) may join the
      // LIVE engine batch. Live-observed while testing: a re-driven app run's
      // batch grafted onto another run's live batch (+20 → 40 total) — the
      // engine then generated the OTHER run's prompts too ("porani history").
      const livePrefix = mergeableBatch.ids.length
        ? mergeableBatch.ids[0].replace(/-[0-9]+$/, '')
        : null
      const joinable = clean.filter((it) => {
        if (livePrefix && it.id.replace(/-[0-9]+$/, '') !== livePrefix) return false
        const t = S.tasks.get(it.id)
        return t && (t.status === 'queued' || t.status === 'running') && !mergeableBatch.ids.includes(it.id)
      })
      for (const it of joinable) {
        mergeableBatch.ids.push(it.id)
      }
      if (joinable.length > 0) {
        mergeableBatch.deadline = Math.max(
          mergeableBatch.deadline,
          Math.min(Date.now() + 90_000 + 60_000 * joinable.length, mergeableBatch.startedAt + selNum('batchMaxMs', 900_000))
        )
        mergeableBatch.terminalPolls = 0
        console.log(`[flow-bridge] batch MERGE — +${joinable.length} items → ${mergeableBatch.ids.length} total (same run)`)
      }
      const refused = clean.length - joinable.length
      if (refused > 0) {
        console.warn(
          `[flow-bridge] batch merge REFUSED for ${refused} cross-run item(s) — they wait in their own queue job (strict exactly-N batches, no old-history mixing)`
        )
      }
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

    // ── AGENT-BATCH ENGINE for pool users too (Task 39): identical flow on
    // this user's own account Chromium — batches of N, settings, block
    // submit, scroll-wait, capture, retry, Back.
    const agentCfg = getAgentConfig()
    if (agentCfg.enabled && agentCfg.projectUrl) {
      job.phase = 'submitting'
      await runAgentBatches(job, agentCfg, ctx.page, sess?.projectUrl ?? agentCfg.projectUrl)
    } else {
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
    } // end of the rapid-fire (non-agent) branch for pool users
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
      if (action === 'warm-youtube') {
        // B-ROLL AGENT SUPPORT: drive this REAL Chromium to YouTube so the
        // profile mints genuine .youtube.com cookies (YSC / VISITOR_INFO1_LIVE /
        // PREF — JS-attested, datacenter-IP-clean). The full jar is snapshotted
        // to yt-cookies.json for yt-dlp (video clip downloads). The page parks
        // back on about:blank afterwards (idle CPU guard style) and whatever
        // the user's live Flow tab was doing is untouched — this action is
        // fire-and-forget from the video pipeline.
        try {
          await ensureBrowser()
          if (!S.page || !S.context) {
            return json({ ok: false, error: S.lastError || 'Browser is not running.' }, 503)
          }
          await withTimeout(
            S.page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 }),
            55_000,
            'opening youtube.com for the cookie warmup'
          )
          await sleep(5000) // let YT JS mint/rotate cookies
          const ytCookies: PwCookie[] = []
          try {
            const all = await withTimeout(S.context.cookies(), 12_000, 'yt cookie snapshot')
            for (const c of all) {
              if (String(c.domain).includes('youtube.com')) ytCookies.push(c)
            }
          } catch {
            /* snapshot best effort */
          }
          try {
            fs.writeFileSync(
              YT_COOKIES_PATH,
              JSON.stringify(
                { savedAt: Date.now(), ua: S.launchUA ?? null, cookies: ytCookies },
                null,
                2
              )
            )
          } catch {
            /* disk best effort */
          }
          // Park the page (idle-CPU guard pattern) — no lingering YT tab.
          try {
            await withTimeout(S.page.goto('about:blank'), 10_000, 'parking after youtube warmup')
          } catch {
            /* non-fatal */
          }
          console.log(
            `[flow-bridge] youtube warm-up done — ${ytCookies.length} .youtube.com cookies saved to yt-cookies.json`
          )
          return json({ ok: true, youtubeCookies: ytCookies.length })
        } catch (err) {
          return json(
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            500
          )
        }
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

  // ── AGENT-BATCH ENGINE (Task 39) — the app's Settings card reads/writes
  // these. Nothing is hardcoded: defaults live in selectors.json, user edits
  // persist to agent-config.json.
  if (req.method === 'GET' && p === '/api/agent-config') {
    return json({ ok: true, config: getAgentConfig() })
  }
  if (req.method === 'POST' && p === '/api/agent-config') {
    let body: Record<string, unknown>
    try {
      body = (await req.json()) as Record<string, unknown>
    } catch {
      return json({ error: 'Invalid JSON body.' }, 400)
    }
    const r = saveAgentConfig(body)
    if (r.error) return json({ ok: false, error: r.error }, 400)
    return json({ ok: true, config: r.config })
  }

  // GET /mock + /mock-list + /mock-dead — OFFLINE mocks of the new Flow Agent
  // UI. Same selectors the real page uses, so the whole agent engine can be
  // E2E-tested without a logged-in Google session (engine regression tests).
  // /mock-dead is the DEAD-session fixture: the box exists, the paste
  // "succeeds", but no tile EVER renders — the zero-productivity guard must
  // fail such a job honestly instead of blind-waiting the batch budget.
  if (req.method === 'GET' && (p === '/mock' || p === '/mock-list' || p === '/mock-dead')) {
    try {
      const file = p === '/mock-dead' ? 'mock-dead.html' : 'mock-flow.html'
      const html = fs.readFileSync(path.join(ROOT, file), 'utf-8')
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
    } catch {
      return json({ error: 'mock page not found.' }, 404)
    }
  }

  // GET /api/v2/job/:jobId — full live progress (one cheap SQLite read)
  // + the agent-batch progress ("Batch 2 of 6: generating images 21-40…").
  if (req.method === 'GET' && p.startsWith('/api/v2/job/')) {
    const jobId = safeDecode(p.slice('/api/v2/job/'.length))
    const payload = q.jobStatusPayload(jobId)
    if (!payload) return json({ ok: false, error: 'Unknown job id.' }, 404)
    const ap = S.agentProgress?.get(jobId)
    if (ap && Date.now() - ap.at < 30_000) {
      payload.batches = { index: ap.index, count: ap.count, size: ap.size, label: ap.label }
    } else {
      payload.batches = null
    }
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
        'GET /api/agent-config',
        'POST /api/agent-config',
        'GET /mock',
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

  // ── QUEUE HYGIENE (owner rule 2026-09-08): old terminal jobs (the 1135
  // dead items of previous runs) must not linger as "old history" — purge
  // at boot and hourly from the scheduler. ──
  q.purgeTerminalJobs()
}
// The scheduler starts on EVERY module evaluation (idempotent via
// S.schedulerOn) — a hot reload must not leave it dead until the next cold
// boot, or queued jobs would never be claimed.
startScheduler()
