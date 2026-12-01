// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The studio's 3D map view: one ES module implementing contracts/viewer/bridge.json.
//
//   const map = await createMapView(element, { dataBase: '/data' });
//   await map.call('setAreas', areas);  map.on('picked', fn);
//
// MapLibre GL JS draws the OpenStreetMap layers (fill-extrusion buildings, roads, water, green) and the contexts;
// a three.js custom layer draws imported models; devices and labels are DOM markers (plain text only: names come
// from devices and are never interpreted as markup). Everything is loaded from this page's own origin: the vendored
// libraries (studio/map/vendor/, see fetch-vendor.sh) and the area/model files under `dataBase`. No glyphs, sprites,
// tiles or fonts are fetched from anywhere, so the studio's `default-src 'self'` policy holds.

import * as maplibregl from './vendor/maplibre-gl.mjs';
import * as THREE from './vendor/three.module.js';
import { DEFAULT_THEME, areaLayers, baseStyle, contextsGeoJSON, normaliseTheme, paintFor, parseHex } from './style.js';
import { modelBounds, outerFootprint, pointsBounds, stemPixels, unionBounds, closeRing } from './geometry.js';
import { parseMtl, parseObj } from './obj.js';
import { validateCall } from './validate.js';

/** Version of this module, reported in the `ready` event. */
export const VERSION = '0.1.0';

const OSM = '© OpenStreetMap contributors';
const LAYER_NAMES = ['buildings', 'roads', 'water', 'green'];
const EASE_MS = 280; // studio motion rule: under 300 ms, ease-out
const IDLE_TIMEOUT_MS = 30000;

function ensureStylesheets() {
  for (const href of ['./vendor/maplibre-gl.css', './map.css']) {
    const url = new URL(href, import.meta.url).href;
    if (![...document.querySelectorAll('link[rel="stylesheet"]')].some((l) => l.href === url)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      document.head.appendChild(link);
    }
  }
}

function webglRenderer() {
  const c = document.createElement('canvas');
  const gl = c.getContext('webgl2');
  if (!gl) return null;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return String(r || 'WebGL 2');
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

/**
 * Create the map view inside `element`. Rejects when WebGL 2 is unavailable (the studio then shows its plan view).
 * @param {HTMLElement} element
 * @param {{dataBase?: string}} options `dataBase`: where `areas/<id>/<layer>.geojson` and `models/<id>/model.obj` live.
 */
export async function createMapView(element, { dataBase = '/data' } = {}) {
  const renderer = webglRenderer();
  if (!renderer) throw new Error('WebGL 2 is not available in this browser');
  ensureStylesheets();
  const base = new URL(dataBase.replace(/\/?$/, '/'), location.href);

  // ---- state ------------------------------------------------------------------------------------------------
  let theme = normaliseTheme(DEFAULT_THEME);
  const areas = new Map(); // id -> {area, buildings: Map(featureId -> feature), load: Promise}
  let devices = [];
  let contexts = [];
  let models = { assets: [], instances: [] };
  let selection = { kind: null, id: null };
  let mode = { mode: 'navigate', subject_id: null };
  const options = {
    labels: true,
    attribution: true,
    reduced_motion: typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
    max_fps: 30,
  };
  const listeners = new Map();
  const pending = new Set();
  const sticky = {};
  let draft = [];

  // ---- DOM ----------------------------------------------------------------------------------------------------
  while (element.firstChild) element.removeChild(element.firstChild);
  const root = el('div', 'tw-map');
  const canvasHost = el('div', 'tw-canvas');
  const attribution = el('div', 'tw-attribution');
  attribution.setAttribute('role', 'contentinfo');
  root.append(canvasHost, attribution);
  element.appendChild(root);

  function emit(name, payload) {
    if (name === 'ready') sticky.ready = payload;
    for (const fn of listeners.get(name) || []) {
      try {
        fn(payload);
      } catch (e) {
        console.error(`map view: listener for ${name} failed`, e);
      }
    }
  }

  function track(p) {
    pending.add(p);
    p.finally(() => pending.delete(p));
    return p;
  }

  // ---- map ----------------------------------------------------------------------------------------------------
  const map = new maplibregl.Map({
    container: canvasHost,
    style: baseStyle(theme),
    center: [0, 20],
    zoom: 1,
    pitch: 0,
    maxPitch: 80,
    attributionControl: false,
    fadeDuration: 0,
    // Never ask for the discrete GPU (hybrid laptops; see docs/design/01-architecture.md § GPU).
    canvasContextAttributes: { antialias: true, preserveDrawingBuffer: true, powerPreference: 'low-power' },
  });
  await new Promise((resolve, reject) => {
    map.once('load', resolve);
    map.once('error', (e) => reject(e.error || new Error('map failed to load')));
  });
  map.on('error', (e) => emit('error', { code: 'MAP_ERROR', message: String(e?.error?.message || e?.error || 'map error') }));

  // ---- theme --------------------------------------------------------------------------------------------------
  function applyCssTheme() {
    const s = root.style;
    const set = (k, v) => v !== undefined && s.setProperty(k, v);
    set('--tw-bg', theme.background);
    set('--tw-surface', theme.surface);
    set('--tw-line', theme.line);
    set('--tw-fg', theme.foreground);
    set('--tw-muted', theme.muted);
    set('--tw-accent', theme.accent);
    set('--tw-on-accent', theme.on_accent);
    set('--tw-bad', theme.bad);
    set('--tw-radius', `${Number(theme.radius || 0)}px`);
    if (theme.font) set('--tw-font', `"${theme.font.replace(/["\\]/g, '')}", system-ui, sans-serif`);
    if (theme.mono) set('--tw-mono', `"${theme.mono.replace(/["\\]/g, '')}", monospace`);
  }

  function applyTheme() {
    applyCssTheme();
    for (const layer of map.getStyle().layers) {
      const kind = layer.metadata?.kind;
      if (!kind) continue;
      for (const [k, v] of Object.entries(paintFor(kind, theme))) map.setPaintProperty(layer.id, k, v);
    }
    modelLayer.restyle();
    map.triggerRepaint();
  }

  // ---- areas --------------------------------------------------------------------------------------------------
  async function loadArea(area) {
    const entry = { area, buildings: new Map() };
    areas.set(area.id, entry);
    const before = 'models';
    const present = LAYER_NAMES.filter((l) => area.layers.includes(l));
    const data = {};
    await Promise.all(
      present.map(async (layer) => {
        const url = new URL(`areas/${encodeURIComponent(area.id)}/${layer}.geojson`, base);
        try {
          const r = await fetch(url, { credentials: 'same-origin' });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          data[layer] = await r.json();
        } catch (e) {
          data[layer] = { type: 'FeatureCollection', features: [] };
          emit('error', { code: 'AREA_LOAD_FAILED', message: `${area.id}/${layer}: ${e.message}` });
        }
      }),
    );
    if (areas.get(area.id) !== entry) return; // dropped while loading
    for (const f of data.buildings?.features || []) if (f?.properties?.id) entry.buildings.set(f.properties.id, f);
    for (const layer of LAYER_NAMES) {
      map.addSource(`area:${area.id}:${layer}`, { type: 'geojson', data: data[layer] || { type: 'FeatureCollection', features: [] } });
    }
    for (const spec of areaLayers(area.id, theme)) map.addLayer(spec, before);
    applySelection();
  }

  function dropArea(id) {
    areas.delete(id);
    for (const spec of areaLayers(id, theme)) if (map.getLayer(spec.id)) map.removeLayer(spec.id);
    for (const layer of LAYER_NAMES) if (map.getSource(`area:${id}:${layer}`)) map.removeSource(`area:${id}:${layer}`);
  }

  function updateAttribution() {
    const parts = [];
    if (areas.size > 0 || options.attribution) {
      for (const { area } of areas.values()) {
        for (const p of String(area.attribution || OSM).split(' · ')) if (p && !parts.includes(p)) parts.push(p);
      }
      if (areas.size > 0 && !parts.some((p) => p.includes('OpenStreetMap'))) parts.unshift(OSM);
    }
    attribution.textContent = areas.size > 0 || options.attribution ? parts.join(' · ') : '';
  }

  // ---- devices ------------------------------------------------------------------------------------------------
  const markers = new Map(); // id -> {marker, el, parts, device}

  function deviceElement(id) {
    const root = el('div', 'tw-device');
    const label = el('div', 'tw-label');
    const name = el('span', 'tw-name');
    const badge = el('span', 'tw-badge');
    label.append(name, badge);
    const mark = el('div', 'tw-mark');
    const ring = el('div', 'tw-ring');
    mark.appendChild(ring);
    const stem = el('div', 'tw-stem');
    root.append(label, mark, stem);
    const host = el('div', 'tw-marker-host'); // MapLibre owns this element's classes and transform
    host.appendChild(root);
    root.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const d = markers.get(id)?.device;
      if (!d) return;
      if (mode.mode !== 'navigate') return clickAt(map.project([d.position.lon, d.position.lat]), [d.position.lon, d.position.lat]);
      emit('picked', { kind: 'device', id, lat: d.position.lat, lon: d.position.lon });
    });
    return { host, root, name, badge, mark, ring, stem };
  }

  function renderDevice(entry) {
    const d = entry.device;
    const p = entry.parts;
    p.name.textContent = d.name;
    p.badge.textContent = d.badge ?? '';
    p.badge.hidden = !d.badge;
    // The simulated mark carries an "s", a triggered one "!"; text nodes only.
    for (const n of [...p.mark.childNodes]) if (n.nodeType === Node.TEXT_NODE) n.remove();
    const letter = d.simulated ? 's' : d.state === 'triggered' ? '!' : '';
    if (letter) p.mark.appendChild(document.createTextNode(letter));
    const cls = ['tw-device', `tw-${d.status}`];
    if (d.simulated) cls.push('tw-sim');
    if (d.state === 'triggered') cls.push('tw-triggered');
    if (selection.kind === 'device' && selection.id === d.id) cls.push('tw-selected');
    p.root.className = cls.join(' ');
    p.root.title = `${d.name} (${d.status}${d.simulated ? ', simulated' : ''})`;
    entry.marker.setLngLat([d.position.lon, d.position.lat]);
    if (d.pulse && !options.reduced_motion) {
      p.ring.classList.remove('tw-play');
      void p.ring.offsetWidth; // restart the animation
      p.ring.classList.add('tw-play');
    }
  }

  function updateStems() {
    const zoom = map.getZoom();
    const pitch = map.getPitch();
    for (const { device, parts } of markers.values()) {
      const h = stemPixels(device.position.height_m ?? 0, device.position.lat, zoom, pitch);
      parts.stem.style.height = `${Math.min(400, Math.round(h))}px`;
    }
  }

  function setDevices(list) {
    devices = list;
    const seen = new Set();
    for (const d of list) {
      seen.add(d.id);
      let entry = markers.get(d.id);
      if (!entry) {
        const parts = deviceElement(d.id);
        const marker = new maplibregl.Marker({ element: parts.host, anchor: 'bottom' }).setLngLat([d.position.lon, d.position.lat]).addTo(map);
        entry = { marker, parts, device: d };
        markers.set(d.id, entry);
      }
      entry.device = d;
      renderDevice(entry);
    }
    for (const [id, entry] of markers) {
      if (!seen.has(id)) {
        entry.marker.remove();
        markers.delete(id);
      }
    }
    updateStems();
  }

  // ---- contexts -----------------------------------------------------------------------------------------------
  const contextLabels = new Map();

  // A context's label sits at its north-most corner, clear of the device labels inside it.
  function labelPoint(ring) {
    return ring.reduce((best, p) => (p[1] > best[1] ? p : best), ring[0]);
  }

  function setContexts(list) {
    contexts = list;
    map.getSource('contexts').setData(contextsGeoJSON(list));
    const seen = new Set();
    for (const c of list) {
      seen.add(c.id);
      let entry = contextLabels.get(c.id);
      if (!entry) {
        const node = el('div', 'tw-context-label');
        const host = el('div', 'tw-marker-host'); // MapLibre owns this element's classes and transform
        host.appendChild(node);
        entry = { node, marker: new maplibregl.Marker({ element: host, anchor: 'bottom-left', offset: [4, -2] }) };
        contextLabels.set(c.id, entry);
        entry.marker.setLngLat(labelPoint(c.footprint.coordinates[0])).addTo(map);
      }
      const node = entry.node;
      while (node.firstChild) node.removeChild(node.firstChild);
      if (c.state === 'triggered') node.appendChild(el('span', 'tw-alert', '!'));
      node.appendChild(el('span', 'tw-name', c.name));
      if (c.badge) node.appendChild(el('span', 'tw-badge', c.badge));
      node.className = `tw-context-label${c.state === 'triggered' ? ' tw-triggered' : ''}`;
      entry.marker.setLngLat(labelPoint(c.footprint.coordinates[0]));
    }
    for (const [id, entry] of contextLabels) {
      if (!seen.has(id)) {
        entry.marker.remove();
        contextLabels.delete(id);
      }
    }
  }

  // ---- models (three.js custom layer) -------------------------------------------------------------------------
  const modelLayer = createModelLayer();

  function createModelLayer() {
    const assets = new Map(); // id -> Promise<{geometry, groups, colors}>
    let three = null;
    const objects = []; // {instance, scene, matrix}
    const layer = {
      id: 'models',
      type: 'custom',
      renderingMode: '3d',
      onAdd(m, gl) {
        three = {
          camera: new THREE.Camera(),
          renderer: new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl, antialias: true }),
        };
        three.renderer.autoClear = false;
      },
      render(gl, args) {
        if (!three || objects.length === 0) return;
        const main = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix);
        for (const o of objects) {
          three.camera.projectionMatrix = main.clone().multiply(o.matrix);
          three.renderer.resetState();
          three.renderer.render(o.scene, three.camera);
        }
      },
    };

    function loadAsset(asset) {
      if (assets.has(asset.id)) return assets.get(asset.id);
      const p = (async () => {
        const dir = new URL(`models/${encodeURIComponent(asset.id)}/`, base);
        const objText = await (await fetch(new URL('model.obj', dir), { credentials: 'same-origin' })).text();
        let colors = {};
        if (asset.has_colors) {
          try {
            const r = await fetch(new URL('model.mtl', dir), { credentials: 'same-origin' });
            if (r.ok) colors = parseMtl(await r.text());
          } catch {
            /* colours are optional */
          }
        }
        const parsed = parseObj(objText);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(parsed.positions, 3));
        geometry.computeVertexNormals();
        return { geometry, groups: parsed.groups, colors };
      })();
      assets.set(asset.id, p);
      p.catch((e) => emit('error', { code: 'MODEL_LOAD_FAILED', message: `${asset.id}: ${e.message}` }));
      return p;
    }

    function buildScene(loaded, style) {
      const scene = new THREE.Scene();
      scene.add(new THREE.AmbientLight(0xffffff, 1.1));
      const sun = new THREE.DirectionalLight(0xffffff, 1.6);
      sun.position.set(0.4, -0.6, 1).normalize();
      scene.add(sun);
      const color = (hex) => new THREE.Color().setRGB(...parseHex(hex).map((v) => v / 255), THREE.SRGBColorSpace);
      if (style === 'source' && loaded.groups.length > 0) {
        for (const g of loaded.groups) {
          const c = loaded.colors[g.material];
          const geo = loaded.geometry.clone();
          geo.setDrawRange(g.start, g.count);
          const mat = new THREE.MeshLambertMaterial({
            color: c ? new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace) : color(theme.raised),
            side: THREE.DoubleSide,
          });
          scene.add(new THREE.Mesh(geo, mat));
        }
      } else {
        scene.add(new THREE.Mesh(loaded.geometry, new THREE.MeshLambertMaterial({ color: color(theme.raised), side: THREE.DoubleSide })));
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(loaded.geometry, 20), new THREE.LineBasicMaterial({ color: color(theme.foreground) }));
        scene.add(edges);
      }
      return scene;
    }

    function matrixFor(inst) {
      const pos = inst.position;
      const mc = maplibregl.MercatorCoordinate.fromLngLat([pos.lon, pos.lat], pos.height_m ?? 0);
      const s = mc.meterInMercatorCoordinateUnits() * (inst.scale ?? 1);
      const heading = ((pos.heading_deg ?? 0) * Math.PI) / 180;
      // Model space: x east, y north, z up (twinlet-geo). Mercator: x east, y south, z up.
      return new THREE.Matrix4()
        .makeTranslation(mc.x, mc.y, mc.z)
        .multiply(new THREE.Matrix4().makeScale(s, -s, s))
        .multiply(new THREE.Matrix4().makeRotationZ(-heading));
    }

    async function set(next) {
      const byId = new Map(next.assets.map((a) => [a.id, a]));
      const built = await Promise.all(
        next.instances.map(async (inst) => {
          const asset = byId.get(inst.model_id);
          if (!asset) return null;
          try {
            const loaded = await loadAsset(asset);
            return { instance: inst, asset, loaded, scene: buildScene(loaded, inst.style || 'theme'), matrix: matrixFor(inst) };
          } catch {
            return null;
          }
        }),
      );
      objects.length = 0;
      for (const b of built) if (b) objects.push(b);
      map.triggerRepaint();
    }

    function restyle() {
      for (const o of objects) o.scene = buildScene(o.loaded, o.instance.style || 'theme');
    }

    return { layer, set, restyle, objects };
  }

  map.addLayer(modelLayer.layer, 'contexts:fill');

  // ---- selection ----------------------------------------------------------------------------------------------
  function applySelection() {
    const bid = selection.kind === 'building' ? selection.id || '' : '';
    for (const id of areas.keys()) {
      const lid = `area:${id}:building-selected`;
      if (map.getLayer(lid)) map.setFilter(lid, ['==', ['get', 'id'], bid]);
    }
    map.setFilter('contexts:selected', ['==', ['get', 'id'], selection.kind === 'context' ? selection.id || '' : '']);
    for (const entry of markers.values()) renderDeviceSelectionOnly(entry);
  }

  function renderDeviceSelectionOnly(entry) {
    entry.parts.root.classList.toggle('tw-selected', selection.kind === 'device' && selection.id === entry.device.id);
  }

  // ---- camera -------------------------------------------------------------------------------------------------
  function camera() {
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lng, zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
  }

  function moveTo(target, animate) {
    return new Promise((resolve) => {
      const opts = { center: [target.lon, target.lat] };
      if (target.zoom !== undefined) opts.zoom = target.zoom;
      if (target.pitch !== undefined) opts.pitch = target.pitch;
      if (target.bearing !== undefined) opts.bearing = target.bearing;
      const same = Math.abs(map.getCenter().lng - target.lon) < 1e-9 && Math.abs(map.getCenter().lat - target.lat) < 1e-9 && (opts.zoom === undefined || Math.abs(map.getZoom() - opts.zoom) < 1e-6);
      if (same && opts.pitch === undefined && opts.bearing === undefined) return resolve();
      map.once('moveend', () => resolve());
      if (animate && !options.reduced_motion) map.easeTo({ ...opts, duration: EASE_MS, easing: (t) => 1 - (1 - t) ** 3 });
      else map.jumpTo(opts);
    });
  }

  map.on('moveend', () => emit('cameraChanged', camera()));
  map.on('zoom', updateStems);
  map.on('pitch', updateStems);

  function boundsFor(p) {
    if (p.device_id) {
      const d = devices.find((x) => x.id === p.device_id);
      if (!d) throw new Error(`no device "${p.device_id}" on the map`);
      const { lat, lon } = d.position;
      return [lon - 0.0006, lat - 0.0004, lon + 0.0006, lat + 0.0004];
    }
    if (p.context_id) {
      const c = contexts.find((x) => x.id === p.context_id);
      if (!c) throw new Error(`no context "${p.context_id}" on the map`);
      return pointsBounds(c.footprint.coordinates[0]);
    }
    if (p.area_id) {
      const a = areas.get(p.area_id);
      if (!a) throw new Error(`no area "${p.area_id}" on the map`);
      return a.area.bbox;
    }
    const assetById = new Map(models.assets.map((a) => [a.id, a]));
    return unionBounds([
      ...[...areas.values()].map((a) => a.area.bbox),
      pointsBounds(devices.map((d) => [d.position.lon, d.position.lat])),
      ...contexts.map((c) => pointsBounds(c.footprint.coordinates[0])),
      ...models.instances.map((i) => modelBounds(i, assetById.get(i.model_id))),
    ]);
  }

  // ---- modes and clicks ---------------------------------------------------------------------------------------
  function setModeState(next) {
    mode = { mode: next.mode, subject_id: next.subject_id ?? null };
    root.classList.toggle('tw-crosshair', mode.mode !== 'navigate');
    if (mode.mode === 'draw_context') {
      map.doubleClickZoom.disable();
      window.addEventListener('keydown', onKey, true);
    } else {
      map.doubleClickZoom.enable();
      window.removeEventListener('keydown', onKey, true);
      draft = [];
      updateDraft();
    }
    if (mode.mode === 'pick_building') window.addEventListener('keydown', onKey, true);
    emit('modeChanged', { mode: mode.mode });
  }

  function updateDraft() {
    const features = draft.map((p) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: {} }));
    if (draft.length > 1) features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: draft.length > 2 ? [...draft, draft[0]] : draft }, properties: {} });
    map.getSource('draft')?.setData({ type: 'FeatureCollection', features });
  }

  function finishDraft() {
    const footprint = closeRing(draft);
    if (!footprint) {
      emit('error', { code: 'CONTEXT_TOO_SMALL', message: 'A context needs at least three distinct corners (and at most 199).' });
      return;
    }
    setModeState({ mode: 'navigate' });
    emit('contextDrawn', { footprint });
  }

  function onKey(ev) {
    if (mode.mode === 'navigate') return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      setModeState({ mode: 'navigate' });
    } else if (ev.key === 'Enter' && mode.mode === 'draw_context') {
      ev.preventDefault();
      finishDraft();
    }
  }

  function buildingLayers() {
    return [...areas.keys()].flatMap((id) => [`area:${id}:building`, `area:${id}:building-roof`]).filter((l) => map.getLayer(l));
  }

  function buildingAt(point) {
    const hits = map.queryRenderedFeatures(point, { layers: buildingLayers() });
    for (const h of hits) {
      const id = h.properties?.id;
      for (const a of areas.values()) {
        const f = a.buildings.get(id);
        if (f) return f;
      }
    }
    return null;
  }

  function modelAt(point) {
    const assetById = new Map(models.assets.map((a) => [a.id, a]));
    let best = null;
    for (const inst of models.instances) {
      const p = map.project([inst.position.lon, inst.position.lat]);
      const b = modelBounds(inst, assetById.get(inst.model_id));
      const q = map.project([b[2], b[3]]);
      const r = Math.max(14, Math.hypot(q.x - p.x, q.y - p.y));
      const d = Math.hypot(point.x - p.x, point.y - p.y);
      if (d <= r && (!best || d < best.d)) best = { d, inst };
    }
    return best?.inst || null;
  }

  function clickAt(point, lngLat) {
    const [lon, lat] = lngLat;
    switch (mode.mode) {
      case 'place_device':
      case 'place_model': {
        const m = mode;
        setModeState({ mode: 'navigate' });
        emit('placed', { mode: m.mode, subject_id: m.subject_id, position: { lat, lon, height_m: 0 } });
        return;
      }
      case 'draw_context':
        draft.push([lon, lat]);
        updateDraft();
        return;
      case 'pick_building': {
        const f = buildingAt(point);
        if (!f) return;
        const footprint = outerFootprint(f.geometry);
        if (!footprint) return;
        setModeState({ mode: 'navigate' });
        emit('buildingPicked', { footprint, height_m: Number(f.properties.h) || 0, name: f.properties.name ?? null });
        return;
      }
      default: {
        const inst = modelAt(point);
        if (inst) return emit('picked', { kind: 'model', id: inst.id, lat, lon });
        const b = buildingAt(point);
        if (b) return emit('picked', { kind: 'building', id: b.properties.id, lat, lon });
        const ctx = map.queryRenderedFeatures(point, { layers: ['contexts:fill', 'contexts:prism', 'contexts:line'] })[0];
        if (ctx) return emit('picked', { kind: 'context', id: ctx.properties.id, lat, lon });
        emit('picked', { kind: 'none', id: null, lat, lon });
      }
    }
  }

  map.on('click', (e) => clickAt(e.point, [e.lngLat.lng, e.lngLat.lat]));
  map.on('dblclick', (e) => {
    if (mode.mode === 'draw_context') {
      e.preventDefault();
      // The double-click's own two clicks added the same corner twice; closeRing drops repeats.
      finishDraft();
    }
  });

  // ---- idle ---------------------------------------------------------------------------------------------------
  async function whenIdle() {
    const deadline = Date.now() + IDLE_TIMEOUT_MS;
    while (pending.size > 0) {
      await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, 250))]);
      if (Date.now() > deadline) return { ok: false };
    }
    if (!(map.loaded() && map.areTilesLoaded() && !map.isMoving())) {
      const idle = new Promise((r) => map.once('idle', r));
      map.triggerRepaint();
      const timedOut = await Promise.race([idle.then(() => false), new Promise((r) => setTimeout(() => r(true), Math.max(0, deadline - Date.now())))]);
      if (timedOut) return { ok: false };
    }
    await nextFrame();
    await nextFrame();
    return { ok: true };
  }

  // ---- calls --------------------------------------------------------------------------------------------------
  const handlers = {
    async setTheme(t) {
      theme = normaliseTheme(t);
      applyTheme();
      return null;
    },
    async setAreas(list) {
      const want = new Map(list.map((a) => [a.id, a]));
      for (const id of [...areas.keys()]) {
        const cur = areas.get(id);
        const next = want.get(id);
        if (!next || next.fetched_at !== cur.area.fetched_at) dropArea(id);
      }
      const loads = [];
      for (const a of list) if (!areas.has(a.id)) loads.push(track(loadArea(a)));
      updateAttribution();
      await Promise.all(loads);
      return null;
    },
    async setDevices(list) {
      setDevices(list);
      return null;
    },
    async setContexts(list) {
      setContexts(list);
      return null;
    },
    async setModels(next) {
      models = next;
      await track(modelLayer.set(next));
      return null;
    },
    async setCamera({ camera: c, animate = true }) {
      await moveTo(c, animate);
      return null;
    },
    async getCamera() {
      return camera();
    },
    async fit(p) {
      const b = boundsFor(p || {});
      if (!b) return camera();
      const w = b[0] === b[2] ? [b[0] - 0.0005, b[1] - 0.0003, b[2] + 0.0005, b[3] + 0.0003] : b;
      const cam = map.cameraForBounds([[w[0], w[1]], [w[2], w[3]]], { padding: 48, maxZoom: 18, pitch: map.getPitch(), bearing: map.getBearing() });
      if (cam) await moveTo({ lat: cam.center.lat, lon: cam.center.lng, zoom: cam.zoom }, true);
      return camera();
    },
    async setSelection(p) {
      selection = { kind: p.kind ?? null, id: p.id ?? null };
      applySelection();
      return null;
    },
    async setMode(p) {
      setModeState(p);
      return null;
    },
    async setOptions(p) {
      if (p.attribution === false && areas.size > 0) throw new Error('The OpenStreetMap attribution cannot be hidden while a map area is shown.');
      Object.assign(options, p);
      root.classList.toggle('tw-nolabels', !options.labels);
      root.classList.toggle('tw-reduced', !!options.reduced_motion);
      updateAttribution();
      return null;
    },
    whenIdle,
  };

  applyCssTheme();
  updateAttribution();

  const view = {
    /** Run one bridge call; resolves with its result, rejects (and emits `error`) on a bad payload. */
    async call(name, payload) {
      const problem = validateCall(name, payload);
      if (problem) {
        emit('error', { code: 'INVALID_PAYLOAD', message: problem });
        throw new Error(problem);
      }
      return handlers[name](payload);
    },
    /** Listen to an event; returns a function that stops listening. `ready` is replayed to late listeners. */
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      if (name === 'ready' && sticky.ready) queueMicrotask(() => fn(sticky.ready));
      return () => listeners.get(name)?.delete(fn);
    },
    /** Tear down (not part of the bridge; for hosts that unmount the view). */
    destroy() {
      window.removeEventListener('keydown', onKey, true);
      map.remove();
      root.remove();
    },
  };
  setTimeout(() => emit('ready', { version: VERSION, webgl: renderer }), 0);
  return view;
}
