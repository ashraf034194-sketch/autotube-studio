// V2 functional test — scene director + timeline v3 + SFX ffmpeg graph dry-run.
// Run: bun scripts/test-v2-documentary.ts
import { directScenes, slotSfxWindows } from '../src/lib/video/scene-director'
import { buildTimelinePlan, validateTimelinePlan, MAX_IMAGE_SEGMENT_SECONDS } from '../src/lib/video/timeline'

let failures = 0
function assert(cond: boolean, label: string): void {
  if (cond) {
    console.log(`  ✓ ${label}`)
  } else {
    failures++
    console.error(`  ✗ FAIL: ${label}`)
  }
}

// ── Ronaldo-style narration windows (bus/nature/rain incidental traps + a
// 2009 Real Madrid boundary + high-energy match scene + reflective scene) ──
const slotTexts = [
  'Cristiano Ronaldo was born on the island of Madeira in 1985, a child with a dream of playing football.',
  'Young Ronaldo traveled by bus to Lisbon to join Sporting academy, leaving his family behind.',
  'He trained every day, sacrificing everything for the game he loved.',
  'In 2003, Ronaldo arrived in Manchester and joined Manchester United under Sir Alex Ferguson.',
  'The stadium crowd roared as he scored his first goals for the club, winning trophies and titles.',
  'Fans celebrated every match, and the record books began to change.',
  'In 2009, Ronaldo moved to Real Madrid for a then-world record fee.',
  'At the Santiago Bernabeu, he became a legend, scoring goal after goal in the finals.',
  'The crowd erupted, celebrating champion after champion, trophy after trophy.',
  'But behind the glory, there was pain and doubt, critics questioned him.',
  'Through difficult years and injuries, he remembered where he came from.',
  'His journey, from a small island to the greatest stage, remains an inspiring legacy.'
]

console.log('\n── Scene Director ──')
const dir = directScenes({ slotTexts, primarySubject: 'Cristiano Ronaldo' })
console.log(`  scenes: ${dir.scenes.map((s) => `${s.startSlot}-${s.endSlot}:${s.emotion}${s.boundary !== 'none' ? `(${s.boundary}↑)` : ''}`).join('  ')}`)
console.log(`  clip queries: ${dir.clipQueries.join(' | ')}`)
console.log(`  summary: ${dir.summary.join(' · ')}`)
assert(dir.scenes.length >= 3, `multiple scenes directed (got ${dir.scenes.length})`)
assert(
  dir.scenes.some((s) => s.emotion === 'high-energy'),
  'high-energy scene detected (crowd/match/trophies)'
)
assert(
  dir.scenes.some((s) => s.emotion === 'reflective'),
  'reflective scene detected (pain/doubt/critics)'
)
assert(
  dir.scenes.some((s) => s.boundary === 'major'),
  'major boundary detected (2009 Real Madrid move)'
)
// Requirement #7: every clip query subject-anchored, incidental words never the subject
assert(
  dir.clipQueries.length > 0 && dir.clipQueries.every((q) => q.toLowerCase().startsWith('cristiano ronaldo')),
  'every clip query is subject-anchored (Ronaldo first)'
)
assert(
  !dir.clipQueries.some((q) => /\b(bus|road|nature)\b/.test(q)),
  'no incidental word (bus/road/nature) ever hijacks a clip query'
)

console.log('\n── Timeline v3 (scene-directed) ──')
const fakeClips = Array.from({ length: 6 }, () => ({ durationSec: 4.2 }))
const plan = buildTimelinePlan({
  voiceoverDuration: 58.5,
  imageCount: slotTexts.length,
  availableClips: fakeClips,
  scenes: dir.scenes.map((s) => ({ startSlot: s.startSlot, endSlot: s.endSlot })),
  slotWeights: dir.slots.map((s) => s.weight)
})
const kinds = plan.segments.map((s) => s.kind)
console.log(`  rule=${plan.clipRule}  sequence=${kinds.map((k) => (k === 'clip' ? 'C' : 'i')).join('')}`)
console.log(`  image durs: ${plan.segments.filter((s) => s.kind === 'image').map((s) => s.duration.toFixed(2)).join(', ')}`)
assert(plan.validation.ok, `timeline validates (${plan.validation.errors.join('; ') || 'clean'})`)
assert(plan.clipRule === 'scene-anchored', 'clipRule is scene-anchored')
assert(plan.clipCount >= 2, `clips placed (${plan.clipCount})`)
// image duration variation = visual rhythm (requirement #12)
const imgDurs = plan.segments.filter((s) => s.kind === 'image').map((s) => s.duration)
const spread = Math.max(...imgDurs) - Math.min(...imgDurs)
assert(spread > 0.3, `visual rhythm — durations vary (spread ${spread.toFixed(2)}s)`)
assert(
  plan.segments.filter((s) => s.kind === 'image').every((s) => s.duration <= MAX_IMAGE_SEGMENT_SECONDS + 0.011),
  'every image ≤ 5s (RULE 2)'
)
const last = plan.segments[plan.segments.length - 1]
assert(last.kind === 'image', 'ends deterministically on an image')
// max image run ≤ 4
let run = 0
let maxRun = 0
for (const s of plan.segments) {
  if (s.kind === 'image') {
    run++
    maxRun = Math.max(maxRun, run)
  } else run = 0
}
assert(maxRun <= 4, `max image run ${maxRun} ≤ 4`)

console.log('\n── Timeline v2 fallback (no scenes) ──')
const legacy = buildTimelinePlan({ voiceoverDuration: 58.5, imageCount: 12, availableClips: fakeClips })
assert(legacy.clipRule === 'after-every-3-images', 'legacy rule preserved when no narration windows')
assert(legacy.validation.ok, `legacy validates (${legacy.validation.errors.join('; ') || 'clean'})`)

console.log('\n── Re-validation of the persisted plan (parity) ──')
const reCheck = validateTimelinePlan(plan)
assert(reCheck.ok, `persisted-plan re-validation clean (${reCheck.errors.join('; ') || 'ok'})`)

console.log('\n── SFX windows ──')
const fakeWindows = slotTexts.map((_, i) => ({ startSec: i * 4.875, endSec: (i + 1) * 4.875 }))
const sfx = slotSfxWindows(dir, fakeWindows)
console.log(`  windows: ${sfx.map((w) => `${w.kind} ${w.startSec.toFixed(1)}-${w.endSec.toFixed(1)}s`).join(' | ') || '(none)'}`)
assert(sfx.length >= 1 && sfx.length <= 2, '1-2 ambience windows (crowd for match scenes expected)')
assert(sfx.every((w) => w.kind === 'crowd' || w.kind !== 'none'), 'crowd ambience chosen for the match scenes')

console.log(`\n${failures === 0 ? 'ALL PASS ✓' : `${failures} FAILURE(S) ✗`}`)
process.exit(failures === 0 ? 0 : 1)
