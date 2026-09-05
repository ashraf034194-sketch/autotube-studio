#!/usr/bin/env python3
"""Batch face detection for the AutoTube Ken-Burns motion engine.

Usage: face_detect_batch.py <list.json>
  list.json = {"images": ["/abs/path/0.jpg", "/abs/path/1.jpg", ...]}

Prints ONE JSON object to stdout:
  {"anchors": [{"i": 0, "hasFace": true, "ax": 0.42, "ay": 0.31}, ...]}

ax/ay are the face-box CENTER, normalized to 0..1 of the image's width/height.
Images without a readable file or without a face get hasFace=false and the
caller's subject-zone fallback. Fast: haar cascade on downscaled grayscale.
"""
import json
import sys

import cv2

CASCADE = cv2.CascadeClassifier(
    cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
)


def detect(path: str):
    try:
        img = cv2.imread(path)
        if img is None:
            return None
        h, w = img.shape[:2]
        if h < 8 or w < 8:
            return None
        # Downscale for speed (detection quality is plenty at ~480px wide).
        scale = 480.0 / w if w > 480 else 1.0
        small = cv2.resize(img, (int(w * scale), int(h * scale))) if scale != 1.0 else img
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        gray = cv2.equalizeHist(gray)
        faces = CASCADE.detectMultiScale(
            gray,
            scaleFactor=1.12,
            minNeighbors=5,
            minSize=(int(40 * scale) if scale != 1.0 else 40, 40),
        )
        if faces is None or len(faces) == 0:
            return None
        # Biggest face wins (the subject, not background people).
        x, y, fw, fh = max(faces, key=lambda f: f[2] * f[3])
        cx = (x + fw / 2.0) / float(small.shape[1])
        cy = (y + fh / 2.0) / float(small.shape[0])
        # Sanity clamp.
        if not (0.0 <= cx <= 1.0 and 0.0 <= cy <= 1.0):
            return None
        return (cx, cy)
    except Exception:
        return None


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"anchors": []}))
        return 0
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        data = json.load(f)
    images = data.get("images", [])
    anchors = []
    for i, p in enumerate(images):
        hit = detect(p)
        if hit is None:
            anchors.append({"i": i, "hasFace": False, "ax": 0.5, "ay": 0.38})
        else:
            anchors.append({"i": i, "hasFace": True, "ax": round(hit[0], 4), "ay": round(hit[1], 4)})
    print(json.dumps({"anchors": anchors}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
