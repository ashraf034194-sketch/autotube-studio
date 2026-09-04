'use client'

/**
 * Tiny module-level pub/sub store for the ACTIVE autopilot run.
 *
 * The studio pages (Google / Flow) own the run and poll the server snapshot.
 * The app shell + dashboard subscribe here to show a live "run in progress"
 * indicator without duplicating the polling logic.
 */

export interface RunInfo {
  runId: string
  status: 'running' | 'awaiting_images' | 'waiting_quota' | 'completed' | 'failed'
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
  }
}
