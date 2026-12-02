# Optional city demo: all of Newcastle

> **Recorded public data, replayed. Not live.** Sensor data: Urban Observatory, Newcastle University, CC BY 4.0,
> recorded 30 November 2026 and replayed on this computer. Map data © OpenStreetMap contributors (ODbL). Twinlet is
> not affiliated with or endorsed by Newcastle University or the Urban Observatory. Full terms: [`../NOTICE`](../NOTICE).

The small bundled demo (`workspace_import {"path": "demo"}`, four monitors, works offline) stays the default. The
city demo is **optional and downloaded on request**: nothing of it is in this repository except the code that fetches
it and these notes. It shows every environmental sensor the Newcastle Urban Observatory runs itself in the Newcastle
area that reported on the recorded day, replayed as simulated devices, grouped into neighbourhood contexts with NO2
and PM2.5 rules.

## How to load it

| Where | What |
| --- | --- |
| Studio | the empty map card's **Load all of Newcastle**, or **City demo** in the top bar. A dialog says what is fetched before anything is downloaded; a card shows the progress, **Cancel** stops it |
| Terminal | `twinlet demo city` (`--no-buildings`, `--replace`, `--json`); Ctrl+C stops it |
| Agents (MCP) | `workspace_import {"path": "demo-city", "mode": "merge"}`, then `map_fetch_area` for the three tiles below |

All three run the same daemon code (`crates/twinlet-daemon/src/city.rs`, `crates/twinlet-geo/src/city.rs`):

1. **Download, once.** The sensor list and the recorded day come from the Observatory's public API
   (`https://api.v2.urbanobservatory.ac.uk`, no key): nine requests in all (the sensor list, then the day in eight
   3-hour slices filtered to the variables below), strictly one after another with a 2 s pause, an identifying
   `User-Agent`, and back-off when the API is busy. About 11 MB. Each answer is saved in
   `<cache>/observatory/2026-11-30/` (safe to delete), so a cancelled or failed load continues where it stopped.
2. **Prepare.** The answers become a compact city pack and a workspace folder in `<data>/city/2026-11-30/`
   (`workspace.json`, `replay/<id>.csv`, `city-pack.json`, `prepared.json`).
3. **Import** like any workspace (`merge`: ids that exist are skipped, so loading again adds nothing twice and needs
   no network).
4. **Buildings** for the three dense cores, one `map.fetch_area` each (each under the 4 km² per-download limit,
   which is not raised): `city-core-centre` (Newcastle city centre), `city-core-quayside` (Quayside, Ouseburn and
   Gateshead Quays), `city-core-jesmond` (Jesmond and Sandyford), about 9 km² together. Everywhere else the sensors
   stand on a plain ground, and the map's coverage note says so. A busy map server is explained and the missing
   tiles can be fetched again later.

The rules of every download hold: the person's **internet features** switch and `TWINLET_NO_NETWORK=1`
(`NETWORK_DISABLED`; a city demo prepared earlier still loads), the approval path for agents (a "downloads a lot"
step; in the studio the person's click is the decision), `job.progress` (kind `import`) for every request, and
cancellation when the caller goes away. Only the Observatory's API and the OpenStreetMap Overpass API are contacted:
no other server, no telemetry.

## What is in it (recorded day 2026-11-30, retrieved 2026-12-02)

Brokers listed by the API in the box `-1.80, 54.90, -1.45, 55.05` (Newcastle, Gateshead and the edge of North
Tyneside), the decision for each, how many of its sensors reported that day, and how many are kept
(`twinlet geo city list` prints this table from the saved answers):

| Broker | Listed | Decision | Reported on 30 Nov 2026 | Kept |
| --- | ---: | --- | ---: | ---: |
| aq_mesh_api (AQMesh air monitors) | 68 | in | 15 | 15 |
| LORA (LoRaWAN air sensors) | 24 | in | 8 | 8 |
| Emote Air Quality Sensor | 137 | in | 0 | 0 |
| Building External Sensor | 65 | in | 0 | 0 |
| Bee Hives | 14 | in (temperature and weight) | 0 | 0 |
| Water SONS | 14 | in | 0 | 0 |
| EML_RAIN | 9 | in | 0 | 0 |
| School Weather station | 4 | in | 0 | 0 |
| EML 3d wind sensor | 3 | in | 0 | 0 |
| Weather Station | 1 | in | 0 | 0 |
| People Counting API | 498 | out: people counting | - | - |
| NE Travel Data API | 359 | out: traffic (number plates, journey times) | - | - |
| Newcastle Council RSS feed | 109 | out: council feed, not a sensor | - | - |
| Wunderground API | 92 | out: third-party weather network | - | - |
| Internal Building Sensors | 50 | out: indoor sensors in occupied buildings | - | - |
| Car Park | 28 | out: car parks | - | - |
| Citizen Science Kits | 18 | out: privately hosted kits, often at homes | - | - |
| Environment Agency Data API | 16 | out: third party | - | - |
| AURN Sensor | 6 | out: third party (DEFRA) | - | - |
| Carbon Capture, elm_sensors, Hawkeye, Weather XML | 11 | out: unclear variables, purpose or operator | - | - |
| Foobot API, Key Building Strain Guages, Nortech Power Sensor, BGS API | 8 | out: indoor, structural, electrical or third party | - | - |

**Result: 23 sensors** (15 AQMesh monitors and 8 LoRaWAN sensors, all air quality), **10 neighbourhood contexts**
and **20 rules**. That is far fewer than the 1,538 sensors the API lists: most of the Observatory's environmental
network (Emote, building, water, rain and school weather sensors) was silent on the recorded day, and silent
sensors are not shown. A probe of earlier days found about 150 Observatory air monitors reporting on
30 November 2019 to 2021 (Emote and AQMesh), which would cost several times the download; the tool's day is one
constant (`twinlet_geo::city::DAY`) if the owner prefers a historical day.

Metrics (Observatory variable → key): NO2 → `no2`, PM2.5 → `pm25`, PM10 → `pm10`, O3 → `o3` (ppb), Temperature →
`temp`, Humidity → `hum`, Sound → `sound`, and for brokers that report them Rain/Rainfall → `rain`, Wind Speed →
`wind`, Water/River Level → `level`, Brood → `brood`, Weight → `weight`. Battery and device-internal readings are
not used.

| Context | Sensors |
| --- | ---: |
| City centre | 3 |
| Haymarket and University (nine sensors at one Queen Victoria Road site) | 9 |
| Gateshead Quays | 1 |
| Jesmond | 1 |
| Heaton and Byker | 2 |
| Benton and the Coast Road | 2 |
| Gosforth | 2 |
| Walker and Wallsend | 1 |
| South Gateshead | 1 |
| West Newcastle and the Tyne valley | 1 |

## How the pack is made

- **Selection:** brokers above; a metric is kept when it has readings in at least 8 of the day's 96 steps and changes
  during the day (four LoRa humidity channels read 0 % all day and one PM2.5 channel 0.0: stuck, left out); a
  sensor is kept when at least one metric is.
- **Resampling** (as in the bundled demo): mean of the unflagged readings in each 15-minute step, readings outside a
  plausible range dropped (for example NO2 0–1000 µg/m³), empty steps carry the previous value (the first one the
  next). Slices that meet at their edges are de-duplicated.
- **Devices:** id `uo-<short sensor name>` (the four sensors of the bundled demo keep their demo ids, so loading both
  never shows a sensor twice), name "<type> · <neighbourhood> <n>" numbered west to east, position and height from
  the API, tags `demo replay urban-observatory city <kind>`, notes with the label, the source sensor, the credit and
  the no-affiliation line. Each metric is a `replay` signal at 3 s per recorded step (one day in 4 min 48 s).
- **Contexts:** one per neighbourhood that has sensors, by position only (fixed boxes in `AREAS`), footprint the
  members' extent plus about 250 m, members listed explicitly.
- **Rules:** per context, average NO2 over the last 15 s of replay (five recorded steps, 75 minutes) above
  40 µg/m³ for 9 s, and the same for PM2.5 above 25 µg/m³. 40 µg/m³ is the familiar UK/EU annual-mean figure,
  used here only as a readable line, not a legal comparison. The low-cost AQMesh and LoRaWAN sensors read high
  (several sit above 40 µg/m³ most of the day), so several neighbourhoods stay in alert while others come and go.

## Maintainer commands (never run at build, test or run time)

```sh
cargo build --offline -p twinlet-geo --example geo-cli
G=$CARGO_TARGET_DIR/debug/examples/geo-cli
$G city fetch /tmp/uo-city-raw            # nine polite requests; only what is missing
$G city list  /tmp/uo-city-raw            # the broker table above
$G city pack  /tmp/uo-city-raw --out /tmp/city-pack.json
$G city workspace /tmp/city-pack.json --out /tmp/city-ws     # what workspace.import loads
python3 -I demo/tools/city-scale.py /tmp/city-ws /tmp/scale-300 300   # SYNTHETIC load test only
docs/qa/city-perf.sh /tmp/city-ws /tmp/scale-300                      # daemon CPU and memory
studio/tools/city-shots.sh /tmp/uo-city-raw [--network]               # studio end to end + screenshots
```

Tests (`cargo test -p twinlet-daemon --test city`, `node --test studio/test/city.test.js`) use a local fake
Observatory API and never the live one.
