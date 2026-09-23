// ── HARDWARE-AWARE ENCODING (Rio v4, user rule 15) ───────────────────────────
//
// Detects the best available H.264 encoder ONCE per process:
//   1. AUTOTUBE_ENCODER env override (e.g. "h264_nvenc", "libx264")
//   2. NVENC   — NVIDIA (probe: 1-frame encode)
//   3. QSV     — Intel Quick Sync (probe)
//   4. VAAPI   — requires /dev/dri/renderD128 (probe)
//   5. VideoToolbox — macOS (probe)
//   6. AMF     — AMD (probe)
//   fallback  — libx264 (always present, CPU)
//
// Each hardware probe renders ONE 64×64 frame; a failure costs <1s. The result
// is cached on globalThis so hot reloads don't re-probe. Hardware presets use
// sensible YouTube quality (not max-quality — user rule 15: "Excellent YouTube
// quality without wasting huge amounts of processing time").
//
// Also owns the OUTPUT FPS decision: 24 fps by default (cinematic documentary
// standard AND 20% fewer frames than 30fps → 20% faster encodes). Override with
// AUTOTUBE_FPS.

import { execFile } from 'child_process'
import os from 'os'

export interface EncoderProfile {
  /** ffmpeg encoder name, e.g. 'libx264' or 'h264_vaapi'. */
  encoder: string
  /** true when this is a hardware encoder. */
  isHardware: boolean
  /** Extra global/codec args appended after `-c:v <encoder>` (e.g. VAAPI needs
   *  a filter to upload frames + a render device). */
  codecArgs: string[]
  /** Output pixel format. Hardware encoders pick their own; libx264 gets
   *  yuv420p explicitly. */
  pixFmt: string
  /** -tune value for libx264 ('stillimage'), null for hardware. */
  tune: string | null
  /** Human label for telemetry. */
  label: string
}

const gHw = globalThis as unknown as {
  __rioEncoderProfile?: EncoderProfile
  __rioEncoderProbed?: boolean
}

/** Output FPS — 24 by default (cinematic + 20% fewer frames than 30). */
export function outputFps(): number {
  const v = Number(process.env.AUTOTUBE_FPS)
  if (Number.isFinite(v) && v >= 12 && v <= 60) return Math.round(v)
  return 24
}

/** Probe one encoder with a 1-frame 64×64 encode. Resolves true when usable. */
function probeEncoder(encoder: string, extraArgs: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.04',
      '-frames:v', '1',
      '-c:v', encoder,
      ...extraArgs,
      '-f', 'null', '-'
    ]
    const child = execFile('ffmpeg', args, { timeout: 8000 }, (err) => {
      resolve(!err)
    })
    // Guard against execFile timeout bugs leaving the promise dangling.
    child.on('error', () => resolve(false))
  })
}

/** Build the libx264 CPU profile (preset/CRF by resolution + length). */
export function libx264Profile(
  fontScale: number,
  audioDurationSec: number
): { preset: string; crf: string } {
  if (fontScale > 1) return { preset: 'superfast', crf: '21' } // 4K
  if (audioDurationSec > 600) return { preset: 'superfast', crf: '21' } // >10 min
  return { preset: 'veryfast', crf: '22' }
}

const X264_TEMPLATES: Array<{ encoder: string; hw: boolean; label: string; probeArgs: string[]; codecArgs: string[]; pixFmt: string; tune: string | null }> = [
  {
    encoder: 'h264_nvenc',
    hw: true,
    label: 'NVENC (NVIDIA)',
    probeArgs: ['-preset', 'p4'],
    // p4 = balanced YouTube preset; explicit yuv420p output.
    codecArgs: ['-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0'],
    pixFmt: 'yuv420p',
    tune: null
  },
  {
    encoder: 'h264_qsv',
    hw: true,
    label: 'Quick Sync (Intel)',
    probeArgs: [],
    codecArgs: ['-global_quality', '23', '-look_ahead', '0'],
    pixFmt: 'yuv420p',
    tune: null
  },
  {
    encoder: 'h264_vaapi',
    hw: true,
    label: 'VAAPI (GPU)',
    probeArgs: ['-vaapi_device', '/dev/dri/renderD128', '-vf', 'format=nv12,hwupload'],
    // NOTE: VAAPI needs the upload chain INSIDE the per-command filter graph —
    // callers must prepend 'format=nv12|vaapi,hwupload' and pass
    // -vaapi_device. Exposed via vaapiUploadFilters() so builders can apply it.
    codecArgs: ['-qp', '24'],
    pixFmt: 'vaapi',
    tune: null
  },
  {
    encoder: 'h264_videotoolbox',
    hw: true,
    label: 'VideoToolbox (macOS)',
    probeArgs: [],
    codecArgs: ['-q:v', '55'],
    pixFmt: 'yuv420p',
    tune: null
  },
  {
    encoder: 'h264_amf',
    hw: true,
    label: 'AMF (AMD)',
    probeArgs: [],
    codecArgs: ['-quality', 'balanced', '-rc', 'vbr_peak'],
    pixFmt: 'yuv420p',
    tune: null
  }
]

/** The extra filter prefix a VAAPI command needs before its chain (or ''). */
export function vaapiUploadFilters(profile: EncoderProfile): string {
  return profile.encoder === 'h264_vaapi' ? 'format=nv12|vaapi,hwupload' : ''
}

/** The -vaapi_device flag pair when VAAPI is active (or []). */
export function vaapiDeviceArgs(profile: EncoderProfile): string[] {
  return profile.encoder === 'h264_vaapi' ? ['-vaapi_device', '/dev/dri/renderD128'] : []
}

/**
 * Detect the best encoder (cached). NEVER throws — always resolves to a
 * usable profile, worst case libx264.
 */
export async function detectEncoderProfile(): Promise<EncoderProfile> {
  if (gHw.__rioEncoderProfile) return gHw.__rioEncoderProfile

  // 1. Explicit override.
  const forced = process.env.AUTOTUBE_ENCODER
  if (forced && forced !== 'auto') {
    const isHw = forced !== 'libx264'
    const profile: EncoderProfile = {
      encoder: forced,
      isHardware: isHw,
      codecArgs: [],
      pixFmt: 'yuv420p',
      tune: isHw ? null : 'stillimage',
      label: `${forced} (env override)`
    }
    if (isHw) {
      const ok = await probeEncoder(forced, [])
      if (!ok) {
        console.warn(`[hw-encode] AUTOTUBE_ENCODER=${forced} is not usable — falling back to libx264`)
      } else {
        gHw.__rioEncoderProfile = profile
        return profile
      }
    } else {
      gHw.__rioEncoderProfile = profile
      return profile
    }
  }

  // 2. Probe hardware encoders in priority order (fast: 1 frame each).
  for (const t of X264_TEMPLATES) {
    if (t.encoder === 'h264_videotoolbox' && os.platform() !== 'darwin') continue
    const ok = await probeEncoder(t.encoder, t.probeArgs)
    if (ok) {
      const profile: EncoderProfile = {
        encoder: t.encoder,
        isHardware: true,
        codecArgs: t.codecArgs,
        pixFmt: t.pixFmt,
        tune: null,
        label: t.label
      }
      gHw.__rioEncoderProfile = profile
      console.log(`[hw-encode] hardware encoder detected: ${t.label}`)
      return profile
    }
  }

  // 3. CPU fallback.
  const profile: EncoderProfile = {
    encoder: 'libx264',
    isHardware: false,
    codecArgs: [],
    pixFmt: 'yuv420p',
    tune: 'stillimage',
    label: 'libx264 (CPU)'
  }
  gHw.__rioEncoderProfile = profile
  return profile
}

/** Synchronous access to the LAST detected profile (null before first detect). */
export function lastEncoderProfile(): EncoderProfile | null {
  return gHw.__rioEncoderProfile ?? null
}

/**
 * Full encoder args for a video-only encode:
 *   ['-c:v', encoder, ...codecArgs, '-pix_fmt', fmt, (-tune), (-preset, -crf)]
 * `preset`/`crf` apply only to libx264 — hardware encoders use their own
 * rate-control args.
 */
export function encoderVideoArgs(
  profile: EncoderProfile,
  opts: { preset?: string; crf?: string }
): string[] {
  const out = ['-c:v', profile.encoder]
  if (profile.isHardware) {
    out.push(...profile.codecArgs)
    if (profile.pixFmt !== 'vaapi') out.push('-pix_fmt', profile.pixFmt)
  } else {
    out.push('-preset', opts.preset ?? 'veryfast')
    if (profile.tune) out.push('-tune', profile.tune)
    out.push('-crf', opts.crf ?? '22')
    out.push('-pix_fmt', profile.pixFmt)
  }
  return out
}
