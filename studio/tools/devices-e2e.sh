#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# The device manager (docs/design/11-studio-ia.md § 12) against the REAL daemon in a sandbox (tests/e2e/lib.sh:
# HOME, XDG and TWINLET_HOME in a temp folder, network off, guarded browsers). Loopback connections must
# authenticate here, so the pretend board "garden-esp" (studio/tools/fake-device.mjs, over loopback TCP) waits under
# Pending until the test approves it. The bundled demo gives a full table; "bench-uno" is a USB board on a port that
# does not exist (no serial port is opened or written); "ssh" in this sandbox is a stub that answers like a Pi for
# pi@bench-pi and fails for everything else, so nothing leaves the computer. studio/tools/devices-e2e.mjs drives the
# studio and writes the screenshots.
#
#   studio/tools/devices-e2e.sh [--out DIR] [--tag after9] [--only checks|shots]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
OUT=$repo/docs/qa/out/ui
TAG=after9
ONLY=
while [[ $# -gt 0 ]]; do
  case $1 in
    --out) OUT=$2; shift 2 ;;
    --tag) TAG=$2; shift 2 ;;
    --only) ONLY=$2; shift 2 ;;
    *) echo "usage: $0 [--out DIR] [--tag T] [--only checks|shots]" >&2; exit 2 ;;
  esac
done
source "$repo/tests/e2e/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
mkdir -p "$OUT"
OUT=$(realpath "$OUT")
e2e_sandbox devices-e2e
CHROMIUM=${CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || true)}
[[ -n $CHROMIUM ]] || { echo "devices-e2e: no Chromium-based browser" >&2; exit 2; }
# A stub ssh first on PATH (the guard folder): the daemon and ssh.check find it instead of the real one.
cat >"$SANDBOX/guard-bin/ssh" <<'EOS'
#!/bin/sh
target=
for a in "$@"; do case "$a" in -*|BatchMode=*|ConnectTimeout=*|ServerAliveInterval=*) ;; *) [ -z "$target" ] && target=$a ;; esac; done
case "$target:$*" in
  pi@bench-pi:*python3\ -c*) printf '3.11.2\naarch64\n'; exit 0 ;;
esac
echo "ssh: Could not resolve hostname ${target#*@}: Name or service not known (sandbox stub)" >&2
exit 255
EOS
chmod +x "$SANDBOX/guard-bin/ssh"
mkdir -p "$TWINLET_HOME/config"
printf '[link]\nport = 0\nmdns = false\nallow_loopback_unauthenticated = false\n' >"$TWINLET_HOME/config/config.toml"
export TWINLET_STUDIO_DIR=$repo/studio
e2e_start_daemon
T=$TWINLET_BIN_RESOLVED
"$T" workspace import --params '{"path":"demo","mode":"merge"}' --json >/dev/null
"$T" sim create --params '{"preset":"climate","id":"desk-climate","name":"Desk climate","start":true}' --json >/dev/null
"$T" device add --params '{"id":"bench-uno","name":"Bench Uno","kind":"arduino","board":"arduino:avr:uno","transport":{"type":"serial","port":"/dev/twinlet-e2e-none","baud":9600},"tags":["bench"]}' --json >/dev/null
port=$("$T" system status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).link.port))')
node "$here/fake-device.mjs" --port "$port" --id garden-esp --log "$SANDBOX/garden.log" >"$SANDBOX/garden.out" 2>&1 &
E2E_PIDS+=($!)
for _ in $(seq 50); do "$T" device list --json | grep -q garden-esp && break; sleep 0.1; done
url=$(python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print("http://127.0.0.1:%s/?s=%s" % (s["port"], s["token"]))' "$(e2e_studio_session)")
status=0
TWINLET_BIN="$T" node "$here/devices-e2e.mjs" --url "$url" --out "$OUT" --tag "$TAG" --chromium "$CHROMIUM" ${ONLY:+--only "$ONLY"} || status=$?
[[ -s $SANDBOX/opened-windows.log ]] && { echo "FAIL  something tried to open a window:"; cat "$SANDBOX/opened-windows.log"; status=1; }
exit $status
