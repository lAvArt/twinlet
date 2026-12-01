#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Release gate: zero to a device on the map with the simulator, through `twinlet mcp` against the REAL daemon, in an
# isolated HOME/XDG/TWINLET_HOME sandbox with the network disabled (tests/e2e/first_device.py has the steps).
#
#   tests/e2e/first-device.sh                 # normal PATH (Omarchy commands present on this machine)
#   tests/e2e/first-device.sh --plain-linux   # CR1: every Omarchy command removed from PATH
#
# Needs: the twinlet binary (TWINLET_BIN or a build), python3, a Chromium-based browser for map_snapshot.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
e2e_sandbox first-device

mode=omarchy
if [[ ${1:-} == --plain-linux ]]; then
  mode=plain-linux
  PATH=$(e2e_plain_linux_path)
  export PATH
  if compgen -c | grep -q '^omarchy'; then
    echo "first-device: an Omarchy command is still on PATH" >&2
    exit 1
  fi
  export E2E_SNAPSHOT_NAME=first-device-plain-linux.png
fi
echo "first-device ($mode): binary $TWINLET_BIN_RESOLVED, sandbox $SANDBOX"

e2e_start_daemon
status=0
python3 "$e2e_repo/tests/e2e/first_device.py" "$TWINLET_BIN_RESOLVED" || status=$?

# Nothing may have been written outside the sandbox: the daemon's files are all under TWINLET_HOME/HOME.
if [[ $mode == plain-linux ]]; then
  if "$TWINLET_BIN_RESOLVED" doctor 2>&1 | grep -qi "omarchy"; then
    echo "PASS  doctor mentions the plain-Linux situation"
  fi
fi
grep -i "panicked\|error" "$TWINLET_HOME/state/daemon.log" | grep -v "level=INFO" | head -5 || true
exit $status
