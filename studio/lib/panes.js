// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Panel sizes (docs/design/11-studio-ia.md § 10): the left rail, the inspector, the drawer and the drawer's own
// columns (serial ports | monitor, log | live values). Pure: a viewport and the sizes a person chose in, clamped sizes
// out. All sizes are CSS pixels, so they follow the browser zoom and the system scale (at 200 % the window simply
// has half as many CSS pixels and the same rules apply).
//
// Rules: the map keeps at least MAP_MIN of the window's width and height whatever is dragged; a panel dragged below
// its snap threshold collapses (the rail to its icon strip, the inspector hides, the drawer closes to its strip, a
// drawer column hides); double-click (or Home on the handle) returns to the default. Sizes are remembered per layout
// mode: "docked" (the inspector takes a column) and "floating" (under 1100 px it floats over the map).

export const MAP_MIN = 0.4;
export const FLOAT_BELOW = 1100;
export const TOP_H = 40;
export const STRIP_H = 32;
export const RAIL_MINI = 48;
export const STORE_KEY = 'twinlet.panes';

// min / max / snap (collapse below) per pane; defaults depend on the viewport (as the CSS clamp() did).
export const PANE_LIMITS = {
  rail: { min: 192, max: 480, snap: 136, axis: 'x' },
  insp: { min: 272, max: 640, snap: 200, axis: 'x' },
  drawer: { min: 120, max: 2000, snap: 72, axis: 'y' },
  ports: { min: 180, max: 520, snap: 120, axis: 'x' },
  live: { min: 140, max: 420, snap: 96, axis: 'x' },
  // the device manager's detail pane (11-studio-ia.md § 12.6): the table keeps 40 % of the width
  detail: { min: 320, max: 760, snap: 240, axis: 'x' },
};

const clampN = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** "docked" or "floating" (the inspector floats over the map in narrow windows). */
export function layoutMode(width) {
  return width < FLOAT_BELOW ? 'floating' : 'docked';
}

/** Default sizes for a viewport: the rail clamp(16rem, 18vw, 18rem), the inspector clamp(19rem, 22vw, 23rem), 46vh. */
export function defaults(vw, vh) {
  return {
    rail: Math.round(clampN(vw * 0.18, 256, 288)),
    insp: Math.round(clampN(vw * 0.22, 304, 368)),
    drawer: Math.round(Math.min(vh * 0.46, vh * (1 - MAP_MIN) - TOP_H - STRIP_H)),
    ports: 280,
    live: 190,
  };
}

/** The manager's detail pane by default: clamp(26rem, 32vw, 45rem) (its six tabs fit in one line from 26rem). */
export function detailDefault(vw) {
  return Math.round(clampN(vw * 0.32, 416, 720));
}

/**
 * Limits of each pane for this viewport, after the map's share: the rail and a docked (or floating) inspector
 * together leave the map MAP_MIN of the width; the drawer leaves it MAP_MIN of the height.
 * `other` is the width the other side panel takes now (so dragging one never squeezes the map below its share).
 */
export function limitsFor(pane, vw, vh, other = 0) {
  const L = PANE_LIMITS[pane];
  if (!L) return { min: 0, max: 0, snap: 0 };
  let max = L.max;
  if (pane === 'rail' || pane === 'insp') max = Math.min(max, Math.floor(vw * (1 - MAP_MIN) - other));
  if (pane === 'drawer') max = Math.min(max, Math.floor(vh * (1 - MAP_MIN) - TOP_H - STRIP_H));
  if (pane === 'ports') max = Math.min(max, Math.floor(vw * 0.5));
  if (pane === 'live') max = Math.min(max, Math.floor(vw * 0.35));
  if (pane === 'detail') max = Math.min(max, Math.floor(vw * (1 - MAP_MIN)));
  const min = Math.min(L.min, Math.max(0, max));
  return { min, max: Math.max(min, max), snap: L.snap };
}

/**
 * Where a drag of `pane` to `want` px ends: `{size, collapsed}`. Below the snap threshold the pane collapses
 * (its size is kept for when it opens again); otherwise the size is clamped to the limits.
 */
export function dragTo(pane, want, vw, vh, other = 0) {
  const lim = limitsFor(pane, vw, vh, other);
  if (!Number.isFinite(want)) return { size: lim.min, collapsed: false };
  if (want < lim.snap) return { size: null, collapsed: true };
  return { size: Math.round(clampN(want, lim.min, lim.max)), collapsed: false };
}

/** Keyboard steps on a handle: arrows 16 px (64 with Shift), Page keys 64, Home = min, End = max. */
export function keyStep(key, cur, lim, shift = false, rtl = false) {
  const step = shift ? 64 : 16;
  const k = rtl && (key === 'ArrowLeft' || key === 'ArrowRight') ? (key === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft') : key;
  switch (k) {
    case 'ArrowRight': case 'ArrowUp': return cur + step;
    case 'ArrowLeft': case 'ArrowDown': return cur - step;
    case 'PageUp': return cur + 64;
    case 'PageDown': return cur - 64;
    case 'Home': return lim.min;
    case 'End': return lim.max;
    default: return null;
  }
}

/** Reads the remembered sizes (a damaged or foreign value gives an empty record). */
export function readSizes(raw) {
  let v = null;
  try { v = JSON.parse(raw || 'null'); } catch { v = null; }
  const out = { docked: {}, floating: {}, cols: {} };
  if (!v || typeof v !== 'object') return out;
  for (const mode of ['docked', 'floating']) {
    for (const k of ['rail', 'insp', 'drawer']) {
      const n = v[mode]?.[k];
      if (Number.isFinite(n) && n > 0 && n < 10000) out[mode][k] = Math.round(n);
    }
  }
  for (const k of ['ports', 'live', 'detail']) {
    const n = v.cols?.[k];
    if (Number.isFinite(n) && n > 0 && n < 10000) out.cols[k] = Math.round(n);
  }
  for (const k of ['ports', 'live']) if (v.cols?.[`${k}Hidden`] === true) out.cols[`${k}Hidden`] = true;
  return out;
}

/**
 * The sizes to draw now: what was chosen for this layout mode (or the defaults), each clamped to today's limits.
 * The rail goes first and leaves room for the smallest inspector when one is docked beside the map; the inspector
 * then takes at most what keeps the map at MAP_MIN of the width. A floating inspector (narrow windows) covers the
 * map instead of narrowing it, but is held to the same width so the map stays usable beside it.
 */
export function resolve(saved, vw, vh, opts = {}) {
  const mode = layoutMode(vw);
  const def = defaults(vw, vh);
  const mine = (saved && saved[mode]) || {};
  const cols = (saved && saved.cols) || {};
  const docked = mode === 'docked' && !!opts.inspOpen;
  const railLim = limitsFor('rail', vw, vh, docked ? PANE_LIMITS.insp.min : 0);
  const rail = opts.railMini ? RAIL_MINI : Math.round(clampN(mine.rail ?? def.rail, railLim.min, railLim.max));
  const inspLim = limitsFor('insp', vw, vh, rail);
  const insp = Math.round(clampN(mine.insp ?? def.insp, inspLim.min, inspLim.max));
  const drawerLim = limitsFor('drawer', vw, vh);
  const drawer = Math.round(clampN(mine.drawer ?? def.drawer, drawerLim.min, drawerLim.max));
  const portsLim = limitsFor('ports', vw, vh);
  const liveLim = limitsFor('live', vw, vh);
  return {
    mode, rail, insp, drawer,
    ports: Math.round(clampN(cols.ports ?? def.ports, portsLim.min, portsLim.max)),
    live: Math.round(clampN(cols.live ?? def.live, liveLim.min, liveLim.max)),
    detail: Math.round(clampN(cols.detail ?? detailDefault(vw), limitsFor('detail', vw, vh).min, limitsFor('detail', vw, vh).max)),
    portsHidden: cols.portsHidden === true,
    liveHidden: cols.liveHidden === true,
  };
}

/** The map's share of the window once the panels take their room (for checks and tests). */
export function mapShare(vw, sizes, inspOpen, railMini) {
  const rail = railMini ? RAIL_MINI : sizes.rail;
  const insp = inspOpen ? sizes.insp : 0;
  return (vw - rail - insp) / vw;
}
