# WP8 hand-off: studio shell, README, site, brand

## What was built

- **Studio** (`studio/`, plain ES modules, no framework, no CDN): `lib/rpc.js` WebSocket JSON-RPC client (hello first,
  queued calls, reconnect with back-off), `lib/store.js` state + one reducer for every contract notification,
  `lib/theme.js` Theme validation, fallbacks and contrast nudging, `lib/i18n.js` catalogues with fallback,
  `lib/models.js` view models, `lib/keys.js` key map, `lib/map-stub.js` plan-view implementation of
  `contracts/viewer/bridge.json` (fallback when `studio/map/index.js` is missing or fails), `ui/*` for the lists,
  inspector (commands, sparkline, one-sentence rules), serial drawer (5,000-line ring, board pick-list, USB access,
  "Make this a device"), sketch drawer (editor with line numbers and highlighting, compile/flash, diagnostics, disk
  re-read with conflict choice, serial beside it), events, approval sheet, settings, first-run doors, shortcuts,
  About with the brand block, disclosure, limits (CR4), demo credit (CR3).
- **Brand**: traced SVG logos (`assets/brand/twinise-logo-*.svg`), Powered-by lockups (dark, light, README strip),
  generator and render check under `assets/brand/tools/`.
- **README** (CR1, CR2, CR3, CR4, CR5, CR8), `THIRD_PARTY_NOTICES.md` (generated), `preview.png` (interim),
  **site** (`site/`, self-hosted OFL fonts pinned in `site/fonts/fonts.lock.json`), issue templates.

## Commands that pass

```
node --test studio/test/*.test.js studio/map/test/*.test.mjs   # 273 tests (node 24 refuses folder arguments)
studio/test/e2e.sh                            # 99 checks (e2e-driver.mjs + map-e2e.mjs), screenshots in studio/test/out/
studio/tools/devices-e2e.sh [--only checks|shots]  # 35 checks: device manager vs a sandbox daemon + pretend board, after9 shots
studio/tools/real-e2e.sh [--tag after4]       # 20 checks: the studio against a sandbox daemon + a pretend cue-light board
studio/tools/ia-shots.sh [--tag after4] [--studio DIR]  # whole-window layout at 5 sizes x 2 themes + feature scenes, 17 checks
studio/tools/ui-shots.sh [--tag before|after] # Serial, sketch, device list, inspector, About, dark/light, into docs/qa/out/ui/
studio/tools/map-shots.sh [--tag T]           # map scenes, styles, plan view, frame rate, into docs/qa/out/ui/
assets/brand/tools/check-logo.sh              # SVG vs PNG at 16/48/256 px, librsvg and Chromium
```

## UI pass (2026-12-02): Serial drawer, port cards, compact lists

- `ui/serial.js`: port cards folded to one line (state shape + word, name, board or "Which board?", one main action:
  Open / Close / Allow access / Try again / Waiting…); unfolded: adapter, VID:PID, serial, by-id, the board choice
  (likely board first, the rest under Other…, remembered by the daemon) and the port's actions (Make this a device,
  Flash a sketch…, Restart the board explained in words, boot-mode note). Monitor: line kinds (gutter glyph + colour),
  times on by default, follow + "Jump to latest · N new", pause/resume, case-insensitive filter with `<mark>`
  highlights and a count, Copy (selection or shown lines), Save (download), Clear, live values with sparklines, send
  box with ↑ ↓ history, line-ending choice in words, quick-send chips, status bar (state, baud, lines, lines/s, last
  line age). Pure logic in `lib/monitor.js`, kept equal to the plugin's `lib/model.js` by
  `tests/plugin/parity-test.mjs`.
- `ui/sidebar.js`: device and context rows folded to one line (badge, first value, age, attention mark/edge);
  unfolded inline detail; click/Enter/→ unfold, ←/Esc fold; Expand all / Collapse all; remembered in localStorage.
- Drawer: resizable from its top edge (mouse or keyboard), Maximise/Restore, size remembered (`app.js`).
- `ctx.serialView` / `ctx.sidebar` expose `select`, `setExpanded`, `expandAll`, `collapseAll` for the e2e test and the
  screenshot tool.

## Second UI pass (2026-12-02): the map

- **Palette from the theme** (`map/style.js` `mapPalette`): ground tinted by the accent, the theme's own green/blue
  for parks and water, roads from `line`, buildings from `raised` with a four-stop height gradient, wall gradient,
  blurred ground outline as contact shadow, sky/horizon/fog and light tinted by the accent, glow strength from the
  accent's saturation. Triggered contexts: hatch (fades with zoom), `bad` outline and glow; selected context: accent
  glow. Contrast checks in `map/test/style.test.mjs` over seven themes (labels 4.5:1, markers/alerts 3:1, roads).
- **Map styles** (`lib/mapstyle.js`): Theme, Tonal, Neon, Blueprint, Paper are Theme → Theme transforms of the live
  tokens, handed to the view with the bridge's own `setTheme`, so any Omarchy theme and every live change restyles
  the map; remembered in localStorage (`twinlet.map`). Same checks per preset (`test/mapstyle.test.js`).
- **Labels** (`map/labels.js`, used by the 3D view and the plan view): greedy placement by priority (alert >
  selected > hovered > rest), full / short value chip / none, ordinary labels start short below zoom 14, obstacles
  are the attribution, anything with `data-map-obstacle` next to the map, and every marker (a label never covers
  another marker). Measured: 0.64 ms per layout with 18 devices + 3 contexts under SwiftShader.
- **Markers**: disc / ring / dotted / dashed / `s` / alert diamond with a slow halo (still ring under reduced
  motion) / focus ring with glow. Fresh telemetry flashes the value instead of a ring. Only the label and the mark
  catch the pointer. Selecting a device outside the middle of the view eases the camera to it (zoom/tilt kept).
- **Chrome** (`ui/mapchrome.js`, bridge calls only): toolbar (zoom, compass = reset north, 2D/3D, fit all, layers
  and style panel, legend), scale bar, legend, first-use hint (gone after the first map interaction, remembered),
  area/model load failure banner with Try again, plan-view note, empty map card (Search a place → `map.search` →
  `map.fetch_area`; Load the demo → `workspace.import {path: "demo", mode: "merge"}` through the approval path;
  offline makes the demo the main action; a strip instead of a card when devices are already placed). Keys N T A
  1 2 3 S G O (Shortcuts sheet + "Moving around the map"). `ctx.mapChrome` is exposed for tests and tools.
- **Plan view** (`lib/map-stub.js`, no WebGL): same palette, markers, hatch and label declutter; moves and zooms
  through `studio/map/nav.js` like the 3D view (512-px tile zoom convention, like MapLibre); turn and tilt disabled.
- **Not in the bridge** (requests M1–M6 in `docs/design/10-requests-UI2.md`): layer visibility and `project` are
  `view.ext` (feature-detected); no stale state or accuracy in `ViewDevice`, so no stale marker or accuracy halo;
  `cameraChanged` only on move end, so the compass catches up when a drag ends.
- **Inspector**: empty state with keys, no blank sparkline box, rule sentence in a card. `--bad-text`/`--warn-text`
  tokens (4.5:1) for words in the alert/warning colours.

Commands: `studio/tools/map-shots.sh [--tag T] [--only overview,crowded,selected,empty,presets,perf,stub] [--size
WxH] [--perf FILE]` (map screenshots + frame rate); `studio/tools/map-e2e.mjs` runs inside `studio/test/e2e.sh`.

Performance (`map-shots --only perf`: headless Chromium, SwiftShader CPU rendering, 1440×900, demo + 12 extra
devices, JS heap read after a forced GC; two runs each, same machine, d387f1f vs this pass): orbit with one jumpTo
per frame 12.5 / 9.9 fps before vs 11.3 / 7.8 fps after; idle 52 / 47 vs 51 / 45 fps; heap 13.4 → 14.4 MB before vs
14.1 → 15.0 MB after (+0.7 MB: label sizes, chrome DOM). Label layout 0.57–0.84 ms per pass. Under SwiftShader the
frame time is all emulated GPU work, and sky/fog and wall gradients add fragment work there, so the after runs are
somewhat slower and noisy; **60 fps on a real GPU is not verified** (no GPU in headless runs, and no window may be
opened on the desktop). Figures: `docs/qa/out/ui/after2-map-perf.json`.

## Second UI pass (2026-12-02): the serial monitor and the sketch drawer

- `lib/monitor.js` (mirrored in the plugin's `lib/model.js`, `tests/plugin/parity-test.mjs` 41 checks): ESP32
  boot-ROM line kind, time column (clock / since first / since previous), hex bytes, wrong-speed hint (`garbleScore`,
  suggests 9600 / 74880 / 57600; trying one only reopens the port), find with next/previous and "n of m", marks,
  plot series on one time axis, per-port layout.
- `ui/serial.js`: Log / Plot modes (legend toggles series, zoom by buttons, wheel or + −, moving back pauses, one or
  shared scale, read-out under the pointer); Filter vs Find; marks (Ctrl+M, menu, jump back); line cursor (↑ ↓, C or
  Enter copies, M marks) and Copy/Mark beside the hovered line; More menu (wrap, hex, time column, boot lines dimmed
  or folded, live values, Save, Clear); suggestion bar ("Make this a device", speed hint); sent lines tinted with a
  bar; layout remembered per adapter; one toolbar row at 1280×720. The status bar counts marks.
- Plugin Serial tab: boot lines dimmed and the same speed hint. Sketch drawer: one-row bar, empty states, serial
  column header, striped bar for a job without a percentage.
- No DTR/RTS indicator: the contract does not expose the line state (request S1 in `docs/design/10-requests-UI2.md`,
  with S2–S4).

## Many devices (2026-12-02; the city demo that came with it was removed)

The city demo pass added "Load all of Newcastle" (download card, coverage note, Fit city, a context tour). By owner
decision the city demo does not ship: that UI, its i18n keys, `lib/city.js`'s city parts, `test/city.test.js`'s city
checks and `tools/city-shots.*` are gone. Other people can try a similar city with their own agent:
[`docs/prompts/newcastle-city-demo.md`](../docs/prompts/newcastle-city-demo.md) (a community prompt, not part of the
release). What stayed, because it helps any workspace with many devices:

- **Map** (`map/index.js`, `map/cluster.js`): above 20 devices, GPU dots (`devices:dots`, state colours) and cluster
  chips (DOM, counts, alert edge, click zooms) below zoom 14.5; DOM markers only for devices in view above it (≤150,
  nearest the middle); devices that share a position fanned out on a ring; a dot under the pointer shows a tooltip
  and a click selects it. `ext.setHeat`, `ext.lod` (requests C5, C6 in `docs/design/10-requests-CITY.md`).
- **Heat** (`ui/kinds.js`, a toolbar group, `H`): a panel picks the metric; robust 5th–95th percentile domain; a
  legend strip with the range. Hidden in the plan view (no `ext.setHeat`).
- **Legend and list**: type chips (air quality, weather, water, noise, bee hives, other; `lib/kinds.js`) shared by the
  legend and the list (`ctx.kindFilter`, remembered as `twinlet.kinds`); lists over 20 devices are grouped by context
  (folded; groups with an alert or the selection open themselves; search opens all; remembered as
  `twinlet.sidebar.groups`). Context badges prefer NO2, then PM2.5, then temperature.
- **Repaints**: markers from telemetry alone at most twice a second, the list at most once a second.
- **Start-up race**: importers (`loadDemo`) wait for `ctx.ready` and call `ctx.refresh.devices()`.
- Tests: `test/kinds.test.js` (kinds, heat domain, grouping, throttle), `map/test/cluster.test.mjs`.
- The city prompt's test run (`docs/qa/city-prompt-run.md`, 27 replayed sensors) loaded through `workspace_import`
  and drew clusters, alert hatching and buildings in `map_snapshot`; screenshots in `docs/qa/out/city/` (not
  committed). `map_snapshot {"context_id"}` framed a 1 km context at street level without its devices: fixed, see
  `docs/design/09-implementation-notes.md` § Map framing.

## Third UI pass (2026-12-02): owner feedback from a real ESP32-C6

Owner items and what changed (contract requests U1–U6: `docs/design/10-requests-UI3.md`):

1. **Contexts and their devices.** `ui/contexts.js`: `context.show` per context (on load, on `context.changed`, when a
   device moves) gives assigned and inside members in `state.members`. Inspector, context: "Devices (n)" with state,
   first value, how it got in (added / inside), click to select, × for added ones, **Add devices…** (searchable
   multi-select picker; devices without a position can be added). Inspector, device: **Contexts** with chips (click to
   open, × to take out) and **Add to a context…**. The map highlights the members of the selected context
   (`view.ext.setHighlight`, U1); the sidebar marks them. A device row can be dragged onto a context row.
2. **The list that scrolled up.** Root cause: every repaint (telemetry ≤ 1/s, a 5 s timer) cleared the list and
   rebuilt it, then `keepFocus` called `focus()` on the rebuilt head of the row the person had clicked, and `focus()`
   scrolls into view: the sidebar jumped back to that row while the person scrolled down (reproduced: scrollTop 900 →
   30 on the old code). Fix: `lib/dom.js` `patch`/`rerender` morph the fresh h() tree into the live DOM (same tag and
   key = same node; handlers move with it; typed values, `<details open>` and inline styles kept), and keep the
   scroller's scrollTop and the focus (`preventScroll`). Used by the sidebar (and its type chips), the inspector,
   serial port cards, events, the sketch list, About and the picker. Handlers that read sibling inputs look them up at
   event time (a kept node is the old one). Panel: the Devices tab's Repeaters over fresh arrays (rebuilt every second
   because `now` ticks) are now ListModels of keys synced with `lib/model.js keyedOps`. Tests: `test/dom.test.js`,
   `test/ui3.test.js` (scroll/focus/unfold after telemetry), e2e "telemetry repaints keep the device list's scroll
   position, focus and unfolded rows"; `tests/plugin/model-test.js` (keyedOps, no Repeater over a fresh array).
3. **Simpler studio.** Top bar: Settings and one **More** menu (keyboard shortcuts, About); the approval
   badge is a real button. Sidebar: rows no longer repeat the inspector's actions (commands, place, fly, serial,
   flash); two side-by-side actions (Simulate a device is the primary one). Inspector: name with **More** (rename,
   remove from map, serial monitor, flash a sketch), state, values, sparkline, commands, map, contexts, then **Rules**
   and **Details** folded (Rules opens itself when one is triggered); removing a context asks first. Drawer bar: no
   "L · E · V" text (keys are on the tabs). Sketch: one "New sketch…" (the list has a small New). Menus close on Esc
   and on a click elsewhere.
4. **The bench board's sketch.** Root cause: the drawer read `sketch.list` only when it was opened and there is no
   sketch notification (U2), so a sketch made, built or flashed from the CLI while the studio was open never appeared;
   and nothing tied a sketch to a device (its `board` is null until built; rows showed only template and board), so
   opening the drawer from the device showed "No sketch open". `sketch.list` itself was fine (checked with a copy of the
   owner's `sketch.json` in a sandbox). Now: re-read every 4 s while open and after builds/uploads; rows say "built for
   esp32c6 · 10 min ago" and "on Bench board" (`lib/sketches.js`: `firmware.sketch_id`, else `firmware.build` =
   `last_build.build`, U3); opening the drawer for a device opens the sketch it runs and aims at it; the buttons read
   **Compile for esp32c6** and **Flash to Bench board** (with no target, the last build's board is used).
5. **Command errors.** What the UI sent was right (`command.send {device_id, name, args}`; checked against the real
   daemon with a pretend board) and a studio click needs no approval (a person's click is the consent). What was wrong:
   the inspector rebuilt itself on every device/telemetry change, so a typed `cue` name was lost once the focus left the
   field (pressing Send) and the click could land on a replaced button or an empty required field; failures were raw
   daemon sentences in a toast with no next step; commands with arguments in the sidebar only selected the device. Now
   (`lib/commands.js`, `ui/commands.js`): controls from the argument types (button; switch for one bool showing the
   reported state; text with suggestions; 0–100 slider for percentages; numbers), one status line per command
   (Sending… / Waiting for your approval… with "Show approval" / Done in 84 ms · led on / what went wrong + next step
   + the code on a details line), a refusal's "try a, b, c" becomes one-click suggestions. Panel: On/Off buttons for
   one-bool commands and the same wording rules (`commandProblem`, parity-tested).
6. **About.** Mark, name, one line, versions (studio, runtime, contracts) and a corner ×; tabs **Overview** (three
   getting-started steps with the agent command and Copy, links: README, agent/MCP, `twinlet doctor`, report a problem,
   licence, third-party notices, shortcuts; the Powered-by block), **What's running** (service, address, data folder,
   approvals, internet, LAN, build tool, board families, catalogue = not reported (U5), theme, map) with **Copy
   diagnostics** (`lib/diagnostics.js`: facts only, then `redact` removes home paths, user and host names, non-loopback
   addresses, MACs, serial numbers, tokens, e-mail; the text ends with what was left out), **Licences and credits**
   (MIT, copyright, trademark, limits CR4, demo credit CR3, OSM, third-party list folded, network disclosure folded).
   No network calls. The panel's footer still opens this About.
7. **Dialogs.** `ui/common.js` `dismissible`/`showDialog`/`closeX`: About, Settings, Shortcuts and
   the pickers have a corner ×, close on a backdrop click whose press and release are both outside the box (a drag
   from inside does not close), close on Esc, and return the focus to the opener (or to the menu button when the
   opener sat in a closed menu). The approval sheet is unchanged (explicit decision only); prompts keep their buttons
   (Esc and focus return only). Tests in `test/ui3.test.js` and e2e.

Screenshots: `docs/qa/out/ui/before3-*` (the commit before this pass, through a worktree) and `after3-*` (ui-shots),
`after3-real-*` (real-e2e: picker, members, commands, refusal, offline, sketch).

Not verified: the real board (no command was sent to it; the owner's exact error text is unknown), the panel's
scroll behaviour in a live shell (only headless panel-test and the keyed-list unit tests), the map highlight in the
plan view (no highlight there), drag-and-drop onto a context in a real browser (not driven by the tests), Copy to the
clipboard in the app window, RTL and 200 % text for the new pieces.

## Fourth UI pass (2026-12-02): information architecture (`docs/design/11-studio-ia.md`)

Owner: "the UI is still terribly organised", and "how does the user open a workspace or a sketch or a project".

- **Layout** (`index.html`, `styles.css` rewritten head, `app.js`): top bar (mark, Workspace menu, demo chip, one
  search box = Ctrl+K palette, approval badge, ... menu with Settings / Shortcuts / About); left rail (`ui/sidebar.js`:
  Devices | Contexts tabs with counts, filter chips All/Online/Alerts/Real/Simulated, one-line rows that never unfold,
  + menu, collapses to icons with `\`); inspector only while something is selected (`I` hides it, Esc / x closes it),
  an overlay below 1100 px; map legend behind a labelled Legend button (popover, remembered), toolbar tooltips
  (`data-tip`), one icon set (`ui/icons.js`); drawer collapsed to a 32 px strip with the port's state.
- **Inspector** (`ui/inspector.js`): header (shape, name, kebab, x), Now tiles with sparklines (one `telemetry.query`
  per numeric metric, up to 6), primary actions (`ui/commands.js strip`, `lib/models.js primaryActions`, at most three;
  the first is the only filled button), tabs Commands (folded rows, same forms and wording) / Rules (list + New rule…
  dialog) / Contexts / Details (position, notes with Edit via `device.update`), Danger zone (take off the map, remove:
  `device.remove` or `sim.remove`, asks first). Context: Now (average, min-max), Add devices… / Fly to it / New rule…,
  tabs Devices / Rules / Appearance (colour, height, auto include via `context.update`), remove.
- **Palette** (`ui/palette.js`): every action of the registry in `app.js` (`ctx.actions`) plus devices and contexts;
  actions have extra words (`act.*_words`) so "project" finds Open workspace.
- **Workspaces** (`ui/workspace.js`, `lib/workspace.js`): Open workspace folder (typed path, recent five, replace or
  add), Export, Load the Newcastle demo, New empty workspace (copy first, then removals one by one: request W1).
  Sketch drawer: New sketch (template cards), Open from disk (browser-read files, `sketch.create` + `sketch.write`:
  W2), Export (downloads). Requests W1-W6: `docs/design/10-requests-UI4.md`.
- **Scale**: rem tokens, 12/13/14/16/20 type with a 13 px body, space 4/8/12/16, one shadow, 150 ms motion.
  `[hidden]` is always hidden (a `display` rule cannot override it).
- **Panel** (`Panel.qml`, `panel/DevicesView.qml`, `lib/model.js`): Devices | Contexts switch (L), the same chips, the
  primary actions first in an unfolded row, a Workspace menu whose entries open the studio. Parity: `chipMatches`,
  `commandTitle`, `primaryActions` in `tests/plugin/parity-test.mjs`.
- **City demo merge note**: the top-bar "City demo" button was already gone in this branch's base; the new top bar has
  no slot for it. If the other branch still edits `index.html`'s top bar, keep this version's `<header>` and drop the
  button.
- Removed: inline unfolding, Expand all / Collapse all, `twinlet.sidebar.expanded`, the sidebar's bottom buttons, the
  inspector's always-open forms and rule builder. Kept: in-place patching (scroll, focus, typed values), command
  wording and approval handling, member management (now in tabs), sketch-device link, About, dialogs, map styles.
- Tools: `studio/tools/ia-shots.sh` (sandbox daemon + demo + pretend board); `cdp.mjs` now scrolls an element to the
  middle before clicking. Screenshots: `docs/qa/out/ui/before4-ia-*` (previous studio) and `after4-ia-*`,
  `after4-real-*`, `after4-studio-*`, `after4-panel-*`.

Not verified in this pass: the real Chromium app window on the owner's display and its actual scale factor (headless
DPR 1.5 and 2 only), drag-and-drop of a device onto the Contexts tab in a real browser, the folder picker
(`webkitdirectory`) in the app window, opening a real exported workspace folder through the dialog against the real
daemon (only path checks and mock-control), New empty workspace against a large workspace, RTL.

## Eighth UI pass (2026-12-04): alignment, resizable panels, connected boards (`docs/design/11-studio-ia.md` § 9-11)

Owner: "fix the UI alignment, elegance to a proper layout", "UI panels have to be resizable", "the connected device
should show in the UI on top as it connects, with colour indicator", and the magnifier that opens into a search box.
Merged `wip/connection-panes` (28c2292), then repaired and finished it.

- **Grid** (`styles.css`, `index.html`): top bar, rail head and inspector head on one 40 px band; the mark in a fixed
  112 px cell (48 px under 860 px); the collapsed rail is a labelled `<nav>` of 40 px buttons in a 48 px column with
  superscript counts, an accent bar on the current list, tooltips beside the strip (`data-tip`, name and shortcut),
  the + menu beside the strip; 16 px shared text edge in lists, heads and the drawer.
- **Search magnifier**: `#cmd-box` in a fixed `.cmd-slot`; opens over the free space on hover/focus-visible from 900 px
  (150 ms, none with reduced motion); click/tap/Ctrl+K open the palette as before. `/` stays the list filter's key.
- **Panel sizes** (`lib/panes.js`, `ui/splitter.js`, `app.js`): rail, inspector, drawer, ports and live columns; 8 px
  separators with keys, double-click reset, snap-collapse, the map ≥ 40 %, per mode (docked / floating under 1100 px)
  in `twinlet.panes` (the old `twinlet.drawer` is migrated). Fixed from the WIP: the rail was squeezed to 208 px when
  the inspector was open; a drag from the collapsed rail started at 0; `applySizes` could run before it was set up.
- **Board chips** (`ui/connbar.js`, `lib/connection.js`, `lib/theme.js stateColours`): one chip per real board, 8 px
  CSS shapes per state with the word beside them, theme-derived colours, a 1.6 s ring and one toast per board on a
  change, Reconnect/Close through the serial pane, Restart… through `ctx.approvals.act('serial.open', {reset: true})`,
  folded group from three boards, Plug in a board hint. The silent clock starts at the first time the port was seen
  open (`openedAt`) until the contract has `opened_at` (`docs/design/10-requests-UI5.md`). The inspector's state word
  is the connection word; the drawer strip says "nothing received yet" for a quiet port. The top bar now stacks above
  the rail, so its menus are not cut.
- **Plugin** (`lib/model.js`, `Service.qml`, `BarWidget.qml`, `panel/DevicesView.qml`): the same functions, parity
  -tested; the bar adds the most urgent board's shape and a tooltip line; the Devices tab starts with a Boards block.
- **Tests**: `test/connection.test.js`, `test/panes.test.js`, `test/connbar.test.js`, `test/layout8.test.js`; the e2e
  driver's fifth pass (magnifier, drags, keys, persistence, floating mode, chips); `tools/ia-shots.mjs` takes the
  after8 scenes (every board state, group, menu, silent inspector, search closed/hover/focus, resize hover/dragged,
  collapsed rail tooltip). `cdp.mjs shot(file, clip)` takes a part of the page. The map contrast audit skips text at
  font-size 0.
- Screenshots: `docs/qa/out/ui/after8-ia-*`, `before8-ia-*` (the studio at d30f446), `after8-panel-*`.

Not verified: the real app window on the owner's display (headless only, DPR 1, 1.5, 2); the chips against a real
board changing state live (states were injected; the sandbox only listed the owner's board, never opened it);
Reconnect / Restart… / Close against hardware; touch taps on the magnifier; the plugin in the live shell and its
vertical bar.

## Ninth UI pass (2026-12-04): device management (`docs/design/11-studio-ia.md` § 12, requests D1-D12)

Owner: "have a proper device management system" and "options for device settings, type, models, serial port Baud
rate etc".

- **Devices view** (`ui/devmgr.js`, logic in `lib/devmgr.js`, `lib/devsummary.js`): full width over the rail, map and
  inspector (made `inert`, left as they were); opened by D, the rail head's Manage button, Workspace ▸ *Manage
  devices…*, the palette and the inspector's ⋮ *Device settings…*; ← Map / Esc / D close it. Grid (`role="grid"`,
  keyed rows, virtual above 200 rows): sortable columns, search, status and origin chips, Type / Context / Board
  menus, grouping (context, type, connection), column chooser; columns follow the table's own width. ↑ ↓ Home End
  PgUp PgDn, Space checks, Shift+click ranges, Ctrl+A, Enter/→ into the detail. Bulk bar: add to / take out of a
  context, Tags…, Connect / Disconnect (USB opens and closes for reading only, simulators start and stop), Export,
  Remove… (Delete or Keep history, through the approval path). **Pending** band: Approve… (name, then
  `device.approve` through `approvals.act`) and *Not now* (this browser; a real Reject is D6).
- **Detail pane**: the inspector's tabs (`inspector.deviceTab`) plus **Settings** and **History** (`event.list` and
  `device.logs`, 20 each); its width is a `lib/panes.js` pane (`detail`), with a splitter. ⋮: show / place on the
  map, open in the monitor, Duplicate, Export / Import settings (JSON, no keys), Forget (keeps history), Remove.
- **Settings** (`ui/devsettings.js`): draft per device, Save / Revert, "n unsaved changes", accent bar on changed
  fields, plain-word errors as you type, the leave dialog (Discard / Keep editing), and under each label what applying
  needs. Groups General / Serial connection / LAN / SSH / Simulator. Board model through the picker
  (`ui/boardpick.js`, 473 boards in `catalogue/boards.json`, families and chips, likely first; nothing preselected
  when several chips share the USB id).
- **Add a device** (`ui/addwizard.js`): How it connects (USB with likely board and access + Allow access, Simulator
  presets, LAN with pairing explained and the LAN setting's state, Raspberry Pi with an SSH check) · Name · Check.
  USB uses `serial.adopt` (reads; the protocol's hello only; firmware untouched).
- **Monitor**: opens a device's port at its own baud rate, with its line ending, and with a restart only when the
  device's "Restart on open" is on; every restart (also the card's Restart) now goes through `approvals.act`.
- **Plugin**: `lib/model.js` has the same device facts (parity-tested); the Devices tab shows "n waiting for
  approval" and a settings line in an unfolded row. Read only.

| Setting | Applied for real | How |
| --- | --- | --- |
| name, board, tags, notes, report interval | yes | `device.update` (interval also sent to an online device) |
| board for the port | yes, when plugged in | `serial.set_board` |
| port, baud rate, SSH target | yes | `device.update {transport}`; the monitor uses the baud at once (reopens an open port) |
| contexts, height | yes | `context.assign/unassign`, `device.place` |
| simulator interval, signals, start/stop, inject | yes | `sim.update`, `sim.start/stop`, `sim.inject` |
| approve, forget/remove, duplicate | yes | `device.approve` / `device.remove` / `sim.remove` through approvals; `device.add` / `sim.create` |
| line ending, restart on open, timestamps | this browser | `twinlet.devices.prefs`; used by this studio's monitor (D5) |
| open when plugged in | yes, by the daemon | registered boards open when plugged in; shown read-only, off through config.toml (see below) |
| type after creation, protocol, data bits / parity / stop / flow, encoding, Re-pair, Reject | disabled | D1, D2, D3, D7, D6 |

- **Tests**: `test/devmgr.test.js`, `test/boards.test.js` (logic), `test/devmgr-ui.test.js` (the views on the test
  DOM; also every dynamic i18n key), `tests/plugin/parity-test.mjs` (device facts). `tools/devices-e2e.sh`: the real
  daemon in a sandbox with loopback authentication on, a pretend board that waits under Pending
  (`fake-device.mjs --id garden-esp`), a USB device on a port that does not exist, a stub `ssh` (answers for
  `pi@bench-pi` only); 35 checks and the after9 screenshots (`docs/qa/out/ui/after9-devices-*`: settings at 1280x720,
  1600x1000 and 2560x1600@150 % in dark and light; simulator, SSH, history, grouped + bulk, wizard USB and LAN,
  board picker). The fake DOM gained `append` and an always-present `disabled` (as in a browser).
- Found through the screenshots: the detail's tab bar shrank to 1 px (flex child of a scroller), toasts covered Save,
  the table grew past its area, the pending band moved the table into an `auto` row, a board was preselected for an
  ambiguous USB id.

Not verified: the manager against a real board (USB ports in the pictures are injected into the store; the sandbox
daemon lists the owner's port but nothing opens it); Connect/Disconnect and baud reopen on hardware; a real LAN
board's approval over Wi-Fi (the pretend board connects over loopback); a real Raspberry Pi (stub ssh); 200+ rows in
a real browser (virtualisation is unit-tested); the file picker for Import (headless runs cannot choose a file;
`importSettings` is unit-tested); screen readers.

## Serial auto-open and link states (2026-12-04, step 3; `docs/design/10-requests-SERIAL.md`)

Owner: a re-plugged ESP32-C6 did not reconnect, and after a manual open it was sent a challenge every 2 s forever
with nothing saying why.

- The daemon now opens registered boards when plugged in and at start (no reset), backs off on busy/permission
  errors, and keeps a person's close. Handshake: 3 quick challenges, then 10 s, then 30 s, stop after 5 min.
- `lib/connection.js` (and `lib/model.js`, parity-tested) read the daemon's `link <state>: ...` ring markers first
  (connecting, online, printing, silent; probes from "(N challenges sent"); without markers the old inference runs.
  A line after a silent marker shows printing at once. Tests: `test/connection.test.js`, `tests/plugin/parity-test.mjs`.
- Device Settings ▸ "When plugged in" is now a read-only, checked box naming the config.toml key
  (`[serial.devices.<id>] auto_open = false`); the old browser preference is still stored but no longer shown as
  a choice (request S3 makes it a device field).

Not verified: the real board (only pretend boards on pseudo-terminals, `tests/e2e/serial-auto-open.sh`).

## Tenth UI pass (2026-12-04): moving around the map

Owner: "the right click to orbit in viewport is tricky, and on touchpad it doesn't work".

- `studio/map/nav.js` owns navigation for both views (MapLibre's drag, wheel, keyboard and touch handlers are off;
  double-click zoom stays). Pure, unit-tested parts with the constants at the top (`studio/map/test/nav.test.mjs`):
  drag action by button/modifier/mode, wheel classification (mouse notch vs touchpad by delta unit, size, fractions,
  multiples of 120, sideways movement and 200 ms bursts; Ctrl + small step = Chromium's touchpad pinch), two-finger
  touch (pinch/twist vs two-finger tilt), release velocity and glides, key steps. The DOM half moves the camera
  through a per-frame adapter (`map/index.js`, `lib/map-stub.js`); pitch 0-70, bearing wraps; a studio camera move
  (fit, fly-to, zoom buttons) ends a glide; a move by a person still cancels the refit on resize.
- Toolbar: **Pan | Orbit** (O; Space held = the other for one drag; `twinlet.nav` in localStorage), orbit pad
  (press = 15° / 10° step, hold = 75°/s / 40°/s, Enter = step). Cursors: grab / orbit (`map/orbit-cursor.svg`).
  `touch-action: none` and `overscroll-behavior` on the map; no context menu over it.
- Hint per input and mode, gone 4 s after first use. Shortcuts: "Moving around the map" (drawing + table).
  Settings › Navigation: drag mode, "Touchpad two-finger scroll: pans | zooms", the last gesture seen (event fields
  as the browser gave them and the verdict, `lib/mapstyle.js describeGesture`) and a try box (`ext.nav.probe`).
- `view.ext.nav` (feature-detected, not in the bridge contract): get/set {mode, touchpad}, lastGesture, onGesture,
  step, hold, stop, probe.
- Checks: `studio/tools/map-e2e.mjs` drives every input with CDP (mouse buttons and modifiers, wheel deltas as a
  touchpad and a mouse send them, Ctrl pinch, touch points, keys, the pad, Settings readout, plan view).
  Screenshots: `studio/tools/map-shots.sh --tag after10 --only nav` → `docs/qa/out/ui/after10-map-nav-*.png`.

Not verified: a real touchpad, mouse or touch screen on Wayland (synthetic events only). The readout in Settings ›
Navigation is there for that: if a touchpad's scroll is taken for a mouse wheel, it says which rule decided.

## Stubbed or interim

- Map: plan view only when WP4's module is absent; with `studio/map/` present the real 3D view loads.
- Undo/redo covers device placement and height only.
- `preview.png` is staged from the demo workspace against mock-control (WP9 request 11).

## Contract issues

`docs/design/10-requests-WP8.md` rows 2-5 are now in the contract and used; their workarounds are gone:

- Settings reads `settings.show` and changes approval mode (desktop/agent/off; off warns and asks first), internet
  features and software rendering with `settings.set`. Without a `settings.show` answer it falls back to the old
  read-only display. LAN stays on `link.set_lan`.
- Language: `Theme.language` (from `theme.show` and `theme.changed`) wins over `navigator.language`; catalogues
  load as `i18n/<lang>.json` (lowercase) with regional → base → English fallback, and switch live (`t` keeps its
  identity, views repaint; an approval sheet already showing and open dialogs keep their words until reopened).
- Links (`externalLink`) call `system.open_url` while connected and fall back to `target=_blank` when disconnected
  or on error. Both studio links are in `urls.open_allowed` (unit-tested).
- Board per port: `serial.set_board {port, fqbn}` (null forgets); `SerialPort.board` is shown as the choice.
  `device.update` still follows when the port is a device. The monitor's own baud choice stays in localStorage; a
  device's baud rate (Settings) is kept by the daemon in its transport.
- `?view=` (studio.open): `about` opens About on load, `serial`/`sketch`/`events` open that drawer; `device`/
  `context` are selected after the first snapshot. The daemon only adds `view` when it starts a new window: a studio
  that is already open does not hear about it.

## Not verified

- The studio against the real daemon (only mock-control); the session-token cookie path; the Chromium app window.
- `settings.set`, `system.open_url`, `serial.set_board` and live language switching against the real daemon (unit
  tests with a scripted rpc only; e2e.sh not re-run).
- Copy to clipboard in the app window (needs a user gesture; headless runs do not test it).
- RTL layout and 200 % text beyond CSS review.
