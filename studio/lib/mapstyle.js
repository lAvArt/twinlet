// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Map style presets and the map chrome's arithmetic (pure: no DOM, runs under `node --test`).
//
// A preset is a function Theme -> Theme: the studio hands the map a transformed Theme through the bridge's own
// `setTheme`, and the map derives its whole palette (ground, parks, water, roads, building height gradient, sky,
// fog, glow) from whatever Theme it receives. Every preset is computed from the live Omarchy tokens, so any theme,
// and every live theme change, restyles the map; nothing here is a fixed palette (mixing toward pure black or
// white only darkens or lightens). The result always goes through normalizeTheme, so text stays at 4.5:1 and
// accents at 3:1 whatever the source theme was.

import { contrast, luminance, mix, normalizeTheme, parseHex, toHex } from './theme.js';

export const PRESETS = Object.freeze(['theme', 'tonal', 'neon', 'blueprint', 'paper']);
export const DEFAULT_PREFS = Object.freeze({ style: 'theme', layers: Object.freeze({ buildings: true, contexts: true, labels: true }), legend: false, hintSeen: false });

const BLACK = '#000000';
const WHITE = '#ffffff';

function hsl(hex) {
  const [r, g, b] = parseHex(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function fromHsl(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return toHex([(r + m) * 255, (g + m) * 255, (b + m) * 255]);
}

/** Pushes a colour's saturation toward `s` and its lightness toward `l` (each only if given). */
export function vivid(hex, s = null, l = null) {
  const [h, s0, l0] = hsl(hex);
  return fromHsl(h, s === null ? s0 : Math.max(s0, s), l === null ? l0 : l);
}

/** The colour among `list` with the most saturation (ties: the first). */
function mostVivid(list) {
  return list.reduce((best, c) => (hsl(c)[1] > hsl(best)[1] + 0.02 ? c : best), list[0]);
}

/** The colour among `list` whose hue is nearest `target`, among the saturated ones; `fallback` otherwise. */
function nearestHue(list, target, fallback) {
  let best = null;
  for (const c of list) {
    const [h, s] = hsl(c);
    if (s < 0.2) continue;
    const d = Math.min(Math.abs(h - target), 360 - Math.abs(h - target));
    if (!best || d < best.d) best = { c, d };
  }
  return best && best.d <= 60 ? best.c : fallback;
}

const darker = (a, b) => (luminance(a) <= luminance(b) ? a : b);
const lighter = (a, b) => (luminance(a) > luminance(b) ? a : b);

/**
 * The Theme the map receives for a preset. `theme` is the studio's (already normalised) Theme.
 * - theme: the Omarchy theme as it is.
 * - tonal: one hue: ground, buildings and lines tinted by the accent; context tones drift toward it.
 * - neon: a deep ground and luminous lines, accent and tones at full saturation (glows in the map).
 * - blueprint: a deep blue ground from the theme's own blue, pale ink lines.
 * - paper: a light, warm ground from the theme's lightest token and its darkest one as ink.
 */
export function presetTheme(theme, preset = 'theme') {
  const t = normalizeTheme(theme);
  const ac = t.accent;
  const series = t.series;
  let out;
  switch (preset) {
    case 'tonal': {
      const bg = mix(t.background, ac, t.mode === 'dark' ? 0.14 : 0.1);
      const fg = mix(t.foreground, ac, 0.15);
      out = { ...t, background: bg, surface: mix(bg, ac, 0.12), raised: mix(bg, ac, 0.3), line: mix(bg, ac, 0.5), foreground: fg,
        muted: mix(t.muted, ac, 0.25), series: series.map((c) => mix(c, ac, 0.6)) };
      break;
    }
    case 'neon': {
      const ink = lighter(t.background, t.foreground);
      const glow = vivid(mostVivid([ac, ...series]), 0.9, 0.6);
      const base = mix(mix(darker(t.background, t.foreground), BLACK, 0.7), glow, 0.06);
      const fg = mix(ink, WHITE, 0.2);
      out = { ...t, mode: 'dark', background: base, surface: mix(base, glow, 0.1), raised: mix(base, glow, 0.12), line: mix(base, glow, 0.75),
        foreground: fg, muted: mix(fg, base, 0.3), accent: glow, ok: fg, warn: glow, bad: vivid(t.bad, 0.85, 0.6), series: series.map((c) => vivid(c, 0.85, 0.6)) };
      break;
    }
    case 'blueprint': {
      const blue = nearestHue([...series, ac], 215, ac);
      const bg = vivid(blue, 0.6, 0.27);
      const fg = mix(WHITE, blue, 0.08);
      out = { ...t, mode: 'dark', background: bg, surface: mix(bg, BLACK, 0.25), raised: mix(bg, fg, 0.1), line: mix(bg, fg, 0.5), foreground: fg,
        muted: mix(fg, bg, 0.3), accent: mix(ac, WHITE, 0.15), ok: fg, warn: mix(t.warn, WHITE, 0.15), series: series.map((c) => mix(c, WHITE, 0.3)) };
      break;
    }
    case 'paper': {
      const ink = mix(darker(t.background, t.foreground), BLACK, 0.3);
      const bg = mix(mix(lighter(t.background, t.foreground), WHITE, 0.6), ac, 0.03);
      out = { ...t, mode: 'light', background: bg, surface: mix(bg, ink, 0.05), raised: mix(bg, ink, 0.09), line: mix(bg, ink, 0.3), foreground: ink,
        muted: mix(ink, bg, 0.35), ok: ink, series: series.map((c) => (contrast(c, bg) < 3 ? mix(c, BLACK, 0.3) : c)) };
      break;
    }
    default:
      out = t;
  }
  const n = normalizeTheme(out);
  // normalizeTheme drops `language`; the map does not need it.
  return n;
}

/** The next preset in the cycle (toolbar key S). */
export function nextPreset(current) {
  const i = PRESETS.indexOf(current);
  return PRESETS[(i + 1) % PRESETS.length];
}

/** Map preferences from localStorage text, with defaults for anything missing or malformed. */
export function readPrefs(text) {
  let raw = {};
  try { raw = JSON.parse(text || '{}') || {}; } catch { raw = {}; }
  const layers = { ...DEFAULT_PREFS.layers };
  for (const k of Object.keys(layers)) if (typeof raw.layers?.[k] === 'boolean') layers[k] = raw.layers[k];
  return {
    style: PRESETS.includes(raw.style) ? raw.style : DEFAULT_PREFS.style,
    layers,
    legend: raw.legend === true,
    hintSeen: raw.hintSeen === true,
  };
}

/** Map navigation (studio/map/nav.js): the Pan / Orbit mode, what a touchpad's two-finger scroll does, the hint. */
export const NAV_PREFS_KEY = 'twinlet.nav';
export const DEFAULT_NAV_PREFS = Object.freeze({ mode: 'pan', touchpad: 'pan', hintSeen: false });

/** Navigation preferences from localStorage text (anything unknown falls back to the defaults). */
export function readNavPrefs(text) {
  let raw = {};
  try { raw = JSON.parse(text || '{}') || {}; } catch { raw = {}; }
  return {
    mode: raw.mode === 'orbit' ? 'orbit' : 'pan',
    touchpad: raw.touchpad === 'zoom' ? 'zoom' : 'pan',
    hintSeen: raw.hintSeen === true,
  };
}

/** The words a gesture's facts (studio/map/nav.js gestureFacts) can carry: each has an `nav.dev_`/`act_`/`why_` key. */
export const GESTURE_WORDS = Object.freeze({
  device: ['mouse', 'touchpad', 'touch', 'pen', 'keyboard'],
  action: ['pan', 'orbit', 'zoom', 'pinch', 'tilt', 'zoomrotate', 'none'],
  reason: ['lines', 'pinch', 'ctrl_notch', 'sideways', 'notch', 'fraction', 'small', 'as_before', 'size', 'right_button', 'middle_button', 'ctrl', 'shift', 'mode', 'no_orbit', 'two_fingers'],
});

/**
 * One line for Settings > Navigation: what the browser reported (event field names as they are, so a person can
 * compare with another machine) and what Twinlet took it for, e.g. "wheel pixel deltaY=3.2 ctrl=false -> treated
 * as touchpad pan (fractional pixels)".
 */
export function describeGesture(t, g) {
  if (!g) return t('nav.diag_none');
  const n = (v) => (Number.isInteger(v) ? String(v) : Number(v).toFixed(1));
  const mods = `${g.shift ? ' shift=true' : ''}${g.alt ? ' alt=true' : ''}`;
  let seen;
  if (g.source === 'wheel') seen = `wheel ${g.unit} deltaY=${n(g.dy)}${g.dx ? ` deltaX=${n(g.dx)}` : ''} ctrl=${g.ctrl}${mods}`;
  else if (g.source === 'key') seen = `key${mods}`;
  else if (g.source === 'touch') seen = `touch${g.action === 'tilt' || g.action === 'zoomrotate' ? ' ×2' : ''}`;
  else seen = `pointer ${g.pointer || 'mouse'} button=${g.button ?? 0}${g.ctrl ? ' ctrl=true' : ''}${mods}`;
  const word = (kind, v) => (GESTURE_WORDS[kind].includes(v) ? t(`nav.${kind === 'device' ? 'dev' : kind === 'action' ? 'act' : 'why'}_${v}`) : String(v ?? ''));
  return t('nav.diag', seen, word('device', g.device), word('action', g.action), word('reason', g.reason || 'mode'));
}

/** Metres per CSS pixel at the centre of a Web Mercator view (512-px tiles, MapLibre's convention). */
export function metresPerPixel(lat, zoom) {
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
}

/**
 * A scale bar no longer than `maxPx`: a round length (1, 2 or 5 × 10^n m) and its width in pixels.
 * @returns {{px: number, metres: number, label: string}}
 */
export function scaleBar(lat, zoom, maxPx = 100) {
  const mpp = metresPerPixel(lat, zoom);
  const maxM = mpp * maxPx;
  const pow = 10 ** Math.floor(Math.log10(maxM));
  const metres = [5, 2, 1].map((k) => k * pow).find((m) => m <= maxM) ?? pow;
  const px = Math.round(metres / mpp);
  const label = metres >= 1000 ? `${metres / 1000} km` : metres >= 1 ? `${metres} m` : `${Math.round(metres * 100)} cm`;
  return { px, metres, label };
}

/** The compass needle's rotation for a map bearing (the needle points north, so it turns the other way). */
export function needleRotation(bearing = 0) {
  const r = -Number(bearing || 0) % 360;
  return Object.is(r, -0) ? 0 : r;
}

/** The camera for "tilt": 3D (pitch 55) from a flat view, flat from a tilted one; centre and zoom kept. */
export function tiltCamera(cam) {
  const pitch = (cam.pitch ?? 0) > 5 ? 0 : 55;
  return { ...cam, pitch };
}
