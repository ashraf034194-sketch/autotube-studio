import { PrismaClient } from '@prisma/client'
const db = new PrismaClient()
const count = await db.autopilotRun.count()
console.log('AutopilotRun count =', count)
const rows = await db.autopilotRun.findMany({ orderBy: { createdAt: 'desc' } })
for (const r of rows) {
  console.log(`id=${r.id} status=${r.status} resumeAt=${r.resumeAt?.toISOString() ?? 'null'} waits=${r.quotaWaits} transcript=${r.transcript.length}ch`)
}
if (process.argv[2] === 'wake') {
  const upd = await db.autopilotRun.updateMany({ where: { status: 'waiting_quota' }, data: { resumeAt: new Date(Date.now() - 1000) } })
  console.log('wake-up set on rows:', upd.count)
}
await db.$disconnect()
