// ── VEO API provider (Google AI / Gemini image generation) ───────────────────
//
// The owner's request (2026-10): "VEO ki integration images generation k liye —
// API key bad ma add karen gy." This is the DIRECT generation path: when a
// Google AI Studio API key is configured here, images generate through the
// Gemini API — no Flow browser, no Google login, no cookie dance. Until the
// key is added the pipeline simply keeps using the Flow bridge (the key slot
// stays empty and every consumer reports "pending").
//
// The default model is the Gemini image model (the same "Nano Banana" family
// Flow itself uses for still images — Veo models are video-only). The model
// id stays user-editable so any generateContent image model works.
//
// Config lives in db/veo-config.json (same pattern as flow-settings.json — a
// tiny JSON file survives .env reprovisioning, which wiped secrets before).
// The RAW KEY is never returned to the browser — only a masked preview.

import fs from 'node:fs'
import path from 'node:path'

export interface VeoConfig {
  /** Google AI Studio API key. EMPTY until the owner pastes one. */
  apiKey: string
  /** Generation model id (generateContent image models). */
  model: string
  /** Master switch — off = always use the Flow bridge path. */
  enabled: boolean
}

const DEFAULTS: VeoConfig = {
  apiKey: '',
  model: 'gemini-2.5-flash-image',
  enabled: true
}

const FILE = path.join(process.cwd(), 'db', 'veo-config.json')

const CACHE_TTL_MS = 5_000
let cache: VeoConfig | null = null
let cachedAt = 0

function readFromDisk(): VeoConfig | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Record<string, unknown>
    if (typeof parsed.apiKey !== 'string') return null
    return {
      apiKey: parsed.apiKey,
      model:
        typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : DEFAULTS.model,
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULTS.enabled
    }
  } catch {
    return null // missing/corrupt → caller uses DEFAULTS (key pending)
  }
}

/** Current config (5s module cache; DEFAULTS on any read error). */
export function getVeoConfig(): VeoConfig {
  if (cache && Date.now() - cachedAt < CACHE_TTL_MS) return cache
  cache = readFromDisk() ?? { ...DEFAULTS }
  cachedAt = Date.now()
  return cache
}

/** Merge + validate + persist. The key is trimmed; an empty string CLEARS it. */
export function saveVeoConfig(next: Partial<VeoConfig>): VeoConfig {
  const current = getVeoConfig()
  const merged: VeoConfig = {
    apiKey:
      typeof next.apiKey === 'string' ? next.apiKey.trim() : current.apiKey,
    model:
      typeof next.model === 'string' && next.model.trim()
        ? next.model.trim()
        : current.model,
    enabled: typeof next.enabled === 'boolean' ? next.enabled : current.enabled
  }
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(merged, null, 2) + '\n', 'utf-8')
  } catch (err) {
    console.error('[veo] could not persist db/veo-config.json:', err instanceof Error ? err.message : String(err))
  }
  cache = merged
  cachedAt = Date.now()
  return merged
}

/** Browser-safe status: NEVER the raw key. */
export function veoStatus(): {
  hasKey: boolean
  keyMasked: string | null
  model: string
  enabled: boolean
  /** true when generation should use the VEO API path. */
  active: boolean
} {
  const c = getVeoConfig()
  const hasKey = c.apiKey.length > 10
  return {
    hasKey,
    keyMasked: hasKey ? `${c.apiKey.slice(0, 6)}…${c.apiKey.slice(-4)}` : null,
    model: c.model,
    enabled: c.enabled,
    active: hasKey && c.enabled
  }
}

export interface VeoImageResult {
  bytes: Buffer
  mimeType: string
}

export class VeoError extends Error {
  /** fatal = the key/model itself is bad — the engine should NOT keep
   *  hammering the API (fall back to the Flow bridge / pause honestly). */
  fatal: boolean
  constructor(message: string, fatal: boolean) {
    super(message)
    this.fatal = fatal
  }
}

/**
 * Generate ONE image from a prompt through the Gemini API.
 * Throws VeoError with honest Google-side words:
 *   • fatal=true  → invalid key / model not found / permission (400/401/403/404)
 *   • fatal=false → quota + server + network blips (retryable)
 */
export async function veoGenerateImage(prompt: string, timeoutMs = 120_000): Promise<VeoImageResult> {
  const cfg = getVeoConfig()
  if (!cfg.apiKey) throw new VeoError('No VEO API key configured yet — add it in the VEO API settings card.', true)

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': cfg.apiKey
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['IMAGE'] }
      }),
      signal: ctrl.signal,
      cache: 'no-store'
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new VeoError(`VEO API request failed: ${msg.slice(0, 160)}`, false) // network blip — retryable
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    let status = ''
    try {
      const j = (await res.json()) as { error?: { message?: string; status?: string } }
      if (j.error?.message) detail = j.error.message.slice(0, 200)
      if (j.error?.status) status = j.error.status
    } catch {
      /* keep the HTTP code as the detail */
    }
    return throwForStatus(res.status, status, detail)
  }

  const j = (await res.json().catch(() => null)) as {
    candidates?: Array<{
      content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }
      finishReason?: string
    }>
  } | null
  const parts = j?.candidates?.[0]?.content?.parts ?? []
  const imgPart = parts.find((p) => p.inlineData?.data)
  if (!imgPart?.inlineData?.data) {
    const reason = j?.candidates?.[0]?.finishReason
    throw new VeoError(
      reason
        ? `VEO API returned no image (finish reason: ${reason}).`
        : 'VEO API returned no image data — the model may be wrong for image output (video-only models cannot make stills).',
      false
    )
  }
  return {
    bytes: Buffer.from(imgPart.inlineData.data, 'base64'),
    mimeType: imgPart.inlineData.mimeType || 'image/png'
  }
}

function throwForStatus(status: number, gstatus: string, detail: string): never {
  const fatal = status === 400 || status === 401 || status === 403 || status === 404
  const hint =
    status === 401 || status === 403
      ? 'The VEO API key was rejected — re-copy it from Google AI Studio (aistudio.google.com → Get API key).'
      : status === 404
        ? 'That model id was not found for this key — check the model name in the VEO API settings.'
        : status === 429
          ? 'VEO API quota/rate limit hit — will retry; consider raising the quota in Google AI Studio.'
          : `Google AI ${gstatus || status} error.`
  throw new VeoError(`${detail} (${hint})`, fatal)
}

export { DEFAULTS as VEO_DEFAULTS }
