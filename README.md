<h1 align="center">Twinlet</h1>

<p align="center">
  <strong>Plug in a microcontroller, watch it talk, flash it, and see it on a 3D map of where it really is.</strong><br>
  For you and your coding agent. Local, free, no account.
</p>

<p align="center">
  <a href="https://github.com/lAvArt/twinlet/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/lAvArt/twinlet/actions/workflows/ci.yml/badge.svg"></a>
  <br>
  <a href="LICENSE">MIT licence</a> ·
  <a href="https://github.com/lAvArt/twinlet/releases/latest">Latest release (v0.1.1)</a> ·
  Omarchy plugin <code>io.github.lavart.twinlet</code>
</p>

<p align="center">
  Free and open source. Powered by <a href="https://twinise.com/?utm_source=twinlet&amp;utm_medium=oss&amp;utm_campaign=powered-by&amp;utm_content=readme-top">Twinise</a> · A Twinise open-source project.<br>
  It runs entirely on your computer and does not connect to Twinise or anyone else.
</p>

<p align="center">
  <img src="docs/img/hero.png" alt="The Twinlet studio: a 3D OpenStreetMap city with device markers showing live readings, the device list on the left and the inspector on the right" width="900">
</p>

## Why

Working with maker hardware means juggling a serial terminal, the Arduino IDE, a notes file of which board is where,
and an agent that cannot see any of it. Twinlet puts the board, its output, its firmware and its place in the world
in one local studio, and gives your coding agent the same view through MCP. The agent can build and check its own
work; anything that touches real hardware waits for your approval.

## What you get

| | |
| --- | --- |
| **A 3D map of where devices really are** | OpenStreetMap buildings in 3D, devices as markers with their latest value, and *contexts*: named regions that group devices and show their average. |
| **Place search and home** | Search for a town or street, go there, and download the map around it. The first map you download becomes home; the Home button takes you back. |
| **USB serial monitor** | Lists boards by adapter chip and a board guess, opens them without a reset, and follows a board through restarts and uploads. |
| **Compile and flash from the studio** | A sketch editor with templates. Compile and flash with `arduino-cli`, over the same cable the monitor uses. |
| **Device manager** | Add, adopt, rename, place and remove devices. A board that prints `temp=21.4` becomes a device without new firmware. |
| **Built-in simulators** | Blink, climate, door, power and motion devices that behave like real ones. No hardware needed to start. |
| **An MCP server for coding agents** | 78 tools, so an agent can read ports, write sketches, flash, place devices and verify the result. Hardware-changing actions need your approval. |
| **Local only** | No account, no keys, no analytics. It connects to the internet only when you ask; see [Privacy and network](#privacy-and-network). |

<p align="center">
  <img src="docs/img/search.png" alt="Place search open over the map with three results, each with Go there and Download map here, and the Home button beside it" width="49%">
  <img src="docs/img/serial.png" alt="The serial monitor drawer streaming lines from a board on USB, with the port, adapter chip and board shown above" width="49%">
</p>

## Install

### On Omarchy

Paste this in a terminal (it is the command the Omarchy plugin marketplace shows):

```
omarchy plugin add https://github.com/lAvArt/twinlet --enable
```

Click the Twinlet mark in the bar and press **Set up**. Twinlet downloads its runtime (one file, about 9 MB) from
this repository's GitHub releases, checks it against the SHA-256 written in the plugin, and only then installs it.
That is the whole installation. **Set up** uses `jq`, `curl`, `tar` and GNU coreutils, all part of Omarchy.

### On any Linux (x86_64)

The runtime is one static binary with no dependencies. Download it, check it, run it:

```
v=0.1.1
curl -LO https://github.com/lAvArt/twinlet/releases/download/v$v/twinlet-$v-x86_64-linux-musl.tar.gz
curl -LO https://github.com/lAvArt/twinlet/releases/download/v$v/SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS       # must print "OK"; the same hash is pinned in runtime.lock.json
tar -xzf twinlet-$v-x86_64-linux-musl.tar.gz
install -Dm755 twinlet ~/.local/bin/twinlet
twinlet studio                                 # opens the studio in your default browser
```

Without Omarchy there is no bar widget or panel, and the studio uses its built-in colours instead of your desktop
theme. Everything else (the studio, the serial monitor, simulators, the agent tools, the command line) is the same.

### Updating

```
omarchy plugin update io.github.lavart.twinlet
omarchy restart shell
```

Then press **Update** in the Twinlet panel to install the new runtime. The shell restart is needed because the
plugin stays loaded (`keepLoaded` in `manifest.json`), so the old version runs until the shell starts again.

### aarch64 (ARM64)

The ready-made runtime is for **x86_64** only. On aarch64, **Set up** says there is no ready-made build; if Rust
(`cargo`) and a C compiler (`cc`) are installed, it offers **Build it here**, which runs
`bin/twinlet-bootstrap --from-source`. Without Omarchy, run `cargo build --release --locked -p twinlet` in a clone
of this repository, or `bin/twinlet-bootstrap --from-source`, which installs the result the same way as **Set up**.

## Quick start: three minutes to a device on the map

1. Open the panel and choose **Try a simulated device**, or in the studio (`twinlet studio`, or **Open studio** in
   the panel) press **New simulated device**. A simulated climate sensor starts reporting temperature and humidity.
2. Select it, press `P` and click the map. It is now a marker with its latest value.
3. Press `C`, click the corners of a room or a garden, press `Enter`, name it. That region is a *context*: the
   inspector shows the devices inside and their average.
4. Write a rule as one sentence: "When **average** **temp** over **5** min is **above** **28**, for **1** min, tell
   me." When it triggers you get a desktop notification and the context's outline shows `!`.

No map yet? Press `Ctrl+F`, search for a place, and choose **Go there** (moves the camera, downloads nothing) or
**Download map here** (asks for your approval and a size first). The bundled demo, a part of Newcastle upon Tyne
with four recorded air-quality sensors replayed, works with no network: see [Demo data](#demo-data).

## Flash a board

Plug in a board with a data cable. The **Serial** tab of the panel, and the studio's serial drawer (`L`), list it by
adapter chip and a board guess, and open it without resetting the board.

<p align="center">
  <img src="docs/img/flash.png" alt="The studio's sketch editor with the blink-report template, a successful compile for an ESP32-C6, and the board back online after flashing" width="900">
</p>

1. Open the sketch editor (`E`) and create a sketch from a template. `blink-report` is the place to start.
2. **Compile** (`Ctrl+B`) for the chosen board. Nothing is sent to the board.
3. **Flash** (`Ctrl+U`). Twinlet asks you first. The monitor says "released for upload", the board restarts, and the
   monitor carries on when it comes back with the new build.

Twinlet builds with `arduino-cli`. If you have it, Twinlet uses yours; if not, it asks before downloading it.

**What has been tested.** Version 0.1.0 has been tried on very little real hardware. In detail (from
[`docs/qa/REPORT.md`](docs/qa/REPORT.md)):

| | Boards and features |
| --- | --- |
| Tested on hardware | ESP32-C6: flashing over USB and the serial monitor, only |
| Compile-checked in CI | The `blink-report` and `print-values` templates for ESP32 (also ESP32-S3 and ESP32-C6), ESP8266 (NodeMCU v2) and AVR (Arduino Uno). Compiles, not runs on a board |
| Untested | Raspberry Pi Pico / RP2040 (not compiled either); Wi-Fi join and mDNS on real hardware; ESP8266 mDNS; every other board on real hardware |

If you try a board, a [board report](https://github.com/lAvArt/twinlet/issues) helps a lot.

<details>
<summary><strong>More on the serial monitor</strong>: board guessing, adopting a board, auto-open, USB permission</summary>

- **Which board?** Some USB chips are the same on several boards (Espressif's built-in USB is identical on ESP32-S3,
  C3, C6 and H2). Twinlet says so and asks once, or reads the board's own start-up message when it has seen one.
- **Make this a device:** a board that prints lines such as `temp=21.4 hum=40` becomes a device on the map without
  changing its firmware. Twinlet shows how it will read the lines before you confirm.
- **Opens by itself:** a board you have registered is opened when it is plugged in (also when Twinlet starts),
  without restarting it. Close it and it stays closed until you open it again. To turn this off, add to
  `~/.config/twinlet/config.toml`:

  ```toml
  [serial]
  auto_open = false          # for every board

  [serial.devices.bench-board]
  auto_open = false          # or only for this one
  lines = "keep"             # DTR/RTS after opening: auto (default), keep, assert or release
  ```

  If a board stays silent, Twinlet says so ("no answer from the board") and keeps listening; pressing its reset
  button usually brings it back.
- **USB permission:** if Linux does not yet let you open serial ports, the panel offers **Allow USB access**: one
  password prompt that adds one udev rule ([what it changes](#your-system)). If your ports
  already work, you never see it.

</details>

## Ask your agent

Twinlet is an MCP server. Add it to your agent:

```
claude mcp add twinlet -- twinlet mcp
```

Any MCP client that can start a command works the same way (`command: twinlet`, `args: ["mcp"]`, stdio).
`twinlet skill install` also writes a short skill for Claude Code that points at the Twinlet guide. Then ask in
plain words:

> List my serial ports and tell me what the board on USB is printing. Then flash blink-report to it and check it
> comes back.

Reading is free. Anything that changes a real device (flashing, sending a command, writing to a serial port,
restarting a board) comes back as an **approval request**: you see what will happen and press Approve on the
desktop. An agent cannot approve its own request. Simulated devices never need approval. Every tool is also a
command (`twinlet <noun> <verb> --json`, see `twinlet --help`). The rules for agents are in [`AGENTS.md`](AGENTS.md).

**A bigger prompt to try.** [`docs/prompts/newcastle-city-demo.md`](docs/prompts/newcastle-city-demo.md) asks your
agent to build a city-wide workspace from real, recorded Newcastle Urban Observatory readings (tens of sensors,
grouped by neighbourhood, replayed), using only Twinlet's tools. It is a community recipe, not part of Twinlet:
Twinlet ships only the small offline demo, and the agent downloads the public data itself, after asking you.

## Privacy and network

| Twinlet connects to | When | Sends | Can be turned off |
| --- | --- | --- | --- |
| The Overpass API (public OpenStreetMap data server; address configurable) | Only when you or your agent download a map area | The rectangle's coordinates | Yes: `map.network = false`, or import a file |
| Nominatim (public OpenStreetMap place search) | Only when you or your agent search for a place | The search text | Yes: `map.geocoder = "off"` |
| This project's GitHub release page | When you press *Set up* or *Update* in the panel | A plain download request for the runtime (checked against a SHA-256 in the plugin before use) | It is the install; nothing is fetched without the click |
| The Arduino project's release page and the Arduino and board vendors' package servers, through `arduino-cli` | Only when you first build for a board family, after you approve | What a download of `arduino-cli` and a board package sends | Yes: do not install; an existing `arduino-cli` and installed cores are used as they are |
| This project's repository on GitHub (the board catalogue, `boards.json`) | Only when you or your agent ask for a newer board catalogue | A plain download request for the file and its SHA-256 | Yes: internet features off in Settings; the built-in catalogue keeps working |
| Devices on your own network or cable | When you connect them | The protocol in [`docs/design/02-protocols.md`](docs/design/02-protocols.md) | Yes: LAN listening is off by default |

Nothing else. No account, no keys, no analytics, no automatic update check, no crash reports. The studio page is
sealed to this computer (its content policy allows no other host). Loading or enabling the plugin contacts nothing.
The "Discover Twinise" link opens your browser only if you click it; it carries a campaign tag in the URL
(`utm_source=twinlet`) so the website can count arrivals, and nothing about you or your devices.

Device links on the local network are authenticated but not encrypted in this version: use it on networks you trust.

## What Twinlet is not

Twinlet is built for one desk: one computer, one person, tens of devices, a network you trust, and about a month of
history. It has no accounts, no remote access and no encryption on the local network. That is on purpose; it keeps
the whole thing understandable.

**Not yet:**

- macOS and Windows.
- A ready-made aarch64 (ARM64) runtime: build from source for now (see [aarch64](#aarch64-arm64)).
- Encryption for device links on the local network (use USB, SSH, or a network you trust).
- More than one computer or person sharing a workspace.
- Wider hardware testing: see [what has been tested](#flash-a-board).

## Your system

<details>
<summary><strong>Dependencies</strong>: everything is part of Omarchy or fetched after you agree</summary>

Everything Twinlet needs is either part of Omarchy or fetched by Twinlet itself, after you agree, with a checksum
check. No account, no key and no sign-in, for anything.

| Needed | Where it comes from | When |
| --- | --- | --- |
| `quickshell` (the Omarchy shell), `jq`, `curl`, `tar`, GNU coreutils (`sha256sum`, `stat`, `od`, `mktemp`) | Part of Omarchy | Always (plugin only) |
| Rust (`cargo`) and a C compiler (`cc`) | Your own install (for example `mise use -g rust` and `gcc`) | Only for **Build it here** (`--from-source`), for example on aarch64 |
| A Chromium-based browser | Part of Omarchy (`chromium`); on other systems, any browser for `twinlet studio` | To show the studio |
| `pkexec` and `udevadm` | Part of Omarchy | Only if you press **Allow USB access** |
| The Twinlet runtime, about 9 MB | This repository's GitHub releases, checked against `runtime.lock.json` | When you press **Set up** or **Update** |
| `arduino-cli`, about 25 MB | Your own copy if installed; otherwise Arduino's GitHub release, checked against `runtime.lock.json` | Only when you first build a sketch, after you approve |
| Board support (for example ESP32, about 350 MB) | The Arduino and board vendors' package servers, through `arduino-cli` | Only when you first build for that board family, after you approve |

</details>

<details>
<summary><strong>What it changes on your system</strong></summary>

- `~/.config/omarchy/plugins/io.github.lavart.twinlet/`: the plugin itself (Omarchy puts it there; Twinlet never
  writes into it).
- `~/.local/share/twinlet/`, `~/.cache/twinlet/`, `~/.local/state/twinlet/`: the runtime, your data, caches and logs.
- `~/.local/bin/twinlet`: the command for agents and terminals.
- Only if you press **Allow USB access** and enter your password: `/etc/udev/rules.d/70-twinlet-serial.rules`, which
  lets the person sitting at this computer use USB serial adapters and boards.

Twinlet does not overwrite user configuration without explicit consent. Nothing in your Omarchy or Hyprland
configuration is modified, apart from the bar-widget entry that `omarchy plugin add --enable` itself writes. No
system service, no `sudo`, no package manager.

</details>

<details>
<summary><strong>Removing</strong></summary>

```
omarchy plugin remove io.github.lavart.twinlet
rm -rf ~/.local/share/twinlet ~/.cache/twinlet ~/.local/state/twinlet ~/.local/bin/twinlet
# only if you allowed USB access:
pkexec sh -c 'rm -f /etc/udev/rules.d/70-twinlet-serial.rules && udevadm control --reload && udevadm trigger --subsystem-match=tty'
```

Removing the plugin stops the Twinlet service. `twinlet doctor` also prints the last command.

</details>

## Demo data

Map data © OpenStreetMap contributors, under the Open Database Licence
([openstreetmap.org/copyright](https://www.openstreetmap.org/copyright)). Public sensor data © Newcastle University,
Urban Observatory, CC BY 4.0, recorded 30 November 2026 and replayed on this computer (dataset: James, PM; Dawson, RJ;
Harris, N; Joncyzk, J (2014), *Urban Observatory Environment*, Newcastle University, doi:10.17634/154300-19). The
studio marks the demo with "Demo: recorded public data, replayed. Not live."
Twinlet and Twinise are not affiliated with or endorsed by Newcastle University or the Urban Observatory.
Full notices: [`demo/NOTICE`](demo/NOTICE).

## Support

Twinlet is a small open-source project maintained by lAvArt Studio with the support of Twinise. Bug reports and
board reports are welcome in [GitHub issues](https://github.com/lAvArt/twinlet/issues); please use the templates,
which ask for `twinlet doctor` output and your board. Help is best effort: there is no guaranteed response time, and
problems with a board we do not have may take a while or need your help to reproduce. Please report security
problems privately through the repository's **Security** tab ("Report a vulnerability"), not in a public issue.

## Working on Twinlet

Five nouns: a **device** reports **metrics** and accepts **commands**; a **context** is a named region of space with
devices in it; a **rule** is one condition over one metric of a device or a context. Devices, plus the place they
are in, plus the contexts that group them: a small digital twin of your desk.

- Design: [`docs/design/`](docs/design/00-overview.md), with the data model in
  [`04-data-model.md`](docs/design/04-data-model.md) and the device protocol in
  [`02-protocols.md`](docs/design/02-protocols.md).
- Machine-readable interfaces: [`contracts/`](contracts/README.md).
- `dev/build` and `dev/test` build and test everything without network access.
- Agents working on the code: start with [`AGENTS.md`](AGENTS.md).

## Licence

MIT, see [`LICENSE`](LICENSE). Copyright (c) 2026 Twinise and LAS Leicester Ltd. Third-party components and data:
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). What the MIT licence does not cover is listed in
[`NOTICE`](NOTICE):
The Twinise name and logo are trademarks of their owner and are not covered by the MIT licence, and OpenStreetMap
data stays under the Open Database Licence.

---

<p align="center">
  <img src="assets/brand/powered-by-twinise-strip.svg" alt="Powered by Twinise" width="600">
</p>

<p align="center">
  <strong>Powered by Twinise</strong><br>
  Twinlet is built and maintained with the support of Twinise. It runs entirely on your computer and does not connect to Twinise or anyone else.<br>
  <a href="https://twinise.com/?utm_source=twinlet&amp;utm_medium=oss&amp;utm_campaign=powered-by&amp;utm_content=readme-footer">Discover what Twinise can do at full scale →</a>
</p>
