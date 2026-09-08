// ── Flow Bridge client (server-side only) ────────────────────────────────────
//
// Typed HTTP client for the AutoTube Flow Bridge mini-service
// (mini-services/flow-bridge, port 3031). Google Flow has NO public API, so
// the bridge drives the REAL Flow web app in a logged-in Chromium. This
// client is used exclusively by Next.js API routes / server code — never from
// the browser (the browser talks to /api/flow-bridge/* proxies instead).

const BASE = process.env.FLOW_BRIDGE_URL || 'http://127.0.0.1:3031'

export interface BridgeQueueState {
  pending: number
  activeId: string | null
  done: number
  failed: number
}

export interface BridgeStatus {
  ok: boolean
  /** true when the bridge process is unreachable on :3031. */
  offline?: boolean
  mode?: 'real' | 'simulation'
  browserRunning?: boolean
  chromiumFound?: boolean
  pageUrl?: string | null
  loginState?: 'unknown' | 'needs-login' | 'ready'
  queue?: BridgeQueueState
  lastError?: string | null
  service?: string
}

export interface BridgeTaskState {
  ok: boolean
  id?: string
  status?: 'queued' | 'running' | 'done' | 'error'
  error?: string | null
  mode?: string
  hasImage?: boolean
}

async function bridgeFetch(
  path: string,
  init?: RequestInit,
  timeoutMs = 5000
): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(`${BASE}${path}`, { ...init, signal: ctrl.signal, cache: 'no-store' })
  } finally {
    clearTimeout(timer)
  }
}

/** Bridge health + login + queue snapshot (never throws — returns offline). */
export async function getBridgeStatus(): Promise<BridgeStatus> {
  try {
    // 12s: /api/status may need one full probe build (fingerprint probe up to
    // 12s + login classification up to 10s) when the browser is busy. The old
    // 5s timeout cut that build off mid-flight → the app reported a FALSE
    // "bridge offline" while the bridge was actually running (live-observed:
    // a paused run told the user to start a service that was already up).
    // The bridge now also serves a stale-while-revalidate cache, so 12s is
    // the rare worst case, not the norm.
    const res = await bridgeFetch('/api/status', undefined, 12_000)
    if (!res.ok) {
      return { ok: false, offline: true, lastError: `bridge returned HTTP ${res.status}` }
    }
    return (await res.json()) as BridgeStatus
  } catch {
    return { ok: false, offline: true, lastError: 'bridge offline — is it running on :3031?' }
  }
}

/** Current live-view screenshot of the real Flow page (JPEG bytes) or null. */
export async function getBridgeFrame(): Promise<ArrayBuffer | null> {
  try {
    const res = await bridgeFetch('/api/frame', undefined, 8000)
    if (!res.ok) return null
    return await res.arrayBuffer()
  } catch {
    return null
  }
}

/** Relay a control action to the bridge (login / click / type / key / mode). */
export async function bridgeControl(
  action: string,
  payload: Record<string, unknown> = {}
): Promise<{ ok: boolean; error?: string; [k: string]: unknown }> {
  try {
    const res = await bridgeFetch(
      '/api/control',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, ...payload })
      },
      25_000
    )
    const json = (await res.json()) as Record<string, unknown>
    return { ...json, ok: res.ok && json.ok === true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'bridge request failed' }
  }
}

/** Enqueue one generation task on the bridge. */
export async function bridgeEnqueue(
  id: string,
  prompt: string
): Promise<{ ok: boolean; error?: string; queued?: number; mode?: string; alreadyDone?: boolean }> {
  try {
    const res = await bridgeFetch('/api/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, prompt })
    })
    const json = (await res.json()) as Record<string, unknown>
    return { ...(json as object), ok: res.ok && json.ok === true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'bridge unreachable' }
  }
}

/** Poll one task's state on the bridge. */
export async function bridgeTask(id: string): Promise<BridgeTaskState> {
  try {
    const res = await bridgeFetch(`/api/generate/${encodeURIComponent(id)}`)
    if (!res.ok) {
      let msg = `bridge returned HTTP ${res.status}`
      try {
        const j = (await res.json()) as { error?: string }
        if (j.error) msg = j.error
      } catch {
        /* keep default */
      }
      return { ok: false, error: msg }
    }
    // The bridge's task payload has no "ok" field — HTTP 200 means ok.
    const json = (await res.json()) as Record<string, unknown>
    return { ...(json as unknown as BridgeTaskState), ok: true }
  } catch {
    return { ok: false, error: 'bridge unreachable' }
  }
}

/** Fetch the generated image bytes for a finished task. */
export async function bridgeImage(id: string): Promise<Buffer | null> {
  try {
    const res = await bridgeFetch(`/api/image/${encodeURIComponent(id)}`, undefined, 30_000)
    if (!res.ok) return null
    return Buffer.from(await res.arrayBuffer())
  } catch {
    return null
  }
}

// ── Rapid-fire batch (Task 34) ───────────────────────────────────────────────
// The bridge's parallel generation path: every prompt is fired back-to-back
// at the real Flow prompt box (exactly what a manual "Flow agent" user does),
// and finished images are harvested as they land. Item statuses stay in the
// bridge's task registry, so bridgeTask()/bridgeImage() keep working per item.

export interface BridgeBatchItemStatus {
  id: string
  status: 'queued' | 'running' | 'done' | 'error'
  error?: string | null
}

export interface BridgeBatchStatus {
  ok: boolean
  active?: boolean
  phase?: 'idle' | 'queued' | 'starting' | 'submitting' | 'collecting' | 'done' | 'error' | 'stalled' | 'canceled'
  total?: number
  submitted?: number
  done?: number
  failed?: number
  error?: string | null
  lastError?: string | null
  items?: BridgeBatchItemStatus[]
  /** true when the bridge watchdog failed the batch for making zero progress */
  stalled?: boolean
  /** Task 39 agent-batch telemetry — carried through the v2 shape adapter
   *  in flow-auto.ts so the watcher's progress label can name the batch. */
  batches?: BridgeBatchProgress | null
}

/** Live agent-batch progress (Task 39): which batch of how many the Flow
 *  Agent engine is generating right now (1-based index, batch count/size,
 *  human label). Non-null only while a batch is actively running. */
export interface BridgeBatchProgress {
  index: number
  count: number
  size: number
  label: string
}

/** Fire a whole batch of prompts at once (parallel Flow generation). */
export async function bridgeBatchStart(
  items: { id: string; prompt: string }[]
): Promise<{ ok: boolean; batchId?: string; merged?: boolean; total?: number; error?: string }> {
  try {
    // 120s: the bridge may need to relaunch Chromium + navigate first.
    const res = await bridgeFetch(
      '/api/generate-batch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items })
      },
      120_000
    )
    const json = (await res.json()) as Record<string, unknown>
    return { ...json, ok: res.ok && json.ok === true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'bridge unreachable' }
  }
}

/** Live progress of the active batch (one poll → every item's status). */
export async function bridgeBatchStatus(): Promise<BridgeBatchStatus> {
  try {
    const res = await bridgeFetch('/api/generate-batch/status', undefined, 8000)
    if (!res.ok) {
      let msg = `bridge returned HTTP ${res.status}`
      try {
        const j = (await res.json()) as { error?: string }
        if (j.error) msg = j.error
      } catch {
        /* keep default */
      }
      return { ok: false, error: msg }
    }
    return (await res.json()) as BridgeBatchStatus
  } catch {
    return { ok: false, error: 'bridge unreachable' }
  }
}

// ── V2 scalable queue (Task 35 — the 10k-user surface) ─────────────────────
// The bridge's persistent SQLite queue: enqueue is O(1) (never blocks on a
// browser — the old 120s fetch + AbortSignal pattern is gone), jobs survive
// bridge restarts, and a stall watchdog fails stuck batches honestly so the
// run surfaces the exact failure (strict AI mode default: the run waits for
// reconnection; autoFallback only finishes it when explicitly enabled).

export interface BridgeV2BatchResult {
  ok: boolean
  /** the persistent queue job this batch became (poll it via bridgeJobStatus) */
  jobId?: string
  /** true when the items merged into an already-running job */
  merged?: boolean
  total?: number
  /** honest position in line (0 = running now) */
  position?: number
  error?: string
}

export interface BridgeV2JobStatus {
  ok: boolean
  jobId?: string
  phase?: 'queued' | 'starting' | 'submitting' | 'collecting' | 'done' | 'error' | 'stalled' | 'canceled'
  total?: number
  submitted?: number
  done?: number
  failed?: number
  pending?: number
  stalled?: boolean
  error?: string | null
  lastProgressAt?: number | null
  items?: BridgeBatchItemStatus[]
  /** Task 39 agent-batch telemetry — non-null ONLY while the agent engine
   *  runs a batch (label like "Batch 2 of 6: generating images 21-40 via
   *  Google Flow"); null/absent when idle, expired or on older bridges. */
  batches?: BridgeBatchProgress | null
}

/** Enqueue a batch on the bridge's persistent v2 queue — returns in O(1). */
export async function bridgeBatchStartV2(items: { id: string; prompt: string }[]): Promise<BridgeV2BatchResult> {
  try {
    const res = await bridgeFetch(
      '/api/v2/batch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items })
      },
      15_000
    )
    const json = (await res.json()) as Record<string, unknown>
    return { ...json, ok: res.ok && json.ok === true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'bridge unreachable' }
  }
}

/** Live progress of a v2 queue job (one cheap SQLite read per poll). */
export async function bridgeJobStatus(jobId: string): Promise<BridgeV2JobStatus> {
  try {
    const res = await bridgeFetch(`/api/v2/job/${encodeURIComponent(jobId)}`, undefined, 8000)
    if (!res.ok) {
      return { ok: false, error: `bridge returned HTTP ${res.status}` }
    }
    return (await res.json()) as BridgeV2JobStatus
  } catch {
    return { ok: false, error: 'bridge unreachable' }
  }
}

/** Queue-level snapshot (depth / active jobs / done counters) — used by the
 *  app to decide whether it is SAFE to free the bridge's Chromium RAM: an
 *  ACTIVE job means another run's engine is still driving that browser. */
export async function bridgeV2Queue(): Promise<{
  ok: boolean
  queue?: { depth?: number; active?: number; doneLast5m?: number }
}> {
  try {
    const res = await bridgeFetch('/api/v2/queue', undefined, 6000)
    if (!res.ok) return { ok: false }
    const json = (await res.json()) as {
      ok?: boolean
      queue?: { depth?: number; active?: number; doneLast5m?: number }
    }
    return { ok: json.ok !== false, queue: json.queue }
  } catch {
    return { ok: false }
  }
}

// ── Flow Agent config (Task 39) ─────────────────────────────────────────────
// The bridge's agent-batch engine (paste a block of prompts into the Flow
// Agent input, press Agent once, scroll-wait, capture, Back, next batch) is
// configured on the bridge itself. These helpers read/patch that config so
// the app's /api/flow-bridge/agent-config proxy can surface the same knobs
// in the Flow studio UI. The browser never talks to :3031 directly.

/** The bridge's Google Flow Agent automation config (mirrors its JSON). */
export interface AgentConfigBridge {
  enabled: boolean
  projectUrl: string
  /** Fresh Flow project per job (default true) — every batch runs in a
   *  brand-new project so the agent conversation never carries old history
   *  (the owner's "porani history" complaint: old prompts steering new
   *  generations + old tiles being re-captured). */
  freshProject: boolean
  batchSize: number
  model: string
  aspectRatio: string
  confirmMode: string
  downloadRoot: string
  maxWaitPerBatchMs: number
  retryBroken: boolean
  retryMax: number
}

/** Honest result envelope for the agent-config calls (never throws). */
export interface AgentConfigBridgeResult {
  ok: boolean
  config?: AgentConfigBridge
  error?: string
  /** HTTP status the bridge ANSWERED with (e.g. 400 on a rejected patch).
   *  Undefined when the bridge was unreachable — callers then answer 502. */
  status?: number
}

/** Read the bridge's Flow Agent config (5s timeout, honest error return). */
export async function bridgeAgentConfigGet(): Promise<AgentConfigBridgeResult> {
  try {
    const res = await bridgeFetch('/api/agent-config')
    if (!res.ok) {
      let msg = `bridge returned HTTP ${res.status}`
      try {
        const j = (await res.json()) as { error?: string }
        if (j.error) msg = j.error
      } catch {
        /* keep default */
      }
      return { ok: false, error: msg, status: res.status }
    }
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      config?: AgentConfigBridge
      error?: string
    }
    if (json.ok === true && json.config) {
      return { ok: true, config: json.config, status: res.status }
    }
    return { ok: false, error: json.error ?? 'bridge returned no agent config', status: 502 }
  } catch {
    return { ok: false, error: 'bridge offline — is it running on :3031?' }
  }
}

/** Save a partial patch of the bridge's Flow Agent config (5s timeout,
 *  honest error return — a rejected patch surfaces the bridge's 400 + error). */
export async function bridgeAgentConfigSave(
  patch: Record<string, unknown>
): Promise<AgentConfigBridgeResult> {
  try {
    const res = await bridgeFetch('/api/agent-config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch)
    })
    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      config?: AgentConfigBridge
      error?: string
    }
    if (res.ok && json.ok === true && json.config) {
      return { ok: true, config: json.config, status: res.status }
    }
    return {
      ok: false,
      error: json.error ?? `bridge returned HTTP ${res.status}`,
      status: res.status
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'bridge request failed' }
  }
}
