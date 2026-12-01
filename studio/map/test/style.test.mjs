// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Theme -> style: every layer kind gets paint from the theme, tones follow the series, triggered contexts use `bad`,
// and nothing in the style points at another host (no glyphs, sprites or tiles).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_THEME, areaLayers, baseStyle, contextsGeoJSON, contrast, mix, normaliseTheme, paintFor, toneExpression } from '../style.js';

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

test('map style per 05-ux table', () => {
  assert.deepEqual(paintFor('background', dark), { 'background-color': dark.background });
  assert.equal(paintFor('green', dark)['fill-color'], mix(dark.background, dark.series[3], 0.1));
  assert.equal(paintFor('water', dark)['fill-color'], mix(dark.background, dark.foreground, 0.08));
  assert.equal(paintFor('water', dark)['fill-outline-color'], dark.line);
  assert.equal(paintFor('road-major', dark)['line-color'], dark.line);
  assert.ok(paintFor('road-path', dark)['line-dasharray'], 'paths are dashed');
  assert.equal(paintFor('building', dark)['fill-extrusion-color'], dark.surface);
  assert.equal(paintFor('building', dark)['fill-extrusion-vertical-gradient'], false, 'flat shading');
  assert.equal(paintFor('building-roof', dark)['fill-extrusion-color'], dark.raised);
  assert.equal(paintFor('building-outline', dark)['line-color'], dark.line);
  assert.equal(paintFor('building-selected', dark)['line-color'], dark.accent);
  assert.equal(paintFor('context-fill', dark)['fill-opacity'], 0.14);
  const line = paintFor('context-line', light);
  assert.equal(line['line-color'][2], light.bad, 'triggered outline in bad');
  assert.equal(line['line-width'][2], 2);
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
