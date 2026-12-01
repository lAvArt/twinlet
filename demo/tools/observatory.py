#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Record the Newcastle Urban Observatory snapshot that the demo replays.

    python3 -I demo/tools/observatory.py fetch  <raw-dir>    # polite download, one sensor-day per request
    python3 -I demo/tools/observatory.py build  <raw-dir>    # raw JSON -> demo/replay/*.csv + demo/sources/observatory.json

Run by hand by a maintainer; never at build, test or run time. Data: Urban Observatory, Newcastle University,
licensed CC BY 4.0 (https://newcastle.urbanobservatory.ac.uk/legal). Only environmental sensors operated by the
Observatory itself are used (no people counting, traffic or third-party feeds). Standard library only.

Polite use: a descriptive User-Agent, requests strictly one after another with a pause between them, and each
raw answer kept on disk so a rebuild never downloads again.
"""
import csv
import datetime as dt
import json
import os
import sys
import time
import urllib.parse
import urllib.request

API = "https://api.v2.urbanobservatory.ac.uk"
USER_AGENT = "twinlet-demo-snapshot/0.1 (open-source; https://github.com/lAvArt/twinlet)"
DAY_START = "2026-11-30T00:00:00"
DAY_END = "2026-12-01T00:00:00"
STEP_MIN = 15
HERE = os.path.dirname(os.path.abspath(__file__))
DEMO = os.path.dirname(HERE)

# Demo device id -> (Observatory sensor name, display name, [(metric key, Observatory variable, unit)])
SENSORS = {
    "uo-queen-victoria-rd": (
        "PER_AIRMON_MONITOR1135100",
        "Queen Victoria Road air monitor",
        [("temp", "Temperature", "C"), ("hum", "Humidity", "%"), ("no2", "NO2", "ug/m3"), ("pm25", "PM2.5", "ug/m3")],
    ),
    "uo-bigg-market": (
        "PER_AIRMON_MESH1968150",
        "Bigg Market air monitor",
        [("temp", "Temperature", "C"), ("hum", "Humidity", "%"), ("no2", "NO2", "ug/m3"), ("o3", "O3", "ppb")],
    ),
    "uo-st-james-blvd": (
        "PER_AIRMON_MONITOR1157100",
        "St James' Boulevard NO2 monitor",
        [("no2", "NO2", "ug/m3")],
    ),
    "uo-gateshead-hwy": (
        "PER_AIRMON_MONITOR1056100",
        "Gateshead Highway air monitor",
        [("temp", "Temperature", "C"), ("hum", "Humidity", "%"), ("no2", "NO2", "ug/m3"), ("pm25", "PM2.5", "ug/m3")],
    ),
}


def url_for(sensor):
    q = urllib.parse.urlencode({"start": DAY_START, "end": DAY_END, "limit": -1})
    return f"{API}/sensors/{urllib.parse.quote(sensor)}/data/json?{q}"


def fetch(raw):
    os.makedirs(raw, exist_ok=True)
    for _, (sensor, _, _) in SENSORS.items():
        path = os.path.join(raw, sensor + ".json")
        if os.path.exists(path):
            print(f"have {path}")
            continue
        req = urllib.request.Request(url_for(sensor), headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=120) as r:
            body = r.read()
        with open(path, "wb") as f:
            f.write(body)
        print(f"fetched {sensor}: {len(body)} bytes")
        time.sleep(2)
    with open(os.path.join(raw, "retrieved_at.txt"), "a") as f:
        f.write(dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") + "\n")


def build(raw):
    start = dt.datetime.fromisoformat(DAY_START)
    steps = int((dt.datetime.fromisoformat(DAY_END) - start).total_seconds() // (STEP_MIN * 60))
    meta = []
    for dev, (sensor, name, metrics) in SENSORS.items():
        d = json.load(open(os.path.join(raw, sensor + ".json")))
        info = d["Sensors"][sensor]
        buckets = {key: [[] for _ in range(steps)] for key, _, _ in metrics}
        flagged = 0
        for r in d["Readings"]:
            if r.get("Flagged"):
                flagged += 1
                continue
            var = r["Variable"]
            ts = dt.datetime.fromisoformat(r["Timestamp"][:19])
            i = int((ts - start).total_seconds() // (STEP_MIN * 60))
            if not 0 <= i < steps:
                continue
            for key, v, _ in metrics:
                if v == var and isinstance(r["Value"], (int, float)):
                    buckets[key][i].append(float(r["Value"]))
        cols = {}
        filled = {}
        for key, _, _ in metrics:
            vals = [round(sum(b) / len(b), 1) if b else None for b in buckets[key]]
            filled[key] = sum(1 for v in vals if v is None)
            # Gaps: carry the last value forward (and the first one backward), so a replay never jumps to 0.
            last = next((v for v in vals if v is not None), 0.0)
            for i, v in enumerate(vals):
                if v is None:
                    vals[i] = last
                else:
                    last = v
            cols[key] = vals
        out = os.path.join(DEMO, "replay", dev + ".csv")
        with open(out, "w", newline="") as f:
            w = csv.writer(f, lineterminator="\n")
            w.writerow(["ts"] + [k for k, _, _ in metrics])
            for i in range(steps):
                ts = (start + dt.timedelta(minutes=STEP_MIN * i)).strftime("%Y-%m-%dT%H:%M:%SZ")
                w.writerow([ts] + [f"{cols[k][i]:.1f}" for k, _, _ in metrics])
        meta.append(
            {
                "device_id": dev,
                "name": name,
                "observatory_sensor": sensor,
                "broker": info["Broker_Name"],
                "lat": info["Sensor_Centroid_Latitude"],
                "lon": info["Sensor_Centroid_Longitude"],
                "height_above_ground_m": info["Sensor_Height_Above_Ground"],
                "metrics": [{"key": k, "observatory_variable": v, "unit": u} for k, v, u in metrics],
                "source_url": url_for(sensor),
                "readings_used": sum(len(b) for k in buckets for b in buckets[k]),
                "readings_flagged_and_dropped": flagged,
                "buckets_filled_from_neighbour": filled,
                "replay_file": f"replay/{dev}.csv",
            }
        )
    retrieved = open(os.path.join(raw, "retrieved_at.txt")).read().split()
    doc = {
        "title": "Newcastle Urban Observatory snapshot for the Twinlet demo",
        "publisher": "Urban Observatory, Newcastle University",
        "licence": "CC BY 4.0",
        "licence_url": "https://creativecommons.org/licenses/by/4.0/",
        "terms_url": "https://newcastle.urbanobservatory.ac.uk/legal",
        "api_docs": f"{API}/docs/api",
        "dataset_doi": "10.17634/154300-19",
        "recorded_utc": {"start": DAY_START + "Z", "end": DAY_END + "Z"},
        "retrieved_utc": retrieved[0] if retrieved else None,
        "resampling": f"mean of unflagged readings per {STEP_MIN}-minute step; empty steps carry the previous value",
        "sensors": meta,
    }
    with open(os.path.join(DEMO, "sources", "observatory.json"), "w") as f:
        json.dump(doc, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(json.dumps([(m["device_id"], m["readings_used"], m["buckets_filled_from_neighbour"]) for m in meta]))


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("fetch", "build"):
        sys.exit(__doc__)
    (fetch if sys.argv[1] == "fetch" else build)(sys.argv[2])
