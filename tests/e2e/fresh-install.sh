#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Decision 7: "fresh machine, paste link, plugin works", simulated without a VM. Everything happens in an empty
# sandbox HOME/XDG (no TWINLET_HOME: the real XDG layout is used), so the owner's ~/.config/omarchy, ~/.local and
# Twinlet data are never read or written, the live omarchy-shell is not touched, and nothing is enabled.
#
#   tests/e2e/fresh-install.sh [--dist DIR] [--transcript FILE]
#
#   1. A git-archive export of the release commit passes `omarchy plugin validate` (what the marketplace checks).
#   2. `omarchy plugin add <url>` is reproduced step by step: a local bare repository stands in for GitHub, the plugin
#      is cloned into a staging folder under the sandbox's ~/.config/omarchy/plugins, validated, and moved to its id.
#   3. "Set up" in the panel = bin/twinlet-bootstrap: it downloads the runtime named by runtime.lock.json, checks the
#      SHA-256 and size, and installs it under ~/.local/share/twinlet. The lock names the GitHub release URL; the one
#      deviation from the real flow is that the test points that URL at the locally built artifact (file://) with the
#      SAME sha256 and bytes, after checking that the committed lock pins exactly this artifact.
#   4. The service starts the daemon as Service.qml does (bin/twinlet-run daemon); simulated devices and the demo
#      appear; the studio opens headless on the daemon's own URL; an agent (MCP via the ~/.local/bin/twinlet launcher
#      the bootstrap wrote) gets from zero to a device on the map.
#   5. Nothing was written inside the plugin folder, and the owner's real Twinlet/Omarchy paths are untouched.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
E2E_PIDS=()
dist=$e2e_repo/dist transcript=''
while [[ $# -gt 0 ]]; do
  case $1 in
    --dist) dist=$(realpath "$2"); shift 2 ;;
    --transcript) transcript=$(realpath -m "$2"); shift 2 ;;
    *) echo "usage: $0 [--dist DIR] [--transcript FILE]" >&2; exit 2 ;;
  esac
done
real_home=$HOME
version=$(jq -r .version "$e2e_repo/contracts/project.json")
asset=$dist/twinlet-$version-$(uname -m)-linux-musl.tar.gz
[[ -f $asset ]] || { echo "fresh-install: no release artifact at $asset (run dev/release first)" >&2; exit 2; }
command -v omarchy >/dev/null || { echo "fresh-install: the omarchy command is needed for 'omarchy plugin validate'" >&2; exit 2; }
omarchy_bin=$(command -v omarchy)
real_paths=("$real_home/.local/share/twinlet" "$real_home/.config/twinlet" "$real_home/.local/bin/twinlet"
            "$real_home/.config/omarchy/plugins/io.github.lavart.twinlet" "$real_home/.local/state/twinlet")
before_real=$(for p in "${real_paths[@]}"; do stat -c '%n %Y %s' "$p" 2>/dev/null || echo "$p absent"; done)

e2e_sandbox fresh-install
unset TWINLET_HOME
log=$SANDBOX/transcript.txt
trap 'e2e_cleanup_fresh' EXIT
e2e_cleanup_fresh() {
  [[ -x $HOME/.local/bin/twinlet ]] && "$HOME/.local/bin/twinlet" daemon --stop >/dev/null 2>&1 || true
  local p; for p in "${E2E_PIDS[@]:-}"; do [[ -n $p ]] && kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  [[ -z ${E2E_KEEP:-} ]] && rm -rf "$SANDBOX"
}
say() { echo "$*" | tee -a "$log"; }
run() { say "\$ $*"; "$@" 2>&1 | tee -a "$log"; return "${PIPESTATUS[0]}"; }
fails=0
pass() { say "PASS  $*"; }
fail() { say "FAIL  $*"; fails=$((fails + 1)); }

say "# Twinlet fresh-install simulation ($(date -u +%Y-%m-%dT%H:%M:%SZ), commit $(git -C "$e2e_repo" rev-parse --short HEAD))"
say "# Sandbox: HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, XDG_RUNTIME_DIR all empty under \$SANDBOX"

say ""; say "## 1. The marketplace's view: a git-archive export validates"
mkdir -p "$SANDBOX/export"
git -C "$e2e_repo" archive HEAD | tar -x -C "$SANDBOX/export"
if run "$omarchy_bin" plugin validate "$SANDBOX/export"; then pass "omarchy plugin validate on the git-archive export"; else fail "omarchy plugin validate on the export"; fi
links=$(find "$SANDBOX/export" -type l | wc -l)
files=$(find "$SANDBOX/export" -type f | wc -l)
big=$(find "$SANDBOX/export" -type f -size +512k | sed "s#$SANDBOX/export/##" | tr '\n' ' ')
say "export: $files files, $links symlinks, files over 512 KiB: ${big:-none}"
[[ $links == 0 ]] && pass "no symlinks in the export" || fail "symlinks in the export"

say ""; say "## 2. 'omarchy plugin add <url>' reproduced (local bare repository instead of GitHub)"
git clone -q --bare "$e2e_repo" "$SANDBOX/remote/twinlet.git"
plugins=$HOME/.config/omarchy/plugins
mkdir -p "$plugins"
stage=$plugins/.add.tmp.$$
run git clone -q -- "file://$SANDBOX/remote/twinlet.git" "$stage"
if run "$omarchy_bin" plugin validate "$stage"; then pass "omarchy plugin validate on the clone"; else fail "validate on the clone"; fi
id=$(jq -r .id "$stage/manifest.json")
mv "$stage" "$plugins/$id"
plugin=$plugins/$id
[[ $id == io.github.lavart.twinlet ]] && pass "plugin id $id" || fail "plugin id $id"

say ""; say "## 3. Set up = bin/twinlet-bootstrap (download, verify, install)"
asha=$(sha256sum "$asset" | cut -d' ' -f1); abytes=$(stat -c %s "$asset")
lsha=$(jq -r ".artifacts[\"$(uname -m)\"].sha256" "$plugin/runtime.lock.json")
lbytes=$(jq -r ".artifacts[\"$(uname -m)\"].bytes" "$plugin/runtime.lock.json")
lurl=$(jq -r ".artifacts[\"$(uname -m)\"].url" "$plugin/runtime.lock.json")
say "committed lock: $lurl sha256 $lsha bytes $lbytes"
say "local artifact: $(basename "$asset") sha256 $asha bytes $abytes"
[[ $asha == "$lsha" && $abytes == "$lbytes" ]] && pass "the committed runtime.lock.json pins exactly this artifact" \
  || fail "the committed lock does not match the local artifact"
# The stand-in for GitHub: same checksum and size, file:// instead of the GitHub release URL (the one deviation).
jq --arg u "file://$asset" ".artifacts[\"$(uname -m)\"].url = \$u" "$plugin/runtime.lock.json" >"$SANDBOX/lock.tmp"
cp "$SANDBOX/lock.tmp" "$plugin/runtime.lock.json"
say "test only: artifacts.$(uname -m).url -> file://\$DIST/$(basename "$asset") (sha256 and bytes unchanged)"
tree_before=$(cd "$plugin" && find . -path ./.git -prune -o -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
if run bash "$plugin/bin/twinlet-bootstrap"; then pass "bootstrap installed the runtime"; else fail "bootstrap"; fi
[[ -x $HOME/.local/bin/twinlet ]] && pass "launcher ~/.local/bin/twinlet written" || fail "no launcher"
run "$HOME/.local/bin/twinlet" --version || fail "the installed runtime does not run"
ldd_out=$(ldd "$(find "$HOME/.local/share/twinlet/runtime" -name twinlet -type f | head -1)" 2>&1 || true)
say "ldd: $ldd_out"
grep -q "not a dynamic executable" <<<"$ldd_out" && pass "installed runtime is a static executable" || fail "installed runtime is not static"
# A tampered download must be refused (same lock, one byte different).
cp "$asset" "$SANDBOX/tampered.tar.gz"; printf 'x' >>"$SANDBOX/tampered.tar.gz"
jq --arg u "file://$SANDBOX/tampered.tar.gz" ".artifacts[\"$(uname -m)\"].url = \$u" "$SANDBOX/lock.tmp" >"$plugin/runtime.lock.json"
if bash "$plugin/bin/twinlet-bootstrap" >"$SANDBOX/tamper.out" 2>&1; then fail "a tampered artifact was accepted"; else
  pass "a tampered artifact is refused: $(grep -o '"error":"[A-Z_]*"' "$SANDBOX/tamper.out" | head -1)"; fi
cp "$SANDBOX/lock.tmp" "$plugin/runtime.lock.json"

say ""; say "## 4. The service starts the daemon; devices appear; the studio opens (headless); an agent uses it"
bash "$plugin/bin/twinlet-run" daemon >"$SANDBOX/daemon.out" 2>&1 &
E2E_PIDS+=($!)
sock=$XDG_RUNTIME_DIR/twinlet/control.sock
for _ in $(seq 100); do [[ -S $sock ]] && break; sleep 0.1; done
[[ -S $sock ]] && pass "daemon is up (control socket at \$XDG_RUNTIME_DIR/twinlet/control.sock)" || fail "daemon did not start"
tw=$HOME/.local/bin/twinlet
run "$tw" system status --json >/dev/null && pass "system status answers"
run "$tw" sim create --preset climate --id desk-climate --json >/dev/null
run "$tw" workspace import --path demo --mode merge --json
sleep 4
devices=$("$tw" device list --json | jq -r '.devices[] | "\(.id) \(.status)"')
say "$devices"
online=$(grep -c " online" <<<"$devices" || true)
[[ $online -ge 5 ]] && pass "$online devices online (one simulator + the replayed Newcastle sensors)" || fail "only $online devices online"
url=$(jq -r '"http://127.0.0.1:\(.port)/?s=\(.token)"' "$XDG_RUNTIME_DIR/twinlet/studio.json")
CHROMIUM=$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable)
if node "$e2e_repo/tests/e2e/studio-real.mjs" --url "$url" --out "$SANDBOX/studio-out" --chromium "$CHROMIUM" 2>&1 | tee -a "$log" | grep -q "^FAIL"; then
  fail "studio (headless) had failures"; else pass "studio opened headless against the installed runtime"; fi
"$tw" daemon --stop >/dev/null; sleep 1
# The agent path: `claude mcp add twinlet -- twinlet mcp` runs the launcher; the MCP server starts the daemon itself.
if python3 "$e2e_repo/tests/e2e/first_device.py" "$tw" 2>&1 | tee -a "$log" | grep -q "^FAIL"; then
  fail "agent journey through twinlet mcp"; else pass "agent journey through the launcher's twinlet mcp (daemon autostarted)"; fi

say ""; say "## 5. Nothing written inside the plugin folder; the owner's real paths untouched"
"$tw" daemon --stop >/dev/null 2>&1 || true
tree_after=$(cd "$plugin" && find . -path ./.git -prune -o -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
extra=$(cd "$plugin" && git status --porcelain --ignored | grep -v ' runtime.lock.json$' || true)
[[ $tree_before == "$tree_after" && -z $extra ]] && pass "plugin folder unchanged after setup and use (content hash $tree_after)" \
  || fail "the plugin folder changed: $extra"
after_real=$(for p in "${real_paths[@]}"; do stat -c '%n %Y %s' "$p" 2>/dev/null || echo "$p absent"; done)
[[ $before_real == "$after_real" ]] && pass "the owner's real Twinlet and Omarchy plugin paths are untouched" \
  || fail "a real path changed"
say "installed under the sandbox:"; (cd "$HOME" && find .local/share/twinlet/runtime .local/bin -maxdepth 2 | sed 's#^#  ~/#') | tee -a "$log"

say ""; say "fresh-install: $fails failure(s)"
if [[ -n $transcript ]]; then
  # Machine-specific paths are replaced so the transcript can be shared.
  sed -e "s#$SANDBOX#\$SANDBOX#g" -e "s#$dist#\$DIST#g" -e "s#$real_home#~#g" -e "s#$e2e_repo#\$REPO#g" "$log" >"$transcript"
  echo "transcript: $transcript"
fi
exit $((fails > 0))
