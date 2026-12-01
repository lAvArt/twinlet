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
node --test studio/test/                      # 60 tests
studio/test/e2e.sh                            # 14 checks, screenshots in studio/test/out/
assets/brand/tools/check-logo.sh              # SVG vs PNG at 16/48/256 px, librsvg and Chromium
```

## Stubbed or interim

- Map: plan view only when WP4's module is absent; with `studio/map/` present the real 3D view loads.
- Undo/redo covers device placement and height only.
- `preview.png` is staged from the demo workspace against mock-control (WP9 request 11).

## Contract issues

See `docs/design/10-requests-WP8.md` (approval-mode setter, language source, open-URL, per-port board choice).

## Not verified

- The studio against the real daemon (only mock-control); the session-token cookie path; the Chromium app window.
- Copy to clipboard in the app window (needs a user gesture; headless runs do not test it).
- RTL layout and 200 % text beyond CSS review.
