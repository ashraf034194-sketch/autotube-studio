import { NextRequest, NextResponse } from 'next/server'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import {
  cleanupExpiredSearchRuns,
  getSearchAutoRun,
  serializeSearchRun,
  startSearchAuto,
  stopSearchAuto
} from '@/lib/autopilot/search-auto'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Google Images fetch-engine endpoints ('search' image source).
 *
 *   GET  /api/autopilot/search-auto?autopilotId=…   → engine state (or none)
 *   POST /api/autopilot/search-auto { autopilotId } → start the engine
 *   POST /api/autopilot/search-auto { autopilotId, action: 'stop' } → stop it
 *
 * The engine searches the web for each keyword, downloads real photos,
 * normalizes them to the exact target size (1920×1080 / 3840×2160, 16:9),
 * saves them into the slots, and — when every slot is filled — calls
 * flow-finish internally so video assembly resumes with zero clicks.
 * The orchestrator ALSO auto-starts this engine server-side the moment a
 * search-mode run pauses, so the UI button is a safety net.
 */
export async function GET(req: NextRequest) {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredSearchRuns()
  const autopilotId = req.nextUrl.searchParams.get('autopilotId')
  if (!autopilotId) {
    return NextResponse.json({ error: 'Missing autopilotId query parameter.' }, { status: 400 })
  }
  const run = getSearchAutoRun(autopilotId)
  if (run?.userId && run.userId !== userId) {
    return NextResponse.json({ autopilotId, status: 'none' })
  }
  return NextResponse.json(run ? serializeSearchRun(run) : { autopilotId, status: 'none' })
}

export async function POST(req: NextRequest) {
  // Per-account: the fetch engine runs for the signed-in user's OWN run.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  cleanupExpiredSearchRuns()

  let body: { autopilotId?: string; action?: string }
  try {
    body = (await req.json()) as { autopilotId?: string; action?: string }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  if (!body.autopilotId) {
    return NextResponse.json({ error: 'Missing autopilotId.' }, { status: 400 })
  }

  if (body.action === 'stop') {
    const res = stopSearchAuto(body.autopilotId)
    return NextResponse.json(res, { status: res.ok ? 200 : 409 })
  }
  if (body.action && body.action !== 'start') {
    return NextResponse.json(
      { error: `Unknown action "${body.action}" — use "start" (default) or "stop".` },
      { status: 400 }
    )
  }

  // A MANUAL (re)start is a new stall episode — give the watchdog's kick
  // budget back so future stalls get their automatic re-kicks again (the
  // budget only guards against SILENT re-kick loops, never user intent).
  try {
    const { resetImageEngineWatchdog } = await import('@/lib/autopilot/recovery')
    resetImageEngineWatchdog(body.autopilotId)
  } catch {
    /* best effort — the engine start below is the real work */
  }

  const res = await startSearchAuto(body.autopilotId)
  if (!res.ok) return NextResponse.json(res, { status: 409 })
  return NextResponse.json(res)
}
