// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Many devices, seen from the studio: device types for the filter chips, heat colouring of one metric, grouping a
// long device list by context, and a throttle for telemetry-driven repaints. Pure functions (no DOM), tested in
// studio/test/kinds.test.js.

/** Device types for the legend and list chips, in display order. */
export const KINDS = Object.freeze(['air', 'weather', 'water', 'noise', 'bees', 'other']);

const BY_METRIC = [
  ['air', ['no2', 'no', 'pm25', 'pm10', 'pm1', 'o3', 'co', 'co2', 'voc', 'aqi']],
  ['water', ['level', 'river', 'flow', 'turbidity']],
  ['bees', ['brood', 'weight', 'hive']],
  ['weather', ['temp', 'hum', 'rain', 'wind', 'pressure', 'lux', 'solar']],
  ['noise', ['sound', 'noise', 'db']],
];

/** The type of a device: a kind tag (`air`, `weather`, ...) when present, else guessed from its metric keys. */
export function deviceKind(d) {
  const tags = Array.isArray(d?.tags) ? d.tags : [];
  for (const k of KINDS) if (k !== 'other' && tags.includes(k)) return k;
  const keys = (d?.metrics || []).map((m) => String(m.key || '').toLowerCase());
  for (const [kind, words] of BY_METRIC) if (keys.some((k) => words.some((w) => k === w || k.startsWith(`${w}_`)))) return kind;
  return 'other';
}

/** {kind: count} over the devices, only kinds that occur, in KINDS order. */
export function kindCounts(devices) {
  const n = new Map();
  for (const d of devices) n.set(deviceKind(d), (n.get(deviceKind(d)) || 0) + 1);
  return KINDS.filter((k) => n.has(k)).map((k) => ({ kind: k, count: n.get(k) }));
}

const METRIC_ORDER = ['no2', 'pm25', 'pm10', 'o3', 'temp', 'hum', 'sound', 'rain', 'wind', 'level'];

/**
 * Numeric metrics that at least `min` placed devices report now, best first (air quality first), as
 * [{key, unit, count}].
 */
export function heatMetrics(devices, latest, min = 3) {
  const seen = new Map();
  for (const d of devices) {
    if (!d.position) continue;
    const l = latest.get(d.id);
    for (const m of d.metrics || []) {
      const v = l?.get?.(m.key)?.value;
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const e = seen.get(m.key) || { key: m.key, unit: m.unit || '', count: 0 };
      e.count++;
      seen.set(m.key, e);
    }
  }
  const rank = (k) => (METRIC_ORDER.includes(k) ? METRIC_ORDER.indexOf(k) : 99);
  return [...seen.values()].filter((e) => e.count >= min).sort((a, b) => rank(a.key) - rank(b.key) || b.count - a.count || a.key.localeCompare(b.key));
}

/** Nearest-rank quantile that never reaches past the given fraction toward an outlier (rounded inwards). */
function quantile(sorted, q) {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * q;
  return sorted[q < 0.5 ? Math.ceil(i) : Math.floor(i)];
}

/**
 * Heat values of one metric: each placed device's newest value scaled to 0..1 over a robust domain (the 5th to
 * 95th percentile, so one broken sensor reading 900 does not wash the rest out). `fixed` overrides the domain.
 * @returns {{values: Object<string, number>, domain: [number, number], unit: string, count: number}}
 */
export function heatValues(devices, latest, metric, fixed = null) {
  const pts = [];
  let unit = '';
  for (const d of devices) {
    if (!d.position) continue;
    const m = (d.metrics || []).find((x) => x.key === metric);
    const v = latest.get(d.id)?.get?.(metric)?.value;
    if (!m || typeof v !== 'number' || !Number.isFinite(v)) continue;
    unit = unit || m.unit || '';
    pts.push([d.id, v]);
  }
  const sorted = pts.map((p) => p[1]).sort((a, b) => a - b);
  let lo = fixed ? fixed[0] : quantile(sorted, 0.05);
  let hi = fixed ? fixed[1] : quantile(sorted, 0.95);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
  if (hi - lo < 1e-9) { lo -= 0.5; hi += 0.5; }
  const values = {};
  for (const [id, v] of pts) values[id] = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  const r = (x) => Math.round(x * 10) / 10;
  return { values, domain: [r(lo), r(hi)], unit, count: pts.length };
}

/** Throttle: run `fn` at most every `ms` (the last call wins), for telemetry-driven repaints. */
export function throttle(fn, ms, timers = globalThis) {
  let last = 0;
  let timer = null;
  let pending = null;
  return (...args) => {
    pending = args;
    const now = Date.now();
    const wait = last + ms - now;
    if (wait <= 0 && !timer) {
      last = now;
      fn(...pending);
      pending = null;
      return;
    }
    if (timer) return;
    timer = timers.setTimeout(() => {
      timer = null;
      last = Date.now();
      if (pending) fn(...pending);
      pending = null;
    }, Math.max(0, wait));
  };
}

/** Ray casting: whether [lon, lat] lies inside a polygon ring. */
export function inRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Devices grouped by context for long lists: each device under the first context (by name) that lists it or, with
 * auto_include, contains its position; the rest under `other`. Groups keep the devices' order.
 * @returns {{id: string, name: string, devices: object[], alerts: number}[]}
 */
export function groupDevices(devices, contexts, alertIds = new Set()) {
  const sorted = [...contexts].sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
  const groups = new Map(sorted.map((c) => [c.id, { id: c.id, name: c.name || c.id, devices: [], alerts: 0 }]));
  const other = { id: '', name: '', devices: [], alerts: 0 };
  for (const d of devices) {
    const c = sorted.find((x) => (x.members || []).some((m) => (m.device_id || m) === d.id)
      || (x.auto_include !== false && d.position && x.footprint?.coordinates?.[0] && inRing([d.position.lon, d.position.lat], x.footprint.coordinates[0])));
    const g = c ? groups.get(c.id) : other;
    g.devices.push(d);
    if (alertIds.has(d.id)) g.alerts++;
  }
  const out = [...groups.values()].filter((g) => g.devices.length);
  if (other.devices.length) out.push(other);
  return out;
}
