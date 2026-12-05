# 00 · Overview

Status: design, 2026-12-01. Nothing is built yet. Facts marked **(verified)** were checked on the target machine
on that date; see `01-architecture.md` § Ground truth.

## Name

**Twinlet** — a small twin. The plugin's name, its runtime binary and its command are all `twinlet`.

Checked 2026-12-01: no GitHub repository named `twinlet` (`gh search repos twinlet --match name` returned nothing),
and the name is free on the AUR, npm, PyPI and crates.io. Rejected: `mapduino` (Arduino trademark), `twinkit`,
`tinytwin`, `twinbench`, `fieldkit`, `siteline`, `outpost`, `locus` (all taken, several by large projects).

## Vision

IoT development on the fly, on an Omarchy desktop, installed by pasting one line from the plugin marketplace.
Plug in a board or start a simulated one, watch it in a serial monitor, see it report on a
3D map of the real place it sits in, group devices into a region of space, and watch that region as one thing.
The intended way to do all of it is to ask your coding agent; every screen is also usable by hand.

The idea it teaches, with nothing but ordinary maker parts:

> **devices + space + context = a digital twin**

Twinlet is free, MIT-licensed, local-only software. It has no account, no cloud, no keys and no analytics.

## Who it is for

| Persona | Starts with | Wants | Must never need |
| --- | --- | --- | --- |
| **Curious beginner** | No hardware, or one ESP32 from a starter kit | To see something work in minutes and understand why | To know what a broker, FQBN or baud rate is |
| **Maker** | A drawer of Arduino/ESP boards, a Raspberry Pi | Sensors around the home or workshop on one map, with simple rules | A cloud account or a YAML stack |
| **Agent-first developer** | Claude Code, Codex or another MCP client | To say "put a temperature sensor on my desk and warn me above 28 °C" and review the result | To click through a GUI |
| **Teacher / workshop lead** | A room of mixed laptops and boards | A repeatable exercise that works offline | Internet on the day |

## User journeys

### A. Paste the link → a device on the map, no hardware (target: under 3 minutes)

1. Copy the install command from the marketplace listing and paste it in a terminal:
   `omarchy plugin add https://github.com/<owner>/twinlet --enable`. Nothing else is installed by hand.
2. A Twinlet mark appears in the bar. Click it: the panel says **Set up Twinlet (one 9 MB download)**. One click;
   a progress bar; done.
3. The panel offers three doors: **Try a simulated device**, **Connect a board**, **Ask your agent**.
4. *Try a simulated device* starts the `blink` simulator. Within a second it is online in the panel with a live value.
5. **Open the map**: the studio window shows the bundled demo area (a few city blocks, no network needed) with
   the device as a marker. Press Space: the `led` command goes out, the acknowledgement comes back, the badge flips.
6. Twinlet suggests the next step in one sentence: draw a region around it (a Context) or move the map home.

### B. A real board over USB (the primary hardware path; target: under 10 minutes, mostly the first compile)

1. Plug the board in. The panel's **Serial** tab lists it by adapter chip and a guess at the board
   ("CH340 · probably an ESP32 or ESP8266 dev board").
2. Only if the port cannot be used yet: "Twinlet may not use USB ports yet" → **Allow USB access** → the system
   password prompt → it works at once, no log-out. (Skipped when access is already fine.) If the USB chip fits
   several boards, pick yours once: "ESP32-S3 · ESP32-C3 · ESP32-C6".
3. **Open** the port: whatever the board already prints scrolls by. If it prints values, **Make this a device**
   turns those lines into telemetry with no firmware change.
4. Or flash the starter sketch: **Flash blink-report** fetches the Arduino tool and board support if missing (one
   approval, with progress), releases the port, uploads, reopens it. The board says hello over the same cable and
   is online. No Wi-Fi, no network setup.
5. Open the map and click where the board sits. Wi-Fi, over-the-air updates and SSH boards are later, optional steps.

### C. Agent-driven (the intended path)

1. `claude mcp add twinlet -- twinlet mcp` (or the equivalent for another client). The panel shows this line.
2. User: "I have an ESP32 on USB with a DHT22 on pin 4. Put it on my desk at home and tell me if it gets too humid."
3. Agent: `system_status` → `guide` → `serial_ports` → `serial_open` → `serial_read` → `device_add` →
   `sketch_create` → `sketch_write` → `sketch_compile` (fix, repeat) → `sketch_flash` → *approval on the desktop* →
   `serial_read` (boot messages) → `telemetry_wait` →
   `map_search` / `map_fetch_area` → `device_place` → `context_create` → `rule_create` → `map_snapshot`.
4. The agent reports what it did, with the snapshot. The user approved exactly one thing: the flash.

### D. Test before touching hardware

Agent builds the context and rules against a simulated device (`sim_create`, `sim_inject` to force a value),
confirms the rule triggers and clears, and only then flashes the real board.

## Non-goals

- **Not a fleet platform.** Tens of devices on one LAN, one user, one machine. No multi-user, roles or remote access.
- **No cloud, account, sign-in, licence key or telemetry of any kind.** See `06-branding-marketing.md` § Network disclosure.
- **No firmware emulation.** The simulator imitates a device's behaviour on the protocol; it does not run AVR or ESP code.
- **No dashboards builder, no scripting language for rules.** One metric, one comparison, one hold time.
- **No indoor floor plans or BIM import.** Space is a polygon footprint plus a height range; own geometry comes as simple OBJ.
- **No security claims beyond a home or lab LAN.** v1 device links are authenticated, not encrypted (`02-protocols.md` § Threat model).
- **No MQTT broker in v1.** The device protocol is simpler than MQTT on purpose; an MQTT bridge is a possible later add-on.
- **No map tiles from third-party servers.** The basemap is drawn from cached OpenStreetMap vector data only.
- **Not an Arch package or a standalone app in v1.** It is one shell plugin the marketplace can install
  (`01-architecture.md` § Form factor). A packaged app can come later on the same runtime.
- **No protocol analyser.** The serial monitor shows text lines; it is not a logic analyser or binary decoder.

## Licence

**MIT** for all code and docs in the repository. Reasons: it matches Omarchy's own plugins and apps and the
marketplace's expectations (a root licence file), every runtime dependency is compatible (MapLibre GL JS
BSD-3-Clause, three.js MIT, Rust crates MIT/Apache-2.0; their notices ship in `THIRD_PARTY_NOTICES.md` and in the
studio's About), and a permissive licence removes any hesitation about reuse, which is the point of a marketing project.

Outside the MIT grant, stated in `NOTICE` (kept out of `LICENSE` so GitHub detects plain MIT) and `assets/brand/README.md`:

- the Twinise name and logo (trademarks of their owner, used with permission for attribution only);
- OpenStreetMap data, © OpenStreetMap contributors, ODbL 1.0, including the bundled demo area.

## Document map

| File | Answers |
| --- | --- |
| `01-architecture.md` | What runs, in which language, and why |
| `02-protocols.md` | How a device and the host talk |
| `03-mcp.md` | What an agent can do, and what needs a person |
| `04-data-model.md` | What is stored, where |
| `05-ux.md` | What a person sees |
| `06-branding-marketing.md` | How the project points at Twinise without exposing it |
| `07-work-packages.md` | Who builds what, in which order, and how it is checked |
| `../../contracts/` | The machine-readable version of all of the above. **Contracts win over prose.** |
