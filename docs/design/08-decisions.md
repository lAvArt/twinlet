# 08 · Owner decisions (2026-12-01) — these override earlier docs where they conflict

1. **Owner / ids.** Publisher: lAvArt Studio (GitHub account `lAvArt`, repo `lAvArt/twinlet`). Plugin id: `io.github.lavart.twinlet`
   (same convention as the owner's other plugins). Commits use identity `lAvArt Studio <22956857+lAvArt@users.noreply.github.com>`.
2. **Copyright holders.** "Copyright (c) 2026 Twinise and LAS Leicester Ltd" in LICENSE, NOTICE, package manifests and the About screen.
   Licence stays MIT. Twinise name/logo remain trademarks (keep the existing carve-out).
3. **Install model approved.** Downloading the checksum-pinned binary on first run and one user-approved `pkexec` udev step are acceptable.
4. **Boards.** Must support every known Espressif/Arduino/RP/ESP8266 variant (ESP32, S2, S3, C2, C3, C5, C6, H2, P4, ESP8266, Uno/Nano/Mega,
   RP2040/RP2350 ...) through a DATA-DRIVEN board catalogue (`boards.json`, versioned, user-extendable, updatable later without a release;
   an update command/MCP tool fetches a newer catalogue from the project repo, checksum verified). Owner mostly uses S3 and C6.
   Firmware on the owner's attached board must NOT be overwritten without an explicit per-action approval from the owner at that time.
5. **Branding.** README/About wording "built and maintained with the support of Twinise" approved. Add a UTM tag on the twinise.com link
   (`?utm_source=twinlet&utm_medium=oss&utm_campaign=powered-by`). Produce a faithful SVG of the Twinise logo (trace the public PNGs in
   `assets/brand/`, keep PNG too, verify it renders identically at 16/48/256 px) plus a "Powered by Twinise" lockup SVG.
6. **Demo area: Newcastle upon Tyne, using the Newcastle Urban Observatory public sensors** (urbanobservatory.ac.uk; open data API).
   Bundle an OFFLINE snapshot (verify licence/attribution terms from the Observatory's own site and credit them in NOTICE and the UI) so the demo
   works with no network; optional live refresh through the same public API, no keys. Replay those sensors as simulated devices on the map
   with Contexts for areas of the city. Replace Galata/Istanbul everywhere.
7. **Fresh-install test:** no VM available. WP9 provides a script that simulates a clean install in an isolated `HOME`/XDG dirs plus transcript
   evidence, shown to the owner in chat.
8. Project lives in `~/Projects/twinlet` (moved from `~/twinlet`).
