'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Clock,
  Cpu,
  Download,
  FolderOpen,
  Loader2,
  Music,
  Play,
  RefreshCw,
  ShieldCheck,
  WandSparkles,
  X,
  Youtube
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'
import { AgentOffice, OfficePreviewDemo } from '@/components/office/agent-office'
import { useToast } from '@/hooks/use-toast'
import { publishRun, snapshotToRunInfo } from '@/lib/ui/run-store'
import type { AppPage } from '@/lib/ui/pages'
import type {
  AutopilotSettings,
  AutopilotSnapshot,
  AutopilotStageKey,
  ImageSource,
  MusicChoice
} from '@/lib/autopilot/types'
import { MUSIC_LIBRARY } from '@/lib/autopilot/types'

// ── The SIMPLE front door ────────────────────────────────────────────────────
//
// script → voice → look (AI vs real photos) → channel + schedule → START
// AUTOPILOT → close the laptop. Zero technical jargon: no cookies, no
// bridges, no sessions — the wizard speaks user, not plumbing.

const MIN_CHARS = 50

/** The wizard's active run id — survives navigation (the live screen or
 *  the completed-video card is restored on return instead of the project
 *  "disappearing" when the user navigates away and comes back). */
const RUN_ID_KEY = 'autotube.wizard.runId'

/** The wizard's pre-start draft — survives back-navigation (leaving the
 *  wizard mid-way no longer loses the script/voice/choices). */
const DRAFT_KEY = 'autotube.wizard.draft.v1'

const VOICES: { id: string; name: string; descriptor: string }[] = [
  { id: 'en-US-ChristopherNeural', name: 'Christopher', descriptor: 'deep male narrator' },
  { id: 'en-US-AndrewNeural', name: 'Andrew', descriptor: 'warm male' },
  { id: 'en-US-GuyNeural', name: 'Guy', descriptor: 'energetic news anchor' },
  { id: 'en-US-BrianNeural', name: 'Brian', descriptor: 'smooth male' },
  { id: 'en-US-AriaNeural', name: 'Aria', descriptor: 'professional female' },
  { id: 'en-US-MichelleNeural', name: 'Michelle', descriptor: 'warm female' },
  { id: 'en-GB-RyanNeural', name: 'Ryan', descriptor: 'British male' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia', descriptor: 'British female' }
]

const SPEEDS: { value: number; label: string }[] = [
  { value: 0.85, label: 'Relaxed' },
  { value: 1.0, label: 'Normal' },
  { value: 1.15, label: 'Brisk' },
  { value: 1.3, label: 'Fast' }
]

/** Script-preparation modes — same two options the studio pages offer
 *  (owner request: the wizard needs a "use script as-is" choice too). */
const SCRIPT_MODES: {
  value: 'rewrite' | 'asis'
  title: string
  hint: string
}[] = [
  {
    value: 'rewrite',
    title: 'Polish it (AI rewrite)',
    hint: 'The script doctor tightens hooks & pacing — same message, new wording.'
  },
  {
    value: 'asis',
    title: 'Use my script as-is',
    hint: 'Verbatim narration — the voiceover starts instantly, zero AI rewrite.'
  }
]

const STEPS: { label: string; heading: string }[] = [
  { label: 'Script', heading: 'Paste your script' },
  { label: 'Voice', heading: 'Pick the voice' },
  { label: 'Look', heading: 'How should it look?' },
  { label: 'Schedule', heading: 'When should it go live?' },
  { label: 'Start', heading: 'Review & start' }
]

interface BridgeStatusLite {
  ok?: boolean
  offline?: boolean
  loginState?: 'unknown' | 'needs-login' | 'ready'
  mode?: string
}

interface ChannelStatusLite {
  connected: boolean
  channelTitle: string | null
}

type Privacy = 'public' | 'unlisted' | 'private'

const PRIVACY_LABELS: Record<Privacy, string> = {
  public: 'Public',
  unlisted: 'Unlisted',
  private: 'Private'
}

// ── Small helpers ────────────────────────────────────────────────────────────

function formatWhen(epoch: number): string {
  return new Date(epoch).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

function toLocalInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

/** +2h from now, rounded UP to the next half hour. */
function defaultWhenLocal(): string {
  const d = new Date(Date.now() + 2 * 3600_000)
  if (d.getMinutes() === 0 || d.getMinutes() === 30) {
    d.setSeconds(0, 0)
  } else if (d.getMinutes() < 30) {
    d.setMinutes(30, 0, 0)
  } else {
    d.setMinutes(60, 0, 0)
  }
  return toLocalInputValue(d)
}

function formatElapsed(seconds: number): string {
  const s = Math.max(0, seconds)
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

/** Keep polling while the run is live, or up to 10 min past completion
 *  while the automatic publish / completion package is still being prepared.
 *  waiting_quota runs poll too — the wake-up happens server-side. */
function stillPolling(data: AutopilotSnapshot): boolean {
  if (data.status === 'running' || data.status === 'awaiting_images') return true
  if (data.status === 'waiting_quota') return true
  if (data.status === 'completed') {
    const age = Date.now() - (data.doneAt ?? data.createdAt)
    if (age < 10 * 60_000) {
      if (data.publishPlan) {
        const p = data.publish?.status
        if (!p || p === 'pending' || p === 'seo' || p === 'thumbnail') return true
      }
      // ALWAYS-RUN COMPLETION PACKAGE (production rules #17-27): the
      // YouTube package (title · description · tags · thumbnail) generates
      // for EVERY completed run — keep polling until it lands so the
      // deliverable UI shows it the moment it is ready.
      const seo = data.artifacts?.seoPackage?.status
      if (!seo || seo === 'pending') return true
    }
  }
  return false
}

// NOTE: the snapshot → RunInfo mapping now lives in ONE place —
// snapshotToRunInfo in '@/lib/ui/run-store' — so the wizard, the build page,
// the studio and the app-shell watchdog all publish identical objects
// (their serialized-equality guards depend on that).

// ── Wizard draft (pre-start persistence) ────────────────────────────────────

interface WizardDraft {
  step: number
  transcript: string
  scriptMode: 'rewrite' | 'asis'
  voice: string
  speed: number
  music: MusicChoice
  look: ImageSource
  asap: boolean
  whenLocal: string
  privacy: Privacy
}

/** Valid music ids for draft restoring ('none' + the owner's 5 tracks). */
const MUSIC_IDS = new Set<string>(['none', ...MUSIC_LIBRARY.map((t) => t.id)])

/** Read + validate the stored draft; null when absent or corrupt. Invalid
 *  fields clamp to their defaults instead of rejecting the whole draft. */
function loadWizardDraft(): WizardDraft | null {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY)
    if (!raw) return null
    const d = JSON.parse(raw) as Record<string, unknown> | null
    if (d === null || typeof d !== 'object') return null
    return {
      step:
        typeof d.step === 'number' && Number.isFinite(d.step)
          ? Math.min(5, Math.max(1, Math.round(d.step)))
          : 1,
      transcript: typeof d.transcript === 'string' ? d.transcript : '',
      scriptMode: d.scriptMode === 'asis' ? 'asis' : 'rewrite',
      voice: typeof d.voice === 'string' && d.voice.trim() !== '' ? d.voice : 'en-US-AriaNeural',
      speed:
        typeof d.speed === 'number' && Number.isFinite(d.speed) && d.speed > 0 ? d.speed : 1.0,
      music: typeof d.music === 'string' && MUSIC_IDS.has(d.music) ? (d.music as MusicChoice) : 'none',
      look: d.look === 'search' ? 'search' : 'flow',
      asap: typeof d.asap === 'boolean' ? d.asap : true,
      whenLocal: typeof d.whenLocal === 'string' ? d.whenLocal : '',
      privacy:
        d.privacy === 'unlisted'
          ? 'unlisted'
          : d.privacy === 'private'
            ? 'private'
            : 'public'
    }
  } catch {
    return null // corrupt JSON — ignore
  }
}

// ── The wizard ───────────────────────────────────────────────────────────────

export function WizardView({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  const { toast } = useToast()

  // Step state (1-5)
  const [step, setStep] = useState(1)
  const [transcript, setTranscript] = useState('')
  const [scriptMode, setScriptMode] = useState<'rewrite' | 'asis'>('rewrite')
  const [voice, setVoice] = useState('en-US-AriaNeural')
  const [speed, setSpeed] = useState(1.0)
  const [music, setMusic] = useState<MusicChoice>('none')
  const [look, setLook] = useState<ImageSource>('flow')
  const [asap, setAsap] = useState(true)
  const [whenLocal, setWhenLocal] = useState('')
  const [privacy, setPrivacy] = useState<Privacy>('public')

  // Live external states
  const [channel, setChannel] = useState<ChannelStatusLite | null>(null)
  const [bridge, setBridge] = useState<BridgeStatusLite | null>(null)
  const [engineReady, setEngineReady] = useState<boolean | null>(null)
  // FIX 13: honest check states. A FAILED fetch is no longer reported as
  // "not connected" / "bundled provider only" — it gets its own error line
  // + Retry instead of an infinite "Checking…" or a misleading amber card.
  const [channelError, setChannelError] = useState(false)
  const [channelRetry, setChannelRetry] = useState(0)
  const [engineStatus, setEngineStatus] = useState<'unknown' | 'ok' | 'down'>('unknown')
  const [engineRetry, setEngineRetry] = useState(0)

  // Office preview (?office=preview) — a clearly-labeled simulated floor so
  // the team can be met BEFORE starting a real run (no server work happens).
  const [officePreview, setOfficePreview] = useState(false)
  useEffect(() => {
    try {
      if (window.location.search.includes('office=preview')) setOfficePreview(true)
    } catch {
      /* ignore */
    }
  }, [])

  // Start / run
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const [runId, setRunIdState] = useState<string | null>(null)
  const [snap, setSnap] = useState<AutopilotSnapshot | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const lastPublishedRef = useRef<string | null>(null)

  // ── Run persistence (Task 33): the wizard remembers its run across
  // navigation — leaving and coming back resumes the live screen or the
  // completion card instead of losing the video. Cleared on 404 / reset.
  const setRunId = useCallback((id: string | null) => {
    setRunIdState(id)
    try {
      if (id) window.localStorage.setItem(RUN_ID_KEY, id)
      else window.localStorage.removeItem(RUN_ID_KEY)
    } catch {
      /* storage unavailable — in-memory only */
    }
  }, [])

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(RUN_ID_KEY)
      if (stored) setRunIdState(stored)
    } catch {
      /* storage unavailable — in-memory only */
    }
  }, [])

  // ── Draft persistence: the PRE-START wizard state survives back-navigation.
  //  Saved debounced on change, restored on mount only when no run is active
  //  (the live screen owns the view then — the two restores never fight),
  //  brought back when a run hands the view over, cleared by "Make another".
  const draftRestoredRef = useRef(false)
  const prevRunIdRef = useRef<string | null>(null)

  // FIX 10: latest draft kept in a ref so the effect's CLEANUP can flush the
  // final keystrokes synchronously — the 300ms debounce timer alone lost
  // everything typed in its last window on unmount.
  const draftRef = useRef<WizardDraft>({ step, transcript, scriptMode, voice, speed, music, look, asap, whenLocal, privacy })
  const saveDraft = useCallback((draft: WizardDraft) => {
    try {
      // Never write the draft while a run is active, so the draft kept
      // from a successful start survives until it is needed.
      if (window.localStorage.getItem(RUN_ID_KEY)) return
      window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
    } catch {
      /* storage unavailable — in-memory only */
    }
  }, [])

  const applyDraft = useCallback((draft: WizardDraft) => {
    setStep(draft.step)
    setTranscript(draft.transcript)
    setScriptMode(draft.scriptMode)
    setVoice(draft.voice)
    setSpeed(draft.speed)
    setMusic(draft.music)
    setLook(draft.look)
    setAsap(draft.asap)
    setWhenLocal(draft.whenLocal)
    setPrivacy(draft.privacy)
  }, [])

  // Restore once on mount — never while a run is active (RUN_ID_KEY
  // present: leave the stored draft alone until the wizard is shown again).
  useEffect(() => {
    if (draftRestoredRef.current) return
    draftRestoredRef.current = true
    try {
      if (window.localStorage.getItem(RUN_ID_KEY)) return
    } catch {
      return // storage unavailable — in-memory only
    }
    const draft = loadWizardDraft()
    if (!draft) return
    applyDraft(draft)
    if (draft.transcript.trim().length >= MIN_CHARS) {
      toast({
        title: 'Draft restored',
        description: 'Your script and choices were kept while you were away.'
      })
    }
  }, [applyDraft, toast])

  // Save the draft (debounced 300ms). The cleanup ALSO flushes the freshest
  // state synchronously — it runs on unmount AND between keystrokes, which
  // guarantees localStorage always holds at least the debounced content
  // (and never loses the tail end of typing).
  useEffect(() => {
    draftRef.current = { step, transcript, scriptMode, voice, speed, music, look, asap, whenLocal, privacy }
    const t = setTimeout(() => saveDraft(draftRef.current), 300)
    return () => {
      clearTimeout(t)
      // FIX 10: flush the FINAL draft immediately instead of dropping the
      // pending debounced write.
      saveDraft(draftRef.current)
    }
  }, [step, transcript, scriptMode, voice, speed, music, look, asap, whenLocal, privacy, saveDraft])

  // When a run ends and hands the view back to the steps (404 expiry /
  // retry after failure), bring the draft back instead of a blank wizard.
  // "Make another video" clears the draft first, so it stays pristine.
  useEffect(() => {
    const prev = prevRunIdRef.current
    prevRunIdRef.current = runId
    if (runId !== null || prev === null) return
    const draft = loadWizardDraft()
    if (draft) applyDraft(draft)
  }, [runId, applyDraft])

  // ── Script stats ──
  const words = useMemo(
    () => (transcript.trim() ? transcript.trim().split(/\s+/).length : 0),
    [transcript]
  )
  const chars = transcript.length
  const minutes = words / 150
  const tooShort = chars > 0 && chars < MIN_CHARS

  // ── Channel status — re-fetched on EVERY entry to step 4 ──
  useEffect(() => {
    if (step !== 4) return
    let cancelled = false
    fetch('/api/youtube/settings', { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<ChannelStatusLite & Record<string, unknown>>) : null))
      .then((data) => {
        if (cancelled) return
        if (data) {
          setChannelError(false)
          setChannel({ connected: data.connected === true, channelTitle: data.channelTitle ?? null })
        } else {
          setChannelError(true) // FIX 13: non-ok ≠ connected-false
        }
      })
      .catch(() => {
        if (!cancelled) setChannelError(true)
      })
    return () => {
      cancelled = true
    }
  }, [step, channelRetry])

  // ── AI engine (Groq) readiness — re-fetched with the channel on
  //    step 4 so the final review shows an honest overnight-capacity hint
  //    when only the bundled 300/day provider is available ──
  //    FIX 13: runs on steps 4 AND 5 (the engine card lives on step 5, so
  //    its Retry button can re-check). engineStatus: 'unknown' = not
  //    checked yet, 'ok' = checked (engineReady is trustworthy),
  //    'down' = the check itself failed → neutral line, never amber.
  useEffect(() => {
    if (step !== 4 && step !== 5) return
    let cancelled = false
    fetch('/api/llm/groq', { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<{ success?: boolean; data?: { configured?: boolean } }>) : null))
      .then((data) => {
        if (cancelled) return
        if (data?.success === true && data.data) {
          setEngineStatus('ok')
          setEngineReady(data.data.configured === true)
        } else {
          setEngineStatus('down')
        }
      })
      .catch(() => {
        if (!cancelled) setEngineStatus('down')
      })
    return () => {
      cancelled = true
    }
  }, [step, engineRetry])

  // ── AI-studio status pill — polled every 5s while the images stage is
  //    active (fresh login state while generation runs), 12s otherwise ──
  const imagesStageActive =
    snap?.stages.find((s) => s.key === 'images')?.status === 'active'
  const needBridge =
    (step === 3 && runId === null) ||
    (runId !== null &&
      snap?.settings.imageSource === 'flow' &&
      (snap?.status === 'running' || snap?.status === 'awaiting_images') &&
      imagesStageActive)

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
        /* offline — the paused pill covers it once state is known */
      }
      if (alive) timer = setTimeout(tick, interval)
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [needBridge, imagesStageActive])

  // ── Run snapshot polling (2.5s while live; 15s while quota-sleeping;
  //    up to 10 min past completion while the automatic publish is
  //    pending/seo/thumbnail) ──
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
          // Mirror into the shared run store (sidebar + dashboard).
          const info = snapshotToRunInfo(data)
          const serialized = JSON.stringify(info)
          if (serialized !== lastPublishedRef.current) {
            lastPublishedRef.current = serialized
            publishRun(info)
          }
          next = stillPolling(data)
        } else if (res.status === 404) {
          // Run expired server-side — forget it and return to the wizard.
          next = false
          if (alive) {
            try {
              window.localStorage.removeItem(RUN_ID_KEY)
            } catch {
              /* ignore */
            }
            lastPublishedRef.current = null
            publishRun(null)
            setSnap(null)
            setRunIdState(null)
            // The wizard draft kept from the start comes back with it —
            // explain the jump back to the steps instead of a silent blank.
            if (loadWizardDraft()) {
              toast({
                title: 'That run expired',
                description: 'Your script and choices are back in the wizard — start again when ready.'
              })
            }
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

  // 1s clock while the run is live (elapsed timer on the status screen).
  const runLive = snap !== null && (snap.status === 'running' || snap.status === 'awaiting_images')
  useEffect(() => {
    if (!runLive) return
    const id = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [runLive])

  // ── Navigation ──
  const canNext = useMemo(() => {
    switch (step) {
      case 1:
        return chars >= MIN_CHARS
      case 2:
        return voice !== '' && speed > 0
      case 3:
        return look === 'flow' || look === 'search'
      case 4:
        // No channel → nothing to schedule (video is made & saved to
        // Projects) — the step is always passable.
        if (channel !== null && !channel.connected) return true
        if (asap) return true
        if (!whenLocal) return false
        const when = new Date(whenLocal)
        return !Number.isNaN(when.getTime()) && when.getTime() > Date.now() - 60_000
      default:
        return true
    }
  }, [step, chars, voice, speed, look, asap, whenLocal, channel])

  const goNext = useCallback(() => {
    setStartError(null)
    setStep((s) => Math.min(5, s + 1))
  }, [])

  const goBack = useCallback(() => {
    setStartError(null)
    setStep((s) => Math.max(1, s - 1))
  }, [])

  const chooseSchedule = useCallback((mode: 'asap' | 'pick') => {
    setAsap(mode === 'asap')
    if (mode === 'pick' && !whenLocal) setWhenLocal(defaultWhenLocal())
  }, [whenLocal])

  // ── Step-4 time auto-heal (user-reported: "picked date & time but Next
  //    does nothing") ── A stale draft-restored or past time value kept
  //    Next silently disabled. The moment step 4 is entered (or pick-mode
  //    is switched on), a value that is no longer in the future refreshes
  //    to the next free slot. A MANUALLY picked past time is NOT
  //    overwritten — it gets the amber explanation + one-click fix below
  //    instead, so the user always sees why Next is waiting.
  useEffect(() => {
    if (step !== 4 || asap) return
    const t = new Date(whenLocal).getTime()
    const stale = !whenLocal || Number.isNaN(t) || t <= Date.now() - 60_000
    if (stale) setWhenLocal(defaultWhenLocal())
    // NOTE: whenLocal intentionally not a dep — heal on entry/mode-switch
    // only; a manual (possibly past) pick is never fought, the hint owns it.
  }, [step, asap])

  // ── START AUTOPILOT ──
  async function startAutopilot(): Promise<void> {
    if (starting || runId) return
    if (chars < MIN_CHARS) {
      setStartError(`The script needs at least ${MIN_CHARS} characters.`)
      setStep(1)
      return
    }

    // CHANNEL-OPTIONAL (owner request: "jub tak channel connect na ho to wo
    // 1st wala kam nahi karta" — the wizard must WORK without a channel).
    // Connected channel → the pre-set publish plan behaves exactly as before
    // (auto SEO pack, thumbnail, scheduled upload). No channel (or unknown)
    // → the plan is simply skipped: the video is still MADE end-to-end and
    // lands in Projects, ready to publish later from there.
    const channelConnected = channel?.connected === true

    let scheduledAt: number
    if (channelConnected) {
      if (asap) {
        scheduledAt = Date.now() + 5 * 60_000
      } else {
        const when = new Date(whenLocal)
        if (!whenLocal || Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 60_000) {
          setStartError('Pick a valid future date & time for the upload.')
          return
        }
        scheduledAt = when.getTime()
      }
    } else {
      scheduledAt = Date.now() + 5 * 60_000 // placeholder — plan is skipped below
    }

    const settings: AutopilotSettings = {
      imageSource: look,
      scriptMode,
      // Character lock lives in Flow Studio's dedicated box — the Create
      // wizard keeps it off (empty = unlocked, default behavior).
      characterPrompt: '',
      voice,
      speed,
      visualStyle: 'cinematic',
      customStyle: '',
      lighting: 'cinematic-light',
      composition: 'medium-shot',
      customComposition: '',
      music,
      resolution: '1080p',
      captions: true,
      transitions: true,
      titleCard: true,
      highlights: true,
      outro: true
    }

    setStartError(null)
    setStarting(true)
    try {
      const res = await fetch('/api/autopilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript,
          settings,
          // The publish plan only rides along when the channel is connected —
          // otherwise the run finishes into Projects (publish later).
          ...(channelConnected
            ? { publishPlan: { scheduledAt: new Date(scheduledAt).toISOString(), privacy } }
            : {})
        })
      })
      const json = (await res.json()) as { autopilotId?: string; error?: string }
      if (!res.ok || !json.autopilotId) {
        throw new Error(json.error || 'Could not start the autopilot.')
      }
      setSnap(null)
      lastPublishedRef.current = null
      setRunId(json.autopilotId)
      toast({
        title: 'Autopilot engaged',
        description: channelConnected
          ? `Your video is being made — you can close this tab. It uploads ${
              asap ? 'as soon as it is ready' : formatWhen(scheduledAt)
            }.`
          : 'Your video is being made — you can close this tab. It will be saved to your Projects (connect your channel anytime to auto-publish future runs).'
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not start the autopilot.'
      setStartError(message)
      toast({ variant: 'destructive', title: 'Could not start', description: message })
    } finally {
      setStarting(false)
    }
  }

  // ── Reset (Retry after failure / make another video) ──
  const resetRun = useCallback(() => {
    publishRun(null)
    lastPublishedRef.current = null
    setRunId(null)
    setSnap(null)
    setStartError(null)
  }, [setRunId])

  const resetAll = useCallback(() => {
    resetRun()
    setTranscript('')
    setScriptMode('rewrite')
    setVoice('en-US-AriaNeural')
    setSpeed(1.0)
    setMusic('none')
    setLook('flow')
    setAsap(true)
    setWhenLocal('')
    setPrivacy('public')
    setStep(1)
    try {
      window.localStorage.removeItem(DRAFT_KEY)
    } catch {
      /* storage unavailable — ignore */
    }
  }, [resetRun])

  // ══════════════════════════════════════════════════════════════════════════
  // LIVE STATUS SCREEN (replaces the steps once the autopilot is started)
  // ══════════════════════════════════════════════════════════════════════════
  if (runId) {
    const elapsed = snap ? Math.max(0, Math.round(((snap.doneAt ?? nowTick) - snap.createdAt) / 1000)) : 0
    const scheduledAt = snap?.publishPlan?.scheduledAt ?? null
    const publishStatus = snap?.publish?.status ?? null
    const video = snap?.artifacts.video ?? null
    const hasPublishPlan = snap?.publishPlan != null
    const aiPaused =
      snap !== null &&
      snap.settings.imageSource === 'flow' &&
      imagesStageActive &&
      (snap.status === 'running' || snap.status === 'awaiting_images') &&
      bridge?.loginState === 'needs-login'
    // Bridge alive but the login state is not probed yet → NEUTRAL
    // "checking" state — never "paused"/manual-handoff messaging while
    // Flow may actually be connected.
    const aiChecking =
      snap !== null &&
      snap.settings.imageSource === 'flow' &&
      imagesStageActive &&
      (snap.status === 'running' || snap.status === 'awaiting_images') &&
      (bridge === null || bridge.loginState === 'unknown')

    return (
      <motion.section
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35 }}
        aria-labelledby="wizard-live-heading"
        className="space-y-5"
      >
        {/* Heading */}
        <div className="flex flex-wrap items-center gap-3">
          {snap?.status === 'completed' ? (
            <h2 id="wizard-live-heading" className="order-2 w-full text-2xl font-bold tracking-tight sm:order-1 sm:w-auto sm:text-3xl">
              Your video is ready 🎉
            </h2>
          ) : snap?.status === 'failed' ? (
            <h2 id="wizard-live-heading" className="order-2 w-full text-2xl font-bold tracking-tight sm:order-1 sm:w-auto sm:text-3xl">
              The autopilot hit a snag
            </h2>
          ) : snap?.status === 'waiting_quota' ? (
            <h2 id="wizard-live-heading" className="order-2 w-full text-2xl font-bold tracking-tight sm:order-1 sm:w-auto sm:text-3xl">
              The studio is sleeping — your video still gets made
            </h2>
          ) : (
            <>
              <span className="neon-glow order-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-neon/40 bg-neon/10">
                <Loader2 className="h-5 w-5 animate-spin text-neon" aria-hidden="true" />
              </span>
              <h2 id="wizard-live-heading" className="order-2 text-2xl font-bold tracking-tight sm:text-3xl">
                Your video is being made
              </h2>
              {runLive && (
                <span className="order-3 ml-auto rounded-full border border-neon/30 bg-neon/10 px-2.5 py-1 text-xs font-medium tabular-nums text-neon">
                  {formatElapsed(elapsed)}
                </span>
              )}
            </>
          )}
        </div>

        {/* ── THE GUARANTEE BANNER (visible while anything is still pending) ── */}
        {snap?.status !== 'failed' && (
          <Card className="border-emerald-500/40 bg-emerald-500/[0.06]">
            <CardContent className="flex items-start gap-3 p-4 sm:p-5">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/10">
                <ShieldCheck className="h-5 w-5 text-emerald-500" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-relaxed">
                  {hasPublishPlan
                    ? `You can close this tab and shut your laptop. The video finishes by itself and uploads to your channel automatically${
                        scheduledAt !== null ? ` at ${formatWhen(scheduledAt)}.` : '.'
                      }`
                    : 'You can close this tab and shut your laptop. The video finishes by itself and is saved to your Projects — publish it any time.'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Everything runs on the server — no need to keep this page open.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="text-emerald-500/90">Need to step away?</span>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        if (runId) {
                          window.localStorage.setItem('autotube.build.runId', runId)
                        }
                      } catch {
                        /* storage unavailable — falls back to the wizard key */
                      }
                      onNavigate('build')
                    }}
                    className="font-medium text-neon underline decoration-neon/40 underline-offset-2 transition-colors hover:text-foreground hover:decoration-neon"
                  >
                    Open the live build page instead
                  </button>
                  — the sidebar “Run in progress” chip and Recent Projects bring you back too.
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── THE OVERNIGHT QUOTA BANNER — sleeping, not dead ── */}
        {snap?.status === 'waiting_quota' && (
          <Card className="border-amber-500/40 bg-amber-500/[0.06]">
            <CardContent className="flex items-start gap-3 p-4 sm:p-5">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-amber-500/40 bg-amber-500/10">
                <Clock className="h-5 w-5 text-amber-500" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-relaxed">
                  Today’s AI quota is used up — the run is paused, not stopped.
                </p>
                <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                  It wakes up automatically
                  {snap.resumeAt != null
                    ? ` at ${formatWhen(snap.resumeAt)} (server time)`
                    : ' when the quota resets'}
                  , finishes the video by itself and uploads it to your channel
                  {scheduledAt !== null ? ` at ${formatWhen(scheduledAt)}` : ''}. Close this tab and
                  shut the laptop — nothing is lost, the server owns the night shift.
                </p>
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── THE AGENT OFFICE — the live studio floor ──
            One desk per specialist; each hands work to the next (the flying
            packages + the studio feed below show every handoff). */}
        <AgentOffice
          snap={snap}
          now={nowTick}
          aiPaused={aiPaused}
          aiChecking={aiChecking}
          onNavigate={onNavigate}
        />

        {/* ── FAILURE ── */}
        {snap?.status === 'failed' && (
          <Card className="border-destructive/40 bg-destructive/[0.06]">
            <CardContent className="p-4 sm:p-5">
              <p className="flex items-start gap-2.5 text-sm leading-relaxed text-destructive">
                <X className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                {snap.error ?? 'The pipeline hit an error while making your video.'}
              </p>
              <div className="mt-4 flex flex-wrap gap-2.5">
                <Button type="button" onClick={resetRun} className="neon-glow h-11">
                  Retry with the same settings
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                  onClick={() => onNavigate('dashboard')}
                >
                  Back to dashboard
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── COMPLETION ── */}
        {snap?.status === 'completed' && (
          <Card className="border-neon/25 bg-neon/[0.04]">
            <CardContent className="space-y-4 p-4 sm:p-6">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
                  <Check className="mr-1 h-3 w-3" aria-hidden="true" />
                  Finished in {formatElapsed(elapsed)}
                </Badge>
                {snap.artifacts.voiceover?.durationSeconds != null && (
                  <Badge variant="outline" className="border-neon/25 bg-neon/10 text-neon">
                    {Math.round(snap.artifacts.voiceover.durationSeconds)}s voiceover
                  </Badge>
                )}
                {snap.artifacts.imageCount != null && (
                  <Badge variant="outline" className="border-neon/25 bg-neon/10 text-neon">
                    {snap.artifacts.imageCount} images
                  </Badge>
                )}
              </div>

              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <Youtube className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
                <span className="font-semibold">
                  {publishStatus === 'failed'
                    ? 'The upload could not be scheduled'
                    : !hasPublishPlan
                      ? 'Saved to your Projects'
                      : asap
                        ? 'Going live: ASAP'
                        : `Going live: ${scheduledAt !== null ? formatWhen(scheduledAt) : 'soon'}`}
                </span>
                <span className="text-muted-foreground">
                  ·{' '}
                  {!hasPublishPlan
                    ? 'connect your channel & publish it any time (YouTube Connect page)'
                    : publishStatus === 'scheduled'
                      ? 'upload scheduled — the server does the rest'
                      : publishStatus === 'failed'
                        ? snap.publish?.error ?? 'see the error below'
                        : publishStatus === 'seo'
                          ? 'writing title & description…'
                          : publishStatus === 'thumbnail'
                            ? 'creating the thumbnail…'
                            : 'preparing the automatic upload…'}
                  {hasPublishPlan && privacy !== 'public' && ` · ${PRIVACY_LABELS[privacy]}`}
                </span>
              </p>

              {video && (
                <video
                  controls
                  preload="metadata"
                  src={video.fileUrl}
                  aria-label="Preview of your finished video"
                  className="w-full rounded-lg border border-neon/20 bg-black"
                />
              )}

              <div className="flex flex-wrap gap-2.5">
                {video && (
                  <Button type="button" className="neon-glow h-11" asChild>
                    <a href={video.downloadUrl} download>
                      <Download className="mr-1.5 h-4 w-4" aria-hidden="true" />
                      Download the video
                    </a>
                  </Button>
                )}
                {!hasPublishPlan && (
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                    onClick={() => onNavigate('projects')}
                  >
                    <FolderOpen className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    Open Projects
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  className="h-11"
                  onClick={() => onNavigate('youtube')}
                >
                  <Youtube className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Open channel
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                  onClick={resetAll}
                >
                  Make another video
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                This screen stays put — come back here anytime to re-download the video or open
                your channel.
              </p>
            </CardContent>
          </Card>
        )}

      </motion.section>
    )
  }

  // ══════════════════════════════════════════════════════════════════════════
  // OFFICE PREVIEW (?office=preview) — meet the team without starting a run
  // ══════════════════════════════════════════════════════════════════════════
  if (officePreview && !runId) {
    return (
      <section className="space-y-5" aria-label="Studio team preview">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
            Meet your <span className="neon-text">studio team</span>
          </h2>
          <Button
            type="button"
            variant="outline"
            className="ml-auto h-10"
            onClick={() => setOfficePreview(false)}
          >
            <ArrowLeft className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Back to the wizard
          </Button>
        </div>
        <p className="max-w-2xl text-sm text-muted-foreground">
          This is a simulated preview — nobody is actually working yet. Start a real video and this
          same floor builds YOUR video: watch the desks light up and the work travel down the line.
        </p>
        <OfficePreviewDemo />
      </section>
    )
  }

  // ══════════════════════════════════════════════════════════════════════════
  // THE 5 STEPS
  // ══════════════════════════════════════════════════════════════════════════

  const voiceName = VOICES.find((v) => v.id === voice)?.name ?? voice
  const lookLabel = look === 'flow' ? 'Auto · AI images' : 'Real photos · Google'

  // Step-4 picked-time validity (only in pick mode) — drives the amber
  // explanation under the date-time input.
  const whenTime = whenLocal ? new Date(whenLocal).getTime() : NaN
  const whenInvalid =
    !asap && step === 4 && (Number.isNaN(whenTime) || whenTime <= Date.now() - 60_000)

  return (
    <section aria-labelledby="wizard-heading" className="space-y-5">
      <div>
        <Badge variant="outline" className="mb-3 border-neon/30 bg-neon/10 text-neon">
          <WandSparkles className="mr-1 h-3 w-3" aria-hidden="true" />
          The simple way — 5 steps, then walk away
        </Badge>
        <h2 id="wizard-heading" className="text-2xl font-bold tracking-tight sm:text-3xl">
          Create a <span className="neon-text">video</span>
        </h2>
      </div>

      {/* Step rail */}
      <ol className="flex flex-wrap items-center gap-1.5" aria-label="Wizard steps">
        {STEPS.map((s, i) => {
          const n = i + 1
          const state = n < step ? 'done' : n === step ? 'current' : 'todo'
          return (
            <li key={s.label}>
              <span
                aria-current={state === 'current' ? 'step' : undefined}
                className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors ${
                  state === 'done'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                    : state === 'current'
                      ? 'border-neon/50 bg-neon/10 text-neon'
                      : 'border-border/70 text-muted-foreground/70'
                }`}
              >
                {state === 'done' ? (
                  <Check className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <span className="tabular-nums">{n}</span>
                )}
                <span className="hidden sm:inline">{s.label}</span>
              </span>
            </li>
          )
        })}
      </ol>

      {/* Step body */}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={step}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -8 }}
          transition={{ duration: 0.22 }}
        >
          {step === 1 && (
            <Card>
              <CardContent className="space-y-4 p-4 sm:p-6">
                <div>
                  <h3 className="text-lg font-semibold">Paste your script</h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Any draft works — the autopilot records the voiceover, creates the visuals and
                    edits the video.
                  </p>
                </div>
                <Textarea
                  value={transcript}
                  onChange={(e) => setTranscript(e.target.value)}
                  placeholder="Paste your YouTube script here — the autopilot records the voiceover, creates the visuals and edits the video."
                  aria-label="Your script"
                  className="min-h-[200px] resize-y border-neon/20 bg-card text-sm leading-relaxed focus-visible:ring-neon/40"
                />
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
                  <span className="tabular-nums">{words.toLocaleString()} words</span>
                  <span className="tabular-nums">~{minutes < 1 ? '<1' : Math.round(minutes)} min of video</span>
                  <span className={tooShort ? 'font-medium text-destructive' : ''}>
                    min {MIN_CHARS} characters
                  </span>
                </div>

                {/* Script preparation — polish vs verbatim (owner request: the
                    wizard needs the "use script as-is" choice too). */}
                <fieldset className="space-y-2 border-t border-border/60 pt-4">
                  <legend className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Script preparation
                  </legend>
                  <div
                    className="grid gap-2.5 sm:grid-cols-2"
                    role="radiogroup"
                    aria-label="Script preparation"
                  >
                    {SCRIPT_MODES.map((opt) => {
                      const selected = scriptMode === opt.value
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => setScriptMode(opt.value)}
                          className={`flex min-h-[76px] flex-col items-start gap-1 rounded-lg border p-3 text-left transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                            selected ? 'border-neon bg-neon/10' : 'border-border/70 bg-card'
                          }`}
                        >
                          <span className="flex w-full items-center gap-2 text-sm font-semibold">
                            {opt.value === 'rewrite' ? (
                              <WandSparkles
                                className={`h-4 w-4 shrink-0 ${selected ? 'text-neon' : 'text-muted-foreground'}`}
                                aria-hidden="true"
                              />
                            ) : (
                              <Check
                                className={`h-4 w-4 shrink-0 ${selected ? 'text-neon' : 'text-muted-foreground'}`}
                                aria-hidden="true"
                              />
                            )}
                            {opt.title}
                          </span>
                          <span className="text-xs leading-relaxed text-muted-foreground">
                            {opt.hint}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </fieldset>
              </CardContent>
            </Card>
          )}

          {step === 2 && (
            <Card>
              <CardContent className="space-y-5 p-4 sm:p-6">
                <div>
                  <h3 className="text-lg font-semibold">Pick the voice</h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    A neural voice reads your script — tap a card to choose.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" role="group" aria-label="Voices">
                  {VOICES.map((v) => {
                    const selected = voice === v.id
                    return (
                      <button
                        key={v.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setVoice(v.id)}
                        className={`flex min-h-[72px] flex-col items-start gap-1 rounded-lg border p-3 text-left transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                          selected ? 'border-neon bg-neon/10' : 'border-border/70 bg-card'
                        }`}
                      >
                        <span className={`text-sm font-bold ${selected ? 'text-neon' : 'text-foreground'}`}>
                          {v.name}
                        </span>
                        <span className="text-xs text-muted-foreground">{v.descriptor}</span>
                      </button>
                    )
                  })}
                </div>
                <div>
                  <p className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Reading speed
                  </p>
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Reading speed">
                    {SPEEDS.map((s) => {
                      const selected = speed === s.value
                      return (
                        <button
                          key={s.value}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setSpeed(s.value)}
                          className={`h-9 rounded-full border px-3 py-1.5 text-xs font-medium transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                            selected
                              ? 'bg-neon/10 border-neon text-neon'
                              : 'border-border/70 text-muted-foreground'
                          }`}
                        >
                          {s.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* Background music — the owner's 5 licensed tracks, the same
                    catalog every creation mode offers. */}
                <div className="border-t border-border/60 pt-4">
                  <p className="mb-2 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    <Music className="h-3.5 w-3.5" aria-hidden="true" />
                    Background music
                  </p>
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Background music">
                    <button
                      type="button"
                      aria-pressed={music === 'none'}
                      onClick={() => setMusic('none')}
                      className={`h-9 rounded-full border px-3 py-1.5 text-xs font-medium transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                        music === 'none'
                          ? 'bg-neon/10 border-neon text-neon'
                          : 'border-border/70 text-muted-foreground'
                      }`}
                    >
                      No music
                    </button>
                    {MUSIC_LIBRARY.map((t) => {
                      const selected = music === t.id
                      return (
                        <button
                          key={t.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setMusic(t.id)}
                          className={`flex h-9 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                            selected
                              ? 'bg-neon/10 border-neon text-neon'
                              : 'border-border/70 text-muted-foreground'
                          }`}
                        >
                          {t.title}
                          <span
                            className={selected ? 'text-neon/70' : 'text-muted-foreground/70'}
                          >
                            {t.artist}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    Mixed under the narration (voice on top) — pick the mood, the autopilot handles
                    the fade.
                  </p>
                </div>
              </CardContent>
            </Card>
          )}

          {step === 3 && (
            <Card>
              <CardContent className="space-y-4 p-4 sm:p-6">
                <div>
                  <h3 className="text-lg font-semibold">How should it look?</h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    AI art or real photos — the video completes either way.
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  {/* AI images */}
                  <button
                    type="button"
                    aria-pressed={look === 'flow'}
                    onClick={() => setLook('flow')}
                    className={`flex min-h-[190px] flex-col items-start gap-3 rounded-lg border p-4 text-left transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                      look === 'flow' ? 'border-neon bg-neon/10' : 'border-border/70 bg-card'
                    }`}
                  >
                    <div className="flex w-full items-center gap-2.5">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-neon/30 bg-neon/10">
                        <WandSparkles className="h-5 w-5 text-neon" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1 text-sm font-bold">Auto · AI images</span>
                      <Badge variant="outline" className="shrink-0 border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
                        Recommended
                      </Badge>
                    </div>
                    <ul className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
                      <li className="flex items-start gap-2">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
                        AI-generated art for every scene
                      </li>
                      <li className="flex items-start gap-2">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
                        Strict AI mode — the video waits for the AI studio, never switches to real photos
                      </li>
                    </ul>
                    {/* Live AI-studio status pill */}
                    <div className="mt-auto pt-2">
                      {bridge === null || bridge.loginState === 'unknown' ? (
                        <span className="inline-flex items-center gap-2 rounded-full border border-border/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          Checking the AI studio…
                        </span>
                      ) : bridge.loginState === 'ready' ? (
                        <span className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-500">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                          AI studio connected
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-500">
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                          AI studio not connected — connect once, runs wait for it
                        </span>
                      )}
                    </div>
                  </button>

                  {/* Real photos — the merged "Google Images → Video.
                      Fully automatic." pipeline (owner request: the separate
                      page is hidden; the whole engine lives HERE now). */}
                  <button
                    type="button"
                    aria-pressed={look === 'search'}
                    onClick={() => setLook('search')}
                    className={`flex min-h-[190px] flex-col items-start gap-3 rounded-lg border p-4 text-left transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                      look === 'search' ? 'border-neon bg-neon/10' : 'border-border/70 bg-card'
                    }`}
                  >
                    <div className="flex w-full items-center gap-2.5">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-neon/30 bg-neon/10">
                        <Camera className="h-5 w-5 text-neon" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1 text-sm font-bold">Real photos · Google Images</span>
                      <Badge variant="outline" className="shrink-0 border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
                        Fully automatic
                      </Badge>
                    </div>
                    <ul className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
                      <li className="flex items-start gap-2">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
                        Real web photos matched to every scene — zero sign-in
                      </li>
                      <li className="flex items-start gap-2">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
                        Starts instantly and runs hands-off to the finished video
                      </li>
                    </ul>
                    <span className="mt-auto inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-500">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                      Always available
                    </span>
                  </button>
                </div>

                {/* One-time connect hint (only while actually paused — never
                    while the login state is still being probed) */}
                {bridge !== null &&
                  bridge.loginState !== 'ready' &&
                  bridge.loginState !== 'unknown' && (
                    <button
                      type="button"
                      onClick={() => onNavigate('flow')}
                      className="text-xs font-medium text-neon underline underline-offset-4 transition-colors hover:text-neon/80"
                    >
                      Connect the AI studio (one-time, ~2 min)
                    </button>
                  )}
              </CardContent>
            </Card>
          )}

          {step === 4 && (
            <div className="space-y-4">
              {/* Channel status */}
              <Card>
                <CardContent className="p-4 sm:p-6">
                  <div className="flex flex-wrap items-center gap-3">
                    <span
                      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border ${
                        channel?.connected
                          ? 'border-emerald-500/30 bg-emerald-500/10'
                          : 'border-amber-500/30 bg-amber-500/10'
                      }`}
                    >
                      {channel === null && channelError ? (
                        /* FIX 13: the check failed — honest error, not a forever-spinner */
                        <X className="h-5 w-5 text-amber-500" aria-hidden="true" />
                      ) : channel === null ? (
                        <Loader2 className="h-5 w-5 animate-spin text-neon" aria-hidden="true" />
                      ) : channel.connected ? (
                        <Check className="h-5 w-5 text-emerald-500" aria-hidden="true" />
                      ) : (
                        <Youtube className="h-5 w-5 text-amber-500" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <h3 className="text-sm font-semibold">YouTube channel</h3>
                      <p className="text-xs text-muted-foreground">
                        {channel === null
                          ? channelError
                            ? "Couldn't check your channel — connection unknown right now."
                            : 'Checking your channel…'
                          : channel.connected
                            ? `Channel: ${channel.channelTitle ?? 'your channel'} — videos upload automatically`
                            : 'Not connected — the video still gets made & saved to Projects; publish later any time'}
                      </p>
                    </div>
                    {channel === null && channelError && (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                        onClick={() => {
                          // FIX 13: reset + re-run the fetch (state changes in
                          // the event handler, never in an effect body).
                          setChannelError(false)
                          setChannelRetry((n) => n + 1)
                        }}
                      >
                        <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                        Retry
                      </Button>
                    )}
                    {channel !== null && !channel.connected && (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                        onClick={() => onNavigate('youtube')}
                      >
                        <Youtube className="mr-1.5 h-4 w-4" aria-hidden="true" />
                        Connect channel (optional)
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Time + privacy — only when the channel is connected (or
                  still loading). Without a channel there is nothing to
                  schedule: the video is made & saved to Projects instead. */}
              {channel?.connected === false ? (
                <Card className="border-neon/25 bg-neon/[0.04]">
                  <CardContent className="p-4 sm:p-6">
                    <h3 className="text-lg font-semibold">When should it go live?</h3>
                    <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                      No problem — this video will still be made end-to-end and saved to your{' '}
                      <span className="font-medium text-foreground">Projects</span>. Connect your
                      channel any time (one-time, ~2 minutes) and publish it from there, or come back
                      here for the next video — connected runs upload automatically.
                    </p>
                  </CardContent>
                </Card>
              ) : (
              <Card>
                <CardContent className="space-y-5 p-4 sm:p-6">
                  <div>
                    <h3 className="text-lg font-semibold">When should it go live?</h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                      The upload happens on its own — even after you close this tab.
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2" role="group" aria-label="Publish timing">
                    <button
                      type="button"
                      aria-pressed={asap}
                      onClick={() => chooseSchedule('asap')}
                      className={`h-11 rounded-full border px-4 text-sm font-medium transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                        asap ? 'bg-neon/10 border-neon text-neon' : 'border-border/70 text-muted-foreground'
                      }`}
                    >
                      ASAP (when ready)
                    </button>
                    <button
                      type="button"
                      aria-pressed={!asap}
                      onClick={() => chooseSchedule('pick')}
                      className={`h-11 rounded-full border px-4 text-sm font-medium transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                        !asap ? 'bg-neon/10 border-neon text-neon' : 'border-border/70 text-muted-foreground'
                      }`}
                    >
                      Pick date &amp; time
                    </button>
                  </div>

                  {!asap && (
                    <div className="space-y-4">
                      <div>
                        <label
                          htmlFor="wizard-when"
                          className="mb-2 block text-xs font-medium uppercase tracking-wider text-muted-foreground"
                        >
                          Upload date &amp; time
                        </label>
                        <input
                          id="wizard-when"
                          type="datetime-local"
                          value={whenLocal}
                          min={toLocalInputValue(new Date())}
                          onChange={(e) => setWhenLocal(e.target.value)}
                          aria-invalid={whenInvalid}
                          className="h-11 w-full max-w-xs rounded-lg border border-neon/20 bg-card px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40"
                        />
                        {whenInvalid && (
                          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-amber-500">
                            <span aria-live="polite">
                              That time is in the past — pick a future time so Next unlocks.
                            </span>
                            <button
                              type="button"
                              onClick={() => setWhenLocal(defaultWhenLocal())}
                              className="font-medium underline decoration-amber-500/40 underline-offset-2 transition-colors hover:text-foreground"
                            >
                              Use the next free slot
                            </button>
                          </p>
                        )}
                      </div>
                      <div>
                        <p className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                          Visibility
                        </p>
                        <div className="flex flex-wrap gap-2" role="group" aria-label="Video visibility">
                          {(Object.keys(PRIVACY_LABELS) as Privacy[]).map((p) => {
                            const selected = privacy === p
                            return (
                              <button
                                key={p}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => setPrivacy(p)}
                                className={`h-9 rounded-full border px-3 py-1.5 text-xs font-medium transition-all hover:border-neon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon/40 ${
                                  selected
                                    ? 'bg-neon/10 border-neon text-neon'
                                    : 'border-border/70 text-muted-foreground'
                                }`}
                              >
                                {PRIVACY_LABELS[p]}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </CardContent>
              </Card>
              )}
            </div>
          )}

          {step === 5 && (
            <div className="space-y-4">
              <Card>
                <CardContent className="space-y-4 p-4 sm:p-6">
                  <div>
                    <h3 className="text-lg font-semibold">One last look</h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                      Press start and walk away — everything below happens automatically.
                    </p>
                  </div>
                  <dl className="space-y-2.5 text-sm">
                    <div className="flex items-start justify-between gap-4 border-b border-border/60 pb-2.5">
                      <dt className="shrink-0 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        Script
                      </dt>
                      <dd className="min-w-0 text-right">
                        <span className="block truncate text-foreground">
                          {transcript.trim().slice(0, 80) || '—'}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {words.toLocaleString()} words · ~{minutes < 1 ? '<1' : Math.round(minutes)} min ·{' '}
                          {scriptMode === 'asis' ? 'as-is (verbatim)' : 'AI polish'}
                        </span>
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-2.5">
                      <dt className="shrink-0 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        Voice
                      </dt>
                      <dd className="text-right text-foreground">
                        {voiceName} · {SPEEDS.find((s) => s.value === speed)?.label.toLowerCase() ?? 'normal'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-2.5">
                      <dt className="shrink-0 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        Music
                      </dt>
                      <dd className="text-right text-foreground">
                        {music === 'none'
                          ? 'None'
                          : (() => {
                              const t = MUSIC_LIBRARY.find((m) => m.id === music)
                              return t ? `${t.title} · ${t.artist}` : music
                            })()}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-2.5">
                      <dt className="shrink-0 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        Look
                      </dt>
                      <dd className="text-right text-foreground">{lookLabel}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-2.5">
                      <dt className="shrink-0 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        Channel
                      </dt>
                      <dd className="text-right">
                        {channel === null ? (
                          channelError ? (
                            <span className="text-muted-foreground">Couldn&apos;t check</span>
                          ) : (
                            <span className="text-muted-foreground">Checking…</span>
                          )
                        ) : channel.connected ? (
                          <span className="text-emerald-500">
                            Connected · {channel.channelTitle ?? 'your channel'}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">
                            Not connected — video saves to Projects
                          </span>
                        )}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-4">
                      <dt className="shrink-0 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                        Schedule
                      </dt>
                      <dd className="text-right text-foreground">
                        {channel?.connected !== true
                          ? 'Made now · publish later from Projects'
                          : asap
                            ? 'ASAP (when ready)'
                            : `${formatWhen(new Date(whenLocal).getTime())} · ${PRIVACY_LABELS[privacy]}`}
                      </dd>
                    </div>
                  </dl>
                </CardContent>
              </Card>

              {/* Channel-not-connected — informational only, NEVER blocks the
                  run (owner request: the wizard must work without a channel;
                  the video lands in Projects and can be published later). */}
              {channel !== null && !channel.connected && (
                <Card className="border-neon/25 bg-neon/[0.04]">
                  <CardContent className="flex flex-wrap items-center gap-3 p-4">
                    <Youtube className="h-5 w-5 shrink-0 text-neon" aria-hidden="true" />
                    <p className="min-w-0 flex-1 text-sm leading-relaxed text-muted-foreground">
                      No channel connected — this video will be made and saved to your{' '}
                      <span className="font-medium text-foreground">Projects</span>. Connect your
                      channel (one-time, ~2 minutes) and future runs upload automatically.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11 border-neon/40 text-neon hover:bg-neon/10"
                      onClick={() => onNavigate('youtube')}
                    >
                      Connect channel
                    </Button>
                  </CardContent>
                </Card>
              )}

              {/* AI engine hint — the private engine makes overnight runs
                  independent of the bundled 300/day quota.
                  FIX 13: amber ONLY when the check SUCCEEDED and we KNOW the
                  provider is the bundled one — a failed check gets the
                  neutral card below instead of this misleading warning. */}
              {engineStatus === 'ok' && engineReady === false && (
                <Card className="border-amber-500/40 bg-amber-500/[0.06]">
                  <CardContent className="flex flex-wrap items-center gap-3 p-4">
                    <Cpu className="h-5 w-5 shrink-0 text-amber-500" aria-hidden="true" />
                    <p className="min-w-0 flex-1 text-sm text-amber-500">
                      AI engine: bundled provider only (300 calls/day). Connect your own free
                      Groq key first and overnight runs never touch that cap.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11 border-amber-500/40 text-amber-500 hover:bg-amber-500/10"
                      onClick={() => onNavigate('dashboard')}
                    >
                      Connect Groq
                    </Button>
                  </CardContent>
                </Card>
              )}

              {/* FIX 13: the engine check itself failed — a neutral line + a
                  Retry (never claim "bundled provider only" when we could not
                  actually look). */}
              {engineStatus === 'down' && (
                <Card className="border-border/60">
                  <CardContent className="flex flex-wrap items-center gap-3 p-4">
                    <Cpu className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <p className="min-w-0 flex-1 text-sm text-muted-foreground">
                      Couldn&apos;t check the AI engine — using the built-in engine for this run.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11"
                      onClick={() => {
                        // Event-handler state (never in an effect body) —
                        // reset + re-run the check.
                        setEngineStatus('unknown')
                        setEngineRetry((n) => n + 1)
                      }}
                    >
                      <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                      Retry
                    </Button>
                  </CardContent>
                </Card>
              )}

              {/* Inline start error (API failure) */}
              {startError && (
                <Card className="border-destructive/40 bg-destructive/[0.06]">
                  <CardContent className="p-4">
                    <p className="flex items-start gap-2.5 text-sm text-destructive">
                      <X className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      {startError}
                    </p>
                  </CardContent>
                </Card>
              )}

              {/* START — channel-independent: without a channel the video is
                  still made & saved to Projects (publish later). */}
              <Button
                type="button"
                size="lg"
                disabled={starting}
                onClick={() => void startAutopilot()}
                className="neon-glow h-12 w-full text-base font-semibold sm:w-auto sm:min-w-[260px]"
              >
                {starting ? (
                  <>
                    <Loader2 className="mr-2 h-5 w-5 animate-spin" aria-hidden="true" />
                    Starting…
                  </>
                ) : (
                  <>
                    <Play className="mr-2 h-5 w-5" aria-hidden="true" />
                    Start Autopilot
                  </>
                )}
              </Button>
            </div>
          )}
        </motion.div>
      </AnimatePresence>

      {/* Back / Next footer */}
      <div className="flex items-center justify-between gap-3 pt-1">
        <Button
          type="button"
          variant="outline"
          disabled={step === 1}
          onClick={goBack}
          className="h-11 border-neon/25 text-muted-foreground hover:bg-neon/5 hover:text-foreground"
        >
          <ArrowLeft className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Back
        </Button>
        {step < 5 && (
          <Button
            type="button"
            disabled={!canNext}
            onClick={goNext}
            className="neon-glow h-11"
          >
            Next
            <ArrowRight className="ml-1.5 h-4 w-4" aria-hidden="true" />
          </Button>
        )}
      </div>
    </section>
  )
}
