// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Applies the `Theme` the daemon derives from the Omarchy theme (contracts $defs/Theme, docs/design/05-ux.md).
// The daemon does the derivation; the studio still checks every value, because a theme file is user content:
// a token that is not #rrggbb is replaced by the documented fallback, and text tokens are nudged until they read
// against the background (4.5:1 for text, 3:1 for accents, outlines and the "bad" colour). The optional `language`
// (Omarchy's display language) rides along in the same object; the page picks its catalogue from it.

import { isLanguage } from './i18n.js';

export const FALLBACK = Object.freeze({ background: '#121212', foreground: '#dddddd', accent: '#ffd60a', bad: '#e5484d' });

const HEX = /^#[0-9a-fA-F]{6}$/;

export function isHex(value) {
  return typeof value === 'string' && HEX.test(value);
}

export function parseHex(hex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

export function toHex(rgb) {
  return '#' + rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('');
}

/** mix(a, b, t): t = 0 gives a, t = 1 gives b. */
export function mix(a, b, t) {
  const x = parseHex(a);
  const y = parseHex(b);
  return toHex(x.map((c, i) => c + (y[i] - c) * t));
}

export function luminance(hex) {
  const lin = parseHex(hex).map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

/** Moves `color` toward `toward` in small steps until it reaches `min` contrast on `bg` (or arrives at `toward`). */
export function nudge(color, bg, min, toward) {
  if (contrast(color, bg) >= min) return color;
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const c = mix(color, toward, t);
    if (contrast(c, bg) >= min) return c;
  }
  return toward;
}

function hue(hex) {
  const [r, g, b] = parseHex(hex).map((c) => c / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return null;
  const d = max - min;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function hsl(hex) {
  const [r, g, b] = parseHex(hex).map((c) => c / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const s = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
  return { h: hue(hex), s, l };
}

function fromHsl(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return toHex([r, g, b].map((v) => (v + m) * 255));
}

/**
 * The connection states' colours (studio/lib/connection.js tones), taken from the theme's own colours: for each
 * family the theme colour whose hue is nearest (green for online, amber for waiting, orange for silent; red is the
 * theme's `bad`, grey its `muted`), else one made at that hue with the lightness of `bad`, so it sits with the
 * theme. Each reaches 3:1 on the surface (marks; the words beside them stay in the text colour).
 */
export function stateColours(theme) {
  const cands = [theme.ok, theme.warn, theme.accent, ...(theme.series || [])].filter(isHex);
  const ref = hsl(theme.bad);
  const toward = theme.mode === 'light' ? '#000000' : '#ffffff';
  const near = (target, tol, not) => {
    let best = null;
    for (const c of cands) {
      if (c === not) continue;
      const v = hsl(c);
      if (v.h === null || v.s < 0.3) continue;
      const d = Math.min(Math.abs(v.h - target), 360 - Math.abs(v.h - target));
      if (d <= tol && (!best || d < best.d)) best = { c, d };
    }
    return best ? best.c : fromHsl(target, Math.max(0.6, ref.s), Math.min(0.62, Math.max(0.42, ref.l)));
  };
  const on = (c) => nudge(c, theme.surface || theme.background, 3, toward);
  const alert = near(24, 10);
  return { idle: theme.muted, wait: on(near(44, 12, alert)), ok: on(near(125, 40)), alert: on(alert), bad: on(theme.bad) };
}

function distance(a, b) {
  const x = parseHex(a);
  const y = parseHex(b);
  return Math.sqrt(x.reduce((sum, c, i) => sum + (c - y[i]) ** 2, 0));
}

/**
 * Turns whatever the daemon sent (possibly incomplete or malformed) into a complete, readable token set.
 * Pure: used by the page and by the unit tests.
 */
export function normalizeTheme(input) {
  const t = input && typeof input === 'object' ? input : {};
  const pick = (key, fallback) => (isHex(t[key]) ? t[key].toLowerCase() : fallback);

  const background = pick('background', FALLBACK.background);
  const mode = t.mode === 'light' || t.mode === 'dark' ? t.mode : luminance(background) > 0.4 ? 'light' : 'dark';
  const extreme = mode === 'light' ? '#000000' : '#ffffff';
  let foreground = pick('foreground', mode === 'light' ? '#222222' : FALLBACK.foreground);
  foreground = nudge(foreground, background, 4.5, extreme);

  const surface = pick('surface', mix(background, foreground, 0.06));
  const raised = pick('raised', mix(surface, foreground, 0.06));
  const line = pick('line', mix(background, foreground, 0.18));
  const muted = nudge(pick('muted', mix(foreground, background, 0.4)), background, 4.5, foreground);
  const accent = nudge(pick('accent', FALLBACK.accent), background, 3, extreme);
  const onAccent = contrast('#000000', accent) >= contrast('#ffffff', accent) ? '#000000' : '#ffffff';

  let bad = pick('bad', FALLBACK.bad);
  const h = hue(bad);
  const reddish = h !== null && (h >= 330 || h <= 30);
  if (!reddish || contrast(bad, background) < 3) bad = FALLBACK.bad;
  bad = nudge(bad, background, 3, extreme);

  const ok = nudge(pick('ok', foreground), background, 4.5, extreme);
  const warn = nudge(pick('warn', accent), background, 3, extreme);

  // Six distinct series colours: keep the valid ones that are not near-duplicates, refill with accent/foreground mixes.
  const series = [];
  const given = Array.isArray(t.series) ? t.series.filter(isHex).map((c) => c.toLowerCase()) : [];
  for (const c of given) {
    if (series.length === 6) break;
    if (distance(c, background) < 40 || series.some((x) => distance(x, c) < 30)) continue;
    series.push(nudge(c, background, 3, extreme));
  }
  for (let i = 0; series.length < 6 && i < 12; i++) {
    const c = nudge(mix(accent, foreground, (i + 1) / 7), background, 3, extreme);
    if (!series.some((x) => distance(x, c) < 12)) series.push(c);
  }
  while (series.length < 6) series.push(accent);

  const radius = Number.isFinite(t.radius) && t.radius >= 0 && t.radius <= 32 ? t.radius : 0;
  const cleanFont = (f) => (typeof f === 'string' ? f.replace(/["';{}<>\\]/g, '').slice(0, 64).trim() : '');
  // `language` is kept only when it has the contract's shape; without it the page falls back to the browser's.
  const language = isLanguage(t.language) ? t.language : null;
  return {
    mode, background, surface, raised, line, foreground, muted, accent, on_accent: onAccent, ok, warn, bad, series,
    radius, font: cleanFont(t.font), mono: cleanFont(t.mono), ...(language ? { language } : {}),
  };
}

/** The CSS custom properties for a normalized theme. */
export function themeVars(theme) {
  const vars = {
    '--bg': theme.background, '--surface': theme.surface, '--raised': theme.raised, '--line': theme.line,
    '--fg': theme.foreground, '--muted': theme.muted, '--accent': theme.accent, '--on-accent': theme.on_accent,
    '--ok': theme.ok, '--warn': theme.warn, '--bad': theme.bad, '--radius': `${theme.radius}px`,
    // `bad` is checked at 3:1 (marks, outlines); words written in it need 4.5:1.
    '--bad-text': nudge(theme.bad, theme.background, 4.5, theme.mode === 'light' ? '#000000' : '#ffffff'),
    '--warn-text': nudge(theme.warn, theme.background, 4.5, theme.mode === 'light' ? '#000000' : '#ffffff'),
    '--font': theme.font ? `"${theme.font}", system-ui, sans-serif` : 'system-ui, sans-serif',
    '--mono': theme.mono ? `"${theme.mono}", ui-monospace, monospace` : 'ui-monospace, monospace',
  };
  theme.series.forEach((c, i) => { vars[`--s${i + 1}`] = c; });
  for (const [k, v] of Object.entries(stateColours(theme))) vars[`--st-${k}`] = v;
  return vars;
}

/** Sets the variables on the root element (CSSOM, which the page's content policy allows). */
export function applyTheme(root, input) {
  const theme = normalizeTheme(input);
  for (const [k, v] of Object.entries(themeVars(theme))) root.style.setProperty(k, v);
  root.style.colorScheme = theme.mode;
  root.dataset.mode = theme.mode;
  return theme;
}
