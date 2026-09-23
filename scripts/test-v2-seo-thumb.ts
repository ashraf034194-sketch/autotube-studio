// V2-5 functional test — SEO title candidates + thumbnail composite.
// Run: bun scripts/test-v2-seo-thumb.ts
import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { buildYoutubeSeoPack, pickBestTitle, scoreSeoPack } from '../src/lib/youtube/seo'
import sharp from 'sharp'
import { generateViralThumbnail, THUMBNAIL_ROOT } from '../src/lib/youtube/thumbnail'

const execFileAsync = promisify(execFile)
let failures = 0
function assert(cond: boolean, label: string): void {
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failures++
    console.error(`  ✗ FAIL: ${label}`)
  }
}

async function main(): Promise<void> {
  // ── A. SEO title selection (rules 28/29) ──
  console.log('── SEO: 5 candidates → local pick (rule #29) ──')
  const req = {
    script:
      'Cristiano Ronaldo was born on the island of Madeira in 1985. Young Ronaldo traveled by bus to Lisbon to join Sporting academy. ' +
      'In 2003 he joined Manchester United. The stadium crowd roared as he scored goals and won trophies. ' +
      'In 2009 Ronaldo moved to Real Madrid for a world record fee. He became a legend at the Santiago Bernabeu, winning champion after champion. ' +
      'But behind the glory there was pain and doubt, critics questioned him. Through difficult years he remembered where he came from. ' +
      'His journey from a small island to the greatest stage remains an inspiring legacy of dedication and sacrifice.',
    durationSeconds: 600,
    primarySubject: 'Cristiano Ronaldo'
  }
  // Use the fallback pack path (no LLM in tests) + simulate the LLM candidate
  // selection logic with pickBestTitle directly.
  const candidates = [
    'Cristiano Ronaldo: The Untold Story of a Legend',        // subject + curiosity — should win
    'How Cristiano Ronaldo Became Football Greatest Ever',    // subject + curiosity
    '10 Cristiano Ronaldo Facts That Will Shock You',         // clickbaity
    'Ronaldo Documentary 2026 Full Story Highlights Goals',   // stuffed
    'He Was Rejected as a Boy. What Ronaldo Did Next Is Insane', // clickbait-y, weak accuracy
    'Cristiano Ronaldo Career Biography and Achievements List' // descriptive, no curiosity
  ]
  const best = pickBestTitle(candidates, req)
  const scores = candidates.map((c) => ({ c, s: scoreSeoPack({ ...emptyPack(), title: c }, req).title }))
  console.log(`  candidate scores: ${scores.map((s) => `${s.s}←${s.c.slice(0, 32)}`).join('  |  ')}`)
  assert(best.length > 0, `a best title was picked: "${best}"`)
  assert(
    best.toLowerCase().includes('ronaldo'),
    'the winner features the primary subject'
  )
  assert(
    scores.find((s) => s.c === best)!.s === Math.max(...scores.map((s) => s.s)),
    'the winner has the highest internal title score'
  )

  // Fallback pack: curiosity derived + title≠thumbnail enforced
  const { pack: fb, source, scores: fbScores } = await buildYoutubeSeoPack({
    script: req.script,
    durationSeconds: 600,
    primarySubject: 'Cristiano Ronaldo'
  })
  console.log(`  fallback pack: source=${source}, title="${fb.title}"`)
  console.log(`  thumbnailText="${fb.thumbnailText}" curiosity="${fb.thumbnailCuriosity?.slice(0, 80)}"`)
  assert(fb.title.length >= 15, 'fallback title sane')
  assert(!!fb.thumbnailCuriosity, 'fallback curiosity derived')
  const tWords = new Set(fb.thumbnailText.toLowerCase().match(/[a-z]+/g) ?? [])
  const titleWords = new Set(fb.title.toLowerCase().match(/[a-z]+/g) ?? [])
  let inter = 0
  for (const w of tWords) if (titleWords.has(w)) inter++
  const overlap = tWords.size > 0 ? inter / tWords.size : 0
  assert(overlap < 0.6, `thumbnail text does not parrot the title (overlap ${(overlap * 100).toFixed(0)}%)`)
  assert(fbScores.title > 0 && fbScores.thumbnail > 0, `internal scores computed (${fbScores.title}/${fbScores.thumbnail})`)

  // ── B. Thumbnail composite from a REAL asset (rule 19-26) ──
  console.log('\n── THUMBNAIL V2: composite from the video\u2019s real asset ──')
  // Build a test asset: a wide photo-like gradient with a bright "face" zone
  // on the right side.
  const assetDir = '/tmp/v2-thumb-test'
  fs.rmSync(assetDir, { recursive: true, force: true })
  fs.mkdirSync(assetDir, { recursive: true })
  const asset = path.join(assetDir, 'ronaldo-like.jpg')
  // 1600x900 photo: LEFT half distinctive red (the "subject"), right half dark
  // blue. With the default subject anchor at x≈0.5, the subject stays LEFT and
  // the text panel must land RIGHT — so the output's LEFT half must keep the
  // REAL asset's red (proving the composite used the asset, not an AI image).
  const { stderr } = await execFileAsync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=0xcd2323:s=800x900',
    '-f', 'lavfi', '-i', 'color=c=0x141e5a:s=800x900',
    '-filter_complex', '[0][1]hstack,noise=alls=9:allf=t', '-frames:v', '1', asset
  ])
  void stderr

  const jobId = `v2test-${Date.now()}`
  const thumb = await generateViralThumbnail({
    videoJobId: jobId,
    text: 'THE UNTOLD RISE',
    concept: 'irrelevant — composite path should win',
    assetPaths: [asset],
    primarySubject: 'Cristiano Ronaldo',
    curiosity: 'young Ronaldo to legend — how?'
  })
  assert(fs.existsSync(thumb.path), `thumbnail written (${(thumb.bytes / 1024).toFixed(0)}KB)`)
  assert(thumb.bytes < 2 * 1024 * 1024, 'under the 2MB YouTube limit')
  const probe = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=width,height:format=size', '-of', 'json', thumb.path
  ])
  const meta = JSON.parse(probe.stdout) as {
    streams: { width?: number; height?: number }[]
    format: { size?: string }
  }
  const [w, h] = [meta.streams[0]?.width ?? 0, meta.streams[0]?.height ?? 0]
  console.log(`  output: ${w}x${h}, ${(Number(meta.format.size) / 1024).toFixed(0)}KB, url=${thumb.url}`)
  assert(w === 1280 && h === 720, 'exact 1280×720')
  // The composite must use the REAL asset — measured via ffmpeg rawvideo
  // (sharp's extract+stats combination is unreliable on this version).
  async function regionRgb(
    src: string,
    region: { x: number; y: number; w: number; h: number }
  ): Promise<[number, number, number]> {
    const raw = src + '.' + Math.random().toString(36).slice(2) + '.raw'
    await execFileAsync('ffmpeg', [
      '-y', '-v', 'error', '-i', src,
      '-vf', `crop=${region.w}:${region.h}:${region.x}:${region.y}`,
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw
    ])
    const buf = fs.readFileSync(raw)
    let r = 0
    let g = 0
    let b = 0
    const n = buf.length / 3
    for (let i = 0; i < buf.length; i += 3) {
      r += buf[i]
      g += buf[i + 1]
      b += buf[i + 2]
    }
    try {
      fs.unlinkSync(raw)
    } catch {
      /* best-effort */
    }
    return [r / n, g / n, b / n]
  }
  const L = await regionRgb(thumb.path, { x: 0, y: 0, w: 640, h: 720 })
  const R = await regionRgb(thumb.path, { x: 640, y: 0, w: 640, h: 720 })
  const luma = (c: [number, number, number]): number => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]
  console.log(`  left half: R=${L[0].toFixed(0)} G=${L[1].toFixed(0)} B=${L[2].toFixed(0)} (Y≈${luma(L).toFixed(0)})`)
  console.log(`  right half: R=${R[0].toFixed(0)} G=${R[1].toFixed(0)} B=${R[2].toFixed(0)} (Y≈${luma(R).toFixed(0)})`)
  // The RED half must be on screen — whichever side it is.
  const redLeft = L[0] > L[2] + 40
  const redRight = R[0] > R[2] + 40
  assert(redLeft || redRight, 'the REAL asset\u2019s red subject half is on screen (R >> B)')
  // The panel (darker side) must sit OPPOSITE the red subject.
  if (redLeft) {
    assert(luma(R) < luma(L), `the dark text panel sits opposite the subject (panel Y ${luma(R).toFixed(0)} < subject Y ${luma(L).toFixed(0)})`)
  } else if (redRight) {
    assert(luma(L) < luma(R), `the dark text panel sits opposite the subject (panel Y ${luma(L).toFixed(0)} < subject Y ${luma(R).toFixed(0)})`)
  }
  // Keep a visual proof copy.
  try {
    fs.mkdirSync('public/v2', { recursive: true })
    fs.copyFileSync(thumb.path, 'public/v2/thumbnail-composite-proof.jpg')
  } catch {
    /* best-effort */
  }

  // cleanup test job thumbnails
  try {
    fs.rmSync(path.join(THUMBNAIL_ROOT, jobId), { recursive: true, force: true })
  } catch {
    /* best-effort */
  }

  console.log(`\n${failures === 0 ? 'ALL PASS ✓' : `${failures} FAILURE(S) ✗`}`)
  process.exit(failures === 0 ? 0 : 1)
}

function emptyPack(): ReturnType<typeof buildYoutubeSeoPack> extends Promise<infer R> ? R['pack'] : never {
  return {
    title: '',
    description: '',
    tags: [],
    hashtags: [],
    chapters: [],
    categoryId: '27',
    thumbnailText: '',
    thumbnailConcept: ''
  } as never
}

main().catch((err) => {
  console.error('TEST FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
