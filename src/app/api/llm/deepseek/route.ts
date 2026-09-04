import { NextRequest, NextResponse } from 'next/server'
import {
  DEEPSEEK_DEFAULT_MODEL,
  clearDeepSeekConfigFile,
  deepSeekKeyHint,
  getDeepSeekTerminal,
  getZaiQuotaState,
  llmProviderStatus,
  pingDeepSeek,
  resolveDeepSeekConfig,
  saveDeepSeekConfigFile,
  setDeepSeekRuntime
} from '@/lib/llm-wrapper'

// ─── /api/llm/deepseek — the DeepSeek R1 engine control endpoint ────────────
//
// The user-facing surface of the "private brain" integration. The overnight
// promise ("Start the video, close the laptop") died once on the bundled
// Z.ai 300/day quota — DeepSeek R1 on the user's OWN key has no daily cap,
// so overnight runs never sleep on a shared quota.
//
//   GET    /api/llm/deepseek
//          → engine status: configured?, source (runtime/env/file), model,
//            key hint, terminal verdict (auth/balance), Z.ai quota snapshot,
//            full 4-tier chain health.
//
//   POST   /api/llm/deepseek   body: { apiKey: "sk-..." }
//          → validates the key with a tiny ping call BEFORE accepting it
//            (401 → rejected; 200 → connected; 402 → connected with an
//            "empty balance" warning), then:
//              1. saves .deepseek-config.json  (survives restarts)
//              2. sets the in-memory runtime override (works instantly —
//                 no dev-server restart needed)
//
//   DELETE /api/llm/deepseek
//          → removes the saved file + runtime override (DEEPSEEK_API_KEY in
//            .env, if set, still applies).
//
// The key NEVER reaches the browser beyond the hint ("sk-a1b2…f9d2") and is
// stored server-side only.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function engineStatus() {
  const [cfg, status] = await Promise.all([resolveDeepSeekConfig(), llmProviderStatus()])
  const terminal = getDeepSeekTerminal()
  const zaiQuota = getZaiQuotaState()
  return {
    configured: !!cfg,
    source: cfg?.source ?? null,
    model: cfg?.model ?? DEEPSEEK_DEFAULT_MODEL,
    keyHint: cfg ? deepSeekKeyHint(cfg.apiKey) : null,
    live: status.deepseek.live,
    reason: status.deepseek.reason ?? null,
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
      deepseek: status.deepseek,
      zai: status.zai,
      cloudflare: status.cloudflare,
      groq: status.groq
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
          'That does not look like a DeepSeek API key — paste the full key from platform.deepseek.com → API Keys (starts with "sk-").'
      },
      { status: 400 }
    )
  }

  // Validate BEFORE accepting: a bad key would otherwise poison every LLM
  // call with a wasted tier-1 round trip.
  const ping = await pingDeepSeek(key)
  if (!ping.ok) {
    return NextResponse.json(
      {
        success: false,
        error: ping.error ?? 'DeepSeek rejected this key.',
        data: await engineStatus()
      },
      { status: ping.status === 429 ? 429 : 400 }
    )
  }

  try {
    await saveDeepSeekConfigFile(key)
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: `The key works, but saving it to disk failed: ${
          err instanceof Error ? err.message : String(err)
        }. It is still active for this session — restart-safe storage needs a writable project folder.`
      },
      { status: 500 }
    )
  }
  setDeepSeekRuntime(key)

  console.log(
    `[api/llm/deepseek] DeepSeek R1 engine CONNECTED (key ${deepSeekKeyHint(key)}) — now the primary brain; Z.ai demoted to fallback.`
  )

  return NextResponse.json({
    success: true,
    data: {
      ...(await engineStatus()),
      warning: ping.warning ?? null
    },
    message: ping.warning ?? 'DeepSeek R1 connected — it is now the primary engine.'
  })
}

export async function DELETE() {
  const cfg = await resolveDeepSeekConfig()
  await clearDeepSeekConfigFile()
  setDeepSeekRuntime(undefined)
  if (cfg?.source === 'env') {
    return NextResponse.json({
      success: true,
      data: await engineStatus(),
      message:
        'Saved key removed. DEEPSEEK_API_KEY is still set in .env — remove that line to fully disconnect.'
    })
  }
  console.log('[api/llm/deepseek] DeepSeek engine disconnected — back to the bundled Z.ai brain.')
  return NextResponse.json({
    success: true,
    data: await engineStatus(),
    message: 'DeepSeek disconnected — the studio is back on the bundled provider.'
  })
}
