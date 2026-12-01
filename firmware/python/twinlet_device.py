#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Twinlet device library for Linux boards (Raspberry Pi and friends).

One file, standard library only, Python 3.9 or newer. It speaks TLP v1, the Twinlet Line Protocol
(one JSON object per line), over TCP to the Twinlet host or over stdin/stdout when the host runs
this script through SSH (``--stdio``).

    from twinlet_device import Device

    dev = Device()                      # reads ~/.twinlet/config.json written at deploy
    dev.metric("cpu_temp", unit="C")

    @dev.command("led", on=bool)
    def led(on):
        set_gpio(17, on)
        return {"led": on}              # raise dev.Reject("why") to answer ok:false

    @dev.every()                        # at the interval the host asks for
    def report():
        return {"cpu_temp": read_cpu_temp()}

    dev.run()

Command line options understood by every script that uses ``Device()``:
``--stdio`` (SSH mode), ``--host HOST[:PORT]``, ``--config PATH``, ``--uid UID``.
``python3 twinlet_device.py --selftest`` checks the library itself without a network.
"""

import argparse
import base64
import hashlib
import hmac
import json
import os
import random
import re
import select
import socket
import struct
import sys
import time

__all__ = ["Device", "Reject", "hello_mac", "host_mac", "ota_password"]
__version__ = "0.1.0"

DEFAULT_PORT = 4810
CONFIG_PATH = os.path.join(os.path.expanduser("~"), ".twinlet", "config.json")
MAX_LINE = 65536
HEARTBEAT_S = 15.0
SILENCE_S = 45.0

_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,23}$")
_UID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,40}$")
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
_TYPES = {bool: "bool", int: "int", float: "number", str: "string",
          "bool": "bool", "int": "int", "number": "number", "float": "number", "string": "string", "str": "string"}
_LEVELS = ("debug", "info", "warn", "error")


class Reject(Exception):
    """Raise inside a command handler to answer ``ok: false`` with this reason."""


# --- pairing-key proofs (02-protocols.md, contracts/protocol/examples/auth-vector.json) -------------

def _hmac_hex(key, msg):
    return hmac.new(key, msg.encode("ascii"), hashlib.sha256).hexdigest()


def hello_mac(key, nonce, uid):
    """hello.mac = hex(HMAC-SHA256(key, nonce + ":" + uid))."""
    return _hmac_hex(key, nonce + ":" + uid)


def host_mac(key, cn, nonce):
    """welcome.mac = hex(HMAC-SHA256(key, cn + ":" + nonce + ":host"))."""
    return _hmac_hex(key, cn + ":" + nonce + ":host")


def ota_password(key):
    """Over-the-air password: first 16 hex characters of HMAC(key, "ota")."""
    return _hmac_hex(key, "ota")[:16]


def decode_key(text):
    """A pairing key from base64url (padding optional). Raises ValueError unless it is 32 bytes."""
    raw = base64.urlsafe_b64decode(text.strip().rstrip("=") + "=" * (-len(text.strip().rstrip("=")) % 4))
    if len(raw) != 32:
        raise ValueError("a pairing key is 32 bytes")
    return raw


def encode_key(key):
    return base64.urlsafe_b64encode(key).decode("ascii").rstrip("=")


def _nonce():
    return os.urandom(16).hex()


def _now_ms():
    return int(time.time() * 1000)


def _encode(msg):
    return json.dumps(msg, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def _decode(line):
    """A received line as a dict with a string ``t``, or None when it is not TLP (ignored)."""
    try:
        msg = json.loads(line)
    except ValueError:
        return None
    if not isinstance(msg, dict) or not isinstance(msg.get("t"), str):
        return None
    return msg


def _machine_uid():
    for path in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            with open(path) as f:
                mid = f.read().strip()
            if mid:
                return "linux-" + hashlib.sha256(mid.encode()).hexdigest()[:12]
        except OSError:
            pass
    name = re.sub(r"[^A-Za-z0-9_.:-]", "-", socket.gethostname())[:34] or "device"
    return "linux-" + name


# --- mDNS lookup of _twinlet._tcp (discovery when the config names no host) ----------------------

def _dns_name(name):
    out = b""
    for part in name.rstrip(".").split("."):
        out += bytes([len(part)]) + part.encode()
    return out + b"\0"


def _read_name(data, off):
    labels, jumped, end = [], False, off
    for _ in range(64):
        n = data[off]
        if n & 0xC0 == 0xC0:
            ptr = ((n & 0x3F) << 8) | data[off + 1]
            if not jumped:
                end = off + 2
            off, jumped = ptr, True
            continue
        if n == 0:
            if not jumped:
                end = off + 1
            break
        labels.append(data[off + 1:off + 1 + n].decode("utf-8", "replace"))
        off += 1 + n
    return ".".join(labels), end


def mdns_query(service="_twinlet._tcp.local"):
    """The query packet (one PTR question, unicast response requested)."""
    return struct.pack(">HHHHHH", 0, 0, 1, 0, 0, 0) + _dns_name(service) + struct.pack(">HH", 12, 0x8001)


def mdns_parse(data):
    """Answers in an mDNS response: list of dicts with ``host``, ``port``, ``addr``, ``txt``."""
    try:
        _, _, qd, an, ns, ar = struct.unpack(">HHHHHH", data[:12])
        off = 12
        for _ in range(qd):
            _, off = _read_name(data, off)
            off += 4
        srv, addrs, txt = {}, {}, {}
        for _ in range(an + ns + ar):
            name, off = _read_name(data, off)
            rtype, _, _, rdlen = struct.unpack(">HHIH", data[off:off + 10])
            off += 10
            rdata = data[off:off + rdlen]
            if rtype == 33:  # SRV
                port = struct.unpack(">H", rdata[4:6])[0]
                target, _ = _read_name(data, off + 6)
                srv[name] = (target, port)
            elif rtype == 1 and rdlen == 4:  # A
                addrs[name] = socket.inet_ntoa(rdata)
            elif rtype == 16:  # TXT
                items, i = {}, 0
                while i < len(rdata):
                    n = rdata[i]
                    kv = rdata[i + 1:i + 1 + n].decode("utf-8", "replace")
                    k, _, v = kv.partition("=")
                    items[k] = v
                    i += 1 + n
                txt[name] = items
            off += rdlen
        out = []
        for name, (target, port) in srv.items():
            out.append({"host": target, "port": port, "addr": addrs.get(target), "txt": txt.get(name, {})})
        return out
    except (struct.error, IndexError, ValueError):
        return []


def discover(timeout=2.0, want_host=None):
    """Find a Twinlet host on the local link. Returns (address, port) or None."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.settimeout(0.3)
        s.sendto(mdns_query(), ("224.0.0.251", 5353))
    except OSError:
        return None
    deadline = time.monotonic() + timeout
    try:
        while time.monotonic() < deadline:
            try:
                data, peer = s.recvfrom(9000)
            except socket.timeout:
                continue
            for ans in mdns_parse(data):
                if want_host and ans["txt"].get("host") != want_host:
                    continue
                return (ans["addr"] or peer[0], ans["port"])
    finally:
        s.close()
    return None


# --- line transports ---------------------------------------------------------------------------

class _Lines:
    """Lines over a pair of file descriptors (a socket, or stdin/stdout in SSH mode)."""

    def __init__(self, rfd, wfd, close=None):
        self.rfd, self.wfd, self._close, self.buf = rfd, wfd, close, b""

    def fileno(self):
        return self.rfd

    def send(self, line):
        data = (line + "\n").encode("utf-8")
        while data:
            n = os.write(self.wfd, data)
            data = data[n:]

    def read_lines(self):
        """Read what is available. Returns a list of lines, or None when the peer closed."""
        chunk = os.read(self.rfd, 4096)
        if not chunk:
            return None
        self.buf += chunk
        lines = []
        while b"\n" in self.buf:
            raw, self.buf = self.buf.split(b"\n", 1)
            lines.append(raw.rstrip(b"\r").decode("utf-8", "replace"))
        if len(self.buf) > MAX_LINE:
            self.buf = b""
        return lines

    def close(self):
        if self._close:
            self._close()


def _tcp(host, port, timeout=5.0):
    sock = socket.create_connection((host, port), timeout=timeout)
    sock.settimeout(None)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    return _Lines(sock.fileno(), sock.fileno(), sock.close), sock


# --- the device ----------------------------------------------------------------------------------

class Device:
    """A Twinlet device. See the module documentation for an example."""

    Reject = Reject

    def __init__(self, config=None, *, uid=None, device_id=None, host=None, port=None, key=None,
                 stdio=None, name=None, fw_name=None, fw_version=None, argv=None, quiet=False):
        p = argparse.ArgumentParser(add_help=False)
        p.add_argument("--stdio", action="store_true")
        p.add_argument("--host")
        p.add_argument("--config")
        p.add_argument("--uid")
        opts, _ = p.parse_known_args(sys.argv[1:] if argv is None else argv)
        self.config_path = opts.config or config or CONFIG_PATH
        cfg = {}
        if isinstance(config, dict):
            cfg, self.config_path = dict(config), None
        elif self.config_path and os.path.exists(self.config_path):
            with open(self.config_path) as f:
                cfg = json.load(f)
        self._cfg = cfg
        hp = opts.host or host or cfg.get("host") or ""
        if hp.count(":") == 1:
            hp, _, port_s = hp.partition(":")
            port = port or int(port_s)
        self.host = hp
        self.port = int(port or cfg.get("port") or DEFAULT_PORT)
        self.stdio = bool(opts.stdio or stdio)
        self.uid = opts.uid or uid or cfg.get("uid") or _machine_uid()
        if not _UID_RE.match(self.uid):
            raise ValueError("uid must match ^[A-Za-z0-9_.:-]{1,40}$")
        self.device_id = device_id or cfg.get("device_id") or None
        if self.device_id is not None and not _ID_RE.match(self.device_id):
            raise ValueError("device_id must be a lowercase slug")
        k = key if key is not None else cfg.get("key_b64") or cfg.get("token")
        self.key = (decode_key(k) if isinstance(k, str) else k) if k else None
        self.name = name
        self.fw_name = fw_name or cfg.get("fw_name") or os.path.splitext(os.path.basename(sys.argv[0] or "python"))[0][:40] or "python"
        self.fw_version = fw_version or cfg.get("fw_version") or "0.1.0"
        self.fw_build = cfg.get("fw_build") or None
        self.quiet = quiet
        self._metrics, self._commands, self._every, self._staged = [], {}, [], {}
        self._state_cb = None
        self.state = "offline"
        self.interval_ms = 5000
        self._time_base = None
        self._link = None
        self.last_bye = None
        self.device_said = []  # Recent warnings, for tests and logs.

    # -- declaring what the device does

    def metric(self, key, unit="", kind="number", label=None):
        """Declare a metric (kind: number, boolean or string)."""
        if not _KEY_RE.match(key):
            raise ValueError("metric key %r must match ^[a-z][a-z0-9_]{0,23}$" % key)
        kind = {"bool": "boolean", bool: "boolean", float: "number", int: "number", str: "string"}.get(kind, kind)
        if kind not in ("number", "boolean", "string"):
            raise ValueError("kind must be number, boolean or string")
        m = {"k": key, "kind": kind}
        if unit:
            m["u"] = unit[:12]
        if label:
            m["label"] = label[:40]
        self._metrics = [x for x in self._metrics if x["k"] != key] + [m]
        return self

    def command(self, name, label=None, **args):
        """Decorator declaring a command. Arguments as name=type (bool, int, float/number, str/string)."""
        if not _KEY_RE.match(name):
            raise ValueError("command name %r must match ^[a-z][a-z0-9_]{0,23}$" % name)
        types = {}
        for a, t in args.items():
            if t not in _TYPES:
                raise ValueError("argument %s: type must be bool, int, float or str" % a)
            types[a] = _TYPES[t]

        def wrap(fn):
            self._commands[name] = (fn, types, label)
            return fn
        return wrap

    def every(self, fn=None):
        """Decorator: call the function at the host's interval; it returns a dict of metric values."""
        def wrap(f):
            self._every.append(f)
            return f
        return wrap(fn) if fn is not None else wrap

    def on_state(self, fn):
        """Decorator: called with the new state (offline, connecting, pending, online)."""
        self._state_cb = fn
        return fn

    # -- sending

    def set(self, key, value):
        """Stage a value for the next send()."""
        self._staged[key] = value

    def send(self, values=None):
        """Send staged values (plus ``values``) as one telemetry line now."""
        m = dict(self._staged)
        m.update(values or {})
        self._staged.clear()
        self._send_tel(m)

    def log(self, level, msg):
        """Send a log line (debug, info, warn, error)."""
        if self._link and self.state in ("pending", "online"):
            self._write({"t": "log", "lvl": level if level in _LEVELS else "info", "msg": str(msg)[:500]})

    @property
    def connected(self):
        return self.state == "online"

    # -- internals

    def _say(self, text):
        self.device_said = (self.device_said + [text])[-50:]
        if not self.quiet:
            sys.stderr.write("twinlet: %s\n" % text)
            sys.stderr.flush()

    def _set_state(self, s):
        if s != self.state:
            self.state = s
            if self._state_cb:
                try:
                    self._state_cb(s)
                except Exception as e:  # A user callback must not break the link.
                    self._say("on_state callback failed: %s" % e)

    def _write(self, msg):
        self._link.send(_encode(msg))

    def _hello(self, nonce):
        h = {"t": "hello", "v": 1, "uid": self.uid,
             "fw": {"name": self.fw_name[:40], "ver": self.fw_version[:24]},
             "metrics": self._metrics,
             "cmds": [dict({"n": n}, **({"args": t} if t else {}), **({"label": l} if l else {}))
                      for n, (_, t, l) in self._commands.items()],
             "max_line": MAX_LINE}
        if self.fw_build:
            h["fw"]["build"] = self.fw_build[:16]
        if self.device_id:
            h["id"] = self.device_id
        if self.name:
            h["name"] = self.name[:60]
        cn = None
        if self.key:
            cn = _nonce()
            h["mac"] = hello_mac(self.key, nonce, self.uid)
            h["cn"] = cn
        return h, cn

    @staticmethod
    def _clean(m):
        out = {}
        for k, v in m.items():
            if not _KEY_RE.match(str(k)):
                continue
            if isinstance(v, bool):
                out[k] = v
            elif isinstance(v, (int, float)):
                if v == v and v not in (float("inf"), float("-inf")):
                    out[k] = v
            elif v is not None:
                out[k] = str(v)[:64]
        return dict(list(out.items())[:32])

    def _send_tel(self, m):
        m = self._clean(m)
        if not m or not self._link or self.state not in ("pending", "online"):
            return
        msg = {"t": "tel", "m": m}
        if self._time_base:
            base, at = self._time_base
            msg["ts"] = base + int((time.monotonic() - at) * 1000)
        self._write(msg)

    def _tick(self):
        m = dict(self._staged)
        self._staged.clear()
        for fn in self._every:
            try:
                r = fn()
            except Exception as e:
                self._say("every() function %s failed: %s" % (getattr(fn, "__name__", "?"), e))
                continue
            if isinstance(r, dict):
                m.update(r)
        self._send_tel(m)

    def _check_args(self, types, args):
        for a, t in types.items():
            if a not in args:
                raise Reject("missing argument %s" % a)
            v = args[a]
            ok = {"bool": isinstance(v, bool),
                  "int": isinstance(v, int) and not isinstance(v, bool) or (isinstance(v, float) and v.is_integer()),
                  "number": isinstance(v, (int, float)) and not isinstance(v, bool),
                  "string": isinstance(v, str)}[t]
            if not ok:
                raise Reject("argument %s must be %s" % (a, t))
        extra = [a for a in args if a not in types]
        if extra:
            raise Reject("unknown argument %s" % extra[0])
        return {a: (int(v) if types[a] == "int" else v) for a, v in args.items()}

    def _command(self, msg):
        cid, name = msg.get("id"), msg.get("name")
        if not isinstance(cid, str):
            return
        entry = self._commands.get(name)
        try:
            if entry is None:
                raise Reject("unknown command %s" % name)
            fn, types, _ = entry
            args = msg.get("args") or {}
            if not isinstance(args, dict):
                raise Reject("args must be an object")
            result = fn(**self._check_args(types, args))
            ack = {"t": "ack", "id": cid, "ok": True}
            if isinstance(result, dict) and result:
                ack["result"] = result
        except Reject as e:
            ack = {"t": "ack", "id": cid, "ok": False, "err": str(e)[:120]}
        except Exception as e:  # The handler crashed: say so instead of going silent.
            ack = {"t": "ack", "id": cid, "ok": False, "err": ("%s: %s" % (type(e).__name__, e))[:120]}
        try:
            self._write(ack)
        except ValueError:  # Result not representable as JSON (NaN).
            self._write({"t": "ack", "id": cid, "ok": False, "err": "result is not valid JSON"})

    def _store_key(self, key):
        self.key = key
        if not self.config_path:
            return
        cfg = dict(self._cfg)
        cfg["key_b64"] = encode_key(key)
        d = os.path.dirname(self.config_path)
        if d:
            os.makedirs(d, mode=0o700, exist_ok=True)
        tmp = self.config_path + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(cfg, f, indent=2)
        os.replace(tmp, self.config_path)
        self._cfg = cfg

    def run_session(self, link):
        """Run one session over an open link. Returns why it ended (a short string)."""
        self._link, nonce, cn, phase = link, None, None, "challenge"
        self._set_state("connecting")
        self.last_bye = None
        last_rx = time.monotonic()
        ping_sent = False
        next_tel = None
        try:
            while True:
                now = time.monotonic()
                wait = (last_rx + (SILENCE_S if ping_sent else HEARTBEAT_S)) - now
                if next_tel is not None:
                    wait = min(wait, next_tel - now)
                r, _, _ = select.select([link], [], [], max(0.0, wait))
                now = time.monotonic()
                if r:
                    lines = link.read_lines()
                    if lines is None:
                        return "the host closed the link"
                    if lines:
                        last_rx, ping_sent = now, False
                    for line in lines:
                        msg = _decode(line)
                        if msg is None:
                            continue
                        t = msg["t"]
                        if t == "challenge" and isinstance(msg.get("nonce"), str):
                            nonce = msg["nonce"]
                            hello, cn = self._hello(nonce)
                            self._write(hello)
                            phase, next_tel = "welcome", None
                            self._set_state("connecting")
                        elif t == "welcome" and phase in ("welcome", "online"):
                            if phase == "welcome" and self.key and cn and isinstance(msg.get("mac"), str):
                                if not hmac.compare_digest(msg["mac"], host_mac(self.key, cn, nonce)):
                                    self._write({"t": "bye", "reason": "auth", "msg": "host proof did not verify"})
                                    return "the host's welcome.mac did not verify"
                            if isinstance(msg.get("key"), str):
                                try:
                                    self._store_key(decode_key(msg["key"]))
                                    self._say("paired: the host sent a key (stored)")
                                except (ValueError, OSError) as e:
                                    self._say("could not store the pairing key: %s" % e)
                            self.interval_ms = max(100, int(msg.get("interval_ms") or 5000))
                            if isinstance(msg.get("time"), int):
                                self._time_base = (msg["time"], now)
                            self._set_state("online" if msg.get("state") == "approved" else "pending")
                            if phase == "welcome":
                                phase, next_tel = "online", now
                        elif t == "cmd" and phase == "online":
                            self._command(msg)
                        elif t == "cfg" and phase == "online" and isinstance(msg.get("id"), str):
                            if isinstance(msg.get("interval_ms"), int):
                                self.interval_ms = max(100, msg["interval_ms"])
                                next_tel = now + self.interval_ms / 1000.0
                            self._write({"t": "ack", "id": msg["id"], "ok": True})
                        elif t == "ping":
                            self._write({"t": "pong"})
                        elif t == "bye":
                            self.last_bye = msg
                            return "the host said bye (%s)" % msg.get("reason")
                if next_tel is not None and now >= next_tel:
                    next_tel = max(next_tel + self.interval_ms / 1000.0, now + 0.05)
                    self._tick()
                if now - last_rx >= SILENCE_S and ping_sent and not self.stdio:
                    return "no line from the host for %d s" % SILENCE_S
                if now - last_rx >= HEARTBEAT_S and not ping_sent:
                    ping_sent = True
                    self._write({"t": "ping"})
        except OSError as e:
            return "link error: %s" % e
        finally:
            self._set_state("offline")
            self._link = None
            link.close()

    def _connect(self):
        if self.stdio:
            return _Lines(sys.stdin.fileno(), self._stdout_fd)
        host, port = self.host, self.port
        if not host:
            found = discover(want_host=self._cfg.get("host_name"))
            if not found:
                raise OSError("no Twinlet host found on the local network (mDNS)")
            host, port = found
        link, _ = _tcp(host, port)
        return link

    def run(self, once=False):
        """Connect and keep the device online, reconnecting with back-off. Never returns unless ``once``."""
        if self.stdio:
            # The protocol owns stdout; print() from user code goes to stderr instead.
            self._stdout_fd = os.dup(sys.stdout.fileno())
            sys.stdout = sys.stderr
        backoff = 1.0
        while True:
            started = time.monotonic()
            try:
                link = self._connect()
                why = self.run_session(link)
            except OSError as e:
                why = "cannot connect: %s" % e
            self._say(why)
            if once or self.stdio:
                return why
            if self.last_bye and self.last_bye.get("reason") == "replaced":
                self._say("another session for this device took over; stopping")
                return why
            if time.monotonic() - started > 10:
                backoff = 1.0
            delay = backoff * (0.8 + 0.4 * random.random())
            backoff = min(backoff * 2, 30.0)
            time.sleep(delay)


# --- self test -----------------------------------------------------------------------------------

_VECTOR = {
    "key_base64url": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
    "nonce": "000102030405060708090a0b0c0d0e0f",
    "uid": "esp32-a1b2c3",
    "mac": "eeb9543696e3ec98b8cf127c6c08bf461047100602c5c42feaf291d590236386",
    "cn": "101112131415161718191a1b1c1d1e1f",
    "host_mac": "59c078b45d722fb04f8f7c0563d74887c654e5fc86e046f60bf1ff481f4be554",
}


def _selftest():
    import tempfile
    import threading

    checks = [0]

    def ok(cond, what):
        if not cond:
            raise AssertionError(what)
        checks[0] += 1

    v = _VECTOR
    key = decode_key(v["key_base64url"])
    ok(hello_mac(key, v["nonce"], v["uid"]) == v["mac"], "hello.mac reproduces the auth vector")
    ok(host_mac(key, v["cn"], v["nonce"]) == v["host_mac"], "welcome.mac reproduces the auth vector")
    ok(encode_key(key) == v["key_base64url"], "key round trip")
    ok(len(ota_password(key)) == 16, "ota password length")
    ok(_decode('{"t":"future","x":1}') == {"t": "future", "x": 1}, "unknown type parses (and is ignored)")
    ok(_decode("not json") is None and _decode('{"m":1}') is None and _decode("[1]") is None, "non-TLP lines")
    ok(_encode({"t": "pong"}) == '{"t":"pong"}', "compact encoding")

    # mDNS response with PTR, SRV, TXT and A records.
    resp = struct.pack(">HHHHHH", 0, 0x8400, 0, 4, 0, 0)
    inst = _dns_name("omarchy._twinlet._tcp.local")
    resp += _dns_name("_twinlet._tcp.local") + struct.pack(">HHIH", 12, 1, 120, len(inst)) + inst
    srv = struct.pack(">HHH", 0, 0, 4810) + _dns_name("omarchy.local")
    resp += inst + struct.pack(">HHIH", 33, 1, 120, len(srv)) + srv
    txt = b"\x03v=1\x0chost=omarchy"
    resp += inst + struct.pack(">HHIH", 16, 1, 120, len(txt)) + txt
    resp += _dns_name("omarchy.local") + struct.pack(">HHIH", 1, 1, 120, 4) + socket.inet_aton("192.168.1.20")
    ans = mdns_parse(resp)
    ok(ans == [{"host": "omarchy.local", "port": 4810, "addr": "192.168.1.20", "txt": {"v": "1", "host": "omarchy"}}],
       "mDNS answer parsing: %r" % ans)
    ok(mdns_query().endswith(b"\x00\x0c\x80\x01"), "mDNS query asks for PTR with unicast response")

    # A full session over a socket pair: this thread plays the host.
    tmp = tempfile.mkdtemp()
    cfg_path = os.path.join(tmp, "config.json")
    with open(cfg_path, "w") as f:
        json.dump({"device_id": "selftest", "uid": v["uid"], "key_b64": v["key_base64url"], "port": 4810}, f)
    dev = Device(argv=["--config", cfg_path], quiet=True)
    dev.metric("led", kind="boolean").metric("temp", unit="C")
    led = {"on": False}

    @dev.command("led", on=bool)
    def _led(on):
        led["on"] = on
        return {"led": on}

    @dev.command("fail")
    def _fail():
        raise dev.Reject("not today")

    @dev.every()
    def _report():
        return {"led": led["on"], "temp": 21.5, "Bad Key": 1, "nan": float("nan")}

    a, b = socket.socketpair()
    seen, errors = [], []

    def host():
        f = b.makefile("rw", encoding="utf-8", newline="\n")

        def send(m):
            f.write(json.dumps(m) + "\n")
            f.flush()

        def recv(t):
            while True:
                line = f.readline()
                if not line:
                    raise AssertionError("device closed while waiting for %s" % t)
                m = json.loads(line)
                seen.append(m)
                if m["t"] == t:
                    return m
        try:
            f.write("boot noise that is not json\n")
            send({"t": "challenge", "v": 1, "nonce": v["nonce"]})
            h = recv("hello")
            if h.get("mac") != hello_mac(key, v["nonce"], v["uid"]):
                raise AssertionError("hello.mac")
            send({"t": "welcome", "v": 1, "id": "selftest", "time": 1796140800000, "interval_ms": 200,
                  "state": "approved", "mac": host_mac(key, h["cn"], v["nonce"])})
            recv("tel")
            send({"t": "future", "x": 1})
            send({"t": "cmd", "id": "c1", "name": "led", "args": {"on": True}})
            a1 = recv("ack")
            send({"t": "cmd", "id": "c2", "name": "led", "args": {"on": "yes"}})
            a2 = recv("ack")
            send({"t": "cmd", "id": "c3", "name": "fail"})
            a3 = recv("ack")
            send({"t": "cfg", "id": "c4", "interval_ms": 100})
            a4 = recv("ack")
            send({"t": "ping"})
            recv("pong")
            t2 = recv("tel")
            send({"t": "bye", "reason": "other", "msg": "PASS selftest"})
            seen.append(("acks", a1, a2, a3, a4, t2))
        except Exception as e:  # Reported by the main thread.
            errors.append(e)
        finally:
            f.close()

    th = threading.Thread(target=host)
    th.start()
    why = dev.run_session(_Lines(a.fileno(), a.fileno(), a.close))
    th.join(10)
    ok(not errors, "host side: %r" % errors)
    _, a1, a2, a3, a4, t2 = seen[-1]
    ok(a1 == {"t": "ack", "id": "c1", "ok": True, "result": {"led": True}}, "led command acked with result")
    ok(a2["ok"] is False and "bool" in a2["err"], "wrong argument type rejected")
    ok(a3 == {"t": "ack", "id": "c3", "ok": False, "err": "not today"}, "Reject becomes ok:false")
    ok(a4 == {"t": "ack", "id": "c4", "ok": True}, "cfg acked")
    ok(t2["m"] == {"led": True, "temp": 21.5} and t2["ts"] >= 1796140800000, "tel cleaned and time-stamped: %r" % t2)
    ok(why.startswith("the host said bye") and dev.last_bye["msg"] == "PASS selftest", "session end: %s" % why)

    # Approve on first contact: pending, then a key arrives and is stored (mode 0600).
    cfg2 = os.path.join(tmp, "c2.json")
    dev2 = Device(argv=["--config", cfg2, "--uid", "pi-77aa01"], quiet=True)
    dev2.metric("lux")
    dev2.every(lambda: {"lux": 310})
    a, b = socket.socketpair()

    def host2():
        f = b.makefile("rw", encoding="utf-8", newline="\n")
        try:
            f.write(json.dumps({"t": "challenge", "v": 1, "nonce": "ffeeddccbbaa99887766554433221100"}) + "\n")
            f.flush()
            h = json.loads(f.readline())
            if "mac" in h:
                raise AssertionError("unpaired hello must not carry mac")
            f.write(json.dumps({"t": "welcome", "v": 1, "id": "pi-77aa01", "time": 1, "interval_ms": 100,
                                "state": "pending"}) + "\n")
            f.flush()
            while json.loads(f.readline())["t"] != "tel":
                pass
            f.write(json.dumps({"t": "welcome", "v": 1, "id": "window-light", "time": 2, "interval_ms": 100,
                                "state": "approved", "key": v["key_base64url"]}) + "\n")
            f.write(json.dumps({"t": "bye", "reason": "reboot"}) + "\n")
            f.flush()
        except Exception as e:
            errors.append(e)
        finally:
            f.close()

    th = threading.Thread(target=host2)
    th.start()
    dev2.run_session(_Lines(a.fileno(), a.fileno(), a.close))
    th.join(10)
    ok(not errors, "pairing host side: %r" % errors)
    ok(dev2.key == key, "key received")
    with open(cfg2) as f:
        ok(json.load(f)["key_b64"] == v["key_base64url"], "key stored in the config file")
    ok(os.stat(cfg2).st_mode & 0o777 == 0o600, "config file is private (0600)")

    try:
        Device(uid="bad uid!", argv=[])
        ok(False, "bad uid rejected")
    except ValueError:
        checks[0] += 1
    return checks[0]


def main(argv=None):
    p = argparse.ArgumentParser(description="Twinlet device library. Import it from your script; "
                                            "run it directly for a self test.")
    p.add_argument("--selftest", action="store_true", help="check the library (no network needed)")
    p.add_argument("--version", action="store_true")
    a, _ = p.parse_known_args(argv)
    if a.version:
        print(__version__)
        return 0
    if a.selftest:
        try:
            n = _selftest()
        except AssertionError as e:
            print("selftest: FAIL %s" % e)
            return 1
        print("selftest: %d checks passed" % n)
        return 0
    p.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
