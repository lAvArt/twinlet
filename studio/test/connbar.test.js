// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The top bar's board chips (ui/connbar.js) on the test DOM: the empty hint, one chip per real board with its shape
// and word, a toast when a board connects, the menu's actions, and many boards folding into one group chip.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h, rerender } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { ring, Store } from '../lib/store.js';
import { mountConnBar } from '../ui/connbar.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const tick = () => new Promise((r) => setTimeout(r, 0));
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el, ...ev }); };
const USB = { vid: '303a', pid: '1001', serial: 'AA', by_id: 'usb-Espressif-AA' };
const BENCH = { id: 'bench-board', name: 'Bench board', simulated: false, board: 'esp32:esp32:esp32c6', status: 'offline', transport: { type: 'serial', port: '/dev/ttyACM0', usb: USB } };
const PORT = { port: '/dev/ttyACM0', access: 'ok', state: 'closed', usb: USB, native_usb: true, candidates: [{ fqbn: 'esp32:esp32:esp32c6', name: 'ESP32C6 Dev Module' }] };

function makeCtx() {
  const doc = createDocument();
  doc.make('boards');
  const storage = new Map();
  const calls = [];
  const toasts = [];
  const selected = [];
  const opened = [];
  const store = new Store();
  const ctx = {
    doc, store, t: createI18n({ en }, 'en'),
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    rerender,
    el: (id) => doc.getElementById(id),
    win: { localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }, setInterval: () => 0, setTimeout: () => 0 },
    rpc: { async call(method, params) { calls.push({ method, params }); return method === 'serial.read' ? { lines: [] } : {}; } },
    toaster: { toast: (x) => toasts.push(x), error: (e) => toasts.push({ error: e }), announce() {} },
    prompt: async () => ({}),
    select: (sel) => selected.push(sel),
    drawer: { open: (name) => opened.push(name) },
  };
  return { ctx, doc, store, calls, toasts, selected, opened, storage };
}
const host = (doc) => doc.getElementById('boards');
const chips = (doc) => host(doc).all().filter((e) => e.className.split(' ').includes('bchip'));

test('no real board: a subtle "Plug in a board" hint that can be dismissed for good', () => {
  const { ctx, doc, storage } = makeCtx();
  const bar = mountConnBar(ctx);
  assert.equal(host(doc).dataset.mode, 'empty');
  assert.match(host(doc).textContent, /Plug in a board/);
  const x = host(doc).all().find((e) => e.dataset.fk === 'boards:hint:x');
  fire(x, 'click');
  assert.doesNotMatch(host(doc).textContent, /Plug in a board/);
  assert.equal(storage.get('twinlet.boards.hint'), 'dismissed');
  bar.dismissHint(false);
  assert.match(host(doc).textContent, /Plug in a board/);
});

test('a board plugged in, then connecting, then online: the chip changes shape and word; a toast says it connected', async () => {
  const { ctx, doc, store, toasts, selected } = makeCtx();
  store.update(['devices', 'ports'], (st) => { st.devices.set(BENCH.id, BENCH); });
  mountConnBar(ctx);
  assert.equal(chips(doc).length, 1);
  assert.equal(chips(doc)[0].dataset.state, 'unplugged');
  assert.match(chips(doc)[0].getAttribute('aria-label'), /Bench board: unplugged/);
  store.update(['ports'], (st) => { st.ports.set(PORT.port, PORT); });
  assert.equal(chips(doc)[0].dataset.state, 'plugged');
  assert.ok(toasts.some((t) => /Bench board plugged in \(ESP32-C6, \/dev\/ttyACM0\)/.test(t.title)), JSON.stringify(toasts));
  store.update(['ports', `serial:${PORT.port}`], (st) => {
    st.ports.set(PORT.port, { ...PORT, state: 'monitor' });
    ring(st, PORT.port).push([{ seq: 1, ts: Date.now(), dir: 'info', text: 'opened automatically at 115200 baud' }, { seq: 2, ts: Date.now(), dir: 'tx', text: '{"t":"challenge","v":1}' }]);
  });
  const c = chips(doc)[0];
  assert.equal(c.dataset.state, 'connecting');
  assert.ok(c.all().some((e) => e.className.includes('bdot') && e.className.includes('pulse')), 'connecting pulses');
  store.update(['devices', 'ports'], (st) => { st.devices.set(BENCH.id, { ...BENCH, status: 'online' }); st.ports.set(PORT.port, { ...PORT, state: 'device', device_id: BENCH.id }); });
  assert.equal(chips(doc)[0].dataset.state, 'online');
  assert.match(chips(doc)[0].textContent, /●.*Bench board.*online/);
  assert.ok(toasts.some((t) => t.title === 'Bench board connected (ESP32-C6, /dev/ttyACM0)'), JSON.stringify(toasts.map((t) => t.title)));
  assert.match(chips(doc)[0].className, /\blit\b/, 'highlighted once');
  fire(chips(doc)[0].all().find((e) => e.dataset.fk === 'board:dev:bench-board'), 'click');
  assert.deepEqual(selected.at(-1), { kind: 'device', id: 'bench-board' });
});

test('a silent board says why; the menu reconnects, restarts after asking, and closes the port', async () => {
  const { ctx, doc, store, calls, toasts } = makeCtx();
  store.update(['devices', 'ports', `serial:${PORT.port}`], (st) => {
    st.devices.set(BENCH.id, BENCH);
    st.ports.set(PORT.port, { ...PORT, state: 'monitor', baud: 115200 });
    ring(st, PORT.port).push([{ seq: 1, ts: Date.now() - 20000, dir: 'info', text: 'opened at 115200 baud' }, { seq: 2, ts: Date.now() - 20000, dir: 'tx', text: '{"t":"challenge"}' }]);
  });
  mountConnBar(ctx);
  const c = chips(doc)[0];
  assert.equal(c.dataset.state, 'silent');
  assert.match(c.all().find((e) => e.className === 'board-why').textContent, /isn't answering\. It may be in the boot loader, running other firmware, or hung/);
  const item = (k) => c.all().find((e) => e.dataset.fk === `board:dev:bench-board:${k}`);
  fire(item('reconnect'), 'click');
  await tick();
  assert.deepEqual(calls.filter((x) => x.method !== 'serial.read').map((x) => x.method), ['serial.close', 'serial.open']);
  assert.equal(calls.at(-1).params.reset, undefined, 'a reconnect never resets the board');
  fire(item('restart'), 'click');
  await tick(); await tick();
  assert.equal(calls.at(-1).method, 'serial.open');
  assert.equal(calls.at(-1).params.reset, true);
  fire(item('close'), 'click');
  await tick();
  assert.equal(calls.at(-1).method, 'serial.close');
  assert.ok(toasts.some((t) => /will not open it again by itself/.test(t.message || '')));
});

test('many boards fold into one group chip with a popover; simulators never take a chip', () => {
  const { ctx, doc, store } = makeCtx();
  store.update(['devices', 'ports'], (st) => {
    st.devices.set('sim', { id: 'sim', name: 'Sim', simulated: true, status: 'online', transport: { type: 'sim' } });
    for (const n of [0, 1, 2]) {
      const usb = { vid: '303a', pid: '1001', serial: `S${n}`, by_id: `by-${n}` };
      st.devices.set(`b${n}`, { id: `b${n}`, name: `Board ${n}`, simulated: false, board: 'esp32:esp32:esp32c6', status: n === 0 ? 'online' : 'offline', transport: { type: 'serial', port: `/dev/ttyACM${n}`, usb } });
      st.ports.set(`/dev/ttyACM${n}`, { port: `/dev/ttyACM${n}`, access: n === 2 ? 'denied' : 'ok', state: n === 0 ? 'device' : 'closed', usb, device_id: n === 0 ? 'b0' : undefined });
    }
  });
  mountConnBar(ctx);
  assert.equal(host(doc).dataset.mode, 'group');
  const g = host(doc).all().find((e) => e.dataset.key === 'group');
  assert.match(g.textContent, /3 boards/);
  assert.match(g.className, /st-denied/, 'the group shows the worst state');
  assert.equal(g.all().filter((e) => e.className.split(' ').includes('bpop-row')).length, 3);
  assert.doesNotMatch(host(doc).textContent, /Sim\b/);
});
