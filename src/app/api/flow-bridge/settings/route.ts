import { NextRequest, NextResponse } from 'next/server'
import { getFlowSettings, saveFlowSettings } from '@/lib/flow-settings'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET  /api/flow-bridge/settings → { autoFallback: boolean }
 * POST /api/flow-bridge/settings { autoFallback?: boolean } → saved settings
 *
 * The one settings toggle of the hands-off guarantee: when the Flow bridge
 * session is unavailable, may a paused Flow run finish with real Google
 * photos instead? Default ON — the run must always complete and upload at
 * the exact scheduled time.
 */
export async function GET() {
  return NextResponse.json(getFlowSettings())
}

export async function POST(req: NextRequest) {
  let body: { autoFallback?: unknown }
  try {
    body = (await req.json()) as { autoFallback?: unknown }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  const next: Partial<{ autoFallback: boolean }> = {}
  if (typeof body.autoFallback === 'boolean') {
    next.autoFallback = body.autoFallback
  }
  const saved = saveFlowSettings(next)
  return NextResponse.json(saved)
}
