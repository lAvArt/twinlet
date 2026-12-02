#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# End-to-end test of the studio shell: `twinlet mock-control --ws` in a temporary TWINLET_HOME with the network
# disabled, the studio served by studio/tools/serve.mjs (same origin for page and /rpc, the daemon's content policy), and
# headless Chromium driven by studio/tools/e2e-driver.mjs. Screenshots and results go to studio/test/out/ (or $OUT).
# Opens no window, touches no serial port, writes nothing outside the temp dir and $OUT.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${OUT:-$repo/studio/test/out}
CHROMIUM=${CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || true)}
[[ -n $CHROMIUM ]] || { echo "e2e: no Chromium-based browser found" >&2; exit 2; }

BIN=${TWINLET_BIN:-}
if [[ -z $BIN ]]; then
  for c in "$repo/target/release/twinlet" "${CARGO_TARGET_DIR:-/nonexistent}/release/twinlet" "$HOME/.cache/twinlet/build-wp8/release/twinlet" "$repo/target/debug/twinlet"; do
    if [[ -x $c ]]; then BIN=$c; break; fi
  done
fi
[[ -x ${BIN:-} ]] || { echo "e2e: build twinlet first (dev/build) or set TWINLET_BIN" >&2; exit 2; }

tmp=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; rm -rf "$tmp"; }
trap cleanup EXIT
export TWINLET_HOME=$tmp/home TWINLET_NO_NETWORK=1
mkdir -p "$TWINLET_HOME" "$OUT"

wait_line() { # file → first line, within 10 s
  for _ in $(seq 100); do [[ -s $1 ]] && { head -n1 "$1"; return 0; }; sleep 0.1; done
  echo "e2e: timed out waiting for $1" >&2; return 1
}

"$BIN" mock-control --socket "$tmp/control.sock" --ws 127.0.0.1:0 >"$tmp/mock.out" 2>"$tmp/mock.err" &
pids+=($!)
ws=$(wait_line "$tmp/mock.out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).ws))')
echo "mock-control: $ws (binary $BIN)"

node "$repo/studio/tools/serve.mjs" --root "$repo/studio" --data "$repo/demo" --rpc "$ws" >"$tmp/serve.out" 2>"$tmp/serve.err" &
pids+=($!)
url=$(wait_line "$tmp/serve.out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).url))')
echo "studio: $url"

status=0
node "$repo/studio/tools/e2e-driver.mjs" --url "$url" --out "$OUT" --chromium "$CHROMIUM" || status=$?
# The map and its chrome (empty state, toolbar and keys, labels, styles, plan view): studio/tools/map-e2e.mjs.
node "$repo/studio/tools/map-e2e.mjs" --url "$url" --out "$OUT" --chromium "$CHROMIUM" || status=$?
echo "screenshots: $OUT"
exit $status
