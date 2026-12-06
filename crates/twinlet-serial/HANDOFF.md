# WP3 · Bench (serial monitor and toolchain): hand-off

Covers both WP3 crates: `crates/twinlet-serial` and `crates/twinlet-forge`.

## Built

**twinlet-serial** (`service(env) -> Arc<SerialService>`, which is both `Service` and `PortLease`)

- `sysfs.rs`: enumeration of `ttyUSB*`/`ttyACM*` from `/sys/class/tty` and `/dev/serial/by-id` only (both layouts:
  cdc_acm and usb-serial). **Never opens a port to list it.** Identity = vid + USB serial (or vid/pid + USB
  position when there is no serial).
- `access.rs`: `access(2)` read+write test, `/proc/*/fd` holder scan (`PORT_BUSY` names the program), the
  contracted `pkexec sh -c '…'` taken verbatim from `project.json` `serial.grant_command` (a fixed string with the rule text inside it: no path, no file from the data folder) and run only through an injected
  `CommandRunner` (`SystemRunner` in production, a recorder in tests).
- `tty.rs`: open `O_NOCTTY|O_NONBLOCK`, `TIOCEXCL`, raw 8N1 at any baud (`termios2`/`BOTHER`), `HUPCL` off, DTR/RTS
  untouched unless a reset is asked (RTS pulse with DTR released, then a DTR pulse; both end released).
  `TIOCNXCL` before close (on ptys and some drivers the exclusive flag outlives the descriptor).
- `broker.rs`: one actor task per open port; 5,000-line ring with cursors and `dropped`; 200 ms idle flush; lines
  over 4,096 bytes split; non-UTF-8 bytes and control characters as `\xNN`; batched `serial.line` (50 ms) and
  `serial.ports_changed`; TLP hand-off to the `LinkHub` (kind `Serial`, trusted) on open when `adopt` (default);
  repeats the hub's challenge (2 s for 10 s, then 30 s) **until the hub repeats by itself** (the WP2 daemon does,
  so the board never gets doubles); plain prints after a `hello` become synthesised `log` lines; re-attach on the
  same schedule when the hub closes a session; *Away* state for a vanished node: history kept, session suspended,
  same identity followed under a new node name for `reenumeration_wait_s` (10 s), then a fresh session; otherwise
  closed with "the board has not come back…". Lease: `bye{update}` to the hub, close, "released for upload",
  `Flashing`; on drop: wait for the identity, reopen with the previous baud and mode, "reopened" /
  "reopened as <node>". `upload_path` is the by-id path when present.
- `bridge.rs`: `json`, `kv` (`temp=21.4 hum=40`, `Temp: 21.4 C, Hum: 40 %`, multi-word keys), `csv` (columns, `_`
  skips), `auto` (first format to parse three lines in a row; for kv/csv the three must carry the same keys, so
  ESP32 boot noise is not taken for telemetry), `ignore` regex. Plays the board's side: `hello` on `challenge`
  (uid `usb-<vid>-<pid>[-<serial>]`, fw `serial-bridge/0`, metrics as seen, cmds from the bridge), `tel`, `log`,
  `pong`, `ack` for `cfg`, and for `cmd` writes the template (`{arg}` filled; booleans as `1`/`0`) and acks
  `{unconfirmed: true}`. Host lines are never written to the board except command templates (WP2 R10).
- `catalog.rs` + `data/boards.json`: the **data-driven board catalogue** (owner decision 4): 473 boards (every board
  of the installed esp32 core 3.3.12, plus AVR, megaAVR, SAMD, Renesas UNO R4, mbed, Nano ESP32, ESP8266, RP2040/
  RP2350), 17 adapter rows (a superset of `project.json` `serial.chips`), 21 chips, 13 ROM banners (longest match
  wins, `ESP-ROM:esp8684` = C2), 10 platforms with index URL and download size. Layers: embedded → a downloaded
  copy in `<data>/catalog/boards.json` (used only if its `.sha256` matches and its `revision` is higher) → the
  user's `<config>/boards.local.json` (same shape, partial; wins). Regenerate with `data/tools/gen-boards.py`
  (writes `boards.json` + `boards.json.sha256`; bump `REVISION`).
- `doctor_checks()`: `system.doctor` items (ports, access with fix, udev rule with the exact revoke command,
  ModemManager/brltty, catalogue revision and warnings).
- `twinlet serial call <method> [json]`, `twinlet serial doctor`. `serial.write` is refused there (needs approval).

**twinlet-forge** (`service(env, ports) -> ForgeService`)

- `cli.rs`: arduino-cli lookup (`TWINLET_ARDUINO_CLI`, `config.toml` `toolchain.arduino_cli`, `PATH`, mise, Twinlet's
  fetched copy); only `version core board lib compile upload`; `ARDUINO_DIRECTORIES_USER=<data>/arduino/user`,
  build cache in `<cache>`, update check off; the user's arduino-cli config is never written.
- `sketch.rs`: sketches in `<data>/sketches/<id>/` + `sketch.json`; atomic writes; `if_sha256`; `twinlet_config.h`,
  `sketch.json`, `config.json` cannot be written by callers. Python main file is `agent.py` (WP6, SSH default).
- `compile.rs`: build copy in `<cache>/build/<id>/src/<id>`, generated `twinlet_config.h` with exactly the nine
  defines (0600, **deleted after the build**), `--json` output parsed (sizes, compiler_err), build hash (12 hex),
  `BOARD_AMBIGUOUS` for no board or a family pseudo board (nothing is built for a guess), `CORE_MISSING` with size.
- `diagnose.rs`: gcc diagnostics with plain explanations (21 patterns); uploader output → `PORT_PERMISSION`,
  `PORT_BUSY`, `PORT_NOT_FOUND` or `FLASH_FAILED` with the one next step.
- `Scrub`: pairing key, the OTA password derived from it and the Wi-Fi password are replaced by `[hidden]` in every
  result, job line and error.
- Flash: serial (compile with provision → `PortLease::release` → `upload --port <by-id>` → lease dropped before
  anything else → waits for a `hello` with the new `fw.build` on the serial ring → `online`), OTA (`--protocol
  network`, password from the key), SSH (copies `agent.py`, `twinlet_device.py`, `config.json` (0600), installs
  and restarts the `systemd --user` unit, `BatchMode=yes`).
- `board.list`/`board.identify`: catalogue candidates + ROM banner from the monitor ring + `arduino-cli board list`
  (family pseudo boards expanded, unrelated matches ranked last; `fqbn` only when one candidate remains);
  `probe: reset` restarts through the broker and listens for the banner (opens quietly and closes again if the
  port was closed).
- `toolchain.status`, `toolchain.install_core` (index URL from the catalogue, progress parsed from arduino-cli),
  `ssh.check`, `template.list` (templates and the Arduino/Python libraries embedded by `build.rs` from
  `templates/` and `firmware/`, falling back to `fixtures/templates/`).
- `fetch.rs`: pinned arduino-cli from `runtime.lock.json` (`TWINLET_RUNTIME_LOCK`, else the installed plugin's
  copy): download → SHA-256 + size check → only then unpack with `tar`; 64-zero hashes count as "not pinned".
  Catalogue update: `boards.json` + `.sha256` (or a digest given with `--sha256`), parsed, revision must be
  higher, written atomically. `twinlet forge catalog update [--url U] [--sha256 H]`, `twinlet forge catalog show`.
- `twinlet forge call` refuses `sketch.flash`, `sketch.remove`, `toolchain.install_core` and `board.identify`
  with `probe: reset` (they need a person's approval, which only the daemon obtains).

## Commands that pass (2026-12-01, `CARGO_TARGET_DIR=~/.cache/twinlet/build-wp3`, `--offline`)

```
cargo test -p twinlet-serial    # 14 unit + 18 integration (fake sysfs, ptys, fake LinkHub), ~10 s
cargo test -p twinlet-forge     # 9 unit + 10 integration + 1 PATH test; 2 ignored real compiles
TWINLET_ARDUINO_CLI=~/.local/share/mise/installs/arduino-cli/1.6.0/arduino-cli \
  cargo test -p twinlet-forge -- --ignored real_compile
    # fixture sketch for esp32:esp32:esp32: ok, 269,296 bytes; WP6 blink-report for esp32:esp32:esp32s3 with the
    # embedded Twinlet library: ok, 457,474 bytes (34 %). Compile only, nothing uploaded.
twinlet serial call serial.ports '{}'   # read-only on the real machine: /dev/ttyACM0, chip "Espressif built-in USB
    # (USB-Serial/JTAG: ESP32-S3/C3/C6/H2)", native_usb true, access ok, candidates esp32s3, c3, c6, h2, c5, p4, c61,
    # fix null. The port was not opened.
cargo clippy -p twinlet-serial -p twinlet-forge --all-targets   # no warnings
```

## For WP2 / WP9 (wiring)

```rust
let serial = twinlet_serial::service(env.clone());           // Arc<SerialService>
let lease: Arc<dyn PortLease> = serial.clone();
let forge = Arc::new(twinlet_forge::service(env.clone(), lease));
serial.start(&ctx).await?;                                   // plug/unplug poller; also remembers ctx.link
```

- The serial service uses the `LinkHub` from the latest `CallCtx`/`start` it saw.
- `serial.adopt` returns a best-effort `Device` (id from the hub's `welcome`, else the requested id, else a slug of
  the uid); the daemon may replace it with its registry view (WP2 R7).
- `sketch.compile` with `device_id` only: forge cannot read the registry, so the daemon must pass `board`.
- `config.toml` `serial.auto_adopt`/`reset_on_open` are not read here: pass `adopt`/`reset` in `serial.open`.
- `system.doctor`: append `serial.doctor_checks()`.

## Contract issues (proposed changes; requests in `docs/design/10-requests-WP3.md`)

1. No control method/MCP tool for the catalogue update the owner asked for (decision 4): only the CLI exists.
2. `sketch.write` `if_sha256` conflict has no error code: `INVALID_PARAMS` with `details.current_sha256` is used.
3. `BOARD_AMBIGUOUS` needs `{port}`; when compiling without a port it reads "(no port chosen)".
4. `04-data-model.md` says `main.py`; WP6 and the SSH default command use `agent.py` (used here).
5. `serial.request_access` `method: group`: the contract allows running only `grant_command`, so the group method
   returns the command for the user to run and changes nothing.
6. The catalogue's 303a:1001 row lists seven candidates (S3, C3, C6, H2, C5, P4, C61), a superset of the contract row.

## Not verified (no hardware action was taken)

- Anything that opens, resets or writes to a real board: the quiet open (the kernel raises DTR/RTS on every open;
  boards that reset on that edge, like an Uno, still reset), the reset pulse on real modem lines, ROM banner
  capture after a real reset, native-USB re-enumeration timing, and every real upload (serial, OTA, SSH).
- The real `pkexec` prompt (tests inject the runner).
- The pinned arduino-cli fetch from real release URLs (no real hashes in `runtime.lock.json` yet) and the catalogue
  update from the real repository URL (not published); both tested only against a local server.
- ESP8266, AVR, RP2040 compiles (cores not installed). USB ids of non-ESP boards come from the cores' published
  `boards.txt` files, not from boards on this machine.
- "0660 + group": tested only with a node owned by the test user (a non-root test cannot create a node owned by
  another user).
