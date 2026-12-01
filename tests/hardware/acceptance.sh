#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# ┌──────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
# │ MANUAL HARDWARE ACCEPTANCE — FOR THE OWNER ONLY. NEVER RUN BY AN AGENT, A TEST SUITE OR CI.                  │
# │ It talks to a REAL board on a REAL serial port. Step 6 REPLACES THE FIRMWARE on that board (owner decision   │
# │ 15: allowed only when the owner says so at that moment; the current firmware is NOT backed up).              │
# └──────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
#
#   tests/hardware/acceptance.sh --i-am-the-owner [--port /dev/ttyACM0] [--board esp32:esp32:esp32s3]
#
# It refuses to start without --i-am-the-owner and asks "yes" before EVERY step; any other answer skips the step.
# It uses the installed `twinlet` (or $TWINLET_BIN) and the owner's normal Twinlet data (not a sandbox), because the
# point is to see the real thing work. Every action it can perform is listed below, in order (least invasive first,
# as in docs/design/07-work-packages.md § Manual gate step 2):
#
#   1. READ ONLY   twinlet serial ports --json            lists ports from sysfs; does NOT open any port.
#                  Expect: the port, chip "Espressif built-in USB", access ok, native_usb true, no prompt.
#   2. OPEN        twinlet serial open <port>             opens the port WITHOUT reset (DTR/RTS untouched; note: the
#                                                         kernel still raises DTR/RTS on open, which resets some
#                                                         boards such as an Uno, not Espressif built-in USB).
#                  twinlet serial read <port> --wait-s 5  shows whatever the board prints.
#   3. IDENTIFY    twinlet board identify <port>          passive: ROM banner already in the monitor + catalogue.
#   4. RESET       board identify --probe reset           RESTARTS the board (the running program restarts; the port
#                                                         vanishes and returns). Needs approval in the panel/studio.
#   5. ADOPT       twinlet serial adopt <port> ...        only if the board prints name=value lines; nothing is
#                                                         written to the board.
#   6. FLASH       sketch create + compile + flash        REPLACES THE FIRMWARE with blink-report for --board.
#                                                         Needs approval in the panel/studio. The port is released
#                                                         for the upload and reopened; the device should come back
#                                                         online over the cable with the new build.
#   7. COMMAND     twinlet command send <id> led on=true  real-device command; needs approval.
#   8. CLOSE       twinlet serial close <port>
#
# Nothing else is done: no pkexec/udev change (the USB-access prompt is a separate manual check), no Wi-Fi, no OTA.
set -uo pipefail

if [[ ${1:-} != --i-am-the-owner ]]; then
  sed -n '4,40p' "$0" | sed 's/^# \{0,1\}//'
  echo
  echo "Refusing to run: this script touches real hardware. Pass --i-am-the-owner if you are the owner and you are"
  echo "at the machine with the board attached."
  exit 2
fi
shift
port=/dev/ttyACM0 board='' id=bench-board
while [[ $# -gt 0 ]]; do
  case $1 in
    --port) port=$2; shift 2 ;;
    --board) board=$2; shift 2 ;;
    --id) id=$2; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
tw=${TWINLET_BIN:-$(command -v twinlet || true)}
[[ -x $tw ]] || { echo "twinlet is not installed (set TWINLET_BIN)" >&2; exit 2; }
log=${ACCEPTANCE_LOG:-$PWD/hardware-acceptance-$(date +%Y%m%d-%H%M%S).log}
echo "Board port: $port   Board: ${board:-(ask at step 6)}   twinlet: $tw   log: $log"

ask() { # ask "what will happen" -> 0 only on an explicit "yes"
  echo
  echo "== NEXT: $1"
  read -r -p "Type yes to do it, anything else to skip: " a </dev/tty
  [[ $a == yes ]]
}
run() { echo "\$ $*" | tee -a "$log"; "$@" 2>&1 | tee -a "$log"; echo "(exit ${PIPESTATUS[0]})" | tee -a "$log"; }

ask "1. READ ONLY: list serial ports from sysfs (no port is opened)" && run "$tw" serial ports --json
ask "2. OPEN $port quietly in the monitor (no reset requested) and read 5 s of output" && {
  run "$tw" serial open --port "$port" --json
  run "$tw" serial read --port "$port" --wait-s 5 --json
}
ask "3. IDENTIFY passively (reads what the board already printed; nothing is sent)" && run "$tw" board identify --port "$port" --json
ask "4. RESET the board on $port to read its ROM banner (the running program restarts; approval required)" &&
  run "$tw" board identify --port "$port" --probe reset
ask "5. ADOPT $port as device '$id' through the bridge (only if it prints name=value lines; writes nothing to the board)" &&
  run "$tw" serial adopt --port "$port" --id "$id" --params "{\"port\":\"$port\",\"id\":\"$id\",\"bridge\":{\"format\":\"auto\"}}" --json
if [[ -z $board ]]; then
  read -r -p "Which board is on $port (FQBN, e.g. esp32:esp32:esp32s3 or esp32:esp32:esp32c6)? " board </dev/tty
fi
ask "6. FLASH: compile blink-report for $board and REPLACE THE FIRMWARE on the board at $port (not backed up; approval required)" && {
  run "$tw" serial set_board --port "$port" --fqbn "$board" --json
  run "$tw" sketch create --id acceptance-blink --template blink-report --board "$board" --json
  run "$tw" sketch compile --sketch-id acceptance-blink --board "$board" --json
  run "$tw" device add --params "{\"id\":\"$id-usb\",\"name\":\"Bench board (USB)\",\"kind\":\"arduino\",\"board\":\"$board\",\"transport\":{\"type\":\"serial\",\"port\":\"$port\"}}" --json
  run "$tw" sketch flash --sketch-id acceptance-blink --device-id "$id-usb"
  run "$tw" serial read --port "$port" --wait-s 10 --json
  run "$tw" telemetry wait --device-id "$id-usb" --metric led --timeout-s 30 --json
}
ask "7. COMMAND: send led on=true to the flashed board (approval required)" &&
  run "$tw" command send --device-id "$id-usb" --name led --params "{\"device_id\":\"$id-usb\",\"name\":\"led\",\"args\":{\"on\":true}}"
ask "8. CLOSE $port in Twinlet" && run "$tw" serial close --port "$port" --json
echo
echo "Done. Log: $log — please also record: the panel showed no permission prompt (step 1), the monitor carried on"
echo "across the reset (step 4), and the device came back online with the new build (step 6)."
