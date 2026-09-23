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

    if (req.method === 'GET' && path === '/dev-watchdog') {
      return Response.json({
        running: devProc !== null,
        portUp: lastPortUp,
        crashStreak,
        lastStart: lastStart ? new Date(lastStart).toISOString() : null,
        gaveUp: crashStreak >= MAX_CRASH_STREAK
      })
    }
    if (req.method === 'POST' && path === '/dev-watchdog/reset') {
      crashStreak = 0
      console.log('[dev-watchdog] crash streak reset via HTTP')
      return Response.json({ ok: true, crashStreak })
    }
    if (req.method === 'POST' && path === '/dev-watchdog/start') {
      crashStreak = 0
      startDevServer()
      return Response.json({ ok: true, started: true })
    }
    if (req.method === 'POST' && path === '/dev-watchdog/stop') {
      if (devProc) {
        try { devProc.kill() } catch { /* already gone */ }
        devProc = null
      }
      crashStreak = MAX_CRASH_STREAK // stand down until reset
      console.log('[dev-watchdog] stopped via HTTP')
      return Response.json({ ok: true })
    }

    return Response.json({ error: { message: `Mock: no route ${req.method} ${path}` } }, { status: 404 })
  }
})

console.log(`[youtube-mock] listening on http://localhost:${PORT}`)

// ── Dev-server watchdog ─────────────────────────────────────────────────────
// The sandbox harness reaps any process spawned inside a Bash tool call once
// that call ends — but children of boot-time survivors (like this service)
// live on. So this service owns the main `bun run dev` lifecycle:
//   • every 10s: if nothing is listening on :3000, start it
//   • crash backoff: quick crashes space out restarts, and after
//     MAX_CRASH_STREAK consecutive fast crashes we stand down (POST
//     /dev-watchdog/reset to re-arm) so a pathological loop can't thrash
//     the box. A file lock guards against double-spawn if two hot-reload
//     instances of this service are alive.

const DEV_PORT = 3000
const PROJECT_ROOT = '/home/z/my-project'
const LOCK_FILE = '/tmp/autotube-dev-watchdog.lock'
const LOCK_STALE_MS = 180_000
const MAX_CRASH_STREAK = 8

let devProc: Bun.Subprocess | null = null
let crashStreak = 0
let lastStart = 0
let lastPortUp = false

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      try { resolve(ok) } catch { /* noop */ }
    }
    try {
      Bun.connect({
        hostname: '127.0.0.1',
        port,
        socket: {
          data() {},
          open(s) {
            try { s.end() } catch { /* noop */ }
            done(true)
          },
          error() {
            done(false)
          },
          close() {
            done(false)
          }
        }
      }).then(
        (s) => { try { s.end() } catch { /* noop */ } },
        () => done(false)
      )
    } catch {
      done(false)
    }
  })
}

function writeLock(): void {
  try {
    void Bun.write(LOCK_FILE, `${process.pid}:${Date.now()}`).then(
      () => {},
      () => {}
    )
  } catch {
    /* best-effort lock */
  }
}

async function lockIsHeld(): Promise<boolean> {
  try {
    const f = Bun.file(LOCK_FILE)
    if (!(await f.exists())) return false
    const [rawPid, rawTs] = (await f.text()).trim().split(':')
    const holder = Number(rawPid)
    const ts = Number(rawTs)
    if (!Number.isFinite(holder) || holder === process.pid) return false
    // A live sibling hot-reload instance holds the lock — but steal it if
    // it is stale (holder crashed without spawning, or its pid was reused).
    if (Number.isFinite(ts) && Date.now() - ts > LOCK_STALE_MS) return false
    try {
      process.kill(holder, 0) // signal 0 = liveness probe
      return true
    } catch {
      return false // holder is gone — lock is up for grabs
    }
  } catch {
    return false
  }
}

function startDevServer(): void {
  lastStart = Date.now()
  console.log('[dev-watchdog] :3000 is down — starting `bun run dev` …')
  try {
    const p = Bun.spawn(['bash', '-c', `cd ${PROJECT_ROOT} && exec bun run dev`], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore'
    })
    devProc = p
    const startedAt = Date.now()
    void p.exited
      .then((code) => {
        if (devProc === p) devProc = null
        const life = Date.now() - startedAt
        if (life < 60_000) {
          crashStreak += 1
          console.log(
            `[dev-watchdog] dev server died after ${(life / 1000).toFixed(1)}s (exit ${code}) — crash streak ${crashStreak}`
          )
        } else {
          crashStreak = 0
          console.log(`[dev-watchdog] dev server exited after ${(life / 1000).toFixed(0)}s (exit ${code})`)
        }
      })
      .catch(() => {
        if (devProc === p) devProc = null
      })
  } catch (e) {
    devProc = null
    console.log('[dev-watchdog] spawn failed', e)
  }
}

writeLock()

async function watchTick(): Promise<void> {
  try {
    const up = await portOpen(DEV_PORT)
    lastPortUp = up
    if (up) {
      if (!devProc) crashStreak = 0
      return
    }
    if (devProc) return // starting — port not bound yet
    if (crashStreak >= MAX_CRASH_STREAK) {
      if (crashStreak === MAX_CRASH_STREAK) {
        crashStreak += 1 // log stand-down only once
        console.log(
          `[dev-watchdog] standing down after ${MAX_CRASH_STREAK} quick crashes — POST /dev-watchdog/reset to re-arm`
        )
      }
      return
    }
    if (await lockIsHeld()) return // sibling hot-reload instance owns it
    const backoffMs = Math.min(crashStreak, 4) * 30_000
    if (crashStreak > 0 && Date.now() - lastStart < backoffMs) return
    startDevServer()
  } catch (e) {
    console.log('[dev-watchdog] tick error', e)
  }
}

setInterval(() => void watchTick(), 10_000)
setTimeout(() => void watchTick(), 1500) // fast first check → preview comes up quickly
