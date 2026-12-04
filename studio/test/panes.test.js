// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Panel sizes (lib/panes.js) and the drag handle (ui/splitter.js): limits keep the map its share, a drag below the
// snap threshold collapses, the keyboard steps, double-click resets, sizes are remembered per layout mode.

import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, dragTo, keyStep, layoutMode, limitsFor, mapShare, MAP_MIN, readSizes, resolve } from '../lib/panes.js';
import { attachSplitter } from '../ui/splitter.js';
import { createDocument } from './fake-dom.js';

test('layout mode: the inspector floats under 1100 px', () => {
  assert.equal(layoutMode(1920), 'docked');
  assert.equal(layoutMode(1100), 'docked');
  assert.equal(layoutMode(1099), 'floating');
});

test('defaults follow the old CSS clamps', () => {
  assert.deepEqual(defaults(1920, 1080), { rail: 288, insp: 368, drawer: 497, ports: 280, live: 190 });
  assert.equal(defaults(1280, 720).rail, 256);
  assert.equal(defaults(1280, 720).insp, 304);
});

test('the map keeps at least 40 % of the width and height whatever is dragged', () => {
  for (const [w, h] of [[1920, 1080], [1280, 720], [960, 540], [640, 360]]) {
    const rail = limitsFor('rail', w, h, 0).max;
    const insp = limitsFor('insp', w, h, rail).max;
    assert.ok(mapShare(w, { rail, insp }, true, false) >= MAP_MIN - 0.01, `${w}: ${rail}+${insp}`);
    const r = resolve({ docked: { rail: 9999, insp: 9999, drawer: 9999 }, floating: { rail: 9999, insp: 9999, drawer: 9999 }, cols: {} }, w, h, { inspOpen: true });
    assert.ok(mapShare(w, r, true, false) >= MAP_MIN - 0.01, `resolved ${w}: ${r.rail}+${r.insp}`);
    assert.ok(h - 40 - 32 - r.drawer >= h * MAP_MIN - 1, `drawer ${h}: ${r.drawer}`);
  }
});

test('a drag below the snap threshold collapses; above it the size is clamped', () => {
  assert.deepEqual(dragTo('rail', 100, 1920, 1080), { size: null, collapsed: true });
  assert.deepEqual(dragTo('rail', 150, 1920, 1080), { size: 192, collapsed: false });
  assert.deepEqual(dragTo('rail', 5000, 1920, 1080), { size: 480, collapsed: false });
  assert.deepEqual(dragTo('drawer', 40, 1920, 1080), { size: null, collapsed: true });
});

test('keyboard steps: 16 px, Shift 64, Home/End to the limits, right-to-left flips the arrows', () => {
  const lim = { min: 200, max: 500 };
  assert.equal(keyStep('ArrowRight', 300, lim), 316);
  assert.equal(keyStep('ArrowLeft', 300, lim, true), 236);
  assert.equal(keyStep('ArrowUp', 300, lim), 316);
  assert.equal(keyStep('Home', 300, lim), 200);
  assert.equal(keyStep('End', 300, lim), 500);
  assert.equal(keyStep('ArrowRight', 300, lim, false, true), 284);
  assert.equal(keyStep('a', 300, lim), null);
});

test('remembered sizes: per layout mode, damaged values ignored, re-clamped to a smaller window', () => {
  const saved = readSizes(JSON.stringify({ docked: { rail: 400, insp: 'x', drawer: -3 }, floating: { rail: 220 }, cols: { ports: 300, portsHidden: true, live: 1e9 } }));
  assert.deepEqual(saved, { docked: { rail: 400 }, floating: { rail: 220 }, cols: { ports: 300, portsHidden: true } });
  assert.deepEqual(readSizes('{nope'), { docked: {}, floating: {}, cols: {} });
  assert.equal(resolve(saved, 1920, 1080).rail, 400);
  assert.equal(resolve(saved, 1000, 700).rail, 220, 'the floating layout keeps its own');
  assert.equal(resolve(saved, 1920, 1080, { railMini: true }).rail, 48);
  assert.equal(resolve(saved, 1920, 1080).portsHidden, true);
  // At 200 % zoom a 1920 px screen is 960 CSS px: the same rules, the saved docked size is not used.
  const z = resolve(saved, 960, 540, { inspOpen: true });
  assert.equal(z.mode, 'floating');
  assert.ok(z.rail + z.insp <= 960 * (1 - MAP_MIN) + 1);
});

function handle(opts = {}) {
  const doc = createDocument();
  const el = doc.make('grip');
  const state = { size: 300, sets: [], resets: 0, toggles: 0 };
  const sp = attachSplitter(el, {
    axis: 'x', grow: 1, doc, win: { addEventListener() {}, removeEventListener() {} }, label: 'List width',
    size: () => state.size, limits: () => ({ min: 200, max: 500, snap: 120 }),
    set: (px, { commit }) => { state.sets.push([px, commit]); state.size = px; },
    reset: () => { state.resets++; state.size = 280; }, toggle: () => { state.toggles++; },
    ...opts,
  });
  const fire = (type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, ...ev }); };
  return { doc, el, state, sp, fire };
}

test('the handle is a focusable separator that tells its size', () => {
  const { el } = handle();
  assert.equal(el.getAttribute('role'), 'separator');
  assert.equal(el.getAttribute('tabindex'), '0');
  assert.equal(el.getAttribute('aria-orientation'), 'vertical');
  assert.equal(el.getAttribute('aria-valuenow'), '300');
  assert.equal(el.getAttribute('aria-valuemin'), '200');
  assert.equal(el.getAttribute('aria-valuemax'), '500');
  assert.equal(el.getAttribute('aria-label'), 'List width');
  assert.match(el.className, /splitter/);
  assert.match(el.className, /split-x/);
});

test('dragging follows the pointer, snaps to collapsed below the threshold and commits on release', () => {
  const { el, doc, state, fire } = handle();
  fire('pointerdown', { button: 0, clientX: 300, pointerId: 1 });
  assert.match(doc.body.className, /resizing/);
  fire('pointermove', { clientX: 350 });
  assert.deepEqual(state.sets.at(-1), [350, false]);
  fire('pointermove', { clientX: 1000 });
  assert.deepEqual(state.sets.at(-1), [500, false], 'clamped');
  fire('pointermove', { clientX: 100 });
  assert.deepEqual(state.sets.at(-1), [null, false], 'collapsed live');
  assert.equal(el.getAttribute('aria-valuetext'), 'collapsed');
  fire('pointerup', {});
  assert.deepEqual(state.sets.at(-1), [null, true]);
  assert.doesNotMatch(doc.body.className, /resizing/);
});

test('a handle on the far side grows the other way; the keyboard and double-click work', () => {
  const { state, fire, el } = handle({ grow: -1 });
  fire('pointerdown', { button: 0, clientX: 300 });
  fire('pointermove', { clientX: 260 });
  assert.deepEqual(state.sets.at(-1), [340, false], 'moving left widens a right-hand panel');
  fire('pointerup', {});
  fire('keydown', { key: 'ArrowLeft' });
  assert.equal(state.size, 356);
  fire('keydown', { key: 'Home' });
  assert.equal(state.size, 200);
  assert.equal(el.getAttribute('aria-valuenow'), '200');
  fire('dblclick', {});
  assert.equal(state.resets, 1);
  assert.equal(el.getAttribute('aria-valuenow'), '280');
  fire('keydown', { key: 'Enter' });
  assert.equal(state.toggles, 1);
});

test('an open inspector does not squeeze the rail below its default when there is room (1600 x 1000)', () => {
  const r = resolve(readSizes(null), 1600, 1000, { inspOpen: true });
  assert.equal(r.rail, 288);
  assert.equal(r.insp, 352);
  assert.ok(mapShare(1600, r, true, false) >= 0.6);
  const small = resolve(readSizes(null), 1280, 720, { inspOpen: true });
  assert.ok(small.rail >= 192 && small.insp >= 272, JSON.stringify(small));
  assert.ok(small.drawer <= 720 * 0.6 - 40 - 32, 'the default drawer leaves the map 40 % of the height');
});
