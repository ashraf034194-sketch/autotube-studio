// ── FACE / BODY DETECTION for the Ken-Burns motion engine ────────────────────
//
// Owner request: "Pic zoom in or out hogi face or body py taah k user ko
// attract kary" — every image's zoom must aim at the FACE (or the body when
// no face is found) instead of the frame center. This module runs ONE Python
// batch (OpenCV haar cascade, /home/z/.venv) over all of a job's images and
// returns a normalized anchor per image:
//   • face found   → anchor = face-box center (the zoom converges there);
//                    a body center is derived below the face for pan-down
//                    variants so the motion covers face AND body.
//   • no face      → anchor = upper-center (0.5, 0.38) — the classic
//                    "subject" zone of portrait/scene photos (face or body).
//
// One process for the whole batch (~30-60ms/image) — no per-image spawns.

import { execFile } from 'child_process'
import { promisify } from 'util'
import path from 'path'
import fs from 'fs'
import { randomUUID } from 'crypto'

const execFileAsync = promisify(execFile)

const PYTHON_CANDIDATES = ['/home/z/.venv/bin/python3', 'python3']
const DETECT_SCRIPT = path.join(process.cwd(), 'scripts', 'face_detect_batch.py')

export interface FaceAnchor {
  /** image index → anchor (normalized 0..1, relative to the SOURCE image). */
  index: number
  /** face found? (false → the anchor is the upper-center subject zone). */
  hasFace: boolean
  /** zoom/pan anchor — face center or subject-zone center. */
  ax: number
  ay: number
  /** body anchor (face center x, y pushed down toward the torso). */
  bx: number
  by: number
}

const gFace = globalThis as unknown as { __facePythonBin?: string }

async function pythonBin(): Promise<string> {
  if (gFace.__facePythonBin) return gFace.__facePythonBin
  for (const cand of PYTHON_CANDIDATES) {
    try {
      await execFileAsync(cand, ['-c', 'import cv2'], { timeout: 10_000 })
      gFace.__facePythonBin = cand
      return cand
    } catch {
      /* try next */
    }
  }
  throw new Error('No python with cv2 found (expected /home/z/.venv/bin/python3).')
}

/**
 * Detect face/body anchors for a list of images. NEVER throws — on any
 * failure it returns null and the caller falls back to center-anchored
 * motion (the feature degrades, the video still builds).
 */
export async function detectFaceAnchors(imagePaths: string[]): Promise<Map<number, FaceAnchor> | null> {
  if (imagePaths.length === 0) return new Map()
  try {
    const py = await pythonBin()
    // The batch list is passed via a temp JSON file (argv length limits).
    const listPath = path.join('/tmp', `autotube-faces-${randomUUID()}.json`)
    fs.writeFileSync(listPath, JSON.stringify({ images: imagePaths }), 'utf-8')
    try {
      const { stdout } = await execFileAsync(py, [DETECT_SCRIPT, listPath], {
        timeout: Math.min(120_000, 10_000 + imagePaths.length * 500),
        maxBuffer: 8 * 1024 * 1024
      })
      const m = String(stdout).match(/\{[\s\S]*\}/)
      if (!m) return null
      const parsed = JSON.parse(m[0]) as {
        anchors: { i: number; hasFace: boolean; ax: number; ay: number }[]
      }
      const out = new Map<number, FaceAnchor>()
      for (const a of parsed.anchors ?? []) {
        if (typeof a.i !== 'number' || !Number.isFinite(a.ax) || !Number.isFinite(a.ay)) continue
        const ax = Math.min(0.95, Math.max(0.05, a.ax))
        const ay = Math.min(0.95, Math.max(0.05, a.ay))
        out.set(a.i, {
          index: a.i,
          hasFace: !!a.hasFace,
          ax,
          ay,
          // Body anchor: same column, lower — the torso under the face.
          bx: Math.min(0.95, Math.max(0.05, a.ax)),
          by: Math.min(0.95, Math.max(0.05, a.ay + 0.22))
        })
      }
      return out
    } finally {
      try {
        fs.unlinkSync(listPath)
      } catch {
        /* temp cleanup best-effort */
      }
    }
  } catch (err) {
    console.warn(
      '[face-detect] batch failed (motion falls back to subject-zone anchors):',
      err instanceof Error ? err.message : String(err)
    )
    return null
  }
}

/** The anchor for image i — face-derived when known, else the subject zone. */
export function anchorFor(anchors: Map<number, FaceAnchor> | null, index: number): FaceAnchor {
  const hit = anchors?.get(index)
  if (hit) return hit
  return { index, hasFace: false, ax: 0.5, ay: 0.38, bx: 0.5, by: 0.62 }
}
