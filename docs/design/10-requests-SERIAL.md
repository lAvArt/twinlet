# 10 · Requests from the serial auto-open work (step 3, 2026-12-04)

Opening registered boards when they are plugged in, the handshake's probe schedule, per-port connection states and
the DTR/RTS policy (`crates/twinlet-serial`, `docs/design/02-protocols.md` § Serial transport). `contracts/` was not
touched; each row says what the code does today instead. It answers UI6 D4 (open when plugged in) and UI5 U5-1 to
U5-4 as far as the contract allows.

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| S1 | WP0/WP3 (`$defs/SerialPort`) | `link: {state, last_rx_ts, probes, opened_at}` with `state` one of `connecting`, `online`, `printing`, `silent` while the port is open (closed ports keep `state` as today; `busy` = `external`, `no_access` = `access: denied`). Supersedes U5-1, U5-3, U5-4 | The broker writes an info marker into the port's ring on every change: `link <state>: ...` (`link silent: no answer from the board (3 challenges sent; last byte 12 s ago) ...`, `link online: the board answered as bench-board`, and `link <state>: stopped asking after 5 minutes (16 challenges sent) ...`). `studio/lib/connection.js` and `lib/model.js` read the newest one; `last_rx_ts` is the newest `rx` line. Inside the daemon `SerialService::connections()` has the full record |
| S2 | WP0/WP1 (`$defs/Config.serial`, `$defs/Settings`, `settings.set`) | `serial.auto_open` (bool, default true): open registered boards (and adapters with a remembered board choice) when they are plugged in. In `Settings` and `settings.set` so the studio's Settings tab can switch it | `config.toml` `[serial] auto_open = false`, read at daemon start. The daemon takes the key out before its strict parse of `$defs/Config` (`crates/twinlet-daemon/src/config.rs`), so other unknown keys are still errors |
| S3 | WP0/WP1 (`$defs/Transport` serial, `device.update`) | Per device: `auto_open` (bool) and `lines` (`auto` / `keep` / `assert` / `release`: what is done with DTR and RTS after opening) kept on the device, settable with `device.update` | `config.toml` `[serial.devices.<id>]` with `auto_open` and `lines`, read at daemon start. The studio's device Settings shows "opens by itself" read-only and names the key |
| S4 | WP0/WP3 (`methods.json`) | `serial.close {port, remember?: bool}` (default true): whether the close is a person's choice that keeps the board closed across re-plugs | Every `serial.close` call through the API is remembered per adapter (`<config>/serial-state.json`, `closed`); `serial.open` or `serial.adopt` forgets it. Closes Twinlet makes for itself (flashing, identify) are not remembered |
| S5 | WP0/WP1 (`$defs/Event.type`) | `serial_silent` and `serial_auto_open_failed` events, so agents and the activity list see them without reading the ring | `system_status.attention` names open boards that stay silent and boards that could not be opened automatically (busy or no permission, after six tries) |
| S6 | WP0/WP3 (`$defs/SerialPort`) | `auto_open: {failures, last_error, next_try_ms}` so a client can say "busy: held by arduino-ide, trying again in 8 s" | Busy shows as `state: external` with `holder`, no permission as `access: denied`; the tries are in the daemon log and in `attention` once they stop |

## Line state (DTR/RTS) decision

What it is and why: `crates/twinlet-serial/src/modem.rs` (module documentation and tests). In short: Espressif's own
USB (vendor `303a`, USB-Serial/JTAG and TinyUSB CDC) rests at DTR and RTS both asserted, which the kernel's open
already sets in one request; Twinlet only sets `(1, 1)` itself, in one request, when the lines are anywhere else
(the `B0` case leaves DTR alone up, the boot-loader strap state). Other adapters are left exactly as the kernel
opened them. Per device: `[serial.devices.<id>] lines = "keep" | "assert" | "release"`.

Not verified on hardware: the reasoning rests on Espressif's own reset sequences (esp-pylib `serial_reset.py`, which
esptool calls) and on the kernel's `cdc_acm` behaviour; the ESP32-C6 Technical Reference Manual's table was not read
(the PDF was too large to fetch). Nothing was tried on the owner's board.
