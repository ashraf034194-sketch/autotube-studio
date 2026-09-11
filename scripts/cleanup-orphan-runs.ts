import { db } from '../src/lib/db'
import fs from 'fs'
const runs = await db.autopilotRun.findMany({ where: { createdAt: { gt: new Date(Date.now() - 3 * 3600_000) } }, select: { id: true, live: true } })
for (const run of runs) {
  const live = run.live as any
  const jobId = live?.images?.jobId
  if (jobId) {
    const imgDir = `/tmp/autotube-images/${jobId}`
    if (fs.existsSync(imgDir)) fs.rmSync(imgDir, { recursive: true, force: true })
  }
  await db.autopilotRun.delete({ where: { id: run.id } })
  console.log(run.id.slice(0, 8), 'deleted, jobId:', jobId ?? '(none)')
}
await db.$disconnect()
