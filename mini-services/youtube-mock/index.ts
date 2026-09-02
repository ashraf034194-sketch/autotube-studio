// ── Mock Google/YouTube API — E2E test double (port 3032) ────────────────────
//
// Stands in for oauth2.googleapis.com + googleapis.com so the REAL upload
// client (src/lib/youtube/upload.ts) can be exercised end-to-end without
// touching real quota. Used by .zscripts/test-youtube-upload.mjs with
// YOUTUBE_OAUTH_BASE=http://localhost:3032 YOUTUBE_API_BASE=http://localhost:3032.
//
//   POST /token                              → access token (mock)
//     • grant_type=refresh_token (upload path)
//     • grant_type=authorization_code (one-click connect exchange) → also
//       returns refresh_token=mock-refresh-token
//   GET  /consent?redirect_uri&state          → mock Google consent page
//       with an "Allow" link back to the app's real callback route
//   GET  /youtube/v3/channels?mine=true       → one channel
//   POST /upload/youtube/v3/videos?…          → 200 + Location: /upload-session
//   PUT  /upload-session                      → consumes the body bytes,
//                                                returns { id: "vid-mock…" }
//   POST /youtube/v3/thumbnails/set?videoId=  → 200 {}
const PORT = 3032

let receivedBytes = 0
let lastVideoSize = 0

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url)
    const path = url.pathname

    if (req.method === 'POST' && path === '/token') {
      const body = await req.text()
      if (body.includes('grant_type=authorization_code')) {
        // one-click connect: exchange the code issued by /consent
        if (!body.includes('code=mock-auth-code')) {
          return Response.json(
            { error: 'invalid_grant', error_description: 'Mock: wrong auth code' },
            { status: 400 }
          )
        }
        return Response.json({
          access_token: 'mock-access-token',
          refresh_token: 'mock-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/youtube.upload'
        })
      }
      if (!body.includes('grant_type=refresh_token') || !body.includes('refresh_token=mock-refresh-token')) {
        return Response.json(
          { error: 'invalid_grant', error_description: 'Mock: wrong refresh token' },
          { status: 400 }
        )
      }
      return Response.json({ access_token: 'mock-access-token', expires_in: 3600, token_type: 'Bearer' })
    }

    if (req.method === 'POST' && path === '/refreshAccessToken') {
      // Google's OAuth Playground backend proxy (zero-setup connect path):
      // body { token_uri, refresh_token } → the "backend" attaches the
      // playground client creds itself. Mirrors the real response shape:
      // { success, access_token, expires_in, Response: { "Status-Code" } }
      let body: { refresh_token?: string } = {}
      try {
        body = (await req.json()) as { refresh_token?: string }
      } catch {
        /* fall through to the error shape */
      }
      if (body.refresh_token !== 'mock-refresh-token') {
        return Response.json({
          success: false,
          error: 'invalid_grant: Mock: wrong refresh token',
          Response: { 'Status-Code': 400, 'Reason-Phrase': 'Bad Request' }
        })
      }
      return Response.json({
        success: true,
        access_token: 'mock-access-token',
        expires_in: 3600,
        Response: { 'Status-Code': 200, 'Reason-Phrase': 'OK' }
      })
    }

    if (req.method === 'GET' && path === '/consent') {
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const state = url.searchParams.get('state') ?? ''
      const allowUrl = `${redirectUri}${redirectUri.includes('?') ? '&' : '?'}code=mock-auth-code&state=${encodeURIComponent(state)}`
      const denyUrl = `${redirectUri}${redirectUri.includes('?') ? '&' : '?'}error=access_denied`
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Mock Google consent</title></head>
         <body style="font-family:system-ui;padding:40px">
           <h2>Mock Google Sign-In</h2>
           <p>Choose an account to continue to AutoTube:</p>
           <p><b>mock-user@gmail.com</b> — Mock Test Channel</p>
           <p>
             <a href="${allowUrl}" id="allow" style="display:inline-block;padding:10px 22px;background:#1a73e8;color:#fff;border-radius:6px;text-decoration:none">Allow</a>
             &nbsp;
             <a href="${denyUrl}" id="deny" style="display:inline-block;padding:10px 22px;background:#fff;color:#1a73e8;border:1px solid #dadce0;border-radius:6px;text-decoration:none">Cancel</a>
           </p>
         </body></html>`,
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      )
    }

    if (req.method === 'GET' && path === '/youtube/v3/channels') {
      const auth = req.headers.get('authorization') ?? ''
      if (auth !== 'Bearer mock-access-token') {
        return Response.json({ error: { message: 'Mock: bad access token' } }, { status: 401 })
      }
      return Response.json({
        items: [{ id: 'UC-mock-channel-123', snippet: { title: 'Mock Test Channel' } }]
      })
    }

    if (req.method === 'POST' && path === '/upload/youtube/v3/videos') {
      const auth = req.headers.get('authorization') ?? ''
      if (auth !== 'Bearer mock-access-token') {
        return Response.json({ error: { message: 'Mock: bad access token' } }, { status: 401 })
      }
      const declared = req.headers.get('x-upload-content-length') ?? '0'
      console.log(`[youtube-mock] upload declared: ${declared} bytes, metadata: ${await req.text()}`)
      return new Response(null, {
        status: 200,
        headers: { Location: `http://localhost:${PORT}/upload-session?declared=${declared}` }
      })
    }

    if (req.method === 'PUT' && path === '/upload-session') {
      receivedBytes = 0
      const body = req.body
      if (body) {
        const reader = body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          receivedBytes += value?.byteLength ?? 0
        }
      }
      lastVideoSize = receivedBytes
      const declared = Number(url.searchParams.get('declared') ?? '0')
      const ok = declared === 0 || declared === receivedBytes
      console.log(
        `[youtube-mock] received ${receivedBytes} bytes (declared ${declared}) → ${ok ? 'OK' : 'SIZE MISMATCH'}`
      )
      return Response.json(
        ok
          ? { id: 'vid-mock-9x7', status: { uploadStatus: 'uploaded' } }
          : { error: { message: `Mock size mismatch: got ${receivedBytes}, expected ${declared}` } },
        { status: ok ? 200 : 400 }
      )
    }

    if (req.method === 'POST' && path === '/youtube/v3/thumbnails/set') {
      const len = Number(req.headers.get('content-length') ?? '0')
      console.log(`[youtube-mock] thumbnail received: ${len} bytes`)
      if (len < 1024) return Response.json({ error: { message: 'Mock: thumbnail too small' } }, { status: 400 })
      return Response.json({ items: [{ default: { url: 'https://mock/thumb.jpg' } }] })
    }

    return Response.json({ error: { message: `Mock: no route ${req.method} ${path}` } }, { status: 404 })
  }
})

console.log(`[youtube-mock] listening on http://localhost:${PORT}`)
