#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Branding, privacy and URL check over the whole repository (and optionally the built binary).

    python3 docs/qa/check_repo.py [--binary target/.../twinlet]

Fails (exit 1) when:
  1. a line mentions Twinise and matches no pattern of docs/qa/twinise-allowlist.txt (grep -i semantics: the same
     list works with `grep -Rin twinise . | grep -v -f docs/qa/twinise-allowlist.txt`);
  2. any identifier or host name hashes to an entry of docs/qa/forbidden-terms.sha256 (names of Twinise's own
     tools, APIs and products, which must never appear);
  3. a URL in the shipped tree matches no prefix of docs/qa/url-allowlist.txt;
  4. a telemetry / analytics / crash-report SDK or beacon is referenced, or a network API is used outside the few
     files that are allowed to reach the network (each only on the person's request);
  5. the Urban Observatory credit or the no-affiliation line is missing where CR3 requires it;
  6. (--binary) a host name inside the binary is not on the URL allow-list.
Standard library only; reads `git ls-files` (tracked and untracked-but-not-ignored files).
"""
import hashlib
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
QA = os.path.join(ROOT, "docs", "qa")
problems = []


def fail(kind, msg):
    problems.append(f"[{kind}] {msg}")


def files():
    out = subprocess.run(["git", "ls-files", "-co", "--exclude-standard"], cwd=ROOT, capture_output=True, text=True, check=True)
    for f in out.stdout.splitlines():
        if f.startswith("studio/map/vendor/") or not os.path.isfile(os.path.join(ROOT, f)):
            continue
        yield f


def text_of(f):
    with open(os.path.join(ROOT, f), "rb") as fh:
        data = fh.read()
    if b"\0" in data[:8192]:
        return None
    return data.decode("utf-8", "replace")


ALL = [(f, text_of(f)) for f in files()]
ALL = [(f, t) for f, t in ALL if t is not None]

# ---- 1. Twinise mentions ----------------------------------------------------------------------------------------
r = subprocess.run(
    "git ls-files -co --exclude-standard | grep -v '^studio/map/vendor/' | sed 's#^#./#' "
    "| xargs grep -Iin twinise | grep -v -f docs/qa/twinise-allowlist.txt",
    cwd=ROOT, shell=True, capture_output=True, text=True,
)
for line in r.stdout.splitlines():
    fail("twinise", line[:220])
mentions = subprocess.run(
    "git ls-files -co --exclude-standard | grep -v '^studio/map/vendor/' | xargs grep -Iic twinise | awk -F: '{s+=$2} END {print s}'",
    cwd=ROOT, shell=True, capture_output=True, text=True,
).stdout.strip()

# ---- 2. forbidden terms (hashed) ----------------------------------------------------------------------------------
forbidden = {
    l.split()[0] for l in open(os.path.join(QA, "forbidden-terms.sha256")) if re.match(r"^[0-9a-f]{64}\b", l)
}
ident = re.compile(r"[a-z0-9_]{4,}")
host = re.compile(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+")
for f, t in ALL:
    if f == "docs/qa/forbidden-terms.sha256":
        continue
    low = t.lower()
    words = set(ident.findall(low)) | set(host.findall(low))
    for w in words:
        if hashlib.sha256(w.encode()).hexdigest() in forbidden:
            fail("forbidden-term", f"{f}: a word on the forbidden list (sha256 {hashlib.sha256(w.encode()).hexdigest()[:12]}…)")

# ---- 3. URLs ------------------------------------------------------------------------------------------------------
allowed = []
for l in open(os.path.join(QA, "url-allowlist.txt")):
    l = l.split("#", 1)[0].strip() if not l.lstrip().startswith("#") else ""
    if l:
        allowed.append(l)
URL_EXEMPT = (
    "docs/design/", "docs/marketing/",      # design and marketing notes cite sources; nothing runs from them
    "crates/twinlet-geo/tests/fixtures/",   # OpenStreetMap samples carry the tags of real places
    "Cargo.lock",                            # crates.io index URLs
    "THIRD_PARTY_NOTICES.md", "assets/tools/third-party-notices.py",  # upstream project homepages
    "site/fonts/",                           # OFL licence texts travel unchanged
    "studio/map/fixtures/",
    "studio/test/", "docs/qa/",             # tests and these checks quote URLs on purpose
)
URL_EXEMPT_EXACT = {"crates/twinlet-serial/data/boards.json"}  # checked below: only allow-listed index URLs
url_re = re.compile(r"https?://[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+")
for f, t in ALL:
    if f.startswith(URL_EXEMPT) or f in ("docs/qa/url-allowlist.txt",):
        continue
    for u in url_re.findall(t):
        u = u.rstrip(").,;'\"`*]")
        if re.match(r"https?://[^/]*\$|https?://(x|evil\.example)\b|http://127\.0\.0\.1|http://localhost", u):
            continue
        if not any(u.startswith(p) for p in allowed):
            fail("url", f"{f}: {u}")

# ---- 4. telemetry / phone-home ------------------------------------------------------------------------------------
SDK = re.compile(
    r"google-analytics|googletagmanager|gtag\(|\bsentry[_.-]|@sentry/|mixpanel|segment\.io|posthog|plausible\.io|"
    r"amplitude\.com|datadoghq|newrelic|bugsnag|honeybadger|sendBeacon|navigator\.sendBeacon|crashpad|appcenter|"
    r"hotjar|matomo|umami\.is",
    re.I,
)
NET_RUST = re.compile(r"\breqwest::|\bTcpStream::connect\b|\bUdpSocket::bind\b")
NET_JS = re.compile(r"\bfetch\(\s*['\"`]https?:|new\s+XMLHttpRequest|new\s+WebSocket\(\s*['\"`]wss?://(?!127\.0\.0\.1|localhost)")
NET_SHELL = re.compile(r"\b(curl|wget)\s")
RUST_NET_OK = {
    "crates/twinlet-geo/src/net.rs": "Overpass and place search, on request",
    "crates/twinlet-geo/src/city.rs": "the optional city demo: the Urban Observatory's public API, on the person's request",
    "crates/twinlet-forge/src/fetch.rs": "pinned arduino-cli and the board catalogue, on request",
    "crates/twinlet-daemon/src/methods.rs": "local_addresses(): a UDP socket is 'connected' to read the route; no packet",
    "crates/twinlet-daemon/src/link.rs": "loopback/LAN device listener (LAN only when the person turns it on)",
    "crates/twinlet-sim/src/link.rs": "simulator connects to the local daemon",
    "crates/twinlet-sim/src/conformance.rs": "conformance client to a local host",
    "crates/twinlet-sim/src/device.rs": "simulator connects to the local daemon",
    "crates/twinlet-sim/src/cli.rs": "simulator connects to the host given with --host (default 127.0.0.1)",
}
SHELL_NET_OK = ("bin/twinlet-bootstrap", "dev/", "demo/tools/", "studio/map/fetch-vendor.sh", "tests/", ".github/",
                "assets/", "site/fonts/", "docs/", "studio/test/", "README.md", "crates/twinlet-forge/tests/",
                "firmware/arduino/tests/", "crates/twinlet-serial/data/tools/")
for f, t in ALL:
    if f.startswith(("docs/",)) or f == "docs/qa/check_repo.py":
        continue
    for m in SDK.finditer(t):
        fail("telemetry", f"{f}: {m.group(0)}")
    if f.endswith(".rs") and "/tests/" not in f and NET_RUST.search(t) and f not in RUST_NET_OK:
        fail("network", f"{f}: uses a network API outside the allowed files")
    if f.endswith((".js", ".mjs", ".qml", ".html")) and NET_JS.search(t) and not f.startswith(("studio/test/", "studio/tools/", "tests/")):
        fail("network", f"{f}: a page or script reaches an outside URL: {NET_JS.search(t).group(0)}")
    if (f.endswith((".sh", ".qml", ".js")) or f.startswith("bin/")) and NET_SHELL.search(t) and not f.startswith(SHELL_NET_OK):
        # Lines that only mention curl in text (comments, user-facing hints) are fine; a command is not.
        for line in t.splitlines():
            s = line.strip()
            if NET_SHELL.search(s) and not s.startswith(("#", "//", "*")) and "http" in s:
                fail("network", f"{f}: {s[:120]}")

# ---- 5. CR3 credit and no-affiliation line ------------------------------------------------------------------------
CREDIT = "Urban Observatory"
NO_AFFIL = "not affiliated with or endorsed by Newcastle University or the Urban Observatory"
by_name = dict(ALL)
for f in ("README.md", "demo/NOTICE", "studio/lib/notices.js", "THIRD_PARTY_NOTICES.md", "demo/demo.json", "site/index.html"):
    t = by_name.get(f, "")
    if CREDIT not in t:
        fail("credit", f"{f}: the Urban Observatory credit is missing")
for f in ("README.md", "studio/lib/notices.js", "demo/demo.json", "site/index.html"):
    t = by_name.get(f, "")
    if NO_AFFIL not in re.sub(r"\s+", " ", t):
        fail("credit", f"{f}: the no-affiliation line is missing")

# ---- 6. the binary ------------------------------------------------------------------------------------------------
binary_hosts = None
inert = {"vendored web library text": 0, "dependency string": 0}
if "--binary" in sys.argv:
    b = sys.argv[sys.argv.index("--binary") + 1]
    data = open(b, "rb").read()
    found = set(re.findall(rb"https?://[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]{3,}", data))
    # URLs that are text inside the embedded web libraries (comments and docs links in MapLibre and three.js) or
    # constants of Rust dependencies (XML namespaces, schema ids, error-message links) are listed, not requests.
    vendor_dir = os.path.join(ROOT, "studio", "map", "vendor")
    vendor_text = "".join(
        open(os.path.join(vendor_dir, n), encoding="utf-8", errors="replace").read()
        for n in (os.listdir(vendor_dir) if os.path.isdir(vendor_dir) else [])
    )
    urls = sorted({u.decode("ascii", "replace").rstrip(").,;'\"`*]:") for u in found})
    reg = os.path.join(os.environ.get("CARGO_HOME", os.path.expanduser("~/.cargo")), "registry", "src")
    in_deps = set()
    if os.path.isdir(reg):
        pats = "\n".join(u for u in urls if u not in vendor_text)
        r = subprocess.run(["grep", "-rhoF", "-f", "-", reg], input=pats, capture_output=True, text=True)
        in_deps = set(r.stdout.split())
    binary_hosts = set()
    unresolved = []
    for u in urls:
        h = re.match(r"https?://[^/:?#]+", u)
        if re.match(r"https?://[^/]*[{<$]|http://127\.0\.0\.1|http://localhost|https?://x\b", u) or not h:
            continue
        if any(u.startswith(p) or p.startswith(u.rstrip("/")) for p in allowed):
            binary_hosts.add(h.group(0))
            continue
        host = h.group(0).split("://", 1)[1]
        if "." not in host:
            continue  # adjacent constants run together in the binary (e.g. "https://" + "Approval..."): no host
        if u in vendor_text:
            inert["vendored web library text"] += 1
        elif u in in_deps:
            inert["dependency string"] += 1
        else:
            unresolved.append(u)
    # Constants stored back to back in the binary pick up neighbouring bytes; match those by host (or GitHub
    # owner) against the vendored libraries and the dependency sources instead.
    if unresolved and os.path.isdir(reg):
        def key(u):
            m = re.match(r"https?://(github\.com/[A-Za-z0-9_.-]+|[^/:?#]+)", u)
            return "://" + m.group(1)
        keys = sorted({key(u) for u in unresolved})
        r = subprocess.run(["grep", "-rhoF", "-f", "-", reg], input="\n".join(keys), capture_output=True, text=True)
        dep_keys = set(r.stdout.split())
        for u in unresolved:
            k = key(u)
            if k in vendor_text:
                inert["vendored web library text"] += 1
            elif k.startswith("://github.com/ziglang"):
                inert["dependency string"] += 1  # Zig's bundled musl/compiler-rt (the C toolchain of the static build)
            elif k in dep_keys:
                inert["dependency string"] += 1
            else:
                fail("binary-url", u[:160])

print(f"check_repo: {len(ALL)} text files scanned; {mentions} lines mention Twinise, all on the allow-list"
      if not any(p.startswith("[twinise]") for p in problems) else f"check_repo: {len(ALL)} text files scanned")
if binary_hosts is not None:
    print("check_repo: allow-listed hosts named inside the binary: " + ", ".join(sorted(binary_hosts)))
    print(f"check_repo: other URLs inside the binary that are not requests: {inert}")
for p in problems:
    print("  FAIL " + p)
print("check_repo: OK" if not problems else f"check_repo: {len(problems)} problem(s)")
sys.exit(1 if problems else 0)
