// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import test from 'node:test';
import assert from 'node:assert/strict';
import { clusterScreen, detailSet, fanOffsets, samePosition } from '../cluster.js';

test('points within the radius share a cluster; far points stay alone', () => {
  const c = clusterScreen([
    { id: 'a', x: 100, y: 100 }, { id: 'b', x: 120, y: 105 }, { id: 'c', x: 400, y: 400 }, { id: 'd', x: 101, y: 99 },
  ], 40);
  const sizes = c.map((x) => x.ids.length).sort();
  assert.deepEqual(sizes, [1, 3]);
  const big = c.find((x) => x.ids.length === 3);
  assert.deepEqual(big.ids.sort(), ['a', 'b', 'd']);
  assert.ok(Math.abs(big.x - 107) < 1 && Math.abs(big.y - 101.3) < 1);
});

test('an alert seeds its own cluster and is counted', () => {
  const c = clusterScreen([{ id: 'a', x: 0, y: 0 }, { id: 'b', x: 35, y: 0, alert: true }, { id: 'c', x: 70, y: 0 }], 40);
  const seed = c.find((x) => x.ids[0] === 'b');
  assert.ok(seed, 'the alert is a seed');
  assert.equal(seed.alerts, 1);
  assert.equal(c.reduce((n, x) => n + x.ids.length, 0), 3, 'every point is in exactly one cluster');
});

test('hundreds of points cluster quickly and completely', () => {
  const pts = Array.from({ length: 600 }, (_, i) => ({ id: `d${i}`, x: (i * 37) % 1400, y: (i * 53) % 900, alert: i % 50 === 0 }));
  const t0 = performance.now();
  const c = clusterScreen(pts, 42);
  const ms = performance.now() - t0;
  assert.equal(c.reduce((n, x) => n + x.ids.length, 0), 600);
  assert.ok(ms < 50, `took ${ms} ms`);
});

test('fan-out spreads co-located markers on a ring, first at the top', () => {
  assert.deepEqual(fanOffsets(1), [[0, 0]]);
  const nine = fanOffsets(9);
  assert.equal(nine.length, 9);
  assert.equal(nine[0][0], 0);
  assert.ok(nine[0][1] < 0, 'first one above');
  const keys = new Set(nine.map((o) => o.join(',')));
  assert.equal(keys.size, 9, 'all distinct');
  const r = Math.hypot(...nine[3]);
  assert.ok(r >= 18 && r < 60, `radius ${r}`);
});

test('same-position groups and the detail set', () => {
  const at = (id, lat, lon) => ({ id, position: { lat, lon } });
  const g = samePosition([at('a', 54.979118, -1.617676), at('b', 54.979118, -1.617676), at('c', 54.97, -1.6)]);
  assert.deepEqual(g, [['a', 'b']]);
  const d = detailSet([{ id: 'mid', x: 500, y: 300 }, { id: 'edge', x: 990, y: 590 }, { id: 'out', x: 3000, y: 300 }], 1000, 600, 1);
  assert.deepEqual(d, ['mid']);
  assert.deepEqual(detailSet([{ id: 'mid', x: 500, y: 300 }, { id: 'edge', x: 990, y: 590 }, { id: 'out', x: 3000, y: 300 }], 1000, 600, 9).sort(), ['edge', 'mid']);
});
