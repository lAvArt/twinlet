# Twinlet 0.1.0 — integration and QA report (WP9, 2026-12-01)

Everything below ran on the development machine (Omarchy 4.0.0.alpha, Rust 1.99.0, Chromium headless, arduino-cli
1.6.0 with esp32 core 3.3.12), offline, in throw-away sandboxes. No real serial device was opened, no board was reset or
flashed, nothing was installed into the owner's `~/.config/omarchy`, the shell was not restarted, no window was
opened, nothing was pushed or published.

## Update 2026-12-05: CI and the release build

- The repository exists (private until publication) and GitHub Actions now **run**: the `ci` workflow (`test` and `boards` jobs) is green on `main`
  (run 47545646867), and the `release` workflow built the x86_64 asset on the `v0.1.0` tag and created a **draft**
  release (run 47545708279). Nothing is published yet.
- The `boards` job compiles `blink-report` and `print-values` for ESP32, ESP32-S3, ESP32-C6, ESP8266 (NodeMCU v2) and
  AVR (Uno) in CI: green. RP2040 / Pico is not in that matrix and has not been compiled anywhere.
- The runtime is pinned to the CI-built asset (below). The build is reproducible on the CI runner (two CI runs gave the
  same hash); a local build of the same source differs, so installs use the CI-built asset.
- Hardware: the owner flashed an **ESP32-C6 over USB** and used the serial monitor with it, by hand (not recorded by
  `tests/hardware/acceptance.sh`). Everything else on real hardware is still unverified (see "NOT verified").
- Outside installs: still **0 of 3**. A fresh install from GitHub can only be verified after the release is published.

## Release candidate

| | |
| --- | --- |
| Asset | `twinlet-0.1.0-x86_64-linux-musl.tar.gz` (one file, `twinlet`) |
| SHA-256 | `350cb24c11e1e8a7f9f3c8de5294196be2da0f35faa5be3e9a2e90184e5321b4` (built by the `release` workflow on the `v0.1.0` tag; the draft release's asset digest is the same) |
| Bytes | 9 508 284 |
| Static | `ldd`: "not a dynamic executable" |
| Pinned in | `runtime.lock.json` → `artifacts.x86_64` (GitHub release URL for v0.1.0) |
| Reproducible | On the CI runner: two CI runs gave the same hash. A local build of the same source differs, so installs use the CI-built asset and the lock pins the CI hash |

The release job (`.github/workflows/release.yml`) rebuilds on the `v0.1.0` tag with `dev/release --verify-lock`,
refuses to upload unless the asset equals the committed lock, then creates a **draft** release with the assets and
`SHA256SUMS`. aarch64 is not built: on aarch64 the bootstrap answers `UNSUPPORTED_MACHINE` and offers
`--from-source` (its lock entry is still the 64-zero placeholder = "no ready-made build").

## UI pass (2026-12-02): Serial monitor, port cards, folded device lists

Studio Serial drawer and the panel's Serial and Devices tabs redesigned (docs/design/05-ux.md, 09-implementation-notes.md
§ UI pass). Before/after pictures, dark and light Omarchy theme, a port open, a port with no access, the "Which board?"
prompt, the empty state and the device list folded/unfolded: `docs/qa/out/ui/{before,after}-{studio,panel}-*.png`
(`studio/tools/ui-shots.sh`, `tests/plugin/panel-shots.sh`; not committed). Checks after the pass: `dev/test` 221 passed;
`node --test studio/test/*.test.js` 93; `studio/test/e2e.sh` 21/21; `node tests/plugin/model-test.js` 56 (includes the new
studio/panel parity test, 27 checks); `panel-test.sh` 33, `service-test.sh` 32, `bootstrap-test.sh` 47, `qmllint.sh`
clean; `tests/e2e/*.sh` all pass (fresh-install 16, studio 17, conformance 79, first-device 17, full-flow 15, privacy 19);
`check_repo.py --binary` OK. Only simulated devices, mock-control and fixtures were used; no serial device was opened.

## Verified (command → result)

| Check | Command | Result |
| --- | --- | --- |
| Contracts | `dev/check-contracts` | OK: 49 defs, 86 methods, 78 tools; generated types up to date |
| Rust tests | `dev/test` | 221 passed, 0 failed, 3 ignored (real compiles; run below instead) |
| Lints | `cargo clippy --workspace --all-targets -- -D warnings` | clean |
| Unit tests | `node --test studio/test/*.test.js studio/map/test/*.test.mjs` (as in `.github/workflows/ci.yml`), `node tests/plugin/model-test.js` | 72 + 18 / 52 passed (2026-12-01 counts) |
| Plugin in headless Quickshell | `tests/plugin/service-test.sh`, `panel-test.sh`, `bootstrap-test.sh`, `qmllint.sh` | 31 / 27 / 47 passed; qmllint exit 0 |
| Firmware | `firmware/arduino/tests/host/run.sh`; `twinlet_device.py --selftest` | PASS; 21 checks |
| Device protocol vs the real daemon | `tests/e2e/conformance.sh` (part 1) | 9 passed, 3 skipped (auth needs a LAN key, heartbeat needs `--slow`) |
| Every MCP tool vs the real daemon | `tests/e2e/conformance.sh` (part 2) | 78 tools, 0 failures; outputs validate against the advertised schemas; `studio_open` built the app-window command (recorded by the test guard, not opened) |
| Zero to a device on the map | `tests/e2e/first-device.sh` | 17/17 (status, sim, telemetry_wait, command, demo import, place, context, rule, sim_inject → rule_triggered, non-blank map_snapshot) |
| CR1 plain Linux | `tests/e2e/first-device.sh --plain-linux` (every `omarchy*` command off PATH) | 17/17 |
| Studio vs the real daemon | `tests/e2e/studio.sh` | 17/17: 401 without token, CSP header, real 3D map, demo chip + Observatory credit, settings.set from a studio session, About via `?view=about`, the map receives clicks, no request outside the origin, no page errors |
| Studio vs mock-control | `studio/test/e2e.sh` | 14/14 |
| Full flow + real compile | `tests/e2e/full-flow.sh` | 15/15: 8 simulators, demo contexts/rules, rule triggers, snapshot, **arduino-cli compile of blink-report for ESP32-S3 OK (≈30 s, compile only)**, CONFLICT, plain-language diagnostics |
| Privacy | `tests/e2e/privacy.sh` | 0 packets tried to leave during the whole journey with network features ON (own network namespace; a deliberate connect is counted as positive control) |
| Branding / URLs / telemetry | `python3 docs/qa/check_repo.py --binary <release binary>` | OK: all 590 Twinise lines on `docs/qa/twinise-allowlist.txt`; no forbidden Twinise term (hashed list); all URLs allow-listed; no analytics SDK/beacon; network APIs only in allowed files; CR3 credit + no-affiliation line in README, About, NOTICE, demo.json, site; hosts inside the binary allow-listed (other URLs are inert MapLibre/three.js/dependency text) |
| Fresh install (decision 7) | `tests/e2e/fresh-install.sh --dist dist` | 19 checks, 0 failures — `docs/qa/fresh-install-transcript.txt` |
| Performance | `docs/qa/perf.md` | 20 simulators at 1 Hz: daemon 2.7 % of one core, 20.7 MiB RSS |

Fresh install in short: the git-archive export passes `omarchy plugin validate` (412 files, no symlinks, none over
512 KiB); `omarchy plugin add` reproduced from a local bare repository into the sandbox's `~/.config/omarchy/plugins`
and validated; the committed lock pins exactly the local artifact; `bin/twinlet-bootstrap` downloaded it (from
`file://` — the only deviation), verified, installed, wrote the launcher; a tampered artifact is refused
(`CHECKSUM_MISMATCH`); the daemon started as `Service.qml` starts it; 5 devices online; the studio opened headless; the
agent journey ran through the launcher's `twinlet mcp`; the plugin folder's content hash is unchanged; the owner's real
Twinlet and Omarchy plugin paths were untouched.

## Fixed during integration (at their source)

- Real services were not wired; demo, studio and firmware not embedded; `workspace.import demo` did not exist.
- Studio: an invisible "first run" veil (`display:flex` beat `hidden`) covered the map, dimmed it and swallowed clicks.
- Blank snapshots: the studio had no snapshot mode and `--screenshot` fired before the map drew; now DevTools-driven,
  waiting for the map view's `whenIdle`.
- A second daemon on the machine (port 4810 taken) did not start at all; it now uses a free loopback port and says so.
- Simulators could outlive a crashed daemon and carried their key in argv; now stdin-supervised, restarted, key in env.
- Sim conformance `command-ack` looked for a non-existent field; map view rejected `Theme.language`; stale WP1 test.
- All work-package requests: `docs/design/09-implementation-notes.md` § "How every request was resolved".

## NOT verified

- **Real hardware**, apart from the owner's ESP32-C6 USB flash + serial check: quiet open, ROM banner,
  reset/re-enumeration and flashing on any other board; Wi-Fi join and mDNS on hardware; ESP8266 mDNS; Raspberry Pi
  Pico / RP2040 (not even compiled) → the owner's `tests/hardware/acceptance.sh --i-am-the-owner`.
- **Real GitHub download**: the release asset exists only as a draft, so the bootstrap's download from GitHub, the raw
  `boards.json` catalogue and the arduino-cli fetch were exercised only against local files/servers. A fresh install
  from GitHub is verified after publishing. arduino-cli sizes not pinned (sha256 = GitHub's published digest).
- **Live shell install**: never loaded in the running omarchy-shell (offscreen Quickshell only); no enable/update/remove.
- **mDNS / LAN**, **pkexec / udev prompt**, **D-Bus notification buttons**.
- **A real MCP client** (only the scripted stdio client; WP5 request 8 open).
- **Live Overpass / Nominatim / Urban Observatory** (offline only).
- Visible studio window (GPU, fps, live theme/language switch), RP2040 compiles, aarch64 build. (ESP8266 and AVR
  compiles and GitHub Actions now run in CI and are green: see the update at the top.)

## Known issues

1. aarch64 not built (users build from source with `bin/twinlet-bootstrap --from-source`); `dev/musl-cc` only targets
   x86_64. `.github/zig.sha256` is now filled and checked by the release workflow.
2. `bin/twinlet-bootstrap --from-source` builds without `studio/map/vendor/` (plugin folder is read-only) → plan view.
3. Deferred: `template.read`, `twinlet://contexts/{id}` shape, job/request correlation for MCP progress (WP5 3–5).
4. Inspector shows "No temp values in the last 10 minutes" right after a demo import (sparkline timing; cosmetic).
5. With the port fallback, LAN boards still expect 4810 unless re-provisioned (the attention message says so).

## Launch readiness (CR8), without publishing

| Item | State |
| --- | --- |
| Issue templates | present (`.github/ISSUE_TEMPLATE`) |
| Stated support level | README "Support" |
| Weekly numbers sheet | `docs/qa/weekly-numbers.csv` |
| Three outside installs | `docs/qa/outside-installs.md` — **0 of 3** (needs the public repository) |
| Marketplace text | `docs/qa/marketplace-submission-draft.md` — **draft, not submitted** |

## What the owner must do next

1. **Name / trademark check** of "Twinlet" (CR6, decision 9); the marketplace id is permanent.
2. **Hardware acceptance**: `tests/hardware/acceptance.sh --i-am-the-owner` (asks before each step; step 6 replaces the
   firmware, decision 15).
3. **Live shell check**: install into your real shell from a local/private URL, Set up, panel + studio window, theme and
   language switch, `omarchy plugin remove`.
4. **Repository**: done up to the draft (repository created (still private), CI green, `.github/zig.sha256` filled, `v0.1.0` tagged,
   draft release built by CI). Left: review and publish the draft release, then a fresh install from GitHub.
5. **Three outside installs** in `docs/qa/outside-installs.md`.
6. **Marketplace**: read its `SUBMISSION.md`, approve the exact text of `docs/qa/marketplace-submission-draft.md`, tick
   the checklist yourself, then open the issue.
