#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Fetch the OpenStreetMap data of the demo area ONCE from the public Overpass API, politely: one request,
# an identifying User-Agent, exponential back-off when the server is busy. Run by hand by a maintainer,
# never at build, test or run time. Output: <out.json> (raw answer, not committed; ~3.7 MB).
#   demo/tools/fetch-osm.sh /path/to/newcastle-overpass.json
set -euo pipefail
out=${1:?usage: fetch-osm.sh <out.json>}
# The demo box (west,south,east,north): central Newcastle upon Tyne and the Gateshead bank of the Tyne, ~3 km².
bbox="-1.6255,54.9650,-1.6025,54.9835"
IFS=, read -r w s e n <<<"$bbox"
q="[out:json][timeout:25][bbox:$s,$w,$n,$e];(way[building];relation[building][type=multipolygon];way['building:part'];way[highway];way[railway~'^(rail|tram|light_rail|subway)\$'];way[natural=water];relation[natural=water];way[waterway];way[leisure~'^(park|garden)\$'];way[landuse~'^(grass|forest|meadow|recreation_ground|reservoir|basin)\$'];way[natural~'^(wood|scrub)\$'];);out body geom;"
wait=20
for attempt in 1 2 3 4 5; do
  code=$(curl -sS -m 120 -A "twinlet/0.1.0 (open-source Omarchy plugin; https://github.com/lAvArt/twinlet)" \
    --data-urlencode "data=$q" https://overpass-api.de/api/interpreter -o "$out" -w '%{http_code}')
  echo "attempt $attempt: HTTP $code"
  [ "$code" = 200 ] && exit 0
  sleep "$wait"; wait=$((wait * 2))
done
exit 1
