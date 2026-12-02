// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Device names, serial lines, USB product strings, approval summaries and event messages are untrusted. These
// tests render markup-shaped values through the real view code on a DOM that has no HTML parser (innerHTML throws)
// and check that they come out as literal text.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { Store } from '../lib/store.js';
import { createApprovals } from '../ui/approval.js';
import { mountEvents } from '../ui/events.js';
import { mountSidebar } from '../ui/sidebar.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const HOSTILE = [
  '<img src=x onerror=alert(1)>',
  '<script>alert("x")</script>',
  '"><svg onload=alert(1)>',
  '&lt;b&gt;bold&lt;/b&gt;',
  '‮evil‬',
];

function makeCtx() {
  const doc = createDocument();
  for (const id of ['device-list', 'context-list', 'device-empty', 'context-empty', 'device-count', 'context-count', 'pane-events', 'approval-badge', 'toasts', 'live']) doc.make(id);
  doc.make('filter', 'input');
  const sheet = doc.make('approval-sheet', 'dialog');
  sheet.showModal = () => { sheet.open = true; };
  sheet.close = () => { sheet.open = false; };
  const store = new Store();
  const t = createI18n({ en }, 'en');
  const bindH = (tag, attrs, ...children) => h(doc, tag, attrs, ...children);
  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  const ctx = { doc, win: {}, t, store, h: bindH, clear, el: (id) => doc.getElementById(id), select() {}, fly() {}, toaster: { error() {}, toast() {} } };
  return ctx;
}

function noInjectedElements(root) {
  for (const el of root.all()) {
    assert.ok(!['IMG', 'SCRIPT', 'SVG', 'IFRAME', 'B'].includes(el.tagName), `unexpected <${el.tagName}>`);
    for (const k of el.attributes.keys()) assert.ok(!k.startsWith('on'), `inline handler ${k}`);
  }
}

test('h() puts strings in as text nodes only', () => {
  const doc = createDocument();
  for (const s of HOSTILE) {
    const el = h(doc, 'div', { title: s }, s, h(doc, 'span', { text: s }));
    assert.equal(el.textContent, s + s);
    assert.equal(el.getAttribute('title'), s);
    noInjectedElements(el);
  }
  // a string where a listener belongs is dropped, never turned into an inline handler
  const el = h(doc, 'button', { onclick: 'alert(1)' });
  assert.equal(el.getAttribute('onclick'), null);
});

test('the device list renders hostile names and values literally', () => {
  const ctx = makeCtx();
  const sidebar = mountSidebar(ctx);
  ctx.store.update(['devices', 'telemetry'], (s) => {
    HOSTILE.forEach((name, i) => {
      s.devices.set(`d${i}`, { id: `d${i}`, name, kind: 'other', simulated: false, transport: { type: 'tcp' }, status: 'online', metrics: [{ key: 'msg', kind: 'string' }], commands: [], created_at: 0, last_seen: Date.now() });
      s.latest.set(`d${i}`, new Map([['msg', { value: name, ts: Date.now() }]]));
    });
    s.contexts.set('c', { id: 'c', name: HOSTILE[0], footprint: { type: 'Polygon', coordinates: [[]] }, members: [], auto_include: true, created_at: 0 });
  });
  sidebar.render();
  const list = ctx.el('device-list');
  assert.equal(list.children.length, HOSTILE.length);
  for (const s of HOSTILE) assert.ok(list.textContent.includes(s), s);
  sidebar.setTab('contexts'); // one list at a time (11-studio-ia.md)
  assert.ok(ctx.el('context-list').textContent.includes(HOSTILE[0]));
  noInjectedElements(ctx.doc.body);
});

test('the events drawer renders hostile messages literally', () => {
  const ctx = makeCtx();
  ctx.approvals = { pending: () => [] };
  const events = mountEvents(ctx);
  ctx.store.update(['events'], (s) => { s.events = HOSTILE.map((m, i) => ({ id: i, ts: Date.now(), type: 'rule_triggered', message: m })); });
  events.show();
  const pane = ctx.el('pane-events');
  for (const s of HOSTILE) assert.ok(pane.textContent.includes(s));
  noInjectedElements(pane);
});

test('the approval sheet shows a hostile summary as text, does not focus Approve, and swallows Enter on it', () => {
  const ctx = makeCtx();
  ctx.rpc = { call: async () => ({ ok: true }) };
  const approvals = createApprovals(ctx);
  ctx.store.notify('approval.changed', { approval: { id: 'ap_aaaaaaaaaaaa', mode: 'agent', summary: HOSTILE[0], effects: [HOSTILE[1]], expires_at: Date.now() + 60000, state: 'pending' }, method: 'command.send' });
  const sheet = ctx.el('approval-sheet');
  assert.equal(sheet.open, true);
  assert.ok(sheet.textContent.includes(HOSTILE[0]) && sheet.textContent.includes(HOSTILE[1]));
  noInjectedElements(sheet);
  const approve = sheet.all().find((e) => e.id === 'approval-approve');
  assert.notEqual(ctx.doc.activeElement, approve);
  assert.equal(approve.disabled, true, 'Approve arms only after a pause');
  let prevented = false;
  for (const fn of approve.listeners.get('keydown')) fn({ key: 'Enter', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(approvals.pending().length, 1);
});
