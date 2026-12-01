# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Zero to a device on the map, the way an agent does it, through `twinlet mcp` against the real daemon:
system_status, sim_create, telemetry_wait, command_send (simulated: no approval), workspace_import demo,
device_place, context_create, rule_create, sim_inject -> rule_triggered event, map_snapshot non-blank.

    python3 tests/e2e/first_device.py <twinlet-binary>      (environment: the sandbox from tests/e2e/lib.sh)
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mcp_client import Mcp, png_stats  # noqa: E402

BIN = sys.argv[1]
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  — {detail}" if detail else ""), flush=True)
    return ok


m = Mcp(BIN)
try:
    init = m.initialize()
    check("initialize: serverInfo.name is twinlet", init["serverInfo"]["name"] == "twinlet")
    tools = m.request("tools/list")["tools"]
    check("tools/list advertises 78 tools", len(tools) == 78, str(len(tools)))
    check("every outputSchema is an object schema", all(t.get("outputSchema", {}).get("type") == "object" for t in tools))

    st, _ = m.call("system_status")
    check("system_status answers from the real daemon", st["version"] and st["contracts_version"] == 1,
          f"version {st['version']}, approval_mode {st['approval_mode']}")

    m.call("sim_create", {"preset": "climate", "id": "sim-climate"})
    w, _ = m.call("telemetry_wait", {"device_id": "sim-climate", "metric": "temp", "timeout_s": 20}, timeout=40)
    check("telemetry_wait sees a temp reading", w.get("matched") is True and w.get("sample"), json.dumps(w)[:160])

    c, raw = m.call("command_send", {"device_id": "sim-climate", "name": "led", "args": {"on": True}})
    check("command_send to a simulated device needs no approval", c.get("status") != "approval_required" and c.get("ok") is True,
          json.dumps(c)[:160])
    w, _ = m.call("telemetry_wait", {"device_id": "sim-climate", "metric": "led", "op": "eq", "value": True, "timeout_s": 15}, timeout=30)
    check("the led state follows the command", w.get("matched") is True, json.dumps(w)[:160])

    imp, _ = m.call("workspace_import", {"path": "demo", "mode": "merge"}, timeout=60)
    added = imp["added"]
    check("workspace_import demo adds the Newcastle workspace", added.get("sims", 0) >= 4 and added.get("contexts", 0) >= 3
          and added.get("areas", 0) >= 1, json.dumps(added))
    # The demo simulators replay recorded Observatory data: wait until all are online.
    online = []
    for _ in range(40):
        dl, _ = m.call("device_list", {})
        online = [d["id"] for d in dl["devices"] if d["simulated"] and d["status"] == "online"]
        if len(online) >= 5:
            break
        time.sleep(0.5)
    check("demo simulators come online", len(online) >= 5, ", ".join(online))
    demo_dev = next((d for d in dl["devices"] if d["id"].startswith("uo-")), None)
    if check("a demo device carries its position from the workspace", demo_dev and demo_dev.get("position") is not None,
             demo_dev["id"] if demo_dev else "none"):
        w, _ = m.call("telemetry_wait", {"device_id": demo_dev["id"], "metric": demo_dev["metrics"][0]["key"], "timeout_s": 20}, timeout=40)
        check("a replayed Observatory metric arrives", w.get("matched") is True, json.dumps(w)[:160])

    pos = {"lat": 54.97328, "lon": -1.61396, "height_m": 3}
    m.call("device_place", {"device_id": "sim-climate", "position": pos})
    m.call("context_create", {"id": "bench", "name": "Bench", "around": {"lat": pos["lat"], "lon": pos["lon"], "radius_m": 25}})
    cs, _ = m.call("context_show", {"context_id": "bench"})
    members = [x["device_id"] for x in cs["context"].get("members", [])] + [x.get("device_id") for x in cs.get("devices", [])]
    check("the placed device is inside the new context", "sim-climate" in json.dumps(cs), json.dumps(members)[:160])
    rule = {"id": "bench-too-warm", "name": "Bench too warm", "scope": {"context_id": "bench"}, "kind": "threshold",
            "metric": "temp", "aggregate": "max", "window_s": 30, "op": "gt", "value": 28, "hold_s": 1}
    r, _ = m.call("rule_create", {"rule": rule})
    check("rule_create", r.get("status") != "approval_required", json.dumps(r)[:120])
    m.call("sim_inject", {"sim_id": "sim-climate", "set": {"temp": 31}, "for_s": 60})
    triggered = False
    for _ in range(30):
        rl, _ = m.call("rule_list", {"context_id": "bench"})
        if any(x["id"] == "bench-too-warm" and x.get("state") == "triggered" for x in rl["rules"]):
            triggered = True
            break
        time.sleep(0.5)
    check("sim_inject makes the rule trigger", triggered)
    ev, _ = m.call("event_list", {"types": ["rule_triggered"]})
    check("event_list has the rule_triggered event", any(e.get("rule_id") == "bench-too-warm" for e in ev["events"]),
          f"{len(ev['events'])} event(s)")

    snap, raw = m.call("map_snapshot", {"context_id": "bench", "width": 800, "height": 500}, timeout=120)
    images = [c for c in raw["content"] if c.get("type") == "image"]
    check("map_snapshot returns an image content block", len(images) == 1)
    w_, h_, colours = png_stats(snap["path"])
    check("map_snapshot is a non-blank picture", (w_, h_) == (800, 500) and colours >= 6, f"{w_}x{h_}, {colours} colours in a 64-point sample")
    out = os.environ.get("E2E_OUT")
    if out:
        os.makedirs(out, exist_ok=True)
        import shutil
        shutil.copy(snap["path"], os.path.join(out, os.environ.get("E2E_SNAPSHOT_NAME", "first-device-snapshot.png")))
finally:
    m.close()

ok = all(results)
print(f"first-device: {sum(results)}/{len(results)} checks passed", flush=True)
sys.exit(0 if ok else 1)
