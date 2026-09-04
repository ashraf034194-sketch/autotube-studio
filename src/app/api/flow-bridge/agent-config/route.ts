import { NextRequest, NextResponse } from 'next/server'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { bridgeAgentConfigGet, bridgeAgentConfigSave } from '@/lib/flow-bridge'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET  /api/flow-bridge/agent-config → { ok, config } relayed from the bridge
 * POST /api/flow-bridge/agent-config → partial patch, saved config relayed
 *
 * App-origin proxy for the bridge's Google Flow Agent engine config (Task 39):
 * the browser only ever talks to the Next app; the server relays to :3031.
 * Bridge down → { ok: false, error } with 502. A rejected patch preserves the
 * bridge's own 400 + error message (honest, e.g. "projectUrl must be a
 * http(s) URL."). Invalid JSON at the app level → 400.
 */
export async function GET() {
  // Session-gated: the studio bridge is for signed-in accounts only.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  const result = await bridgeAgentConfigGet()
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: 502 })
  }
  return NextResponse.json({ ok: true, config: result.config })
}

export async function POST(req: NextRequest) {
  // Session-gated: the studio bridge is for signed-in accounts only.
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON body.' }, { status: 400 })
  }
  const result = await bridgeAgentConfigSave(body)
  if (!result.ok) {
    // The bridge answered with a client error (e.g. 400 on a bad patch) →
    // relay its status + honest error; anything else (or unreachable) → 502.
    const status = result.status !== undefined && result.status >= 400 && result.status < 500
      ? result.status
      : 502
    return NextResponse.json({ ok: false, error: result.error }, { status })
  }
  return NextResponse.json({ ok: true, config: result.config })
}
