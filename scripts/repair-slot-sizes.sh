#!/bin/bash
# Repair: re-normalize any saved search-mode slot image that is not the exact
# 1920×1080 target (files saved by a revived job that lost its target dims —
# fixed at the source in images/route.ts; this repairs the artifacts on disk).
JOB_DIR="${1:-/tmp/autotube-images/img-1789101300544-vl3ry2}"
TARGET_W="${2:-1920}"
TARGET_H="${3:-1080}"

repaired=0
checked=0
for f in "$JOB_DIR"/*.jpg; do
  [ -f "$f" ] || continue
  checked=$((checked + 1))
  dims=$(/home/z/.venv/bin/python3 -c "from PIL import Image; im=Image.open('$f'); print(f'{im.size[0]}x{im.size[1]}')" 2>/dev/null)
  if [ "$dims" != "${TARGET_W}x${TARGET_H}" ]; then
    ffmpeg -y -loglevel error -i "$f" \
      -vf "scale=${TARGET_W}:${TARGET_H}:force_original_aspect_ratio=increase,crop=${TARGET_W}:${TARGET_H}" \
      -frames:v 1 -q:v 2 "${f%.jpg}.fixed.jpg" && mv "${f%.jpg}.fixed.jpg" "$f" && repaired=$((repaired + 1))
  fi
done
echo "checked=$checked repaired=$repaired → all at ${TARGET_W}x${TARGET_H}"
