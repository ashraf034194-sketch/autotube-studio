import { NextRequest, NextResponse } from 'next/server'
import { requireUserId } from '@/lib/auth'
import { appClientCredentials, buildConsentUrl, rememberPendingAuth } from '@/lib/youtube/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/youtube/oauth/start?channelId&channelTitle&handle&avatar&subscribers&channelUrl
 *
 * Step 2 of the "channel URL + 1 click" connect flow: opens Google's
 * OFFICIAL consent page. The user just picks their Google account and
 * presses Allow — no Client ID / Secret / Token is ever shown to them.
 *
 * Redirect URI is derived from this request (works behind the gateway),
 * with an optional YOUTUBE_REDIRECT_URI env override for production.
 */

function resolveRedirectUri(req: NextRequest): string {
  const override = process.env.YOUTUBE_REDIRECT_URI?.trim()
  if (override) return override
  const url = new URL(req.url)
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? url.host
  const proto =
    req.headers.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : url.protocol.replace(':', ''))
  return `${proto}://${host}/api/youtube/oauth/callback`
}

function setupGuidePage(redirectUri: string): NextResponse {
  // END-USERS should never land here confused: the default message is a
  // friendly "use the zero-setup key instead" note. The technical steps
  // (Google Cloud Console, .env) are for the ADMIN/owner only and are
  // collapsed inside <details> at the bottom.
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>AutoTube · Connect</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body{font-family:system-ui,sans-serif;background:#07090f;color:#e6f6ff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px}
  .card{max-width:560px;background:#0a0e17;border:1px solid rgba(0,194,255,.25);border-radius:14px;padding:28px;line-height:1.65;box-shadow:0 0 40px rgba(0,194,255,.08)}
  code{background:#101724;padding:2px 6px;border-radius:4px;font-size:12px;word-break:break-all;color:#7ce4ff}
  h1{font-size:19px;margin:0 0 10px}
  p{margin:10px 0;font-size:14px}
  .hint{color:#8aa4b8;font-size:13px}
  .free{color:#34d399;font-size:13px}
  details{border:1px solid rgba(0,194,255,.18);border-radius:10px;padding:12px;margin-top:18px;font-size:13px}
  summary{cursor:pointer;color:#8aa4b8;font-weight:600}
  details ol{padding-left:20px;margin:12px 0} details li{margin:8px 0}
  .back{display:inline-flex;align-items:center;gap:6px;margin-top:16px;padding:9px 16px;border-radius:10px;border:1px solid rgba(0,194,255,.4);background:rgba(0,194,255,.1);color:#00c2ff;font-weight:600;text-decoration:none;font-size:14px}
  .alt{border:1px solid rgba(52,211,153,.25);border-radius:10px;padding:12px;margin-top:14px;font-size:13px;background:rgba(52,211,153,.05)}
</style></head><body><div class="card">
<h1>&#9889; 1-click sign-in isn&rsquo;t switched on yet</h1>
<p class="free">&#10004; No problem &mdash; your channel still connects in about a minute, with no bank card and no technical setup.</p>
<p><b>You can close this tab.</b> Back in AutoTube, use the <b>Zero-setup connect</b> card: it opens Google&rsquo;s own OAuth Playground, you press <b>Allow</b> with your Google account, copy one key and paste it back. That&rsquo;s the whole thing.</p>
<div class="alt">&#128161; The AutoTube page you came from shows those 4 steps &mdash; nothing else is needed.</div>
<details>
<summary>Server owner / admin? Enable the 1-click flow (optional)</summary>
<p class="hint">This is a one-time, free server configuration. After it, every user connects with just a channel link + one Google &ldquo;Allow&rdquo;.</p>
<ol>
  <li>Open <b>console.cloud.google.com</b> &rarr; new project &rarr; enable <b>YouTube Data API v3</b>.</li>
  <li>OAuth consent screen &rarr; External &rarr; add the Google accounts you want to connect with as <b>test users</b>.</li>
  <li>Create OAuth client &rarr; <b>Web application</b> &rarr; Authorized redirect URI:<br><code>${redirectUri}</code></li>
  <li>Put the Client ID and Client Secret into this app&rsquo;s <b>.env</b> file:<br><code>GOOGLE_CLIENT_ID=…<br>GOOGLE_CLIENT_SECRET=…</code></li>
  <li>Restart the server &rarr; try Connect again.</li>
</ol>
</details>
<a class="back" href="javascript:history.back()">&#8592; Back to AutoTube</a>
</div></body></html>`
  return new NextResponse(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  })
}

export async function GET(req: NextRequest) {
  // The connected channel must land on the SIGNED-IN account's row.
  const userId = await requireUserId()
  if (!userId) {
    return new NextResponse('Please sign in to AutoTube Studio first, then press Connect again.', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    })
  }

  const url = new URL(req.url)

  // App credentials configured? If not, show the friendly one-time guide.
  if (!appClientCredentials()) return setupGuidePage(resolveRedirectUri(req))

  const redirectUri = resolveRedirectUri(req)

  // Remember the channel the user looked up (10 min TTL) so the callback
  // can compare it with the channel of the Google account they pick — and
  // WHICH ACCOUNT owns the connection.
  const state = rememberPendingAuth({
    userId,
    channelId: url.searchParams.get('channelId') ?? undefined,
    channelTitle: url.searchParams.get('channelTitle') ?? undefined,
    handle: url.searchParams.get('handle') ?? undefined,
    avatar: url.searchParams.get('avatar') ?? undefined,
    subscribers: url.searchParams.get('subscribers') ?? undefined,
    channelUrl: url.searchParams.get('channelUrl') ?? undefined
  })

  let consentUrl: string
  try {
    consentUrl = buildConsentUrl(redirectUri, state)
  } catch (err) {
    return new NextResponse(
      err instanceof Error ? err.message : 'Could not build the Google sign-in URL.',
      { status: 500 }
    )
  }

  return NextResponse.redirect(consentUrl, 302)
}
