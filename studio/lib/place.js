// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Pure helpers for the map's place search and its home position (ui/placesearch.js, ui/mapchrome.js): how a found
// place is shown, which download sizes can be offered, how far to zoom for a place, and the words that name a home.
// No DOM, no network: everything here is tested in studio/test/place.test.js.

/** map.fetch_area radius_m limits (contracts/control-api/methods.json) and the daemon's default area limit (km²). */
export const RADIUS_MIN = 50;
export const RADIUS_MAX = 1200;
export const MAX_AREA_KM2 = 4;
export const DEFAULT_RADIUS = 400;
/** The sizes the design asks for; the ones the service cannot download are replaced by the largest it can. */
export const WANTED_RADII = [200, 400, 800, 1500];

/**
 * The radii a person can choose from: the wanted ones that fit both the method's maximum and the area limit (the
 * daemon downloads a square of side 2 r, so 4 r² ≤ limit), plus the largest that fits when a wanted one did not.
 */
export function radiusChoices(max = RADIUS_MAX, maxAreaKm2 = MAX_AREA_KM2) {
  const byArea = Math.floor((Math.sqrt(Math.max(0, maxAreaKm2)) * 1000) / 2 / 50) * 50;
  const cap = Math.max(RADIUS_MIN, Math.min(max, byArea));
  const out = WANTED_RADII.filter((r) => r >= RADIUS_MIN && r <= cap);
  if (out.length < WANTED_RADII.length && !out.includes(cap)) out.push(cap);
  return out;
}

/** A remembered or typed radius when it is one of the choices; otherwise the default (or the nearest choice to it). */
export function pickRadius(value, choices = radiusChoices()) {
  const n = Number(value);
  if (choices.includes(n)) return n;
  if (choices.includes(DEFAULT_RADIUS)) return DEFAULT_RADIUS;
  return choices.reduce((best, r) => (Math.abs(r - DEFAULT_RADIUS) < Math.abs(best - DEFAULT_RADIUS) ? r : best), choices[0]);
}

/** "54.9783, -1.6178": a position a person can read (4 decimals is about 10 m). */
export function formatLatLon(lat, lon, digits = 4) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  const f = (x) => (Object.is(Number(x.toFixed(digits)), -0) ? 0 : x).toFixed(digits);
  return `${f(lat)}, ${f(lon)}`;
}

/**
 * A geocoder label split for a result row: the place's own name first, the rest (town, county, country) after.
 * "Grey's Monument, Grainger Town, Newcastle upon Tyne, England" → { name: "Grey's Monument", rest: "Grainger Town, …" }.
 */
export function splitLabel(label) {
  const parts = String(label || '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { name: '', rest: '' };
  return { name: parts[0], rest: parts.slice(1).join(', ') };
}

/** A short name for a found place (its first two parts), at most `max` characters: home labels and area names. */
export function shortLabel(label, max = 60) {
  const parts = String(label || '').split(',').map((p) => p.trim()).filter(Boolean);
  const s = parts.slice(0, 2).join(', ');
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** The zoom that shows a [west, south, east, north] box in a w × h pixel view (Web Mercator, 512 px tiles). */
export function zoomForBBox(bbox, w = 800, h = 600, { min = 3, max = 17, fallback = 16 } = {}) {
  if (!Array.isArray(bbox) || bbox.length < 4 || !bbox.every(Number.isFinite)) return fallback;
  const [west, south, east, north] = bbox;
  const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360));
  const dx = Math.abs(east - west) / 360;
  const dy = Math.abs(merc(north) - merc(south)) / (2 * Math.PI);
  if (dx <= 0 && dy <= 0) return fallback;
  const zx = dx > 0 ? Math.log2(Math.max(1, w * 0.8) / 512 / dx) : max;
  const zy = dy > 0 ? Math.log2(Math.max(1, h * 0.8) / 512 / dy) : max;
  return Math.round(Math.max(min, Math.min(max, zx, zy)) * 10) / 10;
}

/** The camera for "Go there": the place framed when the geocoder gave its extent, else street level. */
export function cameraFor(result, w, h, keep = {}) {
  return { lat: result.lat, lon: result.lon, zoom: zoomForBBox(result.bbox, w, h), pitch: keep.pitch ?? 0, bearing: keep.bearing ?? 0 };
}

const inBox = (b, lat, lon) => Array.isArray(b) && lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];
/** The point of a box nearest to a position (the position itself when it is inside). */
const nearestIn = (b, lat, lon) => ({ lat: Math.max(b[1], Math.min(b[3], lat)), lon: Math.max(b[0], Math.min(b[2], lon)) });
/** Rough ground distance in metres (equirectangular; fine for "is it near"). */
export function metresBetween(a, b) {
  const k = Math.PI / 180;
  const x = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k);
  const y = (b.lat - a.lat) * k;
  return Math.sqrt(x * x + y * y) * 6371000;
}

/** The downloaded area a point is in (or the nearest one, edge to point, within `near` metres), or null. No network. */
export function areaAt(areas, lat, lon, near = 1500) {
  let best = null;
  let bestD = Infinity;
  for (const a of areas || []) {
    if (!Array.isArray(a?.bbox)) continue;
    if (inBox(a.bbox, lat, lon)) return a;
    const d = metresBetween({ lat, lon }, nearestIn(a.bbox, lat, lon));
    if (d < bestD) { bestD = d; best = a; }
  }
  return bestD <= near ? best : null;
}

/**
 * The label a home gets: the found place's name when it came from search; otherwise the downloaded area it lies in
 * (nearest within 1.5 km); otherwise "lat, lon".
 */
export function homeLabel({ lat, lon }, { label = '', areas = [] } = {}) {
  const own = String(label || '').trim();
  if (own) return shortLabel(own);
  const a = areaAt(areas, lat, lon);
  if (a?.name || a?.id) return shortLabel(a.name || a.id);
  return formatLatLon(lat, lon);
}

/** How a saved home is named on screen: its label, else its position. */
export function describeHome(home) {
  if (!home || !Number.isFinite(home.lat) || !Number.isFinite(home.lon)) return '';
  return (home.label && String(home.label).trim()) || formatLatLon(home.lat, home.lon);
}

/** The MapHome to save: position, zoom (16 unless given) and a label, rounded so the config stays tidy. */
export function makeHome({ lat, lon, zoom }, label) {
  const r = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
  const home = { lat: r(lat, 6), lon: r(lon, 6), zoom: Number.isFinite(zoom) ? r(Math.max(0, Math.min(22, zoom)), 2) : 16 };
  if (label) home.label = String(label).slice(0, 80);
  return home;
}

/** Whether a finished download should become home: only the first area, and only when there is no home yet. */
export const shouldAutoHome = (before) => !before?.home && !(before?.areas || []).length;

/** An RPC failure as { message, code } for an inline error line. */
export function errorInfo(err) {
  return { message: err?.data?.message || err?.message || String(err ?? ''), code: err?.data?.code || err?.code || null };
}
