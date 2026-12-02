# 10 · Requests from the city demo (All of Newcastle, 2026-12-02)

Each row is a contract change the city demo wanted. The city demo itself was removed by owner decision on the same day
(it does not ship; [`docs/prompts/newcastle-city-demo.md`](../prompts/newcastle-city-demo.md) is a community prompt
instead), so the rows marked **withdrawn** no longer apply; the others still concern code that stayed (the map's
many-device mode and heat layer, the device list's grouping, one process per simulator). `09-implementation-notes.md`
§ Many devices says what stayed.

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| C1 | **withdrawn** (city demo removed) | A `demo.load {name: "bundled" \| "city", mode}` method (and MCP tool `demo_load`) instead of magic `path` values in `workspace.import`, with a result that also says what was downloaded and which building tiles to fetch | `workspace.import {"path": "demo-city"}` (like the existing `"demo"` alias); the tiles are fixed in `twinlet_geo::city::CORE_TILES`, `studio/lib/city.js` and the CLI, kept equal by tests; agents are told in the guide |
| C2 | WP0 (`methods.json`) | `job.cancel {job_id}` (safety `write`), so a long call can be stopped without closing the connection, and a `job_id` in `approval_required`/results so a client can match `job.progress` to its call (WP5 request 5 is the same gap) | The daemon stops when the caller goes (`Caller.cancel`: socket no longer writable or studio WebSocket closed); the studio uses a connection of its own for the import and closes it to cancel |
| C3 | **withdrawn** (city demo removed) | `UPSTREAM_BUSY` / `UPSTREAM_FAILED` texts name "the OpenStreetMap server"; make them generic ("{service} is busy", "{service} answered with an error") with a `service` field | `detail` starts with "Urban Observatory API:"; the studio shows its own words for the city download |
| C4 | **withdrawn** (city demo removed) | A `CANCELLED` code for a call stopped by its caller or a shutdown | `INTERNAL` "the city download was cancelled" (only ever sent to a caller that has gone) |
| C5 | WP0/WP9 (`viewer/bridge.json`) | `setHeat {values: {device_id: 0..1}} \| null` and a `lod` read-out, so hosts need no `ext` feature detection (the fly-over part, `flyTo`/`cameraFor`/`stop`, is withdrawn with the city demo's Fit city and tour) | `view.ext.setHeat`, `ext.lod` (the plan view has none; the studio hides Heat there) |
| C6 | WP0/WP9 (`ViewDevice`) | Optional `kind` (air, weather, water, noise, bees, other) and `value` (the number the heat layer uses), so the view can colour and filter without a side channel | The studio filters by kind before `setDevices` and sends heat values through `ext.setHeat` |
| C7 | WP0 (`defs.Device` or `Context`) | A `group`/`category` field (or tag convention) for devices, so long lists can be grouped without geometry | The studio groups by the first context that lists or contains a device (`groupDevices`) |
| C8 | **withdrawn** (city demo removed) | `observatory_api` (or a generic `[demo]` table) so a test rig or mirror can be configured in `config.toml` | `Options::city_fetch` for tests, `TWINLET_OBSERVATORY_API` for development |
| C9 | WP3/WP0 (`SimSpec`, supervision) | A way to run many simulated devices in one `twinlet sim run` process (a batch spec, inject lines carrying `sim_id`), for hundreds of replayed devices | One process per simulator, now single-threaded: about 2 MB PSS each (300 replayed devices ≈ 600 MB of simulator processes; the real city set is 23, ≈ 54 MB); `docs/qa/perf.md` |
| C10 | WP0 (`Rule`) | A relative condition (e.g. "above this device's own daily median by 50 %") or per-device thresholds, because low-cost sensors read high and a fixed 40 µg/m³ keeps some neighbourhoods red all day | Fixed thresholds (NO2 40, PM2.5 25 µg/m³) explained in `demo/city/README.md` |
