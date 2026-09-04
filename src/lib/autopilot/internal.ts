// ── Internal route-call helpers (same-process, no HTTP self-calls) ───────────
//
// Extracted from store.ts into a leaf module so the WORKER routes
// (video/rewrite/voiceover/images) can resolve the calling account WITHOUT
// importing the store (which itself imports the video route — a cycle).

import { NextRequest, NextResponse } from 'next/server'

export const INTERNAL_BASE = 'http://autopilot.internal'

/** Header carrying the run's OWNER through internal route invocations — the
 *  worker routes (rewrite/voiceover/images/video) use it to bill the user's
 *  OWN Groq key for their pipeline work. Only meaningful for in-process
 *  orchestrator calls; it grants no data access. */
export const OWNER_HEADER = 'x-autotube-owner'

/** Resolve the account a worker-route call belongs to: the internal owner
 *  header (orchestrator) first, then the signed-in session (direct browser
 *  calls). Null → unauthenticated caller. */
export async function resolveCallerUserId(req: NextRequest): Promise<string | null> {
  const owner = req.headers.get(OWNER_HEADER)?.trim()
  if (owner && /^[A-Za-z0-9_-]{1,64}$/.test(owner)) return owner
  const { requireUserId } = await import('@/lib/auth')
  return requireUserId()
}

export function jsonGET(url: string, ownerUserId?: string): NextRequest {
  return new NextRequest(new URL(url), {
    method: 'GET',
    headers: ownerUserId ? { [OWNER_HEADER]: ownerUserId } : undefined
  })
}

export function jsonPOST(url: string, body: unknown, ownerUserId?: string): NextRequest {
  return new NextRequest(new URL(url), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(ownerUserId ? { [OWNER_HEADER]: ownerUserId } : {})
    },
    body: JSON.stringify(body)
  })
}

export async function callRoute(
  handler: (req: NextRequest) => Promise<NextResponse>,
  req: NextRequest
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const res = await handler(req)
  let json: Record<string, unknown>
  try {
    json = (await res.json()) as Record<string, unknown>
  } catch {
    json = {}
  }
  return { ok: res.ok, status: res.status, json }
}
