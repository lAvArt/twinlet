#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# The studio end to end against the REAL daemon (not mock-control): sandboxed HOME/XDG/TWINLET_HOME, network off,
# the demo workspace and one simulator loaded through the command line, then headless Chromium (SwiftShader, every
# host except 127.0.0.1 unresolvable) on the daemon's own studio URL (tests/e2e/studio-real.mjs).
#
#   tests/e2e/studio.sh [--theme FILE] [--preview FILE]
#     --theme    an Omarchy colors.toml copied into the sandbox so the studio derives its look from a real theme
#     --preview  also write the map screenshot to FILE (used to retake preview.png)
set -euo pipefail
source "$(dirname "$0")/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
theme='' preview=''
while [[ $# -gt 0 ]]; do
  case $1 in
    --theme) theme=$2; shift 2 ;;
    --preview) preview=$(realpath -m "$2"); shift 2 ;;
    *) echo "usage: $0 [--theme FILE] [--preview FILE]" >&2; exit 2 ;;
  esac
done
OUT=${OUT:-$e2e_repo/docs/qa/out/studio}
mkdir -p "$OUT"
OUT=$(realpath "$OUT")
e2e_sandbox studio
if [[ -n $theme ]]; then
  mkdir -p "$HOME/.local/state/omarchy/current/theme"
  cp "$theme" "$HOME/.local/state/omarchy/current/theme/colors.toml"
fi
CHROMIUM=${CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || true)}
[[ -n $CHROMIUM ]] || { echo "studio: no Chromium-based browser" >&2; exit 2; }
e2e_start_daemon
"$TWINLET_BIN_RESOLVED" workspace import --path demo --mode merge --json >/dev/null
"$TWINLET_BIN_RESOLVED" sim create --preset climate --id bench-climate --json >/dev/null
"$TWINLET_BIN_RESOLVED" device place --device-id bench-climate --params '{"device_id":"bench-climate","position":{"lat":54.97328,"lon":-1.61396,"height_m":3}}' --json >/dev/null
sleep 3
url=$(python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print("http://127.0.0.1:%s/?s=%s" % (s["port"], s["token"]))' "$(e2e_studio_session)")
# The real server's guards: no token -> 401, foreign Origin -> 403, the content policy on every answer.
port=${url#http://127.0.0.1:}; port=${port%%/*}
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/")
[[ $code == 401 ]] && echo "PASS  no session token -> 401" || { echo "FAIL  no session token -> $code"; exit 1; }
csp=$(curl -s -D - -o /dev/null "$url" | tr -d '\r' | grep -i '^content-security-policy:' || true)
[[ -n $csp ]] && echo "PASS  $csp" || { echo "FAIL  no Content-Security-Policy header"; exit 1; }
args=(--url "$url" --out "$OUT" --chromium "$CHROMIUM")
[[ -n $preview ]] && args+=(--preview "$preview")
node "$e2e_repo/tests/e2e/studio-real.mjs" "${args[@]}"
