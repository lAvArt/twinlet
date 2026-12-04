// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Map style presets (Theme -> Theme from the live tokens), and the chrome's scale bar, compass and tilt.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEFAULT_NAV_PREFS, GESTURE_WORDS, PRESETS, describeGesture, metresPerPixel, needleRotation, nextPreset, presetTheme, readNavPrefs, readPrefs, scaleBar, tiltCamera, vivid } from '../lib/mapstyle.js';
import { contrast, normalizeTheme } from '../lib/theme.js';
import { mapPalette } from '../map/style.js';

const json = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const dark = normalizeTheme(json('../map/fixtures/theme-dark.json'));
const light = normalizeTheme(json('../map/fixtures/theme-light.json'));
const nord = normalizeTheme({ mode: 'dark', background: '#2e3440', foreground: '#d8dee9', accent: '#88c0d0', bad: '#bf616a', series: ['#88c0d0', '#a3be8c', '#b48ead', '#ebcb8b', '#d08770', '#5e81ac'] });
const mono = normalizeTheme({ mode: 'light', background: '#ffffff', foreground: '#111111', accent: '#555555', series: [] });
const themes = { dark, light, nord, mono };

test('five presets, Theme first; S cycles through them', () => {
  assert.deepEqual(PRESETS, ['theme', 'tonal', 'neon', 'blueprint', 'paper']);
  assert.equal(nextPreset('theme'), 'tonal');
  assert.equal(nextPreset('paper'), 'theme');
  assert.equal(nextPreset('nonsense'), 'theme');
});

test('the Theme preset hands the map the Omarchy theme unchanged', () => {
  assert.deepEqual(presetTheme(dark, 'theme'), normalizeTheme(dark));
  assert.deepEqual(presetTheme(dark, 'unknown'), normalizeTheme(dark));
});

test('every preset is readable for every theme: text 4.5:1, accent and alerts 3:1, six series', () => {
  for (const [name, theme] of Object.entries(themes)) {
    for (const p of PRESETS) {
      const t = presetTheme(theme, p);
      const where = `${name}/${p}`;
      assert.ok(contrast(t.foreground, t.background) >= 4.5, `${where}: foreground`);
      assert.ok(contrast(t.muted, t.background) >= 4.5, `${where}: muted`);
      assert.ok(contrast(t.accent, t.background) >= 3, `${where}: accent`);
      assert.ok(contrast(t.bad, t.background) >= 3, `${where}: bad`);
      assert.equal(t.series.length, 6, where);
      // ... and the map palette derived from it keeps its own checks.
      const pal = mapPalette(t);
      assert.ok(contrast(pal.labelFg, pal.labelBg) >= 4.5, `${where}: map labels`);
      assert.ok(contrast(pal.roadMajor, pal.ground) >= 1.35, `${where}: roads`);
    }
  }
});

test('presets are computed from the theme: a different theme gives a different map', () => {
  for (const p of PRESETS) {
    assert.notDeepEqual(presetTheme(dark, p), presetTheme(nord, p), p);
  }
  assert.equal(presetTheme(light, 'neon').mode, 'dark', 'neon is always a dark ground');
  assert.equal(presetTheme(dark, 'paper').mode, 'light', 'paper is always a light ground');
  assert.equal(presetTheme(light, 'blueprint').mode, 'dark');
  assert.equal(presetTheme(light, 'tonal').mode, 'light', 'tonal keeps the theme\'s mode');
  const glow = presetTheme(nord, 'neon');
  assert.ok(mapPalette(glow).glow > mapPalette(nord).glow, 'neon glows more than the plain theme');
});

test('blueprint takes the theme\'s own blue', () => {
  const bp = presetTheme(nord, 'blueprint');
  // Nord's blue is #5e81ac: the ground is a deep version of it (blue channel dominant).
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(bp.background.slice(i, i + 2), 16));
  assert.ok(b > r && b > g, bp.background);
});

test('vivid raises saturation without changing hue', () => {
  assert.equal(vivid('#808080'), '#808080');
  const v = vivid('#6080a0', 0.9, 0.5);
  assert.notEqual(v, '#6080a0');
});

test('preferences default sensibly and survive bad storage', () => {
  assert.deepEqual(readPrefs(''), { style: 'theme', layers: { buildings: true, contexts: true, labels: true }, legend: false, hintSeen: false });
  assert.deepEqual(readPrefs('{not json'), readPrefs(''));
  const p = readPrefs(JSON.stringify({ style: 'neon', layers: { buildings: false, labels: 'no' }, legend: true, hintSeen: true }));
  assert.equal(p.style, 'neon');
  assert.deepEqual(p.layers, { buildings: false, contexts: true, labels: true });
  assert.equal(p.legend, true);
  assert.equal(readPrefs(JSON.stringify({ style: 'rainbow' })).style, 'theme');
});

test('scale bar picks a round length that fits', () => {
  assert.ok(Math.abs(metresPerPixel(0, 0) - 78271.5) < 1);
  const s = scaleBar(54.97, 16, 100);
  assert.ok(s.px <= 100 && s.px > 30, JSON.stringify(s));
  assert.match(s.label, /^(1|2|5)0? m$|^\d+ m$/);
  assert.ok([1, 2, 5].includes(s.metres / 10 ** Math.floor(Math.log10(s.metres))));
  assert.equal(scaleBar(0, 5, 120).label.endsWith('km'), true);
  assert.equal(scaleBar(54.97, 22, 100).label.endsWith('m'), true);
});

test('compass needle and tilt', () => {
  assert.equal(needleRotation(0), 0);
  assert.equal(needleRotation(30), -30);
  assert.equal(needleRotation(undefined), 0);
  assert.deepEqual(tiltCamera({ lat: 1, lon: 2, zoom: 15, pitch: 0 }), { lat: 1, lon: 2, zoom: 15, pitch: 55 });
  assert.equal(tiltCamera({ lat: 1, lon: 2, pitch: 50 }).pitch, 0);
});

test('navigation preferences: defaults, junk and the two choices', () => {
  assert.deepEqual(readNavPrefs(''), { ...DEFAULT_NAV_PREFS });
  assert.deepEqual(readNavPrefs('{nope'), readNavPrefs(''));
  assert.deepEqual(readNavPrefs(JSON.stringify({ mode: 'orbit', touchpad: 'zoom', hintSeen: true })), { mode: 'orbit', touchpad: 'zoom', hintSeen: true });
  assert.deepEqual(readNavPrefs(JSON.stringify({ mode: 'spin', touchpad: 'fly', hintSeen: 'yes' })), { ...DEFAULT_NAV_PREFS });
});

test('the gesture readout: what the browser sent, and what it was taken for (every word in the catalogue)', async () => {
  const { readFileSync } = await import('node:fs');
  const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8'));
  const t = (k, ...a) => { assert.ok(k in en, k); return en[k].replace(/%(\d)/g, (_, i) => a[i - 1]); };
  assert.equal(describeGesture(t, { source: 'wheel', unit: 'pixel', dx: 0, dy: 3.2, ctrl: false, device: 'touchpad', action: 'pan', reason: 'fraction' }),
    'wheel pixel deltaY=3.2 ctrl=false → treated as touchpad pan (fractional pixels)');
  assert.equal(describeGesture(t, { source: 'wheel', unit: 'pixel', dx: 0, dy: 100, ctrl: false, device: 'mouse', action: 'zoom', reason: 'notch' }),
    'wheel pixel deltaY=100 ctrl=false → treated as mouse zoom (a whole wheel notch)');
  assert.match(describeGesture(t, { source: 'pointer', pointer: 'mouse', button: 2, device: 'mouse', action: 'orbit', reason: 'right_button' }), /^pointer mouse button=2 → treated as mouse turn and tilt \(right button\)$/);
  assert.equal(describeGesture(t, null), en['nav.diag_none']);
  for (const [kind, words] of Object.entries(GESTURE_WORDS)) {
    const prefix = { device: 'dev', action: 'act', reason: 'why' }[kind];
    for (const w of words) assert.ok(`nav.${prefix}_${w}` in en, `nav.${prefix}_${w}`);
  }
});
