'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  FileText,
  WandSparkles,
  Check,
  Lock,
  Loader2,
  AlertCircle,
  Sparkles,
  Type,
  Clock3,
  Play,
  RotateCcw,
  Download,
  Eraser,
  Mic,
  ImageIcon,
  Clapperboard,
  Film,
  Zap,
  ShieldCheck,
  Palette,
  Settings2,
  ChevronDown,
  ExternalLink,
  ClipboardCopy,
  Upload,
  X,
  Bot,
  Monitor,
  LogIn,
  Square,
  FlaskConical,
  Send,
  Keyboard,
  Power,
  RefreshCw,
  SkipForward,
  Key,
  ChevronRight,
  CalendarClock,
  BadgeCheck,
  UserRound
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Progress } from '@/components/ui/progress'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { VideoDownloadButtons, formatMb } from '@/components/video-download-buttons'
import { YoutubePublish } from '@/components/youtube-publish'
import { AgentOffice } from '@/components/office/agent-office'
import { useToast } from '@/hooks/use-toast'
import { publishRunGuarded, snapshotToRunInfo } from '@/lib/ui/run-store'
import {
  STYLE_OPTIONS,
  LIGHTING_OPTIONS,
  COMPOSITION_OPTIONS
} from '@/lib/flow-studio/types'
import { MUSIC_LIBRARY } from '@/lib/autopilot/types'
import type {
  AutopilotSnapshot,
  AutopilotSettings,
  ImageSlotLive
} from '@/lib/autopilot/types'

// ─── Constants ────────────────────────────────────────────────────────────────

const MIN_CHARS = 50

const VOICE_OPTIONS = [
  { value: 'en-US-ChristopherNeural', label: 'Christopher · deep male narrator' },
  { value: 'en-US-AndrewNeural', label: 'Andrew · warm male' },
  { value: 'en-US-GuyNeural', label: 'Guy · energetic news anchor' },
  { value: 'en-US-BrianNeural', label: 'Brian · smooth male' },
  { value: 'en-US-AriaNeural', label: 'Aria · professional female' },
  { value: 'en-US-MichelleNeural', label: 'Michelle · warm female' },
  { value: 'en-GB-RyanNeural', label: 'Ryan · British male' },
  { value: 'en-GB-SoniaNeural', label: 'Sonia · British female' }
]

const SPEED_OPTIONS = [
  { value: '0.85', label: '0.85× · relaxed' },
  { value: '1.0', label: '1.0× · normal' },
  { value: '1.15', label: '1.15× · brisk' },
  { value: '1.3', label: '1.3× · fast' }
]

const MUSIC_OPTIONS: { value: string; label: string }[] = [
  { value: 'none', label: 'No music' },
  ...MUSIC_LIBRARY.map((t) => ({ value: t.id, label: `${t.title} · ${t.artist}` }))
]

const RESOLUTION_OPTIONS = [
  { value: '1080p', label: '1080p · Full HD (fast)' },
  { value: '4k', label: '4K · Ultra HD (slow)' }
]

/** Script-preparation modes: 1. AI Rewrite (default, LLM script doctor)
 *  2. Skip Rewrite — verbatim, zero LLM calls. */
const SCRIPT_MODE_OPTIONS: {
  value: 'rewrite' | 'asis'
  title: string
  tagline: string
  bullets: string[]
  detail: string
}[] = [
  {
    value: 'rewrite',
    title: 'AI Rewrite',
    tagline: 'Polished hooks and pacing',
    bullets: ['Stronger narration', 'Meaning preserved', 'Uses shared AI capacity'],
    detail:
      'The script doctor LLM rewrites your script into YouTube-style narration — new wording, same message. When providers are busy it waits for capacity.'
  },
  {
    value: 'asis',
    title: 'Use As-Is',
    tagline: 'Verbatim — zero AI calls',
    bullets: ['Exact narration', 'Voiceover starts instantly', 'No AI waits ever'],
    detail:
      'Your pasted script becomes the narration word-for-word. The voiceover starts immediately with zero LLM rewrite calls.'
  }
]

/** Image sources: 1. AI Images (Google Flow, one-time sign-in)
 *  2. Real Images (Google Search — no sign-in, fastest). */
const IMAGE_SOURCE_OPTIONS: {
  value: 'flow' | 'search'
  title: string
  tagline: string
  bullets: string[]
  detail: string
}[] = [
  {
    value: 'flow',
    title: 'AI Images · Google Flow',
    tagline: 'Generated art — your Flow account',
    bullets: ['Prompts written for you', 'One-time Google sign-in', 'Consistent Style DNA'],
    detail:
      'The agent writes full image prompts and the Flow Bridge generates them inside the real Google Flow with your own logged-in account (one-time Google sign-in).'
  },
  {
    value: 'search',
    title: 'Real Images · Google Search',
    tagline: 'Real photos — no sign-in, fastest',
    bullets: ['Local keywords — instant', 'Exact HD / 4K · 16:9', 'Verified — clean and sharp'],
    detail:
      'Keywords are extracted locally in milliseconds (zero AI calls), then real photos are fetched via a Google-first engine ladder (official Google Images API if a key is set → live Google browser → web-photo index). Every photo passes a local OCR clean-check + sharpness gate and lands at the exact 1920×1080 / 3840×2160 16:9 size. Zero Z.ai in this path.'
  }
]

const DEFAULT_SETTINGS: AutopilotSettings = {
  imageSource: 'flow',
  scriptMode: 'rewrite',
  // Character lock: OFF by default — the dedicated box below turns it on.
  characterPrompt: '',
  voice: 'en-US-ChristopherNeural',
  speed: 1.0,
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
}

const STAGE_ICONS: Record<string, typeof WandSparkles> = {
  rewrite: WandSparkles,
  voiceover: Mic,
  prompts: Palette,
  images: ImageIcon,
  video: Clapperboard
}

/** One-line stage microcopy (technical detail lives in stage.detail). */
const STAGE_TAGLINES: Record<string, string> = {
  rewrite: 'Polishing hooks, pacing, and flow.',
  voiceover: 'Neural narration with word-level timing.',
  prompts: 'One prompt or keyword per scene.',
  images: 'Filling every image slot.',
  video: 'Encoding the final MP4.'
}

/** The pipeline rail — five steps, always rendered in execution order. */
const RAIL_STEPS: { key: 'rewrite' | 'voiceover' | 'prompts' | 'images' | 'video'; label: string }[] = [
  { key: 'rewrite', label: 'Rewrite' },
  { key: 'voiceover', label: 'Voiceover' },
  { key: 'prompts', label: 'Prompts' },
  { key: 'images', label: 'Images' },
  { key: 'video', label: 'Video' }
]

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuration(totalSeconds: number): string {
  const secs = Math.max(0, Math.round(totalSeconds))
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** Short local timestamp for the quota-wake-up banner (FIX 8b). */
function formatQuotaWhen(epoch: number): string {
  return new Date(epoch).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes)) return '—'
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

/** Fetch wrapper that never chokes on non-JSON (e.g. HTML error pages). */
async function fetchJson(
  url: string,
  init: RequestInit
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  let res: Response
  try {
    res = await fetch(url, init)
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.')
  }
  const raw = await res.text()
  let json: Record<string, unknown>
  try {
    json = JSON.parse(raw)
  } catch {
    console.error(`[${url}] Non-JSON response (status ${res.status}):`, raw.slice(0, 300))
    throw new Error(
      res.status >= 500
        ? 'The server hit an internal error while processing this request. Please try again in a moment.'
        : `The server returned an unexpected response (status ${res.status}). Please try again.`
    )
  }
  return { ok: res.ok, status: res.status, json }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

// ─── Studio tool (shared by the Google-Images and Flow-Studio pages) ─────────

/** Which image engine this page uses. 'search' = Google Images (real
 *  photos, zero setup), 'flow' = Flow Studio (AI images, one-time sign-in). */
export type StudioVariant = 'search' | 'flow'

interface StudioToolProps {
  variant: StudioVariant
  /** Navigate the app shell to another page (the other studio page, or the
   *  Create wizard where the Google-Images mode now lives). */
  onNavigate?: (page: 'google' | 'flow' | 'create') => void
}

/** The studio's active run — survives a page refresh (task fix-2b, FIX 2).
 *  One key holding { variant, runId } so account switches can wipe it (see
 *  USER_SCOPED_LS_KEYS in app-shell.tsx) and the restore below can re-adopt
 *  a live run after a refresh instead of orphaning it. */
const STUDIO_RUN_KEY = 'autotube.studio.runId'

export function StudioTool({ variant, onNavigate }: StudioToolProps) {
  const { toast } = useToast()

  const [transcript, setTranscript] = useState('')
  const [settings, setSettings] = useState<AutopilotSettings>({
    ...DEFAULT_SETTINGS,
    imageSource: variant
  })
  const [runId, setRunId] = useState<string | null>(null)
  const [snap, setSnap] = useState<AutopilotSnapshot | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  // ── Pre-set YouTube publish plan (schedule picked BEFORE the run starts) ──
  const [publishEnabled, setPublishEnabled] = useState(false)
  const [publishAtLocal, setPublishAtLocal] = useState('')
  const [publishPrivacy, setPublishPrivacy] = useState<'public' | 'unlisted' | 'private'>('public')
  const [ytChannel, setYtChannel] = useState<{ connected: boolean; channelTitle: string | null } | null>(null)

  // ── Flow session honesty poll (12s, flow variant only) ──
  // true ONLY when the bridge is up in real mode AND logged in. Anything
  // else (offline, needs-login, unknown) → the honest amber banner under the
  // hero: STRICT AI MODE — runs wait for the Google Flow connection (real
  // photos are never substituted without an explicit opt-in).
  const [flowSessionReady, setFlowSessionReady] = useState<boolean | null>(null)

  const isRunning = snap === null ? false : snap.status === 'running'
  const isAwaiting = snap?.status === 'awaiting_images'
  // FIX 8: waiting_quota is a LIVE (busy) state — without it the Start
  // button re-enabled mid-run and users started duplicate runs. Terminal
  // status stays completed/failed (a sleeping run is NOT done).
  const isQuotaWait = snap?.status === 'waiting_quota'
  const busy = starting || isRunning || isAwaiting || isQuotaWait
  const terminalStatus = snap?.status === 'completed' || snap?.status === 'failed'
  // 'waiting_quota' included so the ref can track it (no toast branch for it
  // — the amber banner + badge cover the sleeping state instead).
  type SnapStatus = 'running' | 'awaiting_images' | 'waiting_quota' | 'completed' | 'failed' | 'cancelled' | null
  const notifRef = useRef<SnapStatus | null>(null)

  // The page IS the image-source choice — keep the setting locked to it.
  useEffect(() => {
    setSettings((prev) => (prev.imageSource === variant ? prev : { ...prev, imageSource: variant }))
  }, [variant])

  // ── Run persistence (FIX 2) ──
  // (a) Every runId change is mirrored into localStorage — a refresh
  //     mid-run no longer orphans the run (blank form, sidebar chip gone).
  const setRunIdPersisted = useCallback(
    (id: string | null) => {
      setRunId(id)
      try {
        if (id) window.localStorage.setItem(STUDIO_RUN_KEY, JSON.stringify({ variant, runId: id }))
        else window.localStorage.removeItem(STUDIO_RUN_KEY)
      } catch {
        /* storage unavailable — in-memory only */
      }
    },
    [variant]
  )

  // (b) Restore on mount: re-fetch the persisted run — only a LIVE
  //     (running / awaiting_images / waiting_quota) run is resumed and the
  //     existing 1.5s polling takes over; a 404 or terminal run clears the
  //     key and the page opens on the form (honest, never a dead run).
  useEffect(() => {
    let cancelled = false
    void (async () => {
      let stored: { variant?: string; runId?: string } | null = null
      try {
        const raw = window.localStorage.getItem(STUDIO_RUN_KEY)
        if (raw) stored = JSON.parse(raw) as { variant?: string; runId?: string } | null
      } catch {
        stored = null // corrupt JSON — cleared below
      }
      if (!stored || typeof stored.runId !== 'string' || stored.runId.length === 0) {
        if (stored) {
          try {
            window.localStorage.removeItem(STUDIO_RUN_KEY)
          } catch {
            /* ignore */
          }
        }
        return
      }
      const storedRunId = stored.runId
      try {
        const res = await fetch(`/api/autopilot?id=${encodeURIComponent(storedRunId)}`, {
          cache: 'no-store'
        })
        if (cancelled) return
        if (!res.ok) {
          // 404 (expired) — forget the pointer, stay on the form.
          try {
            window.localStorage.removeItem(STUDIO_RUN_KEY)
          } catch {
            /* ignore */
          }
          return
        }
        const data = (await res.json()) as AutopilotSnapshot
        if (cancelled) return
        if (
          data.status === 'running' ||
          data.status === 'awaiting_images' ||
          data.status === 'waiting_quota'
        ) {
          setRunId(storedRunId)
          setSnap(data) // instant first paint; the poll loop takes over
        } else {
          // Terminal (completed/failed) — a refresh afterwards should land
          // on the form, not a dead run.
          try {
            window.localStorage.removeItem(STUDIO_RUN_KEY)
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* offline — keep the key; the next refresh retries the restore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // ── YouTube publish plan helpers ──
  // Default schedule: +2h rounded to the next half hour (local time).
  useEffect(() => {
    const d = new Date(Date.now() + 2 * 60 * 60_000)
    d.setMinutes(d.getMinutes() >= 30 ? 30 : 0, 0, 0)
    const pad = (n: number) => String(n).padStart(2, '0')
    setPublishAtLocal(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`)
  }, [])

  // Channel connection status (does the schedule have somewhere to go?).
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch('/api/youtube/settings', { cache: 'no-store' })
        if (!res.ok) return
        const data = (await res.json()) as { connected?: boolean; channelTitle?: string | null }
        if (!cancelled) {
          setYtChannel({ connected: data.connected === true, channelTitle: data.channelTitle ?? null })
        }
      } catch {
        /* status card simply stays unknown */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Flow AI-session poll (light — every 12s, only on the Flow page).
  useEffect(() => {
    if (variant !== 'flow') return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      let ready = false
      try {
        const res = await fetch('/api/flow-bridge/status', { cache: 'no-store' })
        const json = (await res.json()) as { ok?: boolean; mode?: string; loginState?: string }
        ready = json.ok === true && json.mode === 'real' && json.loginState === 'ready'
      } catch {
        ready = false
      }
      if (alive) {
        setFlowSessionReady(ready)
        timer = setTimeout(tick, 12_000)
      }
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [variant])

  // "Now" for the datetime-local min attribute (local format, minute floor).
  // FIX 9: initialized EMPTY and filled in a client-only effect — the old
  // render-time new Date() made the SSR markup and the first client render
  // disagree (hydration mismatch) whenever the minute ticked between them.
  const [publishMinLocal, setPublishMinLocal] = useState('')
  useEffect(() => {
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    setPublishMinLocal(
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
    )
  }, [])

  // Mirror the run status into the shared store (sidebar + dashboard).
  // FIX 3: same serialized-equality guard as the wizard/build pages — the
  // 1.5s poll no longer republishes identical objects (≈40 subscriber
  // re-renders/min for nothing), and the mapping is the ONE shared
  // snapshotToRunInfo so every publisher emits bit-identical RunInfos
  // (two pollers of the same run can never fight over the chip).
  const lastPublishedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!runId || !snap) {
      lastPublishedRef.current = publishRunGuarded(null, lastPublishedRef.current)
      return
    }
    lastPublishedRef.current = publishRunGuarded(snapshotToRunInfo(snap), lastPublishedRef.current)
  }, [runId, snap])

  // 1s clock while a run is active or paused at the Flow handoff (drives the
  // elapsed timer — honest about total wall-clock including your Flow work).
  useEffect(() => {
    if (!isRunning && !isAwaiting) return
    const id = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [isRunning, isAwaiting])

  // Poll the autopilot snapshot while the run is active — and a few minutes
  // PAST completion when a pre-set publish plan is finalizing (SEO pack +
  // thumbnail run server-side right after the video finishes; the UI keeps
  // updating until the upload row is scheduled or fails).
  const publishFinalizing =
    snap?.status === 'completed' &&
    Boolean(snap.publishPlan) &&
    snap.publish?.status !== 'scheduled' &&
    snap.publish?.status !== 'failed' &&
    (snap.doneAt ?? Date.now()) > Date.now() - 10 * 60_000
  useEffect(() => {
    if (!runId || (terminalStatus && !publishFinalizing)) return
    let cancelled = false

    const poll = async () => {
      try {
        const res = await fetch(`/api/autopilot?id=${encodeURIComponent(runId)}`, {
          cache: 'no-store'
        })
        if (!res.ok) {
          if (res.status === 404) {
            if (!cancelled) {
              setSnap(null)
              setStartError('This run expired — please start again.')
              setRunIdPersisted(null)
            }
            return
          }
          return // transient — keep polling
        }
        const data = (await res.json()) as AutopilotSnapshot
        if (!cancelled) setSnap(data)
      } catch {
        // transient network blip — keep polling
      }
    }

    void poll()
    const id = setInterval(poll, 1500)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [runId, terminalStatus, publishFinalizing, setRunIdPersisted])

  // (c) FIX 2: forget the persisted run pointer once the run is DONE — a
  //     refresh after completion must land on the form, not a dead run.
  useEffect(() => {
    if (snap?.status !== 'completed' && snap?.status !== 'failed') return
    try {
      window.localStorage.removeItem(STUDIO_RUN_KEY)
    } catch {
      /* storage unavailable — the key self-heals on the next restore */
    }
  }, [snap?.status])

  // Terminal/pause-transition toasts (fire exactly once per run).
  useEffect(() => {
    const s = snap?.status ?? null
    if (!s || s === 'running') {
      notifRef.current = s
      return
    }
    if (notifRef.current !== s) {
      const prev = notifRef.current
      notifRef.current = s
      if (s === 'awaiting_images') {
        const total = snap?.live.images.total ?? 0
        if (snap?.settings.imageSource === 'search') {
          toast({
            title: 'Fetching real photos',
            description: `${total} keywords ready — downloading matching photos.`
          })
        } else {
          toast({
            title: 'Prompts ready',
            description: `${total} image prompts written — generation is starting.`
          })
        }
      } else if (s === 'completed' && prev === 'awaiting_images') {
        toast({
          title: 'Video ready',
          description: 'Scroll to the player and download it.'
        })
      } else if (s === 'completed') {
        toast({
          title: 'Video ready',
          description: 'The autopilot finished — scroll to the player.'
        })
      } else if (s === 'failed') {
        toast({
          variant: 'destructive',
          title: 'Autopilot failed',
          description: snap?.error ?? 'The pipeline hit an error.'
        })
      }
    }
  }, [snap?.status, snap?.live.images.total, snap?.error, toast])

  // ── Derived input stats ──
  const inputWords = useMemo(
    () => (transcript.trim() ? transcript.trim().split(/\s+/).length : 0),
    [transcript]
  )
  const inputChars = transcript.length
  const estVoSeconds = Math.round((inputWords / 150) * 60)
  const estImages = Math.max(1, Math.round(estVoSeconds / 4))
  const tooShort = inputChars > 0 && inputChars < MIN_CHARS
  /** Character lock is ARMED the moment the box has any non-blank text —
   *  from that point the run treats it as binding (owner rule). */
  const characterLockOn = settings.characterPrompt.trim().length > 0

  // ── Start the autopilot ──
  const startAutopilot = useCallback(async () => {
    if (busy) return
    if (inputChars < MIN_CHARS) {
      setStartError(`Please paste a script of at least ${MIN_CHARS} characters.`)
      return
    }
    // Pre-set publish plan → validate BEFORE starting the run (the whole
    // point: the user sets everything up front, then walks away).
    let publishPlan: { scheduledAt: string; privacy: string } | undefined
    if (publishEnabled) {
      if (!publishAtLocal) {
        setStartError('Pick the upload date & time for the scheduled publish.')
        return
      }
      const when = new Date(publishAtLocal)
      if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 60_000) {
        setStartError('The publish schedule looks invalid or in the past — pick a future date & time.')
        return
      }
      if (ytChannel && !ytChannel.connected) {
        setStartError('Connect your YouTube channel first (YouTube Connect page) — the schedule needs it.')
        return
      }
      publishPlan = { scheduledAt: when.toISOString(), privacy: publishPrivacy }
    }
    setStartError(null)
    setSnap(null)
    setStarting(true)
    try {
      const { ok, json } = await fetchJson('/api/autopilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript, settings, ...(publishPlan ? { publishPlan } : {}) })
      })
      const autopilotId = json.autopilotId as string | undefined
      if (!ok || !autopilotId) {
        throw new Error((json.error as string) || 'Could not start the autopilot.')
      }
      setRunIdPersisted(autopilotId)
      toast({
        title: 'Autopilot engaged',
        description: publishPlan
          ? `Video + auto publish scheduled for ${new Date(publishPlan.scheduledAt).toLocaleString()} — you can close this tab.`
          : 'Script received — the pipeline runs on its own.'
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not start the autopilot.'
      setStartError(message)
      toast({ variant: 'destructive', title: 'Could not start', description: message })
    } finally {
      setStarting(false)
    }
  }, [busy, inputChars, transcript, settings, toast, publishEnabled, publishAtLocal, publishPrivacy, ytChannel, setRunIdPersisted])

  const resetRun = useCallback(() => {
    setRunIdPersisted(null)
    setSnap(null)
    setStartError(null)
    notifRef.current = null
  }, [setRunIdPersisted])

  const update = useCallback(<K extends keyof AutopilotSettings>(
    key: K,
    value: AutopilotSettings[K]
  ) => {
    setSettings((prev) => ({ ...prev, [key]: value }))
  }, [])

  const elapsedSec = snap ? Math.max(0, Math.round(((snap.doneAt ?? nowTick) - snap.createdAt) / 1000)) : 0

  // Variant presentation — each studio page has its own hero.
  const isSearchVariant = variant === 'search'
  const heroTitle = isSearchVariant
    ? 'Google Images → Video'
    : 'Flow Studio → Video'
  const heroSubtitle = isSearchVariant
    ? 'Real photos from Google, matched to every scene — narration, karaoke captions and editing included.'
    : 'AI-generated images from Google Flow — narration, karaoke captions and editing included.'

  return (
    <div className="w-full">
      {/* ── Main ── */}
      <div className="w-full">
        {/* Hero */}
        <motion.section
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="mb-6 sm:mb-8"
          aria-labelledby="hero-heading"
        >
          <h2
            id="hero-heading"
            className="text-2xl font-bold tracking-tight sm:text-3xl"
          >
            {heroTitle}. <span className="text-neon">Fully automatic.</span>
          </h2>
          <p className="mt-2 max-w-xl text-sm text-muted-foreground">
            {heroSubtitle}
          </p>
        </motion.section>

        {/* Honest amber banner — the AI session is unavailable right now
            (Flow variant only). STRICT AI MODE (owner rule 2026-09): runs
            STAY PAUSED and wait for the one-time Google Flow connection —
            real photos are never silently substituted. Open to everyone —
            no admin gating. */}
        {variant === 'flow' && flowSessionReady === false && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35 }}
            role="status"
            className="mb-6 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3.5 py-3 text-xs leading-relaxed text-amber-700 dark:text-amber-400"
          >
            <p className="flex items-start gap-2">
              <ImageIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                <strong className="font-semibold">The Google Flow session is not connected.</strong>{' '}
                Strict AI mode: a video started here uses <em>only AI images</em> — it waits
                for the connection instead of switching to real photos. Connect below
                (one-time, ~2 minutes); any paused run resumes by itself the moment it is
                connected.
              </span>
            </p>
          </motion.div>
        )}

        {/* Cross-source notice — a run from the OTHER studio page is live:
            its progress panels show here (driven by the run's own settings). */}
        {runId &&
          snap &&
          !terminalStatus &&
          snap.settings.imageSource !== variant &&
          onNavigate && (
            <div className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neon/30 bg-neon/[0.07] px-4 py-3">
              <p className="flex items-center gap-2 text-sm">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-neon" aria-hidden="true" />
                <span className="text-muted-foreground">
                  An active{' '}
                  <span className="font-semibold text-foreground">
                    {snap.settings.imageSource === 'search' ? 'Google Images' : 'Flow Studio'}
                  </span>{' '}
                  run is in progress — its live progress is shown below.
                </span>
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 border-neon/40 text-neon hover:bg-neon/10"
                onClick={() => onNavigate(snap.settings.imageSource === 'search' ? 'google' : 'flow')}
              >
                Go to its page
              </Button>
            </div>
          )}

        {/* FIX 8b: the overnight quota banner — sleeping, not stopped (same
            amber "sleeping / auto-resume" promise the Create wizard shows,
            adapted to this page). Without it the raw WAITING_QUOTA badge
            looked like a dead state and users started duplicate runs. */}
        {snap?.status === 'waiting_quota' && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35 }}
            role="status"
            className="mb-6 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3.5 py-3 text-xs leading-relaxed text-amber-700 dark:text-amber-400"
          >
            <p className="flex items-start gap-2">
              <Clock3 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                <strong className="font-semibold">
                  Today’s AI quota is used up — this run is paused, not stopped.
                </strong>{' '}
                It wakes up automatically
                {snap.resumeAt != null
                  ? ` at ${formatQuotaWhen(snap.resumeAt)} (server time)`
                  : ' when the quota resets'}
                , finishes the video by itself and uploads it on your schedule. You can
                close this tab — nothing is lost, the server owns the night shift.
              </span>
            </p>
          </motion.div>
        )}

        {/* ── THE AGENT OFFICE — the same live 6-agent floor the Create wizard
            shows (owner request: "1st waly ma 6 agents parallel kam karty nazar
            aty han lakin 2nd or third ma nahi"). One desk per specialist; the
            office feed (snap.office) already flows for EVERY run — it just
            wasn't rendered on these pages. Shown while a run exists (live or
            completed), full width above the two-column layout. */}
        {runId && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35 }}
            className="mb-6"
          >
            <AgentOffice
              snap={snap}
              now={nowTick}
              aiPaused={
                variant === 'flow' &&
                Boolean(snap?.stages.find((s) => s.key === 'images')?.status === 'active') &&
                (snap?.status === 'running' || snap?.status === 'awaiting_images') &&
                flowSessionReady === false
              }
              aiChecking={
                variant === 'flow' &&
                Boolean(snap?.stages.find((s) => s.key === 'images')?.status === 'active') &&
                (snap?.status === 'running' || snap?.status === 'awaiting_images') &&
                flowSessionReady === null
              }
            />
          </motion.div>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          {/* ══ LEFT: input + settings ══ */}
          {/* min-w-0: grid items default to min-width:auto — without this, the
              field-sizing-content textarea's intrinsic width blows out mobile. */}
          <div className="min-w-0 space-y-6">
            {/* Connect-first: open & sign in to the REAL Google Flow BEFORE
                starting — confirmation banner appears when connected.
                Search mode needs NO Google connection at all. */}
            {!runId && settings.imageSource === 'search' && <SearchReadyCard />}
            {!runId && settings.imageSource === 'flow' && <FlowConnectCard />}
            {/* Google Flow Agent engine settings (Task 39) — the bridge's
                batch automation knobs, shown only while no run is live. */}
            {!runId && settings.imageSource === 'flow' && <AgentSettingsCard />}
            {/* VEO API — direct image generation (owner 2026-10: key slot
                kept empty until they paste one; until then the Flow bridge
                keeps generating). */}
            {!runId && settings.imageSource === 'flow' && <VeoSettingsCard />}
            {/* Script card */}
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.1 }}
            >
              <Card className="backdrop-blur-sm">
                <CardHeader className="pb-4">
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="flex items-center gap-2 text-base">
                      <FileText className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                      Script
                    </CardTitle>
                    <div className="flex gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setTranscript('')}
                        disabled={!transcript || busy}
                        aria-label="Clear script"
                        className="h-9"
                      >
                        <Eraser className="h-4 w-4" aria-hidden="true" />
                        <span className="hidden sm:inline">Clear</span>
                      </Button>
                    </div>
                  </div>
                  <CardDescription>
                    Your only input — everything else is automated.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <Textarea
                    value={transcript}
                    onChange={(e) => setTranscript(e.target.value)}
                    placeholder="Paste your script here…"
                    aria-label="Video script input"
                    disabled={busy}
                    className="min-h-[220px] resize-y text-sm leading-relaxed caret-neon sm:min-h-[260px]"
                  />
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <Type className="h-3.5 w-3.5" aria-hidden="true" />
                      {inputWords.toLocaleString()} words
                    </span>
                    <span>{inputChars.toLocaleString()} characters</span>
                    {inputWords > 5000 && (
                      <span className="text-neon">Max ~5,000 words (≈ 20 min)</span>
                    )}
                    <span className="inline-flex items-center gap-1.5">
                      <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
                      ~{formatDuration(estVoSeconds)} voiceover
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" />
                      ~{estImages} images
                    </span>
                    {tooShort && (
                      <span className="text-neon">Minimum {MIN_CHARS} characters</span>
                    )}
                  </div>
                </CardContent>
              </Card>
            </motion.div>

            {/* Production settings */}
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.15 }}
            >
              <Card className="backdrop-blur-sm">
                <CardHeader className="pb-4">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Settings2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                    Settings
                  </CardTitle>
                  <CardDescription>
                    Tuned defaults — adjust only what you need.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-6">
                  {/* Script preparation — rewrite (LLM) vs skip (verbatim) */}
                  <fieldset className="space-y-3" disabled={busy}>
                    <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Script preparation
                    </legend>
                    <div className="grid gap-2.5 sm:grid-cols-2" role="radiogroup" aria-label="Script preparation">
                      {SCRIPT_MODE_OPTIONS.map((opt) => {
                        const selected = settings.scriptMode === opt.value
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            onClick={() => update('scriptMode', opt.value)}
                            className={`min-w-0 rounded-lg border p-3 text-left transition-colors ${
                              selected
                                ? 'border-primary/40 bg-primary/10'
                                : 'border-border bg-background/60 hover:border-muted-foreground/40 hover:bg-accent/60'
                            }`}
                          >
                            <p className="flex min-h-6 items-center gap-2 text-sm font-semibold">
                              {opt.value === 'rewrite' ? (
                                <WandSparkles
                                  className={`h-4 w-4 shrink-0 ${selected ? 'text-neon' : 'text-muted-foreground'}`}
                                  aria-hidden="true"
                                />
                              ) : (
                                <SkipForward
                                  className={`h-4 w-4 shrink-0 ${selected ? 'text-neon' : 'text-muted-foreground'}`}
                                  aria-hidden="true"
                                />
                              )}
                              {opt.title}
                              {selected && (
                                <Check className="ml-auto h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
                              )}
                            </p>
                            <p className={`mt-0.5 text-xs ${selected ? 'text-foreground/80' : 'text-muted-foreground'}`}>
                              {opt.tagline}
                            </p>
                            <ul className="mt-2 space-y-1">
                              {opt.bullets.map((b) => (
                                <li
                                  key={b}
                                  className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground"
                                >
                                  <Check
                                    className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500"
                                    aria-hidden="true"
                                  />
                                  {b}
                                </li>
                              ))}
                            </ul>
                          </button>
                        )
                      })}
                    </div>
                    <ModeDetails
                      id="script-mode-details"
                      label="Details"
                      text={
                        SCRIPT_MODE_OPTIONS.find((o) => o.value === settings.scriptMode)
                          ?.detail ?? ''
                      }
                    />
                  </fieldset>

                  {/* Image source — LOCKED to this page (the sidebar page IS the
                      choice). Shows the active engine + how to switch. */}
                  <fieldset className="space-y-3" disabled={busy}>
                    <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Image source
                    </legend>
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neon/30 bg-neon/[0.07] px-3 py-2.5">
                      <p className="flex min-w-0 items-center gap-2 text-sm font-semibold">
                        {isSearchVariant ? (
                          <Zap className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
                        ) : (
                          <WandSparkles className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
                        )}
                        <span className="truncate">
                          {isSearchVariant ? 'Google Images — real photos' : 'Flow Studio — AI images'}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-neon/30 bg-neon/10 px-2 py-0.5 text-[10px] font-medium text-neon">
                          <Check className="h-3 w-3" aria-hidden="true" />
                          Active
                        </span>
                      </p>
                      {onNavigate && (
                        <button
                          type="button"
                          onClick={() => onNavigate(isSearchVariant ? 'flow' : 'create')}
                          className="text-xs font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-neon hover:underline"
                        >
                          {/* The separate Google Images page is hidden from nav
                              (owner request) — its pipeline lives in the Create
                              wizard now, so the Flow page's switch link points
                              there. */}
                          Switch to {isSearchVariant ? 'Flow Studio (AI images) →' : 'Google Images (in the Create wizard) →'}
                        </button>
                      )}
                    </div>
                    <ModeDetails
                      id="image-source-details"
                      label="Details"
                      text={
                        IMAGE_SOURCE_OPTIONS.find((o) => o.value === settings.imageSource)
                          ?.detail ?? ''
                      }
                    />

                    {/* Optional direct-Google API credentials (search mode only) */}
                    {settings.imageSource === 'search' && (
                      <details className="group rounded-lg border bg-background/60">
                        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                          <Key className="h-3 w-3" aria-hidden="true" />
                          Optional — Google Images API key
                          <ChevronDown className="ml-auto h-3 w-3 transition-transform group-open:rotate-180" aria-hidden="true" />
                        </summary>
                        <div className="space-y-2 border-t p-3">
                          <p className="text-xs leading-relaxed text-muted-foreground">
                            Add a Google Custom Search JSON API key + engine id (cx) to fetch
                            photos straight from Google&rsquo;s official Images API. Without it the
                            engine ladder still runs.
                          </p>
                          <div className="grid gap-2 sm:grid-cols-2">
                            <div className="space-y-1">
                              <Label htmlFor="googleApiKey" className="text-xs text-muted-foreground">API key</Label>
                              <Input
                                id="googleApiKey"
                                type="password"
                                autoComplete="off"
                                value={settings.googleApiKey ?? ''}
                                onChange={(e) => update('googleApiKey', e.target.value)}
                                placeholder="AIza…"
                                className="h-9"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor="googleCx" className="text-xs text-muted-foreground">Engine id (cx)</Label>
                              <Input
                                id="googleCx"
                                type="text"
                                autoComplete="off"
                                value={settings.googleCx ?? ''}
                                onChange={(e) => update('googleCx', e.target.value)}
                                placeholder="a1b2c3d4e5f6g7h8i9"
                                className="h-9"
                              />
                            </div>
                          </div>
                        </div>
                      </details>
                    )}
                  </fieldset>

                  {/* CHARACTER PROMPT (owner request) — its own dedicated box.
                      OPTIONAL: empty = normal behavior. Filled = BINDING
                      ("wajib"): every image of the run features this exact
                      same character/subject, appearance never drifting. */}
                  <fieldset className="space-y-3" disabled={busy}>
                    <legend className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      <UserRound className="h-3.5 w-3.5" aria-hidden="true" />
                      Character prompt
                      <span className="ml-1 rounded-full border bg-background/60 px-1.5 py-0.5 text-[10px] font-medium normal-case tracking-normal text-muted-foreground">
                        Optional
                      </span>
                    </legend>
                    <div
                      className={`rounded-lg border transition-colors ${
                        characterLockOn
                          ? 'border-neon/40 bg-neon/[0.06]'
                          : 'bg-background/60'
                      }`}
                    >
                      <Textarea
                        id="character-prompt"
                        value={settings.characterPrompt}
                        onChange={(e) => update('characterPrompt', e.target.value.slice(0, 600))}
                        placeholder={
                          isSearchVariant
                            ? 'e.g. Albert Einstein — wild white hair, mustache, tweed jacket… (every photo search anchors to this)'
                            : 'e.g. a young explorer with short black hair, red windbreaker, leather journal — same face and outfit in every scene…'
                        }
                        aria-label="Character prompt — optional description of the character every image must feature"
                        className="min-h-[84px] resize-y border-0 bg-transparent text-sm leading-relaxed caret-neon focus-visible:ring-0 sm:min-h-[96px]"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t px-3 py-2 text-xs text-muted-foreground">
                        <span className="min-w-0">
                          {isSearchVariant
                            ? 'What kind of person / subject should every photo show?'
                            : 'What kind of character should every image use?'}
                        </span>
                        <span className="inline-flex items-center gap-2">
                          {(settings.characterPrompt.length > 0) && (
                            <button
                              type="button"
                              onClick={() => update('characterPrompt', '')}
                              className="inline-flex items-center gap-1 underline-offset-2 transition-colors hover:text-foreground hover:underline"
                            >
                              <Eraser className="h-3 w-3" aria-hidden="true" />
                              Clear
                            </button>
                          )}
                          <span aria-hidden="true">{settings.characterPrompt.length}/600</span>
                        </span>
                      </div>
                    </div>
                    {characterLockOn ? (
                      <div
                        role="status"
                        className="flex items-start gap-2 rounded-lg border border-neon/30 bg-neon/[0.07] px-3 py-2.5 text-xs leading-relaxed"
                      >
                        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
                        <p>
                          <span className="font-semibold text-neon">Character lock ON.</span>{' '}
                          {isSearchVariant
                            ? 'Every photo search in this run is anchored to your description — the same subject appears in every image. Best with real, named people or subjects.'
                            : 'Every generated image will feature this exact character — the same appearance, outfit and details in every scene. The description is injected into each prompt verbatim.'}
                        </p>
                      </div>
                    ) : (
                      <p className="px-1 text-xs leading-relaxed text-muted-foreground">
                        Leave empty and the studio picks subjects from your script automatically
                        (auto-detected characters). Fill it to force{' '}
                        <span className="font-medium text-foreground">one same character in every image</span>.
                      </p>
                    )}
                  </fieldset>

                  {/* Narration */}
                  <fieldset className="space-y-3" disabled={busy}>
                    <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Narration
                    </legend>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="voice" className="text-xs text-muted-foreground">Voice</Label>
                        <Select
                          value={settings.voice}
                          onValueChange={(v) => update('voice', v)}
                        >
                          <SelectTrigger id="voice" className="h-11">
                            <SelectValue placeholder="Voice" />
                          </SelectTrigger>
                          <SelectContent>
                            {VOICE_OPTIONS.map((v) => (
                              <SelectItem key={v.value} value={v.value}>{v.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="speed" className="text-xs text-muted-foreground">Speed</Label>
                        <Select
                          value={String(settings.speed)}
                          onValueChange={(v) => update('speed', Number(v))}
                        >
                          <SelectTrigger id="speed" className="h-11">
                            <SelectValue placeholder="Speed" />
                          </SelectTrigger>
                          <SelectContent>
                            {SPEED_OPTIONS.map((v) => (
                              <SelectItem key={v.value} value={v.value}>{v.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  </fieldset>

                  {/* Visual direction (Flow Studio) — AI/Flow mode only;
                      search mode uses real photos (no style engine) */}
                  {settings.imageSource === 'search' ? (
                    <div className="rounded-lg border bg-background/60 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
                      Real photos — visual style controls apply to AI mode only.
                    </div>
                  ) : (
                  <fieldset className="space-y-3" disabled={busy}>
                    <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Visual direction
                    </legend>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="style" className="text-xs text-muted-foreground">Visual style</Label>
                        <Select
                          value={settings.visualStyle}
                          onValueChange={(v) => update('visualStyle', v)}
                        >
                          <SelectTrigger id="style" className="h-11">
                            <SelectValue placeholder="Style" />
                          </SelectTrigger>
                          <SelectContent>
                            {STYLE_OPTIONS.filter((o) => o.id !== 'custom').map((o) => (
                              <SelectItem key={o.id} value={o.id}>{o.label}</SelectItem>
                            ))}
                            <SelectItem value="custom">Custom style…</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {settings.visualStyle === 'custom' ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="custom-style" className="text-xs text-muted-foreground">
                            Describe the look
                          </Label>
                          <Input
                            id="custom-style"
                            value={settings.customStyle}
                            onChange={(e) => update('customStyle', e.target.value)}
                            placeholder="e.g. dark moody documentary, muted colors"
                            className="h-11"
                          />
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <Label htmlFor="lighting" className="text-xs text-muted-foreground">Lighting</Label>
                          <Select
                            value={settings.lighting}
                            onValueChange={(v) => update('lighting', v)}
                          >
                            <SelectTrigger id="lighting" className="h-11">
                              <SelectValue placeholder="Lighting" />
                            </SelectTrigger>
                            <SelectContent>
                              {LIGHTING_OPTIONS.map((o) => (
                                <SelectItem key={o.id} value={o.id}>{o.label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}
                      <div className="space-y-1.5">
                        <Label htmlFor="composition" className="text-xs text-muted-foreground">Composition</Label>
                        <Select
                          value={settings.composition}
                          onValueChange={(v) => update('composition', v)}
                        >
                          <SelectTrigger id="composition" className="h-11">
                            <SelectValue placeholder="Composition" />
                          </SelectTrigger>
                          <SelectContent>
                            {COMPOSITION_OPTIONS.filter((o) => o.id !== 'custom').map((o) => (
                              <SelectItem key={o.id} value={o.id}>{o.label}</SelectItem>
                            ))}
                            <SelectItem value="custom">Custom composition…</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {settings.composition === 'custom' ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="custom-comp" className="text-xs text-muted-foreground">
                            Describe the framing
                          </Label>
                          <Input
                            id="custom-comp"
                            value={settings.customComposition}
                            onChange={(e) => update('customComposition', e.target.value)}
                            placeholder="e.g. over-the-shoulder shots, centered hero framing"
                            className="h-11"
                          />
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <Label className="text-xs text-muted-foreground">Aspect ratio</Label>
                          <div className="flex h-11 items-center gap-2 rounded-md border bg-background/60 px-3 text-sm text-muted-foreground">
                            <Film className="h-3.5 w-3.5" aria-hidden="true" />
                            16:9
                            <span className="text-xs text-muted-foreground/70">· locked</span>
                          </div>
                        </div>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      These steer the Style DNA for every image.
                    </p>
                  </fieldset>
                  )}

                  {/* Post-production */}
                  <fieldset className="space-y-3" disabled={busy}>
                    <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Post-production
                    </legend>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="music" className="text-xs text-muted-foreground">Background music</Label>
                        <Select
                          value={settings.music}
                          onValueChange={(v) => update('music', v as AutopilotSettings['music'])}
                        >
                          <SelectTrigger id="music" className="h-11">
                            <SelectValue placeholder="Music" />
                          </SelectTrigger>
                          <SelectContent>
                            {MUSIC_OPTIONS.map((m) => (
                              <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="resolution" className="text-xs text-muted-foreground">Resolution</Label>
                        <Select
                          value={settings.resolution}
                          onValueChange={(v) => update('resolution', v as AutopilotSettings['resolution'])}
                        >
                          <SelectTrigger id="resolution" className="h-11">
                            <SelectValue placeholder="Resolution" />
                          </SelectTrigger>
                          <SelectContent>
                            {RESOLUTION_OPTIONS.map((r) => (
                              <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {(
                        [
                          ['captions', 'Captions · word-synced'],
                          ['transitions', 'Transitions'],
                          ['titleCard', 'Title card'],
                          ['highlights', 'Highlights'],
                          ['outro', 'Outro card']
                        ] as [keyof AutopilotSettings, string][]
                      ).map(([key, label]) => (
                        <label
                          key={key}
                          className="flex min-h-11 items-center justify-between gap-3 rounded-lg border bg-background/60 px-3 py-2.5 transition-colors hover:border-muted-foreground/40"
                        >
                          <span className="text-xs">{label}</span>
                          <Switch
                            checked={Boolean(settings[key])}
                            onCheckedChange={(checked) => update(key, checked as never)}
                            disabled={busy}
                            aria-label={label}
                          />
                        </label>
                      ))}
                    </div>
                  </fieldset>
                </CardContent>
              </Card>
            </motion.div>

            {/* YouTube auto-publish schedule — picked BEFORE the run starts */}
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.16 }}
            >
              <Card className="backdrop-blur-sm">
                <CardHeader className="pb-4">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <CalendarClock className="h-4 w-4 text-neon" aria-hidden="true" />
                    YouTube auto-publish
                  </CardTitle>
                  <CardDescription>
                    Pick the upload date &amp; time now — after the video finishes, the AI title,
                    description, tags, thumbnail and the upload itself all run on the server. You
                    can close this tab and switch off your laptop.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <label
                    className="flex min-h-11 items-center justify-between gap-3 rounded-lg border bg-background/60 px-3 py-2.5 transition-colors hover:border-muted-foreground/40"
                  >
                    <span className="text-xs font-medium">Schedule the upload</span>
                    <Switch
                      checked={publishEnabled}
                      onCheckedChange={setPublishEnabled}
                      disabled={busy}
                      aria-label="Schedule the YouTube upload"
                    />
                  </label>
                  {publishEnabled && (
                    <>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor="publish-at" className="text-xs text-muted-foreground">
                            Upload date &amp; time
                          </Label>
                          <Input
                            id="publish-at"
                            type="datetime-local"
                            value={publishAtLocal}
                            min={publishMinLocal}
                            onChange={(e) => setPublishAtLocal(e.target.value)}
                            disabled={busy}
                            className="h-11"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="publish-privacy" className="text-xs text-muted-foreground">
                            Visibility
                          </Label>
                          <Select
                            value={publishPrivacy}
                            onValueChange={(v) => setPublishPrivacy(v as 'public' | 'unlisted' | 'private')}
                            disabled={busy}
                          >
                            <SelectTrigger id="publish-privacy" className="h-11">
                              <SelectValue placeholder="Visibility" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="public">Public</SelectItem>
                              <SelectItem value="unlisted">Unlisted</SelectItem>
                              <SelectItem value="private">Private</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      {ytChannel?.connected ? (
                        <p className="flex items-center gap-1.5 text-xs text-emerald-500" role="status">
                          <BadgeCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          {ytChannel.channelTitle ?? 'Your channel'} connected — the upload runs by
                          itself at your exact time.
                        </p>
                      ) : (
                        <p className="flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
                          Connect your YouTube channel first (YouTube Connect page) — the schedule
                          needs it.
                        </p>
                      )}
                      <p className="text-xs text-muted-foreground">
                        {isSearchVariant
                          ? 'Fully hands-off: photos, video, SEO pack, thumbnail and upload all run on the server.'
                          : 'Hands-off needs the Flow Bridge online — otherwise the run pauses at the image stage until you upload images.'}
                      </p>
                    </>
                  )}
                </CardContent>
              </Card>
            </motion.div>

            {/* Start button */}
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.2 }}
            >
              <Card className="backdrop-blur-sm">
                <CardContent className="space-y-3 p-4 sm:p-6">
                  {startError && (
                    <Alert variant="destructive" role="alert">
                      <AlertCircle className="h-4 w-4" aria-hidden="true" />
                      <AlertTitle>Could not start</AlertTitle>
                      <AlertDescription>{startError}</AlertDescription>
                    </Alert>
                  )}
                  {/* Honest pre-start summary when the character lock is armed */}
                  {characterLockOn && !busy && (
                    <p className="flex items-center justify-center gap-1.5 rounded-lg border border-neon/30 bg-neon/[0.06] px-3 py-2 text-center text-xs text-muted-foreground" aria-live="polite">
                      <Lock className="h-3 w-3 shrink-0 text-neon" aria-hidden="true" />
                      <span>
                        Same character in every image:{' '}
                        <span className="font-medium text-foreground">
                          {settings.characterPrompt.trim().slice(0, 90)}
                          {settings.characterPrompt.trim().length > 90 ? '…' : ''}
                        </span>
                      </span>
                    </p>
                  )}
                  {busy ? (
                    <div className="flex min-h-12 items-center gap-3 rounded-lg border bg-muted/50 px-4 py-3" aria-live="polite">
                      {/* FIX 8a: waiting_quota keeps this busy block up (inputs
                          locked, Start hidden) — the run is paused, not over. */}
                      <Loader2 className="h-5 w-5 animate-spin text-neon" aria-hidden="true" />
                      <div className="min-w-0 text-sm">
                        <p className="font-medium">
                          {starting
                            ? 'Starting…'
                            : isAwaiting
                              ? settings.imageSource === 'search'
                                ? 'Fetching real photos'
                                : 'Generating images'
                            : isQuotaWait
                              ? 'Sleeping — auto-resume'
                              : 'Autopilot running'}
                        </p>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {starting
                            ? 'Creating the run.'
                            : isAwaiting
                              ? settings.imageSource === 'search'
                                ? `Keywords ready · ${settings.resolution === '4k' ? '3840×2160' : '1920×1080'} · ${formatDuration(elapsedSec)} elapsed`
                                : `Prompts ready · slots fill below · ${formatDuration(elapsedSec)} elapsed`
                            : isQuotaWait
                              ? `Waiting for the daily AI quota to reset${snap?.resumeAt != null ? ` (wakes at ${formatQuotaWhen(snap.resumeAt)})` : ''} · ${formatDuration(elapsedSec)} elapsed`
                              : `${formatDuration(elapsedSec)} elapsed · live updates`}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="lg"
                      onClick={startAutopilot}
                      disabled={inputChars < MIN_CHARS}
                      className="h-12 w-full bg-primary text-base font-semibold text-primary-foreground hover:bg-primary/90"
                    >
                      <Play className="h-5 w-5" aria-hidden="true" />
                      Start Autopilot
                    </Button>
                  )}
                  <p className="text-center text-xs text-muted-foreground">
                    One click: rewrite → voiceover → images → final cut.
                  </p>
                </CardContent>
              </Card>
            </motion.div>
          </div>

          {/* ══ RIGHT: live pipeline console ══ */}
          <div className="min-w-0 space-y-6">
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.12 }}
            >
              <Card className="backdrop-blur-sm">
                <CardHeader className="pb-4">
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Sparkles className="h-4 w-4 text-neon" aria-hidden="true" />
                      Pipeline
                    </CardTitle>
                    {snap && (
                      <div className="flex items-center gap-2">
                        {snap.settings.characterPrompt?.trim() && (
                          <Badge
                            variant="outline"
                            className="border-neon/40 bg-neon/10 text-neon"
                            title={`Every image features your described character: ${snap.settings.characterPrompt.trim().slice(0, 120)}${snap.settings.characterPrompt.trim().length > 120 ? '…' : ''}`}
                          >
                            <Lock className="mr-1 h-3 w-3" aria-hidden="true" />
                            CHARACTER LOCK
                          </Badge>
                        )}
                        <Badge
                          variant="outline"
                          className={
                            snap.status === 'completed'
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                              : snap.status === 'failed'
                                ? 'border-destructive/40 bg-destructive/10 text-destructive'
                                : snap.status === 'waiting_quota'
                                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-500'
                                  : 'border-neon/40 bg-neon/10 text-neon'
                          }
                        >
                          {snap.status === 'running' && (
                            <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                          )}
                          {snap.status === 'awaiting_images' && (
                            <Clock3 className="mr-1 h-3 w-3" aria-hidden="true" />
                          )}
                          {snap.status === 'waiting_quota' && (
                            <Clock3 className="mr-1 h-3 w-3" aria-hidden="true" />
                          )}
                          {snap.status === 'completed' && (
                            <Check className="mr-1 h-3 w-3" aria-hidden="true" />
                          )}
                          {/* FIX 8: no raw WAITING_QUOTA — the honest amber label */}
                          {snap.status === 'awaiting_images'
                            ? 'AWAITING IMAGES'
                            : snap.status === 'waiting_quota'
                              ? 'SLEEPING · AUTO-RESUME'
                              : snap.status.toUpperCase()}
                        </Badge>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {formatDuration(elapsedSec)}
                        </span>
                      </div>
                    )}
                  </div>
                  <CardDescription>
                    Runs end-to-end — updates live.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {/* ── Stage progress rail (numbered · current highlighted · done = check) ── */}
                  <StageRail snap={snap} />

                  {!snap ? (
                    <div className="space-y-3 pt-4" aria-live="polite">
                      <p className="flex items-center gap-2 text-sm text-muted-foreground">
                        <WandSparkles className="h-4 w-4" aria-hidden="true" />
                        Waiting for your script.
                      </p>
                      <ModeDetails
                        id="pipeline-stages-details"
                        label="What each stage does"
                        text={RAIL_STEPS.map(
                          (s) => `${s.label} — ${STAGE_TAGLINES[s.key]}`
                        ).join('\n')}
                      />
                    </div>
                  ) : (
                    <div className="space-y-3 pt-4" aria-live="polite">
                      {snap.stages.map((stage) => {
                        const border =
                          stage.status === 'done'
                            ? 'border-emerald-500/25'
                            : stage.status === 'active'
                              ? 'border-neon/40'
                              : stage.status === 'error'
                                ? 'border-destructive/40'
                                : 'border-border'
                        return (
                          <div key={stage.key} className={`rounded-lg border ${border} bg-background/50 p-3`}>
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex min-w-0 items-start gap-2.5">
                                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted">
                                  {stage.status === 'done' ? (
                                    <Check className="h-4 w-4 text-emerald-500" aria-hidden="true" />
                                  ) : stage.status === 'active' ? (
                                    <Loader2 className="h-4 w-4 animate-spin text-neon" aria-hidden="true" />
                                  ) : stage.status === 'error' ? (
                                    <AlertCircle className="h-4 w-4 text-destructive" aria-hidden="true" />
                                  ) : (
                                    <Lock className="h-3.5 w-3.5 text-muted-foreground/70" aria-hidden="true" />
                                  )}
                                </span>
                                <div className="min-w-0">
                                  <p className="text-sm font-medium">
                                    {stage.label}
                                  </p>
                                  <p className="mt-0.5 truncate text-xs text-muted-foreground" title={stage.detail ?? undefined}>
                                    {stage.detail ?? STAGE_TAGLINES[stage.key]}
                                  </p>
                                </div>
                              </div>
                              {stage.progress !== null && stage.status === 'active' && (
                                <span className="shrink-0 text-xs font-medium tabular-nums text-neon">
                                  {stage.progress}%
                                </span>
                              )}
                            </div>
                            {stage.status === 'active' && (
                              <Progress
                                value={stage.progress ?? 15}
                                className="mt-2.5 h-1.5"
                                aria-label={`${stage.label} progress`}
                              />
                            )}

                            {/* ── Stage extras ── */}
                            {stage.key === 'rewrite' && stage.status === 'done' && snap.artifacts.rewrittenScript && (
                              <Collapsible className="mt-2">
                                <CollapsibleTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
                                  >
                                    <ChevronDown className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                                    Rewritten script · {snap.artifacts.rewrittenWordCount?.toLocaleString()} words
                                  </Button>
                                </CollapsibleTrigger>
                                <CollapsibleContent>
                                  <div className="scrollbar-thin mt-2 max-h-72 overflow-y-auto rounded-md border bg-background/60 p-3 text-xs leading-relaxed text-muted-foreground">
                                    {snap.artifacts.rewrittenScript}
                                  </div>
                                </CollapsibleContent>
                              </Collapsible>
                            )}

                            {stage.key === 'voiceover' && stage.status === 'done' && snap.artifacts.voiceover && (
                              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                                <span>Voice: {snap.artifacts.voiceover.voice}</span>
                                <span>{snap.artifacts.voiceover.chunkCount} segments</span>
                                <span>{formatDuration(snap.artifacts.voiceover.durationSeconds)}</span>
                                <span>{formatBytes(snap.artifacts.voiceover.sizeBytes)}</span>
                              </div>
                            )}

                            {stage.key === 'prompts' && (stage.status === 'active' || stage.status === 'done') && snap.live.images.styleDna && (
                              <div className="mt-2 rounded-md border bg-background/60 p-2.5">
                                <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-neon">
                                  Style DNA
                                </p>
                                <p className="text-xs leading-relaxed text-muted-foreground">
                                  {snap.live.images.styleDna}
                                </p>
                              </div>
                            )}

                            {stage.key === 'images' && stage.status === 'active' && isAwaiting && (
                              <FlowHandoffPanel
                                key={`${snap.id}-${snap.live.images.jobId ?? ''}`}
                                snap={snap}
                              />
                            )}

                            {stage.key === 'images' &&
                              stage.status === 'done' &&
                              snap.live.images.jobId && (
                                <ImageBatchPanel
                                  jobId={snap.live.images.jobId}
                                  slots={snap.live.images.slots}
                                  total={snap.live.images.total}
                                  completed={snap.live.images.completed}
                                  source={snap.live.images.source ?? snap.settings.imageSource}
                                />
                              )}
                          </div>
                        )
                      })}

                      {/* Failure panel */}
                      {snap.status === 'failed' && (
                        <Alert variant="destructive" role="alert">
                          <AlertCircle className="h-4 w-4" aria-hidden="true" />
                          <AlertTitle>
                            Failed at “{snap.stages.find((s) => s.key === snap.failedStage)?.label ?? 'unknown stage'}”
                          </AlertTitle>
                          <AlertDescription className="space-y-2">
                            <p>{snap.error}</p>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={async () => {
                                resetRun()
                                await startAutopilot()
                              }}
                              className="h-9"
                            >
                              <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                              Retry run
                            </Button>
                          </AlertDescription>
                        </Alert>
                      )}

                      {/* Completion panel */}
                      {snap.status === 'completed' && snap.artifacts.video && (
                        <CompletionPanel snap={snap} onNewVideo={resetRun} />
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            </motion.div>
          </div>
        </div>

        {/* How it works */}
        <motion.section
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.25 }}
          className="mt-8"
          aria-labelledby="how-heading"
        >
          <h3 id="how-heading" className="mb-3 text-lg font-semibold">
            How it works
          </h3>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[
              {
                icon: WandSparkles,
                title: 'Script doctor rewrite',
                body: 'Fresh, original narration — same message, new wording.'
              },
              {
                icon: Mic,
                title: 'Timed neural voiceover',
                body: 'Word-level timing — captions sync perfectly.'
              },
              {
                icon: Palette,
                title: 'Prompts & keywords',
                body: 'One image prompt or search keyword per scene.'
              },
              {
                icon: ImageIcon,
                title: 'Two image sources',
                body: 'AI-generated Flow art, or real Google photos at exact HD/4K.'
              },
              {
                icon: Clapperboard,
                title: 'Automatic editing',
                body: 'Captions, cards, music — cut to the narration.'
              },
              {
                icon: ShieldCheck,
                title: 'Zero API keys',
                body: 'Bundled models — no keys, no quotas bypassed.'
              }
            ].map((f) => (
              <Card key={f.title}>
                <CardContent className="p-4">
                  <f.icon className="mb-2 h-5 w-5 text-neon" aria-hidden="true" />
                  <h4 className="text-sm font-semibold">{f.title}</h4>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{f.body}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </motion.section>
      </div>
    </div>
  )
}

// ─── Shared presentation helpers ────────────────────────────────────────────

/** Default-collapsed “Details” row — keeps technical depth out of the
 *  critical path while still one click away. */
function ModeDetails({ id, label, text }: { id: string; label: string; text: string }) {
  if (!text) return null
  return (
    <Collapsible id={id}>
      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-8 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <ChevronDown className="mr-1 h-3.5 w-3.5 transition-transform [[data-state=open]>&]:rotate-180" aria-hidden="true" />
          {label}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className="whitespace-pre-line rounded-md border bg-background/60 p-3 text-xs leading-relaxed text-muted-foreground">
          {text}
        </p>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Compact horizontal stage rail: numbered steps with icons, current step
 *  highlighted, done = check. Mirrors snap.stages when a run is live. */
function StageRail({ snap }: { snap: AutopilotSnapshot | null }) {
  return (
    <ol
      className="flex flex-wrap items-center gap-x-1.5 gap-y-2"
      aria-label="Pipeline stages"
    >
      {RAIL_STEPS.map((step, i) => {
        const Icon = STAGE_ICONS[step.key]
        const stage = snap?.stages.find((s) => s.key === step.key)
        const st = snap ? (stage?.status ?? 'pending') : 'pending'
        return (
          <li key={step.key} className="flex items-center gap-1.5">
            <span
              className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors ${
                st === 'done'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                  : st === 'active'
                    ? 'border-neon/50 bg-neon/10 text-foreground'
                    : st === 'error'
                      ? 'border-destructive/40 bg-destructive/10 text-destructive'
                      : 'border-border bg-muted/50 text-muted-foreground'
              }`}
            >
              {st === 'done' ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : st === 'active' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-neon" aria-hidden="true" />
              ) : (
                <span className="text-[10px] font-semibold tabular-nums text-muted-foreground/80">
                  {i + 1}
                </span>
              )}
              <Icon className="hidden h-3.5 w-3.5 sm:block" aria-hidden="true" />
              {step.label}
            </span>
            {i < RAIL_STEPS.length - 1 && (
              <ChevronRight
                className="h-3 w-3 shrink-0 text-muted-foreground/40"
                aria-hidden="true"
              />
            )}
          </li>
        )
      })}
    </ol>
  )
}

// ─── Google Search mode ready card (no sign-in, nothing to connect) ──────────

/**
 * The zero-setup card for the Google Images source: no bridge, no Google
 * login, nothing to connect — the fetch engine is a plain server-side
 * service. Replaces the FlowConnectCard while 'search' mode is selected,
 * so a brand-new user sees an honest "you're already ready" state.
 */
function SearchReadyCard() {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.05 }}
    >
      <Card className="border-emerald-500/25 bg-emerald-500/[0.04] backdrop-blur-sm">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Zap className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden="true" />
            Real Images — ready
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-500">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
              ready now
            </span>
          </CardTitle>
          <CardDescription className="text-xs">
            Real photos, fetched automatically — no setup.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2.5 pt-2">
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs font-medium text-emerald-500"
          >
            <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
            Nothing to connect — no sign-in, no AI calls.
          </div>
          <ModeDetails
            id="search-ready-details"
            label="Details"
            text="Keywords are extracted locally (instant — zero AI calls), then real matching photos are fetched via a Google-first ladder (official Google Images API if a key is set → live Google browser → web-photo index). Every photo is verified locally (OCR clean-check · sharpness) and normalized to the exact 1920×1080 / 3840×2160 16:9 size. Assembly starts by itself when the last photo lands — zero Z.ai in this path."
          />
          <p className="text-xs text-muted-foreground">
            Prefer AI-generated images? Switch the Image Source above.
          </p>
        </CardContent>
      </Card>
    </motion.div>
  )
}

// ─── Google Flow Connect card — connect BEFORE starting the autopilot ─────────
//
// The owner's requested flow, made literal: at the very start the system asks
// the user to open the real Google Flow and connect; the moment the bridge
// reports "logged in", the user gets the explicit confirmation that images
// will be generated & downloaded from the real Flow — and only then presses
// "Start Full Autopilot". Shown only while no run is active. During a run the
// FlowBridgePanel (pause UI) takes over with the same live-view controls.

/** Google "G" mark for the "Sign in with Google" button (standard sign-in glyph). */
function GoogleG({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden="true" focusable="false">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  )
}

/**
 * Google's own alternative sign-in methods — surfaced in the UI whenever the
 * sign-in page is actually up, because "email sign-in is blocked" is the most
 * common login failure for a remote-controlled browser. All three methods are
 * provided by Google itself on the page shown in the live view; nothing is
 * bypassed.
 */
function GoogleSigninMethods() {
  return (
    <ModeDetails
      id="google-signin-methods"
      label="Sign-in help — email blocked?"
      text="Email + password: click the page to focus the field, then type your email in the box under the live view and press Enter; same for the password.\nPhone tap — no password: after your email, click “Try another way” on the page and approve the prompt on your phone.\nQR code — no email, no password: on the page choose the passkey option / “Try another way” → “Sign in with a QR code”, scan the QR shown in the live view with your phone camera, then tap Allow."
    />
  )
}

// ─── ConnectFlowStudio — the OPEN, SIMPLE cookie-transfer connect card ───────
//
// The one connect path that works from ANY network (this sandbox's
// datacenter IP gets "This browser or app may not be secure" from Google's
// direct sign-in): sign in to flow.google.com on your OWN browser, export
// the session with the Cookie-Editor extension, paste it here. Three plain
// steps, zero jargon. The app route POSTs instantly and runs the bridge
// import as a background job this card polls (2.5s, up to 90s).
const COOKIE_PASTE_HINT =
  'That does not look like a Cookie-Editor export — open the extension on your signed-in flow.google.com tab and press Export, then paste the whole thing.'

function ConnectFlowStudio() {
  const { toast } = useToast()
  const [paste, setPaste] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [statusLine, setStatusLine] = useState<string | null>(null)
  const [connectedEmail, setConnectedEmail] = useState<string | null>(null)

  const onConnect = useCallback(async () => {
    const raw = paste.trim()
    if (!raw || connecting) return

    // Parse the paste: a Cookie-Editor export starts with "[" (an array of
    // {name, value, domain, …}). Wrapped exports ({cookies: […]}) are also
    // accepted; anything else gets the plain-language hint.
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      toast({ variant: 'destructive', title: 'Paste looks wrong', description: COOKIE_PASTE_HINT })
      return
    }
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { cookies?: unknown }).cookies)
    ) {
      parsed = (parsed as { cookies: unknown[] }).cookies
    }

    setConnecting(true)
    setConnectedEmail(null)
    setStatusLine('Sending your session to the bridge…')
    try {
      const res = await fetch('/api/flow-bridge/cookies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: parsed })
      })
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        requestId?: string
        error?: string
      }
      if (!res.ok || !json.ok || !json.requestId) {
        throw new Error(json.error || 'The app rejected that paste — check it starts with "[ {".')
      }

      // Poll the background bridge job (2.5s, up to 90s).
      setStatusLine('Connecting — this can take up to a minute…')
      const deadline = Date.now() + 90_000
      for (;;) {
        await new Promise((r) => setTimeout(r, 2500))
        const poll = await fetch(
          `/api/flow-bridge/cookies?requestId=${encodeURIComponent(json.requestId!)}`,
          { cache: 'no-store' }
        )
        const pj = (await poll.json().catch(() => ({}))) as {
          status?: string
          error?: string | null
          email?: string | null
        }
        if (pj.status === 'done') {
          setConnectedEmail(pj.email || '')
          setStatusLine(null)
          setPaste('')
          toast({
            title: 'Google Flow connected',
            description: pj.email
              ? `Connected as ${pj.email} — AI images are back on.`
              : 'Connected — AI images are back on.'
          })
          return
        }
        if (pj.status === 'error') {
          throw new Error(pj.error || 'The bridge could not use that session.')
        }
        if (Date.now() > deadline) {
          throw new Error('Timed out connecting to Google Flow — try again in a minute.')
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connect failed.'
      setStatusLine(msg)
      toast({ variant: 'destructive', title: 'Connect failed', description: msg })
    } finally {
      setConnecting(false)
    }
  }, [paste, connecting, toast])

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.1 }}
    >
      <Card className="border-neon/25">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <WandSparkles className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
            Connect Google Flow — one-time, ~2 minutes
          </CardTitle>
          <CardDescription className="text-xs">
            The reliable way from any network — even when Google blocks sign-in here.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 pt-2">
          <ol className="grid gap-1.5 text-xs leading-relaxed text-muted-foreground sm:grid-cols-3">
            <li className="rounded-md border bg-background/60 px-2.5 py-2">
              <span className="font-semibold text-foreground">1.</span> Open{' '}
              <a
                href="https://flow.google.com"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-2 transition-colors hover:text-foreground"
              >
                flow.google.com
              </a>{' '}
              in your own browser and sign in.
            </li>
            <li className="rounded-md border bg-background/60 px-2.5 py-2">
              <span className="font-semibold text-foreground">2.</span> Click the{' '}
              <span className="font-semibold text-foreground">Cookie-Editor</span> extension icon →{' '}
              <span className="font-semibold text-foreground">Export</span> (it copies the session).
            </li>
            <li className="rounded-md border bg-background/60 px-2.5 py-2">
              <span className="font-semibold text-foreground">3.</span> Paste it below and press
              Connect.
            </li>
          </ol>

          <Textarea
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            placeholder="Paste the Cookie-Editor export here — starts with [ …"
            rows={4}
            spellCheck={false}
            disabled={connecting}
            className="min-h-[88px] font-mono text-[11px]"
            aria-label="Cookie-Editor export paste box"
          />

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              size="sm"
              className="h-11 min-w-[180px] bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
              onClick={() => void onConnect()}
              disabled={connecting || !paste.trim()}
              aria-label="Connect Google Flow with the pasted session"
            >
              {connecting ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <WandSparkles className="mr-1.5 h-4 w-4" aria-hidden="true" />
              )}
              {connecting ? 'Connecting…' : 'Connect Google Flow'}
            </Button>
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              Your session stays on this machine (bridge profile) — nothing is sent anywhere else.
            </p>
          </div>

          {statusLine && (
            <p
              role="status"
              className="rounded-md border border-neon/25 bg-neon/5 px-3 py-2 text-xs leading-relaxed text-neon"
            >
              {connecting ? (
                <Loader2 className="mr-1.5 inline h-3.5 w-3.5 animate-spin align-[-2px]" aria-hidden="true" />
              ) : null}
              {statusLine}
            </p>
          )}
          {connectedEmail !== null && (
            <p
              role="status"
              className="flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-500"
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {connectedEmail
                ? `Connected as ${connectedEmail} — AI images are back on.`
                : 'Connected — AI images are back on.'}
            </p>
          )}
        </CardContent>
      </Card>
    </motion.div>
  )
}

// ─── AgentSettingsCard — Google Flow Agent engine settings (Task 39) ──────
//
// The user-facing settings for the bridge's agent-batch engine (paste a
// whole block of prompts into the Flow Agent input, press Agent once,
// scroll-wait, capture, Back, next batch). The config itself lives on the
// bridge mini-service (:3031); this card reads and patches it through the
// app's /api/flow-bridge/agent-config proxy — the browser never talks to
// the bridge directly. Rendered in the flow variant's left column, under
// the connect card, only while no run is live.

/** Local form state — batchSize stays a string so typing feels natural;
 *  it is validated + coerced to a number on save. */
interface AgentFormState {
  enabled: boolean
  projectUrl: string
  freshProject: boolean
  batchSize: string
  model: string
  aspectRatio: string
  confirmMode: string
  downloadRoot: string
}

const AGENT_FORM_DEFAULTS: AgentFormState = {
  enabled: true,
  projectUrl: '',
  freshProject: true,
  batchSize: '20',
  model: 'Nano Banana 2 Lite',
  aspectRatio: '16:9',
  confirmMode: 'Never',
  downloadRoot: 'downloads'
}

const AGENT_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3']
const AGENT_CONFIRM_MODES = ['Never', 'Always ask']

/** Minimal client-side mirror of the bridge's agent config payload. */
interface AgentConfigClient {
  enabled?: boolean
  projectUrl?: string
  freshProject?: boolean
  batchSize?: number
  model?: string
  aspectRatio?: string
  confirmMode?: string
  downloadRoot?: string
}

/** Map the bridge's config onto the form. Unknown enum values fall back to
 *  the documented defaults so the Selects always show a real option. */
function agentFormFromConfig(c: AgentConfigClient): AgentFormState {
  return {
    enabled: c.enabled ?? true,
    projectUrl: typeof c.projectUrl === 'string' ? c.projectUrl : '',
    freshProject: c.freshProject ?? true,
    batchSize: String(c.batchSize ?? 20),
    model: typeof c.model === 'string' && c.model.trim() ? c.model : AGENT_FORM_DEFAULTS.model,
    aspectRatio: AGENT_ASPECT_RATIOS.includes(c.aspectRatio ?? '')
      ? (c.aspectRatio as string)
      : '16:9',
    confirmMode: AGENT_CONFIRM_MODES.includes(c.confirmMode ?? '')
      ? (c.confirmMode as string)
      : 'Never',
    downloadRoot:
      typeof c.downloadRoot === 'string' && c.downloadRoot.trim()
        ? c.downloadRoot
        : AGENT_FORM_DEFAULTS.downloadRoot
  }
}

export function AgentSettingsCard() {
  const { toast } = useToast()
  const [form, setForm] = useState<AgentFormState>(AGENT_FORM_DEFAULTS)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [bridgeDown, setBridgeDown] = useState(false)

  // Load the bridge's live config on mount (via the app proxy). The
  // skeleton stays up for at least 400ms so a fast local bridge never
  // produces a flash of defaults. Unreachable → honest offline line.
  useEffect(() => {
    let alive = true
    const startedAt = Date.now()
    void (async () => {
      let config: AgentFormState | null = null
      let down = false
      try {
        const res = await fetch('/api/flow-bridge/agent-config', { cache: 'no-store' })
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          config?: AgentConfigClient
        }
        if (res.ok && json.ok && json.config) {
          config = agentFormFromConfig(json.config)
        } else {
          down = true
        }
      } catch {
        down = true
      }
      const waitMs = Math.max(0, 400 - (Date.now() - startedAt))
      await new Promise((r) => setTimeout(r, waitMs))
      if (!alive) return
      if (config) {
        setForm(config)
        setBridgeDown(false)
      } else {
        setBridgeDown(true)
      }
      setLoading(false)
    })()
    return () => {
      alive = false
    }
  }, [])

  const batchNum = Number(form.batchSize)
  const batchSizeValid = Number.isInteger(batchNum) && batchNum >= 1 && batchNum <= 100

  const onSave = useCallback(async () => {
    if (loading || saving || !batchSizeValid) return
    setSaving(true)
    try {
      const res = await fetch('/api/flow-bridge/agent-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: form.enabled,
          projectUrl: form.projectUrl.trim(),
          freshProject: form.freshProject,
          batchSize: batchNum,
          model: form.model.trim(),
          aspectRatio: form.aspectRatio,
          confirmMode: form.confirmMode,
          downloadRoot: form.downloadRoot.trim()
        })
      })
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        config?: AgentConfigClient
        error?: string
      }
      if (!res.ok || !json.ok) {
        if (res.status === 502) setBridgeDown(true)
        throw new Error(
          json.error || `The server returned an unexpected response (status ${res.status}).`
        )
      }
      // Reflect the saved truth (the bridge normalizes/validates values).
      if (json.config) setForm(agentFormFromConfig(json.config))
      setBridgeDown(false)
      toast({ title: 'Agent settings saved' })
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Save failed',
        description:
          err instanceof Error ? err.message : 'Saving the agent settings failed.'
      })
    } finally {
      setSaving(false)
    }
  }, [loading, saving, batchSizeValid, batchNum, form, toast])

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.12 }}
    >
      <Card className="backdrop-blur-sm">
        <CardHeader className="pb-2">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <Settings2 className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
            Google Flow Agent
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                !loading && form.enabled
                  ? 'border-neon/30 bg-neon/10 text-neon'
                  : 'border-border bg-muted/60 text-muted-foreground'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  !loading && form.enabled ? 'bg-neon' : 'bg-muted-foreground/60'
                }`}
              />
              {loading ? 'loading…' : form.enabled ? 'engine on' : 'engine off'}
            </span>
          </CardTitle>
          <CardDescription className="text-xs">
            Batch automation settings for the server’s Flow agent engine.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 pt-2">
          {loading ? (
            <div className="space-y-3" role="status" aria-label="Loading agent settings">
              <Skeleton className="h-[74px] w-full" />
              <Skeleton className="h-[72px] w-full" />
              <div className="grid gap-3 sm:grid-cols-2">
                <Skeleton className="h-[72px] w-full" />
                <Skeleton className="h-[72px] w-full" />
              </div>
              <Skeleton className="h-11 w-44" />
            </div>
          ) : (
            <>
              {/* Engine toggle */}
              <div className="flex items-start justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-3">
                <div className="min-w-0">
                  <Label htmlFor="agent-engine-enabled" className="text-sm">
                    Agent engine
                  </Label>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    Batch automation: paste 20 prompts at once into the Flow Agent, press
                    Agent once, auto-collect all images.
                  </p>
                </div>
                <Switch
                  id="agent-engine-enabled"
                  checked={form.enabled}
                  onCheckedChange={(v) => setForm((prev) => ({ ...prev, enabled: v }))}
                  disabled={saving}
                  aria-label="Toggle the Google Flow Agent batch engine"
                />
              </div>

              {/* Fresh project per batch — the no-old-history rule */}
              <div className="flex items-start justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-3">
                <div className="min-w-0">
                  <Label htmlFor="agent-fresh-project" className="text-sm">
                    Fresh project per batch
                  </Label>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    Every batch opens a brand-new Flow project — no old history, no
                    repeated scenes, no stale captures. Falls back to the saved project
                    only if creation fails.
                  </p>
                </div>
                <Switch
                  id="agent-fresh-project"
                  checked={form.freshProject}
                  onCheckedChange={(v) => setForm((prev) => ({ ...prev, freshProject: v }))}
                  disabled={saving}
                  aria-label="Toggle fresh Flow project per batch (no old history)"
                />
              </div>

              <div className="grid gap-3.5 sm:grid-cols-2">
                {/* Flow project URL — full width (it is long) */}
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="agent-project-url" className="text-xs text-muted-foreground">
                    Flow project URL
                  </Label>
                  <Input
                    id="agent-project-url"
                    value={form.projectUrl}
                    onChange={(e) => setForm((prev) => ({ ...prev, projectUrl: e.target.value }))}
                    placeholder="https://flow.google.com/project/…"
                    disabled={saving}
                    className="h-11"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    The fallback Flow project (used only when fresh-project creation fails).
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="agent-batch-size" className="text-xs text-muted-foreground">
                    Batch size
                  </Label>
                  <Input
                    id="agent-batch-size"
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    value={form.batchSize}
                    onChange={(e) => setForm((prev) => ({ ...prev, batchSize: e.target.value }))}
                    disabled={saving}
                    className="h-11"
                    aria-invalid={!batchSizeValid}
                  />
                  <p
                    className={`text-[11px] leading-relaxed ${
                      batchSizeValid ? 'text-muted-foreground' : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {batchSizeValid
                      ? 'Prompts per batch (user’s manual workflow: 20).'
                      : 'Batch size must be a whole number between 1 and 100.'}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="agent-model" className="text-xs text-muted-foreground">
                    Model
                  </Label>
                  <Input
                    id="agent-model"
                    value={form.model}
                    onChange={(e) => setForm((prev) => ({ ...prev, model: e.target.value }))}
                    disabled={saving}
                    className="h-11"
                    autoComplete="off"
                  />
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    The Flow model the agent generates with.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="agent-aspect" className="text-xs text-muted-foreground">
                    Aspect ratio
                  </Label>
                  <Select
                    value={form.aspectRatio}
                    onValueChange={(v) => setForm((prev) => ({ ...prev, aspectRatio: v }))}
                    disabled={saving}
                  >
                    <SelectTrigger id="agent-aspect" className="h-11">
                      <SelectValue placeholder="16:9" />
                    </SelectTrigger>
                    <SelectContent>
                      {AGENT_ASPECT_RATIOS.map((r) => (
                        <SelectItem key={r} value={r}>{r}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="agent-confirm" className="text-xs text-muted-foreground">
                    Confirm before generating
                  </Label>
                  <Select
                    value={form.confirmMode}
                    onValueChange={(v) => setForm((prev) => ({ ...prev, confirmMode: v }))}
                    disabled={saving}
                  >
                    <SelectTrigger id="agent-confirm" className="h-11">
                      <SelectValue placeholder="Never" />
                    </SelectTrigger>
                    <SelectContent>
                      {AGENT_CONFIRM_MODES.map((m) => (
                        <SelectItem key={m} value={m}>{m}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Never = fully hands-off generation.
                  </p>
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="agent-download-root" className="text-xs text-muted-foreground">
                    Download folder
                  </Label>
                  <Input
                    id="agent-download-root"
                    value={form.downloadRoot}
                    onChange={(e) => setForm((prev) => ({ ...prev, downloadRoot: e.target.value }))}
                    disabled={saving}
                    className="h-11"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Batch folders are created as {'{folder}'}/flow-batch-1, -2, … on the server.
                  </p>
                </div>
              </div>

              {/* ONE save — sends the whole form; honest disabled while the
                  batch size is invalid. */}
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void onSave()}
                  disabled={loading || saving || !batchSizeValid}
                  className="h-11 min-w-[170px] bg-primary text-primary-foreground hover:bg-primary/90"
                  aria-label="Save the Google Flow Agent settings"
                >
                  {saving ? (
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <BadgeCheck className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  )}
                  {saving ? 'Saving…' : 'Save agent settings'}
                </Button>
                <p className="text-[10px] leading-relaxed text-muted-foreground">
                  These settings drive the server’s Flow automation — nothing is hardcoded.
                </p>
              </div>

              {bridgeDown && (
                <p
                  role="status"
                  className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-xs leading-relaxed text-amber-700 dark:text-amber-400"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Flow Bridge is offline right now — settings will save once it’s back.
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </motion.div>
  )
}

// ─── VeoSettingsCard — VEO API direct image generation (owner 2026-10) ──────
//
// "VEO ki integration images generation k liye — API key bad ma add karen
// gy." The key slot is EMPTY by design: until the owner pastes a Google AI
// Studio key, everything keeps generating through the connected Flow bridge.
// The moment a valid key lands (Save & Test proves it with one real
// generation), the engine switches to the VEO API — no browser, no login.

interface VeoFormState {
  keyInput: string
  model: string
  enabled: boolean
}

interface VeoStatusClient {
  hasKey: boolean
  keyMasked: string | null
  model: string
  enabled: boolean
  active: boolean
}

export function VeoSettingsCard() {
  const { toast } = useToast()
  const [form, setForm] = useState<VeoFormState>({ keyInput: '', model: 'gemini-2.5-flash-image', enabled: true })
  const [status, setStatus] = useState<VeoStatusClient | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; latencyMs?: number; bytes?: number; error?: string } | null>(null)

  // Load the live VEO status on mount (masked — the raw key never reaches
  // the browser). A short skeleton floor keeps fast local reads from
  // flashing the defaults.
  useEffect(() => {
    let alive = true
    const startedAt = Date.now()
    void (async () => {
      let st: VeoStatusClient | null = null
      try {
        const res = await fetch('/api/veo', { cache: 'no-store' })
        const json = (await res.json().catch(() => ({}))) as { ok?: boolean } & VeoStatusClient
        if (res.ok && json.ok) st = json
      } catch {
        st = null
      }
      const waitMs = Math.max(0, 400 - (Date.now() - startedAt))
      await new Promise((r) => setTimeout(r, waitMs))
      if (!alive) return
      if (st) {
        setStatus(st)
        setForm((prev) => ({ ...prev, model: st!.model, enabled: st!.enabled, keyInput: '' }))
      }
      setLoading(false)
    })()
    return () => {
      alive = false
    }
  }, [])

  const save = useCallback(
    async (test: boolean) => {
      if (loading) return
      setSaving(true)
      if (test) setTesting(true)
      try {
        const res = await fetch('/api/veo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            // Empty input = keep the existing key (never an accidental clear).
            ...(form.keyInput.trim() ? { apiKey: form.keyInput.trim() } : {}),
            model: form.model.trim(),
            enabled: form.enabled,
            ...(test ? { test: true } : {})
          })
        })
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          error?: string
          test?: { ok: boolean; latencyMs?: number; bytes?: number; error?: string }
        } & VeoStatusClient
        if (!res.ok || !json.ok) {
          throw new Error(json.error || `The server returned an unexpected response (status ${res.status}).`)
        }
        setStatus({ hasKey: json.hasKey, keyMasked: json.keyMasked, model: json.model, enabled: json.enabled, active: json.active })
        setForm((prev) => ({ ...prev, keyInput: '', model: json.model, enabled: json.enabled }))
        if (test) {
          setTestResult(json.test ?? null)
          if (json.test?.ok) {
            toast({ title: 'VEO API key works', description: `Test image generated in ${Math.round((json.test.latencyMs ?? 0) / 100) / 10}s.` })
          } else {
            toast({ title: 'VEO API test failed', description: (json.test?.error ?? '').slice(0, 160), variant: 'destructive' })
          }
        } else {
          setTestResult(null)
          toast({ title: 'VEO API settings saved' })
        }
      } catch (err) {
        toast({
          variant: 'destructive',
          title: 'Save failed',
          description: err instanceof Error ? err.message : 'Saving the VEO API settings failed.'
        })
      } finally {
        setSaving(false)
        setTesting(false)
      }
    },
    [form, loading, toast]
  )

  const removeKey = useCallback(async () => {
    try {
      const res = await fetch('/api/veo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: '' })
      })
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean } & VeoStatusClient
      if (!res.ok || !json.ok) throw new Error('Could not remove the key.')
      setStatus({ hasKey: json.hasKey, keyMasked: json.keyMasked, model: json.model, enabled: json.enabled, active: json.active })
      setTestResult(null)
      toast({ title: 'VEO API key removed', description: 'Generation falls back to the Flow bridge.' })
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Remove failed',
        description: err instanceof Error ? err.message : 'Removing the key failed.'
      })
    }
  }, [toast])

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, delay: 0.16 }}>
      <Card className="backdrop-blur-sm">
        <CardHeader className="pb-2">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <Zap className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
            VEO API — direct image generation
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                !loading && status?.active
                  ? 'border-neon/30 bg-neon/10 text-neon'
                  : 'border-border bg-muted/60 text-muted-foreground'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${!loading && status?.active ? 'bg-neon' : 'bg-amber-500/80'}`}
              />
              {loading ? 'loading…' : status?.active ? 'active' : 'key pending'}
            </span>
          </CardTitle>
          <CardDescription className="text-xs">
            Google AI (Gemini) image model — generates every image directly through the API. No
            browser, no login, no cookie reconnects.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 pt-2">
          {loading ? (
            <div className="space-y-3" role="status" aria-label="Loading VEO API settings">
              <Skeleton className="h-[74px] w-full" />
              <Skeleton className="h-[72px] w-full" />
              <Skeleton className="h-11 w-44" />
            </div>
          ) : (
            <>
              {/* The key slot — empty BY DESIGN until the owner adds the key */}
              <div className="space-y-2">
                <Label htmlFor="veo-api-key" className="text-sm">
                  API key
                </Label>
                <Input
                  id="veo-api-key"
                  type="password"
                  autoComplete="off"
                  value={form.keyInput}
                  onChange={(e) => setForm((prev) => ({ ...prev, keyInput: e.target.value }))}
                  placeholder={
                    status?.hasKey
                      ? `Saved: ${status.keyMasked} — paste a new key to replace it`
                      : 'AIza… — paste your Google AI Studio key here (aap baad mein add karen ge)'
                  }
                  disabled={saving || testing}
                  aria-label="VEO API key"
                  className="font-mono text-xs"
                />
                <p className="text-[10px] leading-relaxed text-muted-foreground">
                  {status?.hasKey
                    ? 'Get a fresh key from aistudio.google.com → Get API key (free tier works).'
                    : 'Pending — until a key is saved, images keep generating through the connected Flow bridge. Get one at aistudio.google.com → “Get API key” (free tier works).'}
                </p>
              </div>

              {/* Model + enabled */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="veo-model" className="text-sm">
                    Model
                  </Label>
                  <Input
                    id="veo-model"
                    value={form.model}
                    onChange={(e) => setForm((prev) => ({ ...prev, model: e.target.value }))}
                    disabled={saving || testing}
                    aria-label="VEO image model id"
                    className="font-mono text-xs"
                  />
                  <p className="text-[10px] leading-relaxed text-muted-foreground">
                    Default gemini-2.5-flash-image — the still-image model (Veo itself is video-only).
                  </p>
                </div>
                <div className="flex items-start justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-3">
                  <div className="min-w-0">
                    <Label htmlFor="veo-enabled" className="text-sm">
                      Use VEO first
                    </Label>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      On: the API generates. Off: always the Flow bridge.
                    </p>
                  </div>
                  <Switch
                    id="veo-enabled"
                    checked={form.enabled}
                    onCheckedChange={(v) => setForm((prev) => ({ ...prev, enabled: v }))}
                    disabled={saving || testing}
                    aria-label="Toggle VEO API generation"
                  />
                </div>
              </div>

              {/* Actions */}
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void save(false)}
                  disabled={saving || testing}
                  className="h-11 min-w-[130px] bg-primary text-primary-foreground hover:bg-primary/90"
                  aria-label="Save the VEO API settings"
                >
                  {saving && !testing ? (
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <BadgeCheck className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  )}
                  {saving && !testing ? 'Saving…' : 'Save'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void save(true)}
                  disabled={saving || testing || (!form.keyInput.trim() && !status?.hasKey)}
                  className="h-11 min-w-[150px]"
                  aria-label="Save and test the VEO API key with one real generation"
                >
                  {testing ? (
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Key className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  )}
                  {testing ? 'Testing (one image)…' : 'Save & test key'}
                </Button>
                {status?.hasKey && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void removeKey()}
                    disabled={saving || testing}
                    className="h-11"
                    aria-label="Remove the saved VEO API key"
                  >
                    Remove key
                  </Button>
                )}
              </div>

              {/* Test result — honest, with Google's own words on failure */}
              {testResult && (
                <div
                  role="status"
                  className={`rounded-md border px-3 py-2 text-xs leading-relaxed ${
                    testResult.ok
                      ? 'border-neon/30 bg-neon/[0.06] text-neon'
                      : 'border-destructive/30 bg-destructive/[0.06] text-destructive'
                  }`}
                >
                  {testResult.ok ? (
                    <>
                      Key works — test image generated in {Math.round((testResult.latencyMs ?? 0) / 100) / 10}s (
                      {Math.round((testResult.bytes ?? 0) / 1024)} KB). Every run now generates through the VEO API.
                    </>
                  ) : (
                    testResult.error
                  )}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </motion.div>
  )
}

export function FlowConnectCard() {
  const { toast } = useToast()
  const [bridge, setBridge] = useState<BridgeStatusClient | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [frameBad, setFrameBad] = useState(false)
  const [frameTs, setFrameTs] = useState(0)

  // Bridge health polling (3s)
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch('/api/flow-bridge/status')
        if (alive) setBridge((await res.json()) as BridgeStatusClient)
      } catch {
        /* offline — covered below */
      }
      // FIX 11: the handle is captured so unmount CLEARS the pending tick —
      // the old code left a 3s zombie loop per unmounted card.
      if (alive) timer = setTimeout(tick, 3000)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  const offline = !bridge || bridge.offline === true || bridge.ok !== true
  const mode: 'real' | 'simulation' = bridge?.mode ?? 'real'
  const simOn = !offline && mode === 'simulation'
  const connected = !offline && !simOn && bridge?.loginState === 'ready'
  // NOT 'ready' (needs-login OR unknown) — the connect card shows in both
  // states: right after a bridge restart the state is 'unknown' until the
  // page opens, and the cookie-transfer path must stay visible then too.
  const needsLogin = !offline && !simOn && bridge?.loginState !== 'ready'
  const browserRunning = !!bridge?.browserRunning && !offline

  // Live-view frame refresh (2.2s) while the browser is up and login isn't
  // confirmed yet — once connected the live view collapses away.
  useEffect(() => {
    if (!browserRunning || connected) return
    setFrameBad(false)
    const iv = setInterval(() => setFrameTs(Date.now()), 2200)
    return () => clearInterval(iv)
  }, [browserRunning, connected])

  const control = useCallback(
    async (action: string, payload: Record<string, unknown> = {}) => {
      setBusy(action)
      try {
        const res = await fetch('/api/flow-bridge/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, ...payload })
        })
        const json = (await res.json()) as { ok?: boolean; error?: string }
        if (!res.ok || !json.ok) throw new Error(json.error || 'The bridge refused the action.')
        return true
      } catch (err) {
        toast({
          variant: 'destructive',
          title: 'Bridge action failed',
          description: err instanceof Error ? err.message : 'Action failed.'
        })
        return false
      } finally {
        setBusy(null)
      }
    },
    [toast]
  )

  const onFrameClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - rect.left) / rect.width
    const y = (e.clientY - rect.top) / rect.height
    void control('click', { x, y })
  }

  const sendTyped = () => {
    const text = typed.trim()
    if (!text) return
    void control('type', { text })
    setTyped('')
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.05 }}
    >
      <Card className="backdrop-blur-sm">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Bot className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden="true" />
            Google Flow Connect
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                connected
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                  : simOn
                    ? 'border-neon/30 bg-neon/10 text-neon'
                    : 'border-border bg-muted/60 text-muted-foreground'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  connected ? 'bg-emerald-500' : simOn ? 'bg-neon' : offline ? 'bg-muted-foreground/60' : 'animate-pulse bg-neon'
                }`}
              />
              {connected ? 'connected' : simOn ? 'test mode' : offline ? 'offline' : needsLogin ? 'sign-in needed' : 'checking…'}
            </span>
          </CardTitle>
          <CardDescription className="text-xs">
            One-time sign-in — every future run is automatic.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 pt-2">
          {connected ? (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs font-medium text-emerald-500"
            >
              <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
              Flow connected — images generate automatically on Start.
            </div>
          ) : simOn ? (
            <div className="flex items-center gap-2 rounded-lg border border-neon/30 bg-neon/10 px-3 py-2.5 text-xs leading-relaxed text-neon">
              <FlaskConical className="h-4 w-4 shrink-0" aria-hidden="true" />
              <p>
                <span className="font-semibold">Test mode is on.</span> Runs use placeholder
                frames — turn it off before a real video.
              </p>
            </div>
          ) : offline ? (
            <div className="rounded-lg border bg-background/60 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
              <p>
                <span className="font-semibold text-foreground">Bridge offline.</span> Runs fall
                back to the manual handoff — everything else stays automatic.
              </p>
              <ModeDetails
                id="flow-offline-details"
                label="How to start it"
                text="Run `bun run dev` inside `mini-services/flow-bridge` on this machine. The panel turns into the live second tab once it is up."
              />
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Sign in once — email, phone tap, or QR code.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-9 bg-white text-zinc-900 hover:bg-zinc-200"
                  onClick={() => void control('google-signin')}
                  disabled={busy === 'google-signin'}
                >
                  {busy === 'google-signin' ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <GoogleG className="mr-1.5 h-4 w-4" />
                  )}
                  Sign in with Google
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9"
                  onClick={() => void control('open-app')}
                  disabled={busy === 'open-app'}
                >
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  Flow app
                </Button>
              </div>
              {needsLogin && <GoogleSigninMethods />}
              {/* The open, simple connect path — cookie paste. Works even
                  when Google blocks direct sign-in from this network. */}
              {needsLogin && <ConnectFlowStudio />}
              <ModeDetails
                id="bridge-block-details"
                label="If Google blocks the page"
                text="The bridge browser resets itself and reopens the sign-in page automatically — just type your email again. Or press “reset & retry”. A temporary rate-limit (rare) lifts by itself in ~15–60 minutes."
              />
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onClick={() => void control('reset-login')}
                  disabled={busy === 'reset-login'}
                  title="Reset the browser profile and reopen Google's sign-in page"
                >
                  <RotateCcw className={`h-3 w-3 ${busy === 'reset-login' ? 'animate-spin' : ''}`} aria-hidden="true" />
                  reset &amp; retry
                </button>
              </div>
            </>
          )}

          {/* Live view for the sign-in (collapses away once connected) */}
          {browserRunning && !connected && !simOn && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <span className="flex items-center gap-1">
                  <Monitor className="h-3 w-3" aria-hidden="true" />
                  live view — click to control
                </span>
                <button
                  type="button"
                  className="flex items-center gap-1 normal-case text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => void control('close-browser')}
                  title="Stop the background browser to free memory — the login persists"
                  aria-label="Stop the background browser to free memory"
                >
                  <Power className={`h-3 w-3 ${busy === 'close-browser' ? 'animate-pulse' : ''}`} aria-hidden="true" />
                  stop
                </button>
              </div>
              <div className="relative overflow-hidden rounded-md border bg-background">
                <img
                  src={`/api/flow-bridge/frame?v=${frameTs}`}
                  alt="Live view of the bridge browser (Google sign-in page or the real Google Flow)"
                  className="aspect-[16/10] w-full cursor-crosshair select-none object-cover"
                  onClick={onFrameClick}
                  onError={() => setFrameBad(true)}
                  draggable={false}
                />
                {frameBad && (
                  <div className="absolute inset-0 flex items-center justify-center bg-background/80 text-xs text-muted-foreground">
                    live view unavailable — retrying…
                  </div>
                )}
              </div>
              <div className="flex gap-1.5">
                <Input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      sendTyped()
                    }
                  }}
                  placeholder="Type here, press Enter…"
                  className="h-9"
                  aria-label="Text to type into the live page (Google sign-in or Flow)"
                  maxLength={500}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 w-9 px-0"
                  onClick={sendTyped}
                  disabled={!typed.trim() || busy === 'type'}
                  aria-label="Send the typed text to the live page"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 w-9 px-0"
                  onClick={() => void control('key', { key: 'Enter' })}
                  title="Press Enter on the live page"
                  aria-label="Press Enter on the live page"
                >
                  <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </motion.div>
  )
}

// ─── Image batch panel (uploaded thumbnails grid) ─────────────────────────────

function ImageBatchPanel({
  jobId,
  slots,
  total,
  completed,
  source
}: {
  jobId: string
  slots: ImageSlotLive[]
  total: number
  completed: number
  source?: 'flow' | 'search'
}) {
  const showThumbs = slots.length > 0
  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {source === 'search'
            ? `${completed}/${total} real photos fetched`
            : `${completed}/${total} images generated`}
        </span>
      </div>
      {showThumbs && (
        <div
          className="scrollbar-thin grid max-h-96 grid-cols-3 gap-1.5 overflow-y-auto rounded-md border bg-background/60 p-1.5 sm:grid-cols-4 md:grid-cols-6"
          role="img"
          aria-label={`Image grid — ${completed} of ${total} complete`}
        >
          {slots.map((slot) => (
            <FlowThumbCell key={slot.index} slot={slot} jobId={jobId} />
          ))}
        </div>
      )}
    </div>
  )
}

function FlowThumbCell({ slot, jobId }: { slot: ImageSlotLive; jobId: string }) {
  // Defensive (broken-icon fix): if a 'done' slot's file is somehow unreadable
  // (stale cache, expired tmp dir), render a calm placeholder cell instead of
  // the browser's broken-image glyph.
  const [imgBad, setImgBad] = useState(false)
  if (slot.status === 'done') {
    return (
      <div className="group relative aspect-video overflow-hidden rounded-md border bg-card">
        {imgBad ? (
          <div className="flex h-full w-full items-center justify-center" title="Image file not readable">
            <ImageIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          </div>
        ) : (
          <img
            src={`/api/image?jobId=${encodeURIComponent(jobId)}&index=${slot.index}`}
            alt={`Frame ${slot.index + 1}`}
            loading="lazy"
            onError={() => setImgBad(true)}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
        )}
        <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/60 px-1 py-0.5 font-mono text-[10px] text-white backdrop-blur-sm">
          #{slot.index + 1}
        </span>
      </div>
    )
  }
  if (slot.status === 'error') {
    return (
      <div
        className="relative flex aspect-video items-center justify-center overflow-hidden rounded-md border border-destructive/30 bg-destructive/5"
        title={slot.error ?? 'This image could not be processed'}
      >
        <AlertCircle className="h-4 w-4 text-destructive/70" aria-hidden="true" />
      </div>
    )
  }
  // Pending Flow slot — a calm empty cell (the image comes from the user's
  // Google Flow session, not from a server-side generator).
  return (
    <div
      className="relative flex aspect-video items-center justify-center overflow-hidden rounded-md border border-dashed bg-muted/30"
      title="Waiting for its image"
    >
      <span className="font-mono text-[10px] text-muted-foreground">#{slot.index + 1}</span>
    </div>
  )
}

// ─── Flow Bridge — automatic generation panel (the "second tab") ─────────────
//
// One tab is THIS app. The other tab is the REAL Google Flow, kept open inside
// the bridge's logged-in Chromium (mini-services/flow-bridge, :3031). Google
// Flow has no public API and a web page cannot control another site's tab —
// the bridge process is the compliant missing link. This panel is the remote
// control for that second tab:
//   • live view  — a live screenshot of the real Flow page; click it to click
//                  Flow, type below to type into Flow (used for the Google
//                  sign-in, once — the profile persists after that)
//   • engine     — sends every pending prompt to the bridge, saves each
//                  finished image into its slot below, then auto-resumes
//                  video assembly. Zero clicks.
//   • simulation — a clearly-labelled TEST mode with placeholder frames, so
//                  the whole pipeline can be verified without Google.

interface BridgeStatusClient {
  ok: boolean
  offline?: boolean
  mode?: 'real' | 'simulation'
  browserRunning?: boolean
  chromiumFound?: boolean
  pageUrl?: string | null
  loginState?: 'unknown' | 'needs-login' | 'ready'
  /** The signed-in Google account (null until a cookie-transfer or an
   *  in-browser sign-in verifies one). Surfaced on the Connections page
   *  so the user can SEE which account the engine drives. */
  sessionEmail?: string | null
  queue?: { pending: number; activeId: string | null; done: number; failed: number }
  lastError?: string | null
}

interface AutoRunClient {
  autopilotId: string
  status: 'none' | 'starting' | 'running' | 'completed' | 'partial' | 'error' | 'stopped'
  mode?: string
  /** Present when this engine run is the hands-off FALLBACK (real photos
   *  filling a Flow run's slots after the AI session became unavailable). */
  fallback?: boolean
  total?: number
  doneCount?: number
  failedCount?: number
  currentSlot?: number | null
  currentPrompt?: string | null
  /** Search engine: the keyword being searched right now. */
  currentKeyword?: string | null
  lastError?: string | null
  logs?: { t: number; msg: string }[]
  finishing?: boolean
}

function FlowBridgePanel({ snap }: { snap: AutopilotSnapshot }) {
  const { toast } = useToast()
  const [bridge, setBridge] = useState<BridgeStatusClient | null>(null)
  const [auto, setAuto] = useState<AutoRunClient | null>(null)
  const [frameBad, setFrameBad] = useState(false)
  const [frameTs, setFrameTs] = useState(0)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [autoStart, setAutoStart] = useState(true)
  const [showLogs, setShowLogs] = useState(false)
  const autoStartedRef = useRef(false)

  // Bridge health polling (2.5s)
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch('/api/flow-bridge/status')
        if (alive) setBridge((await res.json()) as BridgeStatusClient)
      } catch {
        /* offline — the stale state below covers it */
      }
      if (alive) timer = setTimeout(tick, 2500)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  // Auto-run state polling (2s)
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch(`/api/flow-bridge/auto?autopilotId=${encodeURIComponent(snap.id)}`)
        if (alive) setAuto((await res.json()) as AutoRunClient)
      } catch {
        /* ignore */
      }
      if (alive) timer = setTimeout(tick, 2000)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [snap.id])

  const browserRunning = !!bridge?.browserRunning && bridge?.offline !== true && bridge?.ok === true

  // Live-view frame refresh (2.2s) while the browser is up
  useEffect(() => {
    if (!browserRunning) return
    setFrameBad(false)
    const iv = setInterval(() => setFrameTs(Date.now()), 2200)
    return () => clearInterval(iv)
  }, [browserRunning])

  const offline = !bridge || bridge.offline === true || bridge.ok !== true
  const mode: 'real' | 'simulation' = bridge?.mode ?? 'real'
  const simOn = mode === 'simulation'
  const needsLogin = !offline && mode === 'real' && bridge?.loginState !== 'ready'
  // AUTO-START only ever fires for the REAL bridge, logged in. Simulation
  // (placeholder frames — "raw images, not from Flow") must NEVER start by
  // itself: it is a deliberate, clearly-labelled testing action.
  const readyForAuto = !offline && mode === 'real' && bridge?.loginState === 'ready'
  // The manual engine button stays available in simulation (explicit test).
  const canStartEngine = !offline && (simOn || (mode === 'real' && bridge?.loginState === 'ready'))

  const autoStatus = auto?.status ?? 'none'
  const engineOn = autoStatus === 'running' || autoStatus === 'starting'
  const totalSlots = auto?.total ?? snap.live.images.total
  const doneCount = auto?.doneCount ?? snap.live.images.completed
  const engineProgress = totalSlots > 0 ? Math.round((doneCount / totalSlots) * 100) : 0

  const control = useCallback(
    async (action: string, payload: Record<string, unknown> = {}) => {
      setBusy(action)
      try {
        const res = await fetch('/api/flow-bridge/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, ...payload })
        })
        const json = (await res.json()) as { ok?: boolean; error?: string }
        if (!res.ok || !json.ok) throw new Error(json.error || 'The bridge refused the action.')
        return true
      } catch (err) {
        toast({
          variant: 'destructive',
          title: 'Bridge action failed',
          description: err instanceof Error ? err.message : 'Action failed.'
        })
        return false
      } finally {
        setBusy(null)
      }
    },
    [toast]
  )

  const startAuto = useCallback(
    async (silent: boolean) => {
      if (busy || engineOn) return
      setBusy('auto')
      try {
        const res = await fetch('/api/flow-bridge/auto', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autopilotId: snap.id })
        })
        const json = (await res.json()) as { ok?: boolean; error?: string }
        if (!res.ok || !json.ok) throw new Error(json.error || 'Could not start the engine.')
        if (!silent) {
          toast({
            title: 'Flow Bridge is generating',
            description: 'Slots fill below by themselves — video assembly resumes when done.'
          })
        }
      } catch (err) {
        if (!silent) {
          toast({
            variant: 'destructive',
            title: 'Auto-generation failed',
            description: err instanceof Error ? err.message : 'Engine error.'
          })
        }
      } finally {
        setBusy(null)
      }
    },
    [busy, engineOn, snap.id, toast]
  )

  const stopAuto = useCallback(async () => {
    if (busy) return
    setBusy('stop')
    try {
      const res = await fetch('/api/flow-bridge/auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autopilotId: snap.id, action: 'stop' })
      })
      const json = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !json.ok) throw new Error(json.error || 'Could not stop the engine.')
      toast({
        title: 'Engine stopping',
        description: 'It finishes the image in flight, then halts. Manual handoff stays available.'
      })
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Stop failed',
        description: err instanceof Error ? err.message : 'Could not stop the engine.'
      })
    } finally {
      setBusy(null)
    }
  }, [busy, snap.id, toast])

  // FULL AUTOPILOT — as soon as the REAL bridge is logged in, the engine
  // starts itself (one-time guard; opt out above). Simulation is deliberately
  // excluded — test generation only starts from an explicit click. Note the
  // orchestrator ALSO tries to start the engine server-side the moment a run
  // pauses, so this is a browser-side safety net, not the only trigger.
  // STRICT-MODE RESUME: an ERROR/STOPPED/PARTIAL engine shell (dead session,
  // unfinished slots) also auto-restarts once the bridge is logged in again —
  // the run resumes from its pending slots without a click. 'completed' shells
  // are done (nothing pending) and are excluded.
  useEffect(() => {
    if (!autoStart || autoStartedRef.current) return
    if (
      autoStatus !== 'none' &&
      autoStatus !== 'error' &&
      autoStatus !== 'stopped' &&
      autoStatus !== 'partial'
    ) {
      return
    }
    if (auto?.fallback) return // a live photo-fallback run owns the run — leave it
    if (readyForAuto) {
      autoStartedRef.current = true
      void startAuto(true)
    }
  }, [autoStart, autoStatus, auto?.fallback, readyForAuto, startAuto])

  const onFrameClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - rect.left) / rect.width
    const y = (e.clientY - rect.top) / rect.height
    void control('click', { x, y })
  }

  const sendTyped = () => {
    const text = typed.trim()
    if (!text) return
    void control('type', { text })
    setTyped('')
  }

  const statusColor = offline
    ? 'bg-muted-foreground/60'
    : simOn
      ? 'bg-neon'
      : needsLogin
        ? 'bg-neon'
        : 'bg-emerald-500'
  const statusText = offline
    ? 'offline'
    : simOn
      ? 'test mode'
      : needsLogin
        ? 'needs Google login'
        : 'connected · logged in'

  return (
    <section
      className="rounded-lg border bg-card p-3"
      aria-label="Flow Bridge — automatic generation from the real Google Flow"
    >
      {/* ── header ── */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <Bot className="h-4 w-4" aria-hidden="true" />
          Flow Bridge — automatic generation
          <span className="flex items-center gap-1.5 rounded-full border bg-background px-2 py-0.5 text-[10px] font-normal text-muted-foreground">
            <span className={`h-1.5 w-1.5 rounded-full ${statusColor}`} aria-hidden="true" />
            {statusText}
          </span>
          {simOn && (
            <span className="rounded-full border border-neon/40 bg-neon/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-neon">
              placeholders — not real Flow
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <label
            className="flex cursor-pointer items-center gap-1.5"
            title="Start the engine automatically as soon as the REAL bridge is connected and logged in (never in simulation)"
          >
            <Switch checked={autoStart} onCheckedChange={setAutoStart} aria-label="Auto-start when the bridge is ready" />
            auto-start
          </label>
          {/* The simulation switch was demoted from this header into the
              “Testing” collapsible below after a user mistook placeholder
              frames for real Flow output — it must be a deliberate action. */}
        </div>
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* ── left: engine ── */}
        <div className="min-w-0 space-y-2.5">
          {offline ? (
            <div className="flex items-start gap-2 rounded-md border bg-background/60 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
              <Power className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <p>
                <span className="font-semibold text-foreground">Bridge offline.</span> Start it
                on this machine with{' '}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-neon">
                  bun run dev
                </code>{' '}
                inside{' '}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-neon">
                  mini-services/flow-bridge
                </code>{' '}
                — the manual handoff below works meanwhile.
              </p>
            </div>
          ) : needsLogin ? (
            <div className="space-y-2">
              <div className="flex items-start gap-2 rounded-md border border-neon/25 bg-neon/5 px-3 py-2.5 text-xs leading-relaxed text-neon">
                <LogIn className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <p>
                  <span className="font-semibold">One-time Google login.</span> Press{' '}
                  <span className="font-semibold">Sign in with Google</span> next to the live
                  view — email, phone tap, or QR code. The login persists in the bridge&rsquo;s
                  profile.
                </p>
              </div>
              <GoogleSigninMethods />
              {/* The open, simple connect path — cookie paste. During a paused
                  run the run STAYS PAUSED in strict mode (no photo
                  substitution); connecting here brings the AI session back
                  and the CURRENT run resumes automatically. */}
              <ConnectFlowStudio />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-[11px]"
                onClick={() => void control('reset-login')}
                disabled={busy === 'reset-login'}
                title="Reset the browser profile and reopen Google's sign-in page"
              >
                <RotateCcw className={`mr-1 h-3 w-3 ${busy === 'reset-login' ? 'animate-spin' : ''}`} aria-hidden="true" />
                reset &amp; retry
              </Button>
            </div>
          ) : null}

          {/* engine controls */}
          <div className="flex flex-wrap items-center gap-2">
            {engineOn ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 border-destructive/40 bg-transparent text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => void stopAuto()}
                disabled={busy === 'stop' || auto?.finishing}
              >
                <Square className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Stop engine
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                className={
                  simOn
                    ? 'h-8 border border-neon/40 bg-neon/10 text-neon hover:bg-neon/20'
                    : 'h-8 bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
                }
                onClick={() => void startAuto(false)}
                disabled={!canStartEngine || busy === 'auto' || autoStatus === 'completed'}
                title={
                  canStartEngine
                    ? simOn
                      ? 'Test the pipeline with clearly-labelled placeholder frames (not real Flow)'
                      : 'Send every pending prompt to the real Google Flow via the bridge'
                    : 'The bridge must be running (and logged in for real mode) first'
                }
              >
                {busy === 'auto' ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Bot className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                )}
                {autoStatus === 'completed'
                  ? 'Generated'
                  : simOn
                    ? 'Start TEST generation'
                    : 'Start auto-generation'}
              </Button>
            )}
            {auto?.finishing && (
              <span className="flex items-center gap-1.5 text-xs text-emerald-500">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                resuming assembly…
              </span>
            )}
            {engineOn && auto?.currentSlot != null && (
              <span className="text-xs text-muted-foreground">
                generating <span className="font-mono text-emerald-500">#{auto.currentSlot + 1}</span>/{totalSlots} ·{' '}
                {simOn ? 'placeholder' : auto?.fallback ? 'real Google photos' : 'real Flow'}
              </span>
            )}
          </div>

          {/* progress */}
          {(engineOn || autoStatus === 'completed' || autoStatus === 'partial') && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {doneCount}/{totalSlots} images generated
                  {auto?.fallback && (
                    <span
                      className="rounded-full border border-neon/30 bg-neon/10 px-1.5 py-0.5 text-[10px] text-neon"
                      title="The Google studio session was unavailable — this run finishes with real Google photos"
                    >
                      finishing with real photos
                    </span>
                  )}
                  {auto?.failedCount ? ` · ${auto.failedCount} failed` : ''}
                </span>
                <span className="tabular-nums">{engineProgress}%</span>
              </div>
              <Progress
                value={engineProgress}
                className="h-1.5 [&>div]:bg-emerald-500"
                aria-label="Flow Bridge generation progress"
              />
              {engineOn && auto?.currentPrompt && (
                <p className="line-clamp-1 font-mono text-[10px] text-muted-foreground" title={auto.currentPrompt}>
                  {auto.currentPrompt}
                </p>
              )}
            </div>
          )}

          {/* terminal states */}
          {autoStatus === 'completed' && (
            <p className="flex items-center gap-1.5 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-500">
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              All {doneCount} generated — assembly resumed.
            </p>
          )}
          {autoStatus === 'partial' && (
            <p className="rounded-md border border-neon/25 bg-neon/5 px-3 py-2 text-xs text-neon">
              {doneCount}/{totalSlots} generated ({auto?.failedCount ?? 0} failed). Assemble below,
              or generate the rest.
            </p>
          )}
          {(autoStatus === 'error' || (autoStatus === 'stopped' && auto?.lastError)) && auto?.lastError && (
            <p className="flex items-start gap-1.5 rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {auto.lastError}
            </p>
          )}

          {/* logs */}
          {auto?.logs && auto.logs.length > 0 && (
            <div>
              <button
                type="button"
                className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground"
                onClick={() => setShowLogs((v) => !v)}
                aria-expanded={showLogs}
              >
                <ChevronDown className={`h-3 w-3 transition-transform ${showLogs ? 'rotate-180' : ''}`} aria-hidden="true" />
                engine log ({auto.logs.length})
              </button>
              {showLogs && (
                <div className="scrollbar-thin mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded-md border bg-background/60 p-2 font-mono text-[10px] leading-relaxed text-muted-foreground">
                  {auto.logs.map((l, i) => (
                    <p key={i}>
                      <span className="text-muted-foreground/60">
                        {new Date(l.t).toLocaleTimeString([], { hour12: false })}
                      </span>{' '}
                      {l.msg}
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}

          <ModeDetails
            id="flow-bridge-credits"
            label="How credits work"
            text="Google Flow has no public API — the bridge drives its real web UI inside a logged-in Chromium, spending your own Flow credits at Flow’s natural pace. Nothing is bypassed."
          />

          {/* ── Testing (deliberate, clearly separated) ── */}
          <Collapsible className="rounded-md border bg-background/60">
            <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground">
              <FlaskConical className="h-3 w-3" aria-hidden="true" />
              testing tools
              <ChevronDown className="ml-auto h-3 w-3 transition-transform [[data-state=open]>&]:rotate-180" aria-hidden="true" />
            </CollapsibleTrigger>
            <CollapsibleContent className="px-3 pb-3">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={simOn}
                  disabled={offline || busy === 'mode'}
                  onCheckedChange={(v) => void control('mode', { mode: v ? 'simulation' : 'real' })}
                  aria-label="Simulation mode (placeholder images, not real Flow)"
                />
                simulation mode
              </label>
              <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">
                Placeholder frames instead of real generation — for pipeline testing without
                Google. Never auto-starts. Turn it OFF before real runs.
              </p>
            </CollapsibleContent>
          </Collapsible>
        </div>

        {/* ── right: live view of the REAL Google Flow tab ── */}
        <div className="min-w-0 space-y-2">
          <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            <span className="flex items-center gap-1">
              <Monitor className="h-3 w-3" aria-hidden="true" />
              live Flow tab
            </span>
            {browserRunning && (
              <span className="flex items-center gap-2">
                <button
                  type="button"
                  className="flex items-center gap-1 normal-case text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => void control('reload')}
                  title="Reload the Flow page"
                >
                  <RefreshCw className={`h-3 w-3 ${busy === 'reload' ? 'animate-spin' : ''}`} aria-hidden="true" />
                  reload
                </button>
                <button
                  type="button"
                  className="flex items-center gap-1 normal-case text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => void control('close-browser')}
                  title="Stop the background browser — the login persists"
                  aria-label="Stop the background browser to free memory"
                >
                  <Power className={`h-3 w-3 ${busy === 'close-browser' ? 'animate-pulse' : ''}`} aria-hidden="true" />
                  stop
                </button>
              </span>
            )}
          </div>
          <div className="relative overflow-hidden rounded-md border bg-background">
            {browserRunning ? (
              <>
                <img
                  src={`/api/flow-bridge/frame?v=${frameTs}`}
                  alt="Live view of the bridge browser (Google sign-in page or the real Google Flow)"
                  className="aspect-[16/10] w-full cursor-crosshair select-none object-cover"
                  onClick={onFrameClick}
                  onError={() => setFrameBad(true)}
                  draggable={false}
                />
                {frameBad && (
                  <div className="absolute inset-0 flex items-center justify-center bg-background/80 text-xs text-muted-foreground">
                    live view unavailable — retrying…
                  </div>
                )}
                <span className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1 rounded-full bg-background/80 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-emerald-500">
                  <span className="h-1 w-1 animate-pulse rounded-full bg-emerald-500" aria-hidden="true" />
                  live · click to control
                </span>
              </>
            ) : (
              <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-1 px-4 text-center">
                <Monitor className="h-5 w-5 text-muted-foreground/60" aria-hidden="true" />
                <p className="text-xs text-muted-foreground">Live tab appears here.</p>
                <p className="text-[10px] text-muted-foreground/70">Stopped — press “Open Google Flow” to relaunch.</p>
              </div>
            )}
          </div>

          {/* login + typing controls */}
          {browserRunning && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  className="h-8 bg-white px-2 text-[11px] text-zinc-900 hover:bg-zinc-200"
                  onClick={() => void control('google-signin')}
                  disabled={busy === 'google-signin'}
                >
                  {busy === 'google-signin' ? (
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <GoogleG className="mr-1 h-3.5 w-3.5" />
                  )}
                  Sign in with Google
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2 text-[11px]"
                  onClick={() => void control('login')}
                  disabled={busy === 'login'}
                >
                  <LogIn className="mr-1 h-3 w-3" aria-hidden="true" />
                  Open Google Flow
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2 text-[11px]"
                  onClick={() => void control('open-app')}
                  disabled={busy === 'open-app'}
                >
                  <ExternalLink className="mr-1 h-3 w-3" aria-hidden="true" />
                  Flow app
                </Button>
              </div>
              <div className="flex gap-1.5">
                <Input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      sendTyped()
                    }
                  }}
                  placeholder="Type here, press Enter…"
                  className="h-8 text-xs"
                  aria-label="Text to type into the live page (Google sign-in or Flow)"
                  maxLength={500}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 w-8 px-0"
                  onClick={sendTyped}
                  disabled={!typed.trim() || busy === 'type'}
                  aria-label="Send the typed text to the live page"
                >
                  <Send className="h-3 w-3" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 w-8 px-0"
                  onClick={() => void control('key', { key: 'Enter' })}
                  title="Press Enter on the live page"
                  aria-label="Press Enter on the live page"
                >
                  <Keyboard className="h-3 w-3" aria-hidden="true" />
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

/** The Google Images fetch-engine panel ('search' image source) — the
 *  fast, no-login path. Mirrors the FlowBridgePanel's engine UI but needs
 *  no browser, no bridge, no Google login: the server-side engine searches
 *  the web per keyword, downloads real photos, normalizes each to the exact
 *  target size (1920×1080 / 3840×2160, 16:9) and auto-resumes video assembly
 *  when the last slot lands. The orchestrator auto-starts it server-side; the
 *  Start button here is a safety net (e.g. after a service hiccup). */
function GoogleImagesPanel({ snap }: { snap: AutopilotSnapshot }) {
  const { toast } = useToast()
  const [auto, setAuto] = useState<AutoRunClient | null>(null)
  const [busy, setBusy] = useState(false)
  const [showLogs, setShowLogs] = useState(false)

  // Engine state polling (2s) while this panel is mounted.
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const res = await fetch(
          `/api/autopilot/search-auto?autopilotId=${encodeURIComponent(snap.id)}`
        )
        if (alive) setAuto((await res.json()) as AutoRunClient)
      } catch {
        /* ignore — the panel state below covers it */
      }
      if (alive) timer = setTimeout(tick, 2000)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [snap.id])

  const autoStatus = auto?.status ?? 'none'
  const engineOn = autoStatus === 'running' || autoStatus === 'starting'
  const totalSlots = auto?.total ?? snap.live.images.total
  const doneCount = auto?.doneCount ?? snap.live.images.completed
  const engineProgress = totalSlots > 0 ? Math.round((doneCount / totalSlots) * 100) : 0
  const size = snap.settings.resolution === '4k' ? '3840×2160 4K' : '1920×1080 Full HD'

  const startEngine = useCallback(async () => {
    if (busy || engineOn) return
    setBusy(true)
    try {
      const res = await fetch('/api/autopilot/search-auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autopilotId: snap.id })
      })
      const json = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !json.ok) throw new Error(json.error || 'Could not start the fetch engine.')
      toast({
        title: 'Google Images engine running',
        description: 'Real photos fill the slots by themselves.'
      })
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Engine failed',
        description: err instanceof Error ? err.message : 'Engine error.'
      })
    } finally {
      setBusy(false)
    }
  }, [busy, engineOn, snap.id, toast])

  const stopEngine = useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await fetch('/api/autopilot/search-auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autopilotId: snap.id, action: 'stop' })
      })
      const json = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !json.ok) throw new Error(json.error || 'Could not stop the engine.')
      toast({
        title: 'Engine stopping',
        description: 'Searches in flight finish first. Manual upload stays available.'
      })
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Stop failed',
        description: err instanceof Error ? err.message : 'Could not stop the engine.'
      })
    } finally {
      setBusy(false)
    }
  }, [busy, snap.id, toast])

  return (
    <section
      className="rounded-lg border bg-card p-3"
      aria-label="Google Images — automatic real-photo fetch"
    >
      {/* ── header ── */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <Zap className="h-4 w-4" aria-hidden="true" />
          Google Images — real photos, no sign-in
          <span className="flex items-center gap-1.5 rounded-full border bg-background px-2 py-0.5 text-[10px] font-normal text-muted-foreground">
            <span
              className={`h-1.5 w-1.5 rounded-full ${engineOn ? 'animate-pulse bg-emerald-500' : autoStatus === 'completed' ? 'bg-emerald-500' : 'bg-muted-foreground/60'}`}
              aria-hidden="true"
            />
            {engineOn ? 'fetching' : autoStatus === 'completed' ? 'all fetched' : 'idle'}
          </span>
        </div>
        <span className="text-[10px] font-medium tabular-nums text-muted-foreground">
          exact {size} · 16:9 · verified locally
        </span>
      </div>

      {/* engine controls */}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {engineOn ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 border-destructive/40 bg-transparent text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => void stopEngine()}
            disabled={busy || auto?.finishing}
          >
            <Square className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Stop engine
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            className="h-8 bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
            onClick={() => void startEngine()}
            disabled={busy || autoStatus === 'completed'}
            title="Search every pending keyword through the Google-first ladder, download the best real photo, verify it locally and resume assembly automatically — no Z.ai, no AI quota."
          >
            {busy ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Zap className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {autoStatus === 'completed' ? 'Fetched' : 'Fetch real photos'}
          </Button>
        )}
        {auto?.finishing && (
          <span className="flex items-center gap-1.5 text-xs text-emerald-500">
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            resuming assembly…
          </span>
        )}
        {engineOn && auto?.currentKeyword && (
          <span className="text-xs text-muted-foreground">
            searching{' '}
            <span className="font-mono text-emerald-500">“{auto.currentKeyword}”</span>
          </span>
        )}
      </div>

      {/* progress */}
      {(engineOn || autoStatus === 'completed' || autoStatus === 'partial') && (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {doneCount}/{totalSlots} photos fetched
              {auto?.failedCount ? ` · ${auto.failedCount} failed` : ''}
            </span>
            <span className="tabular-nums">{engineProgress}%</span>
          </div>
          <Progress
            value={engineProgress}
            className="h-1.5 [&>div]:bg-emerald-500"
            aria-label="Google Images fetch progress"
          />
        </div>
      )}

      {/* terminal states */}
      {autoStatus === 'completed' && (
        <p className="mt-2 flex items-center gap-1.5 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-500">
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
          All {doneCount} fetched — assembly resumed.
        </p>
      )}
      {autoStatus === 'partial' && (
        <p className="mt-2 rounded-md border border-neon/25 bg-neon/5 px-3 py-2 text-xs text-neon">
          {doneCount}/{totalSlots} fetched ({auto?.failedCount ?? 0} failed). Assemble below, or fetch
          the rest again.
        </p>
      )}
      {(autoStatus === 'error' || (autoStatus === 'stopped' && auto?.lastError)) && auto?.lastError && (
        <p className="mt-2 flex items-start gap-1.5 rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {auto.lastError}
        </p>
      )}

      {/* logs */}
      {auto?.logs && auto.logs.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground"
            onClick={() => setShowLogs((v) => !v)}
            aria-expanded={showLogs}
          >
            <ChevronDown className={`h-3 w-3 transition-transform ${showLogs ? 'rotate-180' : ''}`} aria-hidden="true" />
            engine log ({auto.logs.length})
          </button>
          {showLogs && (
            <div className="scrollbar-thin mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded-md border bg-background/60 p-2 font-mono text-[10px] leading-relaxed text-muted-foreground">
              {auto.logs.map((l, i) => (
                <p key={i}>
                  <span className="text-muted-foreground/60">
                    {new Date(l.t).toLocaleTimeString([], { hour12: false })}
                  </span>{' '}
                  {l.msg}
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      <ModeDetails
        id="google-images-engine-details"
        label="How it picks photos"
        text={`One short keyword per narration chunk — the agent searches Google, picks the best landscape high-resolution real photo, and normalizes it to exactly ${size}. No prompts, no generation, no Google login.`}
      />
    </section>
  )
}

// ─── Google Flow handoff panel (the pause UI) ─────────────────────────────────

const FLOW_URL = 'https://labs.google/fx/tools/flow'

/**
 * The Google Flow handoff panel — rendered while the run is paused in
 * 'awaiting_images'. Google Flow (labs.google/fx/tools/flow) has no public
 * API, so this is the compliant 3-step bridge:
 *   1. copy the prompts (one by one, or all at once / as .txt)
 *   2. open Google Flow and generate the images with your own account
 *   3. drag & drop the exported images back here
 * Then press "Assemble video" and the pipeline resumes automatically.
 */
function FlowHandoffPanel({ snap }: { snap: AutopilotSnapshot }) {
  const { toast } = useToast()
  const images = snap.live.images
  const jobId = images.jobId
  const prompts = images.prompts ?? []
  const slots = images.slots
  const completed = images.completed
  const total = images.total
  const isSearch = snap.settings.imageSource === 'search'
  const sizeLabel = snap.settings.resolution === '4k' ? '3840×2160 4K' : '1920×1080 Full HD'

  const [dragging, setDragging] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [finishing, setFinishing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null)
  const [copiedAll, setCopiedAll] = useState(false)
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const uploadFiles = useCallback(
    async (files: File[]) => {
      if (!jobId || files.length === 0 || uploading || finishing) return
      setUploading(true)
      setError(null)
      try {
        const form = new FormData()
        form.set('autopilotId', snap.id)
        for (const f of files) form.append('files', f)
        const res = await fetch('/api/autopilot/flow-upload', {
          method: 'POST',
          body: form
        })
        const json = (await res.json()) as {
          ok?: boolean
          saved?: number
          failed?: number
          errors?: string[]
          completed?: number
          total?: number
          error?: string
        }
        if (!res.ok || !json.ok) {
          throw new Error(json.error || `Upload failed (status ${res.status}).`)
        }
        toast({
          title: `${json.saved ?? 0} image${(json.saved ?? 0) === 1 ? '' : 's'} received`,
          description: `${json.completed ?? 0}/${json.total ?? '?'} slots filled${
            json.failed ? ` · ${json.failed} file${json.failed === 1 ? '' : 's'} failed` : ''
          }`
        })
        if (json.errors?.length) {
          setError(json.errors.join(' · ').slice(0, 300))
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Upload failed.'
        setError(msg)
        toast({ variant: 'destructive', title: 'Upload failed', description: msg })
      } finally {
        setUploading(false)
      }
    },
    [jobId, snap.id, toast, uploading, finishing]
  )

  const removeSlot = useCallback(
    async (slotIndex: number) => {
      if (uploading || finishing) return
      try {
        const res = await fetch('/api/autopilot/flow-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autopilotId: snap.id, action: 'remove', slotIndex })
        })
        const json = (await res.json()) as { ok?: boolean; error?: string }
        if (!res.ok || !json.ok) throw new Error(json.error || 'Could not remove the image.')
        toast({
          title: `Image #${slotIndex + 1} removed`,
          description: 'The slot is empty again — you can re-upload it.'
        })
      } catch (err) {
        toast({
          variant: 'destructive',
          title: 'Remove failed',
          description: err instanceof Error ? err.message : 'Could not remove the image.'
        })
      }
    },
    [finishing, uploading, snap.id, toast]
  )

  const assemble = useCallback(async () => {
    if (completed < 1 || finishing || uploading) return
    setFinishing(true)
    setError(null)
    try {
      const res = await fetch('/api/autopilot/flow-finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autopilotId: snap.id })
      })
      const json = (await res.json()) as { ok?: boolean; imageCount?: number; error?: string }
      if (!res.ok || !json.ok) throw new Error(json.error || 'Could not start assembly.')
      toast({
        title: 'Assembling your video',
        description: `${json.imageCount ?? completed} Flow images — the agent is editing the final MP4 now.`
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not start assembly.'
      setError(msg)
      toast({ variant: 'destructive', title: 'Assembly failed', description: msg })
    } finally {
      setFinishing(false)
    }
  }, [completed, finishing, uploading, snap.id, toast])

  const copyPrompt = useCallback(
    async (text: string, idx: number) => {
      try {
        await navigator.clipboard.writeText(text)
        setCopiedIdx(idx)
        setTimeout(() => setCopiedIdx((c) => (c === idx ? null : c)), 1500)
      } catch {
        toast({
          variant: 'destructive',
          title: 'Copy failed',
          description: 'Select the prompt text and copy manually.'
        })
      }
    },
    [toast]
  )

  const copyAllPrompts = useCallback(async () => {
    if (prompts.length === 0) return
    try {
      await navigator.clipboard.writeText(prompts.join('\n\n'))
      setCopiedAll(true)
      setTimeout(() => setCopiedAll(false), 1800)
      toast({
        title: 'All prompts copied',
        description: `${prompts.length} prompts are on your clipboard.`
      })
    } catch {
      toast({ variant: 'destructive', title: 'Copy failed', description: 'Use the .txt download instead.' })
    }
  }, [prompts, toast])

  const downloadPrompts = useCallback(() => {
    if (prompts.length === 0) return
    const label = isSearch ? 'Keyword' : 'Prompt'
    const text = prompts.map((p, i) => `--- ${label} ${i + 1} ---\n${p}`).join('\n\n')
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${isSearch ? 'google-keywords' : 'flow-prompts'}-${snap.id.slice(0, 8)}.txt`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }, [prompts, snap.id, isSearch])

  const emptyCount = total - completed

  return (
    <div
      className="mt-3 space-y-3 rounded-lg border bg-card p-3"
    >
      {/* Header + stats + primary actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex items-center gap-2 text-sm font-medium"
        >
          <ImageIcon className="h-4 w-4" aria-hidden="true" />
          {isSearch
            ? `Google Images — ${completed}/${total} photos fetched`
            : `Google Flow handoff — ${completed}/${total} images received`}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {!isSearch && (
            <Button asChild size="sm" className="h-8 bg-primary text-primary-foreground hover:bg-primary/90">
              <a href={FLOW_URL} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Open Google Flow
              </a>
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8"
            onClick={copyAllPrompts}
            disabled={prompts.length === 0}
          >
            {copiedAll ? (
              <Check className="mr-1.5 h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
            ) : (
              <ClipboardCopy className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {copiedAll ? 'Copied!' : isSearch ? 'Copy all keywords' : 'Copy all prompts'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8"
            onClick={downloadPrompts}
            disabled={prompts.length === 0}
          >
            <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            .txt
          </Button>
        </div>
      </div>

      {/* Automatic engine — Google Images (search) or the Flow Bridge (flow) */}
      {isSearch ? <GoogleImagesPanel snap={snap} /> : <FlowBridgePanel snap={snap} />}

      {/* Manual fallback — always available */}
      <p className="pt-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        {isSearch
          ? 'Manual fallback — upload your own photos'
          : 'Manual handoff — if the bridge is offline'}
      </p>

      {/* 3-step instructions (flow) / one-liner (search) */}
      {isSearch ? (
        <div className="rounded-md border bg-background/60 px-2.5 py-2 text-xs leading-relaxed text-muted-foreground">
          The engine above fills every slot by itself. Prefer specific photos? Search the
          keywords below and drop the files into the box — they are normalized to {sizeLabel}
          automatically. You can also assemble with fewer photos — pacing adapts.
        </div>
      ) : (
      <ol className="grid gap-1.5 text-xs leading-relaxed text-muted-foreground sm:grid-cols-3">
        <li className="rounded-md border bg-background/60 px-2.5 py-2">
          <span className="font-semibold text-foreground">1. Copy</span> — copy a prompt (or
          all of them) below.
        </li>
        <li className="rounded-md border bg-background/60 px-2.5 py-2">
          <span className="font-semibold text-foreground">2. Generate</span> — paste it into
          Google Flow (16:9) and download.
        </li>
        <li className="rounded-md border bg-background/60 px-2.5 py-2">
          <span className="font-semibold text-foreground">3. Upload</span> — drop the images
          into the box below.
        </li>
      </ol>
      )}

      {/* Keyword / prompt list */}
      {prompts.length > 0 && (
        <div>
          <p
            className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
          >
            {prompts.length} {isSearch ? 'search keywords' : 'prompts'} · slot # = order
          </p>
          <div className="scrollbar-thin max-h-64 space-y-1 overflow-y-auto rounded-md border bg-background/60 p-1.5">
            {prompts.map((p, i) => {
              const done = slots[i]?.status === 'done'
              const copied = copiedIdx === i
              const expanded = expandedIdx === i
              return (
                <div
                  key={i}
                  className={`group flex items-start gap-2 rounded-md border px-2 py-1.5 ${
                    done
                      ? 'border-emerald-500/25 bg-emerald-500/5'
                      : 'border-border bg-card/60'
                  }`}
                >
                  <span
                    className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                      done ? 'bg-emerald-500/15 text-emerald-500' : 'bg-muted text-muted-foreground'
                    }`}
                    title={done ? 'Image received' : 'Waiting for its image'}
                  >
                    #{i + 1}
                  </span>
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left text-xs leading-relaxed text-foreground/90"
                    onClick={() => setExpandedIdx(expanded ? null : i)}
                    aria-expanded={expanded}
                    title={slots[i]?.chunkText ?? undefined}
                  >
                    <span className={expanded ? '' : 'line-clamp-2'}>{p}</span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    {done && <Check className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
                      onClick={() => copyPrompt(p, i)}
                      aria-label={`Copy prompt ${i + 1}`}
                    >
                      {copied ? (
                        <Check className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
                      ) : (
                        <ClipboardCopy className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span className="ml-1 hidden sm:inline">{copied ? 'Copied' : 'Copy'}</span>
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Dropzone */}
      <div
        role="button"
        tabIndex={0}
        aria-label="Upload your Google Flow images (drag and drop or click to browse)"
        onClick={() => !uploading && fileInputRef.current?.click()}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && !uploading) {
            e.preventDefault()
            fileInputRef.current?.click()
          }
        }}
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'))
          if (files.length === 0) {
            setError('No image files were dropped — export images from Google Flow first.')
            return
          }
          void uploadFiles(files)
        }}
        className={`flex min-h-24 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed px-4 py-6 text-center transition-colors ${
          dragging
            ? 'border-neon bg-neon/10'
            : 'border-input bg-background/60 hover:border-neon/50 hover:bg-neon/5'
        } ${uploading ? 'pointer-events-none opacity-60' : ''}`}
      >
        {uploading ? (
          <>
            <Loader2 className="h-5 w-5 animate-spin text-neon" aria-hidden="true" />
            <p className="text-xs font-medium">
              {isSearch ? 'Receiving your photos…' : 'Receiving your images…'}
            </p>
            <p className="text-xs text-muted-foreground">
              {isSearch
                ? `Each photo is normalized to ${sizeLabel} first.`
                : 'Each image is normalized to JPEG first.'}
            </p>
          </>
        ) : (
          <>
            <Upload className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <p className="text-xs font-medium">
              {isSearch
                ? 'Drop your own photos — or click to browse (optional)'
                : 'Drop your Flow images — or click to browse'}
            </p>
            <p className="text-xs text-muted-foreground">
              {emptyCount > 0
                ? `${emptyCount} slot${emptyCount === 1 ? '' : 's'} empty · filename order fills slots`
                : 'All slots filled — assemble when ready'}
            </p>
          </>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = '' // allow re-selecting the same file
            if (files.length > 0) void uploadFiles(files)
          }}
        />
      </div>

      {error && (
        <p className="text-xs leading-relaxed text-destructive" role="alert">
          {error}
        </p>
      )}

      {/* Uploaded images grid */}
      {slots.length > 0 && (
        <div>
          <p
            className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
          >
            {isSearch ? 'Fetched photos (hover to remove)' : 'Received images (hover to remove)'}
          </p>
          <div className="scrollbar-thin grid max-h-72 grid-cols-3 gap-1.5 overflow-y-auto rounded-md border bg-background/60 p-1.5 sm:grid-cols-4 md:grid-cols-6">
            {slots.map((slot) => (
              <div key={slot.index} className="group relative">
                <FlowThumbCell slot={slot} jobId={jobId ?? ''} />
                {slot.status === 'done' && (
                  <button
                    type="button"
                    aria-label={`Remove image ${slot.index + 1}`}
                    onClick={() => removeSlot(slot.index)}
                    className="absolute right-1 top-1 hidden h-5 w-5 items-center justify-center rounded bg-destructive text-white shadow group-hover:flex"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Assemble */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5">
        <p className="text-xs text-muted-foreground">
          {completed < total
            ? isSearch
              ? `Fewer photos is fine — pacing adapts (${completed}/${total}).`
              : `Fewer images is fine — pacing adapts (${completed}/${total}).`
            : 'All images received — ready to assemble.'}
        </p>
        <Button
          type="button"
          size="sm"
          onClick={assemble}
          disabled={completed < 1 || uploading || finishing}
          className="h-9 bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {finishing ? (
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Clapperboard className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          )}
          {finishing
            ? 'Starting…'
            : `Assemble video · ${completed} image${completed === 1 ? '' : 's'}`}
        </Button>
      </div>
    </div>
  )
}

// ─── Completion panel (final video) ──────────────────────────────────────────

function CompletionPanel({
  snap,
  onNewVideo
}: {
  snap: AutopilotSnapshot
  onNewVideo: () => void
}) {
  const video = snap.artifacts.video!
  const a = snap.artifacts
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="space-y-4 rounded-lg border border-emerald-500/30 bg-emerald-500/[0.04] p-4"
      aria-live="polite"
    >
      <div className="flex items-center gap-2">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/15">
          <Check className="h-4 w-4 text-emerald-500" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-semibold">Your video is ready</h4>
          <p className="text-xs text-muted-foreground">
            Generated and edited automatically.
          </p>
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border bg-black">
        <video
          controls
          preload="metadata"
          className="aspect-video w-full"
          src={video.fileUrl}
          aria-label="Finished video player"
        />
      </div>

      {/* Download options: Original (full quality) + Compressed (smaller) */}
      <VideoDownloadButtons
        jobId={video.jobId}
        originalDownloadUrl={video.downloadUrl}
        originalSizeBytes={video.fileSize}
      />

      {/* Pre-set auto-publish outcome (schedule was picked BEFORE the run) */}
      {snap.publish?.status === 'scheduled' && (
        <div className="flex items-start gap-2.5 rounded-lg border border-neon/30 bg-neon/[0.07] p-3" role="status">
          <CalendarClock className="mt-0.5 h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
          <div className="min-w-0 text-xs">
            <p className="text-sm font-semibold text-neon">Auto-publish scheduled</p>
            <p className="mt-0.5 text-muted-foreground">
              “{snap.publish.title ?? 'Your video'}” goes live{' '}
              <strong className="text-foreground">
                {new Date(snap.publish.scheduledAt).toLocaleString(undefined, {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit'
                })}
              </strong>{' '}
              with its AI title, description, tags and thumbnail. The upload runs on the server —
              this tab can close. Cancel any time from the YouTube page.
            </p>
          </div>
        </div>
      )}
      {snap.publishPlan &&
        snap.status === 'completed' &&
        (!snap.publish ||
          snap.publish.status === 'pending' ||
          snap.publish.status === 'seo' ||
          snap.publish.status === 'thumbnail') && (
          <div className="flex items-center gap-2.5 rounded-lg border border-neon/30 bg-neon/[0.07] p-3" role="status">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-neon" aria-hidden="true" />
            <p className="text-xs text-muted-foreground">
              Preparing the scheduled publish — AI SEO pack and thumbnail are generating on the
              server…
            </p>
          </div>
        )}
      {snap.publish?.status === 'failed' && (
        <Alert variant="destructive" role="alert">
          <AlertCircle className="h-4 w-4" aria-hidden="true" />
          <AlertTitle>Auto-publish could not be scheduled</AlertTitle>
          <AlertDescription>
            {snap.publish.error ?? 'Unknown error.'} The video is safe — use the publish card
            below to schedule it manually.
          </AlertDescription>
        </Alert>
      )}

      {/* Scheduled YouTube auto-upload — runs server-side, no laptop needed */}
      <YoutubePublish
        videoJobId={video.jobId}
        suggestedTitle={video.titleCardText || 'My AutoTube video'}
        suggestedDescription={
          (a.rewrittenScript ?? '')
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 3)
            .join(' ')
            .slice(0, 300)
        }
        script={a.rewrittenScript ?? ''}
        durationSeconds={
          a.voiceover?.durationSeconds ?? video.videoDuration ?? undefined
        }
        originalSizeBytes={video.fileSize}
      />

      <Button
        type="button"
        variant="outline"
        onClick={onNewVideo}
        className="h-11 w-full"
      >
        <RotateCcw className="mr-2 h-4 w-4" aria-hidden="true" />
        Make another video
      </Button>

      <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        {[
          ['Duration', formatDuration(video.videoDuration ?? a.voiceover?.durationSeconds ?? 0)],
          ['Resolution', video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : (snap.settings.resolution ?? '—')],
          ['File size', formatMb(video.fileSize) || formatBytes(video.fileSize)],
          ['Images used', String(a.imageCount ?? 0)]
        ].map(([label, value]) => (
          <div key={label} className="rounded-md border bg-background/60 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</p>
            <p className="mt-0.5 font-medium tabular-nums">{value}</p>
          </div>
        ))}
      </div>

      {video.featuresApplied.length > 0 && (
        <div className="flex flex-wrap gap-1.5" aria-label="Editing features applied">
          {video.featuresApplied.map((f) => (
            <Badge
              key={f}
              variant="outline"
              className="border-emerald-500/25 bg-emerald-500/10 text-[10px] text-emerald-500"
            >
              {f}
            </Badge>
          ))}
        </div>
      )}

      {video.titleCardText && (
        <p className="text-xs text-muted-foreground">
          <span>Title:</span> “{video.titleCardText}”
          {video.outroCtaText ? (
            <>
              {'  '}· <span>Outro:</span> “{video.outroCtaText}”
            </>
          ) : null}
        </p>
      )}
    </motion.div>
  )
}
