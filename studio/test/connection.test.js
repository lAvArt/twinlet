// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Connection life cycle of real boards (docs/design/11-studio-ia.md § 9): what the ring says, the state of a board,
// the top bar's model and which changes deserve a toast.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { barModel, boardConnections, boardShort, connectionChanges, connectionState, CONN_STATES, portActivity, portMatchesDevice, simSummary } from '../lib/connection.js';

const NOW = 1796140900000;
const USB = { vid: '303a', pid: '1001', serial: '40:4C:CA:57:0D:A8', by_id: 'usb-Espressif_USB_JTAG_serial_debug_unit_40:4C:CA:57:0D:A8-if00' };
const BENCH = { id: 'bench-board', name: 'Bench board', simulated: false, board: 'esp32:esp32:esp32c6', status: 'offline', transport: { type: 'serial', port: '/dev/ttyACM0', usb: USB } };
const PORT = { port: '/dev/ttyACM0', access: 'ok', state: 'closed', usb: USB, native_usb: true, chip: 'Espressif built-in USB (USB-Serial/JTAG)', candidates: [{ fqbn: 'esp32:esp32:esp32c6', name: 'ESP32C6 Dev Module' }, { fqbn: 'esp32:esp32:esp32s3', name: 'ESP32S3 Dev Module' }] };
const info = (dt, text) => ({ ts: NOW + dt, dir: 'info', text });
const tx = (dt, text = '{"t":"challenge","v":1,"nonce":"00"}') => ({ ts: NOW + dt, dir: 'tx', text });
const rx = (dt, text) => ({ ts: NOW + dt, dir: 'rx', text });

test('portActivity reads the newest stretch of the ring: since the open, challenges, prints, hello, the give-up marker', () => {
  const lines = [rx(-60000, 'old text'), info(-50000, 'closed'), info(-12000, 'opened automatically at 115200 baud'), tx(-12000), tx(-10000), rx(-9000, 'ESP-ROM:esp32c6-20220919'), tx(-8000)];
  const a = portActivity(lines);
  assert.equal(a.start, NOW - 12000);
  assert.equal(a.auto, true);
  assert.equal(a.challenges, 3);
  assert.equal(a.rx, 1, 'the text before the last open does not count');
  assert.equal(a.lastRx, NOW - 9000);
  assert.equal(a.hello, false);
  assert.equal(portActivity([...lines, info(0, 'no answer from the board after 10 tries; …')]).noAnswer, true);
  assert.equal(portActivity([info(-3000, 'opened at 115200 baud'), rx(-1000, '{"t":"hello","v":1,"uid":"x"}')]).hello, true);
  assert.equal(portActivity([info(-3000, 'opened at 115200 baud'), info(-1000, 'board restarted, waiting for it to come back')]).away, true);
  assert.equal(portActivity([info(-3000, 'board restarted, waiting for it to come back'), info(-1000, 'board is back')]).away, false, 'back again');
  assert.equal(portActivity([info(-1000, 'closed')]).ended, true);
  assert.deepEqual(portActivity(null).challenges, 0);
  assert.equal(portActivity([tx(-4000), rx(-2000, 'x')]).start, null, 'lines from before a reload: no marker');
  assert.equal(portActivity([tx(-4000), rx(-2000, 'x')]).firstTs, NOW - 4000);
});

test('the daemon\'s link markers decide the state when present, the same for every client', () => {
  const run = (lines) => portActivity([info(-20000, 'opened automatically at 115200 baud'), ...lines]);
  const mon = { ...PORT, state: 'monitor' };
  const silent = run([tx(-20000), tx(-19000), tx(-18000), info(-10000, 'link silent: no answer from the board (3 challenges sent; nothing received since the port opened); still listening.')]);
  assert.equal(silent.link, 'silent');
  assert.equal(silent.linkTs, NOW - 10000);
  assert.equal(silent.probes, 3);
  assert.equal(silent.noAnswer, false, 'the old give-up line is a different marker');
  assert.equal(connectionState(BENCH, mon, silent, NOW), 'silent');
  // Only two challenges and 20 s: inference would also say silent, but a fresh "connecting" marker wins.
  assert.equal(connectionState(BENCH, mon, run([tx(-1000), info(-500, 'link connecting: asking the board for the Twinlet handshake (1 challenge sent)')]), NOW), 'connecting');
  assert.equal(run([info(-500, 'link connecting: asking the board for the Twinlet handshake (no challenge sent yet)')]).probes, 0);
  // A line after the silent marker: printing at once, before the daemon's own printing marker arrives.
  assert.equal(connectionState(BENCH, mon, run([info(-10000, 'link silent: no answer from the board (3 challenges sent)'), rx(-100, 'ESP-ROM:esp32c6-20220919')]), NOW), 'printing');
  // The hello's marker flips it online even before the device record says so; the newest marker counts.
  const hello = run([info(-10000, 'link silent: no answer from the board'), rx(-200, '{"t":"hello","v":1,"uid":"x"}'), info(-200, 'link online: the board answered as bench-board')]);
  assert.equal(hello.link, 'online');
  assert.equal(connectionState(BENCH, mon, hello, NOW), 'online');
  // "Stopped asking" keeps the state it names.
  assert.equal(connectionState(BENCH, mon, run([info(-100, 'link silent: stopped asking after 5 minutes (16 challenges sent); still listening')]), NOW), 'silent');
  // A re-enumeration starts a new stretch: the old silent marker does not leak into it.
  const back = portActivity([info(-30000, 'opened at 115200 baud'), info(-20000, 'link silent: no answer from the board'), info(-5000, 'board restarted, waiting for it to come back'), info(-2000, 'board is back as /dev/ttyACM1')]);
  assert.equal(back.link, null);
  assert.equal(connectionState(BENCH, mon, back, NOW), 'connecting');
  // Port-level states still come first.
  assert.equal(connectionState(BENCH, { ...PORT, state: 'external' }, silent, NOW), 'busy');
});

test('the life cycle: plugged in → connecting → online, silent, printing, restarting, flashing, busy, no access, unplugged', () => {
  const opened = (lines) => portActivity([info(-1000, 'opened at 115200 baud'), ...lines]);
  assert.equal(connectionState(BENCH, null, null, NOW), 'unplugged');
  assert.equal(connectionState({ ...BENCH, status: 'online' }, null, null, NOW), 'online', 'a live session without a port list yet');
  assert.equal(connectionState(BENCH, PORT, null, NOW), 'plugged');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor' }, opened([tx(-1000)]), NOW), 'connecting');
  assert.equal(connectionState({ ...BENCH, status: 'online' }, { ...PORT, state: 'device' }, opened([]), NOW), 'online');
  assert.equal(connectionState(null, { ...PORT, state: 'device' }, opened([]), NOW), 'online', 'no device record yet: the port says it carries one');
  // Silent: ten seconds with nothing, five unanswered challenges, or the broker's own give-up line.
  const quiet = portActivity([info(-11000, 'opened at 115200 baud'), tx(-11000), tx(-9000)]);
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor' }, quiet, NOW), 'silent');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor' }, opened([tx(-900), tx(-700), tx(-500), tx(-300), tx(-100)]), NOW), 'silent');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor' }, opened([info(-10, 'no answer from the board after 10 tries')]), NOW), 'silent');
  // Printing: the board talks, but not the protocol.
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor' }, portActivity([info(-30000, 'opened at 115200 baud'), tx(-30000), rx(-2000, 'temp=21.4')]), NOW), 'printing');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor' }, portActivity([info(-30000, 'opened at 115200 baud'), rx(-12000, 'temp=21.4')]), NOW), 'silent', 'printing stopped 12 s ago');
  // A board that said hello, then went quiet long enough for the daemon to mark it offline.
  assert.equal(connectionState(BENCH, { ...PORT, state: 'device' }, portActivity([info(-90000, 'opened at 115200 baud'), rx(-80000, '{"t":"hello"}')]), NOW), 'silent');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor', away: true }, null, NOW), 'restarting');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'monitor' }, portActivity([info(-1000, 'board restarted, waiting for it to come back')]), NOW), 'restarting');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'flashing' }, null, NOW), 'flashing');
  assert.equal(connectionState(BENCH, { ...PORT, state: 'external', holder: 'arduino-ide' }, null, NOW), 'busy');
  assert.equal(connectionState(BENCH, { ...PORT, access: 'denied' }, null, NOW), 'denied');
  // Network devices have no port.
  assert.equal(connectionState({ id: 'w', transport: { type: 'tcp' }, status: 'online' }, null, null, NOW), 'online');
  assert.equal(connectionState({ id: 'w', transport: { type: 'tcp' }, status: 'offline' }, null, null, NOW), 'offline');
  assert.equal(connectionState({ id: 'w', transport: { type: 'tcp' }, status: 'pending' }, null, null, NOW), 'connecting');
  for (const s of Object.values(CONN_STATES)) assert.ok(s.glyph && ['idle', 'wait', 'ok', 'alert', 'bad'].includes(s.tone));
  const glyphs = Object.entries(CONN_STATES).filter(([k]) => k !== 'offline').map(([, s]) => s.glyph);
  assert.equal(new Set(glyphs).size, glyphs.length, 'every serial state has its own shape (not colour alone)');
});

test('a device finds its port by USB serial number, by-id, then path; boards get a short name', () => {
  assert.equal(portMatchesDevice({ ...PORT, port: '/dev/ttyACM3' }, BENCH), true, 'same adapter under another node name');
  assert.equal(portMatchesDevice({ ...PORT, usb: { ...USB, serial: 'OTHER' } }, BENCH), false);
  assert.equal(portMatchesDevice({ port: '/dev/ttyUSB0' }, { id: 'u', transport: { type: 'serial', port: '/dev/ttyUSB0' } }), true);
  assert.equal(portMatchesDevice({ port: '/dev/ttyUSB1', device_id: 'u' }, { id: 'u', transport: { type: 'serial', port: '/dev/ttyUSB0' } }), true);
  assert.equal(portMatchesDevice(PORT, { id: 't', transport: { type: 'tcp' } }), false);
  assert.equal(boardShort('esp32:esp32:esp32c6'), 'ESP32-C6');
  assert.equal(boardShort('esp32:esp32:esp32s3'), 'ESP32-S3');
  assert.equal(boardShort('esp32:esp32:esp32'), 'ESP32');
  assert.equal(boardShort('arduino:avr:uno', { candidates: [{ fqbn: 'arduino:avr:uno', name: 'Arduino Uno' }] }), 'Arduino Uno');
  assert.equal(boardShort(null, PORT), 'Espressif built-in USB', 'several candidates: the adapter family');
  assert.equal(boardShort(null, { candidates: [{ fqbn: 'x:y:z', name: 'Only one' }] }), 'Only one');
  assert.equal(boardShort(null, null), '');
});

test('boardConnections: devices with their ports, loose ports, network boards; simulators left out; worst first', () => {
  const ports = [{ ...PORT, port: '/dev/ttyACM1', state: 'monitor' }, { port: '/dev/ttyUSB0', access: 'ok', state: 'closed', chip: 'CH340/CH341' }, { port: '/dev/ttyUSB9', access: 'ok', state: 'closed', away: true }];
  const rings = new Map([['/dev/ttyACM1', { lines: [info(-20000, 'opened automatically at 115200 baud'), tx(-20000)] }]]);
  const devices = [BENCH, { id: 'sim', simulated: true, status: 'online', transport: { type: 'tcp' } }, { id: 'wifi', name: 'Garden', simulated: false, status: 'online', transport: { type: 'tcp' } }];
  const list = boardConnections(devices, ports, rings, NOW);
  assert.deepEqual(list.map((e) => [e.key, e.state]), [['dev:bench-board', 'silent'], ['port:/dev/ttyUSB0', 'plugged'], ['dev:wifi', 'online']]);
  assert.equal(list[0].port, '/dev/ttyACM1', 'followed to its new node name');
  assert.equal(list[0].board, 'ESP32-C6');
  assert.equal(list[0].auto, true);
  assert.equal(list[1].board, 'CH340/CH341');
  assert.equal(boardConnections([BENCH], [], null, NOW)[0].state, 'unplugged');
  assert.deepEqual(boardConnections(null, null, null, NOW), []);
  assert.deepEqual(simSummary(devices), { count: 1, online: 1 });
});

test('barModel: chips, a group for many boards, the empty state with simulators', () => {
  const e = (state) => ({ key: state, state, glyph: CONN_STATES[state].glyph, tone: CONN_STATES[state].tone });
  assert.equal(barModel([e('online')], null).mode, 'chips');
  const g = barModel([e('silent'), e('online'), e('plugged')], null, 2);
  assert.equal(g.mode, 'group');
  assert.equal(g.group.count, 3);
  assert.equal(g.group.worst, 'silent');
  assert.deepEqual(g.group.dots.map((d) => d.state), ['silent', 'online', 'plugged']);
  assert.deepEqual(barModel([], { count: 2, online: 1 }), { mode: 'empty', chips: [], group: null, sims: { count: 2, online: 1 } });
  assert.equal(barModel([], { count: 0, online: 0 }).sims, null);
});

test('connectionChanges: nothing on the first look; connected, plugged in, silent, unplugged after that', () => {
  const e = (key, state) => ({ key, state });
  assert.deepEqual(connectionChanges(null, [e('a', 'online')]), []);
  assert.deepEqual(connectionChanges([e('a', 'connecting')], [e('a', 'online')]).map((c) => c.kind), ['connected']);
  assert.deepEqual(connectionChanges([], [e('p', 'plugged')]).map((c) => c.kind), ['plugged']);
  assert.deepEqual(connectionChanges([e('a', 'unplugged')], [e('a', 'connecting')]).map((c) => c.kind), ['plugged']);
  assert.deepEqual(connectionChanges([e('a', 'connecting')], [e('a', 'silent')]).map((c) => c.kind), ['silent']);
  assert.deepEqual(connectionChanges([e('a', 'online')], [e('a', 'unplugged')]).map((c) => c.kind), ['unplugged']);
  assert.deepEqual(connectionChanges([e('a', 'online')], [e('a', 'online')]), []);
  assert.deepEqual(connectionChanges([e('a', 'unplugged')], [e('a', 'unplugged')]), []);
});

test('a quiet open port with an empty ring turns silent ten seconds after it was first seen open (opts.openedAt)', () => {
  const ports = [{ ...PORT, state: 'monitor' }];
  assert.equal(boardConnections([BENCH], ports, null, NOW)[0].state, 'connecting', 'nothing to measure from: still connecting');
  assert.equal(boardConnections([BENCH], ports, null, NOW, { openedAt: { '/dev/ttyACM0': NOW - 4000 } })[0].state, 'connecting');
  assert.equal(boardConnections([BENCH], ports, null, NOW, { openedAt: new Map([['/dev/ttyACM0', NOW - 11000]]) })[0].state, 'silent');
  assert.equal(connectionState(BENCH, { ...ports[0], opened_at: NOW - 11000 }, null, NOW), 'silent', 'the daemon may send opened_at itself later');
  assert.equal(ports[0].opened_at, undefined, 'the input is not changed');
});
