// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createI18n } from '../lib/i18n.js';
import {
  ago, buildRule, coerceArgs, contextRow, deviceRow, eventRow, filterDevices, formatValue, isDemoWorkspace, lineText,
  previewBridge, SerialRing, slug, sortDevices, sparkline, statusOf, statusShape,
} from '../lib/models.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const t = createI18n({ en }, 'en');
const defs = JSON.parse(readFileSync(new URL('../../contracts/data-model/defs.schema.json', import.meta.url)))['$defs'];
const example = JSON.parse(readFileSync(new URL('../../contracts/examples/device.json', import.meta.url)));
const idPattern = new RegExp(defs.Id.pattern);

test('status is a shape plus a word, simulated and pending included', () => {
  assert.equal(statusShape({ status: 'online' }), '●');
  assert.equal(statusShape({ status: 'offline' }), '○');
  assert.equal(statusShape({ status: 'never_seen' }), '◌');
  assert.equal(statusShape({ status: 'online', simulated: true }), '◍');
  assert.equal(statusShape({ status: 'pending' }), '!');
  assert.equal(statusOf({ status: 'bogus' }), 'never_seen');
  for (const s of ['online', 'offline', 'never_seen', 'simulated', 'pending']) assert.ok(t.has(`status.${s}`));
});

test('ago and formatValue', () => {
  const now = 1_000_000_000;
  assert.equal(ago(now - 4000, now, t), '4 s ago');
  assert.equal(ago(now - 3 * 3600_000, now, t), '3 h ago');
  assert.equal(ago(undefined, now, t), 'never');
  assert.equal(formatValue(21.44, 'C'), '21.4 C');
  assert.equal(formatValue(40, '%'), '40 %');
  assert.equal(formatValue(true), 'on');
  assert.equal(formatValue(null), '—');
});

test('device rows from the contract example', () => {
  const latest = new Map([['temp', { value: 21.4, ts: 1 }], ['led', { value: false, ts: 1 }]]);
  const row = deviceRow(example, latest, example.last_seen + 4000, t);
  assert.equal(row.name, example.name);
  assert.equal(row.shape, '●');
  assert.equal(row.summary, 'temp 21.4 C · led off');
  assert.equal(row.freshness, '4 s ago');
  const off = deviceRow({ ...example, status: 'offline' }, latest, example.last_seen + 3 * 3600_000, t);
  assert.equal(off.freshness, 'last seen 3 h ago');
});

test('sorting and filtering the device list', () => {
  const ds = [{ name: 'b', status: 'offline' }, { name: 'a', status: 'online' }, { name: 'c', status: 'pending' }, { name: 'd', status: 'online', simulated: true, tags: ['bench'] }];
  assert.deepEqual(sortDevices(ds).map((d) => d.name), ['c', 'a', 'd', 'b']);
  assert.deepEqual(filterDevices(ds, 'BEN').map((d) => d.name), ['d']);
  assert.equal(filterDevices(ds, '').length, 4);
});

test('context rows and event rows', () => {
  const row = contextRow({ id: 'studio', name: 'Studio', tone: 2 }, { devices: { total: 2, online: 2 }, metrics: [{ metric: 'temp', unit: 'C', devices: 2, avg: 21.75 }] }, t);
  assert.equal(row.summary, 'avg temp 21.8 C · 2/2 online');
  for (const type of defs.Event.properties.type.enum) {
    const r = eventRow({ id: 1, ts: 0, type, message: 'm' }, 1000, t);
    assert.notEqual(r.typeWord, `event.${type}`, `catalogue has a word for ${type}`);
    assert.notEqual(r.shape, '·', `shape for ${type}`);
  }
});

test('serial ring: keeps order, ignores duplicates, inserts late backfill, caps at 5,000 lines', () => {
  const r = new SerialRing();
  r.push([{ seq: 5, ts: 1, dir: 'rx', text: 'e' }, { seq: 6, ts: 1, dir: 'rx', text: 'f' }]);
  r.push([{ seq: 6, ts: 1, dir: 'rx', text: 'f' }, { seq: 7, ts: 1, dir: 'info', text: 'released for upload' }]);
  r.push([{ seq: 3, ts: 1, dir: 'rx', text: 'c' }]);
  assert.deepEqual(r.lines.map((l) => l.seq), [3, 5, 6, 7]);
  assert.equal(r.view('c').length, 1);
  assert.equal(r.view('upload').length, 1);
  const big = new SerialRing();
  big.push(Array.from({ length: 5200 }, (_, i) => ({ seq: i, ts: i, dir: 'rx', text: `l${i}` })));
  assert.equal(big.lines.length, 5000);
  assert.equal(big.lines[0].seq, 200);
  assert.equal(big.dropped, 200);
});

test('serial line display sets Twinlet markers apart and never alters device text', () => {
  assert.equal(lineText({ dir: 'info', text: 'released for upload' }), '— released for upload —');
  assert.equal(lineText({ dir: 'tx', text: 'led on' }), '> led on');
  assert.equal(lineText({ dir: 'rx', text: '<script>alert(1)</script>' }), '<script>alert(1)</script>');
});

test('bridge preview guesses json, kv and csv like the daemon\'s auto format', () => {
  const rx = (text) => ({ dir: 'rx', text });
  assert.deepEqual(previewBridge([rx('temp=21.4 hum=40')]), { format: 'kv', values: { temp: 21.4, hum: 40 } });
  assert.deepEqual(previewBridge([rx('{"temp":21.4,"door":true,"name":"x"}')]), { format: 'json', values: { temp: 21.4, door: true } });
  assert.deepEqual(previewBridge([rx('1.5, 2, 3')]), { format: 'csv', values: { v1: 1.5, v2: 2, v3: 3 } });
  assert.equal(previewBridge([rx('ets Jul 29 2019 12:21:46'), { dir: 'info', text: 'temp=1' }]), null);
});

test('the demo chip shows for the bundled area or demo-tagged devices', () => {
  assert.equal(isDemoWorkspace([{ id: 'x', source: 'bundled' }], []), true);
  assert.equal(isDemoWorkspace([], [{ tags: ['demo'] }]), true);
  assert.equal(isDemoWorkspace([{ id: 'home', source: 'overpass' }], [{ tags: [] }]), false);
});

test('sparkline points fit the box', () => {
  const pts = sparkline([{ ts: 0, value: 1 }, { ts: 10, value: 3 }, { ts: 20, value: null }, { ts: 30, value: 2 }], 100, 40);
  assert.equal(pts, '0.0,40.0 33.3,0.0 100.0,20.0');
  assert.equal(sparkline([{ ts: 0, value: 1 }], 100, 40), '');
});

test('command arguments are coerced to their declared types', () => {
  const decl = { name: 'set', args: { on: 'bool', level: 'int', gain: 'number', label: 'string' } };
  assert.deepEqual(coerceArgs(decl, { on: true, level: '3', gain: '0.5', label: 7 }), { on: true, level: 3, gain: 0.5, label: '7' });
  assert.throws(() => coerceArgs(decl, { on: false, level: 'x', gain: '1', label: '' }), /level/);
});

test('the rule sentence builds a Rule that fits the contract', () => {
  const rule = buildRule({ id: slug('Studio temp gt 28'), name: 'temp above 28', scope: { context_id: 'studio' }, aggregate: 'avg', metric: 'temp', windowMin: '5', op: 'gt', value: '28', holdMin: '1' });
  assert.match(rule.id, idPattern);
  assert.deepEqual({ window_s: rule.window_s, hold_s: rule.hold_s, value: rule.value, kind: rule.kind }, { window_s: 300, hold_s: 60, value: 28, kind: 'threshold' });
  const allowed = new Set(Object.keys(defs.Rule.properties));
  for (const k of Object.keys(rule)) assert.ok(allowed.has(k), `Rule has no property ${k}`);
  for (const k of defs.Rule.required) assert.ok(k in rule, `missing ${k}`);
});

test('slugs always match the Id pattern', () => {
  for (const s of ['Desk sensor', '  --Weird__Name!!  ', 'Çay ocağı', '', 'x'.repeat(80), '-a-', '12 Garden']) assert.match(slug(s), idPattern, s);
});
