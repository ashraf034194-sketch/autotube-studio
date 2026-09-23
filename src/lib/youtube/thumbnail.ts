// ── V2 YouTube thumbnail engine (requirements 19-27) ────────────────────────
//
// The V1 thumbnail was an AI-generated background + text — the owner rejected
// it: "The current thumbnail looks like a random automatically generated
// image. This is NOT acceptable."
//
// V2 builds the thumbnail FROM THE VIDEO'S OWN SUCCESSFULLY-SELECTED REAL
// ASSETS (requirement #26 — never a random image from the database, never an
// asset the video itself rejected as irrelevant), with deliberate composition:
//
//   SUBJECT LAYER   the best real photo (face-detect scored), cover-cropped
//                   toward the detected face so the main character dominates
//                   the frame (requirement #21) and is NEVER cropped out or
//                   covered by text (requirement #24).
//   TEXT PANEL      a gradient on the side OPPOSITE the subject; 2-5 ALL-CAPS
//                   words, giant bold DejaVu Sans, thick black outline, last
//                   line accent yellow (requirement #24/#25).
//   VISUAL QUESTION the text rides the SEO pack's thumbnailCuriosity angle —
//                   the thumbnail must create a reason to click, not explain
//                   the whole video (requirement #23).
//   FINISHING       subtle vignette + saturation/contrast punch; nothing else
//                   — no badges, no borders, no clutter (requirement #22/#27).
//
// QUALITY CONTROL (requirement #27): one VLM check on the finished composite
// (subject visible & dominant? text readable at mobile size? one clear focal
// point?). Fail → ONE automatic revision (mirrored composition or the
// second-best asset); fail again (or VLM unavailable) → the better composite
// ships with an honest log. QC never discards a working thumbnail.
//
// FALLBACK: no assets (or a hard compose failure) → the V1 AI-background
// path, so generation always succeeds when it can.
//
// Output: db/thumbnails/{videoJobId}/{timestamp}.jpg — 1280×720, <2MB JPEG.

import fs from 'fs'
import path from 'path'
import sharp from 'sharp'
import { detectFaceAnchors } from '@/lib/video/face-detect'

const THUMB_W = 1280
const THUMB_H = 720
const MAX_BYTES = 2 * 1024 * 1024 // YouTube hard limit
const VLM_TIMEOUT_MS = 45_000

/** Thumbnails live under db/thumbnails (disk-backed — survives restarts). */
export const THUMBNAIL_ROOT = path.join(process.cwd(), 'db', 'thumbnails')

export interface ThumbnailRequest {
  videoJobId: string
  /** 2-5 ALL-CAPS words (from the SEO pack or the user). */
  text?: string
  /** AI fallback background concept (V1 path — used only when no real assets). */
  concept?: string
  /** The video's OWN selected image files (absolute paths). */
  assetPaths?: string[]
  /** The video's primary subject — anchors asset scoring + the QC prompt. */
  primarySubject?: string
  /** The visual question the thumbnail should create (SEO curiosity angle). */
  curiosity?: string
}

export interface GeneratedThumbnail {
  /** Absolute path on disk (stored on the ScheduledUpload row). */
  path: string
  /** URL the browser can load: /api/youtube/thumbnail?jobId=…&v=… */
  url: string
  bytes: number
  version: string
}

// ── safety ───────────────────────────────────────────────────────────────────

const SAFE_JOBID = /^[A-Za-z0-9_-]{1,80}$/
const SAFE_VERSION = /^\d{1,15}$/

/** Resolve a (jobId, version) pair to a file inside THUMBNAIL_ROOT — the ONLY
 *  way anything outside this lib builds a thumbnail path (no traversal). */
export function resolveThumbnailPath(jobId: string, version: string): string | null {
  if (!SAFE_JOBID.test(jobId) || !SAFE_VERSION.test(version)) return null
  const p = path.join(THUMBNAIL_ROOT, jobId, `${version}.jpg`)
  if (!p.startsWith(THUMBNAIL_ROOT + path.sep)) return null
  return p
}

// ── asset scoring (requirement #26: BEST real assets, none the video rejected) ─

interface ScoredAsset {
  path: string
  score: number
  hasFace: boolean
  /** normalized face/subject anchor in the source. */
  ax: number
  ay: number
  width: number
  height: number
}

async function scoreAssets(assetPaths: string[]): Promise<ScoredAsset[]> {
  const existing = assetPaths.filter((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).size > 20_000
    } catch {
      return false
    }
  })
  if (existing.length === 0) return []

  const metas = await Promise.all(
    existing.map(async (p) => {
      try {
        const m = await sharp(p).metadata()
        return { p, w: m.width ?? 0, h: m.height ?? 0 }
      } catch {
        return { p, w: 0, h: 0 }
      }
    })
  )

  // ONE face-detect batch across the candidates (same engine the video edit
  // uses — the anchor semantics match the Ken-Burns motion exactly).
  const anchors = await detectFaceAnchors(existing)

  const scored: ScoredAsset[] = metas.map((m, i) => {
    const a = anchors?.get(i)
    let score = 0
    if (a?.hasFace) score += 2 // a face beats a landscape for a documentary
    // Resolution quality (capped — 4K adds little at thumbnail size).
    const mp = (m.w * m.h) / (1920 * 1080)
    score += Math.min(1.5, Math.max(0, mp))
    return {
      path: m.p,
      score,
      hasFace: Boolean(a?.hasFace),
      ax: a?.ax ?? 0.5,
      ay: a?.ay ?? 0.38,
      width: m.w,
      height: m.h
    }
  })
  return scored.sort((a, b) => b.score - a.score)
}

// ── text layout (2-5 words, giant, mobile-readable) ──────────────────────────

/** Split overlay words into ≤3 short lines (greedy, target ~14 chars/line). */
function splitLines(text: string): string[] {
  const words = text
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, 8) // hard cap — thumbnails must stay punchy
  if (words.length === 0) return []

  const lines: string[] = []
  let current = ''
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w
    if (candidate.length > 16 && current) {
      lines.push(current)
      current = w
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)
  return lines.slice(0, 3)
}

/** DejaVu Sans Bold: ALL-CAPS average advance ≈ 0.68 em. Generous margin. */
function fitFontSize(lines: string[], maxWidth: number): number {
  const maxLineLen = Math.max(...lines.map((l) => l.length), 1)
  let size = 132
  while (size > 54 && maxLineLen * 0.68 * size > maxWidth) size -= 4
  return size
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * The V2 overlay: a SIDE GRADIENT panel (on `panelSide`) + LEFT-anchored text
 * block. The panel gives the text a clean, guaranteed-readable background
 * while the SUBJECT stays uncovered on the opposite side (requirement #24:
 * text never sits over the subject's face).
 */
function buildCompositeOverlaySvg(text: string, panelSide: 'left' | 'right'): Buffer {
  const lines = splitLines(text)
  const hasText = lines.length > 0
  const panelW = Math.round(THUMB_W * 0.46)
  const textMargin = 70
  const maxTextW = panelW - textMargin - 40
  const size = hasText ? fitFontSize(lines, maxTextW) : 0
  const lineHeight = hasText ? Math.round(size * 1.12) : 0
  const blockH = hasText ? lineHeight * lines.length : 0
  // Vertically centered around ~52% height (clear of the duration badge).
  const firstBaseline = hasText ? 374 - blockH / 2 + lineHeight * 0.78 : 0
  const textX = panelSide === 'left' ? textMargin : THUMB_W - panelW + textMargin

  const textEls = hasText
    ? lines
        .map((line, i) => {
          const isAccent = i === lines.length - 1 && lines.length > 1
          const y = firstBaseline + i * lineHeight
          return `  <text x="${textX}" y="${y}" text-anchor="start" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-weight="bold" font-size="${size}" paint-order="stroke fill" stroke="#000000" stroke-width="${Math.max(6, Math.round(size * 0.14))}" stroke-linejoin="round" fill="${isAccent ? '#FFDE00' : '#FFFFFF'}">${escapeXml(line)}</text>`
        })
        .join('\n')
    : ''

  const panelDef =
    panelSide === 'left'
      ? `<linearGradient id="panel" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#000000" stop-opacity="0.86"/>
      <stop offset="0.75" stop-color="#000000" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0"/>
    </linearGradient>`
      : `<linearGradient id="panel" x1="1" y1="0" x2="0" y2="0">
      <stop offset="0" stop-color="#000000" stop-opacity="0.86"/>
      <stop offset="0.75" stop-color="#000000" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0"/>
    </linearGradient>`
  const panelRect =
    panelSide === 'left'
      ? `<rect x="0" y="0" width="${panelW}" height="${THUMB_H}" fill="url(#panel)"/>`
      : `<rect x="${THUMB_W - panelW}" y="0" width="${panelW}" height="${THUMB_H}" fill="url(#panel)"/>`

  // Subtle corner vignette (finishing — not clutter).
  const vignette = `<radialGradient id="vig" cx="0.5" cy="0.5" r="0.75">
    <stop offset="0.55" stop-color="#000000" stop-opacity="0"/>
    <stop offset="1" stop-color="#000000" stop-opacity="0.28"/>
  </radialGradient>`

  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${THUMB_W}" height="${THUMB_H}" viewBox="0 0 ${THUMB_W} ${THUMB_H}">
  <defs>
    ${panelDef}
    ${vignette}
  </defs>
  ${panelRect}
  <rect x="0" y="0" width="${THUMB_W}" height="${THUMB_H}" fill="url(#vig)"/>
${textEls}
</svg>`
  )
}

// ── composition ──────────────────────────────────────────────────────────────

/**
 * Compose one thumbnail from a scored real asset.
 *
 * Crop strategy (requirement #10/#21): cover-crop the asset to 1280×720 with
 * the face biased AWAY from the text panel — if the face sits left in the
 * source, the subject stays LEFT and the panel goes RIGHT (and vice versa).
 * The face's horizontal position is preserved proportionally so it is never
 * cropped out or slid under the text.
 */
async function composeFromAsset(
  asset: ScoredAsset,
  text: string,
  forcePanel: 'left' | 'right' | null
): Promise<Buffer> {
  // Subject side: where the face/subject sits after the cover crop.
  // With sharp `attention` positioning (fallback when no face), the subject
  // usually lands center — panel side then follows the source face column.
  const subjectLeft = asset.ax <= 0.55
  const panelSide: 'left' | 'right' = forcePanel ?? (subjectLeft ? 'right' : 'left')

  // Face-aware crop: extract a region of the SOURCE whose aspect matches
  // 16:9, sized so the face keeps proportional room, then resize to target.
  const srcW = Math.max(1, asset.width)
  const srcH = Math.max(1, asset.height)
  let extract: sharp.Region | undefined
  if (srcW / srcH > 16 / 9) {
    // Source wider than 16:9 → crop the WIDTH. Keep the face in-frame with a
    // slight outward bias (faces near edges keep more margin).
    const cropW = Math.round(srcH * (16 / 9))
    const fx = Math.round(asset.ax * srcW)
    let left = Math.round(fx - cropW * (asset.ax <= 0.55 ? 0.38 : 0.62))
    left = Math.max(0, Math.min(srcW - cropW, left))
    extract = { left, top: 0, width: cropW, height: srcH }
  } else {
    // Source taller → crop the HEIGHT around the face's vertical zone.
    const cropH = Math.round(srcW * (9 / 16))
    const fy = Math.round(asset.ay * srcH)
    let top = Math.round(fy - cropH * 0.42)
    top = Math.max(0, Math.min(srcH - cropH, top))
    extract = { left: 0, top, width: srcW, height: cropH }
  }

  const overlay = buildCompositeOverlaySvg(text, panelSide)
  const jpeg = await sharp(asset.path)
    .extract(extract)
    .resize(THUMB_W, THUMB_H, { fit: 'cover' })
    .modulate({ saturation: 1.15, brightness: 1.02 })
    .linear(1.05, -6)
    .composite([{ input: overlay }])
    .jpeg({ quality: 88, chromaSubsampling: '4:2:0' })
    .toBuffer()
  if (jpeg.byteLength > MAX_BYTES) {
    return await sharp(asset.path)
      .extract(extract)
      .resize(THUMB_W, THUMB_H, { fit: 'cover' })
      .modulate({ saturation: 1.15, brightness: 1.02 })
      .linear(1.05, -6)
      .composite([{ input: overlay }])
      .jpeg({ quality: 72 })
      .toBuffer()
  }
  return jpeg
}

// ── AI fallback background (V1 path — kept for asset-less runs) ──────────────

async function generateBackground(concept: string): Promise<Buffer> {
  const prompt =
    `${concept.replace(/\s+/g, ' ').trim().slice(0, 600)}, ` +
    'YouTube thumbnail background, dramatic cinematic lighting, extreme contrast, ' +
    'vibrant saturated colors, epic composition, subject clearly visible, ' +
    'crisp professional photograph, no text, no words, no letters, no watermark'
  const zaiModule = await import('z-ai-web-dev-sdk')
  const ZAI = (zaiModule.default ?? zaiModule) as typeof zaiModule.default
  const zai = await ZAI.create()

  const response = await Promise.race([
    zai.images.generations.create({ prompt, size: '1344x768' }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Image generation timeout (120s)')), 120_000)
    )
  ])
  const base64 = response?.data?.[0]?.base64
  if (!base64) throw new Error('Image generation returned no image — try again.')
  return Buffer.from(base64, 'base64')
}

/** V1 overlay (center text) — only used on the AI-fallback path now. */
function buildCenterOverlaySvg(text: string): Buffer {
  const lines = splitLines(text)
  const hasText = lines.length > 0
  const size = hasText ? fitFontSize(lines, 1120) : 0
  const lineHeight = hasText ? Math.round(size * 1.12) : 0
  const blockH = hasText ? lineHeight * lines.length : 0
  const firstBaseline = hasText ? 640 - blockH + lineHeight * 0.78 : 0

  const textEls = hasText
    ? lines
        .map((line, i) => {
          const isAccent = i === lines.length - 1 && lines.length > 1
          const y = firstBaseline + i * lineHeight
          return `  <text x="640" y="${y}" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-weight="bold" font-size="${size}" paint-order="stroke fill" stroke="#000000" stroke-width="${Math.max(6, Math.round(size * 0.14))}" stroke-linejoin="round" fill="${isAccent ? '#FFDE00' : '#FFFFFF'}">${escapeXml(line)}</text>`
        })
        .join('\n')
    : ''

  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${THUMB_W}" height="${THUMB_H}" viewBox="0 0 ${THUMB_W} ${THUMB_H}">
  <defs>
    <linearGradient id="bgfade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#000000" stop-opacity="0"/>
      <stop offset="0.55" stop-color="#000000" stop-opacity="0.12"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0.72"/>
    </linearGradient>
    <linearGradient id="topfade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#000000" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${THUMB_W}" height="${THUMB_H}" fill="url(#bgfade)"/>
  <rect x="0" y="0" width="${THUMB_W}" height="120" fill="url(#topfade)"/>
${textEls}
</svg>`
  )
}

// ── QUALITY CONTROL (requirement #27) ─────────────────────────────────────────

interface ThumbQcVerdict {
  subjectVisible: boolean
  textReadable: boolean
  clearFocus: boolean
  via: 'vlm' | 'unavailable'
  reason: string
}

async function qcThumbnail(
  jpeg: Buffer,
  primarySubject: string
): Promise<ThumbQcVerdict> {
  const prompt = `You are a strict YouTube thumbnail quality reviewer. Look at this 1280x720 thumbnail image.${
    primarySubject ? ` The video's main subject is "${primarySubject}".` : ''
  }

Answer three checks:
1. subject_visible — is the main subject/person (or the video's clear focal subject) clearly visible and dominant in the frame?
2. text_readable — is any overlay text large, bold and readable at small mobile size? (No text at all → true.)
3. clear_focus — is there exactly ONE clear focal point, without visual clutter?

Reply ONLY with JSON: {"subject_visible":true|false,"text_readable":true|false,"clear_focus":true|false,"reason":"max 12 words"}`

  try {
    const mod = (await import('z-ai-web-dev-sdk')).default
    const zai = await mod.create()
    const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`
    const run = zai.chat.completions.createVision({
      model: 'glm-4.6v',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ],
      thinking: { type: 'disabled' }
    })
    const response = (await Promise.race([
      run,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Thumbnail QC timed out')), VLM_TIMEOUT_MS)
      )
    ])) as { choices?: { message?: { content?: string } }[] }
    const text = response?.choices?.[0]?.message?.content ?? ''
    const m = text.match(/\{[\s\S]*\}/)
    if (!m) return { subjectVisible: true, textReadable: true, clearFocus: true, via: 'unavailable', reason: 'QC returned no JSON — kept' }
    const parsed = JSON.parse(m[0]) as {
      subject_visible?: unknown
      text_readable?: unknown
      clear_focus?: unknown
      reason?: unknown
    }
    return {
      subjectVisible: parsed.subject_visible !== false,
      textReadable: parsed.text_readable !== false,
      clearFocus: parsed.clear_focus !== false,
      via: 'vlm',
      reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 120) : ''
    }
  } catch (err) {
    return {
      subjectVisible: true,
      textReadable: true,
      clearFocus: true,
      via: 'unavailable',
      reason: err instanceof Error ? err.message.slice(0, 120) : 'QC unavailable — kept'
    }
  }
}

// ── public entry ─────────────────────────────────────────────────────────────

/**
 * Generate one thumbnail. V2: composites the video's OWN best real assets
 * with deliberate composition + a QC loop; falls back to the AI background
 * only when no usable assets exist. Throws with an honest, user-actionable
 * message only when BOTH paths fail.
 */
export async function generateViralThumbnail(
  req: ThumbnailRequest
): Promise<GeneratedThumbnail> {
  const jobId = req.videoJobId?.trim() ?? ''
  if (!SAFE_JOBID.test(jobId)) {
    throw new Error('Invalid video job id.')
  }

  const text = (req.text ?? '').trim()
  const concept = (req.concept ?? '').trim() || 'epic cinematic documentary scene, dramatic lighting'

  let jpeg: Buffer
  let designNote: string

  // ── V2 path: composite from the video's real assets ──
  const scored = await scoreAssets(req.assetPaths ?? [])
  if (scored.length > 0) {
    const best = scored[0]
    const second = scored[1]
    let primary = best
    let panel: 'left' | 'right' | null = null

    // Attempt 1 — the best asset, face-aware panel.
    let candidate = await composeFromAsset(primary, text, panel)
    let qc = await qcThumbnail(candidate, req.primarySubject ?? '')

    // Attempt 2 (one revision — requirement #27): mirror the panel; if that
    // still fails, try the second-best asset (when one exists).
    if (!(qc.subjectVisible && qc.textReadable && qc.clearFocus) && qc.via === 'vlm') {
      const mirror: 'left' | 'right' =
        (primary.ax <= 0.55 ? 'right' : 'left') === 'right' ? 'left' : 'right'
      try {
        const revised = await composeFromAsset(primary, text, mirror)
        const qc2 = await qcThumbnail(revised, req.primarySubject ?? '')
        if (qc2.subjectVisible && qc2.textReadable && qc2.clearFocus) {
          candidate = revised
          qc = qc2
          panel = mirror
        } else if (second) {
          const alt = await composeFromAsset(second, text, null)
          const qc3 = await qcThumbnail(alt, req.primarySubject ?? '')
          if (qc3.subjectVisible && qc3.textReadable && qc3.clearFocus) {
            candidate = alt
            qc = qc3
            primary = second
          } else {
            // Both revisions failed → keep the ORIGINAL composite (a working
            // thumbnail is never thrown away).
            console.warn(
              `[youtube-thumb] ${jobId} QC revisions did not pass (${qc.reason} / ${qc2.reason} / ${qc3.reason}) — keeping the best composite (honest).`
            )
          }
        }
      } catch (err) {
        console.warn(
          `[youtube-thumb] ${jobId} QC revision errored (${
            err instanceof Error ? err.message : String(err)
          }) — keeping the first composite.`
        )
      }
    }

    jpeg = candidate
    designNote =
      `composite from real asset ${path.basename(primary.path)} (face:${primary.hasFace ? 'y' : 'n'}, ` +
      `panel:${panel ?? 'auto'}, QC ${qc.via === 'vlm' ? (qc.subjectVisible && qc.textReadable && qc.clearFocus ? 'PASS' : 'kept-after-revision') : qc.reason})` +
      (req.primarySubject ? `, subject: ${req.primarySubject}` : '')
  } else {
    // ── Fallback: AI background (asset-less runs) ──
    const background = await generateBackground(concept)
    const overlay = buildCenterOverlaySvg(text)
    const pipeline = sharp(background)
      .resize(THUMB_W, THUMB_H, { fit: 'cover', position: 'attention' })
      .modulate({ saturation: 1.18, brightness: 1.03 })
      .linear(1.06, -8)
      .composite([{ input: overlay }])
    jpeg = await pipeline.jpeg({ quality: 88, chromaSubsampling: '4:2:0' }).toBuffer()
    if (jpeg.byteLength > MAX_BYTES) {
      jpeg = await pipeline.jpeg({ quality: 72 }).toBuffer()
    }
    designNote = `AI background fallback (no real assets available${req.assetPaths?.length ? ' — assets expired' : ''})`
  }

  if (jpeg.byteLength > MAX_BYTES) {
    throw new Error('Thumbnail exceeded the 2MB YouTube limit — try shorter text.')
  }

  // ── persist under db/thumbnails/{jobId}/{timestamp}.jpg ──
  const version = String(Date.now())
  const dir = path.join(THUMBNAIL_ROOT, jobId)
  fs.mkdirSync(dir, { recursive: true })
  const outPath = path.join(dir, `${version}.jpg`)
  fs.writeFileSync(outPath, jpeg)

  // keep at most the 6 newest files per job (regenerations are cheap)
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jpg'))
      .sort()
    for (const old of files.slice(0, Math.max(0, files.length - 6))) {
      fs.unlinkSync(path.join(dir, old))
    }
  } catch {
    /* cleanup is best-effort */
  }

  console.log(
    `[youtube-thumb] ${jobId} → ${version}.jpg (${(jpeg.byteLength / 1024).toFixed(0)}KB, ${designNote}, text "${text.slice(0, 40)}")`
  )
  return {
    path: outPath,
    url: `/api/youtube/thumbnail?jobId=${encodeURIComponent(jobId)}&v=${version}`,
    bytes: jpeg.byteLength,
    version
  }
}
