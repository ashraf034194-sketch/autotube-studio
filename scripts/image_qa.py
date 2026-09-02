#!/usr/bin/env python3
"""Local image QA — replaces the former Z.ai VLM verification gate.

Usage:  python3 image_qa.py <image-file>
Output: one JSON object on stdout:

  {
    "ok": true/false,          # decoded successfully
    "width": int, "height": int,
    "aspect": float,
    "sharpness": float,        # Laplacian variance (higher = sharper)
    "brightness": float,       # mean luma 0-255
    "contrast": float,         # std luma
    "ocr_words": [             # confident words found by OCR (watermark/text)
       {"word": str, "conf": int, "h_ratio": float}
    ]
  }

The CALLER (TypeScript) applies the thresholds:
  - clean:  len(ocr_words) <= 2  → accept; >= 3 → reject (text/watermark)
  - sharp:  sharpness >= 45
  - usable: 1200 <= min-dims, aspect 1.05-3.2, brightness sane
Exit codes: 0 = analysis done (JSON printed), 2 = decode failure.
"""
import json
import subprocess
import sys
import tempfile
import os

from PIL import Image, ImageStat
import numpy as np


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else ''
    if not path or not os.path.isfile(path):
        print(json.dumps({"ok": False, "error": "no input file"}))
        return 2

    try:
        im = Image.open(path)
        im.load()
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"decode failed: {e}"}))
        return 2

    width, height = im.size
    out = {
        "ok": True,
        "width": width,
        "height": height,
        "aspect": round(width / height, 3) if height else 0,
    }

    # Work on a downscaled copy — speed (QA, not measurement precision).
    scale = 1600.0 / max(width, height)
    if scale < 1:
        small = im.convert('RGB').resize(
            (max(1, int(width * scale)), max(1, int(height * scale))),
            Image.LANCZOS,
        )
    else:
        small = im.convert('RGB')

    gray = np.asarray(small.convert('L'), dtype=np.float32)

    # ── sharpness: Laplacian variance ────────────────────────────────────────
    lap = (
        -4 * gray
        + np.roll(gray, 1, 0) + np.roll(gray, -1, 0)
        + np.roll(gray, 1, 1) + np.roll(gray, -1, 1)
    )
    out["sharpness"] = round(float(lap.var()), 1)

    # ── aHash (8x8 average hash) for cross-slot duplicate detection ─────────
    # The same photo is often served from several URLs / re-encoded sizes —
    # the caller keeps a set of accepted hashes and rejects near-identical
    # images (hamming distance <= 5) so the video never repeats a photo.
    try:
        thumb = im.convert('L').resize((8, 8), Image.LANCZOS)
        px = list(thumb.getdata())
        mean = sum(px) / 64.0
        bits = 0
        for p in px:
            bits = (bits << 1) | (1 if p > mean else 0)
        out["ahash"] = f"{bits:016x}"
    except Exception:
        pass

    # ── brightness / contrast ────────────────────────────────────────────────
    stat = ImageStat.Stat(small.convert('L'))
    out["brightness"] = round(stat.mean[0], 1)
    out["contrast"] = round(stat.stddev[0], 1)

    # ── OCR clean-check: confident readable words (watermarks, logos, text) ──
    # Tesseract TSV gives per-word confidence + box geometry.
    ocr_words = []
    try:
        with tempfile.NamedTemporaryFile(suffix='.png', delete=False) as tf:
            small.save(tf, format='PNG')
            tmp_png = tf.name
        try:
            proc = subprocess.run(
                ['tesseract', tmp_png, 'stdout', '--psm', '11', 'tsv'],
                capture_output=True, timeout=45,
            )
            lines = proc.stdout.decode('utf-8', 'ignore').splitlines()
            h_px = small.size[1]
            for line in lines[1:]:
                cols = line.split('\t')
                if len(cols) < 12:
                    continue
                try:
                    conf = float(cols[10])
                    word = cols[11].strip()
                    h = float(cols[9])
                except (ValueError, IndexError):
                    continue
                if conf < 72 or not word or len(word) < 3:
                    # len<3 / low-conf words are usually texture noise OCR
                    # hallucinations ("of", "we", "or" in water/leaves) — real
                    # watermarks are longer, high-confidence and bigger.
                    continue
                if not any(ch.isalnum() for ch in word):
                    continue
                # Ignore hairline artifacts: box must be ≥ 1.2% of image height
                if h / max(h_px, 1) < 0.012:
                    continue
                ocr_words.append(
                    {"word": word, "conf": int(conf),
                     "h_ratio": round(h / max(h_px, 1), 3)}
                )
        finally:
            try:
                os.unlink(tmp_png)
            except OSError:
                pass
    except Exception:
        # OCR unavailable → report zero words (caller's other gates still run)
        pass

    # Keep the most confident 12 words (enough signal, compact payload)
    ocr_words.sort(key=lambda w: -w["conf"])
    out["ocr_words"] = ocr_words[:12]

    print(json.dumps(out))
    return 0


if __name__ == '__main__':
    sys.exit(main())
