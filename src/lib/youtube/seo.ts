// ── YouTube SEO pack — LLM-powered title / description / tags / chapters ─────
//
// One call turns the finished video's NARRATION SCRIPT into a complete,
// upload-ready YouTube SEO pack:
//
//   • TITLE        ≤70 chars, curiosity + main keyword (CTR-optimized)
//   • DESCRIPTION  hook (first 2 lines = above-the-fold) + keyword-rich body +
//                  ⏱ TIMESTAMPS chapters block (YouTube auto-chapters) +
//                  subscribe CTA + hashtags
//   • TAGS         15-20 broad+narrow+long-tail, ≤480 chars total
//   • THUMBNAIL    3-6 word ALL-CAPS overlay text + a background image concept
//                  for /api/youtube/thumbnail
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
  description: string
  tags: string[] // total ≤480 chars
  hashtags: string[] // 3-5, no # prefix
  chapters: SeoChapter[]
  categoryId: string // YouTube category id
  thumbnailText: string // 3-6 words, ALL CAPS
  thumbnailConcept: string // image-gen prompt for the background
}

export interface SeoRequest {
  script: string
  durationSeconds?: number
  topic?: string
  /** Owning account — the SEO pack rides the user's OWN Groq key. */
  ownerUserId?: string
}

export interface SeoResult {
  pack: YoutubeSeoPack
  source: 'llm' | 'fallback'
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
${req.topic ? `- Topic hint from the creator: ${req.topic}` : ''}

Return ONLY a valid JSON object (no markdown fences, no commentary) with EXACTLY these keys:
{
  "title": "≤70 characters. One irresistible line: main keyword + curiosity/power word. NO clickbait lies, NO ALL-CAPS screaming, no emoji spam (max 1 emoji allowed).",
  "hook": "1-2 sentences for the very top of the description — must contain the main keyword naturally and make the viewer want to watch. Above-the-fold text.",
  "body": "2-3 short paragraphs for the description: what the video covers (drawn from the ACTUAL script), naturally weaving in 6-10 relevant search keywords. Plain text, no markdown headers.",
  "tags": ["15-20 tags: mix of broad (e.g. documentary) + specific + long-tail keyword phrases from the script's real subject"],
  "hashtags": ["3-5 short hashtags without the # symbol, snake case words"],
  "chapters": ["6-8 SHORT chapter titles (3-6 words each) IN ORDER as the script actually unfolds, first must cover the intro"],
  "categoryId": "one of: 1 Film, 2 Autos, 10 Music, 15 Pets, 17 Sports, 19 Travel, 20 Gaming, 22 People, 23 Comedy, 24 Entertainment, 25 News, 26 Howto, 27 Education, 28 SciTech, 29 Nonprofit — give just the NUMBER",
  "thumbnailText": "3-6 ALL-CAPS words for the thumbnail overlay — punchy, emotional, the video's core shock/curiosity. Not a sentence.",
  "thumbnailConcept": "one vivid sentence describing a YouTube thumbnail BACKGROUND image: main subject of the video, dramatic lighting, high contrast, vibrant colors, cinematic composition. NO text in the image."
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
  const title = clampText(String(json.title ?? ''), TITLE_MAX)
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
  const thumbnailText = clampText(String(json.thumbnailText ?? ''), 40)
  const thumbnailConcept = clampText(String(json.thumbnailConcept ?? ''), 400)

  const assembled: YoutubeSeoPack = {
    title,
    description: assembleDescription(hook, body, chapters, hashtags),
    tags,
    hashtags,
    chapters,
    categoryId,
    thumbnailText,
    thumbnailConcept
  }
  return assembled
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
  const thumbnailText = clampText(
    (req.topic || topWords.slice(0, 3).join(' ') || 'watch this now').toUpperCase(),
    40
  )
  const thumbnailConcept =
    `Cinematic documentary photograph related to ${topWords.slice(0, 5).join(', ') || 'the story'}, ` +
    'dramatic golden-hour lighting, high contrast, vibrant colors, epic wide composition'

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
    thumbnailConcept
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

// ── public entry ─────────────────────────────────────────────────────────────

export async function buildYoutubeSeoPack(req: SeoRequest): Promise<SeoResult> {
  const script = req.script?.trim() ?? ''
  if (script.length < 120) {
    // not enough narration to analyze — heuristic pack straight away
    return { pack: localFallbackPack(req), source: 'fallback' }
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
      return { pack, source: 'llm' }
    }
  }

  console.log('[youtube-seo] LLM unusable — using local heuristic pack.')
  return { pack: localFallbackPack(req), source: 'fallback' }
}
