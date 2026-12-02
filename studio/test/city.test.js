// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CITY, KINDS, bboxKm2, cityErrorKey, coverage, deviceKind, groupDevices, heatMetrics, heatValues, inRing, isCityDevice, kindCounts, throttle, tourStops } from '../lib/city.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const rust = readFileSync(new URL('../../crates/twinlet-geo/src/city.rs', import.meta.url), 'utf8');

test('the building tiles equal twinlet_geo::city::CORE_TILES and stay under 4 km²', () => {
  const block = rust.slice(rust.indexOf('pub const CORE_TILES'), rust.indexOf('];', rust.indexOf('pub const CORE_TILES')));
  const tiles = [...block.matchAll(/\(\s*"([^"]+)",\s*"([^"]+)",\s*\[([^\]]+)\]/g)].map((m) => ({ id: m[1], name: m[2], bbox: m[3].split(',').map((x) => Number(x.trim())) }));
  assert.equal(tiles.length, 3);
  assert.deepEqual(CITY.tiles.map((x) => ({ id: x.id, name: x.name, bbox: [...x.bbox] })), tiles);
  for (const x of CITY.tiles) assert.ok(bboxKm2(x.bbox) <= 4, `${x.id}: ${bboxKm2(x.bbox)} km²`);
  assert.match(rust, new RegExp(`pub const ALIAS: &str = "${CITY.alias}"`));
  assert.match(rust, new RegExp(`pub const DAY: &str = "${CITY.day}"`));
});

const dev = (id, keys, extra = {}) => ({ id, name: id, metrics: keys.map((k) => ({ key: k, unit: k === 'no2' ? 'ug/m3' : '' })), position: { lat: 54.97, lon: -1.61 }, ...extra });

test('device types come from city tags first, then from metric keys', () => {
  assert.equal(deviceKind(dev('a', ['no2', 'temp'])), 'air');
  assert.equal(deviceKind(dev('b', ['temp', 'hum'])), 'weather');
  assert.equal(deviceKind(dev('c', ['level'])), 'water');
  assert.equal(deviceKind(dev('d', ['sound'])), 'noise');
  assert.equal(deviceKind(dev('e', ['led'])), 'other');
  assert.equal(deviceKind(dev('f', ['temp'], { tags: ['demo', 'city', 'urban-observatory', 'air'] })), 'air');
  assert.deepEqual(kindCounts([dev('a', ['no2']), dev('b', ['temp']), dev('c', ['no2'])]), [{ kind: 'air', count: 2 }, { kind: 'weather', count: 1 }]);
  assert.ok(isCityDevice({ tags: ['demo', 'replay', 'urban-observatory', 'city', 'air'] }));
  assert.ok(!isCityDevice({ tags: ['demo', 'replay', 'urban-observatory'] }), 'the bundled demo is not the city demo');
  for (const k of KINDS) assert.ok(en[`city.kind.${k}`], `city.kind.${k} has words`);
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
});

test('tour order walks west to east in the south, then back in the north; alerts are marked', () => {
  const box = (id, lon, lat) => ({ id, name: id, footprint: { type: 'Polygon', coordinates: [[[lon, lat], [lon + 0.01, lat], [lon + 0.01, lat + 0.01], [lon, lat + 0.01], [lon, lat]]] } });
  const stops = tourStops([box('ne', -1.55, 55.0), box('sw', -1.7, 54.95), box('se', -1.55, 54.95), box('nw', -1.7, 55.0)], new Set(['se']));
  assert.deepEqual(stops.map((x) => x.id), ['sw', 'se', 'ne', 'nw']);
  assert.equal(stops.find((x) => x.id === 'se').alert, true);
  assert.ok(Math.abs(stops[0].lon - -1.695) < 1e-9);
});

test('coverage note: sensor spread, building tiles present and missing', () => {
  const city = (id, lat, lon) => ({ id, tags: ['city', 'urban-observatory', 'air'], position: { lat, lon } });
  const cv = coverage([{ id: 'city-core-centre', bbox: [...CITY.tiles[0].bbox] }], [city('a', 54.91, -1.69), city('b', 55.02, -1.47), { id: 'x', tags: [], position: { lat: 50, lon: 0 } }]);
  assert.equal(cv.sensors, 2);
  assert.ok(cv.sensorKm2 > 150 && cv.sensorKm2 < 200, `${cv.sensorKm2}`);
  assert.equal(cv.tiles, 1);
  assert.ok(cv.buildingKm2 > 3 && cv.buildingKm2 < 4);
  assert.deepEqual(cv.missing, ['city-core-quayside', 'city-core-jesmond']);
  assert.ok(en['city.note'].includes('replayed, not live'));
});

test('every failure has plain words', () => {
  for (const code of ['NETWORK_DISABLED', 'UPSTREAM_BUSY', 'UPSTREAM_FAILED', 'DAEMON_UNAVAILABLE', 'APPROVAL_DENIED', 'INTERNAL', undefined]) {
    assert.ok(en[cityErrorKey(code)], `${code} → ${cityErrorKey(code)}`);
  }
  assert.equal(cityErrorKey('DAEMON_UNAVAILABLE', { cancelled: true }), 'city.err.cancelled');
  assert.match(en['city.err.cancelled'], /continues where it stopped/);
});

test('devices group under the context that lists or contains them', () => {
  const sq = (id, name, lon, lat, extra = {}) => ({ id, name, auto_include: true, members: [], footprint: { type: 'Polygon', coordinates: [[[lon, lat], [lon + 0.01, lat], [lon + 0.01, lat + 0.01], [lon, lat + 0.01], [lon, lat]]] }, ...extra });
  const at = (id, lon, lat) => ({ id, position: { lon, lat } });
  assert.ok(inRing([0.5, 0.5], [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]));
  assert.ok(!inRing([1.5, 0.5], [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]));
  const g = groupDevices([at('a', -1.605, 54.975), at('b', -1.5, 54.9), at('c', -1.7, 55.1)],
    [sq('cc', 'City centre', -1.61, 54.97), sq('j', 'Jesmond', -1.8, 55.0, { auto_include: false, members: [{ device_id: 'c' }] })], new Set(['a']));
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
