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

/** MapLibre's default vertical field of view, in degrees. */
export const DEFAULT_FOV = 36.87;

/**
 * Where [lon, lat, heightM?] lands on screen for a MapLibre-style perspective camera {lat, lon, zoom, pitch,
 * bearing} in a `width` x `height` viewport: the centre is drawn at the middle of the viewport at the zoom's scale,
 * the eye is `height / 2 / tan(fov / 2)` pixels from it, tilted by `pitch` and turned by `bearing`. Returns [x, y]
 * in CSS pixels, or null for a point behind (or at) the eye.
 */
export function screenPoint(camera, { width, height, fov = DEFAULT_FOV }, point) {
  const view = viewOf(camera, width, height, fov);
  return view.toScreen(point);
}

function viewOf(camera, width, height, fov) {
  const D = height / 2 / Math.tan(((fov || DEFAULT_FOV) * Math.PI) / 360);
  const p = (Math.max(0, Math.min(85, camera.pitch || 0)) * Math.PI) / 180;
  const b = ((camera.bearing || 0) * Math.PI) / 180;
  const [sinP, cosP, sinB, cosB] = [Math.sin(p), Math.cos(p), Math.sin(b), Math.cos(b)];
  const scale = 2 ** camera.zoom;
  const [cx, cy] = project(camera.lon, camera.lat);
  return {
    toScreen([lon, lat, h = 0]) {
      const [x, y] = project(lon, lat);
      const dx = (x - cx) * scale;
      const dy = (y - cy) * scale;
      const s = dx * cosB + dy * sinB; // to the right on screen
      const f = dx * sinB - dy * cosB; // away from the eye (up on screen)
      const z = (h || 0) / metersPerPixel(lat, camera.zoom);
      const depth = D + f * sinP - z * cosP;
      if (!(depth > D * 0.02)) return null;
      return [width / 2 + (s * D) / depth, height / 2 - ((f * cosP + z * sinP) * D) / depth];
    },
    /** The ground point (height 0) under a screen pixel, as [lon, lat], or null above the horizon. */
    toGround(px, py) {
      const sx = px - width / 2;
      const sy = height / 2 - py;
      const den = D * cosP - sy * sinP;
      if (!(den > 1e-9)) return null;
      const f = (sy * D) / den;
      const s = (sx * (D + f * sinP)) / D;
      const dx = s * cosB + f * sinB;
      const dy = s * sinB - f * cosB;
      return unproject(cx + dx / scale, cy + dy / scale);
    },
  };
}

function paddingOf(padding) {
  if (typeof padding === 'number') return { top: padding, right: padding, bottom: padding, left: padding };
  return { top: 0, right: 0, bottom: 0, left: 0, ...(padding || {}) };
}

const NO_BOX = {};

/**
 * The camera that shows every point of `points` ([lon, lat, heightM?, box?]) inside a `width` x `height` viewport,
 * `padding` pixels (a number or {top, right, bottom, left}) clear of each edge, seen with the given `pitch` and
 * `bearing`. The perspective is MapLibre's (see screenPoint), so a tilted view is fitted as it is drawn: the near
 * side looks bigger and the far side smaller, and heights stand up towards the top of the screen. Extents smaller
 * than `minSpanM` metres are grown to it around their middle (one device still shows its street). The zoom is
 * clamped to [minZoom, maxZoom]; when even minZoom cannot hold everything the camera is centred at minZoom.
 * A point's optional `box` {left, right, up, down} is screen pixels drawn around it (a label) that must fit too.
 * `cover` {top, right, bottom, left} is pixels hidden by panels over the view: kept clear in full, before the
 * padding.
 * Returns {lat, lon, zoom, pitch, bearing}, or null without points.
 */
export function fitView(points, { width, height, padding = 48, cover = null, pitch = 0, bearing = 0, fov = DEFAULT_FOV, minZoom = 1, maxZoom = 18, minSpanM = 0 } = {}) {
  let pts = (points || []).filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (!pts.length || !(width > 0) || !(height > 0)) return null;
  const b = pointsBounds(pts);
  const midLat = (b[1] + b[3]) / 2;
  // What is really there decides the middle of the picture; the grown extent only limits the zoom.
  const real = pts;
  if (minSpanM > 0) {
    const half = minSpanM / 2;
    const dLat = half / 111320;
    const dLon = half / (111320 * Math.max(0.01, Math.cos((midLat * Math.PI) / 180)));
    const cLon = (b[0] + b[2]) / 2;
    const extra = [];
    if ((b[3] - b[1]) * 111320 < minSpanM) extra.push([cLon, midLat - dLat], [cLon, midLat + dLat]);
    if ((b[2] - b[0]) * 111320 * Math.cos((midLat * Math.PI) / 180) < minSpanM) extra.push([cLon - dLon, midLat], [cLon + dLon, midLat]);
    pts = pts.concat(extra);
  }
  const pad = paddingOf(padding);
  const cov = paddingOf(cover || 0);
  // The covered parts are off limits as they are; the margin never eats more than a third of what is left (tiny
  // snapshots, narrow windows).
  const freeW = Math.max(1, width - cov.left - cov.right);
  const freeH = Math.max(1, height - cov.top - cov.bottom);
  const k = Math.min(1, (freeW / 3) / Math.max(1, pad.left + pad.right), (freeH / 3) / Math.max(1, pad.top + pad.bottom));
  const box = { left: cov.left + pad.left * k, right: width - cov.right - pad.right * k, top: cov.top + pad.top * k, bottom: height - cov.bottom - pad.bottom * k };
  // A raised point counts with its foot and its top (tilted, the top stands up the screen; from above, it is nearer
  // the eye and drawn farther out).
  const raise = (list) => list.flatMap((p) => (p[2] > 0 ? [[p[0], p[1], 0], p] : [[p[0], p[1], 0, p[3]]]));
  const all = raise(pts);
  const middle = raise(real);
  const [x0, y1] = project(b[0], b[1]);
  const [x1, y0] = project(b[2], b[3]);
  let [lon, lat] = unproject((x0 + x1) / 2, (y0 + y1) / 2);
  const base = { pitch: Math.max(0, Math.min(85, pitch)), bearing };
  const extent = (cam, list = all) => {
    const v = viewOf(cam, width, height, fov);
    let e = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of list) {
      const s = v.toScreen(p);
      if (!s) return null;
      const l = p[3] || NO_BOX;
      e = [Math.min(e[0], s[0] - (l.left || 0)), Math.min(e[1], s[1] - (l.up || 0)), Math.max(e[2], s[0] + (l.right || 0)), Math.max(e[3], s[1] + (l.down || 0))];
    }
    return { e, v };
  };
  const fits = (cam) => {
    const r = extent(cam);
    return !!r && r.e[0] >= box.left - 0.5 && r.e[2] <= box.right + 0.5 && r.e[1] >= box.top - 0.5 && r.e[3] <= box.bottom + 0.5;
  };
  let zoom = minZoom;
  for (let round = 0; round < 6; round++) {
    // Largest zoom that fits around the current centre (a bigger zoom only pushes points outwards).
    let lo = minZoom;
    let hi = maxZoom;
    if (fits({ lat, lon, zoom: hi, ...base })) lo = hi;
    else if (!fits({ lat, lon, zoom: lo, ...base })) hi = lo;
    else for (let i = 0; i < 40 && hi - lo > 1e-4; i++) {
      const mid = (lo + hi) / 2;
      if (fits({ lat, lon, zoom: mid, ...base })) lo = mid;
      else hi = mid;
    }
    zoom = lo;
    // Then move the centre so the drawn extent sits in the middle of the padded box (the near side of a tilted
    // view is drawn larger, so the ground middle is not the screen middle).
    const r = extent({ lat, lon, zoom, ...base }, middle);
    if (!r) break;
    const want = [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
    const have = [(r.e[0] + r.e[2]) / 2, (r.e[1] + r.e[3]) / 2];
    if (Math.abs(want[0] - have[0]) < 0.5 && Math.abs(want[1] - have[1]) < 0.5) break;
    const g = r.v.toGround(width / 2 + (have[0] - want[0]), height / 2 + (have[1] - want[1]));
    if (!g) break;
    [lon, lat] = g;
  }
  // The recentring can leave the last zoom a hair too big; step down until it really fits.
  for (let i = 0; i < 40 && zoom > minZoom && !fits({ lat, lon, zoom, ...base }); i++) zoom = Math.max(minZoom, zoom - 0.02);
  return { lat, lon, zoom, ...base };
}

/** [lon, lat, heightM] points of a context: its outline (at its top when it has a height) and its members' places. */
export function contextPoints(context, devices = []) {
  const ring = context?.footprint?.coordinates?.[0] || [];
  const top = (context?.base_m || 0) + (context?.height_m > 0 ? context.height_m : 0);
  const pts = ring.map((p) => [p[0], p[1], top]);
  const ids = new Set((context?.members || []).map((m) => m.device_id));
  for (const d of devices) {
    if (ids.has(d.id) && d.position) pts.push([d.position.lon, d.position.lat, d.position.height_m || 0]);
  }
  return pts;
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
