// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Theme -> style: every layer kind gets paint from the theme, tones follow the series, triggered contexts use `bad`,
// and nothing in the style points at another host (no glyphs, sprites or tiles).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_THEME, areaLayers, baseStyle, contextsGeoJSON, contrast, hatchPixels, lightFor, mapPalette, mix, normaliseTheme, paintFor, pickHue, skyFor, toneExpression } from '../style.js';

const dark = JSON.parse(readFileSync(new URL('../fixtures/theme-dark.json', import.meta.url)));
const light = JSON.parse(readFileSync(new URL('../fixtures/theme-light.json', import.meta.url)));

test('mix and contrast', () => {
  assert.equal(mix('#000000', '#ffffff', 0.5), '#808080');
  assert.equal(mix('#121212', '#dddddd', 0), '#121212');
  assert.ok(contrast('#000000', '#ffffff') > 20.9);
  assert.throws(() => mix('red', '#fff', 0.5));
});

test('default theme follows the 05-ux fallbacks', () => {
  assert.equal(DEFAULT_THEME.background, '#121212');
  assert.equal(DEFAULT_THEME.foreground, '#dddddd');
  assert.equal(DEFAULT_THEME.accent, '#ffd60a');
  assert.equal(DEFAULT_THEME.surface, mix('#121212', '#dddddd', 0.06));
  assert.equal(DEFAULT_THEME.line, mix('#121212', '#dddddd', 0.18));
  assert.equal(DEFAULT_THEME.series.length, 6);
});

test('raised is derived when the theme has none', () => {
  const { raised, ...noRaised } = dark;
  assert.ok(raised);
  const t = normaliseTheme(noRaised);
  assert.equal(t.raised, mix(dark.surface, dark.foreground, 0.06));
});

test('map style per 05-ux table: every colour comes from the theme', () => {
  const p = mapPalette(dark);
  assert.deepEqual(paintFor('background', dark), { 'background-color': p.ground });
  assert.equal(p.ground, mix(dark.background, dark.accent, 0.025), 'ground: the background faintly tinted by the accent');
  assert.equal(paintFor('green', dark)['fill-color'], p.park);
  assert.equal(paintFor('water', dark)['fill-color'], p.water);
  assert.equal(paintFor('road-major', dark)['line-color'], p.roadMajor);
  assert.ok(paintFor('road-path', dark)['line-dasharray'], 'paths are dashed');
  const walls = paintFor('building', dark);
  assert.equal(walls['fill-extrusion-vertical-gradient'], true, 'walls darken toward the ground');
  assert.equal(walls['fill-extrusion-color'][0], 'interpolate', 'building colour follows height');
  assert.deepEqual(walls['fill-extrusion-color'].slice(3), [0, p.buildings[0], 12, p.buildings[1], 35, p.buildings[2], 90, p.buildings[3]]);
  assert.equal(paintFor('building-roof', dark)['fill-extrusion-color'][4], p.roofs[0]);
  assert.ok(paintFor('building-outline', dark)['line-blur'], 'ground outline is a soft contact shadow');
  assert.equal(paintFor('building-selected', dark)['line-color'], p.accent);
  assert.equal(paintFor('context-hatch', dark)['fill-pattern'], 'tw-hatch');
  const line = paintFor('context-line', light);
  assert.equal(line['line-color'][2], mapPalette(light).bad, 'triggered outline in bad');
  assert.equal(line['line-width'][2], 2.5);
});

test('taller buildings gain contrast with the ground, in dark and light themes', () => {
  for (const theme of [dark, light, DEFAULT_THEME]) {
    const p = mapPalette(theme);
    const c = p.buildings.map((b) => contrast(b, p.ground));
    for (let i = 1; i < c.length; i++) assert.ok(c[i] > c[i - 1], `${theme.mode}: stop ${i} ${c.map((x) => x.toFixed(2))}`);
    assert.ok(c[0] >= 1.15, 'even the lowest building reads on the ground');
    for (const r of p.roofs) assert.ok(contrast(r, p.ground) >= 1.1, 'roofs read from straight above');
  }
});

// A spread of themes: the fixtures, Omarchy-like extremes, and a deliberately poor one.
const extremes = [
  dark, light, DEFAULT_THEME,
  { ...DEFAULT_THEME, mode: 'dark', background: '#000000', surface: '#0a0a0a', foreground: '#ffffff', accent: '#00ff9c', series: ['#00ff9c', '#00b7ff', '#ff00aa', '#a6ff00', '#ff8800', '#0066ff'] },
  { ...DEFAULT_THEME, mode: 'light', background: '#ffffff', surface: '#f2f2f2', foreground: '#000000', muted: '#555555', accent: '#ffcc00', line: '#cccccc', series: ['#ffcc00', '#00aacc', '#aa00cc', '#55aa00', '#ff6600', '#0055ff'] },
  { ...DEFAULT_THEME, mode: 'dark', background: '#2e3440', surface: '#3b4252', foreground: '#d8dee9', muted: '#81a1c1', accent: '#88c0d0', line: '#4c566a', bad: '#bf616a', series: ['#88c0d0', '#a3be8c', '#b48ead', '#ebcb8b', '#d08770', '#5e81ac'] },
  { ...DEFAULT_THEME, mode: 'light', background: '#eeeeee', surface: '#e4e4e4', foreground: '#777777', muted: '#999999', accent: '#dddd00', line: '#dddddd', series: ['#dddd00', '#dddd00', '#dddd00', '#dddd00', '#dddd00', '#dddd00'] },
];

test('legibility holds for every theme: labels 4.5:1, accents and alerts 3:1, roads visible', () => {
  for (const theme of extremes) {
    const p = mapPalette(theme);
    const name = `${theme.mode} ${theme.background}`;
    assert.ok(contrast(p.labelFg, p.labelBg) >= 4.5, `${name}: label text`);
    assert.ok(contrast(p.labelMuted, p.labelBg) >= 4.5, `${name}: label value`);
    assert.ok(contrast(p.accent, p.ground) >= 3, `${name}: markers`);
    assert.ok(contrast(p.bad, p.ground) >= 3, `${name}: alerts`);
    assert.ok(contrast(p.roadMajor, p.ground) >= 1.35, `${name}: major roads`);
    assert.ok(contrast(p.roadMinor, p.ground) >= 1.18, `${name}: minor roads`);
    assert.ok(p.glow >= 0.2 && p.glow <= 1, `${name}: glow ${p.glow}`);
  }
});

test('parks and water take the theme palette\'s own green and blue when it has them', () => {
  assert.equal(pickHue(dark.series, 115), '#9ece6a');
  assert.equal(pickHue(['#808080', '#ff0000'], 210), null, 'greys and far hues are not picked');
  const p = mapPalette(dark);
  assert.equal(p.park, mix(p.ground, '#9ece6a', 0.14));
  assert.ok(contrast(p.park, p.ground) > 1.02 && contrast(p.water, p.ground) > 1.02);
});

test('sky, light and hatch come from the theme too', () => {
  const s = skyFor(dark);
  assert.equal(s['sky-color'], mapPalette(dark).sky);
  assert.notEqual(skyFor(light)['sky-color'], s['sky-color']);
  assert.equal(lightFor(dark).anchor, 'viewport');
  const h = hatchPixels(dark, 12);
  assert.equal(h.data.length, 12 * 12 * 4);
  assert.equal(hatchPixels(dark).width, 10);
  assert.equal(h.data[3], 220, 'stripe pixel');
  assert.equal(h.data[(5 * 12 + 1) * 4 + 3], 0, 'gap pixel');
  // Tiles seamlessly: pixel (11, 0) continues into (0, 1)
  assert.equal(h.data[(0 * 12 + 11) * 4 + 3], 0);
  assert.equal(h.data[(1 * 12 + 11) * 4 + 3], 220);
});

test('tones map 1-6 onto the series', () => {
  const e = toneExpression(dark);
  for (let i = 1; i <= 6; i++) assert.equal(e[e.indexOf(i) + 1], dark.series[i - 1]);
});

test('every layer has a kind whose paint can be re-applied on a theme change', () => {
  const style = baseStyle(dark);
  const layers = [...style.layers, ...areaLayers('demo', dark)];
  for (const l of layers) {
    const kind = l.metadata.kind;
    assert.deepEqual(l.paint, paintFor(kind, dark), l.id);
    // A theme switch changes only paint, never layout or filters.
    assert.notDeepEqual(paintFor(kind, light), paintFor(kind, dark), `${l.id} does not follow the theme`);
  }
  assert.equal(style.version, 8);
  assert.deepEqual(style.sky, skyFor(dark));
  assert.ok(!('glyphs' in style) && !('sprite' in style), 'no glyphs or sprites: nothing to fetch');
  assert.ok(!JSON.stringify(style).includes('://'), 'no URLs in the style');
  for (const l of areaLayers('demo', dark)) assert.ok(l.source.startsWith('area:demo:'));
  const building = areaLayers('demo', dark).find((l) => l.id === 'area:demo:building');
  assert.deepEqual(building.filter, ['!=', ['get', 'has_parts'], true], 'outlines with parts are hidden in 3D');
});

test('contexts become prisms or flat areas', () => {
  const ring = [[0, 0], [1, 0], [1, 1], [0, 0]];
  const fc = contextsGeoJSON([
    { id: 'room', name: 'Room', footprint: { type: 'Polygon', coordinates: [ring] }, base_m: 3.2, height_m: 3, tone: 2, state: 'triggered' },
    { id: 'garden', name: 'Garden', footprint: { type: 'Polygon', coordinates: [ring] }, height_m: null, tone: 3, state: 'ok' },
  ]);
  assert.deepEqual(fc.features[0].properties, { id: 'room', tone: 2, state: 'triggered', prism: true, base: 3.2, top: 6.2 });
  assert.equal(fc.features[1].properties.prism, false);
  assert.equal(fc.features[1].properties.base, 0);
});
