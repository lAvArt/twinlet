#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Headless render check of the map view: dev.html with the bundled demo area under the studio's CSP, software WebGL,
# all host names except 127.0.0.1 unresolvable. Writes studio/map/test/out/render-*.png and exits non-zero if a
# screenshot is blank, the attribution is missing, or any request left the page's origin. No window, no GPU.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
if [ ! -f "$here/../vendor/maplibre-gl.mjs" ] || [ ! -f "$here/../vendor/three.module.js" ]; then
  echo "render.sh: the vendored libraries are missing; run studio/map/fetch-vendor.sh first (checksum-verified download)." >&2
  exit 2
fi
exec node "$here/render.mjs"
