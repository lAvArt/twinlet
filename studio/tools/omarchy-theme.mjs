// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// The daemon's Theme derivation (crates/twinlet-daemon/src/theme.rs, 05-ux.md § The Omarchy look), enough for
// screenshots and tests that need a Theme made from an Omarchy colors.toml without running the daemon.

import { readFileSync } from 'node:fs';

export function parseToml(text) {
  const o = {};
  for (const m of text.matchAll(/^\s*([a-z_]+)\s*=\s*"([^"]*)"/gm)) o[m[1]] = m[2];
  return o;
}
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const hex = (c) => '#' + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => hex(rgb(a).map((v, i) => v + (rgb(b)[i] - v) * t));
const lum = (h) => { const l = rgb(h).map((c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const dist = (a, b) => Math.hypot(...rgb(a).map((v, i) => v - rgb(b)[i]));

export function deriveTheme(c) {
  const low = (v) => (typeof v === 'string' ? v.toLowerCase() : v);
  c = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, low(v)]));
  const bg = c.background || '#121212';
  const fg = c.foreground || '#dddddd';
  const surface = c.lighter_background || mix(bg, fg, 0.06);
  let muted = c.light_foreground || mix(fg, bg, 0.4);
  for (let t = 0.05; contrast(muted, bg) < 4.5 && t <= 1; t += 0.05) muted = mix(c.light_foreground || mix(fg, bg, 0.4), fg, t);
  const accent = c.accent || '#ffd60a';
  const series = [];
  for (const k of ['accent', 'cyan', 'magenta', 'green', 'orange', 'blue']) {
    const v = c[k];
    if (v && dist(v, fg) >= 40 && dist(v, bg) >= 40 && series.every((s) => dist(s, v) >= 40) && series.length < 6) series.push(v);
  }
  while (series.length < 6) series.push(mix(accent, fg, 0.17 * series.length));
  return {
    mode: c.mode === 'light' ? 'light' : 'dark', background: bg, surface, raised: mix(surface, fg, 0.06), line: c.muted || mix(bg, fg, 0.18),
    foreground: fg, muted, accent, on_accent: contrast('#000000', accent) >= contrast('#ffffff', accent) ? '#000000' : '#ffffff',
    ok: fg, warn: accent, bad: c.red && contrast(c.red, bg) >= 3 ? c.red : '#e5484d', series, radius: 0,
  };
}

/** The two fixture themes used by the screenshot tools (Tokyo Night-like dark, Flexoki-like light). */
export function fixtureThemes() {
  const dir = new URL('../../tests/fixtures/ui/', import.meta.url);
  return {
    dark: deriveTheme(parseToml(readFileSync(new URL('colors-dark.toml', dir), 'utf8'))),
    light: deriveTheme(parseToml(readFileSync(new URL('colors-light.toml', dir), 'utf8'))),
  };
}
