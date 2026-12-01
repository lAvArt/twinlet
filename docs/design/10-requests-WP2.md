# 10 · Requests from WP2 (daemon)

Changes WP2 needs in areas it does not own. Each is worked around in the daemon today.

| # | To | Request | Why | Workaround now |
| --- | --- | --- | --- | --- |
| R1 | WP0/WP9 (`defs.schema.json` `EventType`) | Add `auth_failed` | `02` says a wrong pairing proof raises an `AUTH_FAILED` event; the enum has no such type | A `link` log line on the device with the `AUTH_FAILED` message, plus a daemon log warning |
| R2 | WP0/WP9 (`errors.json`) | Add `NOT_ALLOWED` ("Only a person can do this in the Twinlet panel or studio.") | `approval.decide` / `wifi.set` from an agent need a precise code | `UNSUPPORTED` with that sentence |
| R3 | WP0/WP9 (`methods.json`) | A human-only `settings.set` (approval mode, LAN, network features, rendering) | `05` lets the studio change these; no method exists | Only `config.toml` and `link.set_lan` |
| R4 | WP0/WP9 (`Config`) | `studio.rendering = "software"` | `01` adds `--use-angle=swiftshader` from it | Not implemented |
| R5 | WP0/WP9 (`project.json` `studio.auth`), WP4/WP8 | CSP: also `worker-src 'self' blob:; img-src 'self' data: blob:` | MapLibre uses blob workers and data/blob images; the exact contract CSP may block them | Daemon sends exactly `default-src 'self'; connect-src 'self'` |
| R6 | WP3 | `board.identify`: "the daemon supplies the monitor ring" has no interface; both serial and forge are WP3, so share the ring inside WP3 | | Daemon gates `probe: reset` and forwards params unchanged |
| R7 | WP3 | `serial.adopt` result `device`: return at least `{id}`; the daemon replaces `device` with its registry view after the bridge session registered it | The serial crate cannot read the registry | Implemented in the daemon |
| R8 | WP6 | Accept the pairing key from an environment variable as well as `--key` | Command lines are visible to other local users | `--key` only when loopback must authenticate |
| R9 | WP0/WP9 | Say whether `challenge.host` is always sent (`session-basic` has it, `session-pairing` does not) | Byte-for-byte replay | Configurable; production sends the host name |
| R10 | WP3 | For `Bridge` sessions, ignore host lines other than `cmd` (the daemon sends `challenge`, `welcome`, `ping`, `cfg` as on any session) | | — |
| R11 | WP9 | Wire real services into `twinlet_daemon::main` and add `twinlet-serial/forge/geo` as daemon dependencies | Parallel packages | `DaemonOptions::services` is empty in `main` |
