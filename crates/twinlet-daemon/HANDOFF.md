# WP2 · Daemon: hand-off

## Built (`crates/twinlet-daemon`)

| Module | What |
| --- | --- |
| `lib.rs` | `Daemon::start(env, DaemonOptions)`, `shutdown`, `maintain`; `twinlet daemon [--stop]` (lock file with pid, rotating `daemon.log`, SIGTERM/SIGINT) |
| `control.rs` | Unix socket (0600) and studio WebSocket: `hello` first, contracts-version check, concurrent requests, `events.subscribe` with `device_ids`/`ports`, telemetry batched to 10/s, `SO_PEERCRED` + `/proc/<pid>/exe` plugin check |
| `methods.rs`, `methods_space.rs` | All 65 methods not owned by forge or geo alone (the 7 `serial.*` are routed to the serial service); schema check of params (-32602), unknown method -32601, results validated against the contract in debug builds; routing of serial/forge/geo methods to services with the approval gate first and `approval` stripped |
| `link.rs` | `LinkHub`, TLP sessions (challenge repeat on serial, hello timeout, LAN auth table, 5 s penalty, 10 failures/min, max 8 pending, heartbeat/pong, 3 bad lines, 20 lines/s, one session per device), device matching by uid / provisioned id / SSH target / USB identity, auto-adopt, bridge records, commands with acks, `cfg`, TCP listener (+mDNS when LAN on), SSH transport with back-off |
| `approval.rs`, `notify.rs` | Three modes, argument-hash binding, single use, expiry, desktop→agent fallback when nothing can show the request, "always allow" written to config, D-Bus notifications with Approve/Deny |
| `rules.rs`, `space.rs` | Threshold/stale rules with `hold_s` both ways, command actions, events; point-in-polygon prisms, circles, `building_at` from cached areas, summaries |
| `store.rs`, `secrets.rs`, `config.rs` | SQLite schema of `04`, retention + thin-on-maintain + size cap; `secrets.json` 0600; `config.toml` edited in place (comments kept) |
| `sims.rs` | Presets (climate = contract example), spec files, `twinlet sim run` children, `sim.inject` |
| `studio.rs`, `theme.rs` | Loopback server (token → HttpOnly SameSite=Strict cookie, Host/Origin, exact CSP, `/data`, `/rpc`), `studio.open`, `map.snapshot`; theme derivation and 0.5 s content-polling watcher |

## Commands that pass

```
export CARGO_TARGET_DIR=$HOME/.cache/twinlet/build-wp2
cargo test --offline -p twinlet-daemon          # 44 tests: 14 unit + 30 integration, all green
cargo clippy --offline -p twinlet-daemon --all-targets   # no warnings
```

## Decisions where the docs were silent

- **A person bypasses the gate.** Calls from the verified shell plugin or a studio session need no approval: they are
  the person (as "a person typing here is the approval" in 05).
- **`approval.decide` from a non-person** → `UNSUPPORTED` (no better code exists; see requests).
- **Loopback TCP with an unknown uid** is registered at once (trusted channel, like serial auto-adopt).
- **`sim.inject`** is applied by the daemon (forced values override the simulator's telemetry, `freeze` drops it,
  `disconnect` closes the session, `garbage` logs): there is no side channel to the child in the contracts.
- **Simulator pairing key** is passed with `--key` only when loopback must authenticate (`/proc/*/cmdline` is
  readable by other local users).
- **Sim device interval** = the spec's `interval_ms` (the contract example shows 5000 beside a 2000 spec).
- **`challenge.host`** is the host name in production; tests choose it (the two recorded sessions differ).
- **Studio files**: `build.rs` embeds `studio/` when `studio/index.html` exists, else `assets/fallback/`;
  `TWINLET_STUDIO_DIR` serves from disk. The whole `studio/` tree is embedded (WP9 may want to exclude tests).
- **`studio.open`**: with `omarchy-launch-webapp` → Chromium-family browser resolved like that script (desktop file
  `Exec=` name looked up on `PATH` only), `--app`, own profile, `--class=twinlet-studio`; without it (CR1) →
  `xdg-open`. **Theme** without an Omarchy file (CR1) → built-in default.
- Switching `link.lan` off closes LAN sessions; loopback sessions survive the listener rebind.

## For WP9

- Wire the real services in `lib.rs::main` (`DaemonOptions::services`): serial (also `PortLease` for forge),
  forge, geo. The daemon depends only on `twinlet-proto` today.
- `workspace.import` takes a path; a bundled `demo` alias needs WP4's embedded demo.
- Not verified here: D-Bus notification buttons (would appear on the desktop), mDNS advertise/browse (LAN traffic),
  real `twinlet sim run` children (WP6), real serial/forge/geo services, real Chromium (fakes on `PATH` only).
- Smoke-tested the real binary in a temp `TWINLET_HOME`: `hello`, `system.status`, `theme.show` (the owner's amber
  theme), `system.doctor`, second instance refused, `--stop` removes socket and `studio.json`.

## Contract issues

See `docs/design/10-requests-WP2.md`.
