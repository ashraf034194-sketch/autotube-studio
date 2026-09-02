// Standalone E2E of the REAL upload client (src/lib/youtube/upload.ts)
// against the local mock Google/YouTube API (mini-services/youtube-mock:3032).
// Verifies: token exchange + cache, channel lookup, resumable init → streamed
// PUT (byte-exact), thumbnail set — the exact code path the scheduler runs,
// without touching real YouTube quota.
//
//   bun .zscripts/test-youtube-upload.mjs /path/to/video.mp4
process.env.YOUTUBE_OAUTH_BASE = 'http://localhost:3032'
process.env.YOUTUBE_API_BASE = 'http://localhost:3032'

const { getAccessToken, fetchMyChannel, uploadVideo } = await import('../src/lib/youtube/upload')
const fs = await import('fs')

const creds = {
  clientId: 'mock-client-id',
  clientSecret: 'mock-client-secret',
  refreshToken: 'mock-refresh-token'
}

const videoPath = process.argv[2] || '/tmp/autotube-videos/vid-1788334055448-rpnzg2/output.mp4'
if (!fs.existsSync(videoPath)) {
  console.error('[test] video file missing:', videoPath)
  process.exit(1)
}
const size = fs.statSync(videoPath).size
console.log('[test] using video', videoPath, size, 'bytes')

let failures = 0
const check = (name, cond, detail = '') => {
  console.log(`[test] ${cond ? 'PASS' : 'FAIL'} — ${name}${detail ? ` (${detail})` : ''}`)
  if (!cond) failures++
}

// 1 — token exchange + cache
let t0 = Date.now()
const token = await getAccessToken(creds)
check('token exchange', token === 'mock-access-token', `${Date.now() - t0}ms`)
t0 = Date.now()
const token2 = await getAccessToken(creds)
check('token cache hit', token2 === token && Date.now() - t0 < 50, `${Date.now() - t0}ms`)

// 1b — bad refresh token → precise error
let badErr = ''
try {
  await getAccessToken({ ...creds, refreshToken: 'wrong' })
} catch (e) {
  badErr = e.message
}
check('bad token → clear error', badErr.includes('Token exchange failed'), badErr.slice(0, 90))

// 2 — channel lookup
const channel = await fetchMyChannel(creds)
check('channel lookup', channel.channelId === 'UC-mock-channel-123' && channel.channelTitle === 'Mock Test Channel', channel.channelTitle)

// 3 — full resumable upload (streamed PUT, byte-exact) + thumbnail
const result = await uploadVideo(creds, {
  filePath: videoPath,
  title: 'Mock E2E — Sahara documentary test',
  description: 'Uploaded by the standalone mock E2E.\nSecond line.',
  tags: ['mock', 'e2e', 'autotube'],
  privacy: 'unlisted',
  categoryId: '27'
})
check('upload → video id', result.videoId === 'vid-mock-9x7', result.videoId)
check('watch url', result.url === 'https://www.youtube.com/watch?v=vid-mock-9x7')
check('thumbnail set', result.thumbnailSet === true)

console.log(failures === 0 ? '[test] ALL PASS ✅' : `[test] ${failures} FAILURE(S) ❌`)
process.exit(failures === 0 ? 0 : 1)
