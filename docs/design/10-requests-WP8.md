# 10 · Requests from WP8 (studio shell, README, site)

Each row is a change WP8 needs outside its own paths, with the workaround in place today.

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| 1 | WP9 (`docs/qa/twinise-allowlist.txt`) | Add the WP8 entries below to the allow-list | Verified with the same list in a temp file: the acceptance grep prints nothing for WP8's paths |
| 2 | WP0/WP9 (contract) | No control method sets the approval mode (`Config.safety.approval`). Settings shows it read-only with the `config.toml` line. Proposal: `config.set_approval {mode}`, class `human` | Read-only display |
| 3 | WP0/WP9 (contract) | No method or notification gives the studio the Omarchy language (05-ux.md says the studio follows `~/.config/omarchy/language` live). Proposal: `language` field in `theme.show`/`theme.changed`, or `i18n.show` + `i18n.changed` | Studio uses `navigator.language`, catalogues from `studio/i18n/<lang>.json`, English fallback |
| 4 | WP0/WP9 (contract) | No way to open a link in the user's default browser from the studio app window. Proposal: `system.open_url {url}` limited to the `project.json` URLs | Links are `target=_blank rel="noopener noreferrer"`; in the Chromium app window they open a browser tab of the studio profile |
| 5 | WP0/WP9 (contract) | Store a board choice for a port with no device yet (same as WP7 request 5: `serial.set_board {port, fqbn}`) | Studio remembers the choice per adapter (USB vid:pid:serial) in localStorage and calls `device.update` once the port is a device |
| 6 | WP2 | Embed `studio/` without `studio/test/`, `studio/tools/` and `studio/HANDOFF.md` (dev only) | — |
| 7 | WP2 | Serve `studio/i18n/*.json` as static files (they are), and keep `/rpc` same-origin with the page (the client builds `ws(s)://<host>/rpc`) | — |
| 8 | WP2 | `sketch.flash` from the studio passes `target {via:"serial", port, board}` when the board on a port is not a device yet (the schema allows it; the notes only mention `device_id`) | — |
| 9 | WP2/WP5 | CR1: `twinlet studio` opens the default browser when `omarchy-launch-webapp` is absent; README "Any Linux" relies on it | README text only |
| 10 | WP9 (release) | Release asset names `twinlet-<version>-<arch>-linux-musl.tar.gz` with one file `twinlet` (as WP7 request 6); README's any-Linux steps use them. Publishing a `SHA256SUMS` asset would let the README use `sha256sum -c` | README says "compare with the SHA-256 on the release page" |
| 11 | WP9 | Retake `preview.png` (and `site/img/preview.png`) from the integrated build with a real theme, once the map and daemon are merged; the current still is staged by `studio/tools/preview-inject.js` against mock-control | Interim still committed |
| 12 | WP9 | Re-run `python3 assets/tools/third-party-notices.py > THIRD_PARTY_NOTICES.md` after regenerating `Cargo.lock` | Generated from today's lock |
| 13 | WP4 | Keep `createMapView` exported from `studio/map/index.js` (the studio imports `../map/index.js`; one constant in `studio/lib/mapview.js` otherwise) | Falls back to the plan view if the import fails |

## Proposed allow-list lines for WP8 (request 1)

```
Copyright (c) 2026 Twinise and LAS Leicester Ltd
^./assets/brand/
^./assets/tools/third-party-notices.py:
^./studio/brand/powered-by-twinise-dark.svg:
^./site/img/powered-by-twinise-dark.svg:
^./site/img/twinise-logo-white.svg:
^./site/index.html:
^./site/site.css:
^./README.md:
^./THIRD_PARTY_NOTICES.md:
^./studio/lib/notices.js:
^./studio/lib/version.js:
^./studio/styles.css:
^./studio/ui/dialogs.js:
^./studio/test/contracts.test.js:
^./studio/test/readme.test.js:
^./studio/tools/e2e-driver.mjs:
```

## URL check note

`grep -RhoE 'https?://…' site README.md` also prints `http://www.w3.org/2000/svg` (the SVG namespace, not a link) and
the URLs inside `site/fonts/OFL-*.txt` (the font licences, which the OFL requires to travel unchanged with the fonts).
Neither is a request the site makes. WP9 may exclude `site/fonts/*.txt` and the namespace from the check.
