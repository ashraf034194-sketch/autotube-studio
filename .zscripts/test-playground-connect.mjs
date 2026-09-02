// Standalone E2E of the ZERO-SETUP "Playground key" connect path:
//   resolveUploadCredentials (playground mode) → refresh via Google's own
//   OAuth Playground backend proxy → channels.list(mine)
// using the local mock Google/YouTube API (mini-services/youtube-mock:3032),
// which mirrors the real playground proxy response shape. No real quota.
//
//   bun .zscripts/test-playground-connect.mjs
process.env.YOUTUBE_OAUTH_BASE = 'http://localhost:3032'
process.env.YOUTUBE_API_BASE = 'http://localhost:3032'
process.env.YOUTUBE_PLAYGROUND_BASE = 'http://localhost:3032'
// make sure env app-creds are NOT present → playground mode must engage
delete process.env.GOOGLE_CLIENT_ID
delete process.env.GOOGLE_CLIENT_SECRET

const { db } = await import('../src/lib/db')
const { resolveUploadCredentials, playgroundClientCredentials } = await import('../src/lib/youtube/oauth')
const { fetchMyChannel } = await import('../src/lib/youtube/upload')

let failures = 0
const check = (name, cond, detail = '') => {
  console.log(`[test] ${cond ? 'PASS' : 'FAIL'} — ${name}${detail ? ` (${detail})` : ''}`)
  if (!cond) failures++
}

// 1 — the public Playground client resolves
const pg = playgroundClientCredentials()
check('playground client id', pg.clientId.length > 20, pg.clientId.slice(0, 32) + '…')

// 2 — simulate a saved zero-setup connection (authMode "playground")
await db.youtubeSettings.upsert({
  where: { id: 'singleton' },
  create: { id: 'singleton', authMode: 'playground', refreshToken: 'mock-refresh-token' },
  update: { authMode: 'playground', refreshToken: 'mock-refresh-token' }
})

// 3 — resolveUploadCredentials must flag the playground proxy path
const creds = await resolveUploadCredentials()
check('resolve → playground client', creds.clientId === pg.clientId)
check('resolve → viaPlayground flag', creds.viaPlayground === true)
check('resolve → stored refresh token', creds.refreshToken === 'mock-refresh-token')

// 4 — refresh via the PLAYGROUND PROXY + read own channel through the mock
//     (the exact connect-verify call the settings route makes)
const channel = await fetchMyChannel(creds)
check(
  'fetchMyChannel via playground proxy',
  channel.channelId === 'UC-mock-channel-123' && channel.channelTitle === 'Mock Test Channel',
  `${channel.channelId} / ${channel.channelTitle}`
)

// 5 — wrong key → precise, honest error (through the same proxy path)
let badErr = ''
try {
  await fetchMyChannel({ clientId: pg.clientId, clientSecret: '', refreshToken: 'wrong-token', viaPlayground: true })
} catch (e) {
  badErr = e.message
}
check('bad key → clear error', badErr.includes('invalid_grant'), badErr.slice(0, 90))

// cleanup — leave the db exactly as it was (not connected)
await db.youtubeSettings.deleteMany({ where: { id: 'singleton' } })

console.log(failures === 0 ? '[test] ALL PASS ✅' : `[test] ${failures} FAILURE(S) ❌`)
process.exit(failures === 0 ? 0 : 1)
