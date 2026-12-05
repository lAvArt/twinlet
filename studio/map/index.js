// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The studio's 3D map view: one ES module implementing contracts/viewer/bridge.json.
//
//   const map = await createMapView(element, { dataBase: '/data' });
//   await map.call('setAreas', areas);  map.on('picked', fn);
//
// MapLibre GL JS draws the OpenStreetMap layers (fill-extrusion buildings, roads, water, green) and the contexts;
// a three.js custom layer draws imported models; devices and labels are DOM markers (plain text only: names come
// from devices and are never interpreted as markup). Labels are decluttered every frame the camera moves
// (labels.js: alert > selected > hovered > the rest; full, short value chip, or none). Elements the host lays over
// the map (a toolbar, a legend) can carry `data-map-obstacle` on any element inside the map element's parent, and
// labels keep clear of them; panels floated over the map (`data-map-cover`, anywhere in the page) are kept clear
// of by `fit`. Everything is loaded from this page's own origin: the vendored
// libraries (studio/map/vendor/, see fetch-vendor.sh) and the area/model files under `dataBase`. No glyphs, sprites,
// tiles or fonts are fetched from anywhere, so the studio's `default-src 'self'` policy holds.

import * as maplibregl from './vendor/maplibre-gl.mjs';
import * as THREE from './vendor/three.module.js';
import { DEFAULT_THEME, areaLayers, baseStyle, contextsGeoJSON, contrast, hatchPixels, lightFor, mapPalette, normaliseTheme, paintFor, parseHex, skyFor } from './style.js';
import { declutter, labelPriority, tally } from './labels.js';
import { contextPoints, fitView, modelBounds, outerFootprint, pointsBounds, stemPixels, closeRing } from './geometry.js';
import { parseMtl, parseObj } from './obj.js';
import { clusterScreen, detailSet, fanOffsets, samePosition } from './cluster.js';
import { validateCall } from './validate.js';
import { PITCH_MAX, attachNavigation, clampPitch, navExt, wrapBearing } from './nav.js';

/** Version of this module, reported in the `ready` event. */
export const VERSION = '0.2.0';

const OSM = '© OpenStreetMap contributors';
const LAYER_NAMES = ['buildings', 'roads', 'water', 'green'];
const EASE_MS = 280; // studio motion rule: under 300 ms, ease-out
const IDLE_TIMEOUT_MS = 30000;
const FULL_LABEL_ZOOM = 14; // below this, ordinary labels start as short chips
const BUILDING_KINDS = new Set(['building', 'building-roof', 'building-outline', 'building-selected']);
// Many devices: above DENSE_MIN, devices far out are GPU dots with cluster chips, and full DOM
// markers appear only from DETAIL_ZOOM, for at most MAX_DOM devices in view (nearest the middle first).
const DENSE_MIN = 20;
const DETAIL_ZOOM = 14.5;
// fit: a margin (labels are measured on top of it) and the credit line below; zoom limits; smallest extent (m).
const FIT_PADDING = { top: 40, right: 40, bottom: 48, left: 40 };
const DEVICE_LABEL_BOX = { left: 90, right: 90, up: 56, down: 4 }; // a device's marker and label, when not drawn
const FIT_MIN_ZOOM = 2;
const FIT_MAX_ZOOM = 18.5;
const DEVICE_SPAN_M = 300;
const MIN_SPAN_M = 60;
const MARKER_ANCHORS = new WeakMap(); // marker -> its anchor ('bottom', 'bottom-left', …), for labelBox
const REFIT_MS = 4000; // how long after a fit (unless the map is moved) a resize of the map frames it again
const MAX_DOM = 150;
const CLUSTER_PX = 42;
const rgba = (hex, a) => `rgba(${parseHex(hex).join(', ')}, ${a})`;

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
  const motionQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const options = {
    labels: true,
    attribution: true,
    reduced_motion: !!motionQuery?.matches,
    max_fps: 30,
  };
  // Layer visibility (not in the bridge yet: docs/design/10-requests-UI2.md; exposed as view.ext.setLayers).
  const layers = { buildings: true, contexts: true };
  let hovered = null; // device id under the pointer
  let navBusy = false; // a person is dragging, scrolling or the camera is gliding (nav.js)
  let stopNav = () => {}; // ends a glide or hold (set once nav.js is attached): a studio camera move wins
  const stats = { layouts: 0, totalMs: 0, last: null };
  const listeners = new Map();
  const pending = new Set();
  const sticky = {};
  let draft = [];

  // ---- DOM ----------------------------------------------------------------------------------------------------
  while (element.firstChild) element.removeChild(element.firstChild);
  const root = el('div', 'tw-map');
  const canvasHost = el('div', 'tw-canvas');
  const vignette = el('div', 'tw-vignette'); // soft darkening toward the edges: the ground reads as a surface
  const tooltip = el('div', 'tw-tooltip');
  tooltip.hidden = true;
  tooltip.setAttribute('role', 'tooltip');
  const attribution = el('div', 'tw-attribution');
  attribution.setAttribute('role', 'contentinfo');
  root.append(canvasHost, vignette, tooltip, attribution);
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
    maxPitch: PITCH_MAX,
    attributionControl: false,
    // Navigation is nav.js's (Pan / Orbit modes, touchpad detection, touch, keys): MapLibre's own handlers are off,
    // except the double-click zoom.
    dragPan: false,
    dragRotate: false,
    scrollZoom: false,
    boxZoom: false,
    keyboard: false,
    touchZoomRotate: false,
    touchPitch: false,
    fadeDuration: 0,
    // Never ask for the discrete GPU (hybrid laptops; see docs/design/01-architecture.md § GPU).
    canvasContextAttributes: { antialias: true, preserveDrawingBuffer: true, powerPreference: 'low-power' },
  });
  await new Promise((resolve, reject) => {
    map.once('load', resolve);
    map.once('error', (e) => reject(e.error || new Error('map failed to load')));
  });
  map.on('error', (e) => emit('error', { code: 'MAP_ERROR', message: String(e?.error?.message || e?.error || 'map error') }));
  map.addImage('tw-hatch', hatchPixels(theme));

  // ---- theme --------------------------------------------------------------------------------------------------
  function applyCssTheme() {
    const s = root.style;
    const set = (k, v) => v !== undefined && s.setProperty(k, v);
    const p = mapPalette(theme);
    set('--tw-bg', p.ground);
    set('--tw-surface', p.labelBg);
    set('--tw-line', theme.line);
    set('--tw-fg', p.labelFg);
    set('--tw-muted', p.labelMuted);
    set('--tw-accent', p.accent);
    set('--tw-on-accent', theme.on_accent);
    set('--tw-bad', p.bad);
    set('--tw-glow', rgba(p.accent, p.glow * 0.75));
    set('--tw-glow-bad', rgba(p.bad, p.glow * 0.8));
    set('--tw-on-bad', contrast('#000000', p.bad) >= contrast('#ffffff', p.bad) ? '#000000' : '#ffffff');
    set('--tw-vignette', rgba(p.vignette, p.vignetteAlpha));
    set('--tw-label-bg', rgba(p.labelBg, 0.94));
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
    map.setSky(skyFor(theme));
    map.setLight(lightFor(theme));
    const hatch = hatchPixels(theme);
    if (map.hasImage('tw-hatch')) map.updateImage('tw-hatch', hatch);
    else map.addImage('tw-hatch', hatch);
    modelLayer.restyle();
    measureAll();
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
    for (const spec of areaLayers(area.id, theme)) {
      if (BUILDING_KINDS.has(spec.metadata.kind) && !layers.buildings) spec.layout = { ...(spec.layout || {}), visibility: 'none' };
      map.addLayer(spec, before);
    }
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
  const markers = new Map(); // id -> {marker, parts, device, size: {full, short, mark}, stemPx}

  function deviceElement(id) {
    const root = el('div', 'tw-device');
    const label = el('div', 'tw-label');
    const name = el('span', 'tw-name');
    const badge = el('span', 'tw-badge');
    label.append(name, badge);
    const mark = el('div', 'tw-mark');
    const glyph = el('span', 'tw-glyph');
    const ring = el('div', 'tw-ring');
    mark.append(glyph, ring);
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
    // Hovering a marker discloses its full label (priority "hovered") and lifts it above its neighbours.
    root.addEventListener('mouseenter', () => { hovered = id; scheduleLayout(); });
    root.addEventListener('mouseleave', () => { if (hovered === id) { hovered = null; scheduleLayout(); } });
    return { host, root, label, name, badge, mark, glyph, ring, stem };
  }

  const isSelected = (kind, id) => selection.kind === kind && selection.id === id;
  // Devices to stand out (the members of the selected context): the rest are dimmed. null = no highlight.
  let highlight = null;

  function renderDevice(entry, prev) {
    const d = entry.device;
    const p = entry.parts;
    const textChanged = !prev || prev.name !== d.name || prev.badge !== d.badge || prev.simulated !== d.simulated || prev.state !== d.state || prev.status !== d.status;
    p.name.textContent = d.name;
    p.badge.textContent = d.badge ?? '';
    p.badge.hidden = !d.badge;
    // Glyph inside the marker: "!" for an alert, "s" for a simulated device; text nodes only.
    p.glyph.textContent = d.state === 'triggered' ? '!' : d.simulated ? 's' : '';
    const cls = ['tw-device', `tw-${d.status}`, `tw-l-${entry.mode || 'full'}`];
    if (d.simulated) cls.push('tw-sim');
    if (d.state === 'triggered') cls.push('tw-triggered');
    if (isSelected('device', d.id)) cls.push('tw-selected');
    if (hovered === d.id) cls.push('tw-hover');
    if (highlight) cls.push(highlight.has(d.id) ? 'tw-member' : 'tw-dimmed');
    p.root.className = cls.join(' ');
    p.root.title = `${d.name}${d.badge ? ' · ' + d.badge : ''} (${d.state === 'triggered' ? 'alert, ' : ''}${d.status}${d.simulated ? ', simulated' : ''})`;
    entry.marker.setLngLat([d.position.lon, d.position.lat]);
    // Fresh telemetry: a short flash of the value only (no moving ring: rings are for alerts). Off under reduced motion.
    if (d.pulse && !options.reduced_motion) {
      p.badge.classList.remove('tw-fresh');
      void p.badge.offsetWidth; // restart the animation
      p.badge.classList.add('tw-fresh');
    }
    if (textChanged) entry.size = null;
  }

  function updateStems() {
    const zoom = map.getZoom();
    const pitch = map.getPitch();
    for (const entry of markers.values()) {
      const h = stemPixels(entry.device.position.height_m ?? 0, entry.device.position.lat, zoom, pitch);
      entry.stemPx = Math.min(400, Math.round(h));
      entry.parts.stem.style.height = `${entry.stemPx}px`;
    }
  }

  // Level of detail: which devices get a DOM marker, which are GPU dots, and the cluster chips over the dots.
  let heat = null; // Map(id -> 0..1) while the heat layer is on
  let lodState = { dense: false, detail: true, dom: 0, dots: 0, clusters: 0, clustered: 0 };
  const chips = []; // pooled cluster chips: {host, node, marker, ids}

  function ensureMarker(d) {
    let entry = markers.get(d.id);
    const prev = entry?.device;
    if (!entry) {
      const parts = deviceElement(d.id);
      const marker = new maplibregl.Marker({ element: parts.host, anchor: 'bottom' }).setLngLat([d.position.lon, d.position.lat]).addTo(map);
      MARKER_ANCHORS.set(marker, 'bottom');
      entry = { marker, parts, device: d, size: null, stemPx: 0, mode: 'full', offset: [0, 0] };
      markers.set(d.id, entry);
    }
    entry.device = d;
    if (prev !== d) renderDevice(entry, prev);
  }

  function dropMarker(id) {
    const entry = markers.get(id);
    if (!entry) return;
    entry.marker.remove();
    markers.delete(id);
    if (hovered === id) hovered = null;
  }

  function devicesGeoJSON(dots) {
    return {
      type: 'FeatureCollection',
      features: devices.map((d) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [d.position.lon, d.position.lat] },
        properties: { id: d.id, state: d.state || 'normal', status: d.status, heat: heat?.has(d.id) ? heat.get(d.id) : -1, dot: dots.has(d.id) },
      })),
    };
  }

  function chipFor(i) {
    if (chips[i]) return chips[i];
    const node = el('button', 'tw-cluster');
    node.type = 'button';
    const host = el('div', 'tw-marker-host');
    host.appendChild(node);
    const chip = { host, node, marker: new maplibregl.Marker({ element: host, anchor: 'center' }), ids: [], on: false };
    node.addEventListener('click', (ev) => {
      ev.stopPropagation();
      zoomIntoCluster(chip.ids);
    });
    chips[i] = chip;
    return chip;
  }

  /** A click on a cluster: zoom to its devices (to the detail zoom when they share a place). */
  function zoomIntoCluster(ids) {
    const pts = devices.filter((d) => ids.includes(d.id)).map((d) => [d.position.lon, d.position.lat]);
    if (!pts.length) return;
    const b = pointsBounds(pts);
    const tiny = Math.abs(b[2] - b[0]) < 0.0015 && Math.abs(b[3] - b[1]) < 0.001;
    if (tiny) {
      moveTo({ lon: (b[0] + b[2]) / 2, lat: (b[1] + b[3]) / 2, zoom: Math.max(DETAIL_ZOOM + 1.5, map.getZoom() + 2) }, true);
      return;
    }
    const cam = map.cameraForBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 80, maxZoom: DETAIL_ZOOM + 1, pitch: map.getPitch(), bearing: map.getBearing() });
    if (cam) moveTo({ lat: cam.center.lat, lon: cam.center.lng, zoom: Math.max(cam.zoom, map.getZoom() + 1) }, true);
  }

  function renderClusters(list) {
    list.forEach((c, i) => {
      const chip = chipFor(i);
      chip.ids = c.ids;
      const ll = map.unproject([c.x, c.y]);
      chip.marker.setLngLat(ll);
      if (!chip.on) { chip.marker.addTo(map); chip.on = true; }
      chip.node.textContent = String(c.ids.length);
      chip.node.className = `tw-cluster${c.alerts ? ' tw-triggered' : ''}${c.ids.length >= 10 ? ' tw-big' : ''}`;
      const names = c.ids.slice(0, 4).map((id) => devices.find((d) => d.id === id)?.name || id).join(', ');
      chip.node.title = `${c.ids.length} devices${c.alerts ? `, ${c.alerts} in alert` : ''}: ${names}${c.ids.length > 4 ? ', …' : ''}. Click to zoom in.`;
      chip.node.setAttribute('aria-label', chip.node.title);
      chip.x = c.x;
      chip.y = c.y;
    });
    for (let i = list.length; i < chips.length; i++) {
      if (chips[i].on) { chips[i].marker.remove(); chips[i].on = false; }
      chips[i].ids = [];
    }
  }

  function applyLod() {
    const w = root.clientWidth;
    const h = root.clientHeight;
    const dense = devices.length > DENSE_MIN;
    const zoom = map.getZoom();
    const detail = !dense || zoom >= DETAIL_ZOOM;
    let dom;
    const dots = new Set();
    let clusters = [];
    const selId = selection.kind === 'device' ? selection.id : null;
    if (!dense) {
      dom = new Set(devices.map((d) => d.id));
    } else {
      const proj = devices.map((d) => {
        const p = map.project([d.position.lon, d.position.lat]);
        return { id: d.id, x: p.x, y: p.y, alert: d.state === 'triggered' };
      });
      if (detail) {
        dom = new Set(detailSet(proj, w, h, MAX_DOM));
        for (const d of devices) if (!dom.has(d.id)) dots.add(d.id);
      } else {
        dom = new Set();
        const inView = proj.filter((p) => p.x > -60 && p.x < w + 60 && p.y > -60 && p.y < h + 60 && p.id !== selId);
        // With the heat layer on, every device is its own coloured dot (a chip would hide the values).
        clusters = heat ? inView.map((p) => ({ ids: [p.id], x: p.x, y: p.y, alerts: p.alert ? 1 : 0 })) : clusterScreen(inView, CLUSTER_PX);
        for (const c of clusters) if (c.ids.length === 1) dots.add(c.ids[0]);
        const seen = new Set(inView.map((p) => p.id));
        for (const d of devices) if (!seen.has(d.id) && d.id !== selId) dots.add(d.id);
      }
      if (selId && devices.some((d) => d.id === selId)) { dom.add(selId); dots.delete(selId); }
    }
    for (const d of devices) if (dom.has(d.id)) ensureMarker(d);
    for (const id of [...markers.keys()]) if (!dom.has(id)) dropMarker(id);
    // Devices that share one position are fanned out on a ring so each marker can be seen and clicked.
    const offsets = new Map();
    for (const g of samePosition(devices.filter((d) => dom.has(d.id)))) fanOffsets(g.length).forEach((o, i) => offsets.set(g[i], o));
    for (const [id, e] of markers) {
      const o = offsets.get(id) || [0, 0];
      if (e.offset[0] !== o[0] || e.offset[1] !== o[1]) { e.offset = o; e.marker.setOffset(o); }
    }
    const shown = clusters.filter((c) => c.ids.length > 1);
    renderClusters(shown);
    map.getSource('devices')?.setData(devicesGeoJSON(dots));
    lodState = { dense, detail, dom: markers.size, dots: dots.size, clusters: shown.length, clustered: shown.reduce((n, c) => n + c.ids.length, 0) };
    updateStems();
    measureAll();
  }

  let lodQueued = false;
  function scheduleLod() {
    if (lodQueued) return;
    lodQueued = true;
    requestAnimationFrame(() => { lodQueued = false; applyLod(); });
  }

  function setDevices(list) {
    devices = list;
    applyLod();
  }

  // ---- contexts -----------------------------------------------------------------------------------------------
  const contextLabels = new Map(); // id -> {node, marker, context, size, mode}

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
        entry = { node, host, marker: new maplibregl.Marker({ element: host, anchor: 'bottom-left', offset: [4, -2] }), size: null, mode: 'full' };
        MARKER_ANCHORS.set(entry.marker, 'bottom-left');
        contextLabels.set(c.id, entry);
        entry.marker.setLngLat(labelPoint(c.footprint.coordinates[0])).addTo(map);
      }
      const prev = entry.context;
      entry.context = c;
      if (!prev || prev.name !== c.name || prev.badge !== c.badge || prev.state !== c.state) {
        const node = entry.node;
        while (node.firstChild) node.removeChild(node.firstChild);
        if (c.state === 'triggered') node.appendChild(el('span', 'tw-alert', '!'));
        node.appendChild(el('span', 'tw-name', c.name));
        if (c.badge) node.appendChild(el('span', 'tw-badge', c.badge));
        entry.size = null;
      }
      paintContextLabel(entry);
      entry.marker.setLngLat(labelPoint(c.footprint.coordinates[0]));
    }
    for (const [id, entry] of contextLabels) {
      if (!seen.has(id)) {
        entry.marker.remove();
        contextLabels.delete(id);
      }
    }
    measureAll();
  }

  function paintContextLabel(entry) {
    const c = entry.context;
    const cls = ['tw-context-label', `tw-l-${entry.mode}`];
    if (c.state === 'triggered') cls.push('tw-triggered');
    if (isSelected('context', c.id)) cls.push('tw-selected');
    entry.node.className = cls.join(' ');
  }

  // ---- label layout -------------------------------------------------------------------------------------------
  let layoutQueued = false;
  let obstacleCache = null;

  function scheduleLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    requestAnimationFrame(() => {
      layoutQueued = false;
      layout();
    });
  }

  function setLabelMode(node, m) {
    node.classList.remove('tw-l-full', 'tw-l-short', 'tw-l-none');
    node.classList.add(`tw-l-${m}`);
  }

  /** Measures every label whose text changed, in its full and short forms (two batched layout reads). */
  function measureAll() {
    const todo = [
      ...[...markers.values()].filter((e) => !e.size).map((e) => ({ e, node: e.parts.root, label: e.parts.label })),
      ...[...contextLabels.values()].filter((e) => !e.size).map((e) => ({ e, node: e.node, label: e.node })),
    ];
    if (todo.length) {
      for (const x of todo) setLabelMode(x.node, 'full');
      for (const x of todo) x.full = [x.label.offsetWidth, x.label.offsetHeight];
      for (const x of todo) setLabelMode(x.node, 'short');
      for (const x of todo) x.short = [x.label.offsetWidth, x.label.offsetHeight];
      for (const x of todo) {
        x.e.size = { full: x.full, short: x.short[0] && x.short[0] < x.full[0] ? x.short : null, mark: x.e.parts ? x.e.parts.mark.offsetHeight || 14 : 0 };
        setLabelMode(x.node, x.e.mode || 'full');
      }
    }
    scheduleLayout();
  }

  function obstacles() {
    if (obstacleCache) return obstacleCache;
    const base = root.getBoundingClientRect();
    const list = [attribution, ...(element.parentElement ? element.parentElement.querySelectorAll('[data-map-obstacle]') : [])];
    obstacleCache = list
      .filter((n) => n && n.offsetParent !== null && !n.hidden)
      .map((n) => n.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({ x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height }));
    return obstacleCache;
  }

  function layout() {
    const t0 = performance.now();
    const w = root.clientWidth;
    const h = root.clientHeight;
    const items = [];
    // Markers are obstacles too: a label never covers another device's marker, so every marker stays visible and
    // can be pointed at (its own label sits 3 px above it, clear of its own box).
    const marks = [];
    for (const e of markers.values()) {
      if (!e.size) continue;
      const d = e.device;
      const p0 = map.project([d.position.lon, d.position.lat]);
      const p = { x: p0.x + e.offset[0], y: p0.y + e.offset[1] };
      const mh = e.size.mark || 14;
      if (p.x > -20 && p.x < w + 20 && p.y > -20) marks.push({ x: p.x - mh / 2 - 1, y: p.y - e.stemPx - mh + 1, w: mh + 2, h: mh });
      items.push({ id: `d:${d.id}`, x: p.x, y: p.y - e.stemPx - e.size.mark - 3, full: e.size.full, short: e.size.short,
        priority: labelPriority({ alert: d.state === 'triggered', selected: isSelected('device', d.id), hovered: hovered === d.id }) });
    }
    for (const c of chips) {
      if (!c.on) continue;
      const p = map.project(c.marker.getLngLat());
      marks.push({ x: p.x - 16, y: p.y - 16, w: 32, h: 32 });
    }
    if (layers.contexts) {
      for (const e of contextLabels.values()) {
        if (!e.size) continue;
        const pt = labelPoint(e.context.footprint.coordinates[0]);
        const p = map.project(pt);
        items.push({ id: `c:${e.context.id}`, x: p.x + 4, y: p.y - 2, full: e.size.full, short: e.size.short, place: 'right',
          priority: labelPriority({ kind: 'context', alert: e.context.state === 'triggered', selected: isSelected('context', e.context.id) }) });
      }
    }
    const result = declutter(items, { width: w, height: h, zoom: map.getZoom(), fullZoom: FULL_LABEL_ZOOM, obstacles: [...obstacles(), ...marks] });
    for (const e of markers.values()) {
      const m = result.get(`d:${e.device.id}`) || 'full';
      if (m !== e.mode) { e.mode = m; setLabelMode(e.parts.root, m); }
      const lift = e.device.state === 'triggered' ? 3 : isSelected('device', e.device.id) || hovered === e.device.id ? 4 : m === 'full' ? 2 : 1;
      e.parts.root.classList.toggle('tw-hover', hovered === e.device.id);
      e.parts.host.style.zIndex = String(lift);
    }
    for (const e of contextLabels.values()) {
      const m = layers.contexts ? result.get(`c:${e.context.id}`) || 'full' : 'none';
      if (m !== e.mode) { e.mode = m; paintContextLabel(e); }
    }
    stats.layouts++;
    stats.totalMs += performance.now() - t0;
    stats.last = tally(result);
  }

  // ---- adaptive render resolution ---------------------------------------------------------------------------
  // On a big, high-density canvas (e.g. 1080p at 2x = 8 MP) an integrated GPU is fill-rate bound: measured 57 fps at
  // 2x, 88 at 1.5x, 111 at 1x with identical main-thread cost. So while the camera moves the canvas renders at a
  // lower pixel ratio, and returns to full sharpness once it has been still for a moment. Small canvases (under
  // ~3.5 MP) are left alone. Label layout is in CSS pixels, so it is unaffected.
  const FULL_DPR = () => window.devicePixelRatio || 1;
  const MOVE_DPR = 1.15;
  const BIG_CANVAS_PX = 3.5e6;
  let dprLow = false;
  let dprTimer = 0;
  function setDpr(low) {
    if (low === dprLow) return;
    dprLow = low;
    map.setPixelRatio(low ? MOVE_DPR : FULL_DPR());
  }
  function bigCanvas() {
    const dpr = FULL_DPR();
    return dpr > MOVE_DPR && element.clientWidth * element.clientHeight * dpr * dpr > BIG_CANVAS_PX;
  }
  map.on('movestart', () => {
    clearTimeout(dprTimer);
    if (bigCanvas()) setDpr(true);
  });
  map.on('moveend', () => {
    clearTimeout(dprTimer);
    if (dprLow) dprTimer = setTimeout(() => setDpr(false), 180);
  });

  map.on('move', scheduleLayout);
  map.on('moveend', () => { if (devices.length > DENSE_MIN && !navBusy) scheduleLod(); });
  map.on('resize', () => { obstacleCache = null; scheduleLayout(); if (devices.length > DENSE_MIN) scheduleLod(); });
  if (typeof ResizeObserver === 'function' && element.parentElement) new ResizeObserver(() => { obstacleCache = null; scheduleLayout(); }).observe(element.parentElement);

  // ---- hover summary for contexts -----------------------------------------------------------------------------
  let hoverQueued = null;
  function contextAtPoint(point) {
    if (!layers.contexts) return null;
    const hit = map.queryRenderedFeatures(point, { layers: ['contexts:fill', 'contexts:prism', 'contexts:line'] })[0];
    return hit ? contexts.find((c) => c.id === hit.properties.id) || null : null;
  }
  function dotAtPoint(point) {
    if (!map.getLayer('devices:dots')) return null;
    const hit = map.queryRenderedFeatures([[point.x - 6, point.y - 6], [point.x + 6, point.y + 6]], { layers: ['devices:dots'] })[0];
    return hit ? devices.find((d) => d.id === hit.properties.id) || null : null;
  }
  function showDeviceTooltip(d, point) {
    while (tooltip.firstChild) tooltip.removeChild(tooltip.firstChild);
    const head = el('div', 'tw-tip-head');
    head.append(el('span', `tw-tip-state tw-${d.state === 'triggered' ? 'triggered' : 'ok'}`, d.state === 'triggered' ? '!' : '•'), el('span', 'tw-tip-name', d.name));
    tooltip.appendChild(head);
    if (d.badge) tooltip.appendChild(el('div', 'tw-tip-badge', d.badge));
    tooltip.className = `tw-tooltip${d.state === 'triggered' ? ' tw-triggered' : ''}`;
    tooltip.hidden = false;
    const x = Math.min(point.x + 14, root.clientWidth - tooltip.offsetWidth - 6);
    const y = Math.max(6, point.y - tooltip.offsetHeight - 10);
    tooltip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }
  function showTooltip(c, point) {
    if (!c) { tooltip.hidden = true; return; }
    while (tooltip.firstChild) tooltip.removeChild(tooltip.firstChild);
    const head = el('div', 'tw-tip-head');
    head.append(el('span', `tw-tip-state tw-${c.state}`, c.state === 'triggered' ? '!' : c.state === 'ok' ? '✓' : '–'), el('span', 'tw-tip-name', c.name));
    tooltip.appendChild(head);
    if (c.badge) tooltip.appendChild(el('div', 'tw-tip-badge', c.badge));
    tooltip.className = `tw-tooltip${c.state === 'triggered' ? ' tw-triggered' : ''}`;
    tooltip.hidden = false;
    const x = Math.min(point.x + 14, root.clientWidth - tooltip.offsetWidth - 6);
    const y = Math.max(6, point.y - tooltip.offsetHeight - 10);
    tooltip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }
  map.on('mousemove', (e) => {
    if (mode.mode === 'draw_context') { updateDraft([e.lngLat.lng, e.lngLat.lat]); return; }
    if (hoverQueued) { hoverQueued = e.point; return; }
    hoverQueued = e.point;
    requestAnimationFrame(() => {
      const pt = hoverQueued;
      hoverQueued = null;
      if (mode.mode !== 'navigate' || map.isMoving() || navBusy) return showTooltip(null);
      const dot = dotAtPoint(pt);
      if (dot) return showDeviceTooltip(dot, pt);
      showTooltip(contextAtPoint(pt), pt);
    });
  });
  map.on('mouseout', () => showTooltip(null));
  map.on('movestart', () => showTooltip(null));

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
    const cid = ['==', ['get', 'id'], selection.kind === 'context' ? selection.id || '' : ''];
    map.setFilter('contexts:selected', cid);
    map.setFilter('contexts:selected-glow', cid);
    for (const entry of markers.values()) entry.parts.root.classList.toggle('tw-selected', isSelected('device', entry.device.id));
    for (const entry of contextLabels.values()) paintContextLabel(entry);
    scheduleLayout();
  }

  /**
   * The camera eases to a newly selected device when it is outside the middle of the view, keeping zoom, tilt and
   * heading so the surroundings stay recognisable (zooming in only from very far out). Instant under reduced motion.
   */
  function revealSelection() {
    if (selection.kind !== 'device') return;
    const d = devices.find((x) => x.id === selection.id);
    if (!d) return;
    const p = map.project([d.position.lon, d.position.lat]);
    const w = root.clientWidth;
    const h = root.clientHeight;
    const inside = p.x > w * 0.18 && p.x < w * 0.82 && p.y > h * 0.2 && p.y < h * 0.85;
    if (inside) return;
    const target = { lat: d.position.lat, lon: d.position.lon };
    if (map.getZoom() < 13) target.zoom = 15.5;
    moveTo(target, true);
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
      stopNav(); // a glide's next frame would cut this move short (jumpTo stops an ease)
      map.once('moveend', () => resolve());
      if (animate && !options.reduced_motion) map.easeTo({ ...opts, duration: EASE_MS, easing: (t) => 1 - (1 - t) ** 3 });
      else map.jumpTo(opts);
    });
  }

  // cameraChanged on move end; while a person drags, scrolls or glides, about seven times a second (the compass
  // follows) and once more when everything comes to rest.
  let lastCameraEmit = 0;
  map.on('moveend', () => {
    const now = performance.now();
    if (navBusy && now - lastCameraEmit < 150) return;
    lastCameraEmit = now;
    emit('cameraChanged', camera());
  });

  // A fit is often asked for together with a layout change (selecting opens the inspector, which
  // narrows the map; the rail collapses): while the map's box keeps changing after a fit, and nobody has moved the
  // map since, frame the same thing again for the new size. The map's box is watched directly (MapLibre's own
  // resize observation can come a second later), and MapLibre is told at once.
  let lastFit = null;
  map.on('movestart', (e) => { if (e.originalEvent) lastFit = null; });
  let boxSize = [root.clientWidth, root.clientHeight];
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      const now = [root.clientWidth, root.clientHeight];
      if (now[0] === boxSize[0] && now[1] === boxSize[1]) return;
      boxSize = now;
      if (!(now[0] > 0 && now[1] > 0)) return;
      map.resize();
      if (!lastFit || performance.now() - lastFit.at > REFIT_MS) return;
      let cam = null;
      try { cam = frameCamera(lastFit.p); } catch { lastFit = null; }
      // Stop the fit's own ease first: it would otherwise finish at the framing for the old size.
      if (cam) { map.stop(); map.jumpTo({ center: [cam.lon, cam.lat], zoom: cam.zoom }); }
    }).observe(root);
  }
  map.on('zoom', updateStems);
  map.on('pitch', updateStems);

  // ---- navigation (nav.js) ------------------------------------------------------------------------------------
  // Pan / Orbit modes, mouse wheel vs touchpad, pinch, touch, keys and glides are nav.js's; it moves the camera
  // through this adapter. Input is gathered and applied once per frame: turn and tilt, a zoom around a point, a pan.
  const navPending = { dx: 0, dy: 0, bearing: 0, pitch: 0, zoom: 0, at: null, ev: null, queued: false };
  function navQueue(ev) {
    lastFit = null; // the person moved the map: a later resize no longer re-frames it
    if (ev) navPending.ev = ev;
    if (navPending.queued) return;
    navPending.queued = true;
    requestAnimationFrame(navFlush);
  }
  function navFlush() {
    const p = navPending;
    p.queued = false;
    const data = p.ev ? { originalEvent: p.ev } : undefined;
    p.ev = null;
    if (p.bearing || p.pitch) {
      const next = { bearing: wrapBearing(map.getBearing() + p.bearing), pitch: clampPitch(map.getPitch() + p.pitch) };
      p.bearing = 0;
      p.pitch = 0;
      map.jumpTo(next, data);
    }
    if (p.zoom) {
      const z = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), map.getZoom() + p.zoom));
      const at = p.at;
      p.zoom = 0;
      p.at = null;
      // Zoom around the pointer: the ground under it stays under it (a point in the sky zooms around the middle).
      const ll = at ? map.unproject([at.x, at.y]) : null;
      map.jumpTo({ zoom: z }, data);
      if (ll) {
        const q = map.project(ll);
        const sx = q.x - at.x;
        const sy = q.y - at.y;
        if (Number.isFinite(sx) && Number.isFinite(sy) && Math.abs(sx) + Math.abs(sy) < 2 * (root.clientWidth + root.clientHeight)) { p.dx += sx; p.dy += sy; }
      }
    }
    if (p.dx || p.dy) {
      const c = map.project(map.getCenter());
      const next = map.unproject([c.x + p.dx, c.y + p.dy]);
      p.dx = 0;
      p.dy = 0;
      map.jumpTo({ center: next }, data);
    }
  }
  const nav = attachNavigation(element, {
    panBy(dx, dy, ev) { navPending.dx += dx; navPending.dy += dy; navQueue(ev); },
    orbitBy(b, p, ev) { navPending.bearing += b; navPending.pitch += p; navQueue(ev); },
    zoomAt(dz, x, y, ev) { navPending.zoom += dz; navPending.at = { x, y }; navQueue(ev); },
    canOrbit: () => true,
    begin() { navBusy = true; showTooltip(null); },
    end() {
      navBusy = false;
      // After the last queued frame: the camera at rest, then the level of detail for it.
      requestAnimationFrame(() => {
        if (navBusy) return;
        emit('cameraChanged', camera());
        if (devices.length > DENSE_MIN) scheduleLod();
      });
    },
  }, {
    reducedMotion: () => !!options.reduced_motion,
    ignore: (t) => !!t?.closest?.('input, textarea, select'),
    onHome: () => { handlers.fit({ all: true }).catch(() => {}); },
  });
  stopNav = () => {
    nav.stop();
    Object.assign(navPending, { dx: 0, dy: 0, bearing: 0, pitch: 0, zoom: 0, at: null, ev: null });
  };
  // One tab stop for the map: the host element (it takes the keys); MapLibre's canvas is not another one.
  map.getCanvas().setAttribute('tabindex', '-1');

  /**
   * Members of a context, as far as the view knows: the bridge's ViewContext has no member list, so they are the
   * devices the host highlights for the selected context (ext.setHighlight; the studio selects before it fits).
   * Devices inside the outline are framed with it anyway.
   */
  function isMember(contextId, deviceId) {
    return !!highlight && selection.kind === 'context' && selection.id === contextId && highlight.has(deviceId);
  }

  /**
   * What `fit` frames, as [lon, lat, heightM, labelBox] points: a device with ~300 m of street around it, a
   * context's outline (at its top), its members and its label, an area's box, or everything (geometry.js fitView).
   */
  function framePoints(p) {
    const devicePoint = (d) => [d.position.lon, d.position.lat, d.position.height_m || 0, labelBox(markers.get(d.id)?.marker, DEVICE_LABEL_BOX)];
    if (p.device_id) {
      const d = devices.find((x) => x.id === p.device_id);
      if (!d) throw new Error(`no device "${p.device_id}" on the map`);
      return { points: [devicePoint(d)], minSpanM: DEVICE_SPAN_M };
    }
    if (p.context_id) {
      const c = contexts.find((x) => x.id === p.context_id);
      if (!c) throw new Error(`no context "${p.context_id}" on the map`);
      const points = contextPoints(c, []).concat(devices.filter((d) => isMember(c.id, d.id)).map(devicePoint), contextLabelPoint(c));
      return { points, minSpanM: MIN_SPAN_M };
    }
    const box = (b) => (b ? [[b[0], b[1]], [b[2], b[3]]] : []);
    if (p.area_id) {
      const a = areas.get(p.area_id);
      if (!a) throw new Error(`no area "${p.area_id}" on the map`);
      return { points: box(a.area.bbox), minSpanM: MIN_SPAN_M };
    }
    const assetById = new Map(models.assets.map((a) => [a.id, a]));
    return {
      points: [
        ...[...areas.values()].flatMap((a) => box(a.area.bbox)),
        ...devices.map((d) => [d.position.lon, d.position.lat, d.position.height_m || 0]),
        ...contexts.flatMap((c) => contextPoints(c, []).concat(contextLabelPoint(c))),
        ...models.instances.flatMap((i) => box(modelBounds(i, assetById.get(i.model_id)))),
      ],
      minSpanM: MIN_SPAN_M,
    };
  }

  /** A context's label hangs up and to the right of its northernmost corner: that corner with the label's box. */
  function contextLabelPoint(c) {
    const entry = contextLabels.get(c.id);
    const ring = c.footprint?.coordinates?.[0] || [];
    if (!entry || !ring.length) return [];
    // At least the full label's width: the selected label is always drawn in full, whatever the zoom.
    const est = { left: 0, right: Math.min(320, 7 * (String(c.name || '').length + String(c.badge || '').length) + 40), up: 28, down: 0 };
    const box = labelBox(entry.marker, est);
    const at = labelPoint(ring);
    return [[at[0], at[1], 0, { ...box, right: Math.max(box.right, est.right), up: Math.max(box.up, est.up) }]];
  }

  /**
   * Screen pixels a DOM marker (a label) draws around its anchor, measured now: labels keep their pixel size while
   * the map zooms. The anchor is read from the marker's own box (its `anchor` and offset), not from the map's
   * projection, so the measure holds even when the markers have not caught up with a resize yet. `fallback` when
   * the marker is not drawn (clustered, hidden, or no layout yet).
   */
  function labelBox(marker, fallback) {
    const host = marker?.getElement();
    if (!host || !host.isConnected || !(root.clientWidth > 0)) return fallback;
    const hb = host.getBoundingClientRect();
    if (!hb.width && !hb.height) return fallback;
    let r = null;
    for (const n of [host, ...host.querySelectorAll('*')]) {
      const q = n.getBoundingClientRect();
      if (!q.width || !q.height) continue;
      r = r ? { left: Math.min(r.left, q.left), top: Math.min(r.top, q.top), right: Math.max(r.right, q.right), bottom: Math.max(r.bottom, q.bottom) } : { left: q.left, top: q.top, right: q.right, bottom: q.bottom };
    }
    if (!r) return fallback;
    const anchor = MARKER_ANCHORS.get(marker) || 'center';
    const off = marker.getOffset();
    const x = (anchor.includes('left') ? hb.left : anchor.includes('right') ? hb.right : (hb.left + hb.right) / 2) - off.x;
    const y = (anchor.startsWith('top') ? hb.top : anchor.startsWith('bottom') ? hb.bottom : (hb.top + hb.bottom) / 2) - off.y;
    return { left: Math.max(0, x - r.left), right: Math.max(0, r.right - x), up: Math.max(0, y - r.top), down: Math.max(0, r.bottom - y) };
  }

  /**
   * How much of each side of the map is hidden by panels the host floats over it (`data-map-cover` anywhere in the
   * page, e.g. the inspector over a narrow window): a visible cover that hugs an edge and spans most of it hides
   * that side up to its far edge. Covers beside the map (a docked panel) or small ones (use data-map-obstacle) add
   * nothing.
   */
  function coverInsets() {
    const ins = { top: 0, right: 0, bottom: 0, left: 0 };
    const m = root.getBoundingClientRect();
    if (!(m.width > 0 && m.height > 0)) return ins;
    for (const el of element.ownerDocument.querySelectorAll('[data-map-cover]')) {
      const r = el.getBoundingClientRect();
      const w = Math.min(r.right, m.right) - Math.max(r.left, m.left);
      const h = Math.min(r.bottom, m.bottom) - Math.max(r.top, m.top);
      if (!(w > 1 && h > 1)) continue;
      // Only a cover that is really on top (a snapshot draws the map over everything).
      const top = element.ownerDocument.elementFromPoint(Math.max(r.left, m.left) + w / 2, Math.max(r.top, m.top) + h / 2);
      if (!top || !el.contains(top)) continue;
      // Never more than 60 % of a side, so a cover over most of the map still leaves something to frame in.
      if (h >= m.height * 0.5 && r.right >= m.right - 8 && r.left > m.left) ins.right = Math.max(ins.right, Math.min(m.right - r.left, m.width * 0.6));
      else if (h >= m.height * 0.5 && r.left <= m.left + 8 && r.right < m.right) ins.left = Math.max(ins.left, Math.min(r.right - m.left, m.width * 0.6));
      else if (w >= m.width * 0.5 && r.bottom >= m.bottom - 8 && r.top > m.top) ins.bottom = Math.max(ins.bottom, Math.min(m.bottom - r.top, m.height * 0.6));
      else if (w >= m.width * 0.5 && r.top <= m.top + 8 && r.bottom < m.bottom) ins.top = Math.max(ins.top, Math.min(r.bottom - m.top, m.height * 0.6));
    }
    return ins;
  }

  /** The camera that frames `p` at the current tilt and heading (labels and the credit line kept clear). */
  function frameCamera(p) {
    // A panel that just opened or closed has resized the map's box, but MapLibre only hears of it on its next
    // resize observation: catch up first so the projection, the measured labels and the box agree.
    const width = root.clientWidth || canvasHost.clientWidth;
    const height = root.clientHeight || canvasHost.clientHeight;
    const cv = map.getCanvas();
    if (Math.abs(cv.clientWidth - width) > 0.5 || Math.abs(cv.clientHeight - height) > 0.5) map.resize();
    const { points, minSpanM } = framePoints(p);
    const pitch = map.getPitch();
    const cover = coverInsets();
    return fitView(points, {
      width,
      height,
      padding: FIT_PADDING,
      cover,
      pitch,
      bearing: map.getBearing(),
      fov: typeof map.getVerticalFieldOfView === 'function' ? map.getVerticalFieldOfView() : undefined,
      minZoom: FIT_MIN_ZOOM,
      maxZoom: FIT_MAX_ZOOM,
      minSpanM,
    });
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

  /** The context being drawn: corners (the first one marked: clicking it closes), edges, a fill preview, and a
   *  rubber band from the last corner to the pointer. */
  function updateDraft(cursor = null) {
    const features = draft.map((p, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: { first: i === 0 && draft.length >= 3 } }));
    const path = cursor && draft.length ? [...draft, cursor] : draft;
    if (path.length > 1) features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: path.length > 2 ? [...path, path[0]] : path }, properties: { first: false } });
    if (path.length > 2) features.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [[...path, path[0]]] }, properties: { first: false } });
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
      case 'draw_context': {
        // A click on the first corner (within 12 px) closes the context once it has three corners.
        if (draft.length >= 3) {
          const f = map.project(draft[0]);
          if (Math.hypot(f.x - point.x, f.y - point.y) <= 12) return finishDraft();
        }
        draft.push([lon, lat]);
        updateDraft();
        return;
      }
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
        const dot = dotAtPoint(point);
        if (dot) return emit('picked', { kind: 'device', id: dot.id, lat: dot.position.lat, lon: dot.position.lon });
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
      lastFit = null;
      await moveTo(c, animate);
      return null;
    },
    async getCamera() {
      return camera();
    },
    async fit(p) {
      const cam = frameCamera(p || {});
      lastFit = { p: p || {}, at: performance.now() };
      if (cam) await moveTo({ lat: cam.lat, lon: cam.lon, zoom: cam.zoom }, true);
      return camera();
    },
    async setSelection(p) {
      const changed = selection.kind !== (p.kind ?? null) || selection.id !== (p.id ?? null);
      selection = { kind: p.kind ?? null, id: p.id ?? null };
      if (changed && devices.length > DENSE_MIN) applyLod();
      applySelection();
      if (changed) revealSelection();
      return null;
    },
    async setMode(p) {
      setModeState(p);
      return null;
    },
    async setOptions(p) {
      if (p.attribution === false && areas.size > 0) throw new Error('The OpenStreetMap attribution cannot be hidden while a map area is shown.');
      Object.assign(options, p);
      applyOptions();
      return null;
    },
    whenIdle,
  };

  function applyOptions() {
    root.classList.toggle('tw-nolabels', !options.labels);
    root.classList.toggle('tw-reduced', !!options.reduced_motion);
    updateAttribution();
    obstacleCache = null;
    scheduleLayout();
  }
  motionQuery?.addEventListener?.('change', (e) => { options.reduced_motion = e.matches; applyOptions(); });

  /** Shows or hides the building layers and the contexts (with their labels). */
  function setLayers(next) {
    if (typeof next.buildings === 'boolean') layers.buildings = next.buildings;
    if (typeof next.contexts === 'boolean') layers.contexts = next.contexts;
    for (const l of map.getStyle().layers) {
      const kind = l.metadata?.kind;
      if (!kind) continue;
      const vis = BUILDING_KINDS.has(kind) ? layers.buildings : kind.startsWith('context') ? layers.contexts : null;
      if (vis !== null) map.setLayoutProperty(l.id, 'visibility', vis ? 'visible' : 'none');
    }
    root.classList.toggle('tw-nocontexts', !layers.contexts);
    if (!layers.contexts) showTooltip(null);
    scheduleLayout();
    return { ...layers };
  }

  applyCssTheme();
  applyOptions();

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
      nav.destroy();
      map.remove();
      root.remove();
    },
    /**
     * Extensions beyond the bridge, feature-detected by the host (docs/design/10-requests-UI2.md asks for them in
     * the contract): layer visibility, and label-layout figures for the performance record.
     */
    ext: {
      setLayers,
      getLayers: () => ({ ...layers }),
      /** Screen position (CSS px in the map's box) of a point, for hosts that place things over the map. */
      project: (lon, lat) => { const p = map.project([lon, lat]); return { x: p.x, y: p.y }; },
      /** The camera `fit` would move to now, and the points it framed (for tests of the framing). */
      frame: (p = {}) => ({ camera: frameCamera(p), points: framePoints(p).points }),
      stats: () => ({ layouts: stats.layouts, avg_ms: stats.layouts ? +(stats.totalMs / stats.layouts).toFixed(3) : 0, labels: stats.last, lod: { ...lodState } }),
      /** Level of detail now: dense mode, DOM markers, GPU dots, cluster chips (for tests and the studio's note). */
      lod: () => ({ ...lodState }),
      /**
       * Heat colouring by a metric: `{values: {device_id: 0..1}}` (the studio picks the metric and the domain), or
       * null to switch it off. Draws a heat field under the devices and colours the GPU dots.
       */
      setHeat(spec) {
        heat = spec && spec.values ? new Map(Object.entries(spec.values).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => [k, Math.max(0, Math.min(1, v))])) : null;
        if (map.getLayer('devices:heat')) map.setLayoutProperty('devices:heat', 'visibility', heat ? 'visible' : 'none');
        applyLod();
        return { on: !!heat, points: heat ? heat.size : 0 };
      },
      /**
       * Make some devices stand out and dim the rest (the members of the selected context), or null for none.
       * Not in the bridge yet: docs/design/10-requests-UI3.md (request U1).
       */
      setHighlight(ids) {
        highlight = Array.isArray(ids) ? new Set(ids) : null;
        root.classList.toggle('tw-highlighting', !!highlight);
        for (const entry of markers.values()) renderDevice(entry, entry.device);
        return { on: !!highlight, count: highlight ? highlight.size : 0 };
      },
      /**
       * Navigation (studio/map/nav.js): the Pan / Orbit mode and the touchpad choice the studio keeps, the last
       * gesture seen (for Settings > Navigation), smooth steps and press-and-hold turns (the orbit pad).
       */
      nav: navExt(nav, true),
    },
  };
  setTimeout(() => emit('ready', { version: VERSION, webgl: renderer }), 0);
  return view;
}
