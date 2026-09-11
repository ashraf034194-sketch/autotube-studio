import { db } from '../src/lib/db'
async function main() {
  const r = await db.autopilotRun.findUnique({ where: { id: '759c9b4d-19f4-417b-bc5f-df803266bb3d' }, select: { status: true, updatedAt: true, live: true } })
  const live = typeof r?.live === 'string' ? JSON.parse(r!.live as string) : r?.live
  const imgs: any = live?.images
  const counts: Record<string, number> = {}
  const errorSlots: number[] = []
  for (const s of imgs?.slots ?? []) {
    counts[s?.status ?? 'nil'] = (counts[s?.status ?? 'nil'] ?? 0) + 1
    if (s?.status === 'error') errorSlots.push(s.index + 1)
  }
  console.log('status:', r?.status, '| updatedAt:', r?.updatedAt)
  console.log('images:', imgs?.completed, '/', imgs?.total, '| slot counts:', JSON.stringify(counts), '| error slots:', errorSlots.join(','))
  await db.$disconnect()
}
main().catch((e) => { console.error('ERR', e); process.exit(1) })
