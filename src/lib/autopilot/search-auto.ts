// ── AutoTube real-photo fetch engine ('search' image source) ─────────────────
//
// The second image source. When a run uses imageSource 'search', the pipeline
// writes short search KEYWORDS locally (src/lib/keywords-local.ts — ZERO LLM,
// instant), pauses in 'awaiting_images' — and THIS engine takes over with
// ZERO user interaction and ZERO Z.ai involvement:
//
//   1. walks the pending image slots (6 searches in parallel),
//   2. queries the engine ladder in src/lib/google-image-fetch.ts
//      (Google Custom Search API → live Google browser → always-reachable
//      web-photo index — see that file; NO Z.ai service anywhere),
//   3. downloads the best REAL-PHOTO candidate matching the keyword,
//   4. verifies it LOCALLY (scripts/image_qa.py: exact dimensions, aspect,
//      sharpness via Laplacian variance, clean-check via OCR — watermarks,
//      logos and text overlays are rejected) — NO VLM, no AI quota. The
//      script runs as ONE persistent --daemon process so 387 slots never
//      pay 387 python interpreter startups,
//   5. saves it into the slot via saveFlowImage, which normalizes every
//      image to the EXACT target size — 1920×1080 Full HD or 3840×2160 4K,
//      always 16:9,
//   6. mirrors progress onto the autopilot job (the pause UI fills live),
//   7. when every slot is filled, calls POST /api/autopilot/flow-finish
//      internally so video assembly resumes with no user click.
//
// Because this path never touches Z.ai (no LLM keywords, no image-search
// service, no VLM verification, no AI-generated fallback), it can never get
// stuck on the shared 300/day AI quota — the reason the user removed Z.ai
// from this option. A slot that truly cannot be filled with a real photo is
// marked failed and can be retried (engine restart) or uploaded manually.

import { execFile, spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import { promisify } from 'util'
import { writeFileSync, unlinkSync } from 'fs'
import { tmpdir, freemem } from 'os'
import { randomUUID } from 'crypto'
import {
  candidateIsLikelyRealPhoto,
  candidateMatchScore,
  candidateMatchesQuery,
  downloadPhoto,
  fetchRealPhotoCandidates,
  getPhotoEngineHealth,
  type FetchResult,
  type PhotoCandidate
} from '@/lib/google-image-fetch'
import { extractKeywordPair, charactersInChunk } from '@/lib/keywords-local'
import { getFlowImageJob, markFlowSlotError, resetFlowSlotErrors, saveFlowImage } from '@/app/api/images/route'
import { POST as flowFinishPOST } from '@/app/api/autopilot/flow-finish/route'
import { mirrorToAutopilot } from '@/app/api/autopilot/flow-upload/route'
import {
  callRoute,
  getAutopilotJob,
  INTERNAL_BASE,
  jsonPOST,
  type AutopilotJobInternal
} from '@/lib/autopilot/store'

const execFileAsync = promisify(execFile)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ── Local image verification (replaces the former Z.ai VLM gate) ────────────
//
// One local Python check (PIL + numpy + tesseract — see scripts/image_qa.py)
// enforces the same three guarantees the VLM used to:
//   CLEAN    — OCR finds ≥ 3 confident words (watermark/logo/text overlay) →
//              REJECT; known watermark patterns reject instantly.
//   QUALITY  — sharpness (Laplacian variance) ≥ 45 → blurry/soft photos die.
//   GEOMETRY — real dimensions ≥ 1200px and landscape aspect 1.05–3.2 (the
//              cover-crop to exact 16:9 must never look broken).
// It runs in ~1-2s per photo OFFLINE via the persistent --daemon process
// (see below), with no quota of any kind.

const QA_SCRIPT = 'scripts/image_qa.py'

/** Resolve a python3 binary that actually has PIL + numpy (the QA script's
 *  dependencies). The dev server's PATH may point at a bare system python
 *  without them — probe the venv binary first, then PATH. Cached on
 *  globalThis (HMR-safe). */
const gQa = globalThis as unknown as { __qaPythonBin?: string }
async function qaPythonBin(): Promise<string> {
  if (gQa.__qaPythonBin) return gQa.__qaPythonBin
  const candidates = ['/home/z/.venv/bin/python3', 'python3']
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['-c', 'from PIL import Image; import numpy'], {
        timeout: 20_000
      })
      gQa.__qaPythonBin = bin
      return bin
    } catch {
      /* try the next candidate */
    }
  }
  gQa.__qaPythonBin = 'python3' // last resort — error will surface in QA
  return gQa.__qaPythonBin
}

// ── Persistent QA daemon (scripts/image_qa.py --daemon) ─────────────────────
//
// SPEED (2026-10): the old flow spawned a FRESH python per candidate —
// interpreter + PIL + numpy import cost ~1.5-2s BEFORE any analysis, × up to
// 6 candidates × 3 queries × 387 slots ≈ tens of minutes of pure startup
// (the measured ~32-minute images stage). The daemon imports once and then
// answers one JSON line per stdin path, so a warm QA call costs only the
// actual analysis — and the single process serializes the CPU-heavy OCR
// instead of 6 competing interpreters. Requests are matched to responses by
// the echoed "path" field. If the daemon cannot start (or dies repeatedly)
// every call transparently falls back to a one-shot process — behavior is
// never lost, only the speed. Cached on globalThis: HMR re-evaluation reuses
// the SAME warm process instead of leaking orphans; when the dev server dies
// the daemon sees stdin EOF and exits on its own.

/** One daemon response line (same shape as the one-shot output + path echo). */
interface QaDaemonLine {
  ok?: boolean
  error?: string
  path?: string
  width?: number
  height?: number
  sharpness?: number
  brightness?: number
  ahash?: string
  ocr_words?: { word: string; conf: number }[]
}

interface QaPending {
  resolve: (line: QaDaemonLine) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

class QaDaemonClient {
  private proc: ChildProcess | null = null
  private readonly pending = new Map<string, QaPending>()
  private stdoutBuf = ''
  private startPromise: Promise<ChildProcess | null> | null = null
  private earlyExits = 0
  private disabled = false

  /** Analyze one image path (75s hard timeout per image). A 24-request burst
   *  (8 slots × 3 candidates) queues ~15s deep behind the 2-daemon pool at
   *  ~1.3s/image — the old 20s timeout expired mid-queue, and every expiry
   *  fell back to a one-shot python: 24 interpreters ≈ 2GB RSS → kernel OOM
   *  (the 2026-09 crash). 75s lets the queue drain THROUGH the daemons; the
   *  one-shot fallback is now also bounded (see qaAnalyze). Rejects when the
   *  daemon is truly dead — the caller falls back. */
  analyze(path: string): Promise<QaDaemonLine> {
    return new Promise<QaDaemonLine>((resolve, reject) => {
      void this.withProc().then(
        (proc) => {
          const stdin = proc?.stdin ?? null
          if (!proc || !stdin || proc.killed) {
            reject(new Error('QA daemon unavailable'))
            return
          }
          const timer = setTimeout(() => {
            const p = this.pending.get(path)
            if (p) {
              this.pending.delete(path)
              p.reject(new Error('QA daemon timed out after 75s'))
            }
          }, 75_000)
          this.pending.set(path, { resolve, reject, timer })
          try {
            stdin.write(path + '\n')
          } catch (err) {
            // Daemon died between the spawn check and the write.
            const p = this.pending.get(path)
            if (p) {
              clearTimeout(p.timer)
              this.pending.delete(path)
            }
            reject(err instanceof Error ? err : new Error('QA daemon write failed'))
          }
        },
        (err) => reject(err instanceof Error ? err : new Error('QA daemon failed to start'))
      )
    })
  }

  /** Live daemon process — lazily spawned, auto-restarted after deaths. */
  private withProc(): Promise<ChildProcess | null> {
    if (this.disabled) return Promise.resolve(null)
    if (this.proc && !this.proc.killed) return Promise.resolve(this.proc)
    if (!this.startPromise) {
      this.startPromise = this.spawnDaemon().finally(() => {
        this.startPromise = null
      })
    }
    return this.startPromise
  }

  private async spawnDaemon(): Promise<ChildProcess | null> {
    let proc: ChildProcess
    try {
      const py = await qaPythonBin()
      proc = spawn(py, [QA_SCRIPT, '--daemon'], {
        cwd: process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (err) {
      this.disable(`spawn failed: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
    const stdin = proc.stdin
    const stdout = proc.stdout
    if (!stdin || !stdout) {
      try {
        proc.kill()
      } catch {
        /* never started */
      }
      this.disable('daemon stdio unavailable')
      return null
    }
    // Swallow EPIPE on writes racing a daemon death — the exit event carries
    // the real failure.
    stdin.on('error', () => undefined)

    const startedAt = Date.now()
    let stderrTail = ''
    proc.stderr?.on('data', (c: Buffer) => {
      stderrTail = (stderrTail + c.toString('utf8')).slice(-300)
    })
    stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8')
      let nl = this.stdoutBuf.indexOf('\n')
      while (nl >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim()
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
        nl = this.stdoutBuf.indexOf('\n')
        if (!line) continue
        let json: QaDaemonLine
        try {
          json = JSON.parse(line) as QaDaemonLine
        } catch {
          continue // stray non-JSON output — ignore
        }
        const p = this.pending.get(json.path ?? '')
        if (p) {
          clearTimeout(p.timer)
          this.pending.delete(json.path ?? '')
          p.resolve(json)
        }
      }
    })
    const onDeath = (reason: string): void => {
      // A daemon that dies within 10s of startup is broken (bad interpreter,
      // missing deps…). After 3 such starts, stop trying — one-shots remain.
      if (Date.now() - startedAt < 10_000) this.earlyExits++
      this.handleDeath(reason)
      if (this.earlyExits >= 3) this.disabled = true
    }
    proc.on('error', (err) => onDeath(`spawn error: ${err.message}`))
    proc.on('exit', () => onDeath(`daemon exited (stderr: ${stderrTail.slice(-120) || 'none'})`))
    this.proc = proc
    return proc
  }

  /** Daemon died: reject everything pending and clear line-buffer state. */
  private handleDeath(reason: string): void {
    this.proc = null
    this.stdoutBuf = ''
    const waiting = Array.from(this.pending.values())
    this.pending.clear()
    for (const p of waiting) {
      clearTimeout(p.timer)
      p.reject(new Error(`QA daemon died — ${reason}`))
    }
  }

  private disable(reason: string): void {
    this.disabled = true
    this.handleDeath(`disabled: ${reason}`)
  }
}

/** One daemon per server process (globalThis: survives HMR module swaps).
 * POOL: 2 warm daemon workers answer QA round-robin. One process serializes
 * the CPU-bound decode+OCR, and a full 8-slot × 3-candidate batch arriving at
 * once queued ~20s deep behind a single interpreter (measured: slots parked
 * 70-80s). Two workers use both cores of this box and halve the queue —
 * downloads, not QA, are the wall-clock floor now. */
const QA_DAEMON_POOL_SIZE = 2
const gQaDaemon = globalThis as unknown as {
  __qaDaemonPool?: QaDaemonClient[]
  __qaDaemonRR?: number
}
function qaDaemonClient(): QaDaemonClient {
  const pool = (gQaDaemon.__qaDaemonPool ??= Array.from(
    { length: QA_DAEMON_POOL_SIZE },
    () => new QaDaemonClient()
  ))
  gQaDaemon.__qaDaemonRR = ((gQaDaemon.__qaDaemonRR ?? 0) + 1) % pool.length
  return pool[gQaDaemon.__qaDaemonRR]
}

/** QA ONE image path through the warm daemon; on ANY daemon failure, fall
 *  back to a one-shot `image_qa.py <path>` process — BOUNDED to 2 concurrent
 *  one-shots (the 2026-09 crash post-mortem: daemon timeouts during request
 *  bursts cascaded into ~24 simultaneous interpreters ≈ 2GB RSS and a kernel
 *  OOM kill that destroyed a 36/400-images run). */
const gOneShot = globalThis as unknown as {
  __qaOneShotGate?: { active: number; queue: (() => void)[] }
}
const oneShotGate = (gOneShot.__qaOneShotGate ??= { active: 0, queue: [] })
const QA_ONESHOT_MAX = 2

async function withOneShotSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (oneShotGate.active >= QA_ONESHOT_MAX) {
    // wait for a released permit — it is handed to us, active stays correct
    await new Promise<void>((resolve) => oneShotGate.queue.push(resolve))
  } else {
    oneShotGate.active++
  }
  try {
    return await fn()
  } finally {
    const next = oneShotGate.queue.shift()
    if (next) next() // permit transferred — active count unchanged
    else oneShotGate.active--
  }
}

async function qaAnalyze(path: string): Promise<QaDaemonLine> {
  try {
    return await qaDaemonClient().analyze(path)
  } catch {
    /* daemon unavailable / timed out — bounded one-shot below */
  }
  return withOneShotSlot(async () => {
    const py = await qaPythonBin()
    const { stdout } = await execFileAsync(py, [QA_SCRIPT, path], {
      timeout: 70_000,
      maxBuffer: 4 * 1024 * 1024,
      cwd: process.cwd()
    })
    const m = String(stdout).match(/\{[\s\S]*\}/)
    if (!m) throw new Error('local QA produced no result')
    return JSON.parse(m[0]) as QaDaemonLine
  })
}

interface LocalQaResult {
  ok: boolean
  reason?: string
  width?: number
  height?: number
  sharpness?: number
  ocrCount?: number
  /** 64-bit average hash (16 hex chars) — duplicate-photo detection. */
  ahash?: string
}

const WATERMARK_TEXT_PATTERNS =
  /(?:shutterstock|alamy|dreamstime|getty|istock|depositphoto|123rf|stockphoto|watermark|freepik|vecteezy|photodune|mostphotos|fotolia|agefotostock|dreamstime|www\.|\.com\b|\.net\b|\.org\b|©|\(c\)|credit:\s*photo|source:\s*photo|ID[:\s#]*\d{4,}|image\s*\d{6,})/i

async function localVerifyImage(bytes: Buffer, run: SearchAutoRun): Promise<LocalQaResult> {
  const tmp = `${tmpdir()}/autotube-qa-${randomUUID()}.img`
  writeFileSync(tmp, bytes)
  try {
    run.qaCalls++
    const r = await qaAnalyze(tmp)
    if (r.ok !== true) return { ok: false, reason: 'image could not be decoded' }
    const width = r.width ?? 0
    const height = r.height ?? 0
    const ar = height > 0 ? width / height : 0

    // GEOMETRY gates (hard)
    if (width < 1200) {
      return { ok: false, reason: `too small (${width}×${height} — need ≥1200px width)`, width, height }
    }
    if (ar < 1.05 || ar > 3.2) {
      return { ok: false, reason: `bad aspect for 16:9 cover-crop (${ar.toFixed(2)})`, width, height }
    }

    // QUALITY gate — sharpness
    if ((r.sharpness ?? 0) < 45) {
      return { ok: false, reason: `too soft/blurry (sharpness ${r.sharpness?.toFixed(0)})`, width, height }
    }

    // CLEAN gate — OCR watermark/text detection
    const words = r.ocr_words ?? []
    if (words.length >= 3) {
      return {
        ok: false,
        reason: `not clean — text/watermark detected (${words.slice(0, 3).map((w) => w.word).join(' ')})`,
        width,
        height
      }
    }
    for (const w of words) {
      if (WATERMARK_TEXT_PATTERNS.test(w.word)) {
        return {
          ok: false,
          reason: `not clean — watermark mark "${w.word}"`,
          width,
          height
        }
      }
    }

    // Brightness sanity (pitch-black frames are never usable)
    if ((r.brightness ?? 128) < 8) {
      return { ok: false, reason: 'image is nearly black', width, height }
    }

    return { ok: true, width, height, sharpness: r.sharpness, ocrCount: words.length, ahash: r.ahash }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string }
    const detail = e.stderr
      ? String(e.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 90)
      : err instanceof Error
        ? err.message.slice(0, 80)
        : 'error'
    return { ok: false, reason: `local QA failed: ${detail}` }
  } finally {
    try {
      unlinkSync(tmp)
    } catch {
      /* best-effort cleanup */
    }
  }
}

// ── Candidate ranking (metadata size gate happens before download;
// post-download dimensions are re-verified by QA) ──

function rankCandidates(
  candidates: PhotoCandidate[],
  query: string,
  usedUrls: Set<string>
): PhotoCandidate[] {
  const usable = candidates.filter(
    (c) => c.url && !usedUrls.has(c.url) && candidateIsLikelyRealPhoto(c)
  )
  // AUDIT fix (B1 — the "0 photos in 10 minutes" root cause): the previous
  // zero-overlap HARD-REJECT excluded any candidate whose title/URL slug
  // shares no query token. Engine result titles frequently do NOT echo the
  // query tokens (measured live: Bing returned 25 tiles for "Hidden
  // Electricity", 0/25 passed the gate) — the gate turned a full result
  // page into "no usable real-photo candidates" 1160 times in one run.
  // Overlapping candidates STILL rank strictly first (relevance preserved);
  // when NOTHING overlaps, fall back to the quality-ranked list — local QA
  // (clean/sharp/geometry) + the duplicate gates remain the final arbiters.
  const overlapping = usable.filter((c) => candidateMatchesQuery(c, query))
  const pool = overlapping.length > 0 ? overlapping : usable
  return [...pool].sort((a, b) => candidateMatchScore(b, query) - candidateMatchScore(a, query))
}

// ── RELEVANCE (2026-10 fix for "thori bahot mix or unrelated" images) ────────

/** Glue/generic words dropped when compacting a query for the search engine. */
const ENGINE_GENERIC_WORDS = new Set([
  'close', 'up', 'wide', 'shot', 'view', 'photo', 'picture', 'image', 'standing',
  'sitting', 'walking', 'holding', 'toward', 'over', 'under', 'slowly',
  'gently', 'every', 'into', 'across', 'against', 'along', 'side', 'front'
])

/** Search engines match 2-4 concrete nouns FAR better than long descriptive
 * phrases. "climber ascending steep mountain cliff" → "climber ascending
 * mountain cliff"-style compaction keeps the most distinctive ≤4 content
 * words in narration order. (The full keyword still drives overlap scoring.) */
function compactQueryForEngine(query: string): string {
  const words = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  const content = words.filter((w) => w.length > 2 && !ENGINE_GENERIC_WORDS.has(w))
  const unique = Array.from(new Set(content))
  if (unique.length <= 4) return unique.join(' ') || query
  const keep = new Set(
    [...unique].sort((a, b) => b.length - a.length).slice(0, 4)
  )
  const compacted = unique.filter((w) => keep.has(w)).join(' ')
  return compacted.length >= 2 ? compacted : query
}

/** 32-bit popcount (SWAR) for hex-hash hamming distance. */
function popcount32(x: number): number {
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  x = (x + (x >>> 4)) & 0x0f0f0f0f
  return (x * 0x01010101) >>> 24
}

/** Hamming distance between two 16-hex-char (64-bit) aHashes. */
function hammingHex(a: string, b: string): number {
  const aHi = parseInt(a.slice(0, 8), 16) || 0
  const aLo = parseInt(a.slice(8, 16), 16) || 0
  const bHi = parseInt(b.slice(0, 8), 16) || 0
  const bLo = parseInt(b.slice(8, 16), 16) || 0
  return popcount32(aHi ^ bHi) + popcount32(aLo ^ bLo)
}

/** True when a candidate's aHash is near-identical (hamming ≤ 5) to any
 * already-accepted photo — mirrors/re-encodes of the same picture across
 * different URLs. Keeps the 387-image video free of visible repeats. */
function isDuplicatePhoto(usedHashes: Set<string>, ahash: string): boolean {
  for (const h of usedHashes) {
    if (hammingHex(h, ahash) <= 5) return true
  }
  return false
}

/** Broadened retry query when the first keyword found nothing usable.
 *  AUDIT fix (B4): the old version appended "photo" — which
 *  compactQueryForEngine STRIPS (ENGINE_GENERIC_WORDS), collapsing the
 *  "broadened" retry to the IDENTICAL engine query as the primary (the query
 *  cache then served the same empty result instantly — zero ladder
 *  diversity). Build a genuinely DIFFERENT query instead: the chunk's own
 *  TAIL words (the end of the narration usually describes a different visual
 *  than the salience-ranked head words). */
function broadenQuery(keyword: string, chunkText: string): string {
  const words = chunkText
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3 && !ENGINE_GENERIC_WORDS.has(w.toLowerCase()))
  const tail = words.slice(-5).join(' ').trim()
  if (tail.split(' ').length >= 2) return tail
  const base = keyword.replace(/\s+/g, ' ').trim()
  if (base.length > 0 && !/\bphoto\b/i.test(base)) return `${base} photo`
  return words.length > 0 ? `${words.slice(0, 5).join(' ')} photo` : 'nature landscape photo'
}

export interface SearchAutoLogEntry {
  t: number
  msg: string
}

export type SearchAutoStatus =
  | 'starting'
  | 'running'
  | 'completed'
  | 'partial'
  | 'error'
  | 'stopped'

export interface SearchAutoRun {
  autopilotId: string
  /** Owning account (from the autopilot job) — GET serves runs per-user. */
  userId: string
  imageJobId: string
  status: SearchAutoStatus
  total: number
  doneCount: number
  failedCount: number
  currentSlot: number | null
  currentKeyword: string | null
  lastError: string | null
  logs: SearchAutoLogEntry[]
  startedAt: number
  doneAt: number | null
  stopRequested: boolean
  finishing: boolean
  /** Internal (never serialized): URLs already used — no duplicate photos. */
  usedUrls: Set<string>
  /** Internal (never serialized): aHashes of accepted photos — near-duplicate
   *  photos (same picture, different URL/re-encode) are rejected. */
  usedHashes: Set<string>
  /** Internal (never serialized): which engine served each query (honesty). */
  enginesSeen: Set<string>
  /** Internal (never serialized): per-unique-engineQuery candidate cache —
   *  the 3-query ladder usually compacts to ONE engine query, and engine
   *  restarts re-walk the same slots. `emptyStreak` escalates the negative
   *  TTL (audit B12). */
  queryCache: Map<string, { fetched: FetchResult; cachedAt: number; emptyStreak?: number }>
  /** Internal (never serialized): local QA calls (stage-summary telemetry). */
  qaCalls: number
  /** Internal (never serialized): slots fully processed by THIS run
   *  (stage-summary wall-time average). */
  processedSlots: number
}

/** One auto-run per autopilot job (key = autopilotId). Cached on globalThis
 *  so HMR module re-evaluation cannot fork the state across routes. */
const gAuto = globalThis as unknown as { __searchAutoRuns?: Map<string, SearchAutoRun> }
export const searchAutoRuns: Map<string, SearchAutoRun> = (gAuto.__searchAutoRuns ??=
  new Map<string, SearchAutoRun>())

/** Keep finished auto-runs around for 1 hour so the UI can show the outcome. */
const AUTO_RUN_TTL_MS = 60 * 60 * 1000
export function cleanupExpiredSearchRuns(): void {
  const now = Date.now()
  for (const [id, run] of searchAutoRuns) {
    if (
      run.status !== 'running' &&
      run.status !== 'starting' &&
      run.doneAt &&
      now - run.doneAt > AUTO_RUN_TTL_MS
    ) {
      searchAutoRuns.delete(id)
    }
  }
}

function log(run: SearchAutoRun, msg: string): void {
  run.logs.push({ t: Date.now(), msg })
  if (run.logs.length > 100) run.logs.shift()
  console.log(`[search-auto ${run.autopilotId.slice(0, 8)}] ${msg}`)
}

export function getSearchAutoRun(autopilotId: string): SearchAutoRun | undefined {
  return searchAutoRuns.get(autopilotId)
}

/** Public shape for GET /api/autopilot/search-auto (no internal fields). */
export function serializeSearchRun(run: SearchAutoRun): Record<string, unknown> {
  return {
    autopilotId: run.autopilotId,
    status: run.status,
    total: run.total,
    doneCount: run.doneCount,
    failedCount: run.failedCount,
    currentSlot: run.currentSlot,
    currentKeyword: run.currentKeyword,
    lastError: run.lastError,
    logs: run.logs.slice(-12),
    startedAt: run.startedAt,
    doneAt: run.doneAt,
    finishing: run.finishing
  }
}

// ── Engine control ───────────────────────────────────────────────────────────

/** Concurrent searches per run. The images stage is network-bound: engine
 *  queries are throttled by the politeness gate, downloads are capped at 8s,
 *  and the CPU-heavy QA now runs in ONE warm daemon process — and each slot
 *  evaluates its candidate batch in PARALLEL, so 8 workers keep the network
 *  saturated without starving the 2-core box. */
const SEARCH_PARALLEL = 8

/**
 * Start (or re-attach to) the real-photo fetch engine for an awaiting
 * search-mode run. No bridge, no login — this always CAN run (and never
 * depends on any AI quota).
 */
export async function startSearchAuto(
  autopilotId: string
): Promise<{ ok: boolean; error?: string; alreadyRunning?: boolean }> {
  cleanupExpiredSearchRuns()

  const existing = searchAutoRuns.get(autopilotId)
  if (existing && (existing.status === 'running' || existing.status === 'starting')) {
    return { ok: true, alreadyRunning: true }
  }

  const job = getAutopilotJob(autopilotId)
  if (!job) return { ok: false, error: 'Autopilot run not found (it may have expired).' }
  if (job.status !== 'awaiting_images') {
    return { ok: false, error: `This run is not waiting for images (status: ${job.status}).` }
  }
  if (!job.live.images.jobId) return { ok: false, error: 'This run has no image job.' }
  const imageJob = getFlowImageJob(job.live.images.jobId)
  if (!imageJob || !imageJob.prompts || imageJob.status !== 'awaiting') {
    return { ok: false, error: 'The image job is not ready (keywords missing).' }
  }
  if (imageJob.mode !== 'search') {
    return { ok: false, error: `This run uses the "${imageJob.mode}" image source, not Google search.` }
  }

  // Restart semantics: slots that failed earlier (usually transient upstream
  // hiccups) go back to pending — this run is an explicit retry request.
  const resetCount = resetFlowSlotErrors(job.live.images.jobId)

  const run: SearchAutoRun = {
    autopilotId,
    userId: job.userId,
    imageJobId: job.live.images.jobId,
    status: 'starting',
    total: imageJob.total,
    // Continue from the current state — a restart retries only what is
    // missing/failed; already-saved photos are not re-counted from zero.
    doneCount: imageJob.completed,
    failedCount: 0,
    currentSlot: null,
    currentKeyword: null,
    lastError: null,
    logs: [],
    startedAt: Date.now(),
    doneAt: null,
    stopRequested: false,
    finishing: false,
    usedUrls: new Set<string>(),
    usedHashes: new Set<string>(),
    enginesSeen: new Set<string>(),
    queryCache: new Map<string, { fetched: FetchResult; cachedAt: number; emptyStreak?: number }>(),
    qaCalls: 0,
    processedSlots: 0
  }
  searchAutoRuns.set(autopilotId, run)
  const googleApi = hasGoogleCseCredentials(job)
  log(
    run,
    `Engine started (Z.ai-FREE) — ${run.total} keyword pairs, exact target ${imageJob.targetWidth}×${imageJob.targetHeight} (16:9). ` +
      `Engine ladder: ${googleApi ? 'official Google Images API' : 'always-available web-photo index'}${
        process.env.AUTOTUBE_BROWSER_ENGINE === '1' ? ' → live Google browser' : ''
      }. ` +
      `Every photo is verified LOCALLY (clean via OCR · sharp · exact dimensions) — no AI calls, no quota.${resetCount > 0 ? ` Retrying ${resetCount} slot(s) that failed earlier.` : ''}`
  )
  void worker(run)
  return { ok: true }
}

export function stopSearchAuto(autopilotId: string): { ok: boolean; error?: string } {
  const run = searchAutoRuns.get(autopilotId)
  if (!run) return { ok: false, error: 'No Google-search run for this job.' }
  if (run.status !== 'running' && run.status !== 'starting') {
    return { ok: false, error: `The search run already finished (${run.status}).` }
  }
  run.stopRequested = true
  log(run, 'Stop requested — halting after the current searches.')
  return { ok: true }
}

function hasGoogleCseCredentials(job: AutopilotJobInternal): boolean {
  const s = job.settings as unknown as { googleApiKey?: string; googleCx?: string }
  // AUDIT fix (B7): direct Google needs BOTH the key AND the engine id (cx).
  // Checking only the key made the "Engine ladder: official Google Images
  // API" log line false and paid a useless CSE attempt on every ladder query.
  const key = s.googleApiKey?.trim() || process.env.GOOGLE_CSE_KEY?.trim()
  const cx = s.googleCx?.trim() || process.env.GOOGLE_CSE_CX?.trim()
  return Boolean(key && cx)
}

// ── worker ───────────────────────────────────────────────────────────────────

/** Download attempts per query before moving to the next query in the
 *  ladder. 3 (was 6): with the pre-download metadata size gate and the
 *  zero-overlap hard reject, the candidates that REACH download are far more
 *  likely to pass QA — deep retry chains mostly re-downloaded garbage. */
const CANDIDATE_ATTEMPTS = 3

/** Fetch + save ONE slot — the zero-Z.ai ladder:
 *  1. PRIMARY keyword (the chunk's literal concrete subject — or its best
 *     visual-metaphor translation for abstract chunks),
 *  2. ALTERNATE keyword (a different concrete visual on the same meaning),
 *  3. BROADENED keyword (fallback),
 *  Each query walks its ranked REAL-PHOTO candidates: download → local QA
 *  (clean · sharp · geometry). Candidates rejected locally fall through to
 *  the next-best photo. (No AI-generated fallback in search mode — this
 *  source is strictly REAL photos per the user's requirement; a slot that
 *  cannot be filled is marked failed and can be retried or uploaded.) */
async function processSlot(run: SearchAutoRun, slotIndex: number): Promise<void> {
  const imageJob = getFlowImageJob(run.imageJobId)
  if (!imageJob) return
  const slot = imageJob.slots[slotIndex]
  // Re-check pending at claim time — a manual upload may have filled it.
  if (!slot || slot.status !== 'pending') return

  // ── MEMORY GUARD (2026-09 crash post-mortem): the box has 4GB / no swap;
  // a kernel OOM kill mid-run destroys ALL job state (a 36/400 run was lost
  // that way). When free RAM drops below ~350MB, park this slot a moment
  // (max 30s) so in-flight buffers drain before we add another 3-candidate
  // download+QA batch. Slow beats dead. ──
  for (let guard = 0; freemem() < 350 * 1024 * 1024 && guard < 15; guard++) {
    await sleep(2_000)
  }

  let primary = imageJob.prompts[slotIndex]
  if (!primary) {
    markFlowSlotError(run.imageJobId, slotIndex, 'No keyword was written for this slot.')
    run.failedCount++
    return
  }
  // Self-heal legacy keywords: any that came from the old LLM writer (or the
  // fallback) are still fine to search with — but if a keyword is empty-ish,
  // rebuild it locally from the chunk text (character-aware when the job
  // detected script characters; chunks naming no character carry the
  // script's MAIN character — owner rule "just onhi ki images").
  if (primary.trim().length < 3) {
    const rebuilt = extractKeywordPair(
      slot.chunkText ?? '',
      imageJob.characters,
      imageJob.characters?.[0]
    )
    primary = rebuilt.primary
  }
  const alternate = imageJob.altPrompts?.[slotIndex] || `${primary.slice(0, 80)} wide shot`
  const chunkText = slot.chunkText ?? ''

  run.currentSlot = slotIndex
  run.currentKeyword = primary
  const target = `${imageJob.targetWidth}×${imageJob.targetHeight}`

  const job = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
  const s = (job?.settings ?? {}) as unknown as {
    googleApiKey?: string
    googleCx?: string
  }
  const fetchCtx = {
    cseKey: s.googleApiKey?.trim() || process.env.GOOGLE_CSE_KEY?.trim(),
    cseCx: s.googleCx?.trim() || process.env.GOOGLE_CSE_CX?.trim(),
    log: (m: string) => log(run, m)
  }

  // CHARACTER-FIRST LADDER (owner request — "hur hall ma" + "just onhi ki
  // images"): when the script's detected characters include one mentioned in
  // THIS chunk, its query is tried BEFORE the keyword ladder. The keyword
  // writer already prefers character queries for those chunks — this
  // guarantees the behavior even for legacy/self-healed prompts. And when the
  // script HAS characters but this chunk names none, the script's MAIN
  // character is still tried before the generic broadened query — the image
  // should show a script character, not a random stock photo.
  const charQueries: string[] = []
  for (const name of charactersInChunk(chunkText, imageJob.characters ?? [])) {
    const q = name.trim()
    if (q.length >= 3 && !charQueries.includes(q)) charQueries.push(q)
  }
  const mainCharacter = (imageJob.characters ?? [])[0]?.trim() ?? ''
  const mainCharacterFallback: string[] =
    charQueries.length === 0 && mainCharacter.length >= 3 && imageJob.characters?.length
      ? [mainCharacter]
      : []

  const queries = [
    ...charQueries,
    primary,
    alternate,
    ...mainCharacterFallback,
    broadenQuery(primary, chunkText)
  ]
  let lastReject: string | null = null
  const slotStart = Date.now()
  // URLs this slot already tried and lost (download/QA/duplicate/save) —
  // the next query in the ladder usually compacts to the SAME engine query
  // and would otherwise re-download the exact same photos. Skipping them
  // spends the 3 attempts on FRESH candidates instead (9 unique candidates
  // across the 3-query ladder, vs re-trying the same top 3).
  const slotTriedUrls = new Set<string>()
  // AUDIT fix (B4): ladder steps whose COMPACTED engine query equals an
  // already-tried step are skipped — the old "alternate/broadened" retries
  // frequently compacted to the identical query, re-fetching the same empty
  // result via the cache (zero ladder diversity, measured 0.0s failures).
  const slotTriedEngineQueries = new Set<string>()

  for (const query of queries) {
    if (run.stopRequested) return
    if (!query || query.trim().length < 3) continue
    try {
      run.currentKeyword = query
      // RELEVANCE: search engines match 2-4 concrete nouns far better than
      // long descriptive phrases — compact the keyword for the ENGINE call
      // and use the same compacted tokens for overlap ranking.
      const engineQuery = compactQueryForEngine(query)
      if (slotTriedEngineQueries.has(engineQuery)) {
        // identical engine query as an earlier ladder step — the cache would
        // return the same result; spend this slot's time on real diversity.
        continue
      }
      slotTriedEngineQueries.add(engineQuery)
      // SPEED + AUDIT fix (B12): cache candidates per unique engineQuery.
      // Successful fetches cache for the run's lifetime. EMPTY results used
      // to cache for a flat 60s — with every engine failing, each 60s window
      // re-fetched every distinct failing engineQuery across slots (wasted
      // requests holding the 3-permit engine gate). The negative TTL now
      // ESCALATES with the streak: 60s → 5min → 15min.
      const cached = run.queryCache.get(engineQuery)
      let fetched: FetchResult | null = null
      if (cached) {
        if (cached.fetched.candidates.length > 0) {
          fetched = cached.fetched
        } else {
          const streak = cached.emptyStreak ?? 0
          const negTtl = 60_000 * Math.pow(5, Math.min(streak, 2))
          if (Date.now() - cached.cachedAt < negTtl) fetched = cached.fetched
        }
      }
      if (!fetched) {
        fetched = await fetchRealPhotoCandidates(engineQuery, {
          targetWidth: imageJob.targetWidth ?? 1920,
          ctx: fetchCtx
        })
        run.queryCache.set(engineQuery, {
          fetched,
          cachedAt: Date.now(),
          emptyStreak:
            fetched.candidates.length === 0 ? (cached?.emptyStreak ?? 0) + 1 : 0
        })
      }
      if (fetched.engine && !run.enginesSeen.has(fetched.engine)) {
        run.enginesSeen.add(fetched.engine)
      }
      const ranked = rankCandidates(fetched.candidates, engineQuery, run.usedUrls)

      if (ranked.length === 0) {
        lastReject = 'no usable real-photo candidates for this query'
        log(run, `Slot ${slotIndex + 1}: "${query}" → ${lastReject}.`)
        continue
      }

      let saved = false
      let attemptsLeft = CANDIDATE_ATTEMPTS
      for (let ci = 0; ci < ranked.length && attemptsLeft > 0 && !saved; ) {
        if (run.stopRequested) return
        // SPEED (parallel candidate batch): the images stage is network-bound
        // and the old serial ladder paid full download+QA latency per
        // candidate — measured 5.0s effective/slot → ~32 min for a 387-slot
        // video. One batch downloads + QA's up to CANDIDATE_ATTEMPTS
        // candidates CONCURRENTLY; rank preference is preserved by walking
        // the verified results in rank order and saving the FIRST that passes
        // every gate.
        const batch: typeof ranked = []
        while (batch.length < attemptsLeft && ci < ranked.length) {
          const cand = ranked[ci++]
          if (slotTriedUrls.has(cand.url)) continue
          batch.push(cand)
        }
        if (batch.length === 0) continue
        attemptsLeft -= batch.length

        // Download the whole batch concurrently (8s hard timeout inside
        // downloadPhoto; failed downloads come back null).
        const downloaded: { cand: (typeof ranked)[number]; bytes: Buffer }[] = (
          await Promise.all(
            batch.map(async (cand) => {
              try {
                const bytes = await downloadPhoto(cand.url)
                return { cand, bytes: bytes as Buffer }
              } catch (dlErr) {
                lastReject = dlErr instanceof Error ? dlErr.message : String(dlErr)
                slotTriedUrls.add(cand.url)
                return null // some hosts refuse hotlinks — next candidate
              }
            })
          )
        ).filter((d): d is { cand: (typeof ranked)[number]; bytes: Buffer } => d !== null)

        // Local QA (clean · sharp · geometry) on every downloaded buffer in
        // parallel — the warm daemon answers concurrent requests. TS 5.5+
        // infers the null-filter predicate — the QA-passed entries only.
        const verified = (
          await Promise.all(
            downloaded.map(async (d) => {
              const qa = await localVerifyImage(d.bytes, run)
              // width/height coalesce to 0 only when the daemon omitted them
              // (defensive — the ok-branch guarantees real dimensions).
              if (qa.ok)
                return {
                  ...d,
                  width: qa.width ?? 0,
                  height: qa.height ?? 0,
                  sharpness: qa.sharpness,
                  ahash: qa.ahash
                }
              lastReject = qa.reason ?? 'local verification failed'
              slotTriedUrls.add(d.cand.url)
              log(run, `Slot ${slotIndex + 1}: rejected a candidate — ${lastReject}, trying next…`)
              return null
            })
          )
        ).filter((v) => v !== null)

        for (const v of verified) {
          if (run.stopRequested) return
          // ── DUPLICATE gate: the same photo is often served from several
          // URLs (mirrors, re-encodes). A near-identical aHash means the
          // video would visibly REPEAT a photo — reject and try the next. ──
          if (v.ahash && isDuplicatePhoto(run.usedHashes, v.ahash)) {
            lastReject = 'duplicate photo — an earlier slot already used this image'
            slotTriedUrls.add(v.cand.url)
            log(run, `Slot ${slotIndex + 1}: rejected a candidate — ${lastReject}, trying next…`)
            continue
          }

          // The autopilot job must still be paused and waiting.
          const jobNow = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
          if (!jobNow || jobNow.status !== 'awaiting_images') {
            log(run, 'The autopilot job left the awaiting state — halting.')
            run.stopRequested = true
            return
          }

          const save = await saveFlowImage(
            run.imageJobId,
            slotIndex,
            v.bytes,
            `real-photo-${slotIndex + 1}.jpg`
          )
          if (save.ok) {
            run.usedUrls.add(v.cand.url)
            if (v.ahash) run.usedHashes.add(v.ahash)
            run.doneCount++
            mirrorToAutopilot(jobNow, 'search')
            log(
              run,
              `Slot ${slotIndex + 1}/${run.total} — verified real photo ${v.width}×${v.height} (sharpness ${v.sharpness?.toFixed(0)}, clean) → ${target} [${fetched.engine}] (${((Date.now() - slotStart) / 1000).toFixed(1)}s)`
            )
            run.currentSlot = null
            run.currentKeyword = null
            saved = true
            break
          }
          lastReject = save.error ?? 'Saving the image failed.'
          slotTriedUrls.add(v.cand.url)
          // saving failed on this candidate — try the next one
        }
      }

      if (saved) return
      // else: fall through to the next query (alternate / broadened)
    } catch (err) {
      lastReject = err instanceof Error ? err.message : String(err)
      // next query in the ladder
    }
  }

  // All queries exhausted without a verified real photo. NO AI fallback in
  // this source (real photos only, strictly Z.ai-free) — mark the slot
  // failed; the engine restart retries it and manual upload stays available.
  if (run.stopRequested) return
  run.failedCount++
  run.lastError = lastReject ?? 'No usable real photo could be found.'
  markFlowSlotError(
    run.imageJobId,
    slotIndex,
    `No verified real photo — ${lastReject?.slice(0, 140) ?? 'all candidates rejected'}`
  )
  // AUDIT fix (B5 — silent failures): the failure was mirrored onto the IMAGE
  // job only — the autopilot run's live.images.failed stayed 0 during the
  // whole failure storm, so the status UI showed "working" while every slot
  // died. Mirror the fresh counters onto the autopilot job on failure too.
  const jobAfterFail = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
  if (jobAfterFail && jobAfterFail.status === 'awaiting_images') {
    mirrorToAutopilot(jobAfterFail, 'search')
  }
  log(
    run,
    `Slot ${slotIndex + 1}: failed — ${lastReject?.slice(0, 120) ?? 'no usable photo'} (${((Date.now() - slotStart) / 1000).toFixed(1)}s). Retry the engine or upload manually.`
  )
}

async function worker(run: SearchAutoRun): Promise<void> {
  try {
    run.status = 'running'

    // Round-trip loop: keep taking pools of pending slots until none remain
    // (a manual "remove" can re-open slots; retries happen inside processSlot).
    for (;;) {
      if (run.stopRequested) break
      const job = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
      if (!job || job.status !== 'awaiting_images') {
        log(run, 'The autopilot job left the awaiting state — engine halting.')
        run.status = 'stopped'
        break
      }
      const imageJob = getFlowImageJob(run.imageJobId)
      if (!imageJob) {
        run.status = 'error'
        run.lastError = 'The image job expired while fetching.'
        break
      }

      const pending = imageJob.slots.filter((s) => s.status === 'pending').map((s) => s.index)
      if (pending.length === 0) break // every slot resolved — success path

      // Claim-free pool: processSlot re-checks 'pending' at start, and the
      // cursor only moves forward within THIS pool snapshot.
      let cursor = 0
      const pool = Array.from(
        { length: Math.min(SEARCH_PARALLEL, pending.length) },
        () =>
          (async (): Promise<void> => {
            while (!run.stopRequested) {
              const my = cursor++
              if (my >= pending.length) return
              await processSlot(run, pending[my])
              run.processedSlots++
              // AUDIT fix (B6 — circuit breaker): a dead/rate-limited engine
              // used to be reported as "no results", so the sweep ground all
              // remaining slots through 3 futile queries each (hours,
              // worst-case). The engine health streak (consecutive
              // NETWORK/HTTP failures, not empty result sets) trips the
              // breaker: stop the round, surface an honest engine-level
              // error, keep the run paused for retry/manual upload.
              if (!run.stopRequested && getPhotoEngineHealth().consecutiveFailures >= 8) {
                run.stopRequested = true
                run.lastError =
                  'The web-photo engine is unreachable or rate-limited — the sweep paused early. Retry the fetch engine in a few minutes, or upload photos manually.'
                log(run, `Circuit breaker — ${run.lastError}`)
              }
            }
          })()
      )
      await Promise.all(pool)

      // If every slot of THIS pool failed (no new pending), don't loop forever.
      const after = getFlowImageJob(run.imageJobId)
      const stillPending = after?.slots.filter((s) => s.status === 'pending').length ?? 0
      if (stillPending === pending.length && !run.stopRequested) {
        // No progress in this round — all failed. Stop retrying.
        log(run, 'No progress in the last round — stopping (manual upload remains available).')
        break
      }
    }

    // ── SPEED telemetry: stage summary ────────────────────────────────────
    if (run.processedSlots > 0) {
      const wallS = (Date.now() - run.startedAt) / 1000
      log(
        run,
        `Stage summary: ${run.processedSlots} slots in ${wallS.toFixed(0)}s (avg ${(wallS / run.processedSlots).toFixed(1)}s/slot, ${run.qaCalls} QA calls).`
      )
    }

    // ── finalization ───────────────────────────────────────────────────────
    if (run.status === 'running') {
      const imageJob = getFlowImageJob(run.imageJobId)
      const job = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
      const completed = imageJob?.completed ?? 0
      const total = imageJob?.total ?? run.total

      if (
        imageJob &&
        job &&
        job.status === 'awaiting_images' &&
        !run.stopRequested && // a user STOP must win over auto-finish
        completed > 0 &&
        total > 0
      ) {
        // FULL AUTOPILOT: resume video assembly automatically. Slots that
        // could not be filled are NOT a blocker — flow-finish's
        // fill-don't-compact copies the nearest neighbor's photo into every
        // missing slot, keeping slot i ↔ chunk i alignment intact (a paused
        // "assemble manually" state would break the hands-off promise for a
        // 387-slot video just because 3 slots failed). Only a total failure
        // (zero photos) stays paused for the manual path.
        const missing = Math.max(0, total - completed)
        run.finishing = true
        mirrorToAutopilot(job, 'search')
        log(
          run,
          `All done — ${completed} real photos fetched${missing > 0 ? ` (${missing} slot(s) will reuse a neighbor photo to keep narration alignment)` : ''} — resuming video assembly automatically.`
        )
        const fin = await callRoute(
          flowFinishPOST,
          jsonPOST(
            `${INTERNAL_BASE}/api/autopilot/flow-finish`,
            {
              autopilotId: run.autopilotId
            },
            job.userId
          )
        )
        if (fin.ok) {
          run.status = 'completed'
          log(run, 'Video assembly resumed — the run is back to "running".')
        } else {
          run.status = 'error'
          run.lastError = String(fin.json.error ?? 'flow-finish failed.')
          log(run, `Auto-finish failed — ${run.lastError}`)
        }
        run.finishing = false
      } else if (run.stopRequested) {
        run.status = 'stopped'
        log(
          run,
          `Stopped — ${completed}/${total} photos fetched. Press "Assemble video" or restart the fetch engine.`
        )
      } else if (completed > 0) {
        run.status = 'partial'
        log(
          run,
          `${completed}/${total} photos fetched — press "Assemble video" to continue with these, or restart the fetch engine for the rest.`
        )
      } else {
        run.status = 'error'
        if (!run.lastError) {
          run.lastError =
            'No photos could be fetched. Check the engine log — manual upload remains available.'
        }
      }

      // AUDIT fix (B3 — the stuck "Fetching real photos…" UI): when the engine
      // ends with ZERO photos (or trips the circuit breaker), the autopilot
      // job previously stayed in 'awaiting_images' with NO error anywhere —
      // the run sat "working" forever (observed for 2+ days). Mirror the
      // engine's terminal error onto job.live.images.error so the status
      // snapshot shows WHY the stage is stalled, while keeping the run
      // paused (restart / manual upload / the recovery watchdog still work).
      if (run.status === 'error') {
        const jobEnd = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
        if (jobEnd && jobEnd.status === 'awaiting_images') {
          jobEnd.live.images.error = run.lastError ?? undefined
          mirrorToAutopilot(jobEnd, 'search')
        }
      }
    }
  } catch (err) {
    run.status = 'error'
    run.lastError = err instanceof Error ? err.message : String(err)
    log(run, `Engine crashed — ${run.lastError}`)
  } finally {
    if (run.status === 'starting') run.status = 'stopped'
    run.currentSlot = null
    run.currentKeyword = null
    run.doneAt = Date.now()
  }
}
