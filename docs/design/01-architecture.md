# 01 · Architecture

## Ground truth (verified on the target machine, 2026-12-01)

| Fact | Evidence | Consequence |
| --- | --- | --- |
| Omarchy 4.5.0, Quickshell 0.3.2, Qt 6.12.0 | `pacman -Q` | Plugin QML targets this shell |
| A shell plugin is a **git repository whose root holds `manifest.json`**; `omarchy plugin add <git-url> [--enable]` clones it to `~/.config/omarchy/plugins/<id>/`, runs `omarchy plugin validate` (schemaVersion 1; `id name version kinds entryPoints`; entry points relative and present; kinds `bar bar-widget menu overlay panel service` each need their entry point; **no symlinks**; id not `omarchy.*`), then rescans | `omarchy-plugin-add`, `omarchy-plugin-validate` sources | The repository root **is** the plugin |
| The marketplace lists a plugin by repository URL and shows the generated standard install command; it requires a root README with install and removal instructions, a root licence, documented external dependencies, optional root `preview.png`, a permanent unique id, and the statement "does not overwrite user configuration without explicit consent" | marketplace `SUBMISSION.md` | README and behaviour are shaped by these |
| The marketplace's Automated Security Baseline statically scans the exact commit (≤ 1,000 relevant files, ≤ 512 KiB per text file, ≤ 8 MiB total). **Findings:** download piped or saved-then-executed *without verification*, unpinned external git builds, dangerous `NOPASSWD` sudoers, privileged process control from `/tmp` PID files. **Review capabilities** (not findings): `installer`, `package-manager`, `privilege` (any `sudo`/`pkexec`), `remote-build`, `bundled-executable-binary`, `service-management` (`systemctl`, unit files), `sudoers-modification` | marketplace `SECURITY.md` | Downloads are checksum-pinned; no sudoers, no systemd units, no package manager calls; one `pkexec` use is declared and will need maintainer review |
| Omarchy base packages include `quickshell`, `qt6-base/-declarative/-svg/-wayland/-multimedia`, **`chromium`**, `mise-bin`, `base-devel`, `avahi`, `nss-mdns`, `jq`, `gum`, `socat`, `unzip`; `curl`, `sha256sum`, `pkexec`, `udevadm`, `notify-send` are present. **Not in base:** Rust, Node, `qt6-webengine` (present here only as a dependency of an input method), `qt6-quick3d`, `arduino-cli`, `usbutils` (`lsusb` is absent), `mosquitto` | `omarchy-base.packages`, `pacman -Qi`, `command -v` | The runtime must be self-contained; the 3D view can rely on Chromium but not on WebEngine or Qt Quick 3D |
| Headless Chromium 158 renders WebGL 2 (`ANGLE … SwiftShader`) and writes a screenshot | `chromium --headless --screenshot` test | Map snapshots and studio tests need no display and no GPU |
| `omarchy-launch-webapp <url>` opens a URL as an app window in a Chromium-based browser and explains itself if none is installed | script source | Omarchy-native way to show a web UI |
| Quickshell provides `Process`, `Socket`, `SocketServer`, `SplitParser`, `StdioCollector`, `IpcHandler`, `FileView` | `quickshell-io.qmltypes`, existing plugins | Plugin QML can run the bootstrap, start the daemon and speak JSON-RPC on a Unix socket without helpers |
| **Serial, general:** the user is not in `uucp`; kernel modules `ch341`, `cp210x`, `ftdi_sio`, `cdc_acm`, `pl2303` are available; udev has `60-serial.rules`, `70-uaccess.rules`, `73-seat-late.rules`; ModemManager and brltty are not installed | `id`, `modinfo`, `ls /usr/lib/udev/rules.d`, `pacman -Q` | On a machine without other arrangements a port is `root:uucp 0660` and refused; a `uaccess` rule numbered below 73 grants it at once without re-login |
| **The connected board (read-only probe, nothing was opened or sent):** `/dev/ttyACM0`, driver `cdc_acm`, USB `303a:1001`, manufacturer "Espressif", product "USB JTAG/serial debug unit", serial number present, `/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_<mac>-if00`. Mode is `crw-rw-rw- root:uucp` because this machine already has `/etc/udev/rules.d/99-esp32.rules` (`ATTRS{idVendor}=="303a", MODE="0666"`). `arduino-cli board list` reports two matches, "ESP32 Family Device" (`esp32:esp32:esp32_family`) and "Ozobot DRVKit"; the installed core offers `esp32s3`, `esp32c3`, `esp32c6` among others | `ls -l`, sysfs, `udevadm info`, `arduino-cli board list --json`, `board listall` | Access is already fine **here**, so the permission step must not appear; the exact board (S3 vs C3 vs C6) cannot be read from USB and must be identified or chosen; this is a native-USB board, which re-enumerates on reset and during upload. **This board is the primary real-hardware acceptance target** |
| `arduino-cli` 1.6.0 installed through mise, config empty, only `esp32:esp32` 3.3.12 (with `ArduinoOTA`, `ESPmDNS`, `Preferences`, own `esptool_py`) | `arduino-cli version`, `core list` | ESP32 builds today; other cores are first-use downloads |
| `avahi-daemon` active | `systemctl is-active` | mDNS works |
| GPU: Intel Iris Xe (default) + NVIDIA RTX 4060 Laptop. An earlier project of the user's hit Xid 79 on the dGPU | `nvidia-smi`, project notes | Never request the dGPU |
| In the active theme `green` is `#FFC107` and `yellow` is `#b91c1c` | `colors.toml` | Theme colour names are not semantic |
| TCP 4810 unused and unassigned | `ss`, `/etc/services` | Default device port |
| Crates: `rmcp` 3.12.0, `mdns-sd` 0.22.0, `serialport` 4.10.1, `osmpbf` 0.3.8, `rusqlite` 0.43.0, `tokio` 1.54.1. npm: `maplibre-gl` 6.20.0 (BSD-3), `three` 0.187.0 (MIT) | `cargo search`, `npm view` | Pin these |

Lessons carried over from the user's existing plugins (project notes): never build or write inside the plugin
folder (the shell watches it); symlinked plugins fail validation; a running shell may keep an already-loaded
plugin's old code and IPC handler after files change, so updates may need `omarchy restart shell`; opening a panel
over IPC grabs keyboard focus and has captured the user's typing; marketplace reviewers read privacy claims
literally; every public step (repository, push, marketplace issue) needs the owner's explicit approval and the
issue text shown first; a listing shows "Update unverified" after any push until re-verified by exact commit.

Not verified: the studio in a visible Chromium window on this hybrid-GPU machine, the plugin loaded in the live
shell, anything that opens, resets or writes to the connected board (design-time probing was read-only), the
notification daemon's action buttons.

## Form factor: decided

**One omarchy-shell plugin, installed by the marketplace's one command, that fetches one self-contained runtime
binary on first run and shows its large views in a Chromium app window.**

```
 omarchy plugin add https://github.com/<owner>/twinlet --enable        ← the only thing the user pastes
        │
        ▼
 ~/.config/omarchy/plugins/<id>/      (git checkout, read-only at run time)
   manifest.json · Service.qml · BarWidget.qml · panel/*.qml · bin/twinlet-bootstrap · runtime.lock.json
        │ first run: user presses "Set up" → download, verify SHA-256, unpack
        ▼
 ~/.local/share/twinlet/runtime/<version>/twinlet        (one static Rust binary)
        │
        ├─ twinlet daemon ── control socket (JSON-RPC) ◀── plugin QML (Quickshell.Io.Socket)
        │        │                                    ◀── twinlet mcp (stdio) ◀── agent
        │        │                                    ◀── twinlet <noun> <verb> (CLI)
        │        ├─ serial broker: /dev/ttyUSB*, /dev/ttyACM*   ← primary real-hardware path
        │        ├─ TLP: TCP :4810 (LAN, off by default) · ssh stdio · loopback (simulators)
        │        ├─ toolchain: arduino-cli (found, or fetched pinned)
        │        └─ http://127.0.0.1:<port>/  studio + /rpc WebSocket + /data
        │                    ▲
        └─ twinlet sim       └── Chromium app window "Twinlet studio": 3D map, contexts, sketch editor, serial monitor
```

| Piece | What | Built with | Why |
| --- | --- | --- | --- |
| Plugin `service` | Bootstrap and supervise the runtime; hold the socket; desktop approvals; IPC target `twinlet` | QML (Quickshell) | The marketplace can install only this; it is what makes "paste the link, it works" true |
| Plugin `bar-widget` + panel | Status at a glance; device list; **serial monitor**; setup and USB-access fix with progress; approvals; button to open the studio | QML on `qs.Ui` (`KeyboardPanel`, `Button`), `qs.Commons` (`Style`, `Translations`) | Lives where Omarchy users look; follows theme, language, motion and rounding for free |
| `twinlet` runtime | Everything else, in one multi-call static binary | Rust (musl) | No runtime to install; headless for agents; the same binary is daemon, MCP server, CLI and simulator |
| Studio | 3D map, contexts and rules, sketch editor, full-height serial monitor, About | Plain ES modules + MapLibre GL JS + three.js, embedded in the binary, shown by Chromium | Chromium is in Omarchy's base and its web-app window is a first-class Omarchy idiom; no extra package |

### Why not the alternatives

| Alternative | Rejected because |
| --- | --- |
| **Separately packaged Qt Quick app** (the `omarchy-app` way: C++, `qmake6`, `makepkg -fsi`) — the earlier draft of this design | The marketplace cannot install an Arch package. The user would have to clone, build and run `makepkg` with sudo: the opposite of "copy the link, no manual setup". It also needed `qt6-webengine`, which is not part of Omarchy. It remains the right shape for a later `omarchy-pkgs` package, and nothing here prevents it: the runtime is already UI-agnostic |
| Everything inside the shell process (QML only) | No 3D: Qt Quick 3D is not installed with Omarchy, and a WebEngine view inside the long-lived shell would put Chromium in the process that draws the bar. Device servers and SQLite cannot live in QML |
| Runtime built from source on the user's machine at install | Needs Rust, which Omarchy does not ship, and minutes of compile time. Kept only as an explicit fallback (`--from-source`) for unsupported architectures |
| Runtime binary committed to the repository | Works with zero downloads, but adds ~10 MB to git history per release and to every `plugin update`, and is flagged `bundled-executable-binary`. Checksum-pinned release assets give the same integrity guarantee with a small repository |
| Node or Python runtime instead of Rust | Neither is in Omarchy's base in a form the plugin may rely on; both would need a package manager step |
| Native 3D viewer (Rust + wgpu, as in the user's screensaver plugins) | Proven on this stack, but a map renderer (labels, picking, camera, extrusions) would be written from scratch, and those projects are where the dGPU fault appeared. MapLibre in Chromium gives all of it today |

## Plugin packaging (exactly as the shell and marketplace require)

`manifest.json` at the repository root:

```json
{
  "schemaVersion": 1,
  "id": "io.github.lavart.twinlet",
  "name": "Twinlet",
  "version": "0.1.0",
  "author": "lAvArt Studio",
  "license": "MIT",
  "copyright": "Copyright (c) 2026 Twinise and LAS Leicester Ltd",
  "homepage": "https://github.com/lAvArt/twinlet",
  "description": "IoT on the fly: plug in an Arduino, ESP32 or Raspberry Pi (or simulate one), watch it in a serial monitor, see it on a 3D map, and drive it all from your agent. Local only, no account.",
  "kinds": ["service", "bar-widget"],
  "keepLoaded": true,
  "entryPoints": { "service": "Service.qml", "barWidget": "BarWidget.qml" },
  "barWidget": {
    "displayName": "Twinlet",
    "description": "Devices online, a serial monitor, and what needs your attention. Click for the panel.",
    "category": "Developer",
    "allowMultiple": false,
    "defaultSection": "right",
    "defaults": { "showCount": true },
    "schema": [ { "key": "showCount", "type": "boolean", "label": "Show the number of devices online", "defaultValue": true } ]
  }
}
```

(The `id` owner segment and `author` are open questions for the owner; ids are permanent once listed.)

Repository layout (root = plugin folder):

```
manifest.json  Service.qml  BarWidget.qml  Panel.qml  panel/  lib/  i18n/en.json
bin/twinlet-bootstrap  bin/twinlet-run            # bash; the only executables in the checkout
runtime.lock.json                                  # version + URL + SHA-256 + size per architecture
preview.png  README.md  LICENSE  AGENTS.md
crates/  studio/  firmware/  templates/  demo/    # source of the runtime (not used at run time)
contracts/  docs/  site/  tests/  .github/workflows/release.yml
```

Rules the plugin code follows (from the Omarchy plugin guide and the notes above):

- **The checkout is read-only at run time.** Runtime, data, cache, logs and build output live under
  `~/.local/share/twinlet`, `~/.cache/twinlet`, `~/.local/state/twinlet`, `$XDG_RUNTIME_DIR/twinlet`.
- **Network is explicit.** Loading the plugin downloads nothing. The panel shows "Set up Twinlet (downloads 9 MB
  from this plugin's GitHub releases)" and waits for the click. Same for updates, `arduino-cli` and board support.
- **No panel opens by itself**, ever. Attention is a mark on the bar widget and a desktop notification.
- Every `Text` showing device, serial or file content sets `textFormat: Text.PlainText`; serial lines, device
  names and USB product strings are untrusted. Regression tests cover markup-shaped input.
- Motion through `Style.duration()`, ease-out, under 300 ms; strings through `Commons.Translations` with
  `i18n/en.json`; right-to-left through the kit's mirroring.
- `Component.onDestruction` stops the daemon with an inline command (the folder may already be gone on removal).
- Nothing in `~/.config` is modified except the plugin's own bar-widget entry that `omarchy plugin enable` writes.
- No `sudo`, no sudoers, no `systemctl`, no package manager. Exactly one privileged action exists, behind the
  system's own prompt: installing the serial-access udev rule (below).

### Install, first run, update, removal

| Step | What happens | Who triggers it |
| --- | --- | --- |
| Install | `omarchy plugin add <url> --enable`: clone, validate, place the bar widget | User pastes the marketplace command |
| First run | Bar widget shows a setup mark. Panel → **Set up**: `bin/twinlet-bootstrap` downloads the runtime for the machine's architecture to a temp file, checks its SHA-256 against `runtime.lock.json`, only then unpacks to `runtime/<version>/`, writes `runtime/current`, and adds the launcher `~/.local/bin/twinlet` (listed on the setup screen). Progress is one JSON line per step, drawn as a bar. The service starts `twinlet daemon`; the demo simulator appears | One click |
| USB access | Only when a serial port exists and cannot be opened: panel explains and offers **Allow USB access** (below) | One click + the system password prompt |
| Toolchain | Only when the user or agent first compiles: `arduino-cli` is used if found (`PATH`, mise), else fetched pinned and verified into the data folder; board support for the detected board is installed through it, with progress and an approval | One approval |
| Update | `omarchy plugin update <id>` pulls the repository. The service sees `runtime.lock.json` name a newer runtime and shows "Update ready (9 MB)"; one click fetches, verifies, stops the old daemon, starts the new one (database migrations are forward-only; the previous runtime directory is kept for one version). If the loaded QML is older than the manifest on disk, the panel says "Restart the shell to finish updating" with the command `omarchy restart shell` | User |
| Removal | `omarchy plugin remove <id>`. The service's destruction hook stops the daemon. The README lists what remains and the commands to delete it: `~/.local/share/twinlet`, `~/.cache/twinlet`, `~/.local/state/twinlet`, `~/.local/bin/twinlet`, and the udev rule (`project.json` → `serial.revoke_command`) | User |

Marketplace baseline expectations: `privilege` (one `pkexec`) and possibly `installer` will be reported, so the
listing needs maintainer review rather than an automatic pass; the bootstrap is written so that verification sits
directly between download and unpack, which is the documented condition for not being a `curl-pipe-shell` finding.
Release assets are built by the repository's own GitHub Actions workflow from the tagged commit, and
`runtime.lock.json` in that same commit names their hashes (two-step release: build, then commit the lock).

## Runtime process model

- `twinlet daemon`: one per user (lock file). Started by the plugin service; also started on demand by
  `twinlet mcp` and the CLI when absent, so agents work even if the shell was restarted. Exits when asked or when
  the plugin is removed; it does not install itself as a system or user service.
- Inside the daemon, capabilities are library crates behind one `Service` trait (`07-work-packages.md`):
  serial, forge (toolchain), geo (map data). The daemon routes control-API methods to them.
- Simulators are child processes (`twinlet sim run`) speaking TLP over a real loopback socket.
- Long work (download, compile, flash, core install, area fetch) is a job: the call blocks until done while
  `job.progress` notifications stream to the panel, the studio and MCP progress.

## Control API

JSON-RPC 2.0, one message per line on the Unix socket `$XDG_RUNTIME_DIR/twinlet/control.sock` (0600), and the same
messages per WebSocket frame at `/rpc` for the studio. 86 methods: `contracts/control-api/methods.json`.

## Serial (the primary real-hardware path in v1)

The daemon is the **single owner of serial ports** ("port broker"). Everything else, including the monitor in the
panel, the studio, MCP and flashing, goes through it, which is what lets them coexist.

**Detection.** Poll `/sys/class/tty` every second (cheap; no libudev in a static binary, no `lsusb`): for each
`ttyUSB*`/`ttyACM*` read the USB ancestor's `idVendor`, `idProduct`, `product`, `serial`, the bound driver, and the
`/dev/serial/by-id` name. A table in `contracts/project.json` (`serial.chips`) names the adapter family: CH340/CH341
(`ch341`), CH9102/CH343 and other CDC bridges, CP210x, FTDI, PL2303, Espressif native USB (ESP32-S2/S3/C3/C6),
Arduino native USB, Raspberry Pi Pico. `arduino-cli board list` refines the board guess when available. A port's
stable identity is its USB id (+ serial number or by-id name), not `/dev/ttyUSB0`.

**Nothing listed.** The panel does not say "no devices"; it says what that usually means: the cable only charges,
the board is in a boot-loader or mass-storage mode (RP2040 `BOOTSEL`, ESP32-S2/S3 download mode), or it needs its
reset button. It re-checks live, so plugging in is its own feedback.

**Board identification.** A USB id often names a family, not a board. Espressif's built-in USB-Serial/JTAG
(`303a:1001`) is identical on ESP32-S3, C3, C6 and H2, and `arduino-cli` answers only "ESP32 Family Device" (plus
an unrelated match). Twinlet therefore keeps a list of **candidates** per port and narrows it in this order, never
guessing silently:

1. USB id → candidate FQBNs from the chip table; `arduino-cli board list` adds or confirms.
2. **ROM banner, passively.** These chips print a line such as `ESP-ROM:esp32s3-20210327` or
   `ESP-ROM:esp32c3-api1-…` at every start. If the monitor has seen one, the chip is known (`serial.rom_banners`).
3. **ROM banner, on request.** `board_identify` with `probe: reset` restarts the board to read that line. It
   interrupts the running program, so it is an approved action.
4. **Ask.** If more than one candidate remains, the panel shows a short pick-list ("Which board is this? ESP32-S3 ·
   ESP32-C3 · ESP32-C6 · Something else"), and tools return the candidates so an agent asks the user. The choice is
   stored on the device (keyed by the adapter's USB serial number) and not asked again.

Compiling or flashing without an exact board fails with `BOARD_AMBIGUOUS` and the list; nothing is built for a
guessed target. Flash options that differ by variant (flash size, USB CDC on boot) take the core's defaults for
the chosen FQBN in v1; templates enable `USB CDC On Boot` for native-USB boards so `Serial` is the USB port.

**Native-USB boards re-enumerate.** When the chip itself is the USB device (`cdc_acm`: this ESP32, RP2040, some
Arduinos), the port **vanishes and returns** on every reset, on entering the boot loader, and during upload,
sometimes under another `/dev` name or, in ROM download mode, under another USB product id. The broker treats
"port gone" on such an adapter as *away*, not *closed*: the monitor keeps its history, writes "— board restarted,
waiting for it to come back —", looks for the same USB serial number for 10 s (`serial.reenumeration_wait_s`),
reopens with the same settings and resumes, including the protocol session. Only after the wait does the device
go offline. Bridge-chip boards (CH340, CP210x, FTDI) keep their port across resets and need none of this.

**Permission.** `access` is tested with `access(2)` on the node, never by opening it (opening can reset a board).
If the node is already usable — the user is in `uucp`, a rule already opens it (as on the target machine), or the
seat ACL is there — **nothing is shown and nothing is asked.** The check is per port and never blocks the rest of
the panel: a denied port shows the fix next to itself while other ports and all other features keep working. If denied:

> **Twinlet may not use USB ports yet.**
> Linux only lets approved users talk to USB serial adapters. Allow it once and it works from now on.
> `[ Allow USB access ]`   *What this does ▾*

*Allow USB access* runs exactly one command through `pkexec` (the shell's polkit agent shows the password prompt):
install `/etc/udev/rules.d/70-twinlet-serial.rules` and re-trigger tty devices. The rule:

```
ACTION!="remove", SUBSYSTEM=="tty", ENV{ID_BUS}=="usb", TAG+="uaccess", ENV{ID_MM_DEVICE_IGNORE}="1"
```

`uaccess` gives the person at the active seat an ACL on the device node, so it works **immediately, with no log-out**,
and only while they are at the computer. `ID_MM_DEVICE_IGNORE` stops a modem manager from probing boards. The rule
covers every USB serial adapter (including USB modems), which the "What this does" text states. The alternative,
offered in the same disclosure for people who prefer it, is the classic `sudo usermod -aG uucp $USER` followed by
logging out and in. The daemon re-tests access after either and the panel moves on by itself. Removal is one
command, shown in the README and in `twinlet doctor`.

**Monitor.** `serial.open` at a baud rate (default 115200) with `TIOCEXCL` and an advisory lock; DTR and RTS are
left so the board does **not** reset unless asked (`reset: true` pulses them, which is how you get boot messages).
Lines are split on `\n` (or after 200 ms of silence for prompts without a newline), timestamped, numbered, and
kept in a 5,000-line ring per port; non-UTF-8 bytes show as `\xNN`. Subscribers get batched `serial.line`
notifications; MCP reads with a cursor (`since_seq`, `wait_s`). Writes are hardware-class (approval once per port
session).

**Bridge to a device, no LAN.** Two ways, both ending in an ordinary registered device:

1. *The board runs the Twinlet library.* The broker sends the protocol's `challenge`; a `hello` comes back; the
   board is registered and online (the cable is the trust). Zero configuration.
2. *The board just prints.* `serial.adopt` with a `Bridge` (`json`, `kv`, `csv` or `auto`): the broker parses each
   line into metrics and **synthesises protocol messages** (`hello`, `tel`, `log`) to the daemon's link layer, so
   the rest of the system sees a normal device. Optional text commands are written to the port; their results are
   marked unconfirmed. Unparsed lines stay in the monitor and the device log.

**Coexistence with flashing.** A port cannot be monitored while `arduino-cli` uploads. Because the broker and the
uploader are in one process:

1. `sketch.flash` asks the broker for the port → state `flashing`; the broker closes its handle, writes an `info`
   line ("released for upload") to the ring, and tells subscribers.
2. Upload runs. Native-USB boards drop off the bus once or twice here (into the boot loader and back); the
   uploader is given the by-id path where one exists, and the broker follows the stable USB identity, waiting up
   to 10 s for the port to return. If the board stays in download mode, the hint is "press the board's reset button".
3. The broker reopens with the previous baud and mode (monitor, protocol or bridge), writes "reopened", and the
   device comes back online with the new firmware build; `sketch.flash` reports `online: true`.
4. If another program holds the port (`state: external`), flashing fails with `PORT_BUSY` naming that program
   (found by scanning `/proc/*/fd`), instead of a cryptic upload error.

## 3D map: decided

**MapLibre GL JS + a three.js custom layer, in the studio (Chromium), fed only by local GeoJSON from the daemon.**

| Option | Verdict |
| --- | --- |
| **MapLibre GL JS + three.js in Chromium** | **Chosen.** Camera, picking, labels, GeoJSON sources and `fill-extrusion` buildings with no tile server; restyling to the theme is a handful of `setPaintProperty` calls; three.js custom layers are the documented way to add meshes; Chromium is in Omarchy's base; headless snapshots verified |
| Qt Quick 3D in the shell | Not installed with Omarchy; no map; would run in the bar's process |
| Qt WebEngine in a Qt app | Not in Omarchy's base; needs a packaged app |
| Qt Location / MapLibre Native Qt | Not installed; needs vector tiles and a style pipeline; no custom meshes in QML |
| three.js alone / deck.gl | Re-implements the map / adds weight for nothing new |
| Raster OSM tiles | Cannot follow the theme; public tile servers forbid bulk and offline use |
| Native wgpu viewer | See the form-factor table |

Rules:

- **Libraries are not committed** (a minified MapLibre exceeds the marketplace scanner's per-file limit and would
  bloat every install). `studio/vendor.lock.json` pins `maplibre-gl` 6.20.0 and `three` 0.187.0 files by SHA-256; a
  dev script and the release workflow fetch and verify them, and the build embeds `studio/` in the binary.
- **Loopback only, sealed.** The studio is served on `127.0.0.1:<random port>` with a session token, strict `Host`
  and `Origin` checks, and `Content-Security-Policy: default-src 'self'`: the page cannot reach any other host,
  which makes "no phone-home" checkable. It runs in its own browser profile directory under Twinlet's data folder
  (no extensions, no shared cookies), opened with `--app=`, class `twinlet-studio`.
- **Theme.** The daemon watches `~/.local/state/omarchy/current/theme/colors.toml`, derives a `Theme` object
  (`05-ux.md`), and pushes `theme.changed`; the studio restyles live. The plugin panel uses the shell's own theme.
- **Buildings.** `fill-extrusion`, flat shading, ground outline. Crisp roof and wall edges via three.js are a
  stretch goal behind `setOptions`; the contract (`contracts/viewer/bridge.json`) is unchanged either way.
- **GPU.** No flag that selects a GPU is ever passed. Setting `studio.rendering = "software"` adds
  `--use-angle=swiftshader` for machines where the default misbehaves.
- **Budget.** One area ≤ 4 km² is a few thousand buildings; MapLibre repaints only on change; the telemetry ring
  is capped at 30 fps and off under reduced motion. Target 60 fps on Iris Xe; measured in WP9.
- **Snapshots.** `map.snapshot` runs headless Chromium against `/?snapshot=…` and saves a PNG. No window, no
  focus change.

## OpenStreetMap pipeline (`twinlet-geo`)

No key, no account, at any step.

| Source | How | Limits and manners |
| --- | --- | --- |
| Bundled demo area | Embedded in the runtime | Works with no network |
| Overpass API | One POST per bbox with the query template in `contracts/viewer/layers.schema.json` | ≤ 4 km² per request, one at a time, 25 s timeout, identifying `User-Agent`, back-off on 429/504, endpoints configurable, raw response cached and never refreshed unless asked |
| User-supplied extract | `.osm.pbf`, `.osm` XML or GeoJSON, optional bbox crop | Local only |
| Place search | Public Nominatim, only on an explicit search, ≤ 1 request/s, cached, can be switched off | Coordinates or a map click always work instead |

Output per area: `meta.json` + `buildings|roads|water|green.geojson` with normalised properties (height rule in
the schema file). "© OpenStreetMap contributors" is drawn on the map and every snapshot.

## OBJ import (`twinlet-geo`)

Simple OBJ only: `v`, `vn`, `vt`, `f` (triangles, quads, convex n-gons), optional `.mtl` `Kd` colours, no
textures. Limits 200,000 faces, 20 MB. Validated, converted to Z-up metres, recentred, copied; the original is
never touched. Drawn in theme colours with edge lines, or in its own colours.

## Toolchain (`twinlet-forge`)

- `arduino-cli` as a subprocess. Lookup: `TWINLET_ARDUINO_CLI`, config, `PATH`, mise installs, then Twinlet's own
  pinned copy (fetched from arduino-cli's official release assets, SHA-256 from `runtime.lock.json`).
- **No account, ever.** Only `version`, `core`, `board`, `lib`, `compile`, `upload` subcommands. Extra board indexes
  are passed per call; the user's `arduino-cli` configuration is never modified.
- Builds happen on a copy in `~/.cache/twinlet/build/<sketch>/` with a generated `twinlet_config.h`; secrets never
  reach the sketch folder, logs or tool output.
- Upload: **USB serial first** (with the port hand-off above), over the air for network boards, SSH for Linux
  boards (system `ssh`, `BatchMode=yes`, never a password).
- Compiler output is parsed into diagnostics with plain-language explanations.

## Storage

SQLite (`rusqlite`, bundled) for registry and time series; plain files for sketches, areas, models, simulator
specs and config. `04-data-model.md`.

## Security posture

Local user only on the control socket and the loopback studio; devices and serial text are untrusted input; LAN
listening is off until approved; real hardware changes need a person; secrets in one 0600 file; one privileged
action behind the system prompt; outbound connections are the five in `06-branding-marketing.md` § Network
disclosure, each user-initiated.
