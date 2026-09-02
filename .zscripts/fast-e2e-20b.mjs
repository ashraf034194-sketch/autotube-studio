// E2E (Task 20-b): 3-5s image windows (60-char chunks) + 100% caption coverage
// (synthesized word timings for a words-stripped chunk) + compressed download.
// Run: bun /home/z/my-project/.zscripts/fast-e2e-20b.mjs
import { execFileSync } from 'child_process'
import fs from 'fs'

const BASE = 'http://localhost:3000'
const IMAGE_ROOT = '/tmp/autotube-images'
const VIDEO_ROOT = '/tmp/autotube-videos'

// ── 1. Image job: 7 images, color-coded, tricky geometries ───────────────────
const imageJobId = `e2e20b-${Date.now()}`
const dir = `${IMAGE_ROOT}/${imageJobId}`
fs.mkdirSync(dir, { recursive: true })
const IMAGES = [
  { i: 0, size: '3840x2160', color: '0xFF0000', name: 'red' },    // 4K
  { i: 1, size: '1920x1080', color: '0x00FF00', name: 'green' },  // exact 16:9
  { i: 2, size: '800x1200', color: '0xFFFF00', name: 'yellow' },  // portrait
  { i: 3, size: '3000x900', color: '0x00FFFF', name: 'cyan' },    // panorama
  { i: 4, size: '640x360', color: '0xFF00FF', name: 'magenta' },  // small (upscale)
  { i: 5, size: '1440x1080', color: '0xFF8C00', name: 'orange' }, // 4:3
  { i: 6, size: '2560x1440', color: '0x8A2BE2', name: 'purple' }  // QHD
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
// 7 sentences, each 38-47 chars → with CHUNK_MAX_CHARS=60 each sentence is its
// own chunk → 7 chunks, each ~3s spoken → image windows in the 3-5s target.
const SCRIPT = 'The red desert stretches beyond the horizon. Ancient rivers carved deep canyons here. Golden light spills across the quiet valley. A lone traveler walks the narrow path. Storm clouds gather above the mountains. Wind whispers through the empty canyon. Finally the stars emerge over the valley.'
console.log(`[e2e] script: ${SCRIPT.length} chars, ${SCRIPT.split(/[.!?]+/).filter((s) => s.trim()).length} sentences`)

const tVo = Date.now()
const voPost = await fetch(`${BASE}/api/voiceover`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: SCRIPT, voice: 'en-US-ChristopherNeural' })
})
const voStart = await voPost.json()
if (!voStart.success) throw new Error(`voiceover start failed: ${JSON.stringify(voStart)}`)
const voJobId = voStart.data?.jobId ?? voStart.jobId

let voData = null
for (;;) {
  await new Promise((r) => setTimeout(r, 1500))
  const poll = await fetch(`${BASE}/api/voiceover?jobId=${voJobId}`)
  const j = await poll.json()
  if (!j.success) throw new Error(`voiceover failed: ${j.error}`)
  if (j.data.status === 'done') { voData = j.data; break }
  process.stdout.write(`\r  voiceover ${j.data.completedChunks}/${j.data.totalChunks}   `)
}
const chunks = voData.chunks
const audioDuration = voData.durationSeconds
console.log(`\n[e2e] voiceover done in ${((Date.now() - tVo) / 1000).toFixed(1)}s — ${audioDuration}s, ${chunks.length} chunks (avg ${SCRIPT.length / chunks.length} chars/chunk, max ${Math.max(...chunks.map((c) => c.text.length))} chars)`)
if (chunks.length < 6) throw new Error(`expected >= 6 chunks, got ${chunks.length}`)

// ── 3. Strip word timings from ONE chunk → exercises the synthesis path ──────
const SYNTH_IDX = 2
const wordsBefore = (chunks[SYNTH_IDX].words ?? []).length
delete chunks[SYNTH_IDX].words
console.log(`[e2e] chunk ${SYNTH_IDX} ("${chunks[SYNTH_IDX].text.slice(0, 40)}…") words stripped (${wordsBefore} word timings removed) — synthesis must rebuild them`)

// ── 4. Video assembly (FAST pipeline) with EVERYTHING on ─────────────────────
const tVideo = Date.now()
const vPost = await fetch(`${BASE}/api/video`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    imageJobId,
    imageCount: Math.min(IMAGES.length, chunks.length),
    audioBase64: voData.audioBase64,
    audioDuration,
    mimeType: 'audio/mpeg',
    script: SCRIPT,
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
if (!vStart.jobId) throw new Error(`video start failed: ${JSON.stringify(vStart)}`)
const videoJobId = vStart.jobId
console.log(`[e2e] video job ${videoJobId} started`)

// Poll — and grab the global ASS as soon as Stage B writes it (it is deleted
// in the final cleanup, so we must read it mid-flight).
const assPath = `${VIDEO_ROOT}/${videoJobId}/captions-global.ass`
let assText = null
let snap = null
let lastProgress = -1
for (;;) {
  await new Promise((r) => setTimeout(r, 1500))
  if (assText === null && fs.existsSync(assPath)) assText = fs.readFileSync(assPath, 'utf-8')
  const poll = await fetch(`${BASE}/api/video?jobId=${videoJobId}`)
  snap = await poll.json()
  if (snap.progress !== lastProgress) {
    console.log(`  [${((Date.now() - tVideo) / 1000).toFixed(1).padStart(6)}s] ${snap.stage} — ${snap.progress}%`)
    lastProgress = snap.progress
  }
  if (snap.status === 'done' || snap.status === 'error') break
  if (Date.now() - tVideo > 10 * 60 * 1000) throw new Error('video timed out (10 min)')
}
if (snap.status !== 'done') throw new Error(`video failed: ${snap.error}`)
const videoWall = (Date.now() - tVideo) / 1000
const out = `${VIDEO_ROOT}/${videoJobId}/output.mp4`
const delay = snap.titleCardApplied ? 2.5 : 0
const total = snap.videoDuration
console.log(`\n[e2e] VIDEO DONE in ${videoWall.toFixed(1)}s — ${(snap.videoDuration / videoWall).toFixed(2)}x realtime, ${(snap.fileSize / 1048576).toFixed(2)}MB, ${snap.videoWidth}x${snap.videoHeight}, karaoke=${snap.wordSyncApplied}`)

let pass = 0, fail = 0
const check = (ok, label) => { if (ok) { pass++; console.log(`  PASS ${label}`) } else { fail++; console.log(`  FAIL ${label}`) } }

// ── 5a. Geometry + duration ──────────────────────────────────────────────────
const probe = (args) => execFileSync('ffprobe', ['-v', 'error', ...args], { encoding: 'utf-8' }).trim()
const geoOut = JSON.parse(probe(['-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', out]))
check(geoOut.streams[0].width === 1920 && geoOut.streams[0].height === 1080, `output is exactly 1920x1080 (${geoOut.streams[0].width}x${geoOut.streams[0].height})`)
const durSec = parseFloat(probe(['-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', out]))
const expectedDur = delay + audioDuration + (snap.outroApplied ? 3.5 : 0)
check(Math.abs(durSec - expectedDur) <= 0.35, `duration matches: measured ${durSec.toFixed(2)}s vs expected ${expectedDur.toFixed(2)}s (audio ${audioDuration}s)`)

// ── 5b. Image windows: max ≤ 5s (60-char chunks) ─────────────────────────────
const imageCount = Math.min(IMAGES.length, chunks.length)
const windows = []
for (let i = 0; i < imageCount; i++) {
  const start = i === 0 ? delay : delay + chunks[i].startMs / 1000
  const end = i === imageCount - 1 ? delay + audioDuration : delay + chunks[i + 1].startMs / 1000
  windows.push({ i, start, end, dur: end - start })
}
const wDur = windows.map((w) => w.dur)
const wMax = Math.max(...wDur), wMin = Math.min(...wDur), wAvg = wDur.reduce((a, b) => a + b, 0) / wDur.length
console.log(`[e2e] image windows (s): ${windows.map((w) => `img${w.i}:${w.dur.toFixed(2)}`).join(' ')}`)
console.log(`[e2e] window stats: min/avg/max = ${wMin.toFixed(2)}/${wAvg.toFixed(2)}/${wMax.toFixed(2)}s`)
check(wMax <= 5.0, `max image window ≤ 5s (got ${wMax.toFixed(2)}s)`)
check(wMin >= 1.0, `min image window ≥ 1s (got ${wMin.toFixed(2)}s — not fragmenting)`)

// ── 5c. ASS caption coverage ≥ 95% of the narration timeline ─────────────────
const tsToSec = (ts) => {
  const m = /^(\d+):(\d+):(\d+)\.(\d+)$/.exec(ts)
  return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 100
}
if (assText === null) throw new Error('captions-global.ass never appeared during assembly')
const events = []
for (const line of assText.split('\n')) {
  if (!line.startsWith('Dialogue:')) continue
  const parts = line.slice('Dialogue:'.length).split(',')
  if (parts.length < 4) continue
  const style = parts[3]
  if (style !== 'Karaoke' && style !== 'Plain') continue // caption styles only
  events.push({ start: tsToSec(parts[1].trim()), end: tsToSec(parts[2].trim()) })
}
const narStart = delay, narEnd = delay + audioDuration
const clamped = events.map((e) => ({ start: Math.max(narStart, e.start), end: Math.min(narEnd, e.end) })).filter((e) => e.end > e.start).sort((a, b) => a.start - b.start)
const union = []
for (const e of clamped) {
  const last = union[union.length - 1]
  if (last && e.start <= last.end) last.end = Math.max(last.end, e.end)
  else union.push({ ...e })
}
const covered = union.reduce((a, u) => a + (u.end - u.start), 0)
const coveragePct = (covered / (narEnd - narStart)) * 100
console.log(`[e2e] ASS caption events: ${events.length} (Karaoke+Plain), union covers ${covered.toFixed(2)}s of ${((narEnd - narStart)).toFixed(2)}s narration → ${coveragePct.toFixed(1)}%`)
check(coveragePct >= 95, `ASS Dialogue coverage ≥ 95% of narration timeline (got ${coveragePct.toFixed(1)}%)`)
check(events.length > 0 && events.some((e) => e.end > narStart + chunks[SYNTH_IDX].startMs / 1000 && e.start < narStart + chunks[SYNTH_IDX].endMs / 1000), `synthesized chunk ${SYNTH_IDX} has Dialogue events inside its window`)

// ── 5d. Frame pixel probes: captions visible in the lower third ──────────────
const frame = (t) => `/tmp/e2e20b-frame-${String(t).replace('.', '_')}.png`
const probes = []
const N_PROBES = 12
for (let k = 0; k < N_PROBES; k++) {
  const t = narStart + 0.4 + ((narEnd - 0.4) - (narStart + 0.4)) * (k / (N_PROBES - 1))
  probes.push({ t, what: `evenly spaced ${k + 1}/${N_PROBES}` })
}
// Extra probes: interior points of the SYNTHESIZED chunk (its word timings
// were stripped client-side and rebuilt server-side by synthesizeWordTimings,
// so probe at 20/50/80% of the chunk's own window where synthesized words
// must be showing karaoke captions).
const sc = chunks[SYNTH_IDX]
for (const frac of [0.2, 0.5, 0.8]) {
  probes.push({ t: narStart + (sc.startMs + (sc.endMs - sc.startMs) * frac) / 1000, what: `synth chunk @${Math.round(frac * 100)}% of window` })
}
for (const p of probes) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(p.t), '-i', out, '-frames:v', '1', frame(p.t)])
}
const pyCode = `
from PIL import Image
import json, glob
res = []
for fr in ${JSON.stringify(probes.map((p) => ({ f: frame(p.t), what: p.what, t: p.t })))}:
    im = Image.open(fr['f']).convert('RGB')
    w, h = im.size
    bot = im.crop((200, h - 320, w - 200, h - 20))  # lower third band
    white = sum(1 for q in bot.getdata() if q[0] > 200 and q[1] > 200 and q[2] > 200)
    res.append({'what': fr['what'], 't': fr['t'], 'whitePx': white})
print(json.dumps(res))
`
fs.writeFileSync('/tmp/e2e20b-verify.py', pyCode)
const pyOut = execFileSync('/home/z/.venv/bin/python3', ['/tmp/e2e20b-verify.py'], { encoding: 'utf-8' })
const frameRes = JSON.parse(pyOut.match(/\[[\s\S]*\]/)[0])
const CAPTION_PX = 400
let withCaption = 0
for (const f of frameRes) {
  const has = f.whitePx > CAPTION_PX
  if (has) withCaption++
  console.log(`  ${has ? 'CAP' : '  .'} t=${f.t.toFixed(2)}s ${f.what} — ${f.whitePx} white px (lower third)`)
}
const evenFrames = frameRes.filter((f) => f.what.startsWith('evenly'))
const evenHit = evenFrames.filter((f) => f.whitePx > CAPTION_PX).length
const frameCoverage = (evenHit / evenFrames.length) * 100
console.log(`[e2e] frame probes with visible captions: ${withCaption}/${frameRes.length} total, ${evenHit}/${evenFrames.length} evenly spaced (${frameCoverage.toFixed(0)}%)`)
const synthFrames = frameRes.filter((f) => f.what.startsWith('synth'))
check(synthFrames.length > 0 && synthFrames.every((f) => f.whitePx > CAPTION_PX), `synthesized-timing chunk shows karaoke captions inside its window (${synthFrames.filter((f) => f.whitePx > CAPTION_PX).length}/${synthFrames.length})`)

// ── 6. Compressed download: POST → poll → done → download ────────────────────
const compPath = `${VIDEO_ROOT}/${videoJobId}/output-compressed.mp4`
// 6a. Before compression: variant=compressed must 404 with a clear message.
const pre = await fetch(`${BASE}/api/video/download?jobId=${videoJobId}&variant=compressed`)
check(pre.status === 404 && (await pre.json()).error.includes('compress'), 'download?variant=compressed 404s (clear message) before compression')

// 6b. Unknown jobId → error.
const bad = await fetch(`${BASE}/api/video/compress`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: 'nope-123' })
})
check(bad.status === 404 && (await bad.json()).ok === false, 'POST compress unknown jobId → 404 {ok:false}')

// 6c. Start + idempotency.
const tComp = Date.now()
const c1 = await (await fetch(`${BASE}/api/video/compress`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: videoJobId })
})).json()
const c2 = await (await fetch(`${BASE}/api/video/compress`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: videoJobId })
})).json()
check(c1.ok === true && c1.status === 'processing', `POST compress → {ok:true, status:"processing"} (got ${JSON.stringify(c1)})`)
check(c2.ok === true && c2.status === 'processing', `immediate 2nd POST is idempotent → {ok:true, status:"processing"} (got ${JSON.stringify(c2)})`)

let comp = null
let lastPct = -1
for (;;) {
  await new Promise((r) => setTimeout(r, 1000))
  comp = await (await fetch(`${BASE}/api/video/compress?jobId=${videoJobId}`)).json()
  if (comp.progress !== lastPct) {
    console.log(`  [${((Date.now() - tComp) / 1000).toFixed(1).padStart(6)}s] compress ${comp.status} — ${comp.progress}%`)
    lastPct = comp.progress
  }
  if (comp.status === 'done' || comp.status === 'error') break
  if (Date.now() - tComp > 5 * 60 * 1000) throw new Error('compress timed out (5 min)')
}
check(comp.status === 'done', `compression finished (status: ${comp.status}${comp.error ? `, error: ${comp.error}` : ''})`)
const compWall = (Date.now() - tComp) / 1000
const origSize = fs.statSync(out).size
const compSize = fs.statSync(compPath).size
const ratio = compSize / origSize
console.log(`[e2e] compression done in ${compWall.toFixed(1)}s — original ${(origSize / 1048576).toFixed(2)}MB → compressed ${(compSize / 1048576).toFixed(2)}MB (${(ratio * 100).toFixed(1)}% of original, saved ${((1 - ratio) * 100).toFixed(0)}%)`)
check(compSize < origSize, `compressed file is smaller than original (${(ratio * 100).toFixed(1)}% of original size)`)
check(comp.originalSizeBytes === origSize && comp.outputSizeBytes === compSize, `GET status sizes match disk (${comp.originalSizeBytes}/${comp.outputSizeBytes} vs ${origSize}/${compSize})`)
const compDur = parseFloat(probe(['-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', compPath]))
check(Math.abs(compDur - durSec) <= 0.5, `compressed duration matches original (${compDur.toFixed(2)}s vs ${durSec.toFixed(2)}s)`)
const cGeo = JSON.parse(probe(['-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', compPath]))
check(cGeo.streams[0].width === 1920 && cGeo.streams[0].height === 1080, `compressed is still 1920x1080 (${cGeo.streams[0].width}x${cGeo.streams[0].height})`)

// 6d. Download the compressed variant.
const dl = await fetch(`${BASE}/api/video/download?jobId=${videoJobId}&variant=compressed`)
const dlBuf = Buffer.from(await dl.arrayBuffer())
check(dl.status === 200 && dl.headers.get('content-type') === 'video/mp4', `download?variant=compressed → 200 video/mp4`)
check((dl.headers.get('content-disposition') || '').includes('-compressed.mp4'), `Content-Disposition filename suffix -compressed.mp4 (${dl.headers.get('content-disposition')})`)
check(dlBuf.length === compSize && dlBuf.subarray(4, 8).toString() === 'ftyp', `downloaded bytes identical to disk (${dlBuf.length}B, valid MP4 ftyp header)`)
// Default variant must still stream the ORIGINAL.
const dlOrig = await fetch(`${BASE}/api/video/download?jobId=${videoJobId}`)
check(dlOrig.status === 200 && Number(dlOrig.headers.get('content-length')) === origSize, `default download (no variant) still streams the original (${origSize}B)`)

console.log(`\n[e2e] RESULT: ${pass} pass / ${fail} fail — video ${videoWall.toFixed(1)}s wall for ${snap.videoDuration}s content; compress ${compWall.toFixed(1)}s → ${(ratio * 100).toFixed(1)}% size; caption coverage ${coveragePct.toFixed(1)}% (ASS) / ${frameCoverage.toFixed(0)}% (frames); max window ${wMax.toFixed(2)}s`)
fs.writeFileSync('/tmp/e2e20b-result.json', JSON.stringify({ videoJobId, imageJobId, videoWall, compWall, ratio, coveragePct, frameCoverage, wMax, snap }, null, 2))
process.exit(fail > 0 ? 1 : 0)
