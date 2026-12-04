// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The device manager's pure logic (lib/devmgr.js, lib/devsummary.js): rows, search and chips, sorting, grouping, the
// virtual window, selection ranges, the baud list, the Settings model (validation, dirty diff, the Save plan), the
// settings file, duplicates and a board that moved to another port.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as M from '../lib/devmgr.js';
import * as S from '../lib/devsummary.js';

const NOW = 1796140900000;
const USB = { vid: '303a', pid: '1001', serial: 'AA', by_id: 'usb-Espressif-AA' };
const bench = { id: 'bench-board', name: 'Bench board', kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32c6', status: 'online', last_seen: NOW - 1000, transport: { type: 'serial', port: '/dev/ttyACM0', baud: 115200, usb: USB }, firmware: { name: 'cue-light', ver: '0.1.0' }, tags: ['bench'], notes: '', interval_ms: 5000, metrics: [], commands: [], created_at: 1 };
const garden = { id: 'garden', name: 'Garden probe', kind: 'arduino', simulated: false, board: null, status: 'offline', last_seen: NOW - 3600e3, transport: { type: 'serial', port: '/dev/ttyUSB0', baud: 9600 }, tags: [], interval_ms: 10000, metrics: [], commands: [], created_at: 1 };
const climate = { id: 'desk-climate', name: 'Desk climate', kind: 'sim', simulated: true, status: 'online', last_seen: NOW, transport: { type: 'tcp' }, tags: ['desk'], interval_ms: 2000, metrics: [], commands: [], created_at: 1 };
const pi = { id: 'pi-green', name: 'Pi greenhouse', kind: 'linux', simulated: false, status: 'offline', last_seen: NOW - 7200e3, transport: { type: 'ssh', target: 'pi@green.local' }, tags: [], metrics: [], commands: [], created_at: 1 };
const lan = { id: 'esp32c6-garden', name: 'esp32c6-garden', kind: 'arduino', simulated: false, status: 'pending', last_seen: NOW - 120e3, board: 'esp32:esp32:esp32c6', transport: { type: 'tcp', peer: '192.168.1.40:51234' }, metrics: [], commands: [], created_at: 1 };
const ports = [{ port: '/dev/ttyACM0', access: 'ok', state: 'device', device_id: 'bench-board', usb: USB }];

function rows() {
  return [
    M.managerRow(bench, { conn: { state: 'online' }, ports, contexts: [{ id: 'bench', name: 'Bench', via: 'assigned' }] }),
    M.managerRow(garden, { conn: { state: 'silent' }, ports, alert: false, ambiguous: true }),
    M.managerRow(climate, { contexts: [{ id: 'bench', name: 'Bench', via: 'inside' }, { id: 'desk', name: 'Desk', via: 'assigned' }] }),
    M.managerRow(pi, { alert: true }),
    M.managerRow(lan, {}),
  ];
}

test('rows: state words from the connection for USB boards, pending for LAN devices, simulated for simulators', () => {
  const [b, g, c, p, l] = rows();
  assert.equal(b.state, 'online');
  assert.equal(g.state, 'silent');
  assert.equal(g.ambiguous, true);
  assert.equal(c.state, 'simulated');
  assert.equal(c.kind, 'sim');
  assert.equal(p.state, 'offline');
  assert.equal(p.rank > g.rank, true, 'a triggered rule outranks every state');
  assert.equal(l.state, 'pending');
  assert.equal(b.conn.type, 'usb');
  assert.equal(b.conn.present, true);
  assert.equal(g.conn.present, false);
  assert.equal(b.family, 'esp32');
  assert.equal(p.family, 'linux');
  assert.equal(b.boardName, 'ESP32-C6');
  assert.equal(b.firmware, 'cue-light 0.1.0');
});

test('search covers name, id, board, port, address, SSH target, tags and notes; every word must match', () => {
  const r = rows();
  const ids = (f) => M.filterRows(r, f).map((x) => x.id);
  assert.deepEqual(ids({ q: 'ttyacm0' }), ['bench-board']);
  assert.deepEqual(ids({ q: 'green.local' }), ['pi-green']);
  assert.deepEqual(ids({ q: '192.168' }), ['esp32c6-garden']);
  assert.deepEqual(ids({ q: 'desk' }), ['desk-climate']);
  assert.deepEqual(ids({ q: 'esp32c6 bench' }), ['bench-board']);
});

test('chips: one status at a time, Real/Simulated, and Type / Context / Board menus (or inside, and across)', () => {
  const r = rows();
  const ids = (f) => M.filterRows(r, f).map((x) => x.id).sort();
  assert.deepEqual(ids({ status: 'online' }), ['bench-board', 'desk-climate']);
  assert.deepEqual(ids({ status: 'offline' }), ['garden', 'pi-green']);
  assert.deepEqual(ids({ status: 'alerts' }), ['garden', 'pi-green']);
  assert.deepEqual(ids({ status: 'pending' }), ['esp32c6-garden']);
  assert.deepEqual(ids({ origin: 'sim' }), ['desk-climate']);
  assert.deepEqual(ids({ origin: 'real', status: 'online' }), ['bench-board']);
  assert.deepEqual(ids({ kinds: ['linux', 'sim'] }), ['desk-climate', 'pi-green']);
  assert.deepEqual(ids({ contexts: ['bench'] }), ['bench-board', 'desk-climate']);
  assert.deepEqual(ids({ contexts: [''] }), ['esp32c6-garden', 'garden', 'pi-green']);
  assert.deepEqual(ids({ families: ['esp32'] }), ['bench-board', 'esp32c6-garden']);
  assert.deepEqual(ids({ families: ['esp32'], status: 'online' }), ['bench-board']);
  const counts = M.chipCounts(r, {});
  assert.equal(counts.all, 5);
  assert.equal(counts.pending, 1);
  assert.equal(counts.real, 4);
  assert.equal(counts.sim, 1);
  assert.equal(M.filtersActive({}), false);
  assert.equal(M.filtersActive({ families: ['esp32'] }), true);
});

test('sorting: status by urgency (alert first), name A→Z, newest seen first; desc reverses; ties keep name order', () => {
  const r = rows();
  assert.deepEqual(M.sortRows(r, 'status').map((x) => x.id), ['pi-green', 'garden', 'esp32c6-garden', 'bench-board', 'desk-climate']);
  assert.deepEqual(M.sortRows(r, 'name').map((x) => x.name), ['Bench board', 'Desk climate', 'esp32c6-garden', 'Garden probe', 'Pi greenhouse']);
  assert.deepEqual(M.sortRows(r, 'name', 'desc').map((x) => x.name)[0], 'Pi greenhouse');
  assert.equal(M.sortRows(r, 'seen')[0].id, 'desk-climate');
  assert.deepEqual(M.sortRows(r, 'board').slice(-2).map((x) => x.boardName), ['', ''], 'no board goes last');
  assert.equal(M.sortRows(r, 'contexts')[0].id, 'desk-climate');
  const again = M.sortRows([...r].reverse(), 'kind').map((x) => x.id);
  assert.deepEqual(again, M.sortRows(r, 'kind').map((x) => x.id), 'stable whatever the input order');
});

test('grouping by context (a device in two contexts is in both; none last), by type and by connection; folding', () => {
  const r = M.sortRows(rows(), 'name');
  const g = M.groupRows(r, 'context', [{ id: 'bench', name: 'Bench' }, { id: 'desk', name: 'Desk' }]);
  assert.deepEqual(g.map((x) => [x.id, x.rows.length]), [['bench', 2], ['desk', 1], ['', 3]]);
  assert.deepEqual(M.groupRows(r, 'kind').map((x) => x.id), ['arduino', 'linux', 'sim']);
  assert.deepEqual(M.groupRows(r, 'connection').map((x) => x.id), ['usb', 'lan', 'ssh', 'sim']);
  const items = M.flattenGroups(g, new Set(['context:desk']));
  assert.equal(items.filter((i) => i.type === 'group').length, 3);
  assert.equal(items.filter((i) => i.type === 'row').length, 5);
  assert.equal(new Set(items.map((i) => i.key)).size, items.length, 'every item has its own key');
  const flat = M.flattenGroups(M.groupRows(r, 'none'));
  assert.deepEqual(flat.map((i) => i.key), r.map((x) => `r:${x.id}`));
});

test('the virtual window: everything up to 200 items; above, the rows in view plus 8 each side, spacers for the rest', () => {
  assert.deepEqual(M.windowOf(150, 0, 600), { start: 0, end: 150, padTop: 0, padBottom: 0, virtual: false });
  const w = M.windowOf(1000, 3200, 640);
  assert.equal(w.virtual, true);
  assert.equal(w.start, 100 - 8);
  assert.equal(w.end, w.start + 20 + 16);
  assert.equal(w.padTop + (w.end - w.start) * 32 + w.padBottom, 1000 * 32);
  const end = M.windowOf(1000, 1e9, 640);
  assert.equal(end.end, 1000);
  assert.equal(M.scrollToShow(50, 0, 640), 50 * 32 + 32 - 640);
  assert.equal(M.scrollToShow(5, 0, 640), 0);
  assert.equal(M.scrollToShow(2, 500, 640), 64);
});

test('selection: a range in table order, and ids that left the list are dropped', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(M.rangeIds(order, 'b', 'd'), ['b', 'c', 'd']);
  assert.deepEqual(M.rangeIds(order, 'e', 'c'), ['c', 'd', 'e']);
  assert.deepEqual(M.rangeIds(order, 'zz', 'c'), ['c']);
  assert.deepEqual([...M.pruneSelection(new Set(['a', 'x']), order)], ['a']);
});

test('columns: defaults, the narrow set, a remembered choice, and Name is always there', () => {
  assert.deepEqual(M.visibleColumns(null, 1100), ['status', 'name', 'kind', 'board', 'connection', 'seen', 'contexts']);
  assert.deepEqual(M.visibleColumns(null, 860), ['status', 'name', 'board', 'connection', 'contexts'], 'the table area, not the window');
  assert.deepEqual(M.visibleColumns(['firmware', 'id'], 1600), ['name', 'firmware', 'id']);
});

test('the baud list: the common speeds first (115200 the default, 74880 for ESP8266), then 300 … 1000000; validity', () => {
  assert.deepEqual(S.COMMON_BAUD_RATES, [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600, 1500000, 2000000]);
  assert.equal(S.DEFAULT_BAUD_RATE, 115200);
  assert.equal(S.OTHER_BAUD_RATES[0], 300);
  assert.equal(new Set([...S.COMMON_BAUD_RATES, ...S.OTHER_BAUD_RATES]).size, S.COMMON_BAUD_RATES.length + S.OTHER_BAUD_RATES.length);
  assert.equal(S.validBaud(250000), true);
  assert.equal(S.validBaud(299), false);
  assert.equal(S.validBaud(4000001), false);
  assert.equal(S.validBaud(115200.5), false);
  assert.equal(M.parseBaud('1 500 000'), 1500000);
  assert.equal(M.parseBaud('1,000,000'), 1000000);
  assert.ok(Number.isNaN(M.parseBaud('fast')));
});

test('settings model from a device: transport, the browser preferences, assigned contexts only', () => {
  const s = M.settingsFrom(bench, { prefs: { line_ending: 'crlf' }, contexts: [{ context_id: 'bench', via: 'assigned' }, { context_id: 'studio', via: 'inside' }] });
  assert.equal(s.transport, 'serial');
  assert.equal(s.port, '/dev/ttyACM0');
  assert.equal(s.baud, 115200);
  assert.equal(s.line_ending, 'crlf');
  assert.equal(s.reset_on_open, false, 'reset on open is off by default');
  assert.equal(s.auto_open, false);
  assert.deepEqual(s.contexts, ['bench']);
  assert.equal(s.protocol, 'tlp');
  assert.equal(M.settingsFrom({ ...garden, bridge: { format: 'kv' } }).protocol, 'kv');
  assert.equal(M.settingsFrom({ ...garden, transport: { type: 'serial', port: '/dev/ttyUSB0' } }).baud, 115200);
  const sim = M.settingsFrom(climate, { sim: { spec: { id: 'desk-climate', name: 'Desk climate', interval_ms: 2000, metrics: [{ key: 'temp', unit: 'C', signal: { kind: 'sine', min: 18, max: 24, period_s: 600 } }] } } });
  assert.equal(sim.kind, 'sim');
  assert.equal(sim.sim_interval_ms, 2000);
  assert.equal(sim.sim_metrics[0].signal.kind, 'sine');
});

test('validation in plain words: name, tags, notes, interval, baud, port, SSH target, height, signals', () => {
  const base = M.settingsFrom(bench, {});
  assert.deepEqual(M.validateSettings(base), {});
  const bad = M.validateSettings({ ...base, name: ' ', tags: ['a,b'], notes: 'x'.repeat(501), interval_ms: 50, baud: 299, port: 'COM3' });
  assert.deepEqual(bad, { name: 'dm.err.name_needed', tags: 'dm.err.tags', notes: 'dm.err.notes_long', interval_ms: 'dm.err.interval', baud: 'dm.err.baud', port: 'dm.err.port' });
  assert.equal(M.validateSettings({ ...base, name: 'x'.repeat(61) }).name, 'dm.err.name_long');
  assert.equal(M.validateSettings({ ...base, tags: Array.from({ length: 17 }, (_, i) => `t${i}`) }).tags, 'dm.err.tags');
  const ssh = M.settingsFrom(pi, {});
  assert.deepEqual(M.validateSettings(ssh), {});
  assert.equal(M.validateSettings({ ...ssh, target: 'pi at green' }).target, 'dm.err.target');
  assert.deepEqual(M.validateSettings({ ...ssh, target: 'greenhouse' }), {}, 'a Host alias from ~/.ssh/config is fine');
  const placed = M.settingsFrom({ ...bench, position: { lat: 1, lon: 2, height_m: 2 } });
  assert.equal(M.validateSettings({ ...placed, height_m: 1200 }).height_m, 'dm.err.height');
  const sim = M.settingsFrom(climate, { sim: { spec: { id: 'x', interval_ms: 2000, metrics: [{ key: 'temp', signal: { kind: 'sine', min: 1 } }] } } });
  assert.equal(M.validateSettings({ ...sim, sim_metrics: [{ key: 'temp', signal: { kind: 'sine', min: NaN } }] }).sim_metrics, 'dm.err.signal');
});

test('dirty diff: only what changed; tags and contexts compare as sets', () => {
  const base = M.settingsFrom(bench, { contexts: [{ context_id: 'a' }, { context_id: 'b' }] });
  assert.deepEqual(M.settingsDiff(base, { ...base }), []);
  assert.deepEqual(M.settingsDiff(base, { ...base, contexts: ['b', 'a'] }), []);
  assert.deepEqual(M.settingsDiff(base, { ...base, name: 'New', baud: 9600, line_ending: 'none' }), ['name', 'baud', 'line_ending']);
});

test('the Save plan: one device.update, serial.set_board when the port is here, contexts, height, browser prefs, the speed on an open port', () => {
  const dev = { ...bench, position: { lat: 1, lon: 2, height_m: 2 } };
  const base = M.settingsFrom(dev, { contexts: [{ context_id: 'a', via: 'assigned' }] });
  const draft = { ...base, name: 'Bench C6', board: 'esp32:esp32:esp32s3', tags: ['bench', 'lights'], baud: 921600, contexts: ['b'], height_m: 3, reset_on_open: true };
  const plan = M.settingsPlan(base, draft, { device: dev, portPresent: true, portOpen: true });
  assert.deepEqual(plan.update, { device_id: 'bench-board', name: 'Bench C6', board: 'esp32:esp32:esp32s3', tags: ['bench', 'lights'], transport: { type: 'serial', port: '/dev/ttyACM0', baud: 921600, usb: USB } });
  assert.deepEqual(plan.setBoard, { port: '/dev/ttyACM0', fqbn: 'esp32:esp32:esp32s3' });
  assert.deepEqual(plan.assign, ['b']);
  assert.deepEqual(plan.unassign, ['a']);
  assert.deepEqual(plan.place, { device_id: 'bench-board', position: { lat: 1, lon: 2, height_m: 3 } });
  assert.deepEqual(plan.prefs, { line_ending: 'lf', auto_open: false, reset_on_open: true, timestamps: true });
  assert.deepEqual(plan.reopen, { port: '/dev/ttyACM0', baud: 921600 });
  const away = M.settingsPlan(base, { ...base, board: 'esp32:esp32:esp32s3' }, { device: dev, portPresent: false });
  assert.equal(away.setBoard, null, 'no serial.set_board for a port that is not plugged in');
  assert.deepEqual(away.update, { device_id: 'bench-board', board: 'esp32:esp32:esp32s3' });
  const moved = M.settingsPlan(base, { ...base, port: '/dev/ttyACM1' }, { device: dev, usbFor: () => ({ vid: '303a', pid: '1001', serial: 'AA' }) });
  assert.deepEqual(moved.update.transport, { type: 'serial', port: '/dev/ttyACM1', baud: 115200, usb: { vid: '303a', pid: '1001', serial: 'AA' } });
  assert.equal(moved.reopen, null);
  const nothing = M.settingsPlan(base, { ...base }, { device: dev });
  assert.equal(nothing.update, null);
  assert.equal(nothing.prefs, null);
  const ssh = M.settingsFrom(pi);
  assert.deepEqual(M.settingsPlan(ssh, { ...ssh, target: 'pi@other.local' }, { device: pi }).update, { device_id: 'pi-green', transport: { type: 'ssh', target: 'pi@other.local' } });
  const spec = { id: 'desk-climate', name: 'Desk climate', interval_ms: 2000, metrics: [{ key: 'temp', unit: 'C', signal: { kind: 'sine', min: 18, max: 24, period_s: 600 } }] };
  const sb = M.settingsFrom(climate, { sim: { spec } });
  const sp = M.settingsPlan(sb, { ...sb, sim_interval_ms: 1000, sim_metrics: [{ key: 'temp', unit: 'C', signal: { kind: 'sine', min: 10, max: 30, period_s: 60 } }] }, { device: climate, sim: { spec } });
  assert.equal(sp.update, null);
  assert.deepEqual(sp.sim, { sim_id: 'desk-climate', spec: { ...spec, interval_ms: 1000, metrics: [{ key: 'temp', unit: 'C', signal: { kind: 'sine', min: 10, max: 30, period_s: 60 } }] } });
});

test('interval choices keep a custom value; the text is short', () => {
  assert.deepEqual(M.intervalChoices(5000).map((c) => c.label), ['1 s', '2 s', '5 s', '10 s', '30 s', '1 min', '5 min']);
  assert.equal(M.intervalChoices(1500).find((c) => c.custom).label, '1.5 s');
  assert.equal(S.intervalText(250), '250 ms');
  assert.equal(S.intervalText(7200000), '2 h');
});

test('the settings file: no keys, Wi-Fi or LAN address; importing fills the form; foreign files are refused', () => {
  const dev = { ...bench, wifi_pass: 'hunter2', key: 'k' };
  const file = M.exportSettings(dev, { prefs: { line_ending: 'cr' }, now: NOW });
  const text = JSON.stringify(file);
  assert.doesNotMatch(text, /hunter2|"key"/);
  assert.equal(file.format, 'twinlet.device-settings');
  assert.equal(M.exportSettings(lan).device.transport.peer, undefined, 'the LAN address stays out');
  const draft = M.settingsFrom(garden);
  const r = M.importSettings(text, draft);
  assert.equal(r.ok, true);
  assert.equal(r.patch.name, 'Bench board');
  assert.equal(r.patch.board, 'esp32:esp32:esp32c6');
  assert.equal(r.patch.baud, 115200);
  assert.equal(r.patch.line_ending, 'cr');
  assert.equal(r.patch.id, undefined, 'never the id');
  assert.equal(r.patch.port, undefined, 'never the port');
  assert.deepEqual(M.importSettings('{', draft).problems, ['dm.import.not_json']);
  assert.deepEqual(M.importSettings({ format: 'x' }, draft).problems, ['dm.import.not_ours']);
  assert.deepEqual(M.importSettings({ ...file, version: 2 }, draft).problems, ['dm.import.version']);
  assert.deepEqual(M.importSettings(file, M.settingsFrom(climate)).problems, ['dm.import.other_kind']);
  const many = M.exportMany([{ device: bench }, { device: climate }], NOW);
  assert.equal(many.devices.length, 2);
});

test('duplicate: a copy with a free id, same type, board, tags, notes and interval, not connected; a simulator copies its spec', () => {
  const d = M.duplicateParams(bench, { taken: ['bench-board', 'bench-board-copy'] });
  assert.deepEqual(d, { method: 'device.add', params: { id: 'bench-board-copy-2', name: 'Bench board copy', kind: 'arduino', board: 'esp32:esp32:esp32c6', tags: ['bench'], interval_ms: 5000 } });
  const s = M.duplicateParams(climate, { sim: { spec: { id: 'desk-climate', name: 'Desk climate', uid: 'sim-desk-climate', metrics: [] } }, taken: [] });
  assert.equal(s.method, 'sim.create');
  assert.equal(s.params.spec.id, 'desk-climate-copy');
  assert.equal(s.params.spec.uid, undefined);
  assert.equal(M.freeId('x'.repeat(50), []).length, 40);
});

test('a board that re-enumerated: same USB serial (or by-id) under another node; none when its own node is there', () => {
  const moved = M.movedPort(bench, [{ port: '/dev/ttyACM1', usb: { ...USB } }]);
  assert.equal(moved.port, '/dev/ttyACM1');
  assert.equal(M.movedPort(bench, [{ port: '/dev/ttyACM0', usb: USB }, { port: '/dev/ttyACM1', usb: USB }]), null);
  assert.equal(M.movedPort(bench, [{ port: '/dev/ttyACM1', usb: { vid: '303a', pid: '1001', serial: 'BB' } }]), null);
  assert.equal(M.movedPort(garden, [{ port: '/dev/ttyUSB1', usb: { vid: '1a86', pid: '7523' } }]), null, 'no USB identity stored: no guess');
  assert.equal(M.movedPort({ ...bench, transport: { ...bench.transport, usb: { vid: '303a', pid: '1001', by_id: 'usb-Espressif-AA' } } }, [{ port: '/dev/ttyACM2', usb: { vid: '303a', pid: '1001', by_id: 'usb-Espressif-AA' } }]).port, '/dev/ttyACM2');
});

test('tags: typed text to a list; the bulk action adds and removes; at most 16', () => {
  assert.deepEqual(M.parseTags('bench, lights  desk,bench'), ['bench', 'lights', 'desk']);
  assert.deepEqual(M.applyTags(['a', 'b'], ['c', 'a'], ['b']), ['a', 'c']);
  assert.equal(M.applyTags([], Array.from({ length: 20 }, (_, i) => `t${i}`)).length, 16);
});

test('browser preferences: read safely, defaults filled in', () => {
  const p = M.readPrefs(JSON.stringify({ a: { line_ending: 'cr', reset_on_open: true, junk: 1 }, b: 'x' }));
  assert.deepEqual(p, { a: { line_ending: 'cr', reset_on_open: true } });
  assert.deepEqual(M.prefsFor(p, 'a'), { line_ending: 'cr', auto_open: false, reset_on_open: true, timestamps: true });
  assert.deepEqual(M.readPrefs('{bad'), {});
});

test('the one-line summary and the pending queue (the panel shows the same, parity-tested)', () => {
  assert.deepEqual(S.settingsSummary(bench, ports), [{ k: 'usb', v: 'ttyACM0' }, { k: 'baud', v: 115200 }, { k: 'board', v: 'ESP32-C6' }, { k: 'every', v: '5 s' }]);
  assert.deepEqual(S.settingsSummary(garden, ports).slice(0, 2), [{ k: 'missing', v: 'ttyUSB0' }, { k: 'baud', v: 9600 }]);
  assert.deepEqual(S.settingsSummary(pi, []), [{ k: 'ssh', v: 'pi@green.local' }]);
  const q = S.pendingQueue([bench, lan, { ...lan, id: 'b', last_seen: NOW - 999e3 }], ['nobody']);
  assert.deepEqual(q.map((x) => x.id), ['b', 'esp32c6-garden']);
  assert.equal(q[1].address, '192.168.1.40:51234');
  assert.equal(S.pendingQueue([lan], { 'esp32c6-garden': true }).length, 0);
});
