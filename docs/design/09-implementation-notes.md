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
