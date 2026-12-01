#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Runs the Python device library against a mock host and checks the host's verdict.

    twinlet sim host --listen 127.0.0.1:4899 --script crates/twinlet-sim/tests/basic.script &
    python3 firmware/python/tests/run.py --host 127.0.0.1:4899

The mock host drives the device through the script (commands, ping, cfg, unknown messages) and ends
each session with bye{msg:"PASS ..."} or bye{msg:"FAIL ..."}. This script runs two sessions (the
second one is a reconnect) and exits 0 only when both passed.
"""

import argparse
import os
import socket
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from twinlet_device import Device  # noqa: E402


def make_device(host, port, uid):
    dev = Device(config={}, host=host, port=port, uid=uid, device_id="python-test",
                 fw_name="python-test", argv=[], quiet=True)
    dev.metric("led", kind="boolean")
    dev.metric("cpu_temp", unit="C")
    state = {"led": False}

    @dev.command("led", on=bool)
    def led(on):
        state["led"] = on
        return {"led": on}

    @dev.every()
    def report():
        return {"led": state["led"], "cpu_temp": 41.5}

    return dev


def wait_for(host, port, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            socket.create_connection((host, port), timeout=1).close()
            return True
        except OSError:
            time.sleep(0.1)
    return False


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--host", default="127.0.0.1:4899")
    p.add_argument("--sessions", type=int, default=2)
    a = p.parse_args()
    host, _, port = a.host.rpartition(":")
    port = int(port)
    # The mock host may still be starting when this runs right after it was put in the background.
    # Probing the port opens (and drops) one connection, which the host counts as a failed session;
    # that is why the probe happens only when the first real attempt cannot connect.
    passed = 0
    for i in range(a.sessions):
        dev = make_device(host, port, "python-test-%d" % os.getpid())
        why = dev.run(once=True)
        if why.startswith("cannot connect") and i == 0:
            if not wait_for(host, port, 10):
                print("FAIL: no mock host on %s" % a.host)
                return 1
            dev = make_device(host, port, "python-test-%d" % os.getpid())
            why = dev.run(once=True)
        verdict = (dev.last_bye or {}).get("msg", "")
        print("session %d: %s -> %s" % (i + 1, why, verdict or "(no verdict)"))
        if verdict.startswith("PASS"):
            passed += 1
    ok = passed == a.sessions
    print("%s: %d of %d sessions passed" % ("PASS" if ok else "FAIL", passed, a.sessions))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
