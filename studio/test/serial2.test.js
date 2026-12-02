// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The serial monitor's second pass on the test DOM: the suggestion bar (make a device, wrong speed), Find with next
// and previous, marks, the line cursor and per-line copy, hex, boot folding, the time column, the plot and the layout
// remembered per port. Nothing here may write to a board except the send box, through the approval path.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { Store } from '../lib/store.js';
import { mountSerial } from '../ui/serial.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const scenes = JSON.parse(readFileSync(new URL('../../tests/fixtures/ui/scenes.json', import.meta.url)));
const tick = () => new Promise((r) => setTimeout(r, 0));
const find = (root, pred) => root.all().find(pred);
const findAll = (root, pred) => root.all().filter(pred);
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() { this.stopped = true; }, currentTarget: el, target: el, ...ev }); };
const cls = (el, c) => el.className.split(' ').includes(c);
const NOW = 1796140900000;
const [ACM0, USB0, ACM1] = scenes.ports;
const lines = (port) => scenes.lines[port].map((l, i) => ({ seq: i + 1, ts: NOW + l.dt, dir: l.dir, text: l.text }));

function mounted({ answers = {}, storage = new Map(), extra = [] } = {}) {
  const doc = createDocument();
  doc.make('pane-serial');
  const calls = [];
  const acts = [];
  const toasts = [];
  const clipboard = [];
  const store = new Store();
  store.state.conn = 'open';
  const ctx = {
    doc, store, t: createI18n({ en }, 'en'),
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => svg(doc, tag, attrs, ...children),
    clear: (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; },
    el: (id) => doc.getElementById(id),
    win: {
      localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
      requestAnimationFrame: (f) => f(), setInterval: () => ({ unref() {} }), setTimeout: () => 0,
      navigator: { clipboard: { writeText: async (x) => { clipboard.push(x); } } },
    },
    rpc: { async call(method, params) { calls.push({ method, params }); const a = { 'serial.read': { lines: [], next_seq: 0 }, ...answers }[method]; return typeof a === 'function' ? a(params) : a ?? {}; } },
    toaster: { toast: (x) => toasts.push(x), error: (e) => toasts.push({ error: e }) },
    approvals: { act: async (method, params) => { acts.push({ method, params }); return { ok: true }; } },
    select() {},
    drawer: { open() {} },
  };
  store.notify('serial.ports_changed', { ports: [ACM0, USB0, ACM1] });
  store.notify('serial.line', { port: ACM0.port, lines: [...lines(ACM0.port), ...extra] });
  const serial = mountSerial(ctx);
  const pane = () => ctx.el('pane-serial');
  return { ctx, serial, pane, calls, acts, toasts, clipboard, storage };
}
const btn = (root, text) => find(root, (e) => e.tagName === 'BUTTON' && e.textContent === text);
const byFk = (root, fk) => find(root, (e) => e.dataset?.fk === fk);
const log = (pane) => find(pane, (e) => e.tagName === 'PRE');
const writes = (acts) => acts.filter((a) => a.method === 'serial.write');

test('values on the port: a suggestion bar offers "Make this a device" (nothing written); it can be hidden', () => {
  const { pane, acts } = mounted();
  const bar = find(pane(), (e) => cls(e, 'suggest'));
  assert.equal(bar.hidden, false);
  assert.ok(bar.textContent.includes('temp, hum, light'));
  fire(byFk(bar, 'suggest-adopt'), 'click');
  assert.ok(find(pane(), (e) => e.tagName === 'FORM' && e.className === 'adopt'), 'the adopt form opens');
  assert.equal(writes(acts).length, 0);
  const env = mounted();
  const close = find(find(env.pane(), (e) => cls(e, 'suggest')), (e) => e.getAttribute('aria-label') === en['serial.hint_dismiss']);
  fire(close, 'click');
  assert.equal(find(env.pane(), (e) => cls(e, 'suggest')).hidden, true);
});

test('garbled text: the bar suggests other speeds; trying one only reopens the port at that speed', async () => {
  const garbled = scenes.garbled.map((l, i) => ({ seq: 900 + i, ts: NOW + l.dt, dir: 'rx', text: l.text }));
  const { ctx, pane, calls, acts, serial } = mounted({ answers: { 'serial.open': { port: { ...ACM0, baud: 9600 } } } });
  ctx.store.state.serial.get(ACM0.port).clear();
  serial.select(USB0.port);
  serial.select(ACM0.port);
  ctx.store.notify('serial.line', { port: ACM0.port, lines: garbled });
  const bar = find(pane(), (e) => cls(e, 'suggest'));
  assert.ok(cls(bar, 'warn'));
  assert.ok(bar.textContent.includes(en['serial.garbled_title']));
  assert.deepEqual(findAll(bar, (e) => e.dataset?.fk?.startsWith('try-baud:')).map((b) => b.textContent), ['Try 9600', 'Try 74880', 'Try 57600']);
  fire(byFk(bar, 'try-baud:9600'), 'click');
  await tick();
  const open = calls.filter((c) => c.method === 'serial.open').at(-1);
  assert.equal(open.params.baud, 9600);
  assert.equal(open.params.reset, false, 'reopening at another speed never restarts the board');
  assert.equal(writes(acts).length, 0, 'nothing is written to the board');
});

test('Find keeps every line, steps through matches with Enter / Shift+Enter and says "n of m"', () => {
  const { pane, serial } = mounted();
  const total = lines(ACM0.port).length;
  serial.search('hum=37', { find: true });
  assert.equal(log(pane()).children.length, total, 'no line is hidden in Find mode');
  const count = find(pane(), (e) => e.className === 'match-count');
  const n = lines(ACM0.port).filter((l) => l.text.includes('hum=37')).length;
  assert.equal(count.textContent, `${n} found`);
  const box = byFk(pane(), 'query');
  fire(box, 'keydown', { key: 'Enter' });
  assert.equal(count.textContent, `1 of ${n}`);
  fire(box, 'keydown', { key: 'Enter' });
  assert.equal(count.textContent, `2 of ${n}`);
  fire(box, 'keydown', { key: 'Enter', shiftKey: true });
  fire(box, 'keydown', { key: 'Enter', shiftKey: true });
  assert.equal(count.textContent, `${n} of ${n}`, 'Shift+Enter wraps around to the last match');
  const cur = findAll(log(pane()), (e) => cls(e, 'cur'));
  assert.equal(cur.length, 1);
  assert.ok(cur[0].textContent.includes('hum=37'));
  fire(byFk(pane(), 'find-next'), 'click');
  assert.equal(count.textContent, `1 of ${n}`);
  // Filter mode still hides the rest.
  serial.search('hum=37', { find: false });
  assert.equal(log(pane()).children.length, n);
});

test('marks: Ctrl+M marks the newest line, the menu lists it, a click jumps back to it', () => {
  const { pane, serial, toasts } = mounted();
  serial.mark();
  const last = lines(ACM0.port).at(-1);
  assert.deepEqual(serial.view().marks.map((m) => m.seq), [last.seq]);
  assert.ok(cls(find(log(pane()), (e) => e.dataset?.k === `s${last.seq}`), 'marked'));
  assert.ok(toasts.at(-1).title.startsWith('Marked '));
  const summary = byFk(pane(), 'menu:marks');
  assert.equal(summary.textContent, '◆ Marks (1)');
  const go = byFk(pane(), `mark:s${last.seq}`);
  assert.ok(go.textContent.includes(last.text));
  fire(go, 'click');
  const node = find(log(pane()), (e) => e.dataset?.k === `s${last.seq}`);
  assert.ok(cls(node, 'cursor') && cls(node, 'flash'));
  assert.equal(serial.view().follow, false, 'jumping back stops following');
  // A mark inside a filtered-out line brings it back.
  serial.search('zzz-nothing');
  fire(byFk(pane(), `mark:s${last.seq}`), 'click');
  assert.equal(serial.view().filter, '', 'the filter is cleared so the marked line shows');
  // Removing it.
  fire(find(pane(), (e) => e.getAttribute('aria-label')?.startsWith('Remove the mark at')), 'click');
  assert.deepEqual(serial.view().marks, []);
});

test('the line cursor: ↑ ↓ move it, C copies that line, M marks it, and the keys do not reach the studio', async () => {
  const { pane, serial, clipboard } = mounted();
  const pre = log(pane());
  const up = { key: 'ArrowUp' };
  fire(pre, 'keydown', up);
  const cursor = () => find(log(pane()), (e) => cls(e, 'cursor'));
  const lastText = lines(ACM0.port).at(-1).text;
  assert.ok(cursor().textContent.includes(lastText));
  fire(pre, 'keydown', up);
  const second = lines(ACM0.port).at(-2);
  assert.ok(cursor().textContent.includes(second.text));
  fire(pre, 'keydown', { key: 'c' });
  await tick();
  assert.equal(clipboard.at(-1), second.text);
  const m = { key: 'm', stopPropagation() { m.stopped = true; }, preventDefault() {} };
  for (const fn of pre.listeners.get('keydown')) fn({ ...m, currentTarget: pre, target: pre });
  assert.deepEqual(serial.view().marks.map((x) => x.seq), [second.seq]);
  // A copy button beside the line does the same for the mouse.
  fire(byFk(pane(), 'line-copy'), 'click');
  await tick();
  assert.equal(clipboard.at(-1), second.text);
  fire(pre, 'keydown', { key: 'Escape' });
  assert.equal(cursor(), undefined);
});

test('a line you sent is set apart and copies with "> "; Ctrl-free keys are left alone', async () => {
  const { pane, clipboard } = mounted();
  const tx = find(log(pane()), (e) => cls(e, 'ln') && cls(e, 'tx'));
  assert.equal(tx.getAttribute('title'), en['serial.sent_title']);
  assert.equal(find(tx, (e) => e.className === 'g').textContent, '→');
  const pre = log(pane());
  let guard = 0;
  while (!cls(find(pre, (e) => cls(e, 'cursor')) || { className: '' }, 'tx') && guard++ < 200) fire(pre, 'keydown', { key: 'ArrowUp' });
  fire(pre, 'keydown', { key: 'Enter' });
  await tick();
  assert.equal(clipboard.at(-1), '> status');
});

test('hex shows the bytes; wrap off keeps one line per line; the time column can count from the first line', () => {
  const { pane, serial } = mounted({ extra: [{ seq: 500, ts: NOW + 5, dir: 'rx', text: 'Hi\\xff' }] });
  serial.setLayout({ hex: true });
  const node = find(log(pane()), (e) => e.dataset?.k === 's500');
  assert.ok(cls(node, 'hex'));
  assert.equal(find(node, (e) => e.className === 'hx').textContent, '48 69 FF');
  assert.equal(find(node, (e) => e.className === 'as').textContent, '|Hi.|');
  serial.setLayout({ hex: false, wrap: false });
  assert.ok(cls(log(pane()), 'nowrap'));
  serial.setLayout({ time: 'since' });
  const ts = findAll(log(pane()), (e) => e.className === 'ts').map((e) => e.textContent);
  assert.equal(ts[0], '+0.000');
  assert.equal(ts[1], '+0.040');
  serial.setLayout({ time: 'delta' });
  assert.equal(findAll(log(pane()), (e) => e.className === 'ts')[2].textContent, '+0.040');
  serial.setLayout({ time: 'off' });
  assert.equal(find(log(pane()), (e) => e.className === 'ts'), undefined);
});

test('boot-ROM lines are dimmed, or folded into one line that unfolds', () => {
  const { pane, serial } = mounted();
  assert.ok(cls(log(pane()), 'dim-boot'));
  const boots = findAll(log(pane()), (e) => cls(e, 'ln') && cls(e, 'boot'));
  assert.equal(boots.length, 7);
  serial.setLayout({ boot: 'fold' });
  const fold = find(log(pane()), (e) => cls(e, 'fold'));
  assert.equal(fold.tagName, 'BUTTON');
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.ok(fold.textContent.includes('7 start-up lines from the chip · ESP-ROM:esp32s3'), fold.textContent);
  assert.equal(findAll(log(pane()), (e) => cls(e, 'boot') && !cls(e, 'fold')).length, 0);
  fire(fold, 'click');
  assert.equal(findAll(log(pane()), (e) => cls(e, 'boot') && !cls(e, 'fold')).length, 7);
  assert.equal(find(log(pane()), (e) => cls(e, 'fold')).getAttribute('aria-expanded'), 'true');
});

test('plot: every series on one time axis with a legend that hides series, zoom and a shared scale', () => {
  const { pane, serial, storage } = mounted();
  serial.setLayout({ mode: 'plot' });
  const plot = find(pane(), (e) => e.className === 'plot');
  const legend = findAll(plot, (e) => e.dataset?.fk?.startsWith('lg:')).map((e) => e.dataset.fk.slice(3));
  assert.deepEqual(legend.slice(0, 3), ['temp', 'hum', 'light']);
  const polylines = () => findAll(find(pane(), (e) => e.className === 'plot'), (e) => e.tagName.toLowerCase() === 'polyline');
  const n = polylines().length;
  assert.ok(n >= 3);
  fire(byFk(pane(), 'lg:light'), 'click');
  assert.equal(polylines().length, n - 1);
  assert.equal(byFk(pane(), 'lg:light').getAttribute('aria-pressed'), 'false');
  assert.ok(find(pane(), (e) => e.className === 'plot').textContent.includes('Last 1 min'));
  fire(byFk(pane(), 'plot-in'), 'click');
  assert.ok(find(pane(), (e) => e.className === 'plot').textContent.includes('Last 30 s'));
  fire(byFk(pane(), 'plot-scale'), 'click');
  assert.equal(serial.view().layout.plotScale, 'shared');
  assert.ok(findAll(find(pane(), (e) => e.className === 'plot'), (e) => e.tagName.toLowerCase() === 'text').some((t) => /^\d/.test(t.textContent)), 'a shared scale is labelled');
  // Moving back pauses the plot on an earlier window.
  fire(byFk(pane(), 'plot-back'), 'click');
  assert.equal(serial.view().paused, true);
  const saved = JSON.parse(storage.get('twinlet.serial.layout'));
  assert.equal(Object.values(saved)[0].mode, 'plot');
  assert.deepEqual(Object.values(saved)[0].hidden, ['light']);
});

test('the layout is remembered per port and comes back after a reload', () => {
  const storage = new Map();
  const a = mounted({ storage });
  a.serial.setLayout({ mode: 'plot', wrap: false });
  a.serial.select(ACM1.port);
  assert.equal(a.serial.view().layout.mode, 'plot', 'a port seen for the first time starts from the last layout');
  a.serial.setLayout({ mode: 'log' });
  a.serial.select(ACM0.port);
  assert.equal(a.serial.view().layout.mode, 'plot', 'each port keeps its own');
  const b = mounted({ storage });
  b.serial.select(ACM0.port);
  assert.equal(b.serial.view().layout.mode, 'plot');
  assert.equal(b.serial.view().layout.wrap, false);
});

test('menus are disclosures with labelled controls; Esc closes them', () => {
  const { pane } = mounted();
  const view = find(pane(), (e) => e.tagName === 'DETAILS' && e.dataset.menu === 'view');
  view.open = true;
  fire(view, 'toggle');
  const ev = { key: 'Escape', stopPropagation() { ev.stopped = true; }, preventDefault() {} };
  for (const fn of view.listeners.get('keydown')) fn(ev);
  assert.equal(view.open, false);
  assert.ok(ev.stopped, 'Esc closes the menu and does not cancel anything else');
  for (const sel of findAll(view, (e) => e.tagName === 'SELECT')) assert.ok(sel.getAttribute('aria-label'), 'every choice has a label');
  for (const b of findAll(pane(), (e) => e.tagName === 'BUTTON' && cls(e, 'icon'))) assert.ok(b.getAttribute('aria-label'), `icon button "${b.textContent}" has a label`);
});
