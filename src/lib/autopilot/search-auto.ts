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

/** Best-photo score: landscape (16:9-friendly) beats portrait, Full-HD-or-
 *  better sources beat small ones, bigger beats smaller. */
function candidateScore(c: SearchCandidate): number {
  const ar = c.height > 0 ? c.width / c.height : 1
  let score = 0
  if (ar >= 1.2 && ar <= 2.4) score += 1000 // landscape — perfect for 16:9
  else if (ar >= 1.0) score += 400 // square-ish
  if (c.width >= 1920) score += 500 // Full-HD-or-better source
  else if (c.width >= 1280) score += 300
  score += Math.min(c.width, 5000) / 100
  return score
}

function pickCandidate(
  candidates: SearchCandidate[],
  used: Set<string>
): SearchCandidate | null {
  const fresh = candidates.filter((c) => c.url && !used.has(c.url))
  if (fresh.length === 0) return null
  fresh.sort((a, b) => candidateScore(b) - candidateScore(a))
  return fresh[0]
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

/** Concurrent searches per run (each takes ~3-10s; 3 keeps it fast without
 *  hammering the service). Multi-user runs each get their own engine. */
const SEARCH_PARALLEL = 3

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
    `Engine started — ${run.total} keywords, exact target ${imageJob.targetWidth}×${imageJob.targetHeight} (16:9).${resetCount > 0 ? ` Retrying ${resetCount} slot(s) that failed earlier.` : ''}`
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

/** Fetch + save ONE slot (with one broadened retry). */
async function processSlot(run: SearchAutoRun, slotIndex: number): Promise<void> {
  const imageJob = getFlowImageJob(run.imageJobId)
  if (!imageJob) return
  const slot = imageJob.slots[slotIndex]
  // Re-check pending at claim time — a manual upload may have filled it.
  if (!slot || slot.status !== 'pending') return

  const keyword = imageJob.prompts[slotIndex]
  if (!keyword) {
    markFlowSlotError(run.imageJobId, slotIndex, 'No keyword was written for this slot.')
    run.failedCount++
    return
  }

  run.currentSlot = slotIndex
  run.currentKeyword = keyword
  const target = `${imageJob.targetWidth}×${imageJob.targetHeight}`

  for (let attempt = 0; attempt < 2; attempt++) {
    if (run.stopRequested) return
    const query = attempt === 0 ? keyword : broadenQuery(keyword, slot.chunkText ?? '')
    try {
      if (attempt === 0) log(run, `Slot ${slotIndex + 1}: searching "${query}"…`)
      else log(run, `Slot ${slotIndex + 1}: retrying with "${query}"…`)

      const candidates = await runImageSearch(query)
      const best = pickCandidate(candidates, run.usedUrls)
      if (!best) throw new Error('No usable landscape photo for this query.')

      const bytes = await downloadImage(best.url)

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
          `Slot ${slotIndex + 1}/${run.total} — real photo ${best.width}×${best.height} (${best.source}) → ${target}.`
        )
        run.currentSlot = null
        run.currentKeyword = null
        return
      }
      throw new Error(save.error ?? 'Saving the image failed.')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (attempt === 1) {
        run.failedCount++
        run.lastError = msg
        markFlowSlotError(run.imageJobId, slotIndex, msg)
        log(run, `Slot ${slotIndex + 1}: failed — ${msg.slice(0, 120)}`)
      }
      // attempt 0 → loop once more with the broadened query
    }
  }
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
