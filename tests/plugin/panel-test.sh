#!/bin/bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Creates the real Panel.qml and BarWidget.qml in a headless Quickshell
# (offscreen; the panel stays closed, so no window is mapped and nothing takes
# focus), bound to the real Service.qml talking to `twinlet mock-control`, all
# inside a sandbox HOME / XDG / TWINLET_HOME. It walks Devices, a device,
# Serial, Activity and three setup screens, then checks:
#   - no QML warning or error from any plugin file (binding errors, type errors);
#   - every drawn text is plain text, and hostile strings are shown literally;
#   - the panel never opened itself.
#
# Run: tests/plugin/panel-test.sh

set -u -o pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
shell_dir="${OMARCHY_PATH:-/usr/share/omarchy}/shell"
runtime_bin=""
for c in ${TWINLET_BIN:-} "$repo/target/release/twinlet" "$repo/target/x86_64-unknown-linux-musl/release/twinlet"; do
  [[ -x $c ]] && { runtime_bin="$c"; break; }
done
[[ -n $runtime_bin ]] || { echo "skip: no built runtime (cargo build --release -p twinlet)"; exit 0; }
command -v qs >/dev/null || { echo "skip: quickshell (qs) not installed"; exit 0; }
[[ -d $shell_dir/Ui ]] || { echo "skip: Omarchy shell not found at $shell_dir"; exit 0; }

T="$(mktemp -d "${TMPDIR:-/tmp}/twinlet-panel-test.XXXXXX")"
mock_pid=""
cleanup() {
  [[ -n $mock_pid ]] && kill "$mock_pid" 2>/dev/null
  rm -rf -- "$T"
}
trap cleanup EXIT

pass=0
failures=0
ok() { pass=$((pass + 1)); echo "ok   $*"; }
bad() { failures=$((failures + 1)); echo "FAIL $*"; }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }

plugin="$T/plugin"
mkdir -p "$plugin"
cp -r "$repo/Service.qml" "$repo/BarWidget.qml" "$repo/Panel.qml" "$repo/panel" "$repo/lib" "$repo/i18n" \
  "$repo/bin" "$repo/manifest.json" "$repo/runtime.lock.json" "$plugin/"

# The config folder Quickshell runs: `qs.Commons` and `qs.Ui` resolve inside it,
# so it links to the installed shell's files (in the temp folder only). The one
# exception is KeyboardPanel: it is a layer-shell window, which the offscreen
# platform cannot create, so a plain Item with the same API stands in for it.
config="$T/config"
mkdir -p "$config/Ui"
cp "$repo/tests/plugin/harness/panel-shell.qml" "$config/shell.qml"
ln -s "$shell_dir/Commons" "$config/Commons"
for f in "$shell_dir"/Ui/*; do
  [[ $(basename "$f") == KeyboardPanel.qml ]] || ln -s "$f" "$config/Ui/$(basename "$f")"
done
cat >"$config/Ui/KeyboardPanel.qml" <<'QML'
import QtQuick
Item {
  property Item anchorItem: null
  property var owner: null
  property QtObject bar: null
  property bool open: false
  property Item focusTarget: null
  property int contentWidth: 520
  property int contentHeight: 400
  default property alias contentItem: holder.children
  width: contentWidth
  height: contentHeight
  function fittedContentWidth(w, cap) { return w }
  function fittedContentHeight(h, cap) { return Math.max(1, Math.min(h, 4000)) }
  Item { id: holder; anchors.fill: parent }
}
QML

S="$T/sandbox"
mkdir -p "$S/home" "$S/run" "$S/tw/data/runtime/0.1.0"
chmod 700 "$S/run"
export HOME="$S/home" XDG_DATA_HOME="$S/home/.local/share" XDG_CACHE_HOME="$S/home/.cache"
export XDG_STATE_HOME="$S/home/.local/state" XDG_CONFIG_HOME="$S/home/.config" XDG_RUNTIME_DIR="$S/run"
export TWINLET_HOME="$S/tw" TWINLET_NO_NETWORK=1 OMARCHY_PATH="${OMARCHY_PATH:-/usr/share/omarchy}"
cp "$runtime_bin" "$TWINLET_HOME/data/runtime/0.1.0/twinlet"
echo 0.1.0 >"$TWINLET_HOME/data/runtime/current"

"$runtime_bin" mock-control >"$S/mock.out" 2>"$S/mock.err" &
mock_pid=$!
for _ in $(seq 50); do [[ -S $TWINLET_HOME/run/control.sock ]] && break; sleep 0.1; done

TWINLET_TEST_PLUGIN="$plugin" QT_QPA_PLATFORM=offscreen WAYLAND_DISPLAY= timeout 60 qs -p "$config/shell.qml" >"$S/qs.out" 2>&1
rc=$?
out="$S/qs.out"
section() { grep -o "TWINLET-TEST $1 .*" "$out" | head -n1 | sed "s/^TWINLET-TEST $1 //"; }

check "panel harness ran to the end (exit $rc)" test "$rc" = 0
if ! grep -q "TWINLET-TEST done" "$out"; then echo "---- output ----"; tail -40 "$out"; fi

# QML warnings that point into the plugin's own files.
warnings="$(grep -E "$plugin/" "$out" | grep -vE 'TWINLET-TEST' || true)"
if [[ -n $warnings ]]; then echo "---- plugin warnings ----"; echo "$warnings" | head -40; fi
check "no QML warning or error from any plugin file" test -z "$warnings"

for s in devices detail serial activity setup-fresh setup-progress setup-checksum; do
  check "$s: every drawn text is plain text" test "$(section "$s" | jq '[.texts[] | select(.plain | not)] | length')" = 0
  section "$s" | jq -r '.texts[] | select(.plain | not) | "  not plain: \(.text)"' | head -5
done

has() { section "$1" | jq -e --arg t "$2" '[.texts[].text] | any(index($t) != null)' >/dev/null; }
hostile='<img src="https://example.invalid/t"><b>Desk</b>'
check "devices: tabs shown, panel still closed" test "$(section devices | jq -r '"\(.showTabs) \(.opened)"')" = "true false"
check "devices: the hostile device name is drawn literally" has devices "$hostile"
check "devices: values drawn ('temp 21.4 C')" has devices "temp 21.4 C"
check "devices: the attribution footer is drawn" has devices "Powered by Twinise"
check "detail: the device's primary action is drawn as the studio says it (Identify)" has detail "Identify"
check "serial: the port list shows the example's ports as one-line cards" has serial "ttyUSB0"
check "serial: an unfolded card shows the adapter" has serial "Adapter: CH340/CH341"
check "serial: an unfolded card asks which board, likely board first" has serial "Use ESP32S3 Dev Module"
check "serial: each port has its main action (Allow access for the denied one)" has serial "Allow access"
check "serial: the board's line is drawn literally" has serial "<i>boot</i> temp=21"
check "serial: the USB-access card appears in the denied port's card" has serial "Twinlet may not use USB ports yet."
check "serial: the status line shows the state and speed" bash -c "$(declare -f section); out='$out'; section serial | jq -e '[.texts[].text] | any(test(\"115200 baud\"))' >/dev/null"
check "detail: an unfolded device shows its connection" has detail "Connection: Network"
check "devices: the folded row shows the connection badge" has devices "NET"
check "activity: the approval card shows the agent's request" has activity "Your agent wants to send a command"
check "activity: the summary with hostile text is literal" has activity "Send command \"identify\" to $hostile"
check "activity: Approve and Deny are drawn" bash -c "$(declare -f section has); out='$out'; has activity Approve && has activity Deny"
check "activity: the event message is literal" has activity "<u>Studio</u> is too warm"
check "setup-fresh: the first-run screen with the size" has setup-fresh "One download of 9 MB"
check "setup-progress: the step in words" has setup-progress "Downloading…"
check "setup-checksum: the mismatch screen" has setup-checksum "The download did not match what this plugin expects, so it was thrown away."
check "bar widget without its service shows the problem mark" test "$(section bar | jq -r .label)" = "⌁ ×"
check "the panel never opened itself" test "$(section done | jq -r .panelOpened)" = false

# ---- Negative control: the warning check must catch a real binding error ----
broken="$T/plugin-broken"
cp -r "$plugin" "$broken"
sed -i 's|^  spacing: Style.space(8)$|  spacing: Style.space(8)\n  property string broken: root.host.service.noSuchThing.x|' "$broken/panel/Notice.qml"
TWINLET_TEST_PLUGIN="$broken" QT_QPA_PLATFORM=offscreen WAYLAND_DISPLAY= timeout 60 qs -p "$config/shell.qml" >"$S/qs-broken.out" 2>&1
check "negative control: a deliberate binding error in a plugin file is reported" grep -q "$broken/panel/Notice.qml" "$S/qs-broken.out"

echo
echo "panel-test: $pass passed, $failures failed"
((failures == 0))
