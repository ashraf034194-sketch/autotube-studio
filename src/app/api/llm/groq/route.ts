import { NextRequest, NextResponse } from 'next/server'
import {
  GROQ_DEFAULT_MODEL,
  clearGroqConfigFile,
  groqKeyHint,
  getGroqTerminal,
  getZaiQuotaState,
  llmProviderStatus,
  pingGroq,
  resolveGroqConfig,
  saveGroqConfigFile,
  setGroqRuntime
} from '@/lib/llm-wrapper'

// ─── /api/llm/groq — the Groq engine control endpoint ──────────────────────
//
// The user-facing surface of the "private brain" integration. The overnight
// promise ("Start the video, close the laptop") died once on the bundled
// Z.ai 300/day quota — Groq on the user's OWN key has a generous free
// allowance, so overnight runs never sleep on a shared quota.
//
//   GET    /api/llm/groq
//          → engine status: configured?, source (runtime/env/file), model,
//            key hint, terminal verdict (auth), Z.ai quota snapshot,
//            full 3-tier chain health.
//
//   POST   /api/llm/groq   body: { apiKey: "gsk-..." }
//          → validates the key with a tiny ping call BEFORE accepting it
//            (401/403 → rejected; 200 → connected), then:
//              1. saves .groq-config.json  (survives restarts)
//              2. sets the in-memory runtime override (works instantly —
//                 no dev-server restart needed)
//
//   DELETE /api/llm/groq
//          → removes the saved file + runtime override (GROQ_API_KEY in
//            .env, if set, still applies).
//
// The key NEVER reaches the browser beyond the hint ("gsk_AbC1…x9Zz") and is
// stored server-side only.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function engineStatus() {
  const [cfg, status] = await Promise.all([resolveGroqConfig(), llmProviderStatus()])
  const terminal = getGroqTerminal()
  const zaiQuota = getZaiQuotaState()
  return {
    configured: !!cfg,
    source: cfg?.source ?? null,
    model: cfg?.model ?? GROQ_DEFAULT_MODEL,
    keyHint: cfg ? groqKeyHint(cfg.apiKey) : null,
    live: status.groq.live,
    reason: status.groq.reason ?? null,
    terminal: terminal
      ? { code: terminal.code, message: terminal.message, at: terminal.at }
      : null,
    zaiQuota: zaiQuota
      ? {
          exhaustedAt: zaiQuota.exhaustedAt,
          limitDaily: zaiQuota.limitDaily,
          resetAt: zaiQuota.resetAt
        }
      : null,
    chain: {
      groq: status.groq,
      zai: status.zai,
      cloudflare: status.cloudflare
    }
  }
}

export async function GET() {
  return NextResponse.json({
    success: true,
    data: await engineStatus()
  })
}

export async function POST(req: NextRequest) {
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body.' },
      { status: 400 }
    )
  }

  const { apiKey } = (body ?? {}) as { apiKey?: string }
  const key = (apiKey ?? '').trim()

  if (!key || key.length < 20) {
    return NextResponse.json(
      {
        success: false,
        error:
          'That does not look like a Groq API key — paste the full key from console.groq.com/keys (starts with "gsk_").'
      },
      { status: 400 }
    )
  }

  // Validate BEFORE accepting: a bad key would otherwise poison every LLM
  // call with a wasted tier-1 round trip.
  const ping = await pingGroq(key)
  if (!ping.ok) {
    return NextResponse.json(
      {
        success: false,
        error: ping.error ?? 'Groq rejected this key.',
        data: await engineStatus()
      },
      { status: ping.status === 429 ? 429 : 400 }
    )
  }

  try {
    await saveGroqConfigFile(key)
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: `The key works, but saving it to disk failed: ${
          err instanceof Error ? err.message : String(err)
        }. It is still active for this session — restart-safe storage needs a writable project folder.`,
      },
      { status: 500 }
    )
  }
  setGroqRuntime(key)

  console.log(
    `[api/llm/groq] Groq engine CONNECTED (key ${groqKeyHint(key)}, model ${GROQ_DEFAULT_MODEL}) — now the primary brain; Z.ai demoted to fallback.`
  )

  return NextResponse.json({
    success: true,
    data: {
      ...(await engineStatus()),
      warning: ping.warning ?? null
    },
    message:
      ping.warning ??
      'Groq connected — it is now the primary engine. Overnight runs no longer depend on the bundled 300/day quota.'
  })
}

export async function DELETE() {
  const cfg = await resolveGroqConfig()
  await clearGroqConfigFile()
  setGroqRuntime(undefined)
  if (cfg?.source === 'env') {
    return NextResponse.json({
      success: true,
      data: await engineStatus(),
      message:
        'Saved key removed. GROQ_API_KEY is still set in .env — remove that line to fully disconnect.'
    })
  }
  console.log('[api/llm/groq] Groq engine disconnected — back to the bundled Z.ai brain.')
  return NextResponse.json({
    success: true,
    data: await engineStatus(),
    message: 'Groq disconnected — the studio is back on the bundled provider.'
  })
}
