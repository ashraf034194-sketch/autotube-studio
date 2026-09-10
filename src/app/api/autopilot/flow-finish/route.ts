import { NextRequest, NextResponse } from 'next/server'
import { UNAUTHORIZED_JSON } from '@/lib/auth'
import { resolveCallerUserId } from '@/lib/autopilot/internal'
import { finalizeFlowImages, getFlowImageJob } from '@/app/api/images/route'
import { startSearchAuto, getSearchAutoRun } from '@/lib/autopilot/search-auto'
import {
  beginStage,
  cleanupExpiredAutopilotJobs,
  finishStage,
  getAutopilotJob,
  runVideoStage
} from '@/lib/autopilot/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/autopilot/flow-finish — close the Google Flow handoff and resume
 * the pipeline.
 *
 * Called by the frontend's "Assemble video" button once the user has uploaded
 * at least one image. Compacts the uploaded images to a gap-free 0..N-1
 * sequence (the video pipeline reads {index}.jpg for i < imageCount), marks
 * the image job done, then fires stage 5 (video assembly) in the background —
 * exactly as the pre-handoff autopilot would have.
 */
export async function POST(req: NextRequest) {
  // Per-account: only the run's owner can finish the handoff. Owner id can
  // arrive via the INTERNAL orchestrator header (the search engine's
  // auto-finish calls this route server-side with x-autotube-owner — the
  // header-less requireUserId() 401'd those calls and killed the hands-off
  // pipeline at the exact "images done → assemble" handoff) or the session.
  const userId = await resolveCallerUserId(req)
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredAutopilotJobs()

  let body: { autopilotId?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  if (!body.autopilotId) {
    return NextResponse.json({ error: 'Missing autopilotId.' }, { status: 400 })
  }

  const job = getAutopilotJob(body.autopilotId)
  if (!job || job.userId !== userId) {
    return NextResponse.json({ error: 'Autopilot run not found (it may have expired).' }, { status: 404 })
  }
  if (job.status !== 'awaiting_images') {
    return NextResponse.json(
      { error: `This run is not waiting for uploads (status: ${job.status}).` },
      { status: 409 }
    )
  }
  if (!job.live.images.jobId) {
    return NextResponse.json({ error: 'This run has no image job.' }, { status: 400 })
  }

  // Finalize the handoff — STRICT: every slot must hold its OWN unique
  // image (RULE: no asset is ever repeated across slots — no neighbor-copy
  // fills). Missing slots produce an honest shortfall error; for search-mode
  // runs the fetch engine is automatically re-kicked to fill them (an
  // approved search strategy); flow-mode runs surface the shortfall to the
  // user (strict AI mode — no silent photo fallback).
  const res = finalizeFlowImages(job.live.images.jobId)
  if (!res.ok || !res.total) {
    const missing = res.missingSlots ?? []
    if (missing.length > 0) {
      const imageJobMode = getFlowImageJob(job.live.images.jobId)?.mode
      if (imageJobMode === 'search' || job.settings.imageSource === 'search') {
        // Approved fallback strategy: re-kick the real-photo engine to fill
        // the missing slots (it resumes exactly at the pending slots — no
        // regeneration of completed assets).
        const already =
          getSearchAutoRun(job.id)?.status === 'running' ||
          getSearchAutoRun(job.id)?.status === 'starting'
        const kick = already ? { ok: true, alreadyRunning: true } : await startSearchAuto(job.id)
        job.live.images.error = undefined
        job.live.images.currentLabel =
          `${res.error} The fetch engine ${kick.ok ? 'is filling the missing slots (no restart — completed images are kept)' : 'could not be restarted'} — retrying…`
        return NextResponse.json(
          { error: res.error, missingSlots: missing, engineRetry: kick.ok },
          { status: 409 }
        )
      }
    }
    return NextResponse.json({ error: res.error, missingSlots: missing }, { status: 400 })
  }
  const total = res.total

  // Mirror the finalized image job onto the autopilot's live state.
  const imageJob = getFlowImageJob(job.live.images.jobId)
  if (imageJob) {
    job.live.images.status = imageJob.status
    job.live.images.source = imageJob.mode === 'search' ? 'search' : 'flow'
    job.live.images.total = imageJob.total
    job.live.images.completed = imageJob.completed
    job.live.images.failed = imageJob.failed
    job.live.images.progress = 100
    job.live.images.currentLabel = imageJob.currentLabel ?? null
    job.live.images.slots = imageJob.slots.map((s) => ({
      index: s.index,
      status: s.status,
      chunkText: s.chunkText,
      error: s.error
    }))
  }
  job.artifacts.imageCount = total

  // TRUTHFUL LABEL: the label reflects the ACTUAL image source — the
  // imageJob's live mode, not the run's original setting. mode 'search' →
  // real photos; mode 'flow' (manual upload or bridge) → Google Flow
  // handoff. (Slots are never filled by copying a neighbor's photo.)
  const actualMode = imageJob?.mode ?? job.settings.imageSource
  finishStage(
    job,
    'images',
    actualMode === 'search'
      ? `${total} unique real photos ready (every slot filled, no repeats).`
      : `${total}/${total} unique images received — handoff complete.`
  )

  // Back to 'running' and fire stage 5 in the background (fire-and-forget —
  // the browser keeps polling GET /api/autopilot?id=).
  job.status = 'running'
  beginStage(job, 'video', 'Preparing clips, captions and music…')
  void runVideoStage(job)

  console.log(
    `[autopilot ${job.id}] FLOW HANDOFF FINISHED — ${total} images, video assembly resuming (run back to 'running')`
  )

  return NextResponse.json({ ok: true, imageCount: total })
}
