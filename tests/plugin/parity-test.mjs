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

console.log(`parity-test: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
