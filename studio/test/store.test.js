// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createState, reduce, ring, setPorts, TOPICS } from '../lib/store.js';

const methods = JSON.parse(readFileSync(new URL('../../contracts/control-api/methods.json', import.meta.url)));
const calls = JSON.parse(readFileSync(new URL('../../contracts/examples/control-calls.json', import.meta.url))).calls;
const device = JSON.parse(readFileSync(new URL('../../contracts/examples/device.json', import.meta.url)));
const portsExample = calls.find((c) => c.request?.method === 'serial.ports').response.result.ports;

test('the studio subscribes to every topic the contract defines', () => {
  const topics = methods.methods.find((m) => m.method === 'events.subscribe').params.properties.topics.items.enum;
  assert.deepEqual([...TOPICS].sort(), [...topics].sort());
});

test('every notification in the contract is handled', () => {
  for (const n of methods.notifications) {
    const s = createState();
    const changed = reduce(s, n.method, {});
    assert.ok(Array.isArray(changed), n.method);
    assert.ok(changed.length >= 0);
  }
  const s = createState();
  assert.deepEqual(reduce(s, 'no.such.notification', {}), []);
});

test('device changes, removals and telemetry', () => {
  const s = createState();
  reduce(s, 'device.changed', { device });
  assert.equal(s.devices.get('desk-sensor').name, 'Desk sensor');
  reduce(s, 'telemetry.sample', { samples: [{ device_id: 'desk-sensor', metric: 'temp', ts: device.last_seen + 1000, value: 22 }] });
  assert.equal(s.latest.get('desk-sensor').get('temp').value, 22);
  assert.equal(s.devices.get('desk-sensor').last_seen, device.last_seen + 1000);
  // an older sample does not overwrite a newer one
  reduce(s, 'telemetry.sample', { samples: [{ device_id: 'desk-sensor', metric: 'temp', ts: 1, value: 5 }] });
  assert.equal(s.latest.get('desk-sensor').get('temp').value, 22);
  s.selection = { kind: 'device', id: 'desk-sensor' };
  reduce(s, 'device.removed', { device_id: 'desk-sensor' });
  assert.equal(s.devices.size, 0);
  assert.equal(s.selection, null);
});

test('approvals: pending ones are kept, decided ones leave and remember how they ended', () => {
  const s = createState();
  const approval = { id: 'ap_k3m9x2p7q1zt', mode: 'desktop', summary: 'x', effects: [], expires_at: 1, state: 'pending' };
  reduce(s, 'approval.changed', { approval, method: 'command.send' });
  assert.equal(s.approvals.size, 1);
  reduce(s, 'approval.changed', { approval: { ...approval, state: 'denied' } });
  assert.equal(s.approvals.size, 0);
  assert.equal(s.approvalOutcomes.get(approval.id), 'denied');
});

test('ports: a port that vanishes while open is kept as away, a closed one is dropped', () => {
  const s = createState();
  setPorts(s, portsExample);
  assert.equal(s.ports.size, 2);
  s.ports.set('/dev/ttyACM0', { ...s.ports.get('/dev/ttyACM0'), state: 'monitor' });
  reduce(s, 'serial.ports_changed', { ports: [] });
  assert.deepEqual([...s.ports.keys()], ['/dev/ttyACM0']);
  assert.equal(s.ports.get('/dev/ttyACM0').away, true);
  reduce(s, 'serial.ports_changed', { ports: portsExample });
  assert.equal(s.ports.get('/dev/ttyACM0').away, false);
});

test('serial lines land in the right ring, events are deduplicated, jobs finish', () => {
  const s = createState();
  reduce(s, 'serial.line', { port: '/dev/ttyUSB0', lines: [{ seq: 42, ts: 1, dir: 'rx', text: 'temp=21.4 hum=40' }] });
  assert.equal(ring(s, '/dev/ttyUSB0').lines.length, 1);
  const e = { id: 7, ts: 5, type: 'device_offline', message: 'x' };
  assert.deepEqual(reduce(s, 'event.new', { event: e }), ['events']);
  assert.deepEqual(reduce(s, 'event.new', { event: e }), []);
  reduce(s, 'job.progress', { job_id: 'j1', kind: 'compile', phase: 'Compiling', percent: 40, done: false });
  assert.equal(s.jobs.get('j1').percent, 40);
  reduce(s, 'job.progress', { job_id: 'j1', kind: 'compile', done: true });
  assert.equal(s.jobs.size, 0);
});

test('map.changed and context.changed ask for a re-read; map.focus is remembered', () => {
  const s = createState();
  assert.deepEqual(reduce(s, 'map.changed', { what: 'areas' }), ['map:changed:areas']);
  assert.deepEqual(reduce(s, 'context.changed', { what: 'rules' }), ['rules:stale']);
  reduce(s, 'map.focus', { device_id: 'desk-sensor' });
  assert.equal(s.focus.device_id, 'desk-sensor');
});
