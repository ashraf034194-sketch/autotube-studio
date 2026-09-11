import { db } from '../src/lib/db'
async function main() {
  const r = await db.autopilotRun.findUnique({ where: { id: '759c9b4d-19f4-417b-bc5f-df803266bb3d' }, select: { live: true } })
  const live = typeof r?.live === 'string' ? JSON.parse(r!.live as string) : r?.live
  const imgs: any = live?.images
  const failing = (imgs?.slots ?? []).filter((s: any) => s.status === 'error')
  for (const s of failing) {
    console.log(`slot ${s.index + 1} [${(imgs.slotEntities?.[s.index] ?? '?').trim()}]: ${(s.error ?? '').slice(0, 100)}`)
  }
  await db.$disconnect()
}
main().catch((e) => { console.error('ERR', e); process.exit(1) })
