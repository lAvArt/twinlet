// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Level of detail for many devices (tens to hundreds): screen-space clustering when zoomed out, and fanning out
// devices that share one position when zoomed in. Pure functions, no DOM, so they are tested in Node.

/**
 * Greedy screen-space clusters: every point joins the first cluster seed within `radius` px. Seeds are taken in
 * priority order (points in alert first, then the given order), so an alert is never hidden inside a cluster that
 * is anchored somewhere else. A grid of `radius`-sized cells keeps it near O(n).
 * @param {{id: string, x: number, y: number, alert?: boolean}[]} points
 * @param {number} radius
 * @returns {{ids: string[], x: number, y: number, alerts: number}[]} clusters (single points included)
 */
export function clusterScreen(points, radius) {
  const r = Math.max(1, radius);
  const grid = new Map();
  const key = (gx, gy) => `${gx},${gy}`;
  points.forEach((p, i) => {
    const k = key(Math.floor(p.x / r), Math.floor(p.y / r));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });
  const order = points.map((_, i) => i).sort((a, b) => Number(!!points[b].alert) - Number(!!points[a].alert) || a - b);
  const taken = new Uint8Array(points.length);
  const out = [];
  for (const i of order) {
    if (taken[i]) continue;
    taken[i] = 1;
    const p = points[i];
    const members = [i];
    const gx = Math.floor(p.x / r);
    const gy = Math.floor(p.y / r);
    for (let x = gx - 1; x <= gx + 1; x++) {
      for (let y = gy - 1; y <= gy + 1; y++) {
        for (const j of grid.get(key(x, y)) || []) {
          if (taken[j]) continue;
          const q = points[j];
          if ((q.x - p.x) ** 2 + (q.y - p.y) ** 2 <= r * r) {
            taken[j] = 1;
            members.push(j);
          }
        }
      }
    }
    const n = members.length;
    out.push({
      ids: members.map((j) => points[j].id),
      x: members.reduce((s, j) => s + points[j].x, 0) / n,
      y: members.reduce((s, j) => s + points[j].y, 0) / n,
      alerts: members.filter((j) => points[j].alert).length,
    });
  }
  return out;
}

/**
 * Pixel offsets that spread `n` markers sharing one position on a ring (first one at the top, clockwise), so each
 * can be seen and pointed at. One marker stays where it is.
 * @returns {[number, number][]}
 */
export function fanOffsets(n, minRadius = 18) {
  if (n <= 1) return [[0, 0]];
  const r = Math.max(minRadius, Math.round((n * 26) / (2 * Math.PI)));
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
    return [Math.round(r * Math.cos(a)), Math.round(r * Math.sin(a))];
  });
}

/** Groups ids by identical position (to 1e-6 degree, about 10 cm). Only groups of two or more are returned. */
export function samePosition(devices) {
  const groups = new Map();
  for (const d of devices) {
    const k = `${Math.round(d.position.lat * 1e6)},${Math.round(d.position.lon * 1e6)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(d.id);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

/**
 * Which devices get a full DOM marker when zoomed in: those inside the view (with a margin), nearest the middle
 * first, at most `max`. The rest are drawn as dots by the GPU.
 * @param {{id: string, x: number, y: number}[]} projected screen positions
 */
export function detailSet(projected, width, height, max, margin = 80) {
  const cx = width / 2;
  const cy = height / 2;
  return projected
    .filter((p) => p.x > -margin && p.x < width + margin && p.y > -margin && p.y < height + margin)
    .sort((a, b) => (a.x - cx) ** 2 + (a.y - cy) ** 2 - ((b.x - cx) ** 2 + (b.y - cy) ** 2))
    .slice(0, max)
    .map((p) => p.id);
}
