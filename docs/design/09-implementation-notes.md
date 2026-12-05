# 09 · Implementation notes

Resolutions of gaps and ambiguities found while implementing, in the order the packages landed. Contracts and
`08-decisions.md` still win; these notes say how the code reads them where they were silent or inconsistent.

## WP1 · Foundation (2026-12-01)

### Workspace and toolchain

- **Toolchain.** `rust-toolchain.toml` says `channel = "stable"` (not an exact version) so an installed stable
  toolchain is used without a download; built and tested with Rust 1.99.0, `rust-version = "1.88"` (let-chains).
  The musl target comes from `rustup target add x86_64-unknown-linux-musl` (no account).
- **Every expected dependency is already declared by the stub crates**, not only in `[workspace.dependencies]`.
  Reason: Cargo locks and caches only crates that some member uses, so a package adding `rusqlite.workspace = true`
  later would need the network and rewrite `Cargo.lock`. With the stubs declaring them, `Cargo.lock` and the
  local registry cache already hold everything and parallel packages build offline. Remove what turns out unused.
- **Extra crates beyond the pinned list** (all small, ubiquitous, no network or C): `futures-util` (WebSocket
  streams), `hex` (TLP hex fields), `tracing-subscriber` (daemon log setup), `tempfile` (tests only).
  Feature choices: `serialport` without default features (no libudev), `reqwest` with `rustls` (aws-lc-rs
  provider), `zbus` with `tokio`, `rmcp` with `server, transport-io, elicitation, client, transport-child-process`,
  `serde_json` with `preserve_order` (canned answers keep contract key order), `jsonschema` without default
  features (no HTTP/file resolution: contract `$ref`s are resolved from an in-memory registry).
- **`jsonschema` is a normal dependency of `twinlet-proto`**, not dev-only as listed: `twinlet_proto::schema`
  gives the daemon its `-32602` params check and mock-control the same behaviour.
- **Static musl build.** Bundled SQLite and aws-lc are C, and no musl C compiler is installed on this machine.
  `.cargo/config.toml` points `CC_x86_64_unknown_linux_musl` at `dev/musl-cc`, which uses `musl-gcc` if present,
  else Zig's bundled musl toolchain (`zig cc`, found on PATH or in a mise install; installed here with
  `mise install zig@0.15.2`, not activated globally). It disables UBSan, which `zig cc` enables for unoptimised C.
  The stubs link SQLite (`twinlet daemon` prints its version) and the TLS stack (`twinlet geo` builds an unused
  HTTP client) so the static link of both C libraries is proven now (risk 7).
- **Non-PIE static executable.** The acceptance expects `ldd` to say "not a dynamic executable"; Rust's default
  for musl is static-PIE, for which `ldd` says "statically linked". `.cargo/config.toml` sets
  `relocation-model=static` for the musl target. Trade-off: no ASLR for the executable image itself (stack, heap
  and mmap are still randomised). WP9 may switch back by deleting those lines and accepting "statically linked".
- **Files outside the ownership table** added by WP1 as workspace build configuration: `.cargo/config.toml`,
  `rustfmt.toml` (`max_width = 120`, which `dev/gen-proto` also uses).
- **Copyright lines.** Per `08-decisions.md` §2, Cargo manifests carry `authors = ["Twinise and LAS Leicester
  Ltd"]` and every source file starts with `Copyright (c) 2026 Twinise and LAS Leicester Ltd` +
  `SPDX-License-Identifier: MIT`. WP8's `docs/qa/twinise-allowlist.txt` must allow that exact line and the
  `authors` line.

### Generated contract types (`dev/gen-proto`)

The Rust types in `crates/twinlet-proto/src/generated/` are generated from the contracts (Python standard
library + rustfmt) and committed; `dev/check-contracts` fails when they are stale. Mapping:

| Schema | Rust |
| --- | --- |
| object with properties | struct; `additionalProperties: false` → `deny_unknown_fields` (otherwise unknown fields are kept in `extra`) |
| object without properties | `BTreeMap<String, T>` or `JsonObject` (`serde_json::Map`) |
| string enum / const | enum with `as_str()` and `ALL` / single-value type rejecting anything else (`ConstInt<1>`, `ConstBool<true>`, `ConstPolygon`, …) |
| `oneOf` whose alternatives share a required const property (`Transport.type`, `RuleAction.type`, `FlashTarget.via`) | internally tagged enum, one struct per variant without the tag |
| `anyOf [X, ApprovalRequired]` | `Approvable<XDone>` (`XResult` is a type alias) |
| other unions (`Value`, `Rule.scope`, `Signal.of`) | untagged enum |
| `integer` / `number` | `i64` / `f64` |
| required field | `T` |
| optional field | `Option<T>`, omitted when `None` |
| nullable field (`anyOf [X, null]`) | `Option<T>`, **written as `null`** when `None` (stable shape for UIs) |
| optional **and** nullable field of a method's **params** | `Option<Option<T>>`: absent = leave unchanged, `null` = clear (only `context.create/update` `height_m` today) |

Schema `default`s are documented on the field but not applied: absent stays absent, callers use
`.unwrap_or(default)`. Inline types are named `<Parent><Field>`; shared value sets get one name (`MetricKind`,
`LogLevel`, `ApprovalModeSetting`); `Topic` (subscription topics) and `JobKind` are renamed for readability.
Every method has a marker type in `api::method` implementing `Method` (name, owner, safety, params, result) and a
row in `api::METHODS`. `api::{SERIAL,FORGE,GEO}_SERVICE_METHODS` list what each service implements: every
`serial.*` method goes to the serial crate although the contract names the daemon as owner (the daemon routes it;
WP3's scope implements it).

### Interface details the docs left open

- **Dispatch.** Every crate's `main(args)` receives the full argv (`args[0]` = program path), so clap's
  `try_parse_from` works unchanged. `twinlet daemon` → daemon; `mock-control` → proto; `sim run|conformance|host`
  → sim; `serial call` → serial; `forge` / `geo` → their crates; everything else (including `mcp`, `--version`,
  `sim list`, `serial ports`) → `twinlet_cli::main`. `sim` and `serial` are both control-API nouns (WP5's
  `twinlet serial ports --json`) and crate subcommands (WP3's `twinlet serial call …`, WP6's `twinlet sim run`), so
  only those sub-words leave the CLI.
- **`twinlet_serial::service(env)` returns `Arc<SerialService>`**, a type implementing both `Service` and
  `PortLease`, because the daemon needs the same object as both (`let lease: Arc<dyn PortLease> = s.clone()`).
  Forge and geo return `impl Service + 'static` as written. Constructors take `Arc<Env>`.
- **`PortLease::release(&self, port: &str) -> Result<Lease, ApiError>`** (the doc's `-> Lease` cannot express
  PORT_BUSY). `Lease::new(port, upload_path, on_drop)`; `upload_path` is what the uploader opens (the by-id path
  when present); dropping the lease runs `on_drop` once (the broker reopens the port).
- **`LinkEnd` lines carry no trailing newline.** `TlpError`/`decode_line` tolerate one. `encode_line_max` counts
  `max_line` without the newline. `decode_line` returns `Message::Unknown(t)` for unknown types (ignore, do not
  count as a bad line) and checks every pattern, length and range of `tlp.schema.json` by hand
  (`Message::validate`), so the protocol needs no schema engine at run time.
- **JobSink.** `JobSink::start(kind)` → `Job` with id `job_<12 hex>`; `phase(name, percent)`, `line(text)`,
  `finish(ok)`; a job dropped without `finish` reports `done: true, ok: false`.
- **Errors.** `ApiError::rpc_code()` is -32602 for INVALID_PARAMS and -32000 otherwise. An unknown method is
  -32601 with an UNSUPPORTED error object in `data` (so clients can always read `data.code`). Missing placeholder
  values stay visible as `{name}`; array details render joined with ", " (`{candidates}`). A handshake
  `contracts_version` mismatch is UNSUPPORTED. A request before `hello` is -32600.
- **Paths.** `TWINLET_HOME` → `config/ data/ cache/ state/ run/`. Without `XDG_RUNTIME_DIR` the runtime directory
  falls back to `<state_dir>/run` (private to the user). A relative `TWINLET_HOME` is made absolute.
- **`Env::network`** is false only for `TWINLET_NO_NETWORK=1`; the daemon additionally applies `map.network`.
- **ControlClient autostart** runs `<current exe> daemon` detached (own process group, no terminal I/O) only when
  the current executable is named exactly `twinlet`, or when `ConnectOptions::daemon_exe` is set, so a test binary
  never re-executes itself; then it waits up to 5 s for the socket.
- **mock-control.** Without `--socket` it listens on the control socket of `TWINLET_HOME`/XDG, so clients with the
  same environment find it. It prints one ready line `{"ready":true,"socket":…,"ws":"ws://127.0.0.1:<port>/rpc"|null}`
  and serves until SIGINT/SIGTERM, then removes the socket. Answers: exact example (method + params) → that
  response; same method, other params → the first example with a result; otherwise a canned value built from
  the result schema (defaults, consts, first enum value, required properties only, fewest array items).
  `events.subscribe` pushes one notification per notification type of each newly subscribed topic. The WebSocket
  accepts any path and no session token (the real studio server checks both).

## WP9 · Integration (2026-12-01)

### How every request was resolved

| Request | Resolution |
| --- | --- |
| WP2 R1 `auth_failed` | Added to `Event.type`; the daemon records the event next to the link log line. |
| WP2 R2, WP5 (person-only) | `NOT_ALLOWED` error; every `human`-class call from a non-person gets it. |
| WP2 R3, WP8 2 (settings) | `settings.show` (read) and `settings.set` (`human`: approval mode, internet features, rendering), `$defs/Settings`. LAN stays on `link.set_lan`. |
| WP2 R4 rendering | `Config.studio.rendering` (`auto`/`software`); `software` adds `--use-angle=swiftshader` to the studio window. |
| WP2 R5 CSP | **Not widened.** The real studio with MapLibre 6.20 and three.js runs under the exact contract CSP (`default-src 'self'; connect-src 'self'`) with no error (tests/e2e/studio.sh). |
| WP2 R6/R7/R10 | Done inside WP3 (see 10-requests-WP3 answers); the daemon replaces `serial.adopt`'s device with its registry view. |
| WP2 R8 key in env | `twinlet sim run` reads `TWINLET_SIM_KEY`; the daemon passes the key that way, never in argv. |
| WP2 R9 `challenge.host` | Optional; the daemon sends the host name (02-protocols.md table). |
| WP2 R11, WP3 R8 wiring | `twinlet_daemon::main` builds serial (also the `PortLease`), forge and geo; serial doctor checks join `system.doctor`; `serial.open` gets `adopt`/`reset` from config; `sketch.compile` gets the device's board. |
| WP3 R1/R2 catalogue update | `board.catalog_update` (forge, network) + MCP `board_catalog_update` (no `url` argument for agents); `urls.boards_catalog`; the broker reloads the catalogue after an update. |
| WP3 R3 | `serial.chips_note` points at `boards.json`; the contract table stays the tested minimum. |
| WP3 R4 | `CONFLICT` (`{path}`, details `current_sha256`). |
| WP3 R5 | 04-data-model.md says `agent.py`. |
| WP3 R6 | `BOARD_AMBIGUOUS` message no longer names a port (it is in `details.port` when there is one). |
| WP3 R9, WP5 7 | `regex` in `[workspace.dependencies]`; unused `clap`/`thiserror`/`async-trait` removed from twinlet-cli; lock regenerated offline. |
| WP3 R10 | `bin/twinlet-run` exports `TWINLET_RUNTIME_LOCK=<plugin>/runtime.lock.json`. |
| WP3 R11, WP7 10 | `serial` doctor checks (with the revoke command) now appear in `twinlet doctor` through `system.doctor`. |
| WP4 1–3 | `demo/` embedded (without `tools/`, `sources/`); `workspace.import {"path":"demo"}` writes it to `<data>/demo/<version>/` and imports it; replay files are copied to `<data>/sims/files/<id>/` with absolute paths; device position, tags and notes come from the workspace's `devices[]`. |
| WP4 5 | `map.snapshot` drives headless Chromium over the DevTools protocol and waits for the studio's snapshot flag, set after the view's `whenIdle` (the studio got a `?snapshot=` mode that shows only the map). SwiftShader flags, loopback-only resolver. |
| WP4 12, WP1 | `dev/release` runs `studio/map/fetch-vendor.sh`; the daemon's `build.rs` embeds `studio/map/vendor/` and warns when it is missing. |
| WP4 UPSTREAM_FAILED | Added; the geo service uses it for map-server errors. |
| WP4 Workspace attribution, bridge `max_fps` | Left as is (the credit travels in `Area.attribution`, which every snapshot shows; `max_fps` is harmless). |
| WP5 1/2 | `"type": "object"` at the root of every `outputSchema`; `x-toolset` on every tool (the CLI reads it). |
| WP5 3/4/5 (template.read, contexts resource shape, progress correlation) | Deferred: the resources work as implemented; recorded for v1.1. |
| WP5 8, WP7 3 | Not verifiable without a real MCP client / live shell; listed in docs/qa/REPORT.md. |
| WP6 1–7 | Followed by WP3 (see its answers). Signal/Template conventions written into defs. |
| WP6 CI cores | `.github/workflows/ci.yml` `boards` job compiles for ESP8266 and AVR. |
| WP7 1/2 | Already in the daemon (`twinlet daemon --stop`, lock file; a second daemon exits). |
| WP7 4 | `studio.open` view `about`; the panel footer uses it; an open studio gets a new window when a view is asked for. |
| WP7 5, WP8 5 | `serial.set_board {port, fqbn|null}` + `SerialPort.board`, kept by USB serial number in `<config>/serial-boards.json`. |
| WP7 6/7, WP8 10 | Release assets `twinlet-<version>-<arch>-linux-musl.tar.gz` with one file plus `SHA256SUMS`; `runtime.lock.json` x86_64 pinned to the CI-built asset (reproducible on the CI runner); `arduino_cli` sha256 from GitHub's release digests (bytes left null: not known offline). |
| WP7 9 | `--from-source` builds without `studio/map/vendor/` (the plugin folder is read-only), so that build shows the plan view; documented. |
| WP8 3 | `Theme.language` from `~/.config/omarchy/language` (or `OMARCHY_LANGUAGE_FILE`), watched with the theme. |
| WP8 4 | `system.open_url`, limited to `project.json urls.open_allowed` prefixes, opens with `xdg-open`. |
| WP8 6/7 | Embedded without `studio/test`, `studio/tools`, `studio/HANDOFF.md`, the map's `test/`, `fixtures/`, `dev.*`, `fetch-vendor.sh`. |
| WP8 11/12 | `preview.png` retaken from the integrated build; THIRD_PARTY_NOTICES regenerated (unchanged). |
| Decision 14 | Plugin id `io.github.lavart.twinlet` in project.json and 01-architecture.md; no other occurrence of the old id outside the historic notes. |
| CR2 | `project.json twinise_cta_surfaces`. |

### Bugs found by integration and fixed at their source

- Studio: `.first-run { display: flex }` overrode `hidden`, leaving an invisible veil over the map that dimmed it and
  blocked every click.
- Studio map: the payload check rejected the new `Theme.language` (error toast).
- Daemon/studio gap: the daemon opened `/?snapshot=…` but the studio had no snapshot mode, and `--screenshot` with a
  virtual-time budget captured the page before the map drew (blank snapshots).
- Simulator conformance: `command-ack` looked for an `approval_required` field that does not exist and could not
  complete the agent-mode handshake.
- `version_and_stubs` (WP1) still expected stub crates.

### Release

`dev/release` is the only way the artifact is built; see its header. The tarball's time stamp is fixed (1980-01-01), so the
archive depends only on the binary and pinning the hashes (or a documentation commit) does not change them. The build is
reproducible on the CI runner (two CI runs gave the same hash); a local build of the same source differs, so installs use
the CI-built asset and `runtime.lock.json` pins the CI hash (docs/qa/REPORT.md has the hash).

## UI pass · Serial monitor, port cards, compact lists (2026-12-02)

No contract change. What the studio and the panel now share, and how the code reads the docs where they were silent:

- **One logic, two copies, held equal.** The studio is an ES module tree served to a browser; the plugin's models are
  a QML JavaScript resource. The serial and list logic therefore lives in `studio/lib/monitor.js` (+ three helpers in
  `studio/lib/models.js`) and in `lib/model.js` under the same names, and `tests/plugin/parity-test.mjs` (also run by
  `tests/plugin/model-test.js`) feeds both the fixtures in `tests/fixtures/ui/scenes.json` plus edge cases and
  requires identical answers: `portStatus` (state, glyph, one main action), `boardChoice` (chosen / identified / ask
  with the first candidate as the likely one / unknown), `mergePorts` (an open port that vanishes stays `away`; the
  panel now does this too), `classifyLine` / `parseValues` (rx, data, tx, info, error), `metricSeries`, `lineRate`,
  `statusBar`, `logText`, the send history, `deviceAttention`, `transportBadge`, `contextState`.
- **Line kinds.** `error`: ESP-IDF's `E (n)` prefix or the words error, fail(ed/ure), fatal, panic, abort(ed),
  exception, Guru Meditation, brownout, backtrace, assert(ion) failed as whole words. `data`: a JSON object with
  numbers, or `name=value` / `name: value` pairs whose number is not followed by a letter, digit or dot (so `rst:0x1`
  and `uptime=61s` are not readings). The live chart plots a metric only once it has been seen twice.
- **Filtering** is case-insensitive in both (the studio's was case-sensitive). The studio highlights the matching
  characters with `<mark>` built from text nodes; the panel draws plain text only, so it tints the matching lines.
- **Sending** appends the chosen ending in the client (`newline: false`) in both, so the choice works whatever the
  port was opened with (the studio used to rely on the port's `line_ending`).
- **Restart the board** is `serial.open {reset: true}` (the only DTR/RTS control the contract has); boot/download mode
  is explained in words rather than driven, because there is no method for it and flashing already does it.
- **Board choice in the panel** now uses `serial.set_board` (WP7 had left it to the studio); a passive
  `board.identify` that settles on one board stores it the same way.
- **Remembered state.** Studio (this browser's localStorage): unfolded rows (`twinlet.sidebar.expanded`), unfolded
  port cards, view toggles (times, ending, live values), send history (30), drawer size. Panel: the same in memory
  while the shell runs (the plugin folder is read-only and nothing else is written).
- **Panel log copy** goes to `wl-copy` as one argument and is capped at the newest 100,000 characters; the panel has no
  Save (it writes no files); the studio's Save is a browser download (`blob:`), allowed by the page policy.
- **Devices needing a look** while folded: a triggered rule scoped to the device, `status: pending`, `status:
  offline` (in that order). Approvals carry no device id in the contract, so a pending approval is flagged on the
  Activity tab and the bar, not on a row. The panel reads `rule.list` for this (on connect, `context.changed {what:
  "rules"}` and `rule_*` events) and `device.logs {limit: 3}` when a row unfolds.
- **Screenshots** for review: `studio/tools/ui-shots.sh` and `tests/plugin/panel-shots.sh` (offscreen Quickshell
  drawing into a `FloatingWindow` and `grabToImage`), both against mock-control in a sandbox, dark and light Omarchy
  themes from `tests/fixtures/ui/colors-{dark,light}.toml`; output in `docs/qa/out/ui/` (not committed).

## Many devices (2026-12-02)

The Newcastle city demo built that day (`workspace.import {"path": "demo-city"}`, `twinlet demo city`, the studio's
"Load all of Newcastle") was removed the same day by owner decision: it does not ship in the plugin, runtime or
release. Other people can build a similar workspace with their own agent from
[`docs/prompts/newcastle-city-demo.md`](../prompts/newcastle-city-demo.md), using only the existing tools. What that
pass added for any workspace with many devices stays:

- **Simulators.** `twinlet sim run` uses a current-thread runtime (2 threads per simulator instead of one per core).
- **Overpass.** The request timeout is 90 s (a dense city-centre tile took 33 s to its first byte); the 4 km² limit
  per download is unchanged.
- **Studio, many devices.** The view's extensions (feature-detected like `setLayers`): `ext.setHeat` and `ext.lod`.
  Above 20 devices: GPU dots and cluster chips below zoom 14.5, DOM markers in view (at most 150) above it, devices
  sharing a position fanned out. Marker updates from telemetry alone at most twice a second, the device list at most
  once a second; lists over 20 devices are grouped by context. Device types (filter chips) come from a kind tag
  (`air`, `weather`, `water`, `noise`, `bees`), else from metric keys (`studio/lib/kinds.js`). Contract requests for
  these are C5–C7 and C9 in `10-requests-CITY.md`.
- **Studio start-up race (fixed).** The first `system.status` can take seconds (two 3 s service probes); an import
  started meanwhile was overwritten by the older snapshot. Importers now wait for `ctx.ready` (first snapshot stored
  and notifications subscribed) and re-read the device list afterwards.

## Map framing (2026-12-02)

`map_snapshot {"context_id"}` in the city prompt run framed a 1 km context at street level with neither of its
devices in view (`docs/qa/city-prompt-run.md` item 3). Cause: for a device or context the daemon sent the studio a
fixed camera (the outline's bbox centre at zoom 17.5, a device at zoom 18), and the studio let an explicit camera win
over `fit`; the view's own `fit` used MapLibre's `cameraForBounds`, which ignores the tilt, so a tilted fit was too
close as well. Now:

- **One framing for everything.** `studio/map/geometry.js` `fitView` fits [lon, lat, height, label box] points with
  MapLibre's own perspective (field of view, pitch, bearing; `screenPoint` agrees with `map.project` to 0.15 px in
  `studio/tools/map-e2e.mjs`), centres what is really there, and clamps the zoom to 2–18.5. A device gets ~300 m of
  street around it, anything smaller than 60 m is grown to 60 m. Context labels and device markers are measured and
  kept in frame. Fly to selection, Fit all, Show on the map, a fetched area and the snapshots all go through the
  bridge's `fit`, so they all use it (the plan view too, seen from above).
- **Snapshots.** For `device_id`/`context_id` without `camera` the daemon only checks the id; the studio selects it,
  tilts to 50° and calls `fit`, and the daemon returns the camera the page ended up with
  (`window.__twinletSnapshotCamera`). An explicit `camera` still wins. The home view is unchanged.
- **Members.** The bridge's `ViewContext` has no member list, so `fit {context_id}` frames the devices the host
  highlights for the selected context (`ext.setHighlight`, request U1); the studio selects before it fits.
- **With the panels (layout pass).** A selection opens the inspector, which narrows the map (docked, 1100 px and
  wider) or floats over its right side (narrower); the rail collapses. MapLibre hears of a resize up to a second
  late (its observer is throttled), so the view watches its own box, resizes MapLibre at once and, until the map is
  moved by hand or a camera is set (at most 4 s after a fit), frames the same thing again for the new size. Panels
  floated over the map carry `data-map-cover` (the inspector does); `fit` keeps the side they hide clear in full.
  Label boxes are measured from each marker's own anchor, so they hold while markers catch up with a resize.
