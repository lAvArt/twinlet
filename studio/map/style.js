// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Theme -> MapLibre style for the map view (docs/design/05-ux.md, "Map style"). Pure functions: no DOM, no
// MapLibre import, so they run under `node --test`. No raster imagery, no glyphs, no sprites: every layer is
// drawn from the local area GeoJSON and coloured from the theme, so nothing is fetched from another host.

const HEX = /^#([0-9a-fA-F]{6})$/;

/** Theme used until the studio calls setTheme: the fallbacks of 05-ux.md. */
export const DEFAULT_THEME = Object.freeze(deriveFallback());

function deriveFallback() {
  const background = '#121212';
  const foreground = '#dddddd';
  const accent = '#ffd60a';
  return {
    mode: 'dark',
    background,
    surface: mix(background, foreground, 0.06),
    raised: mix(background, foreground, 0.12),
    line: mix(background, foreground, 0.18),
    foreground,
    muted: mix(foreground, background, 0.4),
    accent,
    on_accent: '#000000',
    ok: foreground,
    warn: accent,
    bad: '#e5484d',
    series: [accent, '#56b6c2', '#c678dd', '#98c379', '#e5a050', '#61afef'],
    radius: 0,
  };
}

/** `#rrggbb` -> [r, g, b] (0-255). */
export function parseHex(c) {
  const m = HEX.exec(String(c));
  if (!m) throw new Error(`not a #rrggbb colour: ${c}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** [r, g, b] -> `#rrggbb`. */
export function toHex(rgb) {
  return '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

/** Mix `a` toward `b` by `t` (0 = a, 1 = b), in sRGB like the daemon's derivation. */
export function mix(a, b, t) {
  const x = parseHex(a);
  const y = parseHex(b);
  return toHex(x.map((v, i) => v + (y[i] - v) * t));
}

/** Relative luminance (WCAG). */
export function luminance(c) {
  const lin = parseHex(c).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/** WCAG contrast ratio of two colours. */
export function contrast(a, b) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (l1 + 0.05) / (l2 + 0.05);
}

/** A complete theme: the given one, with optional tokens (`raised`) filled in from the others. */
export function normaliseTheme(t) {
  const theme = { ...DEFAULT_THEME, ...t };
  if (!t || !t.raised) theme.raised = mix(theme.surface, theme.foreground, 0.06);
  return theme;
}

/** `['match', ['get', 'tone'], 1, series0, ...]` for data-driven tone colours. */
export function toneExpression(theme, fallbackIndex = 0) {
  const e = ['match', ['to-number', ['get', 'tone']]];
  theme.series.forEach((c, i) => e.push(i + 1, c));
  e.push(theme.series[fallbackIndex]);
  return e;
}

const ROAD_WIDTH = {
  major: [12, 1.2, 16, 6, 19, 18],
  minor: [12, 0.5, 16, 3, 19, 10],
  path: [14, 0.4, 16, 1.2, 19, 3],
  rail: [12, 0.6, 16, 1.6, 19, 4],
};

function widthByZoom(stops) {
  return ['interpolate', ['exponential', 1.5], ['zoom'], ...stops];
}

/**
 * Paint properties of every layer kind for a theme. `index.js` applies them with setPaintProperty on a theme
 * change, so a restyle never reloads data.
 */
export function paintFor(kind, theme) {
  const t = theme;
  switch (kind) {
    case 'background':
      return { 'background-color': t.background };
    case 'green':
      return { 'fill-color': mix(t.background, t.series[3], 0.1), 'fill-outline-color': t.line };
    case 'water':
      return { 'fill-color': mix(t.background, t.foreground, 0.08), 'fill-outline-color': t.line };
    case 'water-line':
      return { 'line-color': mix(t.background, t.foreground, 0.14), 'line-width': widthByZoom([12, 1, 18, 6]) };
    case 'road-major':
      return { 'line-color': t.line, 'line-width': widthByZoom(ROAD_WIDTH.major) };
    case 'road-minor':
      return { 'line-color': t.line, 'line-width': widthByZoom(ROAD_WIDTH.minor) };
    case 'road-path':
      return { 'line-color': t.line, 'line-width': widthByZoom(ROAD_WIDTH.path), 'line-dasharray': [2, 2] };
    case 'road-rail':
      return { 'line-color': mix(t.line, t.foreground, 0.2), 'line-width': widthByZoom(ROAD_WIDTH.rail), 'line-dasharray': [3, 2] };
    case 'building-outline':
      return { 'line-color': t.line, 'line-width': 0.8 };
    case 'building':
      return {
        'fill-extrusion-color': t.surface,
        'fill-extrusion-height': ['get', 'h'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-opacity': 0.92,
        'fill-extrusion-vertical-gradient': false,
      };
    case 'building-roof':
      return {
        'fill-extrusion-color': t.raised,
        'fill-extrusion-height': ['+', ['get', 'h'], 0.35],
        'fill-extrusion-base': ['get', 'h'],
        'fill-extrusion-opacity': 0.92,
        'fill-extrusion-vertical-gradient': false,
      };
    case 'building-selected':
      return { 'line-color': t.accent, 'line-width': 2.5 };
    case 'context-fill':
      return { 'fill-color': toneExpression(t), 'fill-opacity': 0.14 };
    case 'context-prism':
      return {
        'fill-extrusion-color': toneExpression(t),
        'fill-extrusion-height': ['get', 'top'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-opacity': 0.14,
        'fill-extrusion-vertical-gradient': false,
      };
    case 'context-line':
      return {
        'line-color': ['case', ['==', ['get', 'state'], 'triggered'], t.bad, toneExpression(t)],
        'line-width': ['case', ['==', ['get', 'state'], 'triggered'], 2, 1],
      };
    case 'context-selected':
      return { 'line-color': t.accent, 'line-width': 2 };
    case 'draft-line':
      return { 'line-color': t.accent, 'line-width': 2, 'line-dasharray': [2, 1] };
    case 'draft-point':
      return { 'circle-color': t.accent, 'circle-radius': 4, 'circle-stroke-color': t.background, 'circle-stroke-width': 1 };
    default:
      throw new Error(`unknown layer kind ${kind}`);
  }
}

/** Layers that draw one area (ids are prefixed so several areas coexist and can be removed alone). */
export function areaLayers(areaId, theme) {
  const p = `area:${areaId}`;
  const L = (id, kind, type, layer, extra = {}) => ({
    id: `${p}:${id}`,
    type,
    source: `${p}:${layer}`,
    metadata: { kind, area: areaId },
    paint: paintFor(kind, theme),
    ...extra,
  });
  return [
    L('green', 'green', 'fill', 'green'),
    L('water', 'water', 'fill', 'water', { filter: ['!=', ['geometry-type'], 'LineString'] }),
    L('water-line', 'water-line', 'line', 'water', { filter: ['==', ['geometry-type'], 'LineString'], layout: { 'line-cap': 'round' } }),
    L('road-path', 'road-path', 'line', 'roads', { filter: ['==', ['get', 'class'], 'path'], minzoom: 14 }),
    L('road-minor', 'road-minor', 'line', 'roads', { filter: ['==', ['get', 'class'], 'minor'], layout: { 'line-cap': 'round', 'line-join': 'round' } }),
    L('road-major', 'road-major', 'line', 'roads', { filter: ['==', ['get', 'class'], 'major'], layout: { 'line-cap': 'round', 'line-join': 'round' } }),
    L('road-rail', 'road-rail', 'line', 'roads', { filter: ['==', ['get', 'class'], 'rail'] }),
    L('building-outline', 'building-outline', 'line', 'buildings', { filter: ['!=', ['get', 'part'], true] }),
    // An outline whose building has parts is drawn by its parts in 3D (layers.schema.json).
    L('building', 'building', 'fill-extrusion', 'buildings', { filter: ['!=', ['get', 'has_parts'], true] }),
    L('building-roof', 'building-roof', 'fill-extrusion', 'buildings', { filter: ['!=', ['get', 'has_parts'], true] }),
    L('building-selected', 'building-selected', 'line', 'buildings', { filter: ['==', ['get', 'id'], ''] }),
  ];
}

/** Layers above all areas: contexts and the polygon being drawn. */
export function overlayLayers(theme) {
  const L = (id, kind, type, source, extra = {}) => ({ id, type, source, metadata: { kind }, paint: paintFor(kind, theme), ...extra });
  return [
    L('contexts:fill', 'context-fill', 'fill', 'contexts', { filter: ['!', ['get', 'prism']] }),
    L('contexts:prism', 'context-prism', 'fill-extrusion', 'contexts', { filter: ['get', 'prism'] }),
    L('contexts:line', 'context-line', 'line', 'contexts'),
    L('contexts:selected', 'context-selected', 'line', 'contexts', { filter: ['==', ['get', 'id'], ''] }),
    L('draft:line', 'draft-line', 'line', 'draft'),
    L('draft:point', 'draft-point', 'circle', 'draft', { filter: ['==', ['geometry-type'], 'Point'] }),
  ];
}

const EMPTY = { type: 'FeatureCollection', features: [] };

/** The initial style: background plus the overlay sources and layers. Areas are added later. */
export function baseStyle(theme) {
  return {
    version: 8,
    name: 'twinlet',
    sources: {
      contexts: { type: 'geojson', data: EMPTY },
      draft: { type: 'geojson', data: EMPTY },
    },
    layers: [{ id: 'background', type: 'background', metadata: { kind: 'background' }, paint: paintFor('background', theme) }, ...overlayLayers(theme)],
  };
}

/** ViewContexts -> GeoJSON for the `contexts` source. */
export function contextsGeoJSON(contexts) {
  return {
    type: 'FeatureCollection',
    features: contexts.map((c) => {
      const base = Number(c.base_m ?? 0);
      const prism = c.height_m !== null && c.height_m !== undefined;
      return {
        type: 'Feature',
        geometry: c.footprint,
        properties: { id: c.id, tone: c.tone, state: c.state, prism, base, top: prism ? base + Number(c.height_m) : base },
      };
    }),
  };
}
