#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Full flow against the REAL daemon in a sandbox: simulators + demo workspace + contexts + rules + map snapshot +
# a real arduino-cli compile (never an upload; no serial port is opened). arduino-cli and the installed esp32 core
# are borrowed read-only from the machine: TWINLET_ARDUINO_CLI (default: arduino-cli on PATH) and
# ARDUINO_DIRECTORIES_DATA (default: the real ~/.arduino15), because the sandbox HOME has no board support.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
real_home=$HOME
cli=${TWINLET_ARDUINO_CLI:-$(command -v arduino-cli || true)}
[[ -x $cli ]] || { echo "full-flow: arduino-cli not found (set TWINLET_ARDUINO_CLI)" >&2; exit 2; }
e2e_sandbox full-flow
export TWINLET_ARDUINO_CLI=$cli ARDUINO_DIRECTORIES_DATA=${ARDUINO_DIRECTORIES_DATA:-$real_home/.arduino15}
export E2E_OUT=${E2E_OUT:-$e2e_repo/docs/qa/out}
echo "full-flow: binary $TWINLET_BIN_RESOLVED, arduino-cli $cli, board data $ARDUINO_DIRECTORIES_DATA"
e2e_start_daemon
python3 "$e2e_repo/tests/e2e/full_flow.py" "$TWINLET_BIN_RESOLVED"
