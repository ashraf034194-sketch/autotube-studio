import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { callLLM as callLLMWrapper } from '@/lib/llm-wrapper'
import { extractCharacterNames } from '@/lib/keywords-local'
import { analyzeScriptEntities, planSlotQueries, buildPrimarySubjectProfile, type ScriptEntity } from '@/lib/entity-plan'
import { resolveCallerUserId } from '@/lib/autopilot/internal'
import { UNAUTHORIZED_JSON } from '@/lib/auth'

const execFileAsync = promisify(execFile)

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// ─── Types ───────────────────────────────────────────────────────────────────

/** One script segment + its precise timing inside the final voiceover audio.
 *  Produced by /api/voiceover; consumed here so image N visualizes the EXACT
 *  text chunk N the narrator speaks (true script-to-image match). */
interface ImageChunk {
  text: string
  startMs?: number
  endMs?: number
}

interface ImageSlot {
  index: number
  status: 'pending' | 'done' | 'error'
  /** Literal script text this image is anchored to — for "exact match" proof. */
  chunkText?: string
  error?: string
  /** INTERNAL (never serialized): set by finalizeFlowImages when this slot's
   *  photo was copied from a neighbor slot (fill-don't-compact). The GET /
   *  flow-finish mappers emit {index, status, chunkText, error} only. */
  reusedFrom?: number
}

interface ImageJob {
  id: string
  /** Owning account — the user's own Groq key is billed for their prompts. */
  ownerUserId?: string
  /** Lifecycle: styling → prompting → awaiting → done/error.
   *  'awaiting' = prompts/keywords ready, waiting for images — either from
   *  the user's Google Flow session (mode 'flow') or from the server-side
   *  Google-search fetch engine (mode 'search'). */
  status: 'styling' | 'prompting' | 'awaiting' | 'done' | 'error'
  /** 'flow' = AI-generated in Google Flow (handoff / bridge).
   *  'search' = real photos fetched from Google search by keyword. */
  mode: 'flow' | 'search'
  /** Search mode: every image is normalized to EXACTLY this size
   *  (1920×1080 or 3840×2160, 16:9) before it lands in a slot. */
  targetWidth?: number
  targetHeight?: number
  total: number
  completed: number
  waiting: number
  failed: number
  slots: ImageSlot[]
  /** Search mode: the ENTITY each slot's image must depict (RULE 1 — the
   *  relevance-validation anchor used by the fetch engine + the timeline
   *  validator). Index-aligned with prompts. */
  slotEntities?: string[]
  /** RULE 1 — the ranked entity analysis this job's queries came from
   *  (persisted onto the run row so restarts keep the same anchoring). */
  entityPlan?: { source: 'llm' | 'local'; entities: ScriptEntity[] }
  /** PRIMARY_SUBJECT_PROFILE (production rule #4): the video's persistent main
   *  subject — the image engine prioritizes its visuals throughout the whole
   *  project, and the SEO/thumbnail pack anchors to it. */
  primarySubject?: string
  /** Search mode: short search KEYWORDS (the Google-search fetch engine
   *  queries these against the web). PRIMARY queries — one per chunk. */
  prompts: string[]
  /** Search mode: ALTERNATE (semantic-metaphor) queries — one per chunk.
   *  Used automatically when the primary query finds nothing usable, and as
   *  the AI-fallback generation prompt. Abstract/emotional chunks get a
   *  concrete visual METAPHOR here (grief → “person alone by a rain window”)
   *  instead of the literal abstract word (which drags in unrelated stock
   *  photos like fitness imagery — the root cause of off-topic images). */
  altPrompts?: string[]
  /** Search mode: CHARACTER NAMES detected in the script (owner request —
   *  "script ma jo jo character aye ga character names k hissab sy images
   *  ley ga hur hall ma"). Chunks that mention one of these get the character
   *  query FIRST in the fetch ladder. Also powers the YouTube B-roll search. */
  characters?: string[]
  /** CHARACTER LOCK (owner request): the user-supplied character description
   *  from the Flow Studio box. Non-empty = BINDING: flow mode injects it into
   *  EVERY image prompt (same character, same appearance — the batch prompt
   *  rules + the fallback prompts both enforce it); search mode anchors every
   *  photo query to it. Empty = normal behavior. */
  characterPrompt?: string
  /** Visual style preamble prepended to every prompt — keeps the whole batch
   *  looking like one movie instead of unrelated frames. (Flow mode only.) */
  styleDna?: string
  /** Source-of-truth script segments. Image N is anchored to chunks[N].text. */
  chunks: ImageChunk[]
  /** Prompt-gen progress (for the UI "Writing prompts (batch X/Y)" label). */
  promptBatchesTotal?: number
  promptBatchesDone?: number
  /** Search mode: how many times the fetch engine has been (re)started for
   *  this job. Each restart ROTATES the per-occurrence query-variant salt +
   * deep-page offset (restartCount × 7), so a retry draws from FRESH
   * sub-topic pools + deeper engine pages instead of re-hitting the exact
   * queries that already failed (the 54→60→61 diminishing-returns pattern
   * of the 2026-12 Ronaldo run). Persisted for the process lifetime —
   * manual retries + watchdog re-kicks both bump it. */
  restartCount?: number
  createdAt: number
  doneAt?: number
  error?: string
  currentLabel?: string
}

// Shared job store. Cached on globalThis so Next dev HMR module re-evaluation
// (new module instances after edits) keeps ONE live Map instead of forking
// state across route modules. In production there is a single instance anyway.
const gJobs = globalThis as unknown as { __imageJobs?: Map<string, ImageJob> }
const jobs: Map<string, ImageJob> = (gJobs.__imageJobs ??= new Map<string, ImageJob>())
// 12 hours — Flow-mode jobs wait for the USER to generate images in Google
// Flow (a manual round-trip that can easily take 30-60+ min for 57 images)
// and then upload them. 12h gives the handoff ample time while still
// reclaiming memory for abandoned jobs.
const JOB_TTL_MS = 12 * 60 * 60 * 1000 // 12 hours

function cleanupExpiredJobs(): void {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) jobs.delete(id)
  }
}

// ─── Image storage ──────────────────────────────────────────────────────────

const IMAGE_DIR_ROOT = process.env.AUTOTUBE_IMAGE_DIR || '/tmp/autotube-images'

function getImagePath(jobId: string, index: number): string {
  return path.join(IMAGE_DIR_ROOT, jobId, `${index}.jpg`)
}

// ─── Scale + prompt-batch constants ───────────────────────────────────────────────

/** Max images per video (long-form support — 25-40 min videos). */
const MAX_IMAGES = 1000

/** Prompt generation: 20 chunks per LLM call (well within the SDK output cap
 *  of ~4-8K tokens; 20 × ~100 tokens = ~2K tokens per batch). */
const PROMPT_BATCH_SIZE = 20

/** Parallel prompt-gen batches. 5 concurrent × ~3-5s/batch = ~25-30s for 200 prompts. */
const PROMPT_BATCH_PARALLEL = 5

// ─── Style DNA generation (one LLM call, ~3s) ────────────────────────────────
//
// The Style DNA is a single ~80-120 word preamble derived from the script that
// is PREPENDED to every image prompt in the batch. This guarantees visual
// consistency across all images — same palette, lighting, camera style — so
// the final video looks like one movie instead of unrelated stock photos.

const STYLE_DNA_SYSTEM = `You are a cinematographer designing the visual bible for a YouTube video. Derive ONE concise Style DNA preamble (2-3 sentences, ~80-120 words) that will be PREPENDED to every image prompt in this video to ensure visual consistency across all frames.

Include:
1. Visual medium (e.g. "cinematic photorealistic")
2. Aspect ratio (always "16:9" for YouTube)
3. Color palette (2-3 specific colors, e.g. "warm golden-hour palette with amber and teal tones")
4. Lighting style (e.g. "soft directional lighting, gentle bokeh background")
5. Camera style (e.g. "eye-level medium shots with occasional low-angle hero shots")
6. Mood (e.g. "intimate, contemplative")
7. A no-text/watermark clause

Output ONLY the Style DNA paragraph itself — no preamble, no markdown, no labels. Example output:
"cinematic photorealistic 16:9, warm golden-hour palette with amber and teal tones, soft directional lighting with gentle bokeh background, eye-level medium shots with occasional low-angle hero shots, intimate contemplative mood, no text overlay, no watermark"`

const DEFAULT_STYLE_DNA =
  'cinematic photorealistic 16:9, warm golden-hour palette with amber and teal tones, soft directional lighting with gentle bokeh background, eye-level medium shots, intimate contemplative mood, no text overlay, no watermark'

async function generateStyleDna(
  script: string,
  visualDirection: string | undefined,
  ownerUserId?: string
): Promise<string> {
  // Use up to 8KB of the script — enough to capture the subject + tone without
  // blowing the input token budget.
  const scriptSlice = script.slice(0, 8000)
  // Flow Prompt Studio integration: when the caller (autopilot or any client)
  // passes a visual direction (style / lighting / composition selected from
  // the Flow Studio catalogs), it becomes a HARD constraint the Style DNA
  // must honor — the LLM may enrich it with palette/camera/mood derived from
  // the script, but never contradict or drop the user's chosen direction.
  const directionBlock =
    visualDirection && visualDirection.trim()
      ? `\n\nUSER'S VISUAL DIRECTION (MUST be honored verbatim — weave every element into the Style DNA): ${visualDirection.trim()}\nYou may ADD palette, camera and mood details derived from the script, but you must NEVER contradict, drop, or dilute the user's visual direction.`
      : ''
  const result = await callLLMWrapper(
    {
      systemPrompt: STYLE_DNA_SYSTEM + directionBlock,
      userContent: `SCRIPT:\n${scriptSlice}\n\nDerive the Style DNA for this video:`
    },
    {
      tag: 'style-dna',
      userId: ownerUserId,
      zaiMaxAttempts: 3,
      cloudflareMaxAttempts: 3,
      groqMaxAttempts: 2,
      maxTokens: 600,
      temperature: 0.6
      // No onWait here — Style DNA failure falls back to DEFAULT_STYLE_DNA
      // (fail-soft), and the wrapper's retry-queue (8min worst-case) is
      // absorbed by the image job's existing polling UI.
    }
  )
  if (result.fellBackToCloudflare) {
    console.log(
      `[images] Style DNA used Cloudflare fallback (zaiAttempts=${result.zaiAttempts}, cfAttempts=${result.cloudflareAttempts}).`
    )
  } else if (result.fellBackToBundled) {
    console.log(
      `[images] Style DNA used the bundled provider — Groq tier failed (groqAttempts=${result.groqAttempts}, zaiAttempts=${result.zaiAttempts}).`
    )
  }
  if (result.usedRetryQueue) {
    console.log(
      `[images] Style DNA succeeded after retry-queue (rounds=${result.retryQueueRounds}, provider=${result.provider}).`
    )
  }
  if (!result.text.trim()) {
    return visualDirection?.trim()
      ? `${DEFAULT_STYLE_DNA}, ${visualDirection.trim()}`
      : DEFAULT_STYLE_DNA
  }
  return result.text.trim().slice(0, 1000) // Cap at 1000 chars to keep prompt sizes manageable.
}

// ─── Batched prompt generation ───────────────────────────────────────────────
//
// Replaces the old single-LLM-call-for-N-prompts approach. For N=200 prompts:
//   OLD: 1 call × 200 prompts = ~60-120s, fragile, output-token-capped
//   NEW: 10 batches × 20 prompts, 5 parallel = ~25-30s, resilient
//
// Each batch's system prompt includes the Style DNA + the chunk texts for THAT
// batch only. Failed batches fall back to style-DNA-anchored generic prompts
// (still script-anchored via the chunk text) so the batch can always proceed.

const BATCH_PROMPT_SYSTEM = `You are a cinematic storyboard artist. I will give you a Style DNA preamble and N sequential script chunks. For EACH chunk, write ONE image-generation prompt that DIRECTLY visualizes the LITERAL content of that specific chunk.

CRITICAL RULES (in priority order — rule L overrides all others):
L. CHARACTER LOCK (when a CHARACTER LOCK block is provided): the described character is THE subject of EVERY prompt — no exceptions. The SAME character with the EXACT appearance described (same face, hair, outfit, colors, accessories — identical in every prompt). The chunk's literal content becomes that character's ACTION or SETTING (chunk "the workshop at night" → "<the locked character> working in the workshop at night"). NEVER omit the character, NEVER substitute a different person, NEVER alter the described appearance. Repeat the character's key visual identifiers (as given in the lock description) inside every prompt so the image model renders the same character every time. Script-named people may appear as secondary figures only when the chunk explicitly needs them.
0. CHARACTERS RULE (owner requirement — applies when NO character lock is given): when a CHARACTERS list is provided, these are the people/figures the script is about. EVERY prompt must feature one of those characters as its subject. If the chunk names a character, that character leads the prompt (e.g. "Albert Einstein writing on a chalkboard..."). If the chunk names none, use the character the narration is currently about (the nearest named character before it) — still showing a character, never a generic empty scene or object.
1. LITERAL ANCHORING IS #1 — Each prompt MUST START with the SPECIFIC, CONCRETE subject of the chunk. If the chunk says "do five pushups", the prompt MUST contain "a person doing pushups on the floor". If the chunk says "she opened the door", the prompt MUST contain "a woman opening a door". Do NOT paraphrase, abstract, or replace the literal subject with a metaphor.
2. SUBJECT FIRST, STYLE SECOND — The concrete subject of the chunk MUST appear at the START of the prompt (within the first 40 chars). Style DNA wrapping (palette, lighting, camera) comes AFTER. This prevents the Style DNA from diluting the actual subject when sent to the image model.
3. STYLE CONSISTENCY — The Style DNA I provide is the visual bible. Wrap your literal subject with the Style DNA's palette, lighting, camera style — do NOT contradict it. But the Style DNA should NOT replace or overshadow the literal subject.
4. NO GENERIC IMAGERY — Avoid vague thematic words like "motivation", "success", "growth", "discipline", "journey", "challenge". ALWAYS anchor to the LITERAL concrete nouns + verbs of the chunk. If the chunk mentions "the man climbed the stairs", write "a man climbing a flight of wooden stairs" — NOT "an image representing progress".
5. DISTINCT BUT CONSISTENT — Each prompt must be visually distinct in SUBJECT/SETTING (different scenes, different actions, different objects) but stylistically CONSISTENT (same palette/lighting/camera from the Style DNA).
6. NO TEXT IN IMAGE — End every prompt with "no text overlay, no watermark".

OUTPUT FORMAT:
- Plain text only.
- One prompt per line.
- NO numbering, NO preamble, NO markdown, NO "Here are the prompts:".
- Output EXACTLY N lines (one per chunk, in input order).

EXAMPLE (Style DNA: "cinematic photorealistic 16:9, warm golden-hour palette, soft directional lighting, eye-level medium shots"; CHARACTERS: Albert Einstein):
Albert Einstein writing equations on a chalkboard in a lecture hall, cinematic photorealistic 16:9, warm golden-hour palette, soft directional lighting, eye-level medium shots, no text overlay, no watermark
Albert Einstein riding a bicycle on a tree-lined street, cinematic photorealistic 16:9, warm golden-hour palette, soft directional lighting, eye-level medium shots, no text overlay, no watermark`

// ─── Prompt composition helpers (fail-soft fallback + dedup re-anchor) ───────
//
// Live-observed 2026-09-09 (owner's "yeh sub kia ha" paste): the fail-soft
// and re-anchor paths GLUED everything they had — a 440-char stick-figure
// character template + a mid-sentence raw narration chunk + the cinematic
// photorealistic Style DNA + a duplicated "no text overlay" tail — handing
// the image model two OPPOSITE styles (flat 2D stickmen vs volumetric-ray
// photorealism) in one prompt. These helpers keep every composed prompt
// coherent: word-boundary trimming, a lock-aware style tail (a LONG lock is
// a style template in its own right and never takes the photographic DNA),
// and a deduped no-text tail.

/** Trim to a sentence or word boundary — never hand the image model a
 *  cut-off word (or a dangling "…limbs, no —"). */
function wordSlice(s: string, max: number): string {
  const t = (s ?? '').trim().replace(/\s+/g, ' ')
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  // Prefer ending on a completed sentence when one fits comfortably.
  const dot = cut.lastIndexOf('. ')
  if (dot > max * 0.4) return cut.slice(0, dot + 1).trim()
  // Otherwise a word boundary, minus a dangling stopword tail.
  const at = cut.lastIndexOf(' ')
  return (at > max * 0.4 ? cut.slice(0, at) : cut)
    .replace(/[\s,;:]+(no|and|or|the|a|an|with|of|to|in)$/i, '')
    .replace(/[,;:.\s]+$/, '')
    .trim()
}

/** True when the character lock is really a full STYLE template ("minimalist
 *  2D stick-figure cartoon, flat vector, no gradients…"), not a pure
 *  character description. Gluing the photographic Style DNA onto such a lock
 *  gives the image model two contradictory styles at once. */
function lockIsStyleTemplate(lock: string): boolean {
  if (lock.length > 120) return true
  return /cartoon|vector|flat |flat,|illustrat|sketch|stick ?figure|comic|anime|watercolor|pixel art|3d render|line art|drawing style/i.test(
    lock
  )
}

/** The style tail for a composed prompt: the Style DNA only when it cannot
 *  fight the character lock; the no-text clause always, never duplicated. */
function styleTailForLock(styleDna: string, characterPrompt?: string): string {
  const lock = (characterPrompt ?? '').trim()
  const style = (styleDna ?? '').trim()
  const base = lock && lockIsStyleTemplate(lock) ? '' : style
  if (!base) return 'no text overlay, no watermark'
  return /no text overlay/i.test(base) ? base : `${base}, no text overlay, no watermark`
}

/** A coherent fallback prompt: trimmed lock + word-boundary chunk + a style
 *  tail that cannot contradict the lock. (Replaces the old raw
 *  `slice(0,200) + slice(0,100) + DNA + tail` gluing.) Exported for testing. */
export function fallbackPromptFor(
  chunkText: string,
  styleDna: string,
  characterPrompt?: string
): string {
  const lock = (characterPrompt ?? '').trim()
  const scene = wordSlice(chunkText, 110)
  if (lock) {
    return `${wordSlice(lock, 160)} — ${scene}, ${styleTailForLock(styleDna, lock)}`
  }
  const style = (styleDna ?? '').trim()
  const tail = style
    ? styleTailForLock(style, '')
    : 'cinematic photorealistic, no text overlay, no watermark'
  return `${scene}, ${tail}`
}

async function generateOneBatch(
  batchChunks: ImageChunk[],
  styleDna: string,
  ownerUserId?: string,
  characters?: string[],
  characterPrompt?: string
): Promise<string[]> {
  const chunkList = batchChunks
    .map((c, i) => `[Chunk ${i + 1}] ${c.text}`)
    .join('\n')
  // CHARACTER LOCK block (binding, owner request — rule L in the system
  // prompt). When present it REPLACES the auto-characters mandate: the
  // locked character leads every prompt; script-named people become
  // secondary figures at most.
  const lockBlock =
    characterPrompt && characterPrompt.trim().length > 0
      ? `\n\nCHARACTER LOCK (BINDING — the SAME character in EVERY prompt, appearance never changes): "${characterPrompt.trim()}"\nEvery prompt MUST start with and feature this exact character (same face, hair, outfit, colors, accessories as described), performing the chunk's literal action or in the chunk's setting.\n`
      : ''
  const charBlock =
    lockBlock ||
    (characters && characters.length > 0
      ? `\n\nCHARACTERS (the people this script is about — every prompt features one of them, owner rule): ${characters.join(', ')}\nIf a chunk names none, use the character the narration is currently about. `
      : '')
  const userContent = `STYLE DNA:\n${styleDna}${lockBlock}${charBlock}\n\nCHUNKS (write ONE prompt per chunk, EXACTLY ${batchChunks.length} prompts):\n${chunkList}\n\nOutput ${batchChunks.length} prompts, one per line, in input order:`

  // 20 chunks × ~80 chars/prompt ≈ 1600 chars output. Cap at 2500 tokens to
  // be safe (Llama 3.3 70B has 24k context, so we have plenty of headroom).
  const result = await callLLMWrapper(
    {
      systemPrompt: BATCH_PROMPT_SYSTEM,
      userContent
    },
    {
      tag: `image-prompts-batch-${batchChunks.length}`,
      userId: ownerUserId,
      zaiMaxAttempts: 3,
      cloudflareMaxAttempts: 3,
      groqMaxAttempts: 2,
      maxTokens: 2500,
      temperature: 0.7
      // No onWait — batches already fail-soft to chunk-text-anchored generic
      // prompts after the retry-queue is exhausted.
    }
  )
  if (result.fellBackToCloudflare) {
    console.log(
      `[images] Batch prompts used Cloudflare fallback (zaiAttempts=${result.zaiAttempts}, cfAttempts=${result.cloudflareAttempts}).`
    )
  } else if (result.fellBackToBundled) {
    console.log(
      `[images] Batch prompts used the bundled provider — Groq tier failed (groqAttempts=${result.groqAttempts}, zaiAttempts=${result.zaiAttempts}).`
    )
  }
  if (result.usedRetryQueue) {
    console.log(
      `[images] Batch prompts succeeded after retry-queue (rounds=${result.retryQueueRounds}, provider=${result.provider}).`
    )
  }
  const text = result.text
  const lines = text
    .split('\n')
    .map((l) => l.replace(/^\[\d+\]\s*|^\d+[\.)]\s*/, '').trim())
    .filter((l) => l.length > 15)

  // Pad missing prompts with chunk-text-anchored fallback (subject FIRST,
  // then style DNA wrapping — so the literal chunk subject dominates the
  // prompt even in the fallback path). CHARACTER LOCK: the fallback keeps
  // the locked character too (character FIRST — rule L survives fail-soft).
  while (lines.length < batchChunks.length) {
    const missingChunk = batchChunks[lines.length]
    lines.push(fallbackPromptFor(missingChunk.text, styleDna, characterPrompt))
  }
  return lines.slice(0, batchChunks.length)
}

async function generatePromptBatches(
  chunks: ImageChunk[],
  styleDna: string,
  ownerUserId?: string,
  onProgress?: (done: number, total: number) => void,
  characters?: string[],
  characterPrompt?: string
): Promise<string[]> {
  const batches: ImageChunk[][] = []
  for (let i = 0; i < chunks.length; i += PROMPT_BATCH_SIZE) {
    batches.push(chunks.slice(i, i + PROMPT_BATCH_SIZE))
  }

  const results: string[][] = new Array(batches.length)
  let nextBatch = 0
  let completed = 0

  async function worker(): Promise<void> {
    while (nextBatch < batches.length) {
      const b = nextBatch++
      try {
        results[b] = await generateOneBatch(batches[b], styleDna, ownerUserId, characters, characterPrompt)
      } catch (err) {
        // Fall back to chunk-text-anchored generic prompts (subject FIRST,
        // then style DNA wrapping) so the batch can still proceed with
        // literal-anchored prompts even if the LLM call failed. The character
        // lock stays honored on this path (character FIRST).
        console.error(
          `[images] Prompt batch ${b + 1}/${batches.length} failed:`,
          err instanceof Error ? err.message : String(err)
        )
        results[b] = batches[b].map((c) => fallbackPromptFor(c.text, styleDna, characterPrompt))
      }
      completed++
      onProgress?.(completed, batches.length)
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(PROMPT_BATCH_PARALLEL, batches.length) }, () => worker())
  )

  return results.flat()
}

// ─── Prompt dedup (owner rule: NO repeated prompts → no repeated images) ─────
//
// "koi image ya prompt repeat nahi honi chahiye" (2026-09-08). LLM batches
// only see their own 20 chunks and the fail-soft fallbacks share one
// template, so near-duplicate SCENES slip through — two visual windows about
// the same topic become two nearly identical prompts → Flow renders the same
// image twice → the owner sees "just repetitive images". This pass compares
// every prompt's SCENE (the character-lock prefix and the style-DNA tail are
// stripped first — the character repeating is BY DESIGN, the scene is not)
// and re-anchors any too-similar prompt to its OWN chunk's literal text plus
// the chunk's distinctive keywords, so every slot tells a different visual
// moment.

/** Boilerplate stripped before comparing (appears in every prompt). */
const PROMPT_BOILERPLATE = [
  'no text overlay',
  'no watermark',
  'photorealistic',
  'cinematic',
  '16:9',
  'medium shot',
  'eye-level',
  'soft directional lighting',
  'warm golden-hour palette'
]

function promptSceneTokens(
  prompt: string,
  characterPrompt?: string,
  styleDna?: string
): Set<string> {
  let s = prompt.toLowerCase()
  // Strip the character-lock prefix (it repeats by design). The lock may be
  // glued in full OR as its trimmed word-slice (fallbackPromptFor / the
  // re-anchor below) — strip whichever prefix is actually present.
  const lock = characterPrompt?.trim().toLowerCase()
  if (lock && lock.length > 8) {
    const head = lock.slice(0, Math.min(80, lock.length))
    if (s.startsWith(head)) {
      const cut = wordSlice(lock, 160)
      s = s.startsWith(cut) ? s.slice(cut.length) : s.slice(lock.length)
    }
  }
  // Strip the FULL Style DNA (it rides in every prompt and would swamp the
  // scene tokens — distinct scenes scored 0.64 "similar" purely from style).
  const style = styleDna?.trim().toLowerCase()
  if (style && style.length > 10) s = s.replaceAll(style, ' ')
  for (const b of PROMPT_BOILERPLATE) s = s.replaceAll(b, ' ')
  return new Set(
    s
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3)
  )
}

/** Jaccard similarity of two token sets (0..1). */
function tokenSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const t of a) if (b.has(t)) inter++
  return inter / (a.size + b.size - inter)
}

/** The chunk's distinctive keywords — tokens NOT shared with the twin prompt. */
function distinctiveKeywords(chunkText: string, twinTokens: Set<string>): string {
  const toks = chunkText
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3 && !twinTokens.has(w))
  const uniq = [...new Set(toks)]
  return uniq.slice(0, 6).join(' ')
}

function dedupPrompts(
  prompts: string[],
  chunkTexts: string[],
  characterPrompt?: string,
  styleDna?: string
): { prompts: string[]; rewrites: number } {
  if (prompts.length < 2) return { prompts, rewrites: 0 }
  const lock = characterPrompt?.trim() ?? ''
  const style = (styleDna ?? '').trim()
  const sceneTokens = prompts.map((p) => promptSceneTokens(p, characterPrompt, styleDna))
  const seenTokenSets: Set<string>[] = []
  let rewrites = 0

  const out = prompts.map((prompt, i) => {
    const tokens = sceneTokens[i]
    // Find the most-similar earlier prompt (twin).
    let twinIdx = -1
    let twinSim = 0
    for (let j = 0; j < i; j++) {
      const sim = tokenSimilarity(tokens, seenTokenSets[j])
      if (sim > twinSim) {
        twinSim = sim
        twinIdx = j
      }
    }
    seenTokenSets.push(tokens)

    // SIMILARITY GATE: > 0.60 shared scene tokens = near-duplicate (tuned
    // from 0.72 after the fallback-template pair "speech about discipline" vs
    // "speech about success" scored 0.714 — exactly the owner's repetitive-
    // images complaint). Rewrites are SAFE: the chunk's OWN literal text is
    // the truest anchor for that slot (the fail-soft fallbacks use the same
    // template), so a slightly aggressive gate trades nothing away.
    if (twinSim > 0.6 && twinIdx >= 0) {
      const chunk = (chunkTexts[i] ?? '').trim().replace(/\s+/g, ' ')
      if (chunk.length < 12) return prompt // nothing to anchor to
      const distinct = distinctiveKeywords(chunk, seenTokenSets[twinIdx])
      const anchor = wordSlice(chunk, 150)
      rewrites++
      // COHERENT RE-ANCHOR (2026-09-09): the old version glued the FULL lock
      // + the raw mid-sentence chunk + the Style DNA + a duplicated no-text
      // tail — a 440-char prompt carrying two opposite styles (flat 2D
      // stickmen + cinematic photorealism). Same parts, composed sanely now:
      // trimmed lock, word-boundary anchor, lock-aware style tail.
      const tail = styleTailForLock(style, lock)
      return (
        (lock ? `${wordSlice(lock, 160)} — ` : '') +
        `${anchor}${distinct ? ` — distinct visual moment: ${distinct}` : ''}, ${tail}`
      )
    }
    return prompt
  })
  return { prompts: out, rewrites }
}

// ─── Search-mode keyword generation (Google Images source) ───────────────────
//
// 'search' mode does NOT write image-generation prompts. It writes ONE short
// search KEYWORD pair per chunk (primary + alternate) — 100% LOCALLY via
// src/lib/keywords-local.ts: stopword-stripping + salience ranking + an
// abstract→visual-metaphor table (grief → "person alone rain window dim room"
// …). ZERO LLM / Z.ai calls — instant, deterministic, immune to the AI quota
// that used to freeze this stage on "Waiting for AI capacity". The fetch
// engine (src/lib/autopilot/search-auto.ts + src/lib/google-image-fetch.ts)
// then downloads real photos for those keywords — also with ZERO Z.ai.

// ─── Local copy of voiceover's chunker (independent to avoid circular imports) ─

function splitTextIntoChunksLocal(text: string, maxLength: number): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return [normalized]
  const sentences =
    normalized.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [normalized]
  const chunks: string[] = []
  let current = ''
  for (const sentence of sentences) {
    if ((current + sentence).length <= maxLength) {
      current += sentence
      continue
    }
    if (current.trim()) chunks.push(current.trim())
    current = ''
    if (sentence.length <= maxLength) {
      current = sentence
    } else {
      const words = sentence.split(' ')
      let piece = ''
      for (const word of words) {
        if ((piece + ' ' + word).trim().length > maxLength) {
          if (piece.trim()) chunks.push(piece.trim())
          piece = word
        } else {
          piece = piece ? `${piece} ${word}` : word
        }
      }
      if (piece.trim()) chunks.push(piece.trim())
    }
  }
  if (current.trim()) chunks.push(current.trim())
  return chunks.filter((c) => c.length > 0)
}

// ─── POST: start a Flow-mode image job (prompts → Google Flow handoff) ─────────
// (The visual-window regrouping itself now lives in regroupChunksIntoWindows
// above — word-proportional, merge AND split, RULE 2-aligned with the video
// route's mergeChunkTimings.)
/** RULE 2 (exact 5-second image timing): the number of image slots the
 *  pipeline must produce is EXACTLY CEILING(voiceoverSeconds / 5) — every
 *  image may then stay on screen at most 5 seconds. This replaces the old
 *  ~7s-window heuristic (which left images parked 10-40s whenever the
 *  assembly's residual landed on one segment). Minimum 1 slot; hard cap
 *  MAX_IMAGES. */
export function requiredImageSlots(durationSec: number | null, chunks: ImageChunk[]): number {
  let duration = durationSec
  if (duration == null || !Number.isFinite(duration) || duration <= 0) {
    // No duration passed — estimate from text (~15 chars/sec of narration).
    const totalChars = chunks.reduce((a, c) => a + (c.text?.length ?? 0), 0)
    duration = totalChars / 15
  }
  return Math.min(MAX_IMAGES, Math.max(1, Math.ceil(duration / 5)))
}

/** REGROUP the TTS chunks into EXACTLY `groups` visual windows — merging
 *  when there are more chunks than groups AND SPLITTING when there are
 *  fewer (RULE 2: slot count is fixed by CEILING(duration/5), so a slow-
 *  speech script with fewer, longer chunks must still yield the full slot
 *  count).
 *
 *  Word-proportional boundaries: window g covers word tokens
 *  [floor(g·W/G), floor((g+1)·W/G)) of the concatenated narration. The video
 *  route's mergeChunkTimings implements the IDENTICAL math on the same
 *  chunks, so window N here == window N the video route assigns to image N —
 *  the "image N visualizes exactly its narration window" contract holds in
 *  BOTH directions (merge and split). */
function regroupChunksIntoWindows(chunks: ImageChunk[], groups: number): ImageChunk[] {
  if (groups <= 0) return []
  const n = chunks.length
  if (n === 0) return []
  if (n === groups) return chunks
  // Token stream (whitespace words of each chunk's text, in order).
  const tokenStreams: string[][] = chunks.map((c) => (c.text ?? '').split(/\s+/).filter(Boolean))
  const totalTokens = tokenStreams.reduce((a, t) => a + t.length, 0)
  if (totalTokens === 0) {
    // Degenerate (no text) — fall back to repeating the chunks round-robin.
    return Array.from({ length: groups }, (_, g) => ({ text: chunks[g % n].text ?? '' }))
  }
  const out: ImageChunk[] = []
  let chunkIdx = 0
  let tokenIdx = 0
  for (let g = 0; g < groups; g++) {
    const from = Math.floor((g * totalTokens) / groups)
    const to = Math.floor(((g + 1) * totalTokens) / groups)
    const need = Math.max(1, to - from)
    const parts: string[] = []
    let taken = 0
    while (taken < need && chunkIdx < n) {
      const stream = tokenStreams[chunkIdx]
      const remainingInChunk = stream.length - tokenIdx
      const takeFromChunk = Math.min(remainingInChunk, need - taken)
      if (takeFromChunk > 0) {
        parts.push(...stream.slice(tokenIdx, tokenIdx + takeFromChunk))
        tokenIdx += takeFromChunk
        taken += takeFromChunk
      }
      if (tokenIdx >= stream.length) {
        chunkIdx++
        tokenIdx = 0
      }
    }
    // Degenerate tail (fewer tokens than groups): reuse the nearest window's
    // text so every slot still carries its narration anchor.
    const fallback = out.length > 0 ? out[out.length - 1].text : (chunks[0]?.text ?? '')
    out.push({ text: parts.join(' ') || fallback })
  }
  return out
}

export async function POST(req: NextRequest) {
  // Per-account: internal orchestrator header or signed-in session.
  const ownerUserId = await resolveCallerUserId(req)
  if (!ownerUserId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredJobs()
  let body: {
    text?: string
    durationSeconds?: number
    prompts?: string[]
    chunks?: ImageChunk[] // PREFERRED path (exact script-image match)
    /** Flow Prompt Studio visual direction (style / lighting / composition)
     *  steering the Style DNA + every image prompt of the batch. */
    visualDirection?: string
    /** CHARACTER LOCK (owner request, Flow Studio box): non-empty = the
     *  user's character description becomes BINDING — every image prompt
     *  (flow) / search query (search) features this same character. */
    characterPrompt?: string
    /** 'search' = real Google photos by keyword (no Style DNA, no image
     *  prompts — keywords instead); 'flow' (default) = Google Flow AI images. */
    mode?: 'flow' | 'search'
    /** Search mode: target resolution for exact-size normalization. */
    targetResolution?: '1080p' | '4k'
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  // ── Branch A: caller pre-supplied prompts (rare — e.g. downstream replay) ──
  if (Array.isArray(body.prompts) && body.prompts.length > 0) {
    const prompts = body.prompts.slice(0, MAX_IMAGES)
    const jobId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const job: ImageJob = {
      id: jobId,
      ownerUserId,
      mode: body.mode === 'search' ? 'search' : 'flow',
      targetWidth: body.mode === 'search' ? (body.targetResolution === '4k' ? 3840 : 1920) : undefined,
      targetHeight: body.mode === 'search' ? (body.targetResolution === '4k' ? 2160 : 1080) : undefined,
      status: 'awaiting',
      total: prompts.length,
      completed: 0,
      waiting: 0,
      failed: 0,
      slots: prompts.map((_, i) => ({ index: i, status: 'pending' as const })),
      prompts,
      // Preserve the character lock for the UI / downstream consumers even
      // on the pre-supplied-prompts path (prompts already carry it).
      characterPrompt:
        typeof body.characterPrompt === 'string' ? body.characterPrompt.trim().slice(0, 600) : undefined,
      chunks: [],
      createdAt: Date.now(),
      currentLabel: 'Prompts ready — waiting for Google Flow images'
    }
    jobs.set(jobId, job)
    return NextResponse.json({ jobId, total: prompts.length, prompts })
  }

  // ── Branch C (PREFERRED, NEW): caller passes chunks[] from voiceover ──
  // Image N will visualize the EXACT text window N — true script-to-image
  // match. No LLM-based segmentation needed; the windows ARE the segmentation
  // (merged from the voiceover's TTS chunks — see
  // mergeChunksIntoVisualWindows for the alignment contract).
  if (Array.isArray(body.chunks) && body.chunks.length > 0 && body.chunks[0]?.text) {
    const rawChunks = body.chunks.slice(0, MAX_IMAGES)
    const visualDirection =
      typeof body.visualDirection === 'string' ? body.visualDirection.slice(0, 500) : undefined
    const mode: 'flow' | 'search' = body.mode === 'search' ? 'search' : 'flow'
    // Search mode: EXACT target size for every fetched photo — the standard
    // HD 1920×1080 (most common) or 4K Ultra HD 3840×2160, always 16:9.
    const targetWidth = mode === 'search' ? (body.targetResolution === '4k' ? 3840 : 1920) : undefined
    const targetHeight = mode === 'search' ? (body.targetResolution === '4k' ? 2160 : 1080) : undefined
    // RULE 2 (exact 5-second image timing): the slot count is
    // CEILING(duration/5) — NEVER the chunk count and never a ~7s window
    // estimate. regroupChunksIntoWindows then merges/splits the TTS chunks
    // into EXACTLY that many windows (word-proportional, the same math the
    // video route runs), so slot i ↔ window i stays locked at any speech
    // rate.
    const windowCount = requiredImageSlots(
      typeof body.durationSeconds === 'number' ? body.durationSeconds : null,
      rawChunks
    )
    const chunks = regroupChunksIntoWindows(rawChunks, windowCount)
    const targetCount = Math.min(MAX_IMAGES, chunks.length)
    const jobId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const job: ImageJob = {
      id: jobId,
      ownerUserId,
      mode,
      targetWidth,
      targetHeight,
      status: 'styling', // flow: Style DNA first; search: straight to keywords
      total: targetCount,
      completed: 0,
      waiting: 0,
      failed: 0,
      slots: [],
      prompts: [],
      characterPrompt:
        typeof body.characterPrompt === 'string' && body.characterPrompt.trim()
          ? body.characterPrompt.trim().slice(0, 600)
          : undefined,
      chunks,
      createdAt: Date.now(),
      currentLabel:
        mode === 'search'
          ? 'Preparing Google search keywords'
          : 'Designing visual style for the video'
    }
    jobs.set(jobId, job)
    processJob(job, {
      chunks,
      visualDirection,
      characterPrompt: job.characterPrompt
    }).catch((err) => {
      job.status = 'error'
      job.error = err instanceof Error ? err.message : String(err)
      console.error(`[images] Job ${jobId} crashed:`, job.error)
    })
    console.log(
      `[images] Job ${jobId} started (chunk-based, mode=${mode}): ${targetCount} visual windows${
        rawChunks.length !== targetCount ? ` (merged from ${rawChunks.length} TTS chunks, ~7s each)` : ''
      }${mode === 'search' ? `, exact target ${targetWidth}×${targetHeight}` : ', prompt-gen runs in background'}${visualDirection && mode === 'flow' ? `, visualDirection="${visualDirection.slice(0, 80)}"` : ''}${job.characterPrompt ? `, CHARACTER LOCK ON ("${job.characterPrompt.slice(0, 80)}")` : ''}`
    )
    return NextResponse.json({ jobId, total: targetCount, mode, prompts: [], chunks })
  }

  // ── Branch B (LEGACY FALLBACK): caller passes text + durationSeconds ──
  // Used when voiceover was generated by an older route version that didn't
  // return chunks. Internally splits the text using the same 140-char chunking
  // as the voiceover route so the segmentation is consistent.
  if (!body.text || body.text.trim().length < 20) {
    return NextResponse.json(
      {
        error:
          'Either "chunks" array, "prompts" array, or "text" (min 20 chars) is required.'
      },
      { status: 400 }
    )
  }
  const legacyChunks = splitTextIntoChunksLocal(body.text, 80).map((text) => ({ text }))
  const targetCount = Math.min(MAX_IMAGES, legacyChunks.length)
  const mode: 'flow' | 'search' = body.mode === 'search' ? 'search' : 'flow'
  const jobId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const legacyCharacterPrompt =
    typeof body.characterPrompt === 'string' && body.characterPrompt.trim()
      ? body.characterPrompt.trim().slice(0, 600)
      : undefined
  const job: ImageJob = {
    id: jobId,
    ownerUserId,
    mode,
    targetWidth: mode === 'search' ? (body.targetResolution === '4k' ? 3840 : 1920) : undefined,
    targetHeight: mode === 'search' ? (body.targetResolution === '4k' ? 2160 : 1080) : undefined,
    status: 'styling',
    total: targetCount,
    completed: 0,
    waiting: 0,
    failed: 0,
    slots: [],
    prompts: [],
    characterPrompt: legacyCharacterPrompt,
    chunks: legacyChunks.slice(0, targetCount),
    createdAt: Date.now(),
    currentLabel: 'Designing visual style for the video'
  }
  jobs.set(jobId, job)
  processJob(job, {
    chunks: job.chunks,
    visualDirection:
      typeof body.visualDirection === 'string' ? body.visualDirection.slice(0, 500) : undefined,
    characterPrompt: legacyCharacterPrompt
  }).catch((err) => {
    job.status = 'error'
    job.error = err instanceof Error ? err.message : String(err)
    console.error(`[images] Job ${jobId} crashed:`, job.error)
  })
  console.log(
    `[images] Job ${jobId} started (legacy text-based): ${targetCount} chunks, prompt-gen runs in background${legacyCharacterPrompt ? ', CHARACTER LOCK ON' : ''}`
  )
  return NextResponse.json({ jobId, total: targetCount, prompts: [], chunks: job.chunks })
}

// ─── GET: poll job progress ─────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  // Per-account: poll state only for the owner (internal header or session).
  const ownerUserId = await resolveCallerUserId(req)
  if (!ownerUserId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredJobs()
  const jobId = req.nextUrl.searchParams.get('jobId')
  if (!jobId) {
    return NextResponse.json({ error: 'Missing jobId query param.' }, { status: 400 })
  }
  const job = jobs.get(jobId)
  if (!job) {
    return NextResponse.json(
      { error: 'Job not found (may have expired — TTL 12 hours).' },
      { status: 404 }
    )
  }

  return NextResponse.json({
    jobId: job.id,
    status: job.status,
    mode: job.mode,
    targetWidth: job.targetWidth ?? null,
    targetHeight: job.targetHeight ?? null,
    total: job.total,
    completed: job.completed,
    // AUDIT fix (B13): was hardcoded 0 — "awaiting X of N" progress was
    // unreadable while the engine was mid-flight. Pending slots = waiting.
    waiting: job.slots.filter((s) => s.status === 'pending').length,
    failed: job.failed,
    progress: job.total > 0 ? Math.round((job.completed / job.total) * 100) : 0,
    slots: job.slots.map((s) => ({
      index: s.index,
      status: s.status,
      error: s.error,
      chunkText: s.chunkText
    })),
    prompts: job.prompts,
    altPrompts: job.altPrompts ?? [],
    slotEntities: job.slotEntities ?? [],
    characters: job.characters ?? [],
    // CHARACTER LOCK — surfaced so the UI / autopilot mirror can prove the
    // lock is armed on this run.
    characterPrompt: job.characterPrompt ?? null,
    chunks: job.chunks,
    styleDna: job.styleDna ?? null,
    promptBatchesTotal: job.promptBatchesTotal ?? null,
    promptBatchesDone: job.promptBatchesDone ?? null,
    currentLabel: job.currentLabel ?? null,
    doneAt: job.doneAt,
    error: job.error
  })
}

// ─── Background job processor ────────────────────────────────────────────────

/** Compact the user's character-lock description into SEARCH terms (owner
 *  request): search engines reward short keyword-style queries, so we keep
 *  the first ~8 significant words of the description (dropping filler words
 *  like "a", "with", "always", dashes and commas). "a young explorer with
 *  short black hair, red windbreaker…" → "young explorer short black hair
 *  red windbreaker". Empty input → empty string (lock off).
 *  EXPORTED — the flow→search fallback (flow-auto.ts) re-anchors its fresh
 *  queries with the SAME compaction so the lock behaves identically.
 *
 *  OWNER-COMPLAINT FIX (2026-09, "kon c images otha k add kar din"): the box
 *  is also used for STYLE directives ("STYLE LOCK — apply to every image
 *  without exception: 2D flat cartoon, midnight blue…"). The old blind
 *  first-8-words take turned that into the garbage prefix "style lock apply
 *  to every image without" — poisoning EVERY query into random photos
 *  (flowers, statues, cars…). Two guards now: (1) instruction/meta words are
 *  filtered like filler, and (2) when the text contains a colon, the
 *  concrete descriptors AFTER the last meaningful colon win (that is where
 *  style/character content lives after an instruction prefix). */
export function characterSearchTerms(description: string): string {
  const FILLER = new Set([
    'a', 'an', 'the', 'with', 'and', 'of', 'in', 'on', 'wearing', 'wears',
    'always', 'same', 'who', 'that', 'very', 'his', 'her', 'their', 'has',
    'have', 'same-face', '—', '-', ',', '.', 'e.g', 'eg', 'is', 'are'
  ])
  // Instruction/meta vocabulary — never part of a visual search query.
  const META = new Set([
    'style', 'styles', 'lock', 'locked', 'apply', 'applied', 'every',
    'image', 'images', 'picture', 'pictures', 'photo', 'photos', 'without',
    'exception', 'exceptions', 'must', 'never', 'use', 'used', 'using',
    'character', 'characters', 'strictly', 'strict', 'mandatory',
    'required', 'require', 'rule', 'rules', 'prompt', 'prompts',
    'description', 'vibe', 'dna', 'all', 'each', 'please', 'make', 'makes',
    'generate', 'generated', 'follow', 'following', 'ensure', 'exactly',
    'consistently', 'consistent', 'describe', 'describes', 'described',
    'theme', 'aesthetic', 'keep', 'kept', 'turn', 'into', 'render', 'draw',
    'paint', 'wajib', 'zaroori', 'applyed'
  ])
  const extract = (text: string): string[] =>
    text
      .replace(/[,;.:—–-]+/g, ' ')
      .split(/\s+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length > 1 && !FILLER.has(w) && !META.has(w))

  // Instruction prefixes end at a colon — the concrete content follows. Try
  // each colon-tail from the LAST colon backwards and keep the first tail
  // that still yields a real term list; a plain character description has
  // no colon and passes straight through.
  const segments = description.split(':')
  if (segments.length > 1) {
    for (let i = segments.length - 1; i > 0; i--) {
      const terms = extract(segments.slice(i).join(':'))
      if (terms.length >= 3) return terms.slice(0, 8).join(' ')
    }
  }
  return extract(description).slice(0, 8).join(' ')
}

async function processJob(
  job: ImageJob,
  promptRequest?: { chunks: ImageChunk[]; visualDirection?: string; characterPrompt?: string }
): Promise<void> {
  fs.mkdirSync(path.join(IMAGE_DIR_ROOT, job.id), { recursive: true })

  // ═══ SEARCH MODE — real photos by keyword (ZERO Z.ai) ═════════════════
  // No Style DNA, no LLM keyword-writing: the keyword pairs are extracted
  // 100% LOCALLY (src/lib/keywords-local.ts — instant, no AI calls, no
  // rate-limit waits), then the run pauses in 'awaiting' and the fetch
  // engine (src/lib/autopilot/search-auto.ts + src/lib/google-image-fetch.ts)
  // fills every slot with a real downloaded photo, locally verified (OCR
  // clean · sharp · exact dimensions) and normalized to the EXACT target
  // size (1920×1080 / 3840×2160). The manual upload fallback still works.
  if (job.mode === 'search' && job.status === 'styling' && promptRequest) {
    // CHARACTER LOCK: adopted from the request (or preserved on the job
    // from creation) BEFORE keyword anchoring below.
    if (promptRequest.characterPrompt?.trim()) {
      job.characterPrompt = promptRequest.characterPrompt.trim().slice(0, 600)
    }
    job.status = 'prompting'
    job.currentLabel = 'Building search keywords locally (no AI calls)'
    console.log(
      `[images] Job ${job.id} (search mode) — building keywords LOCALLY (zero LLM/Z.ai), target ${job.targetWidth}×${job.targetHeight}${job.characterPrompt ? ', CHARACTER LOCK ON — every query anchored to the described subject' : ''}`
    )
  }

  if (job.mode === 'search' && job.status === 'prompting' && promptRequest) {
    try {
      // ── RULE 1 (script-relevant images): FULL-SCRIPT ENTITY ANALYSIS ──
      // The whole script is analyzed FIRST; the main visual entities actually
      // present in the story (people, organizations, places, products,
      // objects, events, scenes) are extracted and RANKED by importance.
      // Every slot's query is then anchored to the highest-ranked entity
      // mentioned in that slot's narration window (with subject-carry for
      // windows that mention none) — a slot is NEVER filled by a random noun
      // that happens to appear once, and generic stock is filtered downstream
      // by the relevance-validation layer (search-auto.ts).
      const scriptText = promptRequest.chunks.map((c) => c.text ?? '').join(' ')
      const entityAnalysis = await analyzeScriptEntities(scriptText, {
        userId: job.ownerUserId,
        tag: 'search-keywords'
      })
      // PRIMARY_SUBJECT_PROFILE (production rule #4): the video's persistent
      // main subject. Character lock wins outright; otherwise the ranked
      // entity plan's top PERSON (or top entity). Every slot query keeps this
      // subject in the query whenever it is relevant, and the SEO/thumbnail
      // pack anchors to it.
      const primarySubject = buildPrimarySubjectProfile(entityAnalysis.entities, {
        characterPrompt: job.characterPrompt
      })
      job.primarySubject = primarySubject?.name
      const slotQueries = planSlotQueries({
        script: scriptText,
        chunks: promptRequest.chunks,
        entities: entityAnalysis.entities,
        primarySubject
      })
      job.entityPlan = {
        source: entityAnalysis.source,
        entities: entityAnalysis.entities
      }
      job.slotEntities = slotQueries.map((q) => q.entityName)
      // CHARACTER LOCK (owner request, Flow Studio box): when the user
      // described a character/subject, EVERY query is anchored to it — the
      // same subject shows in every photo. Compact search terms (first ~8
      // significant words) keep queries effective for real-photo engines.
      const lockTerms = job.characterPrompt
        ? characterSearchTerms(job.characterPrompt)
        : ''
      const locked = lockTerms.length > 0
      job.prompts = locked
        ? slotQueries.map((q) => `${lockTerms} ${q.primary}`.slice(0, 200))
        : slotQueries.map((q) => q.primary)
      job.altPrompts = locked
        ? slotQueries.map((q) => `${lockTerms} ${q.alternate}`.slice(0, 200))
        : slotQueries.map((q) => q.alternate)
      // Person entities FIRST (strongest first) — the fetch engine's
      // character-first ladder and the B-roll search both consume this.
      job.characters = entityAnalysis.entities
        .filter((e) => e.type === 'person')
        .map((e) => e.name)
        .slice(0, 8)
      job.total = job.prompts.length
      job.slots = job.prompts.map((_, i) => ({
        index: i,
        status: 'pending' as const,
        chunkText: promptRequest.chunks[i]?.text ?? ''
      }))
      job.status = 'awaiting'
      const entityPreview = entityAnalysis.entities
        .slice(0, 5)
        .map((e) => `${e.name} (${e.type})`)
        .join(', ')
      job.currentLabel =
        (locked
          ? `Character lock active ("${job.characterPrompt?.slice(0, 60)}") — every photo search is anchored to it — `
          : entityAnalysis.entities.length > 0
            ? `Entity plan (${entityAnalysis.source}): ${entityPreview} — `
            : '') +
        `${job.total} entity-anchored search queries ready (every image is validated against its entity) — the fetch engine downloads real photos (${job.targetWidth}×${job.targetHeight})`
      console.log(
        `[images] Job ${job.id} ENTITY PLAN (${entityAnalysis.source}): ${entityAnalysis.entities.length} ranked entities [${entityPreview || 'none'}] → ${job.total} slot queries (RULE 1: script-relevant, ≤5s slots: RULE 2)` +
          (locked
            ? `, CHARACTER LOCK: every query anchored to "${lockTerms}"`
            : '') +
          ' — REAL-PHOTO FETCH + VLM relevance validation'
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      job.status = 'error'
      job.error = `Entity analysis failed: ${msg.slice(0, 200)}`
      console.error(`[images] Job ${job.id} entity analysis failed:`, msg)
    }
    return
  }

  // ═══ FLOW MODE — AI-generated images via Google Flow handoff ═════════════

  // ── Phase 0: Style DNA generation (one LLM call, ~3s) ──
  if (job.status === 'styling' && promptRequest) {
    try {
      job.currentLabel = 'Designing visual style for the video'
      // CHARACTER LOCK: adopt from the request (job.characterPrompt is set
      // at creation; the request copy keeps re-entry paths honest).
      if (promptRequest.characterPrompt?.trim()) {
        job.characterPrompt = promptRequest.characterPrompt.trim().slice(0, 600)
        console.log(
          `[images] Job ${job.id} CHARACTER LOCK ON ("${job.characterPrompt.slice(0, 80)}") — every image prompt will feature this exact character`
        )
      }
      const scriptForStyle = promptRequest.chunks.map((c) => c.text).join(' ')
      // OWNER RULE ("just onhi ki images"): detect the script's characters
      // ONCE up front — every flow-mode prompt below features one of them
      // (chunk-mentioned, else the narration's current character). When the
      // CHARACTER LOCK is armed these become secondary figures (rule L
      // above overrides rule 0).
      job.characters = extractCharacterNames(scriptForStyle)
      if (job.characters.length > 0 && !job.characterPrompt) {
        console.log(
          `[images] Job ${job.id} CHARACTERS detected (${job.characters.length}): ${job.characters
            .slice(0, 5)
            .join(' | ')} — every image prompt will feature them`
        )
      }
      job.styleDna = await generateStyleDna(scriptForStyle, promptRequest.visualDirection, job.ownerUserId)
      const totalBatches = Math.ceil(promptRequest.chunks.length / PROMPT_BATCH_SIZE)
      job.promptBatchesTotal = totalBatches
      job.promptBatchesDone = 0
      job.status = 'prompting'
      job.currentLabel = job.characterPrompt
        ? `Character lock active — writing image prompts for "${job.characterPrompt.slice(0, 50)}…" (batch 0/${totalBatches})`
        : `Writing image prompts (batch 0/${totalBatches})`
      console.log(
        `[images] Job ${job.id} Style DNA ready (${job.styleDna.length} chars), entering prompt-gen phase`
      )
    } catch (err) {
      // Style DNA failure is non-fatal — use a sensible default.
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(
        `[images] Job ${job.id} Style DNA failed — using default: ${msg.slice(0, 100)}`
      )
      // Keep honoring the Flow Studio visual direction even on the
      // fail-soft default path.
      job.styleDna = promptRequest.visualDirection?.trim()
        ? `${DEFAULT_STYLE_DNA}, ${promptRequest.visualDirection.trim()}`
        : DEFAULT_STYLE_DNA
      // Character detection must survive the Style-DNA fail-soft path too.
      if (!job.characters || job.characters.length === 0) {
        job.characters = extractCharacterNames(
          promptRequest.chunks.map((c) => c.text).join(' ')
        )
      }
      const totalBatches = Math.ceil(promptRequest.chunks.length / PROMPT_BATCH_SIZE)
      job.promptBatchesTotal = totalBatches
      job.promptBatchesDone = 0
      job.status = 'prompting'
      job.currentLabel = `Writing image prompts (batch 0/${totalBatches})`
    }
  }

  // ── Phase 1: prompt generation (batched, parallel LLM calls) ──
  if (job.status === 'prompting' && promptRequest) {
    try {
      const prompts = await generatePromptBatches(
        promptRequest.chunks,
        job.styleDna!,
        job.ownerUserId,
        (done, total) => {
          job.promptBatchesDone = done
          job.promptBatchesTotal = total
          job.currentLabel = job.characterPrompt
            ? `Character lock active — writing image prompts (batch ${done}/${total})`
            : `Writing image prompts (batch ${done}/${total})`
        },
        job.characters,
        // CHARACTER LOCK rides into every batch (rule L — binding).
        job.characterPrompt
      )
      // DEDUP PASS (owner rule 2026-09-08: “koi image ya prompt repeat nahi
      // honi chahiye” — no repeated prompts/images). LLM batches see only
      // their own chunks and the fallback prompts share one template, so
      // near-duplicate SCENES slip through — visual windows about the same
      // topic become the same image. Every too-similar prompt is re-anchored
      // to its OWN chunk's literal text + its distinctive keywords, so each
      // slot tells a visually distinct moment (the character lock itself is
      // stripped before comparing — the character repeating is BY DESIGN).
      const deduped = dedupPrompts(
        prompts,
        promptRequest.chunks.map((c) => c.text ?? ''),
        job.characterPrompt,
        job.styleDna!
      )
      if (deduped.rewrites > 0) {
        console.log(
          `[images] Job ${job.id} prompt dedup: ${deduped.rewrites} near-duplicate prompt(s) re-anchored to their own chunk (no repeats).`
        )
      }
      job.prompts = deduped.prompts
      job.total = deduped.prompts.length
      job.slots = deduped.prompts.map((_, i) => ({
        index: i,
        status: 'pending' as const,
        chunkText: promptRequest.chunks[i]?.text ?? ''
      }))
      job.status = 'awaiting'
      job.currentLabel =
        (job.characterPrompt
          ? `Character lock active — every image features your described character — `
          : job.characters && job.characters.length > 0
            ? `${job.characters.length} characters drive every image (${job.characters
                .slice(0, 3)
                .join(', ')}) — `
            : '') +
        `${prompts.length} image prompts ready — the AI studio fills them automatically when connected; real photos finish the rest if not`
      console.log(
        `[images] Job ${job.id} prompts ready: ${prompts.length} prompts${job.characterPrompt ? ' (CHARACTER LOCK: every prompt features the described character)' : ''} — FLOW HANDOFF (no automatic generation; Pexels/Unsplash/Z.ai removed)`
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      job.status = 'error'
      job.error = `Prompt generation failed: ${msg.slice(0, 200)}`
      console.error(`[images] Job ${job.id} prompt-gen failed:`, msg)
      return
    }
  }

  // ── Phase 2: HANDOFF — no automatic image generation in 'flow' mode ──────
  //
  // 'flow' mode: after the prompts are written the job parks in 'awaiting':
  // images are AI-generated in Google Flow (bridge automation or the manual
  // copy-paste-upload handoff). 'search' mode parked above — its slots are
  // filled by the Google-search fetch engine. Everything below this point is
  // the shared server-side machinery for uploaded/engine-saved images.
}

// ─── Flow upload helpers (exported for /api/autopilot/flow-upload) ────────────

/** Look up a Flow-mode image job (must exist + have prompts ready). */
export function getFlowImageJob(jobId: string): ImageJob | undefined {
  return jobs.get(jobId)
}

/**
 * RESTART-SAFE REVIVAL (owner complaint 2026-09-09: "porani history" — the
 * whole studio chain re-announced on every server restart): rebuild the
 * in-memory image job for a run whose process died.
 *
 * Everything needed already survives the restart:
 *   • prompts + styleDna + slot statuses ride in the run row (live.images)
 *   • received images live on disk at IMAGE_DIR_ROOT/<jobId>/<index>.jpg
 * Only the in-memory ImageJob object was lost — this rebuilds it so the
 * engine can resume EXACTLY at the image stage (no voiceover remake, no
 * duplicated office history, no orphaned images).
 *
 * Returns true when the job is live again (already present or rebuilt);
 * false when the row carries no prompts (older run) — the caller then falls
 * back to the honest full re-drive.
 */
export function reviveImageJobFromRun(run: {
  id: string
  userId: string
  settings: { imageSource: string; characterPrompt?: string; resolution?: string }
  live: { images: { jobId: string | null; prompts?: string[]; altPrompts?: string[]; slotEntities?: string[]; primarySubject?: string; styleDna?: string | null; total: number; completed: number; failed: number; slots: Array<{ index: number; status: 'pending' | 'done' | 'error'; chunkText?: string; error?: string }> } }
}): boolean {
  const jobId = run.live.images.jobId
  if (!jobId) return false
  if (jobs.has(jobId)) return true
  const prompts = run.live.images.prompts
  if (!prompts || prompts.length === 0) return false
  const slots = run.live.images.slots
  const total = Math.max(run.live.images.total || prompts.length, slots.length || prompts.length)
  // Guard against a stale/mismatched slot array (row written mid-write).
  const safeSlots: ImageSlot[] = []
  for (let i = 0; i < total; i++) {
    const s = slots[i]
    safeSlots.push({
      index: s?.index ?? i,
      status: s?.status ?? 'pending',
      chunkText: s?.chunkText ?? undefined,
      error: s?.error ?? undefined
    })
  }
  const ij: ImageJob = {
    id: jobId,
    ownerUserId: run.userId,
    status: 'awaiting',
    mode: run.settings.imageSource === 'search' ? 'search' : 'flow',
    total,
    completed: run.live.images.completed,
    waiting: 0,
    failed: run.live.images.failed,
    slots: safeSlots,
    prompts,
    // RULE 1 anchors survive the restart so a resumed engine validates
    // against the SAME entities the queries were built from.
    altPrompts: run.live.images.altPrompts,
    slotEntities: run.live.images.slotEntities,
    // PRIMARY_SUBJECT_PROFILE survives the restart too (production rule #4).
    primarySubject: run.live.images.primarySubject,
    chunks: safeSlots.map((s) => ({ text: s.chunkText ?? '' })),
    characterPrompt: run.settings.characterPrompt,
    styleDna: run.live.images.styleDna ?? undefined,
    // EXACT-TARGET FIX (2026-11, live-observed): the revived job previously
    // lost targetWidth/targetHeight — every image saved after a restart
    // landed at RAW size (1920×1275 etc.) instead of the normalized
    // 1920×1080/3840×2160 16:9 crop. Derive the target from the run's
    // resolution setting, exactly like job creation does.
    targetWidth:
      run.settings.imageSource === 'search'
        ? run.settings.resolution === '4k'
          ? 3840
          : 1920
        : undefined,
    targetHeight:
      run.settings.imageSource === 'search'
        ? run.settings.resolution === '4k'
          ? 2160
          : 1080
        : undefined,
    createdAt: Date.now(),
    currentLabel: `${run.live.images.completed}/${total} images received — resuming after the restart`
  }
  jobs.set(jobId, ij)
  return true
}

/** Indices of slots still waiting for an image, in order. */
export function emptyFlowSlots(jobId: string): number[] {
  const job = jobs.get(jobId)
  if (!job) return []
  return job.slots.filter((s) => s.status === 'pending').map((s) => s.index)
}

/** Mark a slot failed (e.g. the search engine could not find/download a
 *  photo for it) and refresh the aggregate counters. Used by the Google
 *  search fetch engine — keeps live.images honest about failed slots. */
export function markFlowSlotError(jobId: string, slotIndex: number, error: string): void {
  const job = jobs.get(jobId)
  if (!job) return
  const slot = job.slots[slotIndex]
  if (!slot) return
  slot.status = 'error'
  slot.error = error.slice(0, 200)
  recomputeFlowCounters(job)
}

/** Reset every ERROR slot back to pending (search-engine restart: the user
 *  explicitly asks to retry the slots that failed — usually transient
 *  upstream hiccups that recover on a second pass). Returns the count. */
export function resetFlowSlotErrors(jobId: string): number {
  const job = jobs.get(jobId)
  if (!job) return 0
  let n = 0
  for (const slot of job.slots) {
    if (slot.status === 'error') {
      slot.status = 'pending'
      slot.error = undefined
      n++
    }
  }
  if (n > 0) recomputeFlowCounters(job)
  return n
}

/** Bump (and return) the engine-restart counter for a search job — callers
 *  seed their sweep salt with it so every restart searches DIFFERENT
 *  sub-topic variants and deeper engine pages than the attempts before it. */
export function bumpFlowJobRestartCount(jobId: string): number {
  const job = jobs.get(jobId)
  if (!job) return 0
  job.restartCount = (job.restartCount ?? 0) + 1
  return job.restartCount
}

/** Recompute the aggregate counters on an image job after slot changes. */
function recomputeFlowCounters(job: ImageJob): void {
  job.completed = job.slots.filter((s) => s.status === 'done').length
  job.failed = job.slots.filter((s) => s.status === 'error').length
  job.currentLabel =
    job.mode === 'search'
      ? `${job.completed}/${job.total} real images fetched from Google search (${job.targetWidth}×${job.targetHeight})`
      : `${job.completed}/${job.total} images received from Google Flow`
}

/**
 * Save ONE image into its slot. The buffer is normalized to JPEG via
 * FFmpeg (any input format — PNG/JPG/WebP — becomes ${index}.jpg, which the
 * video pipeline reads).
 *
 * FLOW-mode jobs keep the native resolution (the video pipeline's Pass-1
 * does its own scale/crop).
 * SEARCH-mode jobs normalize to the EXACT target size (1920×1080 Full HD or
 * 3840×2160 4K, 16:9): scale to cover + center-crop, so every photo lands
 * at precisely the size the user asked for.
 * Rejects on invalid/corrupt images.
 */
export async function saveFlowImage(
  jobId: string,
  slotIndex: number,
  buf: Buffer,
  originalName: string
): Promise<{ ok: boolean; error?: string }> {
  const job = jobs.get(jobId)
  if (!job) return { ok: false, error: 'Image job not found (it may have expired — TTL 12 hours).' }
  const slot = job.slots[slotIndex]
  if (!slot) return { ok: false, error: `Slot ${slotIndex} does not exist on this job.` }

  const dir = path.join(IMAGE_DIR_ROOT, jobId)
  fs.mkdirSync(dir, { recursive: true })
  const outPath = getImagePath(jobId, slotIndex)

  // Extension only helps FFmpeg's demuxer hint — it probes content anyway.
  const ext = /\.(png|webp|gif|bmp|tiff?)$/i.test(originalName) ? originalName.split('.').pop()!.toLowerCase() : 'png'
  const tmpPath = path.join(dir, `upload-${slotIndex}-${Date.now()}.${ext}`)
  fs.writeFileSync(tmpPath, buf)

  // Search mode → exact-size cover-crop; Flow mode → native resolution.
  // DEFENSIVE (2026-11): a search job that somehow lost its target (legacy
  // revival path) still normalizes to Full HD — NEVER saves raw-size files
  // into a search timeline (the exact-size guarantee is part of the stage
  // contract: 1920×1080 or 3840×2160, always 16:9).
  const targetSize =
    job.mode === 'search'
      ? { w: job.targetWidth ?? 1920, h: job.targetHeight ?? 1080 }
      : null
  const ffArgs = ['-y', '-i', tmpPath]
  if (targetSize) {
    // Scale to COVER the target (never smaller, AR preserved) + center-crop
    // to EXACTLY WxH — e.g. 1920×1080 / 3840×2160, always 16:9.
    ffArgs.push(
      '-vf',
      `scale=${targetSize.w}:${targetSize.h}:force_original_aspect_ratio=increase,crop=${targetSize.w}:${targetSize.h}`
    )
  }
  ffArgs.push('-frames:v', '1', '-q:v', '2', outPath)

  try {
    await execFileAsync('ffmpeg', ffArgs, { timeout: 60_000 })
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1000) {
      throw new Error('FFmpeg produced no usable output.')
    }
    slot.status = 'done'
    slot.error = undefined
    recomputeFlowCounters(job)
    return { ok: true }
  } catch (err) {
    slot.status = 'error'
    slot.error = err instanceof Error ? err.message : String(err)
    recomputeFlowCounters(job)
    return { ok: false, error: `Could not process "${originalName}": ${slot.error.slice(0, 150)}` }
  } finally {
    try { fs.unlinkSync(tmpPath) } catch { /* best effort */ }
  }
}

/** Remove an uploaded image from a slot (back to pending). */
export function removeFlowImage(jobId: string, slotIndex: number): { ok: boolean; error?: string } {
  const job = jobs.get(jobId)
  if (!job) return { ok: false, error: 'Image job not found.' }
  const slot = job.slots[slotIndex]
  if (!slot) return { ok: false, error: `Slot ${slotIndex} does not exist.` }
  if (slot.status !== 'done') return { ok: false, error: 'This slot has no uploaded image.' }
  try { fs.unlinkSync(getImagePath(jobId, slotIndex)) } catch { /* already gone */ }
  slot.status = 'pending'
  slot.error = undefined
  recomputeFlowCounters(job)
  return { ok: true }
}

/**
 * Finalize the handoff WITHOUT compacting and WITHOUT repeating assets.
 * Slot i must keep showing chunk i's image — the video pipeline reads
 * ${index}.jpg for i < imageCount — so the ONLY alignment-safe count is ALL
 * slots, each with its OWN unique image.
 *
 * RULE (NO IMAGE REPEAT): missing slots are NO LONGER filled by copying a
 * neighbor's photo — the same asset must never appear in two slots of one
 * video. Instead the finalize HONESTLY fails with the exact missing-slot
 * count; the caller (flow-finish) then either retries the fetch engine,
 * triggers an approved fallback strategy, or surfaces the shortfall to the
 * user. Insufficient unique relevant assets are reported, never papered
 * over with duplicates.
 *
 * Returns { ok: false, error, missingSlots } when slots are unfilled — the
 * video stage must NOT start on a timeline that would repeat an asset or
 * park one image for two windows.
 */
export function finalizeFlowImages(jobId: string): {
  ok: boolean
  total?: number
  error?: string
  missingSlots?: number[]
} {
  const job = jobs.get(jobId)
  if (!job) return { ok: false, error: 'Image job not found.' }

  const dir = path.join(IMAGE_DIR_ROOT, jobId)
  const n = job.slots.length
  // A slot counts as done when its image FILE exists on disk (status can lag —
  // e.g. 'done' with the file removed, or a download that landed after the
  // slot snapshot was taken).
  const hasFile: boolean[] = job.slots.map((s) => {
    try {
      return fs.statSync(path.join(dir, `${s.index}.jpg`)).size > 0
    } catch {
      return false
    }
  })
  const originals = job.slots.filter((_, i) => hasFile[i]).map((s) => s.index)
  if (originals.length < 1) {
    return {
      ok: false,
      error: 'No images uploaded yet — generate them in Google Flow and upload at least one.'
    }
  }

  const missing = job.slots.filter((_, i) => !hasFile[i]).map((s) => s.index)
  if (missing.length > 0) {
    // HONEST SHORTFALL — no neighbor-copy, no compaction. The caller decides
    // the strategy (engine retry / approved fallback / user report).
    return {
      ok: false,
      error:
        `Insufficient unique images: ${n - missing.length} of ${n} slots are filled ` +
        `(missing: ${missing.slice(0, 12).map((m) => m + 1).join(', ')}${missing.length > 12 ? '…' : ''}). ` +
        `The same image is never repeated across slots — fill the missing ones, retry the fetch engine, or remove unused slots.`,
      missingSlots: missing
    }
  }

  // Every slot has its own file — mark the job done, statuses exactly as
  // created (slot i ↔ chunk i, 1:1, no reusedFrom markers anywhere).
  job.slots = job.slots.map((s, i) => ({
    index: s.index,
    status: ('done' as const),
    chunkText: s.chunkText ?? job.chunks[s.index]?.text ?? '',
    error: undefined
  }))
  job.total = n
  job.completed = n
  job.failed = 0
  job.waiting = 0
  job.status = 'done'
  job.doneAt = Date.now()
  job.currentLabel =
    job.mode === 'search'
      ? `${n} unique photos ready (${job.targetWidth}×${job.targetHeight}) — video assembly starting`
      : `${n} unique images ready — video assembly starting`
  console.log(
    `[images] Job ${jobId} HANDOFF COMPLETE (${job.mode}) — ${n} unique images ready (no repeats, no neighbor-copy)`
  )
  return { ok: true, total: n }
}

