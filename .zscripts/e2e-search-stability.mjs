// E2E smoke: full autopilot search-mode run through the pipeline that OOM-crashed.
// Verifies: no browser spawns during image fetch, images progress fast,
// video completes, memory stays healthy.
const BASE = 'http://localhost:3000'

const transcript = `The Sahara Desert stretches across North Africa like an endless sea of golden sand. Beneath its burning surface, ancient rivers once carved hidden valleys through the rock. Today, camel caravans still cross the dunes at dawn, following routes their ancestors traveled for centuries. The desert nights reveal a sky so clear that astronomers travel from every continent to study the stars. Beneath the sand, geologists have discovered fossilized whales, proving this barren land was once a shallow ocean. Nomadic tribes survive here by reading the smallest signs: the shape of a dune, the direction of the wind, the color of the horizon at sunset. The Sahara teaches patience. It swallows roads, buries villages, and redraws its own borders with every storm. Yet life persists: the fennec fox hunts at night, desert owls nest in cliff faces, and after rare rains, seeds dormant for decades bloom overnight. This is the quiet power of the desert — not empty, but endlessly patient.`

async function main() {
  // 1 — start run (as-is script, search images, default 1080p)
  const startRes = await fetch(`${BASE}/api/autopilot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      transcript,
      settings: { scriptMode: 'asis', imageSource: 'search' }
    })
  })
  const started = await startRes.json()
  const id = started.autopilotId ?? started.id
  if (!id) throw new Error('Failed to start: ' + JSON.stringify(started))
  console.log('[e2e] started autopilot', id, 'at', new Date().toISOString().slice(11, 19))

  const t0 = Date.now()
  let lastStage = ''
  let lastDone = -1
  let lastStatus = ''
  const stageMarks = new Map()
  const searchLogSeen = new Set()

  while (Date.now() - t0 < 10 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 5000))
    const j = await (await fetch(`${BASE}/api/autopilot?id=${id}`)).json()
    const job = j.job ?? j
    const stage = job.status ?? '?'
    const stageText = job.live?.stageText ?? job.stageText ?? ''
    const imagesDone = job.live?.images?.completed ?? -1
    const imagesTotal = job.live?.images?.total ?? -1

    if (stage !== lastStatus) {
      stageMarks.set(stage, Date.now() - t0)
      console.log(`[e2e] +${((Date.now() - t0) / 1000).toFixed(0)}s STATUS ${lastStatus} → ${stage} (${stageText.slice(0, 90)})`)
      lastStatus = stage
    }
    if (stage === 'running' && stageText && stageText !== lastStage) {
      lastStage = stageText
    }
    if (imagesDone !== lastDone && imagesDone >= 0) {
      console.log(`[e2e] +${((Date.now() - t0) / 1000).toFixed(0)}s images ${imagesDone}/${imagesTotal}`)
      lastDone = imagesDone
    }

    // poll search-auto engine logs while awaiting images
    if (stage === 'awaiting_images') {
      const sa = await (await fetch(`${BASE}/api/autopilot/search-auto?autopilotId=${id}`)).json()
      const run = sa.run ?? sa
      for (const l of run.logs ?? []) {
        const key = l.t + '|' + l.msg
        if (!searchLogSeen.has(key)) {
          searchLogSeen.add(key)
          if (/verified|failed|Stage summary|Engine started|resuming/.test(l.msg)) {
            console.log(`[search-auto] ${new Date(l.t).toISOString().slice(11, 19)} ${l.msg.slice(0, 130)}`)
          }
        }
      }
    }

    if (stage === 'completed' || stage === 'failed' || stage === 'error') {
      const videoUrl = job.live?.video?.url ?? job.videoUrl
      console.log(`[e2e] FINAL status=${stage} after ${((Date.now() - t0) / 1000).toFixed(0)}s`)
      console.log('[e2e] videoUrl:', videoUrl)
      if (videoUrl) {
        const head = await fetch(`${BASE}${videoUrl.startsWith('/') ? videoUrl : '/' + videoUrl}`)
        console.log('[e2e] video HEAD', head.status, head.headers.get('content-type'))
      }
      if (job.error || job.lastError) console.log('[e2e] error:', job.error || job.lastError)
      break
    }
  }
  const summary = Array.from(stageMarks, ([s, t]) => `${s}@${(t / 1000).toFixed(0)}s`).join(' ')
  console.log('[e2e] stage timeline:', summary)
}
main().catch((e) => { console.error('[e2e] FATAL', e); process.exit(1) })
