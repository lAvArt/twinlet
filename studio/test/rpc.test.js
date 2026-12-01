// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isApprovalRequired, RpcClient, RpcError } from '../lib/rpc.js';

/** A WebSocket stand-in that answers like the daemon: hello first, then scripted replies. */
function fakeSocketClass(reply) {
  const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.sent = []; sockets.push(this); queueMicrotask(() => this.onopen?.()); }
    send(text) {
      const msg = JSON.parse(text);
      this.sent.push(msg);
      const answer = reply(msg, this);
      if (answer) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...answer }) }));
    }
    push(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
    close() { queueMicrotask(() => this.onclose?.()); }
  }
  return { FakeWS, sockets };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const hello = { client: 'studio', version: '0.1.0', contracts_version: 1 };

test('hello is the first request, and calls made before it wait for it', async () => {
  const { FakeWS, sockets } = fakeSocketClass((m) => (m.method === 'hello' ? { result: { daemon_version: '0.1.0', contracts_version: 1 } } : { result: { ok: true, method: m.method } }));
  const states = [];
  const c = new RpcClient({ url: 'ws://127.0.0.1:1/rpc', WebSocket: FakeWS, hello, onState: (s) => states.push(s) });
  const early = c.call('device.list', {});
  c.connect();
  assert.deepEqual(await early, { ok: true, method: 'device.list' });
  assert.equal(sockets[0].sent[0].method, 'hello');
  assert.deepEqual(sockets[0].sent[0].params, hello);
  assert.deepEqual(states, ['connecting', 'open']);
});

test('errors carry the contract error object (code, message, hint, details)', async () => {
  const data = { code: 'DEVICE_OFFLINE', message: '"Garden Pi" was last seen 3 hours ago.', hint: 'Check its power.', retryable: true, details: { device: 'Garden Pi' } };
  const { FakeWS } = fakeSocketClass((m) => (m.method === 'hello' ? { result: {} } : { error: { code: -32000, message: data.message, data } }));
  const c = new RpcClient({ url: 'ws://x/rpc', WebSocket: FakeWS, hello });
  c.connect();
  await assert.rejects(c.call('command.send', { device_id: 'garden-pi', name: 'pump' }), (err) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.code, 'DEVICE_OFFLINE');
    assert.equal(err.hint, 'Check its power.');
    assert.equal(err.details.device, 'Garden Pi');
    assert.equal(err.retryable, true);
    return true;
  });
  const unknown = new RpcError({ code: -32601, message: 'Method not found' });
  assert.equal(unknown.code, 'UNSUPPORTED');
});

test('notifications go to the handler; replies with unknown ids and garbage are ignored', async () => {
  const seen = [];
  const { FakeWS, sockets } = fakeSocketClass((m) => (m.method === 'hello' ? { result: {} } : null));
  const c = new RpcClient({ url: 'ws://x/rpc', WebSocket: FakeWS, hello, onNotification: (m, p) => seen.push([m, p]) });
  c.connect();
  await tick();
  sockets[0].push({ jsonrpc: '2.0', method: 'theme.changed', params: { theme: { mode: 'dark' } } });
  sockets[0].push({ jsonrpc: '2.0', id: 999, result: {} });
  sockets[0].onmessage({ data: 'not json' });
  assert.deepEqual(seen, [['theme.changed', { theme: { mode: 'dark' } }]]);
});

test('a lost connection fails pending calls and reconnects with back-off, then re-runs onOpen', async () => {
  const timers = [];
  const { FakeWS, sockets } = fakeSocketClass((m) => (m.method === 'hello' ? { result: {} } : null));
  let opened = 0;
  const c = new RpcClient({ url: 'ws://x/rpc', WebSocket: FakeWS, hello, onOpen: () => { opened++; },
    timers: { setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: () => {} } });
  c.connect();
  await tick();
  assert.equal(opened, 1);
  const pending = c.call('serial.read', { port: '/dev/ttyUSB0' });
  sockets[0].close();
  await assert.rejects(pending, (e) => e.code === 'DAEMON_UNAVAILABLE');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 500);
  timers[0].f();
  await tick();
  assert.equal(sockets.length, 2);
  assert.equal(opened, 2);
});

test('the request log never holds a Wi-Fi password', async () => {
  const { FakeWS } = fakeSocketClass((m) => ({ result: m.method === 'hello' ? {} : { ok: true } }));
  const c = new RpcClient({ url: 'ws://x/rpc', WebSocket: FakeWS, hello });
  c.connect();
  await c.call('wifi.set', { ssid: 'home', password: 'hunter2hunter2' });
  assert.equal(JSON.stringify(c.log).includes('hunter2'), false);
  assert.deepEqual(c.log.at(-1).params, { ssid: 'home' });
});

test('approval_required is recognised as a result, not an error', () => {
  assert.equal(isApprovalRequired({ status: 'approval_required', approval: { id: 'ap_k3m9x2p7q1zt' }, next: '…' }), true);
  assert.equal(isApprovalRequired({ ok: true }), false);
  assert.equal(isApprovalRequired(null), false);
});
