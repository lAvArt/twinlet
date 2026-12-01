# 10 · Requests from WP6 (device side) to other packages

WP6 did not edit these areas; each item says what WP6 built and what it needs from the owner of the area.
Details: `crates/twinlet-sim/HANDOFF.md`.

## To WP3 (forge: templates, sketches, compile, flash)

1. **Template layout.** `templates/<id>/template.json` (validated against `$defs/Template` by
   `cargo test -p twinlet-sim --test templates`), main file `<id>.ino` for Arduino and `agent.py` for Python
   (the default SSH command is `python3 ~/.twinlet/agent.py --stdio`). Copy the whole folder except
   `template.json` when creating a sketch (`dht-climate` has a second file, `dht.h`).
2. **Board globs.** Library templates list `esp32:esp32:*`, `esp8266:esp8266:*`, `arduino:avr:*`,
   `arduino:megaavr:*`, `arduino:renesas_uno:*`, `arduino:samd:*`, `arduino:mbed_rp2040:*`, `rp2040:rp2040:*`;
   `print-values` lists `*:*:*`; Python templates list `linux:*:*` (no FQBN matches, so `template.list
   {board}` filters them out for Arduino boards). Please match with shell-style globs.
3. **Library path.** Compile with `--library <copy of firmware/arduino/Twinlet>`. The runtime has to carry
   `firmware/arduino/Twinlet/` and `templates/` itself (e.g. `include_dir`) and write them to the cache, since
   the plugin folder is read-only at run time.
4. **`twinlet_config.h`.** The library finds it with `__has_include("twinlet_config.h")` (arduino-cli 1.6.0
   puts the sketch folder on the include path; verified), so include order does not matter. Please start it
   with `#pragma once`. `TWINLET_WIFI_SSID ""` makes a USB-only build that does not link the Wi-Fi stack
   (blink-report on ESP32-C6: 35 % of flash instead of 83 %). `TWINLET_PORT` must be a plain number.
5. **`config.json` for Python devices** (keys as WP3's section says): `device_id`, `host`, `port`, `key_b64`,
   `fw_name`, `fw_version`, `fw_build`; the library also accepts an optional `uid` and `token` (alias of
   `key_b64`). It rewrites the file (mode 0600) when a key arrives through approval.
6. **FQBN options are not needed for built-in USB.** On ESP32-S3/C3/C5/C6/H2 the library speaks on UART0 and
   the USB-Serial/JTAG port at once, so `esp32:esp32:esp32s3` without `CDCOnBoot=cdc` works over the
   built-in USB (compiled, not run on hardware).
7. `hello.board` is `ARDUINO_FQBN` without menu options (e.g. `esp32:esp32:esp32c6`); `hello.fw.name`
   defaults to the sketch folder name unless `TWINLET_FW_NAME` is set. OTA password = `auth::ota_password`.

## To WP2 (daemon: simulator supervision, TLP host)

1. Spawn `twinlet sim run <sims/ID.json> --host 127.0.0.1:<tcp port> --events --control-stdin
   --exit-on-stdin-eof` (`--key K` only if the simulator should prove itself). Forward `sim.inject` params to
   its stdin as one JSON line; `{"stop":true}` or SIGTERM stops it with `bye{shutdown}`. Event lines on stdout
   are listed in `crates/twinlet-sim/src/cli.rs`.
2. `twinlet_sim::preset(name)` gives the `sim.create {preset}` specs (`climate` equals the contract
   example); `twinlet_sim::spec::parse_value(&json, base_dir)` validates a spec and returns `INVALID_PARAMS`.
3. The simulator reports `uid` `sim-<id>` and `hello.id` = spec id, and uses the interval from `welcome`:
   welcome it with `spec.interval_ms` (default 2000).
4. Acceptance aid: `twinlet sim conformance --host 127.0.0.1:4810 [--socket <control.sock>] [--slow]`.
   With a LAN-style listener: `--key K --uid U --expect-auth` for the authentication table.

## To WP9 / owner (contracts and the board catalogue)

1. **Board catalogue (`boards.json`, decision 4) has no owner in 07-work-packages.md.** The firmware side is
   compile-time data-driven (SoC capability macros: Wi-Fi only where `SOC_WIFI_SUPPORTED` or ESP-Hosted;
   USB-Serial/JTAG detection), so it needs nothing from the catalogue, but the catalogue should record per
   family: `wifi` (false for ESP32-H2 and AVR), `native_usb` (S2/S3/C3/C5/C6/H2/P4), `twinlet_tier`
   (A: ESP32 family, B: ESP8266/AVR, C: others) and `arduino_core` (`esp32:esp32`, `esp8266:esp8266`,
   `arduino:avr`, `rp2040:rp2040`). ESP32-C2 has no board in Arduino ESP32 core 3.3.12.
2. **Contract clarifications** (`$defs/Signal`, `$defs/Template`), proposed wording in HANDOFF "Contract
   issues": `phase` is a fraction of a period; `replay` advances one row per tick; `walk` step is uniform
   ±`step`; Python templates' `boards` convention.
3. **CI**: install `esp8266:esp8266` and `arduino:avr` cores (needs network) and compile the templates for
   `esp8266:esp8266:nodemcuv2` and `arduino:avr:uno`; they were not compiled here.
