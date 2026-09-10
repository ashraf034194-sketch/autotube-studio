// ── Shared image aHash (the NO-REPEAT content gate's exact math) ─────────────
//
// RULE 2 (no image repeat) is enforced at the CONTENT level twice: once when
// the fetch engine SELECTS a photo (search-auto.ts) and once before the
// video is encoded (video-assembly.ts findDuplicateImagePairs). Both gates
// MUST use the SAME hash function and the SAME near-duplicate threshold —
// a mismatch (engine hamming ≤ 5 with the PIL hash vs assembly ≤ 6 with the
// ffmpeg hash) let visually-identical pictures slip into two slots and fail
// the job at encode time. This module is that single source of truth.
//
// The hash: one ffmpeg call per image (~100ms) → 8×8 grayscale pixels →
// bits set against the mean → 16 hex chars (64 bits).

import { execFile } from 'child_process'
import { promisify } from 'util'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

const execFileAsync = promisify(execFile)

/** Near-duplicate threshold (hamming bits): the SAME picture re-encoded,
 *  mirrored or cropped always measures ≤ 6; genuinely different photos
 *  measure 18+ (measured). Both gates use exactly this value. */
export const IMAGE_AHASH_NEAR_DUPLICATE_BITS = 6

/** 8×8 grayscale aHash of an image file, as 16 lowercase hex chars. */
export async function imageAhashFile(p: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', p, '-vf', 'scale=8:8,format=gray', '-f', 'rawvideo', 'pipe:1'],
    { maxBuffer: 1024 * 1024, timeout: 15_000, encoding: 'buffer' }
  )
  const bytes = Buffer.from(stdout)
  if (bytes.length < 64) throw new Error(`aHash decode failed for ${p}`)
  const gray = bytes.subarray(0, 64)
  const mean = gray.reduce((a, b) => a + b, 0) / 64
  let hex = ''
  for (let i = 0; i < 8; i++) {
    let byte = 0
    for (let b = 0; b < 8; b++) {
      if (gray[i * 8 + b] >= mean) byte |= 1 << (7 - b)
    }
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}

/** 8×8 grayscale aHash of an in-memory image buffer (temp file → hash). */
export async function imageAhashBuffer(bytes: Buffer): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'ahash-'))
  const p = path.join(dir, 'img.bin')
  try {
    // ffmpeg sniffs the container from bytes regardless of the extension.
    writeFileSync(p, bytes)
    return await imageAhashFile(p)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort temp cleanup */
    }
  }
}

/** Hamming distance between two 16-hex-char (64-bit) aHashes. */
export function hammingHex64(a: string, b: string): number {
  let dist = 0
  for (let i = 0; i < 8; i += 2) {
    const x = parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16)
    let v = x
    while (v) {
      dist += v & 1
      v >>>= 1
    }
  }
  return dist
}

/** True when the candidate hash is near-identical to ANY already-used hash —
 *  the exact predicate both gates apply (≤ IMAGE_AHASH_NEAR_DUPLICATE_BITS). */
export function isNearDuplicateImage(usedHashes: Iterable<string>, ahash: string): boolean {
  for (const h of usedHashes) {
    if (hammingHex64(h, ahash) <= IMAGE_AHASH_NEAR_DUPLICATE_BITS) return true
  }
  return false
}
