// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The framing maths behind `fit` (Fly to selection, Fit all, Show on the map, and device/context map snapshots):
// fitView must keep every point of a region inside the padded viewport, in plan view and tilted, for extents from
// one device to tens of kilometres, and clamp the zoom sensibly. Regression for docs/qa/city-prompt-run.md item 3
// (a 1 km context framed at street level with neither of its devices in view).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextPoints, fitView, metersPerPixel, project, screenPoint } from '../geometry.js';

const VIEW = { width: 1024, height: 640 };
const PAD = { top: 72, right: 64, bottom: 56, left: 64 };
const OPTS = { ...VIEW, padding: PAD, minZoom: 2, maxZoom: 18.5 };
const HOME = { lat: 54.9745, lon: -1.614 };

/** A 16-sided circle like context.create {around} makes, as [lon, lat, h] points. */
function circle({ lat, lon }, radiusM, h = 0) {
  const pts = [];
  for (let i = 0; i <= 16; i++) {
    const a = (i / 16) * 2 * Math.PI;
    pts.push([lon + (radiusM * Math.sin(a)) / (111320 * Math.cos((lat * Math.PI) / 180)), lat + (radiusM * Math.cos(a)) / 111320, h]);
  }
  return pts;
}

function assertInside(cam, points, label, view = VIEW, pad = PAD) {
  for (const p of points) {
    for (const q of p[2] > 0 ? [[p[0], p[1], 0], p] : [p]) {
      const s = screenPoint(cam, view, q);
      assert.ok(s, `${label}: ${q} is behind the eye`);
      assert.ok(s[0] >= pad.left - 1 && s[0] <= view.width - pad.right + 1 && s[1] >= pad.top - 1 && s[1] <= view.height - pad.bottom + 1,
        `${label}: ${q} drawn at ${s.map((v) => v.toFixed(1))}, outside the padded ${view.width}x${view.height} view (zoom ${cam.zoom.toFixed(2)})`);
    }
  }
}

test('screenPoint: the centre is drawn mid-view, and from above one world pixel is one screen pixel', () => {
  const cam = { ...HOME, zoom: 15, pitch: 0, bearing: 0 };
  const c = screenPoint(cam, VIEW, [HOME.lon, HOME.lat]);
  assert.ok(Math.abs(c[0] - 512) < 1e-6 && Math.abs(c[1] - 320) < 1e-6);
  const [x0, y0] = project(HOME.lon, HOME.lat);
  const [x1, y1] = project(HOME.lon + 0.001, HOME.lat + 0.001);
  const s = screenPoint(cam, VIEW, [HOME.lon + 0.001, HOME.lat + 0.001]);
  assert.ok(Math.abs(s[0] - 512 - (x1 - x0) * 2 ** 15) < 1e-6);
  assert.ok(Math.abs(s[1] - 320 - (y1 - y0) * 2 ** 15) < 1e-6);
  // Tilted: a point north of the centre is drawn higher but closer to the middle than from above (it is farther).
  const t = screenPoint({ ...cam, pitch: 50 }, VIEW, [HOME.lon, HOME.lat + 0.001]);
  assert.ok(t[1] < 320 && t[1] > s[1]);
  // A raised point stands up the screen in a tilted view only.
  assert.ok(screenPoint({ ...cam, pitch: 50 }, VIEW, [HOME.lon, HOME.lat, 30])[1] < 320);
  assert.equal(screenPoint(cam, VIEW, [HOME.lon, HOME.lat, 30])[1], 320);
  // Turned 90°: east is up.
  const e = screenPoint({ ...cam, bearing: 90 }, VIEW, [HOME.lon + 0.001, HOME.lat]);
  assert.ok(Math.abs(e[0] - 512) < 1e-6 && e[1] < 320);
});

test('fitView keeps every extent inside the padded view, from above and tilted, at any heading', () => {
  const far = [-1.60341, 54.96565, 2]; // a member outside its context's circle (Gateshead Highway)
  const cases = [
    ['one device', [[-1.614848, 54.97149, 2]], 300],
    ['25 m circle', circle({ lat: 54.97149, lon: -1.614848 }, 25), 60],
    ['building, 30 m tall', [[-1.6152, 54.9713, 30], [-1.6145, 54.9713, 30], [-1.6145, 54.9717, 30], [-1.6152, 54.9717, 30]], 60],
    ['1 km circle with a member outside it', [...circle(HOME, 1000), far], 60],
    ['5 km circle', circle(HOME, 5000), 60],
    ['long thin street', [[-1.64, 54.9745], [-1.58, 54.9746]], 60],
  ];
  for (const [label, pts, minSpanM] of cases) {
    for (const pitch of [0, 50, 70]) {
      for (const bearing of [0, 33, -120]) {
        const cam = fitView(pts, { ...OPTS, pitch, bearing, minSpanM });
        assert.equal(cam.pitch, pitch);
        assert.equal(cam.bearing, bearing);
        assertInside(cam, pts, `${label} pitch ${pitch} bearing ${bearing}`);
      }
    }
  }
});

test('fitView uses the frame: a region fills it, bigger regions get smaller zooms, and the clamps hold', () => {
  const zooms = [25, 250, 1000, 5000].map((r) => fitView(circle(HOME, r), { ...OPTS, pitch: 50 }).zoom);
  for (let i = 1; i < zooms.length; i++) assert.ok(zooms[i] < zooms[i - 1], `zooms ${zooms}`);
  // The 1 km circle (the city prompt's "City centre") is seen whole: about zoom 14, not street level (17.5).
  const big = fitView(circle(HOME, 1000), { ...OPTS, pitch: 50 });
  assert.ok(big.zoom > 13.5 && big.zoom < 15, String(big.zoom));
  // ...and it fills the frame: some point touches the padded edge (within 2 px) on at least one side.
  const xs = circle(HOME, 1000).map((p) => screenPoint(big, VIEW, p));
  const touches = Math.min(...xs.map((s) => s[0])) - PAD.left < 2 || VIEW.width - PAD.right - Math.max(...xs.map((s) => s[0])) < 2
    || Math.min(...xs.map((s) => s[1])) - PAD.top < 2 || VIEW.height - PAD.bottom - Math.max(...xs.map((s) => s[1])) < 2;
  assert.ok(touches, 'the region should fill the frame');
  // From above the plain Mercator answer: the circle's 2 km height in 512 px.
  const plan = fitView(circle(HOME, 1000), { ...OPTS, pitch: 0 });
  const expect = Math.log2(512 / (2000 / metersPerPixel(HOME.lat, 0)));
  assert.ok(Math.abs(plan.zoom - expect) < 0.05, `${plan.zoom} vs ${expect}`);
  // Clamps: a single point never goes past maxZoom, a continent stops at minZoom.
  assert.equal(fitView([[HOME.lon, HOME.lat]], { ...OPTS, pitch: 50 }).zoom, 18.5);
  assert.equal(fitView([[-10, 35], [30, 70]], { ...OPTS, pitch: 50, minZoom: 6 }).zoom, 6);
  assert.equal(fitView([], OPTS), null);
});

test('fitView puts a single device in the middle and shows its street', () => {
  for (const pitch of [0, 50]) {
    const cam = fitView([[-1.614848, 54.97149, 2]], { ...OPTS, pitch, minSpanM: 300 });
    const s = screenPoint(cam, VIEW, [-1.614848, 54.97149]);
    const mid = [(PAD.left + VIEW.width - PAD.right) / 2, (PAD.top + VIEW.height - PAD.bottom) / 2];
    assert.ok(Math.abs(s[0] - mid[0]) < 2 && Math.abs(s[1] - mid[1]) < 2, `pitch ${pitch}: device at ${s}`);
    assert.ok(cam.zoom > 15.5 && cam.zoom < 18, `pitch ${pitch}: zoom ${cam.zoom}`);
  }
});

test('fitView in a tiny viewport still fits (the padding shrinks instead of swallowing the view)', () => {
  const view = { width: 320, height: 240 };
  const cam = fitView(circle(HOME, 1000), { ...view, padding: PAD, pitch: 50, minZoom: 2, maxZoom: 18.5 });
  const k = Math.min(1, view.width / 3 / (PAD.left + PAD.right), view.height / 3 / (PAD.top + PAD.bottom));
  const pad = { top: PAD.top * k, right: PAD.right * k, bottom: PAD.bottom * k, left: PAD.left * k };
  assertInside(cam, circle(HOME, 1000), 'tiny view', view, pad);
});

test('contextPoints: the outline at its top plus every member with a place', () => {
  const ctx = {
    footprint: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
    base_m: 2, height_m: 10, members: [{ device_id: 'a' }, { device_id: 'b' }, { device_id: 'c' }],
  };
  const devices = [
    { id: 'a', position: { lat: 5, lon: 6, height_m: 3 } },
    { id: 'b' },
    { id: 'z', position: { lat: 9, lon: 9 } },
  ];
  assert.deepEqual(contextPoints(ctx, devices), [[0, 0, 12], [1, 0, 12], [1, 1, 12], [0, 0, 12], [6, 5, 3]]);
  assert.deepEqual(contextPoints({ ...ctx, height_m: null, base_m: 0 }, []).map((p) => p[2]), [0, 0, 0, 0]);
});

test('fitView keeps a floating panel\'s cover clear in full; only the margin shrinks in a narrow view', () => {
  const view = { width: 744, height: 688 };
  const cover = { right: 304 };
  for (const pitch of [0, 50]) {
    const cam = fitView(circle(HOME, 1000), { ...view, padding: { top: 40, right: 40, bottom: 48, left: 40 }, cover, pitch, minZoom: 2, maxZoom: 18.5 });
    for (const p of circle(HOME, 1000)) {
      const s = screenPoint(cam, view, p);
      assert.ok(s[0] >= 0 && s[0] <= view.width - cover.right + 0.5 && s[1] >= 0 && s[1] <= view.height, `pitch ${pitch}: ${s} under the panel`);
    }
  }
});
