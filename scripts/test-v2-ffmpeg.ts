// V2 ffmpeg verification — runs the REAL arg builders (buildMotionTimelineArgs
// with scene-direction fades + buildConcatArgs with the SFX ambience graph)
// over generated test assets and ffprobes the results.
// Run: bun scripts/test-v2-ffmpeg.ts
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import path from 'path'
import { buildMotionTimelineArgs, buildConcatArgs } from '../src/lib/video-assembly'

const execFileAsync = promisify(execFile)
const DIR = '/tmp/v2-ffmpeg-test'

async function sh(cmd: string, args: string[]): Promise<void> {
  const { stderr } = await execFileAsync(cmd, args, { timeout: 120_000 })
  if (stderr && !/^(Output|frame=|Input)/m.test(stderr) && stderr.includes('Error')) {
    throw new Error(stderr)
  }
}

async function main(): Promise<void> {
  fs.rmSync(DIR, { recursive: true, force: true })
  fs.mkdirSync(DIR, { recursive: true })

  // ── Assets: 4 images, a fake voice (440Hz "speech-like" AM tone), music ──
  const colors = ['0x224466', '0x664422', '0x336644', '0x443366']
  for (let i = 0; i < 4; i++) {
    await sh('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${colors[i]}:s=1920x1080:d=1`,
      '-frames:v', '1', path.join(DIR, `img${i}.jpg`)
    ])
  }
  const voicePath = path.join(DIR, 'voice.wav')
  await sh('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:sample_rate=48000:duration=16',
    '-af', 'volume=0.25,tremolo=f=2:d=0.8', '-ac', '1', voicePath
  ])
  const musicPath = path.join(DIR, 'music.mp3')
  await sh('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=110:sample_rate=48000:duration=30',
    '-af', 'volume=0.3', '-c:a', 'libmp3lame', '-b:a', '128k', musicPath
  ])

  // ── MOTION timeline: scene-1 image → MAJOR boundary (dip-to-black) →
  //    scene-2 images with clean cuts inside → clip branch ──
  const branches = [
    {
      path: path.join(DIR, 'img0.jpg'), kind: 'image' as const, durationSec: 3.0,
      startSec: 0, endSec: 3, imageIndex: 0,
      direction: { zMax: 1.16, style: 'dynamic' as const, fadeIn: 0, fadeOut: 0.35 }
    },
    {
      path: path.join(DIR, 'img1.jpg'), kind: 'image' as const, durationSec: 4.0,
      startSec: 3, endSec: 7, imageIndex: 1,
      direction: { zMax: 1.16, style: 'dynamic' as const, fadeIn: 0.35, fadeOut: 0.2 }
    },
    {
      path: path.join(DIR, 'img2.jpg'), kind: 'image' as const, durationSec: 3.5,
      startSec: 7, endSec: 10.5, imageIndex: 2,
      direction: { zMax: 1.06, style: 'calm' as const, fadeIn: 0.2, fadeOut: 0 }
    },
    {
      path: path.join(DIR, 'img3.jpg'), kind: 'image' as const, durationSec: 3.5,
      startSec: 10.5, endSec: 14, imageIndex: 3,
      direction: { zMax: 1.06, style: 'calm' as const, fadeIn: 0, fadeOut: 0 }
    }
  ]
  const silentPath = path.join(DIR, 'silent.mp4')
  const motionArgs = buildMotionTimelineArgs({
    branches,
    assPath: null,
    outputPath: silentPath,
    totalDuration: 14,
    geo: { w: 1920, h: 1080, fps: 30, label: '1080p', fontScale: 1 },
    preset: 'veryfast',
    crf: '23',
    threads: 2
  })
  console.log('── MOTION encode (scene fades: dip-to-black + soft fade) ──')
  await sh('ffmpeg', motionArgs)
  const probe = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height',
    '-of', 'json', silentPath
  ])
  const meta = JSON.parse(probe.stdout) as {
    format: { duration: string }
    streams: { codec_type: string; width?: number; height?: number }[]
  }
  console.log(`  duration=${Number(meta.format.duration).toFixed(2)}s streams=${meta.streams.map((s) => s.codec_type + (s.width ? `:${s.width}x${s.height}` : '')).join(',')}`)
  const durOk = Math.abs(Number(meta.format.duration) - 14) < 0.3
  const videoOnly = meta.streams.every((s) => s.codec_type === 'video')
  console.log(`  ${durOk && videoOnly ? '✓' : '✗'} motion timeline encodes (video-only, 14s)`)

  // ── AUDIO mux: music + 2 crowd ambience windows (the V2 SFX graph) ──
  console.log('── AUDIO mux (music + crowd ambience, narration-dominant) ──')
  const listPath = path.join(DIR, 'mux-list.txt')
  fs.writeFileSync(listPath, `file '${silentPath}'\n`, 'utf-8')
  const outPath = path.join(DIR, 'final.mp4')
  const muxArgs = buildConcatArgs(
    listPath,
    voicePath,
    outPath,
    14,
    musicPath,
    0,
    0,
    -12,
    [
      { kind: 'crowd', startSec: 2, endSec: 8, label: 'stadium ambience' },
      { kind: 'crowd', startSec: 9, endSec: 13.5, label: 'stadium ambience' }
    ]
  )
  await sh('ffmpeg', muxArgs)
  const probe2 = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,channels',
    '-of', 'json', outPath
  ])
  const meta2 = JSON.parse(probe2.stdout) as {
    format: { duration: string }
    streams: { codec_type: string; channels?: number }[]
  }
  console.log(`  duration=${Number(meta2.format.duration).toFixed(2)}s streams=${meta2.streams.map((s) => s.codec_type + (s.channels ? `:${s.channels}ch` : '')).join(',')}`)
  const hasAudio = meta2.streams.some((s) => s.codec_type === 'audio')
  const dur2Ok = Math.abs(Number(meta2.format.duration) - 14) < 0.5
  console.log(`  ${hasAudio && dur2Ok ? '✓' : '✗'} SFX mux graph runs (audio + video, 14s)`)

  // Loudness sanity: the narration tone must dominate the mix.
  const vol = await execFileAsync('ffmpeg', [
    '-i', outPath, '-af', 'volumedetect', '-f', 'null', '-'
  ])
  const mean = /mean_volume:\s*(-?[\d.]+) dB/.exec(vol.stderr)?.[1]
  const max = /max_volume:\s*(-?[\d.]+) dB/.exec(vol.stderr)?.[1]
  console.log(`  volumedetect: mean=${mean} dB max=${max} dB`)
  const noClip = max !== undefined && Number(max) <= 0
  console.log(`  ${noClip ? '✓' : '✗'} no clipping (limiter held)`)

  // ── No-music SFX graph (voice + ambience only) ──
  console.log('── AUDIO mux (NO music — ambience ducks under narration alone) ──')
  const outPath2 = path.join(DIR, 'final-nomusic.mp4')
  const muxArgs2 = buildConcatArgs(
    listPath,
    voicePath,
    outPath2,
    14,
    null,
    0,
    0,
    null,
    [{ kind: 'rain', startSec: 3, endSec: 11, label: 'rain ambience' }]
  )
  await sh('ffmpeg', muxArgs2)
  const probe3 = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', outPath2
  ])
  const meta3 = JSON.parse(probe3.stdout) as { format: { duration: string } }
  const dur3 = Number(meta3.format.duration)
  console.log(`  ${Math.abs(dur3 - 14) < 0.5 ? '✓' : '✗'} no-music SFX path runs (${dur3.toFixed(2)}s)`)

  console.log('\nDONE — artifacts in /tmp/v2-ffmpeg-test (silent.mp4, final.mp4)')
}

main().catch((err) => {
  console.error('FFMPEG TEST FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
