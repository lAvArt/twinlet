#!/bin/bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Screenshots of the real Panel.qml (Serial and Devices tabs) in the dark and
# the light Omarchy theme, for docs/qa/out/ui/. Headless Quickshell
# (offscreen), bound to the real Service.qml talking to `twinlet
# mock-control`, inside a sandbox HOME / XDG / TWINLET_HOME whose Omarchy theme
# is tests/fixtures/ui/colors-{dark,light}.toml. Nothing is drawn on the
# desktop, no serial port is opened, the live shell is not touched.
#
#   tests/plugin/panel-shots.sh [--plugin DIR] [--tag before|after] [--out DIR]
# --plugin shoots another copy of the plugin (e.g. a `git worktree` of an older commit).

set -u -o pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
src="$repo" tag=after out="$repo/docs/qa/out/ui"
while (($#)); do
  case $1 in
    --plugin) src="$(cd "$2" && pwd -P)"; shift 2 ;;
    --tag) tag=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    *) echo "panel-shots: unknown argument $1" >&2; exit 2 ;;
  esac
done
shell_dir="${OMARCHY_PATH:-/usr/share/omarchy}/shell"
runtime_bin=""
for c in ${TWINLET_BIN:-} "${CARGO_TARGET_DIR:-/nonexistent}/release/twinlet" "$repo/target/release/twinlet"; do
  [[ -x $c ]] && { runtime_bin="$c"; break; }
done
[[ -n $runtime_bin ]] || { echo "panel-shots: no built runtime (dev/build)"; exit 2; }
command -v qs >/dev/null || { echo "panel-shots: quickshell (qs) not installed"; exit 2; }
[[ -d $shell_dir/Ui ]] || { echo "panel-shots: Omarchy shell not found at $shell_dir"; exit 2; }
mkdir -p "$out"
out="$(cd "$out" && pwd -P)"

T="$(mktemp -d "${TMPDIR:-/tmp}/twinlet-panel-shots.XXXXXX")"
mock_pid=""
cleanup() { [[ -n $mock_pid ]] && kill "$mock_pid" 2>/dev/null; rm -rf -- "$T"; }
trap cleanup EXIT

plugin="$T/plugin"
mkdir -p "$plugin"
cp -r "$src/Service.qml" "$src/BarWidget.qml" "$src/Panel.qml" "$src/panel" "$src/lib" "$src/i18n" \
  "$src/bin" "$src/manifest.json" "$src/runtime.lock.json" "$plugin/"

config="$T/config"
mkdir -p "$config/Ui"
cp "$repo/tests/plugin/harness/panel-shots.qml" "$config/shell.qml"
ln -s "$shell_dir/Commons" "$config/Commons"
for f in "$shell_dir"/Ui/*; do
  [[ $(basename "$f") == KeyboardPanel.qml ]] || ln -s "$f" "$config/Ui/$(basename "$f")"
done
# The layer-shell panel cannot exist offscreen; this stand-in has the same API
# and draws the panel's ground the way the shell's popups do (theme colours).
cat >"$config/Ui/KeyboardPanel.qml" <<'QML'
import QtQuick
import qs.Commons as Commons
Item {
  objectName: "twinlet-shot-panel"
  property Item anchorItem: null
  property var owner: null
  property QtObject bar: null
  property bool open: false
  property Item focusTarget: null
  property int contentWidth: 520
  property int contentHeight: 400
  default property alias contentItem: holder.children
  width: contentWidth + 32
  height: contentHeight + 32
  function fittedContentWidth(w, cap) { return w }
  function fittedContentHeight(h, cap) { return Math.max(1, Math.min(h, 1640)) }
  Rectangle { anchors.fill: parent; color: Commons.Color.background; border.width: 1; border.color: Qt.rgba(Commons.Color.foreground.r, Commons.Color.foreground.g, Commons.Color.foreground.b, 0.18) }
  Item { id: holder; anchors.fill: parent; anchors.margins: 16 }
}
QML

scenes="$(jq -c . "$repo/tests/fixtures/ui/scenes.json")"
status=0
for theme in dark light; do
  S="$T/sandbox-$theme"
  mkdir -p "$S/home/.local/state/omarchy/current/theme" "$S/run" "$S/tw/data/runtime/0.1.0"
  chmod 700 "$S/run"
  cp "$repo/tests/fixtures/ui/colors-$theme.toml" "$S/home/.local/state/omarchy/current/theme/colors.toml"
  cp "$runtime_bin" "$S/tw/data/runtime/0.1.0/twinlet"
  echo 0.1.0 >"$S/tw/data/runtime/current"
  (
    export HOME="$S/home" XDG_DATA_HOME="$S/home/.local/share" XDG_CACHE_HOME="$S/home/.cache"
    export XDG_STATE_HOME="$S/home/.local/state" XDG_CONFIG_HOME="$S/home/.config" XDG_RUNTIME_DIR="$S/run"
    export TWINLET_HOME="$S/tw" TWINLET_NO_NETWORK=1
    "$runtime_bin" mock-control >"$S/mock.out" 2>"$S/mock.err" &
    mpid=$!
    for _ in $(seq 50); do [[ -S $TWINLET_HOME/run/control.sock ]] && break; sleep 0.1; done
    TWINLET_TEST_PLUGIN="$plugin" TWINLET_SHOT_OUT="$out" TWINLET_SHOT_PREFIX="$tag-panel-$theme" TWINLET_SHOT_SCENES="$scenes" \
      QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software WAYLAND_DISPLAY= timeout 90 qs -p "$config/shell.qml" >"$S/qs.out" 2>&1
    rc=$?
    kill "$mpid" 2>/dev/null
    grep -o 'TWINLET-SHOT saved .*' "$S/qs.out" | sed 's/^TWINLET-SHOT saved //'
    grep -q 'TWINLET-SHOT done' "$S/qs.out" || { echo "panel-shots ($theme): did not finish (exit $rc)"; tail -30 "$S/qs.out"; exit 1; }
    warnings="$(grep -E "$plugin/" "$S/qs.out" | grep -v TWINLET-SHOT || true)"
    [[ -z $warnings ]] || { echo "panel-shots ($theme): plugin warnings:"; echo "$warnings" | head -20; exit 1; }
  ) || status=1
done
exit $status
