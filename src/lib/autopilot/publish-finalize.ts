// ── AutoTube — post-completion publish finalize ───────────────────────────────
//
// Runs server-side (fire-and-forget) the moment a run WITH a pre-set publish
// plan finishes its video. The user may have already closed the browser /
// shut their laptop — nothing here needs a browser:
//
//   1. AI SEO pack   — title, description with ⏱ chapters, tags, category
//                      (buildYoutubeSeoPack — direct call, no gateway, no
//                      timeouts; falls back to a local pack if the LLM is slow)
//   2. Viral thumbnail — AI background + giant ALL-CAPS overlay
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
    const { pack } = await buildYoutubeSeoPack({
      script: script.slice(0, 40_000),
      ...(durationSeconds ? { durationSeconds } : {}),
      ownerUserId: job.userId
    })
    publish.title = pack.title

    // ── 2 — viral thumbnail (AI image, direct call — best-effort) ──
    publish.status = 'thumbnail'
    logOfficeEvent(job, 'publish', 'info', 'Painting the viral thumbnail')
    let thumbnailPath: string | null = null
    try {
      const thumb = await generateViralThumbnail({
        videoJobId,
        text: pack.thumbnailText,
        concept: pack.thumbnailConcept
      })
      const resolved = path.resolve(thumb.path)
      if (
        resolved.startsWith(THUMBNAIL_ROOT + path.sep) &&
        fs.existsSync(resolved) &&
        fs.statSync(resolved).size > 1024
      ) {
        thumbnailPath = resolved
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
