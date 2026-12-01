# WP6 hand-off: device side (simulator, firmware libraries, templates)

Owned paths: `crates/twinlet-sim/`, `firmware/`, `templates/`. Requests to other packages:
`docs/design/10-requests-WP6.md`.

## What was built

| Piece | Where | Notes |
| --- | --- | --- |
| Simulator | `crates/twinlet-sim/src/{device,signal,spec}.rs` | `twinlet sim run SPEC\|--preset NAME [--host H:P \| --serial PTY] [--key K]`. All eleven signal kinds, command state with `$args.x`, `delay_ms`, `fail_rate`, faults (`latency_ms`, `drop_every_s`, `reconnect_after_s`, `skip_rate`), `inject` (`set`, `disconnect`, `freeze`, `garbage`), pairing (key from `welcome.key`, proofs both ways), heartbeat, back-off 1-2-4…30 s with jitter. |
| Presets | `crates/twinlet-sim/presets/*.json` | `blink climate door power motion`; `climate` is byte-identical to `contracts/examples/sim-climate.json` (tested). `twinlet_sim::preset(name)`, `twinlet_sim::PRESETS`. |
| Mock host | `src/host.rs`, `src/script.rs` | `twinlet sim host --listen H:P \| --serial PTY [--key K] [--script FILE] [--once \| --max-sessions N]`. Serves like a strict small daemon without a script; with one, ends every session with `bye{msg:"PASS …"\|"FAIL …"}`. Serial mode repeats the challenge (2 s for 10 s, then 30 s) and treats non-`{` lines as monitor text. |
| Conformance | `src/conformance.rs` | `twinlet sim conformance --host H:P [--key K --uid U --expect-auth] [--slow] [--socket CONTROL] [--json] [--case NAME]…`, 12 cases (challenge first, welcome fields and `max_line`, tel/log, unknown types ignored, 2 bad lines tolerated, 3 close with `bye{protocol}`, hello timeout, one session per device, valid/wrong mac, heartbeat, command delivery through the control API). |
| Arduino library | `firmware/arduino/Twinlet/` | `src/twinlet_core.*` (portable engine), `src/twinlet_sha256.cpp`, `src/Twinlet.*` (Arduino layer), `src/twinlet_wifi.cpp` (ESP32/ESP8266 Wi-Fi, mDNS, key storage, OTA), `README.md` (API reference), `examples/Minimal`. |
| Library host tests | `firmware/arduino/tests/host/run.sh` | g++ with ASan/UBSan against a fake Stream, ESP32 limits and AVR limits; 32-bit size check; device lines validated against `tlp.schema.json`. |
| Python library | `firmware/python/twinlet_device.py` | One file, stdlib, Python ≥ 3.9; TCP or `--stdio`; proofs; key stored in `config.json` (0600); mDNS lookup. `--selftest`; `tests/run.py --host H:P`. |
| Templates | `templates/<id>/` | `blink-report`, `print-values`, `dht-climate` (own DHT reader, nothing to install), `button-door`, `analog-light`, `relay-switch`, `pi-cpu-temp`, `pi-gpio-led`, `blank`; each with `template.json`, validated against `$defs/Template` and checked against its sketch by `tests/templates.rs`. Arduino main file `<id>.ino`, Python main file `agent.py`. |

## Commands that pass (run 2026-12-01)

```
export CARGO_TARGET_DIR=$HOME/.cache/twinlet/build-wp6
cargo test --offline -p twinlet-sim                 # 13 unit + 10 session + 4 tcp + 1 template tests
target/release/twinlet sim host --listen 127.0.0.1:4899 --script crates/twinlet-sim/tests/basic.script &
python3 firmware/python/tests/run.py --host 127.0.0.1:4899   # PASS: 2 of 2 sessions passed
python3 firmware/python/twinlet_device.py --selftest        # selftest: 21 checks passed
firmware/arduino/tests/host/run.sh                          # 70 + 62 checks, 496 of 600 bytes, 45 lines valid
arduino-cli compile --fqbn esp32:esp32:esp32 --library firmware/arduino/Twinlet templates/blink-report
```

The compile matrix (every Arduino template for `esp32`, `esp32s3`, `esp32c6`; `blink-report` also for
`esp32s2`, `esp32c3`, `esp32c5`, `esp32h2`, `esp32p4`) is in the final report of this package. Nothing was
uploaded and no serial device was opened.

## Supervision interface for the daemon (WP2)

`twinlet sim run <spec.json> --host 127.0.0.1:<port> --events --control-stdin --exit-on-stdin-eof [--key K]`

* stdout: JSON lines `{"event":"connected"|"welcome"|"paired"|"disconnected"|"retry"|"stopped",…}`
  (`src/cli.rs` lists the fields). The key is never printed.
* stdin: the params of `sim.inject` as received (`sim_id` ignored), or `{"stop":true}`.
* SIGTERM/SIGINT: `bye{shutdown}`, exit 0. Stdin EOF with `--exit-on-stdin-eof`: the same.
* In-process alternative: `SimDevice::new(spec, DeviceOptions)` + `SimDevice::run(connect, ctl_rx, once)`
  with `Control::{Inject, Stop}`; `spec::parse_value(json, base_dir)` validates a spec (schema + rules) and
  returns `INVALID_PARAMS` listing every problem.
* `hello.uid` = `spec.uid` or `sim-<id>`; `hello.id` = `spec.id`; the telemetry interval is the host's
  (`welcome.interval_ms`, `cfg`), as the protocol says, so the daemon should welcome a simulator with
  `spec.interval_ms`.

## Decisions where the contracts are silent ("Contract issues")

1. `Signal.phase` is a **fraction of one period** (0.25 = a quarter period ahead). Proposed: say so in the
   `Signal` description.
2. `replay` advances **one CSV row per telemetry tick** (header row required, `column` by name); `loop:false`
   holds the last value. Relative `file` paths resolve against the spec file's directory.
3. `walk` moves by a uniform random amount in `[-step, +step]` per tick, clamped to `min`/`max`.
4. A metric's `kind` coerces the signal's value (number → boolean when non-zero, etc.); without `kind` the
   kind follows the signal (`const`/`steps` values, else number).
5. The simulator sends its first `tel` immediately after `welcome`, then `log{info,"<name> ready"}` (this is
   what makes host mode vs run mode reproduce `session-basic.jsonl` in order).
6. `Template.boards` has no convention for Python templates: they use `["linux:*:*"]`, which no FQBN matches.
   `print-values` (no library) uses `["*:*:*"]`.
7. `bye{replaced}` makes the simulator stop instead of reconnecting (two simulators with one id would
   otherwise replace each other for ever).

## Deviations from 02-protocols.md

* HMAC-SHA256 uses the library's own compact SHA-256 on **every** board (not mbedTLS/BearSSL), so the code
  checked against the auth vector and RFC 4231 on the host is the code that runs on the device.
* Added `Twinlet.beginWiFi(ssid, pass, host, port)` for sketches built outside Twinlet (Arduino IDE).
* ESP32-S3/C3/C5/C6/H2 on the chip's own USB port: with the core's default "USB CDC On Boot: Disabled", the
  library speaks on both UART0 and the USB-Serial/JTAG port (`HWCDC`), so a plain `esp32:esp32:esp32s3`
  build works over the built-in USB without FQBN options.
* Wi-Fi code is linked only when the generated config names a network (`sizeof(TWINLET_WIFI_SSID) > 1`):
  blink-report on ESP32-C6 is 35 % of flash over USB vs 83 % with Wi-Fi.

## Not verified

* Anything on real hardware: no board was opened, reset or flashed. Serial handshake timing, the dual
  UART/USB output, Wi-Fi join, mDNS lookup, key storage in Preferences/EEPROM and OTA are compiled, not run.
* ESP8266 and AVR builds (cores not installed; installing needs the network). AVR RAM is an upper bound
  measured on a 32-bit host. ESP32-C2 has no board in the Arduino ESP32 core 3.3.12.
* The Python library's mDNS lookup on a real network (only the packet parser is tested) and `pi-gpio-led`
  on a real Raspberry Pi (`pinctrl`); both Python templates pass against the mock host here.
* `conformance` against the real daemon (WP2 lands in parallel); it passes against the mock host.
