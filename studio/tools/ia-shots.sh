#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Layout screenshots of the whole studio (docs/design/11-studio-ia.md) against the REAL daemon in a sandbox
# (tests/e2e/lib.sh: HOME, XDG and TWINLET_HOME in a temp folder, network off, guarded browsers): the bundled demo, a
# pretend ESP32-C6 "bench-board" (studio/tools/fake-device.mjs, loopback TCP; no serial port is touched) and a sketch.
# studio/tools/ia-shots.mjs takes the pictures at 1280x720, 1600x1000, 2000x1250 and at 150 % / 200 % scale, dark and
# light, into --out as <tag>-ia-*.png, and checks the layout (no horizontal scroll, the map's share of the window).
#
#   studio/tools/ia-shots.sh [--studio DIR] [--out DIR] [--tag after4]
# --studio serves another copy of studio/ (the "before" pictures come from a copy of the previous commit's studio/).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
OUT=$repo/docs/qa/out/ui
TAG=after4
STUDIO=$repo/studio
while [[ $# -gt 0 ]]; do
  case $1 in
    --out) OUT=$2; shift 2 ;;
    --tag) TAG=$2; shift 2 ;;
    --studio) STUDIO=$(realpath "$2"); shift 2 ;;
    *) echo "usage: $0 [--studio DIR] [--out DIR] [--tag T]" >&2; exit 2 ;;
  esac
done
source "$repo/tests/e2e/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
mkdir -p "$OUT"
OUT=$(realpath "$OUT")
e2e_sandbox ia-shots
CHROMIUM=${CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || true)}
[[ -n $CHROMIUM ]] || { echo "ia-shots: no Chromium-based browser" >&2; exit 2; }
mkdir -p "$TWINLET_HOME/config"
printf '[link]\nport = 0\nmdns = false\n' >"$TWINLET_HOME/config/config.toml"
export TWINLET_STUDIO_DIR=$STUDIO
e2e_start_daemon
T=$TWINLET_BIN_RESOLVED
"$T" workspace import --params '{"path":"demo","mode":"merge"}' --json >/dev/null
port=$("$T" system status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).link.port))')
node "$here/fake-device.mjs" --port "$port" --log "$SANDBOX/bench.log" >"$SANDBOX/bench.out" 2>&1 &
E2E_PIDS+=($!)
for _ in $(seq 50); do "$T" device show --device-id bench-board --json >/dev/null 2>&1 && break; sleep 0.1; done
"$T" device place --params '{"device_id":"bench-board","position":{"lat":54.9733,"lon":-1.6155,"height_m":2}}' --json >/dev/null
"$T" sketch create --id blink --template blink-report --json >/dev/null
url=$(python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print("http://127.0.0.1:%s/?s=%s" % (s["port"], s["token"]))' "$(e2e_studio_session)")
status=0
TWINLET_BIN="$T" node "$here/ia-shots.mjs" --url "$url" --out "$OUT" --tag "$TAG" --chromium "$CHROMIUM" || status=$?
[[ -s $SANDBOX/opened-windows.log ]] && { echo "FAIL  something tried to open a window:"; cat "$SANDBOX/opened-windows.log"; status=1; }
exit $status
