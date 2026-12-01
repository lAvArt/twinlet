#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""pi-cpu-temp: a Raspberry Pi (or any Linux board) reports how it is doing.

Twinlet copies this script, twinlet_device.py and config.json to ~/.twinlet/ on the board.
Run it by hand with:  python3 ~/.twinlet/agent.py
"""

from twinlet_device import Device


def read(path, default=""):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default


def cpu_temp():
    # Millidegrees on Raspberry Pi OS and most Linux boards.
    t = read("/sys/class/thermal/thermal_zone0/temp").strip()
    return int(t) / 1000.0 if t.isdigit() else None


def mem_used_pct():
    info = {}
    for line in read("/proc/meminfo").splitlines():
        key, _, rest = line.partition(":")
        info[key] = int(rest.split()[0]) if rest.split() else 0
    total, avail = info.get("MemTotal"), info.get("MemAvailable")
    return round(100.0 * (total - avail) / total, 1) if total and avail is not None else None


dev = Device()
dev.metric("cpu_temp", unit="C")
dev.metric("load_1m")
dev.metric("mem_used", unit="%")
dev.metric("uptime_s", unit="s")


@dev.every()
def report():
    load = read("/proc/loadavg", "0").split()[0]
    up = read("/proc/uptime", "0").split()[0]
    return {
        "cpu_temp": cpu_temp(),          # None (no sensor) is simply left out
        "load_1m": float(load),
        "mem_used": mem_used_pct(),
        "uptime_s": int(float(up)),
    }


dev.run()
