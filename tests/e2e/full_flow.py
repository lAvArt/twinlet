# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Full flow through `twinlet mcp` against the real daemon: simulated devices, the demo workspace, contexts, rules,
a map snapshot, and a real sketch compile with arduino-cli (compile only; nothing is ever uploaded and no serial
port is opened). Run by tests/e2e/full-flow.sh inside the sandbox of tests/e2e/lib.sh."""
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
    m.initialize()
    st, _ = m.call("system_status")
    check("system_status", True, f"first_run={st['first_run']} approval_mode={st['approval_mode']}")
    imp, _ = m.call("workspace_import", {"path": "demo", "mode": "merge"}, timeout=60)
    check("demo imported", imp["added"].get("sims", 0) >= 4, json.dumps(imp["added"]))
    for preset in ["blink", "door", "power", "motion"]:
        m.call("sim_create", {"preset": preset, "id": f"flow-{preset}"})
    time.sleep(4)
    dl, _ = m.call("device_list", {})
    online = [d["id"] for d in dl["devices"] if d["status"] == "online"]
    check("all simulators online (demo + four presets)", len(online) >= 8, f"{len(online)} online: {', '.join(online)}")

    cl, _ = m.call("context_list", {})
    demo_ctx = [c["id"] for c in cl["contexts"]]
    check("demo contexts present", len(demo_ctx) >= 3, ", ".join(demo_ctx))
    summ, _ = m.call("context_summary", {"context_id": demo_ctx[0]})
    check("context_summary over a demo context", "metrics" in summ or "devices" in summ, json.dumps(summ)[:200])
    rl, _ = m.call("rule_list", {})
    check("demo rules present", len(rl["rules"]) >= 2, ", ".join(r["id"] for r in rl["rules"]))

    m.call("device_place", {"device_id": "flow-power", "position": {"lat": 54.9740, "lon": -1.6130, "height_m": 4}})
    m.call("context_create", {"id": "flow-room", "name": "Flow room", "around": {"lat": 54.9740, "lon": -1.6130, "radius_m": 20}})
    m.call("rule_create", {"rule": {"id": "flow-power-high", "name": "Power high", "scope": {"device_id": "flow-power"},
                                    "kind": "threshold", "metric": "power_w", "op": "gt", "value": 5000, "hold_s": 1}})
    m.call("rule_create", {"rule": {"id": "flow-stale", "name": "Room silent", "scope": {"context_id": "flow-room"},
                                    "kind": "stale", "metric": "power_w", "window_s": 10}})
    m.call("sim_inject", {"sim_id": "flow-power", "set": {"power_w": 9000}, "for_s": 30})
    m.call("sim_inject", {"sim_id": "flow-power", "fault": "disconnect", "for_s": 1})
    states = {}
    for _ in range(40):
        rl, _ = m.call("rule_list", {})
        states = {r["id"]: r.get("state") for r in rl["rules"] if r["id"].startswith("flow-")}
        if states.get("flow-power-high") == "triggered":
            break
        time.sleep(0.5)
    check("threshold rule on a device triggers after sim_inject", states.get("flow-power-high") == "triggered", json.dumps(states))

    ms, _ = m.call("map_show", {})
    check("map_show lists the demo area with the Observatory credit", any("Urban Observatory" in (a.get("attribution") or "") for a in ms.get("areas", [])),
          json.dumps([a.get("id") for a in ms.get("areas", [])]))
    snap, raw = m.call("map_snapshot", {"width": 1024, "height": 640}, timeout=120)
    w, h, colours = png_stats(snap["path"])
    check("map snapshot of the demo area is non-blank", colours >= 8, f"{w}x{h}, {colours} colours sampled")
    out = os.environ.get("E2E_OUT")
    if out:
        import shutil
        os.makedirs(out, exist_ok=True)
        shutil.copy(snap["path"], os.path.join(out, "full-flow-snapshot.png"))

    tl, _ = m.call("toolchain_status", {})
    check("toolchain_status finds arduino-cli", tl.get("arduino_cli") is not None, json.dumps(tl.get("arduino_cli"))[:160])
    m.call("sketch_create", {"id": "flow-blink", "template": "blink-report", "board": "esp32:esp32:esp32s3"})
    rd, _ = m.call("sketch_read", {"sketch_id": "flow-blink"})
    check("sketch_read returns the main file and its sha256", rd.get("sha256") and "Twinlet" in rd.get("content", ""), rd.get("path", ""))
    started = time.time()
    comp, _ = m.call("sketch_compile", {"sketch_id": "flow-blink", "board": "esp32:esp32:esp32s3"}, timeout=900)
    check("real arduino-cli compile of blink-report for ESP32-S3 succeeds", comp.get("ok") is True,
          f"{time.time() - started:.0f} s, {json.dumps({k: comp.get(k) for k in ('build', 'size', 'flash_bytes', 'program_bytes') if k in comp})[:200]}")
    bad = rd["content"].replace("Twinlet.send();", "Twinlet.send()", 1)
    m.call("sketch_write", {"sketch_id": "flow-blink", "content": bad, "if_sha256": rd["sha256"]})
    try:
        r = m.call_raw("sketch_write", {"sketch_id": "flow-blink", "content": bad, "if_sha256": rd["sha256"]})
        code = (r.get("structuredContent") or {}).get("error", {}).get("code")
        check("a stale if_sha256 answers CONFLICT", r.get("isError") and code == "CONFLICT", code or json.dumps(r)[:120])
    except Exception as e:
        check("a stale if_sha256 answers CONFLICT", False, str(e))
    comp2 = m.call_raw("sketch_compile", {"sketch_id": "flow-blink", "board": "esp32:esp32:esp32s3"}, timeout=900)
    sc = comp2.get("structuredContent") or {}
    diag = sc.get("diagnostics") or (sc.get("error", {}).get("details", {}) or {}).get("diagnostics") or []
    check("a broken sketch gives diagnostics with a plain explanation", (sc.get("ok") is False or comp2.get("isError")) and diag,
          json.dumps(diag[:1])[:240])
    fl = m.call_raw("sketch_flash", {"sketch_id": "flow-blink", "device_id": "flow-blink-none"})
    check("sketch_flash to an unknown device never reaches a board", fl.get("isError"), (fl.get("structuredContent") or {}).get("error", {}).get("code", ""))
finally:
    m.close()

print(f"full-flow: {sum(results)}/{len(results)} checks passed", flush=True)
sys.exit(0 if all(results) else 1)
