# Twinlet

IoT on the fly, on Omarchy: plug in an Arduino, ESP32 or Raspberry Pi (or simulate one), watch it in a serial
monitor, see it on a 3D map of where it really is, group devices into spaces, and drive all of it from your agent.

Free and open source. Powered by [Twinise](https://twinise.com).

> **Status: design only.** Nothing below is built yet. The design is in [`docs/design/`](docs/design/00-overview.md)
> and the machine-readable interfaces are in [`contracts/`](contracts/README.md). Sections marked *(to write)* are
> filled in by the implementation, from what passes its acceptance tests.

<!-- hero: a map snapshot of the demo, made-up devices, default accent -->

## Install

Copy this line (it is the command the Omarchy plugin marketplace shows) and paste it in a terminal:

```
omarchy plugin add https://github.com/<owner>/twinlet --enable
```

Then click the Twinlet mark in the bar and press **Set up**. That is the whole installation.

## Three minutes to a device on the map *(to write)*

## A board on USB: the serial monitor *(to write)*

## Ask your agent *(to write)*

```
claude mcp add twinlet -- twinlet mcp
```

## What it is made of

Devices + space + context = a digital twin. Five nouns: **device**, **metric**, **command**, **context**, **rule**.
See [`docs/design/04-data-model.md`](docs/design/04-data-model.md).

## Dependencies

Everything Twinlet needs is either part of Omarchy (the shell, a Chromium-based browser, `curl`) or fetched by
Twinlet itself, after you agree, with a checksum check: its own runtime (one file), and for real boards the Arduino
build tool and support for your board family. No account, no key, no sign-in, for anything. *(sizes to write)*

## What it changes on your system

- `~/.config/omarchy/plugins/<id>/` — the plugin (never written to after install)
- `~/.local/share/twinlet/`, `~/.cache/twinlet/`, `~/.local/state/twinlet/` — runtime, your data, caches, logs
- `~/.local/bin/twinlet` — the command for agents and terminals
- Only if you press **Allow USB access**, after your password: `/etc/udev/rules.d/70-twinlet-serial.rules`

Nothing in your Omarchy or Hyprland configuration is modified.

## Removing

```
omarchy plugin remove <id>
rm -rf ~/.local/share/twinlet ~/.cache/twinlet ~/.local/state/twinlet ~/.local/bin/twinlet
# only if you allowed USB access:
pkexec sh -c 'rm -f /etc/udev/rules.d/70-twinlet-serial.rules && udevadm control --reload && udevadm trigger --subsystem-match=tty'
```

## Private by construction

| Twinlet connects to | When | Sends | Can be turned off |
| --- | --- | --- | --- |
| This project's GitHub release page | When you press *Set up* or *Update* | A plain download request for the runtime | It is the install; nothing is fetched without the click |
| The Overpass API (public OpenStreetMap data) | Only when you or your agent download a map area | The rectangle's coordinates | Yes |
| Nominatim (public OpenStreetMap place search) | Only when you or your agent search for a place | The search text | Yes |
| The Arduino project's and board vendors' download servers | Only when you first build for a board family, after you approve | A download request | Yes |
| Devices on your own cable or network | When you connect them | [The device protocol](docs/design/02-protocols.md) | LAN listening is off by default |

Nothing else. No account, no analytics, no automatic update check, no crash reports. Device links on the LAN are
authenticated but not encrypted in this version: use it on networks you trust.

## Licence

MIT, see [`LICENSE`](LICENSE). Map data © OpenStreetMap contributors (ODbL). The Twinise name and logo are
trademarks of their owner and are not covered by the MIT licence.

---

<img src="assets/brand/twinise-logo-white.png" alt="Twinise" width="48">

**Powered by Twinise**

Twinlet is built and maintained with the support of Twinise. It runs entirely on your computer and does not
connect to Twinise or anyone else.

[Discover what Twinise can do at full scale →](https://twinise.com)
