// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyTheme, contrast, FALLBACK, isHex, mix, normalizeTheme, nudge, themeVars } from '../lib/theme.js';
import { createDocument } from './fake-dom.js';

const full = {
  mode: 'dark', background: '#1a1b26', surface: '#24283b', raised: '#2f3449', line: '#414868', foreground: '#c0caf5',
  muted: '#565f89', accent: '#7aa2f7', on_accent: '#000000', ok: '#c0caf5', warn: '#7aa2f7', bad: '#f7768e',
  series: ['#7aa2f7', '#7dcfff', '#bb9af7', '#9ece6a', '#ff9e64', '#2ac3de'], radius: 8, font: 'Liberation Sans', mono: 'JetBrainsMono Nerd Font',
};

test('a complete, valid theme passes through, with text tokens readable on the background', () => {
  const t = normalizeTheme(full);
  assert.equal(t.background, '#1a1b26');
  assert.equal(t.accent, '#7aa2f7');
  assert.equal(t.radius, 8);
  assert.equal(t.series.length, 6);
  assert.ok(contrast(t.foreground, t.background) >= 4.5);
  assert.ok(contrast(t.muted, t.background) >= 4.5, 'muted is nudged toward foreground until it reads');
  assert.notEqual(t.muted, '#565f89', 'the theme muted (#565f89, 2.9:1) was too faint and was lifted');
});

test('values that are not #rrggbb fall back to the documented defaults (mock-control sends "example")', () => {
  const t = normalizeTheme({ mode: 'dark', background: 'example', foreground: 'example', accent: 'example', bad: 'url(x)', series: ['example'] });
  assert.equal(t.background, FALLBACK.background);
  assert.equal(t.foreground, FALLBACK.foreground);
  assert.equal(t.accent, FALLBACK.accent);
  assert.equal(t.bad, FALLBACK.bad);
  for (const v of [t.surface, t.raised, t.line, t.muted, ...t.series]) assert.ok(isHex(v), v);
  assert.equal(normalizeTheme(null).background, FALLBACK.background);
});

test('"bad" must be reddish and visible; a theme whose red slot is amber does not become the error colour', () => {
  assert.equal(normalizeTheme({ ...full, bad: '#ffc107' }).bad, FALLBACK.bad);
  assert.equal(normalizeTheme({ ...full, bad: '#1b1c27' }).bad, FALLBACK.bad);
  assert.equal(normalizeTheme({ ...full, bad: '#f7768e' }).bad, '#f7768e');
});

test('light themes keep dark text and nudge toward black', () => {
  const t = normalizeTheme({ mode: 'light', background: '#f5f5f0', foreground: '#2b2b2b', muted: '#bbbbbb', accent: '#ffe066', series: [] });
  assert.equal(t.mode, 'light');
  assert.ok(contrast(t.muted, t.background) >= 4.5);
  assert.ok(contrast(t.accent, t.background) >= 3, 'accent outlines stay visible on light grounds');
  assert.equal(t.on_accent, '#000000');
});

test('series drops near-duplicates and colours that vanish into the background, then refills to six', () => {
  const t = normalizeTheme({ ...full, series: ['#7aa2f7', '#7aa2f8', '#1a1b26', '#9ece6a'] });
  assert.equal(t.series.length, 6);
  assert.equal(new Set(t.series).size, 6);
  assert.ok(!t.series.includes('#1a1b26'));
});

test('font names cannot break out of the CSS value', () => {
  const t = normalizeTheme({ ...full, font: 'Evil"; } body { display:none', mono: "x'};" });
  assert.ok(!/["';{}]/.test(t.font));
  assert.ok(!/["';{}]/.test(t.mono));
  assert.match(themeVars(t)['--font'], /^"[^"]*", system-ui, sans-serif$/);
});

test('nudge and mix behave', () => {
  assert.equal(mix('#000000', '#ffffff', 0.5), '#808080');
  assert.equal(nudge('#ffffff', '#000000', 4.5, '#ffffff'), '#ffffff');
  assert.ok(contrast(nudge('#333333', '#000000', 4.5, '#ffffff'), '#000000') >= 4.5);
});

test('applyTheme writes CSS custom properties through the CSSOM (allowed by the page policy)', () => {
  const doc = createDocument();
  const root = doc.createElement('html');
  const t = applyTheme(root, full);
  assert.equal(root.style['--bg'], '#1a1b26');
  assert.equal(root.style['--s6'], t.series[5]);
  assert.equal(root.style['--radius'], '8px');
  assert.equal(root.style.colorScheme, 'dark');
  assert.equal(root.dataset.mode, 'dark');
});

test('the optional language passes validation when it has the contract shape and is dropped otherwise', () => {
  assert.equal(normalizeTheme({ ...full, language: 'pt-BR' }).language, 'pt-BR');
  assert.equal(normalizeTheme({ ...full, language: 'en' }).language, 'en');
  assert.equal('language' in normalizeTheme(full), false, 'no language: the page uses the browser\'s');
  for (const bad of ['../en', 'english', 'EN', 'pt_BR', 42]) assert.equal('language' in normalizeTheme({ ...full, language: bad }), false, String(bad));
});

test('words in the "bad" and "warn" colours get their own 4.5:1 tokens (the colours themselves need only 3:1)', () => {
  const t = normalizeTheme({ mode: 'light', background: '#fffcf0', foreground: '#100f0f', accent: '#205ea6', bad: '#d14d41', warn: '#d0a215' });
  const v = themeVars(t);
  assert.ok(contrast(t.bad, t.background) >= 3);
  assert.ok(contrast(v['--bad-text'], t.background) >= 4.5, v['--bad-text']);
  assert.ok(contrast(v['--warn-text'], t.background) >= 4.5, v['--warn-text']);
});
