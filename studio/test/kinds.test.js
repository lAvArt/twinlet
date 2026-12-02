// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { KINDS, deviceKind, groupDevices, heatMetrics, heatValues, inRing, kindCounts, throttle } from '../lib/kinds.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));

const dev = (id, keys, extra = {}) => ({ id, name: id, metrics: keys.map((k) => ({ key: k, unit: k === 'no2' ? 'ug/m3' : '' })), position: { lat: 54.97, lon: -1.61 }, ...extra });

test('device types come from kind tags first, then from metric keys', () => {
  assert.equal(deviceKind(dev('a', ['no2', 'temp'])), 'air');
  assert.equal(deviceKind(dev('b', ['temp', 'hum'])), 'weather');
  assert.equal(deviceKind(dev('c', ['level'])), 'water');
  assert.equal(deviceKind(dev('d', ['sound'])), 'noise');
  assert.equal(deviceKind(dev('e', ['led'])), 'other');
  assert.equal(deviceKind(dev('f', ['temp'], { tags: ['demo', 'replay', 'air'] })), 'air');
  assert.deepEqual(kindCounts([dev('a', ['no2']), dev('b', ['temp']), dev('c', ['no2'])]), [{ kind: 'air', count: 2 }, { kind: 'weather', count: 1 }]);
  for (const k of KINDS) assert.ok(en[`kind.${k}`], `kind.${k} has words`);
});

test('heat values use a robust domain so one broken sensor does not wash the rest out', () => {
  const devices = Array.from({ length: 20 }, (_, i) => dev(`d${i}`, ['no2']));
  const latest = new Map(devices.map((d, i) => [d.id, new Map([['no2', { value: i === 19 ? 900 : 20 + i }]])]));
  const hv = heatValues(devices, latest, 'no2');
  assert.equal(hv.count, 20);
  assert.equal(hv.unit, 'ug/m3');
  assert.ok(hv.domain[1] < 100, `domain ${hv.domain}`);
  assert.equal(hv.values.d19, 1, 'the outlier is clamped to the top');
  assert.equal(hv.values.d0, 0);
  assert.ok(hv.values.d10 > 0.3 && hv.values.d10 < 0.7);
  const flat = heatValues(devices.slice(0, 3), new Map(devices.slice(0, 3).map((d) => [d.id, new Map([['no2', { value: 5 }]])])), 'no2');
  assert.deepEqual(flat.domain, [4.5, 5.5]);
  const m = heatMetrics([...devices, dev('t', ['temp'])], latest);
  assert.deepEqual(m.map((x) => x.key), ['no2'], 'temp has only one device');
  for (const k of ['title', 'by', 'devices', 'domain', 'hint', 'none', 'off']) assert.ok(en[`heat.${k}`], `heat.${k} has words`);
});

test('devices group under the context that lists or contains them', () => {
  const sq = (id, name, lon, lat, extra = {}) => ({ id, name, auto_include: true, members: [], footprint: { type: 'Polygon', coordinates: [[[lon, lat], [lon + 0.01, lat], [lon + 0.01, lat + 0.01], [lon, lat + 0.01], [lon, lat]]] }, ...extra });
  const at = (id, lon, lat) => ({ id, position: { lon, lat } });
  assert.ok(inRing([0.5, 0.5], [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]));
  assert.ok(!inRing([1.5, 0.5], [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]));
  const g = groupDevices([at('a', -1.605, 54.975), at('b', -1.5, 54.9), at('c', -1.7, 55.1)],
    [sq('cc', 'Centre', -1.61, 54.97), sq('j', 'Jesmond', -1.8, 55.0, { auto_include: false, members: [{ device_id: 'c' }] })], new Set(['a']));
  assert.deepEqual(g.map((x) => [x.id, x.devices.map((d) => d.id), x.alerts]), [['cc', ['a'], 1], ['j', ['c'], 0], ['', ['b'], 0]]);
});

test('throttle runs at once, then at most once per period with the last arguments', async () => {
  const calls = [];
  const f = throttle((x) => calls.push(x), 40);
  f(1); f(2); f(3);
  assert.deepEqual(calls, [1]);
  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(calls, [1, 3]);
});
