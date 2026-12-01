# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""A minimal MCP client (stdio, newline-delimited JSON-RPC) for the end-to-end tests: it starts `twinlet mcp`,
initialises, and calls tools the way an agent would. Python standard library only."""
import json
import os
import queue
import subprocess
import threading
import time


class McpError(Exception):
    pass


class Mcp:
    def __init__(self, binary, env=None, args=("mcp",)):
        self.p = subprocess.Popen(
            [binary, *args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env or os.environ.copy(),
            text=True,
            bufsize=1,
        )
        self.next_id = 1
        self.msgs = queue.Queue()
        self.notifications = []
        threading.Thread(target=self._read, daemon=True).start()
        self.stderr = []
        threading.Thread(target=lambda: self.stderr.extend(self.p.stderr), daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            line = line.strip()
            if line:
                try:
                    self.msgs.put(json.loads(line))
                except ValueError:
                    self.msgs.put({"_garbage": line})

    def request(self, method, params=None, timeout=90):
        i = self.next_id
        self.next_id += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}}) + "\n")
        self.p.stdin.flush()
        end = time.time() + timeout
        while True:
            left = end - time.time()
            if left <= 0:
                raise McpError(f"{method}: no answer within {timeout} s")
            try:
                m = self.msgs.get(timeout=left)
            except queue.Empty:
                continue
            if m.get("id") == i and ("result" in m or "error" in m):
                if "error" in m:
                    raise McpError(f"{method}: {json.dumps(m['error'])}")
                return m["result"]
            if "method" in m and "id" not in m:
                self.notifications.append(m)
            elif "method" in m and "id" in m:
                # A server-to-client request (e.g. elicitation): this client offers none, so decline.
                self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "not supported"}}) + "\n")
                self.p.stdin.flush()

    def notify(self, method, params=None):
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": method, "params": params or {}}) + "\n")
        self.p.stdin.flush()

    def initialize(self):
        r = self.request(
            "initialize",
            {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "twinlet-e2e", "version": "0"}},
        )
        self.notify("notifications/initialized")
        return r

    def call(self, name, arguments=None, timeout=120):
        """Call a tool; returns (structuredContent, result). Raises on isError."""
        r = self.request("tools/call", {"name": name, "arguments": arguments or {}}, timeout=timeout)
        if r.get("isError"):
            raise McpError(f"{name}: {json.dumps(r.get('structuredContent') or r.get('content'))[:600]}")
        return r.get("structuredContent"), r

    def call_raw(self, name, arguments=None, timeout=120):
        return self.request("tools/call", {"name": name, "arguments": arguments or {}}, timeout=timeout)

    def close(self):
        try:
            self.p.stdin.close()
            self.p.wait(timeout=5)
        except Exception:
            self.p.kill()


def png_stats(path):
    """(width, height, distinct colours in a 64-pixel sample grid) of a PNG, standard library only."""
    import struct
    import zlib

    data = open(path, "rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos, idat = 8, b""
    w = h = 0
    bit_depth = colour = None
    while pos < len(data):
        n, typ = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if typ == b"IHDR":
            w, h, bit_depth, colour = struct.unpack(">IIBB", body[:10])
        elif typ == b"IDAT":
            idat += body
        pos += 12 + n
    raw = zlib.decompress(idat)
    bpp = {2: 3, 6: 4, 0: 1, 4: 2}[colour]
    stride = w * bpp
    rows, prev, i = [], bytearray(stride), 0
    for _ in range(h):
        f = raw[i]
        line = bytearray(raw[i + 1:i + 1 + stride])
        i += 1 + stride
        for x in range(stride):
            a = line[x - bpp] if x >= bpp else 0
            b = prev[x]
            c = prev[x - bpp] if x >= bpp else 0
            if f == 1:
                line[x] = (line[x] + a) & 255
            elif f == 2:
                line[x] = (line[x] + b) & 255
            elif f == 3:
                line[x] = (line[x] + (a + b) // 2) & 255
            elif f == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(bytes(line))
        prev = line
    colours = set()
    for yy in range(8):
        for xx in range(8):
            y, x = (h * (2 * yy + 1)) // 16, (w * (2 * xx + 1)) // 16
            colours.add(rows[y][x * bpp:x * bpp + 3])
    return w, h, len(colours)
