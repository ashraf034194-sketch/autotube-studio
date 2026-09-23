import { NextRequest, NextResponse } from 'next/server'
import path from 'path'
import fs from 'fs'
import {
  createVideoJob,
  runVideoAssembly,
  getVideoJob,
  snapshotJob,
  stageAudioFromBase64,
  splitScriptIntoSegments,
  probeDecodedAudioDuration,
  VIDEO_DIR_ROOT,
  type VideoJobSnapshot
} from '@/lib/video-assembly'
import {
  generateTitleCard,
  extractKeyHighlights,
  generateOutroCta
} from '@/lib/video-script-llm'
import { resolveCallerUserId } from '@/lib/autopilot/internal'
import { UNAUTHORIZED_JSON } from '@/lib/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ─── MULTI-USER: assembly concurrency gate ────────────────────────────────────
//
// Unlimited jobs are accepted; at most MAX_CONCURRENT_ASSEMBLES ffmpeg
// pipelines run simultaneously. Excess jobs wait in a FIFO (their polled
// snapshot shows a "queued" stage) and start as slots free. Cached on
// globalThis so dev HMR cannot fork the counter across module instances.
const MAX_CONCURRENT_ASSEMBLIES = 2
const gSem = globalThis as unknown as { __videoAssemblySem?: { active: number; queue: (() => void)[] } }
const SEM = (gSem.__videoAssemblySem ??= { active: 0, queue: [] })

/**
 * Run `runVideoAssembly` under the concurrency gate. Resolves when the job has
 * been STARTED (not finished) — identical fire-and-forget semantics to the old
 * direct call, plus queueing for the multi-user case.
 */
function enqueueAssembly(job: VideoJobT, params: AssembleParamsT): Promise<void> {
  return new Promise((resolve) => {
    const start = () => {
      SEM.active++
      resolve() // slot acquired — the caller's response goes out now
      runVideoAssembly(job, params)
        .catch((err) => {
          // runVideoAssembly handles its own error state; safety net only.
          job.status = 'error'
          job.stage = 'error'
          job.error = err instanceof Error ? err.message : String(err)
          console.error(`[video] Job ${job.id} crashed unexpectedly:`, job.error)
        })
        .finally(() => {
          SEM.active--
          const next = SEM.queue.shift()
          if (next) next()
        })
    }
    if (SEM.active < MAX_CONCURRENT_ASSEMBLIES) {
      start()
    } else {
      // Queued — mirror the wait into the job's own live snapshot.
      job.stage = 'queued — waiting for a free assembly slot'
      console.log(
        `[video] Job ${job.id} queued (${SEM.queue.length} waiting, ${SEM.active} assembling)`
      )
      SEM.queue.push(start)
    }
  })
}

// Local structural types (avoid importing the full internal VideoJob surface).
type VideoJobT = Parameters<typeof runVideoAssembly>[0]
type AssembleParamsT = Parameters<typeof runVideoAssembly>[1]

// ─── Music library (the owner's 5 licensed tracks) ────────────────────────────
//
// Real MP3s the owner supplied, stored in /public/music/ — accessible both
// from the browser (via /music/<track>.mp3) and from the backend (via fs).
// The catalog ids live in lib/autopilot/types.ts (MUSIC_LIBRARY).

const MUSIC_LIBRARY_DIR = path.join(process.cwd(), 'public', 'music')
const MUSIC_UPLOAD_DIR = process.env.AUTOTUBE_MUSIC_DIR || '/tmp/autotube-music'

const LIBRARY_TRACKS = new Set([
  'ego-chall',
  'vibe-check',
  'wait-too-long',
  'wildfire',
  'would-it-matter'
])

/**
 * Resolve the music source from the request body to a concrete file path
 * (and a UI label). Returns { path: null, label: undefined } when no music
 * is requested.
 */
function resolveMusicPath(body: PostBody): { path: string | null; label: string | undefined } {
  if (!body.musicSource || body.musicSource === 'none') {
    return { path: null, label: undefined }
  }

  if (body.musicSource === 'library') {
    const track = body.musicTrack
    if (!track || !LIBRARY_TRACKS.has(track)) {
      throw new Error(
        `Unknown library track: "${track}". Available: ego-chall, vibe-check, wait-too-long, wildfire, would-it-matter.`
      )
    }
    const p = path.join(MUSIC_LIBRARY_DIR, `${track}.mp3`)
    if (!fs.existsSync(p)) {
      throw new Error(`Library track "${track}" is missing on disk at ${p}.`)
    }
    return { path: p, label: track }
  }

  if (body.musicSource === 'upload') {
    const fileId = body.musicFileId
    if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
      throw new Error('Invalid or missing musicFileId for uploaded music.')
    }
    // Try a few common extensions — the upload route saves with the original ext.
    const candidates = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac']
    for (const ext of candidates) {
      const p = path.join(MUSIC_UPLOAD_DIR, `${fileId}.${ext}`)
      if (fs.existsSync(p)) {
        return { path: p, label: 'upload' }
      }
    }
    throw new Error(
      `Uploaded music file not found for fileId="${fileId}". The upload may have expired (TTL 1 hour).`
    )
  }

  throw new Error(`Unknown musicSource: "${body.musicSource}".`)
}

// ─── Caption coverage: synthesize per-word timings (Task 20-b) ────────────────
//
// Edge-TTS WordBoundary metadata can be missing for a chunk (service hiccup →
// `words: undefined`, or every word sanitizes to empty downstream). Chunks like
// that used to fall back to a whole-chunk "plain" caption or nothing at all —
// the "captions missing in some places" complaint. This helper rebuilds
// karaoke-grade word timings from the chunk's own text + EXACT audio window:
// words are distributed across [startMs, endMs] proportionally to their length
// (+1 char for the inter-word gap), every word ≥ 40ms, integer milliseconds,
// strictly monotonic, and the last word ends at the chunk's endMs.
function synthesizeWordTimings(
  text: string,
  startMs: number,
  endMs: number
): { text: string; startMs: number; endMs: number }[] | null {
  const tokens = (text || '').replace(/\s+/g, ' ').trim().split(' ').filter((t) => t.length > 0)
  if (tokens.length === 0) return null

  const windowStart = Math.round(startMs)
  // Guarantee enough room for the ≥40ms/word floor (degenerate tiny windows
  // only — normal chunk windows are seconds).
  const windowEnd = Math.max(Math.round(endMs), windowStart + 40 * tokens.length)
  const spanMs = windowEnd - windowStart
  const weights = tokens.map((t) => t.length + 1)
  const totalWeight = weights.reduce((a, b) => a + b, 0)

  // Proportional word boundaries: bounds[0] = start … bounds[n] = end.
  const bounds: number[] = [windowStart]
  let acc = 0
  for (const w of weights) {
    acc += w
    bounds.push(windowStart + Math.round((acc / totalWeight) * spanMs))
  }
  // Enforce the ≥40ms per-word floor, monotonically increasing.
  for (let i = 1; i < bounds.length; i++) {
    if (bounds[i] < bounds[i - 1] + 40) bounds[i] = bounds[i - 1] + 40
  }
  // Degenerate case only: the 40ms floors overran the real window → compress
  // the interior boundaries back inside, keeping order + the true end anchor.
  const last = bounds.length - 1
  if (bounds[last] > Math.round(endMs)) {
    const realEnd = Math.max(windowStart + tokens.length, Math.round(endMs))
    const excess = bounds[last] - realEnd
    for (let i = 1; i < last; i++) {
      bounds[i] = Math.max(bounds[i - 1] + 1, bounds[i] - Math.round((excess * i) / last))
    }
    bounds[last] = realEnd
  }

  const words: { text: string; startMs: number; endMs: number }[] = []
  for (let i = 0; i < tokens.length; i++) {
    const s = bounds[i]
    const e = Math.max(s, bounds[i + 1])
    if (e > s) words.push({ text: tokens[i], startMs: s, endMs: e })
  }
  return words.length > 0 ? words : null
}

// ─── POST: start a video-assembly job ────────────────────────────────────────

interface PostBody {
  imageJobId?: string
  imageCount?: number
  audioBase64?: string
  audioDuration?: number
  mimeType?: string
  // V2 DOCUMENTARY ENGINE — the run's persistent primary subject
  // (PRIMARY_SUBJECT_PROFILE). Anchors scene-directed B-roll queries so the
  // main character dominates images AND clips.
  primarySubject?: string
  // Rio v4 render mode (user rule 16): 'preview' renders a fast 360p/12fps
  // validation pass; 'final' (default) is the full-quality render.
  renderMode?: 'final' | 'preview'
  // Phase 5A — music:
  musicSource?: 'library' | 'upload' | 'none'
  musicTrack?: string
  musicFileId?: string
  // Phase 5B — captions + variable pacing:
  // The rewritten narration script. When captionsEnabled is true OR the
  // frontend wants variable pacing, this script is split into imageCount
  // sequential segments and used for both caption text + per-clip duration.
  script?: string
  captionsEnabled?: boolean
  // WORD-SYNCED TRIPLE-LOCK (2026-09): the voiceover's OWN chunk timings —
  // text + exact startMs/endMs in the merged audio, plus exact per-word
  // timings (Edge TTS WordBoundary). When present (length ≥ imageCount) these
  // REPLACE the char-count re-splitting below: clip durations become the exact
  // audio windows and captions become word-by-word karaoke events. This is the
  // fix for caption/voice drift — the old re-split could not line up with the
  // actual narration timing.
  chunks?: {
    text: string
    startMs: number
    endMs: number
    words?: { text: string; startMs: number; endMs: number }[]
  }[]
  // Phase 6 P1 — Smart Transitions. When true, Pass 2 uses FFmpeg xfade to
  // blend consecutive clips with content-aware transitions (gentle fade within
  // a scene, sharper slide/wipe on topic change). Default false.
  transitionsEnabled?: boolean
  // Phase 6 P2 — Title Card. When true, the backend calls the LLM to generate
  // a short catchy title from the rewritten script, encodes a 2.5s intro clip
  // (first image blurred+darkened + the title text), and prepends it to the
  // video. The voiceover is delayed by 2.5s via `adelay` so the card plays
  // silently (or with full music) at the start.
  titleCardEnabled?: boolean
  // Phase 6 P2 — Text Highlights. When true, the backend calls the LLM to
  // identify 3-5 key moments (stats, quotes) in the script, each anchored to a
  // segment index, then burns a bold yellow text overlay onto those specific
  // clips (fades in/out over the first ~2.5s, upper-third of the screen).
  textHighlightsEnabled?: boolean
  // Phase 6 P3 — Outro End Card. When true, the backend calls the LLM to
  // generate a short topic-relevant CTA (e.g. "Subscribe for more 1% habits"),
  // encodes a 3.5s outro clip (last image blurred+darkened + "Thanks for
  // watching" + the CTA, both fading in/out), and appends it to the video.
  // The voiceover is padded with `apad` silence through the outro, and the
  // music (if enabled) continues through the outro, fading out at the end.
  // If the LLM fails, the CTA falls back to "Subscribe for more" — the outro
  // is still applied (only the personalised CTA is lost).
  outroEnabled?: boolean
  // Phase 6 P4 — Output resolution. '1080p' (default) = 1920×1080 Full HD.
  // '4k' = 3840×2160 Ultra HD (~2-3× slower + ~4× per-clip memory; the two-pass
  // sequential pipeline keeps each step bounded so 4K won't OOM).
  resolution?: '1080p' | '4k'
}

export async function POST(req: NextRequest) {
  // Per-account: internal orchestrator header or signed-in session.
  const ownerUserId = await resolveCallerUserId(req)
  if (!ownerUserId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  let body: PostBody
  try {
    body = (await req.json()) as PostBody
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  // ── Validate ──
  if (!body.imageJobId || typeof body.imageJobId !== 'string') {
    return NextResponse.json({ error: '"imageJobId" is required (the AI-images job id).' }, { status: 400 })
  }
  if (!Number.isInteger(body.imageCount) || (body.imageCount as number) < 1 || (body.imageCount as number) > 1000) {
    return NextResponse.json({ error: '"imageCount" must be an integer between 1 and 1000.' }, { status: 400 })
  }
  if (!body.audioBase64 || typeof body.audioBase64 !== 'string') {
    return NextResponse.json({ error: '"audioBase64" is required (the voiceover audio).' }, { status: 400 })
  }
  if (typeof body.audioDuration !== 'number' || !Number.isFinite(body.audioDuration) || body.audioDuration < 1) {
    return NextResponse.json({ error: '"audioDuration" (seconds, >= 1) is required.' }, { status: 400 })
  }
  const mimeType = body.mimeType && typeof body.mimeType === 'string' ? body.mimeType : 'audio/mpeg'

  // ── Quick sanity: reject absurdly large audio payloads early ──
  // base64 length ≈ 4/3 * raw bytes. Allow up to ~60MB raw (~80MB b64).
  const MAX_AUDIO_BYTES = 60 * 1024 * 1024
  const approxBytes = Math.ceil((body.audioBase64.length * 3) / 4)
  if (approxBytes > MAX_AUDIO_BYTES) {
    return NextResponse.json(
      { error: `Audio payload too large (${(approxBytes / (1024 * 1024)).toFixed(1)}MB). Max ${MAX_AUDIO_BYTES / (1024 * 1024)}MB.` },
      { status: 413 }
    )
  }

  // ── Resolve music source (if any) ──
  let musicPath: string | null = null
  let musicLabel: string | undefined
  try {
    const resolved = resolveMusicPath(body)
    musicPath = resolved.path
    musicLabel = resolved.label
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    )
  }

  // ── Phase 5B — Split the script into imageCount segments ──
  // We do this when EITHER captions are enabled OR the script was provided
  // (since variable pacing also benefits from segments). When the script
  // is missing or too short, segments is empty and the assembly falls back
  // to fixed 4s-per-image pacing with no captions.
  //
  // WORD-SYNCED TRIPLE-LOCK (2026-09): when the caller sends the voiceover's
  // OWN chunks (with exact startMs/endMs + per-word timings), those BECOME the
  // segments + the exact pacing source — the assembly locks image N, caption N
  // and narration N together with the audio's real timing instead of a
  // character-count approximation (the root cause of caption/voice drift).
  const captionsEnabled = !!body.captionsEnabled
  const scriptText = typeof body.script === 'string' ? body.script.trim() : ''
  const validChunks = Array.isArray(body.chunks)
    ? (body.chunks as NonNullable<PostBody['chunks']>).filter(
        (c) =>
          c &&
          typeof c.text === 'string' &&
          Number.isFinite(c.startMs) &&
          Number.isFinite(c.endMs) &&
          c.endMs > c.startMs
      )
    : []
  // ── WORD-SYNC MERGE (2026-10 fix) ──
  // Previously the exact chunk timings were DISCARDED whenever imageCount was
  // smaller than the chunk count (a single missing image collapsed the whole
  // triple-lock back to equal pacing + char-split captions → the exact drift
  // the user reported). Now the chunks are MERGED into exactly `imageCount`
  // groups: consecutive chunks collapse into one image window, keeping the
  // REAL audio startMs/endMs and the per-word timings — so image N, caption N
  // and the narration stay locked at ANY image count.
  //
  // RULE 2 (2026-12): the image count is now EXACTLY CEILING(duration/5), so
  // the SPLIT direction matters too (a slow-speech script can have FEWER
  // chunks than the required slot count). The merge merges AND splits with
  // the IDENTICAL word-proportional math the images route's
  // regroupChunksIntoWindows uses (group g covers word tokens
  // [floor(g·W/G), floor((g+1)·W/G))), so window N here == window N there —
  // the "image N visualizes exactly its narration window" contract holds in
  // both directions.
  const mergeChunkTimings = (
    chunks: NonNullable<PostBody['chunks']>,
    groups: number
  ): NonNullable<PostBody['chunks']> => {
    if (groups <= 0) return []
    const n = chunks.length
    if (n === 0) return []
    if (n === groups) return chunks
    if (n < groups) {
      // SPLIT: distribute the total word tokens across `groups` windows,
      // proportionally. A sub-window's timing is interpolated from its token
      // positions inside the source chunk windows (the caption-coverage pass
      // below then synthesizes per-word timings for the new windows).
      const tokenStreams = chunks.map((c) => (c.text ?? '').split(/\s+/).filter(Boolean))
      const totalTokens = tokenStreams.reduce((a, t) => a + t.length, 0)
      if (totalTokens === 0) return chunks
      const tokenTime = (ci: number, ti: number): number => {
        const c = chunks[Math.min(ci, n - 1)]
        const len = tokenStreams[Math.min(ci, n - 1)].length
        const startMs = c?.startMs ?? 0
        const endMs = c?.endMs ?? startMs
        return Math.round(startMs + (len > 0 ? ti / len : 0) * (endMs - startMs))
      }
      const out: NonNullable<PostBody['chunks']> = []
      let chunkIdx = 0
      let tokenIdx = 0
      for (let g = 0; g < groups; g++) {
        const from = Math.floor((g * totalTokens) / groups)
        const to = Math.floor(((g + 1) * totalTokens) / groups)
        const need = Math.max(1, to - from)
        const parts: string[] = []
        const startCi = chunkIdx
        const startTi = tokenIdx
        let taken = 0
        while (taken < need && chunkIdx < n) {
          const stream = tokenStreams[chunkIdx]
          const remainingInChunk = stream.length - tokenIdx
          const takeFromChunk = Math.min(remainingInChunk, need - taken)
          if (takeFromChunk > 0) {
            parts.push(...stream.slice(tokenIdx, tokenIdx + takeFromChunk))
          }
          tokenIdx += takeFromChunk
          taken += takeFromChunk
          if (tokenIdx >= stream.length) {
            chunkIdx++
            tokenIdx = 0
          }
        }
        const startMs = tokenTime(startCi, startTi)
        // end: the current position (clamped to the last chunk's end when the
        // stream is exhausted — the final group runs to the audio tail).
        const endMs =
          chunkIdx >= n
            ? (chunks[n - 1]?.endMs ?? startMs)
            : tokenTime(chunkIdx, tokenIdx)
        out.push({
          text: parts.join(' ') || (chunks[startCi]?.text ?? ''),
          startMs,
          endMs: Math.max(startMs + 100, endMs),
          words: undefined // synthesized by the caption-coverage pass below
        })
      }
      return out
    }
    // Base group size + spread the remainder over the first groups — keeps
    // groups balanced (±1 chunk) instead of one huge tail group.
    const out: NonNullable<PostBody['chunks']> = []
    let cursor = 0
    for (let g = 0; g < groups; g++) {
      const take = Math.floor(n / groups) + (g < n % groups ? 1 : 0)
      if (take <= 0 || cursor >= n) break
      const slice = chunks.slice(cursor, cursor + take)
      cursor += take
      const words = slice.flatMap((c) => c.words ?? [])
      out.push({
        text: slice.map((c) => c.text).join(' '),
        startMs: slice[0].startMs,
        endMs: slice[slice.length - 1].endMs,
        words: words.length > 0 ? words : undefined
      })
    }
    // Any leftover chunks (rounding) are folded into the last group.
    if (cursor < n) {
      const leftover = chunks.slice(cursor)
      const last = out[out.length - 1]
      if (last) {
        last.text = `${last.text} ${leftover.map((c) => c.text).join(' ')}`.trim()
        last.endMs = leftover[leftover.length - 1].endMs
        const lw = leftover.flatMap((c) => c.words ?? [])
        if (lw.length > 0) last.words = [...(last.words ?? []), ...lw]
      }
    }
    return out
  }
  const chunkTimings =
    validChunks.length > 0
      ? // MERGE DOWN to exactly imageCount groups (2026-10 real-bug fix):
        // the previous ternary was INVERTED — when chunks (e.g. 19) ≥ images
        // (e.g. 5) it took slice(0, 5), silently DROPPING 14 chunks: the video
        // played 5 short clips then parked on the last image for the whole
        // narration tail with dead captions. mergeChunkTimings is a no-op when
        // chunks ≤ images, so this single call covers every case.
        mergeChunkTimings(validChunks, body.imageCount as number)
      : undefined

  // ── CAPTION COVERAGE FIX (Task 20-b) ──
  // Edge-TTS occasionally returns a chunk WITHOUT WordBoundary metadata
  // (words: undefined — service hiccup, or all words filtered out later by the
  // ASS sanitizer because they sanitize to empty). Those chunks previously
  // rendered as a whole-chunk "plain" caption (or nothing useful) → the
  // user's "some places completely missing" captions complaint. Here we
  // SYNTHESIZE word timings for every such chunk: split the chunk's text into
  // words and distribute [startMs, endMs] across them proportionally to word
  // length. This runs BEFORE the job is created, so BOTH pipelines (fast +
  // legacy) receive karaoke-style captions for 100% of the narration chunks.
  let synthesizedChunks = 0
  if (chunkTimings && chunkTimings.length > 0) {
    for (const chunk of chunkTimings) {
      // "Usable" mirrors the ASS-side sanitizer: non-empty text after
      // brace/backslash strip AND a positive timing window.
      const usableWords = (chunk.words ?? []).some(
        (w) =>
          w &&
          typeof w.text === 'string' &&
          w.text.replace(/[{}\\]/g, ' ').trim().length > 0 &&
          w.endMs > w.startMs
      )
      if (usableWords) continue
      const synth = synthesizeWordTimings(chunk.text, chunk.startMs, chunk.endMs)
      if (synth) {
        chunk.words = synth
        synthesizedChunks++
      }
    }
    const wordTimedCount = chunkTimings.filter(
      (c) => Array.isArray(c.words) && c.words.length > 0
    ).length
    console.log(
      `[video] Caption coverage: ${wordTimedCount}/${chunkTimings.length} chunks word-timed (${synthesizedChunks} synthesized)`
    )
  }
  let segments: string[] = []
  if (chunkTimings) {
    // EXACT mode — segments are the literal narration chunks (image N ↔ chunk N).
    segments = chunkTimings.map((c) => c.text)
  } else if (scriptText.length >= 20 && (body.imageCount as number) > 0) {
    try {
      segments = splitScriptIntoSegments(scriptText, body.imageCount as number)
    } catch (err) {
      console.warn(
        `[video] Script segmentation failed (continuing without captions):`,
        err instanceof Error ? err.message : String(err)
      )
      segments = []
    }
  }
  // Only pass captionsEnabled through if we actually have segments to render.
  const effectiveCaptionsEnabled =
    captionsEnabled && (segments.length >= (body.imageCount as number) || !!chunkTimings)

  // ── Phase 6 P2 — LLM calls for Title Card + Text Highlights ──
  // We call the LLM HERE (synchronously, before kicking off the assembly) so:
  //   - The job record carries the actual title text + highlight list from
  //     the start (the UI snapshot will reflect what was applied).
  //   - If the LLM fails (rate-limit, timeout), we fail-soft: skip the feature
  //     rather than crash the whole video build. The user sees the toggle as
  //     "off" in the chips row.
  //   - The POST request will take a bit longer to return (~2-4s for the LLM
  //     calls), but that's acceptable since the user has already pressed
  //     "Generate Video" and is expecting a wait.
  let titleCardText: string | null = null
  let highlights: { segmentIndex: number; text: string }[] = []
  let outroCtaText: string | null = null
  const titleCardRequested = !!body.titleCardEnabled && scriptText.length >= 20
  const highlightsRequested = !!body.textHighlightsEnabled && scriptText.length >= 20 && segments.length > 0
  const outroRequested = !!body.outroEnabled && scriptText.length >= 20

  if (titleCardRequested) {
    try {
      titleCardText = await generateTitleCard(scriptText, ownerUserId)
      if (!titleCardText) {
        console.warn('[video] Title card LLM returned no usable title — skipping title card.')
      }
    } catch (err) {
      console.warn(
        '[video] Title card LLM call failed (fail-soft — skipping title card):',
        err instanceof Error ? err.message : String(err)
      )
      titleCardText = null
    }
  }

  if (highlightsRequested) {
    try {
      highlights = await extractKeyHighlights(scriptText, segments, body.imageCount as number, ownerUserId)
      if (highlights.length === 0) {
        console.warn('[video] Highlights LLM returned no usable highlights — skipping text highlights.')
      }
    } catch (err) {
      console.warn(
        '[video] Highlights LLM call failed (fail-soft — skipping text highlights):',
        err instanceof Error ? err.message : String(err)
      )
      highlights = []
    }
  }

  if (outroRequested) {
    try {
      outroCtaText = await generateOutroCta(scriptText, ownerUserId)
      if (!outroCtaText) {
        // Fail-soft: the LLM returned nothing usable, but the user explicitly
        // enabled the outro, so use a fixed fallback CTA rather than skipping
        // the whole feature. The outro still plays — only the personalised
        // CTA is lost.
        console.warn('[video] Outro LLM returned no usable CTA — using fallback "Subscribe for more".')
        outroCtaText = 'Subscribe for more'
      }
    } catch (err) {
      console.warn(
        '[video] Outro LLM call failed (fail-soft — using fallback CTA "Subscribe for more"):',
        err instanceof Error ? err.message : String(err)
      )
      outroCtaText = 'Subscribe for more'
    }
  }

  // Effective toggles: only "on" if the user requested AND the LLM produced
  // usable output. (This guards against the case where the LLM returns an
  // empty/garbage response — we don't want to start a job claiming the feature
  // is on but produce no visual change.)
  // The outro is the exception: it falls back to "Subscribe for more" so the
  // outro still applies even if the LLM failed (only the personalised CTA is
  // lost). So effectiveOutroEnabled = outroRequested (the fallback guarantees
  // a non-empty outroCtaText when outroRequested is true).
  const effectiveTitleCardEnabled = !!titleCardText
  const effectiveHighlightsEnabled = highlights.length > 0
  const effectiveOutroEnabled = outroRequested && !!outroCtaText

  // ── Create job + stage inputs ──
  // Phase 6 P4 — resolution is a pure user-choice (no LLM dependency, no
  // fail-soft needed). Default to '1080p' when the body field is missing.
  const resolution = body.resolution === '4k' ? '4k' : '1080p'
  // V2 — the run's persistent primary subject (scene-director anchor).
  const primarySubject =
    typeof body.primarySubject === 'string' ? body.primarySubject.trim().slice(0, 80) || undefined : undefined
  const job = createVideoJob({
    imageJobId: body.imageJobId,
    imageCount: body.imageCount as number,
    audioPath: '', // filled below
    audioDuration: body.audioDuration as number,
    audioMime: mimeType,
    musicPath,
    musicLabel,
    captionsEnabled: effectiveCaptionsEnabled,
    // FIX 8 (task fix-2a): pass the chunks (+ segments) the route already has
    // so createVideoJob's INITIAL feature flags are honest — wordSyncApplied /
    // variablePacingApplied used to report false for every job until the first
    // internal correction, because chunkTimings was never supplied here.
    segments,
    chunkTimings,
    transitionsEnabled: !!body.transitionsEnabled,
    titleCardEnabled: effectiveTitleCardEnabled,
    titleCardText: titleCardText ?? undefined,
    textHighlightsEnabled: effectiveHighlightsEnabled,
    textHighlights: highlights,
    outroEnabled: effectiveOutroEnabled,
    outroCtaText: outroCtaText ?? undefined,
    resolution,
    primarySubject
  })

  const jobDir = path.join(VIDEO_DIR_ROOT, job.id)
  let audioPath: string
  try {
    audioPath = stageAudioFromBase64(jobDir, body.audioBase64, mimeType)
  } catch (err) {
    job.status = 'error'
    job.stage = 'error'
    job.error = `Could not stage audio: ${err instanceof Error ? err.message : String(err)}`
    return NextResponse.json({ error: job.error }, { status: 500 })
  }

  // ── FIX 5 (task fix-2a): probe the staged audio's REAL decoded duration ──
  // The client-supplied audioDuration (rounded to 0.1s) previously drove every
  // -t / window computation with zero server-side verification. Now the staged
  // file itself is PCM-decode-counted (exact, same technique as the voiceover
  // route's FIX 1) and the probed value overrides the client's on success;
  // the client value stays as the fallback when the probe fails.
  let audioDuration = body.audioDuration as number
  const probedDurationSec = await probeDecodedAudioDuration(audioPath)
  if (probedDurationSec !== null && Number.isFinite(probedDurationSec) && probedDurationSec > 0) {
    if (Math.abs(probedDurationSec - audioDuration) > 0.1) {
      console.log(
        `[video] Job ${job.id}: probed audio duration ${probedDurationSec.toFixed(3)}s differs from client value ${audioDuration.toFixed(3)}s (Δ${(probedDurationSec - audioDuration).toFixed(3)}s) — using the probed value`
      )
    }
    audioDuration = probedDurationSec
    // Keep the job record honest too (the POST response + every poll snapshot
    // read it back from the job).
    job.audioDuration = audioDuration
  }

  // ── Kick off background assembly (does not block the response) ──
  // MULTI-USER: unlimited jobs are accepted, but at most MAX_CONCURRENT_ASSEMBLIES
  // ffmpeg pipelines run at once — the rest queue here (status "processing",
  // stage "queued — waiting for a free assembly slot") and start the moment a
  // slot frees. This keeps N simultaneous users working without thrashing
  // CPU/RAM into OOM. The video route's own per-job state map is keyed by id,
  // so every user's job is fully independent.
  void enqueueAssembly(job, {
    imageJobId: body.imageJobId,
    imageCount: body.imageCount as number,
    audioPath,
    // FIX 5 (task fix-2a): the PCM-probed duration (client value as fallback) —
    // every -t/window computation downstream now matches the actual audio.
    audioDuration,
    audioMime: mimeType,
    musicPath,
    musicLabel,
    captionsEnabled: effectiveCaptionsEnabled,
    segments,
    chunkTimings,
    transitionsEnabled: !!body.transitionsEnabled,
    titleCardEnabled: effectiveTitleCardEnabled,
    titleCardText: titleCardText ?? undefined,
    textHighlightsEnabled: effectiveHighlightsEnabled,
    textHighlights: highlights,
    outroEnabled: effectiveOutroEnabled,
    outroCtaText: outroCtaText ?? undefined,
    resolution,
    renderMode: body.renderMode === 'preview' ? 'preview' : 'final',
    primarySubject
  })

  const snap = snapshotJob(job)
  return NextResponse.json({
    jobId: job.id,
    status: snap.status,
    stage: snap.stage,
    progress: snap.progress,
    imageCount: snap.imageCount,
    audioDuration: snap.audioDuration,
    musicLabel: snap.musicLabel,
    kenBurnsApplied: snap.kenBurnsApplied,
    captionsApplied: snap.captionsApplied,
    wordSyncApplied: snap.wordSyncApplied,
    variablePacingApplied: snap.variablePacingApplied,
    transitionsApplied: snap.transitionsApplied,
    titleCardApplied: snap.titleCardApplied,
    titleCardText: snap.titleCardText,
    textHighlightsApplied: snap.textHighlightsApplied,
    textHighlightsCount: snap.textHighlightsCount,
    outroApplied: snap.outroApplied,
    outroCtaText: snap.outroCtaText,
    motionApplied: snap.motionApplied,
    faceZoomApplied: snap.faceZoomApplied,
    faceZoomCount: snap.faceZoomCount,
    effectsApplied: snap.effectsApplied,
    effectsCount: snap.effectsCount,
    brollApplied: snap.brollApplied,
    brollCount: snap.brollCount,
    brollSource: snap.brollSource,
    resolution: snap.resolution,
    videoWidth: snap.videoWidth,
    videoHeight: snap.videoHeight,
    renderMode: body.renderMode === 'preview' ? 'preview' : 'final'
  })
}

// ─── GET: poll job progress ──────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  // Per-account: poll state only for the owner (internal header or session).
  const ownerUserId = await resolveCallerUserId(req)
  if (!ownerUserId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  const jobId = req.nextUrl.searchParams.get('jobId')
  if (!jobId) {
    return NextResponse.json({ error: 'Missing jobId query param.' }, { status: 400 })
  }
  const job = getVideoJob(jobId)
  if (!job) {
    return NextResponse.json(
      { error: 'Video job not found (may have expired — TTL 2 hours).' },
      { status: 404 }
    )
  }
  const snap: VideoJobSnapshot = snapshotJob(job)
  return NextResponse.json(snap)
}
