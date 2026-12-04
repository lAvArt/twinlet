#!/bin/bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Loads the plugin's real Service.qml in a headless Quickshell (offscreen, no
# window, no Wayland surface) inside a sandbox: HOME, XDG folders, XDG_RUNTIME_DIR
# and TWINLET_HOME all point into a temporary folder, TWINLET_NO_NETWORK=1.
# omarchy-shell and the user's own Twinlet data are never touched.
#
#   connect       a runtime is installed and `twinlet mock-control` listens: the
#                 service says hello as "plugin", subscribes, loads devices,
#                 ports, approvals, events, contexts, and the panel's actions work
#   absent        the committed lock (placeholder hashes), nothing installed:
#                 the service downloads and starts nothing and shows "no build"
#   daemon-fails  a runtime whose daemon exits at once: the service stops
#                 retrying after three starts and reports the problem
#   stop          the inline stop command ends a sandboxed `twinlet daemon`
#
# Needs: qs (quickshell), a built runtime at target/release/twinlet.
# Run: tests/plugin/service-test.sh

set -u -o pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
runtime_bin=""
for c in ${TWINLET_BIN:-} "$repo/target/release/twinlet" "$repo/target/x86_64-unknown-linux-musl/release/twinlet"; do
  [[ -x $c ]] && { runtime_bin="$c"; break; }
done
[[ -n $runtime_bin ]] || { echo "skip: no built runtime (cargo build --release -p twinlet)"; exit 0; }
command -v qs >/dev/null || { echo "skip: quickshell (qs) not installed"; exit 0; }

T="$(mktemp -d "${TMPDIR:-/tmp}/twinlet-service-test.XXXXXX")"
mock_pid=""
cleanup() {
  [[ -n $mock_pid ]] && kill "$mock_pid" 2>/dev/null
  [[ -n ${KEEP_T:-} ]] || rm -rf -- "$T"; [[ -n ${KEEP_T:-} ]] && echo "kept $T"
}
trap cleanup EXIT

pass=0
failures=0
ok() { pass=$((pass + 1)); echo "ok   $*"; }
bad() { failures=$((failures + 1)); echo "FAIL $*"; }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }

# The plugin folder as installed: a copy of what the shell loads.
plugin="$T/plugin"
mkdir -p "$plugin"
cp -r "$repo/Service.qml" "$repo/lib" "$repo/bin" "$repo/manifest.json" "$repo/runtime.lock.json" "$plugin/"

sandbox() {
  # sandbox NAME: a fresh HOME, XDG and TWINLET_HOME for one scenario.
  S="$T/$1"
  mkdir -p "$S/home" "$S/run" "$S/tw"
  chmod 700 "$S/run"
  export HOME="$S/home" XDG_DATA_HOME="$S/home/.local/share" XDG_CACHE_HOME="$S/home/.cache"
  export XDG_STATE_HOME="$S/home/.local/state" XDG_CONFIG_HOME="$S/home/.config" XDG_RUNTIME_DIR="$S/run"
  export TWINLET_HOME="$S/tw" TWINLET_NO_NETWORK=1
  # A fake, empty serial tree: a sandboxed daemon never sees a real port.
  export TWINLET_SERIAL_ROOT="$S/serial-root"
  mkdir -p "$S/serial-root/sys/class/tty" "$S/serial-root/dev"
}

install_runtime() {
  # A runtime as bin/twinlet-bootstrap leaves it, version 0.1.0 (the lock's version).
  mkdir -p "$TWINLET_HOME/data/runtime/0.1.0"
  cp "$runtime_bin" "$TWINLET_HOME/data/runtime/0.1.0/twinlet"
  echo 0.1.0 >"$TWINLET_HOME/data/runtime/current"
}

run_harness() {
  # run_harness MODE OUTFILE
  TWINLET_TEST_PLUGIN="$plugin" TWINLET_TEST_MODE="$1" QT_QPA_PLATFORM=offscreen WAYLAND_DISPLAY= \
    timeout 40 qs -p "$repo/tests/plugin/harness/shell.qml" >"$2" 2>&1
  echo $?
}

field() { grep -o "TWINLET-TEST $2 .*" "$1" | head -n1 | sed "s/^TWINLET-TEST $2 //" | jq -r "$3" 2>/dev/null; }

# ---- connect ------------------------------------------------------------------
sandbox connect
install_runtime
"$runtime_bin" mock-control >"$S/mock.out" 2>"$S/mock.err" &
mock_pid=$!
for _ in $(seq 50); do [[ -S $TWINLET_HOME/run/control.sock ]] && break; sleep 0.1; done
check "mock-control listens on the sandbox control socket" test -S "$TWINLET_HOME/run/control.sock"
rc="$(run_harness connect "$S/qs.out")"
check "Service.qml loads and the harness exits 0 (exit $rc)" test "$rc" = 0
if ! grep -q "TWINLET-TEST connected" "$S/qs.out"; then
  echo "---- harness output ----"; grep -v '^\s*$' "$S/qs.out" | tail -40
fi
check "setup phase is ready (installed runtime matches the lock)" test "$(field "$S/qs.out" connected .phase)" = ready
check "hello accepted: daemon connected, daemon_version 0.1.0" \
  test "$(field "$S/qs.out" connected '.daemon + " " + .daemonVersion')" = "connected 0.1.0"
check "system.status loaded" test "$(field "$S/qs.out" connected .statusLoaded)" = true
check "serial ports loaded (serial.ports example: 2 ports)" test "$(field "$S/qs.out" connected .ports)" = 2
check "serial access summary read (example: denied)" test "$(field "$S/qs.out" connected .serialAccess)" = denied
check "subscribed: mock-control's telemetry.sample notification reached latest values" test "$(field "$S/qs.out" connected '.latestDevices > 0')" = true
check "device.changed adds the device, online count follows" test "$(field "$S/qs.out" notified '"\(.devices) \(.online)"')" = "1 1"
check "serial.line lines reach the port's buffer" test "$(field "$S/qs.out" notified .serialLines)" = 2
check "approval.changed: one pending approval, its method recorded" test "$(field "$S/qs.out" notified '"\(.approvals) \(.approvalMethods)"')" = "1 1"
check "event.new and job.progress recorded" test "$(field "$S/qs.out" notified '(.events > 0) and (.jobs >= 1)')" = true
check "bar input: approval waiting takes the mark priority" test "$(field "$S/qs.out" notified .barInput.approvals)" = 1
check "a malformed and an oversized line were ignored (still connected)" test "$(field "$S/qs.out" notified .daemon)" = connected
check "approval.decide from the plugin removed the approval" test "$(field "$S/qs.out" after-actions .approvals)" = 0
check "bar input reflects the connection" test "$(field "$S/qs.out" connected .barInput.daemon)" = connected
check "no error after loading" test "$(field "$S/qs.out" connected .lastError)" = null
check "panel actions (studio.open, serial.open, serial.write, sim.create, approval.decide) left no error" \
  test "$(field "$S/qs.out" after-actions .lastError)" = null
check "IPC status() is JSON with runtime and daemon" \
  test "$(field "$S/qs.out" after-actions '.ipc.runtime + " " + .ipc.daemon')" = "ready connected"
check "no download was attempted (no curl, no temp download)" bash -c "! grep -q 'twinlet-bootstrap.XXXX\|step\":\"download' '$S/qs.out'"
kill "$mock_pid" 2>/dev/null
wait "$mock_pid" 2>/dev/null
mock_pid=""

# ---- absent (committed lock: a ready-made x86_64 build is pinned, nothing installed) ----
sandbox absent
rc="$(run_harness absent "$S/qs.out")"
check "absent: harness exits 0" test "$rc" = 0
check "absent: setup phase is absent (Set up offered; nothing downloads before the click)" \
  test "$(field "$S/qs.out" absent .phase)" = absent
check "absent: daemon never started" test "$(field "$S/qs.out" absent .daemon)" = stopped
check "absent: nothing was installed or downloaded" test ! -e "$TWINLET_HOME/data/runtime/current"
check "absent: the bar is told the phase (absent, drawn as ↓)" test "$(field "$S/qs.out" absent .barInput.phase)" = absent
check "absent: no launcher written" test ! -e "$HOME/.local/bin/twinlet"

# ---- daemon-fails ------------------------------------------------------------------
sandbox daemon-fails
install_runtime
rc="$(run_harness daemon-fails "$S/qs.out")"
state="$(field "$S/qs.out" daemon .daemon)"
if [[ $state == connected ]]; then
  ok "daemon-fails: the runtime's daemon is real now and the service connected to it"
else
  check "daemon-fails: after three quick exits the service reports failed (not a loop)" test "$state" = failed
  check "daemon-fails: bar mark is × (problem)" test "$(field "$S/qs.out" daemon .barInput.daemon)" = failed
fi
sleep 0.5
check "daemon-fails: no twinlet daemon left running from the sandbox" \
  bash -c "! pgrep -f '$TWINLET_HOME/data/runtime/[0-9][^/]*/twinlet daemon' >/dev/null"

# ---- stop: the inline command ends only a sandboxed daemon ---------------------------
sandbox stop
mkdir -p "$TWINLET_HOME/data/runtime/9.9.9" "$S/work"
cp "$(command -v bash)" "$TWINLET_HOME/data/runtime/9.9.9/twinlet"
# A stand-in "runtime": bash copied to <data>/runtime/9.9.9/twinlet, so its
# executable path and first argument look like the daemon's.
printf 'sleep 30; true\n' >"$S/work/daemon"
printf 'sleep 30; true\n' >"$S/work/other"
(cd "$S/work" && exec "$TWINLET_HOME/data/runtime/9.9.9/twinlet" daemon) &
fake=$!
(cd "$S/work" && exec "$TWINLET_HOME/data/runtime/9.9.9/twinlet" other) &
other=$!
sleep 0.3
check "stop: both stand-ins are running before the stop" bash -c "kill -0 $fake && kill -0 $other"
script="$(node -e 'process.stdout.write(require(process.argv[1]).stopDaemonScript())' "$repo/lib/model.js")"
bash -c "$script"
sleep 0.3
check "stop: a process '<data>/runtime/*/twinlet daemon' is ended" bash -c "! kill -0 $fake 2>/dev/null"
check "stop: the same binary with another first argument is left alone" kill -0 "$other"
kill "$other" 2>/dev/null
wait 2>/dev/null

echo
echo "service-test: $pass passed, $failures failed"
((failures == 0))
