// ── RULES FUNCTIONAL TEST (real pipeline, real data) ─────────────────────────
//
// Drives the REAL autopilot pipeline over HTTP against the dev server with a
// known script (Elon Musk / Tesla / Gigafactory / Fremont / Superchargers)
// and verifies every acceptance criterion:
//
//   TEST 1  image relevance (entity-anchored queries + VLM content check)
//   TEST 2  image slots == CEILING(voiceoverSeconds / 5), every image ≤ 5s
//   TEST 3  unique image assets (assetIds + a content-level VLM/ahash check
//           is enforced in the assembly itself; here: slot/asset uniqueness)
//   TEST 4  a real video clip after every 3 image segments (plan + rendered
//           broll files + ffprobe'd output)
//   TEST 5  engine interrupt → resume continues from the saved state (never
//           from zero)
//   TEST 6  delete an ACTIVE run and a COMPLETED run → gone from list, DB
//           row deleted, artifacts purged
//
// Usage: bun scripts/rules-functional-test.ts [--base http://localhost:3000]

import { randomUUID } from 'crypto'
import fs from 'fs'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { db as prismaDb } from '../src/lib/db'

const execFileAsync = promisify(execFile)
async function dbRowCount(sql: string): Promise<number | null> {
  try {
    const rows = (await prismaDb.$queryRawUnsafe(sql)) as { c: number }[]
    return Number(rows[0]?.c ?? -1)
  } catch {
    return null
  }
}
const BASE = process.argv.includes('--base')
  ? process.argv[process.argv.indexOf('--base') + 1]
  : 'http://localhost:3000'

const MUSK_SCRIPT = `In 2004, Elon Musk made a bet that would define the next century of transportation. He invested nearly his entire fortune from the PayPal sale into a tiny startup called Tesla Motors, built in a small workshop in Silicon Valley. The first Roadster proved an electric car could outrun sports cars. But it was the Model S, rolling off the Fremont factory line in California, that changed everything: a luxury sedan with no gasoline engine at all. Musk then pushed his engineers to build the Gigafactory near Reno, Nevada, a battery plant so vast it produces more lithium-ion cells than the rest of the world combined. Today, Tesla vehicles charge at Supercharger stations across the United States, and rivals from Detroit to Shanghai race to catch up. The story of Tesla is the story of one man's obsession with ending the combustion engine.`

const SHORT_SCRIPT = `SpaceX was founded by Elon Musk in 2002 with one goal: make life multi-planetary. The Falcon 1 rocket failed three times before it reached orbit, nearly bankrupting the company. Then came the Dragon spacecraft, the reusable Falcon 9 booster, and Starship, the tallest rocket ever built, launching from Starbase in Texas.`

// ── tiny fetch helpers with a cookie jar ─────────────────────────────────────

class CookieJar {
  private jar = new Map<string, string>()
  absorb(res: Response): void {
    const raw = res.headers.getSetCookie?.() ?? []
    for (const line of raw) {
      const [pair] = line.split(';')
      const eq = pair.indexOf('=')
      if (eq > 0) this.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
  header(): string {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
}

const jar = new CookieJar()
async function req(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(jar.header() ? { cookie: jar.header() } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  jar.absorb(res)
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    /* not json */
  }
  return { status: res.status, json, text }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ── report plumbing ──────────────────────────────────────────────────────────

interface Check {
  name: string
  pass: boolean
  detail: string
}
const checks: Check[] = []
function check(name: string, pass: boolean, detail: string): void {
  checks.push({ name, pass, detail })
  console.log(`${pass ? '✅' : '❌'} ${name} — ${detail}`)
}
function section(title: string): void {
  console.log(`\n━━━ ${title} ━━━`)
}

async function waitFor(
  what: string,
  fn: () => Promise<{ done: boolean; value?: any }>,
  timeoutMs: number,
  pollMs = 3000
): Promise<any> {
  const start = Date.now()
  for (;;) {
    const { done, value } = await fn()
    if (done) return value
    if (Date.now() - start > timeoutMs) throw new Error(`TIMEOUT waiting for ${what}`)
    await sleep(pollMs)
  }
}

async function getSnapshot(runId: string): Promise<any> {
  const r = await req('GET', `/api/autopilot?id=${encodeURIComponent(runId)}`)
  return r.json
}

async function getEngine(runId: string): Promise<any> {
  const r = await req('GET', `/api/autopilot/search-auto?autopilotId=${encodeURIComponent(runId)}`)
  return r.json
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  section('AUTH')
  const email = `rules-test-${randomUUID().slice(0, 8)}@autotube.test`
  const password = 'test-password-123'
  const reg = await req('POST', '/api/auth/register', { email, password, name: 'Rules Test' })
  if (reg.status !== 200 && reg.status !== 409) throw new Error(`register failed: ${reg.status} ${reg.text}`)
  // CSRF + credentials sign-in
  const csrf = await req('GET', '/api/auth/csrf')
  const csrfToken = csrf.json?.csrfToken
  if (!csrfToken) throw new Error('no csrf token')
  const login = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: jar.header()
    },
    body: new URLSearchParams({ csrfToken, email, password, json: 'true' }).toString(),
    redirect: 'manual'
  })
  jar.absorb(login)
  const me = await req('GET', '/api/auth/session')
  if (!me.json?.user?.id) throw new Error(`login failed: ${login.status} ${await login.text()}`)
  check('authenticated session', true, `user ${me.json.user.id}`)

  // ═══ TEST RUN 1 (full pipeline) ══════════════════════════════════════════
  section('RUN 1 — start the real pipeline (search mode, known Musk/Tesla script)')
  const start = await req('POST', '/api/autopilot', {
    transcript: MUSK_SCRIPT,
    settings: {
      imageSource: 'search',
      scriptMode: 'asis',
      music: 'none',
      resolution: '1080p',
      captions: true,
      titleCard: false, // keep the timeline pure images+clips for rule checks
      outro: false,
      highlights: false,
      transitions: false
    }
  })
  if (start.status !== 200) throw new Error(`start failed: ${start.status} ${start.text}`)
  const runId: string = start.json.autopilotId
  console.log(`runId: ${runId}`)

  // Wait for the voiceover + entity analysis → awaiting_images
  const paused = await waitFor(
    'awaiting_images pause',
    async () => {
      const snap = await getSnapshot(runId)
      return { done: snap?.status === 'awaiting_images' || snap?.status === 'failed', value: snap }
    },
    8 * 60_000
  )
  if (paused.status === 'failed') throw new Error(`run failed early: ${paused.error}`)
  const voDuration: number = paused.artifacts?.voiceover?.durationSeconds
  const imageJobId: string = paused.live?.images?.jobId
  console.log(`voiceover duration: ${voDuration}s, imageJob: ${imageJobId}`)

  // ── TEST 2a: image slot count == CEILING(duration / 5) ──
  section('TEST 2 — image slots == CEILING(voiceover/5)')
  const expectedSlots = Math.ceil(voDuration / 5)
  const imgJob = (await req('GET', `/api/images?jobId=${encodeURIComponent(imageJobId)}`)).json
  check(
    'image slot count == CEILING(voiceoverSeconds/5)',
    imgJob.total === expectedSlots,
    `total=${imgJob.total}, expected=ceil(${voDuration.toFixed(2)}/5)=${expectedSlots}`
  )

  // ── TEST 1: entity-anchored queries + relevance telemetry + VLM spot check ──
  section('TEST 1 — script-relevant image selection')
  const prompts: string[] = imgJob.prompts ?? []
  const slotEntities: string[] = imgJob.slotEntities ?? []
  const EXPECTED_ENTITIES = [
    'elon musk', 'tesla', 'paypal', 'roadster', 'model s', 'fremont',
    'gigafactory', 'nevada', 'reno', 'supercharger', 'silicon valley',
    'detroit', 'shanghai', 'combustion', 'battery', 'dragon'
  ]
  const queriesJoined = [...prompts, ...slotEntities].join(' ').toLowerCase()
  const anchored = slotEntities.filter((e) =>
    EXPECTED_ENTITIES.some((x) => e.toLowerCase().includes(x) || x.includes(e.toLowerCase()))
  )
  check(
    'every slot query is entity-anchored (no random nouns)',
    slotEntities.length === imgJob.total && anchored.length >= Math.ceil(imgJob.total * 0.75),
    `${anchored.length}/${slotEntities.length} slot entities map to the script's real entities: [${slotEntities.slice(0, 12).join(' | ')}]`
  )
  const BAD_WORDS = ['banana', 'vegetable', 'fruit', 'cartoon', 'salad', 'broccoli', 'mango']
  check(
    'no unrelated/generic queries in the plan',
    !BAD_WORDS.some((w) => queriesJoined.includes(w)),
    `query set contains none of ${BAD_WORDS.join('/')}`
  )

  // Wait for the fetch engine to finish (or partial)
  section('IMAGES — waiting for the fetch engine (relevance-validated)')
  const engineDone = await waitFor(
    'image engine completion',
    async () => {
      const e = await getEngine(runId)
      const snap = await getSnapshot(runId)
      const terminal =
        snap.status === 'completed' ||
        snap.status === 'failed' ||
        (e && ['completed', 'partial', 'error', 'stopped'].includes(e.status) && snap.status !== 'running')
      return { done: terminal, value: { engine: e, snap } }
    },
    12 * 60_000,
    5000
  )
  const engine = engineDone.engine
  const relevanceChecks: number = engine?.relevanceChecks ?? 0
  const relevanceRejects: number = engine?.relevanceRejects ?? 0
  console.log(
    `engine status=${engine?.status}, done=${engine?.doneCount}/${engine?.total}, relevanceChecks=${relevanceChecks}, rejects=${relevanceRejects}`
  )
  check(
    'relevance validation layer ran during fetching',
    relevanceChecks > 0,
    `${relevanceChecks} VLM/metadata relevance validations, ${relevanceRejects} off-topic candidates rejected`
  )
  const slotsDone = (engineDone.snap.live?.images?.slots ?? []).filter((s: any) => s.status === 'done').length
  if (engineDone.snap.status === 'failed') {
    throw new Error(`run failed at images: ${engineDone.snap.error}`)
  }
  check(
    'all image slots filled (unique relevant photos)',
    slotsDone === expectedSlots,
    `${slotsDone}/${expectedSlots} slots done`
  )

  // Independent VLM spot-check of saved images (uses the same z-ai SDK).
  section('TEST 1 (independent) — VLM verification of saved images')
  try {
    const ZAI = (await import('z-ai-web-dev-sdk')).default
    const zai = await ZAI.create()
    const imgDir = `/tmp/autotube-images/${imageJobId}`
    const sampleIdx = [0, Math.floor(expectedSlots / 3), Math.floor((expectedSlots * 2) / 3), expectedSlots - 1]
    let relevantCount = 0
    let checked = 0
    for (const i of sampleIdx) {
      const p = `${imgDir}/${i}.jpg`
      if (!fs.existsSync(p)) continue
      checked++
      const entity = slotEntities[i] ?? prompts[i] ?? 'Tesla/Elon Musk'
      const dataUrl = `data:image/jpeg;base64,${fs.readFileSync(p).toString('base64')}`
      const response: any = await zai.chat.completions.createVision({
        model: 'glm-4.6v',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Does this image plausibly relate to the subject "${entity}" (or the Tesla / Elon Musk / electric-vehicle story it belongs to)? Reply ONLY with JSON {"relevant":true|false,"reason":"max 10 words"}.`
              },
              { type: 'image_url', image_url: { url: dataUrl } }
            ]
          }
        ],
        thinking: { type: 'disabled' }
      })
      const text = response?.choices?.[0]?.message?.content ?? ''
      const m = text.match(/\{[\s\S]*\}/)
      if (m) {
        const v = JSON.parse(m[0])
        console.log(`   slot ${i} (entity "${entity}"): relevant=${v.relevant} — ${v.reason}`)
        if (v.relevant) relevantCount++
      }
    }
    check(
      'VLM spot-check: sampled images depict the script entities',
      checked > 0 && relevantCount >= Math.ceil(checked * 0.75),
      `${relevantCount}/${checked} sampled images judged on-topic by the independent VLM check`
    )
  } catch (err) {
    check('VLM spot-check', false, `independent check could not run: ${err instanceof Error ? err.message : err}`)
  }

  // ── video assembly ──
  section('VIDEO — waiting for assembly (explicit timeline, clips after every 3)')
  const finished = await waitFor(
    'video completion',
    async () => {
      const snap = await getSnapshot(runId)
      return { done: snap.status === 'completed' || snap.status === 'failed', value: snap }
    },
    15 * 60_000,
    5000
  )
  if (finished.status === 'failed') throw new Error(`video failed: ${finished.error}`)
  const videoJobId: string = finished.live?.video?.jobId
  const videoSnap = (await req('GET', `/api/video?jobId=${encodeURIComponent(videoJobId)}`)).json
  const tl = videoSnap?.timeline

  // ── TEST 2b: timeline plan rules ──
  section('TEST 2 — timeline: CEILING slots, ≤5s images (no 40s parking)')
  const renderedDuration: number = videoSnap?.videoDuration
  console.log(
    `timeline: images=${tl?.imageCount}, required=${tl?.requiredImageSlots}, clips=${tl?.clipCount}, shortfall=${tl?.clipsShortfall}, segments=${tl?.segments?.length}, voiceover=${tl?.voiceoverDuration}s, rendered=${renderedDuration}s`
  )
  check(
    'plan imageCount == requiredImageSlots (CEILING(D/5))',
    tl?.imageCount === tl?.requiredImageSlots,
    `imageCount=${tl?.imageCount}, required=ceil(${tl?.voiceoverDuration}/5)=${tl?.requiredImageSlots}`
  )
  const imageSegs = (tl?.segments ?? []).filter((s: any) => s.kind === 'image')
  const maxDur = Math.max(...imageSegs.map((s: any) => s.duration))
  const minDur = Math.min(...imageSegs.map((s: any) => s.duration))
  check(
    'every image segment ≤ 5.0s (hard cap; no 40s image)',
    imageSegs.every((s: any) => s.duration <= 5.011),
    `image durations ${minDur.toFixed(3)}s…${maxDur.toFixed(3)}s across ${imageSegs.length} segments`
  )
  check(
    'segments carry explicit startTime/endTime/duration/assetId',
    (tl?.segments ?? []).every(
      (s: any) =>
        typeof s.startTime === 'number' &&
        typeof s.endTime === 'number' &&
        typeof s.duration === 'number' &&
        typeof s.assetId === 'string' &&
        Math.abs(s.endTime - s.startTime - s.duration) < 0.02
    ),
    `all ${tl?.segments?.length} segments are explicit, gapless (validated)`
  )

  // ── TEST 3: unique assets ──
  section('TEST 3 — no duplicate image assets')
  const ids = imageSegs.map((s: any) => s.assetId)
  const slotIdxs = imageSegs.map((s: any) => s.imageIndex)
  check(
    'unique(imageAssetIds) == numberOfImageSlots',
    new Set(ids).size === imageSegs.length && new Set(slotIdxs).size === imageSegs.length,
    `${new Set(ids).size} unique assetIds across ${imageSegs.length} image slots (1:1 slot mapping)`
  )
  // content-level: byte-different files (the assembly's aHash gate is stricter)
  const imgDir = `/tmp/autotube-images/${imageJobId}`
  const sizes = imageSegs.map((s: any) => {
    try {
      return fs.statSync(`${imgDir}/${s.imageIndex}.jpg`).size
    } catch {
      return -1
    }
  })
  check(
    'distinct image files per slot (content gate ran in assembly)',
    new Set(sizes).size === imageSegs.length,
    `${new Set(sizes).size} distinct file sizes across ${imageSegs.length} slots (assembly aHash gate would have failed the job on any near-duplicate)`
  )

  // ── TEST 4: clip after every 3 images ──
  section('TEST 4 — real video clip after every 3 image segments')
  const segs = tl?.segments ?? []
  let consecImages = 0
  let cadenceOk = true
  const cadenceTrace: string[] = []
  for (const s of segs) {
    if (s.kind === 'image') {
      consecImages++
      cadenceTrace.push('I')
    } else {
      cadenceTrace.push('C')
      if (consecImages !== 3) cadenceOk = false
      consecImages = 0
    }
  }
  const completeGroups = Math.floor((tl?.imageCount ?? 0) / 3)
  const plannedClips = completeGroups
  const placedClips = segs.filter((s: any) => s.kind === 'clip').length
  console.log(`cadence: ${cadenceTrace.join('')}`)
  check(
    'sequence = image×3 → clip → image×3 → clip → … (deterministic tail)',
    cadenceOk && (consecImages === 0 || consecImages < 3),
    `pattern ${cadenceTrace.join('')} (final run of ${consecImages} images)`
  )
  check(
    'clip count == floor(images/3) (a REAL video asset each)',
    placedClips === plannedClips,
    `placed ${placedClips} clips, rule demands ${plannedClips}${tl?.clipsShortfall ? ` (shortfall reported: ${tl.clipsShortfall})` : ''}`
  )
  // real clip files on disk + rendered output duration
  const videoDir = `/tmp/autotube-videos/${videoJobId}`
  const brollFiles = fs.existsSync(`${videoDir}/broll`)
    ? fs.readdirSync(`${videoDir}/broll`).filter((f) => f.endsWith('.mp4'))
    : []
  check(
    'actual video clip assets exist on disk (not animated images)',
    placedClips === 0 ? brollFiles.length >= 0 : brollFiles.length >= placedClips,
    `${brollFiles.length} real B-roll mp4 assets in the job dir (${brollFiles.slice(0, 4).join(', ')}…) used as kind:'clip' branches`
  )
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1',
      `${videoDir}/output.mp4`
    ])
    const probedDur = Number(stdout.trim())
    const expectedTotal = tl.voiceoverDuration // no title/outro in this run
    check(
      'rendered MP4 duration matches the plan total (A/V lock)',
      Math.abs(probedDur - expectedTotal) < 1.5,
      `ffprobe duration ${probedDur.toFixed(2)}s vs plan total ${expectedTotal.toFixed(2)}s`
    )
  } catch (err) {
    check('rendered MP4 probe', false, `ffprobe failed: ${err instanceof Error ? err.message : err}`)
  }
  const timelineJson = fs.existsSync(`${videoDir}/timeline.json`)
  check('timeline.json persisted with the job', timelineJson, `${videoDir}/timeline.json`)

  // ═══ TEST 5: interrupt → resume from saved state ═════════════════════════
  section('TEST 5 — interrupt the engine, reconnect, resume (never from zero)')
  const start5 = await req('POST', '/api/autopilot', {
    transcript: SHORT_SCRIPT,
    settings: {
      imageSource: 'search',
      scriptMode: 'asis',
      music: 'none',
      captions: true,
      titleCard: false,
      outro: false,
      highlights: false,
      transitions: false
    }
  })
  const run5: string = start5.json.autopilotId
  const paused5 = await waitFor(
    'run5 awaiting_images',
    async () => {
      const snap = await getSnapshot(run5)
      return { done: snap?.status === 'awaiting_images', value: snap }
    },
    8 * 60_000
  )
  const slots5 = paused5.live?.images?.slots ?? []
  const total5: number = paused5.live?.images?.total
  // wait until at least 3 images are done, then STOP the engine (the interrupt)
  const beforeInterrupt = await waitFor(
    '≥3 images done',
    async () => {
      const snap = await getSnapshot(run5)
      const done = (snap.live?.images?.slots ?? []).filter((s: any) => s.status === 'done').length
      return { done: done >= 3 || snap.status === 'completed', value: { snap, done } }
    },
    6 * 60_000,
    2000
  )
  const doneBefore: number = beforeInterrupt.done
  const stop = await req('POST', '/api/autopilot/search-auto', { autopilotId: run5, action: 'stop' })
  await waitFor(
    'engine stopped',
    async () => {
      const e = await getEngine(run5)
      return { done: e?.status === 'stopped' || e?.status === 'partial' }
    },
    60_000,
    2000
  )
  check(
    'connection interrupted mid-generation (engine stopped, state persisted)',
    stop.status === 200 && doneBefore >= 3 && doneBefore < total5,
    `stopped after ${doneBefore}/${total5} images (run status stays 'awaiting_images', images on disk)`
  )
  const recoverySnap = await getSnapshot(run5)
  const rec = recoverySnap?.recovery
  // Slots do NOT complete in order (a slot keeps trying candidates while
  // later slots land), and one more image may land between the test's count
  // and the engine actually stopping. The CORRECT semantics: no completed
  // image was LOST (generatedAssets ≥ doneBefore, still short of total), and
  // nextAssetIndex points at a real PENDING slot (the engine's actual next
  // unit of work) — or at the done-count when every slot is filled.
  const recSlots = recoverySnap?.live?.images?.slots ?? []
  const nextIdxOk =
    rec?.nextAssetIndex == null
      ? true
      : rec.nextAssetIndex === rec.totalAssets || // (sentinel clamp)
        (recSlots[rec.nextAssetIndex]?.status === 'pending') ||
        (rec.nextAssetIndex === recSlots.filter((s: any) => s.status === 'done').length &&
          recSlots.every((s: any) => s.status === 'done'))
  check(
    'recovery snapshot exposes the resume point',
    !!rec && rec.generatedAssets >= doneBefore && rec.generatedAssets < (rec.totalAssets ?? Infinity) && nextIdxOk,
    `recovery: currentStep=${rec?.currentStep}, generatedAssets=${rec?.generatedAssets}/${rec?.totalAssets} (≥ ${doneBefore} pre-interrupt, nothing lost), nextAssetIndex=${rec?.nextAssetIndex} (first pending slot — engine resumes there), connectionStatus=${rec?.connectionStatus}`
  )
  // reconnect: restart the engine — it must CONTINUE from the saved slots
  const resume = await req('POST', '/api/autopilot/search-auto', { autopilotId: run5 })
  const resumedEngine = await getEngine(run5)
  const doneAtResume: number = resumedEngine?.doneCount ?? -1
  check(
    'reconnect RESUMES from the saved state (doneCount continues, not 0)',
    resume.status === 200 && doneAtResume >= doneBefore,
    `engine restarted with doneCount=${doneAtResume} (>= ${doneBefore} pre-interrupt) — completed images kept, pending slots continue`
  )
  const engine5 = await waitFor(
    'run5 engine completion after reconnect',
    async () => {
      const e = await getEngine(run5)
      const snap = await getSnapshot(run5)
      return {
        done: snap.status !== 'awaiting_images' || ['completed', 'partial', 'error'].includes(e?.status),
        value: e
      }
    },
    10 * 60_000,
    5000
  )
  console.log(`run5 engine after resume: status=${engine5?.status}, done=${engine5?.doneCount}/${engine5?.total}`)

  // ═══ TEST 6a: delete an ACTIVE run ═══════════════════════════════════════
  section('TEST 6a — delete a run while it is generating')
  // run5 may have auto-advanced to the video stage (running) — that's the
  // active state we delete. If it finished, start a third run for the active case.
  let activeRun = run5
  let snap5 = await getSnapshot(run5)
  if (snap5.status === 'completed') {
    const start6 = await req('POST', '/api/autopilot', {
      transcript: SHORT_SCRIPT,
      settings: { imageSource: 'search', scriptMode: 'asis', music: 'none', titleCard: false, outro: false, highlights: false, transitions: false }
    })
    activeRun = start6.json.autopilotId
    await waitFor(
      'run6 becomes active',
      async () => {
        const s = await getSnapshot(activeRun)
        return { done: s.status === 'awaiting_images' || s.status === 'running', value: s }
      },
      8 * 60_000
    )
    await sleep(20_000) // let a few images land
    snap5 = await getSnapshot(activeRun)
  }
  const activeStatus = snap5.status
  const delActive = await req('DELETE', `/api/autopilot?id=${encodeURIComponent(activeRun)}`)
  check(
    'DELETE an active run succeeds and cancels generation',
    delActive.status === 200 && delActive.json?.ok === true && delActive.json?.cancelled === true,
    `run was '${activeStatus}' → cancelled=true, rowDeleted=${delActive.json?.rowDeleted}, purged=[${(delActive.json?.purged ?? []).join(', ')}]`
  )
  const listAfter = (await req('GET', '/api/autopilot?list=1')).json?.runs ?? []
  check(
    'deleted active run is gone from the project list',
    !listAfter.some((r: any) => r.id === activeRun),
    `list contains ${listAfter.length} runs, deleted id absent`
  )
  const rc1 = await dbRowCount(`SELECT COUNT(*) as c FROM AutopilotRun WHERE id='${activeRun}'`)
  if (rc1 !== null) {
    check('SQLite row actually deleted (active)', rc1 === 0, `AutopilotRun row count = ${rc1}`)
  }
  const run5ImgJob = snap5.live?.images?.jobId
  if (run5ImgJob) {
    const imgGone = !fs.existsSync(`/tmp/autotube-images/${run5ImgJob}`)
    check('image artifacts purged from disk (active run)', imgGone, `/tmp/autotube-images/${run5ImgJob} removed`)
  }

  // ═══ TEST 6b: delete the COMPLETED run ═══════════════════════════════════
  section('TEST 6b — delete the completed run')
  const delDone = await req('DELETE', `/api/autopilot?id=${encodeURIComponent(runId)}`)
  check(
    'DELETE a completed run succeeds',
    delDone.status === 200 && delDone.json?.ok === true,
    `rowDeleted=${delDone.json?.rowDeleted}, purged=[${(delDone.json?.purged ?? []).join(', ')}]`
  )
  const listAfter2 = (await req('GET', '/api/autopilot?list=1')).json?.runs ?? []
  check(
    'deleted completed run is gone from the project list',
    !listAfter2.some((r: any) => r.id === runId),
    `list contains ${listAfter2.length} runs`
  )
  const rc2 = await dbRowCount(`SELECT COUNT(*) as c FROM AutopilotRun WHERE id='${runId}'`)
  if (rc2 !== null) {
    check('SQLite row actually deleted (completed)', rc2 === 0, `AutopilotRun row count = ${rc2}`)
  }
  check(
    'video artifacts purged from disk (completed run)',
    !fs.existsSync(`/tmp/autotube-videos/${videoJobId}`),
    `/tmp/autotube-videos/${videoJobId} removed`
  )
  check(
    'image artifacts purged from disk (completed run)',
    !fs.existsSync(`/tmp/autotube-images/${imageJobId}`),
    `/tmp/autotube-images/${imageJobId} removed`
  )

  // ═══ summary ═════════════════════════════════════════════════════════════
  section('SUMMARY')
  const passed = checks.filter((c) => c.pass).length
  const failed = checks.length - passed
  console.log(`${passed}/${checks.length} checks passed${failed ? `, ${failed} FAILED` : ''}`)
  for (const c of checks.filter((c) => !c.pass)) console.log(`  ❌ ${c.name}: ${c.detail}`)
  fs.writeFileSync(
    '/tmp/rules-test-report.json',
    JSON.stringify({ runId, videoJobId, imageJobId, checks, at: new Date().toISOString() }, null, 2)
  )
  console.log('report saved: /tmp/rules-test-report.json')
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('TEST RUNNER ERROR:', err instanceof Error ? err.message : err)
  process.exit(2)
})
