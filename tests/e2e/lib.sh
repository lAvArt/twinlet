# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Shared set-up for tests/e2e/*.sh (sourced). Every test runs in a throw-away sandbox: HOME, XDG_* and TWINLET_HOME
# point into one temp folder, so nothing is read from or written to the real home (no Omarchy theme, no browser
# profile, no Twinlet data of the owner), TWINLET_NO_NETWORK=1 unless a test says otherwise, and TWINLET_SERIAL_ROOT
# (an empty fake serial tree). Nothing here opens a serial port, a window or the network.

e2e_repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)

# The twinlet binary under test: $TWINLET_BIN, else a release build, else a debug build.
e2e_find_bin() {
  if [[ -n ${TWINLET_BIN:-} ]]; then echo "$TWINLET_BIN"; return; fi
  local c
  for c in "${CARGO_TARGET_DIR:-$e2e_repo/target}/release/twinlet" "${CARGO_TARGET_DIR:-$e2e_repo/target}/debug/twinlet" \
           "$e2e_repo/target/release/twinlet" "$e2e_repo/target/debug/twinlet"; do
    [[ -x $c ]] && { echo "$c"; return; }
  done
  echo "e2e: build twinlet first (dev/build) or set TWINLET_BIN" >&2
  return 1
}

# e2e_sandbox NAME: creates $SANDBOX and exports the isolated environment. The real PATH is kept; see
# e2e_plain_linux_path for the variant without Omarchy commands.
e2e_sandbox() {
  SANDBOX=$(mktemp -d -t "twinlet-e2e-$1.XXXXXX")
  export SANDBOX
  export HOME=$SANDBOX/home XDG_CONFIG_HOME=$SANDBOX/home/.config XDG_DATA_HOME=$SANDBOX/home/.local/share \
         XDG_CACHE_HOME=$SANDBOX/home/.cache XDG_STATE_HOME=$SANDBOX/home/.local/state \
         XDG_RUNTIME_DIR=$SANDBOX/run TWINLET_HOME=$SANDBOX/twinlet
  export TWINLET_NO_NETWORK=${TWINLET_NO_NETWORK:-1}
  # The daemon sees a fake sysfs and /dev tree, empty unless a test adds pretend boards: it never sees, let alone
  # opens, a real serial port (registered boards are opened automatically when present).
  export TWINLET_SERIAL_ROOT=$SANDBOX/serial-root
  mkdir -p "$TWINLET_SERIAL_ROOT/sys/class/tty" "$TWINLET_SERIAL_ROOT/dev/serial/by-id"
  unset DBUS_SESSION_BUS_ADDRESS WAYLAND_DISPLAY DISPLAY HYPRLAND_INSTANCE_SIGNATURE
  mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR" "$TWINLET_HOME"
  chmod 700 "$XDG_RUNTIME_DIR"
  e2e_guard_windows
}

# No test may open a window on the owner's desktop. A guard folder goes first on PATH: each browser name runs the
# real browser only for --headless runs (map snapshots, the studio test) and otherwise just records the launch in
# $SANDBOX/opened-windows.log; xdg-open only records. (DISPLAY/WAYLAND_DISPLAY are unset as well.) pkexec and sudo
# only record in $SANDBOX/privileged.log and answer "refused" (126): polkit finds the owner's desktop session
# without DISPLAY, so a real pkexec would show its password prompt there (serial.request_access with no USB port
# in the empty fake serial tree goes on to the prompt).
# E2E_CHROMIUM_NO_SANDBOX=1 (tests/e2e/privacy.sh only): Chromium's own sandbox cannot start inside the unprivileged
# user namespace that test runs in, so the headless test browser runs without it there.
e2e_guard_windows() {
  local g=$SANDBOX/guard-bin n real
  mkdir -p "$g"
  for n in chromium chromium-browser google-chrome-stable google-chrome brave brave-browser; do
    real=$(command -v "$n" 2>/dev/null || true)
    [[ -n $real ]] || continue
    cat >"$g/$n" <<EOS
#!/bin/sh
for a in "\$@"; do case "\$a" in --headless*) exec "$real" \${E2E_CHROMIUM_NO_SANDBOX:+--no-sandbox} "\$@";; esac; done
printf '%s %s\\n' "$n" "\$*" >>"$SANDBOX/opened-windows.log"
exit 0
EOS
    chmod +x "$g/$n"
  done
  printf '#!/bin/sh\nprintf "xdg-open %%s\\n" "$*" >>"%s/opened-windows.log"\n' "$SANDBOX" >"$g/xdg-open"
  chmod +x "$g/xdg-open"
  for n in pkexec sudo; do
    printf '#!/bin/sh\nprintf "%s %%s\\n" "$*" >>"%s/privileged.log"\nexit 126\n' "$n" "$SANDBOX" >"$g/$n"
    chmod +x "$g/$n"
  done
  export PATH="$g:$PATH"
}

# A PATH with every command of the machine except Omarchy's (CR1: Twinlet must work on plain Linux). Builds a folder
# of links in the sandbox to every executable on the current PATH whose name does not start with "omarchy" and drops
# Omarchy's own bin folder.
e2e_plain_linux_path() {
  local dir=$SANDBOX/plain-bin d f name
  mkdir -p "$dir"
  IFS=: read -r -a dirs <<<"$PATH"
  for d in "${dirs[@]}"; do
    [[ -d $d && $d != *omarchy* ]] || continue
    for f in "$d"/*; do
      name=${f##*/}
      [[ -x $f && ! -d $f && $name != omarchy* && ! -e $dir/$name ]] || continue
      ln -s "$f" "$dir/$name"
    done
  done
  echo "$dir"
}

e2e_cleanup() {
  [[ -n ${TWINLET_BIN_RESOLVED:-} ]] && "$TWINLET_BIN_RESOLVED" daemon --stop >/dev/null 2>&1 || true
  local p
  for p in "${E2E_PIDS[@]:-}"; do [[ -n $p ]] && kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  if [[ -n ${SANDBOX:-} && -z ${E2E_KEEP:-} ]]; then rm -rf "$SANDBOX"; fi
}

# Where the daemon's control socket and studio session file are (TWINLET_HOME layout when set, else XDG).
e2e_control_socket() { if [[ -n ${TWINLET_HOME:-} ]]; then echo "$TWINLET_HOME/run/control.sock"; else echo "$XDG_RUNTIME_DIR/twinlet/control.sock"; fi; }
e2e_studio_session() { if [[ -n ${TWINLET_HOME:-} ]]; then echo "$TWINLET_HOME/run/studio.json"; else echo "$XDG_RUNTIME_DIR/twinlet/studio.json"; fi; }

# Start the real daemon in the sandbox and wait for its control socket.
e2e_start_daemon() {
  "$TWINLET_BIN_RESOLVED" daemon >"$SANDBOX/daemon.out" 2>&1 &
  E2E_PIDS+=($!)
  for _ in $(seq 150); do
    [[ -S $(e2e_control_socket) ]] && return 0
    sleep 0.1
  done
  echo "e2e: the daemon did not open its control socket; daemon.out:" >&2
  cat "$SANDBOX/daemon.out" >&2
  return 1
}
