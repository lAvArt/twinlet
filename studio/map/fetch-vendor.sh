#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Fetch the map view's two web libraries (MapLibre GL JS, three.js) as pinned in studio/vendor.lock.json:
# download each npm tarball, check its sha512 integrity, extract only the listed files, check each file's
# SHA-256, and only then move them into studio/map/vendor/. Any mismatch deletes the download and exits 1.
#   studio/map/fetch-vendor.sh                 # from the npm registry (network)
#   studio/map/fetch-vendor.sh --from <dir>    # from tarballs already downloaded (named <package>-<version>.tgz)
# Idempotent: files already present with the right hash are kept. Never writes outside studio/map/vendor/.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
lock="$here/../vendor.lock.json"
dest="$here/vendor"
from=""
[ "${1:-}" = "--from" ] && from="${2:?--from needs a directory}"
tmp="$(mktemp -d -t twinlet-vendor.XXXXXX)"
trap 'rm -rf "$tmp"' EXIT

python3 -I - "$lock" "$dest" "$tmp" "$from" <<'PY'
import base64, hashlib, json, os, shutil, sys, tarfile, urllib.request
lock, dest, tmp, src = sys.argv[1:5]
spec = json.load(open(lock))
def sha256(p):
    return hashlib.sha256(open(p, "rb").read()).hexdigest()
os.makedirs(dest, exist_ok=True)
for name, pkg in spec["packages"].items():
    files = pkg["files"]
    if all(os.path.exists(os.path.join(dest, f["to"])) and sha256(os.path.join(dest, f["to"])) == f["sha256"] for f in files.values()):
        print(f"{name} {pkg['version']}: already present and verified")
        continue
    tgz = os.path.join(tmp, f"{name}-{pkg['version']}.tgz")
    if src:
        shutil.copy(os.path.join(src, f"{name}-{pkg['version']}.tgz"), tgz)
    else:
        req = urllib.request.Request(pkg["tarball"], headers={"User-Agent": "twinlet-fetch-vendor (https://github.com/lAvArt/twinlet)"})
        with urllib.request.urlopen(req, timeout=120) as r, open(tgz, "wb") as f:
            shutil.copyfileobj(r, f)
    algo, want = pkg["integrity"].split("-", 1)
    got = base64.b64encode(hashlib.new(algo, open(tgz, "rb").read()).digest()).decode()
    if got != want:
        sys.exit(f"{name}: tarball integrity mismatch ({algo}); refusing to use it")
    staged = os.path.join(tmp, name)
    os.makedirs(staged)
    with tarfile.open(tgz, "r:gz") as t:
        for member, f in files.items():
            m = t.getmember(member)
            if not m.isfile():
                sys.exit(f"{name}: {member} is not a regular file")
            data = t.extractfile(m).read()
            if hashlib.sha256(data).hexdigest() != f["sha256"] or len(data) != f["bytes"]:
                sys.exit(f"{name}: {member} does not match its pinned SHA-256")
            open(os.path.join(staged, f["to"]), "wb").write(data)
    for f in files.values():
        shutil.move(os.path.join(staged, f["to"]), os.path.join(dest, f["to"]))
    print(f"{name} {pkg['version']}: fetched and verified ({len(files)} files)")
PY
