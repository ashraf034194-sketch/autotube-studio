import { NextRequest, NextResponse } from 'next/server'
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
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>One-time app setup</title>
<style>
  body{font-family:system-ui,sans-serif;background:#0a0a0a;color:#fafafa;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px}
  .card{max-width:520px;background:#171717;border:1px solid #262626;border-radius:12px;padding:24px;line-height:1.6}
  code{background:#262626;padding:2px 6px;border-radius:4px;font-size:12px;word-break:break-all}
  h1{font-size:18px;margin:0 0 12px}
  ol{padding-left:20px;margin:12px 0} li{margin:8px 0}
  .hint{color:#a3a3a3;font-size:13px}
  .free{color:#34d399;font-size:13px;margin:8px 0}
  .alt{border:1px solid #262626;border-radius:8px;padding:12px;margin-top:12px;font-size:13px}
</style></head><body><div class="card">
<h1>⚡ One-time app setup (optional)</h1>
<p class="free">✔ 100% free — no bank card, no billing, no credit card at any step.</p>
<p>This unlocks the extra-fast <b>1-click</b> connect (end users never see it). You can also skip ALL of this — connect with just your Google account via <a href="https://developers.google.com/oauthplayground" style="color:#60a5fa">Google's OAuth Playground</a>.</p>
<ol>
  <li>Open <b>console.cloud.google.com</b> → new project → enable <b>YouTube Data API v3</b>.</li>
  <li>OAuth consent screen → External → add the Google accounts you want to connect with as <b>test users</b>.</li>
  <li>Create OAuth client → <b>Web application</b> → Authorized redirect URI:<br><code>${redirectUri}</code></li>
  <li>Put the Client ID and Client Secret into this app's <b>.env</b> file:<br><code>GOOGLE_CLIENT_ID=…<br>GOOGLE_CLIENT_SECRET=…</code></li>
  <li>Restart the dev server → try Connect again. (Optional: <code>YOUTUBE_API_KEY</code> makes channel lookups exact.)</li>
</ol>
<p class="hint">After this one-time setup, every user connects with just a channel link + one click. Close this tab when done.</p>
<div class="alt">💡 <b>No setup at all?</b> Back in AutoTube, use the <b>Zero-setup connect</b> card — Google's own OAuth Playground, only your Google account, no Cloud Console, no card.</div>
</div></body></html>`
  return new NextResponse(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  })
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url)

  // App credentials configured? If not, show the friendly one-time guide.
  if (!appClientCredentials()) return setupGuidePage(resolveRedirectUri(req))

  const redirectUri = resolveRedirectUri(req)

  // Remember the channel the user looked up (10 min TTL) so the callback
  // can compare it with the channel of the Google account they pick.
  const state = rememberPendingAuth({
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
