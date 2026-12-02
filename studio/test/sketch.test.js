// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The sketch drawer on the test DOM: empty states that say what to do, the one-row bar with a "Serial beside"
// toggle, an unsaved file said in words, and the serial column beside the editor.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { Store } from '../lib/store.js';
import { mountSketch, tokenize } from '../ui/sketch.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const tick = () => new Promise((r) => setTimeout(r, 0));
const find = (root, pred) => root.all().find(pred);
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el, ...ev }); };

function mounted(answers = {}) {
  const doc = createDocument();
  doc.make('pane-sketch');
  const opened = [];
  const store = new Store();
  const ctx = {
    doc, store, t: createI18n({ en }, 'en'), win: { getComputedStyle: () => ({ lineHeight: '18' }) },
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => svg(doc, tag, attrs, ...children),
    clear: (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; },
    el: (id) => doc.getElementById(id),
    rpc: { async call(method) { const a = { 'sketch.list': { sketches: [] }, ...answers }[method]; return typeof a === 'function' ? a() : a ?? {}; } },
    toaster: { toast() {}, error() {} },
    approvals: { act: async () => ({}) },
    drawer: { open: (name, opts) => opened.push({ name, opts }) },
    serialBoard: () => null,
    prompt: async () => null,
  };
  const sketch = mountSketch(ctx);
  return { ctx, sketch, pane: () => ctx.el('pane-sketch'), opened };
}

test('tokenize keeps every character and tells keywords, strings, numbers and comments apart', () => {
  const line = 'int x = 42; // "hi"';
  const toks = tokenize(line);
  assert.equal(toks.map((t) => t.text).join(''), line);
  assert.deepEqual(toks.filter((t) => t.cls).map((t) => t.cls), ['kw', 'nu', 'cm']);
});

test('nothing open: the editor and the list say what a sketch is and offer to make one', async () => {
  const { pane, sketch } = mounted();
  sketch.show();
  await tick();
  const text = pane().textContent;
  for (const k of ['sketch.pick_title', 'sketch.pick_hint', 'sketch.keys_hint', 'sketch.none', 'sketch.none_hint']) assert.ok(text.includes(en[k]), k);
  const primary = pane().all().filter((e) => e.tagName === 'BUTTON' && e.className === 'primary');
  assert.deepEqual(primary.map((e) => e.textContent), [en['sketch.new']], 'one obvious "New sketch…" in the empty editor');
  assert.ok(pane().all().some((e) => e.tagName === 'BUTTON' && e.textContent === en['sketch.import']), 'and "Open from disk…" beside it');
  const add = pane().all().find((e) => e.dataset.fk === 'sk-add');
  assert.ok(add, 'a + menu beside the list heading');
  for (const k of ['sketch.new', 'sketch.import']) assert.ok(add.textContent.includes(en[k]), `the + menu offers ${k}`);
});

test('"Serial beside" is a toggle; the column shows the port\'s lines, or says it is quiet', async () => {
  const { ctx, pane, sketch, opened } = mounted();
  sketch.show({ port: '/dev/ttyACM0', board: 'esp32:esp32:esp32s3' });
  await tick();
  assert.ok(pane().textContent.includes(en['sketch.side_quiet']));
  ctx.store.notify('serial.line', { port: '/dev/ttyACM0', lines: [{ seq: 1, ts: 1, dir: 'rx', text: 'rst:0x1 (POWERON),boot:0x8' }, { seq: 2, ts: 2, dir: 'rx', text: 'temp=21.4' }] });
  sketch.show({ port: '/dev/ttyACM0', board: 'esp32:esp32:esp32s3' });
  await tick();
  const log = find(pane(), (e) => e.tagName === 'PRE' && e.className.includes('log'));
  assert.ok(log && log.textContent.includes('temp=21.4'));
  assert.ok(find(log, (e) => e.className.split(' ').includes('boot')), 'boot-ROM lines are set apart here too');
  fire(find(pane(), (e) => e.tagName === 'BUTTON' && e.textContent === en['sketch.side_open']), 'click');
  assert.deepEqual(opened.at(-1), { name: 'serial', opts: { port: '/dev/ttyACM0' } });
  const toggle = find(pane(), (e) => e.tagName === 'BUTTON' && e.textContent === en['sketch.split']);
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  fire(toggle, 'click');
  assert.equal(find(pane(), (e) => e.tagName === 'BUTTON' && e.textContent === en['sketch.split']).getAttribute('aria-pressed'), 'false');
  assert.equal(find(pane(), (e) => e.tagName === 'PRE' && e.className.includes('log')), undefined);
});

test('an open sketch with unsaved edits says "not saved" in the bar', async () => {
  const sk = { id: 'blink', template: 'blink-report', board: 'esp32:esp32:esp32s3' };
  const { pane, sketch } = mounted({ 'sketch.list': { sketches: [sk] }, 'sketch.read': { path: 'blink.ino', content: 'void setup() {}\n', sha256: 'a' } });
  sketch.show();
  await tick();
  fire(find(pane(), (e) => e.getAttribute('role') === 'option'), 'click');
  await tick();
  const code = find(pane(), (e) => e.tagName === 'TEXTAREA');
  assert.equal(code.value, 'void setup() {}\n');
  code.value += '// x';
  fire(code, 'input');
  const title = find(pane(), (e) => e.className === 'sk-title');
  assert.ok(title.textContent.includes('blink / blink.ino') && title.textContent.includes(en['sketch.unsaved']));
  sketch.hide(); // stops re-reading the file from disk
});
