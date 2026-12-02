// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Fourth UI pass (docs/design/11-studio-ia.md): the primary actions strip, the inspector's tabs, the palette's
// matching, workspace paths and recent folders, and planning a sketch import from files read in the browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h, patch, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { chipMatches, commandTitle, primaryActions } from '../lib/models.js';
import { Store } from '../lib/store.js';
import { addRecent, checkPath, DEFAULT_NAME, importProblem, nameFromPath, pathTail, planSketchImport, readPrefs } from '../lib/workspace.js';
import { createCommands } from '../ui/commands.js';
import { mountInspector } from '../ui/inspector.js';
import { matchScore, paletteEntries } from '../ui/palette.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const t = createI18n({ en }, 'en');
const tick = () => new Promise((r) => setTimeout(r, 0));
const find = (root, pred) => root.all().find(pred);
const findAll = (root, pred) => root.all().filter(pred);
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el, ...ev }); };

const CUE = { name: 'cue', args: { name: 'string' } };
const BRIGHT = { name: 'brightness', args: { percent: 'int' } };
const LED = { name: 'led', args: { on: 'bool' } };
const IDENT = { name: 'identify' };
const BENCH = { id: 'bench-board', name: 'Bench board', kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32c6', transport: { type: 'serial', port: '/dev/ttyACM0' }, status: 'online', last_seen: Date.now(),
  metrics: [{ key: 'cue', kind: 'string' }, { key: 'led', kind: 'boolean' }, { key: 'uptime_s', kind: 'number', unit: 's' }], commands: [CUE, BRIGHT, LED, IDENT], firmware: { name: 'cue-light', ver: '0.1.0', build: 'e7a8bc2b3381' }, created_at: 1 };

// ---- primary actions -------------------------------------------------------------------------------------------

test('the bench board gets Identify, a Cue chooser and "Turn LED off", in that order', () => {
  const acts = primaryActions(BENCH.commands, { cue: 'heartbeat', led: true });
  assert.deepEqual(acts.map((a) => [a.kind, a.name, a.title]), [['button', 'identify', 'Identify'], ['choose', 'cue', 'Cue'], ['toggle', 'led', 'LED']]);
  assert.equal(acts[1].current, 'heartbeat');
  assert.deepEqual([acts[2].current, acts[2].next], [true, false], 'the toggle sends what it says: off');
  assert.equal(primaryActions(BENCH.commands, {})[2].next, true, 'unknown state: the toggle turns it on');
  assert.equal(primaryActions([BRIGHT], {}).length, 0, 'a command with a number needs its form: Commands tab only');
  assert.equal(primaryActions([{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }], {}).length, 3, 'never more than three');
  assert.equal(commandTitle({ name: 'set_mode' }), 'Set mode');
  assert.equal(chipMatches('alerts', { id: 'x', status: 'pending' }, []), true);
  assert.equal(chipMatches('alerts', { id: 'x', status: 'offline' }, []), false, 'offline is not an alert chip');
});

function cmdCtx(act) {
  const doc = createDocument();
  const store = new Store();
  store.state.devices.set(BENCH.id, BENCH);
  store.state.latest.set(BENCH.id, new Map([['cue', { value: 'heartbeat' }], ['led', { value: true }]]));
  return { doc, win: {}, t, store, h: (...a) => h(doc, ...a), s: (...a) => svg(doc, ...a), approvals: { act, reopen() {} }, toaster: { toast() {}, error() {} } };
}

test('the strip sends at once: Identify, a known cue chip, a typed cue, Turn LED off; its status line says what happened', async () => {
  const sent = [];
  const ctx = cmdCtx((method, params) => { sent.push(params); return Promise.resolve({ ok: true, elapsed_ms: 9, result: params.name === 'led' ? { led: params.args.on } : {} }); });
  const root = ctx.doc.make('strip');
  const cmds = createCommands(ctx, () => patch(root, [cmds.strip(BENCH)]));
  patch(root, [cmds.strip(BENCH)]);
  const buttons = findAll(root, (e) => e.tagName === 'BUTTON' && e.dataset.fk?.startsWith('pa:'));
  assert.deepEqual(buttons.map((b) => b.textContent), ['Identify', 'Turn LED off']);
  assert.equal(buttons[0].className, 'primary', 'the first action is the one filled button');
  fire(buttons[0], 'click');
  await tick();
  assert.deepEqual(sent.at(-1), { device_id: 'bench-board', name: 'identify', args: {} });
  assert.match(find(root, (e) => e.dataset.fk === 'strip-cmd-status:bench-board:identify').textContent, /Done in 9 ms/);
  // The chooser: one menu button showing the current cue; chips for the known values; Other… types one.
  const chooser = find(root, (e) => e.dataset.fk === 'pa-choose:bench-board:cue');
  assert.match(chooser.textContent, /Cue.*heartbeat/);
  fire(find(chooser, (e) => e.dataset.fk === 'pa-chip:bench-board:cue:heartbeat'), 'click');
  await tick();
  assert.deepEqual(sent.at(-1).args, { name: 'heartbeat' });
  const form = find(root, (e) => e.dataset.fk === 'pa-form:bench-board:cue');
  find(form, (e) => e.dataset.fk === 'pa-other:bench-board:cue').value = 'aurora';
  fire(form, 'submit');
  await tick();
  assert.deepEqual(sent.at(-1).args, { name: 'aurora' });
  fire(find(root, (e) => e.dataset.fk === 'pa:bench-board:led'), 'click');
  await tick();
  assert.deepEqual(sent.at(-1).args, { on: false });
  assert.match(find(root, (e) => e.dataset.fk === 'strip-cmd-status:bench-board:led').textContent, /led off/);
});

// ---- the inspector ----------------------------------------------------------------------------------------------

function inspCtx() {
  const doc = createDocument();
  doc.make('inspector', 'aside');
  doc.make('dlg-task', 'dialog');
  const store = new Store();
  store.state.devices.set(BENCH.id, BENCH);
  store.state.latest.set(BENCH.id, new Map([['cue', { value: 'heartbeat' }], ['led', { value: true }], ['uptime_s', { value: 2923 }]]));
  const storage = new Map();
  const ctx = {
    doc, t, store, h: (...a) => h(doc, ...a), s: (...a) => svg(doc, ...a), clear: (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; }, el: (id) => doc.getElementById(id),
    win: { localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) } },
    rpc: { call: async (m) => (m === 'telemetry.query' ? { points: [{ ts: 1, value: 1 }, { ts: 2, value: 3 }] } : {}) },
    approvals: { act: async () => ({ ok: true }) }, toaster: { toast() {}, error() {} },
    select(sel) { store.update(['selection'], (st) => { st.selection = sel; }); }, fly() {}, mapActions: { place() {}, unplace() {} }, drawer: { open() {} },
    membership: { contextsOf: () => [], membersOf: () => [], deviceContextsSection: () => h(doc, 'p', { text: 'contexts here' }), membersSection: () => h(doc, 'p', { text: 'members here' }), load() {} },
  };
  return { ctx, storage };
}

test('the device inspector: header, Now tiles, the strip, then tabs (Commands first); rules and details one tab away', async () => {
  const { ctx, storage } = inspCtx();
  const insp = mountInspector(ctx);
  ctx.select({ kind: 'device', id: 'bench-board' });
  await tick(); await tick();
  const root = ctx.el('inspector');
  assert.equal(find(root, (e) => e.tagName === 'H2').textContent, 'Bench board');
  assert.deepEqual(findAll(root, (e) => e.className === 'tile').map((x) => find(x, (e) => e.className === 'k').textContent), ['cue', 'led', 'uptime_s']);
  assert.ok(find(root, (e) => e.getAttribute('class') === 'spark'), 'a number has its 10-minute line');
  assert.ok(find(root, (e) => e.dataset.fk === 'pa:bench-board:identify'));
  const tabs = findAll(root, (e) => e.getAttribute('role') === 'tab');
  assert.deepEqual(tabs.map((x) => x.dataset.fk), ['insp-tab:commands', 'insp-tab:rules', 'insp-tab:contexts', 'insp-tab:details']);
  assert.ok(find(root, (e) => e.dataset.fk === 'cmdform:bench-board:cue'), 'the Commands tab lists every command');
  assert.ok(!find(root, (e) => e.dataset.fk?.startsWith('rule-form')), 'no rule builder on the page');
  insp.setTab('details');
  assert.match(root.textContent, /esp32:esp32:esp32c6/);
  assert.match(root.textContent, /cue-light 0\.1\.0/);
  assert.equal(JSON.parse(storage.get('twinlet.inspector')).device, 'details', 'remembered');
  assert.ok(find(root, (e) => e.dataset.fk === 'danger:device'), 'the Danger zone is there, folded');
  assert.equal(find(root, (e) => e.dataset.fk === 'danger:device').getAttribute('open'), null);
  // × closes the inspector (clears the selection).
  fire(find(root, (e) => e.dataset.fk === 'insp-close'), 'click');
  assert.equal(ctx.store.state.selection, null);
});

// ---- the palette ------------------------------------------------------------------------------------------------

test('the palette matches actions by their words and devices by name; actions first', () => {
  assert.equal(matchScore('Open workspace…', 'open'), 3);
  assert.equal(matchScore('New simulated device', 'sim'), 2);
  assert.equal(matchScore('New simulated device', 'new dev'), 1);
  assert.equal(matchScore('Export', 'zz'), 0);
  const actions = [{ id: 'ws.open', label: 'Open workspace…', words: 'project folder load' }, { id: 'sim.new', label: 'New simulated device', words: '' }];
  const devices = [BENCH, { id: 'sim-1', name: 'Climate', status: 'online', simulated: true }];
  const contexts = [{ id: 'bench', name: 'Bench' }];
  assert.deepEqual(paletteEntries(actions, devices, contexts, 'project').map((e) => e.id), ['ws.open'], 'owner word "project" finds Open workspace');
  assert.deepEqual(paletteEntries(actions, devices, contexts, 'bench').map((e) => `${e.type}:${e.id}`), ['device:bench-board', 'context:bench']);
  assert.equal(paletteEntries(actions, devices, contexts, '').length, 2, 'no query: the actions only');
});

// ---- workspaces -------------------------------------------------------------------------------------------------

test('workspace paths are checked before the daemon is asked, in words', () => {
  assert.deepEqual(checkPath('/home/me/bench'), { ok: true, why: '' });
  assert.equal(checkPath('').why, 'empty');
  assert.equal(checkPath('~/bench').why, 'tilde');
  assert.equal(checkPath('bench').why, 'relative');
  assert.equal(checkPath('/a\nb').why, 'bad');
  assert.equal(pathTail('/home/me/twinlet/bench/workspace.json'), '…/twinlet/bench');
  assert.equal(pathTail('/bench'), '/bench');
  assert.equal(nameFromPath('/home/me/bench/workspace.json'), 'bench');
  for (const k of ['empty', 'tilde', 'relative', 'long', 'bad']) assert.ok(en[`ws.path.${k}`], k);
});

test('recent workspaces: newest first, one per path, five at most; malformed memory falls back', () => {
  let r = [];
  for (let i = 0; i < 7; i++) r = addRecent(r, { path: `/w/${i}`, at: i });
  assert.deepEqual(r.map((x) => x.path), ['/w/6', '/w/5', '/w/4', '/w/3', '/w/2']);
  r = addRecent(r, { path: '/w/3', name: 'three' });
  assert.deepEqual(r.slice(0, 2).map((x) => x.name), ['three', '6']);
  assert.deepEqual(readPrefs('{oops'), { name: DEFAULT_NAME, path: '', recent: [] });
  assert.deepEqual(readPrefs(JSON.stringify({ name: 'Bench', recent: [{ path: 'relative' }, { path: '/ok' }] })).recent.map((x) => x.path), ['/ok']);
});

test('why opening failed, as what failed and what to try', () => {
  assert.equal(importProblem({ code: 'FILE_UNREADABLE', details: { detail: 'not a Twinlet workspace: expected value' } }).kind, 'notws');
  assert.equal(importProblem({ code: 'FILE_UNREADABLE', details: { detail: 'No such file or directory (os error 2)' } }).kind, 'missing');
  assert.equal(importProblem({ code: 'FILE_UNREADABLE', details: { detail: 'Permission denied (os error 13)' } }).kind, 'denied');
  assert.equal(importProblem({ code: 'DAEMON_UNAVAILABLE' }).kind, 'network');
  for (const k of ['missing', 'denied', 'notws', 'folder', 'network', 'generic']) assert.ok(en[`ws.err.${k}`] && en[`ws.next.${k}`], k);
});

// ---- sketches from disk -------------------------------------------------------------------------------------------

test('a sketch folder read in the browser: the .ino named like its folder is the main file; the rest is kept or said why not', () => {
  const files = [
    { name: 'blink.ino', path: 'blink/blink.ino', text: 'void setup(){}' },
    { name: 'pins.h', path: 'blink/pins.h', text: '#define LED 2' },
    { name: 'helper.ino', path: 'blink/helper.ino', text: '' },
    { name: 'photo.png', path: 'blink/photo.png', text: 'x' },
    { name: 'deep.h', path: 'blink/src/deep.h', text: '' },
    { name: 'huge.h', path: 'blink/huge.h', text: 'x'.repeat(400001) },
  ];
  const plan = planSketchImport(files, new Set(['blink']));
  assert.equal(plan.id, 'blink-2', 'a used name gets a number');
  assert.equal(plan.kind, 'arduino');
  assert.equal(plan.main.name, 'blink.ino');
  assert.deepEqual(plan.extra.map((f) => f.path), ['pins.h', 'helper.ino']);
  assert.deepEqual(plan.skipped.map((f) => f.why).sort(), ['nested', 'size', 'type']);
  const py = planSketchImport([{ name: 'agent.py', path: 'agent.py', text: 'print(1)' }]);
  assert.deepEqual([py.id, py.kind, py.main.name, py.extra.length], ['agent', 'python', 'agent.py', 0]);
  assert.equal(planSketchImport([{ name: 'notes.md', path: 'notes.md', text: '' }]), null, 'nothing to build: no plan');
  for (const k of ['type', 'size', 'many', 'nested', 'name']) assert.ok(en[`sketch.import_skip.${k}`], k);
});
