'use client'

import { AppShell } from '@/components/app-shell'

/**
 * AutoTube Studio — multi-page app (client-side routing via the app shell).
 *
 * The sidebar offers six pages: Dashboard, Google Images → Video, Flow Studio
 * → Video, YouTube Connect, User Guide and Why AutoTube. Only the "/" route
 * exists — the shell swaps views client-side, and the studio instance stays
 * mounted across switches so active autopilot runs keep their live state.
 */
export default function Home() {
  return <AppShell />
}
