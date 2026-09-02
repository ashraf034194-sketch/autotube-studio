'use client'

import { useCallback, useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import {
  ArrowRight,
  BadgeCheck,
  CalendarClock,
  Check,
  ExternalLink,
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/hooks/use-toast'

/** Connection status from GET /api/youtube/settings. */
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

// BOTH scopes in ONE paste (space-separated — the Playground accepts that):
//   youtube.upload    → videos.insert (the actual upload)
//   youtube.force-ssl → channel read (name/avatar on the connect card) + thumbnails
const YOUTUBE_SCOPE =
  'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl'

const PLAYGROUND_STEPS: [string, string][] = [
  [
    'Open the OAuth Playground',
    "Google's own official page — the button below opens it in a new tab."
  ],
  [
    'Paste the scopes & press "Authorize APIs"',
    'In the "Input your own scopes" box (bottom-left of step 1), paste BOTH scopes the Copy button gives you (one paste, space-separated), then press Authorize APIs.'
  ],
  [
    'Sign in & press "Allow"',
    'Choose the Google account that OWNS your channel — Google asks one time for permission (its security rule: only the owner can allow uploads).'
  ],
  [
    'Exchange & copy the key',
    'Press "Exchange authorization code for tokens" (Playground step 2, left side). The right panel then shows JSON. Copy ONLY the value next to refresh_token — it starts with "1//". Do NOT copy access_token (starts with "ya29.") — that one expires in 1 hour.'
  ],
  [
    'Come back here & paste it',
    "Ignore Playground's own Step 3 (Configure request) — you don't need it. Switch back to this tab, paste the key in the box below and press \"Connect my channel\"."
  ]
]

function fmtWhen(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return iso
  }
}

export function YoutubeView() {
  const { toast } = useToast()

  const [settings, setSettings] = useState<YtSettings | null>(null)
  const [uploads, setUploads] = useState<ScheduledRow[]>([])

  // ── one-click connect (channel URL + Google "Allow") ──
  const [channelInput, setChannelInput] = useState('')
  const [looking, setLooking] = useState(false)
  const [lookError, setLookError] = useState<string | null>(null)
  const [found, setFound] = useState<ChannelInfo | null>(null)
  const [authWaiting, setAuthWaiting] = useState(false)

  // ── zero-setup Playground key (paste-only connect) ──
  const [playgroundToken, setPlaygroundToken] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [sRes, uRes] = await Promise.all([
        fetch('/api/youtube/settings', { cache: 'no-store' }),
        fetch('/api/youtube/schedule', { cache: 'no-store' })
      ])
      if (sRes.ok) setSettings((await sRes.json()) as YtSettings)
      if (uRes.ok) {
        const data = (await uRes.json()) as { uploads?: ScheduledRow[] }
        setUploads(data.uploads ?? [])
      }
    } catch {
      /* transient — next poll retries */
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Poll while any upload is pending/uploading (live status updates).
  const activeUpload = uploads.some((r) => r.status === 'pending' || r.status === 'uploading')
  useEffect(() => {
    if (!activeUpload) return
    const id = setInterval(() => void refresh(), 5000)
    return () => clearInterval(id)
  }, [activeUpload, refresh])

  // OAuth landing tab signals success/failure via postMessage.
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string }
      if (data?.type === 'autotube-yt-connected') {
        setAuthWaiting(false)
        void refresh()
        toast({ title: 'Channel connected', description: 'Uploads are now one click away.' })
      } else if (data?.type === 'autotube-yt-error') {
        setAuthWaiting(false)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [refresh, toast])

  // Fallback poll while the Google tab is open.
  const connected = settings?.connected === true
  useEffect(() => {
    if (!authWaiting || connected) return
    const id = setInterval(() => void refresh(), 2500)
    return () => clearInterval(id)
  }, [authWaiting, connected, refresh])
  useEffect(() => {
    if (authWaiting && connected) setAuthWaiting(false)
  }, [authWaiting, connected])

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

  /** Step 2 — open Google's official "Allow" page (only when the app's own
   *  1-click client is configured). */
  const connectOneClick = useCallback(() => {
    if (!found) return
    if (settings?.appConfigured === false) {
      requestAnimationFrame(() => {
        document.getElementById('yt-playground-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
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
  }, [found, settings?.appConfigured])

  /** ZERO-SETUP connect — refresh token from Google's own Playground. */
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
      const data = (await res.json()) as { ok?: boolean; error?: string; scopeLimited?: boolean }
      if (!res.ok || data.ok === false) throw new Error(data.error || 'Verification failed.')
      setPlaygroundToken('')
      await refresh()
      toast({
        title: 'Channel connected',
        description: data.scopeLimited
          ? 'Key verified — uploads are ready. (Upload-only key: channel name shown from your lookup.)'
          : 'Your channel is ready for uploads.'
      })
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : 'Verification failed.')
    } finally {
      setConnecting(false)
    }
  }, [playgroundToken, found, refresh, toast])

  const disconnect = useCallback(async () => {
    await fetch('/api/youtube/settings', { method: 'DELETE' }).catch(() => undefined)
    await refresh()
    toast({ title: 'Channel disconnected', description: 'Scheduled uploads will not run now.' })
  }, [refresh, toast])

  const authModeLabel =
    settings?.authMode === 'playground'
      ? 'Zero-setup key'
      : settings?.authMode === 'manual'
        ? 'App / manual key'
        : settings?.authMode === 'oauth'
          ? 'One-click Google sign-in'
          : '—'

  return (
    <div className="space-y-6">
      {/* Header */}
      <motion.header
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
      >
        <Badge variant="outline" className="mb-3 border-neon/30 bg-neon/10 text-neon">
          <Youtube className="mr-1 h-3 w-3" aria-hidden="true" />
          One-time setup · uploads run themselves
        </Badge>
        <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
          YouTube <span className="neon-text">Channel Connection</span>
        </h2>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
          Connect your channel once. After that, every finished video can be published with auto
          SEO, a viral thumbnail and scheduled uploads — straight from the server, even when your
          laptop is off.
        </p>
      </motion.header>

      {/* ── Connected state ── */}
      {connected && settings && (
        <motion.section
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
          aria-label="Connected channel"
        >
          <Card className="border-emerald-500/25 bg-emerald-500/[0.04]">
            <CardContent className="flex flex-wrap items-center gap-4 p-4 sm:p-6">
              {settings.avatar ? (
                <img
                  src={settings.avatar}
                  alt={`${settings.channelTitle ?? 'Channel'} avatar`}
                  className="h-16 w-16 shrink-0 rounded-full border-2 border-emerald-500/40 object-cover"
                />
              ) : (
                <span className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full border-2 border-emerald-500/40 bg-card">
                  <Youtube className="h-7 w-7 text-emerald-500" aria-hidden="true" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-base font-semibold">
                  <span className="truncate">{settings.channelTitle ?? 'Your channel'}</span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-500">
                    <BadgeCheck className="h-3 w-3" aria-hidden="true" />
                    Connected
                  </span>
                </p>
                <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {settings.subscribers && <span>{settings.subscribers} subscribers</span>}
                  {settings.handle && <span className="text-neon">{settings.handle}</span>}
                  {settings.googleEmail && <span>{settings.googleEmail}</span>}
                  <span>Key type: {authModeLabel}</span>
                </p>
                {settings.channelUrl && (
                  <a
                    href={settings.channelUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-neon hover:underline"
                  >
                    Open channel <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={disconnect}
                className="h-9 border-destructive/40 text-destructive hover:bg-destructive/10"
              >
                <Unplug className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Disconnect
              </Button>
            </CardContent>
          </Card>
        </motion.section>
      )}

      {/* ── Connect flow ── */}
      {!connected && (
        <motion.section
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.05 }}
          aria-label="Connect your channel"
          className="grid gap-4 lg:grid-cols-2"
        >
          {/* Step 1: find the channel */}
          <Card>
            <CardHeader className="pb-4">
              <CardTitle className="flex items-center gap-2 text-base">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-neon/25 bg-neon/10 text-xs font-bold text-neon">
                  1
                </span>
                Find your channel
              </CardTitle>
              <CardDescription>
                Paste your channel link, @handle or Channel ID — public data only, no login.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="yt-channel-input" className="sr-only">
                  Channel link, handle or ID
                </Label>
                <Input
                  id="yt-channel-input"
                  value={channelInput}
                  onChange={(e) => setChannelInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void lookup()
                  }}
                  placeholder="youtube.com/@yourchannel · @yourchannel · UC…"
                  className="h-11"
                  disabled={looking}
                />
              </div>
              <Button
                type="button"
                onClick={() => void lookup()}
                disabled={looking}
                className="neon-glow h-11 w-full"
              >
                {looking ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Search className="mr-2 h-4 w-4" aria-hidden="true" />
                )}
                {looking ? 'Looking up…' : 'Find channel'}
              </Button>
              {lookError && (
                <p className="text-xs text-destructive" role="alert">
                  {lookError}
                </p>
              )}
              {found && (
                <div className="flex items-center gap-3 rounded-lg border border-neon/30 bg-neon/[0.05] p-3">
                  {found.avatar ? (
                    <img
                      src={found.avatar}
                      alt={`${found.title} avatar`}
                      className="h-10 w-10 shrink-0 rounded-full border border-neon/30 object-cover"
                    />
                  ) : (
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border bg-card">
                      <Youtube className="h-5 w-5 text-neon" aria-hidden="true" />
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{found.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {found.subscribers ? `${found.subscribers} subscribers · ` : ''}
                      {found.handle ?? found.channelId ?? found.url}
                    </p>
                  </div>
                  <Check className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden="true" />
                </div>
              )}
            </CardContent>
          </Card>

          {/* Step 2: allow uploads */}
          <Card>
            <CardHeader className="pb-4">
              <CardTitle className="flex items-center gap-2 text-base">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-neon/25 bg-neon/10 text-xs font-bold text-neon">
                  2
                </span>
                Allow uploads — once
              </CardTitle>
              <CardDescription>
                Google&apos;s security rule: only the channel owner can allow uploads. One
                &quot;Allow&quot; with your Google account, then everything is automatic.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Button
                type="button"
                onClick={connectOneClick}
                disabled={!found || authWaiting}
                className="neon-glow h-11 w-full"
              >
                {authWaiting ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Youtube className="mr-2 h-4 w-4" aria-hidden="true" />
                )}
                {authWaiting ? 'Waiting for Google…' : 'Connect this channel'}
              </Button>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {!found
                  ? 'Find your channel first — step 1.'
                  : settings?.appConfigured === false
                    ? 'One-click is not enabled on this server yet — the zero-setup key below works right now with just your Google account.'
                    : 'Opens Google\u2019s official consent page — pick the account that owns the channel and press Allow.'}
              </p>
              {authWaiting && (
                <p className="text-xs text-neon" role="status">
                  Google tab open — finish there, this page updates itself.
                </p>
              )}
            </CardContent>
          </Card>
        </motion.section>
      )}

      {/* ── Zero-setup Playground card (primary when 1-click not configured) ── */}
      {!connected && settings?.appConfigured === false && (
        <motion.section
          id="yt-playground-card"
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.1 }}
          aria-label="Zero-setup connect with Google's OAuth Playground"
        >
          <Card className="border-emerald-500/25 bg-emerald-500/[0.04]">
            <CardHeader className="pb-4">
              <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                <Sparkles className="h-4 w-4 text-emerald-500" aria-hidden="true" />
                Zero-setup connect — no Cloud Console, no bank card
              </CardTitle>
              <CardDescription>
                Google&apos;s own OAuth Playground, your Google account, one pasted key. Nothing
                else.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="h-10"
                  onClick={() =>
                    window.open('https://developers.google.com/oauthplayground', '_blank', 'noopener,noreferrer')
                  }
                >
                  <ExternalLink className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Open OAuth Playground
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="h-10 font-mono text-xs text-neon"
                  onClick={() => {
                    void navigator.clipboard?.writeText(YOUTUBE_SCOPE)
                    toast({ title: 'Scope copied', description: 'Paste it into the Playground.' })
                  }}
                >
                  <KeyRound className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  Copy scope
                </Button>
              </div>
              <ol className="space-y-2">
                {PLAYGROUND_STEPS.map(([title, body], i) => (
                  <li key={title} className="flex gap-3 rounded-lg border bg-background/60 p-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-[11px] font-semibold text-emerald-500">
                      {i + 1}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{title}</p>
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{body}</p>
                    </div>
                  </li>
                ))}
              </ol>
              <div className="rounded-lg border bg-background/60 p-3">
                <p className="mb-2 text-xs font-semibold text-emerald-500">
                  What you&apos;ll see after step 4 — copy the highlighted line&apos;s value:
                </p>
                <pre className="scrollbar-thin overflow-x-auto rounded-md bg-black/40 p-3 font-mono text-[11px] leading-relaxed">
                  <code>
                    <span className="text-muted-foreground">{`{
  "access_token": `}</span>
                    <span className="text-red-400/80">{`"ya29.a0AdMD6…"`}</span>
                    <span className="text-red-400/60">{`  ← DON'T copy (expires in 1 hour)`}</span>
                    {`
`}
                    <span className="text-muted-foreground">{`  "refresh_token": `}</span>
                    <span className="rounded bg-emerald-500/20 px-0.5 font-bold text-emerald-400">{`"1//04Er9pkK390UYCgYIARAAGAQ…"`}</span>
                    <span className="font-bold text-emerald-500">{`  ← COPY THIS ONE ✋`}</span>
                    <span className="text-muted-foreground">{`
  "token_type": "Bearer",
  "scope": "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl"
}`}</span>
                  </code>
                </pre>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="yt-playground-key" className="text-xs text-muted-foreground">
                  Paste the key (starts with &quot;1//&quot;)
                </Label>
                <Input
                  id="yt-playground-key"
                  type="password"
                  autoComplete="off"
                  value={playgroundToken}
                  onChange={(e) => setPlaygroundToken(e.target.value)}
                  placeholder="1//0g…"
                  className="h-11"
                />
              </div>
              {connectError && (
                <p className="text-xs text-destructive" role="alert">
                  {connectError}
                </p>
              )}
              <Button
                type="button"
                onClick={() => void connectPlayground()}
                disabled={connecting}
                className="neon-glow h-11 w-full"
              >
                {connecting ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <BadgeCheck className="mr-2 h-4 w-4" aria-hidden="true" />
                )}
                {connecting ? 'Verifying with Google…' : 'Connect my channel'}
              </Button>
            </CardContent>
          </Card>
        </motion.section>
      )}

      {/* ── Scheduled uploads ── */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.15 }}
        aria-labelledby="uploads-heading"
      >
        <h3 id="uploads-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Scheduled uploads
        </h3>
        <Card>
          <CardContent className="p-0">
            {uploads.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted-foreground">
                Nothing scheduled yet. When you finish a video, its publish card schedules uploads
                here.
              </p>
            ) : (
              <ul className="max-h-96 divide-y overflow-y-auto scrollbar-thin">
                {uploads.map((row) => (
                  <li key={row.id} className="flex flex-wrap items-center gap-3 p-4">
                    <CalendarClock className="h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{row.title}</p>
                      <p className="text-xs text-muted-foreground">
                        {row.status === 'done'
                          ? `Uploaded ${row.uploadedAt ? fmtWhen(row.uploadedAt) : ''}`
                          : row.status === 'uploading'
                            ? 'Uploading now…'
                            : row.status === 'error'
                              ? (row.error ?? 'Failed')
                              : row.status === 'canceled'
                                ? 'Canceled'
                                : `Scheduled for ${fmtWhen(row.scheduledAt)}`}
                        {row.attempts > 1 && row.status !== 'done' && ` · attempt ${row.attempts}`}
                      </p>
                    </div>
                    {row.youtubeUrl ? (
                      <a
                        href={row.youtubeUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-neon hover:underline"
                      >
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        Watch
                      </a>
                    ) : (
                      <Badge
                        variant="outline"
                        className={
                          row.status === 'done'
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                            : row.status === 'error'
                              ? 'border-destructive/30 bg-destructive/10 text-destructive'
                              : row.status === 'uploading'
                                ? 'border-neon/30 bg-neon/10 text-neon'
                                : row.status === 'canceled'
                                  ? 'border-muted-foreground/30 text-muted-foreground'
                                  : 'border-neon/25 text-neon'
                        }
                      >
                        {row.status}
                      </Badge>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </motion.section>

      {/* ── How it works ── */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.2 }}
        aria-labelledby="how-heading"
      >
        <h3 id="how-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          How publishing works
        </h3>
        <div className="grid gap-4 sm:grid-cols-3">
          {[
            {
              icon: Sparkles,
              title: 'Auto SEO',
              body: 'From your narration script: viral title, description with real chapter timestamps, 18+ tags and hashtags.'
            },
            {
              icon: Youtube,
              title: 'Viral thumbnail',
              body: 'AI-painted background with giant outlined ALL-CAPS text — 1280×720, under the 2 MB limit.'
            },
            {
              icon: CalendarClock,
              title: 'Server-side uploads',
              body: 'Scheduled rows live in the database; a background scheduler uploads them even with your laptop off.'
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
        <p className="mt-4 flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
          <ArrowRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-neon" aria-hidden="true" />
          Videos are published from the studio pages — when a run finishes, its completion panel
          has the full publish card with title, description, tags, thumbnail and scheduling.
        </p>
      </motion.section>
    </div>
  )
}
