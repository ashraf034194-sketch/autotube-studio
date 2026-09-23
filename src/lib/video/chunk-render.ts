// ── LAYER B — CHUNK-PARALLEL RENDERER (Rio v4, user rules 11-12) ──────────────
//
// "Scene Plan ─┬─ Asset A processing ─…─→ Timeline Assembly → Single Final Render"
//  Never "image → separate mp4 per asset". The v4 engine renders the EDIT PLAN
//  in CHUNKS of ≤ ~26 branches:
//
//    chunk 0 ┐
//    chunk 1 │  BOUNDED parallel workers (min(2, cores)) — each chunk is ONE
//    chunk 2 ┘  ffmpeg with a small zoompan graph (memory-flat, unlike a single
//               360-branch graph that OOMs or degrades to a static slideshow)
//    + audio premix runs CONCURRENTLY (rule 20 — audio never blocks video)
//
//    → concat demuxer + STREAM COPY (both streams) — the "single final render"
//      assembly costs seconds even at 30-minute scale.
//
//  Every chunk boundary is CONCAT-SAFE by construction (the edit plan only
//  uses fade-pair transitions inside shots — no xfade overlaps at boundaries).
//
//  Stall protection (rule 18): every ffmpeg gets an overall timeout + a no-
//  output stall watchdog; a failed MOTION chunk falls back to a STATIC chunk
//  (concat-demuxer images) so ONE bad asset can never block the video.

import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'

import type { EditPlan, EditPlanChunk, EditPlanShot } from './edit-plan'
import type { SfxWindow } from './scene-director'
import { motionZoompanExpr, type MotionPreset } from './motion-presets'
import {
  encoderVideoArgs,
  vaapiDeviceArgs,
  vaapiUploadFilters,
  type EncoderProfile
} from './hw-encode'

// ── Guarded ffmpeg runner (rule 18) ──────────────────────────────────────────

export interface GuardOptions {
  /** overall budget — hard kill past this. */
  timeoutMs: number
  /** no-stderr-activity watchdog — hard kill when stalled this long. */
  stallMs?: number
  onProgress?: (secondsEncoded: number) => void
}

export interface GuardResult {
  tail: string[]
}

/** Run ffmpeg with timeout + stall watchdog. Rejects on non-zero exit. */
export function runGuardedFFmpeg(args: string[], opts: GuardOptions): Promise<GuardResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const startedAt = Date.now()
    const stallMs = opts.stallMs ?? 90_000
    const tailLines: string[] = []
    let stderrBuffer = ''
    let lastActivity = Date.now()
    let settled = false

    const finish = (err: Error | null, result?: GuardResult): void => {
      if (settled) return
      settled = true
      clearInterval(timer)
      if (err) {
        const e = err as Error & { tail?: string[] }
        e.tail = tailLines
        reject(e)
      } else {
        resolve(result ?? { tail: tailLines })
      }
    }

    const timer = setInterval(() => {
      if (settled) return
      const idle = Date.now() - lastActivity
      const total = Date.now() - startedAt
      if (idle > stallMs || total > opts.timeoutMs) {
        const why =
          total > opts.timeoutMs
            ? `timeout after ${(total / 1000).toFixed(0)}s`
            : `stalled ${(idle / 1000).toFixed(0)}s with no output`
        try {
          proc.kill('SIGKILL')
        } catch {
          /* already gone */
        }
        finish(new Error(`FFmpeg ${why} — killed (stall guard).`))
      }
    }, 5_000)

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString()
      lastActivity = Date.now()
      let nl: number
      while ((nl = stderrBuffer.indexOf('\n')) >= 0) {
        const line = stderrBuffer.slice(0, nl).trim()
        stderrBuffer = stderrBuffer.slice(nl + 1)
        if (!line) continue
        tailLines.push(line)
        if (tailLines.length > 40) tailLines.shift()
        const t = parseTimeLine(line)
        if (t !== null) opts.onProgress?.(t)
      }
    })
    proc.stdout?.on('data', () => {
      lastActivity = Date.now()
    })
    proc.on('error', (err) => finish(new Error(`Failed to launch FFmpeg: ${err.message}`)))
    proc.on('close', (code, signal) => {
      if (code === 0) {
        finish(null, { tail: tailLines })
      } else {
        const reason =
          code === null
            ? `killed by signal ${signal ?? '?'} — likely OOM`
            : `exited with code ${code}`
        finish(
          new Error(
            `FFmpeg ${reason}.${tailLines.length ? ` Last: ${tailLines[tailLines.length - 1]}` : ''}`
          )
        )
      }
    })
  })
}

function parseTimeLine(line: string): number | null {
  const m = line.match(/time=\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/)
  if (!m) return null
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

/** ffmpeg filter path escaping (':' and '\' are special in filter args). */
export function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/:/g, '\\:')
}

// ── ASS splitting (per-chunk caption tracks with shifted times) ─────────────

/** Parse `H:MM:SS.CC` → seconds. */
function assToSec(ts: string): number {
  const m = ts.trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{2})$/)
  if (!m) return NaN
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(`0.${m[4]}`)
}

/** Format seconds → `H:MM:SS.CC`. */
function secToAss(t: number): string {
  const clamped = Math.max(0, t)
  const h = Math.floor(clamped / 3600)
  const m = Math.floor((clamped % 3600) / 60)
  const s = Math.floor(clamped % 60)
  const cs = Math.round((clamped - Math.floor(clamped)) * 100)
  const csSafe = cs === 100 ? 99 : cs
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(csSafe).padStart(2, '0')}`
}

/** Extract the chunk's caption track from the global ASS: keep events that
 *  intersect [startSec, endSec), shift them to chunk-local time, clamp to
 *  chunkDur. Styles/headers pass through untouched. */
export function splitAssForChunk(
  globalAss: string,
  startSec: number,
  endSec: number
): string {
  const lines = globalAss.split(/\r?\n/)
  const out: string[] = []
  const chunkDur = endSec - startSec
  for (const line of lines) {
    if (!line.startsWith('Dialogue:')) {
      out.push(line)
      continue
    }
    // Format: Dialogue: layer, start, end, style, ...
    const parts = line.slice('Dialogue:'.length).split(',')
    if (parts.length < 4) {
      out.push(line)
      continue
    }
    const evStart = assToSec(parts[1])
    const evEnd = assToSec(parts[2])
    if (!Number.isFinite(evStart) || !Number.isFinite(evEnd)) {
      out.push(line)
      continue
    }
    if (evEnd <= startSec + 0.01 || evStart >= endSec - 0.01) continue // outside
    const localStart = Math.max(0, evStart - startSec)
    const localEnd = Math.min(chunkDur, evEnd - startSec)
    if (localEnd - localStart < 0.05) continue
    parts[1] = secToAss(localStart)
    parts[2] = secToAss(localEnd)
    out.push(`Dialogue:${parts.join(',')}`)
  }
  return out.join('\n')
}

// ── Chunk ffmpeg builders ────────────────────────────────────────────────────

export interface ChunkRenderCtx {
  /** absolute video clock coverage of the plan. */
  totalDuration: number
  fps: number
  w: number
  h: number
  /** norm image path resolver: imageIndex → file. */
  imagePath: (imageIndex: number) => string
  /** card path resolver: kind 'title'|'outro'. */
  cardPath: (which: 'title' | 'outro') => string
  /** broll clip path resolver: clipIndex → file. */
  clipPath: (clipIndex: number) => string
  /** global ASS content (null = no captions). */
  assContent: string | null
  encoder: EncoderProfile
  preset: string
  crf: string
  threads: number
  /** job dir for chunk outputs. */
  chunkDir: string
}

/** Branch filter chain for one shot (zoompan motion / clip / card). */
function chunkBranchFilter(
  shot: EditPlanShot,
  ctx: ChunkRenderCtx,
  inputIndex: number,
  frames: number,
  outLabel: string
): string {
  const inLabel = `${inputIndex}:v`
  const common = `:d=${frames}:fps=${ctx.fps}:s=${ctx.w}x${ctx.h}`

  if (shot.kind === 'clip') {
    return (
      `[${inLabel}]scale=${ctx.w}:${ctx.h}:force_original_aspect_ratio=increase,` +
      `crop=${ctx.w}:${ctx.h},setsar=1,fps=${ctx.fps},trim=end_frame=${Math.max(2, frames)},format=yuv420p${outLabel}`
    )
  }
  if (shot.kind === 'card' || shot.motion === 'CARD_HOLD') {
    // Card backgrounds are normalized at the SUPER-SAMPLED geometry — zoompan's
    // s=WxH output crops DOWN to the output size (no pre-scale needed).
    return (
      `[${inLabel}]setsar=1,` +
      `zoompan=z='1':x='0':y='0'${common},format=yuv420p${outLabel}`
    )
  }

  // Image branch — the v4 motion preset steers zoompan toward the focal
  // point. The input is the SUPER-SAMPLED normalized JPEG (1.25× output), so
  // zoompan ALWAYS crops DOWN: crisp at every zoom level. NO scale filter
  // before zoompan (it would destroy the supersample headroom).
  const focal = shot.focal ?? { ax: 0.5, ay: 0.38, hasFace: false }
  const zMax = 1.13
  const expr = motionZoompanExpr({
    preset: shot.motion as MotionPreset,
    focal,
    frames,
    fps: ctx.fps,
    w: ctx.w,
    h: ctx.h,
    zMax
  })
  let chain = `[${inLabel}]setsar=1,zoompan=${expr}`
  const branchSec = frames / ctx.fps
  if (shot.fadeIn > 0) chain += `,fade=t=in:st=0:d=${shot.fadeIn}`
  if (shot.fadeOut > 0) {
    chain += `,fade=t=out:st=${Math.max(0, branchSec - shot.fadeOut).toFixed(3)}:d=${shot.fadeOut}`
  }
  chain += `,format=yuv420p${outLabel}`
  return chain
}

/** Build ONE chunk's ffmpeg args (MOTION form). */
export function buildChunkArgs(
  chunk: EditPlanChunk,
  shots: EditPlanShot[],
  ctx: ChunkRenderCtx,
  outPath: string
): { args: string[]; chunkDurSec: number; assPath: string | null } {
  const chunkShots = shots.slice(chunk.startShot, chunk.endShot + 1)

  // Frame-exact telescoping on the ABSOLUTE clock (same math as the proven
  // buildMotionTimelineArgs): frames_k = round(end_k·fps) − round(start_k·fps),
  // last branch absorbs to round(chunkEnd·fps) − round(chunkStart·fps).
  const startF = Math.round(chunk.startSec * ctx.fps)
  const endF = Math.round(chunk.endSec * ctx.fps)
  const chunkFrames = Math.max(2, endF - startF)
  const frames: number[] = chunkShots.map((s, i) => {
    const sF = Math.round(s.startSec * ctx.fps)
    const eF = i === chunkShots.length - 1 ? endF : Math.round(s.endSec * ctx.fps)
    return Math.max(2, eF - sF)
  })
  const chunkDurSec = chunkFrames / ctx.fps

  // Inputs in shot order.
  const inputArgs: string[] = []
  chunkShots.forEach((s) => {
    if (s.kind === 'clip') {
      inputArgs.push('-t', s.durationSec.toFixed(3), '-i', ctx.clipPath(s.assetIndex))
    } else if (s.kind === 'card') {
      inputArgs.push('-i', ctx.cardPath(s.assetIndex === 0 ? 'title' : 'outro'))
    } else {
      inputArgs.push('-i', ctx.imagePath(s.assetIndex))
    }
  })

  // Branch chains + concat.
  const chains: string[] = []
  chunkShots.forEach((s, i) => {
    chains.push(chunkBranchFilter(s, ctx, i, frames[i], `[b${i}]`))
  })
  const concatIn = chunkShots.map((_, i) => `[b${i}]`).join('')
  chains.push(`${concatIn}concat=n=${chunkShots.length}:v=1:a=0[vcat]`)

  // Chunk-local ASS (shifted times) + chunk-boundary fades.
  let assPath: string | null = null
  let post = 'format=yuv420p'
  if (ctx.assContent) {
    const local = splitAssForChunk(ctx.assContent, chunk.startSec, chunk.endSec)
    if (/^Dialogue:/m.test(local)) {
      assPath = path.join(ctx.chunkDir, `chunk-${String(chunk.index).padStart(3, '0')}.ass`)
      fs.writeFileSync(assPath, local, 'utf-8')
      post += `,ass=${escapeFilterPath(assPath)}`
    }
  }
  if (chunk.index === 0) post += ',fade=t=in:st=0:d=0.5'
  post += `,fade=t=out:st=${Math.max(0, chunkDurSec - 0.6).toFixed(3)}:d=0.6`

  const hwUpload = vaapiUploadFilters(ctx.encoder)
  if (hwUpload) post += `,${hwUpload}`

  const filterComplex = [...chains, `[vcat]${post}[vout]`].join(';')

  const args = [
    '-y', '-hide_banner',
    ...vaapiDeviceArgs(ctx.encoder),
    ...inputArgs,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    ...encoderVideoArgs(ctx.encoder, { preset: ctx.preset, crf: ctx.crf }),
    '-threads', String(ctx.threads),
    '-r', String(ctx.fps),
    '-t', chunkDurSec.toFixed(3),
    '-an',
    '-movflags', '+faststart',
    outPath
  ]
  return { args, chunkDurSec, assPath }
}

/** STATIC fallback for one chunk (concat-demuxer images — no zoompan).
 *  Used when the motion chunk fails its budget (rule 18: continue, never die). */
export function buildStaticChunkArgs(
  chunk: EditPlanChunk,
  shots: EditPlanShot[],
  ctx: ChunkRenderCtx,
  outPath: string
): { args: string[]; chunkDurSec: number } {
  const chunkShots = shots.slice(chunk.startShot, chunk.endShot + 1)
  const startF = Math.round(chunk.startSec * ctx.fps)
  const endF = Math.round(chunk.endSec * ctx.fps)
  const chunkFrames = Math.max(2, endF - startF)
  const chunkDurSec = chunkFrames / ctx.fps

  const listPath = path.join(ctx.chunkDir, `static-${String(chunk.index).padStart(3, '0')}.txt`)
  const entries: string[] = []
  for (const s of chunkShots) {
    const p =
      s.kind === 'clip'
        ? ctx.clipPath(s.assetIndex)
        : s.kind === 'card'
          ? ctx.cardPath(s.assetIndex === 0 ? 'title' : 'outro')
          : ctx.imagePath(s.assetIndex)
    entries.push(`file '${p.replace(/'/g, "'\\''")}'`)
    entries.push(`duration ${s.durationSec.toFixed(3)}`)
  }
  // Last file repeated (concat demuxer requirement).
  const last = chunkShots[chunkShots.length - 1]
  const lastP =
    last.kind === 'clip'
      ? ctx.clipPath(last.assetIndex)
      : last.kind === 'card'
        ? ctx.cardPath(last.assetIndex === 0 ? 'title' : 'outro')
        : ctx.imagePath(last.assetIndex)
  entries.push(`file '${lastP.replace(/'/g, "'\\''")}'`)
  fs.writeFileSync(listPath, entries.join('\n') + '\n', 'utf-8')

  let vchain = `format=yuv420p,fps=${ctx.fps},scale=${ctx.w}:${ctx.h},setsar=1`
  if (chunk.index === 0) vchain += ',fade=t=in:st=0:d=0.5'
  vchain += `,fade=t=out:st=${Math.max(0, chunkDurSec - 0.6).toFixed(3)}:d=0.6`
  if (ctx.assContent) {
    const local = splitAssForChunk(ctx.assContent, chunk.startSec, chunk.endSec)
    if (/^Dialogue:/m.test(local)) {
      const assPath = path.join(ctx.chunkDir, `static-${String(chunk.index).padStart(3, '0')}.ass`)
      fs.writeFileSync(assPath, local, 'utf-8')
      vchain += `,ass=${escapeFilterPath(assPath)}`
    }
  }

  const args = [
    '-y', '-hide_banner',
    '-f', 'concat', '-safe', '0',
    '-i', listPath,
    '-vf', vchain,
    ...encoderVideoArgs(ctx.encoder, { preset: 'ultrafast', crf: ctx.crf }),
    '-threads', String(ctx.threads),
    '-r', String(ctx.fps),
    '-t', chunkDurSec.toFixed(3),
    '-an',
    '-movflags', '+faststart',
    outPath
  ]
  return { args, chunkDurSec }
}

// ── Memory-aware worker pool ─────────────────────────────────────────────────

/** Linux MemAvailable in MB (null when unreadable). */
export function availableMemoryMb(): number | null {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf-8')
    const m = txt.match(/MemAvailable:\s+(\d+) kB/)
    if (!m) return null
    return Math.round(Number(m[1]) / 1024)
  } catch {
    return null
  }
}

/** Wait until enough memory is free (bounded) — returns false on timeout. */
async function waitForMemory(minMb: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  for (;;) {
    const avail = availableMemoryMb()
    if (avail == null || avail >= minMb) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 4000))
  }
}

export interface ChunkProgressEvent {
  /** fraction of ALL chunk video encoded [0..1]. */
  frac: number
  /** completed absolute seconds across all chunks. */
  secondsDone: number
  totalSeconds: number
}

export interface RenderChunksResult {
  chunkPaths: string[]
  /** per-chunk mode actually used. */
  modes: ('motion' | 'static')[]
  workers: number
}

/**
 * Render all plan chunks in a bounded parallel pool with per-chunk budgets and
 * static fallback (rules 11/18/19). `onProgress` fires with the aggregate
 * fraction of chunk video encoded.
 */
export async function renderEditPlanChunks(
  plan: EditPlan,
  ctx: ChunkRenderCtx,
  opts: {
    workerCount: number
    onProgress?: (e: ChunkProgressEvent) => void
    onChunkDone?: (chunkIndex: number, mode: 'motion' | 'static', ms: number) => void
  }
): Promise<RenderChunksResult> {
  const totalSeconds = plan.totalDuration
  const completed = new Array<number>(plan.chunks.length).fill(0)
  const modes: ('motion' | 'static')[] = new Array(plan.chunks.length).fill('motion')
  const chunkPaths: string[] = new Array(plan.chunks.length).fill('')
  let next = 0

  const fracNow = (): number => {
    const done = completed.reduce((a, b) => a + b, 0)
    return totalSeconds > 0 ? Math.min(1, done / totalSeconds) : 1
  }

  const renderOne = async (chunk: EditPlanChunk): Promise<void> => {
    // Memory gate (rule 19): bounded parallelism that adapts to the box.
    await waitForMemory(650, 240_000)
    const outPath = path.join(ctx.chunkDir, `chunk-${String(chunk.index).padStart(3, '0')}.mp4`)
    const chunkDur = Math.max(1, chunk.endSec - chunk.startSec)
    const budgetMs = Math.max(120_000, chunkDur * 1000 * 4 + 90_000)
    const t0 = Date.now()

    const report = (seconds: number): void => {
      completed[chunk.index] = Math.min(chunkDur, seconds)
      opts.onProgress?.({
        frac: fracNow(),
        secondsDone: completed.reduce((a, b) => a + b, 0),
        totalSeconds
      })
    }

    try {
      const { args } = buildChunkArgs(chunk, plan.shots, ctx, outPath)
      await runGuardedFFmpeg(args, { timeoutMs: budgetMs, stallMs: 90_000, onProgress: report })
      modes[chunk.index] = 'motion'
    } catch (motionErr) {
      const msg = motionErr instanceof Error ? motionErr.message : String(motionErr)
      console.warn(
        `[chunk-render] chunk ${chunk.index} MOTION failed (${msg}) — falling back to STATIC for this chunk`
      )
      // Fallback: static concat-demuxer chunk (still valid video, no motion).
      const { args } = buildStaticChunkArgs(chunk, plan.shots, ctx, outPath)
      await runGuardedFFmpeg(args, {
        timeoutMs: Math.max(90_000, budgetMs / 2),
        stallMs: 90_000,
        onProgress: report
      })
      modes[chunk.index] = 'static'
    }
    completed[chunk.index] = chunkDur
    chunkPaths[chunk.index] = outPath
    opts.onProgress?.({
      frac: fracNow(),
      secondsDone: completed.reduce((a, b) => a + b, 0),
      totalSeconds
    })
    opts.onChunkDone?.(chunk.index, modes[chunk.index], Date.now() - t0)
  }

  const workers = Math.max(1, Math.min(opts.workerCount, plan.chunks.length))
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const i = next++
      if (i >= plan.chunks.length) return
      await renderOne(plan.chunks[i])
    }
  }
  await Promise.all(Array.from({ length: workers }, () => runWorker()))
  return { chunkPaths, modes, workers }
}

// ── Final assembly (stream copy — the "single final render") ────────────────

/** Concat all chunk files (stream copy) → silent video. */
export async function concatChunkFiles(
  chunkPaths: string[],
  outPath: string,
  expectedDurationSec: number
): Promise<void> {
  const listPath = `${outPath}.list.txt`
  const entries = chunkPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
  fs.writeFileSync(listPath, entries.join('\n') + '\n', 'utf-8')
  try {
    await runGuardedFFmpeg(
      [
        '-y', '-hide_banner',
        '-f', 'concat', '-safe', '0',
        '-i', listPath,
        '-c', 'copy',
        '-movflags', '+faststart',
        outPath
      ],
      { timeoutMs: 120_000 + expectedDurationSec * 200, stallMs: 60_000 }
    )
  } finally {
    try {
      fs.unlinkSync(listPath)
    } catch {
      /* best effort */
    }
  }
}

// ── Audio premix (rule 20 — runs CONCURRENTLY with the chunk renders) ─────────

/** Build the audio-only mix command (voiceover + ducked music + SFX + limiter)
 *  — the exact narration-dominant graph from the proven Stage C, WITHOUT the
 *  video leg: produces mixed.m4a while chunks encode. */
export function buildAudioPremixArgs(o: {
  audioPath: string
  outPath: string
  totalDuration: number
  musicPath?: string | null
  audioDelay: number
  outroDuration: number
  /** measured music bed gain in dB (computeMusicDucking upstream). */
  bedGainDb?: number | null
  sfx?: SfxWindow[]
}): string[] {
  const sfxList = (o.sfx ?? [])
    .filter((w) => w.kind !== 'none' && w.endSec - w.startSec >= 2)
    .slice(0, 2)
  const args = ['-y', '-hide_banner', '-i', o.audioPath]
  const delayMs = Math.round(o.audioDelay * 1000)
  const fadeOutDuration = o.outroDuration > 0 ? 1.5 : 1
  const fadeOutStart = Math.max(0, o.totalDuration - fadeOutDuration).toFixed(3)

  const voiceChain = (splitLabels: string): string[] => {
    const parts: string[] = []
    if (o.audioDelay > 0) parts.push(`adelay=${delayMs}|${delayMs}`)
    parts.push(`apad=whole_dur=${o.totalDuration.toFixed(3)}`)
    parts.push(`asplit=${splitLabels}`)
    return parts
  }

  if (o.musicPath) {
    args.push('-stream_loop', '-1', '-i', o.musicPath)
    for (const w of sfxList) {
      args.push('-f', 'lavfi', '-i', sfxLavfiInput(w.kind, o.totalDuration))
    }
    const bedGain =
      typeof o.bedGainDb === 'number' && Number.isFinite(o.bedGainDb)
        ? Math.max(-40, Math.min(0, o.bedGainDb))
        : -12
    const filters: string[] = []
    filters.push(`[0:a]${voiceChain('3[v1][v2][v3]').join(',')}`)
    filters.push(`[1:a]volume=${bedGain}dB[bgm]`)
    filters.push(
      `[bgm][v1]sidechaincompress=threshold=0.05:ratio=6:attack=0.02:release=0.4:makeup=1,afade=t=out:st=${fadeOutStart}:d=${fadeOutDuration}[duck]`
    )
    let mixInputs = '[v2][duck]'
    let mixCount = 2
    if (sfxList.length > 0) {
      let fxBuffers: string[] = []
      sfxList.forEach((w, wi) => {
        const inIdx = 2 + wi
        const winLen = Math.max(2, w.endSec - w.startSec)
        const fadeD = Math.min(1.5, winLen / 4)
        filters.push(
          `[${inIdx}:a]${sfxShaping(w.kind)},volume=${SFX_BASE_GAIN_DB}dB,` +
            `atrim=start=${Math.max(0, w.startSec).toFixed(3)}:end=${Math.min(o.totalDuration, w.endSec).toFixed(3)},` +
            `asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fadeD.toFixed(2)},afade=t=out:st=${Math.max(0, winLen - fadeD).toFixed(2)}:d=${fadeD.toFixed(2)}[fx${wi}]`
        )
        fxBuffers.push(`[fx${wi}]`)
      })
      if (fxBuffers.length === 2) {
        filters.push(
          `${fxBuffers[0]}${fxBuffers[1]}amix=inputs=2:duration=shortest:dropout_transition=0:weights=1 1:normalize=0[fxmix]`
        )
        fxBuffers = ['[fxmix]']
      }
      filters.push(`${fxBuffers[0]}[v3]sidechaincompress=threshold=0.03:ratio=8:attack=0.01:release=0.3:makeup=1[sfxduck]`)
      mixInputs = '[v2][duck][sfxduck]'
      mixCount = 3
    }
    filters.push(
      `${mixInputs}amix=inputs=${mixCount}:duration=first:weights=${Array(mixCount).fill(1).join(' ')}:normalize=0,` +
        `alimiter=level_in=1:level_out=1:limit=0.891:attack=5:release=50:level=disabled[aout]`
    )
    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[aout]',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-t', o.totalDuration.toFixed(3),
      o.outPath
    )
    return args
  }

  // No music — voiceover (+ ambience) only.
  for (const w of sfxList) {
    args.push('-f', 'lavfi', '-i', sfxLavfiInput(w.kind, o.totalDuration))
  }
  if (sfxList.length > 0) {
    const filters: string[] = [`[0:a]${voiceChain('2[v1][v2]').join(',')}`]
    const fxBuffers: string[] = []
    sfxList.forEach((w, wi) => {
      const inIdx = 1 + wi
      const winLen = Math.max(2, w.endSec - w.startSec)
      const fadeD = Math.min(1.5, winLen / 4)
      filters.push(
        `[${inIdx}:a]${sfxShaping(w.kind)},volume=${SFX_BASE_GAIN_DB}dB,` +
          `atrim=start=${Math.max(0, w.startSec).toFixed(3)}:end=${Math.min(o.totalDuration, w.endSec).toFixed(3)},` +
          `asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fadeD.toFixed(2)},afade=t=out:st=${Math.max(0, winLen - fadeD).toFixed(2)}:d=${fadeD.toFixed(2)}[fx${wi}]`
      )
      fxBuffers.push(`[fx${wi}]`)
    })
    let fxBuf: string
    if (fxBuffers.length === 2) {
      filters.push(
        `${fxBuffers[0]}${fxBuffers[1]}amix=inputs=2:duration=shortest:dropout_transition=0:weights=1 1:normalize=0[fxmix]`
      )
      fxBuf = '[fxmix]'
    } else {
      fxBuf = fxBuffers[0]
    }
    filters.push(`${fxBuf}[v1]sidechaincompress=threshold=0.03:ratio=8:attack=0.01:release=0.3:makeup=1[sfxduck]`)
    filters.push(
      `[v2][sfxduck]amix=inputs=2:duration=first:weights=1 1:normalize=0,alimiter=level_in=1:level_out=1:limit=0.891:attack=5:release=50:level=disabled[aout]`
    )
    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[aout]',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-t', o.totalDuration.toFixed(3),
      o.outPath
    )
    return args
  }

  // Plain voiceover with delay/pad only.
  const parts: string[] = []
  if (o.audioDelay > 0) parts.push(`adelay=${delayMs}|${delayMs}`)
  if (o.outroDuration > 0) parts.push(`apad=whole_dur=${o.totalDuration.toFixed(3)}`)
  if (parts.length > 0) {
    args.push(
      '-filter_complex', `[0:a]${parts.join(',')}[aout]`,
      '-map', '[aout]',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-t', o.totalDuration.toFixed(3),
      o.outPath
    )
  } else {
    args.push(
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-t', o.totalDuration.toFixed(3),
      o.outPath
    )
  }
  return args
}

function sfxLavfiInput(kind: SfxWindow['kind'], durationSec: number): string {
  const d = Math.max(2, durationSec).toFixed(3)
  switch (kind) {
    case 'crowd':
      return `anoisesrc=color=brown:amplitude=0.5:d=${d}`
    case 'rain':
      return `anoisesrc=color=white:amplitude=0.25:d=${d}`
    case 'wind':
      return `anoisesrc=color=pink:amplitude=0.4:d=${d}`
    default:
      return `anoisesrc=color=pink:amplitude=0.3:d=${d}`
  }
}

function sfxShaping(kind: SfxWindow['kind']): string {
  switch (kind) {
    case 'crowd':
      return 'lowpass=f=500,tremolo=f=0.4:d=0.3'
    case 'rain':
      return 'highpass=f=800,lowpass=f=5000'
    case 'wind':
      return 'lowpass=f=400,tremolo=f=0.15:d=0.5'
    default:
      return 'lowpass=f=600'
  }
}

const SFX_BASE_GAIN_DB = -24

/** Run the audio premix with a stall guard. */
export async function premixAudioFile(o: {
  audioPath: string
  outPath: string
  totalDuration: number
  musicPath?: string | null
  audioDelay: number
  outroDuration: number
  bedGainDb?: number | null
  sfx?: SfxWindow[]
  onProgress?: (secondsEncoded: number) => void
}): Promise<void> {
  const args = buildAudioPremixArgs(o)
  await runGuardedFFmpeg(args, {
    timeoutMs: Math.max(180_000, o.totalDuration * 1000 * 2 + 120_000),
    stallMs: 90_000,
    onProgress: o.onProgress
  })
}

/** Final mux: silent chunk video + premixed audio → output (stream copy both). */
export async function muxPremixedAudio(
  silentVideoPath: string,
  premixedAudioPath: string,
  outPath: string,
  totalDuration: number
): Promise<void> {
  await runGuardedFFmpeg(
    [
      '-y', '-hide_banner',
      '-i', silentVideoPath,
      '-i', premixedAudioPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c', 'copy',
      '-t', totalDuration.toFixed(3),
      '-movflags', '+faststart',
      outPath
    ],
    { timeoutMs: 180_000 + totalDuration * 100, stallMs: 60_000 }
  )
}
