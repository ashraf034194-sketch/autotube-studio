import { spawn, type ChildProcess } from 'child_process'
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { detectFaceAnchors, anchorFor, type FaceAnchor } from '@/lib/video/face-detect'
import { fetchBrollClips, type BrollClip } from '@/lib/video/clips-fetch'
import { extractCharacterNames } from '@/lib/keywords-local'
import { imageAhashFile, hammingHex64 } from '@/lib/video/image-ahash'
import {
  buildTimelinePlan,
  requiredClipSlots,
  requiredImageSlots as timelineRequiredImageSlots,
  validateTimelinePlan,
  MAX_IMAGE_SEGMENT_SECONDS,
  type TimelinePlan,
  type TimelineSegment,
  type TimelineScene
} from '@/lib/video/timeline'
import {
  directScenes,
  slotSfxWindows,
  type SceneDirection,
  type SfxWindow
} from '@/lib/video/scene-director'
import { buildEditPlan, type EditPlan } from '@/lib/video/edit-plan'
import {
  renderEditPlanChunks,
  concatChunkFiles,
  premixAudioFile,
  muxPremixedAudio,
  availableMemoryMb,
  type ChunkRenderCtx
} from '@/lib/video/chunk-render'
import {
  detectEncoderProfile,
  libx264Profile,
  outputFps,
  type EncoderProfile
} from '@/lib/video/hw-encode'
import {
  cacheKey,
  cacheFilePath,
  cacheCommitFile,
  cachedJson,
  contentHashSync,
  cacheStats
} from '@/lib/video/render-cache'

const execFileAsync = promisify(execFile)

// ─── CPU detection + Pass 1 parallel-clip worker pool ─────────────────────────
//
// PRODUCTION FIX (2026-06): cgroup-aware CPU detection.
//
// `os.cpus().length` reports the HOST's core count, NOT the container's
// allocated CPU. On Railway (and most container platforms) the container runs
// under a cgroup CPU quota (e.g. 2 vCPU) while os.cpus() reports the host's
// physical cores (often 8-64). The old code used os.cpus() directly → on a
// 2-vCPU Railway container with an 8-core host, it spawned 4 workers × 1
// thread = 4 libx264 threads on 2 cores → 2× oversubscription → context-switch
// thrashing → the O(N²) Pass-2 + oversubscribed Pass-1 together produced the
// observed 58-minute assembly.
//
// getEffectiveCores() reads the cgroup quota (v2 then v1) and clamps to the
// host count. Workers + encoder threads are now derived from EFFECTIVE cores:
//   W workers × 1 thread each = exactly EFFECTIVE_CPU_CORES libx264 threads.
function getEffectiveCores(): number {
  const hostCores = (os.availableCpus?.() ?? os.cpus())?.length || 1
  try {
    // cgroup v2 (Railway, Docker 20.10+): "cpu.max" → "<quota> <period>" | "max <period>"
    const raw = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf-8').trim()
    const parts = raw.split(/\s+/)
    if (parts.length === 2 && parts[0] !== 'max') {
      const quota = Number(parts[0])
      const period = Number(parts[1])
      if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
        return Math.max(1, Math.min(hostCores, Math.floor(quota / period)))
      }
    }
  } catch { /* not cgroup v2 — try v1 */ }
  try {
    // cgroup v1 (older Docker/K8s): quota + period in separate files.
    const quota = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf-8').trim())
    const period = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf-8').trim())
    if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
      return Math.max(1, Math.min(hostCores, Math.floor(quota / period)))
    }
  } catch { /* not cgroup v1 — bare metal / sandbox */ }
  return Math.max(1, hostCores)
}

/** TRUE CPU budget of this container (cgroup-aware). Exported for diagnostics. */
export const EFFECTIVE_CPU_CORES = getEffectiveCores()

// NUMBER OF PARALLEL WORKERS. Matches EFFECTIVE cores (capped at 4 — anything
// beyond 4 clips encoding simultaneously on a small box causes libx264 thread
// oversubscription + memory pressure). On a 2-core box this is 2 workers,
// which roughly halves the Pass 1 wall-clock time (each clip takes ~1.5-2s;
// 44 clips sequential ≈ 70-90s, 2 workers ≈ 35-45s).
//
// The math: with N clips, W workers, per-clip time T → wall-clock ≈ (N/W) × T.
//
// Per-clip memory stays bounded at ~100MB peak. With 2 workers that's ~200MB
// peak total — well within the memory budget.
//
// Each parallel worker uses `-threads 1` (passed via buildClipEncodeArgs's
// `threads` param) so W workers × 1 thread = W libx264 threads on W effective
// cores — no oversubscription. The sequential path uses ENCODE_THREADS.
const PASS1_PARALLEL_WORKERS = Math.min(4, Math.max(1, EFFECTIVE_CPU_CORES))

/** Encoder thread count for single-process encodes (xfade merge, final mux
 * is stream-copy so this barely matters). Derived from effective cores. */
const ENCODE_THREADS = Math.min(4, Math.max(1, EFFECTIVE_CPU_CORES))

// ─── Constants ────────────────────────────────────────────────────────────────

const IMAGE_DIR_ROOT = process.env.AUTOTUBE_IMAGE_DIR || '/tmp/autotube-images'
export const VIDEO_DIR_ROOT = process.env.AUTOTUBE_VIDEO_DIR || '/tmp/autotube-videos'
const VIDEO_TTL_MS = 2 * 60 * 60 * 1000 // 2 hours — videos are big; keep long enough to download

/** Each image is shown for approximately 4 seconds (per spec). */
const PER_IMAGE_SECONDS = 4

/** Variable pacing range (Phase 5B). Per-image duration is clamped to [3, 5]
 * seconds so longer segments get more time and shorter ones get less, while
 * keeping the total duration equal to the voiceover length. */
const MIN_CLIP_SECONDS = 3
const MAX_CLIP_SECONDS = 5

/** Light fade duration (in + out per segment) — "halka fade effect", no jerky cuts. */
const FADE_SECONDS = 0.5

/** Phase 6 PART 4 — Output resolution.
 *
 *  - '1080p' (default): 1920×1080 Full HD. Fast, memory-bounded (~100MB peak
 *    per clip in Pass 1, ~6 clips sequential → ~600MB peak).
 *  - '4k' (optional, toggle default OFF): 3840×2160 Ultra HD. ~4× the pixels
 *    → ~2-3× the encoding time and ~4× the per-clip peak memory (~400MB per
 *    clip → ~2.4GB peak for a 6-clip batch). The existing two-pass sequential
 *    pipeline (Pass 1 per-clip encode, Pass 2 xfade/concat) keeps each step
 *    memory-bounded — no full-frame buffering across all clips, so 4K won't
 *    OOM. The user-facing warning makes the time + memory cost explicit.
 *
 * The resolution change happens entirely in Pass 1 (the per-clip, title-card,
 * and outro encoders). Pass 2 (xfade chain + concat/mux) inherits whatever
 * resolution Pass 1 produced — no extra change needed there. Font sizes scale
 * linearly with the resolution multiplier so text stays proportional.
 *
 * SPEED OPTIMIZATION (2026-05-12): 1080p uses `-preset veryfast` (was
 * `medium`) for ~2× faster encoding — visually lossless for photo-based
 * slideshows at CRF 23. 4K keeps `-preset medium` (slower but better quality
 * per pixel, smaller files for 4× the data). This is resolution-aware tuning:
 * fast default for everyday 1080p, heavier processing only for explicit 4K.
 */
export type OutputResolution = '1080p' | '4k'

interface OutputGeometry {
  /** Width in pixels. */
  w: number
  /** Height in pixels. */
  h: number
  /** Frames per second. */
  fps: number
  /** Multiplier for absolute-pixel constants (font sizes, margins). 1 at
   *  1080p, 2 at 4K (4K has 2× the pixels per axis). */
  fontScale: number
  /** Human-readable label for UI + logs. */
  label: string
}

/** Default 1080p geometry (used by tests + legacy paths). */
const OUT_W = 1920
const OUT_H = 1080
const OUT_FPS = 30

export function getOutputGeometry(resolution: OutputResolution | undefined): OutputGeometry {
  if (resolution === '4k') {
    return { w: 3840, h: 2160, fps: OUT_FPS, fontScale: 2, label: '4K · 3840×2160' }
  }
  return { w: OUT_W, h: OUT_H, fps: OUT_FPS, fontScale: 1, label: '1080p · 1920×1080' }
}

/** Ken Burns master toggle — Phase 5A. */
const KEN_BURNS_ENABLED = true

/** Maximum zoom factor for Ken Burns — keeps the motion subtle/professional. */
const KB_MAX_ZOOM = 1.12

/** Ken Burns supersampling factor (BLUR FIX, 2026-06).
 *
 * PROBLEM: zoompan crops a 1/z window from its input and scales it to the
 * output size. If the input is exactly the output size (1920×1080), a
 * z=1.12 zoom crops a 1714×964 window and UPSCALES it 1.12× → visibly soft
 * frames. This was one of the two causes of the reported "blurry images".
 *
 * FIX: scale the source up by KB_SUPERSAMPLE × the output size BEFORE zoompan,
 * so even at max zoom the crop window stays ≥ output resolution → every
 * zoompan output is a DOWNSCALE (sharp) instead of an upscale (soft).
 *   crop window at z=KB_MAX_ZOOM: (S·W)/1.12 ≥ W  ⟺  S ≥ 1.12 ✓ (S = 1.28)
 * Pan variants hold z fixed at 1.12 → same guarantee.
 * zoompan's `s=` option still emits exactly WxH — downstream is unchanged. */
const KB_SUPERSAMPLE = 1.28

// ─── Crop-to-fill (ASPECT-RATIO FIX, 2026-06) ──────────────────────────────

/** PRODUCTION FIX (Issue 2a): CROP-TO-FILL, not letterbox.
 *
 * The OLD chain was `scale=decrease + pad=black` = "object-fit: contain" →
 * every non-16:9 source (most stock photos are 4:3, square or portrait)
 * got black bars on the sides (pillarbox) — the user-reported "left/right
 * side khaali/blank" letterboxing.
 *
 * The NEW chain is `scale=increase + center-crop` = "object-fit: cover":
 * the image fills the whole 1920×1080 frame, overscan is cropped from the
 * longer axis. No stretch, no blank space, always exactly 16:9.
 *
 * `crop` defaults to x=0,y=0 (top-left), so the center expressions are explicit.
 * scale=increase guarantees the output covers the target box; for pathological
 * 1-pixel sources we also clamp with min/max so scale never produces a
 * dimension SHORTER than the crop (which would loop forever).
 */
function buildCoverScale(w: number, h: number): string {
  // `flags=lanczos` (SHARP-UPSCALE FIX, 2026-10): sources smaller than the
  // target (AI-generated 1344×768, or sub-Full-HD photos) previously used
  // ffmpeg's default bicubic upscale — visibly softer at 1080p/4K. Lanczos
  // resampling keeps upscaled frames crisp; combined with the unsharp pass
  // in buildClipEncodeArgs this kills the "blurry/low-quality" images.
  return (
    `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,` +
    `crop=${w}:${h}:(iw-ow)/2:(ih-oh)/2`
  )
}

/** Phase 6 PART 1 — Smart Transitions.
 *
 * Optional content-aware transitions between consecutive clips (fade / slide /
 * wipe / dissolve). When OFF (default), the video uses the legacy
 * fade-through-black + concat-demuxer path (stream copy in Pass 2 — fast).
 * When ON, Pass 2 re-encodes via FFmpeg's `xfade` filter chain so adjacent
 * clips actually blend into each other (no fade-to-black gap).
 *
 * The transition TYPE is chosen per-boundary by content similarity of the two
 * narration segments: high word-overlap (same scene) → gentle fade/dissolve;
 * low overlap (topic change) → sharper slide/wipe. Deterministic by index so
 * a given script always yields the same video.
 */
const TRANSITION_DURATION = 0.5 // seconds of overlap per transition

// ─── 2026-09 OWNER FEATURES: motion + effects + B-roll ──────────────────────
// "Pic zoom in or out hogi face or body py" → MOTION timeline: per-image
// single-packet branches (see the MOTION TIMELINE block for the memory story).
/** Zoom ceiling for the motion path — enough to feel, not enough to soft. */
const MOTION_ZOOM = 1.13
/** Branch-count cap for the motion path — every idle branch holds one decoded
 *  frame (~8-13MB), so giant timelines fall back to the static pipeline. */
const MOTION_MAX_BRANCHES = (() => {
  const n = Number(process.env.AUTOTUBE_MOTION_MAX_BRANCHES)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 90
})()

// "hur 2,3 images k bad effect images k oppar lagaye ga" → every 3rd image
// gets a stylize effect baked into its normalized JPEG (zero encode cost).
const EFFECT_EVERY_N = 3
const EFFECT_CHAINS: { id: string; label: string; vf: string }[] = [
  { id: 'vivid', label: 'Vivid pop', vf: 'eq=saturation=1.34:contrast=1.10' },
  { id: 'vignette', label: 'Cinematic vignette', vf: 'vignette=PI/5' },
  { id: 'warm', label: 'Warm grade', vf: 'colorbalance=rs=0.05:bs=-0.06' },
  { id: 'cool', label: 'Cool grade', vf: 'colorbalance=rs=-0.05:bs=0.05' },
  { id: 'mono', label: 'Mono punch', vf: 'hue=s=0,eq=contrast=1.14' },
  {
    id: 'glow',
    label: 'Dreamy glow',
    vf: 'split[a][b];[a]boxblur=8:2[bl];[b][bl]blend=all_mode=screen:all_opacity=0.32'
  }
]
function effectForIndex(i: number): { id: string; label: string; vf: string } | null {
  if ((i + 1) % EFFECT_EVERY_N !== 0) return null // every 3rd image
  return EFFECT_CHAINS[Math.floor(i / EFFECT_EVERY_N) % EFFECT_CHAINS.length]
}

// "5 sy 7 choty clips youtube sy saff sothry" → B-roll splice targets.
const BROLL_TARGET_MIN = 5
const BROLL_TARGET_MAX = 7

/** Transition types — curated subset of FFmpeg xfade transitions that look
 * subtle + professional (no garish TikTok-style effects). */
type TransitionType =
  | 'fade'
  | 'dissolve'
  | 'slideleft'
  | 'slideright'
  | 'slideup'
  | 'slidedown'
  | 'wipeleft'
  | 'wiperight'
  | 'smoothleft'
  | 'smoothright'

/** Phase 5B — On-screen captions.
 *
 *  Burned into each clip via FFmpeg's `drawtext` filter in Pass 1 (per-clip
 *  encode) so the existing memory-bounded two-pass pipeline stays unchanged.
 *  Captions are OPTIONAL: when `captionsEnabled` is false, the filter chain
 *  is identical to the pre-Phase-5B output.
 *
 *  Style (per spec — "jaisa YouTube Shorts/Reels mein hota hai"):
 *    - Bold, readable font (DejaVu Sans Bold — pre-installed on Linux).
 *    - White fill + thick black outline (readable on any background).
 *    - Bottom-center, ~80px from the bottom edge.
 *    - Word-wrapped to ~2 lines max so longer sentences don't overflow.
 */
const CAPTION_FONT_FILE = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
const CAPTION_FONT_SIZE = 54
const CAPTION_BOTTOM_MARGIN = 80
const CAPTION_MAX_CHARS_PER_LINE = 38
const CAPTION_MAX_LINES = 2

// ─── WORD-SYNCED KARAOKE CAPTIONS ("triple-lock", 2026-09) ────────────────────
//
// The voiceover route now returns EXACT per-word timings (Edge TTS WordBoundary
// metadata) for every narration chunk. The video route forwards those chunk
// timings here, and THIS builder turns each chunk's words into an ASS subtitle
// file burned into that chunk's clip during Pass 1:
//
//   • Image N visualizes chunk N (unchanged anchor).
//   • Clip N's DURATION = chunk N's exact audio duration (± transition slack).
//   • Clip-local time == chunk-relative audio time BY CONSTRUCTION — so word
//     events timed at their spoken offsets appear on screen EXACTLY when the
//     narrator says them. No estimation. No drift. Cumulative error impossible
//     because every chunk re-locks to its own audio timing.
//
// Style — the viral YouTube/Shorts "word pop" look:
//   • Words APPEAR one by one as they are spoken (not pre-pasted).
//   • The word being spoken is highlighted warm-gold + slightly larger.
//   • Bold Liberation Sans, thick black outline + soft shadow (readable on any
//     photo), bottom-center, max 3-4 words per phrase, phrases clear on speech
//     pauses so the caption track mirrors the narration rhythm.
//
// The legacy drawtext caption path remains as the fallback when word timings
// are unavailable (older runs / metadata hiccup).

/** EXACT per-word timing inside the merged voiceover audio (ms, absolute). */
export interface ChunkWordTiming {
  text: string
  startMs: number
  endMs: number
}

/** One narration chunk with its EXACT audio window + optional word timings. */
export interface ChunkTiming {
  text: string
  startMs: number
  endMs: number
  words?: ChunkWordTiming[]
}

const KARAOKE_FONT_FAMILY = 'Liberation Sans' // Arial metrics, Bold available
/** Caption design is authored at 1080p coordinates; libass scales the whole
 * style to the real output size via PlayResX/PlayResY (4K → ×2 automatically). */
const KARAOKE_PLAY_RES_X = 1920
const KARAOKE_PLAY_RES_Y = 1080
const KARAOKE_FONT_SIZE = 68
const KARAOKE_OUTLINE = 4
const KARAOKE_SHADOW = 1.5
const KARAOKE_MARGIN_V = 86
const KARAOKE_MARGIN_H = 70
/** Max words per caption phrase (viral pacing: short readable bursts). */
const KARAOKE_PHRASE_MAX_WORDS = 4
/** A spoken gap ≥ this breaks the phrase (natural comma/sentence pauses). */
const KARAOKE_PHRASE_BREAK_GAP_MS = 320
/** How long the completed phrase holds after its last word ends. */
const KARAOKE_PHRASE_HOLD_MS = 260
/** Fade-in of a phrase (ms) — snappy, feels reactive. */
const KARAOKE_FADE_MS = 70
/** Highlight scale of the actively-spoken word (percent). */
const KARAOKE_ACTIVE_SCALE = 108
/** Highlight color of the actively-spoken word: warm gold #FFD54A (ASS is
 * &HAABBGGRR — BGR byte order!). */
const KARAOKE_ACTIVE_COLOR = '&H004AD5FF'

/** ASS timestamp `h:mm:ss.cc` from seconds. */
function assTimestamp(seconds: number): string {
  const s = Math.max(0, seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = Math.floor(s % 60)
  const cs = Math.round((s - Math.floor(s)) * 100)
  const cc = cs >= 100 ? 99 : cs
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cc).padStart(2, '0')}`
}

/** Make a word safe for ASS event text (braces/backslashes would break tags). */
function sanitizeAssWord(word: string): string {
  return word
    .replace(/[{}\\]/g, ' ')
    .replace(/\r?\n/g, ' ')
    .trim()
}

/**
 * Build the COMPLETE .ass subtitle document for ONE clip (chunk), from that
 * chunk's word timings. `chunk` carries absolute (merged-audio) times; events
 * are converted to clip-local time by subtracting `chunk.startMs` — clip-local
 * == chunk-relative audio time by the duration lock above.
 *
 * Progressive-reveal events: for phrase words w1..wN, event k shows
 * "w1 w2 … w(k-1)" plain + wk highlighted (gold + slight pop) with timing
 * [wk.start, w(k+1).start) — the last event holds to the phrase end. The
 * result: each word is WRITTEN on screen exactly as it is spoken.
 */
export function buildKaraokeAss(
  chunk: ChunkTiming,
  clipDurationSeconds: number
): string {
  const words = (chunk.words ?? [])
    .map((w) => ({
      text: sanitizeAssWord(w.text),
      // clip-local seconds
      start: Math.max(0, (w.startMs - chunk.startMs) / 1000),
      end: Math.max(0, (w.endMs - chunk.startMs) / 1000)
    }))
    .filter((w) => w.text.length > 0 && w.end > w.start)

  const header = [
    '[Script Info]',
    '; Word-synced karaoke captions — exact Edge-TTS WordBoundary timing',
    'ScriptType: v4.00+',
    `PlayResX: ${KARAOKE_PLAY_RES_X}`,
    `PlayResY: ${KARAOKE_PLAY_RES_Y}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // Primary = white (sung/kept words). Secondary unused for reveal events.
    `Style: Karaoke,${KARAOKE_FONT_FAMILY},${KARAOKE_FONT_SIZE},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,${KARAOKE_OUTLINE},${KARAOKE_SHADOW},2,${KARAOKE_MARGIN_H},${KARAOKE_MARGIN_H},${KARAOKE_MARGIN_V},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ]

  const events: string[] = []

  // ── Phrase grouping: split on natural pauses + max-word bursts ──
  const phrases: { start: number; end: number; words: { text: string; start: number; end: number }[] }[] = []
  let current: { text: string; start: number; end: number }[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    current.push(w)
    const gapToNext = i + 1 < words.length ? words[i + 1].start - w.end : Infinity
    const endsSentence = /[.!?…]$/.test(w.text)
    if (current.length >= KARAOKE_PHRASE_MAX_WORDS || gapToNext >= KARAOKE_PHRASE_BREAK_GAP_MS / 1000 || endsSentence || i === words.length - 1) {
      phrases.push({
        start: current[0].start,
        end: current[current.length - 1].end + KARAOKE_PHRASE_HOLD_MS / 1000,
        words: current
      })
      current = []
    }
  }

  for (let pi = 0; pi < phrases.length; pi++) {
    const phrase = phrases[pi]
    // CAPTION CONTINUITY: hold the phrase on screen through pauses — from its
    // own end (last word + hold) up to the NEXT phrase's first word, or the
    // clip end for the final phrase. Before this the caption blinked out at
    // every inter-phrase pause (dead-air gaps the user reported as "captions
    // missing in some places"); now the narration timeline stays covered.
    const nextPhraseStart = pi + 1 < phrases.length ? phrases[pi + 1].start : Infinity
    const phraseEnd = Math.min(Math.max(phrase.end, nextPhraseStart), clipDurationSeconds)
    if (phraseEnd - phrase.start <= 0.04) continue
    for (let k = 0; k < phrase.words.length; k++) {
      const w = phrase.words[k]
      const nextStart = k + 1 < phrase.words.length ? phrase.words[k + 1].start : phraseEnd
      const eventStart = Math.max(0, w.start)
      const eventEnd = Math.min(Math.max(nextStart, w.start + 0.08), phraseEnd)
      if (eventEnd - eventStart < 0.05) continue
      // words 1..k-1 plain, word k highlighted
      const parts: string[] = []
      for (let j = 0; j < k; j++) parts.push(phrase.words[j].text)
      parts.push(
        `{\\c${KARAOKE_ACTIVE_COLOR}\\fscx${KARAOKE_ACTIVE_SCALE}\\fscy${KARAOKE_ACTIVE_SCALE}}${w.text}{\\c&HFFFFFF&\\fscx100\\fscy100}`
      )
      const text = ` {\\fad(${KARAOKE_FADE_MS},0)}${parts.join(' ')}`
      events.push(
        `Dialogue: 0,${assTimestamp(eventStart)},${assTimestamp(eventEnd)},Karaoke,,0,0,0,,${text}`
      )
    }
  }

  return header.concat(events).join('\n') + '\n'
}

/** Escape a filesystem path for use inside an FFmpeg filtergraph argument. */
function escapeFilterPath(p: string): string {
  return p.replace(/([\\':;,[\]])/g, '\\$&')
}

// ─── Phase 6 PART 2 — Title Card + Text Highlights ───────────────────────────
//
// TITLE CARD: a 2-3 second intro clip shown at the very start of the video.
//   - Background: the first image, heavily blurred + darkened (so the title
//     text is readable on any background).
//   - Foreground: the LLM-generated title text, large bold sans-serif, centered.
//     The text fades in over the first 0.6s (drawtext `alpha` expression).
//   - The clip is encoded as a standalone MP4 (same memory profile as a regular
//     image clip — ~100MB peak) and prepended to the concat list / xfade chain
//     in Pass 2.
//   - The voiceover audio is DELAYED by TITLE_CARD_DURATION seconds (via the
//     `adelay` filter) so the title card plays silently (or with music at full
//     volume, since sidechain compression only ducks during voice activity).
//
// TEXT HIGHLIGHTS: a small bold overlay (CapCut "QUICK" style) shown for ~2.5s
//   on the specific clip the LLM identified as a key moment (statistic, quote,
//   power statement). Max 5 highlights per video. Positioned in the upper-third
//   of the screen (y=100px) so it doesn't overlap with the bottom captions.
//   The overlay fades in over 0.3s, holds, then fades out over 0.3s — all via
//   a single `drawtext alpha` expression appended to the existing per-clip
//   filter chain (no extra memory cost — drawtext is just a glyph atlas + text
//   bitmap, both small).

const TITLE_CARD_DURATION = 2.5 // seconds the title card holds the screen
const TITLE_CARD_FONT_FILE = CAPTION_FONT_FILE // reuse DejaVu Sans Bold
const TITLE_CARD_FONT_SIZE = 92 // larger than captions — title-card presence
const TITLE_CARD_BLUR_RADIUS = 20 // boxblur radius — heavy background blur
const TITLE_CARD_DARKEN_ALPHA = 0.55 // black overlay opacity over the bg image
const TITLE_CARD_TEXT_FADE_IN = 0.6 // text fade-in duration (seconds)

const HIGHLIGHT_FONT_FILE = CAPTION_FONT_FILE
const HIGHLIGHT_FONT_SIZE = 72
const HIGHLIGHT_TOP_MARGIN = 100 // y offset — upper-third (avoids caption overlap)
const HIGHLIGHT_DURATION = 2.5 // how long the highlight stays visible
const HIGHLIGHT_FADE = 0.3 // fade-in + fade-out duration (seconds)

// Phase 6 P3 — Outro End Card constants.
// The outro is a 3.5s clip appended to the END of the video. It uses the LAST
// image as a blurred+darkened background (mirrors the title card's visual
// language for symmetry), with two stacked text lines:
//   Line 1 (above center): "Thanks for watching"  — fixed, professional.
//   Line 2 (below center): LLM-generated call-to-action tied to the script
//                          (e.g. "Subscribe for more 1% habits"). Falls back
//                          to "Subscribe for more" if the LLM fails.
//
// The text fades in over the first 0.6s, holds, then fades out over the last
// 0.8s — a subtle, non-flashy end card (per user spec "subtle"). The music
// (if enabled) continues through the outro and fades out at the very end.
const OUTRO_DURATION = 3.5 // seconds the outro holds the screen
const OUTRO_FONT_FILE = CAPTION_FONT_FILE // reuse DejaVu Sans Bold
const OUTRO_LINE1_FONT_SIZE = 80 // "Thanks for watching" — primary line
const OUTRO_LINE2_FONT_SIZE = 64 // CTA — slightly smaller, secondary
const OUTRO_BLUR_RADIUS = 20 // boxblur radius — heavy background blur
const OUTRO_DARKEN_ALPHA = 0.6 // black overlay opacity (slightly darker than title for "end" feel)
const OUTRO_TEXT_FADE_IN = 0.6 // text fade-in duration (seconds)
const OUTRO_TEXT_FADE_OUT = 0.8 // text fade-out duration (seconds, at the end)
const OUTRO_LINE_GAP = 8 // vertical gap between line 1 and line 2 (pixels)

// ─── Types ────────────────────────────────────────────────────────────────────

export type VideoStage =
  | 'preparing'
  | 'assembling'
  | 'finalizing'
  | 'done'
  | 'error'
  // Informal live labels (queue wait, B-roll fetch, …) — kept as plain
  // strings so the polling UI can show honest human phrases.
  | (string & {})

/**
 * Phase 6 PART 2 — A key-moment text highlight overlaid on a specific clip.
 * The LLM scans the rewritten script + per-clip segments and emits up to 5 of
 * these (anchored to a segmentIndex, with short punchy text). The drawtext
 * filter fades the text in/out over the first ~2.5s of that clip.
 */
export interface TextHighlight {
  /** 0-based index of the segment (clip) this highlight overlays. */
  segmentIndex: number
  /** Short punchy text (max ~32 chars, no full sentence). */
  text: string
}

export interface VideoJob {
  id: string
  status: 'processing' | 'done' | 'error'
  stage: VideoStage
  progress: number // 0-100
  imageCount: number
  audioDuration: number
  imageJobId: string
  videoPath?: string
  fileSize?: number // bytes
  videoDuration?: number // seconds (measured after build)
  /** 'on' if Ken Burns effect was applied to this video. */
  kenBurnsApplied?: boolean
  /** Label for the music source used ('calm' / 'ambient' / 'upbeat' / 'upload' / undefined). */
  musicLabel?: string
  /** 'on' if on-screen captions were burned into this video (Phase 5B). */
  captionsApplied?: boolean
  /** 'on' if WORD-SYNCED karaoke captions were burned (2026-09 triple-lock) —
   *  words appear on screen exactly when the narrator speaks them. */
  wordSyncApplied?: boolean
  /** 'on' if variable pacing was used (Phase 5B) — durations vary per segment. */
  variablePacingApplied?: boolean
  /** 'on' if smart transitions (fade/slide/wipe) were blended between clips (Phase 6 P1). */
  transitionsApplied?: boolean
  /** 'on' if a title card clip was prepended to the video (Phase 6 P2). */
  titleCardApplied?: boolean
  /** The LLM-generated title text shown on the title card (for UI display). */
  titleCardText?: string
  /** 'on' if key-moment text highlights were burned into specific clips (Phase 6 P2). */
  textHighlightsApplied?: boolean
  /** Number of highlights applied (for UI display). */
  textHighlightsCount?: number
  /** 'on' if an outro end card clip was appended to this video (Phase 6 P3). */
  outroApplied?: boolean
  /** The LLM-generated (or fallback) CTA text shown on the outro end card (for UI display). */
  outroCtaText?: string
  // ── 2026-09 owner features (motion / effects / B-roll) ──
  /** 'on' if the motion timeline was used (per-image zoom/pan). */
  motionApplied?: boolean
  /** 'on' if at least one zoom/pan was anchored on a detected FACE. */
  faceZoomApplied?: boolean
  /** How many images had a face-anchored motion. */
  faceZoomCount?: number
  /** 'on' if stylize effects were baked onto every 3rd image. */
  effectsApplied?: boolean
  /** How many images received an effect. */
  effectsCount?: number
  /** 'on' if B-roll clips were spliced into the timeline. */
  brollApplied?: boolean
  /** How many B-roll clips are in the video. */
  brollCount?: number
  /** 'youtube' | 'wikimedia' | 'none' — where the B-roll came from. */
  brollSource?: string
  /** RULES 2+3 — the EXPLICIT media timeline this video renders from:
   *  every segment carries startTime/endTime/duration/assetId, images are
   *  ≤ 5s, a real video clip follows every 3 images, and the plan passed
   *  validateTimelinePlan BEFORE any encode started. Persisted to
   *  <jobDir>/timeline.json and exposed in the job snapshot (tests read it). */
  timeline?: TimelinePlan
  /** V2 SCENE DIRECTION — the SCENE_VISUAL_PLAN summary the edit followed
   *  (scenes, emotions, transitions, sound design). Human-readable lines
   *  surfaced in the snapshot for telemetry + the office UI. */
  editSummary?: string[]
  /** V2 SOUND DESIGN — the ambience windows actually mixed into the video
   *  (Level 2: above the music bed, under the narration, ducked by it). */
  sfxApplied?: string[]
  /** Phase 6 P4 — output resolution. Default '1080p'. '4k' = 3840×2160. */
  resolution?: OutputResolution
  /** Phase 6 P4 — measured output width (ffprobe-verified, for UI display). */
  videoWidth?: number
  /** Phase 6 P4 — measured output height (ffprobe-verified, for UI display). */
  videoHeight?: number
  error?: string
  ffmpegTail?: string // last ~30 stderr lines for diagnostics
  /** AUDIO QC (production rules #13-16): narration-dominant mix telemetry —
   *  measured voice/music loudness, the applied bed gain, and the final
   *  mix's mean/max levels + clipping verdict. */
  audioQc?: {
    voiceMeanDb?: number
    musicMeanDb?: number
    musicBedGainDb?: number
    finalMeanDb?: number
    finalMaxDb?: number
    clipped?: boolean
    fixed?: boolean
  }
  /** Rio v4 (user rule 22) — wall-clock performance telemetry for THIS render. */
  telemetry?: VideoTelemetry
  createdAt: number
  startedAt?: number
  doneAt?: number
  etaSeconds?: number
}

// ─── Rio v4 performance telemetry (user rule 22) ────────────────────────────
//
// "At the end of every generation, record: total video duration, total
//  processing time, asset preparation time, scene planning time, audio
//  processing time, FFmpeg render time, thumbnail time, parallel workers
//  used, cache hit rate. If the 50-minute target is missed, we need to know
//  exactly which stage caused it."

export interface VideoTelemetry {
  engine: 'v4-chunked' | 'v3-fast' | 'legacy'
  renderMode: 'final' | 'preview'
  /** measured output duration (seconds). */
  videoDurationSec: number
  /** TOTAL wall-clock processing (ms) — job start → done. */
  totalProcessingMs: number
  /** per-stage wall-clock (ms), in execution order. */
  stages: { stage: string; ms: number }[]
  /** parallel chunk renderers used. */
  chunkWorkers: number
  /** chunk render modes actually used. */
  chunkModes: string[]
  /** encoder actually used. */
  encoder: { encoder: string; isHardware: boolean; preset: string; crf: string; fps: number }
  /** render cache hit rate for this job. */
  cache: { hits: number; misses: number; hitRatePct: number }
  /** video seconds produced per processing second. */
  speedRatio: number
  /** the 50-minute budget verdict (rule 23), null when not applicable. */
  budget: { targetMin: number; ratio: number; verdict: 'ok' | 'warning' | 'over' | 'critical' } | null
  /** measured memory ceiling observed during chunk renders (MB). */
  minAvailableMemoryMb?: number
}

/** Telemetry collector — stage marks with wall-clock times. */
class TelemetryCollector {
  private marks: { stage: string; ms: number }[] = []
  private t0 = Date.now()
  private openStage: string | null = null
  private openT = 0
  minMemoryMb: number | null = null

  mark(stage: string): void {
    if (this.openStage) {
      this.marks.push({ stage: this.openStage, ms: Date.now() - this.openT })
    }
    this.openStage = stage
    this.openT = Date.now()
  }

  end(): void {
    if (this.openStage) {
      this.marks.push({ stage: this.openStage, ms: Date.now() - this.openT })
      this.openStage = null
    }
  }

  observeMemory(): void {
    const mb = availableMemoryMb()
    if (mb != null && (this.minMemoryMb == null || mb < this.minMemoryMb)) this.minMemoryMb = mb
  }

  elapsedMs(): number {
    return Date.now() - this.t0
  }

  build(partial: {
    engine: VideoTelemetry['engine']
    renderMode: VideoTelemetry['renderMode']
    videoDurationSec: number
    chunkWorkers: number
    chunkModes: string[]
    encoder: VideoTelemetry['encoder']
  }): VideoTelemetry {
    this.end()
    const totalMs = Date.now() - this.t0
    const speedRatio = totalMs > 0 ? partial.videoDurationSec / (totalMs / 1000) : 0
    // Rule 23 budget — SCALED: the 50-min cap applies to 30-min videos;
    // shorter videos get max(10 min, 5/3 × duration) so the FIXED
    // asset-acquisition floor (B-roll searches) isn't misread as a render
    // failure. The bottleneck stage is attributed so a miss is actionable.
    const totalMin = totalMs / 60_000
    const budgetMin = Math.max(10, (partial.videoDurationSec / 60) * (5 / 3))
    let budget: VideoTelemetry['budget'] = null
    if (partial.renderMode === 'final') {
      const verdict: NonNullable<VideoTelemetry['budget']>['verdict'] =
        totalMin <= budgetMin ? 'ok' : totalMin <= budgetMin * 1.4 ? 'warning' : totalMin <= budgetMin * 2 ? 'over' : 'critical'
      budget = {
        targetMin: Math.round(budgetMin),
        ratio: Math.round(speedRatio * 100) / 100,
        verdict
      }
    }
    const cs = cacheStats()
    return {
      engine: partial.engine,
      renderMode: partial.renderMode,
      videoDurationSec: partial.videoDurationSec,
      totalProcessingMs: totalMs,
      stages: this.marks,
      chunkWorkers: partial.chunkWorkers,
      chunkModes: partial.chunkModes,
      encoder: partial.encoder,
      cache: cs,
      speedRatio: Math.round(speedRatio * 100) / 100,
      budget,
      minAvailableMemoryMb: this.minMemoryMb ?? undefined
    }
  }
}

/** Human-readable telemetry report (user rule 22's exact shape). */
export function formatTelemetryReport(t: VideoTelemetry): string[] {
  const mm = (ms: number): string => {
    const s = Math.round(ms / 1000)
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }
  const lines = [
    `VIDEO: ${mm(t.videoDurationSec * 1000)}  TOTAL: ${mm(t.totalProcessingMs)}  (speed ${t.speedRatio.toFixed(2)}×)`,
    ...t.stages.map((s) => `  ${s.stage}: ${mm(s.ms)}`)
  ]
  lines.push(
    `workers: ${t.chunkWorkers} (${t.chunkModes.join(',')}), encoder: ${t.encoder.encoder}${t.encoder.isHardware ? ' (HW)' : ''} @${t.encoder.fps}fps ${t.encoder.preset}/crf${t.encoder.crf}`
  )
  lines.push(`cache hit rate: ${t.cache.hitRatePct}% (${t.cache.hits}/${t.cache.hits + t.cache.misses})`)
  if (t.budget) {
    const bottleneck =
      t.stages.length > 0
        ? t.stages.reduce((a, b) => (b.ms > a.ms ? b : a)).stage
        : 'unknown'
    lines.push(
      `processing budget: ${t.budget.verdict.toUpperCase()} (video ${mm(t.videoDurationSec * 1000)} in ${mm(t.totalProcessingMs)} vs ${t.budget.targetMin}-min target — bottleneck: ${bottleneck})`
    )
  }
  return lines
}

// ─── In-memory job store (TTL 2 hours) ────────────────────────────────────────

// Job registry + per-job ffmpeg handles, cached on globalThis so dev HMR can
// never fork the store across route bundles (video route, compress route and
// download route must all see the SAME jobs — an in-flight edit to this file
// used to re-instantiate the module for some routes only, and the compress
// route would then report "job not found" for a job created seconds earlier).
const gVideoStore = globalThis as unknown as {
  __videoJobs?: Map<string, VideoJob>
  __videoAbortControllers?: Map<string, ChildProcess>
}
const jobs = gVideoStore.__videoJobs ?? (gVideoStore.__videoJobs = new Map<string, VideoJob>())
const abortControllers =
  gVideoStore.__videoAbortControllers ??
  (gVideoStore.__videoAbortControllers = new Map<string, ChildProcess>())

function cleanupExpiredJobs(): void {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (now - job.createdAt > VIDEO_TTL_MS) {
      const proc = abortControllers.get(id)
      if (proc) {
        try {
          proc.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        abortControllers.delete(id)
      }
      jobs.delete(id)
    }
  }
}

export function getVideoJob(jobId: string): VideoJob | undefined {
  cleanupExpiredJobs()
  return jobs.get(jobId)
}

/** RULE 5 (delete an ACTIVE project): kill the job's in-flight ffmpeg encode
 *  (if any), mark the job cancelled/errored, and drop it from the live map.
 *  Callers purge the job's output directory afterwards. */
export function cancelVideoJob(jobId: string): { ok: boolean; killed: boolean } {
  const job = jobs.get(jobId)
  if (!job) return { ok: false, killed: false }
  const proc = abortControllers.get(jobId)
  let killed = false
  if (proc) {
    try {
      proc.kill('SIGKILL')
      killed = true
    } catch {
      /* already dead */
    }
    abortControllers.delete(jobId)
  }
  job.status = 'error'
  job.stage = 'cancelled'
  job.error = 'This video job was cancelled — the project was deleted.'
  jobs.delete(jobId)
  console.log(`[video] Job ${jobId} CANCELLED (project deleted)${killed ? ' — ffmpeg killed' : ''}`)
  return { ok: true, killed }
}

export function listVideoJobs(): VideoJob[] {
  cleanupExpiredJobs()
  return Array.from(jobs.values())
}

// ─── Duration math ────────────────────────────────────────────────────────────

/**
 * Phase 5B — Variable pacing.
 *
 * Distributes `audioDuration` seconds across `segments.length` clips so that:
 *   - Each clip's duration is proportional to its segment's character count
 *     (longer narration → more time on screen).
 *   - All durations are clamped to [MIN_CLIP_SECONDS, MAX_CLIP_SECONDS].
 *   - The total equals `audioDuration` (within ~50ms — rounding noise).
 *
 * Algorithm:
 *   1. Compute each segment's character share.
 *   2. Multiply by audioDuration to get raw durations.
 *   3. Clamp each to [MIN, MAX].
 *   4. Iteratively redistribute the slack (audioDuration - sum(clamped)) to
 *      clips that still have headroom (for positive slack) or shrink clips
 *      that are still above MIN (for negative slack).
 *   5. If redistribution can't absorb all the slack (all clips at the
 *      boundary), dump the remainder onto the LAST clip — this matches the
 *      previous "last image absorbs the tail" behaviour so the output always
 *      matches the voiceover length exactly.
 *
 * Returns durations in seconds, rounded to 3 decimal places.
 */
function computeVariableDurations(segments: string[], audioDuration: number): number[] {
  const n = segments.length
  if (n === 0) return []
  if (n === 1) return [Math.round(audioDuration * 1000) / 1000]

  const charCounts = segments.map((s) => Math.max(1, (s || '').trim().length))
  const totalChars = charCounts.reduce((a, b) => a + b, 0)

  // Initial proportional durations.
  let durations = charCounts.map((c) => (audioDuration * c) / totalChars)

  // Iterative clamp + redistribute. Converges in 3-4 iterations max.
  for (let iter = 0; iter < 6; iter++) {
    const sum = durations.reduce((a, b) => a + b, 0)
    const diff = audioDuration - sum
    if (Math.abs(diff) < 0.05) break

    if (diff > 0) {
      // Need to ADD time. Pick clips that aren't at MAX yet; distribute
      // proportionally to their remaining headroom.
      const headroom = durations.map((d) => Math.max(0, MAX_CLIP_SECONDS - d))
      const totalHeadroom = headroom.reduce((a, b) => a + b, 0)
      if (totalHeadroom < 0.01) break // all at MAX
      let added = 0
      for (let i = 0; i < n; i++) {
        if (headroom[i] <= 0) continue
        const share = (headroom[i] / totalHeadroom) * diff
        durations[i] = Math.min(MAX_CLIP_SECONDS, durations[i] + share)
        added += share
      }
      if (added < 0.01) break
    } else {
      // Need to REMOVE time. Pick clips that aren't at MIN yet; distribute
      // proportionally to their slack above MIN.
      const slack = durations.map((d) => Math.max(0, d - MIN_CLIP_SECONDS))
      const totalSlack = slack.reduce((a, b) => a + b, 0)
      if (totalSlack < 0.01) break // all at MIN
      let removed = 0
      for (let i = 0; i < n; i++) {
        if (slack[i] <= 0) continue
        const share = (slack[i] / totalSlack) * (-diff)
        durations[i] = Math.max(MIN_CLIP_SECONDS, durations[i] - share)
        removed += share
      }
      if (removed < 0.01) break
    }
  }

  // Final correction — push any residual diff onto the last clip so the total
  // matches audioDuration exactly (the last image "holds" until the narration
  // finishes; matches the pre-Phase-5B behaviour).
  const finalSum = durations.reduce((a, b) => a + b, 0)
  const residual = audioDuration - finalSum
  if (Math.abs(residual) > 0.001) {
    durations[n - 1] = Math.max(0.5, durations[n - 1] + residual)
  }

  return durations.map((d) => Math.round(d * 1000) / 1000)
}

/**
 * Legacy fixed-duration pacing — used when no script segments are available
 * (e.g. captions + variable pacing both off). Each image is shown for exactly
 * PER_IMAGE_SECONDS (4s); the last image absorbs the remainder so the video
 * matches the voiceover length.
 */
function computeFixedDurations(imageCount: number, audioDuration: number): number[] {
  const total = imageCount * PER_IMAGE_SECONDS
  const durations = new Array<number>(imageCount).fill(PER_IMAGE_SECONDS)
  if (audioDuration > total) {
    durations[imageCount - 1] = audioDuration - (imageCount - 1) * PER_IMAGE_SECONDS
  }
  return durations
}

// ─── Phase 5B — Script segmentation + caption helpers ─────────────────────────

/**
 * Greedy sentence-aware word-wrap for a single caption line.
 *
 * Splits the input text into lines no longer than CAPTION_MAX_CHARS_PER_LINE.
 * If the text exceeds CAPTION_MAX_LINES lines, the last line is truncated
 * with an ellipsis so the caption never overflows the bottom of the frame.
 */
function wrapCaption(text: string): string {
  const raw = (text || '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  const words = raw.split(' ')
  const lines: string[] = []
  let current = ''
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w
    if (candidate.length > CAPTION_MAX_CHARS_PER_LINE && current) {
      lines.push(current)
      current = w
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)

  if (lines.length > CAPTION_MAX_LINES) {
    // Truncate the CAPTION_MAX_LINES-th line to fit + add ellipsis.
    const last = lines[CAPTION_MAX_LINES - 1]
    const trimmed = last.length > CAPTION_MAX_CHARS_PER_LINE - 1
      ? last.slice(0, CAPTION_MAX_CHARS_PER_LINE - 1).trimEnd() + '…'
      : last + ' …'
    return lines.slice(0, CAPTION_MAX_LINES - 1).concat(trimmed).join('\n')
  }
  return lines.join('\n')
}

/**
 * Split a script (a free-form narration string) into `count` sequential,
 * roughly-balanced segments for captioning + variable pacing.
 *
 * Strategy:
 *   1. Split by sentence terminators (. ! ?), keeping terminators.
 *   2. If we have ≥ count sentences, group them SEQUENTIALLY into `count`
 *      buckets, balancing by character count (so captions stay in order).
 *   3. If we have fewer sentences than `count`, fall back to word-level
 *      grouping (so we still produce `count` non-empty captions).
 *
 * The bucket-filling is "online": walk units in order, add to the current
 * bucket, and advance to the next bucket when (a) the current bucket has
 * reached the target character count OR (b) we MUST advance to ensure every
 * remaining bucket gets at least one unit.
 */
export function splitScriptIntoSegments(script: string, count: number): string[] {
  const text = (script || '').replace(/\s+/g, ' ').trim()
  if (count <= 0) return []
  if (count === 1) return [text]
  if (!text) return new Array(count).fill('')

  // Sentence split — keep terminators with their sentences.
  const sentenceMatches = text.match(/[^.!?]*[.!?]+|\S[^.!?]*$/g)
  const sentences = (sentenceMatches ?? [text]).map((s) => s.trim()).filter(Boolean)

  let units: string[]
  if (sentences.length >= count) {
    units = sentences
  } else {
    // Not enough sentences — fall back to word-level grouping.
    units = text.split(' ').filter(Boolean)
  }

  if (units.length === 0) return new Array(count).fill('')

  const totalChars = units.reduce((sum, u) => sum + u.length + 1, 0)
  const target = totalChars / count

  const bucketContents: string[][] = Array.from({ length: count }, () => [])
  let segIdx = 0
  let segSize = 0

  for (let i = 0; i < units.length; i++) {
    const u = units[i]
    const remainingUnits = units.length - i // units not yet placed (incl. this one)
    const remainingSegments = count - segIdx // buckets still to fill (incl. current)

    // We MUST advance to the next bucket when NOT advancing would starve a
    // later bucket — i.e. the remaining units are no more than the remaining
    // buckets (each remaining bucket needs at least one). Guarded by "current
    // bucket already has a unit" so we never leave the current bucket empty.
    // (Without this guard, when units.length === count the very first unit
    // would advance out of bucket 0, leaving it empty → empty caption + a
    // near-zero-duration clip that starves the xfade transition.)
    const mustAdvance =
      bucketContents[segIdx].length > 0 && remainingUnits <= remainingSegments
    // We SHOULD advance when the current bucket has reached the target AND
    // there are MORE remaining units than remaining buckets (so every bucket
    // still gets at least one unit).
    const shouldAdvance = segSize >= target && remainingUnits > remainingSegments

    if (segIdx < count - 1 && (mustAdvance || shouldAdvance)) {
      segIdx++
      segSize = 0
    }

    bucketContents[segIdx].push(u)
    segSize += u.length + 1 // +1 for the space join
  }

  return bucketContents.map((parts) => parts.join(' ').trim())
}

// ─── Phase 6 PART 1 — Smart Transitions (content-aware) ───────────────────────
//
// Choose a transition type for the boundary between clip i and clip i+1 based
// on how similar their narration segments are. Same-scene (high word overlap)
// → gentle fade/dissolve so the cut is barely noticeable. Topic/scene change
// (low overlap) → a sharper slide/wipe to signal the shift. Deterministic by
// clip index so a given script always yields the same video.

function tokenizeForSim(s: string): string[] {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2) // drop tiny stopword-ish tokens
}

/** Jaccard word-overlap similarity in [0,1] between two narration segments. */
function segmentSimilarity(a: string, b: string): number {
  const wa = new Set(tokenizeForSim(a))
  const wb = new Set(tokenizeForSim(b))
  if (wa.size === 0 && wb.size === 0) return 1
  let inter = 0
  for (const w of wa) if (wb.has(w)) inter++
  const union = wa.size + wb.size - inter
  return union > 0 ? inter / union : 0
}

// Gentle pool (same scene) — vary subtly to avoid monotony.
const GENTLE_TRANSITIONS: TransitionType[] = ['fade', 'dissolve', 'fade', 'smoothleft', 'smoothright']
// Sharper pool (topic change) — directional variety, deterministic by index.
const SHARPER_TRANSITIONS: TransitionType[] = ['slideleft', 'slideup', 'wipeleft', 'slideright', 'slidedown', 'wiperight']

/** Pick a transition for the boundary between clip i and clip i+1. */
function chooseTransition(segA: string, segB: string, clipIndex: number): TransitionType {
  const sim = segmentSimilarity(segA, segB)
  // Same-scene threshold: >= 0.30 word overlap → keep it gentle.
  if (sim >= 0.3) {
    return GENTLE_TRANSITIONS[clipIndex % GENTLE_TRANSITIONS.length]
  }
  return SHARPER_TRANSITIONS[clipIndex % SHARPER_TRANSITIONS.length]
}

// ─── FFmpeg argument builder ──────────────────────────────────────────────────

/**
 * Build the full FFmpeg argument list for a single-pass slideshow with
 * per-segment fade-in/fade-out (smooth fade-through-black transitions).
 *
 * Layout:
 *   inputs  : [img0..imgN-1] each as `-loop 1 -t <dur> -i <path>`, then `-i <audio>`
 *   filter  : per-image [k:v] scale→pad→setsar→fps→format→fade in→fade out [vk]
 *            then [v0][v1]...[vN-1]concat=n=N:v=1:a=0 [outv]
 *   output  : -map [outv] -map N:a  (audio is the last input index)
 *            -c:v libx264 -preset medium -crf 23 -pix_fmt yuv420p -r 30
 *            -c:a aac -b:a 192k -t <audioDuration> -movflags +faststart <out>
 */
function buildFFmpegArgs(
  imagePaths: string[],
  durations: number[],
  audioPath: string,
  outputPath: string,
  audioDuration: number
): string[] {
  const args: string[] = ['-y', '-hide_banner']

  // Image inputs (indices 0 .. N-1)
  imagePaths.forEach((p, i) => {
    args.push('-loop', '1', '-t', durations[i].toFixed(3), '-i', p)
  })

  // Audio input (index N)
  args.push('-i', audioPath)

  // ── filter_complex ──
  const segFilters: string[] = []
  imagePaths.forEach((_, i) => {
    const fadeOutStart = Math.max(0, durations[i] - FADE_SECONDS).toFixed(3)
    // ASPECT-RATIO FIX (2026-10): crop-to-fill replaces the old letterbox pad
    // on this legacy path too — scale to COVER (never smaller, AR preserved,
    // lanczos for crisp upscales) + center-crop to EXACTLY 1920×1080, so no
    // black side bars can ever appear in the output.
    segFilters.push(
      `[${i}:v]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${OUT_W}:${OUT_H}:(iw-ow)/2:(ih-oh)/2,setsar=1,fps=${OUT_FPS},format=yuv420p,fade=t=in:st=0:d=${FADE_SECONDS},fade=t=out:st=${fadeOutStart}:d=${FADE_SECONDS}[v${i}]`
    )
  })

  // concat filter: chain all labelled segments
  const concatInputs = imagePaths.map((_, i) => `[v${i}]`).join('')
  const n = imagePaths.length
  const filterComplex =
    segFilters.join(';') +
    `;${concatInputs}concat=n=${n}:v=1:a=0[outv]`

  args.push('-filter_complex', filterComplex)

  // Mapping + encoding
  args.push(
    '-map', '[outv]',
    '-map', `${n}:a`,
    '-c:v', 'libx264',
    // SPEED: veryfast preset + explicit -threads 2 (uses both CPU cores).
    // This is the legacy concat+audio-mux path; it runs once at the end so
    // the speed-up is bounded but still meaningful for the final mux step.
    '-preset', 'veryfast',
    '-crf', '23',
    '-pix_fmt', 'yuv420p',
    '-threads', '2',
    '-r', String(OUT_FPS),
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-shortest',
    '-t', audioDuration.toFixed(3),
    '-movflags', '+faststart',
    outputPath
  )

  return args
}

// ─── Progress parsing ─────────────────────────────────────────────────────────

const TIME_RE = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/

function parseTimeToSeconds(line: string): number | null {
  const m = TIME_RE.exec(line)
  if (!m) return null
  const h = parseInt(m[1], 10)
  const min = parseInt(m[2], 10)
  const s = parseFloat(m[3])
  return h * 3600 + min * 60 + s
}

// ─── ffprobe helpers ──────────────────────────────────────────────────────────

async function probeDuration(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ],
    { timeout: 30000 }
  )
  const dur = parseFloat(stdout.trim())
  return Number.isFinite(dur) && dur > 0 ? dur : 0
}

// ── NARRATION-DOMINANT AUDIO MIXING (production rules #13-16) ─────────────
//
// The narration is the PRIMARY audio; background music is SECONDARY. The
// viewer must understand every word without effort. Instead of blindly
// applying one fixed number to every project, the mix MEASURES the actual
// loudness of both sources (ffmpeg volumedetect, ~1-2s each) and computes a
// music bed gain that lands the music ≈18 dB under the narration's mean
// level (inside the 15-25 dB target window), clamped to a sane range. The
// sidechain compressor then ducks the music further whenever the voice is
// active — voice detected → music ducks; voice ends → music returns.

/** Parse `mean_volume: -18.5 dB` / `max_volume: -1.2 dB` from volumedetect. */
function parseVolumeLine(stdout: string): { meanDb: number | null; maxDb: number | null } {
  const mean = stdout.match(/mean_volume:\s*(-?[\d.]+)\s*dB/)
  const max = stdout.match(/max_volume:\s*(-?[\d.]+)\s*dB/)
  return {
    meanDb: mean ? parseFloat(mean[1]) : null,
    maxDb: max ? parseFloat(max[1]) : null
  }
}

/** Measure one audio file's mean/max volume (dB) via volumedetect. `-vn`
 *  skips video decoding when probing a finished MP4 (audio-only pass — a
 *  30-minute video would otherwise pay a full video decode just to measure
 *  loudness). volumedetect prints its report to STDERR — capture both and
 *  parse whichever holds the lines. Null on any failure — callers keep
 *  their safe defaults. */
async function probeVolumeDb(
  filePath: string,
  timeoutMs = 45000
): Promise<{ meanDb: number | null; maxDb: number | null } | null> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-vn', '-i', filePath, '-af', 'volumedetect', '-f', 'null', '-'],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }
    )
    const fromStdout = parseVolumeLine(String(stdout))
    if (fromStdout.meanDb != null || fromStdout.maxDb != null) return fromStdout
    const fromStderr = parseVolumeLine(String(stderr))
    if (fromStderr.meanDb != null || fromStderr.maxDb != null) return fromStderr
    return null
  } catch (err) {
    // ffmpeg exits non-zero on some containers even after printing the
    // volumedetect report — still try to parse what it printed.
    const e = err as { stderr?: string }
    if (typeof e?.stderr === 'string') {
      const parsed = parseVolumeLine(e.stderr)
      if (parsed.meanDb != null || parsed.maxDb != null) return parsed
    }
    return null
  }
}

/** Per-path loudness cache (a music file's level never changes mid-job; the
 *  voiceover is staged once). Keyed by path + mtime. */
const gLoudCache = globalThis as unknown as {
  __autotubeLoudCache?: Map<string, { meanDb: number | null; maxDb: number | null }>
}
const loudCache = (gLoudCache.__autotubeLoudCache ??= new Map())

async function probeVolumeDbCached(filePath: string): Promise<{ meanDb: number | null; maxDb: number | null } | null> {
  let stat: { mtimeMs: number } | null = null
  try {
    stat = fs.statSync(filePath)
  } catch {
    return null
  }
  const key = `${filePath}:${stat?.mtimeMs ?? 0}`
  const hit = loudCache.get(key)
  if (hit) return hit
  const measured = await probeVolumeDb(filePath)
  if (measured) loudCache.set(key, measured)
  return measured
}

/** Target: the music BED (idle, between narration) sits this far below the
 *  narration's mean level. While the narrator SPEAKS, the sidechain ducker
 *  pushes it a further ~6-12 dB down → the effective speech separation lands
 *  in the 15-25 dB window of production rule #15, and the music rises
 *  slightly back up whenever the narration pauses (rule #14). */
export const MUSIC_BED_TARGET_BELOW_VOICE_DB = 12

export interface MusicDuckingPlan {
  voiceMeanDb: number | null
  musicMeanDb: number | null
  /** Gain applied to the music leg BEFORE ducking (dB). Null = no music. */
  musicBedGainDb: number | null
}

/** Measure both sources and compute the music bed gain (production rule #15:
 *  adaptive, never one blind fixed number). The gain targets
 *  voice_mean − 18 dB; the sidechain compressor then adds several more dB
 *  of ducking while the voice is actually speaking. */
export async function computeMusicDucking(
  voicePath: string,
  musicPath?: string | null
): Promise<MusicDuckingPlan> {
  if (!musicPath || !fs.existsSync(musicPath)) {
    return { voiceMeanDb: null, musicMeanDb: null, musicBedGainDb: null }
  }
  const [voice, music] = await Promise.all([
    probeVolumeDbCached(voicePath),
    probeVolumeDbCached(musicPath)
  ])
  const voiceMeanDb = voice?.meanDb ?? null
  const musicMeanDb = music?.meanDb ?? null
  if (voiceMeanDb == null || musicMeanDb == null) {
    // Measurement failed — SAFE DEFAULT: the old fixed bed (≈ −12 dB).
    return { voiceMeanDb, musicMeanDb, musicBedGainDb: -12 }
  }
  // music_target = voiceMean − 18;  gain = music_target − musicMean.
  let gain = voiceMeanDb - MUSIC_BED_TARGET_BELOW_VOICE_DB - musicMeanDb
  // Clamp: keep the bed audible but always clearly secondary.
  gain = Math.max(-30, Math.min(-6, gain))
  return { voiceMeanDb, musicMeanDb, musicBedGainDb: Math.round(gain * 10) / 10 }
}

// ─── PCM-exact audio duration probe (task fix-2a, FIX 5) ───────────────────────
//
// Same technique as the voiceover route's FIX 1: decode the file to forced
// 24kHz/mono/s16le and COUNT the output bytes — s16le = 2 bytes/sample × 1
// channel × 24000 samples/sec = 48000 bytes/sec. ffprobe's format=duration on
// headerless CBR MP3 is a size÷bitrate ESTIMATE (+62ms/chunk measured), which
// made every -t/window computation inherit the client's rounded guess.
// Returns null when the decode fails so callers keep their fallback value.
/**
 * Probe the TRUE decoded duration of an audio file (seconds) by PCM-decode
 * byte counting. Exported for the video route (task fix-2a FIX 5): after the
 * voiceover is staged to disk, the server verifies the file itself instead of
 * trusting the client-supplied audioDuration. Never throws — resolves null
 * on any failure (bad path, non-audio, ffmpeg error, timeout).
 */
export function probeDecodedAudioDuration(
  filePath: string,
  timeoutMs = 30000
): Promise<number | null> {
  return new Promise((resolve) => {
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
    let settled = false
    const finish = (value: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      finish(null)
    }, timeoutMs)
    proc.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length
    })
    proc.stderr?.on('data', () => {
      /* drain — keeps ffmpeg from blocking on a full pipe */
    })
    proc.on('error', () => finish(null))
    proc.on('close', (code) => {
      // code 0 + real samples → the exact decoded duration; anything else
      // (or zero bytes) is a failure → null → caller keeps its fallback.
      finish(code === 0 && totalBytes > 0 ? totalBytes / (2 * 1 * 24000) : null)
    })
  })
}

/** Probe ONE image file's stream parameters (width,height,pix_fmt) — used by
 * the strict timeline-uniformity guard below. Null when the probe fails. */
async function probeImageParams(filePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,pix_fmt',
        '-of', 'csv=p=0',
        filePath
      ],
      { timeout: 15000 }
    )
    const line = stdout.trim().split('\n')[0] ?? ''
    return line || null
  } catch {
    return null
  }
}

/**
 * STRICT TIMELINE-UNIFORMITY GUARD (owner: "captions and video editing py
 * sakht sy sakht kam karo").
 *
 * The concat-demuxer timeline requires EVERY input JPEG to share the exact
 * same stream parameters (size + pixel format). A single mixed file — e.g. a
 * yuvj444p JPEG among yuvj420p ones (exactly what the effect chains used to
 * produce) — re-negotiates the fps filter's CFR clock mid-stream and the
 * rendered video FREEZES the picture + karaoke captions for many seconds,
 * then snaps forward: the "image stuck 10s→31s" bug. Stage A now forces
 * `-pix_fmt yuvj420p` on every normalized image; this guard VERIFIES the
 * actual files on disk (parallel probe pool) before the long encode, so any
 * future regression fails the job loudly with the offending file named
 * instead of silently shipping a frozen video.
 */
async function assertUniformInputs(
  files: string[],
  expected: string,
  label: string
): Promise<void> {
  const unique = new Set(files)
  const paths = [...unique]
  if (paths.length === 0) return

  const results = new Map<string, string | null>()
  let next = 0
  const workers = Math.min(4, Math.max(1, paths.length))
  const runProbe = async (): Promise<void> => {
    for (;;) {
      const i = next++
      if (i >= paths.length) return
      results.set(paths[i], await probeImageParams(paths[i]))
    }
  }
  await Promise.all(Array.from({ length: workers }, () => runProbe()))

  const bad: string[] = []
  for (const p of paths) {
    const params = results.get(p)
    if (params !== expected) bad.push(`${p} → ${params ?? 'unprobeable'}`)
  }
  if (bad.length > 0) {
    throw new Error(
      `Timeline uniformity check failed (${label}): ${bad.length}/${paths.length} input image(s) do not match ` +
        `the expected ${expected} stream. Mixed input parameters break the concat timeline ` +
        `(frozen image + stuck captions). First offender: ${bad[0]}`
    )
  }
}

/**
 * Phase 6 P4 — Probe the output video's geometry (width × height + codec).
 * Used to ffprobe-verify that a 4K job actually produced 3840×2160 (and a
 * 1080p job produced 1920×1080). Returns null on probe failure.
 */
async function probeVideoGeometry(
  filePath: string
): Promise<{ width: number; height: number; codec: string } | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,codec_name',
        '-of', 'json',
        filePath
      ],
      { timeout: 30000 }
    )
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ width?: number; height?: number; codec_name?: string }>
    }
    const s = parsed.streams?.[0]
    if (!s || typeof s.width !== 'number' || typeof s.height !== 'number') {
      return null
    }
    return { width: s.width, height: s.height, codec: s.codec_name ?? 'unknown' }
  } catch {
    return null
  }
}

// ─── Main assembly function ───────────────────────────────────────────────────

export interface AssembleParams {
  imageJobId: string
  imageCount: number
  audioPath: string
  audioDuration: number
  audioMime: string
  /**
   * Optional background music path (absolute). When null/undefined, the video
   * is assembled without music (existing behavior). When set, the music is
   * looped/trimmed to match the voiceover duration and ducked under the
   * voiceover using sidechain compression.
   */
  musicPath?: string | null
  /** UI label for the music source (e.g. 'calm', 'ambient', 'upbeat', 'upload'). */
  musicLabel?: string
  /**
   * Phase 5B — On-screen captions. When true, each clip gets a `drawtext`
   * overlay with its corresponding script segment. The textfile is written to
   * the job dir per-clip to avoid FFmpeg's escaping pitfalls.
   */
  captionsEnabled?: boolean
  /**
   * Phase 5B — Pre-split script segments (one per image). Used for BOTH the
   * caption text AND variable pacing (longer segments get more time). When
   * omitted or shorter than imageCount, falls back to fixed-duration pacing.
   * (When chunkTimings below are present, these are the same chunk texts and
   * the EXACT timings take precedence over proportional pacing.)
   */
  segments?: string[]
  /**
   * WORD-SYNCED TRIPLE-LOCK (2026-09): the voiceover's own chunk timings —
   * text + EXACT startMs/endMs in the merged audio, plus EXACT per-word
   * timings from Edge TTS WordBoundary metadata. When present (length ≥
   * imageCount):
   *   • clip durations = exact chunk audio windows (+ transition slack),
   *   • captions become word-by-word karaoke ASS events timed to the spoken
   *     words (buildKaraokeAss), burned per-clip in Pass 1,
   *   • image N + caption N + narration N stay locked together for the whole
   *     video — no drift, no estimation.
   */
  chunkTimings?: ChunkTiming[]
  /**
   * Phase 6 P1 — Smart Transitions. When true, Pass 2 uses FFmpeg `xfade` to
   * blend consecutive clips with content-aware transitions (gentle fade within
   * a scene, sharper slide/wipe on topic change). Default false — the legacy
   * concat-demuxer path is used otherwise.
   */
  transitionsEnabled?: boolean
  /**
   * Phase 6 P2 — Title Card. When true (and titleCardText is non-empty),
   * Pass 1 encodes a 2.5s intro clip with the first image as a blurred+darkened
   * background and the LLM-generated title text faded in centered, then Pass 2
   * prepends it to the concat/xfade chain and delays the voiceover audio by
   * TITLE_CARD_DURATION so the title card plays silently (or with music at
   * full volume when music is enabled).
   */
  titleCardEnabled?: boolean
  /** The LLM-generated title text to show on the title card. */
  titleCardText?: string
  /**
   * Phase 6 P2 — Text Highlights. When true (and textHighlights is non-empty),
   * Pass 1 burns a bold yellow text overlay onto each flagged clip (fades
   * in/out over the first ~2.5s, positioned in the upper-third so it doesn't
   * overlap with the bottom captions). Max 5 highlights per video.
   */
  textHighlightsEnabled?: boolean
  /** The LLM-identified key-moment highlights, each anchored to a segment index. */
  textHighlights?: TextHighlight[]
  /**
   * Phase 6 P3 — Outro End Card. When true (and outroCtaText is non-empty),
   * Pass 1 encodes a 3.5s outro clip with the LAST image as a blurred+darkened
   * background, "Thanks for watching" (line 1) + the LLM-generated CTA (line 2)
   * fading in centered, then Pass 2 appends it to the concat/xfade chain.
   * The voiceover audio is padded with `apad` silence through the outro, and
   * the music (if enabled) continues through the outro, fading out at the
   * very end (1.5s fade).
   */
  outroEnabled?: boolean
  /** The CTA text to show on the outro end card (line 2). */
  outroCtaText?: string
  /**
   * Phase 6 P4 — Output resolution. Default '1080p' (1920×1080). When '4k',
   * the final video is encoded at 3840×2160 — ~2-3× slower + ~4× per-clip
   * memory (~400MB peak vs ~100MB). The existing two-pass sequential
   * pipeline keeps each step memory-bounded so 4K won't OOM.
   */
  resolution?: OutputResolution
  /**
   * Rio v4 RENDER MODE (user rule 16):
   *   • 'final' (default) — full-quality render.
   *   • 'preview' — fast timeline validation: 640×360 @ 12fps, ultrafast
   *     crf 30, no effects, no music/SFX — a ~4-minute video previews in
   *     well under a minute. The user NEVER waits for a full render just to
   *     discover the timeline is wrong.
   */
  renderMode?: 'final' | 'preview'
  /**
   * V2 DOCUMENTARY ENGINE — the video's persistent PRIMARY subject (V1
   * PRIMARY_SUBJECT_PROFILE, mirrored from the image pipeline). Anchors the
   * scene director's B-roll queries so the main character stays visually
   * dominant across images AND clips (V2 requirement #7).
   */
  primarySubject?: string
}

function getImagePath(imageJobId: string, index: number): string {
  return path.join(IMAGE_DIR_ROOT, imageJobId, `${index}.jpg`)
}

export function createVideoJob(params: AssembleParams): VideoJob {
  const id = `vid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const titleOn = !!params.titleCardEnabled && typeof params.titleCardText === 'string' && params.titleCardText.trim().length > 0
  const highlightsOn =
    !!params.textHighlightsEnabled &&
    Array.isArray(params.textHighlights) &&
    params.textHighlights.length > 0
  const outroOn = !!params.outroEnabled && typeof params.outroCtaText === 'string' && params.outroCtaText.trim().length > 0
  const job: VideoJob = {
    id,
    status: 'processing',
    stage: 'preparing',
    progress: 0,
    imageCount: params.imageCount,
    audioDuration: params.audioDuration,
    imageJobId: params.imageJobId,
    kenBurnsApplied: KEN_BURNS_ENABLED,
    musicLabel: params.musicLabel,
    captionsApplied: !!params.captionsEnabled,
    wordSyncApplied:
      !!params.captionsEnabled &&
      Array.isArray(params.chunkTimings) &&
      params.chunkTimings.some((c) => Array.isArray(c.words) && (c.words?.length ?? 0) > 0),
    variablePacingApplied:
      (Array.isArray(params.segments) && params.segments.length >= params.imageCount) ||
      (Array.isArray(params.chunkTimings) && params.chunkTimings.length >= params.imageCount),
    transitionsApplied: !!params.transitionsEnabled && params.imageCount > 1,
    titleCardApplied: titleOn,
    titleCardText: titleOn ? params.titleCardText!.trim() : undefined,
    textHighlightsApplied: highlightsOn,
    textHighlightsCount: highlightsOn ? params.textHighlights!.length : 0,
    outroApplied: outroOn,
    outroCtaText: outroOn ? params.outroCtaText!.trim() : undefined,
    resolution: params.resolution === '4k' ? '4k' : '1080p',
    createdAt: Date.now()
  }
  jobs.set(id, job)
  return job
}

// ─── Two-pass FFmpeg pipeline (memory-bounded) ──────────────────────────────
//
// The original single-pass approach opens N image inputs simultaneously in
// one FFmpeg process, with a `filter_complex` of N parallel scale/pad/fade
// chains + concat. For N=25 images at 1920×1080×30fps, FFmpeg's RSS hits
// ~2.5GB and the OOM killer terminates the process.
//
// The two-pass approach:
//   Pass 1: Encode each image as a standalone 4s clip (1920×1080, 30fps,
//           h264, yuv420p, with per-segment fades). Memory per clip ≈ 100MB.
//   Pass 2: Use the concat demuxer (-f concat -safe 0 -i list.txt) to merge
//           all clips, then mux the audio. Video is COPIED (no re-encode),
//           so Pass 2 is fast (~1-2s for 25 clips) and uses minimal memory.
//
// Total memory usage is bounded by a single image encoding at any time.
// Total wall-clock time ≈ (N × ~1-2s for clip encode) + ~2s for concat.

/**
 * Pass 1: Encode a single image as a 4s silent video clip with all transforms
 * (scale, letterbox/pillarbox pad, SAR=1, fps, pixel format, fade in/out,
 * and an optional Ken Burns zoom/pan effect).
 *
 * Phase 5B — Captions: when `captionText` is provided (non-empty string),
 * a `drawtext` filter is appended to the chain so the caption is burned into
 * the clip. The text is read from a per-clip file (`captionFilePath`) to
 * avoid FFmpeg's quoting/escaping pitfalls (drawtext treats `:`, `'`, `%`,
 * `\` specially). The caption is positioned bottom-center with a thick black
 * outline so it's readable on any background.
 *
 * Phase 6 P2 — Text Highlights: when `highlightText` is provided (non-empty),
 * an ADDITIONAL drawtext filter is appended AFTER the caption drawtext, with
 * a bold yellow fill, an `alpha` expression that fades the text in/out over
 * the first ~2.5s of the clip, and a y offset of HIGHLIGHT_TOP_MARGIN (so it
 * sits in the upper-third and never overlaps with the bottom caption).
 *
 * Memory profile: one image decoded at a time + libx264 encode buffer ≈ 100MB.
 * Ken Burns is applied via `zoompan` (single image, d=1, fps=30) which emits
 * one output frame per input frame — no full-frame buffering, so memory stays
 * bounded at ~100MB peak per clip. drawtext (caption OR highlight OR both)
 * adds negligible memory (one glyph atlas + text bitmap, both small).
 */
export function buildClipEncodeArgs(
  imagePath: string,
  outPath: string,
  duration: number,
  kenBurnsVariant: KenBurnsVariant,
  captionText: string | undefined,
  captionFilePath: string | undefined,
  transitionsEnabled: boolean | undefined,
  isFirst: boolean | undefined,
  isLast: boolean | undefined,
  highlightText: string | undefined,
  highlightFilePath: string | undefined,
  geo: OutputGeometry,
  // WORD-SYNCED KARAOKE: when set, the clip gets an `ass` filter rendering
  // word-by-word caption events (exact spoken-word timing). Takes precedence
  // over the legacy drawtext caption above.
  assFilePath?: string,
  // SPEED: thread count for the libx264 encode. Default 2 (sequential mode —
  // uses both CPU cores per clip). Pass 1 in parallel mode (2 concurrent clips
  // × 1 thread each = 2 threads on 2 cores — no oversubscription).
  threads: 1 | 2 = 2
): string[] {
  const fadeOutStart = Math.max(0, duration - FADE_SECONDS).toFixed(3)
  const totalFrames = Math.max(2, Math.round(duration * geo.fps))

  // ASPECT-RATIO FIX (Issue 2a): crop-to-fill replaces the old letterbox pad.
  // Ken Burns supersampling (Issue 2b): when KB is on, cover-crop to
  // KB_SUPERSAMPLE × the geometry first, then zoompan crops within that
  // oversized frame and emits WxH — so the zoom window never upscales.
  const kbOn = !!kenBurnsVariant && KEN_BURNS_ENABLED
  // Round to EVEN dimensions — yuv420p requires them (esp. at 4K: 2160×1.28=2764.8).
  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2)
  const coverW = kbOn ? even(geo.w * KB_SUPERSAMPLE) : geo.w
  const coverH = kbOn ? even(geo.h * KB_SUPERSAMPLE) : geo.h

  let filterComplex =
    buildCoverScale(coverW, coverH) + ',' + 'setsar=1,'

  // Ken Burns (optional) — applied on the (oversized when KB) cover-cropped
  // frame. zoompan's `s=` emits the FINAL geometry (1920×1080 / 3840×2160),
  // downscaling its crop window — always sharp (see KB_SUPERSAMPLE).
  if (kbOn && kenBurnsVariant) {
    filterComplex += buildKenBurnsFilter(kenBurnsVariant, totalFrames, geo) + ','
  }

  // BLUR FIX (Issue 2b, layer 3): gentle post-resample sharpening right after
  // the last scaler (zoompan when KB is on, cover-scale otherwise). Every
  // resample softens the frame a little; sources smaller than 1920×1080
  // (z.ai AI images are 1344×768) soften MORE via upscale. A modest unsharp
  // (amount 0.35, 5×5) restores perceived crispness without visible halos.
  filterComplex += `unsharp=5:5:0.35:5:5:0.0,fps=${geo.fps},format=yuv420p`

  // Phase 6 P1 — when smart transitions are ON, the xfade filter in Pass 2
  // owns the boundary blend. So we only bake fades on the intro (first clip
  // fade-in) and outro (last clip fade-out); middle clips have NO baked fades
  // (the xfade handles both their in and out boundaries). When transitions are
  // OFF, the legacy fade-through-black is baked on every clip.
  const txOn = !!transitionsEnabled
  const bakeFadeIn = !txOn || !!isFirst
  const bakeFadeOut = !txOn || !!isLast
  const fadeParts: string[] = []
  if (bakeFadeIn) fadeParts.push(`fade=t=in:st=0:d=${FADE_SECONDS}`)
  if (bakeFadeOut) fadeParts.push(`fade=t=out:st=${fadeOutStart}:d=${FADE_SECONDS}`)
  if (fadeParts.length > 0) {
    filterComplex += ',' + fadeParts.join(',')
  }

  // Phase 5B — Caption burn-in. Applied AFTER fades so the text isn't faded
  // at clip boundaries (the caption appears immediately and disappears at
  // the cut — typical YouTube Shorts/Reels behaviour).
  // WORD-SYNCED KARAOKE (2026-09): when an ASS file is present, the `ass`
  // filter renders the word-by-word events instead — the drawtext path only
  // runs as the fallback when word timings are unavailable.
  if (assFilePath) {
    // libass renders at the OUTPUT resolution, scaling from the style's
    // PlayRes (1920×1080 → ×2 at 4K automatically).
    filterComplex += `,ass=${escapeFilterPath(assFilePath)}`
  } else if (captionText && captionText.trim() && captionFilePath) {
    filterComplex +=
      `,drawtext=` +
      `fontfile=${CAPTION_FONT_FILE}:` +
      `textfile=${captionFilePath}:` +
      `fontcolor=white:` +
      `fontsize=${CAPTION_FONT_SIZE * geo.fontScale}:` +
      `borderw=${4 * geo.fontScale}:` +
      `bordercolor=black:` +
      `shadowx=${2 * geo.fontScale}:shadowy=${2 * geo.fontScale}:shadowcolor=black@0.6:` +
      `x=(w-text_w)/2:` +
      `y=h-text_h-${CAPTION_BOTTOM_MARGIN * geo.fontScale}`
  }

  // Phase 6 P2 — Text-highlight burn-in. Applied AFTER the caption drawtext
  // (so the highlight is layered on top, never overlapped by the caption).
  // The `alpha` expression fades the highlight in over HIGHLIGHT_FADE seconds,
  // holds it until HIGHLIGHT_DURATION - HIGHLIGHT_FADE, then fades it out over
  // HIGHLIGHT_FADE seconds. After HIGHLIGHT_DURATION the alpha is 0 → the
  // drawtext is fully transparent (no visual, no CPU).
  if (highlightText && highlightText.trim() && highlightFilePath) {
    filterComplex += ',' + buildHighlightDrawtextFilter(highlightFilePath, duration, geo)
  }

  const args = [
    '-y', '-hide_banner',
    // When using zoompan, we MUST set the input framerate so that `on` (output
    // frame counter) advances at the configured fps and the zoom expression
    // reaches its target value exactly at the end of the clip.
    '-framerate', String(geo.fps),
    '-loop', '1',
    '-t', duration.toFixed(3),
    '-i', imagePath,
    '-vf', filterComplex,
    // SMART-CUT (Issue 1): force keyframes at the exact frame boundaries where
    // Pass 2's stream-copy cuts land (0.5s in from each end). Without an IDR
    // at the cut point, `-ss … -c copy` snaps to the NEXT keyframe and the
    // timeline drifts. Frame-exact: kfTailTime = (round(dur×fps)−round(T×fps))/fps.
    ...(transitionsEnabled
      ? ['-force_key_frames', `0.500,${(Math.max(1, Math.round(duration * geo.fps) - Math.round(TRANSITION_DURATION * geo.fps)) / geo.fps).toFixed(6)}`]
      : []),
    '-c:v', 'libx264',
    // SPEED: 1080p uses veryfast (~2× faster than medium, visually lossless at
    // CRF 23 for photo slideshows); 4K keeps medium (better per-pixel quality,
    // smaller files at 4× the pixel count).
    '-preset', geo.fontScale > 1 ? 'medium' : 'veryfast',
    // 4K has 4× the pixels — use a slightly lower CRF to keep the bitrate
    // reasonable (~25Mbps for 4K vs ~8Mbps for 1080p at CRF 23). Same visual
    // quality per pixel; just larger file.
    '-crf', geo.fontScale > 1 ? '24' : '23',
    '-pix_fmt', 'yuv420p',
    // SPEED: explicit -threads param. Sequential mode = 2 (uses both CPU
    // cores per clip). Parallel Pass 1 mode = 1 (avoids oversubscription
    // when 2 clips encode simultaneously: 2 clips × 1 thread = 2 threads).
    '-threads', String(threads),
    '-r', String(geo.fps),
    '-an', // no audio (added in Pass 2)
    '-movflags', '+faststart',
    outPath
  ]
  return args
}

/**
 * Phase 6 P2 — Build the drawtext filter string for a key-moment highlight.
 *
 * The text is read from a per-clip file (same pattern as the caption textfile
 * — avoids FFmpeg's quoting/escaping pitfalls). Style:
 *   - Bold sans-serif (DejaVu Sans Bold), large (72px), yellow fill.
 *   - Thick black border + drop shadow for readability on any background.
 *   - Centered horizontally, positioned in the upper-third (y=100) so it never
 *     overlaps with the bottom captions.
 *   - The `alpha` expression fades the text in over HIGHLIGHT_FADE seconds,
 *     holds at full opacity until HIGHLIGHT_DURATION - HIGHLIGHT_FADE, then
 *     fades out over HIGHLIGHT_FADE seconds. After HIGHLIGHT_DURATION the
 *     alpha is 0 → the drawtext is fully transparent (no visual cost).
 *
 * The alpha expression is a piecewise-linear function of `t` (current time in
 * seconds) clamped to [0, 1]:
 *   if t < fade           → t/fade                       (fade-in ramp)
 *   if t < show - fade     → 1                            (full opacity hold)
 *   if t < show            → (show - t)/fade              (fade-out ramp)
 *   else                   → 0                            (off)
 *
 * We use FFmpeg's ternary `if(COND, A, B)` syntax. The `show` duration is
 * clamped to `min(HIGHLIGHT_DURATION, clipDuration - HIGHLIGHT_FADE)` so the
 * fade-out always completes within the clip (never gets clipped mid-fade).
 */
function buildHighlightDrawtextFilter(highlightFilePath: string, clipDuration: number, geo: OutputGeometry): string {
  const show = Math.min(HIGHLIGHT_DURATION, Math.max(HIGHLIGHT_FADE * 2, clipDuration - HIGHLIGHT_FADE))
  const fade = HIGHLIGHT_FADE
  // alpha piecewise: 0→1 over [0,fade], 1 over [fade, show-fade], 1→0 over [show-fade, show], 0 after.
  const alphaExpr =
    `if(lt(t,${fade}),t/${fade},if(lt(t,${show - fade}),1,if(lt(t,${show}),(${show}-t)/${fade},0)))`
  return (
    `drawtext=` +
    `fontfile=${HIGHLIGHT_FONT_FILE}:` +
    `textfile=${highlightFilePath}:` +
    `fontcolor=yellow:` +
    `fontsize=${HIGHLIGHT_FONT_SIZE * geo.fontScale}:` +
    `borderw=${4 * geo.fontScale}:` +
    `bordercolor=black@0.85:` +
    `shadowx=${2 * geo.fontScale}:shadowy=${2 * geo.fontScale}:shadowcolor=black@0.6:` +
    `x=(w-text_w)/2:` +
    `y=${HIGHLIGHT_TOP_MARGIN * geo.fontScale}:` +
    `alpha='${alphaExpr}'`
  )
}

/**
 * Phase 6 P2 — Build the FFmpeg args for the TITLE CARD clip.
 *
 * Layout:
 *   - Single input image (the first image of the video).
 *   - Filter chain:
 *       scale+pad to 1920×1080 → heavy boxblur → dark overlay (drawbox) →
 *       fps+format → drawtext with the LLM-generated title (fontfile from
 *       a textfile, large bold sans-serif white text, centered, with an
 *       `alpha` expression that fades the title in over
 *       TITLE_CARD_TEXT_FADE_IN seconds and holds at full opacity).
 *   - Output: 1920×1080, 30fps, h264, yuv420p, NO audio (muxed in Pass 2).
 *
 * Memory profile: identical to a regular image clip encode (~100MB peak) —
 * no full-frame buffering because the chain is single-pass per-frame. The
 * boxblur uses FFmpeg's separable implementation (O(radius*w*h) per frame)
 * which is bounded by the blur radius (20) — small.
 *
 * The title card does NOT bake fade-in/fade-out on the BACKGROUND (just the
 * text) so the darkened image is steady throughout the 2.5s intro — the
 * Pass 2 xfade/concat handles the visual transition into clip 0.
 */
function buildTitleCardArgs(
  imagePath: string,
  outPath: string,
  duration: number,
  titleTextFilePath: string,
  geo: OutputGeometry
): string[] {
  const alphaExpr = `if(lt(t,${TITLE_CARD_TEXT_FADE_IN}),t/${TITLE_CARD_TEXT_FADE_IN},1)`
  const filterComplex =
    // ASPECT-RATIO FIX (Issue 2a): crop-to-fill (no letterbox) — the blurred
    // background now fills the whole frame.
    buildCoverScale(geo.w, geo.h) + ',' +
    'setsar=1,' +
    // Heavy blur on the background image — so the title text is readable.
    `boxblur=${TITLE_CARD_BLUR_RADIUS}:1,` +
    // Dark overlay (semi-transparent black rectangle over the whole frame).
    `drawbox=0:0:${geo.w}:${geo.h}:color=black@${TITLE_CARD_DARKEN_ALPHA}:t=fill,` +
    `fps=${geo.fps},format=yuv420p,` +
    // Title text — large bold white, centered, fade-in.
    `drawtext=` +
    `fontfile=${TITLE_CARD_FONT_FILE}:` +
    `textfile=${titleTextFilePath}:` +
    `fontcolor=white:` +
    `fontsize=${TITLE_CARD_FONT_SIZE * geo.fontScale}:` +
    `borderw=${5 * geo.fontScale}:` +
    `bordercolor=black@0.9:` +
    `shadowx=${3 * geo.fontScale}:shadowy=${3 * geo.fontScale}:shadowcolor=black@0.7:` +
    `x=(w-text_w)/2:` +
    `y=(h-text_h)/2:` +
    `alpha='${alphaExpr}'`

  return [
    '-y', '-hide_banner',
    '-framerate', String(geo.fps),
    '-loop', '1',
    '-t', duration.toFixed(3),
    '-i', imagePath,
    '-vf', filterComplex,
    // SMART-CUT (Issue 1): force keyframes at the stream-copy cut points
    // (0.5s in from each end) — the title card participates in xfade
    // boundaries. Harmless extra IDR (~50KB) when transitions are OFF.
    '-force_key_frames',
    `0.500,${(Math.max(1, Math.round(duration * geo.fps) - Math.round(TRANSITION_DURATION * geo.fps)) / geo.fps).toFixed(6)}`,
    '-c:v', 'libx264',
    // SPEED: 1080p uses veryfast (~2× faster than medium); 4K keeps medium.
    '-preset', geo.fontScale > 1 ? 'medium' : 'veryfast',
    '-crf', geo.fontScale > 1 ? '24' : '23',
    '-pix_fmt', 'yuv420p',
    // SPEED: explicit -threads 2 (uses both CPU cores per clip encode).
    '-threads', '2',
    '-r', String(geo.fps),
    '-an',
    '-movflags', '+faststart',
    outPath
  ]
}

/**
 * Phase 6 P3 — Build the FFmpeg args for the OUTRO END CARD clip.
 *
 * Layout (mirrors the title card for symmetry, but at the END of the video):
 *   - Single input image (the LAST image of the video).
 *   - Filter chain:
 *       scale+pad to 1920×1080 → heavy boxblur → dark overlay (drawbox) →
 *       fps+format → TWO drawtext filters:
 *         (1) "Thanks for watching"  — line 1, above center, larger font
 *         (2) LLM-generated CTA      — line 2, below center, slightly smaller
 *       Both share the SAME alpha expression: fade in over the first
 *       OUTRO_TEXT_FADE_IN seconds, hold at full opacity, fade out over the
 *       last OUTRO_TEXT_FADE_OUT seconds (subtle, non-flashy per spec).
 *   - Output: 1920×1080, 30fps, h264, yuv420p, NO audio (muxed in Pass 2).
 *
 * Memory profile: identical to a regular image clip + the title card (~100MB
 * peak) — single image, single pass, no full-frame buffering. Two drawtext
 * filters add only the glyph atlas + text bitmaps (small).
 *
 * The outro does NOT bake fade-in/fade-out on the BACKGROUND (just the text)
 * so the darkened image is steady throughout the 3.5s — the Pass 2 xfade
 * (transition='fade') handles the visual blend from the last clip.
 */
function buildOutroArgs(
  imagePath: string,
  outPath: string,
  duration: number,
  thanksTextFilePath: string,
  ctaTextFilePath: string,
  geo: OutputGeometry
): string[] {
  // Shared alpha expression for both text lines.
  //   if t < FADE_IN:       alpha = t / FADE_IN          (fade in 0→1)
  //   else if t > FADE_OUT_START: alpha = max(0, 1 - (t - FADE_OUT_START) / FADE_OUT)  (fade out 1→0)
  //   else:                 alpha = 1                     (full opacity)
  const fadeInEnd = OUTRO_TEXT_FADE_IN
  const fadeOutStart = Math.max(fadeInEnd, duration - OUTRO_TEXT_FADE_OUT)
  const alphaExpr =
    `if(lt(t,${fadeInEnd.toFixed(3)}),t/${fadeInEnd.toFixed(3)},` +
    `if(gt(t,${fadeOutStart.toFixed(3)}),` +
    `max(0,1-(t-${fadeOutStart.toFixed(3)})/${OUTRO_TEXT_FADE_OUT.toFixed(3)}),1))`

  const lineGap = OUTRO_LINE_GAP * geo.fontScale
  const filterComplex =
    // ASPECT-RATIO FIX (Issue 2a): crop-to-fill (no letterbox).
    buildCoverScale(geo.w, geo.h) + ',' +
    'setsar=1,' +
    // Heavy blur on the background image — so the text is readable.
    `boxblur=${OUTRO_BLUR_RADIUS}:1,` +
    // Dark overlay (slightly darker than title for "end" feel).
    `drawbox=0:0:${geo.w}:${geo.h}:color=black@${OUTRO_DARKEN_ALPHA}:t=fill,` +
    `fps=${geo.fps},format=yuv420p,` +
    // Line 1: "Thanks for watching" — above center.
    `drawtext=` +
    `fontfile=${OUTRO_FONT_FILE}:` +
    `textfile=${thanksTextFilePath}:` +
    `fontcolor=white:` +
    `fontsize=${OUTRO_LINE1_FONT_SIZE * geo.fontScale}:` +
    `borderw=${4 * geo.fontScale}:` +
    `bordercolor=black@0.88:` +
    `shadowx=${2 * geo.fontScale}:shadowy=${2 * geo.fontScale}:shadowcolor=black@0.65:` +
    `x=(w-text_w)/2:` +
    `y=(h/2)-(text_h)-${lineGap}:` +
    `alpha='${alphaExpr}',` +
    // Line 2: LLM-generated CTA — below center, slightly smaller.
    `drawtext=` +
    `fontfile=${OUTRO_FONT_FILE}:` +
    `textfile=${ctaTextFilePath}:` +
    `fontcolor=white:` +
    `fontsize=${OUTRO_LINE2_FONT_SIZE * geo.fontScale}:` +
    `borderw=${3 * geo.fontScale}:` +
    `bordercolor=black@0.88:` +
    `shadowx=${2 * geo.fontScale}:shadowy=${2 * geo.fontScale}:shadowcolor=black@0.65:` +
    `x=(w-text_w)/2:` +
    `y=(h/2)+${lineGap}:` +
    `alpha='${alphaExpr}'`

  return [
    '-y', '-hide_banner',
    '-framerate', String(geo.fps),
    '-loop', '1',
    '-t', duration.toFixed(3),
    '-i', imagePath,
    '-vf', filterComplex,
    // SMART-CUT (Issue 1): force keyframes at the stream-copy cut points —
    // the outro participates in the last xfade boundary.
    '-force_key_frames',
    `0.500,${(Math.max(1, Math.round(duration * geo.fps) - Math.round(TRANSITION_DURATION * geo.fps)) / geo.fps).toFixed(6)}`,
    '-c:v', 'libx264',
    // SPEED: 1080p uses veryfast (~2× faster than medium); 4K keeps medium.
    '-preset', geo.fontScale > 1 ? 'medium' : 'veryfast',
    '-crf', geo.fontScale > 1 ? '24' : '23',
    '-pix_fmt', 'yuv420p',
    // SPEED: explicit -threads 2 (uses both CPU cores per clip encode).
    '-threads', '2',
    '-r', String(geo.fps),
    '-an',
    '-movflags', '+faststart',
    outPath
  ]
}

// ─── Ken Burns Effect (Phase 5A) ────────────────────────────────────────────────
//
// Varies the zoom/pan direction per-clip so the motion pattern doesn't repeat.
// Deterministic by clip index — reproducible across runs.
//
// Implementation notes:
//   - zoompan with `d=1` emits one output per input frame; `on` is the
//     monotonic output frame counter (0 .. totalFrames-1).
//   - With `-framerate 30 -loop 1 -t <dur> -i img`, the input provides
//     exactly `totalFrames = dur*30` frames, so `on` covers the whole clip.
//   - z, x, y are expressions evaluated per output frame.
//   - For panning to be possible, z must be > 1 (so there's "extra" image
//     area to pan within). We keep z constant at KB_MAX_ZOOM for pan-only
//     variants and ramp z between 1.0 and KB_MAX_ZOOM for zoom variants.
//   - All expressions are wrapped in single quotes inside the filter chain;
//     the zoompan options themselves are colon-separated.

export type KenBurnsVariant =
  | 'zoom-in'
  | 'zoom-out'
  | 'pan-right'
  | 'pan-left'
  | 'pan-up'
  | 'pan-down'
  | 'zoom-in-pan-right'
  | 'zoom-out-pan-left'

const KB_VARIANTS: KenBurnsVariant[] = [
  'zoom-in',
  'pan-right',
  'zoom-out',
  'pan-left',
  'zoom-in-pan-right',
  'pan-down',
  'zoom-out-pan-left',
  'pan-up'
]

function getKenBurnsVariant(clipIndex: number): KenBurnsVariant {
  return KB_VARIANTS[clipIndex % KB_VARIANTS.length]
}

/**
 * Build the zoompan filter string for the given variant. The expressions are
 * parameterised by `totalFrames` so that the motion completes exactly over
 * the clip duration.
 *
 * Convention for centered x/y when zooming:
 *   x = iw/2 - (iw/zoom)/2 = (iw - iw/zoom) / 2  → center the zoomed view
 *   y = ih/2 - (ih/zoom)/2 = (ih - ih/zoom) / 2  → center the zoomed view
 *
 * For panning, the x/y range is [0, iw - iw/zoom] (the slack left over by the
 * zoom). We move within this range using `on/totalFrames` as the [0..1]
 * progress.
 */
function buildKenBurnsFilter(variant: KenBurnsVariant, totalFrames: number, geo: OutputGeometry): string {
  const zMax = KB_MAX_ZOOM.toFixed(4)
  const t = totalFrames
  // Centered (x, y) expressions — keep the zoomed region in the middle of
  // the source frame.
  const cx = '(iw-iw/zoom)/2'
  const cy = '(ih-ih/zoom)/2'
  // End-of-range expressions for panning — clamped via min() so we never
  // exceed the slack available at the current zoom level.
  const xEnd = 'iw-iw/zoom'
  const yEnd = 'ih-ih/zoom'

  // Common zoompan options: d=1 (one output per input frame), fps from geo,
  // output size from geo (1920x1080 at 1080p, 3840x2160 at 4K).
  const common = `:d=1:fps=${geo.fps}:s=${geo.w}x${geo.h}`

  // Note: ffmpeg expressions inside zoompan must use single quotes for the
  // whole z=... value, and the entire filter chain is comma-separated. We
  // build the inner expression with the values above.
  switch (variant) {
    case 'zoom-in':
      // Zoom 1.0 → zMax, centered.
      return `zoompan=z='1+(${zMax}-1)*on/${t}':x='${cx}':y='${cy}'${common}`

    case 'zoom-out':
      // Zoom zMax → 1.0, centered.
      return `zoompan=z='${zMax}-(${zMax}-1)*on/${t}':x='${cx}':y='${cy}'${common}`

    case 'pan-right':
      // Constant zoom, pan from left (x=0) to right (x=xEnd).
      return `zoompan=z='${zMax}':x='${xEnd}*on/${t}':y='${cy}'${common}`

    case 'pan-left':
      // Constant zoom, pan from right (x=xEnd) to left (x=0).
      return `zoompan=z='${zMax}':x='${xEnd}*(1-on/${t})':y='${cy}'${common}`

    case 'pan-up':
      // Constant zoom, pan from bottom (y=yEnd) to top (y=0).
      return `zoompan=z='${zMax}':x='${cx}':y='${yEnd}*(1-on/${t})'${common}`

    case 'pan-down':
      // Constant zoom, pan from top (y=0) to bottom (y=yEnd).
      return `zoompan=z='${zMax}':x='${cx}':y='${yEnd}*on/${t}'${common}`

    case 'zoom-in-pan-right':
      // Zoom 1.0 → zMax while panning right. As zoom grows, xEnd shrinks
      // (because iw/zoom grows), so we clamp x to the current xEnd.
      return `zoompan=z='1+(${zMax}-1)*on/${t}':x='min((${xEnd})*on/${t},iw-iw/zoom)':y='${cy}'${common}`

    case 'zoom-out-pan-left':
      // Zoom zMax → 1.0... wait — at z=1.0 there's no pan slack. So we ramp
      // from z=zMax+0.03 down to zMax-0.03, keeping a small but constant pan
      // budget, while panning left.
      // (We avoid z=1 entirely so panning stays valid throughout.)
      return `zoompan=z='${zMax}+0.03-0.06*on/${t}':x='min((${xEnd})*(1-on/${t}),iw-iw/zoom)':y='${cy}'${common}`

    default: {
      // Exhaustive guard — TypeScript will error if a variant is unhandled.
      const _exhaustive: never = variant
      return _exhaustive
    }
  }
}

// ── FINAL AUDIO MUX + AUDIO QUALITY CONTROL (production rules #13-16) ──────
//
// One shared wrapper for every final-mux site: it MEASURES both sources
// (narration + music), builds the narration-dominant graph with the computed
// bed gain, muxes, then QC's the finished mix (volumedetect on the OUTPUT —
// intelligibility support levels + clipping). If the mix clipped, ONE bounded
// re-mux runs with the bed a further 3 dB down. Never loops more than twice.

async function muxFinalAudio(
  job: VideoJob,
  listPath: string,
  audioPath: string,
  outputPath: string,
  totalDuration: number,
  musicPath: string | null | undefined,
  audioDelay: number,
  outroDuration: number,
  onProgress?: (secondsEncoded: number) => void,
  /** V2 SOUND DESIGN (requirement #16): procedural ambience windows, Level 2
   *  (above the music bed, under the narration, sidechain-ducked by the
   *  voice). At most 2 windows; empty = no ambience. */
  sfx?: SfxWindow[]
): Promise<void> {
  // ── Measure (rule #15: adaptive, never one blind fixed number) ──
  const ducking = await computeMusicDucking(audioPath, musicPath)
  job.audioQc = {
    voiceMeanDb: ducking.voiceMeanDb ?? undefined,
    musicMeanDb: ducking.musicMeanDb ?? undefined,
    musicBedGainDb: ducking.musicBedGainDb ?? undefined
  }
  if (ducking.musicBedGainDb != null) {
    console.log(
      `[video] Job ${job.id}: narration-dominant mix — voice ${ducking.voiceMeanDb?.toFixed(1)} dB mean, music ${ducking.musicMeanDb?.toFixed(1)} dB mean → bed gain ${ducking.musicBedGainDb.toFixed(1)} dB (ducks further under speech; limiter −1 dBFS).`
    )
  }

  let bedGain: number | null = ducking.musicBedGainDb
  for (let pass = 0; ; pass++) {
    const args = buildConcatArgs(
      listPath,
      audioPath,
      outputPath,
      totalDuration,
      musicPath,
      audioDelay,
      outroDuration,
      bedGain,
      sfx
    )
    await runFFmpeg(args, onProgress)

    // ── AUDIO QC (rule #16): measure the finished mix ──
    const out = await probeVolumeDb(outputPath)
    if (out?.meanDb != null) job.audioQc.finalMeanDb = out.meanDb
    if (out?.maxDb != null) job.audioQc.finalMaxDb = out.maxDb
    const clipped = out != null && out.maxDb != null && out.maxDb > -0.05
    job.audioQc.clipped = clipped
    if (!clipped) {
      if (pass > 0) job.audioQc.fixed = true
      console.log(
        `[video] Job ${job.id}: audio QC PASS — final mix mean ${out?.meanDb?.toFixed(1) ?? '?'} dB, peak ${out?.maxDb?.toFixed(1) ?? '?'} dB (no clipping; narration dominant).`
      )
      return
    }
    // Clipped despite the limiter (or the no-music path) — ONE bounded fix.
    if (pass >= 1 || !musicPath || bedGain == null) {
      job.audioQc.fixed = pass > 0 ? true : undefined
      console.warn(
        `[video] Job ${job.id}: audio QC — mix still measures peak ${out?.maxDb?.toFixed(1) ?? '?'} dB after the bounded fix; keeping the render (limiter active).`
      )
      return
    }
    bedGain = Math.max(-40, bedGain - 3)
    job.audioQc.musicBedGainDb = bedGain
    job.audioQc.fixed = true
    console.warn(
      `[video] Job ${job.id}: audio QC — clipping detected (peak ${out.maxDb?.toFixed(1)} dB) → re-muxing once with the music bed 3 dB lower (${bedGain} dB).`
    )
  }
}

/**
 * Pass 2: Concatenate all pre-rendered clips + mux the audio in.
 *
 * Uses the concat demuxer (-f concat -safe 0 -i list.txt) which streams the
 * clips sequentially rather than buffering them all in memory. The video
 * stream is COPIED (no re-encode) — only the audio is encoded (AAC).
 *
 * NARRATION-DOMINANT MIX (production rules #13-16): when `musicPath` is
 * provided, the music is added as a third input (looped infinitely at the
 * demuxer level via `-stream_loop -1` — no buffer memory) and mixed like a
 * professional documentary bed:
 *   - The music leg first gets a MEASURED bed gain (`musicGainDb`, computed
 *     by computeMusicDucking from the actual loudness of both files) so the
 *     bed sits clearly below the narration — never one blind fixed number.
 *   - The voiceover is the sidechain key: VOICE DETECTED → MUSIC DUCKS
 *     (sidechaincompress, ratio 6, no makeup boost); VOICE ENDS → the bed
 *     rises back to its measured level (music may rise slightly).
 *   - Mix: voice @ 1.0 + ducked music @ 1.0 (the level is set by the measured
 *     bed gain, not by an amix weight).
 *   - A −1 dBFS look-ahead limiter on the final mix guarantees no clipping.
 *   - Final fade-out (1s / 1.5s with outro) on the MUSIC leg only, before
 *     amix — so the fade can never duck the narration itself (task fix-2a
 *     FIX 4: fading the mixed output used to silence the last ~1-1.5s of
 *     spoken words whenever no outro followed the voiceover).
 *
 * Phase 6 P2 — when `audioDelay > 0` (the title card is enabled), the voiceover
 * audio is delayed by `audioDelay` seconds via the `adelay` filter so the title
 * card plays with the music bed at the start of the video (the sidechain
 * compressor only ducks when voice is active, so the title card intro keeps
 * the full bed). The `-t` flag is extended to `audioDuration + audioDelay` so
 * the muxed output covers the title card + the full voiceover.
 */
/** V2 SOUND DESIGN — one lavfi input + shaping chain per ambience window
 *  (requirement #16). Procedural, zero-asset, always available: brown noise
 *  low-passed + tremolo = stadium crowd murmur; white noise band-passed =
 *  rain; pink noise slow-tremolo = wind. Levels sit ABOVE the music bed but
 *  UNDER the narration, and the voice sidechain-duck them like the music
 *  (audio priority rules #17-18). */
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

/** Base gain of an ambience bed (dB) — above the music bed (voice −12 dB),
 *  under the narration, further sidechain-ducked by the voice (~8-12 dB more
 *  while the narrator speaks). */
const SFX_BASE_GAIN_DB = -24

export function buildConcatArgs(
  listPath: string,
  audioPath: string,
  outPath: string,
  totalDuration: number,
  musicPath?: string | null,
  audioDelay: number = 0,
  outroDuration: number = 0,
  /** Measured music bed gain in dB (computeMusicDucking). Null/undefined →
   *  a safe −12 dB default. */
  musicGainDb?: number | null,
  /** V2 procedural ambience windows (at most 2, pre-clamped by the caller). */
  sfx?: SfxWindow[]
): string[] {
  const sfxList = (sfx ?? []).filter((w) => w.kind !== 'none' && w.endSec - w.startSec >= 2).slice(0, 2)
  const baseArgs = [
    '-y', '-hide_banner',
    '-f', 'concat',
    '-safe', '0',
    '-i', listPath,    // input 0: video clips (concatenated)
    '-i', audioPath    // input 1: voiceover
  ]

  // Phase 6 P3 — when the outro is enabled, we use a slightly longer fade-out
  // (1.5s) for a graceful end. Without the outro, keep the existing 1s fade.
  const fadeOutDuration = outroDuration > 0 ? 1.5 : 1
  // The fade-out is anchored to the END of the output (the actual video stream
  // duration, which includes the title card + voiceover + outro).
  const fadeOutStart = Math.max(0, totalDuration - fadeOutDuration).toFixed(3)

  // Phase 6 P3 — the voice chain needs `apad=whole_dur=totalDuration` when
  // the outro is enabled, so the voiceover audio stream is padded with
  // silence through the outro (matching the video length). Without the outro,
  // apad is skipped (the voice naturally ends at totalDuration).
  const needsDelay = audioDelay > 0
  const needsPad = outroDuration > 0
  const needsVoiceChain = needsDelay || needsPad

  if (musicPath) {
    // input 2: background music — loop infinitely at demuxer level (memory-free).
    // We rely on `-t totalDuration` to terminate (when outro is on, `-shortest`
    // is omitted because the looped music is infinite; when outro is off, we
    // keep `-shortest` as a safety cap).
    baseArgs.push('-stream_loop', '-1', '-i', musicPath)
    // Ambience inputs 3+ (lavfi) — AFTER music so the graph indices stay
    // stable (0=video, 1=voice, 2=music, 3..=ambience).
    for (const w of sfxList) {
      baseArgs.push('-f', 'lavfi', '-i', sfxLavfiInput(w.kind, totalDuration))
    }

    // Build the audio filter graph (narration-dominant mix — rules #13-16).
    //
    //   [1:a] is the voiceover (the sidechain key — the PRIMARY audio).
    //   [2:a] is the music (the SECONDARY bed — measured gain + ducking).
    //
    // Voice chain (ALWAYS when music is present):
    //   [1:a] --> adelay(delay)  [title card — silent intro, when enabled]
    //         --> apad(whole_dur=totalDuration)  [pad to the full timeline]
    //         --> asplit=2 --> [v1] (sidechain key) + [v2] (mix input)
    //
    // Music chain:
    //   [2:a] --> volume(measured bed gain dB)
    //         --> sidechaincompress(key=[v1], ratio 6, NO makeup boost)
    //         --> afade(out, fadeOutStart)  --> [duck]
    //
    // Mix + safety:
    //   [v2][duck] --> amix(inputs=2, duration=first, 1.0/1.0)
    //              --> alimiter(-1 dBFS ceiling) --> [aout]
    //
    // The MEASURED bed gain (computeMusicDucking — volumedetect on both real
    // files) replaces the old blind `weights=1 0.55` + makeup=2.5 boost: the
    // bed sits ~12 dB under the narration between phrases, and ducks a
    // further ~6-12 dB while the narrator actually speaks → speech separation
    // lands in the 15-25 dB window. The fade-out lives on the MUSIC leg only
    // (task fix-2a FIX 4: fading the mixed output used to silence the last
    // ~1-1.5s of spoken words). The voice leg is apad'd to totalDuration
    // whenever music is present, so amix's duration=first (voice) runs the
    // full timeline while the looped, faded music carries the tail. The
    // look-ahead limiter guarantees the final mix can never clip.
    const delayMs = Math.round(audioDelay * 1000)
    const bedGain =
      typeof musicGainDb === 'number' && Number.isFinite(musicGainDb)
        ? Math.max(-40, Math.min(0, musicGainDb))
        : -12
    // Build the voice filter chain. FFmpeg filter graph syntax is:
    //   [input]filter1,filter2,...[output]
    // The input label has NO comma after it, filters are comma-separated,
    // and the output label attaches directly to the LAST filter. (Using
    // parts.join(',') with the input label as a "part" would insert a
    // spurious comma after [1:a], which FFmpeg parses as an empty filter
    // name → "Filter not found" error.)
    const chainParts: string[] = []
    if (needsDelay) {
      // adelay takes per-channel delays in ms, separated by `|`. For stereo
      // (the common case) we delay both channels by the same amount.
      chainParts.push(`adelay=${delayMs}|${delayMs}`)
    }
    // apad ALWAYS when music is present (was: outro-only). The padded voice
    // ends exactly at totalDuration, so amix duration=first bounds the mix to
    // the full video length; the padded tail is real silence, never speech.
    chainParts.push(`apad=whole_dur=${totalDuration.toFixed(3)}`)
    // asplit clones the (delayed+padded) voice into [v1] (sidechain key)
    // + [v2] (mix input) — FFmpeg auto-clones INPUT pads but NOT filter
    // outputs, so we need the explicit asplit before referencing [v1]/[v2].
    // V2 SFX: a third clone [v3] keys the ambience compressor.
    chainParts.push(sfxList.length > 0 ? 'asplit=3[v1][v2][v3]' : 'asplit=2[v1][v2]')
    const filters: string[] = [
      `[1:a]${chainParts.join(',')}`,
      // Music (2:a): measured bed gain first (its own labeled pad — the
      // sidechain compressor below needs TWO labeled inputs), then sidechain
      // ducking (voice active = compress; voice silent = bed returns; NO
      // makeup boost — the old makeup=2.5 used to push the bed back up over
      // the narrator) → tail fade. The voice never passes through afade, so
      // the final spoken words are never attenuated.
      `[2:a]volume=${bedGain}dB[bgm]`,
      `[bgm][v1]sidechaincompress=threshold=0.05:ratio=6:attack=0.02:release=0.4:makeup=1,afade=t=out:st=${fadeOutStart}:d=${fadeOutDuration}[duck]`
    ]
    // V2 SOUND DESIGN: shape each ambience to its scene window, then duck it
    // under the narration with the voice as the sidechain key (Level 2 —
    // above the music bed, always under the narrator). The final mix gains a
    // third amix input; duration=first (the padded voice) still bounds it.
    let mixInputs = '[v2][duck]'
    let mixCount = 2
    if (sfxList.length > 0) {
      let fxBuffers: string[] = []
      sfxList.forEach((w, wi) => {
        const inIdx = 3 + wi // inputs 3.. follow music
        const winLen = Math.max(2, w.endSec - w.startSec)
        const fadeD = Math.min(1.5, winLen / 4)
        filters.push(
          `[${inIdx}:a]${sfxShaping(w.kind)},volume=${SFX_BASE_GAIN_DB}dB,` +
            `atrim=start=${Math.max(0, w.startSec).toFixed(3)}:end=${Math.min(totalDuration, w.endSec).toFixed(3)},` +
            `asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fadeD.toFixed(2)},afade=t=out:st=${Math.max(0, winLen - fadeD).toFixed(2)}:d=${fadeD.toFixed(2)}[fx${wi}]`
        )
        fxBuffers.push(`[fx${wi}]`)
      })
      if (fxBuffers.length === 2) {
        filters.push(`${fxBuffers[0]}${fxBuffers[1]}amix=inputs=2:duration=shortest:dropout_transition=0:weights=1 1:normalize=0[fxmix]`)
        fxBuffers = ['[fxmix]']
      }
      filters.push(
        `${fxBuffers[0]}[v3]sidechaincompress=threshold=0.03:ratio=8:attack=0.01:release=0.3:makeup=1[sfxduck]`
      )
      mixInputs = '[v2][duck][sfxduck]'
      mixCount = 3
    }
    // Mix voice + faded ducked music (+ ducked ambience) at their set levels
    // (weights 1 — the measured bed gain above owns the music level), then a
    // −1 dBFS look-ahead limiter so the summed output can never clip.
    // duration=first = end the mix when the FIRST input (the padded voice)
    // ends — at totalDuration, so the music rides through the tail and ends
    // with the -t cap exactly where its fade completes.
    filters.push(
      `${mixInputs}amix=inputs=${mixCount}:duration=first:weights=${Array(mixCount).fill(1).join(' ')}:normalize=0,alimiter=level_in=1:level_out=1:limit=0.891:attack=5:release=50:level=disabled[aout]`
    )
    const filterComplex = filters.join(';')

    baseArgs.push(
      '-filter_complex', filterComplex,
      '-map', '0:v',         // video stream from concat (copied, not re-encoded)
      '-map', '[aout]',     // mixed audio
      '-c:v', 'copy',       // stream copy — no re-encode, minimal memory
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      // When the outro is enabled, omit `-shortest` (the looped music is
      // infinite; -t totalDuration caps the output). Without the outro, keep
      // `-shortest` (existing behaviour — both inputs end at totalDuration).
      ...(needsPad ? [] : ['-shortest']),
      '-t', totalDuration.toFixed(3),
      '-movflags', '+faststart',
      outPath
    )
  } else {
    // No music — voiceover (+ V2 ambience) is the audio. Ambience inputs are
    // 2+ here (0=video, 1=voice, 2..=ambience — no music input exists).
    for (const w of sfxList) {
      baseArgs.push('-f', 'lavfi', '-i', sfxLavfiInput(w.kind, totalDuration))
    }
    if (sfxList.length > 0) {
      // V2 SOUND DESIGN without music: the ambience still ducks under the
      // narration (voice sidechain), and the same limiter protects the mix.
      const delayMs = Math.round(audioDelay * 1000)
      const voiceParts: string[] = []
      if (needsDelay) voiceParts.push(`adelay=${delayMs}|${delayMs}`)
      voiceParts.push(`apad=whole_dur=${totalDuration.toFixed(3)}`)
      voiceParts.push('asplit=2[v1][v2]')
      const filters: string[] = [`[1:a]${voiceParts.join(',')}`]
      const fxBuffers: string[] = []
      sfxList.forEach((w, wi) => {
        const inIdx = 2 + wi // music is absent; ambience starts at input 2
        const winLen = Math.max(2, w.endSec - w.startSec)
        const fadeD = Math.min(1.5, winLen / 4)
        filters.push(
          `[${inIdx}:a]${sfxShaping(w.kind)},volume=${SFX_BASE_GAIN_DB}dB,` +
            `atrim=start=${Math.max(0, w.startSec).toFixed(3)}:end=${Math.min(totalDuration, w.endSec).toFixed(3)},` +
            `asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fadeD.toFixed(2)},afade=t=out:st=${Math.max(0, winLen - fadeD).toFixed(2)}:d=${fadeD.toFixed(2)}[fx${wi}]`
        )
        fxBuffers.push(`[fx${wi}]`)
      })
      let fxBuf: string
      if (fxBuffers.length === 2) {
        filters.push(`${fxBuffers[0]}${fxBuffers[1]}amix=inputs=2:duration=shortest:dropout_transition=0:weights=1 1:normalize=0[fxmix]`)
        fxBuf = '[fxmix]'
      } else {
        fxBuf = fxBuffers[0]
      }
      filters.push(`${fxBuf}[v1]sidechaincompress=threshold=0.03:ratio=8:attack=0.01:release=0.3:makeup=1[sfxduck]`)
      filters.push(
        `[v2][sfxduck]amix=inputs=2:duration=first:weights=1 1:normalize=0,alimiter=level_in=1:level_out=1:limit=0.891:attack=5:release=50:level=disabled[aout]`
      )
      baseArgs.push(
        '-filter_complex', filters.join(';'),
        '-map', '0:v',
        '-map', '[aout]',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ar', '48000',
        '-t', totalDuration.toFixed(3),
        '-movflags', '+faststart',
        outPath
      )
    } else if (needsVoiceChain) {
      // Delay the voiceover (title card) AND/OR pad it with silence (outro).
      // FFmpeg filter graph syntax: [input]filter1,filter2,...[output] — the
      // input label has NO comma after it, and the output label attaches to
      // the last filter. (See the music branch above for the full rationale.)
      const delayMs = Math.round(audioDelay * 1000)
      const chainParts: string[] = []
      if (needsDelay) chainParts.push(`adelay=${delayMs}|${delayMs}`)
      if (needsPad) chainParts.push(`apad=whole_dur=${totalDuration.toFixed(3)}`)
      // The [aout] output label attaches to the LAST filter in the chain.
      const filterStr = `[1:a]${chainParts.join(',')}[aout]`
      baseArgs.push(
        '-filter_complex', filterStr,
        '-map', '0:v',
        '-map', '[aout]',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ar', '48000',
        '-t', totalDuration.toFixed(3),
        '-movflags', '+faststart',
        outPath
      )
    } else {
      baseArgs.push(
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ar', '48000',
        '-shortest',
        '-t', totalDuration.toFixed(3),
        '-movflags', '+faststart',
        outPath
      )
    }
  }

  return baseArgs
}

/**
 * RETIRED (2026-06, Issue 1 fix): the sequential xfade build-up was O(N²) —
 * it re-encoded the accumulated video at every step, which produced the
 * 58-minute assembly on a 57-image job. It has been replaced by
 * `buildSinglePassXfadeArgs` / `runSinglePassXfadeMerge` (ONE command, ONE
 * full-timeline encode, memory-guarded by a chunked-tree fallback). This
 * stub is kept only for history — the implementation was removed.
 */

// ─── PRODUCTION FIX (Issue 1, 2026-06): single-pass chained xfade — O(N) ─────
//
// WHY THIS EXISTS: the sequential xfade build-up (retired above) re-encoded the
// accumulated video at EVERY step — step k re-encodes k×4s of video — so the
// total encoded volume is Σ(k×4s) for k=1..N-1 ≈ 2×N×(N-1)×4s/2. For the
// user's 57-image job that is ~6,400 SECONDS of 1080p video re-encoded
// (~192,000 frames) just to add 0.5s crossfades. On a shared 2-vCPU Railway
// container encoding ~50-60fps → ~53-64 minutes of pure encoding. That is the
// exact root cause of the observed "58 minute vs 1m52s ETA" failure. The old
// approach is O(N²) in encoded seconds; this implementation is O(N).
//
// HOW: ONE ffmpeg command opens all N pre-encoded clip FILES as inputs and
// chains all N-1 xfade nodes in a single filter_complex. The whole timeline is
// encoded EXACTLY ONCE (≈ audioDuration seconds of video ≈ 250s ≈ 7,500 frames
// → 2-4 minutes on 2 vCPU). All inputs are regular seekable FILES produced by
// Pass 1 (same encoder, same geometry/fps/pix_fmt → xfade-compatible), and
// ffmpeg's filtergraph pulls frames from each input on demand, so memory is
// bounded by (N decoders + packet queues), NOT by any accumulated stream —
// the "buffer entire vx1 in RAM" hazard only applies to non-seekable graph
// sources, not to our file inputs at the chain head.
//
// Offsets follow the SAME accumulation math as the sequential build-up:
//   A_i = A_(i-1) + D_i - T   (A_0 = D_0),   offset_i = A_(i-1) - T
// so the output timeline is IDENTICAL to the old approach (same durations,
// same transitions at the same boundaries) — only the encoding cost changes.
//
// MEMORY GUARD: inputs beyond MAX_SINGLE_XFADE_INPUTS are merged via a
// chunked TREE (each chunk is itself a single-pass chain; chunk outputs merge
// at the next level). A tree adds one extra full encode per level but stays
// memory-bounded; with the default cap of 64, the user-scale case (57 images +
// title + outro = 59 inputs) fits in ONE command = ONE encode.

/** Max inputs per single-pass xfade command (memory guard).
 *
 * EMPIRICAL (2026-06, this box: 4GB cgroup): the chained-xfade filtergraph
 * buffers each input's decoded frames → ~0.2GB per input. 16 inputs peaked at
 * 2.46GB and got OOM-killed; 8 inputs peaked at 1.58GB and completed. The
 * PRIMARY production path is now the SMART-CUT pass (stream-copy bodies +
 * 15-frame re-encoded transitions — flat memory); this tree merge is the
 * FALLBACK for when smart-cut fails, so 8 keeps it inside a 4GB budget. */
const MAX_SINGLE_XFADE_INPUTS = 8

/** One clip (or chunk output) participating in the xfade chain. */
export interface XfadeInput {
  /** Path of the pre-encoded clip file. */
  path: string
  /** Clip duration in seconds (before any transition overlap). */
  duration: number
  /** Transition at this input's LEFT boundary (ignored for the first input). */
  transition: TransitionType
}

/**
 * Build ONE ffmpeg command that chains all xfades for the given inputs.
 * Returns the args + the exact total output duration (ΣD - (N-1)·T).
 */
export function buildSinglePassXfadeArgs(
  inputs: XfadeInput[],
  outPath: string,
  threads: number
): { args: string[]; totalDuration: number } {
  const args: string[] = ['-y', '-hide_banner']
  for (const inp of inputs) args.push('-i', inp.path)

  const parts: string[] = []
  let accDur = inputs[0].duration
  let prev = '0:v'
  for (let i = 1; i < inputs.length; i++) {
    // xfade starts blending T seconds before the accumulated base ENDS.
    // Math.max(0, …) guards degenerate clips shorter than T.
    const offset = Math.max(0, accDur - TRANSITION_DURATION)
    const label = i === inputs.length - 1 ? 'vout' : `x${i}`
    parts.push(
      `[${prev}][${i}:v]xfade=transition=${inputs[i].transition}:` +
        `duration=${TRANSITION_DURATION.toFixed(3)}:offset=${offset.toFixed(3)}[${label}]`
    )
    accDur = accDur + inputs[i].duration - TRANSITION_DURATION
    prev = label
  }

  args.push(
    '-filter_complex', parts.join(';'),
    '-map', '[vout]',
    '-c:v', 'libx264',
    // One encode for the WHOLE timeline — veryfast keeps 2-vCPU containers
    // in the 2-5 minute window; CRF 20 matches the old per-step quality.
    '-preset', 'veryfast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-threads', String(threads),
    '-r', String(OUT_FPS),
    '-an',
    '-movflags', '+faststart',
    outPath
  )
  return { args, totalDuration: accDur }
}

/**
 * Run the O(N) xfade merge for all inputs, with the chunked-tree fallback
 * for very large N. Returns the path of the merged (video-only) file and its
 * exact duration.
 *
 * `onStepProgress` receives (secondsEncodedOfCurrentCommand, commandIndex,
 * commandCount) so the caller can map progress honestly across the merge.
 */
async function runSinglePassXfadeMerge(
  inputs: XfadeInput[],
  workDir: string,
  threads: number,
  label: string,
  onStepProgress?: (secondsEncoded: number, commandIndex: number, commandCount: number) => void
): Promise<{ mergedPath: string; totalDuration: number }> {
  fs.mkdirSync(workDir, { recursive: true })

  // Chunking guard: split into ceil(N / MAX) balanced chunks and merge their
  // outputs recursively (one extra full encode per tree level).
  if (inputs.length > MAX_SINGLE_XFADE_INPUTS) {
    const chunkCount = Math.ceil(inputs.length / MAX_SINGLE_XFADE_INPUTS)
    const perChunk = Math.ceil(inputs.length / chunkCount)
    const chunks: XfadeInput[][] = []
    for (let i = 0; i < inputs.length; i += perChunk) {
      chunks.push(inputs.slice(i, i + perChunk))
    }
    console.log(
      `[video] xfade merge (${label}): ${inputs.length} inputs > ${MAX_SINGLE_XFADE_INPUTS} cap → ` +
        `chunked tree (${chunks.length} chunks × ~${perChunk}, +1 merge level)`
    )
    const mergedInputs: XfadeInput[] = []
    for (let c = 0; c < chunks.length; c++) {
      // The chunk's first input keeps its LEFT-boundary transition so the
      // upper-level merge blends this chunk in with the same visual effect.
      const res = await runSinglePassXfadeMerge(
        chunks[c],
        workDir,
        threads,
        `${label}-c${c}`,
        undefined // per-chunk progress aggregated at the merge level below
      )
      mergedInputs.push({
        path: res.mergedPath,
        duration: res.totalDuration,
        transition: chunks[c][0].transition
      })
    }
    return runSinglePassXfadeMerge(mergedInputs, workDir, threads, `${label}-merge`, onStepProgress)
  }

  // ── Base case: one command, one full encode. ──
  const outPath = path.join(workDir, `${label}.mp4`)
  const { args, totalDuration } = buildSinglePassXfadeArgs(inputs, outPath, threads)
  console.log(
    `[video] xfade merge (${label}): single-pass — ${inputs.length} inputs, ` +
      `${inputs.length - 1} transitions, expected output ${totalDuration.toFixed(1)}s ` +
      `(ONE encode instead of ${inputs.length - 1} sequential re-encodes)`
  )
  const startedAt = Date.now()
  await runFFmpeg(args, (secs) => onStepProgress?.(secs, 0, 1))
  const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000)
  const wall = elapsedSec.toFixed(1)
  console.log(
    `[video] xfade merge (${label}) done in ${wall}s — ` +
      `encode rate ≈ ${(totalDuration / elapsedSec).toFixed(1)}x realtime`
  )
  return { mergedPath: outPath, totalDuration }
}

// ─── SMART-CUT xfade pass (Issue 1 — PRIMARY Pass 2 path, O(N) + flat memory) ─
//
// THE TECHNIQUE: re-encode ONLY the 0.5s transition windows; stream-copy the
// rest. This is the classic "smart cut" used by lossless editing tools:
//
//   For every clip i (durations d_i, transition T, fps F, tF = round(T×F)):
//     body_i  = clip_0[0, d_0−T)            (first input — no head needed)
//     head_i  = clip_i[0, T)                (incoming side of transition i)
//     mid_i   = clip_i[T, d_i−T)            (the untouched body of middle clips)
//     tail_i  = clip_i[d_i−T, d_i)          (outgoing side of transition i)
//     end_i   = clip_last[T, d_last)        (last input — no tail needed)
//   trans_i  = xfade(tail_i, head_{i+1}, offset=0, duration=T) — 15 frames
//              re-encoded at CRF 20 (the ONLY pixels that get re-encoded!)
//
//   Final timeline (concat demuxer, ALL stream-copied except the trans files):
//     [body_0][trans_0][mid_1][trans_1][mid_2]…[trans_{n−2}][end_{n−1}]
//
// Why it's fast: the OLD sequential build-up re-encoded the WHOLE accumulated
// video at every step (O(N²) → ~6,400s of 1080p encoded for 57 clips → 58
// minutes on 2 vCPU). The chained single-pass alternative encoded the timeline
// once (O(N)) but its filtergraph buffers every input's decoded frames
// (~0.2GB/input → OOM at 16 inputs). SMART-CUT re-encodes exactly (N−1)×0.5s
// = 28s of pixels for 57 clips and stream-copies the other ~221s → Pass 2
// drops to ~40-60s on 2 vCPU with FLAT memory (2 tiny inputs per ffmpeg).
//
// Why it's frame-exact (validated empirically on this box):
//   • Pass 1 (and title/outro) now force keyframes at 0.5s and (d−0.5)s —
//     `-ss <kfTime> -c copy` cuts land exactly on the IDR.
//   • Right-side cuts use `-frames:v N` (packet-PTS exact — `-t` overshoots
//     by ~2 frames due to B-frame DTS reordering; `-frames:v` does not).
//   • xfade(tail15, head15) emits exactly 15 frames.
//   • Every cut gets `-avoid_negative_ts make_zero -fflags +genpts` so the
//     concat demuxer chains them without dropping the first segment.
//   Total frames = Σclip frames — (N−1)×tF + (N−1)×tF = Σclip frames ✓ zero drift.

/** Stream-copy cut of [startFrame, startFrame+frames) (or [0, frames) when
 * startFrame is null). Frame-exact via -ss keyframe snap + -frames:v. */
async function cutSegment(src: string, out: string, startFrame: number | null, frames: number): Promise<void> {
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error']
  if (startFrame !== null) {
    args.push('-ss', (startFrame / OUT_FPS).toFixed(6))
  }
  args.push(
    '-i', src,
    '-frames:v', String(frames),
    '-c', 'copy',
    '-avoid_negative_ts', 'make_zero',
    '-fflags', '+genpts',
    out
  )
  await runFFmpeg(args)
}

/** The 15-frame re-encoded transition between two clips. */
function buildTransitionXfadeArgs(
  tailPath: string,
  headPath: string,
  outPath: string,
  transition: TransitionType,
  threads: number
): string[] {
  // tF frames = exactly TRANSITION_DURATION at OUT_FPS. The explicit
  // `-frames:v` clamps xfade's framesync, which can otherwise emit 2 extra
  // trailing frames (B-frame DTS padding → +3.5s drift over 56 transitions —
  // measured and fixed empirically).
  const tF = Math.round(TRANSITION_DURATION * OUT_FPS)
  return [
    '-y', '-hide_banner',
    '-i', tailPath,
    '-i', headPath,
    '-filter_complex',
    `[0:v][1:v]xfade=transition=${transition}:duration=${TRANSITION_DURATION.toFixed(3)}:offset=0[v]`,
    '-map', '[v]',
    '-frames:v', String(tF),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-threads', String(threads),
    '-r', String(OUT_FPS),
    '-an',
    '-movflags', '+faststart',
    outPath
  ]
}

/**
 * Run the SMART-CUT xfade pass over the ordered inputs. Returns the concat
 * list path + the frame-exact total duration. `onUnit` reports progress:
 * (weightedUnitsDone, weightedUnitsTotal) — transitions weigh 7× a cut.
 *
 * Inputs shorter than 3×T fall back to hard cuts at their boundaries (never
 * happens in practice: min clip = 3s, title = 2.5s, outro = 3.5s, T = 0.5s).
 */
export async function runSmartCutXfadePass(
  inputs: XfadeInput[],
  workDir: string,
  onUnit?: (unitsDone: number, unitsTotal: number) => void
): Promise<{ listPath: string; totalDuration: number; transCount: number }> {
  fs.mkdirSync(workDir, { recursive: true })
  const n = inputs.length
  if (n < 2) throw new Error('smart-cut needs at least 2 inputs')
  const tF = Math.round(TRANSITION_DURATION * OUT_FPS) // 15 frames at 30fps

  // ── Pre-compute frame geometry per input ──
  const totalFrames: number[] = inputs.map((inp) =>
    Math.max(2, Math.round(inp.duration * OUT_FPS))
  )
  const okForSmartCut = totalFrames.map((tf) => tf > 3 * tF)

  // ── Phase 1: cut all segments (stream-copy, ~0.15s each) ──
  interface Seg {
    file: string
  }
  const bodies: (Seg | null)[] = new Array(n).fill(null)   // [0, tf−tF) — first usable input
  const heads: (Seg | null)[] = new Array(n).fill(null)    // [0, tF)
  const mids: (Seg | null)[] = new Array(n).fill(null)     // [tF, tf−tF)
  const tails: (Seg | null)[] = new Array(n).fill(null)    // [tf−tF, tf)
  const seg = (name: string): Seg => ({ file: path.join(workDir, `${name}.mp4`) })

  // Count work units for progress: cuts weigh 1, transitions weigh 7.
  let unitsDone = 0
  let unitsTotal = 0
  for (let i = 0; i < n; i++) {
    if (okForSmartCut[i]) {
      if (i > 0) unitsTotal += 1 // head
      if (i < n - 1) unitsTotal += 1 // tail
      if (i > 0 && i < n - 1) unitsTotal += 1 // mid
      if (i === 0 || i === n - 1) unitsTotal += 1 // body/end
    } else {
      unitsTotal += 1 // whole short clip as one segment
    }
  }
  for (let b = 0; b < n - 1; b++) {
    if (okForSmartCut[b] && okForSmartCut[b + 1]) unitsTotal += 7 // transition
  }

  const bump = (): void => {
    unitsDone++
    onUnit?.(unitsDone, unitsTotal)
  }

  for (let i = 0; i < n; i++) {
    const tf = totalFrames[i]
    const base = path.basename(inputs[i].path, '.mp4')
    if (!okForSmartCut[i]) {
      // Degenerate short clip — keep it whole (hard-cut boundaries).
      const whole = seg(`whole-${String(i).padStart(3, '0')}`)
      await cutSegment(inputs[i].path, whole.file, null, tf)
      mids[i] = whole // treat as the "mid" so the concat list logic is uniform
      bump()
      continue
    }
    // head (every input except the first)
    if (i > 0) {
      const head = seg(`head-${String(i).padStart(3, '0')}`)
      await cutSegment(inputs[i].path, head.file, null, tF)
      heads[i] = head
      bump()
    }
    // tail (every input except the last)
    if (i < n - 1) {
      const tail = seg(`tail-${String(i).padStart(3, '0')}`)
      await cutSegment(inputs[i].path, tail.file, tf - tF, tF)
      tails[i] = tail
      bump()
    }
    // body (first) / end (last) / mid (middle)
    if (i === 0) {
      const body = seg('body-000')
      await cutSegment(inputs[i].path, body.file, null, tf - tF)
      bodies[i] = body
      bump()
    } else if (i === n - 1) {
      const end = seg(`end-${String(i).padStart(3, '0')}`)
      await cutSegment(inputs[i].path, end.file, tF, tf - tF)
      mids[i] = end
      bump()
    } else {
      const mid = seg(`mid-${String(i).padStart(3, '0')}`)
      await cutSegment(inputs[i].path, mid.file, tF, tf - 2 * tF)
      mids[i] = mid
      bump()
    }
    void base
  }

  // ── Phase 2: encode the (N−1) transitions — 15 frames each, worker pool ──
  const trans: (Seg | null)[] = new Array(Math.max(0, n - 1)).fill(null)
  interface TransTask { b: number; args: string[] }
  const transTasks: TransTask[] = []
  for (let b = 0; b < n - 1; b++) {
    if (!okForSmartCut[b] || !okForSmartCut[b + 1]) continue // hard-cut boundary
    const tail = tails[b]!
    const head = heads[b + 1]!
    const t = seg(`trans-${String(b).padStart(3, '0')}`)
    trans[b] = t
    transTasks.push({
      b,
      args: buildTransitionXfadeArgs(
        tail.file,
        head.file,
        t.file,
        inputs[b + 1].transition,
        1 // 1 thread per worker — pool saturates the effective cores
      )
    })
  }
  const transWorkers = Math.min(4, Math.max(1, EFFECTIVE_CPU_CORES))
  let nextTrans = 0
  const runTransWorker = async (): Promise<void> => {
    for (;;) {
      const idx = nextTrans++
      if (idx >= transTasks.length) return
      const task = transTasks[idx]
      await runFFmpeg(task.args)
      unitsDone += 7
      onUnit?.(unitsDone, unitsTotal)
    }
  }
  await Promise.all(Array.from({ length: transWorkers }, runTransWorker))

  // ── Phase 3: write the concat list (body₀, trans₀, mid₁, trans₁, …, end) ──
  const listPath = path.join(workDir, 'smart-cut-list.txt')
  const entries: string[] = []
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      const body = bodies[0] ?? mids[0]
      if (body) entries.push(`file '${body.file.replace(/'/g, "'\\''")}'`)
    } else {
      const t = trans[i - 1]
      if (t) entries.push(`file '${t.file.replace(/'/g, "'\\''")}'`)
      const mid = mids[i]
      if (mid) entries.push(`file '${mid.file.replace(/'/g, "'\\''")}'`)
    }
  }
  fs.writeFileSync(listPath, entries.join('\n') + '\n', 'utf-8')

  // Frame-exact total: Σ all clip frames − (N−1)×tF (each transition overlaps
  // one tF window) — converted back to seconds.
  const totalAllFrames = totalFrames.reduce((a, b) => a + b, 0)
  const transCount = transTasks.length
  const totalDuration =
    (totalAllFrames - transCount * tF) / OUT_FPS

  console.log(
    `[video] smart-cut pass done: ${entries.length} segments ` +
      `(${transCount} re-encoded transitions × ${tF} frames, rest stream-copied) — ` +
      `exact output ${(totalDuration).toFixed(2)}s`
  )
  return { listPath, totalDuration, transCount }
}

/**
 * Run an FFmpeg process with stderr parsing + tail-buffering for diagnostics.
 * Returns when the process exits. Rejects on non-zero exit code.
 */
function runFFmpeg(
  args: string[],
  onProgress?: (secondsEncoded: number) => void,
  onStderr?: (line: string) => void
): Promise<{ tail: string[] }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, {
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stderrBuffer = ''
    const tailLines: string[] = []

    const handleStderr = (chunk: Buffer): void => {
      stderrBuffer += chunk.toString()
      let nl: number
      while ((nl = stderrBuffer.indexOf('\n')) >= 0) {
        const line = stderrBuffer.slice(0, nl).trim()
        stderrBuffer = stderrBuffer.slice(nl + 1)
        if (!line) continue

        tailLines.push(line)
        if (tailLines.length > 40) tailLines.shift()

        onStderr?.(line)

        const t = parseTimeToSeconds(line)
        if (t !== null) onProgress?.(t)
      }
    }

    proc.stderr?.on('data', handleStderr)
    proc.stdout?.on('data', () => {
      /* drain stdout silently */
    })

    proc.on('error', (err) => {
      reject(new Error(`Failed to launch FFmpeg: ${err.message}`))
    })

    proc.on('close', (code, signal) => {
      if (code === 0) {
        resolve({ tail: tailLines })
      } else {
        // code === null means killed by signal (e.g. OOM SIGKILL)
        const reason =
          code === null
            ? `FFmpeg was killed by signal ${signal ?? '(unknown)'} — likely OOM.`
            : `FFmpeg exited with code ${code}.`
        const err = new Error(
          `${reason} ` +
            (tailLines.length ? `Last line: ${tailLines[tailLines.length - 1]}` : '')
        )
        // Attach the stderr tail so callers can surface full diagnostics.
        ;(err as Error & { tail?: string[] }).tail = tailLines
        reject(err)
      }
    })
  })
}

// ─── FAST SINGLE-PASS ASSEMBLY (2026-10 SPEED FIX) ───────────────────────────
//
// PROBLEM (user-reported): a 20-minute / 387-image video took HOURS to
// assemble (observed: 30% progress after 15 minutes → ~4h projected). Root
// causes, MEASURED on this 2-core box (/tmp/bench, 3.1s clip, 1080p):
//   • Pass 1 encoded 387 SEPARATE clips. Each spawn re-decoded the source,
//     then the filter chain ran on EVERY duplicated frame — lanczos cover
//     scale to the 1.28× Ken-Burns supersample, zoompan, unsharp, fades,
//     per-clip ASS ≈ 8.3s CPU per 3.1s clip × 387 ÷ 2 workers ≈ 27 min.
//   • Pass 2 smart-cut (default ON with transitions) added ~5 ffmpeg spawns
//     per boundary × 386 boundaries ≈ 15-25 min of pure process overhead.
//   • Plus 3 LLM pre-calls before the job even started (quota retries).
//
// FIX — the classic single-pass slideshow pipeline (ONE timeline encode):
//   Stage A (parallel, cheap): every source image is normalized ONCE to the
//     output geometry (lanczos cover-crop + unsharp, or boxblur+darken for
//     title/outro backgrounds) as a JPEG — ONE frame of filter work instead
//     of 30fps × clip-length. Measured: ~0.22s per 4K source image.
//   Stage B (ONE ffmpeg process): the concat DEMUXER streams the normalized
//     JPEGs with per-image `duration` directives (image i displays exactly
//     during chunk i's narration window — perfect word/image lock; gaps hold
//     the previous image), `fps=30` duplicates frames, ONE global ASS file
//     burns word-by-word karaoke + title card + highlights + outro — a SINGLE
//     video-only x264 encode (-an).
//   Stage C (ONE tiny ffmpeg): the battle-tested legacy audio mux — voiceover
//     (+ music ducking, title-card delay, outro pad) with STREAM-COPY video.
//     (Audio CANNOT ride in the Stage-B command: with a slow libx264 timeline
//     encode the muxer backpressures the fast-ahead audio filtergraph and
//     ffmpeg 7.1's queue grows unboundedly → measured 1.7GB RSS → OOM kill.
//     Splitting B/C keeps every command flat at ~340MB — see buildFastVideoArgs.)
//     Measured end-to-end: ~1.4-1.9× realtime at veryfast+stillimage → a
//     20-minute video assembles in ~10-11 min (+ ~45s Stage A) — inside the
//     ≤20-minute budget. Real photos encode faster than the synthetic
//     benchmark pattern.
//
// Trade-offs (speed first, per the user's demand): no per-image Ken Burns
// zoom (static slideshow — the standard viral faceless-video look), hard cuts
// between images (no 0.5s xfade windows), title/outro/highlights rendered by
// libass instead of drawtext. Set AUTOTUBE_FAST_ASSEMBLY=0 to restore the
// legacy cinematic pipeline (tens of minutes → hours at 387-image scale).

const FAST_ASSEMBLY_ENABLED = process.env.AUTOTUBE_FAST_ASSEMBLY !== '0'

/** Entry in the fast concat list: a normalized JPEG shown for `duration` s. */
interface FastListEntry {
  path: string
  duration: number
}

/** Stage A: normalize ONE source image to the output geometry as a JPEG.
 * `blurred` renders the title-card / outro backgrounds (boxblur + 55% black
 * overlay, matching the legacy drawtext cards' visual language).
 * `supersample` (motion path) normalizes to 1.25× the output geometry so the
 * per-image zoompan always crops DOWN (crisp at every zoom level).
 * `effect` bakes a stylize chain onto the image (owner request — an effect
 * lands on every 3rd image). */
function buildFastNormalizeArgs(
  src: string,
  outPath: string,
  geo: OutputGeometry,
  blurred: boolean,
  opts?: { supersample?: number; effect?: string }
): string[] {
  const ss = opts?.supersample && opts.supersample > 1 ? opts.supersample : 1
  const w = Math.round(geo.w * ss)
  const h = Math.round(geo.h * ss)
  // Effect AFTER the cover+unsharp base; the glow chain has its own labeled
  // sub-graph so it is appended as a fresh filter chain segment.
  const effect = opts?.effect ? `,${opts.effect}` : ''
  const vf =
    buildCoverScale(w, h) +
    ',setsar=1' +
    (blurred ? ',boxblur=20:2,drawbox=color=black@0.55:t=fill' : `,unsharp=5:5:0.35:5:5:0.0${effect}`)
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', src,
    '-vf', vf,
    '-frames:v', '1',
    // TIMELINE FIX (2026-12): force ONE uniform pixel format on EVERY
    // normalized JPEG. Without this, effect chains (vignette / colorbalance /
    // hue / glow) made the JPEG encoder emit yuvj444p while plain images
    // emitted yuvj420p — the concat demuxer then saw mid-stream parameter
    // changes, the fps filter's CFR clock glitched on every re-negotiation,
    // and the rendered video FROZE the image + caption for many seconds at
    // each boundary (the "10s→31s stuck image" bug). Uniform 4:2:0 inputs =
    // one stable stream = frame-exact image switches and karaoke captions.
    '-pix_fmt', 'yuvj420p',
    '-q:v', '2',
    outPath
  ]
}

/** Make free-form overlay text (title/CTA/highlight) safe for ASS. */
function sanitizeAssText(s: string): string {
  return s
    .replace(/[{}\\]/g, ' ')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Plain (non-karaoke) caption text wrapped to ≤2 lines with ASS \N breaks. */
function wrapAssText(text: string): string {
  return wrapCaption(text).replace(/\n/g, '\\N')
}

interface FastAssOptions {
  /** Exact chunk timings (absolute, merged-audio ms) — null = no captions. */
  chunks: ChunkTiming[] | null
  /** Video-timeline offset where the voiceover starts (title-card delay). */
  audioDelaySec: number
  /** Total output duration — events are clamped to it. */
  totalDurationSec: number
  /** Title card window is always [0, durationSec). */
  title?: { text: string; durationSec: number }
  /** Outro end-card window starts at startSec and runs to the video end. */
  outro?: { ctaText: string; startSec: number }
  /** Key-moment highlight overlays (absolute window starts). */
  highlights?: { startSec: number; text: string }[]
  /** Whole-segment captions when word timings are unavailable. */
  segments?: string[]
  /** Image display windows (absolute) — segment captions anchor to them. */
  imageWindows?: { startSec: number; endSec: number }[]
}

/** Build the ONE global .ass for the fast pipeline: word-by-word karaoke
 * captions at ABSOLUTE spoken times + title card + highlights + outro — all
 * rendered by libass inside the single Stage-B encode (no per-clip text
 * passes, no drawtext, zero extra processes). */
function buildFastGlobalAss(opts: FastAssOptions): string {
  const header = [
    '[Script Info]',
    '; Fast single-pass track — karaoke + title + highlights + outro (absolute timing)',
    'ScriptType: v4.00+',
    `PlayResX: ${KARAOKE_PLAY_RES_X}`,
    `PlayResY: ${KARAOKE_PLAY_RES_Y}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Karaoke,${KARAOKE_FONT_FAMILY},${KARAOKE_FONT_SIZE},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,${KARAOKE_OUTLINE},${KARAOKE_SHADOW},2,${KARAOKE_MARGIN_H},${KARAOKE_MARGIN_H},${KARAOKE_MARGIN_V},1`,
    // Title card — big bold centered (alignment 5 = middle-center).
    `Style: Title,${KARAOKE_FONT_FAMILY},${TITLE_CARD_FONT_SIZE},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,5,2,5,80,80,80,1`,
    // Outro lines — centered, stacked via explicit \pos in the events.
    `Style: OutroMain,${KARAOKE_FONT_FAMILY},${OUTRO_LINE1_FONT_SIZE},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,4,2,5,80,80,80,1`,
    `Style: OutroCta,${KARAOKE_FONT_FAMILY},${OUTRO_LINE2_FONT_SIZE},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,4,2,5,80,80,80,1`,
    // Key-moment highlight — bold warm gold, upper-third.
    `Style: Highlight,${KARAOKE_FONT_FAMILY},${HIGHLIGHT_FONT_SIZE},&H0000E5FF,&H0000E5FF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,4,2,5,80,80,80,1`,
    // Plain whole-segment captions (fallback when word timings are missing).
    `Style: Plain,${KARAOKE_FONT_FAMILY},${KARAOKE_FONT_SIZE},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,${KARAOKE_OUTLINE},${KARAOKE_SHADOW},2,${KARAOKE_MARGIN_H},${KARAOKE_MARGIN_H},${KARAOKE_MARGIN_V},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ]

  const events: string[] = []
  const clampEnd = (t: number): number => Math.min(Math.max(0, t), opts.totalDurationSec)

  // ── Title card ──
  if (opts.title) {
    const t = sanitizeAssText(opts.title.text)
    if (t) {
      events.push(
        `Dialogue: 1,${assTimestamp(0.25)},${assTimestamp(clampEnd(opts.title.durationSec - 0.3))},Title,,0,0,0,,{\\fad(500,250)}${t}`
      )
    }
  }

  // ── Outro end card ──
  if (opts.outro) {
    const end = clampEnd(Math.max(opts.outro.startSec + 1.4, opts.totalDurationSec - 0.35))
    const start = clampEnd(opts.outro.startSec + 0.35)
    if (end - start > 0.5) {
      events.push(
        `Dialogue: 1,${assTimestamp(start)},${assTimestamp(end)},OutroMain,,0,0,0,,{\\fad(600,700)\\pos(960,470)}Thanks for watching`
      )
      const cta = sanitizeAssText(opts.outro.ctaText)
      if (cta) {
        events.push(
          `Dialogue: 1,${assTimestamp(start + 0.2)},${assTimestamp(end)},OutroCta,,0,0,0,,{\\fad(600,700)\\pos(960,610)}${cta}`
        )
      }
    }
  }

  // ── Key-moment highlights ──
  for (const h of opts.highlights ?? []) {
    const t = sanitizeAssText(h.text)
    if (!t) continue
    const start = clampEnd(h.startSec + 0.15)
    const end = clampEnd(h.startSec + 0.15 + HIGHLIGHT_DURATION)
    if (end - start > 0.4) {
      events.push(
        `Dialogue: 1,${assTimestamp(start)},${assTimestamp(end)},Highlight,,0,0,0,,{\\fad(300,300)\\pos(960,150)}${t}`
      )
    }
  }

  // ── Karaoke / caption events (ABSOLUTE times) ──
  if (opts.chunks) {
    for (const chunk of opts.chunks) {
      const words = (chunk.words ?? [])
        .map((w) => ({
          text: sanitizeAssWord(w.text),
          start: (opts.audioDelaySec * 1000 + w.startMs) / 1000,
          end: (opts.audioDelaySec * 1000 + w.endMs) / 1000
        }))
        .filter((w) => w.text.length > 0 && w.end > w.start)

      if (words.length === 0) {
        // No word timings for this chunk → plain whole-segment caption inside
        // the chunk's window (legacy drawtext-equivalent fallback). LAST
        // RESORT only (Task 20-b: the video route now synthesizes word timings
        // upstream, so this is rare) — but SAFE: the text is wrapped to ≤2
        // caption lines and a chunk that has text + a positive window ALWAYS
        // gets an event (never zero events → no missing-caption holes).
        const text = wrapAssText(chunk.text || '')
        if (text) {
          const start = clampEnd((opts.audioDelaySec * 1000 + chunk.startMs) / 1000)
          let end = clampEnd((opts.audioDelaySec * 1000 + chunk.endMs) / 1000)
          if (end - start < 0.25) {
            // Degenerate/over-clamped window — still show the caption for a
            // readable beat instead of dropping it.
            end = Math.min(opts.totalDurationSec, Math.max(start + 0.25, end))
          }
          if (end > start) {
            events.push(
              `Dialogue: 0,${assTimestamp(start)},${assTimestamp(end)},Plain,,0,0,0,,{\\fad(150,0)}${text}`
            )
          }
        }
        continue
      }

      // Same phrase grouping as buildKaraokeAss: max 4 words per burst, break
      // on natural pauses / sentence ends, hold briefly after the last word.
      const phrases: { start: number; end: number; words: { text: string; start: number; end: number }[] }[] = []
      let current: { text: string; start: number; end: number }[] = []
      for (let i = 0; i < words.length; i++) {
        const w = words[i]
        current.push(w)
        const gapToNext = i + 1 < words.length ? words[i + 1].start - w.end : Infinity
        const endsSentence = /[.!?…]$/.test(w.text)
        if (
          current.length >= KARAOKE_PHRASE_MAX_WORDS ||
          gapToNext >= KARAOKE_PHRASE_BREAK_GAP_MS / 1000 ||
          endsSentence ||
          i === words.length - 1
        ) {
          phrases.push({
            start: current[0].start,
            end: current[current.length - 1].end + KARAOKE_PHRASE_HOLD_MS / 1000,
            words: current
          })
          current = []
        }
      }

      // CAPTION CONTINUITY: a phrase's display window extends from its own
      // end (last word + hold) through any pause up to the NEXT phrase's
      // first word (and the final phrase holds to the chunk's end). Without
      // this the caption blinked out during inter-phrase pauses — dead-air
      // gaps the user reported as "captions missing in some places".
      const chunkEndAbs = clampEnd((opts.audioDelaySec * 1000 + chunk.endMs) / 1000)
      for (let pi = 0; pi < phrases.length; pi++) {
        const phrase = phrases[pi]
        const nextPhraseStart = pi + 1 < phrases.length ? phrases[pi + 1].start : Infinity
        const phraseEnd = clampEnd(Math.min(Math.max(phrase.end, nextPhraseStart), chunkEndAbs))
        if (phraseEnd - phrase.start <= 0.04) continue
        for (let k = 0; k < phrase.words.length; k++) {
          const w = phrase.words[k]
          const nextStart = k + 1 < phrase.words.length ? phrase.words[k + 1].start : phraseEnd
          const eventStart = Math.max(0, w.start)
          const eventEnd = clampEnd(Math.min(Math.max(nextStart, w.start + 0.08), phraseEnd))
          if (eventEnd - eventStart < 0.05) continue
          const parts: string[] = []
          for (let j = 0; j < k; j++) parts.push(phrase.words[j].text)
          parts.push(
            `{\\c${KARAOKE_ACTIVE_COLOR}\\fscx${KARAOKE_ACTIVE_SCALE}\\fscy${KARAOKE_ACTIVE_SCALE}}${w.text}{\\c&HFFFFFF&\\fscx100\\fscy100}`
          )
          const text = ` {\\fad(${KARAOKE_FADE_MS},0)}${parts.join(' ')}`
          events.push(
            `Dialogue: 0,${assTimestamp(eventStart)},${assTimestamp(eventEnd)},Karaoke,,0,0,0,,${text}`
          )
        }
      }
    }
  } else if (opts.segments && opts.imageWindows) {
    // No exact chunk timings at all — plain captions anchored to each image's
    // display window (the legacy fixed/variable-pacing fallback).
    for (let i = 0; i < opts.segments.length; i++) {
      const text = wrapAssText(opts.segments[i] || '')
      const win = opts.imageWindows[i]
      if (!text || !win) continue
      // FIX 7 (task fix-2a): hold the caption for the WHOLE image window —
      // the old `Math.min(win.endSec, win.startSec + 4)` cap made long windows
      // (>4s) drop their caption early, leaving the narration silent on screen.
      const end = clampEnd(win.endSec)
      if (end - win.startSec > 0.4) {
        events.push(
          `Dialogue: 0,${assTimestamp(win.startSec)},${assTimestamp(end)},Plain,,0,0,0,,{\\fad(150,0)}${text}`
        )
      }
    }
  }

  return header.concat(events).join('\n') + '\n'
}

/** Write the concat-demuxer list for the fast pipeline. The final file is
 * repeated after its `duration` entry — the concat demuxer otherwise ignores
 * the last entry's duration (verified empirically: exact 120.0s output). */
function writeFastConcatList(listPath: string, entries: FastListEntry[]): void {
  const esc = (p: string): string => p.replace(/'/g, "'\\''")
  const lines: string[] = []
  for (const e of entries) {
    lines.push(`file '${esc(e.path)}'`)
    lines.push(`duration ${e.duration.toFixed(3)}`)
  }
  if (entries.length > 0) {
    lines.push(`file '${esc(entries[entries.length - 1].path)}'`)
  }
  fs.writeFileSync(listPath, lines.join('\n') + '\n', 'utf-8')
}

// ─── NO-REPEAT content gate (assembly-level) ─────────────────────────────────
//
// The slot pipeline guarantees 1:1 slot↔file mapping, but two DIFFERENT slot
// files can still hold the same PICTURE (a manual upload twice, an engine
// miss). The timeline validator checks unique assetIds; THIS gate checks the
// actual PIXELS: a fast 8×8 grayscale aHash per source image (one ffmpeg
// ~100ms call), then a hamming-distance comparison. Near-identical pairs
// fail the job HONESTLY — the same image is never repeated across slots.
// The hash + threshold live in src/lib/video/image-ahash.ts so the fetch
// engine's SELECT-time gate uses the EXACT same math (see RULE 2).

/** True when any two source images are near-identical (hamming ≤ 6). Returns
 *  the duplicate slot pairs so the error can point at the exact slots. */
async function findDuplicateImagePairs(
  imagePaths: string[]
): Promise<{ a: number; b: number; dist: number }[]> {
  const hashes = await Promise.all(
    imagePaths.map(async (p) => {
      try {
        return await imageAhashFile(p)
      } catch {
        return null // decode failure is a Stage-A concern, not a dup signal
      }
    })
  )
  const dups: { a: number; b: number; dist: number }[] = []
  for (let i = 0; i < hashes.length; i++) {
    if (!hashes[i]) continue
    for (let j = i + 1; j < hashes.length; j++) {
      if (!hashes[j]) continue
      const dist = hammingHex64(hashes[i]!, hashes[j]!)
      if (dist <= 6) dups.push({ a: i, b: j, dist })
    }
  }
  return dups
}

// ─── MOTION TIMELINE (2026-09 owner request) ────────────────────────────────
// "Pic zoom in or out hogi face or body py" — every image gets a Ken-Burns
// zoom/pan aimed at its detected FACE (or body/subject zone).
//
// DESIGN (memory-first, measured on this 4GB box):
//   • N parallel `-loop 1 -t <dur>` image inputs (the classic pattern) buffer
//     their decoded frames while the concat filter waits for earlier inputs —
//     1.5GB RSS at 16 images → dev-server OOM-kill (measured).
//   • THE FIX: every image enters as a SINGLE-PACKET input (`-i img.jpg`, no
//     loop) and its own zoompan DUPLICATES it: d=<frames>:fps=30. An idle
//     branch holds ONE frame (~8MB) instead of its whole window. Measured:
//     16 images → 493MB peak; images + video-clip branches → 580MB. Flat.
//   • B-roll clips join as finite video inputs (scale/crop/fps + input -t
//     clamp) — backpressured, bounded.
//   • Boundary math: branch i covers [round(start_i·fps), round(end_i·fps)) —
//     each image switch lands within HALF A FRAME of its exact chunk time,
//     never accumulating. Per-branch zoom/pan cycles restart at each image
//     (variants rotate) and ANCHOR on the image's face/body.

interface MotionBranch {
  path: string
  kind: 'image' | 'card' | 'clip'
  /** exact display duration (seconds). */
  durationSec: number
  /** FIX 2 (task fix-2a): ABSOLUTE window on the video clock — branches are
   *  pushed in timeline order and each carries its [start, end) window. Frame
   *  counts are quantized from round(end·fps) − round(start·fps) in
   *  buildMotionTimelineArgs, so per-branch rounding can never accumulate
   *  against the chunk-start clock (±0.5 frame/branch → ±1.5s at ~90 branches
   *  before). */
  startSec: number
  endSec: number
  /** image index (anchor + variant rotation) — image branches only. */
  imageIndex?: number
  /** face/body anchor — image branches only. */
  anchor?: FaceAnchor
  /** V2 SCENE DIRECTION — per-branch emotion knobs: zoom cap, motion family,
   *  and the SCENE-BOUNDARY TRANSITION (fadeIn/fadeOut seconds; 0 = clean
   *  cut inside a scene, 0.2 = minor boundary soft fade, 0.35 = major
   *  boundary dip-to-black — requirement #9/#13/#15). */
  direction?: {
    zMax: number
    style: 'dynamic' | 'calm'
    fadeIn: number
    fadeOut: number
  }
}

type MotionVariant = 'face-zoom-in' | 'face-zoom-out' | 'face-drift-in' | 'body-zoom-in'

const MOTION_VARIANTS: MotionVariant[] = ['face-zoom-in', 'face-zoom-out', 'face-drift-in', 'body-zoom-in']
/** Calm-family variants (reflective scenes — requirement #15). */
const CALM_MOTION_VARIANTS: MotionVariant[] = ['face-zoom-out', 'face-drift-in']

/** Branch input args (single packet for images, -t clamp for clips). */
function motionInputArgs(b: MotionBranch): string[] {
  if (b.kind === 'clip') {
    return ['-t', b.durationSec.toFixed(3), '-i', b.path]
  }
  return ['-i', b.path]
}

/** One branch's filter chain → [mN] (30fps, geo-sized, yuv420p).
 * FIX 2 (task fix-2a): `frames` is computed by the CALLER from the branch's
 * ABSOLUTE timeline boundaries (round(end·fps) − round(start·fps)), NOT from
 * this branch's own durationSec — each branch rounding independently is what
 * accumulated the ±1.5s drift.
 * V2: the branch's scene direction chooses the zoom cap (emotion intensity)
 * and its boundary fades (clean cut / soft fade / dip-to-black). */
function motionBranchFilter(
  b: MotionBranch,
  geo: OutputGeometry,
  index: number,
  variant: MotionVariant,
  frames: number
): string {
  const out = `[m${index}]`
  const inLabel = `${index}:v`
  if (b.kind === 'clip') {
    // trim=end_frame pins the clip branch to EXACTLY its share of the
    // timeline — the -t input clamp alone only approximates it (the fps
    // filter may emit one frame more/less than round(take·fps)).
    return (
      `[${inLabel}]scale=${geo.w}:${geo.h}:force_original_aspect_ratio=increase,` +
      `crop=${geo.w}:${geo.h},setsar=1,fps=${geo.fps},trim=end_frame=${frames},format=yuv420p${out}`
    )
  }
  if (b.kind === 'card') {
    // Title/outro backgrounds: static hold (z pinned to 1), geo-sized.
    return (
      `[${inLabel}]scale=${geo.w}:${geo.h},setsar=1,` +
      `zoompan=z='1':x='0':y='0':d=${frames}:fps=${geo.fps}:s=${geo.w}x${geo.h},format=yuv420p${out}`
    )
  }
  const a = b.anchor ?? { ax: 0.5, ay: 0.38, bx: 0.5, by: 0.62, hasFace: false, index: -1 }
  const zMax = (b.direction?.zMax ?? MOTION_ZOOM).toFixed(4)
  const t = frames
  const clampX = (fx: string): string => `max(0,min(${fx}*iw-(iw/zoom)/2,iw-iw/zoom))`
  const clampY = (fy: string): string => `max(0,min(${fy}*ih-(ih/zoom)/2,ih-ih/zoom))`
  const common = `:d=${frames}:fps=${geo.fps}:s=${geo.w}x${geo.h}`
  let motion: string
  switch (variant) {
    case 'face-zoom-in':
      // 1.0 → zMax while the crop center holds the FACE.
      motion = `zoompan=z='1+(${zMax}-1)*on/${t}':x='${clampX(a.ax.toFixed(4))}':y='${clampY(a.ay.toFixed(4))}'${common}`
      break
    case 'face-zoom-out':
      // zMax → 1.0 — the face fills the frame, then relaxes to the full shot.
      motion = `zoompan=z='${zMax}-(${zMax}-1)*on/${t}':x='${clampX(a.ax.toFixed(4))}':y='${clampY(a.ay.toFixed(4))}'${common}`
      break
    case 'face-drift-in':
      // Zoom 1.0 → zMax while drifting horizontally INTO the face column.
      motion = `zoompan=z='1+(${zMax}-1)*on/${t}':x='max(0,min((0.5+(${a.ax.toFixed(4)}-0.5)*on/${t})*iw-(iw/zoom)/2,iw-iw/zoom))':y='${clampY(a.ay.toFixed(4))}'${common}`
      break
    default: // body-zoom-in — the torso under the face.
      motion = `zoompan=z='1+(${zMax}-1)*on/${t}':x='${clampX(a.bx.toFixed(4))}':y='${clampY(a.by.toFixed(4))}'${common}`
  }
  // V2 SCENE-BOUNDARY TRANSITIONS (requirement #13): clean cut inside a
  // scene (no fade), a short soft fade across a minor boundary, and a
  // dip-to-black across a major story change. Fade times are branch-LOCAL
  // seconds; zoompan has already consumed the branch's frames.
  const fadeIn = b.direction?.fadeIn ?? 0
  const fadeOut = b.direction?.fadeOut ?? 0
  const branchSec = frames / geo.fps
  if (fadeIn > 0) motion += `,fade=t=in:st=0:d=${fadeIn}`
  if (fadeOut > 0) motion += `,fade=t=out:st=${Math.max(0, branchSec - fadeOut).toFixed(3)}:d=${fadeOut}`
  return `[${inLabel}]scale=${geo.w}:${geo.h},setsar=1,${motion},format=yuv420p${out}`
}

/** Stage B (MOTION): ONE encode over single-packet branches. Same OOM-safe
 *  shape as the static fast path — video-only, -an, single x264 pass; the
 *  ASS + fades burn on the concatenated timeline. */
export function buildMotionTimelineArgs(o: {
  branches: MotionBranch[]
  assPath: string | null
  outputPath: string
  totalDuration: number
  geo: OutputGeometry
  preset: string
  crf: string
  threads: number
}): string[] {
  const inputArgs: string[] = []
  o.branches.forEach((b) => inputArgs.push(...motionInputArgs(b)))
  // FIX 2 (task fix-2a): frame counts from ABSOLUTE timeline boundaries.
  //   frames_k = round(end_k·fps) − round(start_k·fps)   (min 2)
  // and the LAST branch absorbs the residual (end = round(total·fps)) so
  // Σframes = round(totalDuration·fps) EXACTLY. The boundaries telescope —
  // branch k's end IS branch k+1's start — so rounding cannot drift.
  const totalFrames = Math.max(1, Math.round(o.totalDuration * o.geo.fps))
  const branchFrames = o.branches.map((b, i) => {
    const startF = Math.round(b.startSec * o.geo.fps)
    const endF = i === o.branches.length - 1 ? totalFrames : Math.round(b.endSec * o.geo.fps)
    return Math.max(2, endF - startF)
  })
  const frameSum = branchFrames.reduce((a, b) => a + b, 0)
  if (frameSum !== totalFrames) {
    // min-2 clamps on degenerate branches are the only way this can deviate;
    // log it loudly — the -t cap still bounds the encode to totalDuration.
    console.warn(
      `[video] MOTION frame quantization: Σframes=${frameSum} ≠ round(total·fps)=${totalFrames} (Δ${frameSum - totalFrames}) — timeline may be off by that many frames`
    )
  }
  const chains = o.branches.map((b, i) => {
    // V2: the variant family follows the branch's scene emotion — energetic
    // scenes rotate all four variants, reflective scenes stay in the calm
    // family (requirement #15: the editing reflects the story).
    const family = b.direction?.style === 'calm' ? CALM_MOTION_VARIANTS : MOTION_VARIANTS
    return motionBranchFilter(b, o.geo, i, family[i % family.length], branchFrames[i])
  })
  const concatIn = o.branches.map((_, i) => `[m${i}]`).join('')
  const fadeOutStart = Math.max(0, o.totalDuration - 0.6).toFixed(3)
  let post = `format=yuv420p,fade=t=in:st=0:d=${FADE_SECONDS},fade=t=out:st=${fadeOutStart}:d=0.6`
  if (o.assPath) post += `,ass=${escapeFilterPath(o.assPath)}`
  const filterComplex = [
    ...chains,
    `${concatIn}concat=n=${o.branches.length}:v=1:a=0[vcat]`,
    `[vcat]${post}[vout]`
  ].join(';')
  return [
    '-y', '-hide_banner',
    ...inputArgs,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    '-c:v', 'libx264',
    '-preset', o.preset,
    '-crf', o.crf,
    '-pix_fmt', 'yuv420p',
    '-threads', String(o.threads),
    '-r', String(o.geo.fps),
    '-t', o.totalDuration.toFixed(3),
    '-an', // no audio — Stage C muxes it with stream-copy video
    '-movflags', '+faststart',
    o.outputPath
  ]
}

// ─── B-roll splice planning ─────────────────────────────────────────────────
// (REMOVED — the ad-hoc "largest windows" splice heuristic was replaced by the
//  explicit timeline plan: one REAL video clip after every 3 image segments,
//  validated before rendering. See src/lib/video/timeline.ts.)

/** Stage B: the video-only single-pass encode (the slideshow + karaoke +
 * title/outro ASS, NO audio).
 *
 * CRITICAL DESIGN NOTE (OOM fix, measured on this box): the audio branch must
 * NOT live in this command. When an audio filter_complex branch (adelay/apad/
 * music) runs alongside the SLOW libx264 timeline encode, ffmpeg 7.1's muxer
 * backpressures the fast-ahead audio branch and its queue grows unboundedly —
 * measured 0.3GB→1.7GB RSS and OOM-SIGKILL at frame≈70, reproduced 4/4 times;
 * the identical command with NO audio branch sits flat at ~340MB. The legacy
 * two-pass design dodged this organically (silent clips, then -c:v copy mux),
 * so the fast pipeline mirrors it: Stage B = -an slideshow encode (stable),
 * Stage C = the legacy buildConcatArgs mux (stream-copy video + audio chain —
 * with -c:v copy the muxer consumes video instantly, no imbalance). */
function buildFastVideoArgs(o: {
  listPath: string
  assPath: string | null
  outputPath: string
  totalDuration: number
  geo: OutputGeometry
  preset: string
  crf: string
  threads: number
}): string[] {
  // Video chain: fps-duplicate the per-image frames, gentle fade-in/out at
  // the very start/end, then burn the global ASS (karaoke + title + outro).
  // Plain `-vf` (no filter_complex) — exactly the shape measured stable.
  //
  // TIMELINE FIX (2026-12): `format=yuv420p` runs BEFORE `fps` — any residual
  // pixel-format difference between input JPEGs is absorbed by the format
  // converter, so the fps filter's CFR clock never re-negotiates mid-stream
  // (mixed yuvj420p/yuvj444p inputs previously froze the picture + captions
  // for seconds at each parameter boundary).
  const fadeOutStart = Math.max(0, o.totalDuration - 0.6).toFixed(3)
  let vchain = `format=yuv420p,fps=${o.geo.fps}`
  vchain += `,fade=t=in:st=0:d=${FADE_SECONDS}`
  vchain += `,fade=t=out:st=${fadeOutStart}:d=0.6`
  if (o.assPath) vchain += `,ass=${escapeFilterPath(o.assPath)}`
  return [
    '-y', '-hide_banner',
    '-f', 'concat', '-safe', '0',
    '-i', o.listPath,
    '-vf', vchain,
    '-c:v', 'libx264',
    '-preset', o.preset,
    '-tune', 'stillimage',
    '-crf', o.crf,
    '-pix_fmt', 'yuv420p',
    '-threads', String(o.threads),
    '-r', String(o.geo.fps),
    '-t', o.totalDuration.toFixed(3),
    '-an', // no audio — Stage C muxes it with stream-copy video
    '-movflags', '+faststart',
    o.outputPath
  ]
}

/** Encoder preset/CRF for the fast pipeline — speed/quality balance by scale.
 * veryfast+stillimage ≈ 1.4-1.9× realtime at 1080p (measured); superfast ≈
 * 2.2-3.2×. Long videos switch to superfast so a 20-minute job lands ~10 min
 * wall-clock ( comfortably inside the ≤20-minute budget even with 2 concurrent
 * assembly jobs on this 2-core box). */
function fastEncoderProfile(geo: OutputGeometry, audioDuration: number): { preset: string; crf: string } {
  if (geo.fontScale > 1) return { preset: 'superfast', crf: '21' } // 4K: 4× pixels → faster preset
  if (audioDuration > 600) return { preset: 'superfast', crf: '21' } // >10-min videos: stay fast
  return { preset: 'veryfast', crf: '22' }
}

// ─── RIO v4 — CHUNK-PARALLEL PROFESSIONAL ENGINE (2026-12 upgrade) ──────────
//
// The user's performance + professional-editing overhaul (25 rules). Layer A
// (edit-plan.ts) decides WHAT happens; this function orchestrates and Layer B
// (chunk-render.ts) renders chunks in PARALLEL + premixes audio CONCURRENTLY
// (rule 20), then stream-copy assembles. Every ffmpeg call is stall-guarded
// (rule 18); every reusable artifact is cached (rule 13); the encoder is
// hardware-detected once (rule 15); preview mode renders 360p/12fps for
// timeline validation (rule 16); telemetry records every stage's wall-clock
// (rule 22). Kill-switch: AUTOTUBE_V4=0 restores the v3 fast pipeline.

const V4_ENABLED = process.env.AUTOTUBE_V4 !== '0'

/** v4 geometry: same OutputGeometry shape, but the fps follows the v4 engine
 *  (24 default — cinematic + 20% fewer frames). Preview mode → 640×360@12. */
function v4Geometry(resolution: OutputResolution | undefined, isPreview: boolean): OutputGeometry {
  if (isPreview) {
    return { w: 640, h: 360, fps: 12, fontScale: 0.5, label: 'preview 640×360' }
  }
  const base = getOutputGeometry(resolution)
  return { ...base, fps: outputFps(), label: `${base.label} @${outputFps()}fps` }
}

/** The v4 pipeline. Same shared prep as runFastVideoAssembly (image/audio
 *  staging happens in runVideoAssembly before this). Throws on failure. */
async function runV4VideoAssembly(
  job: VideoJob,
  params: AssembleParams,
  ctx: { imagePaths: string[]; geo: OutputGeometry; stagedAudio: string; outputPath: string }
): Promise<void> {
  const isPreview = params.renderMode === 'preview'
  const tel = new TelemetryCollector()
  const jobDir = path.join(VIDEO_DIR_ROOT, job.id)
  const normDir = path.join(jobDir, 'norm')
  const chunkDir = path.join(jobDir, 'chunks')
  fs.mkdirSync(normDir, { recursive: true })
  fs.mkdirSync(chunkDir, { recursive: true })

  // v4 preview overrides the geometry the caller computed.
  const geo = isPreview ? v4Geometry(params.resolution, true) : { ...ctx.geo, fps: outputFps() }
  if (isPreview) {
    job.resolution = '1080p' // the FINAL output resolution is unaffected
  }

  const N = ctx.imagePaths.length

  // ── Flags + timings (same extraction as the v3 fast path) ──
  const hasSegments = Array.isArray(params.segments) && params.segments.length >= N
  const segments = hasSegments ? (params.segments as string[]).slice(0, N) : new Array(N).fill('')
  const chunkTimings =
    Array.isArray(params.chunkTimings) && params.chunkTimings.length >= N
      ? (params.chunkTimings as ChunkTiming[]).slice(0, N)
      : null
  const titleCardEnabled =
    !!params.titleCardEnabled &&
    typeof params.titleCardText === 'string' &&
    params.titleCardText.trim().length > 0
  const titleCardText = titleCardEnabled ? (params.titleCardText as string).trim() : ''
  const outroEnabled =
    !!params.outroEnabled &&
    typeof params.outroCtaText === 'string' &&
    params.outroCtaText.trim().length > 0
  const outroCtaText = outroEnabled ? (params.outroCtaText as string).trim() : ''
  const highlightsEnabled =
    !!params.textHighlightsEnabled &&
    Array.isArray(params.textHighlights) &&
    params.textHighlights.length > 0
  const highlightByIndex = new Map<number, string>()
  if (highlightsEnabled) {
    for (const h of params.textHighlights as TextHighlight[]) {
      if (
        typeof h.segmentIndex === 'number' &&
        h.segmentIndex >= 0 &&
        h.segmentIndex < N &&
        typeof h.text === 'string' &&
        h.text.trim().length > 0
      ) {
        highlightByIndex.set(h.segmentIndex, h.text.trim())
      }
    }
  }
  job.textHighlightsApplied = highlightsEnabled && highlightByIndex.size > 0
  job.textHighlightsCount = highlightByIndex.size
  job.titleCardApplied = titleCardEnabled
  job.titleCardText = titleCardEnabled ? titleCardText : undefined
  job.outroApplied = outroEnabled
  job.outroCtaText = outroEnabled ? outroCtaText : undefined
  job.transitionsApplied = false // v4 transitions are fade-pairs inside chunks

  const captionsEnabled = !!params.captionsEnabled && (hasSegments || !!chunkTimings)
  const karaokeEnabled =
    captionsEnabled && !!chunkTimings && chunkTimings.some((c) => Array.isArray(c.words) && c.words.length > 0)
  job.captionsApplied = captionsEnabled
  job.wordSyncApplied = karaokeEnabled
  job.variablePacingApplied = true // v4 emotion pacing

  const audioDelay = titleCardEnabled ? TITLE_CARD_DURATION : 0
  const outroDur = outroEnabled ? OUTRO_DURATION : 0
  const totalDuration = audioDelay + params.audioDuration + outroDur

  // ══ LAYER A: the edit decisions ═══════════════════════════════════════════
  // 1) Scene direction (analyzing script → building scene plan).
  job.stage = 'analyzing script'
  tel.mark('scene planning (scene director)')
  const sceneDirection: SceneDirection = directScenes({
    slotTexts: segments.slice(0, N).map((s) => s ?? ''),
    primarySubject: params.primarySubject
  })
  job.editSummary = [...sceneDirection.summary]
  console.log(
    `[video] Job ${job.id}: SCENE DIRECTOR — ${sceneDirection.summary.join(' · ')}; primary subject ${
      params.primarySubject ? `"${params.primarySubject}"` : '(none detected)'
    }`
  )

  // 2) B-roll clips (video clips are FIRST-CLASS assets — user rule 6).
  job.stage = 'preparing assets'
  tel.mark('B-roll clip fetch')
  const hasNarrationWindows = segments.some((s) => (s ?? '').trim().length > 0)
  const sceneDemand = Math.max(
    1,
    Math.min(Math.floor(N / 2.5), Math.max(sceneDirection.clipQueries.length, 1))
  )
  const clipDemand = hasNarrationWindows ? sceneDemand : requiredClipSlots(N)
  const brollDir = path.join(jobDir, 'broll')
  let brollClips: BrollClip[] = []
  let brollSource = 'none'
  if (process.env.AUTOTUBE_BROLL !== '0' && clipDemand >= 1) {
    try {
      const characters = extractCharacterNames(segments.join(' '))
      const broll = await fetchBrollClips({
        segments,
        characters,
        sceneQueries: sceneDirection.clipQueries,
        targetMin: Math.max(2, Math.min(clipDemand, 8)),
        targetMax: Math.max(BROLL_TARGET_MAX, clipDemand),
        destDir: brollDir
      })
      brollClips = broll.clips.filter((c) => fs.existsSync(c.path) && fs.statSync(c.path).size > 30_000)
      brollSource = brollClips.length > 0 ? broll.source : 'none'
    } catch (err) {
      console.warn(
        `[video] Job ${job.id}: B-roll fetch failed (continuing without clips):`,
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  // 3) Media timeline v3 (validated slot/asset structure) …
  job.stage = 'building timeline'
  tel.mark('media timeline (v3 validation)')
  const timelineScenes: TimelineScene[] | undefined = hasNarrationWindows
    ? sceneDirection.scenes.map((s) => ({ startSlot: s.startSlot, endSlot: s.endSlot }))
    : undefined
  const timeline = buildTimelinePlan({
    voiceoverDuration: params.audioDuration,
    imageCount: N,
    availableClips: brollClips.map((c) => ({ durationSec: c.durationSec })),
    scenes: timelineScenes,
    slotWeights: hasNarrationWindows ? sceneDirection.slots.map((s) => s.weight) : undefined
  })
  if (!timeline.validation.ok) {
    throw new Error(
      `Media timeline validation failed — the video is NOT rendered:\n  - ${timeline.validation.errors.join('\n  - ')}`
    )
  }
  job.timeline = timeline
  try {
    fs.writeFileSync(path.join(jobDir, 'timeline.json'), JSON.stringify(timeline, null, 2), 'utf-8')
  } catch {
    /* diagnostic artifact only */
  }
  const planClipCount = timeline.segments.filter((s) => s.kind === 'clip').length
  job.brollApplied = planClipCount > 0
  job.brollCount = planClipCount
  job.brollSource = planClipCount > 0 ? brollSource : 'none'

  // 4) …and the v4 EDIT PLAN on top (Layer A's actual decision output).
  tel.mark('edit plan (v4 Layer A)')
  const faceAnchors = await v4FaceAnchorsCached(ctx.imagePaths)
  const editPlan: EditPlan = buildEditPlan(
    {
      timeline,
      sceneDirection,
      chunkTimings,
      segments,
      voiceoverDuration: params.audioDuration,
      audioDelaySec: audioDelay,
      clipDurations: brollClips.map((c) => c.durationSec),
      seed: hashString(job.id),
      titleCardEnabled,
      outroEnabled,
      titleCardDurationSec: TITLE_CARD_DURATION,
      outroDurationSec: OUTRO_DURATION
    },
    faceAnchors
  )
  job.editSummary = [...sceneDirection.summary, ...editPlan.summary]
  try {
    fs.writeFileSync(path.join(jobDir, 'edit-plan.json'), JSON.stringify(editPlan, null, 2), 'utf-8')
  } catch {
    /* diagnostic artifact only */
  }
  const faceCount = [...(faceAnchors?.values() ?? [])].filter((a) => a.hasFace).length
  job.faceZoomApplied = faceCount > 0
  job.faceZoomCount = faceCount
  job.motionApplied = true
  job.kenBurnsApplied = true
  job.effectsApplied = !isPreview && N >= EFFECT_EVERY_N
  job.effectsCount = 0
  if (!isPreview) {
    for (let i = 0; i < N; i++) if (effectForIndex(i)) job.effectsCount = (job.effectsCount ?? 0) + 1
  }
  console.log(
    `[video] Job ${job.id}: ${editPlan.summary.join('\n  · ')} — ${faceCount} face-locked anchors`
  )

  // ── Sound-design windows (same scene-directed logic). ──
  const imageWindows: { startSec: number; endSec: number }[] = new Array(N)
  for (const shot of editPlan.shots) {
    if (shot.kind === 'image' && shot.assetIndex < N) {
      imageWindows[shot.assetIndex] = { startSec: shot.startSec, endSec: shot.endSec }
    }
  }
  for (let i = 0; i < N; i++) {
    if (!imageWindows[i]) imageWindows[i] = { startSec: audioDelay, endSec: audioDelay + 0.1 }
  }
  const sfxWindows: SfxWindow[] =
    isPreview || process.env.AUTOTUBE_SFX === '0' ? [] : slotSfxWindows(sceneDirection, imageWindows)
  job.sfxApplied = sfxWindows.map((w) => w.label)

  // ── Global ASS (karaoke + title + outro + highlights). ──
  tel.mark('caption track build')
  const assPath =
    captionsEnabled || titleCardEnabled || outroEnabled || job.textHighlightsApplied
      ? path.join(jobDir, 'captions-global.ass')
      : null
  let assContent: string | null = null
  if (assPath) {
    assContent = buildFastGlobalAss({
      chunks: captionsEnabled ? chunkTimings : null,
      audioDelaySec: audioDelay,
      totalDurationSec: totalDuration,
      title: titleCardEnabled ? { text: titleCardText, durationSec: TITLE_CARD_DURATION } : undefined,
      outro: outroEnabled
        ? { ctaText: outroCtaText, startSec: totalDuration - OUTRO_DURATION }
        : undefined,
      highlights: [...highlightByIndex.entries()].map(([i, text]) => ({
        startSec: imageWindows[i]?.startSec ?? 0,
        text
      })),
      segments: captionsEnabled ? segments : undefined,
      imageWindows
    })
    fs.writeFileSync(assPath, assContent, 'utf-8')
  }

  // ══ LAYER B: parallel asset prep + render + audio premix ══════════════════
  // Stage A — normalize with the persistent render cache (rule 13). Motion
  // supersample 1.25× so zoompan ALWAYS crops DOWN (crisp at every zoom).
  job.stage = 'preparing assets'
  tel.mark('image normalization (cached)')
  const ss = isPreview ? 1 : 1.25
  const normW = Math.round(geo.w * ss)
  const normH = Math.round(geo.h * ss)
  interface NormTask {
    idx: number
    src: string
    dst: string
    blurred: boolean
    effectVf?: string
  }
  const normTasks: NormTask[] = []
  if (titleCardEnabled) {
    normTasks.push({ idx: -1, src: ctx.imagePaths[0], dst: path.join(normDir, 'title.jpg'), blurred: true })
  }
  for (let i = 0; i < N; i++) {
    normTasks.push({
      idx: i,
      src: ctx.imagePaths[i],
      dst: path.join(normDir, `img-${String(i).padStart(4, '0')}.jpg`),
      blurred: false,
      effectVf: !isPreview ? effectForIndex(i)?.vf : undefined
    })
  }
  if (outroEnabled) {
    normTasks.push({ idx: -2, src: ctx.imagePaths[N - 1], dst: path.join(normDir, 'outro.jpg'), blurred: true })
  }
  const normWorkers = Math.min(PASS1_PARALLEL_WORKERS, normTasks.length)
  let normDone = 0
  let nextNorm = 0
  let normCacheHits = 0
  const runNormWorkerV4 = async (): Promise<void> => {
    for (;;) {
      const t = normTasks[nextNorm++]
      if (!t) return
      // Cache lookup: content hash + geometry + effect (rule 13 — the SAME
      // asset is NEVER processed twice).
      const key = cacheKey(
        'norm',
        t.src,
        `${normW}x${normH}|${t.blurred ? 'blur' : 'sharp'}|${t.effectVf ?? 'none'}`
      )
      const cached = cacheFilePath('norm', key)
      if (cached) {
        try {
          fs.copyFileSync(cached, t.dst)
          normCacheHits++
          normDone++
          continue
        } catch {
          /* fall through to fresh normalize */
        }
      }
      const args = buildFastNormalizeArgs(t.src, t.dst, geo, t.blurred, {
        supersample: ss,
        effect: t.effectVf
      })
      try {
        await runFFmpeg(args)
        cacheCommitFile('norm', key, t.dst, false)
      } catch (firstErr) {
        try {
          await runFFmpeg(args)
          cacheCommitFile('norm', key, t.dst, false)
        } catch (err2) {
          throw new Error(
            `Stage A could not normalize image ${t.idx < 0 ? '(card background)' : `#${t.idx + 1}`}: ${
              err2 instanceof Error ? err2.message : String(err2)
            } (first attempt: ${firstErr instanceof Error ? firstErr.message : String(firstErr)})`
          )
        }
      }
      normDone++
      job.progress = Math.min(20, Math.round((normDone / normTasks.length) * 20))
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, normWorkers) }, () => runNormWorkerV4()))
  console.log(
    `[video] Job ${job.id}: Stage A done — ${normTasks.length} images normalized (${normCacheHits} cache hits, ${normWorkers} workers)`
  )
  await assertUniformInputs(
    normTasks.map((t) => t.dst),
    `${normW},${normH},yuvj420p`,
    'Stage A normalized images (v4 supersampled)'
  )

  // ── Chunk-parallel render + audio premix, CONCURRENTLY (rule 20) ──
  job.stage = 'rendering video'
  tel.mark('chunk renders + audio premix (parallel)')
  const encoder = await detectEncoderProfile()
  const libProfile = libx264Profile(geo.fontScale, params.audioDuration)
  const preset = isPreview ? 'ultrafast' : libProfile.preset
  const crf = isPreview ? '30' : libProfile.crf
  const chunkWorkers = Math.max(1, Math.min(EFFECTIVE_CPU_CORES, plan_chunkCap(editPlan)))
  const threadsPerChunk = Math.max(1, Math.floor(EFFECTIVE_CPU_CORES / chunkWorkers))
  const chunkCtx: ChunkRenderCtx = {
    totalDuration,
    fps: geo.fps,
    w: geo.w,
    h: geo.h,
    imagePath: (i) => path.join(normDir, `img-${String(i).padStart(4, '0')}.jpg`),
    cardPath: (which) => path.join(normDir, `${which}.jpg`),
    clipPath: (i) => brollClips[i]?.path ?? '',
    assContent,
    encoder,
    preset,
    crf,
    threads: threadsPerChunk,
    chunkDir
  }
  console.log(
    `[video] Job ${job.id}: RIO v4 ${isPreview ? 'PREVIEW' : 'FINAL'} — ${editPlan.chunks.length} chunk(s) × ${chunkWorkers} workers (${encoder.label}, ${preset}/crf${crf}, ${geo.fps}fps, ${threadsPerChunk} threads/chunk)`
  )

  // Audio premix (voice + music bed measured + SFX + limiter) — runs WHILE
  // the chunk renders encode. Preview skips music/SFX entirely.
  const premixPath = path.join(jobDir, 'premixed.m4a')
  let bedGainDb: number | null = null
  const audioPremix = (async (): Promise<void> => {
    if (!isPreview && params.musicPath) {
      const ducking = await computeMusicDucking(ctx.stagedAudio, params.musicPath)
      job.audioQc = {
        voiceMeanDb: ducking.voiceMeanDb ?? undefined,
        musicMeanDb: ducking.musicMeanDb ?? undefined,
        musicBedGainDb: ducking.musicBedGainDb ?? undefined
      }
      bedGainDb = ducking.musicBedGainDb ?? null
      if (ducking.musicBedGainDb != null) {
        console.log(
          `[video] Job ${job.id}: narration-dominant premix — voice ${ducking.voiceMeanDb?.toFixed(1)} dB, music ${ducking.musicMeanDb?.toFixed(1)} dB → bed ${ducking.musicBedGainDb.toFixed(1)} dB`
        )
      }
    }
    await premixAudioFile({
      audioPath: ctx.stagedAudio,
      outPath: premixPath,
      totalDuration,
      musicPath: isPreview ? null : params.musicPath,
      audioDelay,
      outroDuration: outroDur,
      bedGainDb,
      sfx: isPreview ? [] : sfxWindows
    })
  })()

  const tChunks = Date.now()
  const renderResult = await renderEditPlanChunks(editPlan, chunkCtx, {
    workerCount: chunkWorkers,
    onProgress: (e) => {
      tel.observeMemory()
      // Chunks+audio occupy 20→80 of the overall bar.
      job.progress = Math.min(80, Math.round(20 + e.frac * 60))
      if (job.startedAt && e.secondsDone > 1) {
        const elapsed = Math.max(0.1, (Date.now() - tChunks) / 1000)
        const remaining = Math.max(0, e.totalSeconds - e.secondsDone)
        job.etaSeconds = Math.max(1, Math.round(remaining / Math.max(0.1, e.secondsDone / elapsed) + 10))
      }
    },
    onChunkDone: (idx, mode, ms) => {
      console.log(`[video] Job ${job.id}: chunk ${idx} (${mode}) done in ${(ms / 1000).toFixed(1)}s`)
    }
  })
  await audioPremix
  console.log(
    `[video] Job ${job.id}: chunks+audio done — ${renderResult.modes.filter((m) => m === 'motion').length}/${editPlan.chunks.length} motion, ${renderResult.workers} workers`
  )

  // ── Assembly: concat (stream copy) + premix mux (stream copy both). ──
  job.stage = 'finalizing'
  tel.mark('assembly (concat + mux)')
  const silentPath = path.join(jobDir, 'silent.mp4')
  await concatChunkFiles(renderResult.chunkPaths, silentPath, editPlan.totalDuration)
  await muxPremixedAudio(silentPath, premixPath, ctx.outputPath, editPlan.totalDuration)

  // ── Audio QC (rule 21) — one bounded re-mix at bed −3 dB when clipped. ──
  if (!isPreview) {
    tel.mark('audio QC')
    try {
      const out = await probeVolumeDb(ctx.outputPath)
      if (out?.meanDb != null) job.audioQc = { ...job.audioQc, finalMeanDb: out.meanDb }
      if (out?.maxDb != null) job.audioQc = { ...job.audioQc, finalMaxDb: out.maxDb }
      const clipped = out != null && out.maxDb != null && out.maxDb > -0.05
      job.audioQc = { ...job.audioQc, clipped }
      if (clipped && params.musicPath && bedGainDb != null) {
        const fixed = Math.max(-40, bedGainDb - 3)
        console.warn(
          `[video] Job ${job.id}: audio QC — clipping (peak ${out?.maxDb?.toFixed(1)} dB) → re-mixing once at bed ${fixed} dB`
        )
        await premixAudioFile({
          audioPath: ctx.stagedAudio,
          outPath: premixPath,
          totalDuration,
          musicPath: params.musicPath,
          audioDelay,
          outroDuration: outroDur,
          bedGainDb: fixed,
          sfx: sfxWindows
        })
        await muxPremixedAudio(silentPath, premixPath, ctx.outputPath, editPlan.totalDuration)
        job.audioQc = { ...job.audioQc, musicBedGainDb: fixed, fixed: true }
      } else if (!clipped) {
        console.log(
          `[video] Job ${job.id}: audio QC PASS — mean ${out?.meanDb?.toFixed(1) ?? '?'} dB, peak ${out?.maxDb?.toFixed(1) ?? '?'} dB`
        )
      }
    } catch (err) {
      console.warn(
        `[video] Job ${job.id}: audio QC probe failed (keeping render):`,
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  // ── Finalize + telemetry (rules 21-23) ──
  tel.mark('finalize probes')
  if (!fs.existsSync(ctx.outputPath)) {
    throw new Error('FFmpeg finished but the output MP4 is missing.')
  }
  const stat = fs.statSync(ctx.outputPath)
  if (stat.size < 10000) {
    throw new Error(`The output MP4 is suspiciously small (${stat.size} bytes). The encode likely failed.`)
  }
  const measuredDuration = await probeDuration(ctx.outputPath)
  const measuredGeo = await probeVideoGeometry(ctx.outputPath)
  if (measuredGeo) {
    job.videoWidth = measuredGeo.width
    job.videoHeight = measuredGeo.height
    console.log(
      `[video] Job ${job.id}: geometry ${measuredGeo.width}×${measuredGeo.height} (${measuredGeo.codec}) — expected ${geo.w}×${geo.h} → ${measuredGeo.width === geo.w && measuredGeo.height === geo.h ? 'MATCH ✓' : 'MISMATCH ✗'}`
    )
  }
  job.videoPath = ctx.outputPath
  job.fileSize = stat.size
  job.videoDuration = Math.round((measuredDuration || params.audioDuration) * 10) / 10
  job.progress = 100
  job.stage = 'done'
  job.status = 'done'
  job.doneAt = Date.now()
  job.etaSeconds = undefined

  const telemetry = tel.build({
    engine: 'v4-chunked',
    renderMode: isPreview ? 'preview' : 'final',
    videoDurationSec: job.videoDuration,
    chunkWorkers: renderResult.workers,
    chunkModes: renderResult.modes,
    encoder: {
      encoder: encoder.encoder,
      isHardware: encoder.isHardware,
      preset,
      crf,
      fps: geo.fps
    }
  })
  job.telemetry = telemetry
  appendTelemetryJsonl(job, telemetry)
  console.log(
    `[video] Job ${job.id} DONE (v4 ${isPreview ? 'preview' : 'final'}): ${(stat.size / (1024 * 1024)).toFixed(2)}MB, ${job.videoDuration}s, ${N} images —\n  ${formatTelemetryReport(telemetry).join('\n  ')}`
  )

  // Clean intermediates (the output MP4 is self-contained).
  try {
    if (fs.existsSync(normDir)) fs.rmSync(normDir, { recursive: true, force: true })
    if (fs.existsSync(chunkDir)) fs.rmSync(chunkDir, { recursive: true, force: true })
    if (fs.existsSync(silentPath)) fs.unlinkSync(silentPath)
    if (fs.existsSync(premixPath)) fs.unlinkSync(premixPath)
    if (assPath && fs.existsSync(assPath)) fs.unlinkSync(assPath)
  } catch {
    /* ignore cleanup errors */
  }
}

/** Chunk worker cap: 2 on this class of box (memory-first), 3+ only when the
 *  plan is big enough to benefit AND memory allows. */
function plan_chunkCap(plan: EditPlan): number {
  if (plan.chunks.length <= 1) return 1
  const avail = availableMemoryMb()
  const cap = plan.chunks.length >= 4 && avail != null && avail > 2600 ? 3 : 2
  return cap
}

function hashString(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** Face anchors with a persistent whole-batch cache (rule 13): the batch key
 *  is the ordered list of every image's content hash — identical image sets
 *  (re-drives, re-renders, reused assets) skip the Python/OpenCV pass. */
async function v4FaceAnchorsCached(
  imagePaths: string[]
): Promise<Map<number, FaceAnchor> | null> {
  if (imagePaths.length === 0) return new Map()
  const hashes = imagePaths.map((p) => contentHashSync(p))
  const key = cacheKey('facebatch', imagePaths[0], hashes.join(','))
  const cached = await cachedJson<FaceAnchor[]>(
    'facebatch',
    `${key}:v2`,
    async () => {
      const anchors = await detectFaceAnchors(imagePaths)
      if (!anchors) return []
      return [...anchors.values()]
    }
  )
  if (!cached || cached.length === 0) return null
  const out = new Map<number, FaceAnchor>()
  cached.forEach((a, i) => out.set(a.index >= 0 ? a.index : i, a))
  return out
}

/** Persist the telemetry of every finished render as JSONL (rule 22). */
function appendTelemetryJsonl(job: VideoJob, t: VideoTelemetry): void {
  try {
    const fsx = fs
    const line = JSON.stringify({
      jobId: job.id,
      at: new Date().toISOString(),
      engine: t.engine,
      renderMode: t.renderMode,
      videoDurationSec: t.videoDurationSec,
      totalProcessingMs: t.totalProcessingMs,
      stages: t.stages,
      chunkWorkers: t.chunkWorkers,
      encoder: t.encoder,
      cache: t.cache,
      speedRatio: t.speedRatio,
      budget: t.budget
    })
    fsx.appendFileSync(path.join(process.cwd(), 'db', 'render-cache', 'telemetry.jsonl'), line + '\n')
  } catch {
    /* telemetry persistence is best-effort */
  }
}

/** The fast pipeline itself. Called from runVideoAssembly after the shared
 * prep (geometry, image existence, staged audio). Throws on failure — the
 * caller's catch/finally handle job error state + staged-audio cleanup. */
async function runFastVideoAssembly(
  job: VideoJob,
  params: AssembleParams,
  ctx: { imagePaths: string[]; geo: OutputGeometry; stagedAudio: string; outputPath: string }
): Promise<void> {
  const jobDir = path.join(VIDEO_DIR_ROOT, job.id)
  const normDir = path.join(jobDir, 'norm')
  fs.mkdirSync(normDir, { recursive: true })

  const N = ctx.imagePaths.length
  const geo = ctx.geo

  // ── Compute the display timeline (EXACT chunk lock) ──
  const hasSegments = Array.isArray(params.segments) && params.segments.length >= N
  const segments = hasSegments ? (params.segments as string[]).slice(0, N) : new Array(N).fill('')
  const chunkTimings =
    Array.isArray(params.chunkTimings) && params.chunkTimings.length >= N
      ? (params.chunkTimings as ChunkTiming[]).slice(0, N)
      : null

  const titleCardEnabled =
    !!params.titleCardEnabled &&
    typeof params.titleCardText === 'string' &&
    params.titleCardText.trim().length > 0
  const titleCardText = titleCardEnabled ? (params.titleCardText as string).trim() : ''
  const outroEnabled =
    !!params.outroEnabled &&
    typeof params.outroCtaText === 'string' &&
    params.outroCtaText.trim().length > 0
  const outroCtaText = outroEnabled ? (params.outroCtaText as string).trim() : ''
  const highlightsEnabled =
    !!params.textHighlightsEnabled &&
    Array.isArray(params.textHighlights) &&
    params.textHighlights.length > 0
  const highlightByIndex = new Map<number, string>()
  if (highlightsEnabled) {
    for (const h of params.textHighlights as TextHighlight[]) {
      if (
        typeof h.segmentIndex === 'number' &&
        h.segmentIndex >= 0 &&
        h.segmentIndex < N &&
        typeof h.text === 'string' &&
        h.text.trim().length > 0
      ) {
        highlightByIndex.set(h.segmentIndex, h.text.trim())
      }
    }
  }
  job.textHighlightsApplied = highlightsEnabled && highlightByIndex.size > 0
  job.textHighlightsCount = highlightByIndex.size
  job.titleCardApplied = titleCardEnabled
  job.titleCardText = titleCardEnabled ? titleCardText : undefined
  job.outroApplied = outroEnabled
  job.outroCtaText = outroEnabled ? outroCtaText : undefined
  job.transitionsApplied = false // hard cuts — no xfade windows (motion supplies the life)

  const captionsEnabled = !!params.captionsEnabled && (hasSegments || !!chunkTimings)
  const karaokeEnabled =
    captionsEnabled &&
    !!chunkTimings &&
    chunkTimings.some((c) => Array.isArray(c.words) && c.words.length > 0)
  job.captionsApplied = captionsEnabled
  job.wordSyncApplied = karaokeEnabled
  job.variablePacingApplied =
    (Array.isArray(params.segments) && params.segments.length >= N) ||
    (Array.isArray(params.chunkTimings) && params.chunkTimings.length >= N)

  const audioDelay = titleCardEnabled ? TITLE_CARD_DURATION : 0
  const outroDur = outroEnabled ? OUTRO_DURATION : 0
  const totalDuration = audioDelay + params.audioDuration + outroDur

  // ══ RULES 2 + 3 + NO-REPEAT: THE EXPLICIT MEDIA TIMELINE ═════════════════
  // The duration of every media segment is decided HERE, in code, before a
  // single frame is encoded — never "let the video engine decide". The plan
  // (src/lib/video/timeline.ts) materializes segments with explicit
  // startTime / endTime / duration / assetId:
  //
  //   • image slots      = CEILING(voiceoverSeconds / 5) (validated)
  //   • image duration   ≤ 5.0s — HARD cap; a 40-second image is impossible
  //                        by construction (residuals go to clip segments or
  //                        spread across images under the cap)
  //   • no image repeat  = every assetId unique + a content-level aHash gate
  //   • clip placement   = one REAL video clip after every 3 image segments
  //                        (image, image, image, CLIP, …; final partial group
  //                        of 1-2 images ends the video deterministically)
  //
  // The plan is validated (throwing before any encode) and persisted to the
  // job + <jobDir>/timeline.json so the rendered structure is inspectable.

  // ── DUPLICATE-CONTENT CHECK (relevance-over-variety aware) ──
  // Unique images are still the engine's FIRST goal — but the fetch engine's
  // final fallback (production rules #6/#8/#12) deliberately REUSES the most
  // relevant existing project photo when every unique search is exhausted:
  // one highly relevant image reused beats five unrelated images, and VIDEO
  // COMPLETION always wins over an individual asset imperfection. So a
  // duplicate pair is now a WARNED-and-continued condition, never a dead
  // render. (Manual uploads / engine misses can still produce them — the log
  // + telemetry keep it honest for anyone inspecting the timeline.)
  job.stage = 'validating the media timeline (5s image rule, clip cadence)'
  {
    const dupPairs = await findDuplicateImagePairs(ctx.imagePaths)
    if (dupPairs.length > 0) {
      const pairs = dupPairs
        .slice(0, 6)
        .map((d) => `#${d.a + 1} ≈ #${d.b + 1}`)
        .join(', ')
      console.warn(
        `[video] Job ${job.id}: ${dupPairs.length} reused image pair(s) in the timeline (${pairs}) — relevance over variety (production rules #6/#12); rendering continues.`
      )
    }
  }

  // ── RULE 3 clip demand + motion decision. Real video clips can only join
  // the MOTION timeline (the static concat-demuxer path cannot mix codecs);
  // on the static path (giant videos) the shortfall is reported honestly on
  // the plan and images fill the time — each still ≤ 5s. ──
  //
  // V2: the SCENE DIRECTOR decides demand. Clips anchor to scene boundaries
  // (the story decides where footage helps — requirement #1/#4), capped at
  // floor(N/2.5); the every-3 counter is only the fallback when no narration
  // windows exist (no captions/chunks).
  const sceneDirection: SceneDirection = directScenes({
    slotTexts: segments.slice(0, N).map((s) => s ?? ''),
    primarySubject: params.primarySubject
  })
  const hasNarrationWindows = segments.some((s) => (s ?? '').trim().length > 0)
  const sceneDemand = Math.max(
    1,
    Math.min(Math.floor(N / 2.5), Math.max(sceneDirection.clipQueries.length, 1))
  )
  const clipDemand = hasNarrationWindows ? sceneDemand : requiredClipSlots(N)
  const useMotion = process.env.AUTOTUBE_MOTION !== '0' && N + clipDemand <= MOTION_MAX_BRANCHES
  job.editSummary = sceneDirection.summary
  console.log(
    `[video] Job ${job.id}: SCENE DIRECTOR — ${sceneDirection.summary.join(' · ')}; primary subject ${
      params.primarySubject ? `"${params.primarySubject}"` : '(none detected)'
    }`
  )
  const brollDir = path.join(jobDir, 'broll')
  let brollClips: BrollClip[] = []
  let brollSource = 'none'
  if (process.env.AUTOTUBE_BROLL !== '0' && clipDemand >= 1 && useMotion) {
    job.stage = 'fetching scene-relevant B-roll clips (YouTube / Wikimedia)'
    try {
      const characters = extractCharacterNames(segments.join(' '))
      const broll = await fetchBrollClips({
        segments,
        characters,
        // V2 — semantic, subject-anchored targets from the scene director
        // (requirement #2/#6: a clip is chosen because it serves the scene,
        // never for variety's sake).
        sceneQueries: sceneDirection.clipQueries,
        targetMin: Math.max(2, Math.min(clipDemand, 8)),
        targetMax: Math.max(BROLL_TARGET_MAX, clipDemand),
        destDir: brollDir
      })
      brollClips = broll.clips.filter((c) => fs.existsSync(c.path) && fs.statSync(c.path).size > 30_000)
      brollSource = brollClips.length > 0 ? broll.source : 'none'
    } catch (err) {
      console.warn(
        `[video] Job ${job.id}: B-roll fetch failed (continuing without clips):`,
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  // ── Build + validate the plan. Static path → clips reported as shortfall. ──
  // V2: scenes + per-slot rhythm weights drive the plan when narration
  // windows exist; otherwise the every-3 fallback (v2 behavior, unchanged).
  const timelineScenes: TimelineScene[] | undefined = hasNarrationWindows
    ? sceneDirection.scenes.map((s) => ({ startSlot: s.startSlot, endSlot: s.endSlot }))
    : undefined
  const timeline = buildTimelinePlan({
    voiceoverDuration: params.audioDuration,
    imageCount: N,
    availableClips: useMotion ? brollClips.map((c) => ({ durationSec: c.durationSec })) : [],
    scenes: timelineScenes,
    slotWeights: hasNarrationWindows ? sceneDirection.slots.map((s) => s.weight) : undefined
  })
  if (!timeline.validation.ok) {
    throw new Error(
      `Media timeline validation failed — the video is NOT rendered:\n  - ${timeline.validation.errors.join('\n  - ')}`
    )
  }
  job.timeline = timeline
  try {
    fs.writeFileSync(
      path.join(jobDir, 'timeline.json'),
      JSON.stringify(timeline, null, 2),
      'utf-8'
    )
  } catch {
    /* diagnostic artifact only */
  }

  // Honest B-roll bookkeeping: what the TIMELINE actually contains.
  const planClipCount = timeline.segments.filter((s) => s.kind === 'clip').length
  job.brollApplied = planClipCount > 0
  job.brollCount = planClipCount
  job.brollSource = planClipCount > 0 ? brollSource : 'none'

  // ── Per-image display windows (absolute clock) derived from the PLAN. ──
  // (Used by the ASS fallback captions + highlight anchors. The karaoke
  // captions themselves stay locked to the AUDIO clock via chunkTimings.)
  const imageWindows: { startSec: number; endSec: number }[] = new Array(N)
  for (const seg of timeline.segments) {
    if (seg.kind === 'image' && seg.imageIndex !== undefined) {
      imageWindows[seg.imageIndex] = {
        startSec: audioDelay + seg.startTime,
        endSec: audioDelay + seg.endTime
      }
    }
  }
  for (let i = 0; i < N; i++) {
    if (!imageWindows[i]) imageWindows[i] = { startSec: audioDelay, endSec: audioDelay + 0.1 }
  }

  // ── V2 SOUND DESIGN (requirement #16): subtle procedural ambience for the
  // scenes that warrant it (crowd / rain / wind), Level 2 — above the music
  // bed, UNDER the narration, sidechain-ducked by it (requirement #17). The
  // windows use the ABSOLUTE video clock (title-card delay included). ──
  const sfxWindows: SfxWindow[] =
    process.env.AUTOTUBE_SFX === '0' ? [] : slotSfxWindows(sceneDirection, imageWindows)
  job.sfxApplied = sfxWindows.map((w) => w.label)

  const planImgDurs = timeline.segments
    .filter((s) => s.kind === 'image')
    .map((s) => s.duration)
  console.log(
    `[video] Job ${job.id}: TIMELINE PLAN v${timeline.version} — voiceover ${timeline.voiceoverDuration.toFixed(2)}s → ` +
      `requiredImageSlots=CEILING(${timeline.voiceoverDuration.toFixed(1)}/5)=${timeline.requiredImageSlots}, images=${timeline.imageCount}, ` +
      `image duration ${Math.min(...planImgDurs).toFixed(2)}/${Math.max(...planImgDurs).toFixed(2)}s (min/max, cap ${MAX_IMAGE_SEGMENT_SECONDS}s), ` +
      `clips=${timeline.clipCount} (${timeline.clipRule})${timeline.clipsShortfall > 0 ? `, clipsShortfall=${timeline.clipsShortfall} (honest report — images fill, still ≤5s)` : ''}, ` +
      `segments=${timeline.segments.length} — validation OK`
  )

  console.log(
    `[video] Job ${job.id}: FAST single-pass pipeline — ${N} images, ` +
      `${params.audioDuration.toFixed(1)}s audio, ${geo.label}, ` +
      `preset=${fastEncoderProfile(geo, params.audioDuration).preset}, ` +
      `pacing=PLAN (explicit ≤5s segments), ` +
      `karaoke=${karaokeEnabled ? 'ON' : 'off'}, titleCard=${titleCardEnabled ? 'ON' : 'off'}, ` +
      `highlights=${job.textHighlightsApplied ? `ON (${highlightByIndex.size})` : 'off'}, ` +
      `outro=${outroEnabled ? 'ON' : 'off'}, music=${params.musicPath ? 'ON' : 'off'}`
  )

  // Face anchors (motion path only) — one Python/OpenCV batch over the
  // ORIGINAL images; runs concurrently with Stage A below.
  const facePromise = useMotion ? detectFaceAnchors(ctx.imagePaths) : Promise.resolve(null)
  job.effectsApplied = N >= EFFECT_EVERY_N
  job.effectsCount = 0
  for (let i = 0; i < N; i++) if (effectForIndex(i)) job.effectsCount = (job.effectsCount ?? 0) + 1

  // ── Stage A: normalize every image ONCE (parallel worker pool) ──
  job.stage = 'assembling'
  const tStageA = Date.now()
  interface NormTask {
    idx: number
    src: string
    dst: string
    blurred: boolean
    /** stylize effect to bake in (owner request — every 3rd image). */
    effectVf?: string
  }
  const normTasks: NormTask[] = []
  if (titleCardEnabled) {
    normTasks.push({
      idx: -1,
      src: ctx.imagePaths[0],
      dst: path.join(normDir, 'title.jpg'),
      blurred: true
    })
  }
  for (let i = 0; i < N; i++) {
    const eff = effectForIndex(i)
    normTasks.push({
      idx: i,
      src: ctx.imagePaths[i],
      dst: path.join(normDir, `img-${String(i).padStart(4, '0')}.jpg`),
      blurred: false,
      effectVf: eff?.vf
    })
  }
  if (outroEnabled) {
    normTasks.push({
      idx: -2,
      src: ctx.imagePaths[N - 1],
      dst: path.join(normDir, 'outro.jpg'),
      blurred: true
    })
  }

  const workers = Math.min(PASS1_PARALLEL_WORKERS, normTasks.length)
  let normDone = 0
  let nextNorm = 0
  const runNormWorker = async (): Promise<void> => {
    while (true) {
      const t = normTasks[nextNorm++]
      if (!t) return
      const args = buildFastNormalizeArgs(t.src, t.dst, geo, t.blurred, {
        effect: t.effectVf
      })
      try {
        await runFFmpeg(args)
      } catch (firstErr) {
        // One retry (transient decode hiccup), then hard failure — the
        // pipeline guarantees every staged image encodes.
        try {
          await runFFmpeg(args)
        } catch (err2) {
          throw new Error(
            `Stage A could not normalize image ${t.idx < 0 ? '(card background)' : `#${t.idx + 1}`}: ${
              err2 instanceof Error ? err2.message : String(err2)
            } (first attempt: ${firstErr instanceof Error ? firstErr.message : String(firstErr)})`
          )
        }
      }
      normDone++
      job.progress = Math.min(8, Math.round((normDone / normTasks.length) * 8))
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, workers) }, () => runNormWorker()))
  const stageAMs = Date.now() - tStageA
  console.log(
    `[video] Job ${job.id}: Stage A done — ${normTasks.length} images normalized in ` +
      `${(stageAMs / 1000).toFixed(1)}s (${(stageAMs / normTasks.length).toFixed(0)}ms/image, ` +
      `${workers} workers)`
  )

  // ── STRICT GUARD: every normalized JPEG must share the SAME stream params
  // (see assertUniformInputs). A single mismatched file breaks the concat
  // timeline — frozen picture + stuck captions. Fail the job loudly instead
  // of shipping a broken video. ──
  await assertUniformInputs(
    normTasks.map((t) => t.dst),
    `${geo.w},${geo.h},yuvj420p`,
    'Stage A normalized images'
  )

  // ── Await the face anchors (started before Stage A; one cv2 batch) ──
  const faceAnchors = await facePromise
  const faceCount = useMotion
    ? [...(faceAnchors?.values() ?? [])].filter((a) => a.hasFace).length
    : 0
  job.faceZoomApplied = useMotion && faceCount > 0
  job.faceZoomCount = faceCount
  // motionApplied/kenBurnsApplied are set by the timeline builder below
  // (true only when the MOTION encode actually runs).

  // ── Build the global ASS ──
  const assPath = captionsEnabled || titleCardEnabled || outroEnabled || job.textHighlightsApplied
    ? path.join(jobDir, 'captions-global.ass')
    : null
  if (assPath) {
    const ass = buildFastGlobalAss({
      chunks: captionsEnabled ? chunkTimings : null,
      audioDelaySec: audioDelay,
      totalDurationSec: totalDuration,
      title: titleCardEnabled ? { text: titleCardText, durationSec: TITLE_CARD_DURATION } : undefined,
      outro: outroEnabled
        ? { ctaText: outroCtaText, startSec: totalDuration - OUTRO_DURATION }
        : undefined,
      highlights: [...highlightByIndex.entries()].map(([i, text]) => ({
        startSec: imageWindows[i]?.startSec ?? 0,
        text
      })),
      segments: captionsEnabled ? segments : undefined,
      imageWindows
    })
    fs.writeFileSync(assPath, ass, 'utf-8')
  }

  // ══ Timeline construction ════════════════════════════════════════════════
  // MOTION path: single-packet BRANCHES (see the MOTION TIMELINE block) —
  // every PLAN segment becomes exactly one branch: image branches carry
  // Ken-Burns zoom/pan on their face anchor; CLIP segments join directly as
  // FINITE VIDEO INPUTS (real footage, not extracted frames). STATIC path
  // (giant videos, > MOTION_MAX_BRANCHES): concat-demuxer entries; the plan
  // is built WITHOUT clips there (the demuxer cannot mix h264 with stills —
  // the shortfall is reported honestly on the plan, images fill, still ≤5s).
  const profile = fastEncoderProfile(geo, params.audioDuration)
  const silentPath = path.join(jobDir, 'silent.mp4')
  const listPath = path.join(jobDir, 'fast-list.txt')
  let encodeArgs: string[]

  if (useMotion) {
    const branches: MotionBranch[] = []
    // Every branch is pushed in timeline order carrying its ABSOLUTE
    // [startSec, endSec) window (cursor = previous branch's end, first
    // branch starts at 0). Frame quantization in buildMotionTimelineArgs
    // derives each branch's frame count from these absolute boundaries.
    const pushBranch = (b: Omit<MotionBranch, 'startSec' | 'endSec'>): void => {
      const startSec = branches.length > 0 ? branches[branches.length - 1].endSec : 0
      branches.push({ ...b, startSec, endSec: startSec + b.durationSec })
    }
    if (titleCardEnabled) {
      pushBranch({ path: path.join(normDir, 'title.jpg'), kind: 'card', durationSec: TITLE_CARD_DURATION })
    }
    // ── PLAN-DRIVEN branches: one branch per timeline segment. Image
    // segments are ≤ 5s by construction (validated) — the old >8s window
    // guard/slicing (which reused the same file) is gone: an image appears
    // exactly ONCE. Clip segments are real video files. Each image branch
    // carries its SLOT DIRECTION from the scene director (emotion zoom cap,
    // motion family, scene-boundary fade) so the edit reflects the story. ──
    for (const seg of timeline.segments) {
      if (seg.kind === 'image') {
        const i = seg.imageIndex ?? 0
        const dir = sceneDirection.slots[i]
        pushBranch({
          path: path.join(normDir, `img-${String(i).padStart(4, '0')}.jpg`),
          kind: 'image',
          durationSec: Math.max(0.1, seg.duration),
          imageIndex: i,
          anchor: anchorFor(faceAnchors, i),
          direction: dir
            ? { zMax: dir.zMax, style: dir.style, fadeIn: dir.fadeIn, fadeOut: dir.fadeOut }
            : undefined
        })
      } else {
        const clip = brollClips[seg.clipIndex ?? 0]
        if (!clip) continue // plan/asset mismatch guarded by validation
        // Clamp to the REAL asset length — the plan already did; this is a
        // final belt-and-braces bound so the -t input clamp can never cut a
        // branch short of its window.
        const take = Math.max(1.0, Math.min(seg.duration, clip.durationSec - 0.05))
        pushBranch({ path: clip.path, kind: 'clip', durationSec: take })
      }
    }
    if (outroEnabled) {
      pushBranch({ path: path.join(normDir, 'outro.jpg'), kind: 'card', durationSec: OUTRO_DURATION })
    }
    job.motionApplied = true
    job.kenBurnsApplied = true
    console.log(
      `[video] Job ${job.id}: MOTION timeline — ${branches.length} branches ` +
        `(${N} images ×≤${MAX_IMAGE_SEGMENT_SECONDS}s, ${planClipCount} REAL video clips, ` +
        `${faceCount} face-locked, ${job.effectsCount} effects, zoom ≤${MOTION_ZOOM})`
    )
    encodeArgs = buildMotionTimelineArgs({
      branches,
      assPath,
      outputPath: silentPath,
      totalDuration,
      geo,
      preset: profile.preset,
      crf: profile.crf,
      threads: ENCODE_THREADS
    })
  } else {
    // STATIC path (giant videos): concat-demuxer entries driven by the SAME
    // validated plan. The plan has no clip segments on this path (honest
    // shortfall — the demuxer cannot mix h264 video with stills, and frame
    // extraction would violate "a clip is an actual video asset"), so entries
    // are pure image segments: each ≤ 5s, every image shown exactly once,
    // durations summing to the voiceover length.
    const entries: FastListEntry[] = []
    if (titleCardEnabled) {
      entries.push({ path: path.join(normDir, 'title.jpg'), duration: TITLE_CARD_DURATION })
    }
    for (const seg of timeline.segments) {
      if (seg.kind !== 'image') continue // no clips on the static path
      const i = seg.imageIndex ?? 0
      entries.push({
        path: path.join(normDir, `img-${String(i).padStart(4, '0')}.jpg`),
        duration: Math.max(0.1, seg.duration)
      })
    }
    if (outroEnabled) {
      entries.push({ path: path.join(normDir, 'outro.jpg'), duration: OUTRO_DURATION })
    }
    writeFastConcatList(listPath, entries)
    encodeArgs = buildFastVideoArgs({
      listPath,
      assPath,
      outputPath: silentPath,
      totalDuration,
      geo,
      preset: profile.preset,
      crf: profile.crf,
      threads: ENCODE_THREADS
    })
  }

  // ── Stage B: ONE video-only encode over the whole timeline (stable — no
  // audio branch in the filtergraph; see the OOM note on buildFastVideoArgs) ──

  const tStageB = Date.now()
  await runFFmpeg(encodeArgs, (secondsEncoded) => {
    const pct = Math.min(1, secondsEncoded / Math.max(1, totalDuration))
    job.progress = Math.min(85, Math.round(8 + pct * 77))
    if (job.startedAt && secondsEncoded > 1) {
      const elapsed = Math.max(0.1, (Date.now() - tStageB) / 1000)
      const rate = secondsEncoded / elapsed
      const remaining = Math.max(0, totalDuration - secondsEncoded)
      job.etaSeconds = Math.max(1, Math.round(remaining / Math.max(0.1, rate) + 5))
    }
  })
  const stageBMs = Date.now() - tStageB
  console.log(
    `[video] Job ${job.id}: Stage B (single video-only encode, ${useMotion ? 'MOTION' : 'static'}) done in ${(stageBMs / 1000).toFixed(1)}s — ` +
      `${(totalDuration / Math.max(0.1, stageBMs / 1000)).toFixed(2)}× realtime ` +
      `(${profile.preset}${useMotion ? '' : ', concat list'})`
  )

  // ── Stage C: mux voiceover (+ music ducking / title delay / outro pad) into
  // the silent video with STREAM-COPY video — the battle-tested legacy
  // buildConcatArgs command (video copies instantly, so the audio filtergraph
  // never outruns the muxer — the OOM-free shape). ──
  const muxListPath = path.join(jobDir, 'mux-list.txt')
  fs.writeFileSync(
    muxListPath,
    `file '${silentPath.replace(/'/g, "'\\''")}'\n`,
    'utf-8'
  )
  const tStageC = Date.now()
  try {
    // NARRATION-DOMINANT MUX: measures both sources, mixes with the computed
    // bed gain + ducking + limiter, and audio-QCs the finished file (rules
    // #13-16 — one bounded re-mux if anything clipped). V2: the procedural
    // ambience windows (scene-directed sound design) join the same graph,
    // Level 2 under the narration.
    await muxFinalAudio(
      job,
      muxListPath,
      ctx.stagedAudio,
      ctx.outputPath,
      totalDuration,
      params.musicPath,
      audioDelay,
      outroDur,
      (secondsEncoded) => {
        const pct = Math.min(1, secondsEncoded / Math.max(1, totalDuration))
        job.progress = Math.min(98, Math.round(85 + pct * 13))
      },
      sfxWindows
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Stage C (audio mux) failed: ${msg}`)
  }
  const stageCMs = Date.now() - tStageC
  console.log(
    `[video] Job ${job.id}: Stage C (audio mux, stream-copy video) done in ${(stageCMs / 1000).toFixed(1)}s` +
      `${params.musicPath ? ' + music ducking' : ''}${titleCardEnabled ? ' + title-card delay' : ''}${outroEnabled ? ' + outro pad' : ''}`
  )

  // ── Finalize (probe + job fields + cleanup) ──
  job.stage = 'finalizing'
  job.progress = 99

  if (!fs.existsSync(ctx.outputPath)) {
    throw new Error('FFmpeg finished but the output MP4 is missing.')
  }
  const stat = fs.statSync(ctx.outputPath)
  if (stat.size < 10000) {
    throw new Error(
      `The output MP4 is suspiciously small (${stat.size} bytes). The encode likely failed.`
    )
  }

  const measuredDuration = await probeDuration(ctx.outputPath)
  const measuredGeo = await probeVideoGeometry(ctx.outputPath)
  if (measuredGeo) {
    job.videoWidth = measuredGeo.width
    job.videoHeight = measuredGeo.height
    const matches = measuredGeo.width === geo.w && measuredGeo.height === geo.h
    console.log(
      `[video] Job ${job.id} geometry: ${measuredGeo.width}×${measuredGeo.height} (${measuredGeo.codec})` +
        ` — expected ${geo.w}×${geo.h} → ${matches ? 'MATCH ✓' : 'MISMATCH ✗'}`
    )
  }

  job.videoPath = ctx.outputPath
  job.fileSize = stat.size
  job.videoDuration = Math.round((measuredDuration || params.audioDuration) * 10) / 10
  job.progress = 100
  job.stage = 'done'
  job.status = 'done'
  job.doneAt = Date.now()
  job.etaSeconds = undefined

  const totalMs = Date.now() - (job.startedAt ?? Date.now())
  console.log(
    `[video] Job ${job.id} DONE (fast pipeline): ${(stat.size / (1024 * 1024)).toFixed(2)}MB, ` +
      `${job.videoDuration}s, ${N} images, ${geo.label} — total wall-clock ${(totalMs / 1000).toFixed(1)}s ` +
      `(${(totalDuration / Math.max(0.1, totalMs / 1000)).toFixed(2)}× realtime)`
  )

  // Clean intermediates (the output MP4 is self-contained).
  try {
    if (fs.existsSync(normDir)) fs.rmSync(normDir, { recursive: true, force: true })
    if (fs.existsSync(listPath)) fs.unlinkSync(listPath)
    if (fs.existsSync(silentPath)) fs.unlinkSync(silentPath)
    if (fs.existsSync(muxListPath)) fs.unlinkSync(muxListPath)
    if (assPath && fs.existsSync(assPath)) fs.unlinkSync(assPath)
    if (fs.existsSync(path.join(jobDir, 'broll-frames'))) {
      fs.rmSync(path.join(jobDir, 'broll-frames'), { recursive: true, force: true })
    }
  } catch {
    /* ignore cleanup errors */
  }
}

export async function runVideoAssembly(job: VideoJob, params: AssembleParams): Promise<void> {
  // RULE 5: a job cancelled (deleted) while queued must not start rendering —
  // cancelVideoJob removes it from the live map, so a detached job object
  // (or a map entry that no longer points at this object) means STOP.
  if (jobs.get(job.id) !== job) {
    console.log(`[video] Job ${job.id} skipped — it was cancelled/deleted before assembly started.`)
    return
  }
  const jobDir = path.join(VIDEO_DIR_ROOT, job.id)
  fs.mkdirSync(jobDir, { recursive: true })

  const outputPath = path.join(jobDir, 'output.mp4')
  const audioExt = params.audioMime.includes('wav') ? 'wav' : params.audioMime.includes('ogg') ? 'ogg' : 'mp3'
  const stagedAudio = path.join(jobDir, `audio.${audioExt}`)
  const clipsDir = path.join(jobDir, 'clips')
  fs.mkdirSync(clipsDir, { recursive: true })

  try {
    // ── Stage 1: prepare inputs ──────────────────────────────────────────────
    job.stage = 'preparing'
    job.startedAt = Date.now()

    // Phase 6 P4 — output resolution. Compute the geometry ONCE and thread it
    // through every Pass-1 builder (per-clip, title-card, outro). Pass 2
    // (xfade + concat/mux) inherits whatever resolution Pass-1 produced — no
    // change needed there.
    const geo = getOutputGeometry(params.resolution)
    job.resolution = params.resolution === '4k' ? '4k' : '1080p'
    console.log(`[video] Resolution: ${geo.label} (fontScale=${geo.fontScale})`)

    // Verify every image exists on disk before we start a long encode.
    const imagePaths: string[] = []
    for (let i = 0; i < params.imageCount; i++) {
      const p = getImagePath(params.imageJobId, i)
      if (!fs.existsSync(p)) {
        throw new Error(
          `Image #${i} is missing on disk (job ${params.imageJobId}). Generate the AI images first.`
        )
      }
      imagePaths.push(p)
    }

    if (!fs.existsSync(params.audioPath)) {
      throw new Error('Voiceover audio file is missing. Generate the voiceover first.')
    }

    // Stage the audio into the job dir (so the path is stable + discoverable).
    fs.copyFileSync(params.audioPath, stagedAudio)

    // ── RIO v4 — CHUNK-PARALLEL PROFESSIONAL ENGINE (default ON).
    // AUTOTUBE_V4=0 restores the v3 fast single-pass pipeline below.
    if (V4_ENABLED) {
      await runV4VideoAssembly(job, params, {
        imagePaths,
        geo,
        stagedAudio,
        outputPath
      })
      return // v4 handled finalize; outer finally cleans stagedAudio
    }

    // ── FAST SINGLE-PASS PIPELINE (2026-10 speed fix — see the big comment
    // block above). ONE normalize pass + ONE full-timeline encode replaces the
    // 387-clip Pass-1 + smart-cut Pass-2 machinery (which measured ~4h for a
    // 20-minute / 387-image video on this 2-core box). Set
    // AUTOTUBE_FAST_ASSEMBLY=0 to restore the legacy cinematic pipeline.
    if (FAST_ASSEMBLY_ENABLED) {
      await runFastVideoAssembly(job, params, {
        imagePaths,
        geo,
        stagedAudio,
        outputPath
      })
      return // fast fn handled finalize; outer finally cleans stagedAudio
    }

    // ── Stage 2a: per-image clip encoding (Pass 1) ───────────────────────────
    job.stage = 'assembling'

    // DUPLICATE-CONTENT CHECK (relevance-over-variety aware — same policy as
    // the fast path above): the engine's reuse fallback can deliberately put
    // the same relevant picture in two slots; the render NEVER dies on it
    // (production rule: VIDEO COMPLETION over individual asset failure).
    {
      const dupPairs = await findDuplicateImagePairs(imagePaths)
      if (dupPairs.length > 0) {
        const pairs = dupPairs
          .slice(0, 6)
          .map((d) => `#${d.a + 1} ≈ #${d.b + 1}`)
          .join(', ')
        console.warn(
          `[video] Job ${job.id}: ${dupPairs.length} reused image pair(s) in the timeline (${pairs}) — relevance over variety (production rules #6/#12); rendering continues.`
        )
      }
    }

    // Phase 5B — variable pacing: if we have at least `imageCount` script
    // segments, distribute the voiceover duration proportionally to each
    // segment's character count (clamped to [3, 5]s). Otherwise fall back to
    // the legacy fixed 4s-per-image pacing.
    const hasSegments = Array.isArray(params.segments) && params.segments.length >= params.imageCount
    const segments = hasSegments
      ? (params.segments as string[]).slice(0, params.imageCount)
      : new Array(params.imageCount).fill('')

    // Phase 6 P1 — Smart Transitions. Only active when there are >= 2 clips
    // (a single clip has no boundaries to transition between).
    const transitionsEnabled = !!params.transitionsEnabled && imagePaths.length > 1

    // ── WORD-SYNCED TRIPLE-LOCK (2026-09) — exact chunk timing mode ──────────
    // When the voiceover's own chunk timings are present, clip i's duration is
    // chunk i's EXACT audio window (endMs − startMs) — plus one TRANSITION_DURATION
    // of "right-boundary slack" per clip when xfade is on. With that slack:
    //   clipStartVideo(i) = Σ chunkDur(0..i−1) = chunkAudioStart(i)
    // (see smart-cut: clip i+1's local 0 lands where clip i's local
    // dur_i − T lands). So clip-local time == chunk-relative AUDIO time by
    // construction → the karaoke caption events and the image switch both land
    // EXACTLY on the narration they belong to. The last clip absorbs any tiny
    // merge/rounding residual so the total still matches the voiceover.
    const chunkTimings =
      Array.isArray(params.chunkTimings) && params.chunkTimings.length >= params.imageCount
        ? (params.chunkTimings as ChunkTiming[]).slice(0, params.imageCount)
        : null

    // ── RULES 2 + 3 (LEGACY PATH) — the explicit timeline plan governs the
    // per-image durations here too. The old chunk-timed/variable/fixed pacing
    // could park one image for 10-40s (residual on the last clip); now the
    // SAME validated plan drives this path (no B-roll machinery on the legacy
    // path — the clip shortfall is reported honestly on the plan, images fill
    // the whole duration, each ≤ 5s).
    const legacyTimeline = buildTimelinePlan({
      voiceoverDuration: params.audioDuration,
      imageCount: params.imageCount,
      availableClips: []
    })
    if (!legacyTimeline.validation.ok) {
      throw new Error(
        `Media timeline validation failed — the video is NOT rendered:\n  - ${legacyTimeline.validation.errors.join('\n  - ')}`
      )
    }
    job.timeline = legacyTimeline
    try {
      fs.writeFileSync(
        path.join(jobDir, 'timeline.json'),
        JSON.stringify(legacyTimeline, null, 2),
        'utf-8'
      )
    } catch {
      /* diagnostic artifact only */
    }
    job.brollApplied = false
    job.brollCount = 0
    job.brollSource = 'none'

    // When transitions are ON, the xfade filter in Pass 2 overlaps each pair
    // of clips by TRANSITION_DURATION seconds, which SHORTENS the total video by
    // (N-1)*TD. Inflate the per-clip duration budget by exactly that slack so
    // the final video still matches the voiceover length.
    const transitionOverlap = transitionsEnabled ? (imagePaths.length - 1) * TRANSITION_DURATION : 0
    const effectiveDuration = params.audioDuration + transitionOverlap

    // Plan image durations (each ≤ 5s, validated), proportionally inflated by
    // the xfade overlap budget (still ≤ 5s + one transition span of visual
    // overlap, never a 40s park). The residual goes to the LAST clip bounded
    // by the plan cap so RULE 2 can never be breached silently.
    let durations: number[] = legacyTimeline.segments
      .filter((s) => s.kind === 'image')
      .sort((a, b) => (a.imageIndex ?? 0) - (b.imageIndex ?? 0))
      .map((s) => s.duration)
    {
      const scaleFactor = effectiveDuration / params.audioDuration
      durations = durations.map((d) => Math.round(d * scaleFactor * 1000) / 1000)
      const sum = durations.reduce((a, b) => a + b, 0)
      const residual = effectiveDuration - sum
      if (Math.abs(residual) > 0.001 && durations.length > 0) {
        const N = durations.length
        const per = residual / N
        durations = durations.map((d) => Math.max(0.8, Math.round((d + per) * 1000) / 1000))
      }
    }

    // Compute the content-aware transition type for each boundary (clip i → i+1).
    const transitionTypes: TransitionType[] = []
    if (transitionsEnabled) {
      for (let i = 0; i < imagePaths.length - 1; i++) {
        transitionTypes.push(chooseTransition(segments[i] || '', segments[i + 1] || '', i))
      }
    }

    const captionsEnabled = !!params.captionsEnabled && (hasSegments || !!chunkTimings)
    // WORD-SYNCED KARAOKE: available when exact chunk timings carry per-word
    // timings. Falls back to the legacy whole-segment drawtext otherwise.
    const karaokeEnabled =
      captionsEnabled &&
      !!chunkTimings &&
      chunkTimings.some((c) => Array.isArray(c.words) && c.words.length > 0)
    job.wordSyncApplied = karaokeEnabled
    const captionsDir = captionsEnabled ? path.join(jobDir, 'captions') : ''
    if (captionsEnabled) fs.mkdirSync(captionsDir, { recursive: true })

    // Phase 6 P2 — Title card + text highlights state.
    //
    // Title card: only enabled when BOTH `titleCardEnabled` is true AND the
    // LLM produced a non-empty `titleCardText`. The card is encoded once (using
    // the FIRST image as background) and prepended to the concat/xfade chain.
    // The voiceover audio is delayed by TITLE_CARD_DURATION via `adelay` so the
    // card plays silently (or with music at full volume when music is enabled).
    //
    // Text highlights: only enabled when BOTH `textHighlightsEnabled` is true
    // AND the LLM produced a non-empty `textHighlights` array. The highlights
    // are mapped by segmentIndex for O(1) lookup per-clip during Pass 1.
    const titleCardEnabled =
      !!params.titleCardEnabled &&
      typeof params.titleCardText === 'string' &&
      params.titleCardText.trim().length > 0
    const titleCardText = titleCardEnabled ? (params.titleCardText as string).trim() : ''

    const highlightsEnabled =
      !!params.textHighlightsEnabled &&
      Array.isArray(params.textHighlights) &&
      params.textHighlights.length > 0

    // Map: segmentIndex → highlight text. (The LLM is constrained to at most 5
    // highlights, and parseHighlights de-duplicates by segmentIndex.)
    const highlightByIndex = new Map<number, string>()
    if (highlightsEnabled) {
      for (const h of params.textHighlights as TextHighlight[]) {
        if (
          typeof h.segmentIndex === 'number' &&
          h.segmentIndex >= 0 &&
          h.segmentIndex < params.imageCount &&
          typeof h.text === 'string' &&
          h.text.trim().length > 0
        ) {
          highlightByIndex.set(h.segmentIndex, h.text.trim())
        }
      }
    }
    // Re-sync the job record (in case the LLM returned fewer than expected).
    job.textHighlightsApplied = highlightsEnabled && highlightByIndex.size > 0
    job.textHighlightsCount = highlightByIndex.size

    // Per-clip highlight textfile directory (mirrors the captions dir pattern
    // — avoids FFmpeg's drawtext quoting/escaping pitfalls).
    const highlightsDir =
      job.textHighlightsApplied ? path.join(jobDir, 'highlights') : ''
    if (job.textHighlightsApplied) fs.mkdirSync(highlightsDir, { recursive: true })

    const titleCardClipPath = path.join(jobDir, 'title-card.mp4')
    const titleCardTextFile = path.join(jobDir, 'title-card.txt')

    // Phase 6 P3 — Outro End Card. Only enabled when BOTH `outroEnabled` is
    // true AND the caller passed a non-empty `outroCtaText`. The outro is
    // encoded once (using the LAST image as background) and appended to the
    // concat/xfade chain. The voiceover audio is padded with `apad` silence
    // through the outro so the audio stream matches the video length, and the
    // music (if enabled) continues through the outro, fading out at the end.
    const outroEnabled =
      !!params.outroEnabled &&
      typeof params.outroCtaText === 'string' &&
      params.outroCtaText.trim().length > 0
    const outroCtaText = outroEnabled ? (params.outroCtaText as string).trim() : ''
    // Re-sync the job record (the API route already resolved the LLM/fallback
    // CTA, so this is just a consistency guard).
    job.outroApplied = outroEnabled
    job.outroCtaText = outroEnabled ? outroCtaText : undefined

    const outroClipPath = path.join(jobDir, 'outro.mp4')
    const outroThanksFile = path.join(jobDir, 'outro-thanks.txt')
    const outroCtaFile = path.join(jobDir, 'outro-cta.txt')

    const clipPaths: string[] = imagePaths.map((_, i) => path.join(clipsDir, `clip-${String(i).padStart(3, '0')}.mp4`))

    const kbEnabled = KEN_BURNS_ENABLED
    console.log(
      `[video] Job ${job.id}: starting Pass 1 (encoding ${imagePaths.length} clips, ` +
      `${params.audioDuration.toFixed(1)}s audio, Ken Burns=${kbEnabled ? 'ON' : 'OFF'}` +
      `${params.musicPath ? `, music=ON` : ', music=OFF'}` +
      `, captions=${captionsEnabled ? 'ON' : 'OFF'}` +
      `, transitions=${transitionsEnabled ? `ON (${transitionTypes.length} xfade)` : 'OFF'}` +
      `, titleCard=${titleCardEnabled ? `ON ("${titleCardText.slice(0, 40)}${titleCardText.length > 40 ? '…' : ''}")` : 'OFF'}` +
      `, highlights=${job.textHighlightsApplied ? `ON (${highlightByIndex.size})` : 'OFF'}` +
      `, outro=${outroEnabled ? `ON ("${outroCtaText.slice(0, 40)}${outroCtaText.length > 40 ? '…' : ''}")` : 'OFF'}` +
      `, pacing=${chunkTimings ? 'EXACT (chunk-timed)' : hasSegments ? 'VARIABLE' : 'FIXED'}` +
      `, wordSync=${karaokeEnabled ? 'ON (word-by-word karaoke)' : 'off'}` +
      `, resolution=${geo.label}) — two-pass memory-bounded pipeline` +
      `${geo.fontScale > 1 ? ' [4K: ~2-3× slower + ~4× memory]' : ''}`
    )

    // Phase 6 P2 — Pre-encode the TITLE CARD clip (before the N image clips)
    // if enabled. Same memory profile as a regular clip (~100MB peak — single
    // image, single pass, no full-frame buffering).
    if (titleCardEnabled) {
      fs.writeFileSync(titleCardTextFile, titleCardText, 'utf-8')
      const titleArgs = buildTitleCardArgs(
        imagePaths[0],
        titleCardClipPath,
        TITLE_CARD_DURATION,
        titleCardTextFile,
        geo
      )
      try {
        await runFFmpeg(titleArgs)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`Pass 1 (title card) failed: ${msg}`)
      }
    }

    // Phase 6 P3 — Pre-encode the OUTRO END CARD clip (after the title card,
    // before the N image clips — order doesn't matter here since both are
    // standalone single-image encodes). Uses the LAST image as the blurred+
    // darkened background. Same memory profile as the title card (~100MB peak).
    if (outroEnabled) {
      fs.writeFileSync(outroThanksFile, 'Thanks for watching', 'utf-8')
      fs.writeFileSync(outroCtaFile, outroCtaText, 'utf-8')
      const outroArgs = buildOutroArgs(
        imagePaths[imagePaths.length - 1],
        outroClipPath,
        OUTRO_DURATION,
        outroThanksFile,
        outroCtaFile,
        geo
      )
      try {
        await runFFmpeg(outroArgs)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`Pass 1 (outro) failed: ${msg}`)
      }
    }

    // Encode clips in PARALLEL (Pass 1 worker pool — SPEED OPTIMIZATION
    // 2026-05-12). Replaces the old sequential loop. With 2-core sandboxes
    // this halves Pass 1 wall-clock time (44 clips × 1.8s sequential ≈ 80s →
    // 44/2 × 1.8s ≈ 40s parallel). Each parallel worker uses `-threads 1`
    // (passed via buildClipEncodeArgs's threads param) so 2 workers × 1 thread
    // = 2 libx264 threads on 2 cores — no oversubscription.
    //
    // Per-clip memory stays bounded at ~100MB peak. With 2 workers that's
    // ~200MB peak total — well within the sandbox memory budget.
    const PASS1_WEIGHT = 0.85 // Pass 1 default weight (legacy concat path)
    // Phase 6 P1 — when smart transitions are on, Pass 2 runs N-1 sequential
    // xfade re-encode steps (much heavier than the concat stream-copy), so give
    // Pass 1 a smaller progress share in that case.
    const useXfade = transitionsEnabled
    const pass1Weight = useXfade ? 0.5 : PASS1_WEIGHT
    // Phase 6 P2 — when the title card is enabled, the title card clip counts
    // as one extra Pass-1 unit. Add a small slice to Pass 1's budget.
    // Phase 6 P3 — same for the outro end card.
    const pass1Extra = (titleCardEnabled ? 0.04 : 0) + (outroEnabled ? 0.04 : 0)
    const pass1Base = pass1Weight - pass1Extra

    // ── Step 1: Pre-compute all per-clip args (CPU-only, fast, ~1ms/clip) ──
    // We do this BEFORE the parallel encode so the buildClipEncodeArgs call
    // (which writes caption + highlight textfiles) doesn't race with itself
    // across workers — different paths so safe, but easier to reason about
    // when separated. Each entry also carries its progress base.
    interface Pass1Task {
      idx: number
      args: string[]
      clipDuration: number
      baseProgress: number
    }
    const tasks: Pass1Task[] = []
    for (let i = 0; i < imagePaths.length; i++) {
      const clipDuration = durations[i]
      const kbVariant = kbEnabled ? getKenBurnsVariant(i) : undefined

      // WORD-SYNCED KARAOKE — write this chunk's per-word .ass events. The
      // events use clip-local times (== chunk-relative AUDIO times, see the
      // duration lock above), so each word appears exactly when it is spoken.
      let assFilePath: string | undefined
      if (karaokeEnabled && chunkTimings) {
        const chunk = chunkTimings[i]
        if (chunk && Array.isArray(chunk.words) && chunk.words.length > 0) {
          assFilePath = path.join(captionsDir, `karaoke-${String(i).padStart(3, '0')}.ass`)
          fs.writeFileSync(assFilePath, buildKaraokeAss(chunk, clipDuration), 'utf-8')
        }
      }

      // Phase 5B — write the wrapped caption text to a per-clip file so
      // drawtext's textfile= option can read it without escaping headaches.
      // (Legacy fallback only — skipped when the karaoke .ass is present.)
      let captionText = ''
      let captionFilePath: string | undefined
      if (captionsEnabled && !assFilePath) {
        const wrapped = wrapCaption(segments[i] || chunkTimings?.[i]?.text || '')
        if (wrapped) {
          captionText = wrapped
          captionFilePath = path.join(captionsDir, `cap-${String(i).padStart(3, '0')}.txt`)
          // drawtext reads textfile as UTF-8 by default. The literal newline
          // in the file becomes a line break in the rendered caption.
          fs.writeFileSync(captionFilePath, wrapped, 'utf-8')
        }
      }

      // Phase 6 P2 — write the highlight textfile for this clip if flagged.
      let highlightText = ''
      let highlightFilePath: string | undefined
      if (job.textHighlightsApplied && highlightByIndex.has(i)) {
        highlightText = highlightByIndex.get(i)!
        highlightFilePath = path.join(highlightsDir, `hl-${String(i).padStart(3, '0')}.txt`)
        fs.writeFileSync(highlightFilePath, highlightText, 'utf-8')
      }

      const args = buildClipEncodeArgs(
        imagePaths[i],
        clipPaths[i],
        clipDuration,
        kbVariant,
        captionText,
        captionFilePath,
        transitionsEnabled,
        i === 0,
        i === imagePaths.length - 1,
        highlightText,
        highlightFilePath,
        geo,
        assFilePath,
        // Pass 1 parallel mode: 1 thread per worker (avoids oversubscription
        // when 2 clips encode simultaneously).
        1
      )
      // Title card + outro already burned their Pass-1 units of progress;
      // offset the per-clip base so the math stays correct. (Each consumes
      // 0.04 of the total budget — pass1Extra captures both.)
      const titleCardProgress = titleCardEnabled ? 0.04 * 100 : 0
      const outroProgress = outroEnabled ? 0.04 * 100 : 0
      const baseProgress =
        (titleCardProgress + outroProgress) +
        (i / imagePaths.length) * pass1Base * 100
      tasks.push({ idx: i, args, clipDuration, baseProgress })
    }

    // ── Step 2: Run the worker pool (PASS1_PARALLEL_WORKERS concurrent) ──
    // A simple bounded concurrency pool: pull tasks from the front, run
    // up to W in parallel. Each completed clip updates its slice of progress.
    // ETA is recomputed from the aggregate progress.
    let nextTaskIdx = 0
    const completedClips = new Set<number>()
    const workerCount = Math.min(PASS1_PARALLEL_WORKERS, tasks.length)

    // ETA MODEL INPUTS (honest-ETA fix, Issue 1):
    //   expectedTotalDuration — the exact video length Pass 2 will encode ONCE
    //     (Σ all clip durations − (inputs−1)×T; title/outro included).
    //   pass1VideoSeconds    — total video-seconds Pass 1 encodes (Σ durations).
    // Both feed the predictor below: pass2 predicted cost scales with the
    // MEASURED encode rate, so the UI ETA reflects the real pipeline shape
    // (Pass 1 + ONE full-timeline encode) instead of naive linear extrapolation
    // — the exact bug that showed "ETA ~1m52s" for a job that took 58 minutes.
    const pass1VideoSeconds =
      durations.reduce((a, b) => a + b, 0) +
      (titleCardEnabled ? TITLE_CARD_DURATION : 0) +
      (outroEnabled ? OUTRO_DURATION : 0)
    const expectedInputCount =
      imagePaths.length + (titleCardEnabled ? 1 : 0) + (outroEnabled ? 1 : 0)
    const expectedTotalDuration =
      pass1VideoSeconds - Math.max(0, expectedInputCount - 1) * (useXfade ? TRANSITION_DURATION : 0)

    console.log(
      `[video] Job ${job.id}: Pass 1 parallel pool starting — ${tasks.length} clips, ` +
      `${workerCount} worker${workerCount === 1 ? '' : 's'} (threads=1/clip, ${EFFECTIVE_CPU_CORES} effective cores detected${EFFECTIVE_CPU_CORES < (os.cpus()?.length || 1) ? ` (cgroup-limited; host reports ${os.cpus()?.length})` : ''})`
    )

    const runOneTask = async (task: Pass1Task): Promise<void> => {
      try {
        await runFFmpeg(
          task.args,
          (secondsEncoded) => {
            // Per-clip progress: clip duration is ~4s, so this is fine-grained.
            const clipPct = Math.min(1, secondsEncoded / task.clipDuration)
            const perClipShare = (pass1Base * 100 / imagePaths.length)
            const totalPct = task.baseProgress + clipPct * perClipShare
            // Aggregate progress: completed clips (full share) + the in-flight
            // workers' partial share. This gives a smooth, monotonic progress
            // curve even with multiple workers.
            let aggPct = (titleCardEnabled ? 0.04 * 100 : 0) + (outroEnabled ? 0.04 * 100 : 0)
            for (const doneIdx of completedClips) {
              aggPct += perClipShare
            }
            aggPct += clipPct * perClipShare
            // Use whichever is higher — the current worker's view or the
            // aggregate — so progress never goes backwards if a slow worker
            // reports before a fast one.
            const finalPct = Math.max(aggPct, totalPct)
            job.progress = Math.min(99, Math.round(finalPct))
            // HONEST ETA (Issue 1 fix): predict BOTH passes.
            //   Pass 1 remaining: measured clip fraction rate (smooth, monotonic).
            //   Pass 2 predicted: expectedTotalDuration encoded ONCE at the
            //     measured encode rate (video-seconds per wall-second), +25%
            //     for the N-input decode overhead of the single-pass xfade.
            //   + a few seconds for the final audio mux (audio-only encode).
            if (job.startedAt && finalPct > 1) {
              const elapsed = Math.max(0.1, (Date.now() - job.startedAt) / 1000)
              const fraction = Math.min(1, finalPct / (pass1Weight * 100))
              const fracRate = fraction / elapsed // Pass-1 fraction per second
              const pass1Remaining = fracRate > 0 ? (1 - fraction) / fracRate : 30
              const encodedVideoSeconds = Math.max(1, fraction * pass1VideoSeconds)
              const encodeRate = encodedVideoSeconds / elapsed
              const pass2Predicted = useXfade
                ? (expectedTotalDuration / encodeRate) * 1.25 + 3
                : 5 // concat path: stream-copy, near-instant
              job.etaSeconds = Math.max(1, Math.round(pass1Remaining + pass2Predicted))
            }
          }
        )
        completedClips.add(task.idx)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`Pass 1 (clip ${task.idx + 1}/${imagePaths.length}) failed: ${msg}`)
      }
    }

    // Spawn workerCount workers; each pulls the next task until the queue
    // is drained. Errors propagate via Promise rejection.
    const workers: Promise<void>[] = []
    const runWorker = async (): Promise<void> => {
      while (true) {
        const taskIdx = nextTaskIdx++
        if (taskIdx >= tasks.length) return
        await runOneTask(tasks[taskIdx])
      }
    }
    for (let w = 0; w < workerCount; w++) {
      workers.push(runWorker())
    }
    try {
      await Promise.all(workers)
    } catch (err) {
      // The first rejection wins; the rest of the workers will finish their
      // in-flight clips before Promise.all resolves (we don't abort them).
      throw err
    }

    // ── Stage 2b: concat/xfade clips + mux audio (Pass 2) ──────────────────────
    // Phase 6 P1 — choose the Pass 2 strategy. When smart transitions are ON,
    // we build the video via a SEQUENTIAL xfade build-up (one transition at a
    // time, each step opening only 2 seekable file inputs — memory-safe). When
    // OFF, we use the concat demuxer (stream copy, fast, legacy behavior).
    //
    // Phase 6 P2 — when the title card is enabled, prepend it to the Pass 2
    // chain (xfade path: an extra xfade step titleCard→clip0; concat path:
    // an extra entry at the top of the list). The voiceover audio is delayed
    // by TITLE_CARD_DURATION via `adelay` so the title card plays silently (or
    // with music at full volume).
    //
    // Phase 6 P3 — when the outro is enabled, append it to the Pass 2 chain
    // (xfade path: an extra xfade step lastClip→outro with transition='fade';
    // concat path: an extra entry at the end of the list). The voiceover audio
    // is padded with `apad` silence through the outro, and the music (if on)
    // continues through the outro, fading out at the very end (1.5s).
    let listPath = ''

    const extraXfadeSteps = (titleCardEnabled ? 1 : 0) + (outroEnabled ? 1 : 0)
    console.log(
      `[video] Job ${job.id}: Pass 1 done — ${clipPaths.length} clips encoded` +
      `${titleCardEnabled ? ' + title card' : ''}${outroEnabled ? ' + outro' : ''}. ` +
      `Starting Pass 2 (${useXfade ? `smart-cut xfade (${imagePaths.length - 1 + extraXfadeSteps} transitions — bodies stream-copied, only 0.5s windows re-encoded: O(N), was O(N²))` : 'concat demuxer (stream copy)'}${params.musicPath ? ' + music ducking' : ''}${titleCardEnabled ? ' + title card (audio delayed)' : ''}${outroEnabled ? ' + outro (audio padded)' : ''}).`
    )
    job.progress = Math.round(pass1Weight * 100)

    if (useXfade) {
      // ── Pass 2a: SMART-CUT xfade (PRODUCTION FIX, Issue 1 — PRIMARY path) ──
      // Stream-copies every clip body, re-encodes ONLY the (N−1)×0.5s
      // transition windows, then concat-demuxes the segments — O(N) work,
      // flat memory, frame-exact timeline (identical visual output to the old
      // sequential build-up, which was O(N²) → 58 minutes at this scale).
      // Falls back to the chunked-tree xfade merge if smart-cut ever fails.
      const interDir = path.join(jobDir, 'xfade-steps')

      // Ordered input list: [title card?] + all clips + [outro?]. Each entry
      // carries the transition at its LEFT boundary:
      //   titleCard → clip0 = 'fade'        (mirrors the old first step)
      //   clip i → clip i+1 = transitionTypes[i] (content-aware, Phase 6 P1)
      //   last clip → outro = 'fade'        (mirrors the old last step)
      const xfadeInputs: XfadeInput[] = []
      if (titleCardEnabled) {
        xfadeInputs.push({
          path: titleCardClipPath,
          duration: TITLE_CARD_DURATION,
          transition: 'fade'
        })
      }
      for (let i = 0; i < clipPaths.length; i++) {
        const leftTransition: TransitionType =
          i === 0 ? 'fade' : (transitionTypes[i - 1] ?? 'fade')
        xfadeInputs.push({
          path: clipPaths[i],
          duration: durations[i],
          transition: leftTransition
        })
      }
      if (outroEnabled) {
        xfadeInputs.push({
          path: outroClipPath,
          duration: OUTRO_DURATION,
          transition: 'fade'
        })
      }

      // xfade pass gets 90% of the Pass-2 budget; the final audio-mux gets 10%.
      const xfadeBudget = (1 - pass1Weight) * 0.9
      const pass2StartedAt = Date.now()

      let videoListPath: string
      let videoTotalDuration: number
      try {
        // ── PRIMARY: smart-cut (stream-copy bodies + 15-frame transitions) ──
        const sc = await runSmartCutXfadePass(
          xfadeInputs,
          interDir,
          (unitsDone, unitsTotal) => {
            const unitPct = Math.min(1, unitsDone / Math.max(1, unitsTotal))
            job.progress = Math.min(
              99,
              Math.round((pass1Weight + unitPct * xfadeBudget) * 100)
            )
            // ETA from the measured unit rate + the final audio-mux estimate
            // (AAC encode runs ~20× realtime → ≈ totalDuration/20 seconds).
            if (job.startedAt && unitsDone > 2) {
              const elapsed = Math.max(0.1, (Date.now() - pass2StartedAt) / 1000)
              const rate = unitsDone / elapsed
              const remaining = Math.max(0, unitsTotal - unitsDone) / Math.max(0.01, rate)
              const muxEstimate = Math.max(4, expectedTotalDuration / 20)
              job.etaSeconds = Math.max(1, Math.round(remaining + muxEstimate))
            }
          }
        )
        videoListPath = sc.listPath
        videoTotalDuration = sc.totalDuration
      } catch (scErr) {
        // ── FALLBACK: chunked-tree single-pass xfade merge (memory-guarded) ──
        const scMsg = scErr instanceof Error ? scErr.message : String(scErr)
        console.warn(
          `[video] Job ${job.id}: smart-cut pass failed (${scMsg.slice(0, 200)}) → ` +
            `falling back to chunked-tree xfade merge (slower but robust).`
        )
        const mergeRes = await runSinglePassXfadeMerge(
          xfadeInputs,
          interDir,
          ENCODE_THREADS,
          'xfade',
          (secondsEncoded) => {
            const mergePct = Math.min(1, secondsEncoded / Math.max(1, expectedTotalDuration))
            job.progress = Math.min(
              99,
              Math.round((pass1Weight + mergePct * xfadeBudget) * 100)
            )
            if (job.startedAt && secondsEncoded > 1) {
              const mergeElapsed = Math.max(0.1, (Date.now() - pass2StartedAt) / 1000)
              const rate = secondsEncoded / mergeElapsed
              const remaining = Math.max(0, expectedTotalDuration - secondsEncoded)
              job.etaSeconds = Math.max(1, Math.round(remaining / rate + 4))
            }
          }
        )
        videoListPath = path.join(jobDir, 'concat-list.txt')
        fs.writeFileSync(
          videoListPath,
          `file '${mergeRes.mergedPath.replace(/'/g, "'\\''")}'\n`,
          'utf-8'
        )
        videoTotalDuration = mergeRes.totalDuration
      }

      // ── Pass 2b: mux audio (+ optional music ducking) into the final video ──
      // Stream-copy the video (already h264 — smart-cut segments or the merged
      // tree output) — only audio is encoded.
      listPath = videoListPath
      const muxBudget = (1 - pass1Weight) * 0.1
      const muxBase = (pass1Weight + xfadeBudget) * 100
      // Phase 6 P2 — delay the voiceover so the title card plays silently (or
      // with full music) at the start.
      // TRIPLE-LOCK NOTE (2026-09): with xfade, clip 0's LOCAL 0 lands at
      // (TITLE_CARD_DURATION − T) on the output timeline (the title→clip0
      // transition overlaps clip 0's head). Delaying the audio by exactly
      // TITLE_CARD_DURATION − T puts narration chunk 0 EXACTLY at clip 0's
      // local 0 → word-synced captions stay frame-exact behind the title card.
      // On the legacy concat path (no xfade) clip 0 starts at the full
      // TITLE_CARD_DURATION, so the classic delay is kept.
      const audioDelay = titleCardEnabled
        ? useXfade
          ? TITLE_CARD_DURATION - TRANSITION_DURATION
          : TITLE_CARD_DURATION
        : 0
      const outroDur = outroEnabled ? OUTRO_DURATION : 0
      // The mux step encodes audio over the full video length. Use it for
      // progress reporting (the actual output length = videoTotalDuration).
      const muxTotalDuration = videoTotalDuration
      try {
        // NARRATION-DOMINANT MUX: measured bed gain + ducking + limiter +
        // finished-file audio QC (production rules #13-16).
        await muxFinalAudio(
          job,
          listPath,
          stagedAudio,
          outputPath,
          videoTotalDuration,
          params.musicPath,
          audioDelay,
          outroDur,
          (secondsEncoded) => {
            const pct = Math.min(1, secondsEncoded / muxTotalDuration)
            job.progress = Math.min(99, Math.round(muxBase + pct * muxBudget * 100))
          }
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`Pass 2 (audio mux after xfade) failed: ${msg}`)
      }
      // Clean up the xfade merge intermediate now that it's muxed into output.
      try {
        if (fs.existsSync(interDir)) fs.rmSync(interDir, { recursive: true, force: true })
      } catch { /* ignore */ }
    } else {
      // ── Legacy concat-demuxer path (stream copy, fast) ──
      // Phase 6 P2 — prepend the title card to the concat list when enabled.
      // Phase 6 P3 — append the outro to the concat list when enabled.
      listPath = path.join(jobDir, 'concat-list.txt')
      const entries: string[] = []
      if (titleCardEnabled) {
        entries.push(`file '${titleCardClipPath.replace(/'/g, "'\\''")}'`)
      }
      entries.push(...clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`))
      if (outroEnabled) {
        entries.push(`file '${outroClipPath.replace(/'/g, "'\\''")}'`)
      }
      const listContent = entries.join('\n')
      fs.writeFileSync(listPath, listContent, 'utf-8')
      const audioDelay = titleCardEnabled ? TITLE_CARD_DURATION : 0
      const outroDur = outroEnabled ? OUTRO_DURATION : 0
      // Total output duration = title card (audioDelay) + voiceover + outro.
      // (For the concat path, there are no xfade overlaps — the video length
      //  exactly matches audioDelay + audioDuration + outroDuration.)
      const concatTotalDuration = params.audioDuration + audioDelay + outroDur
      try {
        // NARRATION-DOMINANT MUX: measured bed gain + ducking + limiter +
        // finished-file audio QC (production rules #13-16).
        await muxFinalAudio(
          job,
          listPath,
          stagedAudio,
          outputPath,
          concatTotalDuration,
          params.musicPath,
          audioDelay,
          outroDur,
          (secondsEncoded) => {
            const pass2Pct = Math.min(1, secondsEncoded / concatTotalDuration)
            const totalPct = pass1Weight * 100 + pass2Pct * (1 - pass1Weight) * 100
            job.progress = Math.min(99, Math.round(totalPct))
          }
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`Pass 2 (concat + audio) failed: ${msg}`)
      }
    }

    // ── Stage 3: finalize ────────────────────────────────────────────────────
    job.stage = 'finalizing'
    job.progress = 99

    if (!fs.existsSync(outputPath)) {
      throw new Error('FFmpeg finished but the output MP4 is missing.')
    }

    const stat = fs.statSync(outputPath)
    if (stat.size < 10000) {
      throw new Error(`The output MP4 is suspiciously small (${stat.size} bytes). The encode likely failed.`)
    }

    const measuredDuration = await probeDuration(outputPath)

    // Phase 6 P4 — ffprobe-verify the output geometry. Confirms a 4K job
    // actually produced 3840×2160 (and a 1080p job produced 1920×1080). The
    // measured values are written to the job record so the UI can display
    // them in the done-summary chip.
    const measuredGeo = await probeVideoGeometry(outputPath)
    if (measuredGeo) {
      job.videoWidth = measuredGeo.width
      job.videoHeight = measuredGeo.height
      const expectedW = geo.w
      const expectedH = geo.h
      const matches = measuredGeo.width === expectedW && measuredGeo.height === expectedH
      console.log(
        `[video] Job ${job.id} geometry: ${measuredGeo.width}×${measuredGeo.height} (${measuredGeo.codec})` +
          ` — expected ${expectedW}×${expectedH} → ${matches ? 'MATCH ✓' : 'MISMATCH ✗'}`
      )
      if (!matches) {
        console.warn(
          `[video] WARNING: output geometry ${measuredGeo.width}×${measuredGeo.height} does not match the requested ${geo.label}.`
        )
      }
    }

    job.videoPath = outputPath
    job.fileSize = stat.size
    job.videoDuration = Math.round((measuredDuration || params.audioDuration) * 10) / 10
    job.progress = 100
    job.stage = 'done'
    job.status = 'done'
    job.doneAt = Date.now()
    job.etaSeconds = undefined

    console.log(
      `[video] Job ${job.id} DONE: ${(stat.size / (1024 * 1024)).toFixed(2)}MB, ${job.videoDuration}s, ${imagePaths.length} images, ${geo.label}`
    )

    // Clean up intermediate clips to free disk space (the final MP4 is
    // self-contained — clips are no longer needed). Also clean up the per-clip
    // caption text files (Phase 5B) since they're burned into the video.
    // Phase 6 P2 — also clean up the title card clip + its textfile + the
    // highlights textfile dir, all of which are burned into the final MP4.
    // Phase 6 P3 — also clean up the outro clip + its textfiles.
    try {
      for (const clip of clipPaths) {
        if (fs.existsSync(clip)) fs.unlinkSync(clip)
      }
      if (fs.existsSync(listPath)) fs.unlinkSync(listPath)
      if (captionsDir && fs.existsSync(captionsDir)) {
        fs.rmSync(captionsDir, { recursive: true, force: true })
      }
      if (highlightsDir && fs.existsSync(highlightsDir)) {
        fs.rmSync(highlightsDir, { recursive: true, force: true })
      }
      if (titleCardEnabled) {
        if (fs.existsSync(titleCardClipPath)) fs.unlinkSync(titleCardClipPath)
        if (fs.existsSync(titleCardTextFile)) fs.unlinkSync(titleCardTextFile)
      }
      if (outroEnabled) {
        if (fs.existsSync(outroClipPath)) fs.unlinkSync(outroClipPath)
        if (fs.existsSync(outroThanksFile)) fs.unlinkSync(outroThanksFile)
        if (fs.existsSync(outroCtaFile)) fs.unlinkSync(outroCtaFile)
      }
    } catch {
      /* ignore cleanup errors */
    }
  } catch (err) {
    job.status = 'error'
    job.stage = 'error'
    job.error = err instanceof Error ? err.message : String(err)
    job.doneAt = Date.now()
    console.error(`[video] Job ${job.id} FAILED:`, job.error)
    if (job.ffmpegTail) {
      console.error(`[video] FFmpeg stderr tail:\n${job.ffmpegTail}`)
    }
  } finally {
    // Clean up the staged audio (the MP4 is self-contained now).
    try {
      if (fs.existsSync(stagedAudio)) fs.unlinkSync(stagedAudio)
    } catch {
      /* ignore */
    }
  }
}

// ─── Public snapshot for API ───────────────────────────────────────────────────

export interface VideoJobSnapshot {
  jobId: string
  status: 'processing' | 'done' | 'error'
  stage: VideoStage
  progress: number
  imageCount: number
  audioDuration: number
  fileSize?: number
  videoDuration?: number
  etaSeconds?: number
  kenBurnsApplied?: boolean
  musicLabel?: string
  captionsApplied?: boolean
  /** 'on' if WORD-SYNCED karaoke captions were burned (exact spoken-word timing). */
  wordSyncApplied?: boolean
  variablePacingApplied?: boolean
  transitionsApplied?: boolean
  /** 'on' if a title card clip was prepended to this video (Phase 6 P2). */
  titleCardApplied?: boolean
  /** The LLM-generated title text shown on the title card (for UI display). */
  titleCardText?: string
  /** 'on' if key-moment text highlights were burned into specific clips (Phase 6 P2). */
  textHighlightsApplied?: boolean
  /** Number of highlights applied (for UI display). */
  textHighlightsCount?: number
  /** 'on' if an outro end card clip was appended to this video (Phase 6 P3). */
  outroApplied?: boolean
  /** The LLM-generated (or fallback) CTA text shown on the outro end card (for UI display). */
  outroCtaText?: string
  // ── 2026-09 owner features (motion / effects / B-roll) ──
  /** 'on' if the motion timeline was used (per-image zoom/pan on face/body). */
  motionApplied?: boolean
  /** 'on' if any zoom/pan was anchored on a detected face. */
  faceZoomApplied?: boolean
  /** How many images had a face-anchored motion. */
  faceZoomCount?: number
  /** 'on' if stylize effects were baked onto every 3rd image. */
  effectsApplied?: boolean
  /** How many images received an effect. */
  effectsCount?: number
  /** 'on' if B-roll clips were spliced into the timeline. */
  brollApplied?: boolean
  /** How many B-roll clips are in the video. */
  brollCount?: number
  /** 'youtube' | 'wikimedia' | 'none' — where the B-roll came from. */
  brollSource?: string
  /** RULES 2+3 — the validated explicit media timeline (segments with
   *  startTime/endTime/duration/assetId; ≤5s images; clip after every 3). */
  timeline?: TimelinePlan
  /** V2 SCENE DIRECTION — the SCENE_VISUAL_PLAN summary the edit followed
   *  (scenes · emotions · transitions · sound design). */
  editSummary?: string[]
  /** V2 SOUND DESIGN — the ambience labels actually mixed in (Level 2). */
  sfxApplied?: string[]
  /** Phase 6 P4 — output resolution ('1080p' default, or '4k'). */
  resolution?: OutputResolution
  /** Phase 6 P4 — measured output width (ffprobe-verified, for UI display). */
  videoWidth?: number
  /** Phase 6 P4 — measured output height (ffprobe-verified, for UI display). */
  videoHeight?: number
  error?: string
  /** AUDIO QC (production rules #13-16) — measured narration/music levels,
   *  the applied bed gain, and the final mix's mean/peak + clipping verdict. */
  audioQc?: {
    voiceMeanDb?: number
    musicMeanDb?: number
    musicBedGainDb?: number
    finalMeanDb?: number
    finalMaxDb?: number
    clipped?: boolean
    fixed?: boolean
  }
  /** Rio v4 — wall-clock render telemetry (rule 22). */
  telemetry?: VideoTelemetry
  createdAt: number
  doneAt?: number
}

export function snapshotJob(job: VideoJob): VideoJobSnapshot {
  return {
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    imageCount: job.imageCount,
    audioDuration: job.audioDuration,
    fileSize: job.fileSize,
    videoDuration: job.videoDuration,
    etaSeconds: job.etaSeconds,
    kenBurnsApplied: job.kenBurnsApplied,
    musicLabel: job.musicLabel,
    captionsApplied: job.captionsApplied,
    wordSyncApplied: job.wordSyncApplied,
    variablePacingApplied: job.variablePacingApplied,
    transitionsApplied: job.transitionsApplied,
    titleCardApplied: job.titleCardApplied,
    titleCardText: job.titleCardText,
    textHighlightsApplied: job.textHighlightsApplied,
    textHighlightsCount: job.textHighlightsCount,
    outroApplied: job.outroApplied,
    outroCtaText: job.outroCtaText,
    motionApplied: job.motionApplied,
    faceZoomApplied: job.faceZoomApplied,
    faceZoomCount: job.faceZoomCount,
    effectsApplied: job.effectsApplied,
    effectsCount: job.effectsCount,
    brollApplied: job.brollApplied,
    brollCount: job.brollCount,
    brollSource: job.brollSource,
    timeline: job.timeline,
    editSummary: job.editSummary,
    sfxApplied: job.sfxApplied,
    resolution: job.resolution,
    videoWidth: job.videoWidth,
    videoHeight: job.videoHeight,
    error: job.error,
    audioQc: job.audioQc,
    telemetry: job.telemetry,
    createdAt: job.createdAt,
    doneAt: job.doneAt
  }
}

// ─── Helpers used by the API route ────────────────────────────────────────────

/** Write a base64 audio payload to a temp file and return its path. */
export function stageAudioFromBase64(jobDir: string, base64: string, mime: string): string {
  const ext = mime.includes('wav') ? 'wav' : mime.includes('ogg') ? 'ogg' : 'mp3'
  const outPath = path.join(jobDir, `source-audio.${ext}`)
  fs.mkdirSync(jobDir, { recursive: true })
  fs.writeFileSync(outPath, Buffer.from(base64, 'base64'))
  return outPath
}

export function getVideoOutputPath(jobId: string): string {
  return path.join(VIDEO_DIR_ROOT, jobId, 'output.mp4')
}

/**
 * Path of the COMPRESSED variant for a job (Task 20-b download option) —
 * produced on demand by /api/video/compress (libx264 crf 28 + aac 96k) and
 * streamed by /api/video/download?variant=compressed. May not exist until the
 * compression job finishes.
 */
export function getVideoCompressedOutputPath(jobId: string): string {
  return path.join(VIDEO_DIR_ROOT, jobId, 'output-compressed.mp4')
}
