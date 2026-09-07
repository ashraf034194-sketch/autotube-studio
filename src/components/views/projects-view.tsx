'use client'

/**
 * "Recent Projects" — the dedicated page where the user's projects live:
 * live autopilot runs (in-memory), finished videos still in memory, and the
 * persistent upload history (ScheduledUpload rows). The richer, full-page
 * sibling of the dashboard's compact "Your videos" box: stats row + a
 * naturally-scrolling card grid (no inner scroll box) + manual refresh.
 *
 * Data: GET /api/autopilot?list=1 (25 newest in-memory runs) merged with
 * GET /api/youtube/history (20 newest ScheduledUpload rows) — same merge +
 * dedup policy the dashboard feed uses (documented below at the merge).
 */

import { useCallback, useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import {
  CalendarClock,
  Clapperboard,
  ExternalLink,
  Eye,
  FolderOpen,
  Loader2,
  Play,
  RefreshCw,
  Youtube
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import { runStatusLabel, type RunInfo } from '@/lib/ui/run-store'
import type { AppPage } from '@/lib/ui/pages'

// ── localStorage contract with the build page (Task 2-b) ────────────────────
// The build page reads the run it should show from this key. We set it right
// before navigating to 'build'; the build page 404-honestly handles expired
// runs. Try/catch — private-mode storage failures must not break navigation.
const BUILD_RUN_KEY = 'autotube.build.runId'

function openBuildPage(runId: string, onNavigate: (page: AppPage) => void): void {
  try {
    window.localStorage.setItem(BUILD_RUN_KEY, runId)
  } catch {
    /* storage unavailable — the build page falls back to its own honest state */
  }
  onNavigate('build')
}

// ── Upload → run resolution (task fix-2b, FIX 1) ─────────────────────────────
// Scheduled-upload rows historically only carried the video-ASSEMBLY job id,
// which is NOT an autopilot run id — the build page then 404'd and showed a
// dead "That build expired" card. Resolve the real autopilot run first:
//   1. the row's own autopilotId when the backend provides it;
//   2. otherwise the GET /api/autopilot?byVideoJobId= lookup (returns the same
//      snapshot JSON as ?id= — handle BOTH the flat and { run: … } shapes
//      defensively);
//   3. legacy fallback: the old videoJobId pointer (build page stays honest
//      about it if it 404s).
async function openUploadBuildPage(
  upload: UploadFeedRow,
  onNavigate: (page: AppPage) => void
): Promise<void> {
  if (upload.autopilotId) {
    openBuildPage(upload.autopilotId, onNavigate)
    return
  }
  if (upload.videoJobId) {
    try {
      const res = await fetch(
        `/api/autopilot?byVideoJobId=${encodeURIComponent(upload.videoJobId)}`,
        { cache: 'no-store' }
      )
      if (res.ok) {
        const data = (await res.json()) as { id?: string; run?: { id?: string } }
        const runId = data.run?.id ?? data.id
        if (runId) {
          openBuildPage(runId, onNavigate)
          return
        }
      }
    } catch {
      /* offline / route not deployed yet — fall through to the legacy pointer */
    }
    openBuildPage(upload.videoJobId, onNavigate)
  }
}

// ── feed row shapes (1:1 with the two endpoints) ────────────────────────────

/** One in-memory run row from GET /api/autopilot?list=1 (see that route). */
interface RunFeedRow {
  id: string
  status: RunInfo['status']
  imageSource: string
  createdAt: number
  doneAt: number | null
  stageLabel: string | null
  imagesCompleted: number
  imagesTotal: number
  error: string | null
  videoUrl: string | null
  videoJobId: string | null
  publishStatus: string | null
  publishTitle: string | null
  uploadId: string | null
  youtubeUrl: string | null
}

/** One ScheduledUpload row from GET /api/youtube/history. */
interface UploadFeedRow {
  id: string
  videoJobId: string
  /** The autopilot run that produced this upload (newer backend rows).
   *  Absent/null on legacy rows — openUploadBuildPage then resolves it via
   *  the ?byVideoJobId lookup. */
  autopilotId?: string | null
  title: string
  status: string
  privacy: string
  youtubeUrl: string | null
  thumbnailUrl: string | null
  createdAt: string
  uploadedAt: string | null
  scheduledAt: string
  error: string | null
}

function fmtVideoDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    })
  } catch {
    return iso
  }
}

/** Compact day stamp for run titles ("AutoTube video · Mar 5, 2025"). */
function fmtDay(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    })
  } catch {
    return new Date(ms).toDateString()
  }
}

/** Badge style for a run status ('making…' neon look while it works).
 *  FIX 12-adjacent honesty: waiting_quota is amber (sleeping), never red. */
function runBadgeClass(status: RunInfo['status']): string {
  if (status === 'running' || status === 'awaiting_images') {
    return 'border-neon/30 bg-neon/10 text-neon'
  }
  if (status === 'waiting_quota') {
    return 'border-amber-500/30 bg-amber-500/10 text-amber-500'
  }
  if (status === 'completed') return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
  return 'border-destructive/30 bg-destructive/10 text-destructive'
}

const UPLOAD_BADGES: Record<string, { label: string; className: string }> = {
  done: { label: 'Published', className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500' },
  error: { label: 'Failed', className: 'border-destructive/30 bg-destructive/10 text-destructive' },
  pending: { label: 'Scheduled', className: 'border-neon/30 bg-neon/10 text-neon' },
  uploading: { label: 'Uploading', className: 'border-neon/30 bg-neon/10 text-neon' },
  canceled: { label: 'Canceled', className: 'border-muted-foreground/30 text-muted-foreground' }
}

/** Thumbnail with a graceful gradient fallback (missing/deleted files). */
function ProjectThumb({ url, title, icon }: { url: string | null; title: string; icon: 'youtube' | 'clapper' }) {
  const [broken, setBroken] = useState(false)
  if (!url || broken) {
    const Icon = icon === 'youtube' ? Youtube : Clapperboard
    return (
      <div
        role="img"
        aria-label={`${title} — no thumbnail available`}
        className="flex aspect-video w-full items-center justify-center rounded-md border border-neon/15 bg-gradient-to-br from-neon/15 via-card to-card"
      >
        <Icon className="h-6 w-6 text-neon/60" aria-hidden="true" />
      </div>
    )
  }
  return (
    <img
      src={url}
      alt={`${title} thumbnail`}
      className="aspect-video w-full rounded-md border border-neon/15 object-cover"
      loading="lazy"
      onError={() => setBroken(true)}
    />
  )
}

/** Live run thumbnail: gradient placeholder + pulsing "making…" overlay. */
function RunThumb({ live, title }: { live: boolean; title: string }) {
  return (
    <div className="relative">
      <div
        role="img"
        aria-label={live ? `${title} — thumbnail being generated` : `${title} — no thumbnail available`}
        className="flex aspect-video w-full items-center justify-center rounded-md border border-neon/15 bg-gradient-to-br from-neon/15 via-card to-card"
      >
        <Clapperboard className="h-6 w-6 text-neon/60" aria-hidden="true" />
      </div>
      {live && (
        <div className="absolute inset-0 flex items-center justify-center rounded-md bg-background/55">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-neon/40 bg-neon/15 px-2.5 py-1 text-[11px] font-semibold text-neon">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-neon" aria-hidden="true" />
            making…
          </span>
        </div>
      )}
    </div>
  )
}

// ── the page ────────────────────────────────────────────────────────────────

export function ProjectsView({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  const [runRows, setRunRows] = useState<RunFeedRow[] | null>(null)
  const [uploadRows, setUploadRows] = useState<UploadFeedRow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const refresh = useCallback(async () => {
    let anyFail = false
    try {
      const [rRes, uRes] = await Promise.all([
        fetch('/api/autopilot?list=1', { cache: 'no-store' }),
        fetch('/api/youtube/history', { cache: 'no-store' })
      ])
      if (rRes.ok) {
        const data = (await rRes.json()) as { ok?: boolean; runs?: RunFeedRow[] }
        setRunRows(data.runs ?? [])
      } else {
        anyFail = true
        // Stop the skeletons from hanging forever; keep whatever we had.
        setRunRows((prev) => prev ?? [])
      }
      if (uRes.ok) {
        const data = (await uRes.json()) as { ok?: boolean; uploads?: UploadFeedRow[] }
        setUploadRows(data.uploads ?? [])
      } else {
        anyFail = true
        setUploadRows((prev) => prev ?? [])
      }
    } catch {
      anyFail = true
      setRunRows((prev) => prev ?? [])
      setUploadRows((prev) => prev ?? [])
    }
    setLoadError(anyFail ? 'Some projects could not load — press Refresh to try again.' : null)
  }, [])

  // One-shot on mount. Scheduled as a callback (NOT called directly in the
  // effect body): react-hooks/set-state-in-effect flags known setState
  // callers invoked synchronously in an effect — the interval callbacks
  // below are safe for the same reason.
  useEffect(() => {
    const id = setTimeout(() => void refresh(), 0)
    return () => clearTimeout(id)
  }, [refresh])

  // Refresh every 10s ONLY while at least one in-memory run is live.
  // FIX 12: 'waiting_quota' counts as live — a sleeping run can wake up any
  // moment, so the feed must keep updating overnight.
  const feedLive = (runRows ?? []).some(
    (r) =>
      r.status === 'running' ||
      r.status === 'awaiting_images' ||
      r.status === 'waiting_quota'
  )
  useEffect(() => {
    if (!feedLive) return
    const id = setInterval(() => void refresh(), 10_000)
    return () => clearInterval(id)
  }, [feedLive, refresh])

  // Manual refresh — a small spin state, minimum 400ms so the click always
  // reads as feedback (a <50ms local response looks like a dead button).
  const onManualRefresh = useCallback(async () => {
    setRefreshing(true)
    const started = Date.now()
    try {
      await refresh()
    } finally {
      const wait = 400 - (Date.now() - started)
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      setRefreshing(false)
    }
  }, [refresh])

  const loading = runRows === null || uploadRows === null

  // DEDUP POLICY (same documented choice as the dashboard feed): a run whose
  // status is 'completed' AND whose videoJobId matches a DONE upload row in
  // the SAME fetch pair is skipped — the upload card already shows that video
  // richer (YouTube link, thumbnail, publish date). Live / failed runs, and
  // completed runs whose video has no done upload yet, stay — honest, no
  // data loss. When the ids can't be matched (run expired from memory /
  // upload from another session), both entries show side by side.
  const doneVideoJobIds = new Set(
    (uploadRows ?? []).filter((u) => u.status === 'done').map((u) => u.videoJobId)
  )
  const feed = loading
    ? []
    : (
        [
          ...(runRows ?? [])
            .filter(
              (r) => !(r.status === 'completed' && r.videoJobId && doneVideoJobIds.has(r.videoJobId))
            )
            .map((r) => ({ source: 'run' as const, key: `run-${r.id}`, at: r.createdAt, run: r })),
          ...(uploadRows ?? []).map((u) => ({
            source: 'upload' as const,
            key: `upload-${u.id}`,
            at: new Date(u.createdAt).getTime(),
            upload: u
          }))
        ] as Array<
          | { source: 'run'; key: string; at: number; run: RunFeedRow }
          | { source: 'upload'; key: string; at: number; upload: UploadFeedRow }
        >
      ).sort((a, b) => b.at - a.at)

  // Stats — derived from the merged feed (after dedup) so the numbers always
  // match exactly what the grid below shows.
  const totalProjects = feed.length
  const publishedCount = feed.filter((item) =>
    item.source === 'upload'
      ? item.upload.status === 'done'
      : item.run.publishStatus === 'done'
  ).length
  const scheduledCount = feed.filter((item) =>
    item.source === 'upload'
      ? item.upload.status === 'pending' || item.upload.status === 'uploading'
      : item.run.publishStatus === 'pending'
  ).length

  const stats: { icon: typeof FolderOpen; label: string; value: number }[] = [
    { icon: FolderOpen, label: 'Projects shown', value: totalProjects },
    { icon: Youtube, label: 'Videos published', value: publishedCount },
    { icon: CalendarClock, label: 'Scheduled & pending', value: scheduledCount }
  ]

  return (
    <div className="space-y-6">
      {/* ── Heading ── */}
      <motion.section
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        aria-labelledby="projects-heading"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="neon-glow flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-neon/40 bg-neon/10">
              <FolderOpen className="h-5 w-5 text-neon" aria-hidden="true" />
            </span>
            <div>
              <h2 id="projects-heading" className="text-2xl font-bold tracking-tight sm:text-3xl">
                Recent <span className="neon-text">Projects</span>
              </h2>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                Every video you&apos;ve made — live builds, finished videos, and uploads.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            {feedLive && (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-neon"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                Updating live
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={() => void onManualRefresh()}
              className="h-9 border-neon/40 text-neon hover:bg-neon/10"
            >
              <RefreshCw
                className={`mr-1.5 h-4 w-4 ${refreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              Refresh
            </Button>
          </div>
        </div>
      </motion.section>

      {/* ── Stats ── */}
      <motion.section
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.06 }}
        aria-label="Project statistics"
      >
        <div className="grid grid-cols-3 gap-3 sm:gap-4">
          {stats.map((stat) => (
            <Card key={stat.label} className="border-neon/15">
              <CardContent className="flex items-center gap-2.5 p-3 sm:gap-3 sm:p-4">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-neon/25 bg-neon/10 sm:h-9 sm:w-9">
                  <stat.icon className="h-4 w-4 text-neon" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  {loading ? (
                    <Skeleton className="h-6 w-10" aria-label="Loading count" />
                  ) : (
                    <p className="text-lg font-bold leading-none tabular-nums sm:text-xl">
                      <span className="sr-only">{stat.label}: </span>
                      {stat.value}
                    </p>
                  )}
                  <p className="mt-1 truncate text-[11px] text-muted-foreground sm:text-xs">
                    {stat.label}
                  </p>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </motion.section>

      {loadError && !loading && (
        <p role="status" className="text-xs text-destructive">
          {loadError}
        </p>
      )}

      {/* ── Project grid ── */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.12 }}
        aria-label="Your projects"
      >
        {loading ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Card key={i}>
                <CardHeader className="pb-2">
                  <Skeleton className="mb-2 aspect-video w-full" />
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-3.5 w-1/2" />
                </CardHeader>
                <CardContent className="pt-0">
                  <Skeleton className="h-8 w-full" />
                </CardContent>
              </Card>
            ))}
          </div>
        ) : feed.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center gap-3 p-6 text-center sm:p-8">
              <span className="flex h-12 w-12 items-center justify-center rounded-xl border border-neon/25 bg-neon/10">
                <Clapperboard className="h-6 w-6 text-neon" aria-hidden="true" />
              </span>
              <div>
                <p className="text-sm font-semibold">No projects yet</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  No projects yet — your videos will collect here.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                className="neon-glow"
                onClick={() => onNavigate('create')}
              >
                <Play className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Start a video
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {feed.map((item) =>
              item.source === 'run' ? (
                <RunProjectCard key={item.key} run={item.run} onNavigate={onNavigate} />
              ) : (
                <UploadProjectCard key={item.key} upload={item.upload} onNavigate={onNavigate} />
              )
            )}
          </div>
        )}
      </motion.section>
    </div>
  )
}

/** A live/recent in-memory run — progress, stage and a jump into the build. */
function RunProjectCard({
  run,
  onNavigate
}: {
  run: RunFeedRow
  onNavigate: (page: AppPage) => void
}) {
  const live = run.status === 'running' || run.status === 'awaiting_images'
  const title = run.publishTitle ?? `AutoTube video · ${fmtDay(run.createdAt)}`
  const imgPct =
    run.imagesTotal > 0 ? Math.round((run.imagesCompleted / run.imagesTotal) * 100) : null
  const when = `Created ${fmtVideoDate(new Date(run.createdAt).toISOString())}`

  return (
    <Card className="flex flex-col">
      <CardHeader className="pb-3">
        <div className="mb-2">
          <RunThumb live={live} title={title} />
        </div>
        <CardTitle className="line-clamp-2 text-sm" title={title}>
          {title}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className={runBadgeClass(run.status)}>
            {live && (
              <span
                className="mr-1 h-1.5 w-1.5 animate-pulse rounded-full bg-neon"
                aria-hidden="true"
              />
            )}
            {runStatusLabel(run.status)}
          </Badge>
          <span className="text-xs capitalize text-muted-foreground">
            {run.imageSource === 'search' ? 'Google Images' : 'Flow Studio'}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">{when}</p>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3 pt-0">
        {imgPct !== null && (
          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
              <span>Images</span>
              <span className="tabular-nums">
                {run.imagesCompleted}/{run.imagesTotal} images
              </span>
            </div>
            <Progress
              value={imgPct}
              aria-label={`Images generated: ${run.imagesCompleted} of ${run.imagesTotal}`}
            />
          </div>
        )}
        {run.stageLabel && (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {run.stageLabel}
          </p>
        )}
        {run.status === 'failed' && run.error && (
          <p className="line-clamp-2 text-xs text-destructive">{run.error}</p>
        )}
        <div className="mt-auto flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="neon-glow h-9"
            onClick={() => openBuildPage(run.id, onNavigate)}
          >
            {live ? (
              <>
                <Eye className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Watch build
              </>
            ) : (
              <>
                <FolderOpen className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Open project
              </>
            )}
          </Button>
          {run.youtubeUrl && (
            <Button
              asChild
              size="sm"
              variant="ghost"
              className="h-9 text-neon hover:bg-neon/10"
            >
              <a href={run.youtubeUrl} target="_blank" rel="noreferrer">
                <Youtube className="mr-1.5 h-4 w-4" aria-hidden="true" />
                <span className="sr-only">{title} — </span>Open on YouTube
              </a>
            </Button>
          )}
          {run.videoUrl && (
            <Button
              asChild
              size="sm"
              variant="ghost"
              className="h-9 text-neon hover:bg-neon/10"
            >
              <a href={run.videoUrl} target="_blank" rel="noreferrer">
                <ExternalLink className="mr-1.5 h-4 w-4" aria-hidden="true" />
                <span className="sr-only">{title} — </span>Open MP4
              </a>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

/** A published/scheduled upload — thumbnail, YouTube link, dates and build. */
function UploadProjectCard({
  upload,
  onNavigate
}: {
  upload: UploadFeedRow
  onNavigate: (page: AppPage) => void
}) {
  // FIX 1: resolving the real run behind the row is async (the byVideoJobId
  // lookup) — show a spinner on the button while that resolves so the click
  // never reads as dead.
  const [resolving, setResolving] = useState(false)
  const badge =
    UPLOAD_BADGES[upload.status] ??
    ({ label: upload.status, className: 'border-neon/25 text-neon' } as const)
  const title = upload.title || 'Untitled video'
  const when =
    upload.status === 'done' && upload.uploadedAt
      ? `Uploaded ${fmtVideoDate(upload.uploadedAt)}`
      : upload.status === 'pending' || upload.status === 'uploading'
        ? `Scheduled for ${fmtVideoDate(upload.scheduledAt)}`
        : `Created ${fmtVideoDate(upload.createdAt)}`

  return (
    <Card className="flex flex-col">
      <CardHeader className="pb-3">
        <div className="mb-2">
          <ProjectThumb url={upload.thumbnailUrl} title={title} icon="youtube" />
        </div>
        <CardTitle className="line-clamp-2 text-sm" title={title}>
          {title}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className={badge.className}>
            {badge.label}
          </Badge>
          <span className="text-xs capitalize text-muted-foreground">{upload.privacy}</span>
        </div>
        <p className="text-xs text-muted-foreground">{when}</p>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-2 pt-0">
        {upload.status === 'error' && upload.error && (
          <p className="line-clamp-2 text-xs text-destructive">{upload.error}</p>
        )}
        <div className="mt-auto flex flex-wrap items-center gap-2">
          {upload.videoJobId && (
            <Button
              type="button"
              size="sm"
              className="neon-glow h-9"
              disabled={resolving}
              onClick={() => {
                setResolving(true)
                void openUploadBuildPage(upload, onNavigate).finally(() => setResolving(false))
              }}
            >
              {resolving ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <FolderOpen className="mr-1.5 h-4 w-4" aria-hidden="true" />
              )}
              Open project
            </Button>
          )}
          {upload.youtubeUrl && (
            <Button
              asChild
              size="sm"
              variant="ghost"
              className="h-9 text-neon hover:bg-neon/10"
            >
              <a href={upload.youtubeUrl} target="_blank" rel="noreferrer">
                <Youtube className="mr-1.5 h-4 w-4" aria-hidden="true" />
                <span className="sr-only">{title} — </span>Open on YouTube
              </a>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
