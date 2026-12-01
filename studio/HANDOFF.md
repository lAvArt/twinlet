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
node --test studio/test/                      # 93 tests
studio/test/e2e.sh                            # 21 checks, screenshots in studio/test/out/
studio/tools/ui-shots.sh [--tag before|after] # Serial drawer + device list, dark/light, into docs/qa/out/ui/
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
  `device.update` still follows when the port is a device. The baud rate stays in localStorage.
- `?view=` (studio.open): `about` opens About on load, `serial`/`sketch`/`events` open that drawer; `device`/
  `context` are selected after the first snapshot. The daemon only adds `view` when it starts a new window: a studio
  that is already open does not hear about it.

## Not verified

- The studio against the real daemon (only mock-control); the session-token cookie path; the Chromium app window.
- `settings.set`, `system.open_url`, `serial.set_board` and live language switching against the real daemon (unit
  tests with a scripted rpc only; e2e.sh not re-run).
- Copy to clipboard in the app window (needs a user gesture; headless runs do not test it).
- RTL layout and 200 % text beyond CSS review.
