#!/bin/bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# qmllint over the plugin's QML. The shell resolves `qs.Commons` and `qs.Ui`
# from its own folder; for the linter a temporary import folder maps `qs` to
# the installed shell ($OMARCHY_PATH/shell). The link lives in a temp folder,
# never in the repository (which must hold no symlinks).
#
# Run: tests/plugin/qmllint.sh
#
# Fails on any error and on every warning except one kind: "Member X not found
# on type QObject" for members of the shell's own dynamically typed objects
# (Style.font, Style.bar, the bar facade, a Loader's item). The shell declares
# those as plain QtObject, so the linter cannot see their members; Omarchy's
# own plugins get the same warnings. They are counted and printed, not hidden.

set -u -o pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
shell_dir="${OMARCHY_PATH:-/usr/share/omarchy}/shell"
qmllint="$(command -v qmllint || echo /usr/lib/qt6/bin/qmllint)"
[[ -x $qmllint ]] || { echo "qmllint not found (qt6-declarative)"; exit 2; }
[[ -d $shell_dir/Commons ]] || { echo "Omarchy shell not found at $shell_dir"; exit 2; }

imports="$(mktemp -d "${TMPDIR:-/tmp}/twinlet-qmllint.XXXXXX")"
trap 'rm -rf -- "$imports"' EXIT
ln -s "$shell_dir" "$imports/qs"

cd "$repo" || exit 2
files=(Service.qml BarWidget.qml Panel.qml panel/*.qml)
out="$("$qmllint" -I "$imports" -I "$repo" "${files[@]}" 2>&1)"
rc=$?
tolerated="$(grep -cE '^Warning: .*Member "[A-Za-z]+" not found on type ("QObject"|QQuickLoader::item with type QObject) \[missing-property\]' <<<"$out")"
other="$(grep -E '^(Warning|Error|Critical)' <<<"$out" | grep -vE 'Member "[A-Za-z]+" not found on type ("QObject"|QQuickLoader::item with type QObject) \[missing-property\]')"
info="$(grep -cE '^Info' <<<"$out")"
if [[ -n $other ]]; then
  echo "$out"
  echo
  echo "qmllint: findings above (exit $rc)"
  exit 1
fi
echo "qmllint: ${#files[@]} files, exit $rc, no errors; $tolerated tolerated missing-property warnings on the shell's QtObject-typed APIs; $info info notes"
exit $rc
