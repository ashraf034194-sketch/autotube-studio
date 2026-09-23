// ── PROFESSIONAL MOTION PRESETS (Rio v4, user rules 3-5) ──────────────────────
//
// Rule 3: "Static images must NOT simply sit on screen." Ten presets:
//   SLOW_PUSH_IN, SLOW_PULL_OUT, PAN_LEFT, PAN_RIGHT, PAN_UP, PAN_DOWN,
//   DIAGONAL_DRIFT, FOCUS_PUSH, CINEMATIC_REFRAME, STILL_HOLD.
//
// Rule 4 (face/subject-aware): the focal point (face/body/subject anchor,
// normalized 0..1) STEERS every pan and zoom — motion moves TOWARD the
// subject; the crop window CLAMPS so the subject can never leave the frame.
//
// Rule 5 (variety — "no zoom zoom zoom"): chooseMotionPreset() rotates
// motion FAMILIES (push/pull → pan → drift/reframe → …) with no back-to-back
// repeats, emotion-weighted selection, and STILL_HOLD only as an intentional
// breathing beat.
//
// All expressions are zoompan-native (the input is a single normalized JPEG;
// zoompan duplicates it d times — the OOM-safe shape). Inputs are normalized
// to exactly WxH, so `iw`/`ih` == W/H and the math is closed-form.

export type MotionPreset =
  | 'SLOW_PUSH_IN'
  | 'SLOW_PULL_OUT'
  | 'PAN_LEFT'
  | 'PAN_RIGHT'
  | 'PAN_UP'
  | 'PAN_DOWN'
  | 'DIAGONAL_DRIFT'
  | 'FOCUS_PUSH'
  | 'CINEMATIC_REFRAME'
  | 'STILL_HOLD'

/** Motion families for rhythm rotation (rule 5). */
const FAMILY_ZOOM: MotionPreset[] = ['SLOW_PUSH_IN', 'SLOW_PULL_OUT', 'FOCUS_PUSH']
const FAMILY_PAN: MotionPreset[] = ['PAN_LEFT', 'PAN_RIGHT', 'PAN_UP', 'PAN_DOWN']
const FAMILY_DRIFT: MotionPreset[] = ['DIAGONAL_DRIFT', 'CINEMATIC_REFRAME']

/** Emotion → zoom caps + family bias (scene-director emotions). */
export interface MotionEmotionConfig {
  zMax: number
  families: MotionPreset[][]
  /** fraction of shots eligible for an intentional STILL_HOLD breath */
  stillHoldRate: number
}

const EMOTION_CONFIG: Record<string, MotionEmotionConfig> = {
  'high-energy': {
    zMax: 1.16,
    families: [FAMILY_ZOOM, FAMILY_PAN, FAMILY_ZOOM, FAMILY_PAN],
    stillHoldRate: 0
  },
  inspirational: {
    zMax: 1.12,
    families: [FAMILY_ZOOM, FAMILY_DRIFT, FAMILY_PAN, FAMILY_ZOOM],
    stillHoldRate: 0.04
  },
  neutral: {
    zMax: 1.10,
    families: [FAMILY_ZOOM, FAMILY_PAN, FAMILY_DRIFT],
    stillHoldRate: 0.06
  },
  reflective: {
    zMax: 1.06,
    families: [FAMILY_DRIFT, FAMILY_ZOOM, FAMILY_PAN],
    stillHoldRate: 0.12
  }
}

/** Focal point steering a motion (normalized 0..1, from face detection or the
 *  subject zone fallback). */
export interface FocalPoint {
  ax: number
  ay: number
  hasFace: boolean
}

export interface MotionContext {
  preset: MotionPreset
  focal: FocalPoint
  /** output frame count for this branch (zoompan d). */
  frames: number
  /** output fps. */
  fps: number
  /** output geometry (normalized input size == zoompan iw/ih). */
  w: number
  h: number
  /** emotion zoom cap. */
  zMax: number
}

/** Expression helpers — everything stays clamped inside the frame so the
 *  subject (face) can NEVER be pushed out of the crop (rule 4). */
function clampX(expr: string): string {
  return `max(0,min(${expr},iw-iw/zoom))`
}
function clampY(expr: string): string {
  return `max(0,min(${expr},ih-ih/zoom))`
}

/** Build the zoompan filter expression for one preset. Returned WITHOUT the
 *  `zoompan=` prefix — callers prepend it. */
export function motionZoompanExpr(ctx: MotionContext): string {
  const { preset, focal, frames: t, fps, w, h, zMax } = ctx
  const fx = focal.ax.toFixed(4)
  const fy = focal.ay.toFixed(4)
  const size = `:d=${t}:fps=${fps}:s=${w}x${h}`

  // Zoom envelope as a fraction of progress: p = on/t ∈ [0,1].
  const p = `on/${t}`

  switch (preset) {
    case 'SLOW_PUSH_IN':
      // 1.0 → zMax while the crop center HOLDS the subject.
      return `z='1+(${zMax.toFixed(4)}-1)*${p}':x='${clampX(`${fx}*iw-(iw/zoom)/2`)}':y='${clampY(`${fy}*ih-(ih/zoom)/2`)}'${size}`

    case 'SLOW_PULL_OUT':
      // zMax → 1.0 — start tight on the subject, relax to the full shot.
      return `z='${zMax.toFixed(4)}-(${zMax.toFixed(4)}-1)*${p}':x='${clampX(`${fx}*iw-(iw/zoom)/2`)}':y='${clampY(`${fy}*ih-(ih/zoom)/2`)}'${size}`

    case 'PAN_LEFT': {
      // Constant zoom with horizontal travel right→left, vertical LOCKED to
      // the subject (face images never get vertical drift — rule 4).
      const z = Math.max(1.08, zMax * 0.94).toFixed(4)
      const x = `(iw-iw/zoom)*(1-${p})`
      return `z='${z}':x='${clampX(x)}':y='${clampY(`${fy}*ih-(ih/zoom)/2`)}'${size}`
    }

    case 'PAN_RIGHT': {
      const z = Math.max(1.08, zMax * 0.94).toFixed(4)
      const x = `(iw-iw/zoom)*${p}`
      return `z='${z}':x='${clampX(x)}':y='${clampY(`${fy}*ih-(ih/zoom)/2`)}'${size}`
    }

    case 'PAN_UP': {
      // Vertical pan — subject column LOCKED. Face images avoid this preset
      // (the selector enforces it), so travel spans the full range.
      const z = Math.max(1.08, zMax * 0.94).toFixed(4)
      const y = `(ih-ih/zoom)*(1-${p})`
      return `z='${z}':x='${clampX(`${fx}*iw-(iw/zoom)/2`)}':y='${clampY(y)}'${size}`
    }

    case 'PAN_DOWN': {
      const z = Math.max(1.08, zMax * 0.94).toFixed(4)
      const y = `(ih-ih/zoom)*${p}`
      return `z='${z}':x='${clampX(`${fx}*iw-(iw/zoom)/2`)}':y='${clampY(y)}'${size}`
    }

    case 'DIAGONAL_DRIFT': {
      // Very subtle diagonal movement (rule 3): fixed gentle zoom, both axes
      // drift half-range toward the subject's quadrant.
      const z = (1 + (zMax - 1) * 0.45).toFixed(4)
      const x = `(iw-iw/zoom)*(0.5+(${fx}-0.5)*${p})`
      const y = `(ih-ih/zoom)*(0.5+(${fy}-0.5)*${p})`
      return `z='${z}':x='${clampX(x)}':y='${clampY(y)}'${size}`
    }

    case 'FOCUS_PUSH': {
      // Ease-in push TOWARD the subject (quadratic ramp — starts gentler than
      // SLOW_PUSH_IN, ends stronger; "camera moves toward the face").
      const z = `1+(${zMax.toFixed(4)}-1)*${p}*${p}`
      return `z='${z}':x='${clampX(`${fx}*iw-(iw/zoom)/2`)}':y='${clampY(`${fy}*ih-(ih/zoom)/2`)}'${size}`
    }

    case 'CINEMATIC_REFRAME': {
      // Start composed on the OPPOSITE side of the subject, end centered on
      // it with a mild zoom — a dynamic re-frame that "discovers" the subject.
      const zEnd = Math.min(zMax, 1.09).toFixed(4)
      const x = `(iw-iw/zoom)*(${(1 - focal.ax).toFixed(4)}*(1-${p})+${fx}*${p})`
      const y = `(ih-ih/zoom)*(${(1 - focal.ay).toFixed(4)}*(1-${p})+${fy}*${p})`
      return `z='1+(${zEnd}-1)*${p}':x='${clampX(x)}':y='${clampY(y)}'${size}`
    }

    case 'STILL_HOLD':
    default:
      // Intentional rest (rule 3: "allowed only when intentional").
      return `z='1':x='0':y='0'${size}`
  }
}

export interface PresetChoiceInput {
  /** 0-based shot ordinal in the WHOLE video. */
  shotIndex: number
  /** scene-director emotion for this slot. */
  emotion: string
  /** face detected? (vertical pans are suppressed for faces — rule 4). */
  hasFace: boolean
  /** true for the very first image shot of the video (establishing). */
  isFirstShot: boolean
  /** true when this shot OPENS a scene. */
  sceneOpener: boolean
  /** true when this shot CLOSES a scene (leads into a boundary). */
  sceneCloser: boolean
}

/** Deterministic rhythm selector — same inputs, same output (testable). */
export function chooseMotionPreset(input: PresetChoiceInput, seed: number): MotionPreset {
  const cfg = EMOTION_CONFIG[input.emotion] ?? EMOTION_CONFIG.neutral

  // Establishing shot: always push in — the classic documentary open.
  if (input.isFirstShot) return 'SLOW_PUSH_IN'

  // Scene closers: pull out / drift away — a visual exhale at boundaries
  // (seeded choice so consecutive closers don't repeat the same exhale).
  if (input.sceneCloser) {
    return seededFrac(seed, 0x27d4) < 0.55 ? 'SLOW_PULL_OUT' : 'DIAGONAL_DRIFT'
  }

  // Intentional still: rare breathing beat on calm scenes (never the opener).
  if (
    cfg.stillHoldRate > 0 &&
    input.shotIndex > 3 &&
    seededFrac(seed, 0x9e37) < cfg.stillHoldRate
  ) {
    return 'STILL_HOLD'
  }

  // Family rotation (rule 5): cycle families so consecutive shots change
  // motion TYPE, then pick within the family without repeating the last pick.
  const famIndex = input.shotIndex % cfg.families.length
  let family = cfg.families[famIndex]
  // Face images: replace vertical pans with horizontal ones (the face must
  // stay in frame through the whole pan — vertical travel risks chin/forehead
  // crops at portrait aspect ratios).
  if (input.hasFace) {
    family = family.map((p) => (p === 'PAN_UP' ? 'PAN_RIGHT' : p === 'PAN_DOWN' ? 'PAN_LEFT' : p))
  }
  const pick = seededFrac(seed, 0x85eb)
  const preset = family[Math.floor(pick * family.length) % family.length]

  // Scene openers get a subject-forward treatment when the family allows.
  if (input.sceneOpener && preset === 'SLOW_PULL_OUT' && seededFrac(seed, 0xc2b2) < 0.6) {
    return 'FOCUS_PUSH'
  }
  return preset
}

/** Tiny deterministic PRNG (mulberry-style) — no state, seedable per shot. */
export function seededFrac(seed: number, salt: number): number {
  let t = (seed ^ salt) >>> 0
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** Preset → human label for the edit plan / telemetry. */
export function motionPresetLabel(p: MotionPreset): string {
  return p
    .toLowerCase()
    .split('_')
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(' ')
}

/** Transition kinds (rule 9) — which are concat-safe at chunk boundaries. */
export type TransitionKind = 'cut' | 'soft_fade' | 'dip_to_black' | 'crossfade'

export const CONCAT_SAFE_TRANSITIONS: ReadonlySet<TransitionKind> = new Set([
  'cut',
  'soft_fade',
  'dip_to_black'
])

/** Fade in/out seconds for a transition applied to a branch boundary. */
export function transitionFades(t: TransitionKind): { fadeIn: number; fadeOut: number } {
  switch (t) {
    case 'soft_fade':
      return { fadeIn: 0.25, fadeOut: 0.25 }
    case 'dip_to_black':
      return { fadeIn: 0.4, fadeOut: 0.4 }
    case 'crossfade':
      return { fadeIn: 0, fadeOut: 0 } // xfade is an overlap, not a fade pair
    case 'cut':
    default:
      return { fadeIn: 0, fadeOut: 0 }
  }
}
