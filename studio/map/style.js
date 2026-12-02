// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Theme -> MapLibre style for the map view (docs/design/05-ux.md, "Map style"): a palette derived from the Theme tokens
// (mapPalette), paint per layer kind, sky, light and the hatch for triggered contexts. Pure functions: no DOM, no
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

/** Moves `c` toward `toward` until it has `min` contrast on `bg` (or arrives). */
export function nudge(c, bg, min, toward) {
  if (contrast(c, bg) >= min) return c;
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const m = mix(c, toward, t);
    if (contrast(m, bg) >= min) return m;
  }
  return toward;
}

/** HSL hue (0-360, null for greys) and saturation (0-1). */
export function hueSat(c) {
  const [r, g, b] = parseHex(c).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: null, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

/** The series colour whose hue is nearest `target` (within 50°, saturation >= 0.2), or null. */
export function pickHue(colors, target) {
  let best = null;
  for (const c of colors || []) {
    const { h, s } = hueSat(c);
    if (h === null || s < 0.2) continue;
    const d = Math.min(Math.abs(h - target), 360 - Math.abs(h - target));
    if (d <= 50 && (!best || d < best.d)) best = { c, d };
  }
  return best?.c ?? null;
}

const isDark = (t) => (t.mode === 'light' ? false : t.mode === 'dark' ? luminance(t.background) < 0.45 : luminance(t.background) < 0.4);

const PALETTES = new WeakMap();

/**
 * Every colour the map draws, derived from the Theme tokens alone (no fixed palette), so any Omarchy theme and any
 * map style preset (which hands the map a transformed Theme) restyles the whole view. Principles: the ground is the
 * theme background faintly tinted by the accent; parks and water take the theme's own green and blue when its
 * palette has them; buildings gain contrast with height (lighter in dark themes, denser in light ones), roofs are a
 * step lighter than walls, and a blurred ground outline gives each building a contact shadow; the sky and fog are
 * tinted by the accent; glow strength follows how luminous the accent is against the ground.
 */
export function mapPalette(theme) {
  if (PALETTES.has(theme)) return PALETTES.get(theme);
  const t = normaliseTheme(theme);
  const dark = isDark(t);
  const bg = t.background;
  const fg = t.foreground;
  const ac = t.accent;
  const light = '#ffffff';
  const black = '#000000';
  const extreme = dark ? light : black;
  const ground = mix(bg, ac, 0.025);
  const greenish = pickHue(t.series, 115) || pickHue([ac, t.ok, t.warn], 115) || mix(ac, fg, 0.5);
  const blueish = pickHue(t.series, 210) || pickHue([ac], 210) || mix(ac, fg, 0.3);
  const park = mix(ground, greenish, dark ? 0.14 : 0.2);
  const water = mix(ground, blueish, dark ? 0.22 : 0.24);
  // Roads follow the theme's `line` token (so a style that changes lines changes the streets), and must read on
  // the ground: at least 1.35:1 for major roads, 1.18:1 for minor ones.
  const roadMajor = nudge(mix(mix(ground, fg, dark ? 0.24 : 0.22), t.line, 0.6), ground, 1.35, extreme);
  const roadMinor = nudge(mix(mix(ground, fg, dark ? 0.15 : 0.14), t.line, 0.45), ground, 1.18, extreme);
  // Buildings start from the theme's `raised` tone and gain contrast with height.
  const body = mix(ground, t.raised || t.surface, 0.7);
  const buildings = (dark ? [0.05, 0.14, 0.27, 0.42] : [0.1, 0.16, 0.23, 0.31]).map((k, i) => {
    const c = mix(mix(body, fg, k), ac, [0, 0.03, 0.06, 0.1][i]);
    return nudge(c, ground, 1.15 + i * 0.12, extreme);
  });
  // Luminous accents (high glow) light the roof edges a little.
  const sat = hueSat(ac).s;
  const roofGlow = dark ? Math.max(0, Math.min(0.3, (sat - 0.45) * 0.6)) : 0;
  const roofs = buildings.map((c) => mix(dark ? mix(c, fg, 0.1) : mix(c, ground, 0.22), ac, roofGlow));
  const surface = t.surface;
  const labelFg = nudge(fg, surface, 4.5, extreme);
  const p = {
    dark,
    ground,
    park,
    parkEdge: mix(park, fg, 0.08),
    water,
    waterEdge: mix(water, fg, dark ? 0.12 : 0.1),
    roadMajor,
    roadMinor,
    path: mix(ground, fg, dark ? 0.2 : 0.18),
    rail: nudge(mix(ground, fg, 0.3), ground, 1.5, extreme),
    buildings, // height stops 0, 12, 35, 90 m
    roofs,
    ao: dark ? mix(ground, black, 0.6) : mix(ground, fg, 0.32),
    aoOpacity: dark ? 0.7 : 0.45,
    sky: dark ? mix(mix(bg, black, 0.25), ac, 0.1) : mix(mix(bg, light, 0.5), ac, 0.12),
    horizon: mix(mix(ground, fg, dark ? 0.16 : 0.07), ac, 0.06),
    fog: mix(ground, mix(ground, fg, dark ? 0.1 : 0.05), 0.6),
    vignette: dark ? mix(bg, black, 0.65) : mix(bg, fg, 0.3),
    vignetteAlpha: dark ? 0.5 : 0.2,
    accent: nudge(ac, ground, 3, extreme),
    bad: nudge(t.bad, ground, 3, extreme),
    labelBg: surface,
    labelFg,
    labelMuted: nudge(t.muted, surface, 4.5, labelFg),
    labelLine: t.line,
    contextFill: dark ? 0.12 : 0.16,
    glow: Math.round(Math.max(0.2, Math.min(1, 0.25 + 0.75 * hueSat(ac).s * (dark ? 1 : 0.5) * Math.min(1, contrast(ac, ground) / 6))) * 100) / 100,
  };
  PALETTES.set(theme, p);
  return p;
}

/** MapLibre `sky` (sky, horizon and fog colours) for a theme; seen when the map is tilted. */
export function skyFor(theme) {
  const p = mapPalette(theme);
  return {
    'sky-color': p.sky,
    'horizon-color': p.horizon,
    'fog-color': p.fog,
    'fog-ground-blend': 0.55,
    'horizon-fog-blend': 0.7,
    'sky-horizon-blend': 0.8,
    'atmosphere-blend': 0,
  };
}

/** MapLibre `light` for the extrusions: a soft sun from the south-west, a little tinted by the accent. */
export function lightFor(theme) {
  const p = mapPalette(theme);
  const t = normaliseTheme(theme);
  return { anchor: 'viewport', color: mix('#ffffff', t.accent, 0.06), intensity: p.dark ? 0.42 : 0.32, position: [1.2, 205, 38] };
}

/** RGBA pixels of the hatch drawn over triggered contexts (diagonal stripes in `bad`), `size` x `size`. */
export function hatchPixels(theme, size = 10) {
  const [r, g, b] = parseHex(mapPalette(theme).bad);
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = (x + y) % size;
      const a = d < 1 ? 220 : d < 2 ? 120 : 0; // a thin stripe with a soft edge, repeating seamlessly
      const i = (y * size + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
    }
  }
  return { width: size, height: size, data };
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

const HEIGHT_STOPS = [0, 12, 35, 90];
function byHeight(colors, offset = 0) {
  const e = ['interpolate', ['linear'], ['+', ['to-number', ['coalesce', ['get', 'h'], 0]], offset]];
  HEIGHT_STOPS.forEach((h, i) => e.push(h, colors[i]));
  return e;
}

const TRIGGERED = ['==', ['get', 'state'], 'triggered'];

/**
 * Paint properties of every layer kind for a theme. `index.js` applies them with setPaintProperty on a theme
 * change, so a restyle never reloads data.
 */
export function paintFor(kind, theme) {
  const t = normaliseTheme(theme);
  const p = mapPalette(theme);
  switch (kind) {
    case 'background':
      return { 'background-color': p.ground };
    case 'green':
      return { 'fill-color': p.park, 'fill-outline-color': p.parkEdge };
    case 'water':
      return { 'fill-color': p.water, 'fill-outline-color': p.waterEdge };
    case 'water-line':
      return { 'line-color': p.waterEdge, 'line-width': widthByZoom([12, 1, 18, 6]) };
    case 'road-major':
      return { 'line-color': p.roadMajor, 'line-width': widthByZoom(ROAD_WIDTH.major) };
    case 'road-minor':
      return { 'line-color': p.roadMinor, 'line-width': widthByZoom(ROAD_WIDTH.minor) };
    case 'road-path':
      return { 'line-color': p.path, 'line-width': widthByZoom(ROAD_WIDTH.path), 'line-dasharray': [2, 2] };
    case 'road-rail':
      return { 'line-color': p.rail, 'line-width': widthByZoom(ROAD_WIDTH.rail), 'line-dasharray': [3, 2] };
    case 'building-outline':
      // A soft contact shadow round each footprint (cheap ambient occlusion).
      return { 'line-color': p.ao, 'line-width': widthByZoom([13, 0.8, 16, 3, 19, 8]), 'line-blur': widthByZoom([13, 0.6, 16, 2.5, 19, 7]), 'line-opacity': p.aoOpacity };
    case 'building':
      return {
        'fill-extrusion-color': byHeight(p.buildings),
        'fill-extrusion-height': ['get', 'h'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-opacity': 0.96,
        // Walls darken toward the ground: depth at a glance.
        'fill-extrusion-vertical-gradient': true,
      };
    case 'building-roof':
      return {
        'fill-extrusion-color': byHeight(p.roofs),
        'fill-extrusion-height': ['+', ['get', 'h'], 0.35],
        'fill-extrusion-base': ['get', 'h'],
        'fill-extrusion-opacity': 0.96,
        'fill-extrusion-vertical-gradient': false,
      };
    case 'building-selected':
      return { 'line-color': p.accent, 'line-width': 3, 'line-blur': 0.5 };
    case 'context-fill':
      return { 'fill-color': toneExpression(t), 'fill-opacity': ['case', TRIGGERED, p.contextFill * 0.6, p.contextFill] };
    case 'context-hatch':
      // Fades as you zoom in, so a close view is not all stripes.
      return { 'fill-pattern': 'tw-hatch', 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, p.dark ? 0.42 : 0.52, 18, p.dark ? 0.16 : 0.2] };
    case 'context-prism':
      return {
        'fill-extrusion-color': toneExpression(t),
        'fill-extrusion-height': ['get', 'top'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-opacity': p.contextFill + 0.02,
        'fill-extrusion-vertical-gradient': false,
      };
    case 'context-glow':
      return { 'line-color': p.bad, 'line-width': 8, 'line-blur': 6, 'line-opacity': Math.round(p.glow * 0.6 * 100) / 100 };
    case 'context-line':
      return {
        'line-color': ['case', TRIGGERED, p.bad, toneExpression(t)],
        'line-width': ['case', TRIGGERED, 2.5, 1.5],
      };
    case 'context-selected-glow':
      return { 'line-color': p.accent, 'line-width': 9, 'line-blur': 7, 'line-opacity': Math.round(p.glow * 0.55 * 100) / 100 };
    case 'context-selected':
      return { 'line-color': p.accent, 'line-width': 2.5 };
    case 'device-dot': {
      // Devices drawn by the GPU when there are many (the city demo): state colours, or the heat colour of the
      // selected metric when the heat layer is on (`heat` 0..1; -1 = no value).
      const muted = mix(p.ground, t.foreground, 0.42);
      return {
        'circle-color': ['case', TRIGGERED, p.bad,
          ['>=', ['to-number', ['get', 'heat'], -1], 0], heatRamp(t, ['get', 'heat']),
          ['in', ['get', 'status'], ['literal', ['offline', 'never_seen']]], muted,
          p.accent],
        'circle-radius': ['interpolate', ['linear'], ['zoom'],
          9, ['case', TRIGGERED, 4.5, ['>=', ['to-number', ['get', 'heat'], -1], 0], 5, 3],
          13, ['case', TRIGGERED, 7, ['>=', ['to-number', ['get', 'heat'], -1], 0], 7.5, 5],
          17, ['case', TRIGGERED, 9, ['>=', ['to-number', ['get', 'heat'], -1], 0], 10, 7]],
        'circle-stroke-color': p.ground,
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 9, 1, 15, 2],
        'circle-opacity': 0.95,
      };
    }
    case 'device-heat':
      // A density-style heat field of the selected metric (weights 0..1 from the studio's chosen domain).
      return {
        'heatmap-weight': ['max', 0, ['to-number', ['get', 'heat'], 0]],
        'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 9, 1.6, 13, 2.4, 16, 3.2],
        'heatmap-radius': ['interpolate', ['exponential', 1.5], ['zoom'], 9, 34, 13, 80, 16, 170],
        'heatmap-color': ['interpolate', ['linear'], ['heatmap-density'],
          0, 'rgba(0,0,0,0)', 0.06, withAlpha(heatStops(t)[0], 0.3), 0.3, withAlpha(heatStops(t)[1], 0.55), 0.65, withAlpha(heatStops(t)[2], 0.72), 1, withAlpha(heatStops(t)[2], 0.85)],
        'heatmap-opacity': p.dark ? 0.85 : 0.75,
      };
    case 'draft-fill':
      return { 'fill-color': p.accent, 'fill-opacity': p.dark ? 0.12 : 0.16 };
    case 'draft-line':
      return { 'line-color': p.accent, 'line-width': 2, 'line-dasharray': [2, 1] };
    case 'draft-point':
      return {
        'circle-color': ['case', ['get', 'first'], p.ground, p.accent],
        'circle-radius': ['case', ['get', 'first'], 7, 5],
        'circle-stroke-color': ['case', ['get', 'first'], p.accent, p.ground],
        'circle-stroke-width': ['case', ['get', 'first'], 3, 2],
      };
    default:
      throw new Error(`unknown layer kind ${kind}`);
  }
}

/** Low, middle and high colours of the heat layer: the theme's own ok, warn and bad colours. */
export function heatStops(theme) {
  const t = normaliseTheme(theme);
  return [t.ok || '#3fb950', t.warn || '#d29922', t.bad || '#f85149'];
}

function heatRamp(theme, input) {
  const [lo, mid, hi] = heatStops(theme);
  return ['interpolate', ['linear'], input, 0, lo, 0.5, mid, 1, hi];
}

function withAlpha(hex, a) {
  const [r, g, b] = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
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
    L('contexts:hatch', 'context-hatch', 'fill', 'contexts', { filter: TRIGGERED }),
    L('contexts:prism', 'context-prism', 'fill-extrusion', 'contexts', { filter: ['get', 'prism'] }),
    L('contexts:glow', 'context-glow', 'line', 'contexts', { filter: TRIGGERED, layout: { 'line-join': 'round' } }),
    L('contexts:selected-glow', 'context-selected-glow', 'line', 'contexts', { filter: ['==', ['get', 'id'], ''], layout: { 'line-join': 'round' } }),
    L('contexts:line', 'context-line', 'line', 'contexts', { layout: { 'line-join': 'round' } }),
    L('contexts:selected', 'context-selected', 'line', 'contexts', { filter: ['==', ['get', 'id'], ''], layout: { 'line-join': 'round' } }),
    // Many devices: a heat field (off until the studio turns it on) and GPU dots for devices without a DOM marker.
    L('devices:heat', 'device-heat', 'heatmap', 'devices', { layout: { visibility: 'none' } }),
    L('devices:dots', 'device-dot', 'circle', 'devices', { filter: ['==', ['get', 'dot'], true] }),
    L('draft:fill', 'draft-fill', 'fill', 'draft', { filter: ['==', ['geometry-type'], 'Polygon'] }),
    L('draft:line', 'draft-line', 'line', 'draft', { filter: ['==', ['geometry-type'], 'LineString'] }),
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
      devices: { type: 'geojson', data: EMPTY },
      draft: { type: 'geojson', data: EMPTY },
    },
    sky: skyFor(theme),
    light: lightFor(theme),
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
