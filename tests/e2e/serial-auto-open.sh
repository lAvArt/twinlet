#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Automatic opening of registered USB boards against the REAL daemon, in the sandbox of tests/e2e/lib.sh, with
# pretend boards on pseudo-terminals behind a fake sysfs and /dev tree (TWINLET_SERIAL_ROOT): no real serial port is
# ever seen or opened. The steps are in tests/e2e/serial_auto_open.py.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
e2e_sandbox serial-auto-open
mkdir -p "$TWINLET_HOME/config"
printf '[link]\nport = 0\nmdns = false\n' >"$TWINLET_HOME/config/config.toml"
python3 "$e2e_repo/tests/e2e/serial_auto_open.py" "$TWINLET_BIN_RESOLVED"
