'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  BadgeCheck,
  CalendarClock,
  Check,
  ExternalLink,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Play,
  Search,
  Sparkles,
  Unplug,
  Youtube
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { formatMb } from '@/components/video-download-buttons'

/**
 * Publish-to-YouTube card (completion panel).
 *
 * Full automation chain, all server-side:
 *
 *   1. ⚡ AUTO SEO    — POST /api/youtube/seo turns the finished video's
 *                      narration script into a complete SEO pack (viral title,
 *                      description with ⏱ chapter timestamps computed from the
 *                      real duration, 15-20 tags, hashtags, category, thumbnail
 *                      text + background concept).
 *   2. ⚡ THUMBNAIL   — POST /api/youtube/thumbnail paints an AI background
 *                      (from the concept) and burns the giant outlined ALL-CAPS
 *                      text onto it → 1280×720 JPEG under the 2MB limit.
 *   3. SCHEDULE       — POST /api/youtube/schedule { …, thumbnailPath } → row
 *                      in SQLite → the background scheduler
 *                      (src/lib/youtube/scheduler.ts, started at server boot)
 *                      uploads at the chosen time SERVER-SIDE — the laptop can
 *                      be off. Channel connection needs ZERO setup: the user
 *                      pastes their channel link (public lookup shows which
 *                      channel it is), then either (a) zero-setup — 4 clicks
 *                      on Google's own OAuth Playground with their Google
 *                      account and one pasted key (NO Google Cloud Console,
 *                      no project, no bank card), or (b) 1-click Google
 *                      "Allow" when the app's own OAuth client is configured
 *                      (free, optional, admin-only). One "Allow" is Google's
 *                      security rule — only the channel owner can permit
 *                      uploads to a channel. After that the refresh token is
 *                      stored server-side and every future upload is
 *                      headless. The user never types a Client ID / Secret
 *                      (an advanced form exists as a fallback).
 *
 * Steps 1-2 need no credentials (content prep) — only the final upload does.
 */

interface YtSettings {
  connected: boolean
  appConfigured?: boolean
  authMode?: string
  channelId?: string
  channelTitle?: string
  channelUrl?: string
  handle?: string
  avatar?: string
  subscribers?: string
  googleEmail?: string
  defaultPrivacy?: string
}

/** Public channel info from POST /api/youtube/lookup (no login needed). */
interface ChannelInfo {
  channelId: string | null
  handle: string | null
  title: string
  avatar: string | null
  subscribers: string | null
  url: string
  source: 'api' | 'page' | 'parsed'
  note?: string
}

interface ScheduledRow {
  id: string
  videoJobId: string
  variant: string
  title: string
  status: string
  scheduledAt: string
  youtubeUrl?: string | null
  youtubeVideoId?: string | null
  error?: string | null
  attempts: number
  uploadedAt?: string | null
}

interface SeoPack {
  title: string
  description: string
  tags: string[]
  hashtags: string[]
  chapters: { time: string; label: string }[]
  categoryId: string
  thumbnailText: string
  thumbnailConcept: string
}

/** Zero-setup connect steps — Google's own OAuth Playground. No Google
 *  Cloud Console, no project, no bank card — only the user's Google
 *  account (one "Allow"), then one pasted key. */
const PLAYGROUND_STEPS: [string, string][] = [
  [
    'Open the OAuth Playground',
    "Google's own official page — the link above opens it in a new tab."
  ],
  [
    'Paste the scopes & press "Authorize APIs"',
    'In the "Input your own scopes" box (bottom-left of step 1), paste BOTH scopes shown below (one paste, space-separated), then press Authorize APIs.'
  ],
  [
    'Sign in & press "Allow"',
    'Choose the Google account that OWNS your channel — Google asks one time for permission (its security rule: only the owner can allow uploads).'
  ],
  [
    'Exchange & copy the key',
    'Press "Exchange authorization code for tokens", then copy the long value next to refresh_token — it starts with "1//".'
  ]
]

export function YoutubePublish({
  videoJobId,
  suggestedTitle,
  suggestedDescription,
  script,
  durationSeconds,
  originalSizeBytes
}: {
  videoJobId: string
  suggestedTitle: string
  suggestedDescription: string
  /** The finished video's narration script — input for the AI SEO pack. */
  script: string
  /** Real video duration in seconds — anchors the chapter timestamps. */
  durationSeconds?: number
  originalSizeBytes?: number
}) {
  const [settings, setSettings] = useState<YtSettings | null>(null)
  const [showConnect, setShowConnect] = useState(false)

  // ── one-click connect (channel URL + Google "Allow") ──
  const [channelInput, setChannelInput] = useState('')
  const [looking, setLooking] = useState(false)
  const [lookError, setLookError] = useState<string | null>(null)
  const [found, setFound] = useState<ChannelInfo | null>(null)
  const [authWaiting, setAuthWaiting] = useState(false)

  // ── advanced manual connect (tokens — escape hatch) ──
  const [showManual, setShowManual] = useState(false)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [refreshToken, setRefreshToken] = useState('')
  // zero-setup Playground key (paste-only connect — no Cloud Console)
  const [playgroundToken, setPlaygroundToken] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)

  const [title, setTitle] = useState(suggestedTitle.slice(0, 100))
  const [description, setDescription] = useState(suggestedDescription.slice(0, 4900))
  const [tags, setTags] = useState('')
  const [categoryId, setCategoryId] = useState('27')
  const [privacy, setPrivacy] = useState<'public' | 'unlisted' | 'private'>('public')
  const [variant, setVariant] = useState<'original' | 'compressed'>('original')
  const [when, setWhen] = useState('')
  const [scheduling, setScheduling] = useState(false)
  const [scheduleError, setScheduleError] = useState<string | null>(null)

  // ── AI SEO + viral thumbnail state ──
  const [seoPhase, setSeoPhase] = useState<'seo' | 'thumb' | null>(null)
  const [seoError, setSeoError] = useState<string | null>(null)
  const [seoSource, setSeoSource] = useState<'llm' | 'fallback' | null>(null)
  const [thumbText, setThumbText] = useState('')
  const [thumbConcept, setThumbConcept] = useState('')
  const [thumbUrl, setThumbUrl] = useState<string | null>(null)
  const [thumbPath, setThumbPath] = useState<string | null>(null)
  const [thumbBytes, setThumbBytes] = useState<number | null>(null)

  const [uploads, setUploads] = useState<ScheduledRow[]>([])
  const [compressedBytes, setCompressedBytes] = useState<number | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const mine = useCallback(
    (rows: ScheduledRow[]) => rows.filter((r) => r.videoJobId === videoJobId),
    [videoJobId]
  )

  const refresh = useCallback(async () => {
    try {
      const [sRes, uRes, cRes] = await Promise.all([
        fetch('/api/youtube/settings', { cache: 'no-store' }),
        fetch('/api/youtube/schedule', { cache: 'no-store' }),
        // offer the compressed variant as soon as it exists
        fetch(`/api/video/compress?jobId=${encodeURIComponent(videoJobId)}`, {
          cache: 'no-store'
        }).catch(() => null)
      ])
      if (sRes.ok) setSettings((await sRes.json()) as YtSettings)
      if (uRes.ok) {
        const data = (await uRes.json()) as { uploads: ScheduledRow[] }
        setUploads(data.uploads ?? [])
      }
      if (cRes && cRes.ok) {
        const c = (await cRes.json()) as { status?: string; outputSizeBytes?: number }
        setCompressedBytes(c.status === 'done' ? (c.outputSizeBytes ?? null) : null)
      } else {
        setCompressedBytes(null)
      }
    } catch {
      /* transient — the next poll retries */
    }
  }, [videoJobId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Poll while this video has pending/uploading work.
  const active = mine(uploads).some((r) => r.status === 'pending' || r.status === 'uploading')
  useEffect(() => {
    if (!active) {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
      return
    }
    pollRef.current ??= setInterval(() => void refresh(), 5000)
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
    }
  }, [active, refresh])

  // React to the OAuth landing tab: it postMessages as soon as the channel
  // is connected (or the sign-in failed / was cancelled).
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string; channelTitle?: string; mismatched?: boolean }
      if (data?.type === 'autotube-yt-connected') {
        setAuthWaiting(false)
        setShowConnect(false)
        void refresh()
      } else if (data?.type === 'autotube-yt-error') {
        setAuthWaiting(false)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [refresh])

  // While the Google tab is open, poll settings as a postMessage fallback
  // (popup messaging can be blocked in some embedded contexts).
  const connected = settings?.connected === true
  useEffect(() => {
    if (!authWaiting || connected) return
    const poll = setInterval(() => void refresh(), 2500)
    return () => clearInterval(poll)
  }, [authWaiting, connected, refresh])
  useEffect(() => {
    if (authWaiting && connected) setAuthWaiting(false)
  }, [authWaiting, connected])

  // ── AI actions ──

  /** Safe JSON fetch — a gateway/proxy timeout returns an HTML error page
   *  ("Unexpected token '<'"); turn that into a friendly message instead. */
  const fetchJsonSafe = useCallback(async (
    url: string,
    init?: RequestInit
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> => {
    const res = await fetch(url, init)
    const raw = await res.text()
    let data: Record<string, unknown> = {}
    const trimmed = raw.trim()
    if (trimmed.startsWith('<')) {
      throw new Error(
        'The request took too long and a proxy cut it off — press the button again (it usually works on retry).'
      )
    }
    try {
      data = trimmed ? (JSON.parse(trimmed) as Record<string, unknown>) : {}
    } catch {
      throw new Error('The server answered in an unexpected format — try again.')
    }
    return { ok: res.ok, status: res.status, data }
  }, [])

  /** 2-min overall deadline for one thumbnail generation (image gen can
   *  take 30-90s — the POST returns instantly, this polls the progress). */
  const THUMB_POLL_MS = 2500
  const THUMB_DEADLINE_MS = 3 * 60_000

  const generateThumbnail = useCallback(
    async (text: string, concept: string): Promise<void> => {
      const { data: start } = await fetchJsonSafe('/api/youtube/thumbnail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoJobId,
          text: text.trim(),
          concept: concept.trim()
        })
      })
      const version = (start as { version?: string }).version
      if (start.ok !== true || !version) {
        throw new Error((start as { error?: string }).error || 'Thumbnail generation failed to start.')
      }

      // Poll until done — every response is instant, no gateway timeouts.
      const deadline = Date.now() + THUMB_DEADLINE_MS
      for (;;) {
        await new Promise((r) => setTimeout(r, THUMB_POLL_MS))
        const { data: poll, ok: pollOk } = await fetchJsonSafe(
          `/api/youtube/thumbnail?jobId=${encodeURIComponent(videoJobId)}&v=${encodeURIComponent(version)}&status=1`
        )
        if (poll.pending === true) {
          if (Date.now() > deadline) {
            throw new Error('Thumbnail generation timed out — try again.')
          }
          continue
        }
        if (!pollOk || poll.ok !== true) {
          throw new Error((poll as { error?: string }).error || 'Thumbnail generation failed.')
        }
        const done = poll as { url?: string; path?: string; bytes?: number }
        if (!done.url || !done.path) {
          throw new Error('Thumbnail generation failed — missing file.')
        }
        setThumbUrl(done.url)
        setThumbPath(done.path)
        setThumbBytes(done.bytes ?? null)
        return
      }
    },
    [videoJobId, fetchJsonSafe]
  )

  const autoSeo = useCallback(async () => {
    if (seoPhase) return
    if (!script || script.trim().length < 50) {
      setSeoError('No narration script available for this video.')
      return
    }
    setSeoError(null)
    setSeoPhase('seo')
    let pack: SeoPack | null = null
    try {
      const { data, ok } = await fetchJsonSafe('/api/youtube/seo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ script: script.slice(0, 40_000), durationSeconds })
      })
      const seoData = data as { ok?: boolean; source?: 'llm' | 'fallback'; pack?: SeoPack; error?: string }
      if (!ok || seoData.ok !== true || !seoData.pack) {
        throw new Error(seoData.error || 'SEO generation failed.')
      }
      pack = seoData.pack
      setSeoSource(seoData.source ?? null)
      setTitle(pack.title.slice(0, 100))
      setDescription(pack.description.slice(0, 4900))
      setTags(pack.tags.join(', '))
      setCategoryId(pack.categoryId)
      setThumbText(pack.thumbnailText)
      setThumbConcept(pack.thumbnailConcept)
    } catch (err) {
      setSeoError(err instanceof Error ? err.message : 'SEO generation failed.')
      setSeoPhase(null)
      return
    }
    // thumbnail right after the pack (same click, honest progress)
    setSeoPhase('thumb')
    try {
      await generateThumbnail(pack.thumbnailText, pack.thumbnailConcept)
    } catch (err) {
      setSeoError(
        `${err instanceof Error ? err.message : 'Thumbnail generation failed.'} (SEO pack is still filled in — retry the thumbnail below.)`
      )
    } finally {
      setSeoPhase(null)
    }
  }, [seoPhase, script, durationSeconds, generateThumbnail, fetchJsonSafe])

  const regenerateThumbnail = useCallback(async () => {
    if (seoPhase) return
    setSeoError(null)
    setSeoPhase('thumb')
    try {
      await generateThumbnail(thumbText, thumbConcept)
    } catch (err) {
      setSeoError(err instanceof Error ? err.message : 'Thumbnail generation failed.')
    } finally {
      setSeoPhase(null)
    }
  }, [seoPhase, thumbText, thumbConcept, generateThumbnail])

  // ── channel connection ──

  /** Step 1 — identify the channel from PUBLIC data (no login). */
  const lookup = useCallback(async () => {
    if (looking) return
    const input = channelInput.trim()
    if (!input) {
      setLookError('Paste your channel link, @handle, or Channel ID first.')
      return
    }
    setLooking(true)
    setLookError(null)
    setFound(null)
    try {
      const res = await fetch('/api/youtube/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input })
      })
      const data = (await res.json()) as { ok?: boolean; channel?: ChannelInfo; error?: string }
      if (!res.ok || data.ok !== true || !data.channel) {
        throw new Error(data.error || 'Channel lookup failed.')
      }
      setFound(data.channel)
    } catch (err) {
      setLookError(err instanceof Error ? err.message : 'Channel lookup failed.')
    } finally {
      setLooking(false)
    }
  }, [looking, channelInput])

  /** Scroll the zero-setup key card into view (primary path when the app's
   *  own 1-click client is not configured). */
  const revealPlayground = useCallback(() => {
    requestAnimationFrame(() => {
      document.getElementById('yt-playground')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }, [])

  /** Step 2 — open Google's official "Allow" page (the ONLY manual step;
   *  required by Google so strangers can't upload to channels they don't
   *  own). The callback stores the refresh token — fully headless after. */
  const connectOneClick = useCallback(() => {
    if (!found) return
    // app not configured for 1-click → the zero-setup key path is primary
    // (the 1-click setup guide page stays out of sight entirely)
    if (settings?.appConfigured === false) {
      revealPlayground()
      return
    }
    const params = new URLSearchParams()
    if (found.channelId) params.set('channelId', found.channelId)
    if (found.title) params.set('channelTitle', found.title)
    if (found.handle) params.set('handle', found.handle)
    if (found.avatar) params.set('avatar', found.avatar)
    if (found.subscribers) params.set('subscribers', found.subscribers)
    if (found.url) params.set('channelUrl', found.url)
    const url = `/api/youtube/oauth/start${params.size ? `?${params.toString()}` : ''}`
    window.open(url, '_blank', 'noopener,noreferrer')
    setAuthWaiting(true)
  }, [found, settings?.appConfigured, revealPlayground])

  /** ZERO-SETUP connect — the refresh token from Google's own OAuth
   *  Playground (their Google account + one "Allow", nothing else). */
  const connectPlayground = useCallback(async () => {
    const token = playgroundToken.trim()
    if (!token) {
      setConnectError('Paste the Google key from step 4 first (it starts with "1//").')
      return
    }
    setConnecting(true)
    setConnectError(null)
    try {
      const res = await fetch('/api/youtube/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          refreshToken: token,
          ...(found?.url ? { channelUrl: found.url } : {}),
          ...(found?.handle ? { handle: found.handle } : {}),
          ...(found?.avatar ? { avatar: found.avatar } : {}),
          ...(found?.subscribers ? { subscribers: found.subscribers } : {})
        })
      })
      const data = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || data.ok === false) throw new Error(data.error || 'Verification failed.')
      setShowConnect(false)
      setPlaygroundToken('')
      await refresh()
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : 'Verification failed.')
    } finally {
      setConnecting(false)
    }
  }, [playgroundToken, found, refresh])

  /** Advanced fallback — paste tokens directly (for exotic setups). */
  const connectManual = useCallback(async () => {
    setConnecting(true)
    setConnectError(null)
    try {
      const res = await fetch('/api/youtube/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, clientSecret, refreshToken })
      })
      const data = (await res.json()) as { ok?: boolean; channelTitle?: string; error?: string }
      if (!res.ok || data.ok === false) throw new Error(data.error || 'Verification failed.')
      setShowConnect(false)
      setShowManual(false)
      setClientId('')
      setClientSecret('')
      setRefreshToken('')
      await refresh()
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : 'Verification failed.')
    } finally {
      setConnecting(false)
    }
  }, [clientId, clientSecret, refreshToken, refresh])

  const disconnect = useCallback(async () => {
    await fetch('/api/youtube/settings', { method: 'DELETE' }).catch(() => undefined)
    await refresh()
  }, [refresh])

  const schedule = useCallback(
    async (mode: 'now' | 'at') => {
      if (scheduling) return
      if (mode === 'at' && !when) {
        setScheduleError('Pick a date and time first.')
        return
      }
      setScheduling(true)
      setScheduleError(null)
      try {
        const res = await fetch('/api/youtube/schedule', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            videoJobId,
            variant,
            title,
            description,
            tags,
            privacy,
            categoryId,
            ...(thumbPath ? { thumbnailPath: thumbPath } : {}),
            ...(mode === 'at' ? { scheduledAt: new Date(when).toISOString() } : {})
          })
        })
        const data = (await res.json()) as { ok?: boolean; error?: string }
        if (!res.ok || data.ok === false) throw new Error(data.error || 'Scheduling failed.')
        await refresh()
      } catch (err) {
        setScheduleError(err instanceof Error ? err.message : 'Scheduling failed.')
      } finally {
        setScheduling(false)
      }
    },
    [scheduling, when, videoJobId, variant, title, description, tags, privacy, categoryId, thumbPath, refresh]
  )

  const cancel = useCallback(
    async (id: string) => {
      await fetch(`/api/youtube/schedule?id=${encodeURIComponent(id)}`, {
        method: 'DELETE'
      }).catch(() => undefined)
      await refresh()
    },
    [refresh]
  )

  const seoBusy = seoPhase !== null

  // Zero-setup connect card — Google's own OAuth Playground key. Rendered
  // as the PRIMARY path when the app's own 1-click client is not configured
  // (no Google Cloud Console, no project, no bank card — the setup guide
  // page never appears), and inside Advanced otherwise.
  const playgroundCard = (
    <div id="yt-playground" className="space-y-2.5 rounded-md border border-emerald-500/25 bg-emerald-500/[0.05] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500/10">
          <Sparkles className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
        </span>
        <p className="text-xs font-semibold">Zero-setup connect</p>
        <Badge
          variant="outline"
          className="border-emerald-500/25 bg-emerald-500/10 text-[10px] text-emerald-500"
        >
          no Cloud Console · no bank card
        </Badge>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        Uses Google&apos;s own official{' '}
        <a
          className="font-medium text-foreground underline"
          href="https://developers.google.com/oauthplayground"
          target="_blank"
          rel="noopener noreferrer"
        >
          OAuth Playground
          <ExternalLink className="ml-1 inline h-3 w-3 align-[-1px]" aria-hidden="true" />
        </a>{' '}
        — connect with only your Google account, one time.
      </p>
      <ol className="space-y-2 text-[11px] leading-relaxed text-muted-foreground">
        {PLAYGROUND_STEPS.map(([name, detail], i) => (
          <li key={name} className="flex gap-2">
            <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border text-[10px] tabular-nums">
              {i + 1}
            </span>
            <span>
              <span className="font-medium text-foreground">{name}</span> — {detail}
            </span>
          </li>
        ))}
      </ol>
      <p className="text-[11px] text-muted-foreground">
        Scopes to paste in step 2:{' '}
        <code
          className="cursor-pointer rounded bg-muted px-1.5 py-0.5 text-[10px] break-all"
          title="Click to select, then copy"
          onClick={(e) => {
            const range = document.createRange()
            range.selectNodeContents(e.currentTarget)
            const sel = window.getSelection()
            sel?.removeAllRanges()
            sel?.addRange(range)
          }}
        >
          https://www.googleapis.com/auth/youtube.upload
          https://www.googleapis.com/auth/youtube.force-ssl
        </code>
      </p>
      <div className="space-y-1">
        <Label htmlFor="yt-playground-token" className="text-xs">
          Google key <span className="text-muted-foreground">(from step 4)</span>
        </Label>
        <div className="flex gap-2">
          <Input
            id="yt-playground-token"
            type="password"
            value={playgroundToken}
            onChange={(e) => setPlaygroundToken(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void connectPlayground()
            }}
            placeholder="1//0g…"
            className="h-9 text-xs"
            autoComplete="off"
          />
          <Button
            type="button"
            size="sm"
            className="h-9 shrink-0"
            disabled={connecting || !playgroundToken.trim()}
            onClick={() => void connectPlayground()}
          >
            {connecting ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : null}
            Connect
          </Button>
        </div>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        The key works only for the Google account that created it — strangers can&apos;t use it for
        your channel.
      </p>
    </div>
  )

  return (
    <div className="space-y-3 rounded-lg border bg-background/60 p-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-red-500/10">
            <Youtube className="h-4 w-4 text-red-500" aria-hidden="true" />
          </span>
          <div>
            <h4 className="text-sm font-semibold">Publish to YouTube</h4>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {connected && settings?.avatar ? (
                 
                <img
                  src={settings.avatar}
                  alt=""
                  className="h-4 w-4 rounded-full object-cover"
                />
              ) : null}
              <span className="truncate">
                {connected
                  ? `${settings?.channelTitle || 'Channel connected'}${settings?.subscribers ? ` · ${settings.subscribers}` : ''}`
                  : 'AI SEO + thumbnail now · connect the channel to upload.'}
              </span>
            </p>
          </div>
        </div>
        {connected ? (
          <button
            type="button"
            onClick={() => void disconnect()}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
            Disconnect
          </button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            onClick={() => setShowConnect((v) => !v)}
            aria-expanded={showConnect}
          >
            {showConnect ? 'Close' : 'Connect channel'}
          </Button>
        )}
      </div>

      {/* Connect flow (not connected): channel URL → lookup → 1-click Allow */}
      {showConnect && !connected && (
        <div className="space-y-3 rounded-md border bg-muted/30 p-3">
          {authWaiting ? (
            <div className="space-y-2 rounded-md border bg-background/70 p-4 text-center" aria-live="polite">
              <div className="flex justify-center">
                <Loader2 className="h-5 w-5 animate-spin text-red-500" aria-hidden="true" />
              </div>
              <p className="text-sm font-medium">Waiting for Google…</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Press <span className="font-medium text-foreground">Allow</span> in the other tab — this card
                updates by itself when you do.
              </p>
              <button
                type="button"
                className="text-xs text-muted-foreground underline hover:text-foreground"
                onClick={() => setAuthWaiting(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <Label htmlFor="yt-channel-input" className="text-xs">
                  Channel URL or ID <span className="text-muted-foreground">(paste yours)</span>
                </Label>
                <div className="flex gap-2">
                  <Input
                    id="yt-channel-input"
                    value={channelInput}
                    onChange={(e) => setChannelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void lookup()
                    }}
                    placeholder="youtube.com/@YourChannel · @YourChannel · UCxxxxxxx…"
                    className="h-9 text-xs"
                    autoComplete="off"
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="h-9 shrink-0"
                    disabled={looking || !channelInput.trim()}
                    onClick={() => void lookup()}
                  >
                    {looking ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Search className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Find
                  </Button>
                </div>
              </div>

              {lookError && (
                <p className="flex items-start gap-1.5 text-xs leading-relaxed text-destructive" role="alert">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {lookError}
                </p>
              )}

              {found && (
                <div className="space-y-2.5 rounded-md border bg-background/70 p-3">
                  <div className="flex items-center gap-3">
                    {found.avatar ? (
                       
                      <img
                        src={found.avatar}
                        alt={`${found.title} channel avatar`}
                        className="h-10 w-10 shrink-0 rounded-full border object-cover"
                      />
                    ) : (
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-red-500/10">
                        <Youtube className="h-4 w-4 text-red-500" aria-hidden="true" />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{found.title}</p>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {[
                          found.handle ? `@${found.handle}` : null,
                          found.subscribers
                        ]
                          .filter(Boolean)
                          .join(' · ') || found.url}
                      </p>
                    </div>
                    {found.source !== 'parsed' && (
                      <Badge
                        variant="outline"
                        className="border-emerald-500/25 bg-emerald-500/10 text-[10px] text-emerald-500"
                      >
                        <BadgeCheck className="mr-1 h-3 w-3" aria-hidden="true" />
                        Found
                      </Badge>
                    )}
                  </div>
                  {found.note && (
                    <p className="text-[11px] leading-relaxed text-neon">{found.note}</p>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    className="h-9 w-full"
                    onClick={settings?.appConfigured === false ? revealPlayground : connectOneClick}
                  >
                    <ArrowRight className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    {settings?.appConfigured === false
                      ? 'Connect with a Google key — zero setup'
                      : 'Connect this channel — 1 click'}
                  </Button>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Google will ask <span className="font-medium text-foreground">one time</span> for permission —
                    press <span className="font-medium text-foreground">Allow</span> on your channel&apos;s account.
                    That single click is Google&apos;s security rule (no tool can upload to a channel without the
                    owner&apos;s one-time Allow). After this, uploads are 100% automatic — no sign-in ever again.
                  </p>
                </div>
              )}

              {/* ZERO-SETUP primary path — no Cloud Console, no bank card,
                  no setup guide page ever appears for the user */}
              {settings?.appConfigured === false && playgroundCard}

              {connectError && (
                <p className="flex items-start gap-1.5 text-xs leading-relaxed text-destructive" role="alert">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {connectError}
                </p>
              )}

              <details className="group">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                  <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                  Advanced — already have your own Client ID / Secret?
                </summary>
                <div className="mt-2 space-y-2">
                  {settings?.appConfigured !== false && playgroundCard}
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Only for users who already have their own OAuth pair (e.g. made for another
                    tool) — everyone else connects above without any setup.
                  </p>
                  <div className="space-y-2">
                    <div className="space-y-1">
                      <Label htmlFor="yt-client-id" className="text-xs">Client ID</Label>
                      <Input
                        id="yt-client-id"
                        value={clientId}
                        onChange={(e) => setClientId(e.target.value)}
                        placeholder="1234567890-abc.apps.googleusercontent.com"
                        className="h-9 text-xs"
                        autoComplete="off"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="yt-client-secret" className="text-xs">Client Secret</Label>
                      <Input
                        id="yt-client-secret"
                        type="password"
                        value={clientSecret}
                        onChange={(e) => setClientSecret(e.target.value)}
                        placeholder="GOCSPX-…"
                        className="h-9 text-xs"
                        autoComplete="off"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="yt-refresh" className="text-xs">Refresh Token</Label>
                      <Input
                        id="yt-refresh"
                        type="password"
                        value={refreshToken}
                        onChange={(e) => setRefreshToken(e.target.value)}
                        placeholder="1//0g…"
                        className="h-9 text-xs"
                        autoComplete="off"
                      />
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    className="h-9 w-full"
                    disabled={connecting || !clientId || !clientSecret || !refreshToken}
                    onClick={() => void connectManual()}
                  >
                    {connecting ? (
                      <>
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        Verifying…
                      </>
                    ) : (
                      'Save & Connect'
                    )}
                  </Button>
                </div>
              </details>

              <p className="text-[11px] text-muted-foreground">
                Stored on this server only — uploads stay automatic after restarts.
              </p>
            </>
          )}
        </div>
      )}

      {/* ── AI SEO + viral thumbnail (works before connecting) ── */}
      <div className="space-y-2.5 rounded-md border bg-muted/30 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h5 className="text-xs font-semibold">AI SEO &amp; thumbnail</h5>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              One click → viral title, description with ⏱ chapters, tags + custom 1280×720 thumbnail.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {seoSource === 'llm' && (
              <Badge variant="outline" className="border-emerald-500/25 bg-emerald-500/10 text-[10px] text-emerald-500">
                <Check className="mr-1 h-3 w-3" aria-hidden="true" />
                SEO pack
              </Badge>
            )}
            <Button
              type="button"
              size="sm"
              className="h-9"
              disabled={seoBusy || !script || script.trim().length < 50}
              onClick={() => void autoSeo()}
            >
              {seoPhase === 'seo' ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  Writing SEO…
                </>
              ) : seoPhase === 'thumb' ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  Painting thumbnail…
                </>
              ) : (
                <>
                  <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  Auto generate
                </>
              )}
            </Button>
          </div>
        </div>
        {seoError && (
          <p className="flex items-start gap-1.5 text-xs leading-relaxed text-destructive" role="alert">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {seoError}
          </p>
        )}
        {seoSource === 'fallback' && (
          <p className="text-[11px] text-neon">
            AI writer was busy — a basic pack was filled in locally. You can edit or retry.
          </p>
        )}

        {/* Thumbnail preview + regenerate */}
        {(thumbUrl || seoPhase === 'thumb') && (
          <div className="space-y-2">
            {thumbUrl ? (
              <img
                src={thumbUrl}
                alt="AI-generated viral thumbnail preview"
                className="aspect-video w-full rounded-md border object-cover"
              />
            ) : (
              <div className="flex aspect-video w-full items-center justify-center rounded-md border bg-muted/50">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <ImageIcon className="h-4 w-4" aria-hidden="true" />
                  Painting your thumbnail…
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <Label htmlFor="yt-thumb-text" className="text-xs">
                  Thumbnail text <span className="text-muted-foreground">(edit + regenerate)</span>
                </Label>
                <Input
                  id="yt-thumb-text"
                  value={thumbText}
                  maxLength={40}
                  onChange={(e) => setThumbText(e.target.value.toUpperCase())}
                  className="h-9 text-sm"
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9"
                disabled={seoBusy || !thumbText.trim()}
                onClick={() => void regenerateThumbnail()}
              >
                <ImageIcon className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Regenerate
              </Button>
            </div>
            {thumbBytes ? (
              <p className="text-[11px] text-muted-foreground">
                1280×720 · {(thumbBytes / 1024).toFixed(0)}KB · uploaded with the video
              </p>
            ) : null}
          </div>
        )}
      </div>

      {/* ── Publish form (fields editable; buttons need a connected channel) ── */}
      <div className="space-y-2.5">
        <div className="space-y-1">
          <Label htmlFor="yt-title" className="text-xs">Title</Label>
          <Input
            id="yt-title"
            value={title}
            maxLength={100}
            onChange={(e) => setTitle(e.target.value)}
            className="h-9 text-sm"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="yt-desc" className="text-xs">
            Description <span className="text-muted-foreground">(chapters auto-timestamped)</span>
          </Label>
          <Textarea
            id="yt-desc"
            value={description}
            rows={4}
            maxLength={4900}
            onChange={(e) => setDescription(e.target.value)}
            className="text-sm"
          />
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="yt-privacy" className="text-xs">Visibility</Label>
            <select
              id="yt-privacy"
              value={privacy}
              onChange={(e) => setPrivacy(e.target.value as 'public' | 'unlisted' | 'private')}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="public">Public</option>
              <option value="unlisted">Unlisted</option>
              <option value="private">Private</option>
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="yt-variant" className="text-xs">File</Label>
            <select
              id="yt-variant"
              value={variant}
              onChange={(e) => setVariant(e.target.value as 'original' | 'compressed')}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="original">
                Original{originalSizeBytes ? ` · ${formatMb(originalSizeBytes)}` : ''}
              </option>
              {compressedBytes ? (
                <option value="compressed">Compressed · {formatMb(compressedBytes)}</option>
              ) : null}
            </select>
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor="yt-tags" className="text-xs">
            Tags <span className="text-muted-foreground">(comma separated)</span>
          </Label>
          <Input
            id="yt-tags"
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            placeholder="documentary, nature, story"
            className="h-9 text-sm"
          />
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="yt-when" className="text-xs">Upload at</Label>
            <Input
              id="yt-when"
              type="datetime-local"
              value={when}
              onChange={(e) => setWhen(e.target.value)}
              className="h-9 text-sm"
            />
          </div>
          <div className="flex items-end gap-2">
            <Button
              type="button"
              size="sm"
              className="h-9 flex-1"
              disabled={scheduling || !connected || !title.trim()}
              onClick={() => void schedule('now')}
            >
              <Play className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Upload now
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 flex-1"
              disabled={scheduling || !connected || !when || !title.trim()}
              onClick={() => void schedule('at')}
            >
              <CalendarClock className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Schedule
            </Button>
          </div>
        </div>
        {!connected && (
          <p className="text-[11px] text-muted-foreground">
            Connect your channel above to enable uploading — everything else is ready.
          </p>
        )}
        {scheduleError && (
          <p className="flex items-start gap-1.5 text-xs leading-relaxed text-destructive" role="alert">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {scheduleError}
          </p>
        )}
        <p className="text-[11px] text-muted-foreground">
          Uploads run on the server — your laptop can be off. ~6 uploads/day (Google quota).
        </p>
      </div>

      {/* This video's scheduled uploads */}
      {mine(uploads).length > 0 && (
        <div className="space-y-1.5" aria-live="polite">
          {mine(uploads).map((row) => (
            <ScheduledRowView key={row.id} row={row} onCancel={() => void cancel(row.id)} />
          ))}
        </div>
      )}
    </div>
  )
}

function ScheduledRowView({ row, onCancel }: { row: ScheduledRow; onCancel: () => void }) {
  const status = row.status
  const when = new Date(row.scheduledAt)
  const whenLabel = when.getTime() - Date.now() > 60_000 ? when.toLocaleString() : 'soon'

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {status === 'done' ? (
          <Badge variant="outline" className="border-emerald-500/25 bg-emerald-500/10 text-[10px] text-emerald-500">
            <Check className="mr-1 h-3 w-3" aria-hidden="true" />
            Published
          </Badge>
        ) : status === 'uploading' ? (
          <Badge variant="outline" className="border-neon/25 bg-neon/10 text-[10px] text-neon">
            <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
            Uploading
          </Badge>
        ) : status === 'error' ? (
          <Badge variant="outline" className="border-red-500/25 bg-red-500/10 text-[10px] text-red-500">
            <AlertCircle className="mr-1 h-3 w-3" aria-hidden="true" />
            Failed
          </Badge>
        ) : status === 'canceled' ? (
          <Badge variant="outline" className="text-[10px] text-muted-foreground">Canceled</Badge>
        ) : (
          <Badge variant="outline" className="border-primary/25 bg-primary/10 text-[10px] text-primary">
            <CalendarClock className="mr-1 h-3 w-3" aria-hidden="true" />
            Scheduled
          </Badge>
        )}
        <span className="max-w-[16rem] truncate font-medium">{row.title}</span>
        {status === 'pending' && <span className="text-muted-foreground">· {whenLabel}</span>}
        {row.error && (
          <span className="text-destructive" title={row.error}>
            · {row.error.slice(0, 60)}
            {row.error.length > 60 ? '…' : ''}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        {status === 'done' && row.youtubeUrl && (
          <a
            href={row.youtubeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 font-medium text-red-500 hover:underline"
          >
            Watch <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>
        )}
        {(status === 'pending' || status === 'error') && row.attempts < 5 && status === 'pending' && (
          <button
            type="button"
            onClick={onCancel}
            className="text-muted-foreground hover:text-foreground"
          >
            Cancel
          </button>
        )}
      </div>
    </div>
  )
}
