'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Download, Loader2, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'

/**
 * Final-video download pair.
 *
 * - Download Original: the existing full-quality download
 *   (`GET /api/video/download?jobId=<id>`) — unchanged behavior.
 * - Download Compressed: POST /api/video/compress { jobId } → poll
 *   GET /api/video/compress?jobId= every 1.5s while `processing` → when
 *   `done`, fetch `GET /api/video/download?jobId=<id>&variant=compressed`.
 *   On `error` (or a 404 while the backend lands) shows a short inline
 *   message with a Retry that re-POSTs.
 */

interface CompressSnapshot {
  status: 'idle' | 'processing' | 'done' | 'error'
  progress: number
  originalSizeBytes?: number
  outputSizeBytes?: number
  error?: string
}

/** POST /api/video/compress responds lean: { ok, status } (+error). */
interface CompressPostResponse {
  ok?: boolean
  status: CompressSnapshot['status']
  error?: string
}

/** "182 MB" / "48 MB" — 0–1 decimals. */
export function formatMb(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return ''
  const mb = bytes / 1024 / 1024
  return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`
}

function triggerDownload(url: string, filename: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export function VideoDownloadButtons({
  jobId,
  originalDownloadUrl,
  originalSizeBytes
}: {
  jobId: string
  /** Existing full-quality download URL (kept exactly as-is). */
  originalDownloadUrl: string
  originalSizeBytes?: number
}) {
  const [compress, setCompress] = useState<CompressSnapshot | null>(null)
  const [compressError, setCompressError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])

  const compressedUrl = `/api/video/download?jobId=${encodeURIComponent(jobId)}&variant=compressed`
  const compressedName = `autotube-${jobId.slice(0, 8)}-compressed.mp4`

  // Poll the compress job while it processes; auto-download on completion.
  const startPolling = useCallback(() => {
    stopPolling()
    pollRef.current = setInterval(async () => {
      try {
        const res = await fetch(
          `/api/video/compress?jobId=${encodeURIComponent(jobId)}`,
          { cache: 'no-store' }
        )
        if (!res.ok) return // transient — keep polling
        const data = (await res.json()) as CompressSnapshot
        setCompress(data)
        if (data.status === 'done') {
          stopPolling()
          triggerDownload(compressedUrl, compressedName)
        } else if (data.status === 'error') {
          stopPolling()
          setCompressError(data.error || 'Compression failed.')
        }
      } catch {
        /* transient network blip — keep polling */
      }
    }, 1500)
  }, [jobId, stopPolling, compressedUrl, compressedName])

  useEffect(() => stopPolling, [stopPolling])

  const startCompress = useCallback(async () => {
    if (starting) return
    setStarting(true)
    setCompressError(null)
    setCompress(null)
    try {
      const res = await fetch('/api/video/compress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId })
      })
      let data: CompressPostResponse | null = null
      try {
        data = (await res.json()) as CompressPostResponse
      } catch {
        /* non-JSON body — fall through to the status-based message */
      }
      if (res.status === 404) {
        // Either the compress route is not deployed yet or the video job
        // expired (the body carries the reason when there is one).
        throw new Error(
          data?.error || 'Compression is not available yet — try again shortly.'
        )
      }
      if (!res.ok || !data || data.ok === false || data.status === 'error') {
        throw new Error(data?.error || 'Compression failed.')
      }
      if (data.status === 'done') {
        setCompress({ status: 'done', progress: 100 })
        triggerDownload(compressedUrl, compressedName)
      } else {
        // 'processing' (or 'idle' while the backend queues it) → poll.
        setCompress({ status: 'processing', progress: 0 })
        startPolling()
      }
    } catch (err) {
      setCompressError(
        err instanceof Error ? err.message : 'Compression failed.'
      )
    } finally {
      setStarting(false)
    }
  }, [jobId, starting, startPolling, compressedUrl, compressedName])

  const processing = starting || compress?.status === 'processing'
  const compressedReady = compress?.status === 'done'
  const originalMb = formatMb(compress?.originalSizeBytes ?? originalSizeBytes)
  const compressedMb = formatMb(compress?.outputSizeBytes)

  return (
    <div className="space-y-2.5">
      <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="Download options">
        {/* Original — full quality, existing behavior */}
        <Button
          asChild
          size="lg"
          className="h-11 bg-primary text-primary-foreground hover:bg-primary/90"
        >
          <a
            href={originalDownloadUrl}
            download={`autotube-${jobId.slice(0, 8)}.mp4`}
          >
            <Download aria-hidden="true" />
            Download Original
          </a>
        </Button>

        {/* Compressed — smaller file, easier download */}
        <Button
          type="button"
          size="lg"
          variant="outline"
          className="h-11"
          disabled={processing}
          onClick={() => {
            if (compressedReady) {
              triggerDownload(compressedUrl, compressedName)
            } else {
              void startCompress()
            }
          }}
        >
          {processing ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : compressError ? (
            <RotateCcw aria-hidden="true" />
          ) : (
            <Download aria-hidden="true" />
          )}
          {processing
            ? `Compressing…${compress && compress.progress > 0 ? ` ${compress.progress}%` : ''}`
            : compressError
              ? 'Retry Compressed'
              : 'Download Compressed'}
        </Button>
      </div>

      {/* Inline progress while compressing */}
      {processing && (
        <Progress
          value={compress?.progress ?? 0}
          className="h-1.5"
          aria-label="Compression progress"
        />
      )}

      {/* Size badges when known */}
      {(originalMb || compressedMb) && !processing && (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className="rounded-md border bg-muted/50 px-1.5 py-0.5 font-medium tabular-nums">
            {originalMb || '—'}
          </span>
          <span aria-hidden="true">→</span>
          <span className="rounded-md border bg-muted/50 px-1.5 py-0.5 font-medium tabular-nums">
            {compressedMb || 'compressing…'}
          </span>
        </p>
      )}

      {/* Short inline error */}
      {compressError && (
        <p
          className="flex items-start gap-1.5 text-xs leading-relaxed text-destructive"
          role="alert"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {compressError}
        </p>
      )}
    </div>
  )
}
