import { NextRequest, NextResponse } from 'next/server'
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'
import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import { mkdtemp, writeFile, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { resolveCallerUserId } from '@/lib/autopilot/internal'
import { UNAUTHORIZED_JSON } from '@/lib/auth'

const execFileAsync = promisify(execFile)

// ─── Runtime config ──────────────────────────────────────────────────────────
// CRITICAL: must run in the Node.js runtime (not edge) because we spawn ffmpeg
// and keep long-running background work in module-level memory. force-dynamic
// prevents Next from statically optimizing this route away.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ─── Constants ────────────────────────────────────────────────────────────────

const MIN_CHARS = 20
// 2026-09: raised from 20000 → 32000 so ~5,000-word scripts (≈27,500 chars)
// produce full 20-minute videos end-to-end (user requirement: 20-min video
// completed in ~30 minutes).
const MAX_CHARS = 32000

/**
 * Edge TTS handles longer inputs comfortably; sentence-aware chunks stay below this.
 *
 * 2026-05-11: lowered from 1200 → 300 so each chunk ≈ 1-3 sentences ≈ 4-7s of
 * narration. This makes image N visualize the EXACT text chunk N the narrator
 * speaks (true script-to-image match), and yields ~30-50 images for a typical
 * 10-15 min / 1500-2300 word script — the user's target pacing for long-form
 * YouTube content.
 *
 * 2026-08-29: lowered from 300 → 140 so each chunk ≈ 1 sentence ≈ 2-3s of
 * narration. This produces ~2x more images (~60-115 per batch) for denser
 * visual coverage — one image per ~2-3s matches the YouTube pacing standard
 * (a fresh visual every 2-4s keeps viewer engagement). The 300-char setting
 * was producing too few images (~32 for a 7-min video) leaving long stretches
 * of static frames in the final video.
 *
 * 2026-08-29b: lowered from 140 → 80 so each chunk ≈ 5s of narration (at the
 * typical 16 chars/sec Edge TTS rate). This matches the user's "1 image per ~4s
 * of narration" rule closely: 80s voiceover → 16 chunks → 16 images, vs the
 * previous 140-char setting which produced only 13 chunks for the same 80s
 * (1 image per ~6s — too sparse, broke the user's pacing rule, and the UI's
 * "1 per 4s" estimate didn't match the actual count). 80 chars still preserves
 * sentence boundaries (chunker falls back to word-boundary split for oversized
 * sentences) so chunks remain semantically coherent.
 *
 * 2026-09 (Task 20-b): lowered from 80 → 60 so each chunk ≈ 10 words ≈ 3-5s
 * of narration at the typical spoken rate (~2.5 words/s). The user's real
 * 20-min-video run showed images parked on screen 10-15s; a 60-char ceiling
 * keeps 1:1 chunk↔image windows inside the 3-5s target even before the
 * images-side compaction fix lands. Downstream consumers are count-agnostic
 * (image prompt batching slices whatever count arrives into 20-chunk batches;
 * mergeChunkTimings merges N chunks into any group count) — verified, no
 * other change needed. Sentence boundaries still preserved.
 */
const CHUNK_MAX_CHARS = 60

/** Professional adult neural voices (Microsoft Edge Read-Aloud service). */
const ALLOWED_VOICES = [
  'en-US-ChristopherNeural', // deep, calm, documentary-style male
  'en-US-AndrewNeural', // warm, confident male
  'en-US-GuyNeural', // energetic male news-anchor
  'en-US-BrianNeural', // warm male
  'en-US-AriaNeural', // clear professional female
  'en-US-MichelleNeural', // warm female
  'en-GB-RyanNeural', // British male
  'en-GB-SoniaNeural' // British female
] as const

type Voice = (typeof ALLOWED_VOICES)[number]

/** Finished jobs are kept for this long, then garbage-collected. */
const JOB_TTL_MS = 60 * 60 * 1000 // 1 hour
/** FIX 6 (task fix-2a): terminal jobs (done/error) stay readable for this long
 *  after they finished — the GET poll is non-consuming now, so a single failed
 *  poll (JSON hiccup) can re-read a multi-minute synthesis result. */
const TERMINAL_JOB_GRACE_MS = 10 * 60 * 1000 // 10 minutes

// ─── Word-level timing (Edge TTS WordBoundary metadata) ──────────────────────
//
// msedge-tts exposes the Edge speech service's WordBoundary metadata stream:
// for EVERY spoken word we get its exact Offset + Duration (in 100-nanosecond
// ticks; 1ms = 10,000 ticks). These EXACT word timings are the foundation of
// the video pipeline's word-by-word karaoke captions — words appear on screen
// precisely when the narrator speaks them, by construction (no estimation,
// no drift: each word's on-screen window is the audio's own timing).

interface WordTiming {
  /** The spoken word (exactly as Edge TTS reported it). */
  text: string
  /** Absolute start of this word in the MERGED voiceover audio, milliseconds. */
  startMs: number
  /** Absolute end of this word in the merged audio, milliseconds. */
  endMs: number
}

/**
 * Robustly extract complete JSON documents from the raw metadata stream.
 * Each websocket message is one `{"Metadata":[{…}]}` document, but chunks can
 * split/concatenate across `data` events — a tiny brace-depth scanner (string
 * aware) keeps every document intact regardless of framing.
 */
function attachWordCollector(
  metadataStream: { on: (event: string, cb: (chunk: Buffer) => void) => void },
  onWord: (word: { text: string; startMs: number; durMs: number }) => void
): void {
  let buf = ''
  metadataStream.on('data', (chunk: Buffer) => {
    buf += chunk.toString()
    for (;;) {
      const start = buf.indexOf('{')
      if (start < 0) {
        buf = ''
        break
      }
      let depth = 0
      let end = -1
      let inStr = false
      let esc = false
      for (let i = start; i < buf.length; i++) {
        const c = buf[i]
        if (inStr) {
          if (esc) esc = false
          else if (c === '\\') esc = true
          else if (c === '"') inStr = false
          continue
        }
        if (c === '"') {
          inStr = true
          continue
        }
        if (c === '{') depth++
        else if (c === '}') {
          depth--
          if (depth === 0) {
            end = i + 1
            break
          }
        }
      }
      if (end < 0) break // incomplete document — wait for more data
      const doc = buf.slice(start, end)
      buf = buf.slice(end)
      try {
        const msg = JSON.parse(doc) as {
          Metadata?: {
            Type?: string
            Data?: {
              Offset?: number
              Duration?: number
              text?: { Text?: string; Length?: number }
            }
          }[]
        }
        for (const m of msg.Metadata ?? []) {
          if (m?.Type === 'WordBoundary' && m.Data) {
            const startMs = Math.round((m.Data.Offset ?? 0) / 10000)
            const durMs = Math.round((m.Data.Duration ?? 0) / 10000)
            const text = (m.Data.text?.Text ?? '').trim()
            if (text && durMs >= 0) onWord({ text, startMs, durMs })
          }
        }
      } catch {
        // malformed document — skip it (word timing falls back to proportional)
      }
    }
  })
}

// ─── Parallel TTS worker pool ─────────────────────────────────────────────────
//
// 2026-09 SCALE FIX: sequential synthesis + 600ms pauses needed ~20 minutes
// for a 5,000-word script (~344 chunks). Measured: 3 concurrent MsEdgeTTS
// instances (each with its own websocket) synthesize 9 chunks in ~2.7s with
// zero failures — a 3-worker pool brings the same script's voiceover down to
// ~2-3 minutes, keeping the 20-min-video-in-30-min promise reachable. The
// per-chunk retry + fresh-socket-per-chunk behavior is unchanged.
// RIO v4 (rule 23 end-to-end budget): raised 3 → 6 — TTS synthesis is
// network-bound (Edge TTS websocket), so 6 workers roughly halves voiceover
// wall-clock on long scripts without touching CPU-bound renders.
const TTS_PARALLEL = 6

// ─── Job store (in-memory; survives across requests in the server process) ────

/** One segment of the script + its precise timing inside the final audio.
 *  The images route consumes this to make image N visualize the EXACT text
 *  chunk N the narrator speaks (true script-to-image match); the video route
 *  consumes the same chunk timings to lock image + caption + voice together. */
interface VoiceoverChunk {
  /** The literal text of this segment (1 sentence, ~80 chars max). */
  text: string
  /** Start of this segment in the merged audio, milliseconds. */
  startMs: number
  /** End of this segment in the merged audio, milliseconds. */
  endMs: number
  /** EXACT per-word timings (Edge TTS WordBoundary metadata), absolute in the
   *  merged audio — consumed by the karaoke caption builder. Present whenever
   *  the speech service reported word boundaries (virtually always). */
  words?: WordTiming[]
}

interface VoiceoverResult {
  audioBase64: string
  mimeType: string
  durationSeconds: number
  sizeBytes: number
  chunkCount: number
  voice: string
  speed: number
  /** Per-segment script text + audio timing — consumed by /api/images to
   *  achieve exact script-to-image alignment, and by /api/video for exact
   *  image ↔ caption ↔ voice sync. */
  chunks: VoiceoverChunk[]
}

interface VoiceoverJob {
  id: string
  status: 'processing' | 'done' | 'error'
  createdAt: number
  /** FIX 6 (task fix-2a): when the job reached its terminal state (done/error)
   *  — drives the 10-minute terminal grace period in the sweeper. */
  doneAt?: number
  totalChunks: number
  completedChunks: number
  currentLabel?: string
  result?: VoiceoverResult
  /** MEM FIX (OOM 2026-09-08): the done payload's WIRE JSON, built exactly
   *  once — a 413-chunk result is ~35MB of base64 and re-stringifying it on
   *  every poll churned the heap until the kernel OOM-killed the dev server
   *  (2.3GB RSS). Serving the cached string is allocation-free. */
  doneJson?: string
  error?: string
}

// FIX 6 (task fix-2a): cache the Map on globalThis (same pattern as the images
// route / video-assembly store). A plain module Map was WIPED by dev
// hot-reload mid-synthesis — an in-flight edit to any module re-evaluated this
// one, the Map came back empty, and a multi-minute 454-chunk synthesis result
// was lost forever (every subsequent poll 404'd). globalThis survives module
// re-evaluation; in production there is a single instance anyway.
const gVoiceoverStore = globalThis as unknown as {
  __voiceoverJobs?: Map<string, VoiceoverJob>
}
const jobs: Map<string, VoiceoverJob> = (gVoiceoverStore.__voiceoverJobs ??=
  new Map<string, VoiceoverJob>())

function cleanupExpiredJobs(): void {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      jobs.delete(id)
      continue
    }
    // FIX 6 (task fix-2a): terminal jobs are kept for the grace period after
    // doneAt (NOT deleted on read) so the orchestrator can retry a failed
    // poll; the request-driven sweeper below runs at least on every GET/POST.
    if (
      job.status !== 'processing' &&
      job.doneAt !== undefined &&
      now - job.doneAt > TERMINAL_JOB_GRACE_MS
    ) {
      jobs.delete(id)
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Split text into sentence-aware chunks without breaking sentences when possible.
 * Falls back to word-boundary splitting for oversized sentences.
 */
function splitTextIntoChunks(text: string, maxLength = CHUNK_MAX_CHARS): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return [normalized]

  const sentences = normalized.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [normalized]
  const chunks: string[] = []
  let current = ''

  for (const sentence of sentences) {
    if ((current + sentence).length <= maxLength) {
      current += sentence
      continue
    }
    if (current.trim()) chunks.push(current.trim())
    current = ''

    if (sentence.length <= maxLength) {
      current = sentence
    } else {
      const words = sentence.split(' ')
      let piece = ''
      for (const word of words) {
        if ((piece + ' ' + word).trim().length > maxLength) {
          if (piece.trim()) chunks.push(piece.trim())
          piece = word
        } else {
          piece = piece ? `${piece} ${word}` : word
        }
      }
      if (piece.trim()) chunks.push(piece.trim())
    }
  }
  if (current.trim()) chunks.push(current.trim())

  return chunks.filter((c) => c.length > 0)
}

/** Run ffmpeg/ffprobe and return trimmed stdout. */
async function run(bin: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(bin, args, { timeout: 120000 })
  return stdout.trim()
}

async function getAudioDuration(filePath: string): Promise<number> {
  const out = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath
  ])
  const duration = parseFloat(out)
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('Could not determine the duration of the generated audio.')
  }
  return duration
}

// ─── PCM-exact duration measurement (task fix-2a, FIX 1) ──────────────────────
//
// ffprobe's `format=duration` on the headerless CBR MP3 Edge-TTS emits is a
// size÷bitrate ESTIMATE — measured +62ms/chunk of drift, which compounds to
// 20+ SECONDS of timeline error at 454 chunks (captions + image windows
// progressively desync from the actual decoded audio). Decoding to forced
// 24kHz mono s16le and counting the output bytes measures the audio's TRUE
// duration: s16le = 2 bytes/sample × 1 channel × 24000 samples/sec → exactly
// 48000 bytes per second of audio.
const PCM_BYTES_PER_SEC = 2 * 1 * 24000

/**
 * Decode an audio file to forced 24kHz/mono/s16le PCM, feeding each stdout
 * chunk to `onBytes` (optional) and resolving with the TOTAL decoded byte
 * count. Rejects on non-zero ffmpeg exit. Edge-TTS output is already 24kHz
 * mono MP3, but -ac 1 -ar 24000 are forced on decode anyway (spec-safety).
 * 2026-09-08 STALL FIX: kill-watchdog (default 90s) — a wedged ffmpeg under
 * 2-core contention must never hang the job; the caller's fallback chain
 * (ffprobe estimate → chunk-timeline sum) keeps the result honest.
 */
function runPcmDecode(
  filePath: string,
  onBytes?: (chunk: Buffer) => void,
  timeoutMs = 90_000
): Promise<number> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-i', filePath,
        '-map', '0:a:0',
        '-f', 's16le',
        '-acodec', 'pcm_s16le',
        '-ac', '1',
        '-ar', '24000',
        'pipe:1'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let totalBytes = 0
    let stderrTail = ''
    let settled = false
    const watchdog = setTimeout(() => {
      if (settled) return
      settled = true
      proc.kill('SIGKILL')
      reject(
        new Error(`PCM decode exceeded ${Math.round(timeoutMs / 1000)}s — killed the hung ffmpeg`)
      )
    }, timeoutMs)
    const settle = (ok: boolean, value: number | Error) => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      if (ok) resolve(value as number)
      else reject(value as Error)
    }
    proc.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length
      onBytes?.(chunk)
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000)
    })
    proc.on('error', (err) => settle(false, err))
    proc.on('close', (code) => {
      if (code === 0 && totalBytes > 0) {
        settle(true, totalBytes)
      } else {
        settle(
          false,
          new Error(
            `PCM decode exited with code ${code} (${totalBytes} bytes): ${stderrTail.slice(-300).trim()}`
          )
        )
      }
    })
  })
}

/**
 * PCM-exact duration of an audio file (seconds). Pipes ffmpeg stdout, counts
 * bytes and divides by 48000 (s16le 2 bytes/sample, mono, 24kHz). Falls back
 * to the existing ffprobe estimate whenever the decode fails (exit ≠ 0).
 */
async function measureDecodedDurationSec(filePath: string): Promise<number> {
  try {
    const bytes = await runPcmDecode(filePath)
    return bytes / PCM_BYTES_PER_SEC
  } catch (err) {
    console.warn(
      '[voiceover] PCM decode failed — falling back to the ffprobe duration estimate:',
      err instanceof Error ? err.message : String(err)
    )
    return getAudioDuration(filePath)
  }
}

/**
 * Decode an audio file to an in-memory 24kHz/mono/s16le PCM Buffer — the
 * sample-exact building block for the merged-audio encode (FIX 1b) and for
 * per-chunk duration measurement (FIX 1c).
 */
async function decodeToPcmBuffer(filePath: string): Promise<Buffer> {
  const parts: Buffer[] = []
  await runPcmDecode(filePath, (chunk) => parts.push(chunk))
  return Buffer.concat(parts)
}

/**
 * Encode ONE raw s16le/24kHz/mono PCM buffer to MP3 via ffmpeg stdin. Output
 * format is IDENTICAL to the legacy concat merge: libmp3lame, 128k, 24kHz,
 * mono (+ Xing/gapless header so decoders report the exact sample count).
 */
function encodePcmToMp3(pcm: Buffer, outPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-y',
        '-f', 's16le',
        '-ar', '24000',
        '-ac', '1',
        '-i', 'pipe:0',
        '-codec:a', 'libmp3lame',
        '-b:a', '128k',
        '-ar', '24000',
        '-ac', '1',
        '-write_xing', '1',
        outPath
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] }
    )
    let stderrTail = ''
    let settled = false
    // 2026-09-08 STALL FIX: kill-watchdog — a 27-minute mono encode needs
    // ~60s on a free core (minutes under 2-core contention); 10 minutes is
    // the generous ceiling before we call the ffmpeg hung and fail honestly.
    const watchdog = setTimeout(() => {
      if (settled) return
      settled = true
      proc.kill('SIGKILL')
      reject(new Error('MP3 encode exceeded 600s — killed the hung ffmpeg'))
    }, 600_000)
    const settle = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      if (err) reject(err)
      else resolve()
    }
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000)
    })
    // EPIPE (ffmpeg exits early) is surfaced by the close handler below.
    proc.stdin?.on('error', () => {})
    proc.on('error', (err) => settle(err))
    proc.on('close', (code) => {
      if (code === 0) {
        settle()
      } else {
        settle(
          new Error(`MP3 encode exited with code ${code}: ${stderrTail.slice(-300).trim()}`)
        )
      }
    })
    proc.stdin?.end(pcm)
  })
}

/**
 * Generate one audio chunk with Microsoft Edge neural TTS — and collect the
 * EXACT word-boundary timings for that chunk (relative to the chunk's own
 * audio start). Retries on transient WebSocket/service failures.
 */
async function synthesizeChunk(
  voice: Voice,
  rateString: string,
  chunk: string,
  chunkIndex: number,
  totalChunks: number
): Promise<{ buffer: Buffer; words: { text: string; startMs: number; durMs: number }[] }> {
  const MAX_ATTEMPTS = 3
  let lastErr: Error | null = null

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let tts: MsEdgeTTS | null = null
    try {
      tts = new MsEdgeTTS()
      await tts.setMetadata(
        voice,
        OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3,
        { wordBoundaryEnabled: true } // exact per-word timing metadata
      )

      const { audioStream, metadataStream } = tts.toStream(chunk, { rate: rateString })

      const words: { text: string; startMs: number; durMs: number }[] = []
      if (metadataStream) {
        attachWordCollector(metadataStream, (w) => words.push(w))
      }

      const chunks: Buffer[] = []
      for await (const part of audioStream) {
        chunks.push(Buffer.from(part as Buffer))
      }
      const buffer = Buffer.concat(chunks)

      if (buffer.length < 2000) {
        throw new Error(`synthesis returned only ${buffer.length} bytes (empty/corrupted audio)`)
      }
      return { buffer, words }
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err))
      console.error(
        `[voiceover] Edge TTS chunk ${chunkIndex}/${totalChunks} attempt ${attempt} failed:`,
        lastErr.message
      )
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 2000 * attempt))
      }
    } finally {
      // Make sure the underlying socket is released
      try {
        tts?.close()
      } catch {
        // ignore close errors
      }
    }
  }

  throw new Error(
    `Speech synthesis failed for part ${chunkIndex} of ${totalChunks} after ${MAX_ATTEMPTS} attempts: ${lastErr?.message ?? 'unknown error'}`
  )
}

/** Map a raw technical failure message to a friendly, user-readable sentence. */
function friendlyErrorMessage(rawMessage: string): string {
  if (/synthesis failed|no turn\.end|WebSocket|network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed/i.test(rawMessage)) {
    return 'The speech service is temporarily unreachable. Please wait a few seconds and try again.'
  }
  if (/duration/i.test(rawMessage)) {
    return 'The audio was generated but its duration could not be measured. Please try again.'
  }
  if (/ffmpeg|ffprobe|concat/i.test(rawMessage)) {
    return 'Audio processing failed while assembling the voiceover. Please try again.'
  }
  return 'Voiceover generation failed. Please try again in a moment.'
}

// ─── Background job processor ────────────────────────────────────────────────
//
// Runs fully detached from the HTTP request that started it. Never throws —
// any failure is stored on the job record so the polling endpoint can surface
// a friendly error to the client. The request handler returns immediately
// (with a jobId) so gateway/HTTP timeouts are impossible regardless of how
// long TTS + ffmpeg take.

async function processVoiceoverJob(
  job: VoiceoverJob,
  text: string,
  voice: Voice,
  rateString: string,
  speed: number
): Promise<void> {
  let workDir: string | null = null
  try {
    const chunks = splitTextIntoChunks(text)
    job.totalChunks = chunks.length
    if (chunks.length === 0) {
      throw new Error('Could not extract any speakable text from the script.')
    }

    workDir = await mkdtemp(path.join(tmpdir(), 'autotube-tts-'))

    // ── TTS generation (TTS_PARALLEL-worker pool — SCALE FIX 2026-09) ──
    // Each worker synthesizes whole chunks with its OWN MsEdgeTTS instance
    // (own websocket), collects the chunk's WordBoundary timings, writes the
    // MP3 and ffprobes its exact duration. Results land in index-addressed
    // slots so the merge order is exactly the script order. Each chunk is
    // measured individually so we can build an exact-startMs/endMs map per
    // segment — image N aligns with the LITERAL text chunk N, and the karaoke
    // captions use the exact word timings.
    interface SynthResult {
      buffer: Buffer
      filePath: string
      durSec: number
      /** FIX 1 (task fix-2a): the chunk decoded to 24kHz/mono/s16le PCM —
       *  sample-exact duration source AND the merge building block (null when
       *  the decode failed; the merge then falls back to the concat demuxer). */
      pcm: Buffer | null
      words: { text: string; startMs: number; durMs: number }[]
    }
    const results: (SynthResult | null)[] = new Array(chunks.length).fill(null)
    let completed = 0
    let nextIdx = 0
    const inFlight: number[] = []

    const runWorker = async (): Promise<void> => {
      for (;;) {
        const i = nextIdx++
        if (i >= chunks.length) return
        inFlight.push(i)
        const label = `Narrating ${inFlight.length > 1 ? 'segments' : 'segment'} ${inFlight.map((x) => x + 1).join(', ')} of ${chunks.length}`
        job.currentLabel = label
        const { buffer, words } = await synthesizeChunk(
          voice,
          rateString,
          chunks[i],
          i + 1,
          chunks.length
        )
        const filePath = path.join(workDir!, `chunk_${String(i).padStart(4, '0')}.mp3`)
        await writeFile(filePath, buffer)

        // Measure this chunk's exact duration so we can map audio offsets → script text.
        // FIX 1 (task fix-2a): PCM-EXACT measurement. ffprobe's estimate on
        // headerless CBR MP3 drifts ~+62ms per chunk (→ 20s+ at 454 chunks,
        // desyncing every downstream caption/image window). Decoding to
        // 24kHz mono s16le and counting samples is exact — and the PCM buffer
        // is reused below for the single-encode merge (one libmp3lame pass,
        // zero concat-boundary drift).
        let pcm: Buffer | null = null
        let durSec = 0
        try {
          pcm = await decodeToPcmBuffer(filePath)
          durSec = pcm.length / PCM_BYTES_PER_SEC
        } catch {
          try {
            // PCM decode failed → existing ffprobe estimate
            durSec = await getAudioDuration(filePath)
          } catch (err) {
            // Fall back to a rough estimate (Edge TTS @ ~16 chars/sec @ 1.0× speed).
            durSec = Math.max(2, chunks[i].length / 16)
            console.warn(
              `[voiceover] Job ${job.id} chunk ${i + 1} duration probe failed — estimating ${durSec.toFixed(1)}s:`,
              err instanceof Error ? err.message : String(err)
            )
          }
        }
        results[i] = { buffer, filePath, durSec, pcm, words }
        completed++
        job.completedChunks = completed
        const fi = inFlight.indexOf(i)
        if (fi >= 0) inFlight.splice(fi, 1)
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(TTS_PARALLEL, chunks.length) }, () => runWorker())
    )
    if (results.some((r) => !r)) {
      throw new Error('A narration segment could not be synthesized.')
    }

    // ── Build the exact chunk/word timing map (merged-audio absolute times) ──
    const mp3Files = results.map((r) => r!.filePath)
    const chunkMetadata: VoiceoverChunk[] = []
    let runningMs = 0
    // FIX 1c (task fix-2a): runningMs advances by the PCM-DECODED durations
    // (samples / 24000), not ffprobe estimates — word/chunk timings are
    // shifted by a clock the actual decoded audio agrees with.
    for (let i = 0; i < chunks.length; i++) {
      const r = results[i]!
      const chunkDurMs = Math.round(r.durSec * 1000)
      // Word timings are chunk-relative → shift to merged-audio absolute.
      const words: WordTiming[] = r.words.map((w) => ({
        text: w.text,
        startMs: runningMs + w.startMs,
        endMs: runningMs + w.startMs + w.durMs
      }))
      chunkMetadata.push({
        text: chunks[i],
        startMs: runningMs,
        endMs: runningMs + chunkDurMs,
        words: words.length > 0 ? words : undefined
      })
      runningMs += chunkDurMs
    }
    const wordCount = chunkMetadata.reduce((a, c) => a + (c.words?.length ?? 0), 0)
    console.log(
      `[voiceover] Job ${job.id} synthesis done: ${chunks.length} chunk(s), ${wordCount} word timings captured (parallel ×${Math.min(TTS_PARALLEL, chunks.length)})`
    )

    // FIX 1d prereq: the chunk-timeline sum — the honest last-resort duration
    // AND the cross-check the merged audio must agree with.
    const timelineSumSec = chunkMetadata.length > 0
      ? chunkMetadata[chunkMetadata.length - 1].endMs / 1000
      : 0

    job.currentLabel = 'Merging audio segments'

    // ── Merge MP3 chunks (FIX 1, task fix-2a: decode-PCM single encode) ──
    // The concat demuxer + re-encode merge treated each chunk's ESTIMATED
    // boundaries as real; now the merged audio is built from the DECODED PCM
    // buffers themselves — the merged sample count is EXACTLY the sum of the
    // chunk sample counts that runningMs was computed from, so the timing map
    // and the actual audio cannot disagree. Falls back to the legacy concat
    // demuxer only when some chunk failed to decode.
    //
    // 2026-09-08 STALL FIX: the exact duration is known BY CONSTRUCTION on the
    // hot paths — the merged buffer IS the PCM the timeline map was computed
    // from, so its byte count IS the sample count (mergedPcm.length / 48000).
    // Re-decoding the MP3 we just encoded spent a whole extra ffmpeg pass to
    // "measure" a number we already had: a 413-chunk / 27.5-minute job sat on
    // "Measuring final duration" for ~10 minutes under 2-core contention
    // (TTS ×3 + Playwright Chromium + the dev server all competing). The full
    // decode now runs ONLY on the legacy fallback, watchdog-bounded, with
    // ffprobe and the timeline sum behind it.
    let mergedPath: string
    let durationSeconds: number | null = null
    const allPcm =
      mp3Files.length > 1 && results.every((r) => r!.pcm !== null && r!.pcm!.length > 0)
    if (allPcm) {
      const mergedPcm = Buffer.concat(results.map((r) => r!.pcm!))
      mergedPath = path.join(workDir, 'voiceover-merged.mp3')
      job.currentLabel = `Encoding merged audio (${(mergedPcm.length / 1_000_000).toFixed(0)} MB)`
      await encodePcmToMp3(mergedPcm, mergedPath)
      // EXACT by construction: s16le = 2 bytes/sample × 1 channel × 24kHz.
      durationSeconds = mergedPcm.length / PCM_BYTES_PER_SEC
    } else if (mp3Files.length === 1) {
      mergedPath = mp3Files[0]
      // Already measured with the same PCM-exact decode during synthesis.
      durationSeconds = results[0]!.durSec > 0 ? results[0]!.durSec : null
    } else {
      // Legacy fallback (a PCM decode failed somewhere) — concat demuxer +
      // re-encode, byte-identical output format to the PCM encode above.
      const concatListPath = path.join(workDir, 'list.txt')
      const listContent = mp3Files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n')
      await writeFile(concatListPath, listContent, 'utf-8')

      mergedPath = path.join(workDir, 'voiceover-merged.mp3')
      await run('ffmpeg', [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', concatListPath,
        '-codec:a', 'libmp3lame',
        '-b:a', '128k',
        '-ar', '24000',
        '-ac', '1',
        mergedPath
      ])
    }

    // MEM FIX (OOM 2026-09-08: the kernel killed the dev server at 2.3GB RSS
    // while a 413-chunk job ran): the per-chunk PCM buffers (~79MB at scale)
    // are dead weight once the merged audio exists — release them BEFORE the
    // encode + base64 phases stack on top. Nothing reads r.pcm after the
    // merge (verified: allPcm/concat are the last readers).
    for (const r of results) if (r) r.pcm = null

    if (durationSeconds === null) {
      job.currentLabel = 'Measuring final duration'
      try {
        durationSeconds = await measureDecodedDurationSec(mergedPath)
      } catch (err) {
        // ffprobe failed too — the chunk-timeline sum is the honest fallback
        // (never fail a finished synthesis over a duration probe).
        console.warn(
          '[voiceover] duration probe failed — using the chunk-timeline sum:',
          err instanceof Error ? err.message : String(err)
        )
        durationSeconds = timelineSumSec
      }
    }

    // FIX 1d: verify the merged audio really is the chunk timeline's sum
    // (warn only — never fail a finished synthesis over a sub-50ms miss).
    if (Math.abs(durationSeconds - timelineSumSec) > 0.05) {
      console.warn(
        `[voiceover] merged duration mismatch: decoded=${durationSeconds.toFixed(3)}s vs chunk-timeline sum=${timelineSumSec.toFixed(3)}s (Δ${(durationSeconds - timelineSumSec).toFixed(3)}s)`
      )
    }

    // ── Read final MP3 ──
    const mp3Buffer = await readFile(mergedPath)
    if (mp3Buffer.length < 1000) {
      throw new Error('The generated audio file appears to be empty.')
    }

    job.result = {
      audioBase64: mp3Buffer.toString('base64'),
      mimeType: 'audio/mpeg',
      durationSeconds: Math.round(durationSeconds * 10) / 10,
      sizeBytes: mp3Buffer.length,
      chunkCount: chunks.length,
      voice,
      speed,
      chunks: chunkMetadata
    }
    job.status = 'done'
    job.doneAt = Date.now()
    job.currentLabel = undefined
    console.log(
      `[voiceover] Job ${job.id} done: ${chunks.length} chunk(s), voice=${voice}, rate=${rateString}, duration=${durationSeconds.toFixed(1)}s, size=${mp3Buffer.length}B`
    )
  } catch (error) {
    job.status = 'error'
    job.doneAt = Date.now()
    const raw = error instanceof Error && error.message ? error.message : String(error)
    job.error = `${friendlyErrorMessage(raw)} (Details: ${raw.slice(0, 200)})`
    console.error(`[voiceover] Job ${job.id} failed:`, raw)
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

// ─── API Handlers ─────────────────────────────────────────────────────────────

/**
 * POST /api/voiceover — starts an async voiceover job and returns the jobId
 * immediately. Long scripts never hold the HTTP connection open, so gateway
 * timeouts are impossible (the previous synchronous version returned 502 for
 * any script long enough to push TTS+ffmpeg past ~60s).
 */
export async function POST(req: NextRequest) {
  // Per-account: internal orchestrator header or signed-in session.
  const ownerUserId = await resolveCallerUserId(req)
  if (!ownerUserId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredJobs()

  try {
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid request: request body must be valid JSON.' },
        { status: 400 }
      )
    }

    const { text, voice, speed } = (body ?? {}) as {
      text?: string
      voice?: string
      speed?: number
    }

    // ── Validation ──
    if (typeof text !== 'string' || !text.trim()) {
      return NextResponse.json(
        { success: false, error: 'Script text is required. Rewrite a script first, then generate the voiceover.' },
        { status: 400 }
      )
    }
    if (text.trim().length < MIN_CHARS) {
      return NextResponse.json(
        { success: false, error: `Script text is too short for a voiceover (minimum ${MIN_CHARS} characters).` },
        { status: 400 }
      )
    }
    if (text.length > MAX_CHARS) {
      return NextResponse.json(
        { success: false, error: `Script text is too long (${text.length} characters). Maximum allowed is ${MAX_CHARS.toLocaleString()} characters.` },
        { status: 400 }
      )
    }

    const selectedVoice: Voice =
      typeof voice === 'string' && (ALLOWED_VOICES as readonly string[]).includes(voice)
        ? (voice as Voice)
        : 'en-US-ChristopherNeural'

    let selectedSpeed = 1.0
    if (typeof speed === 'number') {
      if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) {
        return NextResponse.json(
          { success: false, error: 'Speed must be a number between 0.5 and 2.0.' },
          { status: 400 }
        )
      }
      selectedSpeed = speed
    }
    // Map linear speed multiplier to an explicit SSML percentage string ("+15%" = 1.15×).
    // NOTE: this library expects a percentage string or a multiplier number — passing a raw
    // percentage number (e.g. 15) would be treated as a 15× multiplier and break pacing.
    const ratePercent = Math.round((selectedSpeed - 1) * 100)
    const rateString = `${ratePercent >= 0 ? '+' : ''}${ratePercent}%`

    // Pre-compute chunk count so the client can show a real progress bar from
    // the very first poll (otherwise totalChunks stays 0 for ~1s until the
    // background worker actually splits the text).
    const chunks = splitTextIntoChunks(text)
    if (chunks.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Could not extract any speakable text from the script.' },
        { status: 400 }
      )
    }

    const job: VoiceoverJob = {
      id: randomUUID(),
      status: 'processing',
      createdAt: Date.now(),
      totalChunks: chunks.length,
      completedChunks: 0,
      currentLabel: 'Starting synthesis'
    }
    jobs.set(job.id, job)

    // Fire-and-forget background processing (never blocks the response)
    void processVoiceoverJob(job, text, selectedVoice, rateString, selectedSpeed)

    console.log(
      `[voiceover] Job ${job.id} started: ${chunks.length} chunks, voice=${selectedVoice}, rate=${rateString}, ${text.length} chars`
    )

    return NextResponse.json({
      success: true,
      data: { jobId: job.id, total: chunks.length }
    })
  } catch (error) {
    console.error('[voiceover] Unexpected error:', error)
    const rawMessage = error instanceof Error && error.message ? error.message : String(error)
    return NextResponse.json(
      {
        success: false,
        error: `Voiceover generation failed to start. Please try again. (Details: ${rawMessage.slice(0, 180)})`
      },
      { status: 502 }
    )
  }
}

/**
 * GET /api/voiceover?jobId=... — poll endpoint for job progress / result.
 */
export async function GET(req: NextRequest) {
  // Per-account: poll state only for the owner (internal header or session).
  const ownerUserId = await resolveCallerUserId(req)
  if (!ownerUserId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredJobs()

  const jobId = req.nextUrl.searchParams.get('jobId')
  if (!jobId) {
    return NextResponse.json(
      { success: false, error: 'Missing jobId query parameter.' },
      { status: 400 }
    )
  }

  const job = jobs.get(jobId)
  if (!job) {
    return NextResponse.json(
      {
        success: false,
        error:
          'Voiceover job not found. It may have expired (processing jobs are kept for 1 hour, results for 10 minutes) — please start again.'
      },
      { status: 404 }
    )
  }

  if (job.status === 'processing') {
    return NextResponse.json({
      success: true,
      data: {
        status: 'processing',
        completedChunks: job.completedChunks,
        totalChunks: job.totalChunks,
        currentLabel: job.currentLabel ?? null
      }
    })
  }

  if (job.status === 'error') {
    // FIX 6 (task fix-2a): NON-CONSUMING — the job used to be deleted on the
    // first read, so one failed poll (JSON hiccup) lost the failure reason
    // forever. The error stays readable for the 10-minute grace period; the
    // request-driven TTL sweeper (cleanupExpiredJobs) reclaims it after.
    return NextResponse.json({
      success: false,
      error: job.error ?? 'Voiceover generation failed. Please try again.'
    })
  }

  // done — FIX 6 (task fix-2a): return the result WITHOUT consuming it. The
  // job stays in the Map for the 10-minute grace period so a dropped poll can
  // re-read a multi-minute synthesis result; cleanupExpiredJobs reclaims it.
  //
  // MEM FIX (OOM 2026-09-08): a done job's payload can be tens of MB (a
  // 413-chunk result is ~35MB of base64). NextResponse.json re-stringified it
  // on EVERY poll for the whole grace window — pure heap churn. Build the
  // wire JSON exactly once, serve the cached string raw (allocation-free),
  // and drop the structured result right after (the data lives on in
  // doneJson — don't hold the same 35MB twice).
  if (!job.doneJson) {
    const result = job.result!
    job.doneJson = JSON.stringify({ success: true, data: { status: 'done', ...result } })
    job.result = undefined
  }
  return new Response(job.doneJson, {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}
