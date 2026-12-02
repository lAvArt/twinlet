// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The serial monitor's second-pass models (lib/monitor.js): boot-ROM lines, time column, bytes, the wrong-speed hint,
// find, marks, boot folding, the plot and the layout remembered per port. Pure functions, no DOM.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as M from '../lib/monitor.js';

const scenes = JSON.parse(readFileSync(new URL('../../tests/fixtures/ui/scenes.json', import.meta.url)));
const NOW = 1796140900000;
const lines = scenes.lines['/dev/ttyACM0'].map((l, i) => ({ seq: i + 1, ts: NOW + l.dt, dir: l.dir, text: l.text }));
const rx = (text, ts = 0, seq = 0) => ({ seq, ts, dir: 'rx', text });

test('boot-ROM and bootloader lines are their own kind; errors and readings stay what they are', () => {
  for (const t of ['ESP-ROM:esp32s3-20210327', 'Build:Mar 27 2021', 'rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)', 'SPIWP:0xee',
    'mode:DIO, clock div:1', 'load:0x3fce3808,len:0x44c', 'entry 0x403c98d0', 'ets Jun  8 2016 00:22:57', ' ets Jan  8 2013,rst cause:2, boot mode:(3,6)',
    'load 0x4010f000, len 3460, room 16', 'chksum 0xcc', 'I (31) boot: ESP-IDF v5.1 2nd stage bootloader', 'configsip: 0, SPIWP:0xee', 'clk_drv:0x00,q_drv:0x00']) {
    assert.equal(M.classifyLine(rx(t)), 'boot', t);
  }
  assert.equal(M.classifyLine(rx('rst:0xf (BROWNOUT_RST),boot:0x8')), 'error', 'a brownout reset is an error first');
  assert.equal(M.classifyLine(rx('I (312) wifi: not configured')), 'rx');
  assert.equal(M.classifyLine(rx('temp=21.4')), 'data');
  assert.equal(M.classifyLine({ dir: 'tx', text: 'ESP-ROM:x' }), 'tx');
  assert.equal(M.LINE_GLYPHS.boot, '◦');
  // Boot lines never feed the live values: `clock div:1` is not a reading even if the board restarts often.
  const restarts = [rx('mode:DIO, clock div:1', 1), rx('mode:DIO, clock div:1', 2), rx('t=1', 3), rx('t=2', 4)];
  assert.deepEqual(M.metricSeries(restarts).map((s) => s.key), ['t']);
});

test('the time column: clock, since the first line, since the previous line', () => {
  assert.equal(M.durationText(0), '+0.000');
  assert.equal(M.durationText(250), '+0.250');
  assert.equal(M.durationText(62345), '+1:02.345');
  assert.equal(M.durationText(3723456), '+1:02:03.456');
  assert.equal(M.durationText(-1500), '−1.500');
  assert.equal(M.timeText('clock', NOW), M.clockText(NOW));
  assert.equal(M.timeText('since', NOW + 1500, NOW, NOW + 1000), '+1.500');
  assert.equal(M.timeText('delta', NOW + 1500, NOW, NOW + 1000), '+0.500');
  assert.equal(M.timeText('delta', NOW, NOW, null), '+0.000', 'the first line has nothing before it');
  assert.deepEqual(M.TIME_MODES, ['off', 'clock', 'since', 'delta']);
});

test('hex view: the daemon\'s \\xNN become the byte again; UTF-8 is encoded; printable ASCII beside it', () => {
  assert.deepEqual(M.lineBytes('Hi'), [0x48, 0x69]);
  assert.deepEqual(M.lineBytes('\\xff\\x00'), [0xff, 0x00]);
  assert.deepEqual(M.lineBytes('é'), [0xc3, 0xa9]);
  assert.deepEqual(M.lineBytes('😀'), [0xf0, 0x9f, 0x98, 0x80]);
  assert.deepEqual(M.lineBytes('\\xzz'), [0x5c, 0x78, 0x7a, 0x7a], 'not an escape: kept as text');
  assert.deepEqual(M.hexText('Hi\\xff\r'), { hex: '48 69 FF 0D', ascii: 'Hi..', count: 4, more: 0 });
  const long = M.hexText('x'.repeat(300), 8);
  assert.equal(long.hex.split(' ').length, 8);
  assert.equal(long.more, 292);
});

test('wrong speed: garbled text suggests other speeds; readable text does not', () => {
  assert.equal(M.baudHint(lines, 115200), null);
  const garbled = Array.from({ length: 8 }, (_, i) => rx(`\\xff\\xfe${i}\\x80\\x00a\\x13\\x99\u0001�q\\xa0`, i));
  const g = M.garbleScore(garbled);
  assert.ok(g.ratio > 0.5, JSON.stringify(g));
  assert.deepEqual(M.baudHint(garbled, 115200).suggest, [9600, 74880, 57600]);
  assert.deepEqual(M.baudHint(garbled, 9600).suggest, [115200, 74880, 57600]);
  assert.equal(M.baudHint(garbled.slice(0, 1), 115200), null, 'too little text to judge');
  assert.equal(M.baudHint([{ dir: 'tx', text: '\\xff'.repeat(40) }], 115200), null, 'what you sent is not judged');
});

test('find: matching lines, next and previous wrap around', () => {
  const hits = M.findMatches(lines, 'ESP');
  assert.ok(hits.length >= 1);
  for (const i of hits) assert.ok(lines[i].text.toLowerCase().includes('esp'));
  assert.deepEqual(M.findMatches(lines, ''), []);
  assert.equal(M.stepMatch(0, -1, 1), -1);
  assert.equal(M.stepMatch(5, -1, 1), 0);
  assert.equal(M.stepMatch(5, -1, -1), 4);
  assert.equal(M.stepMatch(5, 4, 1), 0);
  assert.equal(M.stepMatch(5, 0, -1), 4);
});

test('marks: toggled by line, ordered by time, capped', () => {
  let marks = M.markToggle([], lines[9]);
  marks = M.markToggle(marks, lines[3]);
  assert.deepEqual(marks.map((m) => m.seq), [4, 10]);
  assert.equal(marks[0].key, 's4');
  marks = M.markToggle(marks, lines[3]);
  assert.deepEqual(marks.map((m) => m.seq), [10], 'a second toggle removes it');
  const note = { seq: null, ts: 7, dir: 'info', text: 'reopened' };
  assert.equal(M.markKey(note), 't7:reopened');
  let many = [];
  for (let i = 0; i < 5; i++) many = M.markToggle(many, lines[i], 3);
  assert.deepEqual(many.map((m) => m.seq), [3, 4, 5]);
});

test('boot folding: runs of three or more boot lines become one item; the rest stay lines', () => {
  const items = M.foldBoot(lines);
  const fold = items.find((x) => x.boot);
  assert.ok(fold && fold.index === 0 && fold.count === 7, JSON.stringify(fold && { index: fold.index, count: fold.count }));
  assert.equal(items.reduce((n, x) => n + (x.boot ? x.count : 1), 0), lines.length, 'nothing is lost');
  assert.equal(M.foldBoot([rx('entry 0x1'), rx('x')]).some((x) => x.boot), false, 'a single boot line is not folded');
});

test('plot: every series on one time axis, a window that ends at the newest value or at a pause', () => {
  const ls = Array.from({ length: 20 }, (_, i) => rx(`t=${i} h=${40 - i}`, i * 1000));
  const pd = M.plotData(ls, { windowMs: 10000 });
  assert.equal(pd.t1, 19000);
  assert.equal(pd.t0, 9000);
  assert.deepEqual(pd.series.map((s) => [s.key, s.tone]), [['t', 1], ['h', 2]]);
  assert.equal(pd.series[0].points[0].ts, 8000, 'the point just before the window enters from the edge');
  assert.equal(pd.yMin, 8);
  assert.equal(pd.yMax, 32);
  const hidden = M.plotData(ls, { windowMs: 10000, hidden: ['h'] });
  assert.equal(hidden.yMax, 19, 'a hidden series leaves the shared scale');
  assert.equal(hidden.series[1].visible, false);
  const paused = M.plotData(ls, { windowMs: 10000, end: 12000 });
  assert.equal(paused.series[0].points.at(-1).value, 12);
  const all = M.plotData(ls, { windowMs: 0 });
  assert.equal(all.t0, 0);
  const thin = M.plotData(Array.from({ length: 50 }, (_, i) => rx(`a=${i}`, i)), { windowMs: 0, maxPoints: 10 });
  assert.equal(thin.series[0].points.length, 10);
  assert.equal(thin.series[0].points.at(-1).value, 49, 'thinning keeps the newest point');
  assert.deepEqual(M.plotData(lines, { windowMs: 0 }).series.slice(0, 3).map((s) => s.key), ['temp', 'hum', 'light']);
  assert.ok(!M.plotData(lines).series.some((s) => s.key === 'div'), 'boot lines are not plotted');
});

test('plot helpers: zoom steps, round ticks, points in the box, read-out at a time', () => {
  assert.equal(M.plotZoom(60000, -1), 30000);
  assert.equal(M.plotZoom(60000, 1), 300000);
  assert.equal(M.plotZoom(10000, -1), 10000);
  assert.equal(M.plotZoom(0, 1), 0);
  assert.deepEqual(M.niceTicks(20.4, 22.1), [20.5, 21, 21.5, 22]);
  assert.deepEqual(M.niceTicks(0, 339), [0, 100, 200, 300]);
  assert.deepEqual(M.niceTicks(-0.3, 0.3), [-0.2, 0, 0.2]);
  assert.deepEqual(M.niceTicks(5, 5), [5]);
  assert.equal(M.plotPoints([{ ts: 0, value: 0 }, { ts: 10, value: 10 }], 0, 10, 0, 10, 100, 50), '0,50 100,0');
  assert.equal(M.plotPoints([{ ts: 5, value: 3 }], 0, 10, 3, 3, 100, 50), '50,25', 'a flat series sits in the middle');
  const pd = M.plotData(Array.from({ length: 5 }, (_, i) => rx(`a=${i * 2}`, i * 1000)), { windowMs: 0 });
  assert.deepEqual(M.valuesAt(pd.series, 2500), [{ key: 'a', tone: 1, value: 4 }]);
  assert.deepEqual(M.valuesAt(pd.series, -1), [{ key: 'a', tone: 1, value: null }]);
});

test('layout per port: remembered values are checked; unknown ones fall back to the last layout, then defaults', () => {
  assert.deepEqual(M.normaliseLayout(null), { ...M.LAYOUT_DEFAULTS, hidden: [] });
  const l = M.normaliseLayout({ mode: 'plot', time: 'bogus', wrap: 'yes', hidden: ['a', 3] }, { time: 'since', wrap: false });
  assert.equal(l.mode, 'plot');
  assert.equal(l.time, 'since');
  assert.equal(l.wrap, false);
  assert.deepEqual(l.hidden, ['a']);
  assert.equal(M.normaliseLayout({ plotWindow: 12345 }).plotWindow, 60000);
  assert.equal(M.normaliseLayout({}, { boot: 'nonsense' }).boot, 'dim');
});
