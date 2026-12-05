# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Every MCP tool against the REAL daemon (not mock-control), in the sandbox of tests/e2e/lib.sh.

Each of the advertised tools is called once with realistic arguments after the demo workspace is imported. A call
passes when (a) it succeeds and its structuredContent validates against the tool's advertised outputSchema, or
(b) it answers approval_required (guarded/hardware tools), or (c) it fails with an isError result whose error object
carries a contract error code that is expected for that call in a sandbox without hardware, network or toolchain.
Nothing here touches a real serial port: the sandbox has no TWINLET serial ports of its own, and every serial call
names a port that does not exist (/dev/ttyTWINLETE2E0) so it can only answer PORT_NOT_FOUND / SERIAL_NOT_OPEN.

    uv run --with jsonschema python tests/e2e/mcp_conformance.py <twinlet-binary>
"""
import json
import os
import sys
import time

import jsonschema

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mcp_client import Mcp  # noqa: E402

BIN = sys.argv[1]
FAKE_PORT = "/dev/ttyTWINLETE2E0"
HOME_PT = {"lat": 54.97328, "lon": -1.61396}
OBJ = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "demo", "sources", "sample-shed.obj")

# tool -> (arguments, set of acceptable error codes). Order matters: creates before reads/removes.
PLAN = [
    ("guide", {"topic": "safety"}, set()),
    ("system_status", {}, set()),
    ("system_doctor", {}, set()),
    ("workspace_import", {"path": "demo", "mode": "merge"}, set()),
    ("sim_list", {}, set()),
    ("sim_create", {"preset": "climate", "id": "conf-sim"}, set()),
    ("sim_update", {"sim_id": "conf-sim", "spec": None}, {"INVALID_PARAMS"}),
    ("sim_stop", {"sim_id": "conf-sim"}, set()),
    ("sim_start", {"sim_id": "conf-sim"}, set()),
    ("device_list", {}, set()),
    ("device_show", {"device_id": "conf-sim"}, set()),
    ("device_add", {"id": "conf-board", "name": "Conformance board", "kind": "arduino", "board": "esp32:esp32:esp32s3",
                    "transport": {"type": "serial", "port": FAKE_PORT}}, set()),
    ("device_update", {"device_id": "conf-board", "name": "Conformance board 2"}, set()),
    ("device_discover", {"timeout_s": 1}, set()),
    ("device_logs", {"device_id": "conf-sim"}, set()),
    ("device_place", {"device_id": "conf-sim", "position": {**HOME_PT, "height_m": 2}}, set()),
    ("device_unplace", {"device_id": "conf-board"}, set()),
    ("device_approve", {"device_id": "conf-board"}, {"NOT_FOUND", "INVALID_PARAMS"}),
    ("telemetry_latest", {"device_ids": ["conf-sim"]}, set()),
    ("telemetry_query", {"device_id": "conf-sim", "metric": "temp", "last_s": 600}, set()),
    ("telemetry_wait", {"device_id": "conf-sim", "metric": "temp", "timeout_s": 15}, set()),
    ("command_list", {"device_id": "conf-sim"}, set()),
    ("command_send", {"device_id": "conf-sim", "name": "led", "args": {"on": True}}, set()),
    ("command_status", {"command_id": "cmd_doesnotexist"}, {"NOT_FOUND"}),
    ("template_list", {}, set()),
    ("sketch_list", {}, set()),
    ("sketch_create", {"id": "conf-blink", "template": "blink-report"}, set()),
    ("sketch_read", {"sketch_id": "conf-blink"}, set()),
    ("sketch_write", {"sketch_id": "conf-blink", "path": "notes.txt", "content": "conformance\n"}, set()),
    ("sketch_compile", {"sketch_id": "conf-blink"}, {"BOARD_AMBIGUOUS"}),
    ("sketch_flash", {"sketch_id": "conf-blink", "device_id": "conf-sim"}, {"UNSUPPORTED"}),
    ("sketch_remove", {"sketch_id": "conf-blink"}, set()),
    ("board_list", {}, set()),
    ("board_identify", {"port": FAKE_PORT}, {"PORT_NOT_FOUND"}),
    ("board_catalog_update", {}, {"NETWORK_DISABLED"}),
    ("toolchain_status", {}, set()),
    ("toolchain_install_core", {"platform": "esp32:esp32"}, {"NETWORK_DISABLED", "TOOLCHAIN_MISSING"}),
    ("ssh_check", {"target": "nobody@twinlet-e2e.invalid"}, {"SSH_FAILED", "NETWORK_DISABLED"}),
    ("serial_ports", {}, set()),
    ("serial_open", {"port": FAKE_PORT}, {"PORT_NOT_FOUND"}),
    ("serial_read", {"port": FAKE_PORT}, {"SERIAL_NOT_OPEN", "PORT_NOT_FOUND"}),
    ("serial_write", {"port": FAKE_PORT, "data": "x"}, {"SERIAL_NOT_OPEN", "PORT_NOT_FOUND"}),
    ("serial_adopt", {"port": FAKE_PORT, "id": "conf-bridge", "bridge": {"format": "auto"}}, {"SERIAL_NOT_OPEN", "PORT_NOT_FOUND"}),
    ("serial_set_board", {"port": FAKE_PORT, "fqbn": "esp32:esp32:esp32s3"}, {"PORT_NOT_FOUND"}),
    ("serial_close", {"port": FAKE_PORT}, {"SERIAL_NOT_OPEN", "PORT_NOT_FOUND"}),
    ("serial_request_access", {}, set()),
    ("sim_inject", {"sim_id": "conf-sim", "set": {"temp": 30}, "for_s": 5}, set()),
    ("map_show", {}, set()),
    ("map_set_home", {"home": {**HOME_PT, "zoom": 16}}, set()),
    ("map_search", {"query": "Grey's Monument"}, {"NETWORK_DISABLED"}),
    ("map_fetch_area", {"center": HOME_PT, "radius_m": 100}, {"NETWORK_DISABLED"}),
    ("map_import_extract", {"path": "/nonexistent/extract.osm.pbf"}, {"FILE_UNREADABLE"}),
    ("map_focus", {"device_id": "conf-sim"}, set()),
    ("model_list", {}, set()),
    ("model_import", {"path": OBJ, "id": "conf-shed"}, set()),
    ("model_place", {"model_id": "conf-shed", "position": HOME_PT}, set()),
    ("model_unplace", {"instance_id": "__first__"}, set()),
    ("model_remove", {"model_id": "conf-shed"}, set()),
    ("context_list", {}, set()),
    ("context_create", {"id": "conf-ctx", "name": "Conformance", "around": {**HOME_PT, "radius_m": 40}}, set()),
    ("context_show", {"context_id": "conf-ctx"}, set()),
    ("context_update", {"context_id": "conf-ctx", "name": "Conformance 2"}, set()),
    ("context_assign", {"context_id": "conf-ctx", "members": [{"device_id": "conf-board"}]}, set()),
    ("context_unassign", {"context_id": "conf-ctx", "device_ids": ["conf-board"]}, set()),
    ("context_summary", {"context_id": "conf-ctx"}, set()),
    ("rule_list", {}, set()),
    ("rule_create", {"rule": {"id": "conf-rule", "name": "Conformance", "scope": {"context_id": "conf-ctx"}, "kind": "threshold",
                              "metric": "temp", "aggregate": "avg", "window_s": 60, "op": "gt", "value": 40, "hold_s": 5}}, set()),
    ("rule_update", {"rule": {"id": "conf-rule", "name": "Conformance", "scope": {"context_id": "conf-ctx"}, "kind": "threshold",
                              "metric": "temp", "aggregate": "avg", "window_s": 60, "op": "gt", "value": 41, "hold_s": 5}}, set()),
    ("rule_remove", {"rule_id": "conf-rule"}, set()),
    ("event_list", {"limit": 20}, set()),
    ("context_remove", {"context_id": "conf-ctx"}, set()),
    ("map_snapshot", {"width": 640, "height": 400}, set()),
    ("map_remove_area", {"area_id": "does-not-exist"}, {"NOT_FOUND"}),
    ("link_set_lan", {"enabled": False}, set()),
    # An agent may only export inside the home folder (the sandbox's) or the data folder; elsewhere is refused.
    ("workspace_export", {"path": os.path.join(os.environ.get("HOME", "/tmp"), "export")}, set()),
    ("workspace_export", {"path": os.path.join(os.environ.get("SANDBOX", "/tmp"), "outside-home")}, {"INVALID_PARAMS"}),
    ("device_remove", {"device_id": "conf-board"}, set()),
    ("sim_remove", {"sim_id": "conf-sim"}, set()),
    # The sandbox PATH has a guard in front of every browser (tests/e2e/lib.sh): a window launch is only recorded.
    ("studio_open", {"view": "about"}, {"BROWSER_MISSING"}),
]

m = Mcp(BIN)
fails, seen = [], set()
try:
    m.initialize()
    tools = {t["name"]: t for t in m.request("tools/list")["tools"]}
    for name, args, ok_codes in PLAN:
        t = tools.get(name)
        if t is None:
            fails.append(f"{name}: not advertised")
            continue
        seen.add(name)
        # Fill arguments that depend on earlier results.
        if name == "sim_update":
            spec, _ = m.call("sim_list", {})
            s = next(x["spec"] for x in spec["sims"] if x["device_id"] == "conf-sim")
            s["interval_ms"] = 1500
            args = {"sim_id": "conf-sim", "spec": s}
        if name == "model_unplace":
            ml, _ = m.call("model_list", {})
            inst = [i for i in ml.get("instances", []) if i.get("model_id") == "conf-shed"]
            args = {"instance_id": inst[0]["id"]} if inst else {"instance_id": "none"}
            ok_codes = ok_codes | ({"NOT_FOUND"} if not inst else set())
        try:
            jsonschema.validate(args, t["inputSchema"])
        except jsonschema.ValidationError as e:
            fails.append(f"{name}: test arguments do not match the input schema: {e.message}")
            continue
        started = time.time()
        try:
            r = m.call_raw(name, args, timeout=150)
        except Exception as e:  # protocol error
            fails.append(f"{name}: {e}")
            print(f"FAIL  {name}: {e}", flush=True)
            continue
        sc = r.get("structuredContent")
        texts = [c for c in r.get("content", []) if c.get("type") == "text"]
        took = time.time() - started
        if not texts:
            fails.append(f"{name}: no text content")
        if r.get("isError"):
            code = (sc or {}).get("error", {}).get("code")
            if code in ok_codes:
                print(f"PASS  {name}: expected {code} ({took:.1f} s)", flush=True)
            else:
                fails.append(f"{name}: error {json.dumps(sc)[:300]}")
                print(f"FAIL  {name}: {json.dumps(sc)[:300]}", flush=True)
            continue
        if isinstance(sc, dict) and sc.get("status") == "approval_required":
            print(f"PASS  {name}: approval_required ({sc['approval']['mode']})", flush=True)
            continue
        try:
            jsonschema.validate(sc, t["outputSchema"])
            print(f"PASS  {name} ({took:.1f} s)", flush=True)
        except jsonschema.ValidationError as e:
            fails.append(f"{name}: output does not match outputSchema: {e.message}")
            print(f"FAIL  {name}: output does not match outputSchema: {e.message}", flush=True)
    missing = set(tools) - seen
    if missing:
        fails.append(f"tools not exercised: {sorted(missing)}")
finally:
    m.close()

print(f"mcp-conformance (real daemon): {len(seen)} tools called, {len(fails)} failure(s)")
for f in fails:
    print("  -", f)
sys.exit(1 if fails else 0)
