// Custom-thumbnail upload path E2E — REAL upload lib vs local mock (3032).
process.env.YOUTUBE_OAUTH_BASE = 'http://localhost:3032'
process.env.YOUTUBE_API_BASE = 'http://localhost:3032'
const { uploadVideo } = await import('../src/lib/youtube/upload')
const fs = await import('fs')

const videoPath = '/tmp/autotube-videos/vid-1788319418077-pl4pmn/output.mp4'
const thumbPath = '/home/z/my-project/db/thumbnails/vid-test-thumb-01/1788337561945.jpg'
console.log('[test] video', fs.statSync(videoPath).size, 'bytes | thumb', fs.statSync(thumbPath).size, 'bytes')

const result = await uploadVideo(
  { clientId: 'mock-client-id', clientSecret: 'mock-client-secret', refreshToken: 'mock-refresh-token' },
  {
    filePath: videoPath,
    title: 'Custom thumbnail path test',
    description: 'AI viral thumbnail should be POSTed to thumbnails/set.',
    tags: ['mock'],
    privacy: 'public',
    categoryId: '27',
    thumbnailPath: thumbPath
  }
)
console.log('[test] videoId:', result.videoId, '| url:', result.url, '| thumbnailSet:', result.thumbnailSet)
console.log(result.thumbnailSet ? 'PASS: AI thumbnail uploaded with the video' : 'FAIL: thumbnail not set')
