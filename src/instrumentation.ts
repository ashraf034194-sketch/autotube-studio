// Next.js instrumentation hook — runs ONCE when the server process boots
// (including dev). Starts the scheduled-YouTube-upload watcher so uploads
// fire at their scheduled time even with NO browser open anywhere.
// See src/lib/youtube/scheduler.ts.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startYoutubeScheduler } = await import('./lib/youtube/scheduler')
    startYoutubeScheduler()
  }
}
