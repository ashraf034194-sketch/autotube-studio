// ── Viral YouTube thumbnail generator (1280×720, <2MB JPEG) ─────────────────
//
// Two layers, composed with sharp (server-side only):
//
//   1. BACKGROUND — AI image generation (z-ai-web-dev-sdk) from the SEO pack's
//      thumbnailConcept: dramatic subject, high contrast, vibrant colors, no
//      text in the image. 1344×768 → cover-cropped to exactly 1280×720 with a
//      saturation/contrast punch.
//   2. TEXT OVERLAY — the SEO pack's thumbnailText (3-6 ALL-CAPS words)
//      rendered as a librsvg SVG: auto-sized giant bold DejaVu Sans with a
//      thick black outline (the classic viral look), one accent-yellow line,
//      over a bottom gradient for guaranteed legibility on mobile.
//
// Output: db/thumbnails/{videoJobId}/{timestamp}.jpg — under the 2MB YouTube
// limit, uploaded alongside the video by /api/youtube/thumbnail + scheduler.

import fs from 'fs'
import path from 'path'
import sharp from 'sharp'

const THUMB_W = 1280
const THUMB_H = 720
const MAX_BYTES = 2 * 1024 * 1024 // YouTube hard limit

/** Thumbnails live under db/thumbnails (disk-backed — survives restarts). */
export const THUMBNAIL_ROOT = path.join(process.cwd(), 'db', 'thumbnails')

export interface ThumbnailRequest {
  videoJobId: string
  /** ALL-CAPS overlay text (from the SEO pack or the user). */
  text?: string
  /** Background image concept/prompt (from the SEO pack or the user). */
  concept?: string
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

// ── text layout (estimate-and-shrink — librsvg has no measuring API) ─────────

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
function fitFontSize(lines: string[]): number {
  const maxLineLen = Math.max(...lines.map((l) => l.length), 1)
  const maxW = 1120 // 1280 - 2×80px margins
  let size = 168
  while (size > 54 && maxLineLen * 0.68 * size > maxW) size -= 4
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

/** Build the SVG overlay: bottom gradient + outlined bold text (last line in
 *  accent yellow). Text block sits in the lower half, clear of YouTube's
 *  duration badge (bottom-right). */
function buildOverlaySvg(text: string): Buffer {
  const lines = splitLines(text)
  const hasText = lines.length > 0
  const size = hasText ? fitFontSize(lines) : 0
  const lineHeight = hasText ? Math.round(size * 1.12) : 0
  const blockH = hasText ? lineHeight * lines.length : 0
  // bottom of text block at y=640; center it horizontally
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

// ── AI background ────────────────────────────────────────────────────────────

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

// ── public entry ─────────────────────────────────────────────────────────────

/**
 * Generate one viral thumbnail. Returns the new file's path + serving URL.
 * Throws with an honest, user-actionable message on failure.
 */
export async function generateViralThumbnail(
  req: ThumbnailRequest
): Promise<GeneratedThumbnail> {
  const jobId = req.videoJobId?.trim() ?? ''
  if (!SAFE_JOBID.test(jobId)) {
    throw new Error('Invalid video job id.')
  }

  const concept = (req.concept ?? '').trim() || 'epic cinematic documentary scene, dramatic lighting'
  const text = (req.text ?? '').trim()

  // 1 — AI background
  const background = await generateBackground(concept)

  // 2 — compose: exact 1280×720 cover crop + saturation/contrast punch
  const overlay = buildOverlaySvg(text)
  let pipeline = sharp(background)
    .resize(THUMB_W, THUMB_H, { fit: 'cover', position: 'attention' })
    .modulate({ saturation: 1.18, brightness: 1.03 })
    .linear(1.06, -8) // slight contrast stretch
    .composite([{ input: overlay }])
  let jpeg = await pipeline.jpeg({ quality: 88, chromaSubsampling: '4:2:0' }).toBuffer()
  if (jpeg.byteLength > MAX_BYTES) {
    jpeg = await pipeline.jpeg({ quality: 72 }).toBuffer()
  }
  if (jpeg.byteLength > MAX_BYTES) {
    throw new Error('Thumbnail exceeded the 2MB YouTube limit — try shorter text.')
  }

  // 3 — persist under db/thumbnails/{jobId}/{timestamp}.jpg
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
    `[youtube-thumb] ${jobId} → ${version}.jpg (${(jpeg.byteLength / 1024).toFixed(0)}KB, text "${text.slice(0, 40)}")`
  )
  return {
    path: outPath,
    url: `/api/youtube/thumbnail?jobId=${encodeURIComponent(jobId)}&v=${version}`,
    bytes: jpeg.byteLength,
    version
  }
}
