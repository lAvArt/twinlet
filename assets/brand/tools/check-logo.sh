#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Checks that the traced SVG logos render like the published PNGs at 16, 48 and 256 px, in two renderers:
#   1. librsvg (rsvg-convert) for the SVG against ImageMagick's downscale of the PNG;
#   2. headless Chromium: both files drawn by the browser as <img> and screenshotted. Chromium's SVG is compared with
#      the box-filtered PNG (that isolates the geometry); Chromium's own PNG-vs-SVG difference is printed for
#      information only, because Chromium resamples a large PNG with a softer filter than it rasterises vectors.
# The PNG is downscaled with a box filter (plain area averaging, which is what a rasteriser's coverage gives).
# Each logo is composited on the ground it is meant for (white on #0A0D10, black on #FFFFFF).
# Prints the RMSE (0..1) and the largest single-channel difference (0..255) per size; fails above the limits below.
# Needs: rsvg-convert, magick, and optionally chromium (skipped with a note if absent). Writes only to $OUT.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
OUT=${OUT:-$(mktemp -d)}
mkdir -p "$OUT"
RMSE_LIMIT=${RMSE_LIMIT:-0.02}
# Chromium's rasteriser itself differs from librsvg by about 0.034 RMSE at 16 px on the very same SVG (printed below as
# the baseline), so its limit is wider. The tracing error is the librsvg figure.
CHROMIUM_LIMIT=${CHROMIUM_LIMIT:-0.04}
fail=0

metric() { # $1 $2 -> "rmse maxdiff"
  local rmse peak
  # `compare` exits 1 when the images differ at all, which is expected here; only its number matters.
  rmse=$( (magick compare -metric RMSE "$1" "$2" null: 2>&1 || true) | sed -E 's/.*\(([0-9.e-]+)\).*/\1/')
  peak=$(magick "$1" "$2" -compose difference -composite -colorspace gray -format '%[fx:round(maxima*255)]' info:)
  echo "$rmse $peak"
}

check() { # $1 label $2 rmse $3 peak [$4 limit]
  local ok=PASS
  awk -v r="$2" -v l="${4:-$RMSE_LIMIT}" 'BEGIN{exit !(r<=l)}' || { ok=FAIL; fail=1; }
  printf '%-34s RMSE %-8.5f max diff %3s/255  %s\n' "$1" "$2" "$3" "$ok"
}

for colour in white black; do
  if [[ $colour == white ]]; then ground='#0A0D10'; else ground='#FFFFFF'; fi
  for n in 16 48 256; do
    magick "$here/twinise-logo-$colour.png" -background "$ground" -alpha remove -alpha off -filter Box -resize "${n}x${n}" \
      -depth 8 "$OUT/png-$colour-$n.png"
    rsvg-convert -w "$n" -h "$n" -b "$ground" "$here/twinise-logo-$colour.svg" | magick - -alpha off -depth 8 \
      "$OUT/svg-$colour-$n.png"
    read -r r p < <(metric "$OUT/png-$colour-$n.png" "$OUT/svg-$colour-$n.png")
    check "librsvg  $colour on $ground ${n}px" "$r" "$p"
  done
done

browser=$(command -v chromium || command -v chromium-browser || true)
if [[ -z $browser ]]; then
  echo "chromium not found: browser comparison skipped"
else
  for colour in white black; do
    if [[ $colour == white ]]; then ground='#0A0D10'; else ground='#FFFFFF'; fi
    for n in 16 48 256; do
      page="$OUT/page-$colour-$n.html"
      cp "$here/twinise-logo-$colour.png" "$here/twinise-logo-$colour.svg" "$OUT/"
      cat > "$page" <<EOF
<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;background:$ground}img{display:block;position:absolute;top:0;width:${n}px;height:${n}px}
#a{left:0}#b{left:${n}px}</style>
<img id="a" src="twinise-logo-$colour.png"><img id="b" src="twinise-logo-$colour.svg">
EOF
      "$browser" --headless --disable-gpu --no-sandbox --hide-scrollbars --force-device-scale-factor=1 \
        --user-data-dir="$OUT/profile" --host-resolver-rules='MAP * ~NOTFOUND' \
        --window-size=$((n * 2)),$n --screenshot="$OUT/shot-$colour-$n.png" "file://$page" >/dev/null 2>&1
      magick "$OUT/shot-$colour-$n.png" -crop "${n}x${n}+0+0" +repage -alpha off "$OUT/chr-png-$colour-$n.png"
      magick "$OUT/shot-$colour-$n.png" -crop "${n}x${n}+${n}+0" +repage -alpha off "$OUT/chr-svg-$colour-$n.png"
      read -r r p < <(metric "$OUT/png-$colour-$n.png" "$OUT/chr-svg-$colour-$n.png")
      check "chromium $colour on $ground ${n}px" "$r" "$p" "$CHROMIUM_LIMIT"
      read -r r p < <(metric "$OUT/svg-$colour-$n.png" "$OUT/chr-svg-$colour-$n.png")
      printf '  (info) same SVG, librsvg vs chromium RMSE %-8.5f max diff %3s/255\n' "$r" "$p"
      read -r r p < <(metric "$OUT/chr-png-$colour-$n.png" "$OUT/chr-svg-$colour-$n.png")
      printf '  (info) chromium <img> PNG vs SVG     RMSE %-8.5f max diff %3s/255\n' "$r" "$p"
    done
  done
fi
echo "images in $OUT"
exit $fail
