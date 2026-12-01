// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createI18n, format, isLanguage, isRtl, loadI18n, pickLanguage, switchableI18n } from '../lib/i18n.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));

test('lookup falls back: exact language → base language → English → the key', () => {
  const t = createI18n({ en: { a: 'A en', b: 'B en', c: 'C en' }, pt: { a: 'A pt', b: 'B pt' }, 'pt-br': { a: 'A br' } }, 'pt-BR');
  assert.deepEqual(t.chain, ['pt-br', 'pt', 'en']);
  assert.equal(t('a'), 'A br');
  assert.equal(t('b'), 'B pt');
  assert.equal(t('c'), 'C en');
  assert.equal(t('missing.key'), 'missing.key');
  assert.equal(t.has('c'), true);
  assert.equal(t.has('missing.key'), false);
});

test('an unknown language uses English', () => {
  const t = createI18n({ en }, 'xx-YY');
  assert.deepEqual(t.chain, ['en']);
  assert.equal(t('serial.none_title'), 'No board found yet.');
});

test('placeholders %1..%9 are filled in order and left visible when missing', () => {
  assert.equal(format('%1 of %2', [3, 5]), '3 of 5');
  assert.equal(format('%2 before %1', ['a', 'b']), 'b before a');
  assert.equal(format('%1 and %2', ['x']), 'x and %2');
  const t = createI18n({ en }, 'en');
  assert.equal(t('time.seconds', 4), '4 s ago');
});

test('placeholder values are inserted as text, not interpreted', () => {
  const t = createI18n({ en }, 'en');
  assert.equal(t('announce.offline', '<b>%2</b>'), '<b>%2</b> went offline.');
});

test('right-to-left languages are detected', () => {
  assert.equal(isRtl('ar'), true);
  assert.equal(isRtl('he-IL'), true);
  assert.equal(isRtl('en-GB'), false);
  assert.equal(createI18n({ en }, 'fa').dir, 'rtl');
});

test('loadI18n tolerates missing catalogues and network errors', async () => {
  const fetched = [];
  const fakeFetch = async (url) => {
    fetched.push(url);
    if (url === 'i18n/en.json') return { ok: true, json: async () => ({ hello: 'Hello' }) };
    if (url === 'i18n/de.json') throw new Error('offline');
    return { ok: false, json: async () => ({}) };
  };
  const t = await loadI18n(fakeFetch, 'de-AT');
  assert.equal(t('hello'), 'Hello');
  assert.ok(fetched.every((u) => u.startsWith('i18n/')), 'catalogues come from the studio itself');
});

test('the Omarchy language (Theme.language) wins over the browser, and only tag-shaped values are used', () => {
  assert.equal(pickLanguage('tr', 'de-DE'), 'tr');
  assert.equal(pickLanguage('pt-BR', 'en-US'), 'pt-br');
  assert.equal(pickLanguage(undefined, 'de-AT'), 'de-at');
  assert.equal(pickLanguage('../../etc', 'fr'), 'fr', 'a value that is not a language tag is never fetched');
  assert.equal(pickLanguage(null, 'zh-Hant-TW'), 'zh');
  assert.equal(pickLanguage(null, ''), 'en');
  assert.equal(isLanguage('en'), true);
  assert.equal(isLanguage('EN'), false);
});

test('a regional catalogue falls back to its base language, then English', async () => {
  const files = { 'i18n/en.json': { a: 'A', b: 'B', c: 'C' }, 'i18n/pt.json': { a: 'A pt', b: 'B pt' }, 'i18n/pt-br.json': { a: 'A br' } };
  const fakeFetch = async (url) => (files[url] ? { ok: true, json: async () => files[url] } : { ok: false });
  const t = await loadI18n(fakeFetch, pickLanguage('pt-BR', 'en'));
  assert.deepEqual([t('a'), t('b'), t('c')], ['A br', 'B pt', 'C']);
});

test('switching language keeps the same t(), so mounted views repaint in the new language', () => {
  const t = switchableI18n(createI18n({ en: { hi: 'Hello' }, tr: { hi: 'Merhaba' } }, 'en'));
  const captured = t;
  assert.equal(captured('hi'), 'Hello');
  t.use(createI18n({ en: { hi: 'Hello' }, ar: { hi: 'مرحبا' } }, 'ar'));
  assert.equal(captured('hi'), 'مرحبا');
  assert.equal(captured.lang, 'ar');
  assert.equal(captured.dir, 'rtl');
  assert.equal(captured.has('hi'), true);
});
