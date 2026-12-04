# 10 · Requests from the ninth UI pass (device management, 2026-12-04)

The device manager, the Add-a-device wizard and the Settings tab (`docs/design/11-studio-ia.md` § 12). `contracts/`
was not touched; each row says what the studio does today instead. "Next daemon update" in the studio means one of
these rows.

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| D1 | WP0/WP1 (`device.update`) | `kind` (`arduino` / `linux` / `other`): change a device's type after it was added | Type is shown as a labelled choice, disabled after creation ("set when the device was added"); the wizard sets it with `device.add` |
| D2 | WP0/WP1 (`device.update`) | `bridge` (`Bridge` or null): change how a USB board's lines are read (Twinlet protocol, plain `name=value`, auto, csv columns) without adopting it again | Protocol is shown from `Device.bridge` and disabled; the wizard's USB path sets it with `serial.adopt {bridge}` |
| D3 | WP0/WP3 (`$defs/Transport` serial, `serial.open`) | `data_bits` (5–8), `parity` (none/even/odd), `stop_bits` (1/2), `flow` (none/rts_cts/xon_xoff), `encoding` (utf-8/latin-1) kept on the device and used whenever the port is opened | Shown with their fixed values today (8, None, 1, None, UTF-8), disabled with "coming with the next daemon update" |
| D4 | WP0/WP3 (step 3 of this series) | `serial.auto_open` per device (or per adapter): the daemon opens the port when the board is plugged in | The preference is kept in this browser (`twinlet.devices.prefs[id].auto_open`) and shown as "used after the next daemon update"; nothing opens a port on its own today |
| D5 | WP0/WP1 (`$defs/Transport` serial) | `line_ending` and `reset_on_open` kept on the device, so the panel, agents and every studio window agree | Kept in this browser; the studio's monitor sends with that ending, and opens with `reset: true` (through the approval path) when "Reset on open" is on |
| D6 | WP0/WP1 (`methods.json`) | `device.reject {device_id, block?: bool}` (guarded): turn a pending LAN device away (and optionally refuse its uid for a while) | *Not now* hides it in this browser until it connects again; it stays pending in the daemon until it disconnects |
| D7 | WP0/WP1 (`methods.json`) | `device.repair {device_id}` (guarded): issue a new pairing key (the old one stops working), for a board that was reflashed or lost its key | *Re-pair* is shown disabled; today: remove the device and add it again, then flash the starter sketch |
| D8 | WP0/WP3 (`methods.json`) | `board.catalog {query?, family?}` (read): the catalogue the daemon uses (revision, boards with fqbn, name, chip, USB ids, native USB), including a newer one from `board.catalog_update` | The studio ships a copy (`studio/catalogue/boards.json`, generated from `crates/twinlet-serial/data/boards.json` by `studio/tools/boards-data.mjs`, kept equal by `test/boards.test.js`); a catalogue updated at run time is not seen by the picker (the port's own `candidates` are) |
| D9 | WP0/WP5 (`studio.open`) | `view: "devices"` with `device_id` and `tab` (`settings`, `history`), so the panel and agents can open the manager on a device | The panel opens the studio on the device (`studio.open {device_id}`); the person presses D or uses ⋮ *Device settings…* |
| D10 | WP0/WP1 (`$defs/Device`) | `contexts: [{context_id, via}]` on each device in `device.list`, so the manager's Contexts column and filter need no `context.show` per context | The studio calls `context.show` for every context on load and on `context.changed` (`ui/contexts.js`) |
| D11 | WP0/WP1 (`$defs/Device`) | `first_seen` for pending devices (when it first connected), and `peer` on pending devices' `tcp` transport | The pending band shows `last_seen` and the transport's `peer` when present |
| D12 | WP0/WP1 (`methods.json`) | `device.update_many {device_ids, add_tags?, remove_tags?}`: one call for the bulk Tags action, atomic | One `device.update {tags}` per device; failures are counted and those rows stay checked |
