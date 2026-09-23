// ── LAYER A — FAST EDIT DECISION ENGINE (Rio v4, user rule 2) ─────────────────
//
// "This layer decides WHAT should happen. It creates a lightweight timeline
//  … It must NOT render video. It should produce a compact JSON-style edit
//  plan. The decision engine should finish quickly."
//
// Input:  the validated v3 media timeline (segments + assets), the scene
//         direction (emotions / boundaries / pacing), slot narration windows,
//         face anchors.
// Output: EditPlan — the complete professional edit as data:
//   • shots with emotion-based durations (rule 7: 2.0-3.5s high-energy,
//     3.0-5.0s normal, 4.0-6.0s emotional, clamped [2.0, 5.8])
//   • a motion preset per image shot (rules 3-5, via motion-presets)
//   • transitions: clean cut inside scenes, soft fade at minor boundaries,
//     dip-to-black at major narration pivots (rules 9-10)
//   • render chunks: ≤ ~26 branches each with concat-SAFE boundaries so the
//     chunk renderer can encode them in PARALLEL and stream-copy concat
//     (rule 11) — no chunk boundary ever needs an xfade overlap.
//
// Pure functions, zero ffmpeg, zero I/O. Milliseconds even at 30-min scale.

import type { TimelinePlan } from './timeline'
import type { SceneDirection } from './scene-director'
import type { ChunkTiming } from '../video-assembly'
import {
  chooseMotionPreset,
  motionPresetLabel,
  transitionFades,
  type MotionPreset,
  type TransitionKind
} from './motion-presets'

export interface EditPlanShot {
  /** 0-based ordinal across the WHOLE video. */
  ordinal: number
  kind: 'card' | 'image' | 'clip'
  /** image slot / broll clip index (kind-dependent). */
  assetIndex: number
  /** ABSOLUTE [startSec, endSec) on the video clock (title delay included). */
  startSec: number
  endSec: number
  durationSec: number
  /** Motion preset for images; clips are native video; cards hold. */
  motion: MotionPreset | 'NATIVE_VIDEO' | 'CARD_HOLD'
  /** Face/subject anchor steering the motion (images only). */
  focal: { ax: number; ay: number; hasFace: boolean } | null
  /** Transition INTO this shot. */
  transitionIn: TransitionKind
  fadeIn: number
  fadeOut: number
  /** scene-director emotion label. */
  emotion: string
  sceneIndex: number
  isSceneOpener: boolean
  isSceneCloser: boolean
  /** render chunk this shot belongs to. */
  chunkIndex: number
}

export interface EditPlanChunk {
  index: number
  startShot: number // inclusive
  endShot: number // inclusive
  startSec: number
  endSec: number
  branchCount: number
}

export interface EditPlanStats {
  shotCount: number
  imageShots: number
  clipShots: number
  cardShots: number
  motionCounts: Record<string, number>
  transitionCounts: Record<string, number>
  durationMin: number
  durationMax: number
  durationAvg: number
  distinctMotions: number
}

export interface EditPlan {
  version: 4
  totalDuration: number
  shots: EditPlanShot[]
  chunks: EditPlanChunk[]
  stats: EditPlanStats
  /** human-readable summary lines for logs + telemetry. */
  summary: string[]
}

/** Emotion pacing multipliers applied to the narration-window base duration
 *  (rule 7: fast scenes cut faster, emotional moments breathe). */
const EMOTION_PACING: Record<string, number> = {
  'high-energy': 0.72,
  inspirational: 1.0,
  neutral: 0.95,
  reflective: 1.18
}

/** Hard duration bounds (rule 7). */
const DUR_MIN = 2.0
const DUR_MAX = 5.8

export interface EditPlanInput {
  timeline: TimelinePlan
  sceneDirection: SceneDirection
  /** slot-aligned narration windows (ms, VOICEOVER clock) — null when absent. */
  chunkTimings: ChunkTiming[] | null
  /** slot texts (length = image count). */
  segments: string[]
  voiceoverDuration: number
  /** title-card delay before the voiceover starts (0 when disabled). */
  audioDelaySec: number
  /** available broll clip REAL lengths (seconds). */
  clipDurations: number[]
  /** deterministic seed base (jobId hash) so re-plans are stable. */
  seed: number
  titleCardEnabled: boolean
  outroEnabled: boolean
  titleCardDurationSec: number
  outroDurationSec: number
}

/** Compute the v4 emotion-weighted duration for every IMAGE segment of the
 *  v3 plan. Deterministic; Σ image durations fits EXACTLY `totalImageTime`
 *  (voiceover − REAL clip takes) so the video total always equals the
 *  voiceover — never shorter, never longer. */
function redurateImages(
  input: EditPlanInput,
  totalImageTime: number
): Map<number /* segment index */, number> {
  const tl = input.timeline
  const out = new Map<number, number>()
  const imageSegs = tl.segments.filter((s) => s.kind === 'image')
  if (imageSegs.length === 0) return out

  // ── Pass 1: per-slot targets from narration windows × emotion pacing ×
  // text length (rule 7 + rule 10: the base is WHEN the narration actually
  // says this slot's text — rhythm never fights sync). ──
  const targets = new Map<number, number>()
  for (const seg of imageSegs) {
    const i = seg.imageIndex ?? 0
    const slot = input.sceneDirection.slots[i]
    const text = (input.segments[i] ?? '').trim()
    const chunk = input.chunkTimings?.[i]
    const base = chunk
      ? Math.max(0.5, (chunk.endMs - chunk.startMs) / 1000)
      : seg.duration
    const emotion = slotPacing(input.sceneDirection, i) // 0.72 … 1.18
    const lenFactor = clamp(0.78 + text.length / 260, 0.78, 1.26)
    const weight = slot?.weight ?? 1
    targets.set(seg.index, base * emotion * lenFactor * (0.72 + 0.28 * weight))
  }

  // ── Pass 2: scale to the exact v3 image total, clamp to [DUR_MIN, DUR_MAX],
  // then redistribute any residual across the least-clamped shots. ──
  const sumTargets = [...targets.values()].reduce((a, b) => a + b, 0)
  const scale = totalImageTime / Math.max(0.001, sumTargets)
  const scaled = new Map<number, { v: number; clamped: boolean }>()
  for (const [idx, t] of targets) {
    const v = t * scale
    const clamped = v < DUR_MIN || v > DUR_MAX
    scaled.set(idx, { v: clamp(v, DUR_MIN, DUR_MAX), clamped })
  }
  let residual =
    totalImageTime - [...scaled.values()].reduce((a, s) => a + s.v, 0)
  // Fixup: push the residual (positive or negative) into unclamped shots in
  // small increments so Σ stays EXACTLY totalImageTime.
  let guard = 0
  while (Math.abs(residual) > 0.001 && guard++ < 64) {
    const flex = [...scaled.entries()].filter(([, s]) => !s.clamped)
    if (flex.length === 0) break
    const per = residual / flex.length
    for (const [idx, s] of flex) {
      const nv = clamp(s.v + per, DUR_MIN, DUR_MAX)
      residual -= nv - s.v
      s.v = nv
      if (nv === DUR_MIN || nv === DUR_MAX) s.clamped = true
    }
  }
  for (const [idx, s] of scaled) out.set(idx, Math.round(s.v * 1000) / 1000)
  return out
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

/** Emotion pacing multiplier for slot i (scene-director emotion → rule 7). */
function slotPacing(dir: SceneDirection, slotIndex: number): number {
  const sceneIdx = dir.slotScene[slotIndex]
  const scene = dir.scenes[sceneIdx]
  if (!scene) return 1
  return EMOTION_PACING[scene.emotion] ?? 1
}

function slotEmotion(dir: SceneDirection, slotIndex: number): string {
  const sceneIdx = dir.slotScene[slotIndex]
  return dir.scenes[sceneIdx]?.emotion ?? 'neutral'
}

/** Transition INTO a slot (rule 9-10): the scene-director's boundary grade
 *  already encodes narration pivots — major = dip to black, minor = soft
 *  fade, everything else = clean cut. */
function transitionForSlot(dir: SceneDirection, slotIndex: number): TransitionKind {
  const sceneIdx = dir.slotScene[slotIndex]
  const scene = dir.scenes[sceneIdx]
  if (!scene || slotIndex === 0 || scene.startSlot !== slotIndex) return 'cut'
  if (scene.boundary === 'major') return 'dip_to_black'
  if (scene.boundary === 'minor') return 'soft_fade'
  return 'cut'
}

/** Build the full v4 edit plan (pure — no I/O, no rendering). */
export function buildEditPlan(
  input: EditPlanInput,
  anchors: Map<number, { ax: number; ay: number; hasFace: boolean }> | null
): EditPlan {
  const { timeline: tl, sceneDirection: dir } = input

  // ── REAL clip takes FIRST (rule 6/12): a clip plays its actual footage,
  //  clamped to the plan window; the time it does NOT consume flows back to
  //  the image shots so the total stays EXACTLY the voiceover length. ──
  const clipTakes = new Map<number, number>()
  let clipTimeTotal = 0
  for (const seg of tl.segments) {
    if (seg.kind !== 'clip') continue
    const ci = seg.clipIndex ?? 0
    const realLen = input.clipDurations[ci] ?? seg.duration
    const take = Math.max(1.0, Math.min(seg.duration, realLen - 0.05))
    clipTakes.set(seg.index, Math.round(take * 1000) / 1000)
    clipTimeTotal += take
  }
  const totalImageTime = Math.max(
    tl.segments.filter((s) => s.kind === 'image').length * DUR_MIN,
    input.voiceoverDuration - clipTimeTotal
  )
  const durs = redurateImages(input, totalImageTime)

  // ── Assemble raw shots (cards + timeline segments) on the video clock ──
  interface RawShot {
    kind: 'card' | 'image' | 'clip'
    assetIndex: number
    durationSec: number
    motion: MotionPreset | 'NATIVE_VIDEO' | 'CARD_HOLD'
    focal: { ax: number; ay: number; hasFace: boolean } | null
    transitionIn: TransitionKind
    emotion: string
    sceneIndex: number
    isSceneOpener: boolean
    isSceneCloser: boolean
    imageSlot: number
  }
  const raw: RawShot[] = []

  if (input.titleCardEnabled) {
    raw.push({
      kind: 'card',
      assetIndex: 0,
      durationSec: input.titleCardDurationSec,
      motion: 'CARD_HOLD',
      focal: null,
      transitionIn: 'cut',
      emotion: 'neutral',
      sceneIndex: 0,
      isSceneOpener: false,
      isSceneCloser: false,
      imageSlot: -1
    })
  }

  const lastImageSlot = Math.max(
    0,
    ...tl.segments.filter((s) => s.kind === 'image').map((s) => s.imageIndex ?? 0)
  )
  for (const seg of tl.segments) {
    if (seg.kind === 'image') {
      const i = seg.imageIndex ?? 0
      const sceneIdx = dir.slotScene[i] ?? 0
      const scene = dir.scenes[sceneIdx]
      const dur = durs.get(seg.index) ?? seg.duration
      raw.push({
        kind: 'image',
        assetIndex: i,
        durationSec: Math.max(0.2, dur),
        motion: 'STILL_HOLD', // chosen below (needs shot ordinal context)
        focal: anchors?.get(i) ?? { ax: 0.5, ay: 0.38, hasFace: false },
        transitionIn: transitionForSlot(dir, i),
        emotion: slotEmotion(dir, i),
        sceneIndex: sceneIdx,
        isSceneOpener: scene ? scene.startSlot === i : false,
        isSceneCloser: scene ? scene.endSlot === i : false,
        imageSlot: i
      })
    } else {
      const c = seg.clipIndex ?? 0
      const take = clipTakes.get(seg.index) ?? seg.duration
      raw.push({
        kind: 'clip',
        assetIndex: c,
        durationSec: take,
        motion: 'NATIVE_VIDEO',
        focal: null,
        transitionIn: 'cut', // clips arrive on a clean cut (rule 9)
        emotion: slotEmotion(dir, Math.min(lastImageSlot, Math.max(0, c * 3))),
        sceneIndex: 0,
        isSceneOpener: false,
        isSceneCloser: false,
        imageSlot: -1
      })
    }
  }

  if (input.outroEnabled) {
    raw.push({
      kind: 'card',
      assetIndex: 1,
      durationSec: input.outroDurationSec,
      motion: 'CARD_HOLD',
      focal: null,
      transitionIn: 'soft_fade',
      emotion: 'reflective',
      sceneIndex: dir.scenes.length - 1,
      isSceneOpener: false,
      isSceneCloser: false,
      imageSlot: -1
    })
  }

  // ── Absolute windows + motion preset choices (rule 5: rhythm) ──
  const shots: EditPlanShot[] = []
  let cursor = 0
  let imageShotOrdinal = 0
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i]
    if (r.kind === 'image') {
      r.motion = chooseMotionPreset(
        {
          shotIndex: imageShotOrdinal,
          emotion: r.emotion,
          hasFace: r.focal?.hasFace ?? false,
          isFirstShot: imageShotOrdinal === 0,
          sceneOpener: r.isSceneOpener,
          sceneCloser: r.isSceneCloser
        },
        (input.seed + imageShotOrdinal * 2654435761) >>> 0
      )
      imageShotOrdinal++
    }
    const startSec = cursor
    const endSec = cursor + r.durationSec
    const { fadeIn, fadeOut } =
      r.kind === 'clip'
        ? { fadeIn: 0, fadeOut: 0 }
        : transitionFades(r.transitionIn)
    shots.push({
      ordinal: i,
      kind: r.kind,
      assetIndex: r.assetIndex,
      startSec: Math.round(startSec * 1000) / 1000,
      endSec: Math.round(endSec * 1000) / 1000,
      durationSec: Math.round(r.durationSec * 1000) / 1000,
      motion: r.motion,
      focal: r.focal,
      transitionIn: r.transitionIn,
      // fadeIn applies at THIS shot's start; fadeOut mirrors the NEXT shot's
      // transition grade (a dip-to-black INTO the next shot = this shot dips
      // out first) — both live inside this shot's chunk: concat-safe.
      fadeIn,
      fadeOut,
      emotion: r.emotion,
      sceneIndex: r.sceneIndex,
      isSceneOpener: r.isSceneOpener,
      isSceneCloser: r.isSceneCloser,
      chunkIndex: 0
    })
    cursor = endSec
  }

  // fadeOut pass: the next shot's transition grade shapes this shot's exit.
  for (let i = 0; i < shots.length; i++) {
    const next = shots[i + 1]
    if (!next) {
      // last shot: the global fade-out handles it.
      shots[i].fadeOut = 0
      continue
    }
    if (next.transitionIn === 'dip_to_black') shots[i].fadeOut = 0.4
    else if (next.transitionIn === 'soft_fade') shots[i].fadeOut = 0.25
    else if (next.kind === 'card') shots[i].fadeOut = 0.25
    else shots[i].fadeOut = 0
  }

  // ── Chunking (rule 11): ≤ TARGET_BRANCHES branches per chunk, boundaries
  // preferentially at scene shifts (dip/fade points are natural chapter
  // breaks). All transitions are fade-pairs inside shots → EVERY boundary is
  // concat-safe → chunks render in parallel + stream-copy concat. ──
  const TARGET_BRANCHES = 26
  const chunks: EditPlanChunk[] = []
  {
    let chunkStart = 0
    for (let i = 0; i < shots.length; i++) {
      const remaining = shots.length - chunkStart
      const inChunk = i - chunkStart + 1
      const atEnd = i === shots.length - 1
      const nextShot = shots[i + 1]
      const naturalBreak =
        !!nextShot &&
        (nextShot.transitionIn === 'dip_to_black' || nextShot.kind === 'card')
      if (atEnd || (inChunk >= TARGET_BRANCHES && remaining > 4) || (inChunk >= 12 && naturalBreak)) {
        // Don't strand a tiny tail chunk (≤ 4 branches) — merge it in.
        if (atEnd && chunks.length > 0 && inChunk <= 4) {
          const prev = chunks[chunks.length - 1]
          prev.endShot = i
          prev.endSec = shots[i].endSec
          prev.branchCount += inChunk
        } else {
          chunks.push({
            index: chunks.length,
            startShot: chunkStart,
            endShot: i,
            startSec: shots[chunkStart].startSec,
            endSec: shots[i].endSec,
            branchCount: i - chunkStart + 1
          })
        }
        chunkStart = i + 1
      }
    }
  }
  for (const c of chunks) {
    for (let i = c.startShot; i <= c.endShot; i++) shots[i].chunkIndex = c.index
  }

  // ── Stats + summary (telemetry, rule 22) ──
  const motionCounts: Record<string, number> = {}
  const transitionCounts: Record<string, number> = {}
  let imageShots = 0
  let clipShots = 0
  let cardShots = 0
  for (const s of shots) {
    const key = s.motion === 'NATIVE_VIDEO' ? 'native_video' : s.motion === 'CARD_HOLD' ? 'card_hold' : motionPresetLabel(s.motion)
    motionCounts[key] = (motionCounts[key] ?? 0) + 1
    transitionCounts[s.transitionIn] = (transitionCounts[s.transitionIn] ?? 0) + 1
    if (s.kind === 'image') imageShots++
    else if (s.kind === 'clip') clipShots++
    else cardShots++
  }
  const imgDurs = shots.filter((s) => s.kind === 'image').map((s) => s.durationSec)
  const totalDuration = shots.length > 0 ? shots[shots.length - 1].endSec : 0
  const stats: EditPlanStats = {
    shotCount: shots.length,
    imageShots,
    clipShots,
    cardShots,
    motionCounts,
    transitionCounts,
    durationMin: imgDurs.length ? Math.min(...imgDurs) : 0,
    durationMax: imgDurs.length ? Math.max(...imgDurs) : 0,
    durationAvg: imgDurs.length
      ? Math.round((imgDurs.reduce((a, b) => a + b, 0) / imgDurs.length) * 100) / 100
      : 0,
    distinctMotions: Object.keys(motionCounts).length
  }

  const topMotions = Object.entries(motionCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([k, v]) => `${k}×${v}`)
    .join(', ')
  const summary = [
    `EDIT PLAN v4 — ${stats.shotCount} shots (${imageShots} images ${clipShots > 0 ? `+ ${clipShots} real clips ` : ''}+ ${cardShots} cards) in ${chunks.length} parallel chunk${chunks.length === 1 ? '' : 's'}`,
    `shot rhythm ${stats.durationMin.toFixed(1)}-${stats.durationMax.toFixed(1)}s (avg ${stats.durationAvg.toFixed(1)}s, emotion-paced)`,
    `motion mix: ${topMotions}${stats.distinctMotions > 1 ? ` — ${stats.distinctMotions} distinct` : ''}`,
    `transitions: cut×${transitionCounts.cut ?? 0}, soft_fade×${transitionCounts.soft_fade ?? 0}, dip_to_black×${transitionCounts.dip_to_black ?? 0}`
  ]

  return { version: 4, totalDuration, shots, chunks, stats, summary }
}
