// Next.js instrumentation hook — runs ONCE when the server process boots
// (including dev). Two server-side watchers, neither of which needs a
// browser/laptop:
//   1. Scheduled YouTube uploads — src/lib/youtube/scheduler.ts
//   2. Autopilot run recovery — src/lib/autopilot/recovery.ts:
//      quota wake-ups (the daily AI quota resets → runs continue) and
//      restart orphans (a dev-server restart → runs re-drive from their
//      saved transcript). This is what makes "start the video, close the
//      laptop — it still gets made & published" survive the night.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startYoutubeScheduler } = await import('./lib/youtube/scheduler')
    startYoutubeScheduler()
    const { startAutopilotRecovery } = await import('./lib/autopilot/recovery')
    startAutopilotRecovery()
  }
}
