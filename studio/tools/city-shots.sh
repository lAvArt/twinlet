#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# The city demo end to end in a sandbox (tests/e2e/lib.sh: HOME, XDG and TWINLET_HOME in a temp folder, no D-Bus, no
# display, guarded browsers, mDNS off, any free device port), then studio/tools/city-shots.mjs drives the studio
# served by that daemon (with the studio files of this checkout) and writes the screenshots.
#
#   studio/tools/city-shots.sh <raw-dir> [--network] [--overpass-cache DIR] [--out DIR]
#
# --overpass-cache: building tiles saved by an earlier run (the sandbox's cache/overpass), copied in so a retry only
# asks the map server for the tiles that are still missing.
#
# <raw-dir>: the answers `twinlet geo city fetch` saved. They are copied into the sandbox's cache, so the daemon builds
# and imports the city through its own code without asking the Observatory again. --network lets the daemon fetch
# the three building tiles from the public Overpass API (one request at a time, with back-off); without it the
# tiles fail with NETWORK_DISABLED and the shots show the plain ground, which the studio explains.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
raw=${1:?usage: city-shots.sh <raw-dir> [--network] [--out DIR]}
raw=$(cd "$raw" && pwd)
shift
network=0
opcache=''
OUT=$repo/docs/qa/out/city
while [[ $# -gt 0 ]]; do
  case $1 in
    --network) network=1; shift ;;
    --overpass-cache) opcache=$(cd "$2" && pwd); shift 2 ;;
    --out) OUT=$2; shift 2 ;;
    *) echo "usage: $0 <raw-dir> [--network] [--out DIR]" >&2; exit 2 ;;
  esac
done
[[ $network == 1 ]] && export TWINLET_NO_NETWORK=0
source "$repo/tests/e2e/lib.sh"
[[ $network == 1 ]] && unset TWINLET_NO_NETWORK
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
mkdir -p "$OUT"
OUT=$(realpath "$OUT")
e2e_sandbox city-shots
[[ $network == 1 ]] && unset TWINLET_NO_NETWORK
CHROMIUM=${CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || true)}
[[ -n $CHROMIUM ]] || { echo "city-shots: no Chromium-based browser" >&2; exit 2; }
mkdir -p "$TWINLET_HOME/config" "$TWINLET_HOME/cache/observatory/2026-11-30"
printf '[link]\nport = 0\nmdns = false\n' >"$TWINLET_HOME/config/config.toml"
cp "$raw"/sensors.json "$raw"/data-*.json "$raw"/retrieved_at.txt "$TWINLET_HOME/cache/observatory/2026-11-30/"
[[ -n $opcache ]] && { mkdir -p "$TWINLET_HOME/cache/overpass"; cp "$opcache"/*.json "$TWINLET_HOME/cache/overpass/"; }
export TWINLET_STUDIO_DIR=$repo/studio
e2e_start_daemon
url=$(python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print("http://127.0.0.1:%s/?s=%s" % (s["port"], s["token"]))' "$(e2e_studio_session)")
status=0
node "$here/city-shots.mjs" --url "$url" --out "$OUT" --chromium "$CHROMIUM" ${CITY_SHOTS_QUICK:+--quick 1} || status=$?
[[ -s $SANDBOX/opened-windows.log ]] && { echo "FAIL  something tried to open a window:"; cat "$SANDBOX/opened-windows.log"; status=1; }
exit $status
