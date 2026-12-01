// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Reader for the normalised OBJ that twinlet-geo writes next to every imported model (Z up, metres, origin at the
// ground centre, triangles, optional `usemtl` groups with `Kd` colours in model.mtl). Polygons are fanned, so a
// hand-made file with quads still reads. Pure: no DOM, no three.js.

/** Parse `newmtl` / `Kd` into {name: [r, g, b]} (0-1). */
export function parseMtl(text) {
  const out = {};
  let cur = null;
  for (const raw of String(text || '').split('\n')) {
    const t = raw.trim().split(/\s+/);
    if (t[0] === 'newmtl') cur = t[1] ?? null;
    else if (t[0] === 'Kd' && cur) {
      const c = t.slice(1, 4).map(Number);
      if (c.length === 3 && c.every(Number.isFinite)) out[cur] = c.map((v) => Math.max(0, Math.min(1, v)));
    }
  }
  return out;
}

/**
 * Parse OBJ text into flat triangle positions plus material groups:
 * { positions: Float32Array (x,y,z per vertex, 3 vertices per triangle), groups: [{material, start, count}], bounds }.
 * `start` and `count` are in vertices. Throws on references to missing vertices.
 */
export function parseObj(text, maxTriangles = 400000) {
  const verts = [];
  const tris = [];
  const groups = [];
  let current = { material: '', start: 0, count: 0 };
  const lines = String(text || '').split('\n');
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].split('#')[0].trim();
    if (!line) continue;
    const t = line.split(/\s+/);
    if (t[0] === 'v') {
      const v = t.slice(1, 4).map(Number);
      if (v.length < 3 || !v.every(Number.isFinite)) throw new Error(`line ${n + 1}: bad vertex`);
      verts.push(v);
    } else if (t[0] === 'usemtl') {
      if (current.count > 0) groups.push(current);
      current = { material: t[1] ?? '', start: tris.length * 3, count: 0 };
    } else if (t[0] === 'f') {
      const idx = t.slice(1).map((tok) => {
        const i = parseInt(tok.split('/')[0], 10);
        const r = i > 0 ? i - 1 : verts.length + i;
        if (!Number.isInteger(r) || r < 0 || r >= verts.length) throw new Error(`line ${n + 1}: vertex ${tok} does not exist`);
        return r;
      });
      for (let k = 1; k + 1 < idx.length; k++) {
        tris.push([idx[0], idx[k], idx[k + 1]]);
        current.count += 3;
      }
      if (tris.length > maxTriangles) throw new Error('model has too many triangles');
    }
  }
  if (current.count > 0) groups.push(current);
  const positions = new Float32Array(tris.length * 9);
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  tris.forEach((tri, i) => {
    tri.forEach((vi, j) => {
      const v = verts[vi];
      positions.set(v, i * 9 + j * 3);
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], v[a]);
        hi[a] = Math.max(hi[a], v[a]);
      }
    });
  });
  return { positions, groups, bounds: tris.length ? [lo, hi] : null };
}
