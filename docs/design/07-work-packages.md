# 07 · Work packages and orchestration

Nine packages. **WP1 lands first, alone. WP2–WP8 then run in parallel without talking to each other. WP9
integrates.** WP0 (this design and `contracts/`) is done.

```
WP0 contracts ✔ ──▶ WP1 foundation ──┬─▶ WP2 daemon ──────────────────────┐
                                     ├─▶ WP3 bench: serial + toolchain ───┤
                                     ├─▶ WP4 map: geo + map view + demo ──┤
                                     ├─▶ WP5 agent surface: MCP + CLI ────┼─▶ WP9 integration, release, QA
                                     ├─▶ WP6 device side: sim + firmware ─┤
                                     ├─▶ WP7 shell plugin ────────────────┤
                                     └─▶ WP8 studio shell, README, site ──┘
```

## Rules for every implementer

1. **Read first:** `contracts/README.md`, the design files named in your package, `AGENTS.md`.
2. **Touch only your owned paths.** Everything else, including `contracts/`, is read-only to you.
3. **Contracts win.** If one is wrong or incomplete, do not edit it and do not invent a private extension. Build
   the closest conforming behaviour and record it in `HANDOFF.md` (in your first owned directory) under
   "Contract issues" with the change you propose. WP9 resolves these.
4. **Branch `wp/<n>-<name>`** in your own git worktree, based on the WP1 merge commit. Do not push, create a
   remote, open issues or publish anything.
5. **Leave the user's machine alone.** Tests set `TWINLET_HOME` to a temp directory and `TWINLET_NO_NETWORK=1`.
   Never: install or copy anything into `~/.config/omarchy/`, enable the plugin, restart or reload the shell, open
   a panel or a window on the live desktop (panels grab keyboard focus), open a real serial port, run `pkexec` or
   `sudo`, write to `/etc`, start a browser with a visible window, or request the discrete GPU. QML is exercised
   with `qmllint`, unit-tested JavaScript and `omarchy plugin validate` only; serial code against pseudo-terminals
   (`socat` is installed); browsers headless.
6. **Never build or write inside the plugin folder at run time**, and add no symlink to the repository.
7. **No dependency outside the pinned lists** without a note in `HANDOFF.md`.
8. **No network at build or test time**, except the documented fetches: WP1 `cargo fetch`, WP4 the demo area and
   the two vendored libraries (checksum-verified).
9. **The word "Twinise"** appears only where `06-branding-marketing.md` allows (WP7: panel footer string, manifest
   author; WP8: About block, README, site; WP5: version line), always taken from `contracts/project.json`.
10. **Finish with `HANDOFF.md`:** what was built, the exact commands that pass, what is stubbed, contract issues,
    what could not be verified. Comments explain why, in full sentences.

## Shared Rust interface (WP1 writes it in `crates/twinlet-proto`; WP2–WP6 consume it)

Between processes the contract is the control API. Inside the runtime the same JSON is the contract between
crates, plus one small trait for device byte-streams:

```rust
pub struct Env { pub paths: Paths, pub network: bool, pub version: &'static str }      // Paths honours TWINLET_HOME
pub struct CallCtx { pub env: Arc<Env>, pub jobs: JobSink, pub cancel: CancellationToken, pub link: Arc<dyn LinkHub> }
pub struct ApiError { pub code: ErrorCode, pub details: serde_json::Map<String, Value> }  // renders errors.json templates

#[async_trait]
pub trait Service: Send + Sync {
    fn methods(&self) -> &'static [&'static str];                 // control-API methods this crate implements
    async fn call(&self, method: &str, params: Value, ctx: &CallCtx) -> Result<Value, ApiError>;
    async fn start(&self, _ctx: &CallCtx) -> Result<(), ApiError> { Ok(()) }   // background work (e.g. port polling)
    fn notifications(&self) -> broadcast::Receiver<Notification>; // forwarded to control-API subscribers
}

/// Implemented by the daemon. A transport hands it a stream of TLP lines; the daemon runs the protocol session.
pub trait LinkHub: Send + Sync {
    fn attach(&self, meta: TransportMeta) -> LinkEnd;             // LinkEnd { to_host: Sender<String>, from_host: Receiver<String> }
}
pub struct TransportMeta { pub kind: TransportKind /* Tcp | Serial | Ssh | Bridge */, pub trusted: bool,
                           pub transport: Transport /* $defs/Transport */, pub bridge: Option<Bridge> }
```

- `twinlet_serial::service(env)`, `twinlet_forge::service(env, ports: Arc<dyn PortLease>)`, `twinlet_geo::service(env)`
  return `impl Service`. `PortLease { async fn release(&self, port) -> Lease; }` (dropping the `Lease` reopens the
  port) is implemented by the serial crate and is how flashing and the monitor coexist; both crates belong to WP3.
- Every library crate also exposes `pub async fn main(args: Vec<String>) -> ExitCode` for its subcommands; the one
  binary crate `crates/twinlet` (WP1) dispatches `daemon | mcp | sim | forge | geo | serial | <cli>` to them.
- `twinlet-proto` provides: serde types for every `$defs` entry, the TLP message enum and line codec, typed
  params/results per method, `ErrorCode`, `ControlClient` (async JSON-RPC line client that starts the daemon when
  absent), and **`twinlet mock-control`**, which replays `contracts/examples/control-calls.json` and returns
  schema-valid canned results for every other method, over both the Unix socket and a WebSocket. WP5, WP7 and WP8
  develop against it.

## Repository layout and ownership (repository root = plugin folder)

| Path | Owner |
| --- | --- |
| `contracts/`, `docs/design/` | WP0 (frozen; WP9 may amend) |
| `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `crates/twinlet/`, `crates/twinlet-proto/`, `dev/` (build, test, check scripts), `tests/fixtures/`, `.gitignore` | WP1 |
| `crates/twinlet-daemon/` | WP2 |
| `crates/twinlet-serial/`, `crates/twinlet-forge/` | WP3 |
| `crates/twinlet-geo/`, `studio/map/`, `studio/vendor.lock.json`, `demo/` | WP4 |
| `crates/twinlet-cli/`, `AGENTS.md`, `skill/` | WP5 |
| `crates/twinlet-sim/`, `firmware/`, `templates/` | WP6 |
| `manifest.json`, `Service.qml`, `BarWidget.qml`, `Panel.qml`, `panel/`, `lib/`, `i18n/`, `bin/`, `runtime.lock.json`, `tests/plugin/` | WP7 |
| `studio/` except `studio/map/`, `README.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, `preview.png`, `assets/`, `site/` | WP8 |
| `.github/workflows/`, `tests/e2e/`, `docs/qa/`, fixes anywhere | WP9 |

`dev/` holds developer scripts so that `bin/` contains only what the plugin runs. WP1 pins every expected crate in
`[workspace.dependencies]` and creates all crates as compiling stubs, so parallel packages only add
`dep.workspace = true` lines; a truly new crate is listed in `HANDOFF.md` and WP9 regenerates the lock.

Pinned: `tokio` 1.54, `serde`, `serde_json`, `rusqlite` 0.43 (bundled), `rmcp` 3.12, `mdns-sd` 0.22, `serialport`
4.10 (**no `libudev` feature**: the release is a static musl binary; ports are enumerated from sysfs), `osmpbf`
0.3, `jsonschema` 0.64 (dev), `clap`, `thiserror`, `async-trait`, `tokio-util`, `hmac`, `sha2`, `base64`, `rand`,
`toml_edit`, `tracing`, `reqwest` (rustls), `quick-xml`, `geo`, `zbus`, `axum` + `tokio-tungstenite` (loopback
studio server), `include_dir`, `nix`. Web: `maplibre-gl` 6.20.0, `three` 0.187.0 (fetched by checksum, not
committed).

---

## WP1 · Foundation (first; blocks everything)

**Scope.** Workspace, `twinlet-proto`, the dispatching binary, stub crates, `mock-control`, `dev/build`,
`dev/test`, `dev/check-contracts`, fixtures.
**Consumes.** All of `contracts/`. **Produces.** The interface above.

**Acceptance.**
```
dev/build && dev/test                 # cargo build/test --workspace, exit 0
dev/check-contracts                   # uv run --with jsonschema python contracts/validate.py contracts  -> "OK ..."
cargo test -p twinlet-proto           # every example under contracts/ parses into typed structs, re-serialises and validates;
                                      #   invalid.jsonl is rejected; auth-vector.json mac and host_mac are reproduced
target/release/twinlet mock-control --socket $TMP/c.sock --ws 127.0.0.1:0 &   # hello + device.show + serial.ports match the examples
cargo build --release --target x86_64-unknown-linux-musl -p twinlet           # static binary links (ldd: "not a dynamic executable")
```

## WP2 · Daemon (`crates/twinlet-daemon`)

**Read.** `01`, `02`, `04`, `03` § approval.
**Scope.** Control socket and `/rpc` WebSocket (handshake, routing to services, notifications, subscriptions);
loopback HTTP server with session token, `Host`/`Origin` checks, CSP, static studio from `include_dir` (or
`TWINLET_STUDIO_DIR` for development), `/data` files; `LinkHub` and the TLP session (auth table, pending devices,
heartbeats, one session per device, serial auto-adopt rules, bridge sessions); TCP listener and mDNS; SSH
transport; registry; SQLite store with retention and thinning; telemetry query/wait; commands; contexts; rules and
events; approvals (three modes, argument-hash binding, per-port serial write grant, peer-executable check for
`quickshell`, studio-session check, D-Bus notification actions); simulator supervision; workspace export/import;
`system.status/doctor`; `wifi.*`; `theme.show` + watcher and derivation (`05`); `studio.open` (resolve the
Chromium-based browser as `omarchy-launch-webapp` does, own profile dir, `--app`, class `twinlet-studio`);
`map.show/set_home/focus/snapshot` (headless Chromium screenshot); `model.place/unplace/list`; interception of
`sketch.flash` and `model.remove`; config.

**Consumes.** Methods with owner `daemon`/`…+daemon`, `tlp.schema.json`, `defs.schema.json`, `errors.json`,
`project.json` (`studio`, `serial`), the `Service` trait (stubs until WP9).
**Produces.** The live control API, the TLP host, the studio server.

**Acceptance.**
```
cargo test -p twinlet-daemon     # each test starts the daemon with a temp TWINLET_HOME
#  - replays session-basic.jsonl and session-pairing.jsonl byte-for-byte over TCP
#  - the LAN auth table of 02 (127.0.0.2 with allow_loopback_unauthenticated=false stands in for the LAN)
#  - a LinkHub client marked Serial+trusted with an unknown uid is auto-registered; a Bridge client yields a device with `bridge`
#  - command.send: ack ok / ack fail -> COMMAND_REJECTED / silence -> COMMAND_TIMEOUT / offline -> DEVICE_OFFLINE
#  - approvals: desktop mode cannot be decided by a cli/mcp peer; agent-mode handshake; changed args -> APPROVAL_EXPIRED;
#      serial.write grant lasts until the port closes
#  - context membership and context.summary on a fixed sample set; rule threshold with hold_s; stale rule; events
#  - retention thinning (injected clock); every `daemon` method returns schema-valid results
#  - HTTP: no token -> 401; wrong Host or Origin -> 403; CSP header present; /rpc speaks the control API
#  - theme derivation from fixture colors.toml files, including one where `green` is amber; file replace triggers theme.changed
#  - map.snapshot with a fake `chromium` on PATH builds the expected command line
```

## WP3 · Bench: serial monitor and toolchain (`crates/twinlet-serial`, `crates/twinlet-forge`)

**Read.** `01` § Serial, § Toolchain; `02` § Serial transport, § Bridge, § firmware library; `05` § Serial tab and
error copy.
**Scope — serial.** sysfs enumeration and chip table with candidates and `native_usb`; access test with `access(2)` (no prompt when already usable); ROM-banner recognition; suspend-and-resume across re-enumeration of native-USB boards; `serial.ports/open/close/read/write/adopt/
request_access` and the `serial.line` / `serial.ports_changed` notifications; ring buffer with cursors; quiet open
and optional reset; exclusive open and holder detection (`PORT_BUSY`); following an adapter across re-enumeration;
TLP detection and hand-off to `LinkHub`; the bridge parser (`json`, `kv`, `csv`, `auto`) and its synthesised TLP;
`PortLease`; the udev rule file and the exact `pkexec` command from `project.json` (the command runner is injected
so tests never execute it); `doctor` checks for serial.
**Scope — forge.** `template.list`, `sketch.*`, `board.list`, `board.identify` (candidate table, `arduino-cli` matches with unrelated ones ranked last, `BOARD_AMBIGUOUS` when compiling without an exact board), `toolchain.*`, `ssh.check`; `arduino-cli` lookup and
pinned fetch (URL, SHA-256 and size from `runtime.lock.json`); core installs with progress; build isolation and the
generated `twinlet_config.h` / `config.json`; diagnostics with plain explanations; upload over serial (taking a
`PortLease`), OTA and SSH.

**Consumes.** Methods with owner `forge` and the `serial.*` methods; `$defs` `SerialPort`, `SerialLine`, `Bridge`,
`UsbId`, `Sketch`, `Template`, `Board`, `Diagnostic`, `FlashTarget`, `Provision`; `templates/` and
`firmware/arduino/Twinlet/` (fixtures until WP6 lands).
**Produces.** Two `Service`s and `PortLease`. `twinlet_config.h` defines exactly `TWINLET_DEVICE_ID`,
`TWINLET_HOST` (may be `""`), `TWINLET_PORT`, `TWINLET_KEY_B64`, `TWINLET_WIFI_SSID`, `TWINLET_WIFI_PASS` (both
`""` for a USB-only build, which makes the library use serial), `TWINLET_FW_NAME`, `TWINLET_FW_VERSION`,
`TWINLET_FW_BUILD`; `config.json` has the same keys lower-case without the prefix.

**Acceptance.**
```
cargo test -p twinlet-serial     # against a fake sysfs tree: every row of project.json serial.chips is recognised; by-id identity;
                                 #   pty pair (socat): open/read cursor/dropped count/write; no reset unless asked; non-UTF-8 as \xNN;
                                 #   TLP hello on the pty reaches a fake LinkHub; bridge: kv, csv, json, auto on recorded fixtures,
                                 #   synthesised hello/tel validate against tlp.schema.json; bridge command writes the template and acks unconfirmed;
                                 #   lease: release -> info line -> reopen on same identity under a new node name; second opener -> PORT_BUSY;
                                 #   fake sysfs for 303a:1001 -> native_usb, candidates s3/c3/c6, arduino-cli's "ESP32 Family Device" + "Ozobot DRVKit" do not
                                 #   produce a single fqbn; a ring containing "ESP-ROM:esp32s3-20210327" identifies esp32s3 passively;
                                 #   node vanishes and returns under a new name with the same serial -> monitor keeps history, session resumes; no return in 10 s -> offline;
                                 #   node mode 0666 or 0660+group -> access ok and request_access is never suggested;
                                 #   access denied (pty with mode 000) -> PORT_PERMISSION and the fix text; request_access calls the injected
                                 #   runner with exactly the contracted command and never anything else
cargo test -p twinlet-forge      # fake arduino-cli on PATH: arguments, JSON parsing, diagnostics table, secrets never in output,
                                 #   if_sha256 conflict, pinned fetch rejects a wrong checksum, flash takes and returns the lease
TWINLET_ARDUINO_CLI=~/.local/share/mise/installs/arduino-cli/1.6.0/arduino-cli \
  cargo test -p twinlet-forge -- --ignored real_compile     # real compile of the fixture sketch for esp32:esp32:esp32
target/release/twinlet serial call serial.ports '{}'        # READ-ONLY on the real board: lists /dev/ttyACM0, chip "Espressif built-in USB…",
                                                            #   native_usb true, access ok, candidates include esp32s3 and esp32c3, fix null. Does not open the port.
```

## WP4 · Map: geo service, map view, demo area (`crates/twinlet-geo`, `studio/map/`, `demo/`)

**Read.** `01` § 3D map, OSM pipeline, OBJ; `05` § map style; `04` § area, model.
**Scope.** Overpass client (limits, back-off, cache); OSM JSON/XML/PBF → layer GeoJSON; area index; Nominatim;
OBJ importer; `model.remove`. Map view: the ES module `createMapView(element, {dataBase})` implementing every call
and event in `contracts/viewer/bridge.json`; theme → style; modes; markers, contexts, models, attribution,
`whenIdle`; `studio/map/dev.html` with a fake host and fixtures; `studio/vendor.lock.json` and `dev`-side fetch
script contribution for the two libraries. Demo: `demo/workspace.json`, `demo/areas/demo/` (one committed fetch;
bbox, date and attribution in `demo/README.md`).

**Acceptance.**
```
cargo test -p twinlet-geo        # Overpass JSON, .osm and .osm.pbf fixtures -> layers validate against layers.schema.json; height rule;
                                 #   AREA_TOO_LARGE; 429 -> UPSTREAM_BUSY (local fake); OBJ quads/n-gons/y-up/mtl; too many faces -> MODEL_INVALID
node --test studio/map/test/*.test.mjs   # theme -> style, geometry helpers, bridge payload validation
studio/map/test/render.sh        # headless Chromium on dev.html with the demo area, 3 devices, 1 context, 1 model -> PNG is non-blank,
                                 #   shows the attribution, and the page made no request outside its own origin (--host-resolver-rules blocks all)
grep -RIl "https\?://" studio/map --include=*.js --include=*.html | grep -v vendor    # prints nothing
```

## WP5 · Agent surface: MCP server, CLI, guide (`crates/twinlet-cli`, `AGENTS.md`, `skill/`)

**Read.** `03` entirely; `05` § headless.
**Scope.** `twinlet <noun> <verb> [--json]` generated from `methods.json`; `twinlet mcp` on `rmcp`: 76 tools (78 after WP9) with
`$ref`s inlined, toolsets, annotations, structured content + text rendering, error mapping, approval pass-through
(elicitation in `agent` mode when offered), MCP progress from `job.progress`, resources with subscriptions,
prompts, server instructions, image content for `map_snapshot`; `doctor`, `wifi add`, `skill install`,
`--version`; the complete `AGENTS.md`; untrusted-text marking (device text and serial lines).

**Acceptance.**
```
cargo test -p twinlet-cli        # against mock-control: tools/list == mcp/tools.json names per toolset; every inputSchema self-contained and valid;
                                 #   example calls map to the expected control requests; error -> isError + structured error;
                                 #   approval_required passes through; sketch_flash rejects target/provision; serial lines and device names are marked untrusted
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}' \
  | target/release/twinlet mcp   # serverInfo.name "twinlet" and the instructions text
target/release/twinlet serial ports --json     # against mock-control: prints the example result
```

## WP6 · Device side: simulator, firmware libraries, templates (`crates/twinlet-sim`, `firmware/`, `templates/`)

**Read.** `02` entirely; `$defs` `SimSpec`, `Signal`, `Template`.
**Scope.** `twinlet sim run | conformance | host` (also `host --serial <pty>` for serial-mode library tests);
presets `blink climate door power motion`; Arduino library `firmware/arduino/Twinlet/` — **serial transport is the
default and the first to work** (any board, no network), Wi-Fi on ESP32/ESP8266 when the config has an SSID; no
external library; README as API reference; Python library `firmware/python/twinlet_device.py`; templates with
manifests: `blink-report` (start here, USB, no parts), `print-values` (no library at all: shows the bridge),
`dht-climate`, `button-door`, `analog-light`, `relay-switch`, `pi-cpu-temp`, `pi-gpio-led`, `blank`.

**Acceptance.**
```
cargo test -p twinlet-sim                       # deterministic signals; spec validation; host mode vs run mode reproduces session-basic order; auth vector
target/release/twinlet sim host --listen 127.0.0.1:4899 --script crates/twinlet-sim/tests/basic.script &
python3 firmware/python/tests/run.py --host 127.0.0.1:4899 && python3 firmware/python/twinlet_device.py --selftest
firmware/arduino/tests/host/run.sh              # library core compiled with g++ against a fake Stream: serial handshake with repeated challenge,
                                                #   boot noise before hello, tel, cmd/ack, cfg; static-buffer sizes within the AVR budget
arduino-cli compile --fqbn esp32:esp32:esp32 --library firmware/arduino/Twinlet templates/blink-report    # real compile
```

## WP7 · Shell plugin (repository root QML, `bin/`, `i18n/`, `runtime.lock.json`)

**Read.** `01` § Plugin packaging and § Install; `05` § bar widget, panel, setup states; the Omarchy plugin guide
(UI safety, motion, translations); the lessons listed in `01`.
**Scope.** `manifest.json` (as in `01`; confirm the `barWidget.category` value against the built-in widgets);
`Service.qml` (runtime state machine: absent → fetching → ready → update-ready; starts and stops `twinlet daemon`;
control-socket client on `Quickshell.Io.Socket` with `hello{client:"plugin"}` and subscriptions; `IpcHandler`
target `twinlet` with `status`, `setup`, `openStudio`, `refresh` — none of which opens the panel);
`BarWidget.qml`; panel with Devices, Serial and Activity tabs, setup states, USB-access flow, approvals;
`lib/*.js` pure models; `bin/twinlet-bootstrap` (download to temp → `sha256sum -c` against `runtime.lock.json` →
unpack → write `current` → write the `~/.local/bin/twinlet` launcher; `--from-source`; JSON progress lines; no
`sudo`, no `systemctl`, no package manager); `bin/twinlet-run`; `i18n/en.json`; `runtime.lock.json` schema with
placeholder hashes.

**Acceptance.**
```
omarchy plugin validate .                      # run on a clean export of the repo (git archive | tar -x), not on the live plugins dir
qmllint Service.qml BarWidget.qml Panel.qml panel/*.qml
node tests/plugin/model-test.js                # status/devices/serial JSON -> view models; markup-shaped names, serial lines and USB product
                                               #   strings stay literal; setup state machine; mark priority on the bar widget
tests/plugin/bootstrap-test.sh                 # temp HOME, local file:// "release": good checksum installs and prints progress JSON;
                                               #   bad checksum deletes the download and exits 1 without unpacking; nothing is written under the plugin folder
find . -type l -not -path './.git/*' | grep . && exit 1 || true          # no symlinks
grep -RnE 'sudo |systemctl|pacman|yay|curl[^|]*\|[^|]*sh' bin/ *.qml panel/ lib/ && exit 1 || true
```

## WP8 · Studio shell, README, site (`studio/` except `map/`, `README.md`, `site/`, `assets/`)

**Read.** `05` § Studio, look, accessibility; `06` entirely.
**Scope.** Studio web app in plain ES modules: WebSocket control client, lists, inspector, drawers (serial monitor
with the full ring, sketch editor, events), settings (Wi-Fi, LAN, approval mode), approval sheet, About with the
brand block and notices, theming from `Theme`, i18n from the same catalogues, keyboard map; mounts the map through
`createMapView` (a stub implementing `bridge.json` until WP4 lands). README completed with installation, removal,
dependencies and "what it changes" sections as the marketplace requires; `preview.png`; `THIRD_PARTY_NOTICES.md`;
static site in the Twinise brand with self-hosted fonts and the copy from `06`.

**Acceptance.**
```
node --test studio/test/*.test.js             # models, theme application, contrast nudging, i18n fallback, plain-text rendering of hostile strings
studio/test/e2e.sh                             # headless Chromium against `twinlet mock-control --ws` + static server: device list renders,
                                               #   serial drawer shows the example lines, approval sheet appears and Enter does not approve,
                                               #   no request leaves the origin; screenshots to studio/test/out/
grep -RhoE 'https?://[^"'"'"' )]+' site README.md | sort -u     # only twinise.com, the repo, openstreetmap.org/copyright, omarchy plugin docs
grep -Rin twinise --exclude-dir=.git . | grep -v -f docs/qa/twinise-allowlist.txt    # prints nothing
```

## WP9 · Integration, release pipeline and QA (after all others)

**Scope.** Merge; wire real services into the daemon, the real map view into the studio; resolve contract issues;
regenerate the lock; `.github/workflows/release.yml` (build the static `x86_64` binary from a tag; aarch64 builds from source,
fetch and verify the web libraries, attach assets, print SHA-256 for `runtime.lock.json`); end-to-end, privacy,
performance and marketplace-readiness checks; the manual sessions below **with the user present**.

**Acceptance (the release gate).**
```
dev/build && dev/test && dev/check-contracts
tests/e2e/first-device.sh      # temp TWINLET_HOME, network blocked: daemon up -> MCP client script: system_status, sim_create blink,
                               #   telemetry_wait, command_send (simulated: no approval), workspace_import demo, device_place,
                               #   context_create, rule_create, sim_inject -> event rule_triggered, map_snapshot non-blank. Zero outbound attempts.
tests/e2e/serial-bench.sh      # pty stands in for a board: (a) prints "temp=…" lines -> serial_open, serial_read, serial_adopt kv -> telemetry_wait;
                               #   (b) `twinlet sim run --serial <pty>` speaks TLP -> device auto-registered, no LAN;
                               #   (c) sketch_flash with a fake arduino-cli: monitor shows released/reopened and the device returns with the new build
tests/e2e/fresh-install.sh     # "fresh machine, paste link, plugin works", automated part: empty HOME and XDG dirs; a local bare git clone
                               #   of the release commit; the same steps `omarchy plugin add` performs (clone, `omarchy plugin validate`);
                               #   bin/twinlet-bootstrap against a local server serving the built artifact; daemon starts; `twinlet mcp`
                               #   passes first-device.sh; nothing was written inside the plugin folder; no file outside HOME was touched
tests/e2e/real-compile.sh      # sketch_create blink-report -> sketch_compile for esp32:esp32:esp32 with the real arduino-cli
tests/e2e/approval.sh          # hardware-class calls on a non-simulated fake device need approval in desktop mode and cannot be self-approved via MCP or CLI
tests/e2e/privacy.sh           # strace -f -e trace=connect over the whole post-setup flow: only AF_UNIX and 127.0.0.1
tests/e2e/branding.sh          # twinise allow-list grep; strings(1) on the binary finds no host name except those in project.json
tests/e2e/baseline.sh          # the marketplace's documented finding patterns grep clean; file count and sizes within the scanner's limits
docs/qa/perf.md                # measured: daemon idle CPU/RSS with 20 simulators at 1 Hz and one open serial port; studio fps and memory with the demo area
```

**Manual gate, with the user (each step needs their go-ahead):**

1. *Fresh machine, paste link, plugin works.* On a clean Omarchy install (a VM from the Omarchy ISO, or a new
   user account on this machine): paste the install command for the repository (before publication: a local or
   private git URL), enable, click **Set up**, see the simulated device in the panel, open the studio and see it on
   the demo map. Pass = no terminal step other than the pasted line.
2. *USB, on the primary target: the user's Espressif built-in-USB board (`303a:1001`, `/dev/ttyACM0`).* Order
   matters, least invasive first, each step only after the user says go (nothing was opened, reset or flashed
   during design, and the board's current firmware will be overwritten at step e):
   a. listed as "Espressif built-in USB", access ok, **no permission prompt shown**; b. open the monitor without
   resetting: whatever it prints scrolls; c. identify: passive first, then `probe: reset` with approval, expect a
   `ESP-ROM:esp32…` line, the port to vanish and return, and the monitor to carry on; otherwise the pick-list;
   d. if it prints values, **Make this a device** through the bridge; e. flash `blink-report` for the chosen
   variant: port released, board drops off the bus and returns, monitor reopens, device online over the cable
   with the new build, `led` command acknowledged. Also on a second machine or account without the 0666 rule:
   **Allow USB access** shows the password prompt and the port opens without logging out.
3. Theme switch and language switch restyle panel and studio live; no panel ever opened by itself; no typing was
   captured; `nvidia-smi` shows the studio is not on the discrete GPU.
4. `omarchy plugin update` after a version bump shows "Update ready" and the restart hint if needed;
   `omarchy plugin remove` stops the daemon.

Publication (public repository, release, marketplace issue) is not part of any package: it needs the owner's
explicit approval, with the issue title and body shown first.

---

## Risks

| # | Risk | Likelihood | Mitigation |
| --- | --- | --- | --- |
| 1 | The marketplace baseline flags the bootstrap as download-then-execute despite checksum verification, or maintainers decline a plugin that fetches a binary and uses `pkexec` | Medium | Verification sits directly between download and unpack; README documents every download and the one privileged step; fallback designs ready: commit the binary (`bundled-executable-binary`) or build from source (`remote-build`); the `uucp` path needs no `pkexec` at all |
| 2 | A `uaccess` rule for all USB ttys is judged too broad | Low-medium | Stated in the prompt text; alternative VID-list rule is a one-line change; group method offered |
| 3 | The udev/seat ACL does not apply in some session setups (no active logind seat) | Low | Access is re-tested after the prompt; on failure the panel offers the group method |
| 4 | Plugin QML misbehaves in the live shell (hot-reload keeps old code, focus) | Medium | No auto-opened panels; restart hint; plugin logic kept in unit-tested JS; live test only with the user |
| 5 | The studio in a visible Chromium window on this hybrid-GPU laptop (wrong GPU, idle load) | Medium | No GPU flags; software-rendering setting; headless path verified; measured in WP9 |
| 6 | No Chromium-based browser on a user's machine | Low | It is in Omarchy's base; `BROWSER_MISSING` with the one command; panel and MCP work without the studio |
| 7 | Static musl build breaks a crate (`serialport`, `zbus`, `rusqlite`) | Medium | WP1 proves the musl link on day one; sysfs enumeration instead of libudev; fallback to a glibc build pinned to an old baseline |
| 8 | Boards that reset on open, or re-enumerate under a new node during upload | High (normal behaviour) | Quiet open, repeated challenge, identity by USB id, 10 s return window; only real boards prove it |
| 9 | Bridge auto-detection guesses wrong | Medium | Live preview before adoption; explicit formats; `ignore` pattern |
| 10 | `mdns-sd` and Avahi both on UDP 5353 | Medium | Fallback to `avahi-publish-service`; USB path does not need mDNS |
| 11 | Notification action buttons unsupported | Medium | Panel and studio approval paths; otherwise `agent` mode, stated |
| 12 | Peer-executable and session-token checks are not a boundary against hostile local code | Certain | Stated; the goal is to stop an agent approving itself by accident |
| 13 | 78 MCP tools crowd small-context clients | Medium | Toolsets; terse descriptions; `guide` holds the long text |
| 14 | Contracts written before code have holes | Certain | Rule 3, schema validation in every package, WP9 |
| 15 | First ESP32 compile and core download take minutes | High | Progress everywhere; sizes stated before approval |
| 16 | LAN traffic is unencrypted | Certain | Off by default; USB first; documented threat model; SSH; TLS planned |
| 17 | Overpass rate limits | Medium | Small areas, cache, back-off, bundled demo, extract import |
| 18 | The whole monorepo is cloned into the plugins folder (size, scanner limits of 1,000 files / 512 KiB per text file) | Medium | No vendored libraries or binaries in git; `tests/e2e/baseline.sh` counts; if it bites, move sources to a second repository and keep this one plugin-only |

## What cannot be verified without real hardware or a clean machine

- Anything that opens or changes the connected board. It was probed read-only (sysfs, udev, `arduino-cli board
  list`): opening quietly, the ROM banner, re-enumeration on reset and upload, and which variant it is (S3, C3 or
  C6) are unconfirmed until the manual gate. Other adapter families (CH340, CP210x, FTDI) need boards that have them.
- The USB-access prompt end to end (this machine already grants access through an existing rule, so it cannot
  be seen here without removing that rule or using another account): `pkexec` through the shell's polkit agent, the `uaccess` ACL appearing without
  re-login, and its removal. (Tests inject the command runner and never run it.)
- Flashing over USB and over the air; the Arduino library on real ESP32, ESP8266 and AVR boards (serial handshake
  timing, RAM headroom on an Uno, key storage, Wi-Fi join, mDNS lookup).
- SSH deploy on a real Raspberry Pi.
- ESP8266 and AVR compilation (cores not installed here).
- The plugin loaded in a live omarchy-shell, and the true fresh-machine install from a public URL (needs a clean
  Omarchy and, for the real link, publication).
- The marketplace's automated validation and security baseline verdicts (they run only on a submitted public repository).
- LAN behaviour across a real access point (client isolation, multicast filtering).

Everything else, including the full agent journey on simulated devices, the serial monitor, bridge and flashing
hand-off against pseudo-terminals, the map, contexts, rules, approvals and the privacy checks, is verifiable on
this machine with no hardware.

---

## Addendum (2026-12-01): change requests from the marketing evaluation — **Proposed, needs owner approval**

Source: `../marketing/00-assessment-evaluation.md`. None of these is in any package's scope until the owner
approves it. They do not alter the owner's decisions in `08-decisions.md`.

| # | Change request | Why | Affected | Cost |
| --- | --- | --- | --- | --- |
| CR1 | **Plain-Linux mode.** `twinlet studio` opens the studio in the default browser when `omarchy-launch-webapp` is absent; theme falls back to the built-in default when there is no Omarchy theme file; README gains "Any Linux: download, verify checksum, run" beside the plugin install; `tests/e2e/first-device.sh` also runs with no Omarchy commands on `PATH` | The channels that give reach (agent community, makers, Hacker News) cannot try an Omarchy-only plugin | WP2 (browser and theme fallbacks), WP5 (`twinlet studio`, `doctor` wording), WP8 (README), WP9 (test, release notes) | Small; the runtime is already UI-agnostic |
| CR2 | **`utm_content` per surface** on the Twinise link (fixed strings; table in `../marketing/01-positioning-and-launch.md`); `contracts/project.json` gains `twinise_cta_surfaces` | One tag everywhere cannot tell README readers from users of the tool | WP0/WP9 (contract), WP5 (CLI line), WP8 (About, README, site) | Trivial |
| CR3 | **Demo labelling.** Persistent "Demo: recorded public data, replayed. Not live." chip on the demo workspace; Observatory credit, citation and recording date in About, NOTICE and under README images; no-affiliation line; live refresh off by default until the API's own terms are read | CC BY attribution and no-endorsement terms; avoids implying a live deployment or a partnership | WP4 (demo data and metadata), WP8 (chip, About, README), WP9 (check) | Small |
| CR4 | **"Limits" paragraph** in the studio's About and a "What Twinlet is not" README section; explicitly **no** scale-up panel or upsell surface | Lets the reader feel the edge of the tool without any statement about Twinise's product | WP8 | Trivial |
| CR5 | **Ownership wording**: "A Twinise open-source project" beside the mark; the approved "does not connect" sentence directly under every "Powered by" that has room | The copyright line names Twinise; "Powered by" read literally implies technology inside | WP7 (panel footer tooltip), WP8 (About, README) | Trivial |
| CR6 | **Name check before anything public** (and, if the owner chooses to rename, a rename pass over contracts, ids and docs before the marketplace submission) | `twinlet.com` is an unrelated company's product; the marketplace id is permanent | Owner; then WP9 | None, or one mechanical pass |
| CR7 | **macOS as a v1.1 goal**, not v1: serial enumeration and permissions differ, binaries need signing | Reach, at real cost | Later | Medium |
| CR8 | **Launch readiness items in the release gate**: three outside installs recorded; issue templates; a stated support level in the README; weekly numbers sheet | A public tool that flashes hardware creates a support load that reflects on the brand | WP8, WP9 | Small |

Also for the integrator (not new scope, consistency with decision 1): `contracts/project.json` and the manifest
example in `01-architecture.md` still show the plugin id `io.github.twinise.twinlet` and author `Twinise`.

