import { db } from '../src/lib/db'
async function main() {
  const rows = await db.autopilotRun.findMany({
    where: { createdAt: { gt: new Date(Date.now() - 3 * 3600_000) } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true, error: true, redriveCount: true, createdAt: true, updatedAt: true, live: true, stages: true }
  })
  for (const r of rows) {
    const live = r.live as any
    const stages = r.stages as any
    console.log('run', r.id.slice(0, 8), '|', r.status, '| redrives:', r.redriveCount, '| imgs:', live?.images?.completed ?? '?', '/', live?.images?.total ?? '?', '| stage:', stages?.images ?? '?', '| err:', (r.error ?? '').slice(0, 150))
  }
  await db.$disconnect()
}
main()
