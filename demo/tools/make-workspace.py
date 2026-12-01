#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Write demo/workspace.json from demo/sources/observatory.json, the area and the sample model.

    python3 -I demo/tools/make-workspace.py

Every Observatory sensor becomes a simulated device that replays its recorded day (one CSV row per telemetry
tick, looping). The workspace carries no telemetry, no keys and no Wi-Fi (contract `$defs/Workspace`). Labels say
plainly that the data is recorded and replayed, not live. Checked by `cargo test -p twinlet-geo --test demo`.
"""
import json
import os

DEMO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CREATED = 1796083200000  # 2026-12-01T00:00:00Z, fixed so rebuilds are byte-identical
INTERVAL_MS = 3000  # 96 recorded 15-minute steps replay one day in under five minutes
CHIP = "Demo: recorded public data, replayed. Not live."
CREDIT = "Sensor data: Urban Observatory, Newcastle University, CC BY 4.0, recorded 30 Nov 2026."

obs = json.load(open(os.path.join(DEMO, "sources", "observatory.json")))
area = json.load(open(os.path.join(DEMO, "areas", "demo", "meta.json")))
model = json.load(open(os.path.join(DEMO, "models", "sample-shed", "meta.json")))

devices, sims = [], []
for s in obs["sensors"]:
    metrics = [{"key": m["key"], "unit": m["unit"], "kind": "number", "label": m["observatory_variable"]} for m in s["metrics"]]
    devices.append(
        {
            "id": s["device_id"],
            "name": s["name"],
            "kind": "sim",
            "simulated": True,
            "uid": f"sim-{s['device_id']}",
            "board": None,
            "transport": {"type": "tcp"},
            "status": "never_seen",
            "last_seen": None,
            "firmware": {"name": "uo-replay", "ver": "2026-11-30", "sketch_id": None},
            "metrics": metrics,
            "commands": [],
            "position": {"lat": s["lat"], "lon": s["lon"], "height_m": s["height_above_ground_m"], "heading_deg": 0},
            "bridge": None,
            "interval_ms": INTERVAL_MS,
            "tags": ["demo", "replay", "urban-observatory"],
            "notes": f"{CHIP} Replays Observatory sensor {s['observatory_sensor']} ({s['replay_file']}). {CREDIT} "
            "Twinlet is not affiliated with or endorsed by Newcastle University or the Urban Observatory.",
            "created_at": CREATED,
        }
    )
    sims.append(
        {
            "id": s["device_id"],
            "name": s["name"],
            "uid": f"sim-{s['device_id']}",
            "firmware": {"name": "uo-replay", "ver": "2026-11-30"},
            "interval_ms": INTERVAL_MS,
            "metrics": [
                {
                    "key": m["key"],
                    "unit": m["unit"],
                    "kind": "number",
                    "signal": {"kind": "replay", "file": s["replay_file"], "column": m["key"], "loop": True},
                }
                for m in s["metrics"]
            ],
            "state": {},
            "commands": [],
            "faults": {"latency_ms": 0},
            "seed": 1,
            "time_scale": 1,
        }
    )


def rect(w, s, e, n):
    return {"type": "Polygon", "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]]}


contexts = [
    {
        "id": "university-quarter",
        "name": "University quarter",
        "description": f"Newcastle University and the Royal Victoria Infirmary. {CHIP}",
        "footprint": rect(-1.6215, 54.9775, -1.6120, 54.9825),
        "base_m": 0,
        "height_m": None,
        "members": [],
        "auto_include": True,
        "tone": 2,
        "tags": ["demo"],
        "created_at": CREATED,
    },
    {
        "id": "grainger-town",
        "name": "Grainger Town",
        "description": f"Historic city centre west of Grey Street. {CHIP}",
        "footprint": rect(-1.6250, 54.9690, -1.6120, 54.9745),
        "base_m": 0,
        "height_m": None,
        "members": [],
        "auto_include": True,
        "tone": 1,
        "tags": ["demo"],
        "created_at": CREATED,
    },
    {
        "id": "tyne-riverside",
        "name": "Tyne riverside (Gateshead)",
        "description": f"The Gateshead bank by the Tyne bridges. {CHIP}",
        "footprint": rect(-1.6110, 54.9652, -1.6030, 54.9700),
        "base_m": 0,
        "height_m": None,
        "members": [],
        "auto_include": True,
        "tone": 3,
        "tags": ["demo"],
        "created_at": CREATED,
    },
]

rules = [
    {
        "id": "grainger-town-no2",
        "name": "Grainger Town NO2 high",
        "enabled": True,
        "scope": {"context_id": "grainger-town"},
        "kind": "threshold",
        "metric": "no2",
        "aggregate": "avg",
        "window_s": 900,
        "op": "gt",
        "value": 40,
        "hold_s": 120,
        "actions": [{"type": "notify", "message": "Grainger Town: average NO2 above 40 ug/m3 (replayed demo data)"}],
        "state": "unknown",
        "since": None,
    },
    {
        "id": "queen-victoria-rd-silent",
        "name": "Queen Victoria Road monitor silent",
        "enabled": True,
        "scope": {"device_id": "uo-queen-victoria-rd"},
        "kind": "stale",
        "metric": "temp",
        "window_s": 60,
        "hold_s": 0,
        "actions": [{"type": "notify", "message": "The Queen Victoria Road replay stopped reporting"}],
        "state": "unknown",
        "since": None,
    },
]

workspace = {
    "twinlet_workspace": 1,
    "exported_at": CREATED,
    "home": {"lat": 54.9745, "lon": -1.6140, "zoom": 15.2, "label": "Newcastle upon Tyne (demo)"},
    "devices": devices,
    "contexts": contexts,
    "rules": rules,
    "sims": sims,
    "model_instances": [
        {
            "id": "leazes-shed",
            "model_id": model["id"],
            "position": {"lat": 54.97955, "lon": -1.62240, "height_m": 0, "heading_deg": 30},
            "scale": 3,
            "style": "source",
        }
    ],
    "areas": [area],
    "models": [model],
}
with open(os.path.join(DEMO, "workspace.json"), "w") as f:
    json.dump(workspace, f, indent=2, ensure_ascii=False)
    f.write("\n")
print(f"workspace.json: {len(devices)} devices, {len(contexts)} contexts, {len(rules)} rules")
