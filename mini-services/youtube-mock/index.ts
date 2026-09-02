// ── Mock Google/YouTube API — E2E test double (port 3032) ────────────────────
//
// Stands in for oauth2.googleapis.com + googleapis.com so the REAL upload
// client (src/lib/youtube/upload.ts) can be exercised end-to-end without
// touching real quota. Used by .zscripts/test-youtube-upload.mjs with
// YOUTUBE_OAUTH_BASE=http://localhost:3032 YOUTUBE_API_BASE=http://localhost:3032.
//
//   POST /token                              → access token (mock)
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
      if (!body.includes('grant_type=refresh_token') || !body.includes('refresh_token=mock-refresh-token')) {
        return Response.json(
          { error: 'invalid_grant', error_description: 'Mock: wrong refresh token' },
          { status: 400 }
        )
      }
      return Response.json({ access_token: 'mock-access-token', expires_in: 3600, token_type: 'Bearer' })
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
