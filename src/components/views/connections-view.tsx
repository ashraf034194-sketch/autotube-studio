'use client'

import { useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  Cpu,
  Loader2,
  PauseCircle,
  Plug,
  ShieldCheck,
  WandSparkles,
  Zap
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@/components/ui/collapsible'
import { useToast } from '@/hooks/use-toast'
import { AgentOffice } from '@/components/office/agent-office'
import {
  AgentSettingsCard,
  FlowConnectCard,
  VeoSettingsCard
} from '@/components/studio/studio-tool'
import type { AutopilotSnapshot } from '@/lib/autopilot/types'
import type { AppPage } from '@/lib/ui/pages'

/**
 * ConnectionsView — the studio's connection / login hub (owner request,
 * 2026-10: "flow waghera ka conection ka system ka log page banao, VEO bhi
 * usi mein rakho, taake jab video banane ke dauran disconnect ho to banda
 * connect kar paye easily").
 *
 * One page, every reconnect path:
 *   • Google Flow (AI images)  — sign-in with Google, live view, or the
 *     Cookie-Editor paste. ANY Google account works — no account is locked.
 *   • VEO API                  — paste the Gemini key once, zero browser.
 *   • While a video run is PAUSED mid-build (awaiting images), the amber
 *     banner names it — connect either source below and the run RESUMES
 *     AUTOMATICALLY (this page re-kicks the engine the moment the
 *     connection is live; the server watchdog backs it up).
 *   • The agent office feed renders live on this page, so the strict
 *     Ava→Rex batch protocol is VISIBLE while you reconnect: "Ava → Rex:
 *     batch 1/2 — 20 prompts", "Rex: batch 1 complete — 20/20 images
 *     received".
 */

interface ConnectionsViewProps {
  onNavigate: (page: AppPage) => void
}

/** Minimal bridge status shape (mirrors /api/flow-bridge/status). */
interface BridgeStatusLite {
  ok: boolean
  offline?: boolean
  mode?: 'real' | 'simulation'
  browserRunning?: boolean
  loginState?: 'unknown' | 'needs-login' | 'ready'
  sessionEmail?: string | null
  lastError?: string | null
}

/** One run row from GET /api/autopilot?list=1. */
interface RunListRowLite {
  id: string
  status: 'running' | 'awaiting_images' | 'waiting_quota' | 'completed' | 'failed' | 'cancelled'
  imageSource: string
  createdAt: number
  doneAt: number | null
  stageLabel: string | null
  imagesCompleted: number
  imagesTotal: number
  error: string | null
}

interface AutoRunLite {
  autopilotId: string
  status: 'none' | 'starting' | 'running' | 'completed' | 'partial' | 'error' | 'stopped'
  total?: number
  doneCount?: number
  lastError?: string | null
}

const ACTIVE_STATUSES: RunListRowLite['status'][] = ['running', 'awaiting_images', 'waiting_quota']

function shortId(id: string): string {
  return id.slice(0, 8)
}

function agoLabel(epoch: number): string {
  const s = Math.max(0, Math.round((Date.now() - epoch) / 1000))
  if (s < 90) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m ago`
  return `${Math.round(m / 60)}h ago`
}

export function ConnectionsView({ onNavigate }: ConnectionsViewProps) {
  const { toast } = useToast()

  // ── Connection state (this page's own pollers) ──
  const [bridge, setBridge] = useState<BridgeStatusLite | null>(null)
  const [veo, setVeo] = useState<{ active: boolean; hasKey: boolean; model: string } | null>(null)

  // ── Paused-run awareness ──
  const [awaitingRuns, setAwaitingRuns] = useState<RunListRowLite[]>([])
  const [focusRunId, setFocusRunId] = useState<string | null>(null)
  const [snap, setSnap] = useState<AutopilotSnapshot | null>(null)
  const [engine, setEngine] = useState<AutoRunLite | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  // ── Auto-resume bookkeeping ──
  const readyPrevRef = useRef(false)
  const kickedRef = useRef<Set<string>>(new Set())
  const [resumedRunId, setResumedRunId] = useState<string | null>(null)

  // Bridge health (3s) — the Flow session truth.
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch('/api/flow-bridge/status', { cache: 'no-store' })
        if (alive) setBridge((await res.json()) as BridgeStatusLite)
      } catch {
        if (alive) setBridge(null)
      }
      if (alive) timer = setTimeout(tick, 3000)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  // VEO status (10s — the key rarely changes).
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch('/api/veo', { cache: 'no-store' })
        if (res.ok) {
          const json = (await res.json()) as { ok?: boolean; active?: boolean; hasKey?: boolean; model?: string }
          if (alive) setVeo({ active: json.active === true, hasKey: json.hasKey === true, model: json.model ?? '' })
        }
      } catch {
        /* offline — the tile shows unknown */
      }
      if (alive) timer = setTimeout(tick, 10_000)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  // Run list (4s) — which runs are paused awaiting images, and which run
  // deserves the office feed / engine tile.
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch('/api/autopilot?list=1', { cache: 'no-store' })
        if (res.ok) {
          const data = (await res.json()) as { ok?: boolean; runs?: RunListRowLite[] }
          const rows = data.runs ?? []
          if (alive) {
            const awaiting = rows.filter((r) => r.status === 'awaiting_images' && r.imageSource === 'flow')
            setAwaitingRuns(awaiting)
            setFocusRunId((prev) => {
              if (awaiting.length > 0) return awaiting[0].id
              if (prev) {
                const stillActive = rows.find(
                  (r) => r.id === prev && ACTIVE_STATUSES.includes(r.status)
                )
                return stillActive ? prev : null
              }
              return null
            })
          }
        }
      } catch {
        /* transient — next tick retries */
      }
      if (alive) timer = setTimeout(tick, 4000)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  // Focus-run snapshot (2.5s) — feeds the office feed + banner details.
  // Cleared DERIVED (not set in the effect body): when focusRunId moves,
  // the stale snapshot simply stops matching and renders null until the
  // first fresh poll lands.
  useEffect(() => {
    if (!focusRunId) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch(`/api/autopilot?id=${encodeURIComponent(focusRunId)}`, {
          cache: 'no-store'
        })
        if (alive) {
          if (res.ok) setSnap((await res.json()) as AutopilotSnapshot)
        }
      } catch {
        /* transient */
      }
      if (alive) timer = setTimeout(tick, 2500)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [focusRunId])

  // Engine state for the focus run (2.5s) — the "generating / paused" tile.
  useEffect(() => {
    if (!focusRunId) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch(
          `/api/flow-bridge/auto?autopilotId=${encodeURIComponent(focusRunId)}`,
          { cache: 'no-store' }
        )
        if (alive && res.ok) setEngine((await res.json()) as AutoRunLite)
      } catch {
        /* transient */
      }
      if (alive) timer = setTimeout(tick, 2500)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [focusRunId])

  // ── Derived connection state ──
  const bridgeOffline = !bridge || bridge.offline === true || bridge.ok !== true
  const simOn = !bridgeOffline && bridge?.mode === 'simulation'
  const flowConnected = !bridgeOffline && !simOn && bridge?.loginState === 'ready'
  const flowNeedsLogin = !bridgeOffline && !simOn && bridge?.loginState !== 'ready'
  const veoActive = veo?.active === true
  /** A usable AI-image source: a logged-in Flow session, test mode, or the
   *  VEO API key — the engine can run RIGHT NOW. */
  const anyReady = simOn || flowConnected || veoActive

  /** The snapshot belongs to the CURRENT focus run only (a stale snapshot
   *  from the previous focus must never render for a new one). */
  const focusSnap = snap && snap.id === focusRunId ? snap : null
  const focusEngine = engine && engine.autopilotId === focusRunId ? engine : null

  // 1s clock while a run is in the office view.
  const runLive = focusSnap !== null && ACTIVE_STATUSES.includes(focusSnap.status)
  useEffect(() => {
    if (!runLive) return
    const id = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [runLive])

  // ── AUTO-RESUME (the "bunda connect kar paye easily" rule) ──
  // The moment a source becomes usable while video runs sit paused, this
  // page re-kicks the engine for the newest paused run — ONE attempt per
  // run per ready-episode (a new episode = ready flipped false→true, e.g.
  // the user just pasted fresh cookies or saved a working VEO key). The
  // server-side watchdog and the studio's own auto-start back this up, so
  // a duplicate kick is harmless (startFlowAuto is idempotent).
  useEffect(() => {
    if (anyReady && !readyPrevRef.current) {
      // New episode — a fresh connection just landed. Allow one kick per run.
      kickedRef.current = new Set()
    }
    readyPrevRef.current = anyReady
  }, [anyReady])

  // ENGINE-SHELL RE-KICK (2026-10): the engine itself can die mid-run
  // (dead session, stall, crash) WHILE a usable source exists — the run
  // stays paused with error slots even though it could generate RIGHT
  // NOW. This page re-kicks a dead engine shell (error/stopped/partial)
  // for the newest paused run, bounded to one attempt per 45s (honest
  // failures surface as a toast; startFlowAuto refuses when nothing is
  // usable, so a broken source cannot loop).
  const lastShellKickRef = useRef(0)
  const engineShellDead =
    focusEngine !== null &&
    ['error', 'stopped', 'partial'].includes(focusEngine.status)
  useEffect(() => {
    if (!anyReady || !engineShellDead || awaitingRuns.length === 0) return
    if (Date.now() - lastShellKickRef.current < 45_000) return
    const target = awaitingRuns[0]
    lastShellKickRef.current = Date.now()
    void (async () => {
      try {
        const res = await fetch('/api/flow-bridge/auto', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autopilotId: target.id })
        })
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          alreadyRunning?: boolean
          fallback?: boolean
          error?: string
        }
        if (res.ok && json.ok && !json.alreadyRunning) {
          setResumedRunId(target.id)
          toast({
            title: json.fallback ? 'Run resumed (photo fallback)' : 'Video run resumed',
            description: `The engine was down while the connection was live — ${shortId(target.id)} is generating again automatically.`
          })
        }
      } catch {
        /* transient — the 45s cooldown retries */
      }
    })()
  }, [anyReady, engineShellDead, awaitingRuns, toast])

  useEffect(() => {
    if (!anyReady || awaitingRuns.length === 0) return
    const target = awaitingRuns.find((r) => !kickedRef.current.has(r.id))
    if (!target) return
    kickedRef.current.add(target.id)
    void (async () => {
      try {
        const res = await fetch('/api/flow-bridge/auto', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autopilotId: target.id })
        })
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          alreadyRunning?: boolean
          fallback?: boolean
          error?: string
        }
        if (res.ok && json.ok) {
          setResumedRunId(target.id)
          if (!json.alreadyRunning) {
            toast({
              title: json.fallback ? 'Run resumed (photo fallback)' : 'Video run resumed',
              description: `Connection is back — ${shortId(target.id)} is generating its AI images again automatically. Watch the office feed below.`
            })
          }
        } else {
          // Honest single attempt — kickedRef stops a retry loop; the
          // server watchdog retries when the connection truly heals.
          toast({
            variant: 'destructive',
            title: 'Could not resume the paused run',
            description: (json.error ?? 'The engine refused to start.').slice(0, 180)
          })
        }
      } catch {
        /* transient network blip — the watchdog covers it */
      }
    })()
  }, [anyReady, awaitingRuns, toast])

  // ── Render helpers ──
  const engineOn = focusEngine?.status === 'running' || focusEngine?.status === 'starting'
  const bannerRun = awaitingRuns[0] ?? null

  const flowTile = {
    label: 'Google Flow',
    state: bridgeOffline ? 'offline' : flowConnected ? 'connected' : simOn ? 'test mode' : flowNeedsLogin ? 'sign-in needed' : 'checking…',
    tone: flowConnected ? 'ok' : simOn ? 'info' : bridgeOffline ? 'muted' : 'warn',
    detail: flowConnected
      ? bridge?.sessionEmail ?? 'logged in'
      : simOn
        ? 'placeholder frames (no Google)'
        : bridgeOffline
          ? 'bridge service not running'
          : 'paste a fresh Cookie-Editor export'
  } as const

  const veoTile = {
    label: 'VEO API',
    state: veoActive ? 'active' : veo?.hasKey ? 'disabled' : veo === null ? 'checking…' : 'key pending',
    tone: veoActive ? 'info' : 'muted',
    detail: veoActive ? veo?.model || 'gemini image model' : 'direct generation, no browser'
  } as const

  const engineTile = {
    label: 'Image engine',
    state: !focusRunId ? 'idle' : engineOn ? 'generating' : bannerRun ? 'paused' : 'idle',
    tone: engineOn ? 'info' : bannerRun ? 'warn' : 'muted',
    detail: engineOn
      ? `${focusEngine?.doneCount ?? focusSnap?.live?.images?.completed ?? 0}/${focusEngine?.total ?? focusSnap?.live?.images?.total ?? 0} images landed`
      : bannerRun
        ? `waiting for a connection (${shortId(bannerRun.id)})`
        : 'no paused runs'
  } as const

  const imagesStageActive = Boolean(
    focusSnap?.stages.find((s) => s.key === 'images')?.status === 'active'
  )

  return (
    <div className="space-y-6">
      {/* ── Page header ── */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
      >
        <h1 className="flex items-center gap-2.5 text-xl font-bold sm:text-2xl">
          <span className="neon-glow flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-neon/40 bg-neon/10">
            <Plug className="h-5 w-5 text-neon" aria-hidden="true" />
          </span>
          Connections
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
          The studio&rsquo;s login &amp; reconnect page — Google Flow (AI images) and the VEO API
          live here. When a video build disconnects mid-run, connect either source and the paused
          run resumes automatically. No hunting through other pages.
        </p>
      </motion.div>

      {/* ── Paused-run banner ── */}
      {awaitingRuns.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
          role="status"
          aria-label="Paused video runs waiting for a connection"
        >
          <Card className="border-amber-500/40 bg-amber-500/[0.06]">
            <CardHeader className="pb-2">
              <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                <PauseCircle className="h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
                {awaitingRuns.length === 1
                  ? '1 video run is paused mid-build'
                  : `${awaitingRuns.length} video runs are paused mid-build`}
                {anyReady ? (
                  <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
                    <Check className="mr-1 h-3 w-3" aria-hidden="true" />
                    connection is live — resuming
                  </Badge>
                ) : (
                  <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 text-amber-500">
                    waiting for you to connect
                  </Badge>
                )}
              </CardTitle>
              <CardDescription className="text-xs">
                Strict AI mode: these runs only accept AI images — they wait (real photos are never
                substituted). Connect Google Flow or the VEO API below and they continue by
                themselves.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 pt-0">
              {awaitingRuns.slice(0, 3).map((r) => (
                <div
                  key={r.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-amber-500/25 bg-background/60 px-3 py-2 text-xs"
                >
                  <span className="font-mono text-[10px] text-muted-foreground">{shortId(r.id)}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={r.stageLabel ?? r.error ?? ''}>
                    {r.stageLabel ?? r.error ?? 'paused at the AI-image stage'}
                  </span>
                  {r.imagesTotal > 0 && (
                    <span className="shrink-0 tabular-nums">
                      {r.imagesCompleted}/{r.imagesTotal} images
                    </span>
                  )}
                  <span className="shrink-0 text-muted-foreground">{agoLabel(r.createdAt)}</span>
                  {resumedRunId === r.id || engineOn ? (
                    <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
                      <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                      resuming
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="border-amber-500/30 text-amber-500">
                      paused
                    </Badge>
                  )}
                </div>
              ))}
              {!anyReady && (
                <p className="flex items-center gap-1.5 pt-1 text-[11px] text-amber-600 dark:text-amber-400">
                  <ArrowRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                  Connect below — the run picks up exactly where it stopped (kept images stay, only
                  the missing ones generate).
                </p>
              )}
            </CardContent>
          </Card>
        </motion.div>
      )}

      {/* ── Connection status tiles ── */}
      <div className="grid gap-3 sm:grid-cols-3">
        {[flowTile, veoTile, engineTile].map((tile) => (
          <div
            key={tile.label}
            className="rounded-lg border bg-card p-3"
            aria-label={`${tile.label} status: ${tile.state}`}
          >
            <div className="flex items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-xs font-semibold">
                {tile.label === 'Google Flow' ? (
                  <Bot className="h-3.5 w-3.5 text-neon" aria-hidden="true" />
                ) : tile.label === 'VEO API' ? (
                  <Zap className="h-3.5 w-3.5 text-neon" aria-hidden="true" />
                ) : (
                  <Cpu className="h-3.5 w-3.5 text-neon" aria-hidden="true" />
                )}
                {tile.label}
              </p>
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                  tile.tone === 'ok'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                    : tile.tone === 'info'
                      ? 'border-neon/30 bg-neon/10 text-neon'
                      : tile.tone === 'warn'
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-500'
                        : 'border-border bg-muted/60 text-muted-foreground'
                }`}
              >
                {tile.tone === 'ok' || tile.tone === 'info' ? (
                  <Check className="h-2.5 w-2.5" aria-hidden="true" />
                ) : tile.tone === 'warn' ? (
                  <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
                ) : null}
                {tile.state}
              </span>
            </div>
            <p className="mt-1.5 truncate text-[11px] text-muted-foreground" title={tile.detail}>
              {tile.detail}
            </p>
          </div>
        ))}
      </div>

      {/* ── Live office feed (the strict Ava→Rex batch protocol, visible) ── */}
      {focusRunId && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
        >
          <AgentOffice
            snap={focusSnap}
            now={nowTick}
            aiPaused={imagesStageActive && !anyReady && focusSnap?.status === 'awaiting_images'}
            aiChecking={imagesStageActive && bridge === null && focusSnap?.status === 'awaiting_images'}
            onNavigate={onNavigate}
          />
        </motion.div>
      )}

      {/* ── The two connection cards ── */}
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Google Flow — the primary AI-image source */}
        <div className="min-w-0 space-y-4">
          <FlowConnectCard />

          {/* Any-account note (owner rule: "koi bhi Flow account connect ho") */}
          <div className="rounded-lg border border-neon/20 bg-neon/[0.04] px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
            <p className="flex items-start gap-1.5">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
              <span>
                <span className="font-semibold text-foreground">Any Google account works — no account lock.</span>{' '}
                Paste a fresh Cookie-Editor export to switch accounts instantly (the engine drives
                one live Flow session at a time). Exports die ~2 hours after leaving your browser,
                so always press Export right before pasting.
              </span>
            </p>
          </div>
        </div>

        {/* VEO API — the no-browser path */}
        <div className="min-w-0 space-y-4">
          <VeoSettingsCard />
        </div>
      </div>

      {/* ── Advanced: the Flow Agent engine knobs (batch 20, retries) ── */}
      <Collapsible className="rounded-lg border bg-card">
        <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 px-4 py-3 text-left">
          <span className="flex items-center gap-2 text-sm font-medium">
            <WandSparkles className="h-4 w-4 text-neon" aria-hidden="true" />
            Agent engine settings — batch size, model, retries
          </span>
          <ChevronDown
            className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="border-t px-4 pb-4 pt-1">
          <p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
            The strict Ava→Rex protocol runs with these values: one batch at a time (default 20
            prompts), Agent mode ON with the whole block pasted at once, bridge retries 3 per
            broken tile, app re-queues failed slots for up to 3 more rounds, and near-duplicate
            prompts are re-anchored to their own narration chunk.
          </p>
          <AgentSettingsCard />
        </CollapsibleContent>
      </Collapsible>

      {/* ── How reconnection works ── */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">How reconnection works mid-video</CardTitle>
          <CardDescription className="text-xs">
            What happens the moment you connect — nothing is lost.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <ol className="grid gap-2 text-xs leading-relaxed text-muted-foreground sm:grid-cols-3">
            <li className="rounded-md border bg-background/60 px-3 py-2.5">
              <span className="font-semibold text-foreground">1 · Connect here.</span> Sign in
              with Google, paste a fresh Cookie-Editor export, or save a working VEO key — right
              on this page.
            </li>
            <li className="rounded-md border bg-background/60 px-3 py-2.5">
              <span className="font-semibold text-foreground">2 · The run resumes itself.</span>{' '}
              This page re-kicks the engine instantly; the server watchdog backs it up. Kept
              images stay — only the missing ones generate, batch by batch (20 at a time).
            </li>
            <li className="rounded-md border bg-background/60 px-3 py-2.5">
              <span className="font-semibold text-foreground">3 · Watch it live.</span> The office
              feed above shows every handoff: &ldquo;Ava → Rex: batch 1/2 — 20 prompts&rdquo;,
              &ldquo;Rex: batch 1 complete&rdquo;, each image landing in its slot. Video assembly
              continues automatically when the last image lands.
            </li>
          </ol>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => onNavigate('build')}
            >
              <ArrowRight className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Open the live build page
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => onNavigate('flow')}
            >
              <Bot className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Flow studio (start a video)
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
