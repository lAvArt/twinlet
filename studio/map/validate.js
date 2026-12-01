// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Payload checks for every call of contracts/viewer/bridge.json. The page cannot read the contracts at run time
// (only the studio's own files are served), so the shapes are written out here; test/validate.test.mjs checks them
// against the contract schemas with a small JSON Schema reader so the two cannot drift apart.
// Each validator returns null when the payload is valid, else a plain sentence naming the first problem.

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEX = /^#[0-9a-fA-F]{6}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const isStr = (v) => typeof v === 'string';
const isBool = (v) => typeof v === 'boolean';

function only(o, allowed, where) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) return `${where}: unknown field "${k}"`;
  return null;
}

function need(o, keys, where) {
  for (const k of keys) if (!(k in o)) return `${where}: "${k}" is required`;
  return null;
}

function chain(...checks) {
  for (const c of checks) {
    const r = typeof c === 'function' ? c() : c;
    if (r) return r;
  }
  return null;
}

export function checkId(v, where) {
  return isStr(v) && ID.test(v) ? null : `${where}: not a valid id`;
}

export function checkPosition(p, where = 'position') {
  if (!isObj(p)) return `${where}: must be an object`;
  return chain(
    only(p, ['lat', 'lon', 'height_m', 'heading_deg'], where),
    need(p, ['lat', 'lon'], where),
    () => (isNum(p.lat) && p.lat >= -90 && p.lat <= 90 ? null : `${where}.lat: must be between -90 and 90`),
    () => (isNum(p.lon) && p.lon >= -180 && p.lon <= 180 ? null : `${where}.lon: must be between -180 and 180`),
    () => ('height_m' in p && !isNum(p.height_m) ? `${where}.height_m: must be a number` : null),
    () => ('heading_deg' in p && !(isNum(p.heading_deg) && p.heading_deg >= 0 && p.heading_deg < 360) ? `${where}.heading_deg: must be 0 to below 360` : null),
  );
}

export function checkPolygon(g, where = 'footprint') {
  if (!isObj(g)) return `${where}: must be a GeoJSON Polygon`;
  return chain(only(g, ['type', 'coordinates'], where), need(g, ['type', 'coordinates'], where), () => {
    if (g.type !== 'Polygon') return `${where}: type must be "Polygon"`;
    if (!Array.isArray(g.coordinates) || g.coordinates.length !== 1) return `${where}: exactly one ring, no holes`;
    const r = g.coordinates[0];
    if (!Array.isArray(r) || r.length < 4 || r.length > 200) return `${where}: a ring has 4 to 200 points`;
    for (const p of r) {
      if (!Array.isArray(p) || p.length !== 2 || !isNum(p[0]) || !isNum(p[1]) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) return `${where}: points are [lon, lat]`;
    }
    return null;
  });
}

export function checkCamera(c, where = 'camera') {
  if (!isObj(c)) return `${where}: must be an object`;
  return chain(
    only(c, ['lat', 'lon', 'zoom', 'pitch', 'bearing'], where),
    need(c, ['lat', 'lon'], where),
    () => (isNum(c.lat) && isNum(c.lon) ? null : `${where}: lat and lon must be numbers`),
    () => ('zoom' in c && !(isNum(c.zoom) && c.zoom >= 0 && c.zoom <= 22) ? `${where}.zoom: 0 to 22` : null),
    () => ('pitch' in c && !(isNum(c.pitch) && c.pitch >= 0 && c.pitch <= 80) ? `${where}.pitch: 0 to 80` : null),
    () => ('bearing' in c && !isNum(c.bearing) ? `${where}.bearing: must be a number` : null),
  );
}

const THEME_KEYS = ['mode', 'background', 'surface', 'raised', 'line', 'foreground', 'muted', 'accent', 'on_accent', 'ok', 'warn', 'bad', 'series', 'radius', 'font', 'mono', 'language'];
const THEME_REQUIRED = ['mode', 'background', 'surface', 'line', 'foreground', 'muted', 'accent', 'on_accent', 'ok', 'warn', 'bad', 'series'];

export function checkTheme(t) {
  if (!isObj(t)) return 'theme: must be an object';
  return chain(only(t, THEME_KEYS, 'theme'), need(t, THEME_REQUIRED, 'theme'), () => {
    if (t.mode !== 'dark' && t.mode !== 'light') return 'theme.mode: "dark" or "light"';
    for (const k of ['background', 'surface', 'raised', 'line', 'foreground', 'muted', 'accent', 'on_accent', 'ok', 'warn', 'bad']) {
      if (k in t && !(isStr(t[k]) && HEX.test(t[k]))) return `theme.${k}: must be #rrggbb`;
    }
    if (!Array.isArray(t.series) || t.series.length !== 6 || !t.series.every((c) => isStr(c) && HEX.test(c))) return 'theme.series: six #rrggbb colours';
    if ('radius' in t && !isNum(t.radius)) return 'theme.radius: must be a number';
    for (const k of ['font', 'mono', 'language']) if (k in t && !isStr(t[k])) return `theme.${k}: must be text`;
    return null;
  });
}

const LAYERS = ['buildings', 'roads', 'water', 'green'];

export function checkArea(a, where = 'area') {
  if (!isObj(a)) return `${where}: must be an object`;
  return chain(
    only(a, ['id', 'name', 'bbox', 'source', 'fetched_at', 'counts', 'layers', 'attribution'], where),
    need(a, ['id', 'name', 'bbox', 'source', 'fetched_at', 'layers', 'attribution'], where),
    () => checkId(a.id, `${where}.id`),
    () => (isStr(a.name) && a.name.length <= 60 ? null : `${where}.name: text up to 60 characters`),
    () => (Array.isArray(a.bbox) && a.bbox.length === 4 && a.bbox.every(isNum) ? null : `${where}.bbox: [west, south, east, north]`),
    () => (['overpass', 'extract', 'bundled'].includes(a.source) ? null : `${where}.source: overpass, extract or bundled`),
    () => (isInt(a.fetched_at) && a.fetched_at >= 0 ? null : `${where}.fetched_at: Unix milliseconds`),
    () => (Array.isArray(a.layers) && a.layers.every((l) => LAYERS.includes(l)) ? null : `${where}.layers: buildings, roads, water, green`),
    () => (isStr(a.attribution) ? null : `${where}.attribution: must be text`),
    () => {
      if (!('counts' in a)) return null;
      if (!isObj(a.counts)) return `${where}.counts: must be an object`;
      for (const [k, v] of Object.entries(a.counts)) if (!LAYERS.includes(k) || !isInt(v)) return `${where}.counts.${k}: unknown or not an integer`;
      return null;
    },
  );
}

export function checkViewDevice(d, where = 'device') {
  if (!isObj(d)) return `${where}: must be an object`;
  return chain(
    only(d, ['id', 'name', 'position', 'status', 'simulated', 'badge', 'state', 'pulse'], where),
    need(d, ['id', 'name', 'position', 'status'], where),
    () => checkId(d.id, `${where}.id`),
    () => (isStr(d.name) ? null : `${where}.name: must be text`),
    () => checkPosition(d.position, `${where}.position`),
    () => (['online', 'offline', 'pending', 'never_seen'].includes(d.status) ? null : `${where}.status: online, offline, pending or never_seen`),
    () => ('simulated' in d && !isBool(d.simulated) ? `${where}.simulated: true or false` : null),
    () => ('badge' in d && d.badge !== null && !(isStr(d.badge) && d.badge.length <= 16) ? `${where}.badge: text up to 16 characters, or null` : null),
    () => ('state' in d && !['normal', 'triggered'].includes(d.state) ? `${where}.state: normal or triggered` : null),
    () => ('pulse' in d && !isBool(d.pulse) ? `${where}.pulse: true or false` : null),
  );
}

export function checkViewContext(c, where = 'context') {
  if (!isObj(c)) return `${where}: must be an object`;
  return chain(
    only(c, ['id', 'name', 'footprint', 'base_m', 'height_m', 'tone', 'state', 'badge'], where),
    need(c, ['id', 'name', 'footprint', 'tone', 'state'], where),
    () => checkId(c.id, `${where}.id`),
    () => (isStr(c.name) ? null : `${where}.name: must be text`),
    () => checkPolygon(c.footprint, `${where}.footprint`),
    () => ('base_m' in c && !isNum(c.base_m) ? `${where}.base_m: must be a number` : null),
    () => ('height_m' in c && c.height_m !== null && !isNum(c.height_m) ? `${where}.height_m: a number or null` : null),
    () => (isInt(c.tone) && c.tone >= 1 && c.tone <= 6 ? null : `${where}.tone: 1 to 6`),
    () => (['ok', 'triggered', 'unknown'].includes(c.state) ? null : `${where}.state: ok, triggered or unknown`),
    () => ('badge' in c && c.badge !== null && !(isStr(c.badge) && c.badge.length <= 24) ? `${where}.badge: text up to 24 characters, or null` : null),
  );
}

export function checkModelAsset(m, where = 'asset') {
  if (!isObj(m)) return `${where}: must be an object`;
  return chain(
    only(m, ['id', 'name', 'source_file', 'triangles', 'size_m', 'up_axis', 'has_colors', 'imported_at'], where),
    need(m, ['id', 'name', 'triangles', 'size_m', 'up_axis', 'imported_at'], where),
    () => checkId(m.id, `${where}.id`),
    () => (isStr(m.name) && m.name.length <= 60 ? null : `${where}.name: text up to 60 characters`),
    () => ('source_file' in m && !isStr(m.source_file) ? `${where}.source_file: must be text` : null),
    () => (isInt(m.triangles) ? null : `${where}.triangles: an integer`),
    () => (Array.isArray(m.size_m) && m.size_m.length === 3 && m.size_m.every(isNum) ? null : `${where}.size_m: three numbers`),
    () => (m.up_axis === 'y' || m.up_axis === 'z' ? null : `${where}.up_axis: y or z`),
    () => ('has_colors' in m && !isBool(m.has_colors) ? `${where}.has_colors: true or false` : null),
    () => (isInt(m.imported_at) && m.imported_at >= 0 ? null : `${where}.imported_at: Unix milliseconds`),
  );
}

export function checkModelInstance(i, where = 'instance') {
  if (!isObj(i)) return `${where}: must be an object`;
  return chain(
    only(i, ['id', 'model_id', 'position', 'scale', 'style'], where),
    need(i, ['id', 'model_id', 'position'], where),
    () => checkId(i.id, `${where}.id`),
    () => checkId(i.model_id, `${where}.model_id`),
    () => checkPosition(i.position, `${where}.position`),
    () => ('scale' in i && !(isNum(i.scale) && i.scale > 0) ? `${where}.scale: a positive number` : null),
    () => ('style' in i && !['theme', 'source'].includes(i.style) ? `${where}.style: theme or source` : null),
  );
}

function list(v, check, where) {
  if (!Array.isArray(v)) return `${where}: must be a list`;
  for (let i = 0; i < v.length; i++) {
    const r = check(v[i], `${where}[${i}]`);
    if (r) return r;
  }
  return null;
}

const NULLABLE_STR = (v) => v === null || isStr(v);

/** Validators by call name. A call whose payload is `null` in the contract accepts null or undefined. */
export const CALLS = {
  setTheme: (p) => checkTheme(p),
  setAreas: (p) => list(p, checkArea, 'areas'),
  setDevices: (p) => list(p, checkViewDevice, 'devices'),
  setContexts: (p) => list(p, checkViewContext, 'contexts'),
  setModels: (p) =>
    !isObj(p)
      ? 'models: must be {assets, instances}'
      : chain(only(p, ['assets', 'instances'], 'models'), need(p, ['assets', 'instances'], 'models'), () => list(p.assets, checkModelAsset, 'assets'), () => list(p.instances, checkModelInstance, 'instances')),
  setCamera: (p) =>
    !isObj(p)
      ? 'setCamera: must be {camera, animate}'
      : chain(only(p, ['camera', 'animate'], 'setCamera'), need(p, ['camera'], 'setCamera'), () => checkCamera(p.camera), () => ('animate' in p && !isBool(p.animate) ? 'setCamera.animate: true or false' : null)),
  getCamera: (p) => (p === null || p === undefined ? null : 'getCamera takes no payload'),
  fit: (p) =>
    !isObj(p)
      ? 'fit: must be an object'
      : chain(
          only(p, ['device_id', 'context_id', 'area_id', 'all'], 'fit'),
          () => ('device_id' in p ? checkId(p.device_id, 'fit.device_id') : null),
          () => ('context_id' in p ? checkId(p.context_id, 'fit.context_id') : null),
          () => ('area_id' in p ? checkId(p.area_id, 'fit.area_id') : null),
          () => ('all' in p && !isBool(p.all) ? 'fit.all: true or false' : null),
        ),
  setSelection: (p) =>
    !isObj(p)
      ? 'setSelection: must be {kind, id}'
      : chain(
          only(p, ['kind', 'id'], 'setSelection'),
          () => ('kind' in p && !(p.kind === null || ['device', 'context', 'model', 'building'].includes(p.kind)) ? 'setSelection.kind: device, context, model, building or null' : null),
          () => ('id' in p && !NULLABLE_STR(p.id) ? 'setSelection.id: text or null' : null),
        ),
  setMode: (p) =>
    !isObj(p)
      ? 'setMode: must be {mode, subject_id}'
      : chain(
          only(p, ['mode', 'subject_id'], 'setMode'),
          need(p, ['mode'], 'setMode'),
          () => (['navigate', 'place_device', 'place_model', 'draw_context', 'pick_building'].includes(p.mode) ? null : 'setMode.mode: navigate, place_device, place_model, draw_context or pick_building'),
          () => ('subject_id' in p && !NULLABLE_STR(p.subject_id) ? 'setMode.subject_id: text or null' : null),
        ),
  setOptions: (p) =>
    !isObj(p)
      ? 'setOptions: must be an object'
      : chain(
          only(p, ['labels', 'attribution', 'reduced_motion', 'max_fps'], 'setOptions'),
          () => (['labels', 'attribution', 'reduced_motion'].some((k) => k in p && !isBool(p[k])) ? 'setOptions: labels, attribution and reduced_motion are true or false' : null),
          () => ('max_fps' in p && !(isInt(p.max_fps) && p.max_fps >= 5 && p.max_fps <= 120) ? 'setOptions.max_fps: an integer from 5 to 120' : null),
        ),
  whenIdle: (p) => (p === null || p === undefined ? null : 'whenIdle takes no payload'),
};

/** Validate a call: null when fine, else the reason. Unknown calls are refused. */
export function validateCall(name, payload) {
  const v = Object.prototype.hasOwnProperty.call(CALLS, name) ? CALLS[name] : null;
  if (!v) return `unknown call "${name}"`;
  return v(payload);
}
