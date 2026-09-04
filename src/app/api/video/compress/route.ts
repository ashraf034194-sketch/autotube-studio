import { NextRequest, NextResponse } from 'next/server'
import { spawn } from 'child_process'
import fs from 'fs'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { userOwnsVideoJob } from '@/lib/autopilot/video-ownership'
import {
  getVideoJob,
  getVideoOutputPath,
  getVideoCompressedOutputPath
} from '@/lib/video-assembly'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ─── COMPRESSED DOWNLOAD (Task 20-b) ──────────────────────────────────────────
//
// The user wants a compressed-download option for the finished video. This
// route lazily produces `<jobDir>/output-compressed.mp4` (libx264 veryfast
// crf 28 + aac 96k stereo + faststart ≈ 40-60% smaller than the original) in
// the background, with ffmpeg `time=` progress parsed into percent (duration
// is known from the job record).
//
//   POST { jobId }  → starts (idempotently) the compression. Responds
//                     { ok: true, status } immediately.
//   GET  ?jobId=xxx → { status: 'idle'|'processing'|'done'|'error',
//                       progress: 0-100, originalSizeBytes?, outputSizeBytes?,
//                       error? }
//
// Same in-memory-store pattern as the video route's jobs map; cached on
// globalThis so dev HMR cannot fork the state across module instances.

interface CompressState {
  status: 'processing' | 'done' | 'error'
  /** 0-100 (capped at 99 while running; 100 on success). */
  progress: number
  originalSizeBytes?: number
  outputSizeBytes?: number
  error?: string
  startedAt: number
  finishedAt?: number
}

const g = globalThis as unknown as { __videoCompressStates?: Map<string, CompressState> }
const compressStates = (g.__videoCompressStates ??= new Map<string, CompressState>())

/** ffmpeg re-encode args — the exact contract profile (crf 28, aac 96k). */
function buildCompressArgs(input: string, output: string): string[] {
  return [
    '-y',
    '-hide_banner',
    '-i', input,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '28',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '96k',
    '-ac', '2',
    '-movflags', '+faststart',
    output
  ]
}

/**
 * Run the compression ffmpeg and update `state` as progress arrives. ffmpeg
 * writes its stats line to stderr separated by `\r` (and `\n` at the end) —
 * we split on BOTH so `time=` is parsed promptly.
 */
function runCompression(jobId: string, state: CompressState, durationSec: number): void {
  const input = getVideoOutputPath(jobId)
  const output = getVideoCompressedOutputPath(jobId)
  const args = buildCompressArgs(input, output)

  console.log(`[compress] Job ${jobId}: starting compression → ${output}`)
  const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] })

  let stderrBuffer = ''
  const TIME_RE = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/

  const handleStderr = (chunk: Buffer): void => {
    stderrBuffer += chunk.toString()
    // ffmpeg progress uses \r between stats updates; \n terminates a block.
    let sep: number
    while ((sep = stderrBuffer.search(/[\r\n]/)) >= 0) {
      const line = stderrBuffer.slice(0, sep).trim()
      stderrBuffer = stderrBuffer.slice(sep + 1)
      if (!line) continue
      const m = TIME_RE.exec(line)
      if (m && durationSec > 0) {
        const secs = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3])
        state.progress = Math.max(0, Math.min(99, Math.round((secs / durationSec) * 100)))
      }
    }
  }
  proc.stderr?.on('data', handleStderr)
  proc.stdout?.on('data', () => {
    /* drain stdout silently */
  })

  const finalize = (ok: boolean, err?: string): void => {
    if (ok && fs.existsSync(output)) {
      const stat = fs.statSync(output)
      if (stat.size > 10000) {
        state.status = 'done'
        state.progress = 100
        state.outputSizeBytes = stat.size
        state.finishedAt = Date.now()
        const ratio = state.originalSizeBytes ? (stat.size / state.originalSizeBytes) * 100 : 100
        console.log(
          `[compress] Job ${jobId}: done — ${state.outputSizeBytes}B vs ${state.originalSizeBytes}B original ` +
            `(${ratio.toFixed(1)}% of original size, ${((state.finishedAt - state.startedAt) / 1000).toFixed(1)}s)`
        )
        return
      }
      // Suspiciously small output — treat as an error, clean the partial file.
      try {
        fs.unlinkSync(output)
      } catch {
        /* ignore */
      }
      state.status = 'error'
      state.error = `Compression produced a suspiciously small file (${stat.size} bytes).`
      state.finishedAt = Date.now()
      console.error(`[compress] Job ${jobId}: ${state.error}`)
      return
    }
    // Failed — remove any partial output so a retry starts clean.
    try {
      if (fs.existsSync(output)) fs.unlinkSync(output)
    } catch {
      /* ignore */
    }
    state.status = 'error'
    state.error = err ?? 'FFmpeg compression failed.'
    state.finishedAt = Date.now()
    console.error(`[compress] Job ${jobId}: ${state.error}`)
  }

  proc.on('error', (err) => finalize(false, `Failed to launch FFmpeg: ${err.message}`))
  proc.on('close', (code, signal) => {
    if (code === 0) {
      finalize(true)
    } else {
      const reason =
        code === null
          ? `FFmpeg was killed by signal ${signal ?? '(unknown)'} — likely OOM.`
          : `FFmpeg exited with code ${code}.`
      finalize(false, reason)
    }
  })
}

// ─── POST: start (idempotently) the background compression ───────────────────

export async function POST(req: NextRequest) {
  // Per-account: compress only the signed-in user's own videos.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json({ ok: false, ...UNAUTHORIZED_JSON }, { status: 401 })

  let body: { jobId?: unknown }
  try {
    body = (await req.json()) as { jobId?: unknown }
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON body.' }, { status: 400 })
  }
  const jobId = typeof body.jobId === 'string' ? body.jobId : ''
  if (!jobId) {
    return NextResponse.json({ ok: false, error: '"jobId" is required.' }, { status: 400 })
  }

  // Ownership check (in-memory runs OR persisted rows — works after restarts
  // even when the video job's own 2h TTL store has expired).
  if (!(await userOwnsVideoJob(jobId, userId))) {
    return NextResponse.json(
      { ok: false, error: 'This video belongs to a different account.' },
      { status: 404 }
    )
  }

  const job = getVideoJob(jobId)
  if (!job) {
    return NextResponse.json(
      { ok: false, error: 'Video job not found (may have expired — TTL 2 hours).' },
      { status: 404 }
    )
  }
  if (job.status !== 'done') {
    return NextResponse.json(
      {
        ok: false,
        error: `Video job is not finished yet (status: "${job.status}"). Compress after the build completes.`
      },
      { status: 400 }
    )
  }

  const input = getVideoOutputPath(jobId)
  if (!fs.existsSync(input)) {
    return NextResponse.json(
      { ok: false, error: 'Original output.mp4 is missing on disk — cannot compress.' },
      { status: 404 }
    )
  }
  const originalSize = fs.statSync(input).size
  const output = getVideoCompressedOutputPath(jobId)

  const existing = compressStates.get(jobId)
  // Idempotent: already running or finished → report, never restart.
  if (existing && (existing.status === 'processing' || existing.status === 'done')) {
    return NextResponse.json({ ok: true, status: existing.status })
  }
  // HMR-safe recovery: no state in memory but the file already exists and is
  // healthy → mark done without re-encoding.
  if (!existing && fs.existsSync(output) && fs.statSync(output).size > 10000) {
    const state: CompressState = {
      status: 'done',
      progress: 100,
      originalSizeBytes: originalSize,
      outputSizeBytes: fs.statSync(output).size,
      startedAt: Date.now(),
      finishedAt: Date.now()
    }
    compressStates.set(jobId, state)
    return NextResponse.json({ ok: true, status: 'done' })
  }
  // Previous attempt errored → allow a clean retry (delete the partial file).
  if (existing?.status === 'error') {
    try {
      if (fs.existsSync(output)) fs.unlinkSync(output)
    } catch {
      /* ignore */
    }
    compressStates.delete(jobId)
  }

  const state: CompressState = {
    status: 'processing',
    progress: 0,
    originalSizeBytes: originalSize,
    startedAt: Date.now()
  }
  compressStates.set(jobId, state)
  // Duration is known from the job (measured output duration; fall back to
  // the audio duration for legacy jobs).
  const durationSec = Math.max(1, job.videoDuration ?? job.audioDuration)
  runCompression(jobId, state, durationSec)

  return NextResponse.json({ ok: true, status: 'processing' })
}

// ─── GET: poll compression status ────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  const jobId = req.nextUrl.searchParams.get('jobId')
  if (!jobId) {
    return NextResponse.json({ error: 'Missing jobId query param.' }, { status: 400 })
  }

  const state = compressStates.get(jobId)
  if (!state) {
    return NextResponse.json({ status: 'idle', progress: 0 })
  }
  return NextResponse.json({
    status: state.status,
    progress: state.progress,
    originalSizeBytes: state.originalSizeBytes,
    outputSizeBytes: state.outputSizeBytes,
    error: state.error
  })
}
