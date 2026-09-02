import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { exchangeCode, takePendingAuth } from '@/lib/youtube/oauth'
import { fetchMyChannelWithToken } from '@/lib/youtube/upload'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/youtube/oauth/callback?code&state | ?error=access_denied
 *
 * Google sends the user back here after they press "Allow" (the ONLY manual
 * step — required by Google security so strangers can't upload to channels
 * they don't own). We exchange the one-time code for tokens, read the
 * authorized channel (mine=true), store the long-lived refresh token in
 * SQLite, and land the user on a "✅ connected" page that messages the
 * opener tab. From here on every upload is fully headless.
 */

function landingPage(opts: {
  ok: boolean
  title: string
  detail: string
  channelTitle?: string
  channelId?: string
  mismatched?: boolean
}): NextResponse {
  const { ok, title, detail, channelTitle, channelId, mismatched } = opts
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>
  body{font-family:system-ui,sans-serif;background:#0a0a0a;color:#fafafa;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px}
  .card{max-width:440px;background:#171717;border:1px solid #262626;border-radius:12px;padding:24px;text-align:center;line-height:1.6}
  .big{font-size:40px;line-height:1}
  h1{font-size:18px;margin:10px 0 6px}
  p{color:#a3a3a3;font-size:14px;margin:6px 0}
  button{margin-top:14px;background:#dc2626;color:#fff;border:0;border-radius:8px;padding:10px 22px;font-size:14px;cursor:pointer}
</style></head><body><div class="card">
<div class="big">${ok ? '✅' : '⚠️'}</div>
<h1>${title}</h1>
<p>${detail}</p>
<button onclick="window.close()">Close this tab</button>
</div>
<script>
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({
        type: ${JSON.stringify(ok ? 'autotube-yt-connected' : 'autotube-yt-error')},
        channelTitle: ${JSON.stringify(channelTitle ?? '')},
        channelId: ${JSON.stringify(channelId ?? '')},
        mismatched: ${mismatched === true ? 'true' : 'false'}
      }, '*');
      setTimeout(function(){ try { window.close(); } catch (e) {} }, 1200);
    }
  } catch (e) {}
</script>
</body></html>`
  return new NextResponse(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  })
}

function resolveRedirectUri(req: NextRequest): string {
  const override = process.env.YOUTUBE_REDIRECT_URI?.trim()
  if (override) return override
  const url = new URL(req.url)
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? url.host
  const proto =
    req.headers.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : url.protocol.replace(':', ''))
  return `${proto}://${host}/api/youtube/oauth/callback`
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url)

  // User pressed "Cancel" on the Google page — not an error, just cancelled.
  if (url.searchParams.get('error')) {
    return landingPage({
      ok: false,
      title: 'Connection cancelled',
      detail: 'You said no on the Google page — nothing was changed. You can try again any time.'
    })
  }

  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const pending = takePendingAuth(state)
  if (!code || !pending) {
    return landingPage({
      ok: false,
      title: 'Sign-in expired',
      detail: 'This link expired (10-minute limit). Close the tab and press Connect again.'
    })
  }

  try {
    // 1 — exchange the one-time code for tokens
    const tokens = await exchangeCode(code, resolveRedirectUri(req))

    // 2 — which channel did this Google account actually own?
    const channel = await fetchMyChannelWithToken(tokens.accessToken)

    // 3 — keep an older refresh token if Google didn't issue a new one
    const existing = await db.youtubeSettings.findUnique({ where: { id: 'singleton' } })
    const refreshToken = tokens.refreshToken ?? existing?.refreshToken
    if (!refreshToken) {
      return landingPage({
        ok: false,
        title: 'Missing long-term key',
        detail: 'Google did not return a refresh token. Retry Connect (press Allow when asked).'
      })
    }

    const mismatched =
      Boolean(pending.channelId) && pending.channelId !== channel.channelId

    // 4 — store everything (server-side SQLite, survives restarts)
    await db.youtubeSettings.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        authMode: 'oauth',
        refreshToken,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        channelUrl: pending.channelUrl ?? null,
        handle: pending.handle ?? null,
        avatar: pending.avatar ?? null,
        subscribers: pending.subscribers ?? null
      },
      update: {
        authMode: 'oauth',
        refreshToken,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        channelUrl: pending.channelUrl ?? null,
        handle: pending.handle ?? null,
        avatar: pending.avatar ?? null,
        subscribers: pending.subscribers ?? null,
        connectedAt: new Date()
      }
    })

    console.log(
      `[youtube] Channel connected via one-click OAuth: ${channel.channelTitle} (${channel.channelId})${mismatched ? ' — note: different from the entered channel' : ''}`
    )

    return landingPage({
      ok: true,
      title: mismatched ? 'Connected — different channel!' : 'Channel connected!',
      detail: mismatched
        ? `Connected to "${channel.channelTitle}" — this is the channel of the Google account you just signed in with (not the one you typed earlier).`
        : `"${channel.channelTitle}" is now connected. AutoTube can upload to it any time — even with your laptop off. You never need to sign in again.`,
      channelTitle: channel.channelTitle,
      channelId: channel.channelId,
      mismatched
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Sign-in failed.'
    console.error(`[youtube] OAuth callback failed: ${message}`)
    return landingPage({
      ok: false,
      title: 'Connection failed',
      detail: message.slice(0, 300)
    })
  }
}
