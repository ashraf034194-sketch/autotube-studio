import { db } from '../src/lib/db'
async function main() {
  const row = await db.autopilotRun.findFirst({
    where: { id: { startsWith: '8b2b7962' } },
    select: { id: true, status: true, settings: true, live: true, stages: true }
  })
  if (!row) { console.log('not found'); return }
  const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v)
  const live = parse(row.live)
  const settings = parse(row.settings)
  const stages = parse(row.stages)
  console.log('imageSource:', settings?.imageSource, '| keys:', Object.keys(settings ?? {}))
  const imgs = live?.images
  console.log('images:', imgs?.completed, '/', imgs?.total, '| failed:', imgs?.failed, '| label:', (imgs?.currentLabel ?? '').slice(0, 150))
  console.log('error:', (imgs?.error ?? 'none').slice(0, 250))
  console.log('jobId:', imgs?.jobId)
  const slots = imgs?.slots ?? []
  const errSlots = slots.filter((s: any) => s.status === 'error')
  console.log('total slots:', slots.length, '| error slots:', errSlots.length)
  for (const s of errSlots.slice(0, 25)) {
    console.log(`  slot ${s.index}: ${(s.error ?? '').slice(0, 110)}`)
  }
  const istage = (stages ?? []).find((s: any) => s.key === 'images')
  console.log('images stage:', JSON.stringify(istage)?.slice(0, 200))
  await db.$disconnect()
}
main()
