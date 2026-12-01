#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Rebuild the committed demo files from the raw downloads, with the same code the runtime uses
# (twinlet-geo's `convert` and `import-obj`). No network.
#   demo/tools/build-demo.sh <newcastle-overpass.json> <observatory-raw-dir>
set -euo pipefail
osm=${1:?usage: build-demo.sh <overpass.json> <observatory-raw-dir>}
raw=${2:?usage: build-demo.sh <overpass.json> <observatory-raw-dir>}
cd "$(dirname "$0")/../.."
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$HOME/.cache/twinlet/build-wp4}
cargo build --offline -q -p twinlet-geo --example geo-cli
geo="$CARGO_TARGET_DIR/debug/examples/geo-cli"

# Trimmed so every file stays under the marketplace scanner's 512 KiB-per-file limit: footpaths
# (road class `path`) are left out and coordinates are rounded to 6 decimals (about 10 cm).
"$geo" convert "$osm" --out demo/areas/demo --id demo --name "Newcastle upon Tyne" \
  --bbox=-1.6255,54.9650,-1.6025,54.9835 --source bundled --fetched-at 1796143775000 \
  --drop-road-class path --decimals 6 \
  --attribution "© OpenStreetMap contributors · Sensor data: Urban Observatory, Newcastle University, CC BY 4.0, recorded 30 Nov 2026, replayed, not live"

"$geo" import-obj demo/sources/sample-shed.obj --out demo/models/sample-shed --id sample-shed \
  --name "Sample model (garden shed)" --up y --scale 0.01 --imported-at 1796083200000

python3 -I demo/tools/observatory.py build "$raw"
python3 -I demo/tools/make-workspace.py
cargo test --offline -q -p twinlet-geo --test demo
