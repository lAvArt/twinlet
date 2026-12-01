// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// JSON-RPC 2.0 over the studio server's /rpc WebSocket (contracts/control-api/methods.json: one message per text
// frame). The first request on every connection is `hello`; calls made before it completes wait for it. The
// connection is re-established with back-off after a drop, and the caller re-subscribes in `onOpen`.

export class RpcError extends Error {
  constructor(error) {
    const data = error && typeof error.data === 'object' && error.data ? error.data : {};
    super(typeof data.message === 'string' ? data.message : String(error?.message ?? 'Request failed'));
    this.name = 'RpcError';
    this.rpcCode = error?.code ?? -32000;
    this.code = typeof data.code === 'string' ? data.code : this.rpcCode === -32601 ? 'UNSUPPORTED' : 'INTERNAL';
    this.hint = typeof data.hint === 'string' ? data.hint : '';
    this.retryable = data.retryable === true;
    this.details = data.details && typeof data.details === 'object' ? data.details : {};
  }
}

export function isApprovalRequired(result) {
  return !!result && typeof result === 'object' && result.status === 'approval_required' && !!result.approval;
}

export class RpcClient {
  /**
   * @param {object} o
   * @param {string} o.url            the studio server's /rpc WebSocket URL (same origin as the page)
   * @param {Function} [o.WebSocket]  injectable for tests
   * @param {object} o.hello          {client, version, contracts_version}
   * @param {Function} [o.onNotification] (method, params)
   * @param {Function} [o.onState]    ('connecting'|'open'|'closed', detail)
   * @param {Function} [o.onOpen]     called after every successful hello (initial and reconnect)
   */
  constructor(o) {
    this.url = o.url;
    this.WS = o.WebSocket || globalThis.WebSocket;
    this.hello = o.hello;
    this.onNotification = o.onNotification || (() => {});
    this.onState = o.onState || (() => {});
    this.onOpen = o.onOpen || (() => {});
    this.timers = o.timers || { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h) };
    this.nextId = 1;
    this.pending = new Map();
    this.queue = [];
    this.ready = false;
    this.closed = false;
    this.attempt = 0;
    this.ws = null;
    this.helloResult = null;
    // Recent outgoing requests, newest last. Read by the end-to-end test; contains no secrets because the studio
    // never logs `wifi.set` parameters (see `call`).
    this.log = [];
  }

  connect() {
    this.closed = false;
    this.onState('connecting');
    let ws;
    try {
      ws = new this.WS(this.url);
    } catch (err) {
      this.scheduleReconnect(err);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.send({ jsonrpc: '2.0', id: this.nextId++, method: 'hello', params: this.hello }, (err, result) => {
        if (err) {
          this.onState('closed', err);
          this.closed = true;
          ws.close();
          return;
        }
        this.helloResult = result;
        this.ready = true;
        this.attempt = 0;
        this.onState('open', result);
        const queued = this.queue.splice(0);
        for (const q of queued) this.send(q.msg, q.cb);
        Promise.resolve().then(() => this.onOpen(result));
      }, true);
    };
    ws.onmessage = (event) => this.receive(event.data);
    ws.onclose = () => {
      const wasReady = this.ready;
      this.ready = false;
      for (const [, p] of this.pending) p.cb(new RpcError({ code: -32000, data: { code: 'DAEMON_UNAVAILABLE', message: 'The connection to Twinlet was lost.', retryable: true } }));
      this.pending.clear();
      if (this.closed) return;
      this.onState('closed', wasReady ? 'lost' : 'unreachable');
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose follows and handles it.
    };
  }

  scheduleReconnect() {
    if (this.closed) return;
    const delays = [500, 1000, 2000, 5000];
    const ms = delays[Math.min(this.attempt, delays.length - 1)];
    this.attempt++;
    this.reconnectTimer = this.timers.setTimeout(() => this.connect(), ms);
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) this.timers.clearTimeout(this.reconnectTimer);
    if (this.ws) this.ws.close();
  }

  send(msg, cb, bypassQueue = false) {
    if (!bypassQueue && !this.ready) {
      this.queue.push({ msg, cb });
      return;
    }
    this.pending.set(msg.id, { cb, method: msg.method });
    try {
      this.ws.send(JSON.stringify(msg));
    } catch (err) {
      this.pending.delete(msg.id);
      cb(new RpcError({ code: -32000, data: { code: 'DAEMON_UNAVAILABLE', message: String(err?.message || err) } }));
    }
  }

  receive(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.cb(new RpcError(msg.error));
      else p.cb(null, msg.result);
    } else if (msg && typeof msg.method === 'string') {
      try {
        this.onNotification(msg.method, msg.params || {});
      } catch (err) {
        console.error('notification handler failed', msg.method, err);
      }
    }
  }

  /** call('device.list', {}) → Promise<result>; rejects with RpcError. */
  call(method, params = {}) {
    const entry = { method, at: Date.now(), params: method === 'wifi.set' ? { ssid: params.ssid } : params };
    this.log.push(entry);
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
    return new Promise((resolve, reject) => {
      const msg = { jsonrpc: '2.0', id: this.nextId++, method, params };
      this.send(msg, (err, result) => (err ? reject(err) : resolve(result)));
    });
  }
}
