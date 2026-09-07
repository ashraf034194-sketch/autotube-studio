import { NextRequest, NextResponse } from 'next/server'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { getBridgeStatus } from '@/lib/flow-bridge'
import {
  cleanupExpiredAutoRuns,
  getFlowAutoRun,
  serializeRun,
  startFlowAuto,
  stopFlowAuto,
  tryFlowFallback
} from '@/lib/autopilot/flow-auto'
import {
  getSearchAutoRun,
  serializeSearchRun,
  stopSearchAuto
} from '@/lib/autopilot/search-auto'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Flow Bridge auto-generation endpoints.
 *
 *   GET  /api/flow-bridge/auto?autopilotId=…   → engine state (or none)
 *   POST /api/flow-bridge/auto { autopilotId } → start the engine
 *   POST /api/flow-bridge/auto { autopilotId, action: 'stop' } → stop it
 *
 * The engine drives the REAL Google Flow page via the bridge, saves each
 * finished image into its slot, and — when every slot is filled — calls
 * flow-finish internally so video assembly resumes with zero clicks.
 *
 * STRICT AI MODE (owner rule 2026-09, default): when the bridge is offline
 * / not logged in, starting REFUSES with an honest error — the run stays
 * paused for the one-time Google Flow connection and is NEVER silently
 * converted to real photos. Only when the user explicitly re-enabled
 * autoFallback does POST fall back to the Google-photos search engine
 * (tryFlowFallback converts the paused image job in place); the GET then
 * reports that run with { fallback: true }.
 */
export async function GET(req: NextRequest) {
  // Session-gated: the studio bridge is for signed-in accounts only.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  cleanupExpiredAutoRuns()
  const autopilotId = req.nextUrl.searchParams.get('autopilotId')
  if (!autopilotId) {
    return NextResponse.json({ error: 'Missing autopilotId query parameter.' }, { status: 400 })
  }

  const flowRun = getFlowAutoRun(autopilotId)
  const searchRun = getSearchAutoRun(autopilotId)
  // A live photo-fallback run outranks a dead/stopped flow-run shell (the
  // shell would otherwise shadow the actual engine with a stale error).
  if (
    flowRun &&
    searchRun &&
    (searchRun.status === 'running' || searchRun.status === 'starting') &&
    flowRun.status !== 'running' &&
    flowRun.status !== 'starting'
  ) {
    return NextResponse.json({ ...serializeSearchRun(searchRun), autopilotId, fallback: true })
  }
  if (flowRun) return NextResponse.json(serializeRun(flowRun))

  // A fallback run (photo engine) answers with the same status union plus
  // a fallback flag so the Flow pause UI can badge it honestly.
  if (searchRun) {
    return NextResponse.json({
      ...serializeSearchRun(searchRun),
      autopilotId,
      fallback: true
    })
  }

  return NextResponse.json({ autopilotId, status: 'none' })
}

export async function POST(req: NextRequest) {
  // Session-gated: the studio bridge is for signed-in accounts only.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  cleanupExpiredAutoRuns()

  let body: { autopilotId?: string; action?: string }
  try {
    body = (await req.json()) as { autopilotId?: string; action?: string }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  if (!body.autopilotId) {
    return NextResponse.json({ error: 'Missing autopilotId.' }, { status: 400 })
  }
  const autopilotId = body.autopilotId

  if (body.action === 'stop') {
    // A Flow auto-run AND a fallback search-run share this endpoint — stop
    // whichever one is live.
    const flowStop = stopFlowAuto(autopilotId)
    if (flowStop.ok) return NextResponse.json(flowStop)
    const searchStop = stopSearchAuto(autopilotId)
    if (searchStop.ok) return NextResponse.json(searchStop)
    return NextResponse.json({ ok: false, error: flowStop.error }, { status: 409 })
  }
  if (body.action && body.action !== 'start') {
    return NextResponse.json(
      { error: `Unknown action "${body.action}" — use "start" (default) or "stop".` },
      { status: 400 }
    )
  }

  // ── action: start (default) ──
  const bs = await getBridgeStatus()
  // Simulation mode is a deliberate, clearly-labelled TEST path — the bridge
  // generates placeholder frames without any Google session, so it counts as
  // "ready" here. Real mode requires a logged-in session.
  const bridgeReady = bs.ok && !bs.offline && (bs.mode === 'simulation' || bs.loginState === 'ready')

  if (bridgeReady) {
    const res = await startFlowAuto(autopilotId)
    if (res.ok) return NextResponse.json(res)
    // The engine refused (bad state, prompts missing, …) — strict default:
    // honest 409 (the run waits). Photo fallback only when explicitly ON.
    const fb = await tryFlowFallback(autopilotId, res.error ?? 'The Flow engine failed to start')
    if (fb.ok) return NextResponse.json({ ...fb, fallback: true })
    return NextResponse.json({ ok: false, error: fb.error }, { status: 409 })
  }

  // Bridge offline or not logged in → STRICT: honest refusal (the run waits
  // for the Google Flow connection). Photo fallback only when explicitly ON.
  const reason = !bs.ok || bs.offline ? 'Flow Bridge is offline' : 'Google login required'
  const fb = await tryFlowFallback(autopilotId, reason)
  if (fb.ok) return NextResponse.json({ ok: true, fallback: true })
  return NextResponse.json({ ok: false, error: fb.error }, { status: 409 })
}
