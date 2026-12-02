// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The pieces that used to be workarounds (docs/design/10-requests-WP8.md rows 2-5): Settings through
// settings.show/settings.set, links through system.open_url, the board choice through serial.set_board, and
// About opening from studio.open {view: "about"}. They run through the real view code on the test DOM.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { startView } from '../lib/models.js';
import { Store } from '../lib/store.js';
import { externalLink, openExternal } from '../ui/common.js';
import { mountDialogs } from '../ui/dialogs.js';
import { mountSerial } from '../ui/serial.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const methods = JSON.parse(readFileSync(new URL('../../contracts/control-api/methods.json', import.meta.url))).methods;
const tick = () => new Promise((r) => setTimeout(r, 0));

function dialog(doc, id) {
  const d = doc.make(id, 'dialog');
  d.open = false;
  d.showModal = () => { d.open = true; };
  d.close = () => { d.open = false; };
  return d;
}

/** A context with a scripted rpc: `answers[method]` is a value or a function of the params. */
function makeCtx(answers = {}) {
  const doc = createDocument();
  for (const id of ['btn-about', 'btn-shortcuts', 'btn-settings', 'pane-serial', 'toasts', 'live']) doc.make(id);
  for (const id of ['dlg-about', 'dlg-shortcuts', 'dlg-settings', 'dlg-prompt']) dialog(doc, id);
  const calls = [];
  const toasts = [];
  const store = new Store();
  store.state.conn = 'open';
  const ctx = {
    doc, store, t: createI18n({ en }, 'en'),
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => svg(doc, tag, attrs, ...children),
    clear: (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; },
    el: (id) => doc.getElementById(id),
    win: { opened: [], open(...a) { this.opened.push(a); }, localStorage: { getItem: () => null, setItem() {} }, requestAnimationFrame: (f) => f() },
    rpc: {
      async call(method, params) {
        calls.push({ method, params });
        const a = answers[method];
        if (a instanceof Error) throw a;
        return typeof a === 'function' ? a(params) : a ?? {};
      },
    },
    toaster: { toast: (x) => toasts.push(x), error: (e) => toasts.push({ error: e }) },
    approvals: { act: async () => ({}) },
    prompt: async () => ({}),
    select() {},
    drawer: { open() {} },
  };
  return { ctx, calls, toasts };
}

const find = (root, pred) => root.all().find(pred);
const byId = (root, id) => find(root, (e) => e.id === id);
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, target: el, currentTarget: el, ...ev }); };

const SETTINGS = { approval_mode: 'desktop', network: true, rendering: 'auto', lan: false };

test('Settings reads settings.show and changes approval mode, internet features and rendering with settings.set', async () => {
  const { ctx, calls } = makeCtx({
    'settings.show': { settings: SETTINGS },
    'settings.set': (p) => ({ settings: { ...SETTINGS, ...p } }),
    'wifi.list': { networks: [] },
    'system.status': { approval_mode: 'desktop', link: { lan: false } },
    'map.show': { home: null, network: true },
  });
  const dialogs = mountDialogs(ctx);
  await dialogs.openSettings();
  const dlg = ctx.el('dlg-settings');
  assert.equal(byId(dlg, 'set-approval-desktop').checked, true);
  assert.equal(byId(dlg, 'set-network').checked, true);
  assert.ok(!byId(dlg, 'set-rendering').checked);
  assert.ok(!dlg.textContent.includes('[safety]'), 'the config.toml how-to is gone');

  const agent = byId(dlg, 'set-approval-agent');
  agent.checked = true;
  fire(agent, 'change');
  await tick();
  assert.deepEqual(calls.at(-1), { method: 'settings.set', params: { approval_mode: 'agent' } });

  const net = byId(dlg, 'set-network');
  net.checked = false;
  fire(net, 'change');
  await tick();
  assert.deepEqual(calls.at(-1), { method: 'settings.set', params: { network: false } });
  assert.equal(net.checked, false);

  const soft = byId(dlg, 'set-rendering');
  soft.checked = true;
  fire(soft, 'change');
  await tick();
  assert.deepEqual(calls.at(-1), { method: 'settings.set', params: { rendering: 'software' } });

  // Every params object the studio sends fits the contract.
  const set = methods.find((m) => m.method === 'settings.set').params;
  for (const c of calls.filter((x) => x.method === 'settings.set')) {
    for (const [k, v] of Object.entries(c.params)) {
      assert.ok(k in set.properties, k);
      if (set.properties[k].enum) assert.ok(set.properties[k].enum.includes(v), `${k}=${v}`);
    }
  }
});

test('turning approvals off warns and asks first; cancelling changes nothing', async () => {
  const { ctx, calls } = makeCtx({ 'settings.show': { settings: SETTINGS }, 'settings.set': (p) => ({ settings: { ...SETTINGS, ...p } }) });
  let asked = null;
  ctx.prompt = async (o) => { asked = o; return null; };
  const dialogs = mountDialogs(ctx);
  await dialogs.openSettings();
  const dlg = ctx.el('dlg-settings');
  const warning = find(dlg, (e) => e.className === 'warning');
  assert.equal(warning.hidden, true);
  const off = byId(dlg, 'set-approval-off');
  off.checked = true;
  fire(off, 'change');
  await tick();
  assert.equal(asked.intro, en['settings.approval_off_warning']);
  assert.equal(calls.filter((c) => c.method === 'settings.set').length, 0);
  assert.equal(byId(dlg, 'set-approval-desktop').checked, true, 'back to the stored mode');

  ctx.prompt = async () => ({});
  off.checked = true;
  fire(off, 'change');
  await tick();
  assert.deepEqual(calls.at(-1), { method: 'settings.set', params: { approval_mode: 'off' } });
  assert.equal(warning.hidden, false, 'the warning stays visible while approvals are off');
});

test('without settings.show the values are shown read-only', async () => {
  const { ctx } = makeCtx({ 'settings.show': Object.assign(new Error('no'), { code: 'UNSUPPORTED' }), 'system.status': { approval_mode: 'agent', link: {} } });
  const dialogs = mountDialogs(ctx);
  await dialogs.openSettings();
  const dlg = ctx.el('dlg-settings');
  assert.equal(byId(dlg, 'set-approval-agent').checked, true);
  assert.equal(byId(dlg, 'set-approval-agent').disabled, true);
  assert.equal(byId(dlg, 'set-network').disabled, true);
  assert.ok(dlg.textContent.includes(en['settings.read_only']));
});

test('external links ask the daemon to open the default browser, and fall back to the anchor', async () => {
  const url = 'https://www.openstreetmap.org/copyright';
  const { ctx, calls } = makeCtx({ 'system.open_url': { opened: true } });
  const a = externalLink(ctx, url, 'OSM');
  assert.equal(a.tagName, 'A');
  assert.equal(a.getAttribute('href'), url);
  assert.equal(a.getAttribute('target'), '_blank');
  assert.equal(a.getAttribute('rel'), 'noopener noreferrer');
  let prevented = false;
  fire(a, 'click', { preventDefault: () => { prevented = true; } });
  await tick();
  assert.equal(prevented, true);
  assert.deepEqual(calls.at(-1), { method: 'system.open_url', params: { url } });
  assert.deepEqual(ctx.win.opened, []);

  // The daemon refuses or fails: open it the old way.
  const failing = makeCtx({ 'system.open_url': Object.assign(new Error('no'), { code: 'INVALID_PARAMS' }) }).ctx;
  assert.equal(await openExternal(failing, url, { preventDefault() {} }), false);
  assert.deepEqual(failing.win.opened, [[url, '_blank', 'noopener,noreferrer']]);

  // Not connected: the click is left to the browser and nothing is queued for later.
  const offline = makeCtx().ctx;
  offline.store.state.conn = 'closed';
  let offPrevented = false;
  assert.equal(openExternal(offline, url, { preventDefault: () => { offPrevented = true; } }), null);
  assert.equal(offPrevented, false);
});

test('every link the studio opens is one the daemon accepts (project.json urls.open_allowed)', async () => {
  const project = JSON.parse(readFileSync(new URL('../../contracts/project.json', import.meta.url)));
  const V = await import('../lib/version.js');
  for (const url of [V.TWINISE_CTA, V.OSM_COPYRIGHT]) {
    assert.ok(project.urls.open_allowed.some((p) => url.startsWith(p) && (p.endsWith('/') || url.length === p.length || '/?#'.includes(url[p.length]))), url);
  }
});

const PORT = {
  port: '/dev/ttyACM0', access: 'ok', state: 'monitor', native_usb: true, board: null,
  candidates: [{ fqbn: 'esp32:esp32:esp32s3', name: 'ESP32-S3' }, { fqbn: 'esp32:esp32:esp32c3', name: 'ESP32-C3' }],
};

test('the board choice is stored with serial.set_board and shown from SerialPort.board', async () => {
  const { ctx, calls } = makeCtx({ 'serial.set_board': (p) => ({ port: { ...PORT, board: p.fqbn } }), 'serial.read': { lines: [], next_seq: 0 } });
  ctx.store.update(['ports'], (s) => { s.ports = new Map([[PORT.port, { ...PORT }]]); });
  const serial = mountSerial(ctx);
  const pane = ctx.el('pane-serial');
  // Folded, the card only says it needs an answer; unfolded, it asks with the likely board first.
  assert.ok(pane.textContent.includes(en['serial.which_short']));
  assert.ok(!pane.textContent.includes(en['serial.which_title']));
  serial.select(PORT.port, { expand: true });
  assert.ok(pane.textContent.includes(en['serial.which_title']));
  const s3 = find(pane, (e) => e.tagName === 'BUTTON' && e.textContent === 'Use ESP32-S3');
  fire(s3, 'click');
  await tick();
  assert.deepEqual(calls.find((c) => c.method === 'serial.set_board'), { method: 'serial.set_board', params: { port: PORT.port, fqbn: 'esp32:esp32:esp32s3' } });
  assert.equal(serial.boardFor(PORT.port), 'esp32:esp32:esp32s3');
  assert.ok(pane.textContent.includes(en['serial.board_yours']));
  assert.ok(!calls.some((c) => c.method === 'device.update'), 'not a device yet');

  // Change → "Other…" → "Something else" forgets it (fqbn null).
  fire(find(pane, (e) => e.tagName === 'BUTTON' && e.textContent === en['serial.board_change']), 'click');
  const other = find(pane, (e) => e.tagName === 'SELECT' && e.getAttribute('aria-label') === en['serial.board_other']);
  other.value = '-';
  fire(other, 'change');
  await tick();
  assert.deepEqual(calls.filter((c) => c.method === 'serial.set_board').at(-1).params, { port: PORT.port, fqbn: null });
  assert.equal(serial.boardFor(PORT.port), null);
});

test('a choice made elsewhere arrives in serial.ports_changed; a device port also gets device.update', async () => {
  const { ctx, calls } = makeCtx({ 'serial.set_board': (p) => ({ port: { ...PORT, device_id: 'bench', state: 'device', board: p.fqbn } }), 'serial.read': { lines: [], next_seq: 0 } });
  const serial = mountSerial(ctx);
  ctx.store.notify('serial.ports_changed', { ports: [{ ...PORT, device_id: 'bench', state: 'device', board: 'esp32:esp32:esp32c3' }] });
  const pane = ctx.el('pane-serial');
  assert.equal(serial.boardFor(PORT.port), 'esp32:esp32:esp32c3');
  assert.ok(pane.textContent.includes('ESP32-C3'));
  serial.select(PORT.port, { expand: true });
  fire(find(pane, (e) => e.tagName === 'BUTTON' && e.textContent === en['serial.board_change']), 'click');
  const other = find(pane, (e) => e.tagName === 'SELECT' && e.getAttribute('aria-label') === en['serial.board_other']);
  other.value = 'esp32:esp32:esp32s3';
  fire(other, 'change');
  await tick();
  await tick();
  assert.deepEqual(calls.filter((c) => c.method !== 'serial.read').map((c) => c.method), ['serial.set_board', 'device.update']);
  assert.deepEqual(calls.find((c) => c.method === 'device.update').params, { device_id: 'bench', board: 'esp32:esp32:esp32s3' });
});

test('studio.open {view: "about"} reaches the page as ?view=about; About fills in the runtime when it arrives', () => {
  assert.deepEqual(startView('?s=abc&view=about'), { view: 'about', device_id: null, context_id: null });
  assert.deepEqual(startView('?s=abc&view=serial&device=desk-sensor'), { view: 'serial', device_id: 'desk-sensor', context_id: null });
  assert.deepEqual(startView('?view=nope&device=<b>&context=Bad'), { view: null, device_id: null, context_id: null });
  const studioOpen = methods.find((m) => m.method === 'studio.open').params.properties.view.enum;
  assert.ok(studioOpen.includes('about'));

  const { ctx } = makeCtx();
  const dialogs = mountDialogs(ctx);
  dialogs.openAbout();
  const about = ctx.el('dlg-about');
  assert.equal(about.open, true);
  assert.ok(about.textContent.includes(en['about.unknown']));
  ctx.store.update(['status'], (s) => { s.status = { version: '0.1.0' }; });
  assert.equal(byId(about, 'about-runtime').textContent, '0.1.0');
  dialogs.openAbout(); // opening it again while open must not throw (showModal on an open dialog does in browsers)
});
