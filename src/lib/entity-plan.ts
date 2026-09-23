// ── Script Entity Analysis Layer (RULE 1 — script-relevant images) ────────────
//
// The image-selection system must understand the CONTEXT of the script, not
// just search individual words. This module is that understanding:
//
//   1. analyzeScriptEntities(script)
//        Full-script analysis → the main VISUAL entities actually present in
//        the story (people, organizations, places, products, objects, events,
//        scenes), RANKED by importance to the story. Tries the LLM first
//        (best semantics), falls back to a deterministic local extractor
//        (proper-noun runs + person evidence + salience) so the layer NEVER
//        blocks the pipeline on AI availability.
//
//   2. planSlotQueries({ script, chunks, entityPlan })
//        Every image slot's search query is ANCHORED to the highest-ranked
//        entity mentioned in that slot's narration window (with subject-carry
//        for windows that mention none) — never to random nouns that happen
//        to appear.
//
//   3. verifyImageRelevance({ bytes, entity, query, ahash? })
//        The relevance VALIDATION LAYER an image must pass before it can
//        enter the final video timeline: a vision-language-model check of the
//        actual image CONTENT against the entity it is supposed to depict
//        (with a global cache + concurrency cap). If the VLM is unavailable,
//        the caller falls back to strict metadata matching.
//
// A slot that cannot be filled with a RELEVANT, UNIQUE image stays unfilled
// and is reported honestly — bananas/vegetables/cartoons never silently
// enter the timeline.

import { callLLM } from '@/lib/llm-wrapper'
import { extractCharacterNames } from '@/lib/keywords-local'

// ── Types ────────────────────────────────────────────────────────────────────

export type ScriptEntityType =
  | 'person'
  | 'organization'
  | 'place'
  | 'product'
  | 'object'
  | 'event'
  | 'scene'
  | 'topic'

export interface ScriptEntity {
  /** Canonical name as it should be searched, e.g. "Elon Musk", "Tesla Gigafactory". */
  name: string
  type: ScriptEntityType
  /** 0-100 — importance to the story (drives slot anchoring priority). */
  importance: number
  /** Alternative spellings / short names found in the script. */
  aliases: string[]
  /** Occurrences of name/alias in the script text. */
  mentions: number
}

export interface SlotQueryPlan {
  /** Entity-anchored primary search query. */
  primary: string
  /** Secondary query: entity + scene context from the window. */
  alternate: string
  /** The entity this slot's image must depict (relevance anchor). */
  entityName: string
  entityType: ScriptEntityType
}

export interface EntityPlan {
  source: 'llm' | 'local'
  entities: ScriptEntity[]
  slotQueries: SlotQueryPlan[]
  /** Person entities first (engine character-ladder compatibility). */
  characters: string[]
}

// ── INCIDENTAL-WORD BLOCKLIST (production rule #2) ──────────────────────────
//
// Words that appear in narration but are NOT important enough to become the
// visual focus. "Ronaldo traveled by bus" must produce a RONALDO image, never
// a bus image; "he was surrounded by nature" must not switch to a random
// landscape. These words may still appear INSIDE a query as trailing context,
// but they can NEVER be the subject of one, and a window whose only content
// words are incidental words anchors straight back to the primary subject.
export const INCIDENTAL_VISUAL_WORDS = new Set([
  // The owner's explicit list
  'bus', 'car', 'road', 'tree', 'nature', 'building', 'street', 'water', 'sky',
  'food', 'phone', 'room', 'weather',
  // Common narration furniture of the same class
  'cars', 'buses', 'roads', 'trees', 'buildings', 'streets', 'skies', 'phones',
  'rooms', 'chair', 'chairs', 'table', 'tables', 'door', 'doors', 'window',
  'windows', 'wall', 'walls', 'floor', 'ceiling', 'bed', 'desk', 'lamp',
  'shirt', 'jacket', 'shoes', 'clothes', 'hat', 'glasses', 'watch', 'bag',
  'bags', 'box', 'boxes', 'paper', 'papers', 'letter', 'cup', 'coffee', 'tea',
  'meal', 'meals', 'breakfast', 'lunch', 'dinner', 'drink', 'drinks',
  'morning', 'evening', 'night', 'afternoon', 'moment', 'moments', 'silence',
  'voice', 'voices', 'sound', 'sounds', 'noise', 'word', 'words', 'name',
  'names', 'eyes', 'hand', 'hands', 'face', 'smile', 'tears', 'breath',
  'wind', 'rain', 'snow', 'storm', 'sun', 'sunlight', 'moonlight', 'light',
  'shadow', 'grass', 'flowers', 'leaf', 'leaves', 'forest', 'hill', 'hills',
  'river', 'lake', 'sea', 'ocean', 'beach', 'mountain', 'mountains', 'valley',
  'bridge', 'gate', 'airport', 'station', 'hotel', 'house', 'home', 'apartment',
  'office', 'shop', 'store', 'restaurant', 'cafe', 'school', 'hospital',
  'city', 'town', 'village', 'country', 'world'
])

/** True when a single content word is incidental (never a visual subject). */
export function isIncidentalWord(word: string): boolean {
  return INCIDENTAL_VISUAL_WORDS.has(word.toLowerCase().replace(/[^a-z]/g, ''))
}

// ── PRIMARY_SUBJECT_PROFILE (production rule #4) ────────────────────────────
//
// Once the system identifies the main subject of the video, this profile is
// persistent for the ENTIRE project: the image engine keeps prioritizing
// subject-related visuals whenever they are appropriate, and never randomly
// replaces the main visual subject with generic objects mentioned in the
// narration. Persons outrank everything (a documentary is about its person);
// otherwise the highest-importance entity wins.
export interface PrimarySubjectProfile {
  name: string
  type: ScriptEntityType
  importance: number
  aliases: string[]
  /** Deterministic visual-variant seeds — "Ronaldo playing football",
   *  "Ronaldo training", … (query diversity of SOURCE, never of subject). */
  visualVariants: string[]
}

const SUBJECT_VARIANTS = [
  'portrait',
  'documentary',
  'archive photo',
  'career',
  'history',
  'interview',
  'press conference',
  'behind the scenes',
  'early years',
  'greatest moments',
  'rare photo',
  'vintage photo'
]

/** Build the video's persistent PRIMARY subject from the ranked entity plan.
 *  Returns null only when the script yielded no entities at all. */
export function buildPrimarySubjectProfile(
  entities: ScriptEntity[],
  opts?: { characterPrompt?: string }
): PrimarySubjectProfile | null {
  // CHARACTER LOCK wins outright — the user named the subject.
  if (opts?.characterPrompt && opts.characterPrompt.trim().length >= 3) {
    const name = opts.characterPrompt.trim().slice(0, 80)
    return {
      name,
      type: 'person',
      importance: 100,
      aliases: [],
      visualVariants: SUBJECT_VARIANTS
    }
  }
  const ranked = [...entities].sort((a, b) => {
    // Persons first (tier), then importance, then mentions.
    const tier = (e: ScriptEntity): number => (e.type === 'person' ? 0 : 1)
    return tier(a) - tier(b) || b.importance - a.importance || b.mentions - a.mentions
  })
  const top = ranked[0]
  if (!top) return null
  return {
    name: top.name,
    type: top.type,
    importance: top.importance,
    aliases: top.aliases,
    visualVariants: SUBJECT_VARIANTS
  }
}

// ── VISUAL PRIORITY HIERARCHY (production rule #5) ───────────────────────────
//
// 1 = main character / primary subject
// 2 = important secondary character
// 3 = important event
// 4 = important action   (scene-context words — handled by query context)
// 5 = important object / product
// 6 = important place / environment
// 7 = generic contextual B-roll
// A lower-priority item must NEVER replace a higher-priority subject merely
// because its keyword appears in the narration.
export type VisualPriorityTier = 1 | 2 | 3 | 4 | 5 | 6 | 7

export function visualPriorityTier(
  entity: ScriptEntity | undefined,
  profile: PrimarySubjectProfile | null
): VisualPriorityTier {
  if (!entity) return 7
  const isPrimary =
    profile != null &&
    (entity.name.toLowerCase() === profile.name.toLowerCase() ||
      profile.aliases.some((a) => a.toLowerCase() === entity.name.toLowerCase()))
  if (isPrimary) return 1
  if (entity.type === 'person') return 2
  if (entity.type === 'event') return 3
  if (entity.type === 'product' || entity.type === 'object') return 5
  if (entity.type === 'place' || entity.type === 'scene') return 6
  return 7 // organization/topic/anything else → generic B-roll tier
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'in', 'on', 'at', 'to', 'for',
  'with', 'by', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'it',
  'its', 'this', 'that', 'these', 'those', 'his', 'her', 'their', 'they',
  'he', 'she', 'we', 'you', 'i', 'not', 'no', 'than', 'then', 'so', 'if',
  'about', 'into', 'over', 'under', 'after', 'before', 'while', 'when',
  'who', 'whom', 'which', 'what', 'where', 'why', 'how', 'all', 'any',
  'more', 'most', 'other', 'some', 'such', 'only', 'own', 'same', 'too',
  'very', 'just', 'also', 'now', 'new', 'one', 'two', 'three', 'said',
  'says', 'will', 'would', 'can', 'could', 'should', 'has', 'have', 'had',
  'video', 'story', 'people', 'thing', 'things', 'world', 'time', 'year',
  'years', 'day', 'days', 'way', 'make', 'made', 'get', 'got', 'like'
])

function words(text: string): string[] {
  return text
    .replace(/[^A-Za-z0-9\s'-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

function countMentions(script: string, names: string[]): number {
  const hay = ` ${script.toLowerCase()} `
  let n = 0
  for (const name of names) {
    const needle = name.toLowerCase().trim()
    if (needle.length < 2) continue
    let idx = hay.indexOf(needle)
    while (idx !== -1) {
      const before = hay[idx - 1] ?? ' '
      const after = hay[idx + needle.length] ?? ' '
      if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) n++
      idx = hay.indexOf(needle, idx + needle.length)
    }
  }
  return n
}

/** Which entities are mentioned in a text window (word-boundary match). */
function entitiesInWindow(text: string, entities: ScriptEntity[]): ScriptEntity[] {
  // Sentence-ending punctuation is normalized to spaces FIRST — "the career
  // of Cristiano Ronaldo." must still match the multi-token "Cristiano
  // Ronaldo" (a period directly after the name used to break the phrase
  // match, silently degrading subject anchoring on the local path).
  const hay = ` ${text.toLowerCase().replace(/[.,;:!?"()]+/g, ' ').replace(/\s+/g, ' ')} `
  const out: ScriptEntity[] = []
  for (const e of entities) {
    const names = [e.name, ...e.aliases].map((n) => n.toLowerCase().trim()).filter((n) => n.length >= 3)
    let found = false
    for (const name of names) {
      const tokens = name.split(/\s+/)
      // Multi-token names need the full phrase; single tokens need boundaries.
      if (tokens.length > 1) {
        if (hay.includes(` ${name} `) || hay.includes(` ${name}'`) || hay.includes(` ${name},`)) {
          found = true
          break
        }
      } else if (tokens.length === 1) {
        let idx = hay.indexOf(tokens[0])
        while (idx !== -1) {
          const before = hay[idx - 1] ?? ' '
          const after = hay[idx + tokens[0].length] ?? ' '
          if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) {
            found = true
            break
          }
          idx = hay.indexOf(tokens[0], idx + tokens[0].length)
        }
        if (found) break
      }
    }
    if (found) out.push(e)
  }
  return out.sort((a, b) => b.importance - a.importance)
}

/** The most distinctive NON-INCIDENTAL content word in a window (scene
 *  context). Incidental words (bus, nature, road…) are dropped BEFORE the
 *  pick — they may ride along inside a query as context, but they can never
 *  BE the visual subject (production rule #2). */
function sceneWord(text: string): string {
  const ws = words(text)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 3 && !STOPWORDS.has(w) && !INCIDENTAL_VISUAL_WORDS.has(w))
  if (ws.length === 0) return ''
  // Longest non-stopword, non-incidental word — distinctive beats frequent.
  return ws.reduce((a, b) => (b.length > a.length ? b : a), ws[0])
}

/** Up to two distinctive non-incidental scene words, in narration order —
 *  appended to the subject for semantic queries ("Ronaldo match",
 *  "Ronaldo trophy celebration"). */
function scenePhrase(text: string, maxWords = 2): string {
  const ws = words(text)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 3 && !STOPWORDS.has(w) && !INCIDENTAL_VISUAL_WORDS.has(w))
  const unique = Array.from(new Set(ws))
  return unique.slice(0, maxWords).join(' ')
}

// ── Local entity extraction (deterministic, zero AI) ─────────────────────────

/** Person evidence via the shared keywords-local machinery. */
function localPersons(script: string): ScriptEntity[] {
  const detected = extractCharacterNames(script)
  const out: ScriptEntity[] = []
  for (const name of detected) {
    const mentions = countMentions(script, [name])
    if (mentions === 0) continue
    out.push({
      name,
      type: 'person',
      importance: Math.min(100, 55 + mentions * 8),
      aliases: [],
      mentions
    })
  }
  return out
}

/** Proper-noun runs (organizations / places / products) — capitalized
 *  multi-token sequences, scored by frequency. */
function localProperNouns(script: string, exclude: Set<string>): ScriptEntity[] {
  const counts = new Map<string, number>()
  // Split into sentences; skip the first word of each (capitalized by rule).
  const sentences = script.split(/(?<=[.!?])\s+/)
  for (const sentence of sentences) {
    const ws = words(sentence)
    let run: string[] = []
    const flush = (): void => {
      if (run.length >= 1) {
        const phrase = run.join(' ')
        const key = phrase.toLowerCase()
        if (!exclude.has(key) && key.length >= 3) {
          counts.set(key, (counts.get(key) ?? 0) + 1)
        }
      }
      run = []
    }
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i]
      const isFirst = i === 0
      const isCap = /^[A-Z][a-z']/.test(w) || (w.length >= 2 && /^[A-Z]{2,}$/.test(w))
      if (isCap && !isFirst && !STOPWORDS.has(w.toLowerCase())) {
        run.push(w)
      } else if (isCap && isFirst && run.length > 0) {
        run.push(w)
      } else {
        flush()
      }
    }
    flush()
  }
  const out: ScriptEntity[] = []
  for (const [key, mentions] of counts) {
    if (mentions < 1) continue
    const display = key
      .split(' ')
      .map((w) => (w.length > 1 ? w[0].toUpperCase() + w.slice(1) : w))
      .join(' ')
    out.push({
      name: display,
      type: /^(inc|corp|llc|ltd|company|group|university|institute)/.test(key)
        ? 'organization'
        : 'topic',
      importance: Math.min(90, 30 + mentions * 15),
      aliases: [],
      mentions
    })
  }
  return out.sort((a, b) => b.importance - a.importance).slice(0, 10)
}

// ── LLM entity extraction (best semantics) ───────────────────────────────────

const ENTITY_SYSTEM = `You extract the VISUAL entities of a video script for image sourcing. You reply with ONLY valid JSON — no commentary, no markdown fences.`

function entityUserPrompt(script: string): string {
  return `Script:
"""
${script.slice(0, 12000)}
"""

Extract every entity that is VISUALLY IMPORTANT in this story: main people/characters, companies/organizations, countries, cities/locations, buildings/landmarks, products, vehicles, key objects, and important events or scenes. Rank them by their importance to the story (most central first). Do NOT include words that merely appear once and are not visually central. Do NOT include generic filler (nature, people, city, technology) unless the script is genuinely about nothing else.

Return JSON exactly in this shape:
{"entities":[{"name":"Elon Musk","type":"person","importance":10,"aliases":["Musk"]}],"source":"llm"}

Rules: max 15 entities. "type" is one of person|organization|place|product|object|event|scene. "importance" is an integer 1-10 (10 = the story's central subject). "name" must be a good image-search term for that entity.`
}

interface LlmEntityJson {
  name?: unknown
  type?: unknown
  importance?: unknown
  aliases?: unknown
}

function parseEntityJson(raw: string): ScriptEntity[] | null {
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return null
  let parsed: { entities?: LlmEntityJson[] }
  try {
    parsed = JSON.parse(m[0]) as { entities?: LlmEntityJson[] }
  } catch {
    return null
  }
  const list = Array.isArray(parsed.entities) ? parsed.entities : []
  const entities: ScriptEntity[] = []
  for (const e of list) {
    const name = typeof e.name === 'string' ? e.name.trim().slice(0, 80) : ''
    if (name.length < 2) continue
    const type = (
      ['person', 'organization', 'place', 'product', 'object', 'event', 'scene'] as const
    ).includes(e.type as never)
      ? (e.type as ScriptEntityType)
      : 'topic'
    const importance = Math.max(1, Math.min(10, Number(e.importance) || 5))
    const aliases = Array.isArray(e.aliases)
      ? e.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length >= 2).slice(0, 4)
      : []
    entities.push({ name, type, importance: importance * 10, aliases, mentions: 0 })
  }
  return entities.length > 0 ? entities.slice(0, 15) : null
}

// ── Public: analyze ──────────────────────────────────────────────────────────

export async function analyzeScriptEntities(
  script: string,
  opts?: { userId?: string; tag?: string }
): Promise<{ source: 'llm' | 'local'; entities: ScriptEntity[] }> {
  const clean = script.trim()
  if (clean.length < 20) return { source: 'local', entities: [] }

  // 1) LLM path — best semantic ranking. Retry-queue OFF: the local fallback
  //    is instant and good, so waiting ~6min for capacity is never worth it.
  try {
    const res = await callLLM(
      { systemPrompt: ENTITY_SYSTEM, userContent: entityUserPrompt(clean) },
      {
        tag: opts?.tag ?? 'entity-plan',
        userId: opts?.userId,
        retryQueueMaxRounds: 0,
        groqMaxAttempts: 1,
        zaiMaxAttempts: 1,
        cloudflareMaxAttempts: 1
      }
    )
    if (res.text) {
      const entities = parseEntityJson(res.text)
      if (entities) {
        for (const e of entities) {
          e.mentions = countMentions(clean, [e.name, ...e.aliases])
        }
        return { source: 'llm', entities }
      }
    }
  } catch {
    /* fall back to local — the layer must never block the pipeline */
  }

  // 2) Local path — deterministic.
  const persons = localPersons(clean)
  const personKeys = new Set(persons.map((p) => p.name.toLowerCase()))
  const proper = localProperNouns(clean, personKeys).filter((p) => {
    // A proper-noun "topic" that never co-occurs with a person is fine; one
    // that duplicates a person alias is dropped.
    return !persons.some((per) => per.aliases.includes(p.name) || per.name === p.name)
  })
  const entities = [...persons, ...proper]
    .sort((a, b) => b.importance - a.importance)
    .slice(0, 15)
  return { source: 'local', entities }
}

// ── Public: slot query planning (SEMANTIC v2 — production rules #1-7) ───────

/** Pick a window's anchor entity by VISUAL PRIORITY HIERARCHY first (primary
 *  subject > secondary person > event > object > place), importance second —
 *  a place/entity keyword in the window can never out-rank the main subject. */
function anchorEntity(
  found: ScriptEntity[],
  profile: PrimarySubjectProfile | null
): ScriptEntity | undefined {
  if (found.length === 0) return undefined
  return [...found].sort(
    (a, b) =>
      visualPriorityTier(a, profile) - visualPriorityTier(b, profile) ||
      b.importance - a.importance
  )[0]
}

export function planSlotQueries(input: {
  script: string
  chunks: { text?: string }[]
  entities: ScriptEntity[]
  /** The persistent primary-subject profile (production rule #4). */
  primarySubject?: PrimarySubjectProfile | null
}): SlotQueryPlan[] {
  const entities = [...input.entities].sort((a, b) => b.importance - a.importance)
  const profile =
    input.primarySubject ?? buildPrimarySubjectProfile(entities) ?? null
  const topEntity = entities[0]

  // Per-window entity match + subject carry (backward, then forward). A window
  // that mentions no entity at all inherits the nearest window's anchor — and
  // ultimately the primary subject: incidental words in the window never
  // become the anchor (production rule #2).
  //
  // RULE #5 (visual priority hierarchy): a GENERIC-tier entity found in the
  // window (object / place / topic — e.g. "football", "stadium") must NOT
  // replace the persistent primary subject either — it only rides along as
  // scene context in the query. Persons/events/organizations in the window
  // still anchor their own slots.
  const matched: (ScriptEntity | undefined)[] = input.chunks.map((c) => {
    const best = anchorEntity(entitiesInWindow(c.text ?? '', entities), profile)
    if (best && profile && visualPriorityTier(best, profile) >= 5) return undefined
    return best
  })
  const resolved: (ScriptEntity | undefined)[] = matched.map((m, i) => {
    if (m) return m
    for (let j = i - 1; j >= 0; j--) if (matched[j]) return matched[j]
    for (let j = i + 1; j < matched.length; j++) if (matched[j]) return matched[j]
    return topEntity
  })

  return input.chunks.map((c, i) => {
    const entity = resolved[i] ?? topEntity
    const windowText = c.text ?? ''
    // Fallback for a script with no extractable entities: the window's own
    // most distinctive NON-INCIDENTAL words (better than nothing, still
    // window-anchored); a window that only has incidental words anchors to
    // the generic subject instead of e.g. "bus".
    const fallbackWord = sceneWord(windowText)
    const entityName = entity?.name ?? (fallbackWord !== '' ? fallbackWord : 'subject')
    // SEMANTIC QUERY (rule #7): subject stays in the query; the scene's
    // NON-INCIDENTAL context rides along (deduped against the subject's own
    // tokens). "Ronaldo traveled by bus before the match" →
    // "Cristiano Ronaldo football match" — never "bus".
    const scene = scenePhrase(windowText)
    const entityTokens = new Set(entityName.toLowerCase().split(/\s+/))
    const dedupedScene = scene
      .split(/\s+/)
      .filter((w) => w && !entityTokens.has(w))
      .join(' ')
    const semantic =
      dedupedScene && !entityName.toLowerCase().includes(dedupedScene)
        ? `${entityName} ${dedupedScene}`.slice(0, 100)
        : entityName.slice(0, 100)
    // ALTERNATE: a different visual on the SAME subject (variant diversity of
    // SOURCE, never of subject — the primary subject persists, rule #4).
    const variant =
      profile && entityName.toLowerCase() === profile.name.toLowerCase()
        ? profile.visualVariants[i % profile.visualVariants.length]
        : 'photo'
    const alternate = `${entityName} ${variant}`.slice(0, 100)
    return {
      primary: semantic,
      alternate,
      entityName,
      entityType: entity?.type ?? 'topic'
    }
  })
}

// ── Public: VLM relevance validation layer ───────────────────────────────────

export interface RelevanceVerdict {
  relevant: boolean
  via: 'vlm' | 'unavailable'
  reason: string
  confidence: number
}

/** Global cache + concurrency cap for VLM verdicts (key: ahash/entity). */
const gVlm = globalThis as unknown as {
  __vlmRelevanceCache?: Map<string, RelevanceVerdict>
  __vlmRelevanceActive?: number
  __vlmRelevanceQueue?: (() => void)[]
}
const vlmCache: Map<string, RelevanceVerdict> = (gVlm.__vlmRelevanceCache ??= new Map())
const vlmGate = (gVlm.__vlmRelevanceQueue ??= [])

// ── VLM 429 COOLDOWN (2026-11): the relevance VLM is a shared quota — during
// a rate-limit storm EVERY relevance check still paid a full round-trip to
// fail (log spam + slot latency, live-observed: "API request failed with
// status 429" for minutes on end). Three consecutive 429s open a 5-minute
// cooldown: checks short-circuit to via:'unavailable' (the caller's strict
// metadata fallback stays the gate — RULE 1 never weakens), and the first
// check after the window re-probes the VLM for real. ──
const gVlmHealth = globalThis as unknown as { __vlm429Streak?: number; __vlm429Until?: number }
function vlmCooldownActive(): boolean {
  return Date.now() < (gVlmHealth.__vlm429Until ?? 0)
}
function noteVlmOutcome(errText: string | null): void {
  if (errText && /429|too many requests/i.test(errText)) {
    gVlmHealth.__vlm429Streak = (gVlmHealth.__vlm429Streak ?? 0) + 1
    if ((gVlmHealth.__vlm429Streak ?? 0) >= 3) {
      gVlmHealth.__vlm429Until = Date.now() + 5 * 60_000
      gVlmHealth.__vlm429Streak = 0
    }
  } else if (!errText) {
    gVlmHealth.__vlm429Streak = 0
    gVlmHealth.__vlm429Until = 0
  }
}
const VLM_MAX_CONCURRENT = 2
const VLM_TIMEOUT_MS = 30_000
const VLM_CACHE_MAX = 600

async function withVlmSlot<T>(fn: () => Promise<T>): Promise<T> {
  const active = gVlm.__vlmRelevanceActive ?? 0
  if (active >= VLM_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => vlmGate.push(resolve))
  } else {
    gVlm.__vlmRelevanceActive = active + 1
  }
  try {
    return await fn()
  } finally {
    const next = vlmGate.shift()
    if (next) next()
    else gVlm.__vlmRelevanceActive = Math.max(0, (gVlm.__vlmRelevanceActive ?? 1) - 1)
  }
}

function relevancePrompt(entity: string, query: string): string {
  return `Look at this image. The video slot it would fill must depict: "${entity}" (intended search subject: "${query}"). Decide whether the image plausibly shows that specific subject — the person, organization, place, product, object, event or scene named — or something clearly and directly related to it (e.g. the actual person, their company's product, the actual building or city). Generic unrelated stock content (random people, food, cartoons, landscapes, objects that have nothing to do with the subject) must be judged NOT relevant.

Reply ONLY with JSON: {"relevant":true|false,"confidence":0.0-1.0,"reason":"max 12 words"}`
}

/**
 * RULE 1 validation layer: does this image CONTENT actually depict the entity
 * the slot is anchored to? VLM-backed; returns via:'unavailable' (never
 * throws) so the caller can fall back to strict metadata matching.
 */
export async function verifyImageRelevance(args: {
  bytes: Buffer
  entity: string
  query: string
  /** aHash of the image (when known) — keys the verdict cache. */
  ahash?: string
}): Promise<RelevanceVerdict> {
  const cacheKey = `${args.ahash ?? ''}:${args.entity.toLowerCase()}`
  const cached = vlmCache.get(cacheKey)
  if (cached) return cached
  // Rate-limit cooldown → straight to the caller's metadata fallback. Do NOT
  // cache this verdict (the VLM may be back any minute).
  if (vlmCooldownActive()) {
    return { relevant: false, via: 'unavailable', reason: 'VLM rate-limited (cooldown — metadata gate applies)', confidence: 0 }
  }

  let verdict: RelevanceVerdict
  try {
    const mod = (await import('z-ai-web-dev-sdk')).default
    const zai = await mod.create()
    const dataUrl = `data:image/jpeg;base64,${args.bytes.toString('base64')}`
    const run = withVlmSlot(() =>
      zai.chat.completions.createVision({
        model: 'glm-4.6v',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: relevancePrompt(args.entity, args.query) },
              { type: 'image_url', image_url: { url: dataUrl } }
            ]
          }
        ],
        thinking: { type: 'disabled' }
      })
    )
    const response = (await Promise.race([
      run,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('VLM relevance check timed out')), VLM_TIMEOUT_MS)
      )
    ])) as { choices?: { message?: { content?: string } }[] }
    const text = response?.choices?.[0]?.message?.content ?? ''
    const m = text.match(/\{[\s\S]*\}/)
    if (m) {
      const parsed = JSON.parse(m[0]) as { relevant?: unknown; confidence?: unknown; reason?: unknown }
      verdict = {
        relevant: parsed.relevant === true,
        via: 'vlm',
        reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 120) : '',
        confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0))
      }
      noteVlmOutcome(null) // a real answer resets the 429 streak
    } else {
      verdict = { relevant: false, via: 'unavailable', reason: 'VLM returned no JSON', confidence: 0 }
    }
  } catch (err) {
    verdict = {
      relevant: false,
      via: 'unavailable',
      reason: err instanceof Error ? err.message.slice(0, 120) : 'VLM unavailable',
      confidence: 0
    }
    noteVlmOutcome(verdict.reason) // 429s advance the cooldown circuit
    // Transient unavailability must not poison the per-image cache — a
    // re-tried slot after the quota recovers deserves a REAL VLM look.
    return verdict
  }

  if (vlmCache.size > VLM_CACHE_MAX) vlmCache.clear()
  vlmCache.set(cacheKey, verdict)
  return verdict
}
