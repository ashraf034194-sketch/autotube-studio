// ── AutoTube — post-completion publish finalize ───────────────────────────────
//
// Runs server-side (fire-and-forget) the moment a run WITH a pre-set publish
// plan finishes its video. The user may have already closed the browser /
// shut their laptop — nothing here needs a browser:
//
//   1. AI SEO pack   — title (5 LLM candidates, best picked LOCALLY by
//                      scoreTitle), description with ⏱ chapters, tags,
//                      category + thumbnailCuriosity (the visual question
//                      the thumbnail should create)
//                      (buildYoutubeSeoPack — direct call, no gateway, no
//                      timeouts; falls back to a local pack if the LLM is slow)
//   2. Viral thumbnail — V2 composite from the run's REAL image assets
//                      (face-biased crop + gradient panel + 2-5 word overlay
//                      + VLM QC loop; AI background fallback)
//                      (generateViralThumbnail — direct call)
//   3. Persist the video file — copy from /tmp/autotube-videos into
//                      db/videos/<jobId>/ so /tmp expiry or a reboot can
//                      never kill a long-future schedule
//   4. Create the ScheduledUpload row (SQLite — survives restarts) — the
//      boot-time scheduler (lib/youtube/scheduler.ts) uploads at the EXACT
//      scheduledAt, retrying up to 5 times on transient failures.
//
// Everything is best-effort-with-honest-failure: the job's publish state is
// updated at each step so any open UI shows live progress.

import fs from 'fs'
import path from 'path'
import { db } from '@/lib/db'
import { buildYoutubeSeoPack } from '@/lib/youtube/seo'
import { generateViralThumbnail, THUMBNAIL_ROOT } from '@/lib/youtube/thumbnail'
import { getVideoOutputPath } from '@/lib/video-assembly'
import { logOfficeEvent, type AutopilotJobInternal } from './store'
import { persistRunNow } from './persist'

/** Persistent video store (same lifetime as the SQLite db + thumbnails). */
const PERSISTED_VIDEO_ROOT = path.join(process.cwd(), 'db', 'videos')

/** Derive the run's persistent PRIMARY subject for the SEO pack (production
 *  rules #21-25): the mirrored profile wins; legacy runs fall back to the
 *  most frequent slot entity. */
function primarySubjectOf(job: AutopilotJobInternal): string | undefined {
  const mirrored = (job.live?.images as { primarySubject?: string } | undefined)?.primarySubject
  if (mirrored && mirrored.trim().length >= 2) return mirrored.trim()
  const entities = job.live?.images?.slotEntities ?? []
  const counts = new Map<string, number>()
  for (const e of entities) {
    const k = (e ?? '').trim()
    if (k.length >= 2) counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
  return top?.[0]
}

/** V2 COMPOSITE THUMBNAIL input: the run's real, successfully-selected image
 * files (the same photos the finished video actually shows). /tmp images may
 * have expired on OLD runs — an empty list honestly falls back to the AI
 * background path inside generateViralThumbnail. */
function realImageAssetsOf(job: AutopilotJobInternal): string[] {
  try {
    const imageJobId = (job.live?.images as { jobId?: string | null } | undefined)?.jobId
    if (!imageJobId) return []
    const imageDir = path.join(
      process.env.AUTOTUBE_IMAGE_DIR || '/tmp/autotube-images',
      imageJobId
    )
    if (!fs.existsSync(imageDir)) return []
    return fs
      .readdirSync(imageDir)
      .filter((f) => f.endsWith('.jpg'))
      .sort(
        (a, b) =>
          (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0) || a.localeCompare(b)
      )
      .map((f) => path.join(imageDir, f))
  } catch {
    return []
  }
}

/**
 * Finalize one completed run's automatic publish. NEVER throws — failures are
 * recorded on job.publish (the run itself already succeeded).
 *
 * @param job       the completed autopilot job (must have publishPlan)
 * @param videoJobId the /api/video job id of the finished MP4
 * @param script    the narration script (captured BEFORE the resume context
 *                  is freed — SEO input)
 * @param durationSeconds real final video duration (chapter timestamps)
 */
export async function finalizeScheduledPublish(
  job: AutopilotJobInternal,
  videoJobId: string,
  script: string,
  durationSeconds?: number
): Promise<void> {
  const plan = job.publishPlan
  if (!plan) return

  const publish = job.publish ?? { status: 'pending' as const, scheduledAt: plan.scheduledAt }
  job.publish = publish

  try {
    // ── 0 — sanity: the finished video must exist on disk ──
    const sourcePath = getVideoOutputPath(videoJobId)
    if (!fs.existsSync(sourcePath) || fs.statSync(sourcePath).size < 1024) {
      throw new Error('Finished video file not found on disk — cannot schedule the upload.')
    }

    // ── 0b — the OWNER's channel must be connected (their OWN credentials) ──
    const yt = await db.youtubeSettings.findUnique({ where: { userId: job.userId } })
    if (!yt) {
      throw new Error(
        'Your YouTube channel is not connected — the finished video stays in your Projects, and you can upload it manually any time (YouTube Connect page).'
      )
    }

    // ── 1 — AI SEO pack (LLM, direct server call; the OWNER's Groq key) ──
    publish.status = 'seo'
    logOfficeEvent(job, 'publish', 'handoff', 'Final cut handed to the publisher')
    logOfficeEvent(job, 'publish', 'start', 'Writing the title, description & tags (SEO pack)')
    const primarySubject = primarySubjectOf(job)
    const { pack, scores } = await buildYoutubeSeoPack({
      script: script.slice(0, 40_000),
      ...(durationSeconds ? { durationSeconds } : {}),
      ownerUserId: job.userId,
      ...(primarySubject ? { primarySubject } : {})
    })
    publish.title = pack.title
    // The completed run keeps the FULL package (rules #21-27): title,
    // description, tags, chapters + the INTERNAL quality scores — available
    // in the deliverable UI regardless of how the upload itself goes.
    job.artifacts.seoPackage = {
      status: 'ready',
      generatedAt: Date.now(),
      source: 'llm',
      ...(primarySubject ? { primarySubject } : {}),
      title: pack.title,
      description: pack.description,
      tags: pack.tags,
      hashtags: pack.hashtags,
      chapters: pack.chapters,
      categoryId: pack.categoryId,
      thumbnailText: pack.thumbnailText,
      scores,
      published: true,
      reason: 'Upload scheduled — package generated during publish preparation.'
    }

    // ── 2 — viral thumbnail (V2: composed from the run's REAL assets,
    //      best-effort — a failure never blocks the upload) ──
    publish.status = 'thumbnail'
    logOfficeEvent(job, 'publish', 'info', 'Painting the viral thumbnail')
    let thumbnailPath: string | null = null
    try {
      const thumb = await generateViralThumbnail({
        videoJobId,
        text: pack.thumbnailText,
        concept: pack.thumbnailConcept,
        assetPaths: realImageAssetsOf(job),
        primarySubject: primarySubject ?? undefined,
        curiosity: pack.thumbnailCuriosity
      })
      const resolved = path.resolve(thumb.path)
      if (
        resolved.startsWith(THUMBNAIL_ROOT + path.sep) &&
        fs.existsSync(resolved) &&
        fs.statSync(resolved).size > 1024
      ) {
        thumbnailPath = resolved
        // The deliverable UI serves this exact file.
        if (job.artifacts.seoPackage) {
          job.artifacts.seoPackage.thumbnailUrl = thumb.url
          job.artifacts.seoPackage.thumbnailVersion = thumb.version
          job.artifacts.seoPackage.thumbnailPath = resolved
        }
      }
    } catch (err) {
      console.warn(
        `[autopilot ${job.id}] thumbnail generation failed (upload will go without a custom thumbnail): ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }

    // ── 3 — persist the video beyond /tmp (long-future schedules) ──
    publish.status = 'thumbnail'
    const persistedPath = path.join(PERSISTED_VIDEO_ROOT, videoJobId, 'output.mp4')
    fs.mkdirSync(path.dirname(persistedPath), { recursive: true })
    fs.copyFileSync(sourcePath, persistedPath)

    // ── 4 — the ScheduledUpload row (SQLite; picked up at the exact time) ──
    // The row carries the OWNER — the scheduler uploads it with THAT user's
    // connected channel credentials, and the history lists it only for them.
    publish.status = 'scheduled'
    const VALID_CATEGORY_IDS = new Set([
      '1', '2', '10', '15', '17', '19', '20', '22', '23', '24', '25', '26', '27', '28', '29'
    ])
    const row = await db.scheduledUpload.create({
      data: {
        userId: job.userId,
        videoJobId,
        filePath: persistedPath,
        variant: 'original',
        title: pack.title.slice(0, 100),
        description: pack.description.slice(0, 4900),
        tags: pack.tags.join(', ').slice(0, 300),
        privacy: plan.privacy,
        categoryId: VALID_CATEGORY_IDS.has(String(pack.categoryId))
          ? String(pack.categoryId)
          : '27',
        thumbnailPath,
        scheduledAt: new Date(plan.scheduledAt),
        status: 'pending'
      }
    })
    publish.uploadId = row.id
    logOfficeEvent(
      job,
      'publish',
      'done',
      `Upload booked — the server posts it at the exact scheduled time (${new Date(
        plan.scheduledAt
      ).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })})`
    )
    // AUDIT fix (D3): the run's publish state (status/uploadId/title) was
    // only mutated in MEMORY — a restart (routine on this box) lost it and
    // ?list=1 then showed publishStatus: null forever, diverging from the
    // ScheduledUpload row. Persist at every terminal transition.
    await persistRunNow(job)

    const when = new Date(plan.scheduledAt).toISOString()
    console.log(
      `[autopilot ${job.id}] PUBLISH SCHEDULED — "${pack.title}" → ${when} (${plan.privacy}, thumbnail ${
        thumbnailPath ? 'included' : 'skipped'
      }) — SQLite row ${row.id}; upload fires server-side, no browser needed.`
    )
  } catch (err) {
    publish.status = 'failed'
    publish.error = err instanceof Error ? err.message : String(err)
    logOfficeEvent(
      job,
      'publish',
      'error',
      `Could not book the upload — ${publish.error} (the finished video is still downloadable)`
    )
    console.error(`[autopilot ${job.id}] publish finalize FAILED: ${publish.error}`)
    // AUDIT fix (D3): failures must survive restarts too — otherwise the
    // morning-after view silently forgets the publish ever failed.
    try {
      await persistRunNow(job)
    } catch {
      /* best-effort — the run itself already succeeded */
    }
  }
}

/**
 * THE ALWAYS-RUN COMPLETION PACKAGE (production rules #17-27).
 *
 * After ALL scenes are rendered and the complete video exists, the system
 * performs the final publishing check:
 *
 *   - Is the YouTube channel connected? Has the video actually been uploaded
 *     or scheduled? (A successful RENDER never implies a successful PUBLISH —
 *     the real ScheduledUpload state decides.)
 *   - If YES → the scheduled flow already stored the package; nothing to do.
 *   - If NO  → the system DOES NOT stop, DOES NOT show an incomplete project,
 *     and NEVER requires the user to connect YouTube first. Instead it
 *     AUTOMATICALLY generates the complete YouTube SEO package — title,
 *     description, tags, and a thumbnail designed around the video's PRIMARY
 *     subject — each carrying an INTERNAL quality score (measurable criteria,
 *     never a claimed real-world YouTube score). The user never has to ask.
 *
 * NEVER throws: failures land on job.artifacts.seoPackage.status = 'failed'.
 */
export async function ensureCompletionPackage(
  job: AutopilotJobInternal,
  videoJobId: string,
  script: string,
  durationSeconds?: number
): Promise<void> {
  try {
    // Already delivered (the scheduled-publish flow stores its own copy).
    if (job.artifacts.seoPackage?.status === 'ready') return
    // A successful schedule owns the pack path (finalizeScheduledPublish).
    if (job.publish?.status === 'scheduled' || job.publish?.status === 'seo' || job.publish?.status === 'thumbnail') {
      return
    }

    job.artifacts.seoPackage = { status: 'pending' }
    logOfficeEvent(job, 'publish', 'start', 'Preparing the complete YouTube package (title, description, tags, thumbnail)')

    const primarySubject = primarySubjectOf(job)
    const { pack, source, scores } = await buildYoutubeSeoPack({
      script: script.slice(0, 40_000),
      ...(durationSeconds ? { durationSeconds } : {}),
      ownerUserId: job.userId,
      ...(primarySubject ? { primarySubject } : {})
    })

    // ── the actual publishing state, verified — not assumed (rule #18) ──
    const yt = await db.youtubeSettings.findUnique({ where: { userId: job.userId } }).catch(() => null)
    const connected = Boolean(yt)
    const reason = connected
      ? 'Channel connected but no upload/schedule was configured — everything below is ready to paste into YouTube.'
      : 'YouTube channel not connected — no upload was attempted. Everything below is ready to paste into YouTube.'

    const seo = {
      // Stay 'pending' until the thumbnail below resolves (success OR
      // failure) — the UI polls until 'ready', and a package that flips
      // ready BEFORE its thumbnail lands would freeze the last poll showing
      // "Thumbnail unavailable" forever.
      status: 'pending' as 'pending' | 'ready',
      generatedAt: Date.now(),
      source,
      ...(primarySubject ? { primarySubject } : {}),
      title: pack.title,
      description: pack.description,
      tags: pack.tags,
      hashtags: pack.hashtags,
      chapters: pack.chapters,
      categoryId: pack.categoryId,
      thumbnailText: pack.thumbnailText,
      scores,
      published: false,
      reason
    }
    job.artifacts.seoPackage = seo

    // ── THUMBNAIL (rules #24-25 — one of the most important outputs) ──
    // Designed around the PRIMARY subject (a Ronaldo documentary gets a
    // Ronaldo-dominant thumbnail — never a random frame or a bus). Best
    // effort: a missing thumbnail never fails the package.
    let withThumb: typeof seo & { thumbnailUrl?: string; thumbnailVersion?: string; thumbnailPath?: string } = seo
    try {
      const thumb = await generateViralThumbnail({
        videoJobId,
        text: pack.thumbnailText,
        concept: pack.thumbnailConcept,
        assetPaths: realImageAssetsOf(job),
        primarySubject: primarySubject ?? undefined,
        curiosity: pack.thumbnailCuriosity
      })
      const resolved = path.resolve(thumb.path)
      if (
        resolved.startsWith(THUMBNAIL_ROOT + path.sep) &&
        fs.existsSync(resolved) &&
        fs.statSync(resolved).size > 1024
      ) {
        withThumb = {
          ...seo,
          thumbnailUrl: thumb.url,
          thumbnailVersion: thumb.version,
          thumbnailPath: resolved
        }
      }
    } catch (err) {
      console.warn(
        `[autopilot ${job.id}] completion-package thumbnail failed (package delivered without one): ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }

    // ── flip to READY only now — the thumbnail (or its honest absence) is
    // final, so the UI's last poll sees the complete deliverable. ──
    job.artifacts.seoPackage = { ...withThumb, status: 'ready' }

    logOfficeEvent(
      job,
      'publish',
      'done',
      connected
        ? 'Video complete — not uploaded/scheduled. The full YouTube SEO package is ready (copy any piece, or upload from here).'
        : 'Video complete — YouTube not connected, so no upload was attempted. The full YouTube package (title · description · tags · thumbnail) is ready.'
    )
    await persistRunNow(job)
    console.log(
      `[autopilot ${job.id}] COMPLETION PACKAGE ready (${connected ? 'channel connected, not scheduled' : 'channel not connected'}) — ` +
        `title(${scores.title}) desc(${scores.description}) tags(${scores.tags}) thumb(${scores.thumbnail}) internal scores — ` +
        `${primarySubject ? `subject: ${primarySubject}; ` : ''}${job.artifacts.seoPackage.thumbnailUrl ? 'thumbnail included' : 'no thumbnail'}`
    )
  } catch (err) {
    job.artifacts.seoPackage = {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err)
    }
    logOfficeEvent(
      job,
      'publish',
      'error',
      `The YouTube package could not be generated — ${job.artifacts.seoPackage.error} (the finished video is still downloadable)`
    )
    try {
      await persistRunNow(job)
    } catch {
      /* best-effort */
    }
  }
}
