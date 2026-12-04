// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The serial monitor's models (lib/monitor.js) and the port cards, log, send box and device list built on them,
// run through the real view code on the test DOM (no HTML parser: text must arrive as text).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { contextState, deviceAttention, transportBadge } from '../lib/models.js';
import * as M from '../lib/monitor.js';
import { Store } from '../lib/store.js';
import { mountSerial } from '../ui/serial.js';
import { mountSidebar } from '../ui/sidebar.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const scenes = JSON.parse(readFileSync(new URL('../../tests/fixtures/ui/scenes.json', import.meta.url)));
const tick = () => new Promise((r) => setTimeout(r, 0));
const find = (root, pred) => root.all().find(pred);
const findAll = (root, pred) => root.all().filter(pred);
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el, ...ev }); };
const HOSTILE = '<img src=x onerror=alert(1)><b>bold</b>';
const NOW = 1796140900000;
const [ACM0, USB0, ACM1] = scenes.ports;

function makeCtx(answers = {}) {
  const doc = createDocument();
  for (const id of ['pane-serial', 'device-list', 'context-list', 'device-empty', 'context-empty', 'device-count', 'context-count', 'rail-chips', 'rail-devices', 'rail-contexts']) doc.make(id);
  for (const id of ['rail-tab-devices', 'rail-tab-contexts']) doc.make(id, 'button');
  doc.make('filter', 'input');
  const calls = [];
  const acts = [];
  const toasts = [];
  const storage = new Map();
  const store = new Store();
  store.state.conn = 'open';
  const ctx = {
    doc, store, t: createI18n({ en }, 'en'),
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => svg(doc, tag, attrs, ...children),
    clear: (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; },
    el: (id) => doc.getElementById(id),
    win: { localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) }, requestAnimationFrame: (f) => f(), setInterval: () => ({ unref() {} }), navigator: {} },
    rpc: { async call(method, params) { calls.push({ method, params }); const a = answers[method]; return typeof a === 'function' ? a(params) : a ?? {}; } },
    toaster: { toast: (x) => toasts.push(x), error: (e) => toasts.push({ error: e }) },
    approvals: { act: async (method, params) => { acts.push({ method, params }); return { ok: true }; } },
    select(sel) { store.update(['selection'], (st) => { st.selection = sel; }); },
    fly() {},
    drawer: { open() {} },
  };
  return { ctx, calls, acts, toasts, storage };
}

const lines = (port) => scenes.lines[port].map((l, i) => ({ seq: i + 1, ts: NOW + l.dt, dir: l.dir, text: l.text }));

// ---- models ----------------------------------------------------------------------------------------------------

test('portStatus: one state word and one main action per state, open ports first', () => {
  const cases = [
    [{ state: 'monitor', access: 'ok' }, 'open', 'close', '●'],
    [{ state: 'device', access: 'ok' }, 'device', 'close', '●'],
    [{ state: 'closed', access: 'ok' }, 'closed', 'open', '○'],
    [{ state: 'closed', access: 'denied' }, 'denied', 'allow', '⊘'],
    [{ state: 'external', access: 'ok', holder: 'arduino-ide' }, 'busy', 'retry', '◐'],
    [{ state: 'monitor', access: 'ok', away: true }, 'away', 'wait', '◌'],
    [{ state: 'flashing', access: 'ok' }, 'flashing', 'wait', '↻'],
  ];
  for (const [p, key, primary, glyph] of cases) assert.deepEqual([M.portStatus(p).key, M.portStatus(p).primary, M.portStatus(p).glyph], [key, primary, glyph]);
  assert.equal(M.portShortName('/dev/ttyACM0'), 'ttyACM0');
  assert.equal(M.chipBadge(ACM0), 'Espressif built-in USB');
  assert.equal(M.usbId(USB0), '1a86:7523');
  assert.equal(M.usbId({ port: '/dev/ttyS0' }), '');
});

test('boardChoice: the remembered choice wins; otherwise the likely board first and the rest under Other', () => {
  assert.deepEqual(M.boardChoice(ACM0).mode, 'chosen');
  assert.equal(M.boardChoice(ACM0).name, 'ESP32S3 Dev Module');
  const ask = M.boardChoice(ACM1);
  assert.equal(ask.mode, 'ask');
  assert.equal(ask.likely.fqbn, 'esp32:esp32:esp32s3');
  assert.deepEqual(ask.others.map((c) => c.fqbn), ['esp32:esp32:esp32c3', 'esp32:esp32:esp32c6']);
  assert.equal(M.boardChoice({ candidates: [{ fqbn: 'arduino:avr:uno', name: 'Arduino Uno', why: 'usb id 2341:0043' }] }).mode, 'identified');
  assert.deepEqual([M.boardChoice(USB0).mode, M.boardChoice(USB0).name], ['unknown', 'ESP32 or ESP8266 dev board']);
  assert.equal(M.boardChoice({ board: 'esp32:esp32:esp32p4', candidates: [] }).name, 'esp32:esp32:esp32p4');
});

test('mergePorts keeps an open port that vanished as away (built-in USB restarting) and drops closed ones', () => {
  const merged = M.mergePorts([ACM0, USB0, ACM1], [USB0]);
  assert.deepEqual(merged.map((p) => [p.port, p.away]), [['/dev/ttyUSB0', false], ['/dev/ttyACM0', true]]);
  const kept = M.mergePorts([ACM1], [], (port) => port === '/dev/ttyACM1');
  assert.deepEqual(kept.map((p) => p.port), ['/dev/ttyACM1']);
});

test('classifyLine and parseValues tell received, sent, notes, values and errors apart', () => {
  const k = (dir, text) => M.classifyLine({ dir, text });
  assert.equal(k('rx', 'temp=21.4 hum=40'), 'data');
  assert.equal(k('rx', '{"temp": 21.4, "ok": true}'), 'data');
  assert.equal(k('rx', 'Temp: 21.4'), 'data');
  assert.equal(k('rx', 'bench sensor v1.2 starting'), 'rx');
  assert.equal(k('rx', 'E (31012) i2c: sensor did not answer, retrying'), 'error');
  assert.equal(k('rx', 'Guru Meditation Error: Core 1 panic'), 'error');
  assert.equal(k('rx', 'Brownout detector was triggered'), 'error');
  assert.equal(k('rx', 'no errors here: terrific'), 'rx', 'a word that only contains "error" is not one');
  assert.equal(k('tx', 'temp=1'), 'tx');
  assert.equal(k('info', 'released for upload'), 'info');
  assert.deepEqual(M.parseValues('temp=21.4 hum=40'), { temp: 21.4, hum: 40 });
  assert.deepEqual(M.parseValues('{"t": 1, "s": "x"}'), { t: 1 });
  assert.equal(M.parseValues('rst:0x1 (POWERON),boot:0x8'), null, 'hex is not a reading');
  assert.equal(M.parseValues('load:0x3fce3808,len:0x44c'), null);
  assert.equal(M.parseValues(''), null);
  assert.equal(M.shownText({ dir: 'info', text: 'reopened' }), '— reopened —');
});

test('matchSegments splits around every case-insensitive match; the pieces join back to the text', () => {
  const segs = M.matchSegments('Temp=21 temp=22 TEMP', 'temp');
  assert.deepEqual(segs.filter((x) => x.match).map((x) => x.text), ['Temp', 'temp', 'TEMP']);
  assert.equal(segs.map((x) => x.text).join(''), 'Temp=21 temp=22 TEMP');
  assert.deepEqual(M.matchSegments(HOSTILE, ''), [{ text: HOSTILE, match: false }]);
  assert.equal(M.lineMatches({ text: 'Temp=1' }, 'TEMP'), true);
  assert.equal(M.lineMatches({ text: 'x' }, 'y'), false);
});

test('metricSeries plots metrics seen at least twice, in order, with the last value', () => {
  const series = M.metricSeries(lines('/dev/ttyACM0'));
  assert.deepEqual(series.map((x) => x.key), ['temp', 'hum', 'light']);
  assert.ok(series[0].points.length >= 50 && series[0].points.length <= 60);
  const last = scenes.lines['/dev/ttyACM0'].filter((l) => l.text.startsWith('temp=')).at(-1).text;
  assert.equal(series[0].last, Number(/temp=([\d.]+)/.exec(last)[1]));
  assert.equal(M.metricSeries([{ dir: 'rx', ts: 1, text: 'a=1 b=2 c=3' }, { dir: 'rx', ts: 2, text: 'a=1 b=2 c=3' }], 2).length, 2);
  assert.deepEqual(M.metricSeries([{ dir: 'tx', ts: 1, text: 'a=1' }, { dir: 'tx', ts: 2, text: 'a=2' }]), []);
});

test('lineRate, lastRxTs and statusBar describe the open port', () => {
  const ls = [1, 2, 3, 4, 5].map((n) => ({ seq: n, ts: NOW - n * 1000, dir: 'rx', text: 'x' })).reverse();
  assert.equal(M.lineRate(ls, NOW), 0.5);
  assert.equal(M.lastRxTs(ls), NOW - 1000);
  const sb = M.statusBar(ACM0, ls, NOW);
  assert.deepEqual([sb.state, sb.baud, sb.lines, sb.rate, sb.lastAgeMs], ['open', 115200, 5, 0.5, 1000]);
  assert.equal(M.statusBar(ACM1, [], NOW).rate, 0);
  assert.equal(M.statusBar(ACM1, [], NOW).lastAgeMs, null);
});

test('send history: Up and Down walk it, duplicates move to the end, chips are the newest first', () => {
  let hist = [];
  for (const x of ['help', 'status', 'help', '', 'led on']) hist = M.historyAdd(hist, x);
  assert.deepEqual(hist, ['status', 'help', 'led on']);
  let r = M.historyStep(hist, hist.length, -1);
  assert.deepEqual(r, { index: 2, text: 'led on' });
  r = M.historyStep(hist, r.index, -1);
  r = M.historyStep(hist, r.index, -1);
  r = M.historyStep(hist, r.index, -1);
  assert.deepEqual(r, { index: 0, text: 'status' });
  r = M.historyStep(hist, 2, 1);
  assert.deepEqual(r, { index: 3, text: '' });
  assert.deepEqual(M.quickSends(hist, 2), ['led on', 'help']);
  assert.equal(M.historyAdd(Array.from({ length: 40 }, (_, i) => `c${i}`), 'z').length, M.HISTORY_MAX);
  assert.deepEqual(M.writeParams('/dev/ttyACM0', 'hi', 'crlf'), { port: '/dev/ttyACM0', data: 'hi\r\n', newline: false });
  assert.equal(M.writeParams('p', 'x'.repeat(3000), 'lf').data.length, 2000);
});

test('logText and logFileName: plain text for Copy and Save, sent lines marked "> ", notes as "— … —"', () => {
  const ls = [{ ts: NOW, dir: 'rx', text: HOSTILE }, { ts: NOW, dir: 'tx', text: 'status' }, { ts: NOW, dir: 'info', text: 'reopened' }];
  assert.equal(M.logText(ls, false), `${HOSTILE}\n> status\n— reopened —\n`);
  assert.match(M.logText(ls, true).split('\n')[0], /^\d\d:\d\d:\d\d\.\d{3} {2}</);
  assert.match(M.logFileName('/dev/ttyACM0', NOW), /^twinlet-ttyACM0-\d{8}-\d{6}\.log$/);
  assert.equal(M.logText([], true), '');
});

test('device list helpers: attention survives folding, connection badge, context state', () => {
  const rules = scenes.rules;
  const sim = scenes.devices.find((d) => d.id === 'sim-climate');
  assert.deepEqual(deviceAttention(sim, rules), { flag: true, reasons: ['rule'], mark: '▲' });
  assert.deepEqual(deviceAttention(scenes.devices.find((d) => d.id === 'door-node'), rules).reasons, ['pending']);
  assert.deepEqual(deviceAttention(scenes.devices.find((d) => d.id === 'garden-pi'), rules).reasons, ['offline']);
  assert.equal(deviceAttention(scenes.devices.find((d) => d.id === 'bench-board'), rules).flag, false);
  assert.deepEqual(scenes.devices.map(transportBadge), ['usb', 'sim', 'ssh', 'net']);
  const studio = scenes.contexts[0];
  assert.deepEqual(contextState(studio, scenes.summaries.studio, rules), { triggered: true, members: 2, online: 2, mark: '▲' });
  assert.equal(contextState(scenes.contexts[1], null, rules).members, 1);
});

// ---- the drawer ------------------------------------------------------------------------------------------------

function mounted(answers) {
  const env = makeCtx({ 'serial.read': { lines: [], next_seq: 0 }, ...answers });
  env.ctx.store.notify('serial.ports_changed', { ports: [ACM0, USB0, ACM1] });
  env.ctx.store.notify('serial.line', { port: ACM0.port, lines: [...lines(ACM0.port), { seq: 999, ts: NOW, dir: 'rx', text: HOSTILE }] });
  const serial = mountSerial(env.ctx);
  return { ...env, serial, pane: env.ctx.el('pane-serial') };
}
const portLi = (pane, port) => find(pane, (e) => e.tagName === 'LI' && e.dataset.port === port);
const btn = (root, text) => find(root, (e) => e.tagName === 'BUTTON' && e.textContent === text);

test('port cards are one line until unfolded; each has one main action for its state', () => {
  const { pane, serial } = mounted();
  for (const p of [ACM0, USB0, ACM1]) assert.ok(!find(portLi(pane, p.port), (e) => e.className === 'pc-detail'), `${p.port} starts folded`);
  assert.ok(portLi(pane, ACM1.port).textContent.includes(en['serial.which_short']));
  assert.ok(portLi(pane, ACM0.port).textContent.includes('ESP32S3 Dev Module'));
  const main = (p) => find(portLi(pane, p.port), (e) => e.className.includes('pc-main')).textContent;
  assert.deepEqual([main(ACM0), main(USB0), main(ACM1)], [en['serial.close'], en['serial.allow_short'], en['serial.open']]);
  // Unfolded: adapter, USB id, by-id, the board question, the port's actions.
  serial.select(ACM1.port, { expand: true });
  const li = portLi(pane, ACM1.port);
  for (const text of ['303a:1001', ACM1.usb.by_id, en['serial.which_title'], 'Use ESP32S3 Dev Module', en['serial.make_device'], en['serial.flash']]) assert.ok(li.textContent.includes(text), text);
  // "Close port" exists once: the open port's main action.
  serial.select(ACM0.port, { expand: true });
  assert.equal(findAll(pane, (e) => e.tagName === 'BUTTON' && e.textContent === en['serial.close']).length, 1);
});

test('keyboard on a card: → unfolds, ← and Esc fold, ↓ moves to the next port, O opens or closes', async () => {
  const { pane, serial, calls } = mounted({ 'serial.open': { port: { ...ACM1, state: 'monitor', baud: 115200 } } });
  const head = (port) => find(portLi(pane, port), (e) => e.className === 'pc-head');
  fire(head(ACM1.port), 'keydown', { key: 'ArrowRight' });
  assert.equal(serial.isExpanded(ACM1.port), true);
  fire(head(ACM1.port), 'keydown', { key: 'ArrowLeft' });
  assert.equal(serial.isExpanded(ACM1.port), false);
  fire(head(ACM1.port), 'keydown', { key: 'ArrowRight' });
  fire(head(ACM1.port), 'keydown', { key: 'Escape' });
  assert.equal(serial.isExpanded(ACM1.port), false);
  fire(head(ACM0.port), 'keydown', { key: 'ArrowDown' });
  assert.equal(serial.selected(), USB0.port);
  fire(head(ACM1.port), 'keydown', { key: 'o' });
  await tick();
  assert.deepEqual(calls.find((c) => c.method === 'serial.open').params, { port: ACM1.port, baud: 115200, reset: false, line_ending: 'lf' });
});

test('the log sets line kinds apart, keeps hostile text literal, and highlights filter matches as text', () => {
  const { pane, ctx } = mounted();
  const log = find(pane, (e) => e.tagName === 'PRE');
  const kinds = new Set(log.children.map((ln) => ln.className.split(' ')[1]));
  for (const k of ['rx', 'data', 'tx', 'info', 'error']) assert.ok(kinds.has(k), k);
  assert.ok(log.textContent.includes(HOSTILE));
  assert.ok(!log.all().some((e) => ['IMG', 'B', 'SCRIPT'].includes(e.tagName)));
  assert.ok(log.textContent.includes('— released for upload —'));
  // Times are on by default.
  assert.ok(find(log, (e) => e.className === 'ts'));
  const filter = find(pane, (e) => e.tagName === 'INPUT' && e.getAttribute('type') === 'search');
  filter.value = 'B>BOLD';
  fire(filter, 'input');
  const log2 = find(ctx.el('pane-serial'), (e) => e.tagName === 'PRE');
  assert.equal(log2.children.length, 1);
  const marks = findAll(log2, (e) => e.tagName === 'MARK');
  assert.deepEqual(marks.map((m) => m.textContent), ['b>bold']);
  assert.ok(pane.textContent.includes('1 matching'));
});

test('pause freezes the view while lines keep arriving; resume shows them', () => {
  const { pane, ctx } = mounted();
  const before = find(pane, (e) => e.tagName === 'PRE').children.length;
  fire(btn(pane, en['serial.pause']), 'click');
  ctx.store.notify('serial.line', { port: ACM0.port, lines: [{ seq: 1000, ts: NOW + 1, dir: 'rx', text: 'temp=30' }, { seq: 1001, ts: NOW + 2, dir: 'rx', text: 'temp=31' }] });
  const pre = () => find(ctx.el('pane-serial'), (e) => e.tagName === 'PRE');
  assert.equal(pre().children.length, before);
  assert.ok(btn(ctx.el('pane-serial'), 'Resume (2 new)'));
  fire(btn(ctx.el('pane-serial'), 'Resume (2 new)'), 'click');
  assert.equal(pre().children.length, before + 2);
});

test('sending: a person typing is the approval; the ending is appended; ↑ brings it back; a chip sends it again', async () => {
  const { pane, acts, storage } = mounted();
  const input = find(pane, (e) => e.tagName === 'INPUT' && e.className === 'send-input');
  const form = find(pane, (e) => e.tagName === 'FORM' && e.className === 'mon-send');
  input.value = 'status';
  for (const fn of form.listeners.get('submit')) await fn({ preventDefault() {} });
  assert.deepEqual(acts.at(-1), { method: 'serial.write', params: { port: ACM0.port, data: 'status\n', newline: false } });
  assert.equal(input.value, '');
  assert.deepEqual(JSON.parse(storage.get('twinlet.serial.history')), ['status']);
  input.setSelectionRange = () => {};
  fire(input, 'keydown', { key: 'ArrowUp' });
  assert.equal(input.value, 'status');
  fire(input, 'keydown', { key: 'ArrowDown' });
  assert.equal(input.value, '');
  const chip = find(pane, (e) => e.tagName === 'BUTTON' && e.className.includes('chip-btn'));
  assert.equal(chip.textContent, 'status');
  fire(chip, 'click');
  await tick();
  assert.equal(acts.filter((a) => a.method === 'serial.write').length, 2);
});

test('status bar, live values and empty states speak plainly', () => {
  const { pane, serial, ctx } = mounted();
  const bar = find(pane, (e) => e.className === 'status-bar');
  for (const text of ['115200 baud', `${lines(ACM0.port).length + 1} lines`, 'lines/s', 'last line']) assert.ok(bar.textContent.includes(text), text);
  const live = find(pane, (e) => e.tagName === 'ASIDE');
  assert.ok(live.textContent.includes('temp') && live.textContent.includes('light'));
  assert.ok(find(live, (e) => e.tagName.toLowerCase() === 'polyline'));
  serial.select(ACM1.port);
  assert.ok(ctx.el('pane-serial').textContent.includes(en['serial.closed_title']));
  serial.select(USB0.port);
  assert.ok(ctx.el('pane-serial').textContent.includes(en['serial.denied_title']));
  ctx.store.update(['ports'], (st) => st.ports.clear());
  assert.ok(ctx.el('pane-serial').textContent.includes(en['serial.none_title']));
  assert.ok(ctx.el('pane-serial').textContent.includes(en['serial.none_hint']));
});

test('Restart the board reopens with a reset pulse, through the approval path, and says so in plain words', async () => {
  const { pane, serial, calls, acts } = mounted({ 'serial.open': { port: { ...ACM0 } } });
  serial.select(ACM0.port, { expand: true });
  assert.ok(pane.textContent.includes(en['serial.restart_hint']));
  fire(btn(pane, en['serial.restart']), 'click');
  await tick();
  assert.equal(acts.find((c) => c.method === 'serial.open').params.reset, true, 'a restart (DTR/RTS) goes through approvals.act');
  assert.equal(calls.some((c) => c.method === 'serial.open' && c.params.reset), false, 'never straight to the daemon');
});

test('a device\'s own Settings (speed, line ending, restart on open) are used when the monitor opens its port; a restart asks first', async () => {
  const env = makeCtx({ 'serial.read': { lines: [], next_seq: 0 }, 'serial.open': { port: { ...ACM1, state: 'monitor' } } });
  env.ctx.store.update(['devices'], (st) => st.devices.set('uno', { id: 'uno', name: 'Uno', transport: { type: 'serial', port: ACM1.port, baud: 57600 } }));
  env.storage.set('twinlet.devices.prefs', JSON.stringify({ uno: { line_ending: 'crlf', auto_open: false, reset_on_open: true, timestamps: true } }));
  env.ctx.store.notify('serial.ports_changed', { ports: [ACM0, USB0, ACM1] });
  const serial = mountSerial(env.ctx);
  const head = find(env.ctx.el('pane-serial'), (e) => e.dataset?.port === ACM1.port).all().find((e) => e.className === 'pc-head');
  fire(head, 'keydown', { key: 'o' });
  await tick();
  assert.equal(serial.isOpen(ACM1.port) !== undefined, true);
  assert.deepEqual(env.acts.find((c) => c.method === 'serial.open')?.params, { port: ACM1.port, baud: 57600, reset: true, line_ending: 'crlf' });
  assert.equal(env.calls.some((c) => c.method === 'serial.open'), false, 'never straight to the daemon when it restarts the board');
});

// ---- the device list -------------------------------------------------------------------------------------------

function sidebarCtx() {
  const env = makeCtx();
  const { ctx } = env;
  ctx.store.update(['devices', 'telemetry', 'contexts', 'summaries', 'rules'], (st) => {
    for (const { last_seen_dt: dt, ...d } of scenes.devices) st.devices.set(d.id, { ...d, last_seen: NOW + dt });
    for (const smp of scenes.samples) {
      if (!st.latest.has(smp.device_id)) st.latest.set(smp.device_id, new Map());
      st.latest.get(smp.device_id).set(smp.metric, { value: smp.value, ts: NOW + smp.dt });
    }
    st.contexts = new Map(scenes.contexts.map((c) => [c.id, c]));
    st.summaries = new Map(Object.entries(scenes.summaries));
    st.rules = new Map(scenes.rules.map((r) => [r.id, r]));
  });
  const sidebar = mountSidebar(ctx);
  return { ...env, sidebar };
}
const devLi = (ctx, id) => find(ctx.el('device-list'), (e) => e.tagName === 'LI' && e.dataset.id === id);

test('rail rows are one line and never unfold; attention stays visible on the row', () => {
  const { ctx } = sidebarCtx();
  const list = ctx.el('device-list');
  assert.equal(findAll(list, (e) => e.className === 'row-detail').length, 0);
  assert.ok(devLi(ctx, 'sim-climate').className.includes('attn-rule'));
  assert.equal(find(devLi(ctx, 'sim-climate'), (e) => e.className === 'mark').textContent, '▲');
  assert.ok(devLi(ctx, 'door-node').className.includes('attn-pending'));
  assert.ok(devLi(ctx, 'garden-pi').className.includes('attn-offline'));
  assert.ok(devLi(ctx, 'bench-board').textContent.includes('21.4 C'), 'one key value');
  assert.match(find(devLi(ctx, 'bench-board'), (e) => e.className === 'row-head').getAttribute('aria-label'), /temp 21.4 C/, 'the metric is named for screen readers');
  const head = find(devLi(ctx, 'sim-climate'), (e) => e.className === 'row-head');
  assert.match(head.getAttribute('aria-label'), /rule triggered/);
  assert.equal(head.getAttribute('aria-expanded'), null, 'nothing to unfold');
  assert.equal(head.getAttribute('role'), 'option');
});

test('a click selects the row (the inspector opens there); the row itself stays one line', () => {
  const { ctx } = sidebarCtx();
  fire(find(devLi(ctx, 'bench-board'), (e) => e.className === 'row-head'), 'click');
  assert.deepEqual(ctx.store.state.selection, { kind: 'device', id: 'bench-board' });
  const li = devLi(ctx, 'bench-board');
  assert.ok(li.className.includes('selected'));
  for (const text of ['esp32:esp32:esp32s3', '/dev/ttyACM0', en['insp.place'], en['insp.open_serial']]) assert.ok(!li.textContent.includes(text), `no "${text}" in the row`);
  assert.equal(find(li, (e) => e.className === 'row-head').getAttribute('aria-selected'), 'true');
});

test('↓ ↑ Home End move the selection through the shown list; Enter hands the focus to the inspector', () => {
  const { ctx } = sidebarCtx();
  let focused = 0;
  ctx.inspector = { focus: () => { focused++; } };
  const head = (id) => find(devLi(ctx, id), (e) => e.className === 'row-head');
  const first = ctx.el('device-list').children[0].dataset.id;
  fire(head(first), 'click');
  fire(head(first), 'keydown', { key: 'ArrowDown' });
  const second = ctx.el('device-list').children[1].dataset.id;
  assert.equal(ctx.store.state.selection.id, second);
  fire(head(second), 'keydown', { key: 'End' });
  const last = ctx.el('device-list').children.at(-1).dataset.id;
  assert.equal(ctx.store.state.selection.id, last);
  fire(head(last), 'keydown', { key: 'Home' });
  assert.equal(ctx.store.state.selection.id, first);
  fire(head(first), 'keydown', { key: 'Enter' });
  assert.equal(focused, 1);
});

test('two lists, one at a time: tabs with counts; selecting a context shows its list; the tab is remembered', () => {
  const { ctx, sidebar, storage } = sidebarCtx();
  assert.equal(ctx.el('device-count').textContent, String(scenes.devices.length));
  assert.equal(ctx.el('context-count').textContent, String(scenes.contexts.length));
  assert.equal(ctx.el('rail-contexts').hidden, true);
  assert.equal(ctx.el('rail-tab-devices').getAttribute('aria-selected'), 'true');
  sidebar.setTab('contexts');
  assert.equal(ctx.el('rail-devices').hidden, true);
  assert.equal(ctx.el('rail-contexts').hidden, false);
  assert.equal(JSON.parse(storage.get('twinlet.rail')).tab, 'contexts');
  const studio = find(ctx.el('context-list'), (e) => e.tagName === 'LI' && e.dataset.id === 'studio');
  assert.ok(studio.className.includes('triggered'));
  assert.ok(!studio.textContent.includes('Bench board'), 'members are in the inspector, not the row');
  sidebar.setTab('devices');
  ctx.select({ kind: 'context', id: 'studio' });
  assert.equal(sidebar.tab(), 'contexts', 'selecting a context (on the map too) shows the Contexts list');
});

test('filter chips: All, Online, Alerts, Real, Simulated, one at a time, with counts; remembered', () => {
  const { ctx, sidebar, storage } = sidebarCtx();
  const chips = ctx.el('rail-chips');
  assert.deepEqual(chips.children.map((c) => c.dataset.chip), ['all', 'online', 'alerts', 'real', 'simulated']);
  const ids = () => ctx.el('device-list').children.map((li) => li.dataset.id).sort();
  fire(find(chips, (e) => e.dataset.chip === 'simulated'), 'click');
  assert.deepEqual(ids(), scenes.devices.filter((d) => d.simulated).map((d) => d.id).sort());
  assert.equal(JSON.parse(storage.get('twinlet.rail')).chip, 'simulated');
  fire(find(chips, (e) => e.dataset.chip === 'alerts'), 'click');
  assert.ok(ids().includes('sim-climate') && ids().includes('door-node') && !ids().includes('garden-pi'), 'alerts: a triggered rule or waiting for approval');
  // Clicking the active chip again shows all.
  fire(find(chips, (e) => e.dataset.chip === 'alerts'), 'click');
  assert.equal(sidebar.chip(), 'all');
  assert.equal(ids().length, scenes.devices.length);
  // Nothing passes: the empty state says so and offers to show all.
  sidebar.setChip('online');
  ctx.el('filter').value = 'zzz-nothing';
  for (const fn of ctx.el('filter').listeners.get('input')) fn({});
  assert.equal(ctx.el('device-empty').hidden, false);
  assert.ok(ctx.el('device-empty').textContent.includes(en['side.show_all']));
});

test('an empty workspace: the list says what to do and offers the one action', () => {
  const env = makeCtx();
  let ran = null;
  env.ctx.actions = { run: (id) => { ran = id; } };
  mountSidebar(env.ctx);
  const empty = env.ctx.el('device-empty');
  assert.equal(empty.hidden, false);
  assert.ok(empty.textContent.includes(en['side.no_devices']));
  fire(find(empty, (e) => e.tagName === 'BUTTON' && e.className === 'primary'), 'click');
  assert.equal(ran, 'sim.new');
});
