// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Geometry helpers of the map view: bounds, camera fitting in Web Mercator, metres per pixel, drawn rings,
// building outlines. Pure functions (no DOM, no MapLibre) so they run under `node --test`.

/** MapLibre's world size at zoom 0, in CSS pixels. */
export const TILE = 512;
const EARTH_CIRCUMFERENCE = 40075016.686;
/** Largest ring a context footprint may have ($defs/Polygon). */
export const MAX_RING = 200;

/** [west, south, east, north] of a list of [lon, lat] points, or null. */
export function pointsBounds(points) {
  let b = null;
  for (const p of points) {
    if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    if (!b) b = [p[0], p[1], p[0], p[1]];
    else {
      b[0] = Math.min(b[0], p[0]);
      b[1] = Math.min(b[1], p[1]);
      b[2] = Math.max(b[2], p[0]);
      b[3] = Math.max(b[3], p[1]);
    }
  }
  return b;
}

/** Every [lon, lat] in a GeoJSON geometry. */
export function geometryPoints(g) {
  const out = [];
  const walk = (c) => {
    if (!Array.isArray(c)) return;
    if (c.length >= 2 && typeof c[0] === 'number' && typeof c[1] === 'number') out.push(c);
    else c.forEach(walk);
  };
  if (g && g.coordinates) walk(g.coordinates);
  return out;
}

/** Union of bounds (nulls ignored). */
export function unionBounds(list) {
  return pointsBounds(list.filter(Boolean).flatMap((b) => [[b[0], b[1]], [b[2], b[3]]]));
}

/** Web Mercator x, y in world pixels at zoom 0. */
export function project(lon, lat) {
  const s = Math.sin((Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180);
  return [((lon + 180) / 360) * TILE, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE];
}

/** Inverse of project. */
export function unproject(x, y) {
  const lon = (x / TILE) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / TILE;
  return [lon, (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)))];
}

/**
 * The camera that shows `bounds` in a `width` x `height` viewport with `padding` pixels on every side, seen from
 * straight above (pitch is added by the caller and only makes the view look closer). Zoom is capped at maxZoom so a
 * single device does not fill the screen.
 */
export function fitCamera(bounds, { width, height, padding = 40, maxZoom = 18, minZoom = 0 } = {}) {
  const [x0, y1] = project(bounds[0], bounds[1]);
  const [x1, y0] = project(bounds[2], bounds[3]);
  const w = Math.max(1, width - 2 * padding);
  const h = Math.max(1, height - 2 * padding);
  const dx = Math.max(x1 - x0, 1e-9);
  const dy = Math.max(y1 - y0, 1e-9);
  const zoom = Math.max(minZoom, Math.min(maxZoom, Math.log2(Math.min(w / dx, h / dy))));
  const [lon, lat] = unproject((x0 + x1) / 2, (y0 + y1) / 2);
  return { lat, lon, zoom };
}

/** Ground metres covered by one CSS pixel at a latitude and zoom. */
export function metersPerPixel(lat, zoom) {
  return (EARTH_CIRCUMFERENCE * Math.cos((lat * Math.PI) / 180)) / (TILE * 2 ** zoom);
}

/** On-screen length of a vertical stem of `heightM` metres seen with camera pitch `pitchDeg` (0 = from above). */
export function stemPixels(heightM, lat, zoom, pitchDeg) {
  if (!(heightM > 0)) return 0;
  return (heightM / metersPerPixel(lat, zoom)) * Math.sin((Math.max(0, Math.min(85, pitchDeg)) * Math.PI) / 180);
}

/**
 * Close a ring the user clicked: drop repeated points, require three distinct corners, append the first point.
 * Returns a $defs/Polygon or null. Rings longer than MAX_RING - 1 corners are refused rather than simplified.
 */
export function closeRing(points) {
  const ring = [];
  for (const p of points) {
    const last = ring[ring.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) ring.push([round7(p[0]), round7(p[1])]);
  }
  if (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) ring.pop();
  if (ring.length < 3 || ring.length > MAX_RING - 1) return null;
  if (Math.abs(ringArea([...ring, ring[0]])) < 1e-14) return null;
  return { type: 'Polygon', coordinates: [[...ring, [...ring[0]]]] };
}

function round7(x) {
  return Math.round(x * 1e7) / 1e7;
}

/** Signed area (degrees², shoelace) of a closed ring. */
export function ringArea(ring) {
  let a = 0;
  for (let i = 0; i + 1 < ring.length; i++) a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  return a / 2;
}

/**
 * The outer ring of a building geometry as a $defs/Polygon (holes dropped; for a MultiPolygon the largest part).
 * Rings over MAX_RING points are thinned evenly, keeping first and last, so the result is always a valid footprint.
 */
export function outerFootprint(geometry) {
  let ring = null;
  if (geometry?.type === 'Polygon') ring = geometry.coordinates[0];
  else if (geometry?.type === 'MultiPolygon') {
    let best = -1;
    for (const poly of geometry.coordinates) {
      const a = Math.abs(ringArea(poly[0]));
      if (a > best) {
        best = a;
        ring = poly[0];
      }
    }
  }
  if (!ring || ring.length < 4) return null;
  let r = ring.map((p) => [p[0], p[1]]);
  if (r.length > MAX_RING) {
    const keep = MAX_RING - 1;
    const step = (r.length - 1) / (keep - 1);
    const thinned = [];
    for (let i = 0; i < keep - 1; i++) thinned.push(r[Math.round(i * step)]);
    thinned.push(r[0]);
    r = thinned;
  }
  if (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1]) r.push([...r[0]]);
  return { type: 'Polygon', coordinates: [r] };
}

/** Mean of a closed ring's distinct points: where a context's label goes. */
export function ringCentre(ring) {
  const pts = ring.length > 1 ? ring.slice(0, -1) : ring;
  const n = pts.length || 1;
  return [pts.reduce((s, p) => s + p[0], 0) / n, pts.reduce((s, p) => s + p[1], 0) / n];
}

/** Even-odd point-in-ring test. */
export function pointInRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Bounds of the box a model instance occupies, from its asset size (metres) and scale. */
export function modelBounds(instance, asset) {
  const s = instance.scale ?? 1;
  const half = (Math.max(asset?.size_m?.[0] ?? 10, asset?.size_m?.[1] ?? 10) * s) / 2;
  const { lat, lon } = instance.position;
  const dLat = half / 111320;
  const dLon = half / (111320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
  return [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
}
