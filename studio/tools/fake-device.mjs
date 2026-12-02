// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// A pretend board for tests: speaks the Twinlet line protocol (contracts/protocol) over TCP to a sandbox daemon on
// loopback, declares the same metrics and commands as the owner's ESP32-C6 cue-light sketch (cue {name: string},
// brightness {percent: int}, led {on: bool}, identify {}), reports every second and acknowledges commands the way
// the Arduino library does (missing or mistyped arguments are refused with the library's words). Never touches a
// serial port. Used by studio/tools/real-e2e.sh.
//
//   node studio/tools/fake-device.mjs --port <link port> [--id bench-board] [--log FILE]

import { appendFileSync } from 'node:fs';
import { connect } from 'node:net';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => { if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]); return acc; }, []));
const id = args.id || 'bench-board';
const CUES = ['off', 'heartbeat', 'breathe', 'aurora', 'rainbow', 'alert', 'ok', 'identify'];
const DECL = { cue: { name: 'string' }, brightness: { percent: 'int' }, led: { on: 'bool' }, identify: null };
const state = { cue: 'heartbeat', led: true, brightness: 60, t0: Date.now() };
const log = (line) => { if (args.log) appendFileSync(args.log, line + '\n'); };

const sock = connect({ host: '127.0.0.1', port: Number(args.port) });
let buf = '';
const send = (msg) => { const line = JSON.stringify(msg); log('> ' + line); sock.write(line + '\n'); };
const typeOk = (v, ty) => (ty === 'bool' ? typeof v === 'boolean' : ty === 'int' ? Number.isInteger(v) : ty === 'number' ? typeof v === 'number' : typeof v === 'string');

function onCmd(m) {
  if (!(m.name in DECL)) return send({ t: 'ack', id: m.id, ok: false, err: 'unknown command' });
  for (const [name, ty] of Object.entries(DECL[m.name] || {})) {
    if (!m.args || !(name in m.args)) return send({ t: 'ack', id: m.id, ok: false, err: `missing argument ${name}` });
    if (!typeOk(m.args[name], ty)) return send({ t: 'ack', id: m.id, ok: false, err: `argument ${name} must be ${ty}` });
  }
  if (m.name === 'cue') {
    if (!CUES.includes(m.args.name)) return send({ t: 'ack', id: m.id, ok: false, err: 'unknown cue; try heartbeat, breathe, aurora, rainbow, alert, ok, identify or off' });
    state.cue = m.args.name;
    return send({ t: 'ack', id: m.id, ok: true, result: { cue: state.cue } });
  }
  if (m.name === 'brightness') { state.brightness = Math.max(0, Math.min(100, m.args.percent)); return send({ t: 'ack', id: m.id, ok: true, result: { led: state.brightness > 0 } }); }
  if (m.name === 'led') { state.led = m.args.on; return send({ t: 'ack', id: m.id, ok: true, result: { led: state.led } }); }
  return send({ t: 'ack', id: m.id, ok: true, result: { cue: 'identify' } });
}

sock.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    log('< ' + line);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.t === 'challenge') {
      send({ t: 'hello', v: 1, uid: `esp32c6-${id}`, id, fw: { name: 'cue-light', ver: '0.1.0', build: 'e7a8bc2b3381' }, board: 'esp32:esp32:esp32c6',
        metrics: [{ k: 'cue', kind: 'string' }, { k: 'led', kind: 'boolean' }, { k: 'uptime_s', u: 's', kind: 'number' }],
        cmds: Object.entries(DECL).map(([n, a]) => (a ? { n, args: a } : { n })), max_line: 1024 });
    } else if (m.t === 'welcome' && m.state === 'approved') {
      setInterval(() => send({ t: 'tel', ts: Date.now(), m: { cue: state.cue, led: state.led, uptime_s: Math.round((Date.now() - state.t0) / 1000) } }), 1000);
    } else if (m.t === 'cmd') onCmd(m);
    else if (m.t === 'ping') send({ t: 'pong' });
    else if (m.t === 'cfg') send({ t: 'ack', id: m.id, ok: true });
  }
});
sock.on('error', (e) => { console.error('fake-device:', e.message); process.exit(1); });
sock.on('close', () => process.exit(0));
console.log(JSON.stringify({ id, port: Number(args.port) }));
