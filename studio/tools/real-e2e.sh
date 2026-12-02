#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# The studio against the REAL daemon in a sandbox (tests/e2e/lib.sh: HOME, XDG and TWINLET_HOME in a temp folder,
# network off, guarded browsers), with a pretend ESP32-C6 "bench-board" (studio/tools/fake-device.mjs: the owner's
# cue-light commands, over loopback TCP; no serial port is touched), a simulated device without a position, a
# context, and a sketch "blink" made from the command line like the owner's (board null, last build for the C6).
# studio/tools/real-e2e.mjs then checks contexts and members (owner item 1), the Sketch drawer (item 4) and the
# commands (item 5) and writes screenshots.
#
#   studio/tools/real-e2e.sh [--out DIR] [--tag after3]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
OUT=$repo/docs/qa/out/ui
TAG=after3
while [[ $# -gt 0 ]]; do
  case $1 in
    --out) OUT=$2; shift 2 ;;
    --tag) TAG=$2; shift 2 ;;
    *) echo "usage: $0 [--out DIR] [--tag T]" >&2; exit 2 ;;
  esac
done
source "$repo/tests/e2e/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
mkdir -p "$OUT"
OUT=$(realpath "$OUT")
e2e_sandbox real-e2e
CHROMIUM=${CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || true)}
[[ -n $CHROMIUM ]] || { echo "real-e2e: no Chromium-based browser" >&2; exit 2; }
mkdir -p "$TWINLET_HOME/config"
printf '[link]\nport = 0\nmdns = false\n' >"$TWINLET_HOME/config/config.toml"
export TWINLET_STUDIO_DIR=$repo/studio
e2e_start_daemon
T=$TWINLET_BIN_RESOLVED
port=$("$T" system status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).link.port))')
node "$here/fake-device.mjs" --port "$port" --log "$SANDBOX/bench.log" >"$SANDBOX/bench.out" 2>&1 &
E2E_PIDS+=($!)
echo "$!" >"$SANDBOX/bench.pid"
for _ in $(seq 50); do "$T" device show --device-id bench-board --json >/dev/null 2>&1 && break; sleep 0.1; done
"$T" sim create --params '{"preset":"climate","id":"desk-climate","name":"Desk climate","start":true}' --json >/dev/null
"$T" context create --params '{"id":"bench","name":"Bench","footprint":{"type":"Polygon","coordinates":[[[-1.6182,54.9781],[-1.6172,54.9781],[-1.6172,54.9787],[-1.6182,54.9787],[-1.6182,54.9781]]]}}' --json >/dev/null
# The owner's sketch, made from the command line, then built for the C6 elsewhere: board null, last_build set.
"$T" sketch create --id blink --template blink-report --json >/dev/null
node -e '
const fs = require("fs"); const f = process.argv[1] + "/sketch.json";
const m = JSON.parse(fs.readFileSync(f, "utf8"));
m.board = null; m.last_build = { ok: true, at: Date.now() - 600000, board: "esp32:esp32:esp32c6", build: "e7a8bc2b3381", size_bytes: 468646 };
fs.writeFileSync(f, JSON.stringify(m, null, 2));' "$TWINLET_HOME/data/sketches/blink"
url=$(python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print("http://127.0.0.1:%s/?s=%s" % (s["port"], s["token"]))' "$(e2e_studio_session)")
status=0
TWINLET_BIN="$T" node "$here/real-e2e.mjs" --url "$url" --out "$OUT" --tag "$TAG" --chromium "$CHROMIUM" --bench-pid "$(cat "$SANDBOX/bench.pid")" || status=$?
[[ -s $SANDBOX/opened-windows.log ]] && { echo "FAIL  something tried to open a window:"; cat "$SANDBOX/opened-windows.log"; status=1; }
exit $status
