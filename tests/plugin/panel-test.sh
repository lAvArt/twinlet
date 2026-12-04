#!/bin/bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Creates the real Panel.qml and BarWidget.qml in a headless Quickshell
# (offscreen; the panel stays closed, so no window is mapped and nothing takes
# focus), bound to the real Service.qml talking to `twinlet mock-control`, all
# inside a sandbox HOME / XDG / TWINLET_HOME. It walks Devices, a device,
# Serial, Activity and three setup screens, then checks (a second run drives the
# board connection states through the bar widget and the Devices tab's Boards line):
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
# A fake, empty serial tree: a sandboxed daemon never sees a real port.
export TWINLET_SERIAL_ROOT="$S/serial-root"
mkdir -p "$S/serial-root/sys/class/tty" "$S/serial-root/dev"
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
check "devices: the Boards line folds the example's three boards into one group with their glyphs (⊘ • ●)" \
  bash -c "$(declare -f section has); out='$out'; has devices Boards && has devices '3 boards' && section devices | jq -e '[.texts[].text] | (index(\"⊘\") < index(\"•\")) and (index(\"•\") < index(\"●\"))' >/dev/null"

# ---- Boards: the bar widget (with its service) and the Devices tab, as the studio's top bar ----
# A second headless run: the real Service.qml (mock-control), a stand-in bar facade that hands the widget its
# service, and the daemon's own notifications for one ESP32-C6 that opened and does not answer, then two more ports.
cat >"$config/boards.qml" <<'QML'
import QtQuick
import Quickshell
import qs.Commons as Commons
ShellRoot {
  id: root
  readonly property string pluginDir: Quickshell.env("TWINLET_TEST_PLUGIN") || ""
  property var service: null
  property var panel: null
  property var widget: null
  property int ticks: 0
  property int step: 0
  function out(tag, obj) { console.log("TWINLET-TEST " + tag + " " + JSON.stringify(obj)) }
  function texts(item, acc) {
    acc = acc || []
    if (!item || item.visible === false) return acc
    if (typeof item.textFormat === "number" && typeof item.text === "string" && item.text !== "") acc.push({ text: item.text, plain: item.textFormat === Text.PlainText })
    var kids = item.children || []
    for (var i = 0; i < kids.length; i++) texts(kids[i], acc)
    if (item.contentItem && item.contentItem !== item) texts(item.contentItem, acc)
    return acc
  }
  Component { id: hostComponent; QtObject { property var service: null } }
  QtObject {
    id: shellStub
    function serviceFor(id) { return id === "io.github.lavart.twinlet" ? root.service : null }
  }
  QtObject {
    id: barStub
    property bool vertical: false
    property int barSize: 32
    property string fontFamily: "sans-serif"
    property color barForeground: Commons.Color.foreground
    property color foreground: Commons.Color.foreground
    property color urgent: Commons.Color.urgent
    property bool foregroundAnimationEnabled: false
    property var shell: shellStub
    function registerClickTarget(t) {}
    function unregisterClickTarget(t) {}
    function showTooltip(t, x) {}
    function hideTooltip(t) {}
  }
  Item { id: anchor; width: 20; height: 20 }
  Component.onCompleted: {
    var sc = Qt.createComponent("file://" + root.pluginDir + "/Service.qml", Component.PreferSynchronous)
    root.service = sc.createObject(null)
    root.service.manifest = { id: "io.github.lavart.twinlet", version: "0.1.0" }
    var pc = Qt.createComponent("file://" + root.pluginDir + "/Panel.qml", Component.PreferSynchronous)
    root.panel = pc.createObject(anchor, { hostWidget: hostComponent.createObject(root, { service: root.service }), anchorItem: anchor })
    var bc = Qt.createComponent("file://" + root.pluginDir + "/BarWidget.qml", Component.PreferSynchronous)
    if (bc.status !== Component.Ready) { out("load-error", { error: bc.errorString() }); Qt.quit(); return }
    root.widget = bc.createObject(anchor, { bar: barStub })
  }
  function send(m, p) { root.service.onLine(JSON.stringify({ jsonrpc: "2.0", method: m, params: p })) }
  function bar() {
    var w = root.widget
    return { label: w.label, showBoard: w.showBoard, state: w.topBoard ? w.topBoard.state : "", tooltip: w.tooltipText, texts: root.texts(w),
      urgent: w.topBoard ? Qt.colorEqual(w.toneColor(w.topBoard.tone), Commons.Color.urgent) : false }
  }
  Timer {
    interval: 100; repeat: true; running: true
    onTriggered: {
      root.ticks++
      var s = root.service
      if (!s || !root.widget) return
      if (root.ticks > 200) { root.out("timeout", { daemon: s.daemon }); Qt.quit(); return }
      if (s.daemon !== "connected") return
      var now = Date.now()
      var usb = { vid: "303a", pid: "1001", serial: "40:4C:CA:57:0D:A8", by_id: "usb-Espressif_x-if00" }
      var acm = { port: "/dev/ttyACM0", access: "ok", state: "monitor", usb: usb, native_usb: true, chip: "Espressif built-in USB", candidates: [] }
      if (root.step === 0 && root.ticks > 10) {
        root.out("before", root.bar())
        send("device.changed", { device: { id: "bench-board", name: "Bench board", kind: "arduino", simulated: false, board: "esp32:esp32:esp32c6", status: "offline",
          transport: { type: "serial", port: "/dev/ttyACM0", usb: usb }, metrics: [], commands: [], created_at: 1 } })
        send("serial.ports_changed", { ports: [acm] })
        send("serial.line", { port: "/dev/ttyACM0", lines: [{ seq: 1, ts: now - 3000, dir: "info", text: "opened automatically at 115200 baud" },
          { seq: 2, ts: now - 2500, dir: "tx", text: "{\"t\":\"challenge\",\"v\":1,\"nonce\":\"00\"}" },
          { seq: 3, ts: now - 1000, dir: "info", text: "no answer from the board after 10 tries; is it running Twinlet firmware?" }] })
        root.step = 1
      } else if (root.step === 1 && root.ticks > 25) {
        root.out("one", { bar: root.bar(), panel: root.texts(root.panel) })
        send("serial.ports_changed", { ports: [acm, { port: "/dev/ttyUSB0", access: "ok", state: "closed", chip: "CH340/CH341" },
          { port: "/dev/ttyUSB1", access: "ok", state: "external", holder: "arduino-ide", chip: "CP210x" }] })
        root.step = 2
      } else if (root.step === 2 && root.ticks > 40) {
        root.out("three", { bar: root.bar(), panel: root.texts(root.panel) })
        root.out("done", { panelOpened: root.panel.opened })
        Qt.quit()
      }
    }
  }
}
QML
TWINLET_TEST_PLUGIN="$plugin" QT_QPA_PLATFORM=offscreen WAYLAND_DISPLAY= timeout 60 qs -p "$config/boards.qml" >"$S/qs-boards.out" 2>&1
brc=$?
out="$S/qs-boards.out"
check "boards: harness ran to the end (exit $brc)" grep -q "TWINLET-TEST done" "$out"
if ! grep -q "TWINLET-TEST done" "$out"; then echo "---- output ----"; tail -40 "$out"; fi
warnings="$(grep -E "$plugin/" "$out" | grep -vE 'TWINLET-TEST' || true)"
if [[ -n $warnings ]]; then echo "---- plugin warnings ----"; echo "$warnings" | head -40; fi
check "boards: no QML warning or error from any plugin file" test -z "$warnings"
check "boards: with the example's ports (one without access) the bar adds ⊘, worst first" test "$(section before | jq -r '"\(.showBoard) \(.state) \([.texts[].text] | index("⊘") != null)"')" = "true denied true"
check "boards: one silent board: the bar keeps '⌁ N' and adds ◆ in the shell's urgent colour" \
  test "$(section one | jq -r '"\(.bar.showBoard) \(.bar.state) \(.bar.urgent) \([.bar.texts[].text] | index("◆") != null) \(.bar.label | test("^⌁"))"')" = "true silent true true true"
check "boards: the tooltip names it ('Bench board: silent (ESP32-C6, ttyACM0)')" bash -c "$(declare -f section); out='$out'; section one | jq -e '.bar.tooltip | contains(\"Bench board: silent (ESP32-C6, ttyACM0)\")' >/dev/null"
check "boards: the Devices tab shows the board, its state and the studio's help for a silent board" bash -c "$(declare -f section); out='$out'; section one | jq -e '[.panel[].text] as \$t | (\$t | index(\"Boards\")) and (\$t | index(\"Bench board\")) and (\$t | index(\"silent\")) and (\$t | index(\"ESP32-C6, ttyACM0\")) and (\$t | any(startswith(\"Connected over USB but the board isn\")))' >/dev/null"
check "boards: three boards fold into '3 boards' with ■ ◆ • (worst first); the silent one keeps its help, by name" bash -c "$(declare -f section); out='$out'; section three | jq -e '[.panel[].text] as \$t | (\$t | index(\"3 boards\")) and ((\$t | index(\"■\")) < (\$t | index(\"◆\"))) and ((\$t | index(\"◆\")) < (\$t | index(\"•\"))) and (\$t | any(startswith(\"Bench board: Connected over USB\")))' >/dev/null"
check "boards: the bar shows the most urgent (busy ■) and counts them in the tooltip" bash -c "$(declare -f section); out='$out'; section three | jq -e '(.bar.state == \"busy\") and (.bar.tooltip | contains(\"3 boards: 1 busy, 1 silent, 1 plugged in\"))' >/dev/null"
check "boards: every drawn text is plain text" test "$(section three | jq '[.panel[], .bar.texts[] | select(.plain | not)] | length')" = 0
check "boards: the panel never opened itself" test "$(section done | jq -r .panelOpened)" = false

# ---- Negative control: the warning check must catch a real binding error ----
broken="$T/plugin-broken"
cp -r "$plugin" "$broken"
sed -i 's|^  spacing: Style.space(8)$|  spacing: Style.space(8)\n  property string broken: root.host.service.noSuchThing.x|' "$broken/panel/Notice.qml"
TWINLET_TEST_PLUGIN="$broken" QT_QPA_PLATFORM=offscreen WAYLAND_DISPLAY= timeout 60 qs -p "$config/shell.qml" >"$S/qs-broken.out" 2>&1
check "negative control: a deliberate binding error in a plugin file is reported" grep -q "$broken/panel/Notice.qml" "$S/qs-broken.out"

echo
echo "panel-test: $pass passed, $failures failed"
((failures == 0))
