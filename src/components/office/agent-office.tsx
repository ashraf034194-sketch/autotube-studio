'use client'

// ── The Agent Office — AutoTube's live studio floor ───────────────────────────
//
// The user asked for the studio to feel like a real office: one specialist
// per task, each sitting at a desk with a computer, visibly working — and
// when one agent finishes and hands the work to the next, the handoff itself
// is visible. This component renders exactly that:
//
//   Maya (Script Doctor) → Leo (Voice Artist) → Ava (Art Director)
//   → Rex (Image Farm, scenes render in parallel) → Rio (Video Editor)
//   → Sky (Publisher: SEO pack, thumbnail, upload booking)
//
// Every desk status is derived HONESTLY from the autopilot snapshot —
// nothing is faked. The handoffs replay the server's office event feed
// (logOfficeEvent) as glowing packages that physically fly between desks.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Image from 'next/image'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  AlertTriangle,
  Camera,
  Check,
  Clock,
  Copy,
  Download,
  Loader2,
  Package,
  RotateCw,
  Rocket,
  Users,
  X,
  Youtube,
  Zap
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { useToast } from '@/hooks/use-toast'
import type { AppPage } from '@/lib/ui/pages'
import type { RunInfo } from '@/lib/ui/run-store'
import {
  OFFICE_CHAIN,
  type AutopilotSnapshot,
  type AutopilotStage,
  type AutopilotStageKey,
  type ImageSlotLive,
  type OfficeAgentKey,
  type OfficeEvent,
  type PublishState
} from '@/lib/autopilot/types'

// ── The roster ───────────────────────────────────────────────────────────────

interface AgentMeta {
  name: string
  role: string
  /** Desk accent (hex) — rings, glows, monitor details. */
  color: string
  avatar: string
}

const AGENT_META: Record<OfficeAgentKey, AgentMeta> = {
  rewrite: {
    name: 'Maya',
    role: 'Script Doctor',
    color: '#f59e0b',
    avatar: '/office/agents/maya.png'
  },
  voiceover: {
    name: 'Leo',
    role: 'Voice Artist',
    color: '#ec4899',
    avatar: '/office/agents/leo.png'
  },
  prompts: {
    name: 'Ava',
    role: 'Art Director',
    color: '#a855f7',
    avatar: '/office/agents/ava.png'
  },
  images: {
    name: 'Rex',
    role: 'Image Farm',
    color: '#00c2ff',
    avatar: '/office/agents/rex.png'
  },
  video: {
    name: 'Rio',
    role: 'Video Editor',
    color: '#34d399',
    avatar: '/office/agents/rio.png'
  },
  publish: {
    name: 'Sky',
    role: 'Publisher',
    color: '#ef4444',
    avatar: '/office/agents/sky.png'
  },
  system: {
    name: 'Studio',
    role: 'AutoTube OS',
    color: '#94a3b8',
    avatar: ''
  }
}

/** Roles swap honestly in real-photo (search) mode. */
function roleFor(key: OfficeAgentKey, search: boolean): string {
  if (!search) return AGENT_META[key].role
  if (key === 'prompts') return 'Photo Scout'
  if (key === 'images') return 'Photo Scouts'
  return AGENT_META[key].role
}

// ── Desk state (derived 100% from the snapshot) ──────────────────────────────

type DeskStatus = 'waiting' | 'working' | 'done' | 'error'

interface DeskState {
  key: Exclude<OfficeAgentKey, 'system'>
  name: string
  role: string
  color: string
  avatar: string
  status: DeskStatus
  detail: string | null
  progress: number | null
  voice: { done: number; total: number; duration?: number; chunks?: number } | null
  images:
    | { done: number; total: number; failed: number; slots: ImageSlotLive[]; error?: string | null }
    | null
  video: { progress: number; eta: number | null; stageLabel: string | null; duration?: number; mb?: number } | null
  publish: { status: PublishState['status']; title: string | null; scheduledAt: number | null; error: string | null } | null
  words: { original?: number; rewritten?: number } | null
}

function stageOf(snap: AutopilotSnapshot | null, key: AutopilotStageKey): AutopilotStage | null {
  return snap?.stages.find((s) => s.key === key) ?? null
}

function statusFromStage(st: AutopilotStage | null): DeskStatus {
  if (!st) return 'waiting'
  if (st.status === 'active') return 'working'
  if (st.status === 'done') return 'done'
  if (st.status === 'error') return 'error'
  return 'waiting'
}

/** The publisher desk is driven by the publish plan/state, not a stage. */
function publishDesk(snap: AutopilotSnapshot | null): DeskState {
  const meta = AGENT_META.publish
  const plan = snap?.publishPlan ?? null
  const pub = snap?.publish ?? null
  const jobDone = snap?.status === 'completed'

  if (!plan) {
    return {
      key: 'publish',
      name: meta.name,
      role: meta.role,
      color: meta.color,
      avatar: meta.avatar,
      status: jobDone ? 'done' : 'waiting',
      detail: jobDone ? 'Video saved — no upload was booked for this run.' : null,
      progress: null,
      voice: null,
      images: null,
      video: null,
      publish: null,
      words: null
    }
  }

  if (pub?.status === 'scheduled') {
    return {
      key: 'publish',
      name: meta.name,
      role: meta.role,
      color: meta.color,
      avatar: meta.avatar,
      status: 'done',
      detail: `Upload booked — goes live ${formatWhen(plan.scheduledAt)}${pub.title ? ` as "${pub.title}"` : ''}`,
      progress: 100,
      voice: null,
      images: null,
      video: null,
      publish: { status: 'scheduled', title: pub.title ?? null, scheduledAt: plan.scheduledAt, error: null },
      words: null
    }
  }

  if (pub?.status === 'failed') {
    return {
      key: 'publish',
      name: meta.name,
      role: meta.role,
      color: meta.color,
      avatar: meta.avatar,
      status: 'error',
      detail: pub.error ?? 'The upload could not be booked.',
      progress: null,
      voice: null,
      images: null,
      video: null,
      publish: { status: 'failed', title: pub.title ?? null, scheduledAt: plan.scheduledAt, error: pub.error ?? null },
      words: null
    }
  }

  // pending / seo / thumbnail — or the job just finished and finalize is starting
  const active = (pub && (pub.status === 'seo' || pub.status === 'thumbnail')) || jobDone
  if (active) {
    const detail =
      pub?.status === 'seo'
        ? 'Writing the title, description & tags (SEO pack)…'
        : pub?.status === 'thumbnail'
          ? 'Painting the viral thumbnail…'
          : 'Booking the automatic upload…'
    return {
      key: 'publish',
      name: meta.name,
      role: meta.role,
      color: meta.color,
      avatar: meta.avatar,
      status: 'working',
      detail,
      progress: null,
      voice: null,
      images: null,
      video: null,
      publish: { status: pub?.status ?? 'pending', title: pub?.title ?? null, scheduledAt: plan.scheduledAt, error: null },
      words: null
    }
  }

  return {
    key: 'publish',
    name: meta.name,
    role: meta.role,
    color: meta.color,
    avatar: meta.avatar,
    status: 'waiting',
    detail: null,
    progress: null,
    voice: null,
    images: null,
    video: null,
    publish: { status: 'pending', title: null, scheduledAt: plan.scheduledAt, error: null },
    words: null
  }
}

function deriveDesks(snap: AutopilotSnapshot | null): DeskState[] {
  const search = snap?.settings.imageSource === 'search'
  const desks: DeskState[] = []

  // OFFICE_CHAIN is typed broadly; the desk loop genuinely excludes 'system'.
  const chain = OFFICE_CHAIN as Exclude<OfficeAgentKey, 'system'>[]
  for (const key of chain) {
    if (key === 'publish') {
      desks.push(publishDesk(snap))
      continue
    }
    const meta = AGENT_META[key]
    const st = stageOf(snap, key)
    const status = statusFromStage(st)
    const live = snap?.live
    desks.push({
      key,
      name: meta.name,
      role: roleFor(key, search),
      color: meta.color,
      avatar: meta.avatar,
      status,
      detail: st?.detail ?? null,
      progress: st?.progress ?? null,
      voice:
        key === 'voiceover' && live
          ? {
              done: live.voiceover.completedChunks,
              total: live.voiceover.totalChunks,
              duration: snap?.artifacts.voiceover?.durationSeconds,
              chunks: snap?.artifacts.voiceover?.chunkCount
            }
          : null,
      images:
        key === 'images' && live
          ? {
              done: live.images.completed,
              total: live.images.total,
              failed: live.images.failed,
              slots: live.images.slots,
              error: live.images.error ?? null
            }
          : null,
      video:
        key === 'video' && live
          ? {
              progress: live.video.progress,
              eta: live.video.etaSeconds ?? null,
              stageLabel: live.video.stage,
              duration: snap?.artifacts.video?.videoDuration,
              mb: snap?.artifacts.video?.fileSize
                ? snap.artifacts.video.fileSize / 1024 / 1024
                : undefined
            }
          : null,
      publish: null,
      words:
        key === 'rewrite'
          ? { original: snap?.artifacts.originalWordCount, rewritten: snap?.artifacts.rewrittenWordCount }
          : null
    })
  }
  return desks
}

// ── Small helpers ────────────────────────────────────────────────────────────

function formatElapsed(seconds: number): string {
  const s = Math.max(0, seconds)
  const m = Math.floor(s / 60)
  return `${m}:${String(Math.round(s) % 60).padStart(2, '0')}`
}

function formatWhen(epoch: number): string {
  return new Date(epoch).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

/** 161 → "2m 41s" (finished-video length, human style). */
function formatVideoLength(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const r = s % 60
  return r === 0 ? `${m}m` : `${m}m ${r}s`
}

function relTime(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 5) return 'now'
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h`
}

/** Overall 0-100 progress (same math as the old checklist). */
function overallProgress(snap: AutopilotSnapshot | null): number {
  if (!snap) return 0
  let sum = 0
  for (const st of snap.stages) {
    if (st.status === 'done') {
      sum += 1
    } else if (st.status === 'active') {
      if (st.key === 'images') {
        const total = snap.live.images.total
        sum += total > 0 ? Math.min(1, snap.live.images.completed / total) : 0.1
      } else if (st.key === 'video' && st.progress != null) {
        sum += Math.min(1, Math.max(0, st.progress) / 100)
      } else if (st.key === 'voiceover' && snap.live.voiceover.totalChunks > 0) {
        sum += Math.min(1, snap.live.voiceover.completedChunks / snap.live.voiceover.totalChunks)
      } else if (st.key === 'rewrite') {
        sum += 0.5
      }
    }
  }
  return Math.round((sum / snap.stages.length) * 100)
}

// ── Status chip ──────────────────────────────────────────────────────────────

function StatusChip({ status, color }: { status: DeskStatus; color: string }) {
  if (status === 'working') {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
        style={{ borderColor: `${color}66`, backgroundColor: `${color}1a`, color }}
      >
        <span className="relative flex h-1.5 w-1.5">
          <span
            className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75"
            style={{ backgroundColor: color }}
          />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} />
        </span>
        Working
      </span>
    )
  }
  if (status === 'done') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-500">
        <Check className="h-2.5 w-2.5" aria-hidden="true" />
        Done
      </span>
    )
  }
  if (status === 'error') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-destructive/50 bg-destructive/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-destructive">
        <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
        Stuck
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground/60">
      On break
    </span>
  )
}

// ── SEO package micro-controls (VIDEO COMPLETE panel) ────────────────────────

/** Internal quality score chip (production req #27): the auto-generated
 * SEO package carries scores from AutoTube's OWN measurable checklist
 * (relevance, clarity, keyword coverage…). They are always labeled
 * "internal" and never presented as YouTube's own numbers.
 * ≥90 emerald · ≥75 amber · else neutral. */
function ScoreBadge({ label, score }: { label: string; score?: number }) {
  if (score == null) return null
  const tone =
    score >= 90
      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
      : score >= 75
        ? 'border-amber-500/40 bg-amber-500/10 text-amber-500'
        : 'border-border/60 bg-muted/40 text-muted-foreground'
  return (
    <Badge
      variant="outline"
      title={`${label} — internal quality score (AutoTube's own checklist, not a YouTube metric)`}
      className={`shrink-0 border px-2 text-[10px] font-bold tabular-nums ${tone}`}
    >
      {score}/100 internal
    </Badge>
  )
}

/** Tiny "Copy" button used inside each SEO package block. */
function CopyBlockButton({
  ariaLabel,
  onCopy,
  disabled
}: {
  ariaLabel: string
  onCopy: () => void
  disabled?: boolean
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={onCopy}
      disabled={disabled}
      aria-label={ariaLabel}
      title="Copy to clipboard"
      className="h-7 shrink-0 gap-1 px-2 text-[10px] font-semibold"
    >
      <Copy className="size-3" aria-hidden="true" />
      Copy
    </Button>
  )
}

// ── Avatar (generated portrait + graceful fallback) ──────────────────────────

function AgentAvatar({ desk }: { desk: DeskState }) {
  const [broken, setBroken] = useState(false)
  const working = desk.status === 'working'
  const initial = desk.name.slice(0, 1)
  return (
    <span className="relative inline-flex shrink-0">
      <motion.span
        className="inline-flex"
        animate={working ? { y: [0, -2.5, 0] } : { y: 0 }}
        transition={working ? { duration: 1.6, repeat: Infinity, ease: 'easeInOut' } : { duration: 0.2 }}
      >
        {broken || !desk.avatar ? (
          <span
            className="flex h-12 w-12 items-center justify-center rounded-full border text-base font-bold"
            style={{ borderColor: `${desk.color}66`, backgroundColor: `${desk.color}1f`, color: desk.color }}
          >
            {initial}
          </span>
        ) : (
          <Image
            src={desk.avatar}
            alt=""
            width={96}
            height={96}
            onError={() => setBroken(true)}
            className={`h-12 w-12 rounded-full object-cover ${desk.status === 'waiting' ? 'opacity-70 saturate-[0.55]' : ''}`}
            style={{ boxShadow: `0 0 0 2px ${desk.color}${desk.status === 'working' ? 'aa' : '44'}` }}
          />
        )}
      </motion.span>

      {/* status badge */}
      {desk.status === 'working' && (
        <span
          className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border bg-card"
          style={{ borderColor: `${desk.color}88` }}
        >
          <Loader2 className="h-2.5 w-2.5 animate-spin" style={{ color: desk.color }} aria-hidden="true" />
        </span>
      )}
      {desk.status === 'done' && (
        <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-emerald-500/60 bg-card">
          <Check className="h-2.5 w-2.5 text-emerald-500" aria-hidden="true" />
        </span>
      )}
      {desk.status === 'error' && (
        <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-destructive/60 bg-card">
          <X className="h-2.5 w-2.5 text-destructive" aria-hidden="true" />
        </span>
      )}

      {/* sleeping z's while on break */}
      {desk.status === 'waiting' && (
        <motion.span
          className="pointer-events-none absolute -top-1.5 -right-1 select-none text-[10px] font-bold text-muted-foreground/70"
          animate={{ opacity: [0.15, 0.75, 0.15], y: [0, -3, 0] }}
          transition={{ duration: 2.6, repeat: Infinity, ease: 'easeInOut' }}
        >
          z z
        </motion.span>
      )}
    </span>
  )
}

// ── Monitor screens (one per desk — the "computer" each agent works on) ──────

function MonitorShell({
  children,
  color,
  active
}: {
  children: React.ReactNode
  color: string
  active: boolean
}) {
  return (
    <div className="relative mt-3" aria-hidden="true">
      <div
        className="relative h-[74px] overflow-hidden rounded-lg border border-black/70 sm:h-[84px]"
        style={{
          background: 'linear-gradient(180deg, #05070d 0%, #070a12 100%)',
          boxShadow: active ? `inset 0 0 22px ${color}14, 0 0 10px ${color}0d` : 'inset 0 0 18px rgba(0,0,0,0.55)'
        }}
      >
        {children}
        {/* travelling scanline while the desk is busy */}
        {active && (
          <motion.div
            className="absolute inset-x-0 h-7 bg-gradient-to-b from-transparent via-white/[0.05] to-transparent"
            initial={{ y: -30 }}
            animate={{ y: 100 }}
            transition={{ duration: 2.8, repeat: Infinity, ease: 'linear' }}
          />
        )}
        <div className="pointer-events-none absolute inset-0 rounded-lg shadow-[inset_0_0_16px_rgba(0,0,0,0.5)]" />
      </div>
      {/* CRT stand */}
      <div className="mx-auto h-1.5 w-12 rounded-b-md bg-border" />
      <div className="mx-auto h-[3px] w-24 rounded-full bg-black/50 blur-[2px]" />
    </div>
  )
}

function ScreenLabel({
  children,
  color,
  title
}: {
  children: React.ReactNode
  color: string
  title?: string
}) {
  return (
    <p
      className="absolute inset-x-0 bottom-0 truncate bg-black/40 px-2 py-[3px] text-[9.5px] font-medium tabular-nums"
      style={{ color }}
      title={title}
    >
      {children}
    </p>
  )
}

function ScriptScreen({ desk }: { desk: DeskState }) {
  const c = desk.color
  const widths = ['86%', '64%', '78%', '52%']
  const working = desk.status === 'working'
  return (
    <MonitorShell color={c} active={working}>
      <div className="space-y-[7px] p-3 pb-5">
        {widths.map((w, i) =>
          working ? (
            <motion.div
              key={i}
              className="h-[5px] rounded-full"
              style={{ width: w, backgroundColor: `${c}55` }}
              animate={{ opacity: [0.3, 1, 0.3] }}
              transition={{ duration: 1.7, repeat: Infinity, delay: i * 0.3 }}
            />
          ) : (
            <div
              key={i}
              className="h-[5px] rounded-full"
              style={{
                width: w,
                backgroundColor: desk.status === 'done' ? `${c}66` : `${c}22`,
                opacity: desk.status === 'done' ? 1 : 0.5
              }}
            />
          )
        )}
        {working && (
          <motion.span
            className="inline-block h-[7px] w-[7px] rounded-[1px]"
            style={{ backgroundColor: c }}
            animate={{ opacity: [1, 0, 1] }}
            transition={{ duration: 0.9, repeat: Infinity }}
          />
        )}
      </div>
      <ScreenLabel color={desk.status === 'done' ? '#34d399' : `${c}cc`}>
        {working
          ? 'drafting…'
          : desk.status === 'done'
            ? `${desk.words?.rewritten ?? '—'} words polished`
            : 'waiting for the script'}
      </ScreenLabel>
    </MonitorShell>
  )
}

const WAVE = [0.45, 0.75, 0.55, 0.9, 0.6, 0.8, 0.5, 0.7, 0.65, 0.85, 0.5, 0.75, 0.55, 0.8, 0.6, 0.9]

function VoiceScreen({ desk }: { desk: DeskState }) {
  const c = desk.color
  const working = desk.status === 'working'
  const done = desk.status === 'done'
  const v = desk.voice
  return (
    <MonitorShell color={c} active={working}>
      <div className="flex h-full items-center gap-[3px] px-3 pb-4 pt-3">
        {WAVE.map((h, i) =>
          working ? (
            <motion.span
              key={i}
              className="w-[5px] origin-bottom rounded-[2px]"
              style={{ height: '70%', backgroundColor: `${c}88` }}
              animate={{ scaleY: [0.25, h, 0.4, h * 0.8, 0.25] }}
              transition={{ duration: 1.15, repeat: Infinity, delay: i * 0.06, ease: 'easeInOut' }}
            />
          ) : (
            <span
              key={i}
              className="w-[5px] rounded-[2px]"
              style={{
                height: `${h * 70}%`,
                backgroundColor: done ? `${c}77` : `${c}22`,
                opacity: done ? 1 : 0.5
              }}
            />
          )
        )}
      </div>
      <ScreenLabel color={done ? '#34d399' : `${c}cc`}>
        {working
          ? `recording chunk ${v?.done ?? 0}/${v?.total ?? 0}`
          : done
            ? `${v?.chunks ?? v?.total ?? '—'} chunks · ${Math.round(v?.duration ?? 0)}s voiced`
            : 'booth is quiet'}
      </ScreenLabel>
    </MonitorShell>
  )
}

const ART_TAGS = ['scene 01', 'scene 02', 'cinematic', 'gold light', 'wide shot', 'style DNA']

function ArtScreen({ desk }: { desk: DeskState }) {
  const c = desk.color
  const working = desk.status === 'working'
  const done = desk.status === 'done'
  return (
    <MonitorShell color={c} active={working}>
      <div className="flex flex-wrap content-start gap-1.5 p-3 pb-5">
        {ART_TAGS.map((t, i) =>
          working ? (
            <motion.span
              key={t}
              className="rounded-full border px-2 py-[2px] text-[9px] font-medium"
              style={{ borderColor: `${c}55`, color: `${c}dd` }}
              animate={{ opacity: [0.15, 1, 1, 0.15] }}
              transition={{ duration: 3, repeat: Infinity, delay: i * 0.45 }}
            >
              {t}
            </motion.span>
          ) : (
            <span
              key={t}
              className="rounded-full border px-2 py-[2px] text-[9px] font-medium"
              style={{
                borderColor: done ? `${c}55` : `${c}22`,
                color: done ? `${c}dd` : `${c}55`,
                opacity: done ? 1 : 0.45
              }}
            >
              {t}
            </span>
          )
        )}
      </div>
      <ScreenLabel color={done ? '#34d399' : `${c}cc`}>
        {working ? 'writing the visual prompts…' : done ? 'visual plan locked' : 'moodboard is empty'}
      </ScreenLabel>
    </MonitorShell>
  )
}

function FarmScreen({
  desk,
  onRetry,
  retryBusy
}: {
  desk: DeskState
  onRetry?: () => void
  retryBusy?: boolean
}) {
  const c = desk.color
  // watcher-ping-2026-11
// HONESTY FIX (the "stuck rendering in parallel" report): when the engine
  // ended partial/paused, live.images.error is set — the farm must NOT keep
  // animating "rendering in parallel" over a halted engine. A retry
  // (startSearchAuto) clears the error and the live label returns.
  const stallError = desk.images?.error ?? null
  const working = desk.status === 'working' && !stallError
  const done = desk.status === 'done'
  const im = desk.images
  const total = im?.total ?? 0
  const completed = im?.done ?? 0
  const failed = im?.failed ?? 0
  const shown = Math.min(total > 0 ? total : 8, 16)
  const overflow = total - shown
  const slots = im?.slots ?? []

  const tileState = (i: number): 'done' | 'next' | 'pending' | 'error' => {
    if (slots.length === total && total > 0) {
      const st = slots[i]?.status ?? 'pending'
      if (st === 'done') return 'done'
      if (st === 'error') return 'error'
      if (working && i >= completed && i < completed + 3) return 'next'
      return 'pending'
    }
    if (i < completed) return 'done'
    if (working && i >= completed && i < completed + 3) return 'next'
    return 'pending'
  }

  return (
    <div>
      <MonitorShell color={c} active={working}>
      <div className="grid grid-cols-8 gap-[4px] p-2.5 pb-5">
        {Array.from({ length: shown }, (_, i) => {
          const st = tileState(i)
          if (st === 'done') {
            return (
              <motion.span
                key={i}
                className="h-[13px] rounded-[3px]"
                style={{ backgroundColor: `${c}99`, boxShadow: `0 0 5px ${c}44` }}
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: 'spring', stiffness: 320, damping: 18 }}
              />
            )
          }
          if (st === 'error') {
            return (
              <span
                key={i}
                className="h-[13px] rounded-[3px] border border-destructive/50 bg-destructive/25"
                title="failed"
              />
            )
          }
          if (st === 'next') {
            return (
              <motion.span
                key={i}
                className="h-[13px] rounded-[3px] border"
                style={{ borderColor: `${c}77`, backgroundColor: `${c}1a` }}
                animate={{ opacity: [0.35, 1, 0.35] }}
                transition={{ duration: 1.05, repeat: Infinity, delay: (i - completed) * 0.18 }}
              />
            )
          }
          return <span key={i} className="h-[13px] rounded-[3px] border border-border/40 bg-border/10" />
        })}
        {overflow > 0 && (
          <span className="flex h-[13px] items-center justify-center rounded-[3px] border border-border/50 text-[8px] font-bold tabular-nums text-muted-foreground">
            +{overflow}
          </span>
        )}
      </div>
      <ScreenLabel color={done ? '#34d399' : stallError ? '#f87171cc' : `${c}cc`} title={stallError ?? undefined}>
        {total > 0
          ? stallError
            ? `${completed}/${total} scenes · paused — retry the fetch engine`
            : `${completed}/${total} scenes${failed > 0 ? ` · ${failed} retry` : ''}${working ? ' · rendering in parallel' : done ? ' · all done' : ''}`
          : 'farm is idle'}
      </ScreenLabel>
      </MonitorShell>
      {/* RETRY THE FETCH ENGINE (owner report 2026-12: "aik to yaha retry ka
          button nahi ha") — the honest-pause label SAYS "retry the fetch
          engine" but there was nothing to click. One tap restarts the search
          engine server-side: failed slots re-open, fresh sub-topic queries +
          deep engine pages are tried, completed photos stay on disk. */}
      {stallError && onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retryBusy}
          className="mt-1.5 flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-lg border border-neon/40 bg-neon/10 px-2.5 py-1.5 text-[11px] font-bold text-neon transition-colors hover:bg-neon/20 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {retryBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {retryBusy ? 'Restarting the fetch engine…' : 'Retry the fetch engine'}
        </button>
      )}
    </div>
  )
}

const TRACKS: number[][] = [
  [32, 20, 48],
  [18, 42, 40],
  [55, 45]
]

function EditorScreen({ desk }: { desk: DeskState }) {
  const c = desk.color
  const working = desk.status === 'working'
  const done = desk.status === 'done'
  const v = desk.video
  const pct = Math.min(100, Math.max(0, v?.progress ?? 0))
  return (
    <MonitorShell color={c} active={working}>
      <div className="relative space-y-[6px] p-3 pb-5">
        {TRACKS.map((track, r) => (
          <div key={r} className="flex gap-[3px]">
            {track.map((w, s) => (
              <motion.span
                key={s}
                className="h-[9px] rounded-[2px]"
                style={{
                  width: `${w}%`,
                  backgroundColor: done ? '#34d39966' : working ? `${c}44` : `${c}18`,
                  opacity: done ? 1 : 0.85
                }}
                animate={working ? { opacity: [0.45, 0.95, 0.45] } : undefined}
                transition={working ? { duration: 1.8, repeat: Infinity, delay: (r + s) * 0.25 } : undefined}
              />
            ))}
          </div>
        ))}
        {/* playhead */}
        {(working || done) && (
          <span
            className="absolute bottom-1 top-1 w-[2px] rounded-full transition-all duration-500"
            style={{
              left: `calc(${done ? 100 : pct}% - 1px)`,
              backgroundColor: done ? '#34d399' : c,
              boxShadow: `0 0 6px ${done ? '#34d399' : c}aa`
            }}
          />
        )}
      </div>
      <ScreenLabel color={done ? '#34d399' : `${c}cc`}>
        {working
          ? `${v?.stageLabel ?? 'rendering'} · ${pct}%${v?.eta ? ` · ~${Math.round(v.eta)}s left` : ''}`
          : done
            ? `final cut · ${Math.round(v?.duration ?? 0)}s${v?.mb ? ` · ${v.mb.toFixed(1)} MB` : ''}`
            : 'timeline is empty'}
      </ScreenLabel>
    </MonitorShell>
  )
}

function PublisherScreen({ desk }: { desk: DeskState }) {
  const c = desk.color
  const working = desk.status === 'working'
  const done = desk.status === 'done'
  const pub = desk.publish
  const status = pub?.status ?? 'pending'
  return (
    <MonitorShell color={c} active={working}>
      <div className="flex items-center gap-2.5 p-3 pb-5">
        {status === 'thumbnail' || done ? (
          <motion.span
            className="flex h-9 w-16 shrink-0 items-center justify-center rounded-[3px] border"
            style={{
              borderColor: done ? '#34d39955' : `${c}55`,
              background: done
                ? 'linear-gradient(135deg, #34d39933, #05070d)'
                : `linear-gradient(135deg, ${c}33, #05070d)`
            }}
            animate={status === 'thumbnail' ? { opacity: [0.4, 1, 0.4] } : undefined}
            transition={status === 'thumbnail' ? { duration: 1.3, repeat: Infinity } : undefined}
          >
            <Rocket className="h-3.5 w-3.5" style={{ color: done ? '#34d399' : c }} aria-hidden="true" />
          </motion.span>
        ) : (
          <span className="flex h-9 w-16 shrink-0 items-center justify-center rounded-[3px] border border-border/30 bg-border/5">
            <Clock className="h-3.5 w-3.5 text-muted-foreground/50" aria-hidden="true" />
          </span>
        )}
        <div className="min-w-0 flex-1 space-y-[5px]">
          {(working || done) && (
            <>
              <motion.span
                className="block h-[5px] rounded-full"
                style={{ width: '82%', backgroundColor: done ? '#34d39955' : `${c}44` }}
                animate={working ? { opacity: [0.3, 1, 0.3] } : undefined}
                transition={working ? { duration: 1.5, repeat: Infinity } : undefined}
              />
              <motion.span
                className="block h-[5px] rounded-full"
                style={{ width: '58%', backgroundColor: done ? '#34d39944' : `${c}33` }}
                animate={working ? { opacity: [0.3, 1, 0.3] } : undefined}
                transition={working ? { duration: 1.5, repeat: Infinity, delay: 0.3 } : undefined}
              />
            </>
          )}
        </div>
      </div>
      <ScreenLabel color={done ? '#34d399' : `${c}cc`}>
        {done
          ? `goes live ${pub?.scheduledAt ? formatWhen(pub.scheduledAt) : 'soon'}`
          : status === 'seo'
            ? 'writing title, description & tags…'
            : status === 'thumbnail'
              ? 'painting the viral thumbnail…'
              : 'waiting for the final cut'}
      </ScreenLabel>
    </MonitorShell>
  )
}

function MonitorContent({
  desk,
  onRetry,
  retryBusy
}: {
  desk: DeskState
  onRetry?: () => void
  retryBusy?: boolean
}) {
  switch (desk.key) {
    case 'rewrite':
      return <ScriptScreen desk={desk} />
    case 'voiceover':
      return <VoiceScreen desk={desk} />
    case 'prompts':
      return <ArtScreen desk={desk} />
    case 'images':
      return <FarmScreen desk={desk} onRetry={onRetry} retryBusy={retryBusy} />
    case 'video':
      return <EditorScreen desk={desk} />
    case 'publish':
      return <PublisherScreen desk={desk} />
  }
}

// ── One desk ─────────────────────────────────────────────────────────────────

interface DeskCardProps {
  desk: DeskState
  landed: boolean
  deskRef: (el: HTMLDivElement | null) => void
  /** Images desk only: restart the search fetch engine (honest-pause retry). */
  onRetry?: () => void
  retryBusy?: boolean
}

function DeskCard({ desk, landed, deskRef, onRetry, retryBusy }: DeskCardProps) {
  const c = desk.color
  const working = desk.status === 'working'
  const errored = desk.status === 'error'
  return (
    <motion.div
      ref={deskRef}
      data-desk={desk.key}
      role="listitem"
      aria-label={`${desk.name}, ${desk.role}, ${desk.status}`}
      className="relative rounded-xl border bg-card p-3 transition-shadow sm:p-4"
      style={{
        borderColor: working ? `${c}55` : errored ? 'rgba(239,68,68,0.4)' : undefined,
        boxShadow: working ? `0 0 18px ${c}14` : undefined
      }}
      animate={landed ? { scale: [1, 1.03, 1] } : { scale: 1 }}
      transition={{ duration: 0.5 }}
    >
      {/* handoff landing flash */}
      <AnimatePresence>
        {landed && (
          <motion.span
            className="pointer-events-none absolute inset-0 rounded-xl border-2"
            style={{ borderColor: c }}
            initial={{ opacity: 0.9, scale: 1 }}
            animate={{ opacity: 0, scale: 1.06 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.9 }}
          />
        )}
      </AnimatePresence>

      <div className="flex items-center gap-3">
        <AgentAvatar desk={desk} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold leading-tight">{desk.name}</p>
          <p className="truncate text-[11px] text-muted-foreground">{desk.role}</p>
        </div>
        <StatusChip status={desk.status} color={c} />
      </div>

      <MonitorContent desk={desk} onRetry={onRetry} retryBusy={retryBusy} />

      {(desk.detail || desk.status === 'waiting') && (
        <p
          className="mt-2.5 line-clamp-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground"
          title={desk.detail ?? undefined}
        >
          {desk.detail ?? 'Waiting for the work to reach this desk.'}
        </p>
      )}
    </motion.div>
  )
}

// ── The flying handoff package ───────────────────────────────────────────────

interface Flight {
  id: number
  from: OfficeAgentKey
  to: OfficeAgentKey
}

function HandoffFlight({
  flight,
  deskRefs,
  onLanded
}: {
  flight: Flight
  deskRefs: React.RefObject<Record<OfficeAgentKey, HTMLDivElement | null>>
  onLanded: (id: number) => void
}): React.ReactNode {
  const fromEl = deskRefs.current[flight.from]
  const toEl = deskRefs.current[flight.to]

  // Safety: if either desk unmounted mid-flight, quietly self-remove.
  useEffect(() => {
    if (fromEl && toEl) return
    const t = setTimeout(() => onLanded(flight.id), 400)
    return () => clearTimeout(t)
  }, [fromEl, toEl, flight.id, onLanded])

  if (!fromEl || !toEl) return null

  const a = fromEl.getBoundingClientRect()
  const b = toEl.getBoundingClientRect()
  const size = 36
  const x1 = a.left + a.width / 2 - size / 2
  const y1 = a.top + a.height / 2 - size / 2
  const x2 = b.left + b.width / 2 - size / 2
  const y2 = b.top + b.height / 2 - size / 2
  const top = Math.min(y1, y2) - 46
  const color = AGENT_META[flight.to].color

  return (
    <motion.div
      className="pointer-events-none fixed left-0 top-0 z-50"
      initial={{ x: x1, y: y1, opacity: 0, scale: 0.5 }}
      animate={{
        x: [x1, x1 + (x2 - x1) * 0.45, x1 + (x2 - x1) * 0.55, x2],
        y: [y1, top, top, y2],
        opacity: [0, 1, 1, 0],
        scale: [0.5, 1, 1, 0.75]
      }}
      transition={{ duration: 1.1, ease: 'easeInOut', times: [0, 0.35, 0.7, 1] }}
      onAnimationComplete={() => onLanded(flight.id)}
    >
      <span
        className="flex items-center justify-center rounded-full border bg-card"
        style={{ width: size, height: size, borderColor: color, boxShadow: `0 0 16px ${color}66` }}
      >
        <Package className="h-4 w-4" style={{ color }} aria-hidden="true" />
      </span>
    </motion.div>
  )
}

// ── The office floor ─────────────────────────────────────────────────────────

export interface AgentOfficeProps {
  snap: AutopilotSnapshot | null
  /** Live clock (epoch ms) for elapsed timers + feed timestamps. */
  now: number
  aiPaused?: boolean
  aiChecking?: boolean
  /** Preview mode — clearly labeled as simulated, never claims live work. */
  demo?: boolean
  /** Sidebar navigation — powers the VIDEO COMPLETE panel actions (connect
   *  channel / upload / schedule). Optional: the demo + embeds skip it. */
  onNavigate?: (page: AppPage) => void
}

export function AgentOffice({ snap, now, aiPaused, aiChecking, demo, onNavigate }: AgentOfficeProps) {
  const desks = useMemo(() => deriveDesks(snap), [snap])
  const events = useMemo(() => snap?.office ?? [], [snap])
  const reduced = useReducedMotion()
  const { toast } = useToast()

  const deskRefs = useRef<Record<OfficeAgentKey, HTMLDivElement | null>>({
    rewrite: null,
    voiceover: null,
    prompts: null,
    images: null,
    video: null,
    publish: null,
    system: null
  })
  const setDeskRef = useCallback(
    (key: OfficeAgentKey) => (el: HTMLDivElement | null) => {
      deskRefs.current[key] = el
    },
    []
  )

  const [flights, setFlights] = useState<Flight[]>([])
  const [pulse, setPulse] = useState<{ agent: OfficeAgentKey; id: number } | null>(null)
  const lastEventIdRef = useRef<number>(-1)
  const firstRunRef = useRef(true)

  // ── RETRY THE FETCH ENGINE (search runs, honest-pause state) ───────────────
  // The run sits in 'awaiting_images' with live.images.error set after the
  // engine finished 'partial' (unique-photo shortfall). One POST restarts it
  // server-side — failed slots re-open, fresh sub-topic queries + deep pages
  // run, completed photos stay. Shown as both the farm-monitor button and
  // the amber banner below.
  const [fetchRetry, setFetchRetry] = useState<{ busy: boolean; error?: string }>({ busy: false })
  const retryFetchEngine = useCallback(async () => {
    if (!snap?.id || fetchRetry.busy) return
    setFetchRetry({ busy: true })
    try {
      const res = await fetch('/api/autopilot/search-auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autopilotId: snap.id })
      })
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
      if (!res.ok || !json.ok) {
        setFetchRetry({ busy: false, error: json.error ?? `The engine could not be restarted (HTTP ${res.status}).` })
      } else {
        setFetchRetry({ busy: false })
      }
    } catch (err) {
      setFetchRetry({
        busy: false,
        error: err instanceof Error ? err.message : 'Network error — please try again.'
      })
    }
  }, [snap, fetchRetry.busy])
  const searchPaused =
    !!snap &&
    snap.status === 'awaiting_images' &&
    snap.settings.imageSource === 'search' &&
    !!snap.live.images.error

  // ── VIDEO COMPLETE panel (production req #26) — the deliverables ──
  const seo = snap?.artifacts.seoPackage ?? null
  const deliveredVideo = snap?.artifacts.video ?? null
  const audioQc = snap?.artifacts.audioQc ?? null
  const uploadScheduled = snap?.publish?.status === 'scheduled' && !!snap?.publish?.uploadId
  const videoMeta: string[] = []
  if (deliveredVideo?.videoDuration != null) videoMeta.push(formatVideoLength(deliveredVideo.videoDuration))
  if (deliveredVideo?.fileSize != null)
    videoMeta.push(`${(deliveredVideo.fileSize / 1024 / 1024).toFixed(1)} MB`)
  if (deliveredVideo?.videoWidth != null && deliveredVideo?.videoHeight != null)
    videoMeta.push(`${deliveredVideo.videoWidth}×${deliveredVideo.videoHeight}`)
  if (snap?.artifacts.imageCount != null) videoMeta.push(`${snap.artifacts.imageCount} photos`)

  // One clipboard helper for every copy button (block-level + actions row).
  const copyText = useCallback(
    async (label: string, text?: string) => {
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        toast({ title: `${label} copied`, description: 'Ready to paste straight into YouTube.' })
      } catch {
        toast({
          variant: 'destructive',
          title: 'Could not copy',
          description: 'The browser blocked the clipboard — select the text and copy it manually.'
        })
      }
    },
    [toast]
  )

  // Detect NEW handoff events → spawn a flying package + pulse the receiver.
  useEffect(() => {
    if (events.length === 0) return
    const latestId = events[events.length - 1].id
    if (firstRunRef.current) {
      // A fresh mount (page load mid-run) must not replay old handoffs.
      firstRunRef.current = false
      lastEventIdRef.current = latestId
      return
    }
    if (latestId <= lastEventIdRef.current) return
    const fresh = events.filter((e) => e.id > lastEventIdRef.current)
    lastEventIdRef.current = latestId
    if (reduced) return // no flying animation for reduced-motion users
    const handoffs = fresh.filter((e) => e.kind === 'handoff')
    if (handoffs.length === 0) return
    setFlights((f) => [
      ...f,
      ...handoffs.map((h) => {
        const idx = OFFICE_CHAIN.indexOf(h.agent)
        const from = OFFICE_CHAIN[Math.max(0, idx - 1)]
        return { id: h.id, from, to: h.agent }
      })
    ])
    setPulse({ agent: handoffs[handoffs.length - 1].agent, id: handoffs[handoffs.length - 1].id })
  }, [events, reduced])

  useEffect(() => {
    if (!pulse) return
    const t = setTimeout(() => setPulse(null), 1400)
    return () => clearTimeout(t)
  }, [pulse])

  const handleLanded = useCallback((id: number) => {
    setFlights((f) => f.filter((x) => x.id !== id))
  }, [])

  const live = snap !== null && (snap.status === 'running' || snap.status === 'awaiting_images')
  const failed = snap?.status === 'failed'
  const completed = snap?.status === 'completed'
  const elapsed = snap
    ? Math.max(0, Math.round(((snap.doneAt ?? Math.max(now, snap.createdAt)) - snap.createdAt) / 1000))
    : 0
  const pct = overallProgress(snap)

  return (
    <Card className="overflow-hidden">
      {/* header strip */}
      <div
        className="relative border-b border-border/70 px-4 py-3 sm:px-5"
        style={{
          background: `linear-gradient(180deg, ${completed ? '#34d39910' : '#00c2ff0d'}, transparent)`
        }}
      >
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.35]"
          style={{
            backgroundImage:
              'linear-gradient(rgba(148,163,184,0.09) 1px, transparent 1px), linear-gradient(90deg, rgba(148,163,184,0.09) 1px, transparent 1px)',
            backgroundSize: '26px 26px'
          }}
        />
        <div className="relative flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-[0.22em] text-muted-foreground">
              AutoTube Studio
            </p>
            <h3 className="text-base font-bold leading-tight">
              {failed
                ? 'The floor hit a snag'
                : completed
                  ? 'Job delivered — the team nailed it'
                  : 'The live floor'}
            </h3>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              6 specialists · each hands their work to the next
            </p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {demo ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-amber-500">
                <Zap className="h-3 w-3" aria-hidden="true" />
                Preview · simulated
              </span>
            ) : live ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-emerald-500">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-500" />
                </span>
                Live
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                {completed ? 'Delivered' : failed ? 'Stopped' : 'Idle'}
              </span>
            )}
            {(live || completed || failed) && (
              <span className="rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 text-[10px] font-semibold tabular-nums text-muted-foreground">
                {formatElapsed(elapsed)}
              </span>
            )}
          </div>
        </div>
        <div className="relative mt-2.5">
          <div className="mb-1 flex items-center justify-between text-[10px] font-medium text-muted-foreground">
            <span>Overall</span>
            <span className="tabular-nums text-neon">{snap ? `${pct}%` : 'Starting…'}</span>
          </div>
          <Progress value={snap ? pct : 0} aria-label="Overall autopilot progress" className="h-1.5" />
        </div>
      </div>

      <CardContent className="p-3 sm:p-5">
        {/* the desks */}
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" role="list" aria-label="Studio agents at work">
          {desks.map((d) => (
            <DeskCard
              key={d.key}
              desk={d}
              landed={pulse?.agent === d.key}
              deskRef={setDeskRef(d.key)}
              onRetry={d.key === 'images' && searchPaused ? retryFetchEngine : undefined}
              retryBusy={d.key === 'images' && searchPaused ? fetchRetry.busy : undefined}
            />
          ))}
        </div>

        {/* ── VIDEO COMPLETE — the final deliverable panel (production req #26) ──
            The run is done and this is what the user walks away with: the
            finished-video download, the auto-generated YouTube SEO package
            (title · description · tags · thumbnail — every block carries an
            INTERNAL quality score, req #27: never claimed as YouTube's own
            numbers), the honest publishing status, the audio-mix proof, and
            the one-click paths to connect / upload / schedule. */}
        {completed && !demo && (
          <section
            className="mt-4 overflow-hidden rounded-lg border border-emerald-500/30 bg-card/70"
            aria-label="Video complete — your final package"
          >
            {/* header row — the deliverable facts */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/70 bg-emerald-500/[0.06] px-3 py-2.5">
              <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.18em] text-emerald-500">
                <Check className="h-4 w-4" aria-hidden="true" />
                Video complete
              </p>
              {videoMeta.length > 0 && (
                <p className="ml-auto text-[11px] tabular-nums text-muted-foreground">{videoMeta.join(' · ')}</p>
              )}
            </div>

            <div className="space-y-3 p-3 sm:p-4">
              {/* YouTube publishing status — always honest */}
              {uploadScheduled ? (
                <p className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge
                    variant="outline"
                    className="border-emerald-500/40 bg-emerald-500/10 text-[10px] font-bold uppercase tracking-wider text-emerald-500"
                  >
                    <Rocket className="h-3 w-3" aria-hidden="true" />
                    Upload scheduled
                  </Badge>
                  <span className="leading-relaxed text-muted-foreground">
                    The server uploads it automatically — goes live{' '}
                    {formatWhen(snap?.publish?.scheduledAt ?? snap?.publishPlan?.scheduledAt ?? now)}.
                  </span>
                </p>
              ) : (
                <p className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge
                    variant="outline"
                    className="border-amber-500/40 bg-amber-500/10 text-[10px] font-bold uppercase tracking-wider text-amber-500"
                  >
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    Not uploaded / Not scheduled
                  </Badge>
                  <span className="leading-relaxed text-muted-foreground">
                    {seo?.reason ?? 'No upload was booked — the finished video is saved on the server; publish it any time.'}
                  </span>
                </p>
              )}

              {/* the auto-generated SEO package (production reqs #17-27) */}
              {seo?.status === 'ready' ? (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <div className="min-w-0">
                      <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-muted-foreground">
                        YouTube SEO package
                      </p>
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {seo.published
                          ? 'Generated for the scheduled upload — kept here as your reference copy.'
                          : 'Auto-generated for this video — copy each part straight into YouTube.'}
                      </p>
                    </div>
                    {seo.primarySubject && (
                      <p className="text-[11px] text-muted-foreground">
                        Main subject: <span className="font-semibold text-foreground">{seo.primarySubject}</span>
                      </p>
                    )}
                  </div>

                  <div className="grid gap-2.5 md:grid-cols-2">
                    {/* TITLE */}
                    <div className="rounded-lg border border-border/60 bg-background/40 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Title</p>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <ScoreBadge label="Title" score={seo.scores?.title} />
                          <CopyBlockButton
                            ariaLabel="Copy the video title"
                            onCopy={() => void copyText('Title', seo.title)}
                            disabled={!seo.title}
                          />
                        </div>
                      </div>
                      <p className="mt-1.5 select-text text-sm font-semibold leading-snug">{seo.title}</p>
                    </div>

                    {/* DESCRIPTION */}
                    <div className="rounded-lg border border-border/60 bg-background/40 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                          Description
                        </p>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <ScoreBadge label="Description" score={seo.scores?.description} />
                          <CopyBlockButton
                            ariaLabel="Copy the video description"
                            onCopy={() => void copyText('Description', seo.description)}
                            disabled={!seo.description}
                          />
                        </div>
                      </div>
                      <div className="scrollbar-thin mt-1.5 max-h-40 select-text overflow-y-auto whitespace-pre-wrap rounded-md border border-border/50 bg-muted/20 p-2 text-xs leading-relaxed text-muted-foreground">
                        {seo.description}
                      </div>
                    </div>

                    {/* TAGS */}
                    <div className="rounded-lg border border-border/60 bg-background/40 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                          Tags
                          {seo.tags?.length ? (
                            <span className="ml-1.5 font-medium normal-case tracking-normal text-muted-foreground/70">
                              {seo.tags.length}
                            </span>
                          ) : null}
                        </p>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <ScoreBadge label="Tags" score={seo.scores?.tags} />
                          <CopyBlockButton
                            ariaLabel="Copy the tags (comma-separated)"
                            onCopy={() => void copyText('Tags', seo.tags?.join(', '))}
                            disabled={!seo.tags?.length}
                          />
                        </div>
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {(seo.tags ?? []).map((tag, i) => (
                          <span
                            key={`t-${i}-${tag}`}
                            className="rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
                          >
                            {tag}
                          </span>
                        ))}
                        {(seo.hashtags ?? []).map((h, i) => (
                          <span
                            key={`h-${i}-${h}`}
                            className="rounded-full border border-neon/25 bg-neon/10 px-2 py-0.5 text-[11px] text-neon"
                          >
                            {h.startsWith('#') ? h : `#${h}`}
                          </span>
                        ))}
                        {!seo.tags?.length && !seo.hashtags?.length && (
                          <span className="text-[11px] text-muted-foreground/70">No tags generated.</span>
                        )}
                      </div>
                    </div>

                    {/* THUMBNAIL */}
                    <div className="rounded-lg border border-border/60 bg-background/40 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Thumbnail</p>
                        <ScoreBadge label="Thumbnail" score={seo.scores?.thumbnail} />
                      </div>
                      {seo.thumbnailUrl ? (
                        <div className="mt-2 flex flex-col items-start gap-2">
                          {/* plain <img> on purpose — the URL carries query params */}
                          <img
                            src={seo.thumbnailUrl}
                            alt={`Auto-generated YouTube thumbnail${seo.primarySubject ? ` — ${seo.primarySubject}` : ''}`}
                            loading="lazy"
                            className="aspect-video w-full max-w-[240px] rounded-md border border-border/70 object-cover"
                          />
                          <a
                            href={seo.thumbnailUrl}
                            download
                            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-border/70 bg-card px-3 text-[11px] font-semibold text-muted-foreground transition-colors hover:border-neon/40 hover:text-neon"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            Download
                          </a>
                        </div>
                      ) : (
                        <p className="mt-1.5 rounded-md border border-dashed border-border/70 bg-muted/20 px-2.5 py-3 text-[11px] leading-relaxed text-muted-foreground">
                          Thumbnail unavailable
                          {seo.thumbnailText ? (
                            <>
                              {' '}— planned overlay text:{' '}
                              <span className="font-semibold text-foreground">{seo.thumbnailText}</span>
                            </>
                          ) : null}
                          .
                        </p>
                      )}
                    </div>
                  </div>
                  <p className="text-[10px] leading-relaxed text-muted-foreground/70">
                    Internal quality scores — AutoTube’s own checklist (relevance, clarity, keyword
                    coverage), not YouTube analytics.
                  </p>
                </div>
              ) : seo?.status === 'failed' ? (
                <p className="flex items-start gap-2 rounded-lg border border-border/60 bg-muted/30 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  The YouTube package could not be generated
                  {seo.error ? ` — ${seo.error}` : ''}. The video itself is finished — you can still
                  write the title and description yourself on YouTube.
                </p>
              ) : (
                <p className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  {seo?.status === 'pending'
                    ? 'Preparing the YouTube package (title · description · tags · thumbnail)…'
                    : 'Preparing the YouTube package…'}
                </p>
              )}

              {/* actions — download, copy, connect / upload / schedule */}
              <div className="flex flex-wrap items-center gap-2.5">
                {deliveredVideo?.downloadUrl && (
                  <Button
                    asChild
                    className="h-10 bg-emerald-500 font-bold text-zinc-950 hover:bg-emerald-400"
                  >
                    <a href={deliveredVideo.downloadUrl} download>
                      <Download className="h-4 w-4" aria-hidden="true" />
                      Download Video
                    </a>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 border-neon/40 text-neon hover:bg-neon/10"
                  onClick={() => void copyText('Title', seo?.title)}
                  disabled={!seo?.title}
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  Copy Title
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 border-neon/40 text-neon hover:bg-neon/10"
                  onClick={() => void copyText('Description', seo?.description)}
                  disabled={!seo?.description}
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  Copy Description
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 border-neon/40 text-neon hover:bg-neon/10"
                  onClick={() => void copyText('Tags', seo?.tags?.join(', '))}
                  disabled={!seo?.tags?.length}
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  Copy Tags
                </Button>
                {onNavigate && !uploadScheduled && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-10 border-amber-500/40 text-amber-500 hover:bg-amber-500/10"
                      onClick={() => onNavigate('connections')}
                      title="One-time setup — connect your YouTube channel once"
                    >
                      <Youtube className="h-4 w-4" aria-hidden="true" />
                      Connect YouTube
                      <span className="text-[10px] font-medium text-muted-foreground">· one-time</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-10 border-neon/40 text-neon hover:bg-neon/10"
                      onClick={() => onNavigate('youtube')}
                    >
                      <Rocket className="h-4 w-4" aria-hidden="true" />
                      Upload to YouTube
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-10 border-neon/40 text-neon hover:bg-neon/10"
                      onClick={() => onNavigate('youtube')}
                    >
                      <Clock className="h-4 w-4" aria-hidden="true" />
                      Schedule Video
                    </Button>
                  </>
                )}
              </div>

              {/* audio QC (production rule #16 — narration-dominance proof) */}
              {audioQc && (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {audioQc.clipped && !audioQc.fixed ? (
                    <>
                      <span className="font-semibold text-amber-500">
                        Audio check: clipping detected in the final mix
                      </span>
                      {audioQc.finalMaxDb != null && ` · peak ${audioQc.finalMaxDb.toFixed(1)} dB`}
                      {' '}— listen once before uploading.
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-emerald-500/90">Narration-dominant mix verified</span>
                      {audioQc.musicBedGainDb != null &&
                        ` · music ${audioQc.musicBedGainDb.toFixed(1)} dB under voice`}
                      {audioQc.finalMaxDb != null && ` · peak ${audioQc.finalMaxDb.toFixed(1)} dB`}
                      {audioQc.clipped && audioQc.fixed
                        ? ' (clipping auto-corrected)'
                        : ' (no clipping)'}
                    </>
                  )}
                </p>
              )}
            </div>
          </section>
        )}

        {/* honest AI-studio notes (moved from the old checklist) */}
        {aiPaused && (
          <p className="mt-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] p-3 text-xs leading-relaxed text-amber-500">
            <Camera className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            The AI studio is not connected — this run is waiting for the Google Flow
            session (strict AI mode: only AI images, no real-photo substitution).
            Connect Google Flow once on the Flow page and it resumes by itself.
          </p>
        )}
        {aiChecking && (
          <p className="mt-4 flex items-start gap-2 rounded-lg border border-border/60 bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground">
            <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            Checking the AI studio… images start filling automatically once it responds.
          </p>
        )}

        {/* ── THE FETCH-ENGINE RETRY BANNER (search runs, honest-pause state) ──
            Owner report 2026-12: the run showed "61/81 scenes · paused — retry
            the fetch engine" with NO button anywhere. This banner (plus the
            button on Rex's farm monitor) makes the pause actionable in one
            click: the engine restarts, failed slots re-open, and the run
            keeps every completed photo. */}
        {searchPaused && !demo && (
          <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] p-3">
            <p className="flex items-start gap-2 text-xs font-semibold leading-relaxed text-amber-500">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {snap?.live.images.completed ?? 0}/{snap?.live.images.total ?? 0} real photos fetched — the
              fetch engine paused on the rest (every scene is filled — unique photos first, then
              the most relevant existing photo is reused).
            </p>
            <p className="mt-1.5 pl-[22px] text-xs leading-relaxed text-muted-foreground">
              Retry re-opens the failed slots with fresh search queries and deep result pages —
              completed photos are kept. {snap?.live.images.error ? String(snap.live.images.error).slice(0, 180) : ''}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2.5 pl-[22px]">
              <button
                type="button"
                onClick={() => void retryFetchEngine()}
                disabled={fetchRetry.busy}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 text-xs font-bold text-zinc-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {fetchRetry.busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <RotateCw className="h-4 w-4" aria-hidden="true" />
                )}
                {fetchRetry.busy ? 'Restarting the fetch engine…' : 'Retry the fetch engine'}
              </button>
            </div>
            {fetchRetry.error && (
              <p className="mt-2 pl-[22px] text-xs leading-relaxed text-destructive">{fetchRetry.error}</p>
            )}
          </div>
        )}

        {/* the studio feed */}
        <div className="mt-4 overflow-hidden rounded-lg border border-border/70 bg-card/70">
          <div className="flex items-center gap-2 border-b border-border/70 px-3 py-2">
            <Users className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Studio feed
            </p>
            <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
              {events.length} update{events.length === 1 ? '' : 's'}
            </span>
          </div>
          <ul className="scrollbar-thin max-h-72 space-y-0.5 overflow-y-auto p-2" aria-label="Studio activity feed">
            <AnimatePresence initial={false}>
              {[...events]
                .reverse()
                .slice(0, 60)
                .map((ev) => (
                  <motion.li
                    key={ev.id}
                    layout
                    initial={{ opacity: 0, y: -8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22 }}
                    className="flex items-start gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/40"
                  >
                    <span
                      className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: AGENT_META[ev.agent].color }}
                      aria-hidden="true"
                    />
                    <span
                      className="shrink-0 font-semibold"
                      style={{ color: AGENT_META[ev.agent].color }}
                    >
                      {AGENT_META[ev.agent].name}
                    </span>
                    <span className="min-w-0 flex-1 leading-snug text-muted-foreground">{ev.text}</span>
                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/60">
                      {relTime(ev.t, now)}
                    </span>
                  </motion.li>
                ))}
            </AnimatePresence>
            {events.length === 0 && (
              <li className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                The team is clocking in…
              </li>
            )}
          </ul>
        </div>
      </CardContent>

      {/* the flying handoff packages */}
      {flights.map((f) => (
        <HandoffFlight key={f.id} flight={f} deskRefs={deskRefs} onLanded={handleLanded} />
      ))}
    </Card>
  )
}

// ── Compact strip (dashboard live-run card) ──────────────────────────────────

const STRIP_KEYS: { key: OfficeAgentKey; stageKey: AutopilotStageKey | null }[] = [
  { key: 'rewrite', stageKey: 'rewrite' },
  { key: 'voiceover', stageKey: 'voiceover' },
  { key: 'prompts', stageKey: 'prompts' },
  { key: 'images', stageKey: 'images' },
  { key: 'video', stageKey: 'video' },
  { key: 'publish', stageKey: null }
]

/** A pocket-sized office: 6 avatar dots with status rings. */
export function OfficeStrip({ run }: { run: RunInfo }) {
  const search = run.imageSource === 'search'
  const activeIdx = STRIP_KEYS.findIndex(
    (s) => s.stageKey !== null && s.stageKey === run.stage
  )
  const jobDone = run.status === 'completed'
  const jobFailed = run.status === 'failed'

  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="Studio team status">
      {STRIP_KEYS.map((s, i) => {
        const meta = AGENT_META[s.key]
        let status: DeskStatus
        if (s.key === 'publish') {
          status = jobDone && run.publishScheduledAt != null ? 'done' : 'waiting'
        } else if (jobDone) {
          status = 'done'
        } else if (activeIdx === -1) {
          status = jobFailed && i === STRIP_KEYS.length - 2 ? 'error' : 'waiting'
        } else if (i < activeIdx) {
          status = 'done'
        } else if (i === activeIdx) {
          status = jobFailed ? 'error' : 'working'
        } else {
          status = 'waiting'
        }
        const ring =
          status === 'done'
            ? '#34d399'
            : status === 'error'
              ? '#ef4444'
              : status === 'working'
                ? meta.color
                : 'rgba(148,163,184,0.35)'
        return (
          <span
            key={s.key}
            title={`${meta.name} · ${roleFor(s.key, search)} · ${
              status === 'working' ? 'working' : status === 'done' ? 'done' : status === 'error' ? 'stuck' : 'waiting'
            }`}
            className="relative inline-flex"
          >
            {meta.avatar ? (
              <Image
                src={meta.avatar}
                alt=""
                width={44}
                height={44}
                className={`h-7 w-7 rounded-full object-cover ${status === 'waiting' ? 'opacity-60 saturate-[0.6]' : ''}`}
                style={{ boxShadow: `0 0 0 2px ${ring}` }}
              />
            ) : (
              <span
                className="flex h-7 w-7 items-center justify-center rounded-full text-[10px] font-bold"
                style={{ boxShadow: `0 0 0 2px ${ring}`, color: meta.color }}
              >
                {meta.name.slice(0, 1)}
              </span>
            )}
            {status === 'working' && (
              <motion.span
                className="absolute -bottom-1 left-1/2 h-1 w-1 -translate-x-1/2 rounded-full"
                style={{ backgroundColor: meta.color }}
                animate={{ opacity: [0.3, 1, 0.3], scale: [1, 1.6, 1] }}
                transition={{ duration: 1.2, repeat: Infinity }}
              />
            )}
          </span>
        )
      })}
      <span className="ml-1 text-[11px] text-muted-foreground">
        {run.status === 'completed'
          ? 'The whole team delivered'
          : run.status === 'failed'
            ? run.stageLabel ?? 'A desk got stuck'
            : run.stageLabel
              ? `${AGENT_META[run.stage as OfficeAgentKey]?.name ?? 'Studio'}: ${run.stageLabel}`
              : 'The team is on it'}
      </span>
    </div>
  )
}

// ── Preview demo (clearly-labeled simulation, no server work) ────────────────

const MOCK_TICK_MS = 650
const MOCK_LOOP = 66

const T = {
  jobOpen: 0,
  rewriteStart: 1,
  rewriteDone: 5,
  voiceStart: 6,
  voiceDone: 12,
  artStart: 13,
  artDone: 16,
  imagesStart: 17,
  imagesDone: 29,
  videoStart: 30,
  videoDone: 41,
  publishStart: 42,
  thumb: 46,
  scheduled: 49
}

function mockStage(
  key: AutopilotStageKey,
  status: AutopilotStage['status'],
  detail: string | null,
  progress: number | null
): AutopilotStage {
  return { key, label: key, status, detail, progress }
}

function mockSnapAt(tick: number): AutopilotSnapshot {
  const events: OfficeEvent[] = []
  let id = 0
  const ev = (agent: OfficeAgentKey, kind: OfficeEvent['kind'], text: string, at: number) => {
    if (tick >= at) events.push({ id: ++id, t: at * MOCK_TICK_MS, agent, kind, text })
  }

  ev('system', 'info', 'New job on the floor — the studio team is on it (AI-image mode)', T.jobOpen)
  ev('rewrite', 'start', 'Clocking in — polishing your script into YouTube shape', T.rewriteStart)
  ev('rewrite', 'done', 'Script polished — 812 words → 779 (tighter hook, better pacing)', T.rewriteDone)
  ev('voiceover', 'handoff', 'Polished script handed to the voice booth', T.voiceStart)
  ev('voiceover', 'start', 'In the voice booth — recording the narration chunk by chunk', T.voiceStart)
  ev('voiceover', 'done', 'Voiceover recorded — 34 chunks · 2m 41s · Aria neural voice', T.voiceDone)
  ev('prompts', 'handoff', 'Narration handed to the art director', T.artStart)
  ev('prompts', 'start', 'Writing the visual prompt for every scene of the script', T.artStart)
  ev('prompts', 'done', '22 visual prompts ready — cinematic Style DNA locked', T.artDone)
  ev('images', 'handoff', 'Visual plan handed to the image farm', T.imagesStart)
  ev('images', 'start', 'Running the image farm — scenes generate in parallel', T.imagesStart)
  ev('images', 'done', 'All 22 scenes generated — rapid-fire batch, zero failures', T.imagesDone)
  ev('video', 'handoff', 'Images + narration handed to the editing suite', T.videoStart)
  ev('video', 'start', 'At the editing desk — assembling the final cut', T.videoStart)
  ev('video', 'done', 'Finished video ready — 2m 41s · 1920×1080 · 38.4 MB', T.videoDone)
  ev('publish', 'handoff', 'Final cut handed to the publisher', T.publishStart)
  ev('publish', 'start', 'Writing the title, description & tags (SEO pack)', T.publishStart)
  ev('publish', 'info', 'Painting the viral thumbnail', T.thumb)
  ev('publish', 'done', 'Upload booked — the server posts it at the exact scheduled time', T.scheduled)
  ev('system', 'info', 'Final cut delivered — the publisher takes it from here', T.scheduled)

  const imagesDone = tick >= T.imagesDone
  const imagesCompleted = Math.max(0, Math.min(22, (tick - T.imagesStart) * 2))
  const slots: ImageSlotLive[] =
    tick >= T.imagesStart
      ? Array.from({ length: 22 }, (_, i) => ({
          index: i,
          status: i < imagesCompleted ? ('done' as const) : ('pending' as const)
        }))
      : []

  const voiceDoneB = tick >= T.voiceDone
  const voiceChunks = Math.max(0, Math.min(34, (tick - T.voiceStart) * 6))

  const videoDoneB = tick >= T.videoDone
  const videoPct = Math.max(0, Math.min(100, (tick - T.videoStart) * 9))

  const publishStatus: PublishState['status'] =
    tick >= T.scheduled ? 'scheduled' : tick >= T.thumb ? 'thumbnail' : tick >= T.publishStart ? 'seo' : 'pending'

  const stage = (key: AutopilotStageKey, startAt: number, doneAt: number, doneDetail: string): AutopilotStage => {
    if (tick >= doneAt) return mockStage(key, 'done', doneDetail, 100)
    if (tick >= startAt) return mockStage(key, 'active', 'working…', null)
    return mockStage(key, 'pending', null, null)
  }

  return {
    id: 'preview-demo',
    status: videoDoneB ? 'completed' : 'running',
    createdAt: 0,
    doneAt: videoDoneB ? T.videoDone * MOCK_TICK_MS : undefined,
    settings: {
      imageSource: 'flow',
      scriptMode: 'rewrite',
      // Mock demo run — character lock off.
      characterPrompt: '',
      voice: 'en-US-AriaNeural',
      speed: 1,
      visualStyle: 'cinematic',
      customStyle: '',
      lighting: 'cinematic-light',
      composition: 'medium-shot',
      customComposition: '',
      music: 'none',
      resolution: '1080p',
      captions: true,
      transitions: true,
      titleCard: true,
      highlights: true,
      outro: true
    },
    publishPlan: { scheduledAt: 3600_000, privacy: 'public', createdAt: 0 },
    publish:
      tick >= T.publishStart
        ? {
            status: publishStatus,
            scheduledAt: 3600_000,
            title: tick >= T.scheduled ? '10 Mind-Blowing Space Facts You Never Learned' : undefined
          }
        : undefined,
    office: events,
    stages: [
      stage('rewrite', T.rewriteStart, T.rewriteDone, 'Script polished — 812 words → 779'),
      stage('voiceover', T.voiceStart, T.voiceDone, 'Voiceover recorded — 34 chunks · 2m 41s'),
      stage('prompts', T.artStart, T.artDone, '22 visual prompts ready'),
      stage('images', T.imagesStart, T.imagesDone, 'All 22 images generated'),
      stage('video', T.videoStart, T.videoDone, 'Finished video ready — 2m 41s')
    ],
    live: {
      voiceover: {
        status: voiceDoneB ? 'done' : 'processing',
        completedChunks: voiceDoneB ? 34 : voiceChunks,
        totalChunks: 34,
        currentLabel: tick >= T.voiceStart && !voiceDoneB ? `Synthesizing chunk ${Math.max(1, voiceChunks)}/34` : null
      },
      images: {
        jobId: 'preview-demo',
        status: imagesDone ? 'done' : tick >= T.imagesStart ? 'awaiting' : 'idle',
        source: 'flow',
        total: 22,
        completed: imagesDone ? 22 : imagesCompleted,
        failed: 0,
        progress: imagesDone ? 100 : Math.round((imagesCompleted / 22) * 100),
        currentLabel:
          tick >= T.imagesStart && !imagesDone ? `${imagesCompleted}/22 scenes rendering in parallel` : null,
        promptBatchesTotal: 1,
        promptBatchesDone: 1,
        styleDna: 'cinematic · golden hour · 35mm',
        slots
      },
      video: {
        jobId: 'preview-demo',
        status: videoDoneB ? 'done' : tick >= T.videoStart ? 'processing' : 'idle',
        stage: tick >= T.videoStart && !videoDoneB ? 'Rendering 1080p with captions' : null,
        progress: videoDoneB ? 100 : videoPct,
        etaSeconds: videoDoneB ? undefined : Math.max(0, (T.videoDone - tick) * 9)
      }
    },
    artifacts: {
      originalWordCount: tick >= T.rewriteDone ? 812 : undefined,
      rewrittenWordCount: tick >= T.rewriteDone ? 779 : undefined,
      voiceover: voiceDoneB
        ? {
            voice: 'en-US-AriaNeural',
            speed: 1,
            durationSeconds: 161,
            chunkCount: 34,
            sizeBytes: 4_900_000
          }
        : undefined,
      imageJobId: 'preview-demo',
      imageCount: imagesDone ? 22 : imagesCompleted > 0 ? imagesCompleted : undefined,
      imageFailed: 0,
      styleDna: 'cinematic · golden hour · 35mm',
      video: videoDoneB
        ? {
            jobId: 'preview-demo',
            fileUrl: '#',
            downloadUrl: '#',
            videoDuration: 161,
            fileSize: 40_300_000,
            videoWidth: 1920,
            videoHeight: 1080,
            featuresApplied: ['Ken Burns motion', 'Word-synced karaoke captions', 'Smart transitions']
          }
        : undefined
    }
  }
}

/** Self-driving simulation of the office floor (no server, no real run). */
export function OfficePreviewDemo() {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setTick((t) => (t + 1) % MOCK_LOOP), MOCK_TICK_MS)
    return () => clearInterval(id)
  }, [])
  const snap = useMemo(() => mockSnapAt(tick), [tick])
  return <AgentOffice snap={snap} now={tick * MOCK_TICK_MS} demo />
}
