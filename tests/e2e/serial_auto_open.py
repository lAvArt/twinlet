# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Automatic opening of registered USB boards, against the REAL daemon, with pretend boards only.

TWINLET_SERIAL_ROOT (set by tests/e2e/lib.sh) points the daemon at a fake sysfs and /dev tree in the sandbox whose
port nodes are links to pseudo-terminals this script holds: the daemon never sees a real port. Each step names the
behaviour it checks (docs/design/02-protocols.md § Serial transport):

  unknown port untouched · hot-plugged registered board opened without reset · three quick challenges, then silent
  and slower · a reset-button print wakes the handshake · hello -> online · a person's close stays closed across a
  re-plug · an explicit open reopens · a restart of the daemon with the board present opens it at boot ·
  re-enumeration under another node name is followed.

Usage: serial_auto_open.py TWINLET_BIN
"""

import json
import os
import socket
import subprocess
import sys
import threading
import time
import tty

BIN = sys.argv[1]
ROOT = os.environ["TWINLET_SERIAL_ROOT"]
HOME = os.environ["TWINLET_HOME"]
SOCK = os.path.join(HOME, "run", "control.sock")
SERIAL = "E2:E2:00:00:00:01"
HELLO = {"t": "hello", "v": 1, "uid": "esp32-e2e-bench", "id": "bench-board", "fw": {"name": "cue-light", "ver": "0.1.0"}}

fails = []


def check(name, ok, detail=""):
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok or not detail else f"  ({detail})"), flush=True)
    if not ok:
        fails.append(name)


def until(seconds, f):
    end = time.time() + seconds
    while time.time() < end:
        v = f()
        if v:
            return v
        time.sleep(0.1)
    return f()


# ---- the fake tree ---------------------------------------------------------------------------------------------


def plug(name, serial, usb_path, node):
    """Add a native-USB ESP32 port (303a:1001, cdc_acm) whose node links to `node`."""
    usb = os.path.join(ROOT, "sys/devices/pci0000:00/usb1", usb_path)
    iface = os.path.join(usb, f"{usb_path}:1.0")
    os.makedirs(iface, exist_ok=True)
    for f, v in [("idVendor", "303a"), ("idProduct", "1001"), ("product", "USB JTAG/serial debug unit"),
                 ("manufacturer", "Espressif"), ("serial", serial)]:
        with open(os.path.join(usb, f), "w") as fh:
            fh.write(v + "\n")
    with open(os.path.join(iface, "bInterfaceNumber"), "w") as fh:
        fh.write("00\n")
    drv = os.path.join(ROOT, "sys/bus/usb/drivers/cdc_acm")
    os.makedirs(drv, exist_ok=True)
    if not os.path.lexists(os.path.join(iface, "driver")):
        os.symlink(drv, os.path.join(iface, "driver"))
    t = os.path.join(iface, "tty", name)
    os.makedirs(t, exist_ok=True)
    if not os.path.lexists(os.path.join(t, "device")):
        os.symlink(iface, os.path.join(t, "device"))
    os.symlink(t, os.path.join(ROOT, "sys/class/tty", name))
    os.symlink(node, os.path.join(ROOT, "dev", name))
    return os.path.join(ROOT, "dev", name)


def unplug(name, usb_path):
    for p in [os.path.join(ROOT, "sys/class/tty", name), os.path.join(ROOT, "dev", name)]:
        if os.path.lexists(p):
            os.remove(p)
    import shutil
    shutil.rmtree(os.path.join(ROOT, "sys/devices/pci0000:00/usb1", usb_path, f"{usb_path}:1.0", "tty", name),
                  ignore_errors=True)


class Board:
    """A pretend board on a pseudo-terminal: records what the host writes, answers challenges when told to."""

    def __init__(self, answer):
        self.master, slave = os.openpty()
        tty.setraw(slave)
        self.slave_path = os.ttyname(slave)
        os.close(slave)
        self.answer = answer
        self.challenges = []
        self.lines = []
        self.stop = False
        threading.Thread(target=self.run, daemon=True).start()

    def write(self, text):
        os.write(self.master, text.encode())

    def run(self):
        buf = b""
        while not self.stop:
            try:
                data = os.read(self.master, 4096)
            except OSError:
                time.sleep(0.05)  # EIO while nobody has the port open
                continue
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                text = line.decode(errors="replace").strip()
                self.lines.append(text)
                try:
                    msg = json.loads(text)
                except ValueError:
                    continue
                if msg.get("t") == "challenge":
                    self.challenges.append(time.time())
                    if self.answer:
                        self.write(json.dumps(HELLO) + "\n")
                elif msg.get("t") == "ping":
                    self.write('{"t":"pong"}\n')


# ---- the daemon ------------------------------------------------------------------------------------------------

daemon = None


def start_daemon():
    global daemon
    log = open(os.path.join(os.environ["SANDBOX"], "daemon.out"), "a")
    daemon = subprocess.Popen([BIN, "daemon"], stdout=log, stderr=log)
    if not until(15, lambda: os.path.exists(SOCK)):
        raise SystemExit("the daemon did not open its control socket")


def stop_daemon():
    subprocess.run([BIN, "daemon", "--stop"], capture_output=True)
    daemon.wait(timeout=15)
    until(5, lambda: not os.path.exists(SOCK))


class Rpc:
    def __init__(self):
        self.s = socket.socket(socket.AF_UNIX)
        self.s.connect(SOCK)
        self.f = self.s.makefile("rw")
        self.n = 0
        self.call("hello", {"client": "test", "version": "0", "contracts_version": 1})

    def call(self, method, params):
        self.n += 1
        self.f.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}) + "\n")
        self.f.flush()
        while True:
            r = json.loads(self.f.readline())
            if r.get("id") == self.n:
                if "error" in r:
                    raise RuntimeError(f"{method}: {r['error']}")
                return r["result"]


def ring(rpc, port):
    try:
        return [l["text"] for l in rpc.call("serial.read", {"port": port, "since_seq": 0, "max_lines": 500})["lines"]]
    except RuntimeError:
        return []


def port_of(rpc, path):
    for p in rpc.call("serial.ports", {})["ports"]:
        if p["port"] == path:
            return p
    return None


def status(rpc, dev="bench-board"):
    return rpc.call("device.show", {"device_id": dev})["device"]["status"]


# ---- the steps -------------------------------------------------------------------------------------------------

start_daemon()
rpc = Rpc()
added = rpc.call("device.add", {"id": "bench-board", "name": "Bench board", "kind": "arduino",
                                "board": "esp32:esp32:esp32c6",
                                "transport": {"type": "serial", "port": os.path.join(ROOT, "dev/ttyACM9"),
                                              "usb": {"vid": "303a", "pid": "1001", "serial": SERIAL}}})
check("a USB board is registered (device.add, serial transport with its USB serial number)",
      added["device"]["id"] == "bench-board", json.dumps(added)[:200])

# An unknown board: plugged in, listed, never opened.
stranger = Board(answer=True)
unknown = plug("ttyACM1", "E2:E2:00:00:00:99", "3-2", stranger.slave_path)
time.sleep(3)
p = port_of(rpc, unknown)
check("an unknown port is listed but left closed", p is not None and p["state"] == "closed", json.dumps(p))
check("an unknown board receives nothing", stranger.lines == [], repr(stranger.lines[:3]))

# The registered board is plugged in, silent at first.
board = Board(answer=False)
port = plug("ttyACM0", SERIAL, "3-1", board.slave_path)
check("the registered board is opened by itself when plugged in",
      until(5, lambda: "opened automatically at 115200 baud" in ring(rpc, port)), repr(ring(rpc, port)[:3]))
until(5, lambda: len(board.challenges) >= 3)
c = board.challenges
check("three quick challenges, within 3 s", len(c) >= 3 and c[2] - c[0] <= 3.0, f"{[round(x - c[0], 1) for x in c]}")
check("it turns silent after 10 s without a byte, and says why",
      until(14, lambda: any(t.startswith("link silent: no answer from the board") for t in ring(rpc, port))))
n = len(board.challenges)
check("then slower: at most two more challenges in the next 8 s", (time.sleep(8) or len(board.challenges)) - n <= 2,
      f"{len(board.challenges) - n}")
att = rpc.call("system.status", {})["attention"]
check("system_status names the silent board", any("sends nothing" in a for a in att), repr(att))
check("the board was never reset (no 'board reset by Twinlet' marker)",
      not any(t.startswith("board reset by Twinlet") for t in ring(rpc, port)))

# The person presses the reset button: the board prints, and now answers.
board.answer = True
board.write("ESP-ROM:esp32c6-20220919\n")
check("the print makes it printing at once", until(3, lambda: any(t.startswith("link printing") for t in ring(rpc, port))))
check("the handshake starts again and the hello makes it online",
      until(8, lambda: status(rpc) == "online") and any(t.startswith("link online") for t in ring(rpc, port)),
      repr(ring(rpc, port)[-5:]))
check("serial.ports says the port carries the device", port_of(rpc, port)["state"] == "device")

# A person closes it: it stays closed, even across a re-plug, until they open it.
rpc.call("serial.close", {"port": port})
unplug("ttyACM0", "3-1")
time.sleep(1.5)
port = plug("ttyACM0", SERIAL, "3-1", board.slave_path)
time.sleep(3)
check("a port a person closed stays closed after a re-plug", port_of(rpc, port)["state"] == "closed",
      json.dumps(port_of(rpc, port)))
rpc.call("serial.open", {"port": port})
check("an explicit open reopens it and it comes online", until(8, lambda: status(rpc) == "online"))

# The daemon restarts with the board present: opened at boot.
stop_daemon()
before = len(board.challenges)
start_daemon()
rpc = Rpc()
check("after a restart the plugged-in board is opened at boot",
      until(6, lambda: "opened automatically at 115200 baud" in ring(rpc, port)) and len(board.challenges) > before)
check("and comes online", until(8, lambda: status(rpc) == "online"))

# Re-enumeration: the board restarts and comes back under another node name within 10 s.
unplug("ttyACM0", "3-1")
time.sleep(1)
moved = plug("ttyACM2", SERIAL, "3-1", board.slave_path)
check("a re-enumerated board is followed to its new node",
      until(8, lambda: any(t.startswith("board is back as") for t in ring(rpc, moved))), repr(ring(rpc, moved)[-4:]))
check("and is online again (no stale silent)", until(8, lambda: status(rpc) == "online"))
check("the unknown board was never touched", stranger.lines == [] and port_of(rpc, unknown)["state"] == "closed")

stop_daemon()
board.stop = stranger.stop = True
print(f"serial-auto-open (real daemon, pretend boards): {len(fails)} failure(s)")
sys.exit(1 if fails else 0)
