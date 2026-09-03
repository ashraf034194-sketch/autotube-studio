// ── Flow settings (db/flow-settings.json) ───────────────────────────────────
//
// ONE user-facing toggle today: autoFallback (default ON) — the hands-off
// guarantee. When a FLOW-source run pauses for images and the Flow Bridge
// is not logged in (or offline), the pipeline silently falls back to the
// Google-photos search engine so the video STILL finishes and the upload
// still fires at the exact scheduled time.
//
// Persisted as a tiny JSON file (the Prisma/SQLite layer is reserved for
// the upload scheduler — a boolean toggle does not need a table). Read
// through a 5s module cache so the autopilot engine never blocks on disk.

import fs from 'node:fs'
import path from 'node:path'

export interface FlowSettings {
  /** When ON (default), a Flow run whose bridge session is unavailable
   *  silently finishes with real Google photos. */
  autoFallback: boolean
}

const DEFAULTS: FlowSettings = { autoFallback: true }

const FILE = path.join(process.cwd(), 'db', 'flow-settings.json')

const CACHE_TTL_MS = 5_000
let cache: FlowSettings | null = null
let cachedAt = 0

function readFromDisk(): FlowSettings | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Record<string, unknown>
    if (typeof parsed.autoFallback !== 'boolean') return null
    return { autoFallback: parsed.autoFallback }
  } catch {
    // Missing/corrupt file → caller falls back to DEFAULTS.
    return null
  }
}

/** Current settings (5s module cache; DEFAULTS on any read error). */
export function getFlowSettings(): FlowSettings {
  if (cache && Date.now() - cachedAt < CACHE_TTL_MS) return cache
  cache = readFromDisk() ?? { ...DEFAULTS }
  cachedAt = Date.now()
  return cache
}

/** Merge + validate + persist. Returns the saved value (even when the disk
 *  write fails, the merged value is cached so the toggle works for this
 *  process lifetime). */
export function saveFlowSettings(next: Partial<FlowSettings>): FlowSettings {
  const current = getFlowSettings()
  const merged: FlowSettings = {
    autoFallback:
      typeof next.autoFallback === 'boolean' ? next.autoFallback : current.autoFallback
  }
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(merged, null, 2) + '\n', 'utf-8')
  } catch (err) {
    console.error(
      '[flow-settings] could not persist db/flow-settings.json:',
      err instanceof Error ? err.message : String(err)
    )
  }
  cache = merged
  cachedAt = Date.now()
  return merged
}
