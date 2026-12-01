#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# A stand-in for arduino-cli used by the forge tests. It records every call (arguments and the isolation
# environment) in calls.log next to itself and answers like arduino-cli 1.6 does. Behaviour switches are files
# next to it: core-list.json, board-list.json, upload-fail (stderr text to print, exit 1).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
{
  printf 'ARGS'
  for a in "$@"; do printf ' [%s]' "$a"; done
  printf '\nENV ARDUINO_DIRECTORIES_USER=%s ARDUINO_UPDATER_ENABLE_NOTIFICATION=%s\n' \
    "${ARDUINO_DIRECTORIES_USER:-}" "${ARDUINO_UPDATER_ENABLE_NOTIFICATION:-}"
} >> "$here/calls.log"

sub="${1:-}"
case "$sub" in
  version)
    echo '{"Application":"arduino-cli","VersionString":"1.6.0","Commit":"fake","Status":"","Date":"2026-11-10T15:30:50Z"}'
    ;;
  core)
    case "${2:-}" in
      list)
        if [ -f "$here/core-list.json" ]; then cat "$here/core-list.json"; else
          echo '{"platforms":[{"id":"esp32:esp32","installed_version":"3.3.12","latest_version":"3.3.12","releases":{"3.3.12":{"name":"esp32"}}}]}'
        fi ;;
      update-index) echo "Downloading index: package_index.tar.bz2 100%"; ;;
      install)
        echo "Downloading packages..."
        echo "esp8266:xtensa-lx106-elf-gcc 12.0 MiB / 24.0 MiB   50.00%"
        echo "esp8266:xtensa-lx106-elf-gcc 24.0 MiB / 24.0 MiB  100.00%"
        echo "Platform ${3:-} installed"
        ;;
    esac
    ;;
  board)
    if [ -f "$here/board-list.json" ]; then cat "$here/board-list.json"; else echo '{"detected_ports":[]}'; fi
    ;;
  compile)
    src="${*: -1}"
    name="$(basename "$src")"
    if [ ! -f "$src/twinlet_config.h" ]; then
      echo '{"compiler_out":"","compiler_err":"twinlet_config.h missing","builder_result":null,"upload_result":{},"success":false,"error":"Error during build: exit status 1"}'
      exit 1
    fi
    cp "$src/twinlet_config.h" "$here/last-header.h"
    stat -c '%a' "$src/twinlet_config.h" > "$here/last-header.mode"
    # A noisy tool might print the configuration it was given; Twinlet must hide the secrets in it.
    header="$(sed 's/"/\\"/g' "$src/twinlet_config.h" | tr '\n' ' ')"
    if grep -q ERROR_ME "$src/$name.ino"; then
      err="$src/$name.ino:3:23: error: expected ';' before 'undeclared_thing'\\n$src/$name.ino:4:3: error: 'undeclared_thing' was not declared in this scope\\n"
      printf '{"compiler_out":"%s","compiler_err":"%s","builder_result":null,"upload_result":{},"success":false,"error":"Error during build: exit status 1"}\n' "$header" "$err"
      exit 1
    fi
    printf '{"compiler_out":"Sketch uses 269004 bytes (20%%) of program storage space. %s","compiler_err":"","builder_result":{"build_path":"x","executable_sections_size":[{"name":"text","size":269004,"max_size":1310720},{"name":"data","size":22116,"max_size":327680}]},"upload_result":{},"success":true}\n' "$header"
    ;;
  upload)
    port=""
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--port" ]; then port="$a"; fi
      prev="$a"
    done
    echo "uploading with: $*"
    if [ -f "$here/upload-fail" ]; then cat "$here/upload-fail" >&2; exit 1; fi
    if [ -e "$port" ]; then
      # The broker must have let go of the port: with TIOCEXCL still set this open would fail.
      if ! exec 3<>"$port"; then echo "could not open port $port: [Errno 16] Device or resource busy" >&2; exit 1; fi
      exec 3>&-
      echo "port-was-free" >> "$here/calls.log"
    fi
    echo "Writing at 0x00010000... (50 %)"
    echo "Writing at 0x00020000... (100 %)"
    echo "Hard resetting via RTS pin..."
    ;;
  *)
    echo "fake arduino-cli: unsupported subcommand $sub" >&2
    exit 2
    ;;
esac
