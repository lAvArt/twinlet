// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeRing, fitCamera, metersPerPixel, modelBounds, outerFootprint, pointInRing, pointsBounds, project, ringCentre, stemPixels, unionBounds, unproject } from '../geometry.js';
import { parseMtl, parseObj } from '../obj.js';
import { readFileSync } from 'node:fs';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('mercator round trip', () => {
  const [x, y] = project(-1.6178, 54.9783);
  const [lon, lat] = unproject(x, y);
  near(lon, -1.6178);
  near(lat, 54.9783);
});

test('fitCamera centres the box and picks the zoom that fits it', () => {
  const b = [-1.6255, 54.965, -1.6025, 54.9835];
  const c = fitCamera(b, { width: 1280, height: 800, padding: 40 });
  near(c.lon, (b[0] + b[2]) / 2, 1e-9);
  assert.ok(c.lat > b[1] && c.lat < b[3]);
  // The box spans ~2 km north-south in 720 px of 512-px tiles: about zoom 13.9 at this latitude.
  assert.ok(c.zoom > 13.6 && c.zoom < 14.3, String(c.zoom));
  // A single point is capped at maxZoom.
  assert.equal(fitCamera([1, 1, 1, 1], { width: 800, height: 600, maxZoom: 18 }).zoom, 18);
});

test('metres per pixel and stems', () => {
  near(metersPerPixel(0, 0), 78271.517, 1e-2);
  near(metersPerPixel(60, 1), 78271.517 / 4, 1e-2);
  assert.equal(stemPixels(5, 54.97, 17, 0), 0, 'from straight above a stem has no length');
  const s = stemPixels(5, 54.97, 17, 60);
  assert.ok(s > 12 && s < 13.5, String(s)); // 0.343 m/px at z17 here: 14.6 px x sin 60°
  assert.equal(stemPixels(0, 54.97, 17, 60), 0);
});

test('closeRing makes a valid $defs/Polygon or refuses', () => {
  const p = closeRing([[0, 0], [1, 0], [1, 0], [1, 1]]);
  assert.deepEqual(p, { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] });
  assert.equal(closeRing([[0, 0], [1, 1]]), null, 'two corners');
  assert.equal(closeRing([[0, 0], [1, 1], [2, 2]]), null, 'collinear');
  const many = Array.from({ length: 250 }, (_, i) => [Math.cos(i / 40), Math.sin(i / 40)]);
  assert.equal(closeRing(many), null, 'over 199 corners');
  // A double-click repeats the last corner; it is dropped.
  assert.equal(closeRing([[0, 0], [1, 0], [1, 1], [1, 1]]).coordinates[0].length, 4);
});

test('outerFootprint drops holes, picks the largest part and stays under 200 points', () => {
  const outer = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
  const hole = [[2, 2], [3, 2], [3, 3], [2, 2]];
  assert.deepEqual(outerFootprint({ type: 'Polygon', coordinates: [outer, hole] }), { type: 'Polygon', coordinates: [outer] });
  const small = [[20, 20], [21, 20], [21, 21], [20, 20]];
  assert.deepEqual(outerFootprint({ type: 'MultiPolygon', coordinates: [[small], [outer]] }).coordinates[0], outer);
  const circle = Array.from({ length: 500 }, (_, i) => [Math.cos((i / 500) * 2 * Math.PI), Math.sin((i / 500) * 2 * Math.PI)]);
  circle.push(circle[0]);
  const f = outerFootprint({ type: 'Polygon', coordinates: [circle] });
  assert.ok(f.coordinates[0].length <= 200 && f.coordinates[0].length >= 4);
  assert.deepEqual(f.coordinates[0][0], f.coordinates[0].at(-1));
});

test('bounds, centres, containment', () => {
  assert.deepEqual(pointsBounds([[1, 2], [3, -1]]), [1, -1, 3, 2]);
  assert.deepEqual(unionBounds([[0, 0, 1, 1], null, [2, -1, 3, 0.5]]), [0, -1, 3, 1]);
  assert.deepEqual(ringCentre([[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]), [1, 1]);
  assert.ok(pointInRing([1, 1], [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]));
  assert.ok(!pointInRing([3, 1], [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]));
  const b = modelBounds({ position: { lat: 0, lon: 0 }, scale: 2 }, { size_m: [10, 4, 3] });
  near(b[2] - b[0], 20 / 111320, 1e-9);
});

test('the normalised OBJ written by twinlet-geo parses (demo sample model)', () => {
  const obj = readFileSync(new URL('../../../demo/models/sample-shed/model.obj', import.meta.url), 'utf8');
  const mtl = readFileSync(new URL('../../../demo/models/sample-shed/model.mtl', import.meta.url), 'utf8');
  const m = parseObj(obj);
  assert.equal(m.positions.length, 16 * 9);
  assert.deepEqual(m.groups.map((g) => g.material).sort(), ['floor', 'roof', 'walls']);
  assert.equal(m.groups.reduce((s, g) => s + g.count, 0), 16 * 3);
  near(m.bounds[0][2], 0);
  near(m.bounds[1][2], 2.4, 1e-4);
  assert.deepEqual(parseMtl(mtl).roof, [0.2, 0.22, 0.25]);
  assert.equal(parseObj('v 0 0 0\nv 1 0 0\nv 0 1 0\nv 1 1 0\nf 1 2 4 3\n').positions.length, 18, 'quads are fanned');
  assert.throws(() => parseObj('v 0 0 0\nf 1 2 3\n'), /does not exist/);
});
