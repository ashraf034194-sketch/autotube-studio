'use client'

import { useCallback, useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import {
  ArrowRight,
  BookOpen,
  CalendarClock,
  Check,
  Clapperboard,
  ImageIcon,
  Loader2,
  Mic,
  Palette,
  Play,
  ShieldCheck,
  WandSparkles,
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
import { subscribeRun, type RunInfo, runStatusLabel } from '@/lib/ui/run-store'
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
  const runPage: AppPage = run?.imageSource === 'search' ? 'google' : 'flow'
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
                onClick={() => onNavigate(runPage)}
              >
                Open the {runPage === 'google' ? 'Google Images' : 'Flow Studio'} page
                <ArrowRight className="ml-1.5 h-4 w-4" aria-hidden="true" />
              </Button>
            </CardContent>
          </Card>
        </motion.section>
      )}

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
