// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// map.snapshot in the studio: the spec the daemon passes, and how the map is pointed for it. A device or context
// without an explicit camera is framed by the view's own `fit` from a 3D tilt (docs/qa/city-prompt-run.md item 3:
// the daemon used to send a fixed street-level camera that hid a 1 km context and its devices).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frameSnapshot, SNAPSHOT_PITCH, snapshotSpec } from '../lib/models.js';

const q = (spec) => `?s=x&snapshot=${encodeURIComponent(JSON.stringify(spec))}`;

test('snapshotSpec reads ids, camera, labels and the tilt; anything malformed is not a snapshot', () => {
  assert.deepEqual(snapshotSpec(q({ context_id: 'city-centre' })), { camera: null, device_id: null, context_id: 'city-centre', labels: true, pitch: SNAPSHOT_PITCH, bearing: 0 });
  assert.equal(snapshotSpec(q({ device_id: 'd', pitch: 0, bearing: 400, labels: false })).pitch, 0);
  assert.equal(snapshotSpec(q({ device_id: 'd', pitch: 99 })).pitch, 80);
  assert.equal(snapshotSpec(q({ device_id: 'd', bearing: 400 })).bearing, 360);
  assert.equal(snapshotSpec(q({ device_id: 'Bad Id' })).device_id, null);
  assert.equal(snapshotSpec(q({ camera: { lat: 'x', lon: 1 } })).camera, null);
  assert.equal(snapshotSpec('?snapshot=%7Bnope'), null);
  assert.equal(snapshotSpec('?view=map'), null);
});

function fakeMap() {
  const calls = [];
  return {
    calls,
    call(name, payload) {
      calls.push([name, payload]);
      if (name === 'getCamera') return Promise.resolve({ lat: 1, lon: 2, zoom: 3, pitch: 0, bearing: 0 });
      return Promise.resolve(null);
    },
  };
}

test('frameSnapshot: a context is tilted to the snapshot pitch and framed by fit, not given a fixed zoom', async () => {
  const m = fakeMap();
  await frameSnapshot(m, snapshotSpec(q({ context_id: 'city-centre' })));
  assert.deepEqual(m.calls.map((c) => c[0]), ['getCamera', 'setCamera', 'fit']);
  assert.deepEqual(m.calls[1][1], { camera: { lat: 1, lon: 2, pitch: SNAPSHOT_PITCH, bearing: 0 }, animate: false });
  assert.equal('zoom' in m.calls[1][1].camera, false);
  assert.deepEqual(m.calls[2][1], { context_id: 'city-centre' });
});

test('frameSnapshot: a device the same way; an explicit camera wins; nothing asked, nothing moved', async () => {
  let m = fakeMap();
  await frameSnapshot(m, snapshotSpec(q({ device_id: 'sim-climate', pitch: 0 })));
  assert.deepEqual(m.calls.at(-1), ['fit', { device_id: 'sim-climate' }]);
  assert.equal(m.calls[1][1].camera.pitch, 0);
  m = fakeMap();
  const camera = { lat: 54.97, lon: -1.61, zoom: 12, pitch: 0, bearing: 0 };
  await frameSnapshot(m, snapshotSpec(q({ camera, context_id: 'x' })));
  assert.deepEqual(m.calls, [['setCamera', { camera, animate: false }]]);
  m = fakeMap();
  await frameSnapshot(m, snapshotSpec(q({ labels: false })));
  assert.deepEqual(m.calls, []);
});
