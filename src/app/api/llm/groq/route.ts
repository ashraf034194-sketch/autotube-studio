import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireUserId, UNAUTHORIZED_JSON } from '@/lib/auth'
import {
  GROQ_DEFAULT_MODEL,
  GROQ_EDGE_BLOCK_MSG,
  groqKeyHint,
  getGroqTerminal,
  getZaiQuotaState,
  llmProviderStatus,
  pingGroq,
  resolveGroqConfig,
  setGroqRuntime,
  setGroqTerminal
} from '@/lib/llm-wrapper'

// ─── /api/llm/groq — the Groq engine control endpoint (PER ACCOUNT) ─────────
//
// The user-facing surface of the "private brain" integration. The overnight
// promise ("Start the video, close the laptop") died once on the bundled
// Z.ai 300/day quota — Groq on the user's OWN key has a generous free
// allowance, so overnight runs never sleep on a shared quota.
//
// Every account owns its key: the signed-in user's key is stored on THEIR
// User row (never shared, never visible to other accounts) + an in-memory
// per-user runtime override (works instantly, no restart needed).
//
//   GET    /api/llm/groq      → the caller's engine status
//   POST   /api/llm/groq      body: { apiKey: "gsk-..." } → ping-validate,
//                             save to the User row + runtime override
//   DELETE /api/llm/groq      → clear THIS account's key (falls back to the
//                             bundled provider)
//
// The key NEVER reaches the browser beyond the hint ("gsk_AbC1…x9Zz") and is
// stored server-side only.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function engineStatus(userId: string) {
  const [cfg, status] = await Promise.all([
    resolveGroqConfig(userId),
    llmProviderStatus(userId)
  ])
  const terminal = getGroqTerminal(userId)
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
  const userId = await requireUserId()
  if (!userId) return NextResponse.json({ success: false, ...UNAUTHORIZED_JSON }, { status: 401 })
  return NextResponse.json({
    success: true,
    data: await engineStatus(userId)
  })
}

export async function POST(req: NextRequest) {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json({ success: false, ...UNAUTHORIZED_JSON }, { status: 401 })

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
  // call with a wasted tier-1 round trip. EXCEPTION — edge-blocked network:
  // when Groq's Cloudflare edge refuses THIS SERVER's network (bare 403
  // "Forbidden", before the key is even checked), the ping cannot verify
  // ANY key from here. The user's key is almost certainly fine (verifiable
  // in the Groq playground from their own browser) — accept + save it with
  // an honest warning. It stays parked on this server (Z.ai primary) and
  // becomes tier-1 automatically from any network Groq serves.
  const ping = await pingGroq(key)
  if (!ping.ok && !ping.edgeBlocked) {
    return NextResponse.json(
      {
        success: false,
        error: ping.error ?? 'Groq rejected this key.',
        data: await engineStatus(userId)
      },
      { status: ping.status === 429 ? 429 : 400 }
    )
  }

  // Persist to the user's OWN row — survives restarts, scoped to this
  // account. Raw SQL: behaves identically on fresh + stale Prisma clients.
  try {
    await db.$executeRawUnsafe(
      `UPDATE User SET groqApiKey = ?, groqModel = ?, updatedAt = ? WHERE id = ?`,
      key,
      GROQ_DEFAULT_MODEL,
      new Date().toISOString(),
      userId
    )
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: `The key works, but saving it to your account failed: ${
          err instanceof Error ? err.message : String(err)
        }. It is still active for this session.`,
      },
      { status: 500 }
    )
  }
  setGroqRuntime(userId, key)

  // Edge-blocked network: tier-1 can never succeed from THIS server, so
  // pre-mark the per-user terminal verdict — the status card shows the
  // honest "parked (server network)" state immediately and the first LLM
  // call skips the guaranteed-403 round trip (re-checked after the normal
  // terminal cooldown, and automatically live from a served network).
  if (ping.edgeBlocked) {
    setGroqTerminal('edge-blocked', GROQ_EDGE_BLOCK_MSG, userId)
  }

  console.log(
    `[api/llm/groq] Groq key ${
      ping.edgeBlocked
        ? 'SAVED but PARKED (edge-blocked server network — Z.ai stays primary)'
        : 'CONNECTED (primary engine)'
    } for user ${userId} (key ${groqKeyHint(key)}, model ${GROQ_DEFAULT_MODEL}).`
  )

  return NextResponse.json({
    success: true,
    data: {
      ...(await engineStatus(userId)),
      warning: ping.warning ?? null
    },
    message:
      ping.warning ??
      'Groq connected — it is now your studio\u2019s primary engine. Your overnight runs no longer depend on the bundled 300/day quota.'
  })
}

export async function DELETE() {
  const userId = await requireUserId()
  if (!userId) return NextResponse.json({ success: false, ...UNAUTHORIZED_JSON }, { status: 401 })

  const cfg = await resolveGroqConfig(userId)
  try {
    await db.$executeRawUnsafe(
      `UPDATE User SET groqApiKey = NULL, groqModel = NULL, updatedAt = ? WHERE id = ?`,
      new Date().toISOString(),
      userId
    )
  } catch {
    /* best-effort — the runtime override below still disconnects this session */
  }
  setGroqRuntime(userId, undefined)
  console.log(`[api/llm/groq] Groq engine disconnected for user ${userId} — back to the bundled provider.`)
  return NextResponse.json({
    success: true,
    data: await engineStatus(userId),
    message: 'Groq disconnected — your studio is back on the bundled provider.'
  })
}
