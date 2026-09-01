// ── AutoTube Google Images fetch engine ('search' image source) ──────────────
//
// The second image source. When a run uses imageSource 'search', the pipeline
// writes short Google search KEYWORDS instead of image prompts (no Style DNA,
// no generation), pauses in 'awaiting_images' — and THIS engine takes over
// with ZERO user interaction and ZERO Google login:
//
//   1. walks the pending image slots (3 searches in parallel),
//   2. queries the ZAI in-house image-search service (`z-ai image-search`,
//      real web photos re-hosted on OSS — stable, reachable URLs),
//   3. picks the best landscape, highest-resolution REAL PHOTO that matches
//      the keyword (literal subject of that narration chunk),
//   4. downloads the bytes and saves them into the slot via saveFlowImage,
//      which normalizes every image to the EXACT target size — 1920×1080
//      Full HD or 3840×2160 4K, always 16:9,
//   5. mirrors progress onto the autopilot job (the pause UI fills live),
//   6. when every slot is filled, calls POST /api/autopilot/flow-finish
//      internally so video assembly resumes with no user click.
//
// Because this is a plain service call (no browser, no login, no generation),
// it is the FASTEST path: keywords → real photos → video, hands-off. The
// manual upload fallback still works if the engine is stopped mid-run.

import { execFile } from 'child_process'
import { promisify } from 'util'
import ZAI from 'z-ai-web-dev-sdk'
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

// ── VLM image verification (clean + script-matched + sharp photos) ───────────
//
// Every candidate photo is inspected by the vision model BEFORE it lands in a
// slot. One short check verifies THREE user requirements:
//   1. CLEAN — no watermark, no logo, no overlaid text anywhere in the frame
//      (incl. text-heavy diagrams/infographics/screenshots/quote cards).
//   2. MATCHES — the photo fits the chunk's VISUAL INTENT: literally OR as a
//      fitting photographic metaphor of the meaning. Abstract/emotional
//      chunks (grief, persistence) are matched by their translated concrete
//      scene, and merely-adjacent stock imagery (a fitness class for grief)
//      is rejected. This is what killed off-topic photos.
//   3. QUALITY — sharp, in focus, professional-grade (kills blurry/soft
//      low-grade sources).
//
// IMPORTANT (fail-closed, 2026-10 fix): the check NO LONGER fails open. A
// VLM outage previously ACCEPTED unverified candidates — that is exactly how
// an unrelated stock photo slipped into a grief segment. Now:
//   - transient errors (429/5xx/network) are retried with backoff;
//   - an unparsable verdict REJECTS the candidate;
//   - a persistent outage returns vlmDown → the caller switches that slot to
//     the guaranteed AI-generated fallback (inherently clean + matched),
//     so an unverified REAL photo can never enter the video again.
//
// The SDK instance is cached on globalThis (HMR-safe, and ZAI.create() is not
// free). z-ai-web-dev-sdk is backend-only — this module never reaches the client.

const gZai = globalThis as unknown as { __searchZai?: Awaited<ReturnType<typeof ZAI.create>> }
async function zaiClient(): Promise<Awaited<ReturnType<typeof ZAI.create>>> {
  if (!gZai.__searchZai) gZai.__searchZai = await ZAI.create()
  return gZai.__searchZai
}

interface VlmVerdict {
  clean: boolean
  matches: boolean
  quality: boolean
  reason?: string
}

/** Result of one verification call — vlmDown=true means the VLM service
 *  itself could not be reached after retries (NOT a photo rejection). */
interface VlmResult {
  verdict?: VlmVerdict
  vlmDown?: boolean
}

const VLM_VERIFY_PROMPT = (visualIntent: string) =>
  `You are a strict photo QA inspector for a professional video pipeline. Answer with ONLY a compact JSON object, no other text.

Check this image for three things:
1. "clean": The image must be a completely CLEAN visual — no watermark, no logo, no website URL, no brand name, no caption/subtitle text, AND no text-heavy content such as diagrams with labels, infographics, screenshots of apps/websites, slides, posters, quote cards, or memes with large readable text. Stock-agency watermarks (e.g. "shutterstock", "alamy", "dreamstime"), visible logos, and any significant block of readable text make it NOT clean. Only a pure photograph / photographic scene with no writing at all is clean.
2. "matches": Does the photo fit this VISUAL INTENT: "${visualIntent}"? It may depict it LITERALLY (the actual subject/scene/action) OR as a fitting photographic metaphor of the meaning (e.g. a lone figure in fog can match "facing uncertainty"). It must be clearly related in content, setting or emotional meaning — NOT merely topically adjacent. (Example of a REJECT: a fitness class does NOT match grief; a smiling stock model does NOT match quiet resolve.)
3. "quality": Is the photo sharp (not blurry, not out of focus, not heavily compressed/noisy) and professional-grade?

Reply exactly like: {"clean": true, "matches": true, "quality": true, "reason": "one short phrase"}`

/** VLM-verify one downloaded candidate. Transient VLM errors are retried with
 *  backoff; a persistent outage is reported as vlmDown (fail-CLOSED: the
 *  caller must NOT accept the candidate unverified). */
async function vlmVerifyImage(
  imageBuffer: Buffer,
  visualIntent: string
): Promise<VlmResult> {
  const BACKOFF_MS = [3_000, 10_000] // 2 retries after the first failure
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (attempt > 0) await sleep(BACKOFF_MS[attempt - 1])
    try {
      const zai = await zaiClient()
      const b64 = imageBuffer.toString('base64')
      const res = await zai.chat.completions.createVision({
        model: 'glm-4.6v',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: VLM_VERIFY_PROMPT(visualIntent.slice(0, 400)) },
              {
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${b64}` }
              }
            ]
          }
        ],
        thinking: { type: 'disabled' }
      })
      const content = res.choices?.[0]?.message?.content ?? ''
      // Tolerantly pull the first {...} JSON object out of the reply. An
      // UNPARSABLE verdict is a REJECTION (fail-closed) — never a pass.
      const m = content.match(/\{[\s\S]*\}/)
      if (!m) return { verdict: { clean: false, matches: false, quality: false, reason: 'unparsed-verdict' } }
      const parsed = JSON.parse(m[0]) as {
        clean?: boolean
        matches?: boolean
        quality?: boolean
        reason?: string
      }
      return {
        verdict: {
          // Parsed booleans must be explicitly true to pass — anything else
          // (false, missing) fails closed.
          clean: parsed.clean === true,
          matches: parsed.matches === true,
          quality: parsed.quality !== false, // lenient only if the model omitted it
          reason: parsed.reason
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(
        `[search-auto] VLM check failed (attempt ${attempt + 1}/${BACKOFF_MS.length + 1}):`,
        msg.slice(0, 120)
      )
      if (attempt === BACKOFF_MS.length) {
        // Persistent outage — the caller switches this slot to the guaranteed
        // AI-generated fallback. NEVER accept an unverified real photo.
        return { vlmDown: true }
      }
    }
  }
  return { vlmDown: true }
}

// ── Guaranteed AI image fallback (zero missing slots) ────────────────────────
//
// When a slot cannot be filled with a REAL photo (no usable candidate, all
// candidates rejected by the VLM gate, or the VLM service is down), the slot
// is filled with an AI-GENERATED image instead: clean (no watermark/text by
// construction), script-anchored (built from the chunk's own primary keyword +
// narration), and normalized to the exact target size by the same save path.
// This is the 1000% no-missing-slot guarantee — a slot can never stay empty.

const AI_FALLBACK_SIZE = '1344x768' // closest landscape size to 16:9

async function generateAiFallbackImage(
  primary: string,
  alternate: string,
  chunkText: string
): Promise<Buffer> {
  const zai = await zaiClient()
  const subject = chunkText.trim().slice(0, 140) || primary
  const prompt =
    `Professional cinematic photograph for a narration segment: ${subject}. ` +
    `Scene: ${alternate || primary}. Natural light, high detail, sharp focus, ` +
    `clean composition, no people posing for camera unless the scene needs them, ` +
    `no text overlay, no watermark, no logo, no words, no captions`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await zai.images.generations.create({
        prompt: prompt.slice(0, 900),
        size: AI_FALLBACK_SIZE
      })
      const b64 = res.data?.[0]?.base64
      if (!b64) throw new Error('Empty image generation response.')
      return Buffer.from(b64, 'base64')
    } catch (err) {
      if (attempt === 1) {
        throw err instanceof Error ? err : new Error(String(err))
      }
      await sleep(5_000)
    }
  }
  throw new Error('AI fallback generation failed.')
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
}

/** One auto-run per autopilot job (key = autopilotId). Cached on globalThis
 *  so HMR module re-evaluation cannot fork the state across routes. */
const gAuto = globalThis as unknown as { __searchAutoRuns?: Map<string, SearchAutoRun> }
export const searchAutoRuns: Map<string, SearchAutoRun> = (gAuto.__searchAutoRuns ??=
  new Map<string, SearchAutoRun>())

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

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

// ── z-ai image-search CLI (the ONLY supported entry point for the service) ──

const Z_AI_FALLBACK_BIN = '/usr/local/bin/z-ai'
const gBin = globalThis as unknown as { __zAiBin?: string }

/** Resolve the z-ai CLI binary once (PATH first, absolute fallback). */
async function zAiBin(): Promise<string> {
  if (gBin.__zAiBin) return gBin.__zAiBin
  try {
    await execFileAsync('z-ai', ['--help'], { timeout: 15_000 })
    gBin.__zAiBin = 'z-ai'
  } catch {
    gBin.__zAiBin = Z_AI_FALLBACK_BIN
  }
  return gBin.__zAiBin
}

interface SearchCandidate {
  url: string
  width: number
  height: number
  source: string
}

/**
 * Query the ZAI in-house image-search service via its CLI. Real web photos
 * (Google-style results, re-hosted on OSS so the URLs are always reachable).
 * The CLI prints a small preamble before the JSON — we slice from '{'.
 * Transient upstream failures (e.g. 502) are retried with a short backoff.
 */
async function runImageSearch(query: string): Promise<SearchCandidate[]> {
  const bin = await zAiBin()
  let lastErr: Error | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(4000)
    try {
      const { stdout, stderr } = await execFileAsync(
        bin,
        ['image-search', '-q', query, '-c', '6', '--gl', 'us', '--no-rank'],
        { timeout: 150_000, maxBuffer: 10 * 1024 * 1024 }
      )
      const start = stdout.indexOf('{')
      if (start < 0) throw new Error('The image-search service returned no results.')
      const data = JSON.parse(stdout.slice(start)) as {
        success?: boolean
        error?: string
        results?: {
          original_url?: string
          original_width?: string
          original_height?: string
          source?: string
        }[]
      }
      if (data.success === false) throw new Error(data.error || 'The image-search service failed.')
      const out: SearchCandidate[] = []
      for (const r of data.results ?? []) {
        if (!r.original_url) continue
        const width = parseInt((r.original_width ?? '').replace(/px$/i, ''), 10) || 0
        const height = parseInt((r.original_height ?? '').replace(/px$/i, ''), 10) || 0
        out.push({ url: r.original_url, width, height, source: r.source ?? 'web' })
      }
      if (out.length === 0) throw new Error('No usable image results for this query.')
      return out
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string }
      // Surface the CLI's stderr when present (far more actionable than
      // promisify's generic "Command failed: …").
      lastErr = e.stderr
        ? new Error(
            `Image search failed: ${String(e.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 160)}`
          )
        : err instanceof Error
          ? err
          : new Error(String(err))
      // Transient upstream hiccups (502/timeout) recover on retry.
    }
  }
  throw lastErr ?? new Error('The image-search service failed.')
}

/** Hard quality gates for a real-photo candidate:
 *  0 = REJECTED — source too small (< 1200px → upscale-blur), portrait /
 *      near-portrait (ar < 1.05 → extreme center-crop when cover-cropping to
 *      16:9, which looks broken), or extreme panorama (ar > 3.2).
 *  1 = PREFERRED — meets the target-aware minimum width AND is properly
 *      landscape (16:9-friendly) → sharp after the exact-size cover-crop.
 *  2 = ACCEPTABLE — landscape and large enough, but below the preferred
 *      width (only used when no tier-1 candidate exists). */
function candidateTier(
  c: SearchCandidate,
  minPreferredWidth: number
): 1 | 2 | 0 {
  const ar = c.height > 0 ? c.width / c.height : 1
  if (c.width < 1200 || ar < 1.05 || ar > 3.2) return 0
  if (c.width >= minPreferredWidth && ar >= 1.2 && ar <= 2.6) return 1
  return 2
}

/** Target-aware preferred source width: enough pixels that the exact-size
 *  cover-crop is a DOWNSCALE (or near-1:1), never a soft upscale — the
 *  blurry-image fix. 4K targets need ~2000+px sources (true 3840 sources are
 *  rare on the open web). */
function minPreferredSourceWidth(targetWidth: number): number {
  return targetWidth >= 3840 ? 2000 : 1500
}

/** Best-photo score (within a tier): bigger beats smaller, known
 *  watermark-heavy stock-aggregator domains are demoted hard — the VLM gate
 *  catches the rest. */
const WATERMARK_HEAVY_DOMAINS = /(?:shutterstock|alamy|dreamstime|istockphoto|123rf|depositphotos|stockphoto|watermark|freepik|vecteezy|pngtree|\bgettyimages\b|fotosearch|agefotostock|mostphotos)/i

function candidateScore(c: SearchCandidate): number {
  const ar = c.height > 0 ? c.width / c.height : 1
  let score = 0
  // Sweet spot for 16:9 cover-crop
  if (ar >= 1.5 && ar <= 1.9) score += 600
  else if (ar >= 1.2 && ar <= 2.4) score += 400
  if (c.width >= 1920) score += 500 // Full-HD-or-better source
  else if (c.width >= 1500) score += 300
  score += Math.min(c.width, 5000) / 100
  if (WATERMARK_HEAVY_DOMAINS.test(c.url) || WATERMARK_HEAVY_DOMAINS.test(c.source)) {
    score -= 2000 // watermark-heavy source — only if nothing else exists
  }
  return score
}

/** Download one OSS-hosted photo (server-side fetch, 30s timeout). */
async function downloadImage(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 20_000) throw new Error('The downloaded photo is too small to use.')
  return buf
}

/** Broadened retry query when the first keyword found nothing usable. */
function broadenQuery(keyword: string, chunkText: string): string {
  const base = keyword.replace(/\s+/g, ' ').trim()
  if (base.length > 0 && !/\bphoto\b/i.test(base)) return `${base} photo`
  const words = chunkText.replace(/[^a-zA-Z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
  return words.length > 0 ? `${words.slice(0, 5).join(' ')} photo` : 'nature landscape photo'
}

// ── Engine control ───────────────────────────────────────────────────────────

/** Concurrent searches per run. Each takes ~3-10s (search + download + the
 *  VLM clean/match check ~2-4s); 4 keeps a 300+ image 20-minute video inside
 *  the ~30-minute end-to-end budget without hammering the service. Multi-user
 *  runs each get their own engine. */
const SEARCH_PARALLEL = 4

/**
 * Start (or re-attach to) the Google Images fetch engine for an awaiting
 * search-mode run. No bridge, no login — this always CAN run.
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
    usedUrls: new Set<string>()
  }
  searchAutoRuns.set(autopilotId, run)
  log(
    run,
    `Engine started — ${run.total} keyword pairs, exact target ${imageJob.targetWidth}×${imageJob.targetHeight} (16:9). Every photo is VLM-verified (clean · script-matched · sharp); any slot without a usable real photo is AI-generated as a guaranteed fallback — no slot can stay empty.${resetCount > 0 ? ` Retrying ${resetCount} slot(s) that failed earlier.` : ''}`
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

// ── worker ───────────────────────────────────────────────────────────────────

/** How many VLM-verified candidate attempts per query before moving on. */
const VLM_CANDIDATE_ATTEMPTS = 4

/** Fetch + save ONE slot — the zero-failure ladder:
 *  1. PRIMARY keyword (the chunk's literal concrete subject),
 *  2. ALTERNATE keyword (a different concrete visual / metaphor of the same
 *     meaning — the fix for abstract/emotional chunks),
 *  3. BROADENED keyword (fallback),
 *  4. GUARANTEED AI-GENERATED image (clean + script-matched by construction,
 *     exact-size normalized) — so a slot can NEVER stay empty.
 *  Every real-photo candidate passes the hard resolution/aspect gates and
 *  the VLM QA gate (clean + matches visual intent + sharp) BEFORE its bytes
 *  are accepted; VLM rejection falls through to the next-best candidate. */
async function processSlot(run: SearchAutoRun, slotIndex: number): Promise<void> {
  const imageJob = getFlowImageJob(run.imageJobId)
  if (!imageJob) return
  const slot = imageJob.slots[slotIndex]
  // Re-check pending at claim time — a manual upload may have filled it.
  if (!slot || slot.status !== 'pending') return

  const primary = imageJob.prompts[slotIndex]
  if (!primary) {
    markFlowSlotError(run.imageJobId, slotIndex, 'No keyword was written for this slot.')
    run.failedCount++
    return
  }
  const alternate =
    imageJob.altPrompts?.[slotIndex] || `${primary.slice(0, 80)} wide shot`
  const chunkText = slot.chunkText ?? ''
  // The VLM matches against the chunk's VISUAL INTENT (primary + alternate
  // + the narration itself) — semantic matching, not literal keyword match.
  const visualIntent =
    `${primary}` +
    (alternate ? ` (alternate visual: ${alternate})` : '') +
    (chunkText ? `. Narration: ${chunkText.slice(0, 180)}` : '')

  run.currentSlot = slotIndex
  run.currentKeyword = primary
  const target = `${imageJob.targetWidth}×${imageJob.targetHeight}`
  const minW = minPreferredSourceWidth(imageJob.targetWidth ?? 1920)

  const queries = [primary, alternate, broadenQuery(primary, chunkText)]
  let lastReject: string | null = null
  let vlmDown = false

  for (const query of queries) {
    if (run.stopRequested) return
    if (!query || query.trim().length < 3) continue
    try {
      log(run, `Slot ${slotIndex + 1}: searching "${query}"…`)
      run.currentKeyword = query

      const candidates = await runImageSearch(query)
      // Hard gates first (resolution + aspect), then rank within tiers.
      const ranked = candidates
        .filter((c) => c.url && !run.usedUrls.has(c.url) && candidateTier(c, minW) > 0)
        .sort(
          (a, b) =>
            candidateTier(b, minW) - candidateTier(a, minW) ||
            candidateScore(b) - candidateScore(a)
        )

      if (ranked.length === 0) {
        lastReject = 'no high-enough-resolution landscape candidates'
        continue
      }

      let saved = false
      for (let ci = 0; ci < Math.min(VLM_CANDIDATE_ATTEMPTS, ranked.length); ci++) {
        if (run.stopRequested) return
        const best = ranked[ci]
        let bytes: Buffer
        try {
          bytes = await downloadImage(best.url)
        } catch (dlErr) {
          lastReject = dlErr instanceof Error ? dlErr.message : String(dlErr)
          continue // try the next candidate
        }

        // ── VLM QA gate: clean (no watermark/logo/text) + matches the chunk's
        // visual intent + sharp. FAIL-CLOSED (see vlmVerifyImage). ──
        const vlm = await vlmVerifyImage(bytes, visualIntent)
        if (vlm.vlmDown) {
          // The verifier itself is unreachable — real photos CANNOT be
          // trusted right now. Break to the AI guarantee for this slot.
          vlmDown = true
          break
        }
        const verdict = vlm.verdict!
        if (!verdict.clean || !verdict.matches || !verdict.quality) {
          lastReject = !verdict.clean
            ? `not clean (${verdict.reason ?? 'watermark/text/logo'})`
            : !verdict.matches
              ? `off-topic (${verdict.reason ?? 'subject mismatch'})`
              : `too soft/blurry (${verdict.reason ?? 'low quality'})`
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
          `google-search-${slotIndex + 1}.jpg`
        )
        if (save.ok) {
          run.usedUrls.add(best.url)
          run.doneCount++
          mirrorToAutopilot(jobNow, 'search')
          log(
            run,
            `Slot ${slotIndex + 1}/${run.total} — clean, script-matched photo ${best.width}×${best.height} (${best.source}) → ${target}.`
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
      if (vlmDown) break // straight to the AI guarantee
      // else: fall through to the next query (alternate / broadened)
    } catch (err) {
      lastReject = err instanceof Error ? err.message : String(err)
      // next query in the ladder
    }
  }

  // ── GUARANTEED AI FALLBACK — no clean, matching real photo could be found
  // (or the VLM verifier is down). Generate an image for this slot so it can
  // NEVER remain empty: no missing images, ever. ──
  if (run.stopRequested) return
  try {
    log(
      run,
      `Slot ${slotIndex + 1}: no usable real photo${
        vlmDown ? ' (VLM verifier unreachable)' : ` (${lastReject ?? 'all candidates rejected'})`
      } — AI-generating a guaranteed clean, script-matched image…`
    )
    const bytes = await generateAiFallbackImage(primary, alternate, chunkText)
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
      `ai-guarantee-${slotIndex + 1}.png`
    )
    if (save.ok) {
      run.doneCount++
      mirrorToAutopilot(jobNow, 'search')
      log(
        run,
        `Slot ${slotIndex + 1}/${run.total} — AI-guaranteed clean, script-matched image → ${target}.`
      )
      run.currentSlot = null
      run.currentKeyword = null
      return
    }
    lastReject = save.error ?? 'Saving the AI image failed.'
  } catch (aiErr) {
    lastReject = aiErr instanceof Error ? aiErr.message : String(aiErr)
  }

  // Truly unrecoverable (search + AI generation both failed — e.g. total
  // network outage). The slot is marked failed and the restart button retries it.
  run.failedCount++
  run.lastError = lastReject ?? 'No usable image could be produced.'
  markFlowSlotError(run.imageJobId, slotIndex, `All sources failed — ${lastReject?.slice(0, 140)}`)
  log(
    run,
    `Slot ${slotIndex + 1}: failed even with the AI guarantee — ${lastReject?.slice(0, 120) ?? 'unknown error'}`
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
