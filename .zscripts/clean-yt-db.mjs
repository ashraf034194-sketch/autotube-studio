import { PrismaClient } from '@prisma/client'
const db = new PrismaClient()
const d1 = await db.scheduledUpload.deleteMany({})
const d2 = await db.youtubeSettings.deleteMany({})
console.log('deleted uploads:', d1.count, '| deleted settings:', d2.count)
await db.$disconnect()
