'use client'

// ── The dedicated Build page ─────────────────────────────────────────────────
//
// "aik build page alug" — a standalone window onto the LIVE run, so the
// wizard no longer owns the build view alone. Whichever page the user is on
// (wizard, projects, dashboard…), the sidebar "Run in progress" chip and
// this page bring them straight back to where the video is being built.
//
// State across visits lives ONLY in localStorage: this page's own key
// (autotube.build.runId, set by the projects page's "Watch build") with the
// wizard's active-run key (autotube.wizard.runId) as fallback. Everything
// else is re-derived from the run snapshot on every mount — no module-level
// state, no server session.

import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  Clock,
  ExternalLink,
  Loader2,
  Plug,
  Rocket,
  ShieldCheck,
  WandSparkles,
  X,
  Youtube
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { AgentOffice } from '@/components/office/agent-office'
import { publishRun, snapshotToRunInfo } from '@/lib/ui/run-store'
import type { AppPage } from '@/lib/ui/pages'
import type { AutopilotSnapshot } from '@/lib/autopilot/types'

/** The run THIS page is watching (set by the projects page's "Watch build"
 *  before navigating here). Cleared on 404 — the wizard's own key is never
 *  touched from this file. */
const BUILD_RUN_KEY = 'autotube.build.runId'

/** The wizard's active run — fallback so the Build page works even when the
 *  projects page never set our key (e.g. the run was started from the
 *  wizard and the user opened Build directly from the sidebar). */
const WIZARD_RUN_KEY = 'autotube.wizard.runId'

interface BridgeStatusLite {
  ok?: boolean
  offline?: boolean
  loginState?: 'unknown' | 'needs-login' | 'ready'
  mode?: string
}

// ── Small helpers (local copies — this view must not import wizard-view) ────

function formatWhen(epoch: number): string {
  return new Date(epoch).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

function formatElapsed(seconds: number): string {
  const s = Math.max(0, seconds)
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

/** Keep polling while the run is live, or up to 10 min past completion
 *  while the automatic publish is still being prepared. waiting_quota runs
 *  poll too (the wake-up can land any moment). */
function stillPolling(data: AutopilotSnapshot): boolean {
  if (data.status === 'running' || data.status === 'awaiting_images') return true
  if (data.status === 'waiting_quota') return true
  if (data.status === 'completed' && data.publishPlan) {
    const age = Date.now() - (data.doneAt ?? data.createdAt)
    if (age < 10 * 60_000) {
      const p = data.publish?.status
      if (!p || p === 'pending' || p === 'seo' || p === 'thumbnail') return true
    }
  }
  return false
}

// NOTE: the snapshot → RunInfo mapping now lives in ONE place —
// snapshotToRunInfo in '@/lib/ui/run-store' (identical mapping this file
// used to inline) — so the wizard, the build page, the studio and the
// app-shell watchdog all publish identical objects.

// ── The view ─────────────────────────────────────────────────────────────────

export function BuildView({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  // Which run are we watching (restored from localStorage on mount).
  const [runId, setRunId] = useState<string | null>(null)
  const [hydrated, setHydrated] = useState(false)
  const [expired, setExpired] = useState(false)

  // Live data.
  const [snap, setSnap] = useState<AutopilotSnapshot | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [bridge, setBridge] = useState<BridgeStatusLite | null>(null)
  const [youtubeUrl, setYoutubeUrl] = useState<string | null>(null)
  const [posterUrl, setPosterUrl] = useState<string | null>(null)

  const lastPublishedRef = useRef<string | null>(null)

  // ── Mount restore — the build page remembers which run it is watching.
  //    Own key first, then the wizard's active run. A neutral loader shows
  //    until this has run (never a flash of "nothing is building"). The
  //    setState happens in a requestAnimationFrame callback (the app-shell's
  //    pattern) — post-paint, no cascading-render lint issue. ──
  useEffect(() => {
    let restored: string | null = null
    try {
      const own = window.localStorage.getItem(BUILD_RUN_KEY)
      if (own) {
        restored = own
      } else {
        const wizard = window.localStorage.getItem(WIZARD_RUN_KEY)
        if (wizard) restored = wizard
      }
    } catch {
      /* storage unavailable — in-memory only */
    }
    const id = requestAnimationFrame(() => {
      if (restored) setRunId(restored)
      setHydrated(true)
    })
    return () => cancelAnimationFrame(id)
  }, [])

  // ── Run snapshot polling (2.5s while live; up to 10 min past completion
  //    while the automatic publish is pending/seo/thumbnail). The snapshot
  //    is mirrored into the shared run store so the sidebar stays live even
  //    though this page is now the active poller. ──
  useEffect(() => {
    if (!runId) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      let next = true
      let data: AutopilotSnapshot | null = null
      try {
        const res = await fetch(`/api/autopilot?id=${encodeURIComponent(runId)}`, {
          cache: 'no-store'
        })
        if (res.ok && alive) {
          data = (await res.json()) as AutopilotSnapshot
          setSnap(data)
          const info = snapshotToRunInfo(data)
          const serialized = JSON.stringify(info)
          if (serialized !== lastPublishedRef.current) {
            lastPublishedRef.current = serialized
            publishRun(info)
          }
          next = stillPolling(data)
        } else if (res.status === 404) {
          // Run expired server-side (in-memory runs are kept 4h). Forget OUR
          // key only — the wizard's key is the wizard's to clear — and show
          // the honest expiry card. No auto-redirect.
          next = false
          if (alive) {
            try {
              window.localStorage.removeItem(BUILD_RUN_KEY)
            } catch {
              /* ignore */
            }
            lastPublishedRef.current = null
            publishRun(null)
            setSnap(null)
            setExpired(true)
          }
        }
      } catch {
        /* transient network blip — retry */
      }
      // FIX 5: schedule from the FRESH response (`data`), never from `snap` —
      // `snap` is a stale closure (null at effect creation), which made this
      // ALWAYS 2.5s and hammered quota-sleeping runs ~1400 req/hour.
      if (alive && next) timer = setTimeout(tick, data?.status === 'waiting_quota' ? 15_000 : 2500)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [runId])

  const runLive = snap !== null && (snap.status === 'running' || snap.status === 'awaiting_images')
  const quotaWait = snap?.status === 'waiting_quota'

  // 1s clock while the run is live (elapsed timer).
  useEffect(() => {
    if (!runLive) return
    const id = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [runLive])

  // ── AI-studio (bridge) status — polled ONLY while the run is live, uses
  //    the Flow image source AND the images stage is active (the wizard's
  //    cadence: 5s while images are actively generating). ──
  const imagesStageActive = snap?.stages.find((s) => s.key === 'images')?.status === 'active'
  const needBridge =
    runId !== null &&
    snap?.settings.imageSource === 'flow' &&
    (snap?.status === 'running' || snap?.status === 'awaiting_images') &&
    imagesStageActive

  useEffect(() => {
    if (!needBridge) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const interval = imagesStageActive ? 5_000 : 12_000
    const tick = async () => {
      try {
        const res = await fetch('/api/flow-bridge/status', { cache: 'no-store' })
        if (res.ok && alive) setBridge((await res.json()) as BridgeStatusLite)
      } catch {
        /* offline — the paused pill covers it once the state is known */
      }
      if (alive) timer = setTimeout(tick, interval)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [needBridge, imagesStageActive])

  // AI-studio honesty (mirrors the wizard): amber "paused" ONLY on a genuine
  // needs-login; a bridge that has not probed yet shows the neutral
  // "checking" state — never "paused" while Flow may actually be connected.
  const aiPaused =
    snap !== null &&
    snap.settings.imageSource === 'flow' &&
    imagesStageActive &&
    runLive &&
    bridge?.loginState === 'needs-login'
  const aiChecking =
    snap !== null &&
    snap.settings.imageSource === 'flow' &&
    imagesStageActive &&
    runLive &&
    (bridge === null || bridge.loginState === 'unknown')

  // ── YouTube link + video poster for the completion card — resolved from
  //    the persistent upload history (the snapshot only carries the upload
  //    row id; the YouTube url exists once the video is actually uploaded).
  //    Re-checked whenever the publish stage advances. ──
  const uploadId = snap?.publish?.uploadId ?? null
  const publishStatus = snap?.publish?.status ?? null
  useEffect(() => {
    if (!uploadId) return
    let cancelled = false
    fetch('/api/youtube/history', { cache: 'no-store' })
      .then((res) =>
        res.ok
          ? (res.json() as Promise<{
              ok?: boolean
              uploads?: { id: string; youtubeUrl: string | null; thumbnailUrl: string | null }[]
            }>)
          : null
      )
      .then((data) => {
        if (cancelled || !data?.uploads) return
        const row = data.uploads.find((u) => u.id === uploadId)
        setYoutubeUrl(row?.youtubeUrl ?? null)
        setPosterUrl(row?.thumbnailUrl ?? null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [uploadId, publishStatus])

  // ── Derived render values ──
  const completed = snap?.status === 'completed'
  const failed = snap?.status === 'failed'
  const quotaResumeAt = snap?.resumeAt ?? null
  const elapsed = snap
    ? Math.max(0, Math.round(((snap.doneAt ?? nowTick) - snap.createdAt) / 1000))
    : 0
  const scheduledAt = snap?.publishPlan?.scheduledAt ?? null
  const publishTitle = snap?.publish?.title ?? null
  const video = snap?.artifacts.video ?? null

  // ── Status badge for the header ──
  const statusBadge = runLive ? (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-neon/30 bg-neon/10 px-2.5 py-1 text-xs font-bold tracking-wider text-neon">
      <span className="relative flex h-2 w-2" aria-hidden="true">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-neon" />
      </span>
      LIVE
    </span>
  ) : quotaWait ? (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs font-bold tracking-wider text-amber-500">
      <Clock className="h-3 w-3" aria-hidden="true" />
      Sleeping · auto-resume
    </span>
  ) : completed ? (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-bold tracking-wider text-emerald-500">
      <Check className="h-3 w-3" aria-hidden="true" />
      Delivered
    </span>
  ) : failed ? (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-destructive/30 bg-destructive/10 px-2.5 py-1 text-xs font-bold tracking-wider text-destructive">
      <X className="h-3 w-3" aria-hidden="true" />
      Failed
    </span>
  ) : (
    <span className="inline-flex items-center rounded-full border border-border/60 px-2.5 py-1 text-xs font-bold tracking-wider text-muted-foreground">
      Idle
    </span>
  )

  return (
    <section aria-labelledby="build-heading" className="space-y-5">
      {/* ── 1. Header ── */}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          className="h-11 border-neon/30 text-neon hover:bg-neon/10"
          onClick={() => onNavigate('create')}
        >
          <ArrowLeft className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Back
        </Button>
        <h2 id="build-heading" className="text-2xl font-bold tracking-tight sm:text-3xl">
          Video Build
        </h2>
        {statusBadge}
        {runId !== null && snap === null && !expired && (
          <Loader2 className="h-4 w-4 animate-spin text-neon" aria-label="Loading the build" />
        )}
        {runLive && (
          <span className="ml-auto rounded-full border border-neon/30 bg-neon/10 px-2.5 py-1 text-xs font-medium tabular-nums text-neon">
            {formatElapsed(elapsed)}
          </span>
        )}
      </div>

      {/* ── No run remembered — friendly empty state ── */}
      {hydrated && !expired && runId === null && (
        <EmptyBuildCard onNavigate={onNavigate} />
      )}

      {/* ── Run expired (404) — honest explanation, no auto-redirect ── */}
      {expired && <ExpiredBuildCard onNavigate={onNavigate} />}

      {/* ── Still restoring the remembered run — neutral loader ── */}
      {!hydrated && (
        <Card className="border-neon/20 bg-neon/[0.03]">
          <CardContent className="flex items-center gap-3 p-4 sm:p-5">
            <Loader2 className="h-5 w-5 shrink-0 animate-spin text-neon" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">Looking for your build…</p>
          </CardContent>
        </Card>
      )}

      {runId !== null && !expired && (
        <>
          {/* ── 2. THE GUARANTEE BANNER — the user's guide ──
                  Even if you close the browser or shut the laptop, the video
                  still gets made and published; here is how to get back. */}
          {!failed && (
            <Card className="border-emerald-500/40 bg-emerald-500/[0.06]">
              <CardContent className="flex items-start gap-3 p-4 sm:p-5">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/10">
                  <ShieldCheck className="h-5 w-5 text-emerald-500" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-2">
                  <p className="text-sm font-semibold leading-relaxed">
                    You can leave this page — the build keeps going. The video finishes by itself
                    and uploads to your channel automatically.
                  </p>
                  <ul className="space-y-1.5">
                    {[
                      'Close this tab — the build keeps running on the server.',
                      'Shut your laptop — your video finishes and uploads by itself.',
                      'Come back any time: the sidebar "Run in progress" or Recent Projects → "Watch build" brings you right back here.'
                    ].map((line) => (
                      <li
                        key={line}
                        className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"
                      >
                        <Check
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500"
                          aria-hidden="true"
                        />
                        {line}
                      </li>
                    ))}
                  </ul>
                  {scheduledAt !== null && (
                    <p className="text-xs font-medium text-emerald-500">
                      Your video uploads automatically at {formatWhen(scheduledAt)}.
                    </p>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {/* ── 2b. THE OVERNIGHT QUOTA BANNER — the run is sleeping, not
                      dead. The server wakes it when the daily AI quota
                      resets; the video + publish still happen. ── */}
          {quotaWait && (
            <Card className="border-amber-500/40 bg-amber-500/[0.06]">
              <CardContent className="flex items-start gap-3 p-4 sm:p-5">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-amber-500/40 bg-amber-500/10">
                  <Clock className="h-5 w-5 text-amber-500" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-2">
                  <p className="text-sm font-semibold leading-relaxed">
                    The studio is sleeping, not stopped — today’s AI quota is used up.
                  </p>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    The run automatically wakes up
                    {quotaResumeAt !== null ? (
                      <> at <span className="font-semibold text-amber-500">{formatWhen(quotaResumeAt)}</span> (server time)</>
                    ) : (
                      ' when the quota resets'
                    )} and finishes the video by itself — then uploads it to your channel
                    {scheduledAt !== null ? <> at {formatWhen(scheduledAt)}</> : ''}. You can close this tab
                    and shut the laptop; nothing is lost.
                  </p>
                </div>
              </CardContent>
            </Card>
          )}

          {/* ── 2c. THE RECONNECT BANNER — a flow run paused mid-build for
                      AI images points at the Connections page (owner
                      request 2026-10: “jab video banane ke dauran disconnect
                      ho to banda connect kar paye easily”). One click from
                      here to the connect hub; the resume itself is
                      automatic once a source is live. ── */}
          {snap?.status === 'awaiting_images' && snap.settings.imageSource === 'flow' && (
            <Card className="border-amber-500/40 bg-amber-500/[0.06]">
              <CardContent className="flex flex-wrap items-center gap-3 p-4 sm:p-5">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-amber-500/40 bg-amber-500/10">
                  <Plug className="h-5 w-5 text-amber-500" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm font-semibold leading-relaxed">
                    {aiPaused
                      ? 'The Google Flow session ended — this video is paused mid-build.'
                      : 'This video is paused at the AI-image stage.'}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {snap.live.images.currentLabel ??
                      'Connect Google Flow (or the VEO API) once — kept images stay and the run resumes automatically.'}
                  </p>
                </div>
                <Button
                  type="button"
                  className="h-11 shrink-0 bg-amber-500 text-zinc-950 hover:bg-amber-400"
                  onClick={() => onNavigate('connections')}
                >
                  <Plug className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Reconnect now
                </Button>
              </CardContent>
            </Card>
          )}

          {/* ── 2c-b. RULE 4 — resume proof (Task 7): a reconnected run
                      continues from the image it stopped at, never from
                      zero. Tiny + subtle on purpose (any image source). ── */}
          {snap?.status === 'awaiting_images' &&
            snap.recovery != null &&
            snap.recovery.generatedAssets > 0 &&
            snap.recovery.generatedAssets < snap.recovery.totalAssets && (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <Rocket className="h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
                Reconnected — resuming from image {snap.recovery.generatedAssets + 1} of{' '}
                {snap.recovery.totalAssets}
              </p>
            )}

          {/* ── 3. THE AGENT OFFICE — the live studio floor (the hero) ── */}
          <AgentOffice
            snap={snap}
            now={nowTick}
            aiPaused={aiPaused}
            aiChecking={aiChecking}
            onNavigate={onNavigate}
          />

          {/* ── 4. FAILURE — honest error (no whole-run Retry here; the
                     wizard still holds the script + choices) ── */}
          {failed && (
            <Card className="border-destructive/40 bg-destructive/[0.06]">
              <CardContent className="p-4 sm:p-5">
                <p className="flex items-start gap-2.5 text-sm leading-relaxed text-destructive">
                  <X className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  {snap?.error ?? 'The pipeline hit an error while making your video.'}
                </p>
                <p className="mt-2 text-xs text-muted-foreground">
                  Restarting is safest from the wizard — your script and choices are still there.
                </p>
                <div className="mt-4 flex flex-wrap gap-2.5">
                  <Button type="button" className="neon-glow h-11" onClick={() => onNavigate('create')}>
                    <WandSparkles className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    Back to wizard
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                    onClick={() => onNavigate('projects')}
                  >
                    See projects
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {/* ── 5. COMPLETION — the finished video ── */}
          {completed && (
            <Card className="border-neon/25 bg-neon/[0.04]">
              <CardContent className="space-y-4 p-4 sm:p-6">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant="outline"
                    className="border-emerald-500/30 bg-emerald-500/10 text-emerald-500"
                  >
                    <Check className="mr-1 h-3 w-3" aria-hidden="true" />
                    Finished in {formatElapsed(elapsed)}
                  </Badge>
                  {snap?.artifacts.voiceover?.durationSeconds != null && (
                    <Badge variant="outline" className="border-neon/25 bg-neon/10 text-neon">
                      {Math.round(snap.artifacts.voiceover.durationSeconds)}s voiceover
                    </Badge>
                  )}
                  {snap?.artifacts.imageCount != null && (
                    <Badge variant="outline" className="border-neon/25 bg-neon/10 text-neon">
                      {snap.artifacts.imageCount} images
                    </Badge>
                  )}
                </div>

                {publishTitle && (
                  <p className="text-sm font-semibold leading-snug">{publishTitle}</p>
                )}

                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                  <Youtube className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
                  <span className="font-semibold">
                    {publishStatus === 'failed'
                      ? 'The upload could not be scheduled'
                      : scheduledAt !== null
                        ? `Going live: ${formatWhen(scheduledAt)}`
                        : 'Going live: ASAP'}
                  </span>
                  <span className="text-muted-foreground">
                    ·{' '}
                    {publishStatus === 'scheduled'
                      ? 'upload scheduled — the server does the rest'
                      : publishStatus === 'failed'
                        ? (snap?.publish?.error ?? 'see the error below')
                        : publishStatus === 'seo'
                          ? 'writing title & description…'
                          : publishStatus === 'thumbnail'
                            ? 'creating the thumbnail…'
                            : 'preparing the automatic upload…'}
                    {snap?.publishPlan && snap.publishPlan.privacy !== 'public'
                      ? ` · ${snap.publishPlan.privacy === 'unlisted' ? 'Unlisted' : 'Private'}`
                      : ''}
                  </span>
                </p>

                {video && (
                  <video
                    controls
                    preload="metadata"
                    src={video.fileUrl}
                    poster={posterUrl ?? undefined}
                    aria-label="Preview of your finished video"
                    className="w-full rounded-lg border border-neon/20 bg-black"
                  />
                )}

                <div className="flex flex-wrap gap-2.5">
                  {video && (
                    <Button type="button" className="neon-glow h-11" asChild>
                      <a href={video.fileUrl} target="_blank" rel="noreferrer">
                        <ExternalLink className="mr-1.5 h-4 w-4" aria-hidden="true" />
                        Open MP4
                      </a>
                    </Button>
                  )}
                  {youtubeUrl && (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11 border-destructive/40 text-destructive hover:bg-destructive/10"
                      asChild
                    >
                      <a href={youtubeUrl} target="_blank" rel="noreferrer">
                        <Youtube className="mr-1.5 h-4 w-4" aria-hidden="true" />
                        Open on YouTube
                      </a>
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                    onClick={() => onNavigate('create')}
                  >
                    <WandSparkles className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    Make another video
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-11"
                    onClick={() => onNavigate('projects')}
                  >
                    See all your projects
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Published videos live forever in Recent Projects — long after this live view
                  forgets the build.
                </p>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </section>
  )
}

// ── Empty state — nothing is building ────────────────────────────────────────

function EmptyBuildCard({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  return (
    <Card className="border-neon/20 bg-neon/[0.03]">
      <CardContent className="flex flex-col items-center gap-4 p-6 text-center sm:p-10">
        <span className="neon-glow flex h-14 w-14 items-center justify-center rounded-full border border-neon/40 bg-neon/10">
          <Rocket className="h-7 w-7 text-neon" aria-hidden="true" />
        </span>
        <div className="space-y-1.5">
          <h3 className="text-lg font-bold tracking-tight">Nothing is building right now</h3>
          <p className="mx-auto max-w-md text-sm leading-relaxed text-muted-foreground">
            Start a video and this page becomes its live workshop — the agents, the handoffs and
            the finished film all show up here. Leave and come back any time; the sidebar
            &quot;Run in progress&quot; chip and Recent Projects bring you right back.
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2.5">
          <Button type="button" className="neon-glow h-11" onClick={() => onNavigate('create')}>
            <WandSparkles className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Start a video from the wizard
          </Button>
          <Button
            type="button"
            variant="outline"
            className="h-11 border-neon/40 text-neon hover:bg-neon/10"
            onClick={() => onNavigate('projects')}
          >
            See your projects
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

// ── Expired state — the remembered run is gone from the live view ───────────

function ExpiredBuildCard({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  return (
    <Card className="border-amber-500/30 bg-amber-500/[0.05]">
      <CardContent className="flex flex-col items-center gap-4 p-6 text-center sm:p-10">
        <span className="flex h-14 w-14 items-center justify-center rounded-full border border-amber-500/40 bg-amber-500/10">
          <Clock className="h-7 w-7 text-amber-500" aria-hidden="true" />
        </span>
        <div className="space-y-1.5">
          <h3 className="text-lg font-bold tracking-tight">That build expired</h3>
          <p className="mx-auto max-w-md text-sm leading-relaxed text-muted-foreground">
            The live view keeps finished builds for 4 hours, and this one is past that. Your
            published videos live forever in Recent Projects — nothing you own is lost.
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2.5">
          <Button type="button" className="neon-glow h-11" onClick={() => onNavigate('projects')}>
            See your projects
          </Button>
          <Button
            type="button"
            variant="outline"
            className="h-11 border-neon/40 text-neon hover:bg-neon/10"
            onClick={() => onNavigate('create')}
          >
            <WandSparkles className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Start a new video
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
