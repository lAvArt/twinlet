#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Host-side tests of the Arduino library core (firmware/arduino/Twinlet/src/twinlet_core.*):
#  1. ESP32 limits, with AddressSanitizer and UBSan: serial handshake with repeated challenge,
#     boot noise before hello, tel, cmd/ack, cfg, ping, heartbeat, pending -> key, proofs.
#  2. The same tests with the AVR limits (192-byte line buffer, 6 metrics, 4 commands, no proofs).
#  3. Static RAM with the AVR limits, measured on a 32-bit target as an upper bound for the Uno.
#  4. Every line the device wrote validates against contracts/protocol/tlp.schema.json.
# Needs g++ (and 32-bit glibc for step 3; skipped with a note when missing). No hardware.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
src="$here/../../Twinlet/src"
contracts="$here/../../../../contracts"
out="$(mktemp -d -t twinlet-host-tests.XXXXXX)"
trap 'rm -rf "$out"' EXIT
CXX="${CXX:-g++}"
flags=(-std=c++11 -Wall -Wextra -Werror -O1 -g -I"$src")
san=(-fsanitize=address,undefined -fno-sanitize-recover=all)
avr=(-DTW_MAX_METRICS=6 -DTW_MAX_COMMANDS=4 -DTW_LINE_MAX=192 -DTW_OUT_MAX=32 -DTW_REPLY_MAX=64 -DTW_DECIMALS=3 -DTW_WITH_AUTH=0)

echo "== 1. ESP32 limits"
"$CXX" "${flags[@]}" "${san[@]}" "$src/twinlet_core.cpp" "$src/twinlet_sha256.cpp" "$here/test_core.cpp" -o "$out/test_esp32"
"$out/test_esp32" "$out/esp32.jsonl"

echo "== 2. AVR limits"
"$CXX" "${flags[@]}" "${san[@]}" "${avr[@]}" "$src/twinlet_core.cpp" "$src/twinlet_sha256.cpp" "$here/test_core.cpp" -o "$out/test_avr"
"$out/test_avr" "$out/avr.jsonl"

echo "== 3. static RAM, AVR limits"
if "$CXX" -m32 "${flags[@]}" "${avr[@]}" "$here/sizes.cpp" "$src/twinlet_core.cpp" -o "$out/sizes" 2>"$out/m32.log"; then
  "$out/sizes"
else
  echo "skipped: no 32-bit toolchain ($(head -1 "$out/m32.log"))"
fi

echo "== 4. device lines against the protocol schema"
if command -v uv >/dev/null 2>&1 && uv run --offline --quiet --with jsonschema python3 -c 'import jsonschema' 2>/dev/null; then
  uv run --offline --quiet --with jsonschema python3 "$here/validate_lines.py" "$contracts" "$out/esp32.jsonl" "$out/avr.jsonl"
else
  python3 "$here/validate_lines.py" "$contracts" "$out/esp32.jsonl" "$out/avr.jsonl"
fi
echo "PASS: host tests"
