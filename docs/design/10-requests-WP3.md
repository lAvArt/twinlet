# 10 · Requests from WP3 (serial monitor and toolchain)

Changes WP3 needs in areas it does not own. Each is worked around in `crates/twinlet-serial` /
`crates/twinlet-forge` today. Details: `crates/twinlet-serial/HANDOFF.md`.

| # | To | Request | Why | Workaround now |
| --- | --- | --- | --- | --- |
| R1 | WP0/WP9 (`methods.json`, `mcp/tools.json`) | Add `board.catalog_update` (owner `forge`, safety `network`, params `{url?, sha256?}`, result `{revision_before, revision_fetched, updated, boards, sha256, message}`) and MCP tool `board_catalog_update` | Owner decision 4: "an update command/MCP tool fetches a newer catalogue from the project repo, checksum verified" | `twinlet forge catalog update [--url U] [--sha256 H]` and `twinlet_forge::fetch::catalog_update` |
| R2 | WP0/WP9 (`project.json` `urls`) | Add `boards_catalog: "https://github.com/lAvArt/twinlet/raw/main/crates/twinlet-serial/data/boards.json"` (the `.sha256` sits next to it) | Network disclosure and the branding/host-name check list every URL | Constant `twinlet_forge::fetch::CATALOG_URL` |
| R3 | WP0/WP9 (`project.json` `serial.chips`/`rom_banners`) | Point to `boards.json` as the source of board knowledge (or keep the table as the minimum it must contain) | Two tables drift; the catalogue is updatable, the contract is not | A test checks that every contract row and banner is recognised by the catalogue |
| R4 | WP0/WP9 (`errors.json`) | Add `CONFLICT` ("{path} changed since it was read.") for `sketch.write` `if_sha256` | No precise code | `INVALID_PARAMS` + `details.current_sha256` |
| R5 | WP0/WP9 (`04-data-model.md`) | Python sketch main file is `agent.py`, not `main.py` | WP6 templates and the default SSH command use `agent.py` | `agent.py` used |
| R6 | WP0/WP9 (`errors.json`) | `BOARD_AMBIGUOUS` message without a port ("The selected board could be any of: …") | `sketch_compile` without a device has no port | `port` = "(no port chosen)" |
| R7 | WP2 | Pass `board` to forge's `sketch.compile` when the caller gave only `device_id` | Forge cannot read the registry | `BOARD_AMBIGUOUS` when no board is known |
| R8 | WP2 | Wire `twinlet_serial::service` (also as `PortLease` for forge), call `start` once, append `SerialService::doctor_checks()` to `system.doctor`, honour `serial.auto_adopt`/`reset_on_open` by passing `adopt`/`reset` to `serial.open` | Parallel packages | — |
| R9 | WP1/WP9 (`Cargo.toml`, `Cargo.lock`) | Add `regex = "1.13.2"` to `[workspace.dependencies]`; regenerate the lock (WP3 dropped `serialport`, `futures-util`, `thiserror` from twinlet-serial; forge gained `twinlet-serial`, `toml_edit`, `regex`, dev `nix`) | `Bridge.ignore` is a regular expression; compiler-output patterns | `regex` declared directly in both crates (already in the lock and the offline cache); `Cargo.lock` working-tree change left uncommitted |
| R10 | WP7 / WP9 | Start the daemon with `TWINLET_RUNTIME_LOCK=<plugin folder>/runtime.lock.json` | Forge otherwise looks only in `$XDG_CONFIG_HOME/omarchy/plugins/io.github.lavart.twinlet/` | That default path |
| R11 | WP5 | `twinlet doctor` should print the serial checks; `serial.udev_rule` carries the exact `serial.revoke_command` (WP7 request 10) | Removal must be one shown command | In `SerialService::doctor_checks()` |

Answers to requests addressed to WP3:

- WP2 R6 (`board.identify` ring): done inside WP3; forge reaches the broker through the `PortLease` it is given
  (`twinlet_serial::broker_of`).
- WP2 R7 (`serial.adopt` device): a full best-effort `Device` is returned; replacing it is fine.
- WP2 R10 (bridge sessions): host lines are never written to the board except command templates; `challenge` is
  answered with the synthesised `hello` (the daemon's phase 1 waits for it), `welcome` is recorded, `ping` →
  `pong`, `cfg` → `ack ok`.
- WP6 1–7: followed (`<id>.ino` renamed to the sketch id, whole folder copied, shell-style globs, `--library` with a
  cached copy of the embedded library, `#pragma once`, `config.json` keys, `agent.py`).
- WP7 7: `arduino_cli.artifacts[<arch>]` read; a 64-zero `sha256` means "not pinned yet".
