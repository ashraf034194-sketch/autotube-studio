import { NextRequest, NextResponse } from 'next/server'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Cookie-transfer connect path (the OPEN, SIMPLE route to AI images).
 *
 * The sandbox/datacenter IP gets "This browser or app may not be secure"
 * from Google, so the reliable connect path is: sign in to flow.google.com
 * on your OWN browser → export the session with the Cookie-Editor extension
 * → paste it into the Connect card. Those cookies are relayed to the Flow
 * Bridge (mini-services/flow-bridge, :3031) which imports them into its
 * persistent Chromium profile.
 *
 * The bridge dance (import + verification) takes 15–60s and the gateway
 * times out slow routes — so POST returns INSTANTLY with {ok, requestId}
 * and runs the bridge call as a background job; the client polls
 * GET ?requestId= until it resolves.
 */

interface CookieTransferJob {
  status: 'pending' | 'running' | 'done' | 'error'
  error?: string
  email?: string | null
  finishedAt: number
}

// Module-level, HMR-safe (project convention: live Maps on globalThis so
// dev-server module re-evaluation cannot fork the state across routes).
const g = globalThis as unknown as { __cookieTransferJobs?: Map<string, CookieTransferJob> }
const jobs: Map<string, CookieTransferJob> = (g.__cookieTransferJobs ??=
  new Map<string, CookieTransferJob>())

/** Finished jobs are kept 15 minutes for polling, then dropped. */
const JOB_TTL_MS = 15 * 60 * 1000

function cleanupExpiredJobs(): void {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (
      job.status !== 'running' &&
      job.status !== 'pending' &&
      job.finishedAt > 0 &&
      now - job.finishedAt > JOB_TTL_MS
    ) {
      jobs.delete(id)
    }
  }
}

const NOT_AN_EXPORT =
  'That does not look like a Cookie-Editor export — open the extension on your signed-in flow.google.com tab and press Export, then paste the whole thing.'

/** A Cookie-Editor export is an array of {name, value, domain, …} entries. */
function looksLikeCookieExport(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false
  return value.every(
    (c) =>
      c !== null &&
      typeof c === 'object' &&
      typeof (c as { name?: unknown }).name === 'string' &&
      (c as { name?: string }).name!.length > 0 &&
      typeof (c as { value?: unknown }).value === 'string' &&
      typeof (c as { domain?: unknown }).domain === 'string'
  )
}

export async function POST(req: NextRequest) {
  // Session-gated: the studio bridge is for signed-in accounts only.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  cleanupExpiredJobs()

  let body: { cookies?: unknown }
  try {
    body = (await req.json()) as { cookies?: unknown }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  // Some exports wrap the array — unwrap ONE level ({cookies: [...]}).
  let cookies = body.cookies
  if (
    cookies !== null &&
    typeof cookies === 'object' &&
    !Array.isArray(cookies) &&
    Array.isArray((cookies as { cookies?: unknown }).cookies)
  ) {
    cookies = (cookies as { cookies: unknown[] }).cookies
  }
  if (!looksLikeCookieExport(cookies)) {
    return NextResponse.json({ error: NOT_AN_EXPORT }, { status: 400 })
  }

  const requestId = crypto.randomUUID()
  const job: CookieTransferJob = { status: 'running', email: null, finishedAt: 0 }
  jobs.set(requestId, job)

  // Fire-and-forget: the bridge call runs in the background while POST has
  // already answered. The client polls GET ?requestId=.
  void (async () => {
    try {
      const res = await fetch('http://127.0.0.1:3031/api/cookies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cookies }),
        // 150s: the bridge dance (import + verification) is 15–60s, and the
        // abort-retry armor can add a few seconds — never cut a healthy
        // import off mid-flight (the POST already answered instantly).
        signal: AbortSignal.timeout(150000)
      })
      const j = await res.json().catch(() => ({}) as Record<string, unknown>)
      if (res.ok && j.ok) {
        job.status = 'done'
        job.email = (j.email as string) ?? null
      } else {
        job.status = 'error'
        job.error =
          (j.error as string) || `The bridge rejected the cookies (HTTP ${res.status}).`
      }
    } catch (err) {
      job.status = 'error'
      job.error =
        err instanceof Error ? err.message : 'Could not reach the Flow Bridge service.'
    } finally {
      job.finishedAt = Date.now()
    }
  })()

  return NextResponse.json({ ok: true, requestId })
}

export async function GET(req: NextRequest) {
  // Session-gated: the studio bridge is for signed-in accounts only.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  cleanupExpiredJobs()
  const requestId = req.nextUrl.searchParams.get('requestId')
  if (!requestId) {
    return NextResponse.json({ error: 'Missing requestId query parameter.' }, { status: 400 })
  }
  const job = jobs.get(requestId)
  if (!job) {
    return NextResponse.json({ requestId, status: 'error', error: 'Unknown requestId' })
  }
  return NextResponse.json({
    requestId,
    status: job.status,
    error: job.error ?? null,
    email: job.email ?? null
  })
}
