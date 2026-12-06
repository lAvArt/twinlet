#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Conformance against the REAL daemon in an isolated sandbox (network off):
#   1. the device-protocol conformance suite (`twinlet sim conformance`, 12 cases) against the daemon's TLP listener;
#   2. every MCP tool through `twinlet mcp` (tests/e2e/mcp_conformance.py).
set -euo pipefail
source "$(dirname "$0")/lib.sh"
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
E2E_PIDS=()
trap e2e_cleanup EXIT
# A Python with jsonschema, prepared before HOME moves into the sandbox (uv's cache lives in the real home).
py=python3
if ! python3 -c 'import jsonschema' 2>/dev/null && command -v uv >/dev/null; then
  venv=$(mktemp -d -t twinlet-e2e-venv.XXXXXX)
  uv venv --quiet "$venv" >/dev/null 2>&1
  uv pip install --quiet --offline --python "$venv/bin/python" jsonschema 2>/dev/null \
    || uv pip install --quiet --python "$venv/bin/python" jsonschema
  py=$venv/bin/python
  trap 'e2e_cleanup; rm -rf "$venv"' EXIT
fi
e2e_sandbox conformance
e2e_start_daemon
port=$(python3 - "$(e2e_control_socket)" <<'PY'
import json, socket, sys
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); f = s.makefile("rw")
def call(i, m, p):
    f.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": m, "params": p}) + "\n"); f.flush()
    while True:
        r = json.loads(f.readline())
        if r.get("id") == i: return r
call(1, "hello", {"client": "test", "version": "0", "contracts_version": 1})
print(call(2, "system.status", {})["result"]["link"]["port"])
PY
)
status=0
echo "== sim conformance against the daemon's device listener 127.0.0.1:$port"
"$TWINLET_BIN_RESOLVED" sim conformance --host "127.0.0.1:$port" --socket "$(e2e_control_socket)" || status=1
echo "== MCP conformance, every tool"
"$py" "$e2e_repo/tests/e2e/mcp_conformance.py" "$TWINLET_BIN_RESOLVED" || status=1
# studio_open asked for a window: the guard recorded it instead of opening one.
# The window is an app window when the daemon can start a Chromium-family browser; otherwise (a bare CI runner, or a
# browser that is only a stub) it correctly falls back to xdg-open with the same address. Either is recorded, never opened.
if grep -q -- "--app=http://127.0.0.1:.*view=about" "$SANDBOX/opened-windows.log" 2>/dev/null; then
  echo "PASS  studio_open built the app-window command (recorded, not opened): $(grep -o -- '--class=[a-z-]*' "$SANDBOX/opened-windows.log" | head -1)"
elif grep -q "^xdg-open http://127.0.0.1:.*view=about" "$SANDBOX/opened-windows.log" 2>/dev/null; then
  echo "PASS  studio_open fell back to xdg-open (no usable Chromium-family browser here; recorded, not opened)"
else
  echo "FAIL  studio_open launched nothing recognisable: $(cat "$SANDBOX/opened-windows.log" 2>/dev/null)"; status=1
fi
# serial_request_access with no USB port goes on to the password prompt: the guard's pkexec answered instead.
# The command is a fixed string (rule text and destination inside it); it must name no path of the user's.
if grep -q "^pkexec sh -c umask 022 && printf" "$SANDBOX/privileged.log" 2>/dev/null \
   && grep -q "/etc/udev/rules.d/70-twinlet-serial.rules" "$SANDBOX/privileged.log" \
   && ! grep -q "$HOME\|\.local/share\|/tmp/" "$SANDBOX/privileged.log"; then
  echo "PASS  serial_request_access reached the guard's pkexec (recorded, no prompt on the desktop)"
else
  echo "FAIL  serial_request_access: the guard's pkexec was not used: $(cat "$SANDBOX/privileged.log" 2>/dev/null)"; status=1
fi
exit $status
