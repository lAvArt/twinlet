#!/usr/bin/env bash
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
#
# Privacy: zero outbound attempts over the whole agent journey (tests/e2e/first-device.sh: daemon, simulators, demo
# import, contexts, rules, headless map snapshot, MCP).
#
# The journey runs in its own network namespace (an unprivileged user namespace, `unshare -rn`) whose only ways out
# are the loopback interface and a dummy interface carrying the default route. Every packet that tries to leave the
# machine (a TCP connect, a DNS query, an ARP for the gateway) is counted on the dummy interface and dropped. Pass =
# the dummy interface sent nothing during the run. (strace is not installed on the development machine; this
# measures the same thing at the network layer, for every process in the namespace, Chromium included.)
#
#   tests/e2e/privacy.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
command -v unshare >/dev/null && command -v ip >/dev/null || { echo "privacy: needs unshare and ip" >&2; exit 2; }
# Network features are left ON inside (TWINLET_NO_NETWORK unset) so a stray request would really be attempted.
exec unshare -rn bash -s "$here" <<'EOS'
set -euo pipefail
here=$1
ip link set lo up
ip link add tw-out type dummy
ip addr add 10.99.0.1/24 dev tw-out
echo 1 > /proc/sys/net/ipv6/conf/tw-out/disable_ipv6 2>/dev/null || true
ip link set tw-out up
ip route add default via 10.99.0.2 dev tw-out
sleep 2
tx() { awk '$1=="tw-out:" {print $11}' /proc/net/dev; }
before=$(tx)
echo "privacy: outbound packets before the run: $before"
status=0
E2E_CHROMIUM_NO_SANDBOX=1 TWINLET_NO_NETWORK=0 "$here/first-device.sh" </dev/null | grep -E "^(PASS|FAIL|first-device)" || status=$?
after=$(tx)
echo "privacy: outbound packets after the run: $after"
if [ "$after" -eq "$before" ]; then
  echo "PASS  zero outbound attempts during the whole journey (network features were on)"
else
  echo "FAIL  $((after - before)) packet(s) tried to leave the machine"
  exit 1
fi
# Positive control: one deliberate outside connection attempt must be counted, or the measurement proves nothing.
timeout 3 bash -c 'exec 3<>/dev/tcp/192.0.2.10/443' 2>/dev/null || true
control=$(tx)
if [ "$control" -gt "$after" ]; then
  echo "PASS  positive control: a deliberate outside connect was counted ($((control - after)) packet(s))"
else
  echo "FAIL  positive control: the counter did not move, the measurement is not trustworthy"
  exit 1
fi
exit $status
EOS
