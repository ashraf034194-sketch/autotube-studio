// ── PERSISTENT RENDER CACHE (Rio v4, user rule 13) ────────────────────────────
//
// "Cache everything reusable. If the same asset is used twice, DO NOT process
//  it twice." Content-addressed, survives /tmp cleanup and server restarts:
//
//   <cwd>/db/render-cache/<op>/<key>            (op = norm | face | ahash | probe)
//
//   key = sha256(contentHash(sourcePath) + '|' + op + '|' + paramSuffix)
//     where paramSuffix pins the operation parameters (geometry, effect chain,
//     motion/crop details …) — the user's example cache key shape:
//       asset_hash + motion_preset + crop + resolution + duration.
//
// LRU-ish eviction: when the root exceeds MAX_CACHE_BYTES, entries are deleted
// oldest-atime-first until under budget. Stats (hits/misses) feed the v4
// telemetry (rule 22: "Cache hit rate").
//
// NEVER throws — a cache failure degrades to a direct compute.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

const CACHE_ROOT =
  process.env.AUTOTUBE_RENDER_CACHE_ROOT || path.join(process.cwd(), 'db', 'render-cache')

/** ~1.5GB budget — the box has 3.9GB RAM and ~7GB disk; normalized JPEGs are
 *  ~300-600KB each so this holds thousands of entries. */
const MAX_CACHE_BYTES = Number(process.env.AUTOTUBE_RENDER_CACHE_MAX_BYTES) || 1.5 * 1024 * 1024 * 1024
const EVICT_SLICE = 64 // entries examined per eviction pass

const gCache = globalThis as unknown as {
  __rioCacheStats?: { hits: number; misses: number }
  __rioCacheContentHashes?: Map<string, string>
}

function stats(): { hits: number; misses: number } {
  if (!gCache.__rioCacheStats) gCache.__rioCacheStats = { hits: 0, misses: 0 }
  return gCache.__rioCacheStats
}

function contentHashCache(): Map<string, string> {
  if (!gCache.__rioCacheContentHashes) gCache.__rioCacheContentHashes = new Map()
  return gCache.__rioCacheContentHashes
}

/** Fast content hash of a file: full sha256 for files ≤ 16MB (covers images),
 *  size + head + tail sha256 for bigger ones (covers audio/video). Keyed by
 *  path+size+mtime in memory — recomputed only when those change. */
export function contentHashSync(filePath: string): string {
  try {
    const st = fs.statSync(filePath)
    const ck = `${filePath}:${st.size}:${st.mtimeMs}`
    const memo = contentHashCache().get(ck)
    if (memo) return memo
    const h = crypto.createHash('sha256')
    const fd = fs.openSync(filePath, 'r')
    try {
      const CHUNK = 1 << 20
      const buf = Buffer.alloc(Math.min(CHUNK, st.size))
      if (st.size <= 16 * 1024 * 1024) {
        // Small file: hash everything.
        let off = 0
        while (off < st.size) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - off), off)
          if (n <= 0) break
          h.update(buf.subarray(0, n))
          off += n
        }
      } else {
        // Big file: head + tail fingerprints.
        const n1 = fs.readSync(fd, buf, 0, buf.length, 0)
        if (n1 > 0) h.update(buf.subarray(0, n1))
        const tailStart = Math.max(0, st.size - buf.length)
        const n2 = fs.readSync(fd, buf, 0, buf.length, tailStart)
        if (n2 > 0) h.update(buf.subarray(0, n2))
        h.update(`|len=${st.size}`)
      }
    } finally {
      fs.closeSync(fd)
    }
    const hex = h.digest('hex').slice(0, 24)
    // Bound the memo table (10k entries) — drop old keys opportunistically.
    if (contentHashCache().size > 10_000) contentHashCache().clear()
    contentHashCache().set(ck, hex)
    return hex
  } catch {
    // Unreadable/missing file — a per-call unique salt keeps entries distinct.
    return `missing-${filePath.length}-${Date.now().toString(36)}`
  }
}

/** Build the cache key for an operation on a source file. */
export function cacheKey(op: string, sourcePath: string, paramSuffix: string): string {
  return crypto
    .createHash('sha256')
    .update(`${contentHashSync(sourcePath)}|${op}|${paramSuffix}`)
    .digest('hex')
    .slice(0, 40)
}

function entryPath(op: string, key: string): string {
  return path.join(CACHE_ROOT, op, key.slice(0, 2), `${key}.bin`)
}

/** True when a cached artifact exists and is non-empty. */
export function cacheHas(op: string, key: string): boolean {
  try {
    const p = entryPath(op, key)
    const st = fs.statSync(p)
    return st.size > 0
  } catch {
    return false
  }
}

/** Read a cached buffer (null on miss). */
export function cacheRead(op: string, key: string): Buffer | null {
  try {
    const p = entryPath(op, key)
    const buf = fs.readFileSync(p)
    if (buf.length === 0) return null
    stats().hits++
    return buf
  } catch {
    stats().misses++
    return null
  }
}

/** Write a buffer artifact. Best-effort — never throws. */
export function cacheWrite(op: string, key: string, data: Buffer): void {
  try {
    const p = entryPath(op, key)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const tmp = `${p}.tmp-${process.pid}`
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, p)
    maybeEvict()
  } catch {
    /* cache is best-effort */
  }
}

/** File-backed cache helper for producers that write files (e.g. ffmpeg
 *  normalized JPEGs): returns the cached path on hit, else null. */
export function cacheFilePath(op: string, key: string): string | null {
  try {
    const p = entryPath(op, key)
    const st = fs.statSync(p)
    if (st.size > 0) {
      stats().hits++
      return p
    }
    return null
  } catch {
    stats().misses++
    return null
  }
}

/** Commit a produced file into the cache (copies it in). Best-effort. */
export function cacheCommitFile(op: string, key: string, producedPath: string, move = true): string {
  const p = entryPath(op, key)
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    if (move) fs.renameSync(producedPath, p)
    else fs.copyFileSync(producedPath, p)
    maybeEvict()
    return p
  } catch {
    try {
      // Cross-device rename fallback.
      fs.copyFileSync(producedPath, p)
      if (move) fs.unlinkSync(producedPath)
      return p
    } catch {
      return producedPath // cache failed — keep the produced file in place
    }
  }
}

/** Bounded generic op with a producer — hit returns the cached artifact,
 *  miss runs the producer and stores its result. */
export async function cachedOp<T>(
  op: string,
  key: string,
  produce: () => Promise<T>,
  opts: { read: (p: string) => T | null; write: (p: string, value: T) => void }
): Promise<T> {
  const p = entryPath(op, key)
  if (cacheHas(op, key)) {
    try {
      const hit = opts.read(p)
      if (hit !== null && hit !== undefined) {
        stats().hits++
        return hit
      }
    } catch {
      /* fall through to produce */
    }
  }
  stats().misses++
  const value = await produce()
  try {
    opts.write(p, value)
    maybeEvict()
  } catch {
    /* best-effort */
  }
  return value
}

/** JSON read/write convenience for structured artifacts (faces, probes). */
export function cachedJson<T>(op: string, key: string, produce: () => Promise<T>): Promise<T> {
  return cachedOp<T>(
    op,
    key,
    produce,
    {
      read: (p) => {
        try {
          return JSON.parse(fs.readFileSync(p, 'utf-8')) as T
        } catch {
          return null
        }
      },
      write: (p, value) => {
        fs.mkdirSync(path.dirname(p), { recursive: true })
        fs.writeFileSync(p, JSON.stringify(value), 'utf-8')
      }
    }
  )
}

/** Eviction when over budget: delete oldest-atime entries first. */
function maybeEvict(): void {
  try {
    let total = 0
    const entries: { p: string; atime: number; size: number }[] = []
    const ops = fs.readdirSync(CACHE_ROOT)
    for (const op of ops) {
      const opDir = path.join(CACHE_ROOT, op)
      for (const shard of fs.readdirSync(opDir)) {
        const shardDir = path.join(opDir, shard)
        for (const f of fs.readdirSync(shardDir)) {
          const p = path.join(shardDir, f)
          try {
            const st = fs.statSync(p)
            if (!st.isFile()) continue
            total += st.size
            entries.push({ p, atime: st.atimeMs, size: st.size })
          } catch {
            /* raced delete */
          }
        }
      }
    }
    if (total <= MAX_CACHE_BYTES) return
    entries.sort((a, b) => a.atime - b.atime)
    let toFree = total - MAX_CACHE_BYTES
    let i = 0
    while (toFree > 0 && i < entries.length) {
      const e = entries[i++]
      try {
        fs.unlinkSync(e.p)
        toFree -= e.size
      } catch {
        /* raced */
      }
    }
    console.log(
      `[render-cache] evicted ${i} entr${i === 1 ? 'y' : 'ies'} (${((total - toFree) / 1024 / 1024).toFixed(1)}MB freed, budget ${(MAX_CACHE_BYTES / 1024 / 1024).toFixed(0)}MB)`
    )
  } catch {
    /* cache root missing — nothing to evict */
  }
}

/** Cache statistics for the telemetry report (rule 22). */
export function cacheStats(): { hits: number; misses: number; hitRatePct: number } {
  const s = stats()
  const total = s.hits + s.misses
  return {
    hits: s.hits,
    misses: s.misses,
    hitRatePct: total === 0 ? 0 : Math.round((s.hits / total) * 100)
  }
}

export const RENDER_CACHE_ROOT = CACHE_ROOT
