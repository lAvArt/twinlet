// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The plan view: every call and event of contracts/viewer/bridge.json on a flat SVG plan. It is the fallback when
// WebGL 2 is unavailable (or the 3D module failed to start), so it speaks the same visual language as the 3D map:
// the same palette derived from the Theme it is given (studio/map/style.js), the same marker shapes per state, a
// hatch over triggered contexts, the same label decluttering (studio/map/labels.js), and the same navigation
// (studio/map/nav.js: drag, touchpad scroll and arrows pan; mouse wheel, pinch and +/- zoom) without turning or
// tilting. It draws only what it is given, plus the OpenStreetMap credit whenever an area is shown. It has no buildings.

const SVG_NS = 'http://www.w3.org/2000/svg';
const M_PER_DEG = 111320;

// The shared pure helpers; the plan view still works (plainer) if they cannot be loaded.
let styleLib = null;
let labelLib = null;
try { styleLib = await import('../map/style.js'); } catch { styleLib = null; }
try { labelLib = await import('../map/labels.js'); } catch { labelLib = null; }
let geoLib = null;
try { geoLib = await import('../map/geometry.js'); } catch { geoLib = null; }
let navLib = null;
try { navLib = await import('../map/nav.js'); } catch { navLib = null; }

const textWidth = (text, px = 11, mono = false) => Math.ceil(String(text).length * px * (mono ? 0.62 : 0.56));

export async function createMapView(element, { dataBase = '/data' } = {}) {
  const doc = element.ownerDocument;
  const listeners = new Map();
  const state = {
    theme: null, areas: [], devices: [], contexts: [], models: { assets: [], instances: [] },
    camera: { lat: 54.9738, lon: -1.6131, zoom: 15, pitch: 0, bearing: 0 },
    selection: { kind: null, id: null }, mode: 'navigate', subject: null, draft: [],
    options: { labels: true, attribution: true, reduced_motion: false, max_fps: 30 },
    layers: { buildings: true, contexts: true }, hovered: null, highlight: null,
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
  svg.setAttribute('aria-label', 'Map (plan view)');
  element.appendChild(svg);

  const size = () => ({ w: element.clientWidth || 800, h: element.clientHeight || 500 });
  const scale = () => 1 / ((156543.03 * Math.cos((state.camera.lat * Math.PI) / 180)) / 2 ** ((state.camera.zoom ?? 15) + 1)); // px per metre (512-px tiles)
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

  const el = (tag, attrs = {}, text) => {
    const n = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.setAttribute(k, String(v));
    if (text !== undefined) n.textContent = text;
    return n;
  };

  function applyTheme() {
    const t = state.theme;
    if (!t || !t.background) return;
    const set = (k, v) => v && svg.style?.setProperty?.(k, v);
    const p = styleLib ? styleLib.mapPalette(t) : null;
    set('--pv-ground', p ? p.ground : t.background);
    set('--pv-surface', p ? p.labelBg : t.surface);
    set('--pv-line', p ? p.roadMinor : t.line);
    set('--pv-fg', p ? p.labelFg : t.foreground);
    set('--pv-muted', p ? p.labelMuted : t.muted);
    set('--pv-accent', p ? p.accent : t.accent);
    set('--pv-on-accent', t.on_accent);
    set('--pv-bad', p ? p.bad : t.bad);
    if (styleLib) set('--pv-on-bad', styleLib.contrast('#000000', p.bad) >= styleLib.contrast('#ffffff', p.bad) ? '#000000' : '#ffffff');
    set('--pv-vignette', p ? p.vignette : t.background);
    for (const [i, c] of (t.series || []).entries()) set(`--s${i + 1}`, c);
  }

  function defs() {
    const d = el('defs');
    const hatch = el('pattern', { id: 'pv-hatch', width: 8, height: 8, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
    hatch.appendChild(el('rect', { width: 2.5, height: 8, class: 'hatch-stripe' }));
    const vig = el('radialGradient', { id: 'pv-vignette', cx: '50%', cy: '45%', r: '75%' });
    vig.appendChild(el('stop', { offset: '55%', class: 'vg-stop', 'stop-opacity': 0 }));
    vig.appendChild(el('stop', { offset: '100%', class: 'vg-stop', 'stop-opacity': state.theme?.mode === 'light' ? 0.2 : 0.5 }));
    d.appendChild(hatch);
    d.appendChild(vig);
    return d;
  }

  /** Label rectangles: {group, w, h, shortW} for the declutter pass; drawn later in their chosen size. */
  function deviceLabel(d) {
    const nameW = textWidth(d.name);
    const valW = d.badge ? textWidth(d.badge, 11, true) : 0;
    return { full: [nameW + (valW ? valW + 6 : 0) + 12, 18], short: d.badge ? [valW + 10, 16] : nameW > 80 ? [80, 16] : null };
  }

  function draw() {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const { w, h } = size();
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.appendChild(defs());
    svg.appendChild(el('rect', { x: 0, y: 0, width: w, height: h, class: 'ground' }));
    // A 100 m grid (every fifth line stronger) gives a sense of scale without any map data.
    const step = 100 * scale();
    if (step > 10) {
      const g = el('g', { class: 'grid' });
      const [ox, oy] = project(Math.round(state.camera.lon * 1000) / 1000, Math.round(state.camera.lat * 1000) / 1000);
      const first = (o, n) => o - Math.ceil(o / n) * n;
      let i = 0;
      for (let x = first(ox, step); x < w; x += step, i++) g.appendChild(el('line', { x1: x, y1: 0, x2: x, y2: h, class: Math.round((x - ox) / step) % 5 === 0 ? 'major' : '' }));
      for (let y = first(oy, step); y < h; y += step) g.appendChild(el('line', { x1: 0, y1: y, x2: w, y2: y, class: Math.round((y - oy) / step) % 5 === 0 ? 'major' : '' }));
      svg.appendChild(g);
    }

    const items = [];
    const ctxNodes = [];
    if (state.layers.contexts) {
      for (const c of state.contexts) {
        const ring = c.footprint?.coordinates?.[0] || [];
        const pts = ring.map(([lon, lat]) => project(lon, lat).map((v) => v.toFixed(1)).join(',')).join(' ');
        const selected = state.selection.kind === 'context' && state.selection.id === c.id;
        const triggered = c.state === 'triggered';
        const g = el('g', { class: `context tone-${c.tone || 1}${triggered ? ' triggered' : ''}${selected ? ' selected' : ''}`, 'data-id': c.id });
        g.appendChild(el('polygon', { points: pts }));
        if (triggered) g.appendChild(el('polygon', { points: pts, class: 'hatch' }));
        g.appendChild(el('polygon', { points: pts, class: 'outline', fill: 'none' }));
        g.addEventListener('click', (ev) => { ev.stopPropagation(); onPick('context', c.id, ev); });
        svg.appendChild(g);
        if (ring.length) {
          const top = ring.reduce((b, p) => (p[1] > b[1] ? p : b), ring[0]);
          const [x, y] = project(top[0], top[1]);
          const text = `${c.name}${c.badge ? '  ' + c.badge : ''}`;
          const fullW = textWidth(text) + (triggered ? 10 : 0) + 12;
          items.push({ id: `c:${c.id}`, x: x + 4, y: y - 2, full: [fullW, 18], short: fullW > 100 ? [100, 18] : null, place: 'right',
            priority: labelLib ? labelLib.labelPriority({ kind: 'context', alert: triggered, selected }) : 1 });
          ctxNodes.push({ c, g, x: x + 4, y: y - 2, fullW, triggered });
        }
      }
    }
    if (state.draft.length) {
      const pts = state.draft.map((p) => project(p.lon, p.lat).join(',')).join(' ');
      svg.appendChild(el(state.draft.length > 2 ? 'polygon' : 'polyline', { points: pts, class: 'draft' }));
      state.draft.forEach((p, i) => {
        const [x, y] = project(p.lon, p.lat);
        svg.appendChild(el('circle', { cx: x, cy: y, r: i === 0 && state.draft.length >= 3 ? 6 : 4, class: `draft-pt${i === 0 && state.draft.length >= 3 ? ' first' : ''}` }));
      });
    }
    for (const inst of state.models.instances || []) {
      if (!inst.position) continue;
      const [x, y] = project(inst.position.lon, inst.position.lat);
      svg.appendChild(el('rect', { x: x - 6, y: y - 6, width: 12, height: 12, class: 'model' }));
    }
    const devNodes = [];
    const markObstacles = [];
    for (const d of state.devices) {
      if (!d.position) continue;
      const [x, y] = project(d.position.lon, d.position.lat);
      const selected = state.selection.kind === 'device' && state.selection.id === d.id;
      const triggered = d.state === 'triggered';
      const g = el('g', { class: `device status-${d.status}${d.simulated ? ' sim' : ''}${triggered ? ' triggered' : ''}${selected ? ' selected' : ''}`, 'data-id': d.id, transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})` });
      g.appendChild(el('title', {}, `${d.name}${d.badge ? ' · ' + d.badge : ''} (${triggered ? 'alert, ' : ''}${d.status}${d.simulated ? ', simulated' : ''})`));
      if (triggered) {
        g.appendChild(el('rect', { x: -9, y: -9, width: 18, height: 18, class: 'halo', transform: 'rotate(45)' }));
        g.appendChild(el('rect', { x: -6.5, y: -6.5, width: 13, height: 13, rx: 1, class: 'marker', transform: 'rotate(45)' }));
      } else {
        g.appendChild(el('circle', { r: d.simulated ? 7.5 : 6.5, class: 'marker' }));
      }
      if (selected) g.appendChild(el('circle', { r: 12, class: 'focus' }));
      const glyph = triggered ? '!' : d.simulated ? 's' : '';
      if (glyph) g.appendChild(el('text', { class: 'glyph', x: 0, y: 3.2, 'text-anchor': 'middle' }, glyph));
      g.addEventListener('click', (ev) => { ev.stopPropagation(); onPick('device', d.id, ev); });
      // Redrawn on the next frame, never inside the event: replacing the element under the pointer would swallow
      // the press that follows.
      g.addEventListener('mouseenter', () => { if (state.hovered !== d.id) { state.hovered = d.id; scheduleDraw(); } });
      g.addEventListener('mouseleave', () => { if (state.hovered === d.id) { state.hovered = null; scheduleDraw(); } });
      svg.appendChild(g);
      markObstacles.push({ x: x - 8, y: y - 8, w: 16, h: 16 });
      const size2 = deviceLabel(d);
      items.push({ id: `d:${d.id}`, x, y: y - 12, full: size2.full, short: size2.short,
        priority: labelLib ? labelLib.labelPriority({ alert: triggered, selected, hovered: state.hovered === d.id }) : 1 });
      devNodes.push({ d, g, size: size2 });
    }

    // Labels, decluttered like the 3D map: full, short chip or none.
    const { w: W, h: H } = size();
    const obstacles = [];
    for (const n of element.parentElement?.querySelectorAll?.('[data-map-obstacle]') || []) {
      const r = n.getBoundingClientRect?.();
      const base = element.getBoundingClientRect?.();
      if (r && base && r.width && !n.hidden) obstacles.push({ x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height });
    }
    const credit = state.areas.length && state.options.attribution !== false ? creditText() : '';
    if (credit) obstacles.push({ x: W - textWidth(credit, 10.5) - 12, y: H - 18, w: textWidth(credit, 10.5) + 12, h: 18 });
    const placed = labelLib ? labelLib.declutter(items, { width: W, height: H, zoom: state.camera.zoom, fullZoom: 14, obstacles: [...obstacles, ...markObstacles] }) : new Map(items.map((i) => [i.id, 'full']));
    const show = (id) => (state.options.labels === false ? 'none' : placed.get(id) || 'full');
    for (const n of ctxNodes) {
      const m = show(`c:${n.c.id}`);
      if (m === 'none') continue;
      const tag = el('g', { class: 'tag', transform: `translate(${n.x.toFixed(1)} ${(n.y - 18).toFixed(1)})` });
      const wdt = m === 'short' ? 100 : n.fullW;
      tag.appendChild(el('rect', { x: 0, y: 0, width: wdt, height: 18 }));
      let tx = 6;
      if (n.triggered) { tag.appendChild(el('text', { x: tx, y: 13, class: 'alert' }, '!')); tx += 10; }
      const name = m === 'short' && n.c.name.length > 13 ? n.c.name.slice(0, 12) + '…' : n.c.name;
      tag.appendChild(el('text', { x: tx, y: 13 }, m === 'full' && n.c.badge ? `${name}  ${n.c.badge}` : name));
      n.g.appendChild(tag);
    }
    for (const n of devNodes) {
      const sel = state.selection.kind === 'device' && state.selection.id === n.d.id;
      const m = sel || state.hovered === n.d.id ? 'full' : show(`d:${n.d.id}`);
      if (m === 'none') continue;
      const [lw, lh] = m === 'short' ? n.size.short : n.size.full;
      const lab = el('g', { class: 'label', transform: `translate(${(-lw / 2).toFixed(1)} ${(-12 - lh).toFixed(1)})` });
      lab.appendChild(el('rect', { x: 0, y: 0, width: lw, height: lh }));
      if (m === 'full') {
        const nameW = textWidth(n.d.name);
        lab.appendChild(el('text', { x: 6, y: lh - 5 }, n.d.name));
        if (n.d.badge) lab.appendChild(el('text', { x: 6 + nameW + 6, y: lh - 5, class: 'val' }, n.d.badge));
      } else if (n.d.badge) {
        lab.appendChild(el('text', { x: 5, y: lh - 4, class: 'val' }, n.d.badge));
      } else {
        lab.appendChild(el('text', { x: 5, y: lh - 4 }, n.d.name.slice(0, 12) + '…'));
      }
      n.g.appendChild(lab);
    }
    svg.appendChild(el('rect', { x: 0, y: 0, width: w, height: h, class: 'vignette', fill: 'url(#pv-vignette)' }));
    if (credit) {
      const cw = textWidth(credit, 10.5) + 12;
      svg.appendChild(el('rect', { x: w - cw, y: h - 18, width: cw, height: 18, class: 'attribution-bg' }));
      svg.appendChild(el('text', { x: w - 6, y: h - 5, 'text-anchor': 'end', class: 'attribution' }, credit));
    }
  }

  let drawQueued = false;
  function scheduleDraw() {
    if (drawQueued) return;
    drawQueued = true;
    (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (f) => setTimeout(f, 16))(() => { drawQueued = false; draw(); });
  }

  function creditText() {
    const parts = ['© OpenStreetMap contributors'];
    for (const a of state.areas) for (const p of String(a.attribution || '').split(' · ')) if (p && !parts.includes(p) && !p.includes('OpenStreetMap')) parts.push(p);
    return parts.join(' · ');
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
      if (state.draft.length >= 3) {
        const [fx, fy] = project(state.draft[0].lon, state.draft[0].lat);
        if (Math.hypot(fx - (ev.clientX - rect.left), fy - (ev.clientY - rect.top)) <= 12) return closeDraft();
      }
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

  // Navigation: studio/map/nav.js (the same as the 3D view, without turning and tilting). Without it, the plan view's
  // own drag to pan and wheel to zoom. A drag never counts as a click.
  const degLon = (k) => k * M_PER_DEG * Math.cos((state.camera.lat * Math.PI) / 180);
  let navQueued = false;
  const redraw = () => {
    if (navQueued) return;
    navQueued = true;
    (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (f) => setTimeout(f, 16))(() => { navQueued = false; draw(); });
  };
  let nav = null;
  let dragged = false;
  if (navLib) {
    nav = navLib.attachNavigation(element, {
      panBy(dx, dy) {
        const k = scale();
        state.camera = { ...state.camera, lon: state.camera.lon + dx / degLon(k), lat: state.camera.lat - dy / (k * M_PER_DEG) };
        redraw();
      },
      orbitBy() { /* no turning or tilting in the plan view */ },
      zoomAt(dz, x, y) {
        const { w, h } = size();
        const k0 = scale();
        const lon = state.camera.lon + (x - w / 2) / degLon(k0);
        const lat = state.camera.lat - (y - h / 2) / (k0 * M_PER_DEG);
        state.camera = { ...state.camera, zoom: Math.max(2, Math.min(20, (state.camera.zoom ?? 15) + dz)) };
        const k = scale();
        state.camera = { ...state.camera, lon: lon - (x - w / 2) / degLon(k), lat: lat + (y - h / 2) / (k * M_PER_DEG) };
        redraw();
      },
      canOrbit: () => false,
      begin() {},
      end() { emit('cameraChanged', { ...state.camera }); },
    }, {
      reducedMotion: () => !!state.options.reduced_motion || !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
      ignore: (t) => !!t?.closest?.('input, textarea, select'),
      onHome: () => calls.fit({}),
    });
  } else {
    let drag = null;
    svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || state.mode !== 'navigate') return;
      drag = { x: ev.clientX, y: ev.clientY, cam: { ...state.camera } };
      dragged = false;
    });
    svg.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      if (!dragged && Math.hypot(dx, dy) < 4) return;
      if (!dragged) { dragged = true; svg.setPointerCapture?.(ev.pointerId); svg.classList?.add('dragging'); }
      const k = scale();
      state.camera = { ...drag.cam, lon: drag.cam.lon - dx / (k * M_PER_DEG * Math.cos((drag.cam.lat * Math.PI) / 180)), lat: drag.cam.lat + dy / (k * M_PER_DEG) };
      draw();
    });
    const endDrag = () => {
      if (drag && dragged) emit('cameraChanged', { ...state.camera });
      drag = null;
      svg.classList?.remove('dragging');
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    svg.addEventListener('wheel', (ev) => {
      ev.preventDefault?.();
      const z = Math.max(2, Math.min(20, (state.camera.zoom ?? 15) - Math.sign(ev.deltaY) * 0.5));
      state.camera = { ...state.camera, zoom: z };
      draw();
      emit('cameraChanged', { ...state.camera });
    }, { passive: false });
  }

  svg.addEventListener('click', (ev) => {
    if (dragged) { dragged = false; return; }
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

  // Same framing as the 3D view (studio/map/geometry.js fitView, seen from above): labels and the credit kept clear.
  function fitTo(points, minSpanM = 60) {
    if (!points.length) return { ...state.camera };
    const { w, h } = size();
    const cam = geoLib
      ? geoLib.fitView(points, { width: w, height: h, padding: { top: 72, right: 64, bottom: 56, left: 64 }, minZoom: 2, maxZoom: 18.5, minSpanM })
      : null;
    if (cam) state.camera = { ...state.camera, lat: cam.lat, lon: cam.lon, zoom: cam.zoom };
    else {
      const lats = points.map((p) => p[1]);
      const lons = points.map((p) => p[0]);
      const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
      const lon = (Math.min(...lons) + Math.max(...lons)) / 2;
      const spanM = Math.max((Math.max(...lats) - Math.min(...lats)) * M_PER_DEG / (h * 0.7),
        (Math.max(...lons) - Math.min(...lons)) * M_PER_DEG * Math.cos((lat * Math.PI) / 180) / (w * 0.7), 0.05);
      const zoom = Math.min(19, Math.max(2, Math.log2((156543.03 * Math.cos((lat * Math.PI) / 180)) / spanM) - 1));
      state.camera = { ...state.camera, lat, lon, zoom };
    }
    draw();
    emit('cameraChanged', { ...state.camera });
    return { ...state.camera };
  }

  const calls = {
    setTheme(theme) { state.theme = theme; applyTheme(); draw(); return null; },
    setAreas(areas) { state.areas = Array.isArray(areas) ? areas : []; draw(); return null; },
    setDevices(devices) { state.devices = Array.isArray(devices) ? devices : []; draw(); return null; },
    setContexts(contexts) { state.contexts = Array.isArray(contexts) ? contexts : []; draw(); return null; },
    setModels(models) { state.models = models || { assets: [], instances: [] }; draw(); return null; },
    setCamera({ camera }) { state.camera = { ...state.camera, ...camera, pitch: 0, bearing: 0 }; draw(); emit('cameraChanged', { ...state.camera }); return null; },
    getCamera() { return { ...state.camera }; },
    fit(p = {}) {
      if (p.device_id) {
        const d = state.devices.find((x) => x.id === p.device_id && x.position);
        return d ? fitTo([[d.position.lon, d.position.lat]], 300) : { ...state.camera };
      }
      if (p.context_id) {
        const c = state.contexts.find((x) => x.id === p.context_id);
        if (!c) return { ...state.camera };
        // Members: the devices the host highlights for this selected context (the bridge has no member list).
        const members = state.selection.kind === 'context' && state.selection.id === c.id && state.highlight
          ? state.devices.filter((d) => d.position && state.highlight.has(d.id)).map((d) => [d.position.lon, d.position.lat]) : [];
        return fitTo([...(c.footprint?.coordinates?.[0] || []), ...members]);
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
    /** Same extensions as the 3D view (docs/design/10-requests-UI2.md); the plan view has no buildings to hide. */
    ext: {
      setLayers(next) { if (typeof next.contexts === 'boolean') state.layers.contexts = next.contexts; draw(); return { ...state.layers }; },
      getLayers: () => ({ ...state.layers }),
      stats: () => null,
      /** The members of the selected context (no dimming in the plan view; `fit` frames them with the context). */
      setHighlight(ids) { state.highlight = Array.isArray(ids) ? new Set(ids) : null; return { on: !!state.highlight, count: state.highlight ? state.highlight.size : 0 }; },
      /** Navigation as in the 3D view (studio/map/nav.js), without orbit. */
      ...(nav ? { nav: navLib.navExt(nav, false) } : {}),
    },
  };
}
