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

console.log(`parity-test: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
