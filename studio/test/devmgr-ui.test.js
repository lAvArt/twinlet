// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The device manager, its Settings form and the add-a-device wizard (ui/devmgr.js, ui/devsettings.js,
// ui/addwizard.js) on the test DOM, with the real view code and a recording control API: which calls a click makes,
// what the table shows, and that every key the views build at run time is in the catalogue.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COLUMNS, FIELD_APPLY, GROUPS, INTERVAL_PRESETS, KIND_IDS, LINE_ENDINGS, PROTOCOLS, SIGNAL_KINDS, STATUS_CHIPS } from '../lib/devmgr.js';
import { FAMILIES, EXTRA_FAMILIES } from '../lib/boards.js';
import { h, rerender, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { Store, upsertDevice } from '../lib/store.js';
import { createAddWizard } from '../ui/addwizard.js';
import { mountDevMgr } from '../ui/devmgr.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const scenes = JSON.parse(readFileSync(new URL('../../tests/fixtures/ui/scenes.json', import.meta.url)));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const fk = (root, key) => root.all().find((e) => e.dataset?.fk === key);
const fire = (el, type, ev = {}) => { assert.ok(el, `no element for ${type}`); for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el, ...ev }); };
const NOW = Date.now();

function makeCtx({ answers = {}, promptAnswer = null, ports = [] } = {}) {
  const doc = createDocument();
  for (const id of ['devmgr', 'sidebar', 'stage', 'inspector', 'map']) doc.make(id);
  for (const id of ['dlg-wizard', 'dlg-board']) { const d = doc.make(id, 'dialog'); d.open = false; d.close = () => { d.open = false; }; d.showModal = () => { d.open = true; }; }
  const calls = [];
  const acts = [];
  const toasts = [];
  const prompts = [];
  const storage = new Map();
  const store = new Store();
  store.state.conn = 'open';
  store.update(['devices', 'ports', 'contexts'], (st) => {
    for (const { last_seen_dt: dt, ...d } of scenes.devices) upsertDevice(st, { ...d, last_seen: NOW + (dt || 0) });
    for (const p of ports) st.ports.set(p.port, p);
    st.contexts = new Map(scenes.contexts.map((c) => [c.id, c]));
  });
  const members = new Map(); // device id → [{id, name, via}]
  const baud = [];
  const ctx = {
    doc, store, t: createI18n({ en }, 'en'),
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => svg(doc, tag, attrs, ...children),
    clear: (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; },
    el: (id) => doc.getElementById(id),
    rerender,
    win: { localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) }, innerWidth: 1600 },
    rpc: { async call(method, params) { calls.push({ method, params }); const a = answers[method]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(params) : a ?? {}; } },
    toaster: { toast: (x) => toasts.push(x), error: (e) => toasts.push({ error: e }), announce: (x) => toasts.push({ said: x }) },
    approvals: { act: async (method, params) => { acts.push({ method, params }); return { ok: true }; } },
    prompt: async (opts) => { prompts.push(opts); return typeof promptAnswer === 'function' ? promptAnswer(opts) : promptAnswer; },
    membership: {
      contextsOf: (id) => members.get(id) || [],
      async assign(cid, ids) { calls.push({ method: 'context.assign', params: { context_id: cid, ids } }); },
      async unassign(cid, ids) { calls.push({ method: 'context.unassign', params: { context_id: cid, ids } }); },
      loadAll() {}, async load() {},
    },
    inspector: { deviceTab: (d, tab) => [h(doc, 'p', { dataset: { key: 'tab' }, text: `${tab}:${d.id}` })], removeDevice: async () => true },
    serialView: { isOpen: () => false, async open() {}, async close() {}, setBaud: (...a) => baud.push(a), async refresh() {}, async allowAccess() {} },
    select(sel) { store.update(['selection'], (st) => { st.selection = sel; }); },
    fly() {}, drawer: { open() {} }, refresh: {}, mapActions: { place() {} },
  };
  return { ctx, doc, calls, acts, toasts, prompts, storage, baud, members };
}

function mounted(opts) {
  const env = makeCtx(opts);
  const wizard = createAddWizard(env.ctx, { catalogue: () => ({ chips: [], boards: [] }) });
  env.ctx.addWizard = wizard;
  const mgr = mountDevMgr(env.ctx, { wizard });
  return { ...env, mgr, wizard, root: env.ctx.el('devmgr') };
}
const rowIds = (root) => root.all().filter((e) => e.getAttribute?.('role') === 'row' && e.dataset?.id).map((e) => e.dataset.id);

test('the manager opens over the rail, the map and the inspector, lists every device and closes again', async () => {
  const { mgr, root, doc, ctx } = mounted();
  assert.equal(root.hidden, true);
  mgr.show();
  assert.equal(root.hidden, false);
  assert.ok(doc.body.className.includes('mgr-open'));
  for (const id of ['sidebar', 'stage', 'inspector']) assert.equal(ctx.el(id).inert, true, `${id} is inert under the manager`);
  assert.deepEqual(new Set(rowIds(root)), new Set(scenes.devices.map((d) => d.id)));
  const grid = fk(root, 'mgr-grid');
  assert.equal(grid.getAttribute('role'), 'grid');
  assert.equal(grid.getAttribute('aria-rowcount'), String(scenes.devices.length + 1));
  assert.ok(root.textContent.includes(en['dm.col.board']) && root.textContent.includes(en['dm.col.connection']));
  // The pending LAN device is in the Pending band with Approve and Not now.
  assert.ok(fk(root, 'mgr-approve:door-node') && fk(root, 'mgr-notnow:door-node'));
  assert.equal(mgr.key('zoom-in', {}), true, 'map keys do nothing under the manager');
  assert.equal(mgr.key('palette', {}), false, 'the palette still opens');
  assert.equal(await mgr.hide(), true);
  assert.equal(root.hidden, true);
  assert.equal(ctx.el('stage').inert, false);
});

test('search, the status and origin chips and the sort header narrow and order the rows; the view is remembered', async () => {
  const { mgr, root, storage } = mounted();
  mgr.show();
  const q = fk(root, 'mgr-search');
  q.value = 'garden';
  fire(q, 'input');
  await tick(150);
  assert.deepEqual(rowIds(root), ['garden-pi']);
  q.value = '';
  fire(q, 'input');
  await tick(150);
  fire(fk(root, 'mgr-origin:sim'), 'click');
  assert.deepEqual(rowIds(root), ['sim-climate']);
  fire(fk(root, 'mgr-origin:sim'), 'click');
  fire(fk(root, 'mgr-chip:pending'), 'click');
  assert.deepEqual(rowIds(root), ['door-node']);
  fire(fk(root, 'mgr-chip:all'), 'click');
  fire(fk(root, 'mgr-sort:name'), 'click');
  const names = rowIds(root);
  fire(fk(root, 'mgr-sort:name'), 'click');
  assert.deepEqual(rowIds(root), [...names].reverse(), 'a second click reverses the order');
  assert.equal(JSON.parse(storage.get('twinlet.devices.view')).sort, 'name');
  assert.equal(fk(root, 'mgr-head').all().find((e) => e.getAttribute?.('aria-sort') === 'descending')?.className, 'c-name');
});

test('checking rows shows the bulk bar; Tags… adds a tag to each through device.update', async () => {
  const { mgr, root, calls } = mounted({ promptAnswer: { add: 'bench, lights', remove: '' } });
  mgr.show();
  assert.equal(fk(root, 'mgr-bulk-tags'), undefined);
  mgr.check(['bench-board', 'garden-pi']);
  assert.ok(root.textContent.includes(en['dm.selected_n'].replace('%1', '2')));
  fire(fk(root, 'mgr-bulk-tags'), 'click');
  await tick(5);
  const ups = calls.filter((c) => c.method === 'device.update');
  assert.deepEqual(ups.map((c) => c.params.device_id).sort(), ['bench-board', 'garden-pi']);
  for (const u of ups) assert.ok(u.params.tags.includes('bench') && u.params.tags.includes('lights'));
});

test('Remove… on checked rows asks once, then removes each through the approval path', async () => {
  const { mgr, root, acts, prompts } = mounted({ promptAnswer: { keep: 'yes' } });
  mgr.show();
  mgr.check(['garden-pi', 'sim-climate']);
  fire(fk(root, 'mgr-bulk-remove'), 'click');
  await tick(5);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].danger, true);
  assert.deepEqual(acts.map((a) => a.method).sort(), ['device.remove', 'sim.remove']);
  assert.ok(acts.every((a) => a.params.keep_history === true), 'Keep it (Forget) keeps the history');
  assert.ok(!rowIds(root).includes('garden-pi'));
});

test('Approve… on a pending device goes through the approval path with the name typed', async () => {
  const { mgr, root, acts } = mounted({ promptAnswer: { name: 'Front door' } });
  mgr.show();
  fire(fk(root, 'mgr-approve:door-node'), 'click');
  await tick(5);
  assert.deepEqual(acts, [{ method: 'device.approve', params: { device_id: 'door-node', name: 'Front door' } }]);
});

test('the detail pane has the inspector tabs plus Settings and History; History loads 20 events and 20 log lines', async () => {
  const { mgr, root, calls } = mounted({ answers: { 'event.list': { events: [{ id: 'e1', ts: NOW - 1000, type: 'device.online', message: 'up' }] }, 'device.logs': { entries: [{ ts: NOW - 500, device_id: 'bench-board', source: 'link', level: 'warn', msg: 'slow <b>' }] } } });
  mgr.show({ device: 'bench-board', tab: 'commands' });
  assert.deepEqual(root.all().filter((e) => e.getAttribute?.('role') === 'tab').map((e) => e.dataset.fk), ['commands', 'rules', 'contexts', 'details', 'settings', 'history'].map((x) => `mgr-tab:${x}`));
  assert.ok(root.textContent.includes('commands:bench-board'), 'the inspector builds the shared tabs');
  fire(fk(root, 'mgr-tab:history'), 'click');
  await tick(5);
  assert.deepEqual(calls.filter((c) => c.method === 'event.list' || c.method === 'device.logs').map((c) => [c.method, c.params.limit]), [['event.list', 20], ['device.logs', 20]]);
  assert.ok(root.textContent.includes('slow <b>'), 'a log line arrives as text');
});

test('Settings: a change marks the field and the count; a bad name says so in words and keeps Save off; Save sends device.update', async () => {
  const { mgr, root, calls } = mounted({ answers: { 'device.update': (p) => ({ device: { ...scenes.devices[0], name: p.name } }) } });
  mgr.show({ device: 'garden-pi', tab: 'settings' });
  const name = fk(root, 'set-name-garden-pi');
  assert.ok(name, 'the name field is there');
  assert.equal(fk(root, 'set-save:garden-pi').disabled, true, 'nothing to save yet');
  name.value = '';
  fire(name, 'input');
  assert.ok(root.textContent.includes(en['dm.err.name_needed']));
  assert.equal(fk(root, 'set-save:garden-pi').disabled, true, 'Save stays off while a field is wrong');
  name.value = 'Garden Pi 4';
  fire(name, 'input');
  assert.equal(mgr.settings.dirty('garden-pi'), 1);
  assert.ok(root.textContent.includes(en['dm.unsaved'].replace('%1', '1')));
  assert.ok(root.all().some((e) => e.dataset?.key === 'set:name' && e.className.includes('changed')));
  assert.equal(fk(root, 'set-save:garden-pi').disabled, false);
  fire(fk(root, 'set-form:garden-pi'), 'submit');
  await tick(5);
  const up = calls.find((c) => c.method === 'device.update');
  assert.deepEqual(up.params, { device_id: 'garden-pi', name: 'Garden Pi 4' });
  assert.equal(mgr.settings.dirty('garden-pi'), 0);
});

test('Settings: the SSH target can be checked; the LAN group explains pairing; later controls are off and say when', async () => {
  const { mgr, root, calls } = mounted({ answers: { 'ssh.check': { ok: true, python: '3.11', arch: 'aarch64' } } });
  mgr.show({ device: 'garden-pi', tab: 'settings' });
  fire(fk(root, 'set-ssh-check:garden-pi'), 'click');
  await tick(5);
  assert.deepEqual(calls.find((c) => c.method === 'ssh.check').params, { target: scenes.devices.find((d) => d.id === 'garden-pi').transport.target });
  assert.ok(root.textContent.includes('Python 3.11'));
  mgr.show({ device: 'door-node', tab: 'settings' });
  assert.ok(root.textContent.includes(en['dm.pair.pending']));
  assert.ok(root.textContent.includes(en['dm.apply.next']), 'Re-pair waits for the next daemon update');
});

test('Settings: the baud rate of a USB board goes to the device and to the serial monitor', async () => {
  const port = { ...scenes.ports[0] };
  const { mgr, root, calls, baud } = mounted({ ports: [port] });
  const dev = scenes.devices.find((d) => d.id === 'bench-board');
  mgr.show({ device: 'bench-board', tab: 'settings' });
  const sel = fk(root, 'set-baud-bench-board');
  assert.ok(sel, 'the baud list is there');
  assert.ok(sel.all().some((o) => o.tagName === 'OPTGROUP'), 'common speeds first, the rest under Other');
  sel.value = '921600';
  fire(sel, 'change');
  fire(fk(root, 'set-form:bench-board'), 'submit');
  await tick(5);
  const up = calls.find((c) => c.method === 'device.update');
  assert.equal(up.params.transport.baud, 921600);
  assert.equal(up.params.transport.port, dev.transport.port);
  assert.deepEqual(baud[0].slice(0, 2), [dev.transport.port, 921600]);
});

test('the wizard adds a simulator in three steps (sim.create) and a Raspberry Pi after an SSH check (device.add linux/ssh)', async () => {
  const { ctx, calls } = makeCtx({ answers: { 'sim.create': (p) => ({ device: { id: p.id, name: p.name, kind: 'sim', simulated: true, status: 'online', transport: { type: 'tcp' } } }), 'ssh.check': { ok: true, python: '3.11', arch: 'aarch64' }, 'device.add': (p) => ({ device: { ...p, status: 'offline' } }) } });
  const wz = createAddWizard(ctx, { catalogue: () => ({ chips: [], boards: [] }) });
  const dlg = ctx.el('dlg-wizard');
  wz.open('sim');
  assert.equal(dlg.open, true);
  fire(fk(dlg, 'wz-preset:door'), 'click');
  fire(fk(dlg, 'wz-next'), 'click');
  assert.equal(wz.state().step, 2);
  assert.ok(wz.state().id && !ctx.store.state.devices.has(wz.state().id), 'a free id is suggested');
  const nm = fk(dlg, 'wz-name');
  nm.value = 'Back door';
  fire(nm, 'input');
  assert.equal(wz.state().id, 'back-door');
  fire(fk(dlg, 'wz-next'), 'click');
  assert.ok(dlg.textContent.includes('Back door'));
  fire(fk(dlg, 'wz-finish'), 'click');
  await tick(5);
  assert.deepEqual(calls.find((c) => c.method === 'sim.create').params, { preset: 'door', id: 'back-door', name: 'Back door', start: true });
  assert.equal(dlg.open, false);
  assert.ok(ctx.store.state.devices.has('back-door'));

  wz.open('ssh');
  assert.equal(fk(dlg, 'wz-next').disabled, true, 'no target yet');
  const tg = fk(dlg, 'wz-target');
  tg.value = 'pi@shed.local';
  fire(tg, 'input');
  assert.equal(fk(dlg, 'wz-next').disabled, false);
  fire(fk(dlg, 'wz-ssh-check'), 'click');
  await tick(5);
  assert.ok(dlg.textContent.includes('Python 3.11'));
  fire(fk(dlg, 'wz-next'), 'click');
  assert.equal(wz.state().name, 'shed');
  fire(fk(dlg, 'wz-next'), 'click');
  fire(fk(dlg, 'wz-finish'), 'click');
  await tick(5);
  assert.deepEqual(calls.find((c) => c.method === 'device.add').params, { id: 'shed', name: 'shed', kind: 'linux', transport: { type: 'ssh', target: 'pi@shed.local' } });
});

test('the wizard lists USB ports with their likely board and access, and a port without access cannot be chosen', () => {
  const free = { port: '/dev/ttyACM9', state: 'closed', access: 'ok', usb: { vid: '2341', pid: '0043' }, candidates: [{ fqbn: 'arduino:avr:uno', name: 'Arduino Uno' }] };
  const denied = { port: '/dev/ttyUSB7', state: 'closed', access: 'denied', chip: 'CH340' };
  const { ctx } = makeCtx({ ports: [free, denied] });
  const wz = createAddWizard(ctx, { catalogue: () => ({ chips: [], boards: [] }) });
  const dlg = ctx.el('dlg-wizard');
  wz.open('usb');
  assert.ok(dlg.textContent.includes('Arduino Uno (likely)'));
  assert.equal(fk(dlg, 'wz-port:/dev/ttyUSB7').disabled, true);
  assert.ok(fk(dlg, 'wz-allow:/dev/ttyUSB7'), 'Allow access is offered');
  assert.equal(wz.state().port, '/dev/ttyACM9', 'the usable port is picked');
  assert.equal(fk(dlg, 'wz-next').disabled, false);
});

test('every key the manager, the form and the wizard build at run time is in the catalogue', () => {
  const keys = [
    ...COLUMNS.map((c) => `dm.col.${c.id}`), ...KIND_IDS.map((k) => `dm.kind.${k}`), ...[...FAMILIES, ...EXTRA_FAMILIES].map((f) => `dm.family.${f}`),
    ...STATUS_CHIPS.map((c) => `dm.chip.${c}`), 'dm.origin.real', 'dm.origin.sim', ...GROUPS.map((g) => `dm.group.${g}`), ...['usb', 'lan', 'ssh', 'sim', 'none'].map((c) => `dm.connkind.${c}`),
    ...new Set(Object.values(FIELD_APPLY)).values().map((a) => `dm.apply.${a}`), 'dm.apply.now', ...LINE_ENDINGS.map((x) => `dm.ending.${x}`), ...PROTOCOLS.map((x) => `dm.protocol.${x}`),
    ...SIGNAL_KINDS.map((k) => `dm.sigkind.${k}`), ...['disconnect', 'freeze', 'garbage'].map((f) => `dm.fault.${f}`),
    ...['usb', 'missing', 'baud', 'lan', 'ssh', 'sim', 'board', 'every', 'protocol'].map((k) => `dm.sum.${k}`), ...['update', 'board', 'contexts', 'place', 'sim'].map((k) => `dm.part.${k}`),
    ...['commands', 'rules', 'contexts', 'details', 'settings', 'history'].map((k) => `dm.tab.${k}`), ...['data_bits', 'parity', 'stop_bits', 'flow'].map((k) => `dm.f.${k}`),
    ...['usb', 'sim', 'lan', 'ssh'].flatMap((k) => [`wz.kind.${k}`, `wz.kind_what.${k}`]), ...['free', 'open', 'denied', 'busy', 'flashing'].map((a) => `wz.access.${a}`),
    ...['auto', 'kv'].map((f) => `wz.format.${f}`), ...['climate', 'blink', 'door', 'power', 'motion'].flatMap((p) => [`wz.preset_what.${p}`, `sim.preset.${p}`]), ...[1, 2, 3].map((n) => `wz.step.${n}`),
    ...['not_json', 'not_ours', 'version', 'other_kind'].map((k) => `dm.import.${k}`),
  ];
  const errs = readFileSync(new URL('../lib/devmgr.js', import.meta.url), 'utf8').match(/'dm\.err\.[a-z_]+'/g).map((x) => x.slice(1, -1));
  const missing = [...keys, ...errs].filter((k) => !(k in en));
  assert.deepEqual(missing, []);
  assert.ok(INTERVAL_PRESETS.length >= 4);
});
