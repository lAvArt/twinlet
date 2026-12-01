// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// A stand-in for the 3D map view (WP4's studio/map/), implementing every call and event of
// contracts/viewer/bridge.json on a flat SVG plan. It lets the studio shell work and be tested before the real
// view is merged, and stays as the fallback when WebGL is unavailable. It draws only what it is given: device
// markers by status shape, context outlines in their tone, and the OpenStreetMap credit whenever an area is shown.

const SVG_NS = 'http://www.w3.org/2000/svg';
const M_PER_DEG = 111320;

export async function createMapView(element, { dataBase = '/data' } = {}) {
  const doc = element.ownerDocument;
  const listeners = new Map();
  const state = {
    theme: null, areas: [], devices: [], contexts: [], models: { assets: [], instances: [] },
    camera: { lat: 54.9738, lon: -1.6131, zoom: 15, pitch: 0, bearing: 0 },
    selection: { kind: null, id: null }, mode: 'navigate', subject: null, draft: [],
    options: { labels: true, attribution: true, reduced_motion: false, max_fps: 30 },
  };
  void dataBase;

  const emit = (name, payload) => {
    for (const fn of listeners.get(name) || []) {
      try { fn(payload); } catch (err) { console.error('map listener failed', err); }
    }
  };

  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'map-stub');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Map preview');
  element.appendChild(svg);

  const size = () => ({ w: element.clientWidth || 800, h: element.clientHeight || 500 });
  const scale = () => {
    // pixels per metre at this zoom (Web Mercator ground resolution)
    const mpp = (156543.03 * Math.cos((state.camera.lat * Math.PI) / 180)) / 2 ** (state.camera.zoom ?? 15);
    return 1 / mpp;
  };
  const project = (lon, lat) => {
    const { w, h } = size();
    const k = scale();
    const x = (lon - state.camera.lon) * M_PER_DEG * Math.cos((state.camera.lat * Math.PI) / 180) * k;
    const y = (lat - state.camera.lat) * M_PER_DEG * k;
    return [w / 2 + x, h / 2 - y];
  };
  const unproject = (px, py) => {
    const { w, h } = size();
    const k = scale();
    const lon = state.camera.lon + (px - w / 2) / (k * M_PER_DEG * Math.cos((state.camera.lat * Math.PI) / 180));
    const lat = state.camera.lat - (py - h / 2) / (k * M_PER_DEG);
    return { lat: Math.round(lat * 1e7) / 1e7, lon: Math.round(lon * 1e7) / 1e7 };
  };

  const el = (tag, attrs, text) => {
    const n = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.setAttribute(k, String(v));
    if (text !== undefined) n.textContent = text;
    return n;
  };

  function draw() {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const { w, h } = size();
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.appendChild(el('rect', { x: 0, y: 0, width: w, height: h, class: 'ground' }));
    // A faint 100 m grid gives a sense of scale without any map data.
    const step = 100 * scale();
    if (step > 12) {
      const g = el('g', { class: 'grid' });
      for (let x = (w / 2) % step; x < w; x += step) g.appendChild(el('line', { x1: x, y1: 0, x2: x, y2: h }));
      for (let y = (h / 2) % step; y < h; y += step) g.appendChild(el('line', { x1: 0, y1: y, x2: w, y2: y }));
      svg.appendChild(g);
    }
    for (const c of state.contexts) {
      const ring = c.footprint?.coordinates?.[0] || [];
      const pts = ring.map(([lon, lat]) => project(lon, lat).map((v) => v.toFixed(1)).join(',')).join(' ');
      const selected = state.selection.kind === 'context' && state.selection.id === c.id;
      const g = el('g', { class: `context tone-${c.tone || 1} ${c.state === 'triggered' ? 'triggered' : ''} ${selected ? 'selected' : ''}`, 'data-id': c.id });
      g.appendChild(el('polygon', { points: pts }));
      if (ring.length) {
        const [x, y] = project(ring[0][0], ring[0][1]);
        g.appendChild(el('text', { x: x + 4, y: y - 4 }, `${c.state === 'triggered' ? '! ' : ''}${c.name}${c.badge ? ' · ' + c.badge : ''}`));
      }
      g.addEventListener('click', (ev) => { ev.stopPropagation(); onPick('context', c.id, ev); });
      svg.appendChild(g);
    }
    if (state.draft.length) {
      const pts = state.draft.map((p) => project(p.lon, p.lat).join(',')).join(' ');
      svg.appendChild(el('polyline', { points: pts, class: 'draft' }));
    }
    for (const d of state.devices) {
      if (!d.position) continue;
      const [x, y] = project(d.position.lon, d.position.lat);
      const selected = state.selection.kind === 'device' && state.selection.id === d.id;
      const g = el('g', { class: `device status-${d.status} ${d.simulated ? 'sim' : ''} ${d.state === 'triggered' ? 'triggered' : ''} ${selected ? 'selected' : ''}`, 'data-id': d.id, transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})` });
      g.appendChild(el('circle', { r: 7, class: 'marker' }));
      if (d.simulated) g.appendChild(el('text', { class: 'sim-s', x: 0, y: 3.5, 'text-anchor': 'middle' }, 's'));
      if (state.options.labels !== false) {
        g.appendChild(el('text', { class: 'label', x: 11, y: 4 }, d.badge ? `${d.name} · ${d.badge}` : d.name));
      }
      g.addEventListener('click', (ev) => { ev.stopPropagation(); onPick('device', d.id, ev); });
      svg.appendChild(g);
    }
    for (const inst of state.models.instances || []) {
      if (!inst.position) continue;
      const [x, y] = project(inst.position.lon, inst.position.lat);
      svg.appendChild(el('rect', { x: x - 6, y: y - 6, width: 12, height: 12, class: 'model' }));
    }
    if (state.areas.length && state.options.attribution !== false) {
      svg.appendChild(el('text', { x: w - 8, y: h - 8, 'text-anchor': 'end', class: 'attribution' }, '© OpenStreetMap contributors'));
    }
    svg.appendChild(el('text', { x: 10, y: h - 8, class: 'stub-note' }, 'Plan view · the 3D map loads with the map module'));
  }

  function onPick(kind, id, ev) {
    const rect = svg.getBoundingClientRect();
    const at = unproject(ev.clientX - rect.left, ev.clientY - rect.top);
    if (state.mode !== 'navigate') return handleModeClick(ev);
    emit('picked', { kind, id, lat: at.lat, lon: at.lon });
  }

  function handleModeClick(ev) {
    const rect = svg.getBoundingClientRect();
    const at = unproject(ev.clientX - rect.left, ev.clientY - rect.top);
    if (state.mode === 'place_device' || state.mode === 'place_model') {
      const mode = state.mode;
      const subject = state.subject;
      setMode('navigate');
      emit('placed', { mode, subject_id: subject, position: { lat: at.lat, lon: at.lon, height_m: 0, heading_deg: 0 } });
    } else if (state.mode === 'draw_context') {
      state.draft.push(at);
      draw();
    } else if (state.mode === 'pick_building') {
      // No buildings in the plan view: report nothing picked and go back to navigating.
      setMode('navigate');
      emit('error', { code: 'NO_BUILDING', message: 'There is no building data in the plan view.' });
    }
  }

  function closeDraft() {
    if (state.draft.length >= 3) {
      const ring = state.draft.map((p) => [p.lon, p.lat]);
      ring.push(ring[0]);
      state.draft = [];
      setMode('navigate');
      emit('contextDrawn', { footprint: { type: 'Polygon', coordinates: [ring] } });
    }
  }

  function setMode(mode, subject = null) {
    state.mode = mode;
    state.subject = subject;
    if (mode !== 'draw_context') state.draft = [];
    svg.dataset.mode = mode;
    draw();
    emit('modeChanged', { mode });
  }

  svg.addEventListener('click', (ev) => {
    if (state.mode !== 'navigate') return handleModeClick(ev);
    const rect = svg.getBoundingClientRect();
    const at = unproject(ev.clientX - rect.left, ev.clientY - rect.top);
    emit('picked', { kind: 'none', id: null, lat: at.lat, lon: at.lon });
  });
  svg.addEventListener('dblclick', () => { if (state.mode === 'draw_context') closeDraft(); });
  element.addEventListener('keydown', (ev) => {
    if (state.mode === 'draw_context' && ev.key === 'Enter') { ev.preventDefault(); closeDraft(); }
    if (state.mode !== 'navigate' && ev.key === 'Escape') setMode('navigate');
  });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => draw()).observe(element);

  function fitTo(points) {
    if (!points.length) return { ...state.camera };
    const lats = points.map((p) => p[1]);
    const lons = points.map((p) => p[0]);
    const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
    const lon = (Math.min(...lons) + Math.max(...lons)) / 2;
    const { w, h } = size();
    const spanM = Math.max((Math.max(...lats) - Math.min(...lats)) * M_PER_DEG / (h * 0.7),
      (Math.max(...lons) - Math.min(...lons)) * M_PER_DEG * Math.cos((lat * Math.PI) / 180) / (w * 0.7), 0.05);
    const zoom = Math.min(19, Math.max(2, Math.log2((156543.03 * Math.cos((lat * Math.PI) / 180)) / spanM)));
    state.camera = { ...state.camera, lat, lon, zoom };
    draw();
    emit('cameraChanged', { ...state.camera });
    return { ...state.camera };
  }

  const calls = {
    setTheme(theme) { state.theme = theme; draw(); return null; },
    setAreas(areas) { state.areas = Array.isArray(areas) ? areas : []; draw(); return null; },
    setDevices(devices) { state.devices = Array.isArray(devices) ? devices : []; draw(); return null; },
    setContexts(contexts) { state.contexts = Array.isArray(contexts) ? contexts : []; draw(); return null; },
    setModels(models) { state.models = models || { assets: [], instances: [] }; draw(); return null; },
    setCamera({ camera }) { state.camera = { ...state.camera, ...camera }; draw(); emit('cameraChanged', { ...state.camera }); return null; },
    getCamera() { return { ...state.camera }; },
    fit(p = {}) {
      if (p.device_id) {
        const d = state.devices.find((x) => x.id === p.device_id && x.position);
        return d ? fitTo([[d.position.lon, d.position.lat]]) : { ...state.camera };
      }
      if (p.context_id) {
        const c = state.contexts.find((x) => x.id === p.context_id);
        return fitTo(c?.footprint?.coordinates?.[0] || []);
      }
      if (p.area_id) {
        const a = state.areas.find((x) => x.id === p.area_id);
        return a?.bbox ? fitTo([[a.bbox[0], a.bbox[1]], [a.bbox[2], a.bbox[3]]]) : { ...state.camera };
      }
      const pts = [...state.devices.filter((d) => d.position).map((d) => [d.position.lon, d.position.lat]),
        ...state.contexts.flatMap((c) => c.footprint?.coordinates?.[0] || [])];
      return fitTo(pts);
    },
    setSelection(sel) { state.selection = { kind: sel?.kind ?? null, id: sel?.id ?? null }; draw(); return null; },
    setMode({ mode, subject_id = null }) { setMode(mode, subject_id); return null; },
    setOptions(opts) {
      const next = { ...state.options, ...opts };
      if (next.attribution === false && state.areas.length) next.attribution = true;
      state.options = next;
      draw();
      return null;
    },
    whenIdle() { return { ok: true }; },
  };

  draw();
  // `ready` fires after the caller has had the view back; a listener added later still gets it once.
  let readyPayload = null;
  setTimeout(() => { readyPayload = { version: 'plan-view' }; emit('ready', readyPayload); }, 0);

  return {
    stub: true,
    call(name, payload) {
      const fn = calls[name];
      if (!fn) return Promise.reject(new Error(`unknown map call ${name}`));
      try { return Promise.resolve(fn(payload)); } catch (err) { return Promise.reject(err); }
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      if (name === 'ready' && readyPayload) queueMicrotask(() => fn(readyPayload));
      return () => listeners.get(name).delete(fn);
    },
  };
}
