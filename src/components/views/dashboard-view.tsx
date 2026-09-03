'use client'

import { useCallback, useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import {
  ArrowRight,
  BookOpen,
  CalendarClock,
  Check,
  Clapperboard,
  Eye,
  ExternalLink,
  ImageIcon,
  Loader2,
  Mic,
  Palette,
  Play,
  ShieldCheck,
  WandSparkles,
  XCircle,
  Youtube
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import { subscribeRun, type RunInfo, runStatusLabel } from '@/lib/ui/run-store'
import { OfficeStrip } from '@/components/office/agent-office'
import type { AppPage } from '@/lib/ui/pages'

interface DashboardViewProps {
  onNavigate: (page: AppPage) => void
}

interface YtStatus {
  connected: boolean
  appConfigured?: boolean
  channelTitle?: string
  subscribers?: string
  avatar?: string
}

/** The 5-stage pipeline — shared hero strip for the dashboard. */
const STAGES = [
  { icon: WandSparkles, title: 'Rewrite', text: 'AI polishes your script into narration' },
  { icon: Mic, title: 'Voiceover', text: 'Neural voice with word-level timing' },
  { icon: Palette, title: 'Prompts', text: 'One prompt or keyword per scene' },
  { icon: ImageIcon, title: 'Images', text: 'Google or Flow fills every slot' },
  { icon: Clapperboard, title: 'Video', text: 'Karaoke captions + smart editing' }
]

function formatElapsed(seconds: number): string {
  const s = Math.max(0, seconds)
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

// ── "Your videos" — merged project history (Bug 3: findability) ─────────────
// The user complaint: after a video completes and they navigate away, the
// project is nowhere. The wizard's live screen forgets runs after the server
// TTL, but the DB keeps every upload — so this feed merges BOTH sources.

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

/** Badge style for a run status ('making…' neon look while it works). */
function runBadgeClass(status: RunInfo['status']): string {
  if (status === 'running' || status === 'awaiting_images') {
    return 'border-neon/30 bg-neon/10 text-neon'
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
function UploadThumb({ url, title }: { url: string | null; title: string }) {
  const [broken, setBroken] = useState(false)
  if (!url || broken) {
    return (
      <div
        role="img"
        aria-label={`${title} — no thumbnail available`}
        className="flex aspect-video w-full items-center justify-center rounded-md border border-neon/15 bg-gradient-to-br from-neon/15 via-card to-card"
      >
        <Youtube className="h-6 w-6 text-neon/60" aria-hidden="true" />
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

function YourVideosSection({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  const [runRows, setRunRows] = useState<RunFeedRow[] | null>(null)
  const [uploadRows, setUploadRows] = useState<UploadFeedRow[] | null>(null)
  // 1s clock while a feed run is live (drives the per-card elapsed timer).
  const [feedNow, setFeedNow] = useState(() => Date.now())

  const refresh = useCallback(async () => {
    try {
      const [rRes, uRes] = await Promise.all([
        fetch('/api/autopilot?list=1', { cache: 'no-store' }),
        fetch('/api/youtube/history', { cache: 'no-store' })
      ])
      if (rRes.ok) {
        const data = (await rRes.json()) as { ok?: boolean; runs?: RunFeedRow[] }
        setRunRows(data.runs ?? [])
      }
      if (uRes.ok) {
        const data = (await uRes.json()) as { ok?: boolean; uploads?: UploadFeedRow[] }
        setUploadRows(data.uploads ?? [])
      }
    } catch {
      /* transient — keep whatever we already have; the next poll retries */
    }
  }, [])

  // One-shot on mount. Scheduled as a callback (NOT called directly in the
  // effect body): react-hooks/set-state-in-effect flags known setState
  // callers invoked synchronously in an effect — same reason the 30s poll
  // below is safe (interval callback).
  useEffect(() => {
    const id = setTimeout(() => void refresh(), 0)
    return () => clearTimeout(id)
  }, [refresh])

  // Refresh every 30s ONLY while at least one in-memory run is live.
  const feedLive =
    (runRows ?? []).some((r) => r.status === 'running' || r.status === 'awaiting_images')
  useEffect(() => {
    if (!feedLive) return
    const id = setInterval(() => void refresh(), 30_000)
    return () => clearInterval(id)
  }, [feedLive, refresh])
  useEffect(() => {
    if (!feedLive) return
    const id = setInterval(() => setFeedNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [feedLive])

  const loading = runRows === null || uploadRows === null

  // DEDUP POLICY (documented choice): a run whose status is 'completed' AND
  // whose videoJobId matches a DONE upload row in the SAME fetch pair is
  // skipped — the upload card already shows that video richer (YouTube link,
  // thumbnail, publish date). Live / failed runs, and completed runs whose
  // video has no done upload yet, stay — honest, no data loss. When the ids
  // can't be matched (run expired from memory / upload from another
  // session), both entries show side by side.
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

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, delay: 0.08 }}
      aria-labelledby="your-videos-heading"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3
          id="your-videos-heading"
          className="text-sm font-semibold uppercase tracking-wider text-muted-foreground"
        >
          Your videos
        </h3>
        {feedLive && (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-neon">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            Updating live
          </span>
        )}
      </div>

      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((i) => (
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
          <CardContent className="flex flex-col items-center gap-3 p-6 text-center">
            <span className="flex h-10 w-10 items-center justify-center rounded-lg border border-neon/25 bg-neon/10">
              <Clapperboard className="h-5 w-5 text-neon" aria-hidden="true" />
            </span>
            <div>
              <p className="text-sm font-semibold">No videos yet</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Your finished videos will collect here — every run and upload, in one place.
              </p>
            </div>
            <Button type="button" size="sm" className="neon-glow" onClick={() => onNavigate('create')}>
              <Play className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Start a video
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="max-h-96 overflow-y-auto scrollbar-thin pr-1">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {feed.map((item) =>
              item.source === 'run' ? (
                <RunFeedCard key={item.key} run={item.run} now={feedNow} onNavigate={onNavigate} />
              ) : (
                <UploadFeedCard key={item.key} upload={item.upload} />
              )
            )}
          </div>
        </div>
      )}
    </motion.section>
  )
}

/** A live/recent in-memory run — progress, stage and a jump into the wizard. */
function RunFeedCard({
  run,
  now,
  onNavigate
}: {
  run: RunFeedRow
  now: number
  onNavigate: (page: AppPage) => void
}) {
  const live = run.status === 'running' || run.status === 'awaiting_images'
  const imgPct =
    run.imagesTotal > 0 ? Math.round((run.imagesCompleted / run.imagesTotal) * 100) : null
  const elapsedSec = Math.max(
    0,
    Math.round(((run.doneAt ?? now) - run.createdAt) / 1000)
  )

  return (
    <Card className="flex flex-col">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          {live ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-neon" aria-hidden="true" />
          ) : run.status === 'completed' ? (
            <Check className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden="true" />
          ) : (
            <XCircle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
          )}
          <span className="truncate">
            {run.publishTitle ??
              `${run.imageSource === 'search' ? 'Google Images' : 'Flow Studio'} autopilot run`}
          </span>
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
          <span className="text-xs tabular-nums text-muted-foreground">
            {live ? 'Elapsed ' : 'Took '}
            {formatElapsed(elapsedSec)}
          </span>
        </div>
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
            <Progress value={imgPct} aria-label="Images generated" />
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
        <div className="mt-auto flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-9 border-neon/40 text-neon hover:bg-neon/10"
            onClick={() => onNavigate('create')}
          >
            <Eye className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Watch progress
          </Button>
          {run.videoUrl && (
            <Button
              asChild
              size="sm"
              variant="ghost"
              className="h-9 text-neon hover:bg-neon/10"
            >
              <a href={run.videoUrl} target="_blank" rel="noreferrer">
                <ExternalLink className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Open MP4
              </a>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

/** A published/scheduled upload — thumbnail, YouTube link and dates. */
function UploadFeedCard({ upload }: { upload: UploadFeedRow }) {
  const badge =
    UPLOAD_BADGES[upload.status] ??
    ({ label: upload.status, className: 'border-neon/25 text-neon' } as const)
  const when =
    upload.status === 'done' && upload.uploadedAt
      ? `Uploaded ${fmtVideoDate(upload.uploadedAt)}`
      : upload.status === 'pending' || upload.status === 'uploading'
        ? `Scheduled for ${fmtVideoDate(upload.scheduledAt)}`
        : `Created ${fmtVideoDate(upload.createdAt)}`

  return (
    <Card className="flex flex-col">
      <CardHeader className="pb-2">
        <div className="mb-1">
          <UploadThumb url={upload.thumbnailUrl} title={upload.title} />
        </div>
        <CardTitle className="line-clamp-2 text-sm" title={upload.title}>
          {upload.title}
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
        {upload.youtubeUrl ? (
          <div className="mt-auto">
            <Button
              asChild
              size="sm"
              variant="outline"
              className="h-9 border-neon/40 text-neon hover:bg-neon/10"
            >
              <a href={upload.youtubeUrl} target="_blank" rel="noreferrer">
                <Youtube className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Open on YouTube
              </a>
            </Button>
          </div>
        ) : (
          <div className="mt-auto" />
        )}
      </CardContent>
    </Card>
  )
}

export function DashboardView({ onNavigate }: DashboardViewProps) {
  const [run, setRun] = useState<RunInfo | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [yt, setYt] = useState<YtStatus | null>(null)

  // Live run status from the shared store (published by the studio pages).
  useEffect(() => subscribeRun(setRun), [])

  // 1s clock while a run is active (drives the elapsed timer).
  const runLive = run !== null && (run.status === 'running' || run.status === 'awaiting_images')
  useEffect(() => {
    if (!runLive) return
    const id = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [runLive])

  // YouTube connection status — one-shot fetch, setState only from the
  // promise callback (subscription pattern, not synchronous-in-effect).
  useEffect(() => {
    let cancelled = false
    fetch('/api/youtube/settings', { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<YtStatus>) : null))
      .then((data) => {
        if (!cancelled && data) setYt(data)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const elapsed = run ? Math.max(0, Math.round(((run.doneAt ?? nowTick) - run.createdAt) / 1000)) : 0
  const imgPct =
    run && run.imagesTotal > 0 ? Math.round((run.imagesDone / run.imagesTotal) * 100) : null

  return (
    <div className="space-y-6">
      {/* ── Hero ── */}
      <motion.section
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        aria-labelledby="dash-heading"
      >
        <Badge variant="outline" className="mb-3 border-neon/30 bg-neon/10 text-neon">
          <ShieldCheck className="mr-1 h-3 w-3" aria-hidden="true" />
          Zero API keys · fully automated
        </Badge>
        <h2 id="dash-heading" className="text-2xl font-bold tracking-tight sm:text-3xl">
          Welcome to <span className="neon-text">AutoTube Studio</span>
        </h2>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
          Paste a script and the autopilot does everything else — rewrite, voiceover, images,
          karaoke captions and the finished MP4. Press Start a video for the simple 5-step wizard.
        </p>
        <div className="mt-4 flex flex-wrap gap-2.5">
          <Button
            type="button"
            onClick={() => onNavigate('create')}
            className="neon-glow h-10"
          >
            <Play className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Start a video
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => onNavigate('guide')}
            className="h-10"
          >
            <BookOpen className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Read the guide
          </Button>
        </div>
      </motion.section>

      {/* ── Live run card ── */}
      {run && (
        <motion.section
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, delay: 0.05 }}
          aria-label="Active run status"
        >
          <Card className="border-neon/25 bg-neon/[0.04]">
            <CardHeader className="pb-3">
              <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                {runLive ? (
                  <Loader2 className="h-4 w-4 animate-spin text-neon" aria-hidden="true" />
                ) : run.status === 'completed' ? (
                  <Check className="h-4 w-4 text-emerald-500" aria-hidden="true" />
                ) : (
                  <span className="h-2 w-2 rounded-full bg-destructive" aria-hidden="true" />
                )}
                {run.status === 'completed'
                  ? 'Your video is ready'
                  : run.status === 'failed'
                    ? 'Last run failed'
                    : 'A run is in progress'}
                <span className="text-xs font-normal text-muted-foreground">
                  {run.imageSource === 'search' ? 'Google Images' : 'Flow Studio'} ·{' '}
                  {runStatusLabel(run.status)}
                </span>
                {runLive && (
                  <span className="ml-auto rounded-full border border-neon/30 bg-neon/10 px-2 py-0.5 text-xs font-medium tabular-nums text-neon">
                    {formatElapsed(elapsed)}
                  </span>
                )}
              </CardTitle>
              <CardDescription>
                {runLive
                  ? run.stageLabel ?? 'Working…'
                  : run.status === 'completed'
                    ? 'Open the studio page to watch it and publish to YouTube.'
                    : run.error ?? 'The pipeline hit an error.'}
              </CardDescription>
              {run.publishScheduledAt != null && (
                <p className="mt-1 flex items-center gap-1.5 text-xs font-medium text-neon">
                  <CalendarClock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Auto-publish{' '}
                  {run.publishScheduledAt > Date.now() ? 'goes live' : 'went live'}{' '}
                  {new Date(run.publishScheduledAt).toLocaleString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit'
                  })}{' '}
                  — uploads run on the server.
                </p>
              )}
            </CardHeader>
            <CardContent className="space-y-3 pt-0">
              {/* the pocket office — 6 avatar dots, status rings per desk */}
              <OfficeStrip run={run} />
              {imgPct !== null && run.status !== 'completed' && run.status !== 'failed' && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
                    <span>Images</span>
                    <span className="tabular-nums">
                      {run.imagesDone}/{run.imagesTotal}
                    </span>
                  </div>
                  <Progress value={imgPct} aria-label="Image progress" />
                </div>
              )}
              <Button
                type="button"
                size="sm"
                variant={run.status === 'completed' ? 'default' : 'outline'}
                className={run.status === 'completed' ? 'neon-glow' : 'border-neon/40 text-neon hover:bg-neon/10'}
                onClick={() => {
                  // Take the user straight to the live build floor — the
                  // dedicated build page (works from any page, and the
                  // sidebar "Run in progress" chip lands there too).
                  try {
                    if (run.runId) {
                      window.localStorage.setItem('autotube.build.runId', run.runId)
                    }
                  } catch {
                    /* storage unavailable — the build view falls back to the
                     * wizard's run id key */
                  }
                  onNavigate('build')
                }}
              >
                Watch the live build
                <ArrowRight className="ml-1.5 h-4 w-4" aria-hidden="true" />
              </Button>
            </CardContent>
          </Card>
        </motion.section>
      )}

      {/* ── Your videos — merged run + upload history ── */}
      <YourVideosSection onNavigate={onNavigate} />

      {/* ── Quick actions ── */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.1 }}
        aria-label="Quick actions"
      >
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {[
            {
              key: 'google' as AppPage,
              icon: ImageIcon,
              title: 'Google Images → Video',
              body: 'Real web photos matched to every scene. Zero sign-in, fastest route.',
              cta: 'Open studio'
            },
            {
              key: 'flow' as AppPage,
              icon: WandSparkles,
              title: 'Flow Studio → Video',
              body: 'AI-generated images in your chosen visual style. One-time Google sign-in.',
              cta: 'Open studio'
            },
            {
              key: 'youtube' as AppPage,
              icon: Youtube,
              title: 'YouTube Connect',
              body: 'Connect your channel once — auto SEO, thumbnails and scheduled uploads.',
              cta: 'Manage channel'
            },
            {
              key: 'guide' as AppPage,
              icon: BookOpen,
              title: 'User Guide',
              body: 'Every step explained — scripts, image engines, publishing and FAQs.',
              cta: 'Read guide'
            }
          ].map((a) => (
            <Card
              key={a.key}
              role="button"
              tabIndex={0}
              onClick={() => onNavigate(a.key)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') onNavigate(a.key)
              }}
              className="group cursor-pointer transition-all hover:-translate-y-0.5 hover:border-neon/40 hover:bg-neon/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-sm">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-neon/25 bg-neon/10 text-neon transition-shadow group-hover:neon-glow">
                    <a.icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                  {a.title}
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <p className="text-xs leading-relaxed text-muted-foreground">{a.body}</p>
                <p className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-neon">
                  {a.cta}
                  <ArrowRight
                    className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </p>
              </CardContent>
            </Card>
          ))}
        </div>
      </motion.section>

      {/* ── Pipeline overview ── */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.15 }}
        aria-labelledby="pipeline-heading"
      >
        <h3 id="pipeline-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          The pipeline — five automatic stages
        </h3>
        <ol className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {STAGES.map((s, i) => (
            <li key={s.title} className="rounded-lg border bg-card p-3">
              <p className="flex items-center gap-2 text-xs font-semibold">
                <span className="flex h-6 w-6 items-center justify-center rounded-full border border-neon/25 bg-neon/10 text-[10px] font-bold text-neon">
                  {i + 1}
                </span>
                <s.icon className="h-3.5 w-3.5 text-neon" aria-hidden="true" />
                {s.title}
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{s.text}</p>
            </li>
          ))}
        </ol>
      </motion.section>

      {/* ── Status strip ── */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.2 }}
        aria-label="System status"
        className="grid gap-3 sm:grid-cols-3"
      >
        <Card
          role="button"
          tabIndex={0}
          onClick={() => onNavigate('youtube')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') onNavigate('youtube')
          }}
          className="cursor-pointer transition-colors hover:border-neon/40"
        >
          <CardContent className="flex items-center gap-3 p-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border bg-card">
              <Youtube className="h-4.5 w-4.5 text-neon" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold">YouTube channel</p>
              <p className="truncate text-xs text-muted-foreground">
                {yt === null
                  ? 'Checking…'
                  : yt.connected
                    ? `Connected — ${yt.channelTitle ?? 'your channel'}`
                    : 'Not connected yet — one-time setup'}
              </p>
            </div>
            <span
              className={`ml-auto inline-flex h-2 w-2 shrink-0 rounded-full ${
                yt?.connected ? 'bg-emerald-500' : 'bg-neon animate-pulse'
              }`}
              aria-hidden="true"
            />
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex items-center gap-3 p-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border bg-card">
              <ImageIcon className="h-4.5 w-4.5 text-neon" aria-hidden="true" />
            </span>
            <div>
              <p className="text-sm font-semibold">Image engines</p>
              <p className="text-xs text-muted-foreground">Google Images + Flow Studio — both live</p>
            </div>
            <Badge variant="outline" className="ml-auto border-neon/30 bg-neon/10 text-neon">
              2
            </Badge>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex items-center gap-3 p-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border bg-card">
              <ShieldCheck className="h-4.5 w-4.5 text-neon" aria-hidden="true" />
            </span>
            <div>
              <p className="text-sm font-semibold">API keys needed</p>
              <p className="text-xs text-muted-foreground">None — everything runs free</p>
            </div>
            <Badge variant="outline" className="ml-auto border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
              Zero
            </Badge>
          </CardContent>
        </Card>
      </motion.section>
    </div>
  )
}
