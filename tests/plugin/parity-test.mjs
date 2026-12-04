// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Run with: node tests/plugin/parity-test.mjs
//
// The studio (studio/lib/monitor.js, studio/lib/models.js) and the shell
// plugin (lib/model.js) each have their own copy of the serial monitor's and
// the device list's logic, because one is an ES module served to a browser and
// the other is a QML JavaScript resource. This test feeds both the same
// fixtures (tests/fixtures/ui/scenes.json plus edge cases) and requires the
// same answers, so the panel and the studio cannot drift apart: a port's state
// and main action, which board to suggest first, how a line is classified,
// which values are plotted, the status bar, the send history, Copy's text and
// what makes a folded device row ask for attention.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../../lib/model.js');
const S = await import('../../studio/lib/monitor.js');
const SM = await import('../../studio/lib/models.js');
const SD = await import('../../studio/lib/devsummary.js');
const scenes = JSON.parse(readFileSync(new URL('../fixtures/ui/scenes.json', import.meta.url)));
const NOW = 1796140900000;

let passed = 0;
let failed = 0;
function same(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n  ${e.message.split('\n').slice(0, 8).join('\n  ')}`); }
}
const both = (name, studio, plugin, inputs) => same(name, () => {
  for (const args of inputs) assert.deepStrictEqual(plugin(...args), studio(...args), `${name}(${JSON.stringify(args).slice(0, 120)})`);
});

const ports = [
  ...scenes.ports,
  { port: '/dev/ttyUSB1', access: 'ok', state: 'external', holder: 'arduino-ide', chip: 'CP210x', usb: { vid: '10C4', pid: 'EA60' } },
  { port: '/dev/ttyACM2', access: 'ok', state: 'monitor', away: true, native_usb: true },
  { port: '/dev/ttyACM3', access: 'ok', state: 'flashing', candidates: [{ fqbn: 'arduino:avr:uno', name: 'Arduino Uno', why: 'usb id 2341:0043' }] },
  { port: '/dev/ttyS0', access: 'ok', state: 'device', board: 'esp32:esp32:esp32p4', candidates: [] },
  {},
];
const lines = scenes.lines['/dev/ttyACM0'].map((l, i) => ({ seq: i + 1, ts: NOW + l.dt, dir: l.dir, text: l.text }));
const texts = [
  ...lines.map((l) => l.text), '', '{"temp": 21.4, "ok": true, "name": "x"}', '{broken', 'Temp: 21.4', 'a=1 b=2.5 c=-3', 'v=1.2.3',
  'Guru Meditation Error', 'no errors: terrific', 'assertion failed', 'E (12) x', 'W (12) careful', '<b>x=1</b>', 'rst:0x1', 'x'.repeat(300) + '=1',
];

both('portStatus', S.portStatus, P.portStatus, ports.map((p) => [p]));
both('portShortName', S.portShortName, P.portShortName, ports.map((p) => [p.port]));
both('chipBadge', S.chipBadge, P.chipBadge, ports.map((p) => [p]));
both('usbId', S.usbId, P.usbId, ports.map((p) => [p]));
both('boardChoice', S.boardChoice, P.boardChoice, ports.map((p) => [p]));
both('mergePorts', S.mergePorts, P.mergePorts, [[ports, ports.slice(0, 2)], [ports.slice(0, 3), []], [[], ports.slice(0, 1)]]);
same('mergePorts with kept lines', () => assert.deepStrictEqual(P.mergePorts([scenes.ports[2]], [], (p) => p === '/dev/ttyACM1'), S.mergePorts([scenes.ports[2]], [], (p) => p === '/dev/ttyACM1')));
both('parseValues', S.parseValues, P.parseValues, texts.map((t) => [t]));
both('classifyLine', S.classifyLine, P.classifyLine, [...texts.map((t) => [{ dir: 'rx', text: t }]), [{ dir: 'tx', text: 'a=1' }], [{ dir: 'info', text: 'reopened' }], [null]]);
same('LINE_GLYPHS and PORT_GLYPHS', () => { assert.deepStrictEqual(P.LINE_GLYPHS, S.LINE_GLYPHS); assert.deepStrictEqual(P.PORT_GLYPHS, S.PORT_GLYPHS); });
both('shownText', S.shownText, P.shownText, lines.map((l) => [l]));
both('lineMatches', S.lineMatches, P.lineMatches, [[lines[0], 'esp'], [lines[0], 'ESP'], [lines[0], ''], [lines[0], 'zzz'], [{ text: null }, 'a']]);
both('matchSegments', S.matchSegments, P.matchSegments, [['Temp=21 temp=22 TEMP', 'temp'], ['abc', ''], ['', 'a'], ['aaaa', 'aa'], ['<b>', '<']]);
both('metricSeries', S.metricSeries, P.metricSeries, [[lines], [lines, 2], [lines, 6, 5], [[]]]);
both('lineRate', S.lineRate, P.lineRate, [[lines, NOW], [lines, NOW, 30000], [lines, NOW - 20000], [[], NOW]]);
both('lastRxTs', S.lastRxTs, P.lastRxTs, [[lines], [[]], [[{ dir: 'tx', ts: 5 }]]]);
both('clockText', S.clockText, P.clockText, [[NOW], [0], [NOW + 7]]);
both('logText', S.logText, P.logText, [[lines, false], [lines, true], [[], true]]);
both('historyAdd', S.historyAdd, P.historyAdd, [[[], 'a'], [['a', 'b'], 'a'], [['a'], ''], [Array.from({ length: 35 }, (_, i) => `c${i}`), 'z'], [['a', 'b', 'c'], 'd', 2]]);
both('historyStep', S.historyStep, P.historyStep, [[['a', 'b'], 2, -1], [['a', 'b'], 0, -1], [['a', 'b'], 1, 1], [['a', 'b'], null, -1], [[], 0, -1]]);
both('quickSends', S.quickSends, P.quickSends, [[['a', 'b', 'c', 'd', 'e', 'f']], [['a'], 3], [[]]]);
both('writeParams', S.writeParams, P.writeParams, [['/dev/x', 'hi', 'lf'], ['/dev/x', 'hi', 'crlf'], ['/dev/x', 'hi', 'cr'], ['/dev/x', '', 'none'], ['/dev/x', 'x'.repeat(2500), 'crlf'], ['/dev/x', 'a', 'bogus']]);
both('statusBar', S.statusBar, P.statusBar, ports.map((p) => [p, lines, NOW]));

// Second pass: boot-ROM lines, times, bytes, wrong-speed hint, find, marks, boot folding.
const bootTexts = ['ESP-ROM:esp32s3-20210327', 'rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)', 'mode:DIO, clock div:1', ' ets Jan  8 2013,rst cause:2, boot mode:(3,6)',
  'load 0x4010f000, len 3460, room 16', 'tail 4', 'chksum 0xcc', 'rst:0xf (BROWNOUT_RST)', 'I (31) boot: ESP-IDF v5.1', 'I (312) wifi: x', 'entry 0x403c98d0', 'ets Jun  8 2016 00:22:57'];
const garbled = Array.from({ length: 6 }, (_, i) => ({ seq: i, ts: i, dir: 'rx', text: `\\xff\\xfe${i}\\x80\\x00a\\x13\\x99\u0001�q\\xa0` }));
both('isBootLine', S.isBootLine, P.isBootLine, [...bootTexts, ...texts].map((t) => [{ dir: 'rx', text: t }]).concat([[{ dir: 'tx', text: 'ESP-ROM:x' }], [null]]));
both('classifyLine (boot)', S.classifyLine, P.classifyLine, bootTexts.map((t) => [{ dir: 'rx', text: t }]));
both('durationText', S.durationText, P.durationText, [[0], [250], [12345], [62345], [3723456], [-1500], [NaN]]);
both('timeText', S.timeText, P.timeText, [['clock', NOW, null, null], ['since', NOW + 1500, NOW, null], ['delta', NOW + 1500, NOW, NOW + 1000], ['delta', NOW, NOW, null], ['since', NOW, null, null]]);
both('lineBytes', S.lineBytes, P.lineBytes, [['Hi'], ['\\xff\\x00'], ['é€😀'], ['\\xzz'], [''], [null]]);
both('hexText', S.hexText, P.hexText, [['Hi\r'], ['\\xff\\xfeok'], ['x'.repeat(300)], ['x'.repeat(300), 8], ['']]);
same('COMMON_BAUDS', () => assert.deepStrictEqual(P.COMMON_BAUDS, S.COMMON_BAUDS));
both('garbleScore', S.garbleScore, P.garbleScore, [[lines], [garbled], [garbled, 2], [[]]]);
both('baudHint', S.baudHint, P.baudHint, [[lines, 115200], [garbled, 115200], [garbled, 9600], [[], 115200]]);
both('findMatches', S.findMatches, P.findMatches, [[lines, 'temp'], [lines, 'ESP'], [lines, ''], [[], 'x']]);
both('stepMatch', S.stepMatch, P.stepMatch, [[0, -1, 1], [5, -1, 1], [5, -1, -1], [5, 4, 1], [5, 0, -1], [5, 2, 1], [5, 9, 1]]);
both('markKey', S.markKey, P.markKey, [[lines[0]], [{ seq: null, ts: 5, text: 'note' }], [null]]);
both('markToggle', S.markToggle, P.markToggle, [[[], lines[3]], [S.markToggle([], lines[3]), lines[3]], [S.markToggle(S.markToggle([], lines[9]), lines[3]), lines[1]], [[], null], [S.markToggle(S.markToggle([], lines[1]), lines[2]), lines[3], 2]]);
both('foldBoot', S.foldBoot, P.foldBoot, [[lines], [lines, 10], [[]], [bootTexts.map((t, i) => ({ seq: i, ts: i, dir: 'rx', text: t }))]]);
both('deviceAttention', SM.deviceAttention, P.deviceAttention, [...scenes.devices.map((d) => [d, scenes.rules]), [null, []], [scenes.devices[1], []]]);
both('transportBadge', SM.transportBadge, P.transportBadge, [...scenes.devices.map((d) => [d]), [null], [{ transport: {} }]]);
both('contextState', SM.contextState, P.contextState, [
  ...scenes.contexts.map((c) => [c, scenes.summaries[c.id], scenes.rules]),
  [scenes.contexts[0], null, []], [scenes.contexts[1], { devices: { total: 3 } }, scenes.rules],
]);

// The panel's port rows carry the same state and board choice as the studio's cards.
same('portRows agree with portStatus and boardChoice', () => {
  for (const row of P.portRows(scenes.ports)) {
    const p = scenes.ports.find((x) => x.port === row.port);
    assert.deepStrictEqual(row.status, S.portStatus(p));
    assert.deepStrictEqual(row.choice, S.boardChoice(p));
    assert.equal(row.usbId, S.usbId(p));
  }
});

// Commands: the panel and the studio agree on the control for each argument shape, on suggestions read from a
// device's refusal, and on which failures have their own words.
const SC = await import('../../studio/lib/commands.js');
const cmds = [{ name: 'identify' }, { name: 'led', args: { on: 'bool' } }, { name: 'cue', args: { name: 'string' } }, { name: 'brightness', args: { percent: 'int' } }, { name: 'x', args: { a: 'bool', b: 'bool' } }, {}];
both('commandKind', SC.commandKind, P.commandKind, cmds.map((c) => [c]));
both('suggestionsFromText', SC.suggestionsFromText, P.suggestionsFromText, [['unknown cue; try heartbeat, breathe, aurora, rainbow, alert, ok, identify or off'], ['argument on must be bool'], ['expected one of a | b'], [''], [null]]);
same('commandProblem kinds match the studio', () => {
  const tt = (k) => k;
  for (const code of ['DEVICE_OFFLINE', 'COMMAND_TIMEOUT', 'COMMAND_REJECTED', 'COMMAND_UNKNOWN', 'INVALID_PARAMS', 'DEVICE_PENDING', 'APPROVAL_DENIED', 'APPROVAL_EXPIRED', 'DAEMON_UNAVAILABLE', 'OTHER']) {
    const studio = SC.commandProblem({ code, details: { device_message: 'no; try a, b' } }, tt, {});
    const panel = P.commandProblem({ data: { code, details: { device_message: 'no; try a, b' } } });
    assert.equal(panel.kind === 'generic' ? 'cmd.err.generic' : `cmd.err.${panel.kind}`, studio.title, code);
    assert.deepStrictEqual(panel.suggestions, studio.suggestions, code);
  }
});

// Fourth pass (11-studio-ia.md): the list's filter chips and the primary actions strip.
same('FILTER_CHIPS', () => assert.deepStrictEqual(P.FILTER_CHIPS, SM.FILTER_CHIPS));
const chipDevices = [...scenes.devices, { id: 'p', status: 'pending' }, { id: 's', simulated: true, status: 'offline' }, null, {}];
both('chipMatches', SM.chipMatches, P.chipMatches, SM.FILTER_CHIPS.concat(['bogus']).flatMap((chip) => chipDevices.map((d) => [chip, d, scenes.rules])));
both('commandTitle', SM.commandTitle, P.commandTitle, [[{ name: 'led' }], [{ name: 'cue' }], [{ name: 'rgb_level' }], [{ name: 'set_mode' }], [{ name: 'cue', label: 'Light cue' }], [{ name: 'identify', label: '  ' }], [{}], [null]]);
const benchCmds = [{ name: 'cue', args: { name: 'string' } }, { name: 'brightness', args: { percent: 'int' } }, { name: 'led', args: { on: 'bool' } }, { name: 'identify' }];
both('primaryActions', SM.primaryActions, P.primaryActions, [
  [benchCmds, { cue: 'heartbeat', led: true, uptime_s: 3 }], [benchCmds, { led: false }], [benchCmds, {}], [benchCmds, null, 2],
  [[{ name: 'reset' }, { name: 'ping' }, { name: 'relay', args: { on: 'bool' } }, { name: 'fan', args: { on: 'bool' } }], { on: true }],
  [[{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }], {}], [[], {}], [null, null], [[{ name: 'x', args: { a: 'int' } }], {}],
]);

// Fifth pass (11-studio-ia.md § 9): the connection life cycle of real boards (studio/lib/connection.js). The bar
// widget and the panel's Boards line show the same state, glyph and order as the studio's top bar.
const SC2 = await import('../../studio/lib/connection.js');
same('SILENT_AFTER_MS, SILENT_AFTER_CHALLENGES and CONN_STATES', () => {
  assert.equal(P.SILENT_AFTER_MS, SC2.SILENT_AFTER_MS);
  assert.equal(P.SILENT_AFTER_CHALLENGES, SC2.SILENT_AFTER_CHALLENGES);
  assert.deepStrictEqual(P.CONN_STATES, SC2.CONN_STATES);
});
const USB = { vid: '303a', pid: '1001', serial: '40:4C:CA:57:0D:A8', by_id: 'usb-Espressif_USB_JTAG_serial_debug_unit_40:4C:CA:57:0D:A8-if00' };
const BENCH = { id: 'bench-board', name: 'Bench board', simulated: false, board: 'esp32:esp32:esp32c6', status: 'offline', transport: { type: 'serial', port: '/dev/ttyACM0', usb: USB } };
const BPORT = { port: '/dev/ttyACM0', access: 'ok', state: 'closed', usb: USB, native_usb: true, chip: 'Espressif built-in USB (USB-Serial/JTAG)', candidates: [{ fqbn: 'esp32:esp32:esp32c6', name: 'ESP32C6 Dev Module' }, { fqbn: 'esp32:esp32:esp32s3', name: 'ESP32S3 Dev Module' }] };
const ci = (dt, text) => ({ ts: NOW + dt, dir: 'info', text });
const ct = (dt, text = '{"t":"challenge","v":1,"nonce":"00"}') => ({ ts: NOW + dt, dir: 'tx', text });
const cr = (dt, text) => ({ ts: NOW + dt, dir: 'rx', text });
const rings = {
  opened: [ci(-1000, 'opened at 115200 baud'), ct(-1000)],
  quiet: [ci(-11000, 'opened at 115200 baud'), ct(-11000), ct(-9000)],
  justUnder: [ci(-9999, 'opened at 115200 baud'), ct(-9999)],
  justOver: [ci(-10000, 'opened automatically at 115200 baud'), ct(-10000)],
  five: [ci(-1000, 'opened at 115200 baud'), ct(-900), ct(-700), ct(-500), ct(-300), ct(-100)],
  four: [ci(-1000, 'opened at 115200 baud'), ct(-900), ct(-700), ct(-500), ct(-300)],
  giveUp: [ci(-1000, 'opened at 115200 baud'), ci(-10, 'no answer from the board after 10 tries; …')],
  printing: [ci(-30000, 'opened at 115200 baud'), ct(-30000), cr(-2000, 'temp=21.4')],
  printedLong: [ci(-30000, 'opened at 115200 baud'), cr(-12000, 'temp=21.4')],
  printEdge: [ci(-30000, 'opened at 115200 baud'), cr(-10000, 'temp=21.4')],
  hello: [ci(-3000, 'opened at 115200 baud'), cr(-1000, '{"t":"hello","v":1,"uid":"x"}')],
  helloOld: [ci(-90000, 'opened at 115200 baud'), cr(-80000, '{"t":"hello"}')],
  away: [ci(-3000, 'opened at 115200 baud'), ci(-1000, 'board restarted, waiting for it to come back')],
  awayUsb: [ci(-3000, 'opened at 115200 baud'), ci(-1000, 'port disconnected, waiting for it to come back')],
  back: [ci(-3000, 'board restarted, waiting for it to come back'), ci(-1000, 'board is back')],
  reopened: [ci(-20000, 'closed'), ci(-12000, 'reopened at 9600 baud'), ct(-11000)],
  closed: [ci(-1000, 'closed')],
  released: [ci(-5000, 'opened at 115200 baud'), ct(-4000), ci(-1000, 'released for upload')],
  gone: [ci(-1000, 'the board has not come back')],
  disconnected: [ci(-1000, 'port disconnected')],
  noMarker: [ct(-4000), cr(-2000, 'x')],
  noMarkerOld: [ct(-14000), ct(-12000)],
  history: [cr(-60000, 'old text'), ci(-50000, 'closed'), ci(-12000, 'opened automatically at 115200 baud'), ct(-12000), ct(-10000), cr(-9000, 'ESP-ROM:esp32c6-20220919'), ct(-8000)],
  linkSilent: [ci(-20000, 'opened automatically at 115200 baud'), ct(-20000), ct(-19000), ct(-18000), ci(-10000, 'link silent: no answer from the board (3 challenges sent; nothing received since the port opened)')],
  linkSilentThenRx: [ci(-20000, 'opened at 115200 baud'), ci(-10000, 'link silent: no answer from the board (1 challenge sent)'), cr(-100, 'boot')],
  linkPrinting: [ci(-20000, 'opened at 115200 baud'), cr(-15000, 'temp=1'), ci(-15000, 'link printing: the board prints but has not answered the Twinlet handshake (2 challenges sent)')],
  linkOnline: [ci(-3000, 'opened at 115200 baud'), cr(-1000, '{"t":"hello","v":1,"uid":"x"}'), ci(-1000, 'link online: the board answered as bench-board')],
  linkConnecting: [ci(-30000, 'opened at 115200 baud'), ci(-500, 'link connecting: asking the board for the Twinlet handshake (no challenge sent yet)')],
  linkStopped: [ci(-400000, 'opened at 115200 baud'), ci(-100, 'link silent: stopped asking after 5 minutes (16 challenges sent); still listening')],
  linkBeforeBack: [ci(-30000, 'opened at 115200 baud'), ci(-20000, 'link silent: no answer from the board'), ci(-2000, 'board is back as /dev/ttyACM1')],
  junk: [null, 5, 'x', { dir: 'rx' }, { dir: 'info', text: 7 }, { ts: 'later', dir: 'rx', text: 'y' }, { ts: NaN, dir: 'tx', text: '{"t":"challenge"}' }],
  empty: [],
};
both('portActivity', SC2.portActivity, P.portActivity, [...Object.values(rings).map((r) => [r]), [null], [undefined], [{ lines: [] }]]);
const portStates = ['closed', 'monitor', 'device', 'flashing', 'external', 'released', undefined];
const cports = [
  ...portStates.map((state) => ({ ...BPORT, state })),
  { ...BPORT, state: 'monitor', access: 'denied' }, { ...BPORT, state: 'monitor', away: true }, { ...BPORT, state: 'closed', away: true },
  { ...BPORT, state: 'monitor', opened_at: NOW - 11000 }, { ...BPORT, state: 'monitor', opened_at: NOW - 4000 },
  { ...BPORT, port: '/dev/ttyACM3' }, { ...BPORT, usb: { ...USB, serial: 'OTHER' } }, { ...BPORT, usb: { vid: '303A', pid: '1001', serial: '40:4c:ca:57:0d:a8' } },
  { ...BPORT, usb: { by_id: USB.by_id } }, { ...BPORT, port: '/dev/ttyACM9', usb: { by_id: USB.by_id } },
  { port: '/dev/ttyUSB0', access: 'ok', state: 'closed', chip: 'CH340/CH341' }, { port: '/dev/ttyUSB1', device_id: 'u', state: 'monitor' },
  { port: '/dev/ttyACM0' }, {}, null,
];
const cdevices = [
  BENCH, { ...BENCH, status: 'online' }, { ...BENCH, status: 'pending' }, { ...BENCH, transport: { type: 'serial', port: '/dev/ttyACM0' } },
  { ...BENCH, transport: { type: 'serial', port: '/dev/ttyACM0', usb: { by_id: USB.by_id } } },
  { id: 'u', transport: { type: 'serial', port: '/dev/ttyUSB0' } }, { id: 'nopath', transport: { type: 'serial' } },
  { id: 'w', name: 'Garden', transport: { type: 'tcp' }, status: 'online' }, { id: 'w2', transport: { type: 'tcp' }, status: 'offline' },
  { id: 'w3', transport: { type: 'tcp' }, status: 'pending' }, { id: 'ssh', transport: { type: 'ssh' }, status: 'online' },
  { id: 'nt', status: 'online' }, null,
];
both('portMatchesDevice', SC2.portMatchesDevice, P.portMatchesDevice, cports.flatMap((p) => cdevices.map((d) => [p, d])));
const acts = [null, ...Object.values(rings).map((r) => SC2.portActivity(r))];
const nows = [NOW, NOW - 1, NOW + 1, NOW + 10000, NOW - 10000, undefined, NaN];
// The fixtures reach every state (counted on the plugin's answers, which must equal the studio's).
const csSeen = {};
const csTally = (...a) => { const s = P.connectionState(...a); csSeen[s] = (csSeen[s] || 0) + 1; return s; };
both('connectionState', SC2.connectionState, csTally, cdevices.flatMap((d) => cports.flatMap((p) => acts.map((a) => [d, p, a, NOW]))).concat(
  acts.flatMap((a) => nows.map((n) => [BENCH, { ...BPORT, state: 'monitor' }, a, n])),
  nows.map((n) => [null, { ...BPORT, state: 'monitor', opened_at: NOW - 10000 }, null, n]),
));
same('connectionState fixtures reach every state', () => assert.deepStrictEqual(Object.keys(csSeen).sort(), Object.keys(SC2.CONN_STATES).sort()));
both('boardShort', SC2.boardShort, P.boardShort, [
  ['esp32:esp32:esp32c6'], ['esp32:esp32:esp32s3'], ['esp32:esp32:esp32'], ['esp32:esp32:ESP32H2'], ['esp8266:esp8266:esp8266'], ['esp8266:'], ['esp8266'],
  ['arduino:avr:uno', { candidates: [{ fqbn: 'arduino:avr:uno', name: 'Arduino Uno' }] }], ['arduino:avr:uno'], ['x:y:' + 'z'.repeat(40)],
  [null, BPORT], [null, { candidates: [{ fqbn: 'x:y:z', name: 'Only one' }] }], [null, { board_guess: 'Arduino Nano (old bootloader)' }],
  [null, { product: 'USB Serial' }], [null, { chip: 'CH340/CH341' }], [null, null], ['', {}], [42, { candidates: 'x' }],
]);
const ringMap = new Map([['/dev/ttyACM1', { lines: rings.justOver }], ['/dev/ttyACM0', rings.printing], ['/dev/ttyUSB1', rings.giveUp]]);
const ringObj = { '/dev/ttyACM1': rings.quiet, '/dev/ttyACM0': { lines: rings.hello }, '/dev/ttyUSB0': rings.away };
const bcPorts = [
  { ...BPORT, port: '/dev/ttyACM1', state: 'monitor' }, { port: '/dev/ttyUSB0', access: 'ok', state: 'closed', chip: 'CH340/CH341' },
  { port: '/dev/ttyUSB9', access: 'ok', state: 'closed', away: true }, { port: '/dev/ttyUSB1', access: 'ok', state: 'monitor', candidates: [{ fqbn: 'arduino:avr:uno', name: 'Arduino Uno' }] },
  { port: '/dev/ttyUSB2', access: 'denied', state: 'closed' }, { port: '/dev/ttyUSB3', state: 'external' }, { port: '/dev/ttyUSB4', state: 'flashing', away: true },
  { port: '/dev/ttyUSB5', state: 'device', board: 'esp32:esp32:esp32s3' }, { port: '/dev/ttyUSB6', state: 'monitor' }, { port: 5 }, null,
];
const bcDevices = [
  BENCH, { id: 'sim', simulated: true, status: 'online', transport: { type: 'tcp' } }, { id: 'sim2', simulated: true, status: 'offline' },
  { id: 'wifi', name: 'Garden', simulated: false, status: 'online', transport: { type: 'tcp' } }, { id: 'away', name: 'Shed', status: 'offline', transport: { type: 'tcp' } },
  { id: 'u5', name: 'Bench two', status: 'online', board: 'esp32:esp32:esp32s3', transport: { type: 'serial', port: '/dev/ttyUSB5' } },
  { id: 'gone', name: '', status: 'offline', transport: { type: 'serial', port: '/dev/ttyACM7' } }, { id: 'notransport', status: 'online' }, null,
];
const openedObj = { '/dev/ttyACM1': NOW - 4000, '/dev/ttyUSB1': NOW - 11000, '/dev/ttyUSB6': NOW - 10000, '/dev/ttyACM0': 'soon' };
const openedMap = new Map(Object.entries(openedObj));
both('boardConnections', SC2.boardConnections, P.boardConnections, [
  [bcDevices, bcPorts, ringMap, NOW], [bcDevices, bcPorts, ringObj, NOW], [bcDevices, bcPorts, null, NOW], [bcDevices, bcPorts, ringMap, NOW + 10000],
  [bcDevices, bcPorts, ringObj, NOW, { openedAt: openedObj }], [bcDevices, bcPorts, ringObj, NOW, { openedAt: openedMap }],
  [bcDevices, bcPorts, null, NOW + 6000, { openedAt: openedMap }], [bcDevices, bcPorts, null, NOW - 1, { openedAt: openedObj }],
  [bcDevices, bcPorts, ringMap, NOW, {}], [bcDevices, bcPorts, ringMap, NOW, null],
  [[BENCH], [{ ...BPORT, state: 'monitor' }], null, NOW], [[BENCH], [{ ...BPORT, state: 'monitor' }], null, NOW, { openedAt: { '/dev/ttyACM0': NOW - 4000 } }],
  [[BENCH], [{ ...BPORT, state: 'monitor' }], null, NOW, { openedAt: new Map([['/dev/ttyACM0', NOW - 11000]]) }],
  [[BENCH], [{ ...BPORT, state: 'monitor', opened_at: NOW - 2000 }], null, NOW, { openedAt: { '/dev/ttyACM0': NOW - 11000 } }],
  [[BENCH], [], null, NOW], [null, null, null, NOW], [[BENCH, { ...BENCH, id: 'twin', name: 'Twin' }], [BPORT], null, NOW],
  [[], [{ port: '/dev/b' }, { port: '/dev/a' }, { port: '/dev/c', state: 'monitor' }], null, NOW],
]);
same('boardConnections leaves its inputs alone (opts.openedAt)', () => {
  const ports2 = [{ ...BPORT, state: 'monitor' }];
  P.boardConnections([BENCH], ports2, null, NOW, { openedAt: { '/dev/ttyACM0': NOW - 11000 } });
  assert.equal(ports2[0].opened_at, undefined);
});
both('simSummary', SC2.simSummary, P.simSummary, [[bcDevices], [[]], [null], [[{ simulated: true, status: 'online' }, { simulated: true }, { simulated: false, status: 'online' }]]]);
const entries = SC2.boardConnections(bcDevices, bcPorts, ringMap, NOW);
both('barModel', SC2.barModel, P.barModel, [
  [entries, null], [entries.slice(0, 1), null], [entries.slice(0, 2), null], [entries.slice(0, 3), null, 2], [entries, null, 10], [entries, null, 3],
  [[], { count: 2, online: 1 }], [[], { count: 0, online: 0 }], [[], null], [null, null], [entries, { count: 3, online: 3 }, 1],
]);
const later = SC2.boardConnections(bcDevices, bcPorts.slice(1), ringObj, NOW + 20000);
const e = (key, state) => ({ key, state });
both('connectionChanges', SC2.connectionChanges, P.connectionChanges, [
  [null, entries], [entries, entries], [entries, later], [later, entries], [[], entries], [entries, []], [entries, null],
  [[e('a', 'connecting')], [e('a', 'online')]], [[e('a', 'unplugged')], [e('a', 'connecting')]], [[e('a', 'connecting')], [e('a', 'silent')]],
  [[e('a', 'online')], [e('a', 'unplugged')]], [[e('a', 'unplugged')], [e('a', 'unplugged')]], [[null, e('a', 'online')], [e('a', 'printing')]],
]);

// ---- the device manager's facts (studio/lib/devsummary.js), shown by the panel's Devices tab ----
const dmDevices = [
  ...scenes.devices,
  { id: 'uno', name: 'Uno', kind: 'arduino', board: 'arduino:avr:uno', transport: { type: 'serial', port: '/dev/ttyACM9', baud: 9600 }, interval_ms: 250, bridge: { format: 'kv' } },
  { id: 'gone', name: 'Gone', kind: 'arduino', transport: { type: 'serial', port: '/dev/ttyUSB5' }, interval_ms: 90000 },
  { id: 'pi', kind: 'linux', transport: { type: 'ssh', target: 'pi@garden.local' }, interval_ms: 5400000 },
  { id: 'lan2', name: 'Late', status: 'pending', transport: { type: 'tcp', peer: '192.168.1.40:5000' }, board: 'esp8266:esp8266:nodemcuv2', last_seen: NOW - 1000 },
  { id: 'lan3', status: 'pending', transport: { type: 'tcp' }, last_seen: NOW - 5000 },
  { id: 'lan4', status: 'pending' },
  { id: 'odd', kind: 'other', board: 'rp2040:rp2040:rpipico', transport: { type: 'weird' } },
  null, {},
];
same('device facts: families, baud lists and limits', () => {
  for (const k of ['FAMILY_IDS', 'COMMON_BAUD_RATES', 'OTHER_BAUD_RATES', 'DEFAULT_BAUD_RATE', 'MIN_BAUD', 'MAX_BAUD']) assert.deepStrictEqual(P[k], SD[k], k);
});
both('familyOf', SD.familyOf, P.familyOf, ['esp32:esp32:esp32c6', 'arduino:esp32:nano_nora', 'esp8266:esp8266:generic', 'arduino:avr:uno', 'arduino:megaavr:nona4809', 'arduino:samd:mkr1000', 'rp2040:rp2040:rpipico', 'arduino:mbed_rp2040:pico', 'arduino:renesas_uno:minima', 'arduino:mbed_nano:nano33ble', 'foo:bar:baz', '', null, 7].map((x) => [x]));
both('deviceFamily', SD.deviceFamily, P.deviceFamily, dmDevices.map((d) => [d]));
both('validBaud', SD.validBaud, P.validBaud, [115200, 300, 299, 4000000, 4000001, 9600.5, '9600', null, NaN].map((x) => [x]));
both('intervalText', SD.intervalText, P.intervalText, [250, 1000, 1500, 5000, 59999, 60000, 90000, 3600000, 5400000, 0, -1, null, '5'].map((x) => [x]));
both('boardLabel', SD.boardLabel, P.boardLabel, ['esp32:esp32:esp32c6', 'esp32:esp32:esp32', 'arduino:avr:uno', '', null].map((x) => [x]));
both('connectionOf', SD.connectionOf, P.connectionOf, dmDevices.flatMap((d) => [[d, ports], [d, []], [d, null]]));
both('settingsSummary', SD.settingsSummary, P.settingsSummary, dmDevices.flatMap((d) => [[d, ports], [d, [{ port: '/dev/ttyACM9' }]], [d, [{ port: '/dev/ttyACM9', away: true }]]]));
both('pendingQueue', SD.pendingQueue, P.pendingQueue, [[dmDevices, []], [dmDevices, ['lan2']], [dmDevices, { lan3: true }], [dmDevices, null], [null, null]]);

console.log(`parity-test: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
