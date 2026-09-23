// ── SCENE VISUAL DIRECTOR (V2 documentary engine — requirements 1, 4, 5, 6, ──
//    12, 14, 15, 16)
//
// Before a single frame is encoded, this module reads the narration ONCE and
// writes an internal SCENE_VISUAL_PLAN for every scene:
//
//   • WHERE scenes begin and end (semantic boundaries, not fixed slices)
//   • WHAT emotion each scene carries (inspirational / high-energy /
//     reflective / neutral) → drives pacing, camera motion + transitions
//   • HOW LONG each shot holds (visual rhythm — short/medium/long mix so the
//     video never becomes a monotonous slideshow)
//   • WHICH transitions join them (clean cut inside a scene, subtle fade on a
//     minor boundary, dip-to-black when the story changes topic/time)
//   • WHERE a real VIDEO CLIP would improve the storytelling (scene-anchored
//     B-roll, semantically queried — never a random clip for variety)
//   • WHAT subtle ambience supports the scene (crowd / rain / wind)
//
// Everything is DETERMINISTIC (keyword evidence + similarity, zero AI calls)
// so the director never blocks, never costs quota, and is reproducible.
//
// The primary subject (V1's PRIMARY_SUBJECT_PROFILE) stays visually dominant:
// every scene's B-roll query is subject-anchored, and incidental words (bus,
// road, nature…) can never become the visual focus — they were already
// filtered out by the V1 image engine and stay filtered here.

import { isIncidentalWord } from '@/lib/entity-plan'

// ── Types ────────────────────────────────────────────────────────────────────

export type SceneEmotion = 'inspirational' | 'high-energy' | 'reflective' | 'neutral'

export type SfxKind = 'crowd' | 'rain' | 'wind' | 'none'

export interface ScenePlan {
  /** 0-based scene ordinal. */
  index: number
  /** First image slot of the scene (inclusive). */
  startSlot: number
  /** Last image slot of the scene (inclusive). */
  endSlot: number
  /** The scene's narration text. */
  text: string
  /** Emotional classification (drives pacing + motion + transitions). */
  emotion: SceneEmotion
  /** Image-duration multiplier for the scene (0.82 fast … 1.15 slow). */
  pacing: number
  /** Ken Burns zoom cap for the scene (1.06 calm … 1.16 energetic). */
  motionIntensity: number
  /** Motion variant family for the scene. */
  motionStyle: 'dynamic' | 'calm'
  /** Boundary INTO this scene: 'major' = topic/time change (dip-to-black),
   *  'minor' = gentle shift (short fade), 'none' = first scene / same story. */
  boundary: 'major' | 'minor' | 'none'
  /** Semantic B-roll query for this scene — EMPTY when no clip is warranted
   *  (a clip is never forced for variety; relevance first, rule #3). */
  clipQuery: string
  /** Scene importance 1-10 (clip placement priority). */
  importance: number
  /** Subtle procedural ambience supporting the scene. */
  sfx: SfxKind
}

/** Per-slot derived directions (what the encoder actually consumes). */
export interface SlotDirection {
  /** Ken Burns zoom cap for this slot's motion. */
  zMax: number
  /** Motion variant family. */
  style: 'dynamic' | 'calm'
  /** Fade-in duration at the slot's start (seconds; 0 = clean cut). */
  fadeIn: number
  /** Fade-out duration at the slot's end (seconds; 0 = clean cut). */
  fadeOut: number
  /** Duration weight (visual rhythm — short/medium/long mix). */
  weight: number
}

export interface SfxWindow {
  kind: SfxKind
  /** Absolute video-clock seconds (start / end). */
  startSec: number
  endSec: number
  label: string
}

export interface SceneDirection {
  scenes: ScenePlan[]
  /** Index of each slot's scene (length = slot count). */
  slotScene: number[]
  /** Per-slot directions (length = slot count). */
  slots: SlotDirection[]
  /** Semantic B-roll queries, scene order, importance-ranked. */
  clipQueries: string[]
  /** Ambience windows on the VIDEO clock — filled later by the assembly once
   *  the timeline gives every slot its absolute window (see slotSfxWindows). */
  summary: string[]
}

// ── Emotion evidence (deterministic keyword scoring) ─────────────────────────

const EMOTION_WORDS: Record<Exclude<SceneEmotion, 'neutral'>, string[]> = {
  'high-energy': [
    'win', 'wins', 'won', 'victory', 'champion', 'champions', 'trophy', 'trophies',
    'goal', 'goals', 'match', 'stadium', 'crowd', 'fans', 'roar', 'explosive',
    'fast', 'fastest', 'sprint', 'celebrate', 'celebration', 'finals', 'record',
    'score', 'scored', 'battle', 'fight', 'attack', 'dominant', 'dominance',
    'intense', 'fierce', 'rivalry', 'derby', 'title', 'titles', 'cup', 'medal',
    'triumph', 'passion', 'energy', 'electric', 'unstoppable'
  ],
  inspirational: [
    'dream', 'dreams', 'believe', 'belief', 'rise', 'rises', 'risen', 'journey',
    'inspire', 'inspired', 'inspiring', 'legend', 'legacy', 'greatest', 'destiny',
    'hope', 'courage', 'vision', 'determination', 'dedication', 'sacrifice',
    'against all odds', 'defied', 'impossible', 'remarkable', 'extraordinary',
    'transformation', 'began', 'humble', 'beginnings', 'promise', 'future',
    'star', 'icon', 'brilliant', 'genius', 'masterclass'
  ],
  reflective: [
    'died', 'death', 'loss', 'lost', 'tragedy', 'tragic', 'pain', 'painful',
    'tears', 'quiet', 'silence', 'remember', 'remembered', 'memory', 'memories',
    'alone', 'lonely', 'struggle', 'struggled', 'difficult', 'hard', 'dark',
    'farewell', 'goodbye', 'retired', 'retirement', 'injury', 'injured', 'criticism',
    'critics', 'doubt', 'doubted', 'failed', 'failure', 'questioned', 'decline',
    'controversy', 'scandal', 'banned', 'suspended', 'heartbreak', 'grief'
  ]
}

/** Markers that the narration is changing topic/time/place — a scene
 *  boundary (rule #14: visuals must change when the narration moves on). */
const BOUNDARY_MARKERS = [
  'moved to', 'joined', 'signed', 'transferred', 'left for', 'arrived in',
  'returned', 'came back', 'years later', 'months later', 'by then',
  'meanwhile', 'however', 'but then', 'everything changed', 'that changed',
  'new chapter', 'the next', 'what followed', 'in the end', 'eventually',
  'after that', 'before long', 'soon after', 'shortly after'
]

/** Stadium / crowd ambience triggers (subtle Level-2 sound design). */
const SFX_CROWD = [
  'stadium', 'crowd', 'fans', 'match', 'game', 'final', 'finals', 'arena',
  'pitch', 'field', 'cheering', 'roar', 'cup', 'trophy', 'celebration'
]
const SFX_RAIN = ['rain', 'storm', 'thunder', 'downpour', 'raining', 'weather']
const SFX_WIND = ['wind', 'desert', 'journey', 'traveled', 'voyage', 'mountain', 'sea']

// ── Helpers ──────────────────────────────────────────────────────────────────

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'is',
  'are', 'was', 'were', 'it', 'this', 'that', 'his', 'her', 'they', 'them',
  'he', 'she', 'as', 'for', 'with', 'by', 'from', 'up', 'out', 'so', 'if',
  'then', 'than', 'be', 'been', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'can', 'could', 'just', 'about', 'into', 'over', 'after',
  'before', 'there', 'what', 'when', 'where', 'which', 'who', 'why', 'how',
  'not', 'no', 'all', 'any', 'some', 'such', 'own', 'same', 'too', 'very',
  'now', 'also', 'its', 'one', 'two', 'get', 'got', 'let', 'like', 'made',
  'much', 'many', 'more', 'most', 'other', 'even', 'ever', 'never', 'always',
  'still', 'again', 'back', 'away', 'down', 'off', 'only', 'because', 'while',
  'until', 'since', 'though', 'however', 'people', 'world', 'years', 'year',
  'life', 'time', 'day', 'days', 'thing', 'things', 'something', 'everything',
  'nothing', 'story', 'began', 'would'
])

function contentWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !/^\d+$/.test(w))
}

/** Jaccard similarity of two slot texts' content-word sets. */
function slotSimilarity(a: string, b: string): number {
  const wa = new Set(contentWords(a).filter((w) => !STOPWORDS.has(w)))
  const wb = new Set(contentWords(b).filter((w) => !STOPWORDS.has(w)))
  if (wa.size === 0 || wb.size === 0) return 0
  let inter = 0
  for (const w of wa) if (wb.has(w)) inter++
  return inter / (wa.size + wb.size - inter)
}

/** Distinctive, NON-incidental scene phrase (for the B-roll query).
 *  Proper-noun BIGRAMS survive first ("Real Madrid", "Manchester United")
 *  because search engines need the full entity — "real" alone is noise. */
function scenePhrase(text: string, maxWords: number): string {
  const out: string[] = []
  const seen = new Set<string>()
  // 1) capitalized consecutive-word pairs, mid-sentence (skip sentence-start
  //    words — they're capitalized by grammar, not meaning).
  const rawWords = text.split(/\s+/)
  for (let i = 1; i < rawWords.length - 1; i++) {
    const a = rawWords[i].replace(/[^A-Za-z]/g, '')
    const b = rawWords[i + 1].replace(/[^A-Za-z]/g, '')
    if (
      /^[A-Z][a-z]{2,}$/.test(a) &&
      /^[A-Z][a-z]{2,}$/.test(b) &&
      !STOPWORDS.has(a.toLowerCase()) &&
      !STOPWORDS.has(b.toLowerCase())
    ) {
      const pair = `${a} ${b}`.toLowerCase()
      if (!seen.has(pair)) {
        seen.add(pair)
        out.push(pair)
      }
    }
  }
  // 2) distinctive singles (non-stopword, non-incidental).
  for (const w of contentWords(text)) {
    if (STOPWORDS.has(w) || isIncidentalWord(w) || seen.has(w)) continue
    seen.add(w)
    out.push(w)
  }
  return out.slice(0, maxWords).join(' ')
}

function countHits(haystack: string, needles: string[]): number {
  let n = 0
  for (const needle of needles) {
    if (haystack.includes(needle)) n++
  }
  return n
}

function classifyEmotion(text: string): SceneEmotion {
  const t = ` ${text.toLowerCase()} `
  const energy = countHits(t, EMOTION_WORDS['high-energy'])
  const inspiration = countHits(t, EMOTION_WORDS.inspirational)
  const reflection = countHits(t, EMOTION_WORDS.reflective)
  const max = Math.max(energy, inspiration, reflection)
  if (max === 0) return 'neutral'
  if (max === energy) return 'high-energy'
  if (max === inspiration) return 'inspirational'
  return 'reflective'
}

function sfxFor(text: string, emotion: SceneEmotion): SfxKind {
  const t = ` ${text.toLowerCase()} `
  if (countHits(t, SFX_CROWD) >= 2 || (emotion === 'high-energy' && t.includes('stadium'))) return 'crowd'
  if (countHits(t, SFX_RAIN) >= 1) return 'rain'
  if (countHits(t, SFX_WIND) >= 2) return 'wind'
  return 'none'
}

/** Emotion → (pacing, motion intensity, motion style). */
function emotionKnobs(emotion: SceneEmotion): {
  pacing: number
  motionIntensity: number
  motionStyle: 'dynamic' | 'calm'
} {
  switch (emotion) {
    case 'high-energy':
      return { pacing: 0.85, motionIntensity: 1.16, motionStyle: 'dynamic' }
    case 'inspirational':
      return { pacing: 0.95, motionIntensity: 1.12, motionStyle: 'dynamic' }
    case 'reflective':
      return { pacing: 1.15, motionIntensity: 1.06, motionStyle: 'calm' }
    default:
      return { pacing: 1.0, motionIntensity: 1.11, motionStyle: 'dynamic' }
  }
}

/** Visual rhythm weights inside a scene: short → medium → longer → medium…
 *  (rule #12: never a monotonous equal-length slideshow). */
const RHYTHM_CYCLE = [1.0, 0.82, 1.16, 0.92, 1.08]

// ── Scene segmentation ──────────────────────────────────────────────────────

interface SceneDraft {
  startSlot: number
  endSlot: number
  text: string
}

function splitIntoScenes(slotTexts: string[]): SceneDraft[] {
  const N = slotTexts.length
  if (N === 0) return []

  const scenes: SceneDraft[] = []
  let start = 0
  for (let i = 1; i < N; i++) {
    const sim = slotSimilarity(slotTexts[i - 1], slotTexts[i])
    const prev = ` ${slotTexts[i].toLowerCase()} `
    const hasMarker = BOUNDARY_MARKERS.some((m) => prev.includes(` ${m} `) || prev.includes(`${m} `))
    const yearShift =
      (slotTexts[i - 1].match(/\b(19|20)\d{2}\b/g) ?? []).join() !==
        (slotTexts[i].match(/\b(19|20)\d{2}\b/g) ?? []).join() &&
      /\b(19|20)\d{2}\b/.test(slotTexts[i])
    const tooLong = i - start >= 5 // scenes of ~3-5 slots keep the plan useful
    if ((sim < 0.1 && i - start >= 2) || ((hasMarker || yearShift) && i - start >= 2) || tooLong) {
      scenes.push({ startSlot: start, endSlot: i - 1, text: slotTexts.slice(start, i).join(' ') })
      start = i
    }
  }
  scenes.push({ startSlot: start, endSlot: N - 1, text: slotTexts.slice(start).join(' ') })
  return scenes
}

// ── The director ─────────────────────────────────────────────────────────────

/**
 * Read the narration and produce the SCENE_VISUAL_PLAN.
 *
 * @param slotTexts      one narration window per image slot (may be empty
 *                       strings when captions are off — a single neutral
 *                       scene spans everything and the edit falls back to
 *                       gentle defaults)
 * @param primarySubject the video's persistent primary subject (V1 profile);
 *                       every B-roll query is anchored to it so the main
 *                       character stays visually dominant (rule #7)
 */
export function directScenes(input: {
  slotTexts: string[]
  primarySubject?: string
}): SceneDirection {
  const slotTexts = input.slotTexts.map((s) => (s ?? '').trim())
  const subject = (input.primarySubject ?? '').trim()
  const drafts = splitIntoScenes(slotTexts)

  const scenes: ScenePlan[] = []
  let rhythmCursor = 0
  const slotScene: number[] = new Array(slotTexts.length).fill(0)
  const slots: SlotDirection[] = new Array(slotTexts.length)

  drafts.forEach((draft, si) => {
    const text = draft.text
    const emotion = classifyEmotion(text)
    const knobs = emotionKnobs(emotion)
    const phrase = scenePhrase(text, 3)

    // Boundary INTO this scene (the first scene has none).
    let boundary: ScenePlan['boundary'] = 'none'
    if (si > 0) {
      const sim = slotSimilarity(slotTexts[draft.startSlot - 1], slotTexts[draft.startSlot])
      const prev = ` ${text.toLowerCase()} `
      const hasMarker = BOUNDARY_MARKERS.some((m) => prev.includes(` ${m} `) || prev.includes(`${m} `))
      boundary = sim < 0.06 || hasMarker ? 'major' : 'minor'
    }

    // B-roll query — subject-anchored and semantic. A scene with neither a
    // subject nor distinctive words gets NO clip (relevance > variety).
    // Redundant subject tokens drop out ("Ronaldo ... cristiano ronaldo"
    // would waste half the query string).
    let clipQuery = ''
    const subjectTokens = new Set(subject.toLowerCase().split(/\s+/).filter(Boolean))
    const dedupeSubject = (phrase: string): string =>
      phrase
        .split(/\s+/)
        .filter((w) => !subjectTokens.has(w))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
    if (subject && phrase) {
      const clean = dedupeSubject(phrase)
      clipQuery = clean ? `${subject} ${clean}` : subject
    } else if (subject && emotion === 'high-energy') {
      clipQuery = `${subject} highlights`
    } else if (phrase.length >= 8) {
      clipQuery = phrase
    }

    // Importance: subject presence + emotion strength + scene length.
    const subjHits = subject
      ? countHits(` ${text.toLowerCase()} `, [subject.toLowerCase(), subject.split(/\s+/).pop() ?? ''])
      : 0
    const importance = Math.min(
      10,
      3 +
        Math.min(4, subjHits) +
        (emotion === 'neutral' ? 0 : 2) +
        (draft.endSlot - draft.startSlot >= 3 ? 1 : 0)
    )

    const scene: ScenePlan = {
      index: si,
      startSlot: draft.startSlot,
      endSlot: draft.endSlot,
      text,
      emotion,
      pacing: knobs.pacing,
      motionIntensity: knobs.motionIntensity,
      motionStyle: knobs.motionStyle,
      boundary,
      clipQuery: clipQuery.replace(/\s+/g, ' ').trim().slice(0, 90),
      importance,
      sfx: sfxFor(text, emotion)
    }
    scenes.push(scene)

    // Per-slot directions.
    for (let i = draft.startSlot; i <= draft.endSlot; i++) {
      slotScene[i] = si
      const rhythm = RHYTHM_CYCLE[rhythmCursor++ % RHYTHM_CYCLE.length]
      const firstOfScene = i === draft.startSlot
      const lastOfScene = i === draft.endSlot
      const nextScene = scenes[si + 1]
      // Clean cut inside a scene; dip-to-black across a major boundary;
      // a short soft fade across a minor one (rule #13).
      const fadeIn =
        firstOfScene && boundary === 'major' ? 0.35 : firstOfScene && boundary === 'minor' ? 0.2 : 0
      const fadeOut =
        lastOfScene && nextScene
          ? nextScene.boundary === 'major'
            ? 0.35
            : nextScene.boundary === 'minor'
              ? 0.2
              : 0
          : 0
      slots[i] = {
        zMax: knobs.motionIntensity,
        style: knobs.motionStyle,
        fadeIn,
        fadeOut,
        weight: Math.round(rhythm * knobs.pacing * 100) / 100
      }
    }
  })

  // Clip queries ranked by scene importance (most important scene first).
  const clipQueries = [...scenes]
    .filter((s) => s.clipQuery.length >= 8)
    .sort((a, b) => b.importance - a.importance)
    .map((s) => s.clipQuery)
    .filter((q, i, arr) => arr.indexOf(q) === i)

  // Honest summary for logs / telemetry.
  const emotions = scenes.map((s) => s.emotion)
  const distinct = [...new Set(emotions)]
  const summary: string[] = [
    `${scenes.length} scene${scenes.length === 1 ? '' : 's'} directed (${distinct.join(', ')})`,
    `${clipQueries.length} semantic B-roll target${clipQueries.length === 1 ? '' : 's'}`,
    scenes.filter((s) => s.boundary === 'major').length > 0
      ? `${scenes.filter((s) => s.boundary === 'major').length} dip-to-black transition(s)`
      : 'clean cuts within scenes',
    scenes.some((s) => s.sfx !== 'none') ? 'ambient sound design on' : 'no ambience warranted'
  ]

  return { scenes, slotScene, slots, clipQueries, summary }
}

/** Ambience windows on the ABSOLUTE video clock — call after the timeline
 *  gives every slot its window. At most 2 windows (the two strongest scenes),
 *  each padded ±0.6s so the fade breathes. */
export function slotSfxWindows(
  direction: SceneDirection,
  slotWindows: { startSec: number; endSec: number }[]
): SfxWindow[] {
  const candidates = direction.scenes
    .filter((s) => s.sfx !== 'none' && s.endSlot < slotWindows.length)
    .map((s) => ({
      kind: s.sfx,
      startSec: Math.max(0, (slotWindows[s.startSlot]?.startSec ?? 0) - 0.6),
      endSec: (slotWindows[s.endSlot]?.endSec ?? 0) + 0.6,
      importance: s.importance
    }))
    .filter((w) => w.endSec - w.startSec >= 4)
    .sort((a, b) => b.importance - a.importance)
  const picked = candidates.slice(0, 2)
  const labels: Record<SfxKind, string> = {
    crowd: 'stadium ambience',
    rain: 'rain ambience',
    wind: 'wind ambience',
    none: ''
  }
  return picked.map((w) => ({ ...w, label: labels[w.kind] }))
}
