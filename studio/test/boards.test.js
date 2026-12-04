// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The board catalogue the studio ships (studio/catalogue/boards.json) is the daemon's, slimmed; the picker's search,
// families, likely boards and the "which board?" ambiguity.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { boardByFqbn, chipFamily, deviceFamily, familyChips, familyCounts, familyOf, FAMILIES, ignoresBaud, likelyBoards, loadCatalogue, searchBoards, slimCatalogue } from '../lib/boards.js';

const src = JSON.parse(readFileSync(new URL('../../crates/twinlet-serial/data/boards.json', import.meta.url)));
const cat = JSON.parse(readFileSync(new URL('../catalogue/boards.json', import.meta.url)));

test('the shipped copy equals the daemon\'s catalogue, slimmed (run studio/tools/boards-data.mjs when it differs)', () => {
  assert.deepEqual(cat, slimCatalogue(src));
  assert.equal(cat.boards.length, src.boards.length);
  assert.ok(cat.boards.length >= 473);
  assert.doesNotMatch(JSON.stringify(cat), /https?:\/\//, 'no download addresses in the studio copy');
});

test('every catalogue chip has a family, and every family has boards', () => {
  for (const c of src.chips) assert.ok(chipFamily(c.id), c.id);
  const counts = familyCounts(cat);
  for (const f of FAMILIES) assert.ok(counts[f] > 0, f);
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), cat.boards.length);
});

test('family of an FQBN, from the catalogue or its platform; of a device, with Linux and unknown', () => {
  assert.equal(familyOf('esp32:esp32:esp32c6', cat), 'esp32');
  assert.equal(familyOf('esp8266:esp8266:nodemcuv2', cat), 'esp8266');
  assert.equal(familyOf('arduino:avr:uno', cat), 'avr');
  assert.equal(familyOf('rp2040:rp2040:rpipico'), 'rp2040');
  assert.equal(familyOf('arduino:mbed_nano:nano33ble'), 'nrf52');
  assert.equal(familyOf('vendor:x:y'), null);
  assert.equal(deviceFamily({ kind: 'linux' }), 'linux');
  assert.equal(deviceFamily({ kind: 'arduino', board: null }), 'unknown');
  assert.equal(deviceFamily({ kind: 'arduino', board: 'arduino:samd:mkr1000' }), 'samd');
});

test('the ESP32 family has the chip chips the owner uses (S3, C6) among its own', () => {
  const chips = familyChips(cat, 'esp32').map((c) => c.id);
  for (const c of ['esp32', 'esp32s2', 'esp32s3', 'esp32c3', 'esp32c6', 'esp32h2', 'esp32c5', 'esp32p4']) assert.ok(chips.includes(c), c);
  assert.ok(familyChips(cat, 'esp32').find((c) => c.id === 'esp32s3').count > 100);
});

test('search: every word must match; exact and name-start first; the chip\'s Dev Module before others; family and chip narrow', () => {
  const r = searchBoards(cat, { query: 'esp32c6 dev' });
  assert.equal(r[0].fqbn, 'esp32:esp32:esp32c6');
  const s3 = searchBoards(cat, { family: 'esp32', chip: 'esp32s3' });
  assert.ok(s3.length > 100 && s3.every((b) => b.chip === 'esp32s3'));
  assert.equal(s3[0].fqbn, 'esp32:esp32:esp32s3', 'the default board of the chip comes first without a query');
  assert.ok(searchBoards(cat, { query: 'uno' }).some((b) => b.fqbn === 'arduino:avr:uno'));
  assert.deepEqual(searchBoards(cat, { query: 'nothing-like-this' }), []);
  assert.ok(searchBoards(cat, { query: '303a:1001' }).length >= 0);
  assert.equal(searchBoards(cat, { limit: 5 }).length, 5);
});

test('likely boards: the chosen one, then the port\'s candidates; several = "Which board?" with the chips that share the USB id', () => {
  const port = { port: '/dev/ttyACM0', usb: { vid: '303A', pid: '1001' }, candidates: ['s3', 'c3', 'c6', 'h2', 'c5'].map((c) => ({ fqbn: `esp32:esp32:esp32${c}`, name: `ESP32${c.toUpperCase()} Dev Module`, why: 'usb id 303a:1001' })) };
  const l = likelyBoards(cat, { port });
  assert.equal(l.ambiguous, true);
  assert.equal(l.usb, '303a:1001');
  assert.deepEqual(l.chips, ['ESP32-S3', 'ESP32-C3', 'ESP32-C6', 'ESP32-H2', 'ESP32-C5']);
  assert.equal(l.list[0].likely, true);
  const chosen = likelyBoards(cat, { port: { ...port, board: 'esp32:esp32:esp32c6' } });
  assert.equal(chosen.list[0].fqbn, 'esp32:esp32:esp32c6');
  assert.equal(chosen.list[0].current, true);
  assert.equal(chosen.list.filter((x) => x.fqbn === 'esp32:esp32:esp32c6').length, 1, 'each board once');
  assert.equal(likelyBoards(cat, { device: { board: 'arduino:avr:uno' } }).ambiguous, false);
});

test('native USB boards ignore the baud rate (ESP32-S3/C3/C6, RP2040, Leonardo); a UART bridge does not', () => {
  assert.equal(ignoresBaud(cat, 'esp32:esp32:esp32s2usb'), true);
  assert.equal(ignoresBaud(cat, 'esp32:esp32:esp32', { native_usb: false }), false);
  assert.equal(ignoresBaud(cat, 'arduino:avr:uno'), false);
  assert.equal(ignoresBaud(cat, 'unknown:x:y', { native_usb: true }), true);
  assert.ok(boardByFqbn(cat, 'arduino:avr:leonardo'));
});

test('loadCatalogue fetches the studio\'s own file and survives a failure', async () => {
  const urls = [];
  const got = await loadCatalogue(async (u) => { urls.push(u); return { ok: true, json: async () => cat }; });
  assert.equal(got.boards.length, cat.boards.length);
  assert.deepEqual(urls, ['catalogue/boards.json']);
  const none = await loadCatalogue(async () => { throw new Error('offline'); });
  assert.deepEqual(none.boards, []);
});
