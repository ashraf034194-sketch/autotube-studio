// ── YouTube SEO pack — LLM-powered title / description / tags / chapters ─────
//
// One call turns the finished video's NARRATION SCRIPT into a complete,
// upload-ready YouTube SEO pack:
//
//   • TITLE        ≤70 chars, curiosity + main keyword (CTR-optimized) —
//                  the LLM proposes 5 DISTINCT candidates; the best one is
//                  picked LOCALLY by scoreTitle() (never trust the LLM to
//                  pick its own favorite)
//   • DESCRIPTION  hook (first 2 lines = above-the-fold) + keyword-rich body +
//                  ⏱ TIMESTAMPS chapters block (YouTube auto-chapters) +
//                  subscribe CTA + hashtags
//   • TAGS         15-20 broad+narrow+long-tail, ≤480 chars total
//   • THUMBNAIL    2-5 word ALL-CAPS overlay text + a background image concept
//                  for /api/youtube/thumbnail + thumbnailCuriosity — the
//                  visual question the thumbnail should create (feeds the V2
//                  composite engine's curiosity angle)
//
// The LLM proposes CONTENT; this module owns the STRUCTURE — chapter
// timestamps are computed locally from the real video duration (the LLM never
// guesses times), limits (100/4900/480) are enforced locally, and if the LLM
// fails entirely a LOCAL heuristic pack is produced instead — the button
// always yields a usable result (zero-dead-end policy).
//
// The LLM call goes through the shared 3-tier wrapper (src/lib/llm-wrapper) —
// Groq (user's key) primary → Z.ai → Cloudflare + retry-queue — so the SEO
// pack generation survives the bundled daily quota (server-side only, never
// client code).

import { callLLM } from '@/lib/llm-wrapper'

export interface SeoChapter {
  time: string // "0:00", "3:45" …
  label: string
}

export interface YoutubeSeoPack {
  title: string
  /** V2 (rule #29): every candidate title the LLM proposed — the LOCAL
   *  scorer picked the winner; kept for transparency/telemetry. */
  titleCandidates?: string[]
  description: string
  tags: string[] // total ≤480 chars
  hashtags: string[] // 3-5, no # prefix
  chapters: SeoChapter[]
  categoryId: string // YouTube category id
  thumbnailText: string // 2-5 words, ALL CAPS
  thumbnailConcept: string // image-gen prompt for the background
  /** V2 (rule #23): the visual question the thumbnail should create — the
   *  CURIOSITY angle ("a young Ronaldo contrasted with the older one — how
   *  did he get from there to here?"). Descriptive ≠ curiosity-driven. */
  thumbnailCuriosity?: string
}

export interface SeoRequest {
  script: string
  durationSeconds?: number
  topic?: string
  /** Owning account — the SEO pack rides the user's OWN Groq key. */
  ownerUserId?: string
  /** PRIMARY SUBJECT (production rules #21-25): the video's persistent main
   *  subject. The title must naturally feature it and the thumbnail concept
   *  must show it as the DOMINANT visual subject — never a random object that
   *  happens to appear in the script. */
  primarySubject?: string
}

// ── INTERNAL QUALITY SCORES (production rule #27) ─────────────────────────
//
// Deterministic, MEASURABLE criteria — topic relevance, keyword presence,
// length windows, structure, subject anchoring. These are INTERNAL quality
// targets for our own optimization (title 95 / description 90 / tags 93 /
// thumbnail 97), explicitly NOT a claim about any real-world YouTube score.

export interface SeoQualityScores {
  /** Internal quality target: 95/100. */
  title: number
  /** Internal quality target: 90/100. */
  description: number
  /** Internal quality target: 93/100. */
  tags: number
  /** Internal quality target: 97/100. */
  thumbnail: number
}

export interface SeoResult {
  pack: YoutubeSeoPack
  source: 'llm' | 'fallback'
  /** Internal quality scores (measurable criteria — NOT a guaranteed
   *  real-world YouTube score). */
  scores: SeoQualityScores
}

// ── limits (YouTube hard caps, kept slightly under) ─────────────────────────
const TITLE_MAX = 100
const TITLE_SOFT = 70
const DESC_MAX = 4900
const TAGS_TOTAL_MAX = 480
const TAGS_MAX_COUNT = 25
const CHAPTER_MAX = 10

const VALID_CATEGORY_IDS = new Set([
  '1', '2', '10', '15', '17', '19', '20', '22', '23', '24', '25', '26', '27', '28', '29'
])

// ── helpers ──────────────────────────────────────────────────────────────────

function clampText(s: string, max: number): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + '…'
}

function formatTimestamp(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  }
  return `${m}:${String(sec).padStart(2, '0')}`
}

/** Evenly-distributed chapter timestamps across the real duration (labels
 * come from the LLM — the numbers never do; they must be TRUE). */
function buildChapters(labels: string[], durationSeconds?: number): SeoChapter[] {
  const clean = labels.map((l) => clampText(l, 60)).filter(Boolean).slice(0, CHAPTER_MAX)
  if (clean.length === 0) return []
  const dur = Math.max(1, durationSeconds ?? 0)
  return clean.map((label, i) => ({
    time: formatTimestamp((dur * i) / clean.length),
    label
  }))
}

function assembleDescription(
  hook: string,
  body: string,
  chapters: SeoChapter[],
  hashtags: string[]
): string {
  const parts: string[] = []
  if (hook) parts.push(hook.replace(/\s+/g, ' ').trim())
  if (body) parts.push(body.trim())
  if (chapters.length >= 3) {
    // 3+ entries starting at 0:00 is what YouTube needs for auto-chapters
    parts.push('⏱ TIMESTAMPS\n' + chapters.map((c) => `${c.time} ${c.label}`).join('\n'))
  }
  parts.push('🔔 Subscribe for more videos like this — new uploads every week!')
  if (hashtags.length > 0) {
    parts.push(hashtags.slice(0, 5).map((h) => `#${h.replace(/^#/, '')}`).join(' '))
  }
  return clampMultiline(parts.filter(Boolean).join('\n\n'), DESC_MAX)
}

function clampMultiline(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '…'
}

function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  let total = 0
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const t = item.replace(/[#,\n]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
    if (!t || t.length > 60 || seen.has(t)) continue
    if (out.length >= TAGS_MAX_COUNT || total + t.length + 1 > TAGS_TOTAL_MAX) break
    seen.add(t)
    out.push(t)
    total += t.length + 1
  }
  return out
}

/** Strip markdown fences / prose and parse the first JSON object found. */
function extractJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [fenced?.[1], trimmed].filter(Boolean) as string[]
  for (const c of candidates) {
    const start = c.indexOf('{')
    const end = c.lastIndexOf('}')
    if (start === -1 || end <= start) continue
    try {
      return JSON.parse(c.slice(start, end + 1)) as Record<string, unknown>
    } catch {
      /* try next candidate */
    }
  }
  return null
}

// ── LLM call (2 attempts) ────────────────────────────────────────────────────

function buildPrompt(req: SeoRequest): string {
  const script = req.script.slice(0, 40_000) // ~5000 words fits easily
  const durMin = Math.max(1, Math.round((req.durationSeconds ?? 600) / 60))
  return `You are a world-class YouTube SEO strategist who has optimized viral documentary-style videos (millions of views). Analyze this narration script and produce a complete SEO pack.

VIDEO CONTEXT:
- Full narration script (below) — the video's actual spoken content
- Video duration: ~${durMin} minutes
${req.primarySubject ? `- THE VIDEO'S MAIN SUBJECT: ${req.primarySubject} — the video is ABOUT this subject. The title must naturally feature it, and the thumbnail concept must show IT as the dominant visual subject (never a random object that merely appears in the script).\n` : ''}${req.topic ? `- Topic hint from the creator: ${req.topic}` : ''}

Return ONLY a valid JSON object (no markdown fences, no commentary) with EXACTLY these keys:
{
  "titles": ["5 DISTINCT candidate titles for this exact video: each ≤70 characters, each a DIFFERENT angle (curiosity gap, transformation, question, stakes, legacy). Each must contain the main keyword naturally where it fits. NO clickbait lies, NO ALL-CAPS screaming (max 1 emoji total). The system scores and picks the best one itself."],
  "title": "≤70 characters — your single best title, repeated from the candidates above (kept for compatibility).",
  "hook": "1-2 sentences for the very top of the description — must contain the main keyword naturally and make the viewer want to watch. Above-the-fold text.",
  "body": "2-3 short paragraphs for the description: what the video covers (drawn from the ACTUAL script), naturally weaving in 6-10 relevant search keywords. Plain text, no markdown headers.",
  "tags": ["15-20 tags: mix of broad (e.g. documentary) + specific + long-tail keyword phrases from the script's real subject"],
  "hashtags": ["3-5 short hashtags without the # symbol, snake case words"],
  "chapters": ["6-8 SHORT chapter titles (3-6 words each) IN ORDER as the script actually unfolds, first must cover the intro"],
  "categoryId": "one of: 1 Film, 2 Autos, 10 Music, 15 Pets, 17 Sports, 19 Travel, 20 Gaming, 22 People, 23 Comedy, 24 Entertainment, 25 News, 26 Howto, 27 Education, 28 SciTech, 29 Nonprofit — give just the NUMBER",
  "thumbnailText": "2-5 ALL-CAPS words for the thumbnail overlay — punchy, emotional, the video's core shock/curiosity. Not a sentence. Must NOT just repeat the title's words — it adds a different angle.",
  "thumbnailConcept": "one vivid sentence describing a YouTube thumbnail BACKGROUND image: main subject of the video, dramatic lighting, high contrast, vibrant colors, cinematic composition. NO text in the image.",
  "thumbnailCuriosity": "one sentence describing the visual question/tension the thumbnail should create (e.g. 'a young Ronaldo contrasted with the older Ronaldo — how did he go from there to here?')"
}

NARRATION SCRIPT:
"""
${script}
"""`.slice(0, 60_000)
}

async function callLlmOnce(prompt: string, ownerUserId?: string): Promise<string | null> {
  try {
    // Routed through the shared wrapper: Groq (user's key, no daily cap) →
    // Z.ai → Cloudflare, with the smart retry-queue behind it. Tight retry
    // budget (2 rounds ≈ 45s of waiting) because the SEO pack has a local
    // heuristic fallback — better to hand back a usable pack than stall the
    // publish flow for minutes on a dead provider.
    const result = await callLLM(
      {
        systemPrompt:
          'You are a YouTube SEO expert. You always reply with pure, valid JSON exactly as requested.',
        userContent: prompt
      },
      {
        tag: 'youtube-seo',
        userId: ownerUserId,
        retryQueueMaxRounds: 2,
        groqAbortMs: 120_000
      }
    )
    return result.text
  } catch {
    return null
  }
}

function packFromJson(json: Record<string, unknown>, req: SeoRequest): YoutubeSeoPack {
  const durationSeconds = req.durationSeconds
  // Req 28 — the LLM proposes 5 candidates; the LOCAL scoreTitle() picks the
  // winner (never trust the LLM to rank its own output). The single "title"
  // key is merged in as a 6th candidate for models that skip the array.
  const candidates = cleanTitleCandidates(json.titles, json.title)
  const title = candidates.length > 0 ? pickBestTitle(candidates, req) : ''
  const hook = clampText(String(json.hook ?? ''), 300)
  const body = clampMultiline(String(json.body ?? '').trim(), 2200)
  const tags = cleanTags(json.tags)
  const hashtags = (Array.isArray(json.hashtags) ? json.hashtags : [])
    .map((h) => String(h).replace(/^#/, '').replace(/\s+/g, ''))
    .filter((h) => h.length > 0 && h.length <= 30)
    .slice(0, 5)
  const chapterLabels = Array.isArray(json.chapters) ? json.chapters.map(String) : []
  const chapters = buildChapters(chapterLabels, durationSeconds)
  const categoryId = VALID_CATEGORY_IDS.has(String(json.categoryId))
    ? String(json.categoryId)
    : '27'
  let thumbnailText = clampText(String(json.thumbnailText ?? ''), 40)
  const thumbnailConcept = clampText(String(json.thumbnailConcept ?? ''), 400)
  const thumbnailCuriosity = clampText(String(json.thumbnailCuriosity ?? ''), 300) || undefined

  // Req 28 (title ≠ thumbnail): the overlay must ADD information, not repeat
  // the title — rewrite it from curiosity/topic words when ≥60% overlaps.
  const diversified = diversifyThumbnailText(title, thumbnailText, thumbnailCuriosity, req.topic)
  if (diversified !== thumbnailText) {
    console.log(
      `[youtube-seo] req28: thumbnailText overlapped the title — rewrote "${thumbnailText}" → "${diversified}"`
    )
    thumbnailText = diversified
  }

  const assembled: YoutubeSeoPack = {
    title,
    description: assembleDescription(hook, body, chapters, hashtags),
    tags,
    hashtags,
    chapters,
    categoryId,
    thumbnailText,
    thumbnailConcept,
    ...(thumbnailCuriosity ? { thumbnailCuriosity } : {})
  }
  return assembled
}

// ── title candidate selection (req 28) ─────────────────────────────────────

/** Normalize the LLM's candidate pool: the "titles" array (5 candidates) plus
 * the legacy single "title" key, clamped, de-duplicated, empties dropped. */
function cleanTitleCandidates(rawTitles: unknown, rawSingle: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (v: unknown): void => {
    if (typeof v !== 'string') return
    const t = clampText(v, TITLE_MAX).replace(/\s+/g, ' ').trim()
    if (t.length < 5) return
    const key = t.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(t)
  }
  if (Array.isArray(rawTitles)) rawTitles.slice(0, 12).forEach(push)
  push(rawSingle)
  return out
}

/** Pick the best title LOCALLY: highest scoreTitle() wins; ties → shorter.
 * (The LLM never ranks its own candidates — this side owns the pick.) */
export function pickBestTitle(candidates: string[], req: SeoRequest): string {
  let best = ''
  let bestScore = -1
  for (const c of candidates) {
    const t = clampText(String(c ?? ''), TITLE_MAX).replace(/\s+/g, ' ').trim()
    if (t.length < 5) continue
    const s = scoreTitle(t, req)
    if (s > bestScore || (s === bestScore && best && t.length < best.length)) {
      best = t
      bestScore = s
    }
  }
  return best
}

// ── req 28 (title ≠ thumbnail) — the overlay must not repeat the title ───────

const THUMB_OVERLAP_FRAC = 0.6

function wordsOf(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter(Boolean)
}

/** Fraction of the thumbnail text's words that also appear in the title. */
export function thumbnailTitleOverlap(title: string, thumbnailText: string): number {
  const tw = wordsOf(thumbnailText)
  if (tw.length === 0) return 0
  const titleWords = new Set(wordsOf(title))
  let shared = 0
  for (const w of tw) if (titleWords.has(w)) shared++
  return shared / tw.length
}

/** Req 28: if the thumbnail text shares ≥60% of its words with the chosen
 * title (case-insensitive), rewrite it from up to 3 distinctive words found in
 * the curiosity sentence / topic that the title does NOT use (ALL CAPS). The
 * thumbnail must ADD a reason to click — not parrot the title. */
export function diversifyThumbnailText(
  title: string,
  thumbnailText: string,
  curiosity?: string,
  topic?: string
): string {
  const original = (thumbnailText ?? '').replace(/\s+/g, ' ').trim()
  if (thumbnailTitleOverlap(title, original) < THUMB_OVERLAP_FRAC) return original

  const titleWords = new Set(wordsOf(title))
  const pool: string[] = []
  const seen = new Set<string>()
  for (const source of [curiosity ?? '', topic ?? '', original]) {
    for (const w of wordsOf(source)) {
      if (
        w.length >= 3 &&
        !STOPWORDS.has(w) &&
        !titleWords.has(w) &&
        !seen.has(w) &&
        w.length <= 14 // giant overlay words only
      ) {
        seen.add(w)
        pool.push(w)
      }
    }
    if (pool.length >= 3) break
  }
  if (pool.length === 0) return original // nothing distinctive available — keep honest
  const rewritten = pool.slice(0, 3).join(' ').toUpperCase().slice(0, 40).trim()
  return rewritten.length >= 3 ? rewritten : original
}

// ── local fallback (no LLM) — heuristic, always succeeds ─────────────────────

const STOPWORDS = new Set(
  ('the a an and or but of in on at to for from with by is are was were be been being this that these those it its as ' +
    'we you they he she i our your their his her not no so if then than when while there here what which who how why ' +
    'will would can could should may might must have has had do does did about into over under after before between ' +
    'more most other some such only own same too very just also because during each few many much both any all one two')
    .split(' ')
)

function localFallbackPack(req: SeoRequest): YoutubeSeoPack {
  const script = req.script.replace(/\s+/g, ' ').trim()
  const sentences = script
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 30)
  const firstSentence = sentences[0] ?? script.slice(0, 90)

  const title =
    req.topic?.trim().slice(0, TITLE_SOFT) ||
    clampText(firstSentence.replace(/[.!?]+$/, ''), TITLE_SOFT)

  // keyword frequency → tags
  const freq = new Map<string, number>()
  for (const w of script.toLowerCase().match(/[a-z]{5,}/g) ?? []) {
    if (STOPWORDS.has(w)) continue
    freq.set(w, (freq.get(w) ?? 0) + 1)
  }
  const topWords = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([w]) => w)
    .slice(0, 12)
  const tags = cleanTags([req.topic?.toLowerCase(), ...topWords, 'documentary', 'story', 'video'])

  const chapterCount = Math.min(6, Math.max(3, Math.round((req.durationSeconds ?? 600) / 180)))
  const chapterLabels = Array.from({ length: chapterCount }, (_, i) =>
    clampText(
      i === 0 ? 'Introduction' : (sentences[i] ?? `Part ${i + 1}`).split(' ').slice(0, 5).join(' '),
      40
    )
  )
  const chapters = buildChapters(chapterLabels, req.durationSeconds)

  const hashtags = topWords.slice(0, 3).map((w) => w.slice(0, 24))
  const subjectish =
    req.primarySubject?.trim() || req.topic?.trim() || topWords.slice(0, 2).join(' ') || 'this story'
  const thumbnailCuriosity =
    `The thumbnail should make the viewer ask: what is the untold side of ${subjectish} ` +
    'that nobody shows — and what happened behind the scenes?'
  let thumbnailText = clampText(
    (req.topic || topWords.slice(0, 3).join(' ') || 'watch this now').toUpperCase(),
    40
  )
  const thumbnailConcept =
    `Cinematic documentary photograph related to ${topWords.slice(0, 5).join(', ') || 'the story'}, ` +
    'dramatic golden-hour lighting, high contrast, vibrant colors, epic wide composition'

  // Req 28 applies to the fallback too (a topic-derived title + topic-derived
  // overlay text would otherwise be 100% identical words).
  thumbnailText = diversifyThumbnailText(title, thumbnailText, thumbnailCuriosity, req.topic)

  return {
    title,
    description: assembleDescription(
      clampText(firstSentence, 300),
      clampMultiline(script.slice(0, 900), 900),
      chapters,
      hashtags
    ),
    tags,
    hashtags,
    chapters,
    categoryId: '27',
    thumbnailText,
    thumbnailConcept,
    thumbnailCuriosity
  }
}

/** Validate that an LLM pack is complete enough to be trusted. */
function packIsUsable(pack: YoutubeSeoPack): boolean {
  return (
    pack.title.length >= 15 &&
    pack.description.length >= 120 &&
    pack.tags.length >= 5 &&
    pack.chapters.length >= 3 &&
    pack.thumbnailConcept.length >= 30
  )
}

// ── INTERNAL QUALITY SCORING (production rule #27) ─────────────────────────
//
// Every score is computed from MEASURABLE criteria on the produced pack —
// it is our own optimization target ("Internal Quality Score"), never a
// claim about a real-world YouTube score.

const CURIOSITY_POWER_WORDS = new Set([
  'secret', 'secrets', 'truth', 'untold', 'hidden', 'forgotten', 'real',
  'story', 'legend', 'rise', 'fall', 'inside', 'behind', 'why', 'how',
  'never', 'finally', 'shocking', 'impossible', 'amazing', 'incredible',
  'greatest', 'best', 'worst', 'most', 'ever', 'changed', 'broke', 'won',
  'lost', 'last', 'first', 'vs', 'before', 'after', 'what', 'actually'
])

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)))
}

/** Title score: length window, main-keyword presence, curiosity word,
 *  accuracy (script overlap), no caps-screaming, no stuffing. */
function scoreTitle(title: string, req: SeoRequest): number {
  if (!title) return 0
  let s = 30
  const len = title.length
  if (len >= 30 && len <= 70) s += 20
  else if (len >= 20 && len <= 85) s += 10
  else s -= 5
  const lower = title.toLowerCase()
  const subject = (req.primarySubject ?? req.topic ?? '').toLowerCase().trim()
  if (subject && subject.length >= 3) {
    const token = subject.split(/\s+/)[0]
    if (token && lower.includes(token)) s += 25
    else if (lower.includes(subject)) s += 25
  }
  const words = lower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
  if (words.some((w) => CURIOSITY_POWER_WORDS.has(w))) s += 15
  // Accuracy: shares a distinctive word with the actual script.
  const scriptLower = ` ${req.script.toLowerCase()} `
  if (words.some((w) => w.length > 4 && scriptLower.includes(` ${w} `))) s += 10
  // No ALL-CAPS screaming (≥60% uppercase letters).
  const letters = title.replace(/[^A-Za-z]/g, '')
  if (letters.length > 0 && (title.match(/[A-Z]/g)?.length ?? 0) / letters.length > 0.6) s -= 10
  // No keyword stuffing (any word 3+ times).
  const counts = new Map<string, number>()
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1)
  if ([...counts.values()].some((c) => c >= 3)) s -= 10
  return clampScore(s)
}

/** Description score: hook + length + keyword coverage + chapters + CTA +
 *  hashtags + readability (paragraph structure). */
function scoreDescription(description: string, pack: YoutubeSeoPack, req: SeoRequest): number {
  if (!description) return 0
  let s = 15
  if (description.length >= 250) s += 15
  else if (description.length >= 120) s += 8
  const lower = description.toLowerCase()
  const subject = (req.primarySubject ?? req.topic ?? '').toLowerCase().trim()
  if (subject && (lower.includes(subject) || lower.includes(subject.split(/\s+/)[0]))) s += 15
  // Keyword coverage: top script words present in the description.
  const freq = new Map<string, number>()
  for (const w of req.script.toLowerCase().match(/[a-z]{5,}/g) ?? []) {
    if (!STOPWORDS.has(w)) freq.set(w, (freq.get(w) ?? 0) + 1)
  }
  const topWords = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w]) => w)
  const covered = topWords.filter((w) => lower.includes(w)).length
  s += Math.round((covered / Math.max(1, topWords.length)) * 25)
  if (pack.chapters.length >= 3) s += 10
  if (/subscribe/i.test(description)) s += 10 // call-to-action
  if (description.includes('#')) s += 5
  // Readability: no 600+ char wall of text.
  const longestPara = description.split(/\n+/).reduce((m, p) => Math.max(m, p.length), 0)
  if (longestPara > 0 && longestPara < 600) s += 10
  return clampScore(s)
}

/** Tags score: count window, subject presence, relevance (script overlap),
 *  specificity (multi-word tags), no stuffing. */
function scoreTags(tags: string[], req: SeoRequest): number {
  if (tags.length === 0) return 0
  let s = 20
  if (tags.length >= 10 && tags.length <= 20) s += 15
  else if (tags.length >= 6) s += 8
  const subject = (req.primarySubject ?? req.topic ?? '').toLowerCase().trim()
  if (subject && tags.some((t) => t.includes(subject) || subject.includes(t))) s += 25
  else if (subject && tags.some((t) => subject.split(/\s+/).some((tok) => t.includes(tok)))) s += 15
  // Relevance: fraction of tags sharing a word with the script/subject.
  const scriptLower = ` ${req.script.toLowerCase()} `
  const relevant = tags.filter(
    (t) => t.split(/\s+/).some((w) => w.length > 3 && scriptLower.includes(` ${w} `)) || (subject && t.includes(subject))
  ).length
  s += Math.round((relevant / tags.length) * 30)
  // Specificity: ≥3 multi-word (long-tail) tags.
  if (tags.filter((t) => t.trim().split(/\s+/).length >= 2).length >= 3) s += 10
  return clampScore(s)
}

/** Thumbnail score (design-stage, on the concept+overlay text): subject
 *  clarity, text length/caps, contrast keywords, concept specificity,
 *  mobile readability guidance. */
function scoreThumbnail(pack: YoutubeSeoPack, req: SeoRequest): number {
  let s = 20
  const concept = pack.thumbnailConcept.toLowerCase()
  const subject = (req.primarySubject ?? req.topic ?? '').toLowerCase().trim()
  // SUBJECT RULE (#25): the thumbnail prioritizes the video's main subject.
  if (subject && (concept.includes(subject) || concept.includes(subject.split(/\s+/)[0]))) s += 35
  const textWords = pack.thumbnailText.trim().split(/\s+/).filter(Boolean)
  if (textWords.length >= 2 && textWords.length <= 5) s += 15
  const letters = pack.thumbnailText.replace(/[^A-Za-z]/g, '')
  if (letters.length > 0 && (pack.thumbnailText.match(/[A-Z]/g)?.length ?? 0) === letters.length) s += 5
  if (/high contrast|contrast|dramatic|vibrant|bold/i.test(concept)) s += 15
  if (concept.length >= 60) s += 10
  return clampScore(s)
}

/** Compute all four INTERNAL quality scores for a finished pack. */
export function scoreSeoPack(pack: YoutubeSeoPack, req: SeoRequest): SeoQualityScores {
  return {
    title: scoreTitle(pack.title, req),
    description: scoreDescription(pack.description, pack, req),
    tags: scoreTags(pack.tags, req),
    thumbnail: scoreThumbnail(pack, req)
  }
}

// ── public entry ─────────────────────────────────────────────────────────────

export async function buildYoutubeSeoPack(req: SeoRequest): Promise<SeoResult> {
  const script = req.script?.trim() ?? ''
  if (script.length < 120) {
    // not enough narration to analyze — heuristic pack straight away
    const pack = localFallbackPack(req)
    return { pack, source: 'fallback', scores: scoreSeoPack(pack, req) }
  }

  const prompt = buildPrompt(req)
  for (let attempt = 1; attempt <= 2; attempt++) {
    const raw = await callLlmOnce(prompt, req.ownerUserId)
    if (!raw) continue
    const json = extractJson(raw)
    if (!json) continue
    const pack = packFromJson(json, req)
    if (packIsUsable(pack)) {
      console.log(
        `[youtube-seo] LLM pack ready — title "${pack.title.slice(0, 50)}…" · ${pack.tags.length} tags · ${pack.chapters.length} chapters`
      )
      return { pack, source: 'llm', scores: scoreSeoPack(pack, req) }
    }
  }

  console.log('[youtube-seo] LLM unusable — using local heuristic pack.')
  const pack = localFallbackPack(req)
  return { pack, source: 'fallback', scores: scoreSeoPack(pack, req) }
}
