# Test run of the Newcastle city prompt (2026-12-02)

One real run of [`docs/prompts/newcastle-city-demo.md`](../prompts/newcastle-city-demo.md), followed step by step by
an agent (Claude Code), against a **throw-away daemon**: `tests/e2e/lib.sh` sandbox (HOME, XDG and `TWINLET_HOME` in
a temp folder, browsers guarded, no window opened: `opened-windows.log` empty), release build of this branch, network
on only for that daemon's map downloads. The Twinlet steps used the CLI equivalents of the MCP tools. The
Observatory requests were made by the agent itself, one at a time, with a descriptive User-Agent naming no person,
3–5 s apart, every answer cached on disk. No request failed or was throttled.

## Observatory requests (13 in all)

| # | Request | Answer | Time |
| --- | --- | --- | --- |
| 1 | `/sensors/json`, box -1.80, 54.90, -1.45, 55.05 | 1,534 sensors, 0.49 MB | 2.4 s |
| 2–8 | `/sensors/data/json`, one hour at 12:00 UTC, 12 environmental variables, same box | see the table below | 1.3–84 s |
| 9–16 | the chosen day, 3-hour slices 00–24 UTC | 1.43–1.46 MB each, 11.5 MB in all | 41–45 s each |

Coverage probes (distinct in-scope sensors in the hour; Environment Agency sensors also answered and were left out):

| Day | In scope | By broker | Size, time |
| --- | ---: | --- | --- |
| 2026-12-01 | 22 | aq_mesh_api 14, LORA 8 | 0.39 MB, 1.3 s |
| 2026-11-18 | 23 | aq_mesh_api 15, LORA 8 | 0.45 MB, 2.2 s |
| 2026-09-16 | 24 | aq_mesh_api 16, LORA 8 | 0.49 MB, 3.1 s |
| 2026-06-17 | 24 | aq_mesh_api 16, LORA 8 | 0.40 MB, 14 s |
| **2026-03-18** | **27** | aq_mesh_api 19, LORA 8 | 0.47 MB, 15 s |
| 2025-11-19 | 27 | aq_mesh_api 19, LORA 8 | 0.48 MB, 15 s |
| 2023-11-15 | 45 | aq_mesh_api 39, Emote 4, EML_RAIN 1, LORA 1 | 1.3 MB, 39 s |
| 2021-11-17 | 88 | aq_mesh_api 55, Emote 30, EML_RAIN 3 | 2.4 MB, 84 s |

Choice by the prompt's rule (most recent day within about 10 % of the best recent count): **18 March 2026**. All
recent days are under 40, so the prompt has the agent offer an older day; for this test the recent day was kept
(faster and lighter for the API).

## What was built and loaded

- Brokers listed in the box: People Counting 498, NE Travel Data 359, Emote 137, Council RSS 109, Wunderground 92,
  aq_mesh_api 68, Building External 65, Internal Building 50, Car Park 28, LORA 24, Citizen Science 18, Environment
  Agency 16, Bee Hives 14, Water SONS 14, EML_RAIN 9, AURN 6, Carbon Capture 6, others 1–4 each.
- Reported on 18 March 2026 (IN brokers): aq_mesh_api 19, LORA 8. **Kept: 27 sensors** (cap 60 not reached).
- Dropped channels: humidity on 4 LoRaWAN sensors (0 % all day, stuck). No sensor lost all its channels.
- `workspace_export` backup (empty sandbox), then `workspace_import` merge: **27 simulators, 10 contexts, 20 rules**,
  nothing skipped, 0.09 s. Contexts: Haymarket and University 9, West Newcastle and the Tyne valley 4, Gosforth 3,
  Heaton and Byker 3, City centre 2, South Gateshead 2, Gateshead Quays 1, Benton and the Coast Road 1, Arthur's
  Hill and Fenham 1, Walker and Wallsend 1. The bundled demo's ids were reused for the 3 of its 4 sensors that reported.
- `map_fetch_area`, one at a time: city centre 1,237 buildings (28 s), Quayside 1,197 (33 s), Jesmond 1,265 (55 s).
- `device_list`: 27 of 27 `uo-` devices online 8 s after the buildings. `telemetry_wait` NO2 on three devices gave
  23.9, 73.6 and 11.5 ug/m3, each found in that device's CSV at rows 45–48 (about 2.3 minutes after import).
- After 25 s more: 3 of 20 rules triggered (Arthur's Hill and Fenham, Haymarket and University, West Newcastle);
  `context_summary` City centre: 2 of 2 online, NO2 average 45.7.
- `map_snapshot`: whole set at zoom 11.6 (clusters, alert hatching) and the core in 3D with buildings, PNGs in
  `docs/qa/out/city/` (not committed: `01-overview.png`, `03-core-3d.png`).

## Problems found in the prompt, and the fixes

1. The cost of the chosen day was stated as "8 x the probe"; it is about 24 x (8 slices of 3 hours). Fixed, with
   the measured sizes and times.
2. The check of a replayed value said the replay starts at the first CSV row; it starts at the import, so after a
   minute or two the value is some 20–50 rows in. Fixed: find the value in the column.
3. `map_snapshot {"context_id": ...}` framed the 1 km City centre context at street level with neither of its devices
   in view (image discarded). The prompt now uses explicit cameras. Fixed in the product the same day: a context or
   device snapshot is framed by the studio's `fit` (`docs/design/09-implementation-notes.md` § Map framing).
4. The overview at zoom 12 left the eastern contexts outside the frame; now 11.3.
5. Older days: the prompt now gives the measured 2021 and 2023 counts and the slow answers (84 s for one hour).
6. Added the CLI equivalents table, since a person or an agent without MCP can follow the same steps.

The steps that needed no change: the broker lists, the selection and stuck-channel rules, the workspace shape
(imported first time, `devices` entries without `uid`/`board`/`firmware` accepted), merge without approval, the three
building areas under 4 km², and the rule windows (alerts within 30 s).
