// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import test from 'node:test';
import { PRIORITY, boxAt, declutter, labelPriority, tally } from '../labels.js';

const view = { width: 800, height: 600, zoom: 16 };
const item = (id, x, y, extra = {}) => ({ id, x, y, full: [160, 18], short: [48, 18], priority: PRIORITY.device, ...extra });

test('priority order is alert > selected > hovered > devices > contexts', () => {
  const p = (f) => labelPriority(f);
  assert.ok(p({ alert: true }) > p({ selected: true }));
  assert.ok(p({ selected: true }) > p({ hovered: true }));
  assert.ok(p({ hovered: true }) > p({}));
  assert.ok(p({}) > p({ kind: 'context' }));
  assert.ok(p({ alert: true, selected: true }) > p({ alert: true }));
});

test('labels that do not touch are all shown in full', () => {
  const r = declutter([item('a', 100, 100), item('b', 400, 100), item('c', 100, 400)], view);
  assert.deepEqual([...r.values()], ['full', 'full', 'full']);
});

test('a colliding label falls back to its short chip, then to none', () => {
  const r = declutter([item('a', 300, 200), item('b', 310, 202), item('c', 305, 204)], view);
  assert.equal(r.get('a'), 'full');
  assert.equal(r.get('b'), 'none'); // its short chip still overlaps a's full box
  const spread = declutter([item('a', 300, 200), item('b', 300, 230)], view);
  assert.equal(spread.get('b'), 'full');
  const chip = declutter([item('a', 300, 200, { full: [60, 18] }), item('b', 420, 200, { full: [260, 18] })], view);
  assert.equal(chip.get('b'), 'short');
});

test('the alert wins the space even when it comes later in the list, and is never hidden', () => {
  const r = declutter([item('calm', 300, 200), item('alarm', 305, 200, { priority: labelPriority({ alert: true }) })], view);
  assert.equal(r.get('alarm'), 'full');
  assert.notEqual(r.get('calm'), 'full');
  const crowd = [item('x', 300, 200, { priority: labelPriority({ alert: true }) }), item('y', 300, 200, { priority: labelPriority({ selected: true }) })];
  const both = declutter(crowd, view);
  assert.equal(both.get('x'), 'full');
  assert.equal(both.get('y'), 'full', 'the selection is shown in full even over an alert');
});

test('hovered labels beat ordinary ones and are always full', () => {
  const r = declutter([item('a', 300, 200), item('b', 302, 200, { priority: labelPriority({ hovered: true }) })], view);
  assert.equal(r.get('b'), 'full');
  assert.notEqual(r.get('a'), 'full');
});

test('zoomed out, ordinary labels start short; important ones stay full', () => {
  const r = declutter([item('a', 100, 100), item('b', 400, 300, { priority: labelPriority({ selected: true }) })], { ...view, zoom: 13 });
  assert.equal(r.get('a'), 'short');
  assert.equal(r.get('b'), 'full');
  const noShort = declutter([item('c', 100, 100, { short: null })], { ...view, zoom: 13 });
  assert.equal(noShort.get('c'), 'full', 'a label without a short form keeps its full form');
});

test('obstacles and the edges push labels out', () => {
  const obstacles = [{ x: 500, y: 560, w: 300, h: 40 }];
  const r = declutter([item('under', 650, 590), item('edge', 30, 100), item('off', -50, 100)], { ...view, obstacles });
  assert.equal(r.get('under'), 'none');
  assert.equal(r.get('edge'), 'short', 'full box would cross the left edge, the chip fits');
  assert.equal(r.get('off'), 'none');
});

test('context labels are placed to the right of their anchor', () => {
  assert.deepEqual(boxAt(10, 50, [100, 20], 'right'), { x: 10, y: 30, w: 100, h: 20 });
  assert.deepEqual(boxAt(110, 50, [100, 20]), { x: 60, y: 30, w: 100, h: 20 });
  const r = declutter([item('ctx', 100, 100, { place: 'right', priority: PRIORITY.context }), item('dev', 420, 100)], view);
  assert.equal(r.get('ctx'), 'full');
});

test('the result is deterministic and tallied', () => {
  const list = Array.from({ length: 30 }, (_, i) => item(`d${i}`, 200 + (i % 6) * 20, 200 + Math.floor(i / 6) * 8));
  const a = declutter(list, view);
  const b = declutter([...list].reverse(), view);
  assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort());
  const t = tally(a);
  assert.equal(t.full + t.short + t.none, 30);
  assert.ok(t.none > 0 && t.full > 0);
});

test('placement of 200 labels takes well under a frame', () => {
  const list = Array.from({ length: 200 }, (_, i) => item(`d${i}`, (i * 37) % 800, (i * 53) % 600));
  const t0 = performance.now();
  for (let k = 0; k < 20; k++) declutter(list, view);
  const per = (performance.now() - t0) / 20;
  assert.ok(per < 8, `${per.toFixed(2)} ms per layout`);
});
