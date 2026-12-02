#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# How the daemon copes with the city demo and with hundreds of replayed devices. For each workspace folder given,
# a fresh sandbox daemon (tests/e2e/lib.sh: HOME, XDG and TWINLET_HOME in a temp folder, no D-Bus, no display, no
# network, mDNS off, any free device port) imports it, warms up, and is sampled over SECONDS: CPU of the daemon and
# of its simulator children (/proc/<pid>/stat), memory (VmRSS and PSS from smaps_rollup), threads, devices online,
# database growth. Prints one JSON line per workspace.
#
#   docs/qa/city-perf.sh [--seconds 60] <workspace-dir>...
#
# Make the inputs with `twinlet geo city workspace` (the real city) and demo/tools/city-scale.py (synthetic N).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/../../tests/e2e/lib.sh"
secs=60
if [[ ${1:-} == --seconds ]]; then secs=$2; shift 2; fi
TWINLET_BIN_RESOLVED=$(e2e_find_bin)
export TWINLET_BIN_RESOLVED
tck=$(getconf CLK_TCK)

ticks() { awk '{print $14+$15}' "/proc/$1/stat" 2>/dev/null || echo 0; }
kib() { awk -v k="$2" '$1==k":" {print $2}' "/proc/$1/$3" 2>/dev/null || echo 0; }

run() {
  local ws=$1
  E2E_PIDS=()
  e2e_sandbox city-perf
  trap e2e_cleanup EXIT
  mkdir -p "$TWINLET_HOME/config"
  printf '[safety]\napproval = "off"\n[link]\nport = 0\nmdns = false\n' >"$TWINLET_HOME/config/config.toml"
  e2e_start_daemon
  local dpid=${E2E_PIDS[-1]}
  "$TWINLET_BIN_RESOLVED" workspace import --path "$ws" --mode merge --json >"$SANDBOX/import.json"
  sleep 15
  local db=$TWINLET_HOME/data/twinlet.db
  local db0; db0=$(stat -c %s "$db" 2>/dev/null || echo 0)
  local kids; kids=$(pgrep -P "$dpid" -d ' ' || true)
  local t0=0 p; t0=$(ticks "$dpid")
  local k0=0; for p in $kids; do k0=$((k0 + $(ticks "$p"))); done
  sleep "$secs"
  local t1; t1=$(ticks "$dpid")
  local k1=0 rss=0 pss=0 thr=0 n=0
  for p in $kids; do
    k1=$((k1 + $(ticks "$p"))); n=$((n + 1))
    rss=$((rss + $(kib "$p" VmRSS status))); pss=$((pss + $(kib "$p" Pss smaps_rollup))); thr=$((thr + $(kib "$p" Threads status)))
  done
  local db1; db1=$(stat -c %s "$db" 2>/dev/null || echo 0)
  local online; online=$("$TWINLET_BIN_RESOLVED" device list --json | python3 -c 'import json,sys; d=json.load(sys.stdin)["devices"]; print(sum(x["status"]=="online" for x in d), len(d))')
  python3 - "$ws" "$secs" "$tck" "$t0" "$t1" "$k0" "$k1" "$n" "$rss" "$pss" "$thr" "$db0" "$db1" "$online" \
    "$(kib "$dpid" VmRSS status)" "$(kib "$dpid" Pss smaps_rollup)" "$(kib "$dpid" Threads status)" <<'PY'
import json, sys
a = sys.argv[1:]
ws, secs, tck = a[0], float(a[1]), float(a[2])
t0, t1, k0, k1, n, rss, pss, thr, db0, db1 = map(int, a[3:13])
online, total = map(int, a[13].split())
drss, dpss, dthr = map(int, a[14:17])
print(json.dumps({
    "workspace": ws, "devices": total, "online": online, "seconds": secs,
    "daemon_cpu_pct_of_one_core": round((t1 - t0) / tck / secs * 100, 2),
    "daemon_rss_mib": round(drss / 1024, 1), "daemon_pss_mib": round(dpss / 1024, 1), "daemon_threads": dthr,
    "sim_children": n, "sims_cpu_pct_of_one_core": round((k1 - k0) / tck / secs * 100, 2),
    "sims_rss_mib_total": round(rss / 1024, 1), "sims_pss_mib_total": round(pss / 1024, 1), "sims_threads_total": thr,
    "db_growth_kib_per_min": round((db1 - db0) / 1024 / secs * 60, 1),
}))
PY
  e2e_cleanup
  trap - EXIT
}

for ws in "$@"; do run "$(cd "$ws" && pwd)"; done
