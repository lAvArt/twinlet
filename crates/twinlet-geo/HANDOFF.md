# WP4 hand-off: map (geo service, map view, demo)

Owned paths: `crates/twinlet-geo/`, `studio/map/`, `studio/vendor.lock.json`, `demo/`. Requests to other packages:
`docs/design/10-requests-WP4.md`.

## What was built

**`crates/twinlet-geo`** — `service(env)` implements `map.search`, `map.fetch_area`, `map.import_extract`,
`map.remove_area`, `model.import`, `model.remove`; `main(args)` handles `twinlet geo convert|import-obj|query|call`.

- Overpass client (`net.rs`): the contract's query template, one request at a time (mutex), `[timeout:25]` plus a
  40 s client timeout, `User-Agent: twinlet/<version> (open-source Omarchy plugin; https://github.com/lAvArt/twinlet)`,
  back-off on 429/502/503/504 honouring `Retry-After` (2 retries, 5 s doubling, never more than 60 s inside a call),
  endpoints tried in order, response capped at 64 MB, raw answer cached in `cache/overpass/<sha256(query)>.json` and
  reused unless `refresh`. `AREA_TOO_LARGE` is checked before any network use; `NETWORK_DISABLED` when
  `TWINLET_NO_NETWORK=1` or `map.network = false`.
- Readers (`readers.rs`, `pbf.rs`): Overpass JSON (with `out geom` or node references), `.osm` XML (also Overpass XML
  with inline `nd lat/lon`), `.osm.pbf` (two passes, memory follows what is drawn), GeoJSON extracts whose
  properties are OSM tags. Multipolygon relations are assembled into rings (holes kept, unclosable rings dropped).
- Layers (`layers.rs`): the contract's class mapping and height rule, `part`/`has_parts`, whole-feature bbox
  clipping, 7-decimal rounding. Area store (`store.rs`): `areas/<id>/` written to a temp directory and renamed,
  `areas/index.json` rebuilt from the directories.
- Nominatim: only on `map.search`, ≥ 1 s between requests (process-wide), cached in `cache/geocode/`, off with
  `map.geocoder = "off"` (answers `NETWORK_DISABLED`).
- OBJ (`obj.rs`): `v/vn/vt/f` (triangles, quads, convex n-gons, negative indices), `usemtl` + `mtllib` `Kd`, 20 MB /
  200,000-face limits (`MODEL_INVALID` with `max_faces`), Y-up → Z-up (`-z` becomes north), `unit_scale`, recentred
  with the lowest point on the ground. The stored `model.obj` is this normalised, triangle-only copy (plus
  `model.mtl` when colours exist); the original is only read.
- Config: `[map]` of `config.toml` is read on every call (`network`, `overpass_endpoints`, `geocoder`,
  `max_area_km2`); the daemon owns the file.
- `examples/geo-cli.rs`: `twinlet geo` without building the whole runtime (used by `demo/tools/build-demo.sh`).

**`studio/map/`** — `index.js` exports `createMapView(element, {dataBase})` (the path `studio/lib/mapview.js` of WP8
imports). Every call and event of `contracts/viewer/bridge.json`; payloads are validated (`validate.js`) and a bad
one rejects and emits `error {code: "INVALID_PAYLOAD"}`. MapLibre fill-extrusion buildings (walls `surface`, a thin
roof cap `raised`, flat shading, `line` ground outline, selected outline `accent`), roads by class (paths and rail
dashed), water, green; contexts as flat areas or prisms in their tone at 14 %, triggered outline `bad` 2 px + `!`;
devices as DOM markers (filled disc online, ring offline, dotted ring never seen, dashed pending, `s` when
simulated, one ring on `pulse`, none under reduced motion) with a stem scaled to `height_m`; models through a
three.js custom layer (theme style: `raised` faces + `foreground` edges; source style: `.mtl` colours). Modes
`place_device`, `place_model`, `draw_context` (click corners, Enter/double-click closes, Esc cancels), `pick_building`
(full outline from the area file, thinned to ≤ 200 points). `whenIdle` waits for area/model loads, MapLibre `idle`
and two painted frames. `ready` is replayed to late listeners. Attribution is a plain-text element listing every
area's `attribution` (always including "© OpenStreetMap contributors"); `setOptions({attribution:false})` is refused
while an area is shown.

**`demo/`** — Newcastle upon Tyne: one Overpass fetch (~3 km², 1,090 buildings), four Urban Observatory air-quality
monitors recorded on 2026-11-30 and replayed by simulated devices, three contexts, two rules, one sample OBJ.
Details, sources, licence check and labelling: `demo/README.md`, `demo/NOTICE`, `demo/demo.json`.

## Commands that pass (2026-12-01, offline, `CARGO_TARGET_DIR=$HOME/.cache/twinlet/build-wp4`)

```
cargo test --offline -p twinlet-geo          # 17 unit + 10 service + 5 demo tests
node --test studio/map/test/*.test.mjs       # 18 tests (Node 22+ refuses folder arguments)
studio/map/fetch-vendor.sh                   # (once, network) then:
studio/map/test/render.sh                    # 4 screenshots in studio/map/test/out/, all checks true
grep -RIl "https\?://" studio/map --include=*.js --include=*.html | grep -v vendor   # prints nothing
```

## Decisions where the docs were silent

- Area ids: `id` if given, else a slug of `name`, else `area-<hash>`. `map.fetch_area` with an existing id and the
  same bbox answers `cached: true` without a request; a different bbox without `refresh` answers `ALREADY_EXISTS`.
  `map.import_extract` / `model.import` with an explicit existing id: `ALREADY_EXISTS`; a derived id gets `-2`, `-3`.
- An area always lists all four layers (empty collections are written) so the viewer needs no special case.
- An upstream error that is not "busy" (HTTP 400/5xx other than 502–504, unreachable host) is `INTERNAL` with a plain
  detail: errors.json has no code for it.
- The map view never requests the discrete GPU: MapLibre's default `powerPreference: 'high-performance'` is overridden
  with `'low-power'`.
- No road or place labels: MapLibre text needs a glyph server, which the sealed page cannot reach. Device and context
  labels are DOM. A local glyph set could be added later behind the same contract.
- The demo's sensor credit travels in the area's `attribution` string (so every map image and snapshot carries it),
  in every device's `notes` and context's `description`, and in `demo/demo.json` for the studio; `Workspace` has no
  field for it.
- The demo trims footpaths and rounds to 6 decimals to keep every file under 512 KiB (the contract's "rounded to
  7 decimals" is an upper bound).

## Contract issues (proposed changes for WP9)

1. `errors.json`: add `UPSTREAM_FAILED` ("The OpenStreetMap server answered with an error: {detail}") instead of
   overloading `INTERNAL` for a bad upstream answer.
2. `$defs/Workspace` (or `Area`): an optional `attribution`/`notes` field for data credits beyond OSM, so the demo
   credit need not ride in `Area.attribution`.
3. `$defs/Signal` `replay`: state the semantics (one CSV row per telemetry tick, header row names columns, `file`
   relative to the workspace folder, `loop` at the end). The demo assumes exactly this.
4. `bridge.json` `setOptions.max_fps`: the view has no continuous animation (the telemetry ring is a 280 ms CSS
   animation), so the value is stored but has nothing to cap; either drop it or define it as the ring/pulse rate.
5. `contracts/project.json` still has `shell_plugin_id` `io.github.twinise.twinlet` (decision 14; not WP4's file).

## Not verified

- Live Overpass and Nominatim through the service code: tests use local fake servers. The real Overpass answer used
  for the demo was fetched with curl (same query and User-Agent); the service's HTTP client was not pointed at the
  public servers (deliberately, to keep tests offline).
- `studio/map/fetch-vendor.sh` network path: run here with `--from` on tarballs downloaded with curl from the same
  registry URLs (integrity matched); the `urllib` download branch itself was not executed.
- The map view in a visible Chromium window on this laptop, interactive modes by mouse (draw, pick, place) and theme
  switching speed (< 100 ms) were not measured; only headless SwiftShader rendering was checked.
- The view mounted inside WP8's real studio and fed by WP2's daemon (`/data` route, session cookie): integration is WP9.
