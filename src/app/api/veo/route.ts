import { NextRequest, NextResponse } from 'next/server'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import { saveVeoConfig, veoGenerateImage, veoStatus, VeoError } from '@/lib/veo'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * VEO API settings (owner request 2026-10: "abhi VEO ki jaga rakhni ha — API
 * key bad ma add karen gy").
 *
 * GET  → browser-safe status (masked key, model, enabled — NEVER the raw key)
 * POST → save { apiKey?, model?, enabled? } and optionally { test: true } to
 *        fire one real test generation and report success/latency honestly.
 *
 * The engine (src/lib/autopilot/flow-auto.ts) checks veoStatus().active on
 * every run — the moment a valid key lands here, generation switches from the
 * Flow bridge to the VEO API. No key → everything keeps flowing through the
 * Flow bridge exactly as before.
 */

export async function GET() {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })
  return NextResponse.json({ ok: true, ...veoStatus() })
}

export async function POST(req: NextRequest) {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json(UNAUTHORIZED_JSON, { status: 401 })

  let body: { apiKey?: unknown; model?: unknown; enabled?: unknown; test?: unknown }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  // Validate before saving.
  if (body.apiKey !== undefined && typeof body.apiKey !== 'string') {
    return NextResponse.json({ error: 'apiKey must be a string.' }, { status: 400 })
  }
  if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 120)) {
    return NextResponse.json({ error: 'model must be a reasonable string.' }, { status: 400 })
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return NextResponse.json({ error: 'enabled must be a boolean.' }, { status: 400 })
  }
  const keyTrimmed = typeof body.apiKey === 'string' ? body.apiKey.trim() : undefined
  if (keyTrimmed !== undefined && keyTrimmed.length > 0 && /\s/.test(keyTrimmed)) {
    return NextResponse.json(
      { error: 'The API key contains spaces — re-copy it from Google AI Studio without editing it.' },
      { status: 400 }
    )
  }

  saveVeoConfig({
    apiKey: keyTrimmed,
    model: typeof body.model === 'string' ? body.model : undefined,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined
  })

  const status = veoStatus()

  // Optional live test: one small real generation proves the key works before
  // the owner relies on it (honest latency + Google's own words on failure).
  if (body.test === true) {
    if (!status.active) {
      return NextResponse.json({
        ok: true,
        ...status,
        test: { ok: false, error: 'No API key saved yet — paste the key first, then test.' }
      })
    }
    const startedAt = Date.now()
    try {
      const img = await veoGenerateImage(
        'a single small red apple on a plain white table, soft studio light, minimal photo',
        90_000
      )
      return NextResponse.json({
        ok: true,
        ...status,
        test: {
          ok: true,
          latencyMs: Date.now() - startedAt,
          bytes: img.bytes.length,
          mimeType: img.mimeType
        }
      })
    } catch (err) {
      const msg = err instanceof VeoError ? err.message : err instanceof Error ? err.message : String(err)
      return NextResponse.json({
        ok: true,
        ...status,
        test: { ok: false, error: msg.slice(0, 300) }
      })
    }
  }

  return NextResponse.json({ ok: true, ...status, test: null })
}
