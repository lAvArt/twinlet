// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Label placement for the map (pure: no DOM, no MapLibre, runs under `node --test`). Every device and context label
// is offered at its screen anchor in two sizes, full ("Bigg Market air monitor 15.7 C") and short (the value chip
// "15.7 C", or the name cut short). Labels are placed greedily in priority order, alert > selected > hovered >
// the rest, so the ones that matter always win; a label that would cover one already placed, an obstacle (the
// attribution, the toolbar) or the edge falls back to its short form, then to none (the marker stays and keeps its
// tooltip). Below `fullZoom` the ordinary labels start short: zooming in discloses more.

export const PRIORITY = Object.freeze({ alert: 4, selected: 3, hovered: 2, device: 1, context: 0.9 });

/** Priority of one label from its flags. */
export function labelPriority({ kind = 'device', alert = false, selected = false, hovered = false } = {}) {
  if (alert) return PRIORITY.alert + (selected ? 0.5 : 0);
  if (selected) return PRIORITY.selected;
  if (hovered) return PRIORITY.hovered;
  return kind === 'context' ? PRIORITY.context : PRIORITY.device;
}

/**
 * The label's rectangle for an anchor. `place: 'above'` centres the box above the anchor (device labels sit on
 * their marker); `place: 'right'` puts the box's bottom-left corner on the anchor (context labels).
 */
export function boxAt(x, y, [w, h], place = 'above') {
  return place === 'right' ? { x, y: y - h, w, h } : { x: x - w / 2, y: y - h, w, h };
}

function overlaps(a, b, m) {
  return a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;
}

function inside(b, width, height) {
  return b.x >= 0 && b.y >= 0 && b.x + b.w <= width && b.y + b.h <= height;
}

/**
 * Decide how each label is shown.
 * @param {Array<{id: string, x: number, y: number, full: [number, number], short?: [number, number]|null,
 *   priority: number, place?: 'above'|'right'}>} items anchors in CSS pixels of the map's box
 * @param {{width: number, height: number, zoom?: number, fullZoom?: number, margin?: number,
 *   obstacles?: Array<{x: number, y: number, w: number, h: number}>}} opts
 * @returns {Map<string, 'full'|'short'|'none'>}
 */
export function declutter(items, opts) {
  const { width, height, zoom = 20, fullZoom = 15, margin = 3, obstacles = [] } = opts;
  const placed = obstacles.map((o) => ({ ...o }));
  const result = new Map();
  const order = [...items].sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const it of order) {
    const place = it.place || 'above';
    // An anchor outside the view has nothing to label.
    if (!(it.x >= 0 && it.x <= width && it.y >= 0 && it.y <= height + it.full[1])) {
      result.set(it.id, 'none');
      continue;
    }
    // Alerts, the selection and the label under the pointer are always shown in full.
    const important = it.priority >= PRIORITY.hovered;
    const tries = [];
    if (important || zoom >= fullZoom || !it.short) tries.push('full');
    if (it.short) tries.push('short');
    let chosen = 'none';
    for (const size of tries) {
      const b = boxAt(it.x, it.y, size === 'full' ? it.full : it.short, place);
      if (!inside(b, width, height) && !important) continue;
      if (placed.some((p) => overlaps(b, p, margin)) && !important) continue;
      chosen = size;
      placed.push(b);
      break;
    }
    // Important labels are shown in full even over something else.
    if (chosen === 'none' && important) {
      chosen = 'full';
      placed.push(boxAt(it.x, it.y, it.full, place));
    }
    result.set(it.id, chosen);
  }
  return result;
}

/** Counts per outcome, for the debug stats. */
export function tally(result) {
  const t = { full: 0, short: 0, none: 0 };
  for (const v of result.values()) t[v]++;
  return t;
}
