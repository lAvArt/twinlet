# WP1 · Foundation: hand-off

## Built

- Cargo workspace (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.cargo/config.toml`, `rustfmt.toml`) with
  every pinned crate in `[workspace.dependencies]` and already declared by the crate expected to use it.
- `crates/twinlet-proto`: generated serde types for all 48 `$defs` (`model`), typed params/results for all 81
  methods plus the 14 notifications and the method table (`api`), `ErrorCode`/`ApiError`, TLP messages, line codec
  and HMAC proofs (`tlp`), JSON-RPC framing (`rpc`), `ControlClient`, `Service`/`CallCtx`/`JobSink`/`LinkHub`/
  `PortLease`, `Env`/`Paths`, embedded contracts (`contracts`), schema validation (`schema`), `mock-control`.
- `crates/twinlet`: the dispatching binary. Stubs: `twinlet-daemon`, `-serial`, `-forge`, `-geo`, `-cli`, `-sim`.
- `dev/build`, `dev/test`, `dev/check-contracts`, `dev/gen-proto`, `dev/musl-cc`; `tests/fixtures/` (theme files).

## Commands that pass

```
dev/build && dev/test
dev/check-contracts
cargo test -p twinlet-proto
target/release/twinlet mock-control --socket $TMP/c.sock --ws 127.0.0.1:0 &
cargo build --release --target x86_64-unknown-linux-musl -p twinlet    # ldd: not a dynamic executable
cargo clippy --workspace --all-targets                                 # no warnings
```

## Stubbed

Every crate except `twinlet-proto` and `twinlet`: they compile, list their methods, answer UNSUPPORTED and exit 1
("not implemented yet (work package N)"). `twinlet --version` works.

## Contract issues

None blocking. Interpretations of gaps are in `docs/design/09-implementation-notes.md` (dispatch of `sim`/`serial`,
`PortLease::release` returning `Result`, serial `service()` returning one object for `Service` + `PortLease`,
nullable/optional field mapping, non-PIE static binary).

## Not verified

The musl build needs a musl C compiler; this machine has none system-wide, so Zig 0.15.2 was installed through
mise (no account) and `dev/musl-cc` finds it. A machine with neither `musl-gcc` nor Zig cannot build the static
binary (the host build is unaffected).
