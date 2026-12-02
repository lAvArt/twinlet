// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Third UI pass: command controls from argument types and friendly failures, context membership and the picker,
// which device runs which sketch, the no-personal-data diagnostics, dismissible dialogs, and the sidebar keeping its
// place across telemetry repaints.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { argControls, commandDone, commandKind, commandProblem, readArgs, rememberArgs, suggestionsFromText } from '../lib/commands.js';
import { dataFolderFrom, diagnosticsText, redact, userFromPath } from '../lib/diagnostics.js';
import { h, patch, rerender, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { boardShort, buildBoard, devicesRunning, sketchForDevice, sortSketches } from '../lib/sketches.js';
import { Store } from '../lib/store.js';
import { dismissible, onBackdrop, showDialog } from '../ui/common.js';
import { contextsOfDevice, mountMembership, pickable, resolvedMembers } from '../ui/contexts.js';
import { createCommands } from '../ui/commands.js';
import { mountSidebar } from '../ui/sidebar.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const t = createI18n({ en }, 'en');
const tick = () => new Promise((r) => setTimeout(r, 0));

// The owner's ESP32-C6 cue-light sketch declares exactly these.
const CUE = { name: 'cue', args: { name: 'string' } };
const BRIGHT = { name: 'brightness', args: { percent: 'int' } };
const LED = { name: 'led', args: { on: 'bool' } };
const IDENT = { name: 'identify' };
const BENCH = { id: 'bench-board', name: 'Bench board', kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32c6', transport: { type: 'serial', port: '/dev/ttyACM0' }, status: 'online', metrics: [{ key: 'cue', kind: 'string' }, { key: 'led', kind: 'boolean' }], commands: [CUE, BRIGHT, LED, IDENT], firmware: { name: 'cue-light', ver: '0.1.0', build: 'e7a8bc2b3381' }, created_at: 1 };

// ---- commands ------------------------------------------------------------------------------------------------

test('controls follow the declared argument types', () => {
  assert.equal(commandKind(IDENT), 'button');
  assert.equal(commandKind(LED), 'switch');
  assert.equal(commandKind(CUE), 'form');
  const latest = new Map([['cue', { value: 'heartbeat' }], ['led', { value: true }]]);
  const [cue] = argControls(CUE, latest, { name: ['aurora'] });
  assert.equal(cue.control, 'text');
  assert.deepEqual(cue.suggestions, ['aurora', 'heartbeat'], 'sent before, then the value the device reports');
  const [pct] = argControls(BRIGHT, latest, {});
  assert.deepEqual([pct.control, pct.min, pct.max, pct.step], ['range', 0, 100, 1]);
  const [on] = argControls(LED, latest, {});
  assert.deepEqual([on.control, on.value], ['switch', true], 'the switch shows what the device reported');
});

test('form values are read by type and refused in words before anything is sent', () => {
  assert.deepEqual(readArgs(CUE, { name: ' aurora ' }), { name: 'aurora' });
  assert.deepEqual(readArgs(BRIGHT, { percent: '30' }), { percent: 30 });
  assert.deepEqual(readArgs(LED, { on: true }), { on: true });
  assert.throws(() => readArgs(CUE, { name: '' }), (e) => e.arg === 'name' && e.why === 'string');
  assert.throws(() => readArgs(BRIGHT, { percent: '3.5' }), (e) => e.why === 'int');
  assert.deepEqual(rememberArgs({ name: ['ok'] }, { name: 'aurora', on: true }), { name: ['aurora', 'ok'] });
});

test('failures say what happened and what to do next; the code is kept for the details line', () => {
  const offline = commandProblem({ code: 'DEVICE_OFFLINE', message: 'raw' }, t, { device: BENCH, cmd: IDENT });
  assert.match(offline.title, /Bench board is not connected/);
  assert.match(offline.next, /USB cable/);
  assert.equal(offline.code, 'DEVICE_OFFLINE');
  const said = 'unknown cue; try heartbeat, breathe, aurora, rainbow, alert, ok, identify or off';
  const no = commandProblem({ code: 'COMMAND_REJECTED', details: { device_message: said } }, t, { device: BENCH, cmd: CUE });
  assert.match(no.title, /Bench board said no: unknown cue/);
  assert.deepEqual(no.suggestions, ['heartbeat', 'breathe', 'aurora', 'rainbow', 'alert', 'ok', 'identify', 'off']);
  assert.match(commandProblem({ code: 'COMMAND_TIMEOUT' }, t, { device: BENCH, cmd: CUE }).next, /may or may not have run/);
  assert.match(commandProblem({ code: 'WHATEVER', message: 'x' }, t, { device: BENCH, cmd: CUE }).title, /did not reach Bench board/);
  assert.deepEqual(suggestionsFromText('argument on must be bool'), []);
  assert.equal(commandDone({ elapsed_ms: 84, result: { led: true } }, t), 'Done in 84 ms · led on');
});

function cmdCtx(act) {
  const doc = createDocument();
  const store = new Store();
  store.state.devices.set(BENCH.id, BENCH);
  const ctx = { doc, win: {}, t, store, h: (...a) => h(doc, ...a), s: (...a) => svg(doc, ...a), approvals: { act, reopen() {} }, toaster: { toast() {}, error() {} } };
  return ctx;
}
const findAll = (root, pred) => root.all().filter(pred);
const find = (root, pred) => root.all().find(pred);
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el, ...ev }); };

test('the inspector sends what the controls say, shows "Waiting for your approval…", then the result', async () => {
  const sent = [];
  let release;
  const ctx = cmdCtx((method, params, { onWaiting } = {}) => {
    sent.push(params);
    if (params.name === 'led') { onWaiting?.({ id: 'ap_x' }); return new Promise((r) => { release = () => r({ command_id: 'c1', ok: true, result: { led: true }, elapsed_ms: 40 }); }); }
    if (params.name === 'cue' && params.args.name === 'nope') return Promise.reject(Object.assign(new Error('x'), { code: 'COMMAND_REJECTED', details: { device_message: 'unknown cue; try heartbeat, breathe or off' } }));
    return Promise.resolve({ command_id: 'c2', ok: true, elapsed_ms: 12 });
  });
  const root = ctx.doc.make('insp');
  const cmds = createCommands(ctx, () => patch(root, cmds.list(ctx.store.state.devices.get('bench-board'))));
  patch(root, cmds.list(BENCH));
  // Every command is listed; the one with a form is folded until asked for.
  assert.equal(find(root, (e) => e.dataset.fk === 'cmdrow:bench-board:cue').getAttribute('open'), null);
  // identify: no arguments, a plain button
  fire(find(root, (e) => e.dataset.fk === 'cmd:bench-board:identify'), 'click');
  await tick();
  assert.deepEqual(sent.at(-1), { device_id: 'bench-board', name: 'identify', args: {} });
  assert.match(find(root, (e) => e.dataset.fk === 'cmd-status:bench-board:identify').textContent, /Done in 12 ms/);
  // led: the switch sends the other state and says it waits for approval
  fire(find(root, (e) => e.dataset.fk === 'cmd:bench-board:led'), 'click');
  await tick();
  assert.deepEqual(sent.at(-1).args, { on: true });
  assert.match(find(root, (e) => e.dataset.fk === 'cmd-status:bench-board:led').textContent, /Waiting for your approval/);
  release();
  await tick(); await tick();
  assert.match(find(root, (e) => e.dataset.fk === 'cmd-status:bench-board:led').textContent, /Done in 40 ms · led on/);
  // cue: an empty value is refused in words, a refusal teaches suggestions, a suggestion sends at once
  const form = find(root, (e) => e.dataset.fk === 'cmdform:bench-board:cue');
  fire(form, 'submit');
  assert.match(find(root, (e) => e.dataset.fk === 'cmd-status:bench-board:cue').textContent, /Type a value for name/);
  find(form, (e) => e.dataset.fk === 'arg:bench-board:cue:name').value = 'nope';
  fire(form, 'submit');
  await tick(); await tick();
  const st = find(root, (e) => e.dataset.fk === 'cmd-status:bench-board:cue');
  assert.match(st.textContent, /said no: unknown cue/);
  const chip = find(st, (e) => e.tagName === 'BUTTON' && e.textContent === 'breathe');
  fire(chip, 'click');
  await tick(); await tick();
  assert.deepEqual(sent.at(-1).args, { name: 'breathe' });
  // brightness: a whole number from the field
  const bform = find(root, (e) => e.dataset.fk === 'cmdform:bench-board:brightness');
  find(bform, (e) => e.dataset.fk === 'arg:bench-board:brightness:percent').value = '30';
  fire(bform, 'submit');
  await tick();
  assert.deepEqual(sent.at(-1).args, { percent: 30 });
});

// ---- contexts ------------------------------------------------------------------------------------------------

const CTXS = [
  { id: 'studio', name: 'Studio', members: [{ device_id: 'bench-board' }], auto_include: true, footprint: null, created_at: 1 },
  { id: 'garden', name: 'Garden', members: [], auto_include: true, footprint: null, created_at: 1 },
];

test('members come from context.show (assigned and inside), else from the assigned list', () => {
  assert.deepEqual(resolvedMembers(CTXS[0], null), [{ device_id: 'bench-board', via: 'assigned', status: null }]);
  assert.deepEqual(resolvedMembers({ members: ['a'] }, null)[0].device_id, 'a', 'plain ids are tolerated');
  const shown = new Map([['garden', [{ device_id: 'sim-1', via: 'inside', status: 'online' }]]]);
  assert.deepEqual(contextsOfDevice('bench-board', CTXS, shown), [{ id: 'studio', name: 'Studio', via: 'assigned' }]);
  assert.deepEqual(contextsOfDevice('sim-1', CTXS, shown), [{ id: 'garden', name: 'Garden', via: 'inside' }]);
  const devs = [BENCH, { id: 'sim-1', name: 'Climate', tags: ['air'] }, { id: 'pi', name: 'Garden Pi' }];
  assert.deepEqual(pickable(devs, [{ device_id: 'bench-board' }]).map((d) => d.id), ['sim-1', 'pi']);
  assert.deepEqual(pickable(devs, [], 'air').map((d) => d.id), ['sim-1'], 'search looks at tags too');
});

function memberCtx() {
  const doc = createDocument();
  for (const id of ['device-list', 'context-list', 'device-empty', 'context-empty', 'device-count', 'context-count', 'filter', 'sidebar']) doc.make(id);
  const store = new Store();
  store.state.devices.set(BENCH.id, BENCH);
  store.state.devices.set('sim-1', { id: 'sim-1', name: 'Climate', kind: 'sim', simulated: true, status: 'online', metrics: [], commands: [], position: null, created_at: 1 });
  store.state.contexts = new Map(CTXS.map((c) => [c.id, c]));
  const calls = [];
  const answers = {
    'context.show': (p) => ({ context: store.state.contexts.get(p.context_id), devices: (store.state.contexts.get(p.context_id).members || []).map((m) => ({ device_id: m.device_id, via: 'assigned', status: 'online' })), rules: [] }),
    'context.assign': (p) => { const c = store.state.contexts.get(p.context_id); return { context: { ...c, members: [...c.members, ...p.members] } }; },
    'context.unassign': (p) => { const c = store.state.contexts.get(p.context_id); return { context: { ...c, members: c.members.filter((m) => !p.device_ids.includes(m.device_id)) } }; },
  };
  const toasts = [];
  const ctx = {
    doc, win: {}, t, store, h: (...a) => h(doc, ...a), el: (id) => doc.getElementById(id), select(sel) { ctx.selected = sel; }, fly() {},
    rpc: { call: async (m, p) => { calls.push({ m, p }); return answers[m](p); } },
    toaster: { toast: (x) => toasts.push(x), error: (e) => { throw e; } },
  };
  return { ctx, calls, toasts, doc };
}

test('a context lists its devices with values; Add devices… picks several; × takes one out', async () => {
  const { ctx, calls, doc } = memberCtx();
  const m = mountMembership(ctx);
  await m.loadAll();
  const box = doc.make('insp');
  const paint = () => patch(box, [m.membersSection(ctx.store.state.contexts.get('studio'))]);
  paint();
  assert.equal(find(box, (e) => e.className === 'member-list').children.length, 1);
  assert.match(box.textContent, /Bench board/);
  fire(find(box, (e) => e.dataset.fk === 'member:studio:bench-board'), 'click');
  assert.deepEqual(ctx.selected, { kind: 'device', id: 'bench-board' });
  // The picker offers only devices not in it yet; Climate has no position and can still be added.
  const dlg = m.openPicker('studio');
  const rows = findAll(dlg, (e) => e.tagName === 'INPUT' && e.getAttribute('type') === 'checkbox');
  assert.deepEqual(rows.map((r) => r.value), ['sim-1']);
  assert.match(dlg.textContent, /not on the map/);
  rows[0].checked = true;
  fire(rows[0], 'change');
  const go = find(dlg, (e) => e.id === 'pick-submit');
  assert.equal(go.textContent, 'Add 1');
  dlg.close = () => { dlg.open = false; };
  fire(go, 'click');
  await tick(); await tick(); await tick();
  assert.deepEqual(calls.find((c) => c.m === 'context.assign').p, { context_id: 'studio', members: [{ device_id: 'sim-1' }] });
  paint();
  assert.equal(find(box, (e) => e.className === 'member-list').children.length, 2);
  fire(find(box, (e) => e.dataset.fk === 'member-remove:studio:sim-1'), 'click');
  await tick(); await tick();
  assert.deepEqual(calls.find((c) => c.m === 'context.unassign').p, { context_id: 'studio', device_ids: ['sim-1'] });
  // A device's own section lists its contexts and offers the others.
  patch(box, [m.deviceContextsSection(BENCH)]);
  assert.match(box.textContent, /Studio/);
  assert.ok(find(box, (e) => e.id === 'device-context-add'));
});

// ---- the sidebar keeps its place -------------------------------------------------------------------------------

test('telemetry repaints patch the device rows in place: scroll position, focus and the selection survive', async () => {
  const { ctx, doc } = memberCtx();
  doc.make('rail-devices');
  ctx.select = (sel) => ctx.store.update(['selection'], (st) => { st.selection = sel; });
  ctx.win = { localStorage: { getItem: () => null, setItem() {} }, setTimeout: (f) => setTimeout(f, 0), clearTimeout };
  for (let i = 0; i < 15; i++) ctx.store.state.devices.set(`d${i}`, { id: `d${i}`, name: `Device ${String(i).padStart(2, '0')}`, kind: 'sim', simulated: true, status: 'online', metrics: [{ key: 'temp', unit: 'C' }], commands: [], created_at: 1 });
  const sidebar = mountSidebar(ctx);
  const list = doc.getElementById('device-list');
  const scroller = doc.getElementById('rail-devices');
  ctx.select({ kind: 'device', id: 'd7' });
  const li = find(list, (e) => e.dataset.fk === 'li:device:d7');
  const head = find(li, (e) => e.dataset.fk === 'device:d7:head');
  head.focus();
  scroller.scrollTop = 400;
  ctx.store.update(['telemetry'], (st) => { for (let i = 0; i < 15; i++) st.latest.set(`d${i}`, new Map([['temp', { value: 20 + i, ts: Date.now() }]])); });
  sidebar.render();
  assert.equal(find(list, (e) => e.dataset.fk === 'li:device:d7'), li, 'the same row element');
  assert.equal(doc.activeElement, head, 'focus stays on the same button');
  assert.equal(scroller.scrollTop, 400);
  assert.ok(li.className.includes('selected'), 'still selected');
  assert.match(li.textContent, /temp 27 C/);
});

// ---- sketches --------------------------------------------------------------------------------------------------

test('a sketch made from the command line is listed with the board it was built for and the device it runs on', () => {
  // The owner's sketch.json: board null, last build for the C6.
  const blink = { id: 'blink', kind: 'arduino', board: null, template: 'blink-report', files: [], dir: '/x/sketches/blink', last_build: { ok: true, at: 1, board: 'esp32:esp32:esp32c6', build: 'e7a8bc2b3381' } };
  const other = { id: 'other', kind: 'arduino', board: null, files: [], dir: '/x/sketches/other', last_build: null };
  assert.deepEqual(devicesRunning(blink, [BENCH]), [{ id: 'bench-board', name: 'Bench board', how: 'build' }]);
  assert.deepEqual(devicesRunning(blink, [{ ...BENCH, firmware: { name: 'x', ver: '1', sketch_id: 'blink' } }])[0].how, 'flashed');
  assert.equal(sketchForDevice(BENCH, [other, blink]), blink);
  assert.equal(buildBoard({ board: null }, blink), 'esp32:esp32:esp32c6', 'no target: the board of the last build');
  assert.equal(boardShort('esp32:esp32:esp32c6'), 'esp32c6');
  assert.deepEqual(sortSketches([other, blink], [BENCH]).map((s) => s.id), ['blink', 'other']);
});

// ---- diagnostics without personal data -------------------------------------------------------------------------

test('redact removes home folders, user and host names, addresses, MACs, serial numbers, tokens and e-mail', () => {
  const r = redact('data /home/ana/.local/share/twinlet at http://127.0.0.1:4000/?s=abcdef123 lan 192.168.1.20 mac aa:bb:cc:dd:ee:ff serial: 5A3F0012 key Zm9vYmFyYmF6cXV4cXV1eHF1dXhxdXV4cXV1eA user ana on ana-laptop mail ana@example.invalid', { user: 'ana', host: 'ana-laptop' });
  for (const bad of ['/home/ana', 'abcdef123', '192.168.1.20', 'aa:bb:cc', '5A3F0012', 'Zm9vYmFy', 'ana-laptop', 'ana@']) assert.ok(!r.text.includes(bad), bad);
  assert.ok(r.text.includes('127.0.0.1'), 'loopback stays');
  assert.deepEqual(r.removed, ['path', 'user', 'host', 'address', 'mac', 'serial', 'token', 'email']);
  assert.equal(userFromPath('/home/ana/.local/share/twinlet/sketches/blink'), 'ana');
  assert.equal(dataFolderFrom('/home/ana/.local/share/twinlet/sketches/blink'), '/home/ana/.local/share/twinlet');
});

test('the diagnostics text has the facts and says what was left out', () => {
  const d = diagnosticsText({ studio: '0.1.0', contracts: 1, conn: 'open', address: 'http://127.0.0.1:4000', dataDir: '/home/ana/.local/share/twinlet', user: 'ana',
    status: { version: '0.1.0', contracts_version: 1, approval_mode: 'desktop', link: { lan: true, addresses: ['192.168.1.20'] }, counts: { devices: 2 }, attention: ['Board on /dev/ttyACM0 (serial 5A3F) needs access'] },
    settings: { approval_mode: 'desktop', network: false, rendering: 'auto' }, toolchain: { arduino_cli: { path: '/home/ana/bin/arduino-cli', version: '1.2.0' }, platforms: [{ id: 'esp32:esp32', version: '3.0.0' }] } }, t);
  assert.match(d.text, /runtime 0\.1\.0/);
  assert.match(d.text, /arduino-cli: 1\.2\.0/);
  assert.match(d.text, /internet features: off/);
  assert.ok(!/ana|192\.168/.test(d.text.replace(/Left out:.*/s, '')), d.text);
  assert.match(d.text, /Left out: device and port names/);
});

// ---- dialogs ---------------------------------------------------------------------------------------------------

function fakeDialog(doc) {
  const dlg = doc.make('dlg', 'dialog');
  dlg.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 400 });
  dlg.showModal = () => { dlg.open = true; };
  dlg.close = () => { dlg.open = false; for (const fn of dlg.listeners.get('close') || []) fn({}); };
  return dlg;
}

test('dialogs close on a backdrop click (not after a drag from inside), and the focus returns to the opener', () => {
  const doc = createDocument();
  const dlg = fakeDialog(doc);
  const opener = doc.make('opener', 'button');
  opener.focus();
  const ctx = { doc, h: (...a) => h(doc, ...a), t };
  showDialog(ctx, dlg);
  assert.equal(dlg.open, true);
  assert.equal(onBackdrop(dlg, { target: dlg, clientX: 20, clientY: 20 }), true);
  assert.equal(onBackdrop(dlg, { target: dlg, clientX: 200, clientY: 200 }), false, 'inside the box (padding) is not the backdrop');
  // drag: starts inside, ends outside
  fire(dlg, 'pointerdown', { clientX: 200, clientY: 200 });
  fire(dlg, 'click', { clientX: 20, clientY: 20 });
  assert.equal(dlg.open, true);
  doc.activeElement = dlg;
  fire(dlg, 'pointerdown', { clientX: 20, clientY: 20 });
  fire(dlg, 'click', { clientX: 20, clientY: 20 });
  assert.equal(dlg.open, false);
  assert.equal(doc.activeElement, opener, 'focus back on the opener');
  // A prompt keeps its buttons: no backdrop close.
  const doc2 = createDocument();
  const p = fakeDialog(doc2);
  dismissible(p, { backdrop: false });
  p.showModal();
  fire(p, 'pointerdown', { clientX: 20, clientY: 20 });
  fire(p, 'click', { clientX: 20, clientY: 20 });
  assert.equal(p.open, true);
});

test('rerender is what the views use; it never empties a list just to fill it again', () => {
  const doc = createDocument();
  const ul = doc.make('l', 'ul');
  rerender(ul, () => [h(doc, 'li', { dataset: { key: 'a' }, text: '1' })]);
  const a = ul.children[0];
  let removed = 0;
  const orig = ul.removeChild.bind(ul);
  ul.removeChild = (c) => { removed++; return orig(c); };
  rerender(ul, () => [h(doc, 'li', { dataset: { key: 'a' }, text: '2' })]);
  assert.equal(removed, 0);
  assert.equal(ul.children[0], a);
});
