'use client'

/**
 * Tiny module-level pub/sub store for the ACTIVE autopilot run.
 *
 * The studio pages (Google / Flow) own the run and poll the server snapshot.
 * The app shell + dashboard subscribe here to show a live "run in progress"
 * indicator without duplicating the polling logic.
 */

import type { AutopilotSnapshot } from '@/lib/autopilot/types'

export interface RunInfo {
  runId: string
  status: 'running' | 'awaiting_images' | 'waiting_quota' | 'completed' | 'failed' | 'cancelled'
  /** 'search' (Google Images) or 'flow' (Flow Studio) — from the RUN settings. */
  imageSource: string
  /** Current active stage key (rewrite / voiceover / prompts / images / video). */
  stage: string | null
  stageLabel: string | null
  createdAt: number
  doneAt: number | null
  error: string | null
  imagesDone: number
  imagesTotal: number
  /** When the run's video is pre-scheduled to auto-publish (epoch ms). */
  publishScheduledAt?: number | null
  /** waiting_quota only: when the run auto-resumes (epoch ms). */
  resumeAt?: number | null
}

type Listener = (info: RunInfo | null) => void

let current: RunInfo | null = null
const listeners = new Set<Listener>()

export function subscribeRun(listener: Listener): () => void {
  listeners.add(listener)
  // Emit the current value immediately so late subscribers sync up.
  listener(current)
  return () => {
    listeners.delete(listener)
  }
}

export function getRun(): RunInfo | null {
  return current
}

export function publishRun(info: RunInfo | null): void {
  current = info
  for (const l of listeners) {
    try {
      l(current)
    } catch {
      /* a broken subscriber must not break the publisher */
    }
  }
}

/** Human label for a run status (used by sidebar + dashboard). */
export function runStatusLabel(status: RunInfo['status']): string {
  switch (status) {
    case 'running':
      return 'Running'
    case 'awaiting_images':
      return 'Images in progress'
    case 'waiting_quota':
      return 'Sleeping · auto-resume'
    case 'completed':
      return 'Video ready'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Deleted'
    default:
      return 'Unknown'
  }
}

// ── Shared run-store plumbing (task fix-2b) ──────────────────────────────────
//
// Several components now publish into this store (wizard, build page, studio,
// and the app-shell watchdog). The TWO helpers below keep them consistent:
//
//  1. snapshotToRunInfo — ONE canonical snapshot → RunInfo mapping (exact
//     copy of the wizard's mapping) so every publisher emits identical
//     objects for identical snapshots. Without this, two pollers polling the
//     SAME run could still fight (their differently-shaped RunInfos would
//     each pass their own equality guard and alternate on the chip).
//  2. publishRunGuarded — serialized-equality guard: publish only when the
//     payload actually changed, so a 1.5s/5s poll loop with unchanged data
//     costs zero subscriber re-renders.

/** Mirror of an autopilot snapshot into the shared sidebar run store. */
export function snapshotToRunInfo(data: AutopilotSnapshot): RunInfo {
  const active = data.stages.find((s) => s.status === 'active') ?? null
  return {
    runId: data.id,
    status: data.status,
    imageSource: data.settings.imageSource,
    stage: active?.key ?? null,
    stageLabel: active?.detail ?? active?.label ?? null,
    createdAt: data.createdAt,
    doneAt: data.doneAt ?? null,
    error: data.error ?? null,
    imagesDone: data.live.images.completed,
    imagesTotal: data.live.images.total,
    publishScheduledAt: data.publishPlan?.scheduledAt ?? null,
    resumeAt: data.resumeAt ?? null
  }
}

/** Equality-guarded publish. Returns the serialized form of the published
 *  payload — keep it (e.g. in a ref) and pass it back as `lastSerialized`
 *  on the next call. `null` in / `null` out (nothing published). */
export function publishRunGuarded(
  info: RunInfo | null,
  lastSerialized: string | null
): string | null {
  const serialized = JSON.stringify(info)
  if (serialized === lastSerialized) return lastSerialized
  publishRun(info)
  return serialized
}
