#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Make a SYNTHETIC load-test workspace of N replayed devices from a real city workspace folder.

    python3 -I demo/tools/city-scale.py <city-workspace-dir> <out-dir> <N>

Used only to measure how the daemon and the studio cope with hundreds of devices (docs/qa/city-perf.sh); never
bundled, never shown as data. Every copy replays one of the real sensors' recorded days at a position moved by up to
about 3 km, with ids `load-0001` ... and the name prefix "Load test". The labels say it is synthetic.
"""
import json
import os
import random
import shutil
import sys

src, out, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
ws = json.load(open(os.path.join(src, "workspace.json")))
rng = random.Random(7)
os.makedirs(os.path.join(out, "replay"), exist_ok=True)
devices, sims = [], []
base_devs = ws["devices"]
for i in range(n):
    d = json.loads(json.dumps(base_devs[i % len(base_devs)]))
    s = json.loads(json.dumps(next(x for x in ws["sims"] if x["id"] == d["id"])))
    nid = f"load-{i + 1:04d}"
    shutil.copyfile(os.path.join(src, "replay", f"{d['id']}.csv"), os.path.join(out, "replay", f"{nid}.csv"))
    d["id"] = s["id"] = nid
    d["uid"] = s["uid"] = f"sim-{nid}"
    d["name"] = s["name"] = f"Load test {i + 1}"
    d["position"]["lat"] = round(d["position"]["lat"] + rng.uniform(-0.027, 0.027), 6)
    d["position"]["lon"] = round(d["position"]["lon"] + rng.uniform(-0.045, 0.045), 6)
    d["notes"] = "SYNTHETIC load-test copy of a replayed Observatory sensor (docs/qa/city-perf.sh). Not data."
    d["tags"] = ["load-test", d["tags"][-1]]
    for m in s["metrics"]:
        m["signal"]["file"] = f"replay/{nid}.csv"
    devices.append(d)
    sims.append(s)
doc = {"twinlet_workspace": 1, "exported_at": ws["exported_at"], "home": ws["home"], "devices": devices,
       "contexts": [], "rules": [], "sims": sims, "model_instances": [], "areas": [], "models": []}
json.dump(doc, open(os.path.join(out, "workspace.json"), "w"), indent=1)
print(f"{out}: {n} synthetic devices")
