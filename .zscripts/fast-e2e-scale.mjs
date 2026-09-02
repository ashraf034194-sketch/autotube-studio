// SCALE E2E: 40 images / ~3-min voiceover — validates the fast pipeline at
// realistic multi-boundary scale (40 timeline entries), timing + duration.
// Run: bun /home/z/my-project/.zscripts/fast-e2e-scale.mjs
import { execFileSync } from 'child_process'
import fs from 'fs'

const BASE = 'http://localhost:3000'
const IMAGE_ROOT = '/tmp/autotube-images'

const PALETTE = [
  ['0xFF0000', [255, 0, 0]], ['0x00FF00', [0, 255, 0]], ['0xFFFF00', [255, 255, 0]],
  ['0x00FFFF', [0, 255, 255]], ['0xFF00FF', [255, 0, 255]], ['0xFF8C00', [255, 140, 0]]
]
const N = 40

// 40 distinct one-sentence chunks with concrete scenery
const SENTENCES = [
  'The old harbor wakes slowly under a veil of morning mist.',
  'Fishermen coil their ropes while gulls circle the wooden pier.',
  'A red lighthouse guards the narrow entrance to the bay.',
  'Salt crusts the stone steps that lead down to the water.',
  'The tide leaves ribbons of dark seaweed across the sand.',
  'A lone sail tilts against the pale horizon of the sea.',
  'Nets hang like curtains across the shadowed boat shed.',
  'Rust paints orange streaks along the hull of a trawler.',
  'Children chase the foam along the cold empty beach.',
  'The market stalls fill with silver fish and crushed ice.',
  'Banners crack in the wind above the harbor square.',
  'An old captain counts his crew beneath a gray sky.',
  'The bell buoy rocks between two long rolling swells.',
  'Waves carve arches into the soft chalk cliffs nearby.',
  'A dog runs ahead of its owner along the wet promenade.',
  'The ferry horn echoes across the still morning water.',
  'Ropes and pulleys creak on the masts of small boats.',
  'Sunlight breaks through clouds and gilds the wet stones.',
  'Shadows shorten as the town shakes off its sleep.',
  'The chandlery window glows with brass lamps and rope.',
  'Women in scarves carry baskets of mussels up the lane.',
  'The smell of tar and coffee drifts from the waterfront.',
  'Gulls argue loudly over a broken crate of fish.',
  'The breakwater absorbs each wave with a heavy sigh.',
  'Green moss softens the edges of the harbor wall.',
  'A blue crane lifts cargo from the hold of a freighter.',
  'The tide turns and small boats begin to leave the dock.',
  'Engines cough and settle into a steady working rhythm.',
  'The harbor master watches the traffic from his tower.',
  'White gauze clouds stretch thin above the mast heads.',
  'Boats scatter across the bay like seeds on the wind.',
  'The afternoon light turns the water into hammered silver.',
  'Long shadows lean from the warehouses by the quay.',
  'The chandlers close their shutters against the glare.',
  'The first lamps flicker on along the darkening street.',
  'The sea turns pewter under a bruised evening sky.',
  'Boats return heavy and slow with the day’s catch.',
  'Stars appear above the silent masts of the marina.',
  'The lighthouse beam sweeps the sleeping harbor all night.',
  'Tomorrow the tide will bring the whole world back again.'
]

const imageJobId = `scale-${Date.now()}`
const dir = `${IMAGE_ROOT}/${imageJobId}`
fs.mkdirSync(dir, { recursive: true })
for (let i = 0; i < N; i++) {
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=${PALETTE[i % 6][0]}:s=1920x1080`,
    '-vf', `drawtext=text='IMG_${i}':fontsize=220:fontcolor=white:x=(w-text_w)/2:y=(h-text_h)/2`,
    '-frames:v', '1', `${dir}/${i}.jpg`
  ])
}
console.log(`[scale] staged ${N} images (${imageJobId})`)

// ── voiceover ──
const tVo = Date.now()
const voPost = await fetch(`${BASE}/api/voiceover`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: SENTENCES.join(' '), voice: 'en-US-ChristopherNeural' })
})
const voStart = await voPost.json()
const voJobId = voStart.data?.jobId ?? voStart.jobId
let voData = null
for (;;) {
  await new Promise((r) => setTimeout(r, 2000))
  const poll = await fetch(`${BASE}/api/voiceover?jobId=${voJobId}`)
  const j = await poll.json()
  if (!j.success) throw new Error(`voiceover failed: ${j.error}`)
  if (j.data.status === 'done') { voData = j.data; break }
  process.stdout.write(`\r  vo ${j.data.completedChunks}/${j.data.totalChunks}   `)
}
console.log(`\n[scale] voiceover done in ${((Date.now() - tVo) / 1000).toFixed(1)}s — ${voData.durationSeconds}s, ${voData.chunks.length} chunks`)

const chunks = voData.chunks
const imageCount = Math.min(N, chunks.length)

// ── video (fast pipeline, everything on) ──
const tVideo = Date.now()
const vPost = await fetch(`${BASE}/api/video`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    imageJobId,
    imageCount,
    audioBase64: voData.audioBase64,
    audioDuration: voData.durationSeconds,
    mimeType: 'audio/mpeg',
    script: SENTENCES.join(' '),
    chunks,
    captionsEnabled: true,
    transitionsEnabled: true,
    titleCardEnabled: true,
    textHighlightsEnabled: true,
    outroEnabled: true,
    musicSource: 'library',
    musicTrack: 'calm',
    resolution: '1080p'
  })
})
const vStart = await vPost.json()
const videoJobId = vStart.jobId
console.log(`[scale] video job ${videoJobId} (POST ${(Date.now() - tVideo) / 1000}s)`)

let snap = null
let lastProgress = -1
for (;;) {
  await new Promise((r) => setTimeout(r, 2000))
  const poll = await fetch(`${BASE}/api/video?jobId=${videoJobId}`)
  snap = await poll.json()
  if (snap.progress !== lastProgress) {
    console.log(`  [${((Date.now() - tVideo) / 1000).toFixed(0).padStart(4)}s] ${snap.stage} — ${snap.progress}%${snap.etaSeconds ? ` ETA ${snap.etaSeconds}s` : ''}`)
    lastProgress = snap.progress
  }
  if (snap.status === 'done' || snap.status === 'error') break
  if (Date.now() - tVideo > 15 * 60 * 1000) throw new Error('timeout')
}
if (snap.status !== 'done') throw new Error(`video failed: ${snap.error}`)
const wall = (Date.now() - tVideo) / 1000
console.log(`\n[scale] DONE: ${wall.toFixed(1)}s wall for ${snap.videoDuration}s content = ${(snap.videoDuration / wall).toFixed(2)}x realtime`)
console.log(`[scale] ${imageCount} images, ${(snap.fileSize / 1048576).toFixed(2)}MB, ${snap.videoWidth}x${snap.videoHeight}, title="${snap.titleCardText}", outro="${snap.outroCtaText}", highlights=${snap.textHighlightsCount}`)

// projected 20-min timing
console.log(`[scale] PROJECTION: a 20-min video ≈ ${(20 * 60 / (snap.videoDuration / wall) / 60).toFixed(1)} min wall-clock on this box`)

// spot sync probe: frame at chunk 20's midpoint should be IMG 20's color
const delay = snap.titleCardApplied ? 2.5 : 0
const c = chunks[20]
const t = delay + (c.startMs + c.endMs) / 2000
const out = `/tmp/autotube-videos/${videoJobId}/output.mp4`
const f = '/tmp/scale-probe.png'
execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', out, '-frames:v', '1', f])
fs.writeFileSync('/tmp/scale-probe.py', `
from PIL import Image
im = Image.open('${f}').convert('RGB')
w, h = im.size
top = im.crop((100, 40, w-100, 140))
px = list(top.getdata()); n = len(px)
print((sum(q[0] for q in px)//n, sum(q[1] for q in px)//n, sum(q[2] for q in px)//n))
`)
const rgb = JSON.parse(execFileSync('/home/z/.venv/bin/python3', ['/tmp/scale-probe.py'], { encoding: 'utf8' }))
const expected = PALETTE[20 % 6][1]
const near = (a, b) => Math.abs(a[0] - b[0]) <= 45 && Math.abs(a[1] - b[1]) <= 45 && Math.abs(a[2] - b[2]) <= 45
console.log(`[scale] sync probe @chunk20 mid (t=${t.toFixed(1)}s): expected IMG20 rgb${JSON.stringify(expected)}, got ${JSON.stringify(rgb)} → ${near(rgb, expected) ? 'PASS' : 'FAIL'}`)
process.exit(near(rgb, expected) ? 0 : 1)
