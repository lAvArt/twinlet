# Newcastle city demo: a prompt for your own agent

> **Community recipe, not part of Twinlet.** Twinlet does not ship a city-wide demo and never downloads one by
> itself; the only bundled demo is the small offline one (four Observatory sensors, `workspace_import {"path":
> "demo"}`). This page is a prompt you can give your own AI agent so that it builds a city-wide workspace from real,
> recorded Urban Observatory readings, using only Twinlet's existing MCP tools. It is offered as is, for testing.
>
> Recorded public data, replayed. Not live. Sensor data: Urban Observatory, Newcastle University, CC BY 4.0.
> Map data © OpenStreetMap contributors (ODbL). Twinlet is not affiliated with or endorsed by Newcastle University
> or the Urban Observatory.

## What you need

- Twinlet installed and running (`twinlet doctor` says so), with **Internet features** on in Settings (buildings come
  from OpenStreetMap through `map_fetch_area`).
- An agent connected to Twinlet over MCP (`twinlet mcp`) that can also **make HTTPS requests and write files** on
  your computer (for example Claude Code with its shell). Twinlet has no tool that fetches other websites or writes
  CSV files, so the agent does those two things itself.
- About 10–40 MB of free disk for the downloaded answers, and 10–30 minutes (the Observatory answers a 3-hour slice of
  one day in a few seconds to a minute or more; older days are slower).

Copy everything inside the block below into your agent. A test run of this prompt, with its counts, is in
[`docs/qa/city-prompt-run.md`](../qa/city-prompt-run.md).

````text
You are going to build a city-wide Twinlet workspace for Newcastle upon Tyne from REAL recorded readings of the
Newcastle Urban Observatory, replayed by simulated devices. Work through the steps in order. Use only Twinlet's
existing MCP tools (or the same commands through the `twinlet` CLI) plus your own ability to make HTTPS requests and
write files. Read Twinlet's guide first: call `guide` with topic `contexts`.

HARD RULES
1. Real data only. Every value you replay must be a reading the Observatory recorded. Never invent, interpolate
   across gaps longer than described below, smooth, scale or "fill in" sensors. If something is missing, leave it
   out and say so.
2. Ask the user before you download anything, and before any Twinlet call that answers `approval_required`
   (show them the approval's summary; never approve on their behalf). Say what you will fetch and roughly how big.
3. Be polite to the public API (rules under POLITENESS). One request at a time. Stop when it says it is busy.
4. Stay inside Twinlet's limits: map areas of at most 4 km² each and only a few of them; tens to at most about
   150 devices (each replayed device is one small process of about 2 MB; Twinlet is built for tens of devices).
   Default cap: 60 devices. If more sensors qualify, keep the cap, say how many you left out and why.
5. Label everything you create: every device note and context description contains
   "Recorded public data, replayed. Not live." and every device note carries the credit
   "Sensor data: Urban Observatory, Newcastle University, CC BY 4.0, recorded <day>." and the line
   "Not affiliated with or endorsed by Newcastle University or the Urban Observatory."
   Repeat the credit whenever you show the data to the user.
6. Leave out anything about people: people counting, traffic and number plates, car parks, CCTV, indoor sensors in
   occupied buildings, privately hosted kits.

STEP 1 - Check Twinlet
- `system_status`: the service is up and nothing needs attention.
- `map_show`: `network` must be true (Internet features on). If it is false, ask the user to turn it on in
  Twinlet's Settings, or skip the buildings in step 8.
- Ask the user (one message): which folder to use for the files (suggest `~/twinlet-city/`), the device cap
  (suggest 60), and whether you may now download the Observatory's sensor list (about 0.5 MB) and one hour of
  readings for each of 4-6 candidate days (0.4-2.5 MB each) to choose a day. Wait for the answer.

STEP 2 - The sensor list (one request)
GET https://api.v2.urbanobservatory.ac.uk/sensors/json?limit=5000&bbox_p1_x=-1.80&bbox_p1_y=54.90&bbox_p2_x=-1.45&bbox_p2_y=55.05
Save the raw answer as <folder>/raw/sensors.json. It has `Sensors`: a list of objects with `Sensor_Name`,
`Broker_Name`, `Sensor_Centroid_Latitude`, `Sensor_Centroid_Longitude`, `Sensor_Height_Above_Ground`. Count the
sensors per `Broker_Name`; you will report this table at the end.

Brokers IN (operated by the Observatory, measuring the environment):
  aq_mesh_api (AQMesh air monitors), LORA (LoRaWAN air sensors), Emote Air Quality Sensor,
  Building External Sensor (outdoor), Water SONS, EML_RAIN, School Weather station, Weather Station,
  EML 3d wind sensor.
Brokers OUT, with the reason you give the user:
  People Counting API (people), NE Travel Data API (traffic, number plates, journey times), Car Park (car parks),
  Newcastle Council RSS feed (a council feed, not a sensor), Wunderground API (third-party weather network),
  Environment Agency Data API, AURN Sensor, BGS API (third parties), Internal Building Sensors and Foobot API
  (indoor, occupied buildings), Citizen Science Kits (privately hosted, often at homes), Key Building Strain
  Guages and Nortech Power Sensor (structural or electrical, not environment), Carbon Capture, elm_sensors,
  Hawkeye, Weather XML, and any broker not listed (unclear purpose or operator: leave out and mention it).

STEP 3 - Choose a day with good coverage
Most listed sensors are silent on any given day, and coverage changes a lot over the years. For example on
30 November 2026 only 23 in-scope sensors reported (15 AQMesh, 8 LoRaWAN), out of 1,534 listed. So do not assume a
date: probe 4-6 candidate days and choose.
- Candidates: yesterday, about one week ago, and about 2, 6, 9 and 12 months ago, all weekdays. If the user asked for
  a particular day, probe it too.
- Probe each with ONE request for one hour at midday (UTC), same box, the variables below:
  GET https://api.v2.urbanobservatory.ac.uk/sensors/data/json?start=<day>T12:00:00&end=<day>T13:00:00&limit=-1&bbox_p1_x=-1.80&bbox_p1_y=54.90&bbox_p2_x=-1.45&bbox_p2_y=55.05&variables=NO2&variables=PM2.5&variables=PM10&variables=O3&variables=Temperature&variables=Humidity&variables=Sound&variables=Rain&variables=Rainfall&variables=Wind%20Speed&variables=Water%20Level&variables=River%20Level
  The answer has `Readings` (objects with `Sensor_Name`, `Variable`, `Value`, `Timestamp`, `Flagged`) and
  `Sensors` (an object keyed by sensor name, with the same fields as the list; use it for sensors the list lacks).
  Count distinct `Sensor_Name` per broker, IN brokers only.
- Choose the most recent candidate whose in-scope count is within about 10 % of the best candidate. If every recent
  candidate (last 12 months) has fewer than about 40, tell the user: the network reports fewer sensors now than in
  earlier years; offer an older day (a November 2021 day had 88 in a one-hour probe, a November 2023 day 45) and say
  it downloads much more slowly (that 2021 probe took 84 s and 2.4 MB for one hour).
- Show the user the candidates and their counts, the day you recommend, and what the full day will cost: 8 requests
  of 3 hours each, so about 24 times the probe's size (in the test run a 0.47 MB probe meant 11.5 MB for the day,
  about 42 s per request). Ask before downloading it.

STEP 4 - Download the chosen day
Eight requests, one 3-hour slice each (00-03, 03-06, ... 21-24 UTC; the last ends at <next day>T00:00:00), same
box and variables as the probe, `limit=-1`. Save each raw answer as <folder>/raw/<day>/slice-HH.json before you
process anything. Skip slices you already have (a stopped run continues where it stopped).

STEP 5 - Select and resample (write a small script; keep the raw files unchanged)
- Variables to metric keys (unit, plausible range; drop readings outside it):
  NO2 -> no2 (ug/m3, 0-1000), PM2.5 -> pm25 (ug/m3, 0-1000), PM10 -> pm10 (ug/m3, 0-1000), O3 -> o3 (ppb, 0-500),
  Temperature -> temp (C, -40-60), Humidity -> hum (%, 0-100), Sound -> sound (dB, 0-140),
  Rain and Rainfall -> rain (mm, 0-200), Wind Speed -> wind (m/s, 0-80), Water Level and River Level -> level (m, -20-50).
  Ignore every other variable (battery, device-internal values).
- Drop readings with `Flagged: true`. Slices meet at their edges: count a (sensor, variable, timestamp) once.
- Resample to 96 steps of 15 minutes (00:00-23:45 UTC): the mean of the readings in each step, one decimal.
- Keep a channel (sensor + metric) only if it has readings in at least 8 of the 96 steps AND it changes during the
  day. A channel that reads one value all day (humidity 0 %, PM 0.0) is stuck: drop it and list it.
- Empty steps of a kept channel repeat the previous step's value (the first steps take the first value). That is
  the only filling allowed; say how many steps were filled.
- Keep a sensor if at least one channel is kept, it belongs to an IN broker, and it reported on the chosen day.
- If more sensors qualify than the cap, keep those with the most kept channels first, then by name, and list the
  rest as left out because of the cap.

STEP 6 - Devices, neighbourhood contexts and rules
- Device id: `uo-` + the sensor name in lower case without a leading `per_airmon_`, underscores as hyphens, at most
  40 characters (add -2, -3 on a clash). Four sensors are already in Twinlet's bundled demo; reuse its ids so that
  loading both never shows a sensor twice: PER_AIRMON_MONITOR1135100 -> uo-queen-victoria-rd,
  PER_AIRMON_MESH1968150 -> uo-bigg-market, PER_AIRMON_MONITOR1157100 -> uo-st-james-blvd,
  PER_AIRMON_MONITOR1056100 -> uo-gateshead-hwy.
- Device name (at most 60 characters): "<type> · <neighbourhood> <n>", numbered west to east, with type
  Air monitor (aq_mesh_api), LoRa air sensor (LORA), Air sensor (Emote), Outdoor sensor (Building External),
  Water sensor, Rain gauge, School weather station, Weather station, Wind sensor.
- Tags: `replay`, `urban-observatory`, and one kind tag: `air`, `weather`, `water` or `noise` (the studio's type
  chips read it). Position: the sensor's latitude, longitude and height above ground (2 m if missing).
- Neighbourhood by position only (first box that contains it, [west, south, east, north]; never by the name):
  city-centre "City centre" [-1.6265, 54.9690, -1.6040, 54.9775]
  quayside "Quayside" [-1.6150, 54.9668, -1.5900, 54.9690]
  haymarket-university "Haymarket and University" [-1.6265, 54.9775, -1.6040, 54.9840]
  gateshead-quays "Gateshead Quays" [-1.6150, 54.9600, -1.5850, 54.9668]
  ouseburn "Ouseburn" [-1.5900, 54.9668, -1.5700, 54.9790]
  jesmond "Jesmond" [-1.6150, 54.9840, -1.5850, 54.9990]
  heaton-byker "Heaton and Byker" [-1.5850, 54.9700, -1.5400, 54.9950]
  benton-coast-road "Benton and the Coast Road" [-1.5850, 54.9950, -1.5300, 55.0200]
  arthurs-hill-fenham "Arthur's Hill and Fenham" [-1.6700, 54.9690, -1.6265, 54.9900]
  elswick-benwell "Elswick and Benwell" [-1.6700, 54.9550, -1.6150, 54.9690]
  gosforth "Gosforth" [-1.6400, 54.9990, -1.5850, 55.0300]
  kenton-fawdon "Kenton and Fawdon" [-1.6900, 54.9900, -1.6400, 55.0300]
  gateshead "Gateshead" [-1.6400, 54.9300, -1.5600, 54.9600]
  south-gateshead "South Gateshead" [-1.6600, 54.9000, -1.5300, 54.9300]
  walker-wallsend "Walker and Wallsend" [-1.5400, 54.9600, -1.4500, 55.0300]
  west-newcastle "West Newcastle and the Tyne valley" [-1.8000, 54.9300, -1.6700, 55.0500]
  north-newcastle "North Newcastle" [-1.6900, 55.0300, -1.4500, 55.0500]
  anything else: wider-tyneside "Wider Tyneside"
- One context per neighbourhood that has devices: id `uo-<area id>`, footprint a rectangle around its members plus
  about 250 m (0.00225 degrees of latitude, 0.0039 of longitude), members listed explicitly, `auto_include: false`
  (so a context never collects the user's own devices), tone 1-6.
- Rules, per context that has the metric (one recorded step is replayed every 3 s, so 15 s of replay is 75 recorded
  minutes): `{"kind": "threshold", "metric": "no2", "aggregate": "avg", "window_s": 15, "op": "gt", "value": 40,
  "hold_s": 9}` and the same for pm25 with value 25, each with a `notify` action whose message ends
  "(replayed recording, not live)". Call 40 and 25 ug/m3 "a readable line", never a legal limit, a breach or a health
  alert: these are low-cost sensors and several read high all day.

STEP 7 - Write a workspace folder, back up, import
- Files: <folder>/workspace-<day>/workspace.json and <folder>/workspace-<day>/replay/<device id>.csv. Each CSV has
  a header `ts,<metric keys...>` and 96 rows (`2026-03-18T00:00:00Z,23.4,...`). Replay paths in the workspace are
  relative to the folder; Twinlet copies them into its own data folder on import, so the folder may be deleted later.
- workspace.json (the `Workspace` object of Twinlet's data model; this shape was tested):
  {"twinlet_workspace": 1,
   "home": {"lat": <mean lat>, "lon": <mean lon>, "zoom": 12, "label": "Newcastle (recorded <day>, replayed)"},
   "sims": [{"id": "uo-mesh2066150", "name": "Air monitor · City centre 1", "interval_ms": 3000,
             "metrics": [{"key": "no2", "unit": "ug/m3", "kind": "number",
                          "signal": {"kind": "replay", "file": "replay/uo-mesh2066150.csv", "column": "no2", "loop": true}}]}],
   "devices": [{"id": "uo-mesh2066150", "name": "Air monitor · City centre 1", "kind": "sim", "simulated": true,
                "transport": {"type": "tcp"}, "status": "never_seen", "metrics": [{"key": "no2", "unit": "ug/m3", "kind": "number"}],
                "commands": [], "created_at": 0, "position": {"lat": 54.97, "lon": -1.61, "height_m": 2.5},
                "tags": ["replay", "urban-observatory", "air"], "notes": "<label, source sensor and broker, credit, no-affiliation line>"}],
   "contexts": [{"id": "uo-city-centre", "name": "City centre", "description": "... Recorded public data, replayed. Not live.",
                 "footprint": {"type": "Polygon", "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]]},
                 "members": [{"device_id": "uo-mesh2066150"}], "auto_include": false, "tone": 1, "created_at": 0}],
   "rules": [{"id": "uo-city-centre-no2", "name": "City centre: NO2 high", "scope": {"context_id": "uo-city-centre"},
              "kind": "threshold", "metric": "no2", "aggregate": "avg", "window_s": 15, "op": "gt", "value": 40, "hold_s": 9,
              "actions": [{"type": "notify", "message": "City centre: average NO2 above 40 ug/m3 (replayed recording, not live)"}]}]}
  Every simulator needs a matching entry in `devices` (same id): that is where its position, tags and notes come from.
- Back up what the user has now: `workspace_export {"path": "<folder>/backup-before-city"}` (no approval).
- `workspace_import {"path": "<folder>/workspace-<day>", "mode": "merge"}`. Merge needs no approval and never
  deletes anything; ids that already exist are skipped and listed. Never use "replace" unless the user asks for it
  (it deletes their devices, contexts, rules and simulators and needs their approval).
- Check the answer: `added.sims`, `added.contexts`, `added.rules` and `skipped`.

STEP 8 - Buildings for the dense core (optional; ask first)
Three areas, one call each, one after another, each under the 4 km² limit (about 3 km² each):
  map_fetch_area {"id": "uo-core-centre", "name": "Newcastle city centre", "bbox": [-1.628, 54.965, -1.600, 54.982]}
  map_fetch_area {"id": "uo-core-quayside", "name": "Quayside, Ouseburn and Gateshead Quays", "bbox": [-1.600, 54.960, -1.572, 54.976]}
  map_fetch_area {"id": "uo-core-jesmond", "name": "Jesmond and Sandyford", "bbox": [-1.615, 54.982, -1.587, 54.996]}
A dense tile can take 30-60 s (28, 33 and 55 s in the test run). `UPSTREAM_BUSY`: wait a minute and try that one again, once. Do not add more or
larger areas: everywhere else the sensors stand on a plain ground, and you say so.

STEP 9 - Verify
- `device_list`: count the `uo-` devices; all should become `online` within a few seconds.
- `telemetry_wait {"device_id": <two or three of them>, "metric": "no2"}`: quote each value with its `ts` (Unix
  milliseconds). Check that the value appears in that device's CSV column: the replay started at the first row when
  you imported and moves one row every 3 s (one recorded day in 4 min 48 s, then it loops), so after two minutes it
  is around row 40.
- `rule_list` and `context_summary {"context_id": "uo-city-centre"}` (or another context): which neighbourhoods are
  in alert after 15-30 s.
- `map_snapshot {"camera": {"lat": <home lat>, "lon": <home lon>, "zoom": 11.3, "pitch": 0, "bearing": 0},
  "width": 1280, "height": 800}` for the whole set, and `map_snapshot {"camera": {"lat": 54.9745, "lon": -1.6105,
  "zoom": 14.6, "pitch": 50, "bearing": -20}, "width": 1280, "height": 800}` for the core with its buildings. Use an
  explicit camera: in the test run `map_snapshot {"context_id": ...}` framed a 1 km context at street level with
  none of its devices in view. Look at the PNGs (their `path`) and tell the user where they are. Expect clusters
  with counts when zoomed out; markers appear when zoomed in.

STEP 10 - Report to the user
- The day and why (the candidate counts), what was downloaded (requests, MB) and where the raw files are.
- Sensors listed per broker, how many reported that day, how many were kept, and everything left out with the
  reason: OUT brokers, silent sensors, stuck or too-sparse channels, the cap.
- Devices, contexts (with their member counts), rules and building areas created; which rules are in alert.
- The labels and the credit: "Recorded public data, replayed. Not live. Sensor data: Urban Observatory, Newcastle
  University, CC BY 4.0. Map data © OpenStreetMap contributors. Not affiliated with or endorsed by Newcastle
  University or the Urban Observatory."
- How to go back: `workspace_import {"path": "<folder>/backup-before-city", "mode": "replace"}` restores the backup
  (it asks for the user's approval), or remove the `uo-` devices and contexts one by one.

POLITENESS
- Send a descriptive User-Agent that names your tool and says it replays public data, for example
  "<your agent>/<version> (personal Twinlet workspace; replays public data; one request at a time)". Do not put the
  user's name or e-mail address in it.
- One request at a time, never in parallel, with at least 3 s between requests. Allow up to 5 minutes per answer
  (older days are slow: one hour of a 2021 day took about 85 s).
- Cache every raw answer on disk and never ask for the same thing twice; a re-run reads the cache.
- HTTP 429 or 5xx: wait (honour `Retry-After`, else 30 s, then 60 s, then 120 s), at most three tries for that
  request; then stop, keep what you have, and tell the user. Any other error: stop and tell the user.
- At most about 20 requests to the Observatory for the whole job (1 list + up to 6 probes + 8 slices + retries).
````

## Without MCP: the same steps on the command line

Every tool is also a command (`twinlet <noun> <verb> --json`); the test run used these:

| MCP tool | Command |
| --- | --- |
| `system_status`, `map_show` | `twinlet system status --json`, `twinlet map show --json` |
| `workspace_export` | `twinlet workspace export --path ~/twinlet-city/backup-before-city --json` |
| `workspace_import` | `twinlet workspace import --path ~/twinlet-city/workspace-<day> --mode merge --json` |
| `map_fetch_area` | `twinlet map fetch-area --params '{"id": "uo-core-centre", "name": "Newcastle city centre", "bbox": [-1.628, 54.965, -1.600, 54.982]}' --json` |
| `device_list`, `telemetry_wait` | `twinlet device list --json`, `twinlet telemetry wait --device-id <id> --metric no2 --json` |
| `rule_list`, `context_summary` | `twinlet rule list --json`, `twinlet context summary --context-id uo-city-centre --json` |
| `map_snapshot` | `twinlet map snapshot --params '{"camera": {...}, "width": 1280, "height": 800}' --json` (prints the PNG's `path`) |

## Why it is built like this

- **Only existing tools.** One `workspace_import` of a folder the agent wrote creates every simulator, position,
  context and rule at once, needs no approval in merge mode and copies the replay files into Twinlet's own data
  folder. `sim_create` with `replay` signals also works for a few devices, but its replay `file` must then be an
  absolute path that stays in place (it is read where it is), and placing, tagging and grouping take three more calls
  per device.
- **Choosing the day.** The Observatory lists about 1,500 sensors around Newcastle, but most count people or traffic,
  are third-party feeds, or are silent. In the test run (2 December 2026) one-hour midday probes found 22–27 in-scope
  sensors on six days between November 2025 and December 2026, 45 on a day in November 2023 and 88 on a day in
  November 2021. On 30 November 2026 only 23 reported, so the agent checks before it chooses.
- **Limits.** Map downloads stay at Twinlet's 4 km² per area; three small areas cover the dense core. Each replayed
  device is its own small process, so the cap keeps the workspace at tens of devices.

## What can go wrong

| What you see | Why | What to do |
| --- | --- | --- |
| Very few sensors (around 20–30) | That is how many in-scope sensors the network reports now; most listed ones are silent | Accept it, or let the agent probe older days (more sensors, slower downloads) |
| A probe or slice takes a minute or more | Older days are served slowly | Wait; the agent allows up to 5 minutes and keeps every answer |
| HTTP 429, 502, 503 or 504 | The API is busy | The agent backs off and stops after three tries; run it again later, it continues from the cache |
| A sensor appears with only some of its metrics | Its other channels were stuck at one value or too sparse that day | Expected; the agent lists what it dropped |
| `skipped` lists `simulator uo-...` | That id already exists (an earlier run, or the bundled demo's four sensors) | Nothing to do: merge never adds a sensor twice |
| `workspace_import` fails with `FILE_UNREADABLE` | A replay path in workspace.json does not match a file, or the folder path is wrong | Check that every `file` is `replay/<id>.csv` relative to the folder |
| `map_fetch_area` answers `LIMIT_EXCEEDED` | An area is over 4 km² | Use the three areas given; do not enlarge them |
| `map_fetch_area` answers `NETWORK_DISABLED` | Internet features are off | Turn them on in Settings, or go without buildings |
| `map_fetch_area` answers `UPSTREAM_BUSY` | The OpenStreetMap server is busy | Wait a minute and try that area again once |
| Several neighbourhoods are red all day | Low-cost sensors read high and the 40 ug/m3 line is fixed | Expected; it is a rule over replayed readings, not an alert about the air |
| Devices stay `offline` | The simulators could not start (for example a replay file was moved before import) | `device_logs` on one device; re-import after fixing the folder |
| The studio shows dots and numbers instead of markers | With more than 20 devices the map clusters them when zoomed out | Zoom in, or use heat colouring (`H`) and the type chips in the legend |
