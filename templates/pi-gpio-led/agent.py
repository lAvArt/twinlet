#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""pi-gpio-led: switch an LED on a Raspberry Pi GPIO pin.

Wiring: GPIO 17 (physical pin 11) -> 330 ohm resistor -> LED long leg; LED short leg -> GND (pin 9).
The pin is driven with the `pinctrl` tool of Raspberry Pi OS (Bookworm and later) or, on older
systems, `raspi-gpio`. Without either (another Linux board) the LED state is only simulated, and a
warning says so.
"""

import shutil
import subprocess

from twinlet_device import Device

PIN = 17
state = {"led": False, "tool": shutil.which("pinctrl") or shutil.which("raspi-gpio")}

dev = Device()
dev.metric("led", kind="boolean")


def write_pin(on):
    tool = state["tool"]
    if not tool:
        return False
    level = "dh" if on else "dl"
    subprocess.run([tool, "set", str(PIN), "op", level], check=True, timeout=5)
    return True


@dev.command("led", on=bool)
def led(on):
    try:
        real = write_pin(on)
    except (OSError, subprocess.SubprocessError) as e:
        raise dev.Reject("could not set GPIO %d: %s" % (PIN, e))
    state["led"] = on
    if not real:
        dev.log("warn", "no pinctrl or raspi-gpio on this board: the LED is only simulated")
    return {"led": on}


@dev.every()
def report():
    return {"led": state["led"]}


try:
    write_pin(False)  # start switched off
except (OSError, subprocess.SubprocessError):
    pass
dev.run()
