// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The optional Newcastle city demo, seen from the studio: what it is, the building tiles fetched after the import,
// device types for the filter chips, heat colouring of one metric, the tour order and the honest coverage note.
// Pure functions (no DOM), tested in studio/test/city.test.js. The download itself is the daemon's
// (`workspace.import {"path": "demo-city"}`, crates/twinlet-daemon/src/city.rs).

/** What the city demo is; the tiles are kept equal to twinlet_geo::city::CORE_TILES by studio/test/city.test.js. */
export const CITY = Object.freeze({
  alias: 'demo-city',
  day: '2026-11-30',
  api: 'api.v2.urbanobservatory.ac.uk',
  sizeMb: 11,
  tiles: Object.freeze([
    Object.freeze({ id: 'city-core-centre', name: 'Newcastle city centre', bbox: Object.freeze([-1.6280, 54.9650, -1.6000, 54.9820]) }),
    Object.freeze({ id: 'city-core-quayside', name: 'Quayside, Ouseburn and Gateshead Quays', bbox: Object.freeze([-1.6000, 54.9600, -1.5720, 54.9760]) }),
    Object.freeze({ id: 'city-core-jesmond', name: 'Jesmond and Sandyford', bbox: Object.freeze([-1.6150, 54.9820, -1.5870, 54.9960]) }),
  ]),
});

/** Device types for the legend and list chips, in display order. */
export const KINDS = Object.freeze(['air', 'weather', 'water', 'noise', 'bees', 'other']);

const BY_METRIC = [
  ['air', ['no2', 'no', 'pm25', 'pm10', 'pm1', 'o3', 'co', 'co2', 'voc', 'aqi']],
  ['water', ['level', 'river', 'flow', 'turbidity']],
  ['bees', ['brood', 'weight', 'hive']],
  ['weather', ['temp', 'hum', 'rain', 'wind', 'pressure', 'lux', 'solar']],
  ['noise', ['sound', 'noise', 'db']],
];

/** The type of a device: a city kind tag when present, else guessed from its metric keys. */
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

/** Whether a device came from the city demo. */
export function isCityDevice(d) {
  const tags = Array.isArray(d?.tags) ? d.tags : [];
  return tags.includes('city') && tags.includes('urban-observatory');
}

const METRIC_ORDER = ['no2', 'pm25', 'pm10', 'o3', 'temp', 'hum', 'sound', 'rain', 'wind', 'level'];

/**
 * Numeric metrics that at least `min` placed devices report now, best first (NO2 first for the city), as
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

/** Centroid of a context's footprint ring. */
function centroid(c) {
  const ring = c.footprint?.coordinates?.[0] || [];
  const pts = ring.length > 1 ? ring.slice(0, -1) : ring;
  const n = pts.length || 1;
  return [pts.reduce((s, p) => s + p[0], 0) / n, pts.reduce((s, p) => s + p[1], 0) / n];
}

/**
 * The tour: contexts in a loop that reads like a walk (west to east, then back along the north), contexts in alert
 * marked so the tour can linger. [{id, name, lon, lat, alert}]
 */
export function tourStops(contexts, alerting = new Set()) {
  const stops = contexts.map((c) => {
    const [lon, lat] = centroid(c);
    return { id: c.id, name: c.name || c.id, lon, lat, alert: alerting.has(c.id) };
  });
  if (stops.length < 3) return stops;
  const midLat = stops.reduce((s, p) => s + p.lat, 0) / stops.length;
  const south = stops.filter((p) => p.lat <= midLat).sort((a, b) => a.lon - b.lon);
  const north = stops.filter((p) => p.lat > midLat).sort((a, b) => b.lon - a.lon);
  return [...south, ...north];
}

const EARTH_R = 6371008.8;
/** km² of a [west, south, east, north] box. */
export function bboxKm2(b) {
  const rad = Math.PI / 180;
  return (EARTH_R ** 2 * Math.abs(Math.sin(b[3] * rad) - Math.sin(b[1] * rad)) * Math.abs(b[2] - b[0]) * rad) / 1e6;
}

/**
 * The honest coverage note: how much ground the city sensors spread over, and how much of it has buildings.
 * @returns {{sensors: number, sensorKm2: number, buildingKm2: number, tiles: number, missing: string[]}}
 */
export function coverage(areas, devices) {
  const city = devices.filter((d) => isCityDevice(d) && d.position);
  const have = new Set((areas || []).map((a) => a.id));
  const tiles = CITY.tiles.filter((t) => have.has(t.id));
  let sensorKm2 = 0;
  if (city.length > 1) {
    const lons = city.map((d) => d.position.lon);
    const lats = city.map((d) => d.position.lat);
    sensorKm2 = bboxKm2([Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)]);
  }
  const buildingKm2 = (areas || []).filter((a) => a.id.startsWith('city-core-') || a.id === 'demo').reduce((s, a) => s + bboxKm2(a.bbox), 0);
  return {
    sensors: city.length,
    sensorKm2: Math.round(sensorKm2),
    buildingKm2: Math.round(buildingKm2 * 10) / 10,
    tiles: tiles.length,
    missing: CITY.tiles.filter((t) => !have.has(t.id)).map((t) => t.id),
  };
}

/** The i18n key that explains a failed city download in plain words (the studio adds the daemon's detail). */
export function cityErrorKey(code, { cancelled = false } = {}) {
  if (cancelled) return 'city.err.cancelled';
  return {
    NETWORK_DISABLED: 'city.err.network',
    UPSTREAM_BUSY: 'city.err.busy',
    UPSTREAM_FAILED: 'city.err.upstream',
    LIMIT_EXCEEDED: 'city.err.upstream',
    DAEMON_UNAVAILABLE: 'city.err.lost',
    APPROVAL_DENIED: 'city.err.denied',
    APPROVAL_DENIED_LOCAL: 'city.err.denied',
  }[code] || 'city.err.other';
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
