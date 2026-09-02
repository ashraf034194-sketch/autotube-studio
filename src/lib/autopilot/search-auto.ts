// ── AutoTube real-photo fetch engine ('search' image source) ─────────────────
//
// The second image source. When a run uses imageSource 'search', the pipeline
// writes short search KEYWORDS locally (src/lib/keywords-local.ts — ZERO LLM,
// instant), pauses in 'awaiting_images' — and THIS engine takes over with
// ZERO user interaction and ZERO Z.ai involvement:
//
//   1. walks the pending image slots (4 searches in parallel),
//   2. queries the engine ladder in src/lib/google-image-fetch.ts
//      (Google Custom Search API → live Google browser → always-reachable
//      web-photo index — see that file; NO Z.ai service anywhere),
//   3. downloads the best REAL-PHOTO candidate matching the keyword,
//   4. verifies it LOCALLY (scripts/image_qa.py: exact dimensions, aspect,
//      sharpness via Laplacian variance, clean-check via OCR — watermarks,
//      logos and text overlays are rejected) — NO VLM, no AI quota,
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

import { execFile } from 'child_process'
import { promisify } from 'util'
import { writeFileSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import {
  candidateIsLikelyRealPhoto,
  candidateMatchScore,
  downloadPhoto,
  fetchRealPhotoCandidates,
  type PhotoCandidate
} from '@/lib/google-image-fetch'
import { extractKeywordPair } from '@/lib/keywords-local'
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
// It runs in ~1-2s per photo, offline, with no quota of any kind.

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

async function localVerifyImage(bytes: Buffer): Promise<LocalQaResult> {
  const tmp = `${tmpdir()}/autotube-qa-${randomUUID()}.img`
  writeFileSync(tmp, bytes)
  try {
    const py = await qaPythonBin()
    const { stdout } = await execFileAsync(py, [QA_SCRIPT, tmp], {
      timeout: 70_000,
      maxBuffer: 4 * 1024 * 1024,
      cwd: process.cwd()
    })
    const m = String(stdout).match(/\{[\s\S]*\}/)
    if (!m) return { ok: false, reason: 'local QA produced no result' }
    const r = JSON.parse(m[0]) as {
      ok?: boolean
      width?: number
      height?: number
      sharpness?: number
      brightness?: number
      ahash?: string
      ocr_words?: { word: string; conf: number }[]
    }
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

// ── Candidate ranking (post-download dimensions are unknown pre-download) ──

function rankCandidates(
  candidates: PhotoCandidate[],
  query: string,
  usedUrls: Set<string>
): PhotoCandidate[] {
  return candidates
    .filter((c) => c.url && !usedUrls.has(c.url) && candidateIsLikelyRealPhoto(c))
    .sort((a, b) => candidateMatchScore(b, query) - candidateMatchScore(a, query))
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

/** Broadened retry query when the first keyword found nothing usable. */
function broadenQuery(keyword: string, chunkText: string): string {
  const base = keyword.replace(/\s+/g, ' ').trim()
  if (base.length > 0 && !/\bphoto\b/i.test(base)) return `${base} photo`
  const words = chunkText.replace(/[^a-zA-Z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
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

/** Concurrent searches per run. Each takes ~3-10s (search + download + the
 *  local clean/sharp check ~1-2s); 4 keeps a 300+ image 20-minute video inside
 *  the ~30-minute end-to-end budget without hammering the engines. */
const SEARCH_PARALLEL = 4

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
    enginesSeen: new Set<string>()
  }
  searchAutoRuns.set(autopilotId, run)
  const googleApi = hasGoogleCseCredentials(job)
  log(
    run,
    `Engine started (Z.ai-FREE) — ${run.total} keyword pairs, exact target ${imageJob.targetWidth}×${imageJob.targetHeight} (16:9). ` +
      `Engine ladder: ${googleApi ? 'official Google Images API' : 'live Google browser (if the network allows it)'} → always-available web-photo index. ` +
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
  return Boolean(s.googleApiKey?.trim() || process.env.GOOGLE_CSE_KEY?.trim())
}

// ── worker ───────────────────────────────────────────────────────────────────

/** Download attempts per query before moving to the next query in the ladder. */
const CANDIDATE_ATTEMPTS = 6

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

  let primary = imageJob.prompts[slotIndex]
  if (!primary) {
    markFlowSlotError(run.imageJobId, slotIndex, 'No keyword was written for this slot.')
    run.failedCount++
    return
  }
  // Self-heal legacy keywords: any that came from the old LLM writer (or the
  // fallback) are still fine to search with — but if a keyword is empty-ish,
  // rebuild it locally from the chunk text.
  if (primary.trim().length < 3) {
    const rebuilt = extractKeywordPair(slot.chunkText ?? '')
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

  const queries = [primary, alternate, broadenQuery(primary, chunkText)]
  let lastReject: string | null = null

  for (const query of queries) {
    if (run.stopRequested) return
    if (!query || query.trim().length < 3) continue
    try {
      run.currentKeyword = query
      // RELEVANCE: search engines match 2-4 concrete nouns far better than
      // long descriptive phrases — compact the keyword for the ENGINE call
      // and use the same compacted tokens for overlap ranking.
      const engineQuery = compactQueryForEngine(query)
      const fetched = await fetchRealPhotoCandidates(engineQuery, {
        targetWidth: imageJob.targetWidth ?? 1920,
        ctx: fetchCtx
      })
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
      for (let ci = 0; ci < Math.min(CANDIDATE_ATTEMPTS, ranked.length); ci++) {
        if (run.stopRequested) return
        const best = ranked[ci]
        let bytes: Buffer
        try {
          bytes = await downloadPhoto(best.url)
        } catch (dlErr) {
          lastReject = dlErr instanceof Error ? dlErr.message : String(dlErr)
          continue // try the next candidate (some hosts refuse hotlinks)
        }

        // ── LOCAL QA gate: clean (no watermark/text via OCR) + sharp
        // (Laplacian variance) + exact geometry. Fully offline. ──
        const qa = await localVerifyImage(bytes)
        if (!qa.ok) {
          lastReject = qa.reason ?? 'local verification failed'
          log(
            run,
            `Slot ${slotIndex + 1}: rejected candidate ${ci + 1} — ${lastReject}, trying next…`
          )
          continue
        }

        // ── DUPLICATE gate: the same photo is often served from several URLs
        // (mirrors, re-encodes). A near-identical aHash means the video would
        // visibly REPEAT a photo — reject and try the next candidate. ──
        if (qa.ahash && isDuplicatePhoto(run.usedHashes, qa.ahash)) {
          lastReject = 'duplicate photo — an earlier slot already used this image'
          log(
            run,
            `Slot ${slotIndex + 1}: rejected candidate ${ci + 1} — ${lastReject}, trying next…`
          )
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
          bytes,
          `real-photo-${slotIndex + 1}.jpg`
        )
        if (save.ok) {
          run.usedUrls.add(best.url)
          if (qa.ahash) run.usedHashes.add(qa.ahash)
          run.doneCount++
          mirrorToAutopilot(jobNow, 'search')
          log(
            run,
            `Slot ${slotIndex + 1}/${run.total} — verified real photo ${qa.width}×${qa.height} (sharpness ${qa.sharpness?.toFixed(0)}, clean) → ${target} [${fetched.engine}]`
          )
          run.currentSlot = null
          run.currentKeyword = null
          saved = true
          break
        }
        lastReject = save.error ?? 'Saving the image failed.'
        // saving failed on this candidate — try the next one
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
  log(
    run,
    `Slot ${slotIndex + 1}: failed — ${lastReject?.slice(0, 120) ?? 'no usable photo'}. Retry the engine or upload manually.`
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

    // ── finalization ────────────────────────────────────────────────────────
    if (run.status === 'running') {
      const imageJob = getFlowImageJob(run.imageJobId)
      const job = getAutopilotJob(run.autopilotId) as AutopilotJobInternal | undefined
      const completed = imageJob?.completed ?? 0
      const total = imageJob?.total ?? run.total

      if (imageJob && job && job.status === 'awaiting_images' && completed >= total && total > 0) {
        // FULL AUTOPILOT: every slot filled → resume video assembly now.
        run.finishing = true
        mirrorToAutopilot(job, 'search')
        log(run, `All ${completed} real photos fetched — resuming video assembly automatically.`)
        const fin = await callRoute(
          flowFinishPOST,
          jsonPOST(`${INTERNAL_BASE}/api/autopilot/flow-finish`, {
            autopilotId: run.autopilotId
          })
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
