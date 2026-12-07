#!/bin/bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Tests bin/twinlet-bootstrap and bin/twinlet-run in a throw-away HOME with a
# local file:// "release". No network, nothing outside a temporary folder:
#   - a good checksum installs, prints JSON progress lines and writes the launcher;
#   - a bad checksum deletes the download and exits 1 without unpacking;
#   - nothing is written under the plugin folder;
#   - placeholder hashes mean "no ready-made build"; an update keeps the previous runtime;
#   - another program's ~/.local/bin/twinlet is never overwritten; unsafe archives are refused.
#
# Run: tests/plugin/bootstrap-test.sh

set -u -o pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
T="$(mktemp -d "${TMPDIR:-/tmp}/twinlet-bootstrap-test.XXXXXX")"
trap 'rm -rf -- "$T"' EXIT

pass=0
failures=0
ok() { pass=$((pass + 1)); echo "ok   $*"; }
bad() { failures=$((failures + 1)); echo "FAIL $*"; }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }

arch="$(uname -m)"
case "$arch" in amd64) arch=x86_64 ;; arm64) arch=aarch64 ;; esac

# The plugin folder as `omarchy plugin add` leaves it: a copy of the checkout.
plugin="$T/plugin"
mkdir -p "$plugin/bin"
cp "$repo/bin/twinlet-bootstrap" "$repo/bin/twinlet-run" "$plugin/bin/"
cp "$repo/runtime.lock.json" "$plugin/runtime.lock.json"

# The "release": a real runtime binary when one has been built, otherwise any ELF.
payload=""
for c in "$repo/target/x86_64-unknown-linux-musl/release/twinlet" "$repo/target/release/twinlet"; do
  [[ -x $c ]] && { payload="$c"; break; }
done
real_runtime=true
if [[ -z $payload ]]; then payload="$(command -v true)"; real_runtime=false; fi
mkdir -p "$T/release/twinlet-0.1.0" "$T/evil"
cp "$payload" "$T/release/twinlet-0.1.0/twinlet"
tar -czf "$T/release/twinlet-0.1.0-$arch-linux-musl.tar.gz" -C "$T/release" twinlet-0.1.0
good="$T/release/twinlet-0.1.0-$arch-linux-musl.tar.gz"
good_sha="$(sha256sum "$good" | cut -d' ' -f1)"
good_bytes="$(stat -c %s "$good")"

# An archive with a symlink in it, which must be refused.
cp "$payload" "$T/evil/twinlet"
ln -s /etc/passwd "$T/evil/passwd"
tar -czf "$T/release/evil.tar.gz" -C "$T/evil" twinlet passwd
evil_sha="$(sha256sum "$T/release/evil.tar.gz" | cut -d' ' -f1)"
evil_bytes="$(stat -c %s "$T/release/evil.tar.gz")"

write_lock() {
  # write_lock VERSION URL SHA BYTES
  jq -n --arg v "$1" --arg u "$2" --arg s "$3" --argjson b "$4" --arg a "$arch" \
    '{schema:1, version:$v, artifacts:{($a):{url:$u, sha256:$s, bytes:$b}},
      arduino_cli:{version:"1.6.0", artifacts:{}}}' >"$plugin/runtime.lock.json"
}

# The test itself rewrites runtime.lock.json between scenarios; everything else
# in the plugin folder must stay exactly as it was (names, sizes, times, content).
snapshot() {
  (cd "$plugin" && find . -not -name runtime.lock.json -printf '%p %s %T@\n' | sort &&
    find . -type f -not -name runtime.lock.json -exec sha256sum {} + | sort)
}

# A clean environment for one scenario: its own HOME and XDG folders.
new_home() {
  H="$T/home-$1"
  mkdir -p "$H" "$T/tmp-$1"
  export HOME="$H" XDG_DATA_HOME="$H/.local/share" XDG_CACHE_HOME="$H/.cache" XDG_STATE_HOME="$H/.local/state"
  export XDG_CONFIG_HOME="$H/.config" TMPDIR="$T/tmp-$1" TWINLET_NO_NETWORK=1
  unset TWINLET_HOME
}

all_json() { while IFS= read -r l; do jq -e . >/dev/null 2>&1 <<<"$l" || return 1; done <"$1"; }
has_download_100() { jq -e 'select(.step=="download" and .percent==100)' "$1" >/dev/null 2>&1; }
launcher_skipped() { jq -e 'select(.step=="launcher" and .skipped==true)' "$1" >/dev/null 2>&1; }
has_step() { jq -e --arg s "$2" 'select(.step == $s)' "$1" >/dev/null 2>&1; }
last_field() { tail -n1 "$1" | jq -r ".$2 // empty"; }

before="$(snapshot)"

# ---- 1. Placeholder hashes (the committed lock): no ready-made build ----------
new_home placeholder
cp "$repo/runtime.lock.json" "$plugin/runtime.lock.json"
"$plugin/bin/twinlet-bootstrap" --status >"$T/s0" 2>/dev/null
check "committed lock parses and pins a ready-made x86_64 build (not unsupported)" \
  test "$(jq -r .state "$T/s0")" != unsupported
check "committed lock names version 0.1.1" test "$(jq -r .locked "$T/s0")" = 0.1.1
# The same lock with a placeholder hash for this machine: nothing to download.
jq '.artifacts |= with_entries(.value.sha256 = ("0" * 64))' "$repo/runtime.lock.json" >"$plugin/runtime.lock.json"
"$plugin/bin/twinlet-bootstrap" --status >"$T/s1" 2>/dev/null
check "placeholder hashes: --status says unsupported" test "$(jq -r .state "$T/s1")" = unsupported
"$plugin/bin/twinlet-bootstrap" >"$T/o1" 2>/dev/null
rc=$?
check "install with placeholder hashes exits 1" test "$rc" = 1
check "  ... with error UNSUPPORTED_MACHINE" test "$(last_field "$T/o1" error)" = UNSUPPORTED_MACHINE
check "  ... and installs nothing" test ! -e "$XDG_DATA_HOME/twinlet/runtime/current"

# ---- 2. Good checksum: installs and prints progress ----------------------------
new_home good
write_lock 0.1.0 "file://$good" "$good_sha" "$good_bytes"
"$plugin/bin/twinlet-bootstrap" --status >"$T/s2a" 2>/dev/null
check "--status before install says absent with the size" \
  test "$(jq -r '.state + ":" + (.bytes|tostring)' "$T/s2a")" = "absent:$good_bytes"
"$plugin/bin/twinlet-bootstrap" >"$T/o2" 2>"$T/e2"
rc=$?
check "good checksum: exit 0" test "$rc" = 0
check "every stdout line is one JSON object" all_json "$T/o2"
for s in start download verify unpack install launcher done; do
  check "  progress has step '$s'" has_step "$T/o2" "$s"
done
check "  download reaches percent 100" has_download_100 "$T/o2"
check "  steps come in order (verify before unpack before install)" \
  test "$(jq -r .step "$T/o2" | grep -vx download | tr '\n' ' ')" = "start verify unpack install launcher done "
check "  last line is done ok version 0.1.0" test "$(tail -n1 "$T/o2" | jq -r '"\(.step) \(.ok) \(.version)"')" = "done true 0.1.0"
rt="$XDG_DATA_HOME/twinlet/runtime"
check "runtime/current holds 0.1.0" test "$(cat "$rt/current")" = 0.1.0
check "runtime/0.1.0/twinlet is executable and identical to the release payload" \
  cmp -s "$rt/0.1.0/twinlet" "$payload"
check "no staging or temp download left behind" \
  test -z "$(find "$rt" "$TMPDIR" -mindepth 1 -name '.staging*' -o -mindepth 1 -name 'twinlet-bootstrap.*' | head -1)"
check "launcher ~/.local/bin/twinlet written and executable" test -x "$HOME/.local/bin/twinlet"
check "launcher carries the plugin's marker" grep -qx '# twinlet-launcher: io.github.lavart.twinlet' "$HOME/.local/bin/twinlet"
if [[ $real_runtime == true ]]; then
  check "launcher runs the installed runtime (twinlet --version)" \
    bash -c '"$HOME/.local/bin/twinlet" --version 2>&1 | grep -q "0\.1\.0"'
  check "bin/twinlet-run runs the installed runtime" \
    bash -c "'$plugin/bin/twinlet-run' --version 2>&1 | grep -q '0\.1\.0'"
else
  check "launcher execs the installed binary" "$HOME/.local/bin/twinlet"
fi
"$plugin/bin/twinlet-bootstrap" --status >"$T/s2b" 2>/dev/null
check "--status after install says ready, installed 0.1.0" \
  test "$(jq -r '.state + " " + .installed' "$T/s2b")" = "ready 0.1.0"

# ---- 3. Bad checksum: download deleted, nothing unpacked, exit 1 --------------
new_home badsum
write_lock 0.1.0 "file://$good" "$(printf '%064d' 1)" "$good_bytes"
"$plugin/bin/twinlet-bootstrap" >"$T/o3" 2>/dev/null
rc=$?
check "bad checksum: exit 1" test "$rc" = 1
check "  error is CHECKSUM_MISMATCH" test "$(last_field "$T/o3" error)" = CHECKSUM_MISMATCH
check "  no unpack step was reached" bash -c "! jq -e 'select(.step==\"unpack\")' '$T/o3' >/dev/null"
check "  no runtime version folder and no current" \
  test -z "$(find "$XDG_DATA_HOME/twinlet/runtime" -mindepth 1 -not -name .bootstrap.lock 2>/dev/null | head -1)"
check "  the temporary download was deleted" test -z "$(find "$TMPDIR" -mindepth 1 | head -1)"
check "  no launcher written" test ! -e "$HOME/.local/bin/twinlet"

# ---- 4. Size mismatch is also a mismatch ---------------------------------------
new_home badsize
write_lock 0.1.0 "file://$good" "$good_sha" $((good_bytes + 1))
"$plugin/bin/twinlet-bootstrap" >"$T/o4" 2>/dev/null
rc=$?
check "size mismatch: exit 1 with CHECKSUM_MISMATCH and nothing installed" \
  test "$rc:$(last_field "$T/o4" error):$([[ -e $XDG_DATA_HOME/twinlet/runtime/current ]] && echo yes || echo no)" = "1:CHECKSUM_MISMATCH:no"

# ---- 5. Download failure ---------------------------------------------------------
new_home nofile
write_lock 0.1.0 "file://$T/release/missing.tar.gz" "$good_sha" "$good_bytes"
"$plugin/bin/twinlet-bootstrap" >"$T/o5" 2>/dev/null
rc=$?
check "missing release: exit 1 with DOWNLOAD_FAILED" \
  test "$rc:$(last_field "$T/o5" error)" = "1:DOWNLOAD_FAILED"

# ---- 6. Archive with a link inside is refused ------------------------------------
new_home evil
write_lock 0.1.0 "file://$T/release/evil.tar.gz" "$evil_sha" "$evil_bytes"
"$plugin/bin/twinlet-bootstrap" >"$T/o6" 2>/dev/null
rc=$?
check "archive containing a symlink: exit 1 with UNPACK_FAILED, nothing installed" \
  test "$rc:$(last_field "$T/o6" error):$([[ -e $XDG_DATA_HOME/twinlet/runtime/current ]] && echo yes || echo no)" = "1:UNPACK_FAILED:no"

# ---- 7. Update: newer lock -> update-ready -> install keeps the previous runtime --
new_home update
write_lock 0.1.0 "file://$good" "$good_sha" "$good_bytes"
"$plugin/bin/twinlet-bootstrap" >/dev/null 2>&1
write_lock 0.2.0 "file://$good" "$good_sha" "$good_bytes"
"$plugin/bin/twinlet-bootstrap" --status >"$T/s7" 2>/dev/null
check "a newer lock version makes --status say update-ready" \
  test "$(jq -r '.state + " " + .installed + " " + .locked' "$T/s7")" = "update-ready 0.1.0 0.2.0"
"$plugin/bin/twinlet-bootstrap" >"$T/o7" 2>/dev/null
check "update installs 0.2.0 and points current at it" test "$(cat "$XDG_DATA_HOME/twinlet/runtime/current")" = 0.2.0
check "  the previous runtime 0.1.0 is kept for one version" test -x "$XDG_DATA_HOME/twinlet/runtime/0.1.0/twinlet"
write_lock 0.3.0 "file://$good" "$good_sha" "$good_bytes"
"$plugin/bin/twinlet-bootstrap" >/dev/null 2>&1
check "  after the next update the oldest (0.1.0) is removed, 0.2.0 kept" \
  test "$(ls "$XDG_DATA_HOME/twinlet/runtime" | tr '\n' ' ')" = "0.2.0 0.3.0 current "

# ---- 8. Someone else's ~/.local/bin/twinlet is never overwritten -----------------
new_home foreign
write_lock 0.1.0 "file://$good" "$good_sha" "$good_bytes"
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\necho mine\n' >"$HOME/.local/bin/twinlet"
"$plugin/bin/twinlet-bootstrap" >"$T/o8" 2>/dev/null
check "foreign launcher: install still succeeds" test "$(last_field "$T/o8" step)" = done
check "  the launcher step says skipped" launcher_skipped "$T/o8"
check "  the user's file is untouched" test "$(cat "$HOME/.local/bin/twinlet")" = $'#!/bin/sh\necho mine'

# ---- 9. TWINLET_HOME moves the runtime under it ----------------------------------
new_home twhome
export TWINLET_HOME="$T/twhome"
write_lock 0.1.0 "file://$good" "$good_sha" "$good_bytes"
"$plugin/bin/twinlet-bootstrap" >/dev/null 2>&1
check "with TWINLET_HOME the runtime goes to \$TWINLET_HOME/data/runtime" test -x "$T/twhome/data/runtime/0.1.0/twinlet"
unset TWINLET_HOME

# ---- 10. --from-source without cargo explains itself ------------------------------
new_home nocargo
env PATH=/usr/bin:/bin bash -c "command -v cargo >/dev/null && exit 99; exec '$plugin/bin/twinlet-bootstrap' --from-source" >"$T/o10" 2>/dev/null
rc=$?
if [[ $rc == 99 ]]; then
  echo "skip --from-source without cargo (cargo is in /usr/bin here)"
else
  check "--from-source without cargo: exit 1 with TOOL_MISSING" test "$rc:$(last_field "$T/o10" error)" = "1:TOOL_MISSING"
fi

# ---- Nothing was written inside the plugin folder ----------------------------------
cp "$repo/runtime.lock.json" "$plugin/runtime.lock.json"
after="$(snapshot)"
check "nothing was written, added or removed under the plugin folder" test "$before" = "$after"

# ---- No forbidden commands in the plugin's executables -----------------------------
check "bin/ calls no sudo, service manager, package manager or pipe-to-shell" \
  bash -c "! grep -nE 'sudo |systemctl|pacman|yay|curl[^|]*\|[^|]*sh' '$repo'/bin/*"

echo
echo "bootstrap-test: $pass passed, $failures failed"
((failures == 0))
