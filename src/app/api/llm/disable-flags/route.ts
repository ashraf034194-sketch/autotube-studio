import { NextRequest, NextResponse } from 'next/server'
import {
  setLlmDisableFlags,
  llmProviderStatus
} from '@/lib/llm-wrapper'

// ─── /api/llm/disable-flags — TEST-ONLY endpoint for flipping the LLM tier ─
// disable flags at RUNTIME, without restarting the dev server.
//
// WHY: the smart retry-queue + 4-tier fallback chain (DeepSeek → Z.ai →
// Cloudflare → Groq → retry-queue) needs to be tested by SIMULATING
// all-tiers-failures. Restarting the dev server with LLM_DISABLE_* env vars
// set would kill the persistent dev server (which the user explicitly asked
// us not to do). This endpoint flips in-memory runtime overrides that take
// precedence over env vars — so a test script can simulate failures in the
// live dev server and reset them when done.
//
// USAGE:
//   GET  /api/llm/disable-flags              → returns current flag state
//   POST /api/llm/disable-flags              → body: { zai: true, cloudflare: true, deepseek: false }
//                                            → sets the flags, returns new state
//   POST /api/llm/disable-flags (body: {})   → no changes, returns current state
//   POST /api/llm/disable-flags (body: {reset:true}) → resets all to env-var defaults

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const status = await llmProviderStatus()
  return NextResponse.json({
    success: true,
    data: {
      flags: {
        deepseek: status.deepseek,
        zai: status.zai,
        cloudflare: status.cloudflare,
        groq: status.groq,
        retryQueue: status.retryQueue
      },
      note: 'POST with {deepseek:true/false, zai:true/false, cloudflare:true/false, groq:true/false} to set. POST with {reset:true} to reset to env defaults.'
    }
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

  const { zai, cloudflare, groq, deepseek, reset } = (body ?? {}) as {
    zai?: boolean
    cloudflare?: boolean
    groq?: boolean
    deepseek?: boolean
    reset?: boolean
  }

  // Reset: flip all four flags to false (env vars still apply, but in dev
  // they're not set so this effectively re-enables all four tiers).
  if (reset) {
    const newFlags = setLlmDisableFlags({
      deepseek: false,
      zai: false,
      cloudflare: false,
      groq: false
    })
    return NextResponse.json({
      success: true,
      data: {
        flags: {
          deepseek: { live: !newFlags.deepseek },
          zai: { live: !newFlags.zai },
          cloudflare: { live: !newFlags.cloudflare },
          groq: { live: !newFlags.groq }
        },
        message: 'All disable flags reset to false (env-var defaults apply).'
      }
    })
  }

  const newFlags = setLlmDisableFlags({
    zai: typeof zai === 'boolean' ? zai : undefined,
    cloudflare: typeof cloudflare === 'boolean' ? cloudflare : undefined,
    groq: typeof groq === 'boolean' ? groq : undefined,
    deepseek: typeof deepseek === 'boolean' ? deepseek : undefined
  })

  return NextResponse.json({
    success: true,
    data: {
      flags: {
        deepseek: {
          live: !newFlags.deepseek,
          reason: newFlags.deepseek ? 'disabled via runtime override' : undefined
        },
        zai: {
          live: !newFlags.zai,
          reason: newFlags.zai ? 'disabled via runtime override' : undefined
        },
        cloudflare: {
          live: !newFlags.cloudflare,
          reason: newFlags.cloudflare ? 'disabled via runtime override' : undefined
        },
        groq: {
          live: !newFlags.groq,
          reason: newFlags.groq ? 'disabled via runtime override' : undefined
        }
      }
    }
  })
}
