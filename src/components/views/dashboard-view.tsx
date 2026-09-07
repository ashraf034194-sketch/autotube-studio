'use client'

import { useCallback, useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CalendarClock,
  Check,
  Clapperboard,
  Cpu,
  Eye,
  ExternalLink,
  ImageIcon,
  KeyRound,
  Loader2,
  Mic,
  Palette,
  Play,
  RefreshCw,
  ShieldCheck,
  Unplug,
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
import { Input } from '@/components/ui/input'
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

/** /api/llm/groq GET payload — the AI engine (Groq) status. (The POST
 *  response also merges a transient `warning` field into this shape.) */
interface EngineStatus {
  configured: boolean
  source: 'runtime' | 'user' | 'env' | 'file' | null
  model: string
  keyHint: string | null
  live: boolean
  reason: string | null
  terminal: { code: 'auth' | 'edge-blocked'; message: string } | null
  zaiQuota: { exhaustedAt: number; resetAt: number | null } | null
  warning?: string | null
}

async function fetchEngineStatus(): Promise<EngineStatus | null> {
  try {
    const res = await fetch('/api/llm/groq', { cache: 'no-store' })
    if (!res.ok) return null
    const data = (await res.json()) as { success?: boolean; data?: EngineStatus }
    return data?.success && data.data ? data.data : null
  } catch {
    return null
  }
}

function quotaWhen(epoch: number): string {
  return new Date(epoch).toLocaleString('en-US', {
    hour: 'numeric',
    minute: '2-digit'
  })
}

/**
 * AI Engine card — the Groq control panel.
 *
 * The overnight promise once died on the bundled Z.ai 300/day quota. This
 * card connects the user's own Groq key (validated server-side with a
 * tiny ping call, stored server-side in .groq-config.json): the studio
 * gains a private fast LPU engine with a generous free allowance, and
 * overnight autopilot runs stop sleeping on a shared quota.
 */
function AiEngineCard({
  status,
  onStatus
}: {
  status: EngineStatus | null
  onStatus: (s: EngineStatus | null) => void
}) {
  const [apiKey, setApiKey] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [feedback, setFeedback] = useState<
    { kind: 'ok' | 'warn' | 'err'; text: string } | null
  >(null)

  async function connect(): Promise<void> {
    const key = apiKey.trim()
    if (!key) {
      setFeedback({ kind: 'err', text: 'Paste your Groq API key first.' })
      return
    }
    setConnecting(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/llm/groq', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: key })
      })
      const data = (await res.json()) as {
        success?: boolean
        error?: string
        message?: string
        warning?: string | null
        data?: EngineStatus
      }
      if (data?.success && data.data) {
        onStatus(data.data)
        setApiKey('')
        setFeedback(
          data.data.warning
            ? { kind: 'warn', text: data.data.warning }
            : {
                kind: 'ok',
                text: 'Groq connected — it is now the primary engine. Overnight runs no longer depend on the bundled 300/day quota.'
              }
        )
      } else {
        setFeedback({ kind: 'err', text: data?.error ?? 'Connecting failed — please try again.' })
      }
    } catch {
      setFeedback({ kind: 'err', text: 'Could not reach the studio server — please try again.' })
    } finally {
      setConnecting(false)
    }
  }

  async function disconnect(): Promise<void> {
    setDisconnecting(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/llm/groq', { method: 'DELETE' })
      const data = (await res.json()) as {
        success?: boolean
        message?: string
        data?: EngineStatus
      }
      if (data?.success && data.data) onStatus(data.data)
      if (data?.message) setFeedback({ kind: 'warn', text: data.message })
    } catch {
      setFeedback({ kind: 'err', text: 'Could not reach the studio server — please try again.' })
    } finally {
      setDisconnecting(false)
    }
  }

  const connected = !!status?.configured
  const keyRejected = status?.terminal?.code === 'auth'
  // Groq's edge firewall refuses THIS server's network (not the key) — the
  // key is saved on the account but parked here; Z.ai stays primary.
  const edgeBlocked = status?.terminal?.code === 'edge-blocked'

  return (
    <motion.section
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, delay: 0.05 }}
      aria-label="AI engine settings"
    >
      <Card className={connected ? 'border-emerald-500/30 bg-emerald-500/[0.04]' : 'border-amber-500/30 bg-amber-500/[0.04]'}>
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <Cpu className={connected ? 'h-4 w-4 text-emerald-500' : 'h-4 w-4 text-amber-500'} aria-hidden="true" />
            AI Engine
            {connected ? (
              <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                {keyRejected
                  ? 'Groq · key problem'
                  : edgeBlocked
                    ? 'Groq · parked (server network)'
                    : 'Groq · connected'}
              </Badge>
            ) : (
              <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400">
                Bundled only · 300 calls/day
              </Badge>
            )}
          </CardTitle>
          <CardDescription>
            {connected
              ? edgeBlocked
                ? "Your Groq key is saved on this account. This studio server's network is currently refused by Groq's edge firewall, so the bundled provider stays the primary engine here — the key becomes tier-1 automatically whenever the studio runs from a network Groq serves."
                : 'Your private Groq engine is the primary brain. The bundled provider (and Cloudflare behind it) stays as automatic backup.'
              : 'The bundled provider stops at 300 AI calls a day — the thing that once froze an overnight run. Connect your own Groq key (free at console.groq.com) and the studio runs on your private engine.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {status === null ? (
            <div className="space-y-2">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : connected ? (
            <>
              <div className="grid gap-2 text-sm sm:grid-cols-2">
                <div className="flex items-center gap-2">
                  <Check className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden="true" />
                  <span className="truncate">
                    Key <span className="font-mono text-xs">{status.keyHint}</span>
                    {status.source === 'env' ? ' (from .env)' : ' (saved on this server)'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Cpu className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">Model: {status.model}</span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {edgeBlocked
                  ? 'Chain on this server: bundled provider → Cloudflare (Groq parked — its firewall refuses this network, not your key). Tiers switch automatically; runs never die.'
                  : 'Fallback chain: Groq (your key) → bundled provider (300/day) → Cloudflare. If Groq ever fails, the next tier takes over automatically — runs never die.'}
              </p>
              {status.terminal && (keyRejected || edgeBlocked) && (
                <div className="flex items-start gap-2.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    {keyRejected
                      ? 'Groq rejected this key — double-check it at console.groq.com/keys. Until then the studio automatically falls back to the bundled provider.'
                      : "Groq's firewall (Cloudflare) refuses every request from this studio server's network region — even a brand-new key gets the same 403 “Forbidden” before the key is checked. Your key is NOT the problem. It stays parked here while the bundled provider remains the primary engine, and it automatically becomes tier-1 whenever the studio runs from a network Groq serves (e.g. your own machine)."}
                  </span>
                </div>
              )}
              {status.source !== 'env' && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void disconnect()}
                  disabled={disconnecting}
                  className="h-9"
                >
                  {disconnecting ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Unplug className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Disconnect
                </Button>
              )}
            </>
          ) : (
            <>
              <ol className="space-y-1 text-xs text-muted-foreground">
                <li className="flex gap-2">
                  <span className="font-semibold text-foreground">1.</span>
                  <span>
                    Create a free key at{' '}
                    <span className="font-medium text-foreground">console.groq.com/keys</span>{' '}
                    (no card needed — free tier includes 14,400 requests/day).
                  </span>
                </li>
                <li className="flex gap-2">
                  <span className="font-semibold text-foreground">2.</span>
                  <span>Paste it below — the studio validates it instantly and makes it the primary engine.</span>
                </li>
                <li className="flex gap-2">
                  <span className="font-semibold text-foreground">3.</span>
                  <span>Close the laptop. Overnight runs now ride your own engine, not the shared quota.</span>
                </li>
              </ol>
              <div className="flex flex-col gap-2 sm:flex-row">
                <div className="relative flex-1">
                  <KeyRound
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="gsk_… paste your Groq API key"
                    className="h-11 pl-9"
                    autoComplete="off"
                    aria-label="Groq API key"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void connect()
                    }}
                  />
                </div>
                <Button
                  type="button"
                  onClick={() => void connect()}
                  disabled={connecting || !apiKey.trim()}
                  className="h-11 bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
                >
                  {connecting ? (
                    <>
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
                      Verifying…
                    </>
                  ) : (
                    <>
                      <Cpu className="mr-1.5 h-4 w-4" aria-hidden="true" />
                      Connect engine
                    </>
                  )}
                </Button>
              </div>
            </>
          )}

          {status?.zaiQuota && (
            <p className="text-xs text-muted-foreground">
              Bundled provider quota was used up at {quotaWhen(status.zaiQuota.exhaustedAt)}
              {status.zaiQuota.resetAt
                ? ` — resets ~${quotaWhen(status.zaiQuota.resetAt)}`
                : ''}
              . Sleeping runs auto-resume; they never die.
            </p>
          )}

          {feedback && (
            <div
              className={`flex items-start gap-2.5 rounded-md border p-3 text-sm ${
                feedback.kind === 'ok'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                  : feedback.kind === 'warn'
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400'
                    : 'border-destructive/40 bg-destructive/10 text-destructive'
              }`}
              role={feedback.kind === 'err' ? 'alert' : 'status'}
            >
              {feedback.kind === 'ok' ? (
                <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <span>{feedback.text}</span>
            </div>
          )}
        </CardContent>
      </Card>
    </motion.section>
  )
}

/** The 5-stage pipeline — shared hero strip for the dashboard. */
const STAGES = [
  { icon: WandSparkles, title: 'Rewrite', text: 'AI polishes your script into narration' },
  { icon: Mic, title: 'Voiceover', text: 'Neural voice with word-level timing' },
  { icon: Palette, title: 'Prompts', text: 'One prompt or keyword per scene' },
  { icon: ImageIcon, title: 'Images', text: 'Google or Flow fills every slot' },
  { icon: Clapperboard, title: 'Video', text: 'Karaoke captions + smart editing' }
]

// ── Demo video — present in EVERY account ────────────────────────────────────
// A real finished AutoTube video (restored from the studio's own output) that
// ships with the app itself: a brand-new account sees exactly what the engine
// produces BEFORE making its first video. It is a bundled showcase asset —
// clearly labeled "Demo" — never mixed into the user's own "Your videos" feed
// (that feed stays 100% real per-user data).

function DemoVideoCard({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.05 }}
      aria-labelledby="demo-video-heading"
    >
      <Card className="overflow-hidden">
        <CardHeader className="pb-3">
          <CardTitle id="demo-video-heading" className="flex flex-wrap items-center gap-2 text-base">
            <Play className="h-4 w-4 text-neon" aria-hidden="true" />
            Demo — see a finished video first
            <Badge variant="outline" className="border-neon/30 bg-neon/10 text-neon">
              Included in every account
            </Badge>
          </CardTitle>
          <CardDescription>
            This is a real AutoTube output — script in, finished MP4 out: voiceover,
            karaoke captions, images and music. Yours will look like this.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-hidden rounded-lg border border-neon/15 bg-black">
            <video
              className="aspect-video w-full"
              controls
              preload="metadata"
              poster="/demo/autotube-demo-poster.jpg"
              aria-label="Demo video — a finished AutoTube Studio video"
            >
              <source src="/demo/autotube-demo.mp4" type="video/mp4" />
              Your browser cannot play this demo video.
            </video>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              ~80 seconds · 1080p · made end-to-end by the same engine your script will use.
            </p>
            <Button
              type="button"
              size="sm"
              className="neon-glow"
              onClick={() => onNavigate('create')}
            >
              <Play className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Make yours now
            </Button>
          </div>
        </CardContent>
      </Card>
    </motion.section>
  )
}

function formatElapsed(seconds: number): string {
  const s = Math.max(0, seconds)
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

// ── localStorage contract with the build page (task fix-2b, FIX 7) ─────────
// Local copy of the projects page's openBuildPage helper (~8 lines, kept
// local on purpose — this view must not import projects-view). "Watch
// progress" used to send the user to the Create wizard, which shows a blank
// form for studio-started runs; the Build page watches ANY run by id.
const BUILD_RUN_KEY = 'autotube.build.runId'

function openBuildPage(runId: string, onNavigate: (page: AppPage) => void): void {
  try {
    window.localStorage.setItem(BUILD_RUN_KEY, runId)
  } catch {
    /* storage unavailable — the build page falls back to its own honest state */
  }
  onNavigate('build')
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

/** Badge style for a run status ('making…' neon look while it works).
 *  waiting_quota is amber (sleeping), never the failed-red. */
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
  // FIX 6: honest failure state — the skeletons must never hang forever.
  const [loadError, setLoadError] = useState<string | null>(null)
  // 1s clock while a feed run is live (drives the per-card elapsed timer).
  const [feedNow, setFeedNow] = useState(() => Date.now())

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
    setLoadError(anyFail ? 'Your videos could not load.' : null)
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

      {/* FIX 6: honest first-fetch failure — a short error line + Retry
          instead of an infinite skeleton. */}
      {loadError && !loading && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-xs text-destructive">
            {loadError}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 border-neon/40 text-neon hover:bg-neon/10"
            onClick={() => void refresh()}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}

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
  const live =
    run.status === 'running' ||
    run.status === 'awaiting_images' ||
    run.status === 'waiting_quota'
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
            run.status === 'waiting_quota' ? (
              <CalendarClock className="h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
            ) : (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-neon" aria-hidden="true" />
            )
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
            {live && run.status !== 'waiting_quota' && (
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
            onClick={() => openBuildPage(run.id, onNavigate)}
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
  const [engine, setEngine] = useState<EngineStatus | null>(null)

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

  // AI engine (Groq) status — one-shot, same subscription pattern.
  useEffect(() => {
    let cancelled = false
    fetchEngineStatus().then((s) => {
      if (!cancelled) setEngine(s)
    })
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
        <Badge
          variant="outline"
          className={
            engine?.configured
              ? 'mb-3 border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
              : 'mb-3 border-neon/30 bg-neon/10 text-neon'
          }
        >
          <ShieldCheck className="mr-1 h-3 w-3" aria-hidden="true" />
          {engine?.configured
            ? 'Groq engine · fully automated'
            : 'Zero API keys · fully automated'}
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

      {/* ── Demo video — bundled showcase, present in every account ── */}
      <DemoVideoCard onNavigate={onNavigate} />

      {/* ── AI Engine (Groq) card ── */}
      <AiEngineCard status={engine} onStatus={setEngine} />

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
                ) : run.status === 'waiting_quota' ? (
                  /* sleeping ≠ failed — never show the red dot for a paused run */
                  <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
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
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {/* NOTE (owner request): the "Google Images → Video. Fully
              automatic." card is HIDDEN here — the pipeline is merged into
              the Create wizard (step 3 → "Real photos · Google Images").
              The card was removed, NOT the feature. */}
          {[
            {
              key: 'create' as AppPage,
              icon: WandSparkles,
              title: 'Create — Google Images or AI',
              body: 'The 5-step wizard: script → voice → look (real Google photos or AI art) → schedule → start.',
              cta: 'Open the wizard'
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
