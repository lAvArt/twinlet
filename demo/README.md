# Twinlet demo: Newcastle upon Tyne

> **Demo: recorded public data, replayed. Not live.**
> Map data © OpenStreetMap contributors (ODbL). Sensor data © Urban Observatory, Newcastle University, CC BY 4.0,
> recorded 30 November 2026 and replayed on this computer. Twinlet is not affiliated with or endorsed by Newcastle
> University or the Urban Observatory. Full notices: [`NOTICE`](NOTICE).

The bundled demo workspace (`workspace_import {"path": "demo"}`) works with no network. It shows central Newcastle
upon Tyne in 3D, four air-quality monitors of the Newcastle Urban Observatory replayed as simulated devices, three
contexts over areas of the city, two rules and one sample OBJ model.

## What is here

| Path | What |
| --- | --- |
| `workspace.json` | The workspace (`$defs/Workspace`): 4 simulated devices + their `SimSpec`s, 3 contexts, 2 rules, 1 model placement, area and model metadata. No telemetry, keys or Wi-Fi |
| `areas/demo/` | The OSM area (`meta.json` + `buildings`, `roads`, `water`, `green` GeoJSON), source `bundled` |
| `models/sample-shed/` | A hand-written sample OBJ, normalised by `twinlet geo import-obj` (Z up, metres) |
| `replay/<device>.csv` | One recorded day per sensor, 96 rows (15-minute steps), columns `ts` + metric keys |
| `sources/observatory.json` | Sensor names, positions, variables, units, exact source URLs, retrieval time, resampling |
| `sources/sample-shed.obj/.mtl` | Source of the sample model |
| `demo.json` | UI metadata for the studio: the demo chip text, attribution lines, recording date, no-affiliation line |
| `NOTICE` | Licences and credits |
| `tools/` | How the files were made (run by hand, never at build/test/run time) |

## Area

- **Box** (west, south, east, north): `-1.6255, 54.9650, -1.6025, 54.9835`: Haymarket, Newcastle University, Grainger
  Town, the Quayside and the Gateshead bank of the Tyne, about 3.0 km² (under the 4 km² limit).
- **Fetched once** from `https://overpass-api.de/api/interpreter` on 2026-12-01 (data timestamp 2026-12-01T16:49:35Z)
  with the contract's query template (`contracts/viewer/layers.schema.json`), one request, identifying
  `User-Agent` (`tools/fetch-osm.sh`). The first attempt got HTTP 502 ("at capacity"); the retry after back-off
  succeeded.
- **Converted** by the runtime's own code (`twinlet geo convert`, `tools/build-demo.sh`): 1,090 buildings,
  1,982 roads, 7 water and 180 green features.
- **Trimmed** to keep every file under the marketplace scanner's 512 KiB limit: road class `path` (footways, steps,
  cycleways) left out, coordinates rounded to 6 decimals (~10 cm; the contract allows up to 7).
- **Attribution** stored in the area's `attribution` field, so every map image of the demo carries both credits:
  "© OpenStreetMap contributors · Sensor data: Urban Observatory, Newcastle University, CC BY 4.0, recorded 30 Nov
  2026, replayed, not live".

## Sensors

Only environmental monitors operated by the Observatory itself (broker `aq_mesh_api`); no people counting,
traffic, CCTV or third-party feeds (Met Office, Weather Underground, DEFRA are excluded).

| Device | Observatory sensor | Metrics | Context |
| --- | --- | --- | --- |
| `uo-queen-victoria-rd` Queen Victoria Road air monitor | `PER_AIRMON_MONITOR1135100` | temp, hum, no2, pm25 | University quarter |
| `uo-bigg-market` Bigg Market air monitor | `PER_AIRMON_MESH1968150` | temp, hum, no2, o3 | Grainger Town |
| `uo-st-james-blvd` St James' Boulevard NO2 monitor | `PER_AIRMON_MONITOR1157100` | no2 | Grainger Town |
| `uo-gateshead-hwy` Gateshead Highway air monitor | `PER_AIRMON_MONITOR1056100` | temp, hum, no2, pm25 | Tyne riverside (Gateshead) |

- **Recorded day:** 2026-11-30 00:00–24:00 UTC, from `https://api.v2.urbanobservatory.ac.uk/sensors/<name>/data/json?start=2026-11-30T00:00:00&end=2026-12-01T00:00:00&limit=-1`,
  retrieved 2026-12-01 16:49–17:07 UTC, one request at a time with a pause (`tools/observatory.py fetch`).
- **Resampling:** mean of unflagged readings per 15-minute step; flagged readings dropped; an empty step carries
  the previous value. Counts per sensor are in `sources/observatory.json`.
- **Replay:** each metric is a `replay` signal (`{"kind": "replay", "file": "replay/<id>.csv", "column": "<key>",
  "loop": true}`), `interval_ms` 3000, so one recorded day loops every 4 min 48 s. `file` is relative to this
  folder. Device and simulator share the id; the device record carries the position.
- Rules: `grainger-town-no2` (15-minute average NO2 above 40 µg/m³ for 2 min; the Bigg Market recording crosses it
  in the evening peak) and `queen-victoria-rd-silent` (stale after 60 s).

## Licence check (done 2026-12-01)

- The Observatory's own data licence page, <https://newcastle.urbanobservatory.ac.uk/legal> (read from the portal's
  source; the page is rendered by script): "You may use data accessible through our API services and web portal,
  subject to the terms laid out in the Creative Commons Attribution 4.0 licence, except for any third-party data
  sources listed as incompatible below", with the recommendation to link to www.urbanobservatory.ac.uk and credit
  "the Urban Observatory at Newcastle University". This settles the earlier open point that only the published
  dataset's licence had been confirmed: the API data is CC BY 4.0 as well.
- The published dataset (Newcastle University data repository, figshare article 10281650): CC BY 4.0, citation
  "James, PM; Dawson, RJ; Harris, N; Joncyzk, J (2014). Urban Observatory Environment. Newcastle University.
  Dataset. https://doi.org/10.17634/154300-19".
- CC BY forbids implying endorsement: hence the no-affiliation line everywhere the data is shown.

## Labelling (change request CR3)

Every device's `notes` and every context's `description` contain "Demo: recorded public data, replayed. Not live."
plus the credit; the area attribution carries the credit onto the map and every snapshot; `demo.json` gives the
studio the chip text and the attribution lines for About; `NOTICE` holds the full terms. Live refresh is not
implemented (off).

## Rebuilding

```sh
demo/tools/fetch-osm.sh /tmp/newcastle-overpass.json          # one Overpass request (network)
python3 -I demo/tools/observatory.py fetch /tmp/uo-raw         # four Observatory requests (network)
demo/tools/build-demo.sh /tmp/newcastle-overpass.json /tmp/uo-raw   # offline; ends with the demo tests
```

`cargo test -p twinlet-geo --test demo` checks the result: contract validity, replay files, every device inside the
area and every context holding a device, the labels and credits, and the 512 KiB per-file limit.
