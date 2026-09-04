import { NextResponse } from 'next/server'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { getBridgeStatus } from '@/lib/flow-bridge'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/flow-bridge/status — Flow Bridge health for the pause UI.
 * Returns { ok:false, offline:true, ... } when the bridge process is not
 * running — the manual handoff stays available in that case.
 */
export async function GET() {
  // Session-gated: the studio bridge is for signed-in accounts only.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  const status = await getBridgeStatus()
  return NextResponse.json(status)
}
