import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { generateViralThumbnail, resolveThumbnailPath } from '@/lib/youtube/thumbnail'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 180

/**
 * Viral AI thumbnail for one finished video.
 *
 *  POST { videoJobId, text?, concept?, assetPaths?, primarySubject?, curiosity? }
 *      → Starts generation IN THE BACKGROUND and returns IMMEDIATELY:
 *        { ok, pending: true, version }. The image (V2: composite from the
 *        video's real image assets when assetPaths is given — face-biased crop
 *        + gradient panel + giant outlined ALL-CAPS text + one VLM QC retry;
 *        AI background + centered text otherwise) can take 30-120s — far
 *        longer than any gateway/proxy timeout — so the browser must POLL
 *        instead of holding the POST open (the old synchronous response died
 *        at the gateway and came back as an HTML error page → "Unexpected
 *        token '<'").
 *      → Poll: GET ?jobId=…&v=…&status=1
 *        { ok, pending: true } while generating
 *        { ok, ready: true, path, url, bytes, version } when done
 *        { ok: false, error } on failure.
 *
 *  GET ?jobId=…&v=…          → the JPEG itself (for <img> previews). Paths are
 *                              resolved ONLY through resolveThumbnailPath — no
 *                              directory traversal.
 *
 * SECURITY: assetPaths (optional) may ONLY reference existing image files
 * inside the image-store root (AUTOTUBE_IMAGE_DIR || /tmp/autotube-images) —
 * anything else is rejected (path traversal guard, same style as
 * resolveThumbnailPath).
 *
 * Pure generation — works before the channel is connected (content prep).
 */

// ── assetPaths traversal guard ────────────────────────────────────────────────

const IMAGE_ROOT = path.resolve(process.env.AUTOTUBE_IMAGE_DIR || '/tmp/autotube-images')
const SAFE_ASSET_EXT = /\.(jpe?g|png|webp)$/i

/** Only existing image files inside the image-store root are allowed —
 * everything else is rejected. Expired-but-legit /tmp paths are simply
 * dropped (the thumbnail then honestly falls back to the AI background
 * inside the lib); paths OUTSIDE the root are a hard 400. */
function sanitizeAssetPaths(
  raw: unknown
): { ok: true; paths: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, paths: [] }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'assetPaths must be an array of image paths.' }
  }
  if (raw.length > 200) {
    return { ok: false, error: 'Too many assetPaths (max 200).' }
  }
  const paths: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      return { ok: false, error: 'assetPaths must be an array of image paths.' }
    }
    const resolved = path.resolve(entry.trim())
    if (!resolved.startsWith(IMAGE_ROOT + path.sep)) {
      return {
        ok: false,
        error: `assetPaths rejected — only images inside ${IMAGE_ROOT} are allowed.`
      }
    }
    if (!SAFE_ASSET_EXT.test(resolved)) {
      return { ok: false, error: 'assetPaths rejected — only .jpg/.jpeg/.png/.webp files.' }
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(resolved)
    } catch {
      continue // expired /tmp image — skip honestly (AI fallback inside the lib)
    }
    if (stat.isFile() && stat.size > 1024) paths.push(resolved)
  }
  return { ok: true, paths }
}

// ── Background generation registry (survives HMR like every other store) ─────
interface ThumbJob {
  jobId: string
  version: string
  status: 'generating' | 'done' | 'error'
  startedAt: number
  text?: string
  concept?: string
  assetKey?: string
  primarySubject?: string
  curiosity?: string
  result?: { path: string; url: string; bytes: number; version: string }
  error?: string
}
const gThumb = globalThis as unknown as { __ytThumbJobs?: Map<string, ThumbJob> }
const thumbJobs = (gThumb.__ytThumbJobs ??= new Map<string, ThumbJob>())
/** Generations older than 10 minutes are pruned (done images live on disk). */
const THUMB_JOB_TTL_MS = 10 * 60_000

function sweepThumbJobs(): void {
  const now = Date.now()
  for (const [key, j] of thumbJobs) {
    if (j.status !== 'generating' && now - j.startedAt > THUMB_JOB_TTL_MS) {
      thumbJobs.delete(key)
    }
  }
}

export async function POST(req: NextRequest) {
  sweepThumbJobs()

  // Per-account: the viral thumbnail for THIS user's video.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  let body: {
    videoJobId?: string
    text?: string
    concept?: string
    assetPaths?: string[]
    primarySubject?: string
    curiosity?: string
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const videoJobId = body.videoJobId?.trim() ?? ''
  if (!videoJobId) {
    return NextResponse.json({ error: 'Missing videoJobId.' }, { status: 400 })
  }

  // SECURITY: real-asset composite inputs are guarded (traversal-safe root).
  const sanitized = sanitizeAssetPaths(body.assetPaths)
  if (!sanitized.ok) {
    return NextResponse.json({ error: sanitized.error }, { status: 400 })
  }
  const assetPaths = sanitized.paths
  const assetKey = assetPaths.length > 0 ? assetPaths.join('\n') : ''
  const primarySubject = body.primarySubject?.trim() || undefined
  const curiosity = body.curiosity?.trim() || undefined

  const version = String(Date.now())

  // Already generating for this video with the SAME text+concept+assets?
  // Return the in-flight version (dedup — double-click safe). Different
  // inputs start a fresh generation (new version).
  for (const j of thumbJobs.values()) {
    if (
      j.jobId === videoJobId &&
      j.status === 'generating' &&
      (j.text ?? '') === (body.text ?? '') &&
      (j.concept ?? '') === (body.concept ?? '') &&
      (j.assetKey ?? '') === assetKey &&
      (j.primarySubject ?? '') === (primarySubject ?? '') &&
      (j.curiosity ?? '') === (curiosity ?? '')
    ) {
      return NextResponse.json({ ok: true, pending: true, version: j.version })
    }
  }

  const job: ThumbJob = {
    jobId: videoJobId,
    version,
    status: 'generating',
    startedAt: Date.now(),
    text: body.text,
    concept: body.concept,
    assetKey,
    primarySubject,
    curiosity
  }
  thumbJobs.set(`${videoJobId}:${version}`, job)

  // Fire-and-forget — the browser polls the status endpoint below.
  void (async () => {
    try {
      const thumb = await generateViralThumbnail({
        videoJobId,
        text: body.text,
        concept: body.concept,
        assetPaths,
        ...(primarySubject ? { primarySubject } : {}),
        ...(curiosity ? { curiosity } : {})
      })
      job.status = 'done'
      job.result = {
        path: thumb.path,
        url: thumb.url,
        bytes: thumb.bytes,
        version: thumb.version
      }
    } catch (err) {
      job.status = 'error'
      job.error = err instanceof Error ? err.message : 'Thumbnail generation failed.'
    }
  })()

  return NextResponse.json({ ok: true, pending: true, version })
}

export async function GET(req: NextRequest) {
  // Thumbnails are served inside the signed-in user's OWN project cards —
  // keep the session gate, but images themselves are non-secret JPEGs.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  const jobId = req.nextUrl.searchParams.get('jobId') ?? ''
  const version = req.nextUrl.searchParams.get('v') ?? ''
  const wantStatus = req.nextUrl.searchParams.get('status') === '1'

  // ── status poll (browser drives the wait; every response is instant) ──
  if (wantStatus) {
    sweepThumbJobs()
    if (!jobId || !version) {
      return NextResponse.json({ error: 'Missing jobId or v.' }, { status: 400 })
    }
    const job = thumbJobs.get(`${jobId}:${version}`)
    if (!job) {
      // Unknown version → maybe it finished long ago: fall back to the file.
      const filePath = resolveThumbnailPath(jobId, version)
      if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).size > 1024) {
        return NextResponse.json({
          ok: true,
          ready: true,
          path: filePath,
          url: `/api/youtube/thumbnail?jobId=${encodeURIComponent(jobId)}&v=${encodeURIComponent(version)}`,
          bytes: fs.statSync(filePath).size,
          version
        })
      }
      return NextResponse.json({ ok: false, error: 'Generation not found — start again.' }, { status: 404 })
    }
    if (job.status === 'generating') {
      return NextResponse.json({ ok: true, pending: true, version })
    }
    if (job.status === 'error') {
      return NextResponse.json({ ok: false, error: job.error ?? 'Generation failed.' }, { status: 500 })
    }
    return NextResponse.json({ ok: true, ready: true, ...job.result })
  }

  // ── image bytes (preview <img>) ──
  if (!jobId || !version) {
    return NextResponse.json({ error: 'Missing jobId or v.' }, { status: 400 })
  }
  const filePath = resolveThumbnailPath(jobId, version)
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).size < 1024) {
    return NextResponse.json({ error: 'Thumbnail not found.' }, { status: 404 })
  }
  const bytes = fs.readFileSync(filePath)
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'public, max-age=3600'
    }
  })
}
