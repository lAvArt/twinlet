# Marketplace submission — SUBMITTED 2026-12-06 as omacom/omarchy-plugin-marketplace#17059

Needs the owner's explicit approval of this exact text before anyone opens the issue (07-work-packages.md,
"Publication"). Prerequisites first: the name/trademark check (CR6, decision 9), the public repository, a published
release whose assets match the committed `runtime.lock.json`, a fresh install from GitHub after publishing, the hardware
acceptance, and three outside installs (docs/qa/outside-installs.md; 0 of 3 so far).

---

### Repository URL

https://github.com/lAvArt/twinlet

### Category

Developer Tools

### Tags

AI, Bar, Quickshell

### Suggest a missing tag

Hardware

### Maintainer notes

Twinlet connects maker hardware (Arduino, ESP32/ESP8266, Raspberry Pi) and simulated devices to the desktop: a bar
widget and panel with a serial monitor, a local studio with a 3D map, and an MCP server so a coding agent can build and
check its own IoT work. Everything runs locally; no account, no keys, no analytics.

The plugin folder holds QML, a few shell scripts and the sources; nothing is built or written inside it at run time.
On **Set up** (a click in the panel, never automatic) `bin/twinlet-bootstrap` downloads one static binary from this
repository's GitHub release, checks its SHA-256 and size against `runtime.lock.json` in the plugin, and only then
unpacks it under `~/.local/share/twinlet` and writes a `~/.local/bin/twinlet` launcher (it never replaces a file it did
not write). No sudo, no system service, no package manager. One optional privileged step: **Allow USB access** shows
the system's own `pkexec` prompt to install one udev rule (`/etc/udev/rules.d/70-twinlet-serial.rules`); it is offered
only when a USB serial port is not usable, and `twinlet doctor` prints the one command that removes it.

Network: only on request (map areas from Overpass, place search from Nominatim, board support through arduino-cli
after approval, the runtime and the board catalogue from this repository). The README lists every connection.
Hardware-changing actions (flashing, commands to real devices, serial writes) need a person's approval in the panel,
the studio or a desktop notification; agents cannot approve their own requests.

Tested in an isolated HOME on Omarchy 4.0.0.alpha: `omarchy plugin validate` on a clean export; install, bootstrap,
daemon, simulated devices, studio and the MCP journey (docs/qa/REPORT.md). A fresh install from this GitHub repository
and its published v0.1.0 release (clone, `omarchy plugin validate`, Set up, checksum, install) was verified in an isolated HOME. Ready-made runtime for x86_64 only; aarch64 builds from source.
Real hardware so far: an ESP32-C6 flashed over USB and read in the serial monitor; ESP32, ESP8266 and AVR templates are
compile-checked in CI. Removal: `omarchy plugin remove` stops the daemon; the README lists the three folders and the
launcher to delete.

### Submission checklist

- [ ] The repository is public and contains installation and removal instructions.
- [ ] I have documented the plugin license and any external dependencies.
- [ ] I confirm that I own or have permission to submit this plugin and its preview assets.
- [ ] The plugin does not overwrite user configuration without explicit consent.
- [ ] I understand that approval is for listing and is not a security review.
