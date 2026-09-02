// E2E: fast single-pass video assembly — timing, sync, karaoke, title/outro.
// Run: bun /home/z/my-project/.zscripts/fast-e2e.mjs
import { execFileSync } from 'child_process'
import fs from 'fs'

const BASE = 'http://localhost:3000'
const IMAGE_ROOT = '/tmp/autotube-images'

// ── 1. Image job: 6 images, tricky geometries, color-coded ──────────────────
const imageJobId = `e2e-${Date.now()}`
const dir = `${IMAGE_ROOT}/${imageJobId}`
fs.mkdirSync(dir, { recursive: true })
const IMAGES = [
  { i: 0, size: '3840x2160', color: '0xFF0000', name: 'red' },    // 4K
  { i: 1, size: '1920x1080', color: '0x00FF00', name: 'green' },  // exact 16:9
  { i: 2, size: '800x1200', color: '0xFFFF00', name: 'yellow' },  // portrait
  { i: 3, size: '3000x900', color: '0x00FFFF', name: 'cyan' },    // panorama
  { i: 4, size: '640x360', color: '0xFF00FF', name: 'magenta' },  // small (upscale)
  { i: 5, size: '1440x1080', color: '0xFF8C00', name: 'orange' }  // 4:3
]
for (const im of IMAGES) {
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=${im.color}:s=${im.size}`,
    '-vf', `drawtext=text='IMG_${im.i}':fontsize=220:fontcolor=white:x=(w-text_w)/2:y=(h-text_h)/2`,
    '-frames:v', '1', `${dir}/${im.i}.jpg`
  ])
}
console.log(`[e2e] staged ${IMAGES.length} color-coded images (${imageJobId})`)

// ── 2. Real voiceover (Edge-TTS) with per-word timings ───────────────────────
const SCRIPT = 'The red desert stretches beyond the horizon under a burning sun. Ancient rivers carved deep canyons through the stone over millions of years. Golden light spills across the valley when evening arrives. A single traveler walks the narrow path beside the quiet water. Storm clouds gather slowly above the distant mountains. Finally the stars emerge one by one over the sleeping valley.'

const tVo = Date.now()
const voPost = await fetch(`${BASE}/api/voiceover`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: SCRIPT, voice: 'en-US-ChristopherNeural' })
})
const voStart = await voPost.json()
if (!voStart.success) throw new Error(`voiceover start failed: ${JSON.stringify(voStart)}`)
const voJobId = voStart.data?.jobId ?? voStart.jobId
console.log(`[e2e] voiceover job ${voJobId} started`)

let voData = null
for (;;) {
  await new Promise((r) => setTimeout(r, 1500))
  const poll = await fetch(`${BASE}/api/voiceover?jobId=${voJobId}`)
  const j = await poll.json()
  if (!j.success) throw new Error(`voiceover failed: ${j.error}`)
  if (j.data.status === 'done') { voData = j.data; break }
  process.stdout.write(`\r  voiceover ${j.data.completedChunks}/${j.data.totalChunks}   `)
}
console.log(`\n[e2e] voiceover done in ${((Date.now() - tVo) / 1000).toFixed(1)}s — duration ${voData.durationSeconds}s, ${voData.chunks.length} chunks`)

const chunks = voData.chunks
const audioDuration = voData.durationSeconds
const imageCount = Math.min(IMAGES.length, chunks.length)

// ── 3. Video assembly (FAST pipeline) with EVERYTHING on ─────────────────────
const tVideo = Date.now()
const vPost = await fetch(`${BASE}/api/video`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    imageJobId,
    imageCount,
    audioBase64: voData.audioBase64,
    audioDuration,
    mimeType: 'audio/mpeg',
    script: SCRIPT,
    chunks,
    captionsEnabled: true,
    transitionsEnabled: true,   // fast pipeline ignores xfade (hard cuts)
    titleCardEnabled: true,
    textHighlightsEnabled: true,
    outroEnabled: true,
    musicSource: 'library',
    musicTrack: 'calm',
    resolution: '1080p'
  })
})
const vStart = await vPost.json()
if (!vStart.jobId) throw new Error(`video start failed: ${JSON.stringify(vStart)}`)
const videoJobId = vStart.jobId
console.log(`[e2e] video job ${videoJobId} started (POST took ${((Date.now() - tVideo) / 1000).toFixed(1)}s incl. LLM pre-calls)`)

let snap = null
let lastProgress = -1
for (;;) {
  await new Promise((r) => setTimeout(r, 1500))
  const poll = await fetch(`${BASE}/api/video?jobId=${videoJobId}`)
  snap = await poll.json()
  if (snap.progress !== lastProgress) {
    console.log(`  [${((Date.now() - tVideo) / 1000).toFixed(1).padStart(6)}s] ${snap.stage} — ${snap.progress}%${snap.etaSeconds ? ` (ETA ${snap.etaSeconds}s)` : ''}`)
    lastProgress = snap.progress
  }
  if (snap.status === 'done' || snap.status === 'error') break
  if (Date.now() - tVideo > 10 * 60 * 1000) throw new Error('video timed out (10 min)')
}
if (snap.status !== 'done') throw new Error(`video failed: ${snap.error}`)
const videoWall = (Date.now() - tVideo) / 1000
console.log(`\n[e2e] VIDEO DONE in ${videoWall.toFixed(1)}s for a ${snap.videoDuration}s video — ${(snap.videoDuration / videoWall).toFixed(2)}x realtime`)
console.log(`[e2e] features: kb=${snap.kenBurnsApplied} transitions=${snap.transitionsApplied} titleCard=${snap.titleCardApplied} ("${snap.titleCardText}") highlights=${snap.textHighlightsApplied}(${snap.textHighlightsCount}) outro=${snap.outroApplied} ("${snap.outroCtaText}") karaoke=${snap.wordSyncApplied} music=${snap.musicLabel}`)
console.log(`[e2e] output: ${(snap.fileSize / 1048576).toFixed(2)}MB, ${snap.videoWidth}x${snap.videoHeight}, ${snap.videoDuration}s`)

// ── 4. Pixel verification ────────────────────────────────────────────────────
const out = '/tmp/autotube-videos/' + videoJobId + '/output.mp4'
const delay = snap.titleCardApplied ? 2.5 : 0
const total = snap.videoDuration
const frame = (t) => `/tmp/e2e-frame-${String(t).replace('.', '_')}.png`

function imgIdxAt(t) {
  const a = t - delay // audio-relative
  for (let i = chunks.length - 1; i >= 0; i--) {
    if (a >= chunks[i].startMs / 1000 - 0.05) return Math.min(i, imageCount - 1)
  }
  return 0
}
const probes = []
for (const c of [1, 2, 3, 4]) {
  const tMid = delay + (chunks[c].startMs + chunks[c].endMs) / 2000
  probes.push({ t: tMid, idx: imgIdxAt(tMid), what: `chunk${c} mid` })
}
const c3 = chunks[3]
probes.push({ t: delay + c3.startMs / 1000 - 0.28, idx: 2, what: 'just BEFORE switch to 3' })
probes.push({ t: delay + c3.startMs / 1000 + 0.32, idx: 3, what: 'just AFTER switch to 3' })

for (const p of probes) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(p.t), '-i', out, '-frames:v', '1', frame(p.t)])
}
const titleT = 1.2
if (snap.titleCardApplied) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(titleT), '-i', out, '-frames:v', '1', frame(titleT)])
}
const outroT = Math.max(0, total - 1.8)
execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(outroT), '-i', out, '-frames:v', '1', frame(outroT)])

const pyCode = `
from PIL import Image
import json
def analyze(p):
    im = Image.open(p).convert('RGB')
    w, h = im.size
    top = im.crop((100, 40, w-100, 140))
    px = list(top.getdata()); n = len(px)
    r = sum(q[0] for q in px)//n; g = sum(q[1] for q in px)//n; b = sum(q[2] for q in px)//n
    bot = im.crop((200, h-150, w-200, h-20))
    white = sum(1 for q in bot.getdata() if q[0]>200 and q[1]>200 and q[2]>200)
    bright = im.crop((w//2-400, h//2-150, w//2+400, h//2+150))
    cwhite = sum(1 for q in bright.getdata() if q[0]>200 and q[1]>200 and q[2]>200)
    return (r, g, b, white, cwhite)
res = {'frames': [], 'extra': []}
for fr in ${JSON.stringify(probes.map((p) => ({ f: frame(p.t), idx: p.idx, what: p.what })))}:
    r,g,b,white,cw = analyze(fr['f'])
    res['frames'].append({'what': fr['what'], 'idx': fr['idx'], 'rgb': [r,g,b], 'karaokeWhitePx': white})
for fr in ${JSON.stringify([
  snap.titleCardApplied ? { f: frame(titleT), what: 'title card' } : null,
  { f: frame(outroT), what: 'outro card' }
].filter(Boolean))}:
    r,g,b,white,cw = analyze(fr['f'])
    res['extra'].append({'what': fr['what'], 'rgb': [r,g,b], 'centerWhitePx': cw, 'bottomWhitePx': white})
print(json.dumps(res))
`
fs.writeFileSync('/tmp/e2e-verify.py', pyCode)
const pyOut = execFileSync('/home/z/.venv/bin/python3', ['/tmp/e2e-verify.py'], { encoding: 'utf-8' })
const ver = JSON.parse(pyOut.match(/\{[\s\S]*\}/)[0])

const COLORS = { 0: [255, 0, 0], 1: [0, 255, 0], 2: [255, 255, 0], 3: [0, 255, 255], 4: [255, 0, 255], 5: [255, 140, 0] }
let pass = 0, fail = 0
const near = (a, b, tol) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol
for (const f of ver.frames) {
  const exp = COLORS[f.idx]
  const ok = near(f.rgb, exp, 45)
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'PASS' : 'FAIL'} image@${f.what}: expected IMG${f.idx} rgb${JSON.stringify(exp)}, got ${JSON.stringify(f.rgb)} (karaoke white px: ${f.karaokeWhitePx})`)
}
const karaokeAny = ver.frames.some((f) => f.karaokeWhitePx > 400)
console.log(`  ${karaokeAny ? 'PASS' : 'FAIL'} karaoke captions visible (white pixels in bottom band)`)
if (karaokeAny) pass++; else fail++
for (const e of ver.extra) {
  if (e.what === 'title card') {
    const ok = e.centerWhitePx > 800
    if (ok) pass++; else fail++
    console.log(`  ${ok ? 'PASS' : 'FAIL'} title card text visible (center white px: ${e.centerWhitePx}), bg rgb ${JSON.stringify(e.rgb)} (blurred red expected)`)
  } else {
    const ok = e.centerWhitePx > 800 && e.rgb[0] > e.rgb[2]
    if (ok) pass++; else fail++
    console.log(`  ${ok ? 'PASS' : 'FAIL'} outro card text visible (center white px: ${e.centerWhitePx}), dark bg rgb ${JSON.stringify(e.rgb)}`)
  }
}
console.log(`\n[e2e] RESULT: ${pass} pass / ${fail} fail — video ${videoWall.toFixed(1)}s wall for ${snap.videoDuration}s content (${(snap.videoDuration / videoWall).toFixed(2)}x realtime)`)
fs.writeFileSync('/tmp/e2e-result.json', JSON.stringify({ videoJobId, imageJobId, videoWall, snap, ver }))
process.exit(fail > 0 ? 1 : 0)
