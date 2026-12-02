#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Screenshots of the studio's map with the bundled Newcastle demo (studio/tools/map-shots.mjs) against
# `twinlet mock-control --ws` in a temporary TWINLET_HOME with the network off, plus a frame-rate measurement.
#   studio/tools/map-shots.sh [--studio DIR] [--tag before|after] [--out DIR] [--only a,b] [--perf FILE] [--size WxH]
# --studio serves another copy of studio/ (e.g. a `git worktree` of an older commit for the "before" pictures).
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
studio=$repo/studio tag=after out=$repo/docs/qa/out/ui extra=()
while (($#)); do
  case $1 in
    --studio) studio=$2; shift 2 ;;
    --tag) tag=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --only|--perf|--size) extra+=("$1" "$2"); shift 2 ;;
    *) echo "map-shots: unknown argument $1" >&2; exit 2 ;;
  esac
done
CHROMIUM=${CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || true)}
[[ -n $CHROMIUM ]] || { echo "map-shots: no Chromium-based browser found" >&2; exit 2; }
BIN=${TWINLET_BIN:-}
for c in "${CARGO_TARGET_DIR:-/nonexistent}/release/twinlet" "$repo/target/release/twinlet"; do
  [[ -z $BIN && -x $c ]] && BIN=$c
done
[[ -x ${BIN:-} ]] || { echo "map-shots: build twinlet first (dev/build) or set TWINLET_BIN" >&2; exit 2; }

tmp=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; rm -rf "$tmp"; }
trap cleanup EXIT
export TWINLET_HOME=$tmp/home TWINLET_NO_NETWORK=1
mkdir -p "$TWINLET_HOME" "$out"
wait_line() { for _ in $(seq 100); do [[ -s $1 ]] && { head -n1 "$1"; return 0; }; sleep 0.1; done; echo "map-shots: timed out on $1" >&2; return 1; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[process.argv[1]]))' "$1"; }

"$BIN" mock-control --socket "$tmp/control.sock" --ws 127.0.0.1:0 >"$tmp/mock.out" 2>"$tmp/mock.err" &
pids+=($!)
ws=$(wait_line "$tmp/mock.out" | json ws)
node "$repo/studio/tools/serve.mjs" --root "$studio" --data "$repo/demo" --rpc "$ws" >"$tmp/serve.out" 2>"$tmp/serve.err" &
pids+=($!)
url=$(wait_line "$tmp/serve.out" | json url)
node "$repo/studio/tools/map-shots.mjs" --url "$url" --out "$out" --tag "$tag" --chromium "$CHROMIUM" "${extra[@]}"
