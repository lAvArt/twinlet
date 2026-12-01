#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Build the three equivalent test fixtures of the geo crate from one Overpass API answer.

    python3 -I make_fixtures.py <overpass-answer.json> <out-dir>

Writes newcastle-sample.overpass.json (a subset of the answer, unchanged), newcastle-sample.osm (OSM XML)
and newcastle-sample.osm.pbf (a minimal but valid PBF: OSMHeader + plain Node/Way/Relation groups,
zlib-compressed). Node ids are synthesised per distinct coordinate, so the three files describe exactly
the same geometry and must produce identical layers. Standard library only (no osmium needed).

The source answer was fetched once from overpass-api.de for the demo area (see demo/README.md); data
(c) OpenStreetMap contributors, ODbL 1.0.
"""
import json
import struct
import sys
import zlib
from xml.sax.saxutils import quoteattr

BOX = (-1.6140, 54.9775, -1.6100, 54.9800)  # St Thomas' Green, Newcastle: park, ponds, roads, buildings
EXTRA = {("relation", 1021512), ("relation", 13286148), ("way", 483388478)}  # multipolygon w/ hole, water relation, part


def bounds(e):
    pts = e.get("geometry") or [g for m in e.get("members", []) for g in m.get("geometry", [])]
    la = [p["lat"] for p in pts]
    lo = [p["lon"] for p in pts]
    return min(lo), min(la), max(lo), max(la)


def hits(b, box):
    return b[0] <= box[2] and b[2] >= box[0] and b[1] <= box[3] and b[3] >= box[1]


def main(src, out):
    d = json.load(open(src))
    els = d["elements"]
    chosen = [e for e in els if hits(bounds(e), BOX) or (e["type"], e["id"]) in EXTRA]
    # Parent outline of the chosen part, so has_parts is exercised.
    parts = [bounds(e) for e in chosen if "building:part" in e.get("tags", {})]
    for e in els:
        if e["type"] == "way" and "building" in e.get("tags", {}) and e not in chosen:
            b = bounds(e)
            if any(b[0] <= p[0] and b[1] <= p[1] and b[2] >= p[2] and b[3] >= p[3] for p in parts):
                chosen.append(e)
    sample = {"version": 0.6, "generator": d.get("generator"), "osm3s": d.get("osm3s"), "elements": chosen}
    with open(f"{out}/newcastle-sample.overpass.json", "w") as f:
        json.dump(sample, f, separators=(",", ":"))
        f.write("\n")

    # Node ids per coordinate.
    node_ids = {}

    def nid(p):
        k = (round(p["lat"], 7), round(p["lon"], 7))
        if k not in node_ids:
            node_ids[k] = len(node_ids) + 1
        return node_ids[k]

    ways = []  # (id, tags, refs)
    rels = []  # (id, tags, [(type, ref, role)])
    member_ways = {}
    for e in chosen:
        if e["type"] == "way":
            ways.append((e["id"], e.get("tags", {}), [nid(p) for p in e["geometry"]]))
        elif e["type"] == "relation":
            ms = []
            for m in e["members"]:
                if m["type"] == "way" and "geometry" in m:
                    if m["ref"] not in member_ways and not any(w[0] == m["ref"] for w in ways):
                        member_ways[m["ref"]] = [nid(p) for p in m["geometry"]]
                    ms.append(("way", m["ref"], m.get("role", "")))
            rels.append((e["id"], e.get("tags", {}), ms))
    for wid, refs in member_ways.items():
        ways.append((wid, {}, refs))
    nodes = sorted((i, k) for k, i in node_ids.items())

    # ---- OSM XML
    with open(f"{out}/newcastle-sample.osm", "w") as f:
        f.write('<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="twinlet make_fixtures.py">\n')
        for i, (lat, lon) in nodes:
            f.write(f'  <node id="{i}" lat="{lat:.7f}" lon="{lon:.7f}"/>\n')
        for wid, tags, refs in ways:
            f.write(f'  <way id="{wid}">\n')
            for r in refs:
                f.write(f'    <nd ref="{r}"/>\n')
            for k, v in tags.items():
                f.write(f"    <tag k={quoteattr(k)} v={quoteattr(v)}/>\n")
            f.write("  </way>\n")
        for rid, tags, ms in rels:
            f.write(f'  <relation id="{rid}">\n')
            for t, r, role in ms:
                f.write(f'    <member type="{t}" ref="{r}" role={quoteattr(role)}/>\n')
            for k, v in tags.items():
                f.write(f"    <tag k={quoteattr(k)} v={quoteattr(v)}/>\n")
            f.write("  </relation>\n")
        f.write("</osm>\n")

    # ---- PBF
    with open(f"{out}/newcastle-sample.osm.pbf", "wb") as f:
        hb = b"".join([fbytes(4, b"OsmSchema-V0.6"), fbytes(16, b"twinlet make_fixtures.py")])
        write_blob(f, "OSMHeader", hb)
        strings = [b""]
        index = {b"": 0}

        def s(x):
            x = x.encode()
            if x not in index:
                index[x] = len(strings)
                strings.append(x)
            return index[x]

        node_msgs = b"".join(
            fbytes(1, b"".join([fvarint(1, zz(i)), fvarint(8, zz(round(lat * 1e7))), fvarint(9, zz(round(lon * 1e7)))]))
            for i, (lat, lon) in nodes
        )
        way_msgs = b""
        for wid, tags, refs in ways:
            ks = [s(k) for k in tags]
            vs = [s(v) for v in tags.values()]
            deltas, prev = [], 0
            for r in refs:
                deltas.append(zz(r - prev))
                prev = r
            way_msgs += fbytes(3, b"".join([fvarint(1, wid), fpacked(2, ks), fpacked(3, vs), fpacked(8, deltas)]))
        rel_msgs = b""
        for rid, tags, ms in rels:
            ks = [s(k) for k in tags]
            vs = [s(v) for v in tags.values()]
            roles = [s(role) for _, _, role in ms]
            deltas, prev = [], 0
            for _, r, _ in ms:
                deltas.append(zz(r - prev))
                prev = r
            types = [1 for _ in ms]
            rel_msgs += fbytes(
                4, b"".join([fvarint(1, rid), fpacked(2, ks), fpacked(3, vs), fpacked(8, roles), fpacked(9, deltas), fpacked(10, types)])
            )
        st = b"".join(fbytes(1, x) for x in strings)
        block = b"".join([fbytes(1, st), fbytes(2, node_msgs), fbytes(2, way_msgs), fbytes(2, rel_msgs), fvarint(17, 100)])
        write_blob(f, "OSMData", block)


def varint(n):
    out = b""
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out += bytes([b | 0x80])
        else:
            return out + bytes([b])


def zz(n):
    return (n << 1) ^ (n >> 63)


def fvarint(field, n):
    return varint(field << 3) + varint(n)


def fbytes(field, b):
    return varint(field << 3 | 2) + varint(len(b)) + b


def fpacked(field, nums):
    return fbytes(field, b"".join(varint(n) for n in nums)) if nums else b""


def write_blob(f, kind, payload):
    blob = fvarint(2, len(payload)) + fbytes(3, zlib.compress(payload))
    header = fbytes(1, kind.encode()) + fvarint(3, len(blob))
    f.write(struct.pack(">I", len(header)) + header + blob)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
