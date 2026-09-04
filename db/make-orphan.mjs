import { PrismaClient } from '@prisma/client'
const db = new PrismaClient()
// Simulate a run killed mid-flight by a server restart: DB says 'running',
// but no process is driving it (it is NOT in the in-memory Map).
await db.$executeRawUnsafe(
  `INSERT INTO AutopilotRun (id, transcript, settings, publishPlan, status, resumeAt, quotaWaits, stages, office, live, artifacts, publish, error, failedStage, createdAt, updatedAt)
   VALUES (?, ?, ?, NULL, 'running', NULL, 0, ?, '[]', ?, '{}', NULL, NULL, NULL, ?, ?)
   ON CONFLICT(id) DO NOTHING`,
  'orphan-test-0001',
  'The Amazon rainforest produces half of its own rainfall through a process called evapotranspiration. Trees release water vapor that forms clouds, which rain back down on the forest. This self-sustaining water cycle is why the Amazon is called a flying river, moving more water than the Mississippi.',
  JSON.stringify({ imageSource: 'search', scriptMode: 'rewrite', voice: 'en-US-BrianNeural', speed: 1, visualStyle: 'cinematic', customStyle: '', lighting: 'cinematic-light', composition: 'medium-shot', customComposition: '', music: 'none', resolution: '1080p', captions: true, transitions: true, titleCard: true, highlights: true, outro: true }),
  JSON.stringify([{ key: 'rewrite', label: 'Rewriting script', status: 'active', detail: 'Rewriting section 1/2', progress: 40 }, { key: 'voiceover', label: 'Generating voiceover', status: 'pending', detail: null, progress: null }, { key: 'prompts', label: 'Search keywords · local extraction', status: 'pending', detail: null, progress: null }, { key: 'images', label: 'Real photos · direct web fetch', status: 'pending', detail: null, progress: null }, { key: 'video', label: 'Assembling final video', status: 'pending', detail: null, progress: null }]),
  JSON.stringify({ voiceover: { status: 'processing', completedChunks: 0, totalChunks: 0, currentLabel: null }, images: { jobId: null, source: 'search', status: 'idle', total: 0, completed: 0, failed: 0, progress: 0, currentLabel: null, promptBatchesTotal: null, promptBatchesDone: null, styleDna: null, slots: [] }, video: { jobId: null, status: 'idle', stage: null, progress: 0 } }),
  new Date(Date.now() - 60000).toISOString(),
  new Date(Date.now() - 60000).toISOString()
)
console.log('orphan row inserted')
await db.$disconnect()
