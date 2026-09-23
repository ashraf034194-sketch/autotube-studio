// ── Video Timeline Engine v3 (RULES 2 + 3 + NO-REPEAT + V2 SCENE DIRECTION) ─
//
// The timeline is built EXPLICITLY before rendering — never "put images in
// the video and let the engine decide durations". Every media segment in the
// final video carries:
//
//     startTime, endTime, duration, assetId, kind
//
// and the plan is VALIDATED (throwing before a single encode starts) against:
//
//   RULE 2  — image slots = CEILING(voiceoverSeconds / 5) exactly, and every
//             IMAGE segment duration ≤ 5.0s. No image ever parks on screen
//             for 40 seconds; residuals are absorbed by CLIP segments (which
//             carry no 5s cap) or spread across images under the cap.
//   RULE 3  (v2 mode)  — a VIDEO CLIP after every complete group of 3 images.
//   V2 MODE (scene-directed) — clips anchor to SCENE boundaries (the story,
//             not a counter): the most important scenes get their clip, a
//             max-gap guard keeps any image run ≤ 4, and the video still
//             ends deterministically on images.
//   NO-REPEAT — every image assetId is unique (1:1 slot mapping), verified in
//             validateTimelinePlan; content-level dedup is enforced by the
//             image pipeline (aHash gates + relevance-over-variety reuse).
//
// V2 also adds VISUAL RHYTHM (rule #12): per-slot duration WEIGHTS from the
// scene director (short/medium/long mix + scene pacing) replace the uniform
// image duration — a documentary edit, not a metronome.
//
// When fewer video clips are available than the plan demands, the missing
// clip slots are filled with the neighboring IMAGES' time (each still ≤ 5s)
// and the shortfall is reported HONESTLY on the plan (clipsShortfall).

// ── Types ────────────────────────────────────────────────────────────────────

export const TIMELINE_VERSION = 3
export const MAX_IMAGE_SEGMENT_SECONDS = 5

export interface TimelineSegment {
  /** Ordinal in the timeline (0-based). */
  index: number
  kind: 'image' | 'clip'
  /** Stable unique id: `img:<slotIndex>` / `clip:<clipIndex>`. */
  assetId: string
  /** 0-based image slot this segment shows (image segments only). */
  imageIndex?: number
  /** 0-based clip (image segments never set this). */
  clipIndex?: number
  /** ABSOLUTE start on the video clock (seconds). */
  startTime: number
  /** ABSOLUTE end on the video clock (seconds). */
  endTime: number
  /** endTime − startTime (seconds; ≤ 5 for image segments — validated). */
  duration: number
}

export interface TimelinePlan {
  version: number
  /** The voiceover duration the plan was built from. */
  voiceoverDuration: number
  /** CEILING(voiceoverDuration / 5) — the REQUIRED image slot count. */
  requiredImageSlots: number
  /** Image segments actually in the timeline (== imageCount provided). */
  imageCount: number
  /** Clip segments placed by the clip rule. */
  clipCount: number
  /** Clip slots the rule demanded but no asset could fill (honest report). */
  clipsShortfall: number
  /** 'after-every-3-images' (v2) or 'scene-anchored' (V2 documentary edit). */
  clipRule: string
  /** Hard cap for image segment duration (5.0). */
  maxImageDuration: number
  segments: TimelineSegment[]
  validation: { ok: boolean; errors: string[] }
}

/** Scene-direction input (the lite slice the pure duration math needs). */
export interface TimelineScene {
  startSlot: number
  endSlot: number
  /** Duration weights per slot (visual rhythm) — length covers the scene. */
  weights?: number[]
}

// ── Duration math ────────────────────────────────────────────────────────────

/** Clip duration targets: real footage slots live in [3, 5.5]s. */
const CLIP_TARGET_SECONDS = 4.0
const CLIP_MIN_SECONDS = 3.0
const CLIP_MAX_SECONDS = 5.5
/** Floor for image segments (well under the 5s RULE cap). */
const IMAGE_MIN_SECONDS = 2.0
/** Longest run of consecutive image segments without a clip (V2 max-gap). */
const MAX_IMAGE_RUN = 4

/** The number of image slots a voiceover of `durationSec` REQUIRES:
 *  exactly CEILING(durationSec / 5) (≥ 1). */
export function requiredImageSlots(durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 1
  return Math.max(1, Math.ceil(durationSec / 5))
}

/** The every-3 rule (v2 mode): one clip slot after each COMPLETE group of
 *  3 images. The final partial group (1–2 images) ends the video. */
export function requiredClipSlots(imageCount: number): number {
  return Math.floor(imageCount / 3)
}

interface SegmentDraft {
  kind: 'image' | 'clip'
  imageIndex?: number
  clipIndex?: number
  clipCandidate?: number // index into the available-clips array
  duration: number
}

/**
 * Distribute `total` seconds across image/clip segments honoring:
 *   images ≤ 5.0s (RULE 2 — hard), images ≥ 2.0s,
 *   clips in [3.0, 5.5]s,
 *   Σ durations == total (exact, millisecond precision).
 */
function distributeDurations(
  total: number,
  imageCount: number,
  clipCount: number
): { imageDur: number; clipDur: number } {
  const N = Math.max(1, imageCount)
  const K = Math.max(0, clipCount)
  if (K === 0) {
    return { imageDur: Math.min(MAX_IMAGE_SEGMENT_SECONDS, Math.max(IMAGE_MIN_SECONDS, total / N)), clipDur: 0 }
  }
  let clipDur = CLIP_TARGET_SECONDS
  let imageDur = (total - K * clipDur) / N
  if (imageDur > MAX_IMAGE_SEGMENT_SECONDS) {
    clipDur = Math.min(CLIP_MAX_SECONDS, (total - N * MAX_IMAGE_SEGMENT_SECONDS) / K)
    imageDur = (total - K * clipDur) / N
  }
  if (imageDur < IMAGE_MIN_SECONDS) {
    clipDur = Math.max(CLIP_MIN_SECONDS, (total - N * IMAGE_MIN_SECONDS) / K)
    imageDur = (total - K * clipDur) / N
  }
  if (imageDur > MAX_IMAGE_SEGMENT_SECONDS) {
    imageDur = MAX_IMAGE_SEGMENT_SECONDS
    clipDur = (total - N * imageDur) / K
  }
  return { imageDur: Math.max(0.8, imageDur), clipDur: Math.max(1.2, clipDur) }
}

// ── Clip anchor computation (V2: scene-directed placement) ───────────────────

/**
 * V2 clip anchors: a clip lands at the END of a scene that warrants one
 * (scene order = importance order from the director). A MAX-GAP guard forces
 * an anchor whenever an image run would exceed MAX_IMAGE_RUN, so the edit
 * never degenerates into a slideshow even when scenes are quiet. The last
 * slot never gets an anchor — the video ends deterministically on images.
 */
function sceneClipAnchors(scenes: TimelineScene[], imageCount: number): number[] {
  const wanted: number[] = []
  for (const s of scenes) {
    if (s.endSlot >= 1 && s.endSlot < imageCount - 1) wanted.push(s.endSlot)
  }
  // Cap the total demand at floor(N / 2.5): a documentary mixes media without
  // letting clips outnumber the stills.
  const hardCap = Math.max(1, Math.floor(imageCount / 2.5))
  const anchors = new Set(wanted.slice(0, hardCap))

  // Max-gap guard — no run of images longer than MAX_IMAGE_RUN. An anchor
  // AFTER slot i ends a run starting at lastAnchor+1, so the run is
  // i − lastAnchor images; force exactly when that hits MAX_IMAGE_RUN.
  let lastAnchor = -1
  for (let i = 0; i < imageCount - 1; i++) {
    if (anchors.has(i)) {
      lastAnchor = i
    } else if (i - lastAnchor >= MAX_IMAGE_RUN) {
      anchors.add(i)
      lastAnchor = i
    }
  }
  return [...anchors].sort((a, b) => a - b).slice(0, hardCap)
}

// ── Plan builder ─────────────────────────────────────────────────────────────

/**
 * Build the EXPLICIT media timeline for a video.
 *
 * @param voiceoverDuration exact voiceover seconds (probed)
 * @param imageCount       number of image slots actually produced
 * @param availableClips   usable clip assets (already existence-checked), in
 *                         placement order
 * @param scenes           V2 scene direction (optional) — when present the
 *                         plan is SCENE-DIRECTED (clips anchor to scenes,
 *                         durations carry the scene rhythm); when absent the
 *                         v2 every-3 rule applies unchanged
 * @param slotWeights      per-slot duration weights (V2 visual rhythm;
 *                         optional, ignored when scenes are absent)
 */
export function buildTimelinePlan(input: {
  voiceoverDuration: number
  imageCount: number
  availableClips: { durationSec: number }[]
  scenes?: TimelineScene[]
  slotWeights?: number[]
}): TimelinePlan {
  const D = Math.max(1, input.voiceoverDuration)
  const N = Math.max(1, input.imageCount)
  const required = requiredImageSlots(D)
  const sceneDirected = Array.isArray(input.scenes) && input.scenes.length > 0

  // ── Clip demand ──
  const anchors = sceneDirected ? sceneClipAnchors(input.scenes as TimelineScene[], N) : null
  const clipSlots = sceneDirected
    ? anchors!.length
    : requiredClipSlots(N)

  // Use at most as many clips as the rule demands.
  const usableClips = input.availableClips.slice(0, clipSlots)
  const clipsShortfall = clipSlots - usableClips.length

  // ── Per-clip take: planned budget clamped to the clip's REAL length. ──
  const base = distributeDurations(D, N, usableClips.length)
  const assetDur = usableClips.map((c) => c.durationSec)
  const clipTakes = usableClips.map((c) => Math.max(1.2, Math.min(base.clipDur, c.durationSec - 0.05)))
  const clipBudget = clipTakes.reduce((a, b) => a + b, 0)

  // ── Per-image durations: V2 rhythm weights, else uniform. ──
  let imageDurs: number[]
  if (sceneDirected && Array.isArray(input.slotWeights) && input.slotWeights.length >= N) {
    const weights = input.slotWeights.slice(0, N).map((w) => (Number.isFinite(w) && w > 0 ? w : 1))
    const imageBudget = Math.max(0, D - clipBudget)
    // share_i = budget · w_i / Σw (equals budget/N when all weights equal).
    const sumW = weights.reduce((a, b) => a + b, 0)
    imageDurs = weights.map((w) => (imageBudget * w) / sumW)
  } else {
    let imageDur = (D - clipBudget) / N
    if (imageDur > MAX_IMAGE_SEGMENT_SECONDS) imageDur = MAX_IMAGE_SEGMENT_SECONDS
    if (imageDur < 0.8) imageDur = 0.8
    imageDurs = new Array(N).fill(imageDur)
  }
  // Clamp every image under the RULE cap (weights can push a slot over).
  imageDurs = imageDurs.map((d) => Math.min(MAX_IMAGE_SEGMENT_SECONDS, Math.max(0.8, d)))

  // ── Sequence ──
  // v2 mode: img×3 → clip → img×3 → … (deterministic).
  // V2 mode: img…scene → clip@anchor → img…scene → … — the anchors are the
  // last slot of each clipped scene; anything not anchored flows as images.
  const drafts: SegmentDraft[] = []
  const anchorSet = new Set(anchors ?? [])
  if (sceneDirected) {
    let clipCursor = 0
    for (let i = 0; i < N; i++) {
      drafts.push({ kind: 'image', imageIndex: i, duration: imageDurs[i] })
      if (anchorSet.has(i) && clipCursor < clipTakes.length) {
        drafts.push({
          kind: 'clip',
          clipIndex: clipCursor,
          clipCandidate: clipCursor,
          duration: clipTakes[clipCursor]
        })
        clipCursor++
      }
    }
  } else {
    let imageCursor = 0
    let clipCursor = 0
    const groups = Math.ceil(N / 3)
    for (let g = 0; g < groups; g++) {
      const inGroup = Math.min(3, N - g * 3)
      for (let i = 0; i < inGroup; i++) {
        drafts.push({ kind: 'image', imageIndex: imageCursor++, duration: imageDurs[imageCursor - 1] })
      }
      if (inGroup === 3 && clipCursor < clipTakes.length) {
        drafts.push({ kind: 'clip', clipIndex: clipCursor, clipCandidate: clipCursor, duration: clipTakes[clipCursor] })
        clipCursor++
      }
    }
  }

  // ── Exact-total reconciliation (ms precision, deterministic). ──
  // Images never exceed 5s (RULE 2 — hard); clip segments are bounded by
  // their real asset lengths; the last CLIP (no 5s cap) absorbs any final
  // sub-100ms rounding residual. When no clip exists the residual spreads
  // over images under the cap — possible because N ≥ CEILING(D/5).
  {
    const round = (x: number): number => Math.round(x * 1000) / 1000
    const sum = drafts.reduce((a, d) => a + d.duration, 0)
    let residual = round(D - sum)
    if (Math.abs(residual) >= 0.001) {
      const clipIdxs: number[] = []
      const imgIdxs: number[] = []
      drafts.forEach((d, i) => {
        if (d.kind === 'clip') clipIdxs.push(i)
        else imgIdxs.push(i)
      })
      // Clips first — bounded by their real asset lengths.
      if (clipIdxs.length > 0) {
        const per = residual / clipIdxs.length
        for (const i of clipIdxs) {
          const cap = (assetDur[drafts[i].clipCandidate ?? 0] ?? 60) - 0.05
          drafts[i].duration = round(Math.max(1.2, Math.min(cap, drafts[i].duration + per)))
        }
        residual = round(D - drafts.reduce((a, d) => a + d.duration, 0))
      }
      // Then images — bounded by the 5s RULE cap. WATER-FILLING: repeatedly
      // hand every under-cap image an equal slice of the remaining residual
      // until it is exhausted. (A single flat pass EATS the residual at
      // capped slots — production incident 2026-09-23: weighted scenes put
      // many slots at 5.0s with no clips available, the flat pass moved
      // nothing, and the final pass dumped +9s onto the LAST image → 13.78s
      // → validation failure. Water-filling converges whenever
      // N ≥ CEILING(D/5) — total headroom N×5 ≥ D by construction.)
      if (Math.abs(residual) >= 0.001 && imgIdxs.length > 0) {
        let guard = 0
        while (Math.abs(residual) >= 0.001 && guard++ < 200) {
          const open = imgIdxs.filter((i) =>
            residual > 0
              ? drafts[i].duration < MAX_IMAGE_SEGMENT_SECONDS - 1e-9
              : drafts[i].duration > 0.8 + 1e-9
          )
          if (open.length === 0) break
          const per = residual / open.length
          let moved = 0
          for (const i of open) {
            const room =
              residual > 0
                ? MAX_IMAGE_SEGMENT_SECONDS - drafts[i].duration
                : drafts[i].duration - 0.8
            const take = Math.sign(residual) * Math.max(0, Math.min(room, Math.abs(per)))
            drafts[i].duration = round(drafts[i].duration + take)
            moved += take
          }
          if (Math.abs(moved) <= 0.0005) break
          residual = round(D - drafts.reduce((a, d) => a + d.duration, 0))
        }
      }
      // Final sub-residual on the LAST clip (unbounded; the validator caps
      // images only). No clip → last image (the validator catches a cap
      // breach honestly — impossible when N ≥ CEILING(D/5)).
      if (Math.abs(residual) >= 0.001) {
        const lastIdx = clipIdxs.length > 0 ? clipIdxs[clipIdxs.length - 1] : drafts.length - 1
        drafts[lastIdx].duration = round(drafts[lastIdx].duration + residual)
      }
    }
  }

  // ── Materialize absolute segments. ──
  const segments: TimelineSegment[] = []
  let cursor = 0
  for (const d of drafts) {
    const dur = Math.round(d.duration * 1000) / 1000
    const start = Math.round(cursor * 1000) / 1000
    const end = Math.round((cursor + dur) * 1000) / 1000
    segments.push({
      index: segments.length,
      kind: d.kind,
      assetId: d.kind === 'image' ? `img:${d.imageIndex}` : `clip:${d.clipIndex}`,
      imageIndex: d.imageIndex,
      clipIndex: d.clipIndex,
      startTime: start,
      endTime: end,
      duration: Math.round((end - start) * 1000) / 1000
    })
    cursor = end
  }

  const plan: TimelinePlan = {
    version: TIMELINE_VERSION,
    voiceoverDuration: Math.round(D * 1000) / 1000,
    requiredImageSlots: required,
    imageCount: N,
    clipCount: segments.filter((s) => s.kind === 'clip').length,
    clipsShortfall,
    clipRule: sceneDirected ? 'scene-anchored' : 'after-every-3-images',
    maxImageDuration: MAX_IMAGE_SEGMENT_SECONDS,
    segments,
    validation: { ok: true, errors: [] }
  }
  plan.validation = validateTimelinePlan(plan)
  return plan
}

// ── Validation ───────────────────────────────────────────────────────────────

/** Validate a built plan against every timeline rule. Used both after the
 *  build and re-verified by tests against the persisted plan JSON. */
export function validateTimelinePlan(
  plan: TimelinePlan,
  opts?: { imageCountMatchesRequirement?: boolean }
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  const eps = 0.011 // 11ms tolerance for float rounding
  const sceneDirected = plan.clipRule === 'scene-anchored'

  // RULE 2 — the pipeline must provide at least CEILING(duration/5) image
  // slots (exactly that many is the standard contract from the images route;
  // a couple EXTRA slots only shorten image durations — every hard rule
  // still holds. FEWER slots would force an image past 5s → hard error).
  if (opts?.imageCountMatchesRequirement !== false) {
    if (plan.imageCount < plan.requiredImageSlots) {
      errors.push(
        `insufficient image slots: ${plan.imageCount} provided, but CEILING(${plan.voiceoverDuration}/5) = ${plan.requiredImageSlots} required — an image would have to stay on screen beyond the 5s cap`
      )
    }
  }

  // RULE 2 — every image segment ≤ 5s.
  const imageSegs = plan.segments.filter((s) => s.kind === 'image')
  for (const s of imageSegs) {
    if (s.duration > MAX_IMAGE_SEGMENT_SECONDS + eps) {
      errors.push(`image segment ${s.assetId} duration ${s.duration}s exceeds the 5s cap`)
    }
    if (s.duration <= 0.2) {
      errors.push(`image segment ${s.assetId} has degenerate duration ${s.duration}s`)
    }
  }

  // NO-REPEAT — unique image asset ids, each mapping 1:1 to a distinct slot.
  const ids = imageSegs.map((s) => s.assetId)
  if (new Set(ids).size !== ids.length) {
    errors.push('duplicate image assetId in the timeline (the same asset used for two slots)')
  }
  const slotIdx = imageSegs.map((s) => s.imageIndex ?? -1)
  if (new Set(slotIdx).size !== slotIdx.length) {
    errors.push('duplicate image slot index in the timeline')
  }
  if (imageSegs.length > 0) {
    const expected = Array.from({ length: imageSegs.length }, (_, i) => i)
    const sortedIdx = [...slotIdx].sort((a, b) => a - b)
    if (JSON.stringify(sortedIdx) !== JSON.stringify(expected)) {
      errors.push('image segments are not a complete 0..N-1 slot cover')
    }
  }

  // CLIP RULE — v2 mode: a clip after every complete group of 3 images.
  // V2 scene mode: no image run may exceed MAX_IMAGE_RUN (4) and the video
  // must END on images (deterministic ending), except when clips ran out
  // (reported shortfall) or the video is too short to matter (< 4 slots).
  let consecImages = 0
  let shortfallAllowed = plan.clipsShortfall
  if (sceneDirected) {
    let maxRun = 0
    let run = 0
    for (const s of plan.segments) {
      if (s.kind === 'image') {
        run++
        maxRun = Math.max(maxRun, run)
      } else {
        run = 0
      }
    }
    if (
      maxRun > MAX_IMAGE_RUN &&
      plan.imageCount > MAX_IMAGE_RUN &&
      plan.clipsShortfall <= 0
    ) {
      errors.push(
        `scene-anchored timeline has an image run of ${maxRun} (max ${MAX_IMAGE_RUN}) without a clip or a reported shortfall`
      )
    }
    // Videos must end on an image (deterministic ending) — unless the last
    // scene's clip IS the final segment before the outro and clips ran out
    // mid-plan. Enforced softly: only when clips exist elsewhere.
    const last = plan.segments[plan.segments.length - 1]
    if (last && last.kind === 'clip' && plan.segments.length > 3) {
      errors.push('scene-anchored timeline ends on a clip (must end on images)')
    }
    consecImages = 0 // (v2 rule not applicable)
  } else {
    for (let i = 0; i < plan.segments.length; i++) {
      const s = plan.segments[i]
      if (s.kind === 'image') {
        consecImages++
      } else {
        if (consecImages === 3 && s.kind !== 'clip') {
          errors.push(`segment ${i}: expected a video clip after 3 images, found ${s.kind}`)
        }
        if (s.kind === 'clip' && consecImages < 3 && consecImages !== 0) {
          errors.push(`segment ${i}: clip placed after only ${consecImages} image(s)`)
        }
        if (s.kind === 'clip' && consecImages === 0) {
          errors.push(`segment ${i}: clip placed before any image`)
        }
        consecImages = 0
      }
    }
    // Trailing group: complete groups need a following clip unless the clips
    // ran out (reported shortfall) or the timeline ended on a partial group.
    if (consecImages === 3) {
      const clipSegs = plan.segments.filter((x) => x.kind === 'clip').length
      const plannedClipSlots = Math.floor(plan.imageCount / 3)
      if (clipSegs < plannedClipSlots) {
        if (shortfallAllowed < plannedClipSlots - clipSegs) {
          errors.push('timeline ends on a complete 3-image group without a clip or a reported shortfall')
        }
      } else {
        errors.push('timeline ends on a complete 3-image group without a trailing clip')
      }
    }
  }

  // Timeline continuity — segments tile the clock with no gaps/overlaps.
  for (let i = 0; i < plan.segments.length; i++) {
    const s = plan.segments[i]
    if (Math.abs(s.endTime - s.startTime - s.duration) > eps) {
      errors.push(`segment ${i}: endTime − startTime ≠ duration`)
    }
    if (i > 0 && Math.abs(s.startTime - plan.segments[i - 1].endTime) > eps) {
      errors.push(`segment ${i}: startTime does not continue the previous segment`)
    }
  }
  const last = plan.segments[plan.segments.length - 1]
  if (last && Math.abs(last.endTime - plan.voiceoverDuration) > 0.35) {
    errors.push(
      `timeline total ${last.endTime}s ≠ voiceover duration ${plan.voiceoverDuration}s (Δ${(last.endTime - plan.voiceoverDuration).toFixed(3)}s)`
    )
  }

  return { ok: errors.length === 0, errors }
}
