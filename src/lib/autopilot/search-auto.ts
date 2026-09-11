// ── AutoTube real-photo fetch engine ('search' image source) ─────────────────
//
// The second image source. When a run uses imageSource 'search', the pipeline
// analyzes the script into a ranked ENTITY plan (src/lib/entity-plan.ts),
// pauses in 'awaiting_images' — and THIS engine takes over:
//
//   1. walks the pending image slots (8 searches in parallel),
//   2. queries the engine ladder in src/lib/google-image-fetch.ts
//      (Google Custom Search API → live Google browser → always-reachable
//      web-photo index — see that file),
//   3. downloads the best REAL-PHOTO candidate matching the slot's
//      entity-anchored keyword,
//   4. verifies it LOCALLY (scripts/image_qa.py: exact dimensions, aspect,
//      sharpness via Laplacian variance, clean-check via OCR — watermarks,
//      logos and text overlays are rejected),
//   5. RULE 1 RELEVANCE VALIDATION LAYER: every candidate that passes local
//      QA is validated against the slot's ENTITY (the person / place /
//      company / product the script analysis anchored this slot to) — a
//      vision-language-model check of the actual image CONTENT, falling
//      back to STRICT metadata matching (title/slug must echo the entity or
//      query) when the VLM is unavailable. Off-topic photos (the random
//      vegetables / cartoons / unrelated people of the old pipeline) are
//      rejected BEFORE they can enter the final video timeline.
//   6. saves it into the slot via saveFlowImage, which normalizes every
//      image to the EXACT target size — 1920×1080 Full HD or 3840×2160 4K,
//      always 16:9,
//   7. mirrors progress onto the autopilot job (the pause UI fills live),
//   8. when EVERY slot is filled with a unique relevant photo, calls POST
//      /api/autopilot/flow-finish internally so video assembly resumes with
//      no user click. A shortfall is reported HONESTLY (status 'partial' —
//      the same image is never repeated across slots).
//
// A slot that truly cannot be filled with a relevant real photo is marked
// failed and can be retried (engine restart) or uploaded manually.

import { execFile, spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import { promisify } from 'util'
import { writeFileSync, unlinkSync, existsSync } from 'fs'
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
import { verifyImageRelevance } from '@/lib/entity-plan'
import { imageAhashBuffer, imageAhashFile, isNearDuplicateImage, IMAGE_AHASH_NEAR_DUPLICATE_BITS } from '@/lib/video/image-ahash'
import { getFlowImageJob, markFlowSlotError, resetFlowSlotErrors, bumpFlowJobRestartCount, saveFlowImage, removeFlowImage } from '@/app/api/images/route'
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
  /** RULE 4 — automatic re-sweeps this run has consumed (bounded at 1: a
   *  second sweep re-tried failed slots with fresh candidates before the
   *  engine settles into an honest 'partial' state). */
  autoRetries: number
  /** RESTART SALT (2026-12): seeds the per-occurrence variant rotation with
   *  the job's lifetime restart count, so each ENGINE RESTART (manual retry
   *  or watchdog re-kick) searches fresh sub-topic pools + deeper engine
   *  pages instead of re-running the exact queries that already failed
   *  (the 54→60→61 diminishing-returns pattern of the Ronaldo run). */
  restartSalt: number
  /** RULE 1 telemetry — VLM relevance checks performed / rejections. */
  relevanceChecks: number
  relevanceRejects: number
  /** Internal (never serialized): URLs already used — no duplicate photos. */
  usedUrls: Set<string>
  /** Internal (never serialized): aHashes of accepted photos — near-duplicate
   *  photos (same picture, different URL/re-encode) are rejected. */
  usedHashes: Set<string>
  /** Internal (never serialized): ffmpeg 8×8 aHashes (the EXACT hash +
   *  threshold the assembly-time NO-REPEAT gate uses) of photos this run
   *  has CLAIMED — checked-and-added inside a per-run SERIALIZED commit so
   *  parallel slot workers can never commit the same picture twice. The
   *  PIL-hash gate above is a cheap pre-filter; THIS is the authoritative
   *  gate. `rawAhashes` hash the downloaded buffers; `fileAhashes` hash the
   *  SAVED 1920×1080 cover-cropped JPEGs — the assembly gate hashes those
   *  exact files, and two different photos can CONVERGE after the 16:9 crop
   *  (distance > 6 raw, ≤ 6 cropped), so the saved artifact is the ground
   *  truth: a pair the assembly would reject never lands on disk. */
  savedAhashes: string[]
  savedRawAhashes: string[]
  /** Internal (never serialized): serializes the COMMIT section (dup checks
   *  + claim + save + saved-file check + revert) — the download/QA/relevance
   *  work stays parallel, only the ~200ms commit is one-at-a-time per run. */
  commitQueue: Promise<unknown>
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
    finishing: run.finishing,
    // RULE 1 telemetry (tests read these to prove the relevance layer ran).
    relevanceChecks: run.relevanceChecks,
    relevanceRejects: run.relevanceRejects,
    autoRetries: run.autoRetries
  }
}

// ── Engine control ───────────────────────────────────────────────────────────

/** Concurrent searches per run. The images stage is network-bound: engine
 *  queries are throttled by the politeness gate, downloads are capped at 8s,
 *  and the CPU-heavy QA now runs in ONE warm daemon process — and each slot
 *  evaluates its candidate batch in PARALLEL, so 8 workers keep the network
 *  saturated without starving the 2-core box. */
const SEARCH_PARALLEL = 8

/** RULE 4 (resume-from-disk): rebuild the duplicate gates from the images
 *  already saved on disk, so a restarted engine (server restart / reconnect)
 *  never accepts a near-duplicate of an already-landed photo. The QA daemon
 *  computes each file's aHash (~1.3s/image, parallel). */
const IMAGE_DIR_ROOT_LOCAL = process.env.AUTOTUBE_IMAGE_DIR || '/tmp/autotube-images'
async function seedDuplicateGatesFromDisk(run: SearchAutoRun): Promise<number> {
  const imageJob = getFlowImageJob(run.imageJobId)
  if (!imageJob) return 0
  const doneSlots = imageJob.slots.filter((s) => s.status === 'done')
  let seeded = 0
  await Promise.all(
    doneSlots.map(async (slot) => {
      const p = `${IMAGE_DIR_ROOT_LOCAL}/${run.imageJobId}/${slot.index}.jpg`
      if (!existsSync(p)) return
      try {
        const r = await qaAnalyze(p)
        if (r.ahash) {
          run.usedHashes.add(r.ahash)
          seeded++
        }
      } catch {
        /* best effort — the URL gate + per-slot file checks remain */
      }
      // Seed the AUTHORITATIVE ffmpeg-hash gate too (same hash the assembly
      // gate uses): on resume, a picture already on disk for slot i must be
      // rejected for every other slot — never re-downloaded as a "fresh"
      // candidate and never committed twice.
      try {
        const fh = await imageAhashFile(p)
        if (fh && !isNearDuplicateImage(run.savedAhashes, fh)) run.savedAhashes.push(fh)
      } catch {
        /* undecodable file — the URL gate + per-slot checks remain */
      }
    })
  )
  return seeded
}

/**
 * Start (or re-attach to) the real-photo fetch engine for an awaiting
 * search-mode run. No bridge, no login — this always CAN run (and never
 * depends on any AI quota for the FETCH itself; the relevance layer falls
 * back to strict metadata matching when the VLM is unavailable).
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
  if (job.status === 'cancelled') {
    return { ok: false, error: 'This run was deleted — the engine will not start.' }
  }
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
  // A retry means the previous partial/error verdict is obsolete — clear the
  // stale live.images.error so the office UI stops showing "paused" and
  // honestly returns to "rendering in parallel" while the engine works.
  if (job.live.images.error) {
    job.live.images.error = undefined
  }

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
    autoRetries: 0,
    // RESTART SALT: bump the job's lifetime restart counter and rotate the
    // variant/page salt with it — every restart searches FRESH pools (see
    // the restartSalt field doc above).
    restartSalt: bumpFlowJobRestartCount(job.live.images.jobId) * 7,
    relevanceChecks: 0,
    relevanceRejects: 0,
    usedUrls: new Set<string>(),
    usedHashes: new Set<string>(),
    savedAhashes: [],
    savedRawAhashes: [],
    commitQueue: Promise.resolve(),
    enginesSeen: new Set<string>(),
    queryCache: new Map<string, { fetched: FetchResult; cachedAt: number; emptyStreak?: number }>(),
    qaCalls: 0,
    processedSlots: 0
  }
  searchAutoRuns.set(autopilotId, run)
  // RULE 4 — resume, never restart: seed the duplicate gates from the images
  // already on disk so resumed slots don't collide with completed ones.
  const seededHashes = await seedDuplicateGatesFromDisk(run)
  const googleApi = hasGoogleCseCredentials(job)
  log(
    run,
    `Engine started — ${run.total} entity-anchored slots, exact target ${imageJob.targetWidth}×${imageJob.targetHeight} (16:9). ` +
      `Resuming at image ${imageJob.completed + 1}/${imageJob.total}${seededHashes > 0 ? ` (${seededHashes} existing photo hashes re-armed — no repeats)` : ''}. ` +
      `Engine ladder: ${googleApi ? 'official Google Images API' : 'always-available web-photo index'}${
        process.env.AUTOTUBE_BROWSER_ENGINE === '1' ? ' → live Google browser' : ''
      }. ` +
      `Every photo is verified LOCALLY (clean via OCR · sharp · exact dimensions) + validated for ENTITY RELEVANCE before it can enter the timeline.${resetCount > 0 ? ` Retrying ${resetCount} slot(s) that failed earlier.` : ''}`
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

// ── PER-OCCURRENCE QUERY DIVERSITY (2026-11 fix for the "77/136 stuck" run) ──
//
// A documentary script anchors MOST of its slots to the SAME entity (a
// 136-slot Queen-Elizabeth script: ~60 slots → "Queen Elizabeth II"). All of
// those slots used to compact to the IDENTICAL engine query, so every one of
// them drew from one ~40-photo pool — after the unique landscape photos were
// claimed, the rest died as duplicates and the run stalled at a honest
// 'partial' 77/136. The fix: the Nth slot about an entity searches a DIFFERENT
// sub-topic ("… coronation", "… 1970s", "… state banquet", …), and the plain
// entity query also pages DEEPER into the engines (Bing `first`, Commons
// `gsroffset`) as N grows. Relevance is untouched: every variant KEEPS the
// entity tokens, and the VLM/metadata layer still validates against the
// slot's entity — diversity of SOURCE, not of subject.
// watcher-ping-2 (2026-11 server-module reload probe)
const ENTITY_VARIANTS = [
  'portrait',
  'ceremony',
  'official visit',
  'public appearance',
  'meeting',
  'speech',
  'young',
  'vintage',
  'archive',
  'press',
  '1960s',
  '1970s',
  '1980s',
  '1990s',
  '2000s',
  '2010s',
  'documentary',
  'receiving guests',
  'state banquet',
  'parade',
  'crowd',
  'stage',
  'interview',
  'rare',
  'greeting',
  'trooping',
  'inauguration',
  'celebration'
]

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
  // RULE 1 — the entity this slot's image must depict (the validation anchor
  // for the relevance layer below). Legacy jobs without slotEntities fall
  // back to the primary query.
  const slotEntity = (imageJob.slotEntities?.[slotIndex] ?? '').trim() || primary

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

  // ENTITY-ANCHORED fallbacks (RULE 1): the last-resort queries stay tied to
  // the slot's entity instead of drifting to random chunk-tail nouns — the
  // old broadened query could pull in completely unrelated subjects.
  const entityFallbacks: string[] = []
  if (slotEntity && slotEntity.length >= 3) {
    entityFallbacks.push(`${slotEntity} photo`)
    const sceneW = chunkText
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 4 && !ENGINE_GENERIC_WORDS.has(w.toLowerCase()))
      .slice(-3)
      .join(' ')
    if (sceneW.trim().length >= 4) entityFallbacks.push(`${slotEntity} ${sceneW.trim()}`)
  }

  // ── PER-OCCURRENCE DIVERSITY: how many EARLIER slots target this same
  // entity? The Nth occurrence searches different sub-topics (and pages
  // deeper on the plain entity query) so 60 slots about "Queen Elizabeth II"
  // no longer all draw from one ~40-photo pool and die as duplicates at
  // slot ~40. The sweep salt (run.autoRetries) rotates the variant pick so an
  // automatic re-sweep tries FRESH sub-topics, not the same exhausted ones. ──
  const normEnt = (s: string | undefined | null) => (s ?? '').trim().toLowerCase()
  const entityList = imageJob.slotEntities ?? []
  let occurrence = 0
  for (let j = 0; j < slotIndex; j++) {
    const ej = normEnt(entityList[j])
    if (ej ? ej === normEnt(slotEntity) : normEnt(imageJob.prompts[j]) === normEnt(primary)) {
      occurrence++
    }
  }
  const sweepSalt = (run.autoRetries ?? 0) * 7 + (run.restartSalt ?? 0)
  const variantA = ENTITY_VARIANTS[(occurrence + sweepSalt) % ENTITY_VARIANTS.length]
  const variantB =
    ENTITY_VARIANTS[(occurrence + sweepSalt + 11) % ENTITY_VARIANTS.length]
  const entityVariants: string[] =
    occurrence > 0 && slotEntity.length >= 3
      ? [`${slotEntity} ${variantA}`, `${slotEntity} ${variantB}`]
      : []
  // Deeper ENGINE pages for the plain-entity query as occurrences pile up
  // (Bing `first`, Commons `gsroffset` — see fetchRealPhotoCandidates). The
  // ×3 spread sends consecutive same-entity slots to DIFFERENT depths (page
  // 1–10 of a major entity's Commons search is thousands of files; pages 5+
  // measured full of fresh high-res landscape photos after pages 1–4 were
  // exhausted by the first ~80 slots).
  const plainEntityKey = compactQueryForEngine(slotEntity)
  const plainEntityPage = 1 + ((occurrence * 3 + sweepSalt) % 10)

  const queries = [
    ...entityVariants,
    ...charQueries,
    primary,
    alternate,
    ...mainCharacterFallback,
    ...entityFallbacks,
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
  // AUDIT fix (B4): ladder steps whose COMPACTED engine query (incl. the
  // engine page) equals an already-tried step are skipped — the old
  // "alternate/broadened" retries frequently compacted to the identical
  // query, re-fetching the same empty result via the cache (zero ladder
  // diversity, measured 0.0s failures).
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
      // Deeper page ONLY when this step IS the plain entity query (variants
      // are diverse on their own — no pagination needed there).
      const enginePage = engineQuery === plainEntityKey ? plainEntityPage : 1
      const engineQueryKey = enginePage > 1 ? `${engineQuery}#p${enginePage}` : engineQuery
      if (slotTriedEngineQueries.has(engineQueryKey)) {
        // identical engine query as an earlier ladder step — the cache would
        // return the same result; spend this slot's time on real diversity.
        continue
      }
      slotTriedEngineQueries.add(engineQueryKey)
      // SPEED + AUDIT fix (B12): cache candidates per unique engineQuery
      // (page included in the key — page 3 of "queen elizabeth ii" is a
      // DIFFERENT result set than page 1).
      // Successful fetches cache for the run's lifetime. EMPTY results used
      const cached = run.queryCache.get(engineQueryKey)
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
          ctx: fetchCtx,
          page: enginePage
        })
        run.queryCache.set(engineQueryKey, {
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
        // The ffmpeg aHash (the assembly gate's EXACT hash) is computed here
        // too, so the authoritative NO-REPEAT check below compares apples to
        // apples with video-assembly's findDuplicateImagePairs.
        const verified = (
          await Promise.all(
            downloaded.map(async (d) => {
              const qa = await localVerifyImage(d.bytes, run)
              // width/height coalesce to 0 only when the daemon omitted them
              // (defensive — the ok-branch guarantees real dimensions).
              if (!qa.ok) {
                lastReject = qa.reason ?? 'local verification failed'
                slotTriedUrls.add(d.cand.url)
                log(run, `Slot ${slotIndex + 1}: rejected a candidate — ${lastReject}, trying next…`)
                return null
              }
              let ffmpegAhash: string | undefined
              try {
                ffmpegAhash = await imageAhashBuffer(d.bytes)
              } catch {
                /* undecodable → the assembly gate treats it as a Stage-A
                   concern, not a dup signal; the PIL-hash gate still applies */
              }
              return {
                ...d,
                width: qa.width ?? 0,
                height: qa.height ?? 0,
                sharpness: qa.sharpness,
                ahash: qa.ahash,
                ffmpegAhash
              }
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

          // The autopilot job must still be paused and waiting (a CANCELLED
          // or otherwise-moved-on job halts the engine too — RULE 5).
          const jobNow = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
          if (!jobNow || jobNow.status !== 'awaiting_images') {
            log(run, 'The autopilot job left the awaiting state — halting.')
            run.stopRequested = true
            return
          }

          // ── RULE 1 — RELEVANCE VALIDATION LAYER ──
          // No image enters the final video timeline without proving it
          // depicts the slot's entity. VLM check of the actual content when
          // available; STRICT metadata matching (title/slug must echo the
          // query or entity) otherwise. This is what keeps bananas,
          // vegetables, cartoons and random people OUT of an Elon-Musk
          // video.
          run.relevanceChecks++
          const verdict = await verifyImageRelevance({
            bytes: v.bytes,
            entity: slotEntity,
            query: engineQuery,
            ahash: v.ahash
          })
          if (verdict.via === 'vlm') {
            if (!verdict.relevant) {
              run.relevanceRejects++
              lastReject = `relevance — the photo does not depict "${slotEntity}" (${verdict.reason || 'VLM judged it off-topic'})`
              slotTriedUrls.add(v.cand.url)
              log(run, `Slot ${slotIndex + 1}: rejected a candidate — ${lastReject}, trying next…`)
              continue
            }
          } else {
            // VLM unavailable → strict metadata fallback: the candidate's
            // title/URL slug must share a token with the slot's query or
            // entity (candidateMatchesQuery returns true when there is NO
            // text evidence at all — metadata can't prove it off-topic;
            // local QA stays the quality arbiter).
            // FRAGMENT-ENTITY FIX (2026-12, live-observed on the Ronaldo run):
            // the entity plan can anchor a slot to a NAME FRAGMENT ("Cristiano"
            // or "Ronaldo") while the photo's title echoes the OTHER fragment
            // ("Ronaldo signs for Al Nassr…") — a strictly-correct Ronaldo
            // photo rejected because neither fragment token overlapped. The
            // script's FULL character name ("Cristiano Ronaldo") is accepted
            // as an ADDITIONAL anchor: the metadata still has to echo the
            // script's character, so RULE 1 keeps its teeth (a vegetable photo
            // titled "Fresh vegetables" still fails every anchor).
            const metaOk =
              candidateMatchesQuery(v.cand, engineQuery) ||
              (slotEntity !== engineQuery && candidateMatchesQuery(v.cand, slotEntity)) ||
              (mainCharacter.length >= 3 && candidateMatchesQuery(v.cand, mainCharacter))
            if (!metaOk) {
              run.relevanceRejects++
              lastReject = `relevance — photo metadata shares nothing with "${slotEntity}"`
              slotTriedUrls.add(v.cand.url)
              log(run, `Slot ${slotIndex + 1}: rejected a candidate — ${lastReject}, trying next…`)
              continue
            }
          }

          // ── RULE 2 (NO REPEAT) — the AUTHORITATIVE content gate, run inside
          // a per-run SERIALIZED commit. Same hash, same threshold as
          // video-assembly's encode-time gate (image-ahash.ts), applied to
          // BOTH the raw buffer AND the saved 1920×1080 cover-cropped JPEG —
          // the exact artifact the assembly gate hashes. Two different photos
          // can CONVERGE after the 16:9 crop (distance > 6 raw, ≤ 6 cropped),
          // so a pair the assembly would reject is reverted BEFORE it can
          // land; a picture the assembly would accept is claimed atomically.
          // The serialization makes check+claim+save+revert one indivisible
          // section — parallel slot workers can never commit the same
          // picture twice. ──
          type CommitOutcome =
            | { kind: 'saved' }
            | { kind: 'dup'; reason: string }
            | { kind: 'error'; reason: string }
          const commit = await new Promise<CommitOutcome>((resolve) => {
            run.commitQueue = run.commitQueue.then(async (): Promise<CommitOutcome> => {
              try {
                // (a) raw-buffer gate — identical/mirrored source files
                if (v.ffmpegAhash && isNearDuplicateImage(run.savedRawAhashes, v.ffmpegAhash)) {
                  return { kind: 'dup', reason: `duplicate photo (raw content, hamming ≤ ${IMAGE_AHASH_NEAR_DUPLICATE_BITS}) — an earlier slot already used this picture` }
                }
                // (b) save (cover-crop to the exact target inside)
                const save = await saveFlowImage(
                  run.imageJobId,
                  slotIndex,
                  v.bytes,
                  `real-photo-${slotIndex + 1}.jpg`
                )
                if (!save.ok) return { kind: 'error', reason: save.error ?? 'Saving the image failed.' }
                // (c) saved-artifact gate — the assembly's exact file + hash.
                //     A near-duplicate here is REVERTED: slot back to pending,
                //     file removed, next candidate tried.
                const savedPath = `${IMAGE_DIR_ROOT_LOCAL}/${run.imageJobId}/${slotIndex}.jpg`
                let fileAhash: string | undefined
                try {
                  fileAhash = await imageAhashFile(savedPath)
                } catch {
                  /* undecodable artifact — Stage-A's concern, not a dup signal */
                }
                if (fileAhash && isNearDuplicateImage(run.savedAhashes, fileAhash)) {
                  removeFlowImage(run.imageJobId, slotIndex)
                  return { kind: 'dup', reason: `duplicate photo (after 16:9 crop, hamming ≤ ${IMAGE_AHASH_NEAR_DUPLICATE_BITS}) — visually the same picture as an earlier slot` }
                }
                // (d) CLAIM both hashes — the commit stands.
                if (v.ffmpegAhash) run.savedRawAhashes.push(v.ffmpegAhash)
                if (fileAhash) run.savedAhashes.push(fileAhash)
                return { kind: 'saved' }
              } catch (err) {
                return { kind: 'error', reason: err instanceof Error ? err.message : String(err) }
              }
            }).then(resolve, (err: unknown) => resolve({ kind: 'error', reason: err instanceof Error ? err.message : String(err) }))
          })

          if (commit.kind === 'dup') {
            lastReject = commit.reason
            slotTriedUrls.add(v.cand.url)
            log(run, `Slot ${slotIndex + 1}: rejected a candidate — ${lastReject}, trying next…`)
            continue
          }
          if (commit.kind === 'error') {
            lastReject = commit.reason
            slotTriedUrls.add(v.cand.url)
            // saving failed on this candidate — try the next one
            continue
          }

          // committed — bookkeeping
          {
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

      // ── RULE 1/NO-REPEAT — bounded auto re-sweep: when slots FAILED (not
      // merely pending), up to TWO automatic passes re-try them — and the
      // sweep salt (run.autoRetries) rotates the per-occurrence query
      // VARIANTS, so each re-sweep searches FRESH sub-topics for repeated
      // entities instead of re-hitting the same exhausted photo pool
      // (completed images are never touched). After that the engine settles
      // into the honest 'partial' state — the same image is never repeated
      // across slots and nothing is stretched.
      const after = getFlowImageJob(run.imageJobId)
      const stillPending = after?.slots.filter((s) => s.status === 'pending').length ?? 0
      const failedNow = after?.slots.filter((s) => s.status === 'error').length ?? 0
      if (
        stillPending === 0 &&
        failedNow > 0 &&
        run.autoRetries < 2 &&
        !run.stopRequested
      ) {
        run.autoRetries++
        const retried = resetFlowSlotErrors(run.imageJobId)
        if (retried > 0) {
          log(
            run,
            `Auto re-sweep #${run.autoRetries} — ${retried} failed slot(s) get another pass with fresh sub-topic queries for repeated entities (completed images are kept, nothing repeats).`
          )
          continue
        }
      }
      // If every slot of THIS pool failed (no new pending), don't loop forever.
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
      const missing = Math.max(0, total - completed)

      if (
        imageJob &&
        job &&
        job.status === 'awaiting_images' &&
        !run.stopRequested && // a user STOP must win over auto-finish
        completed > 0 &&
        total > 0 &&
        missing === 0 // RULE: video assembly only starts when EVERY slot
      ) {
        //                holds its own unique relevant photo — no repeats.
        // FULL AUTOPILOT: resume video assembly automatically. A shortfall
        // never reaches this branch (see the honest 'partial' state below) —
        // the same image is never repeated across slots and no slot is
        // filled by copying a neighbor.
        run.finishing = true
        mirrorToAutopilot(job, 'search')
        log(
          run,
          `All done — ${completed} unique relevant photos fetched (${run.relevanceChecks} relevance checks, ${run.relevanceRejects} off-topic rejected) — resuming video assembly automatically.`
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
      } else if (completed > 0 && missing > 0) {
        // ── HONEST SHORTFALL (RULE 1 + NO-IMAGE-REPEAT) ──
        // Slots that could not be filled with a RELEVANT, UNIQUE photo are
        // reported — never papered over by repeating an earlier image or
        // stretching one across two windows. The run stays paused for a
        // manual retry / upload; the video stage cannot start on an
        // incomplete timeline.
        run.status = 'partial'
        run.lastError =
          `Insufficient unique relevant images: ${completed}/${total} slots filled. ` +
          `The same image is never repeated across slots — retry the fetch engine or upload photos for the missing slots.`
        log(run, run.lastError)
        const jobPartial = job
        if (jobPartial && jobPartial.status === 'awaiting_images') {
          jobPartial.live.images.error = run.lastError
          mirrorToAutopilot(jobPartial, 'search')
        }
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
