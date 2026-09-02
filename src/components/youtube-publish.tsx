'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  CalendarClock,
  Check,
  ExternalLink,
  Loader2,
  Play,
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
 * One-time channel connection (Client ID + Secret + Refresh Token — steps in
 * the collapsible guide), then every future upload is headless:
 *
 *   POST /api/youtube/schedule { videoJobId, …, scheduledAt? }
 *     → row persisted in SQLite
 *     → the background scheduler (src/lib/youtube/scheduler.ts, started at
 *       server boot via instrumentation) uploads at the scheduled time
 *       SERVER-SIDE — the laptop can be off.
 *
 * This component only renders the form and polls
 * GET /api/youtube/schedule for live status. All real work is server-side.
 */

interface YtSettings {
  connected: boolean
  channelId?: string
  channelTitle?: string
  defaultPrivacy?: string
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

const STEPS: [string, string][] = [
  [
    'console.cloud.google.com',
    'New project → APIs → enable "YouTube Data API v3".'
  ],
  [
    'OAuth consent screen',
    'External → add your Google account as a test user.'
  ],
  [
    'Create OAuth client (Desktop app)',
    'Copy the Client ID and Client Secret.'
  ],
  [
    'developers.google.com/oauthplayground',
    'Gear → "Use your own OAuth credentials" → paste ID + Secret → scope "youtube.upload" + "youtube.force-ssl" → Authorize → Exchange → copy the Refresh Token.'
  ]
]

export function YoutubePublish({
  videoJobId,
  suggestedTitle,
  suggestedDescription,
  originalSizeBytes
}: {
  videoJobId: string
  suggestedTitle: string
  suggestedDescription: string
  originalSizeBytes?: number
}) {
  const [settings, setSettings] = useState<YtSettings | null>(null)
  const [showConnect, setShowConnect] = useState(false)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [refreshToken, setRefreshToken] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)

  const [title, setTitle] = useState(suggestedTitle.slice(0, 100))
  const [description, setDescription] = useState(suggestedDescription.slice(0, 4900))
  const [tags, setTags] = useState('')
  const [privacy, setPrivacy] = useState<'public' | 'unlisted' | 'private'>('public')
  const [variant, setVariant] = useState<'original' | 'compressed'>('original')
  const [when, setWhen] = useState('')
  const [scheduling, setScheduling] = useState(false)
  const [scheduleError, setScheduleError] = useState<string | null>(null)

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

  const connect = useCallback(async () => {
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
    [scheduling, when, videoJobId, variant, title, description, tags, privacy, refresh]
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

  const connected = settings?.connected === true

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
            <p className="text-xs text-muted-foreground">
              {connected
                ? settings?.channelTitle || 'Channel connected'
                : 'Schedule an automatic upload to your channel.'}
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

      {/* Connect form (not connected) */}
      {showConnect && !connected && (
        <div className="space-y-3 rounded-md border bg-muted/30 p-3">
          <details className="group">
            <summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground hover:text-foreground">
              How to get these 3 values — one-time, ~5 minutes →
            </summary>
            <ol className="mt-2 space-y-2 text-xs leading-relaxed text-muted-foreground">
              {STEPS.map(([name, detail], i) => (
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
          </details>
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
            onClick={() => void connect()}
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
          {connectError && (
            <p className="flex items-start gap-1.5 text-xs leading-relaxed text-destructive" role="alert">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {connectError}
            </p>
          )}
          <p className="text-[11px] text-muted-foreground">
            Stored on this server only — uploads stay automatic after restarts.
          </p>
        </div>
      )}

      {/* Schedule form (connected) */}
      {connected && (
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
              Description <span className="text-muted-foreground">(optional)</span>
            </Label>
            <Textarea
              id="yt-desc"
              value={description}
              rows={2}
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
              Tags <span className="text-muted-foreground">(comma separated, optional)</span>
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
                disabled={scheduling || !title.trim()}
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
                disabled={scheduling || !when || !title.trim()}
                onClick={() => void schedule('at')}
              >
                <CalendarClock className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Schedule
              </Button>
            </div>
          </div>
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
      )}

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
          <Badge variant="outline" className="border-amber-500/25 bg-amber-500/10 text-[10px] text-amber-500">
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
