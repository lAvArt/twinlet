// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Studio entry point: theme, strings, the control-API connection, the map, and the panels around it.
// The page is served by `twinlet daemon` on loopback with `Content-Security-Policy: default-src 'self'`, so
// everything here is local: no other host can be reached, and nothing is loaded from the web.

import { bind } from './lib/dom.js';
import { loadI18n, pickLanguage, switchableI18n } from './lib/i18n.js';
import { actionFor, isTypingTarget } from './lib/keys.js';
import { loadMapView } from './lib/mapview.js';
import { formatValue, frameSnapshot, isDemoWorkspace, slug, snapshotSpec, startView } from './lib/models.js';
import { DEMO } from './lib/notices.js';
import { RpcClient } from './lib/rpc.js';
import { addEvent, addSamples, setPorts, Store, TOPICS, upsertDevice } from './lib/store.js';
import { applyTheme } from './lib/theme.js';
import { CONTRACTS_VERSION, STUDIO_VERSION } from './lib/version.js';
import { throttle } from './lib/kinds.js';
import { layoutMode, limitsFor, RAIL_MINI, readSizes, resolve as resolvePanes, STORE_KEY as PANES_KEY } from './lib/panes.js';
import { loadCatalogue } from './lib/boards.js';
import { createAddWizard } from './ui/addwizard.js';
import { createApprovals } from './ui/approval.js';
import { mountMembership } from './ui/contexts.js';
import { createToaster, prompt } from './ui/common.js';
import { mountDevMgr } from './ui/devmgr.js';
import { mountDialogs } from './ui/dialogs.js';
import { mountEvents } from './ui/events.js';
import { mountFirstRun } from './ui/firstrun.js';
import { mountInspector } from './ui/inspector.js';
import { mountKinds } from './ui/kinds.js';
import { mountMapChrome } from './ui/mapchrome.js';
import { icon } from './ui/icons.js';
import { mountPalette } from './ui/palette.js';
import { mountWorkspace } from './ui/workspace.js';
import { mountConnBar } from './ui/connbar.js';
import { mountSerial } from './ui/serial.js';
import { mountSidebar } from './ui/sidebar.js';
import { mountSketch } from './ui/sketch.js';
import { attachSplitter } from './ui/splitter.js';

const doc = document;
const win = window;

function translateStatic(t) {
  for (const node of doc.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute('data-i18n');
    if (t.has(key)) node.textContent = t(key);
  }
  for (const node of doc.querySelectorAll('[data-i18n-label]')) {
    const key = node.getAttribute('data-i18n-label');
    if (t.has(key)) node.setAttribute('aria-label', t(key));
    if (t.has(key) && node.hasAttribute('data-tip')) node.setAttribute('data-tip', t(key));
  }
}

function viewDevices(state, shows = () => true) {
  const triggered = new Set([...state.rules.values()].filter((r) => r.state === 'triggered' && r.scope?.device_id).map((r) => r.scope.device_id));
  const out = [];
  for (const d of state.devices.values()) {
    if (!d.position || !shows(d)) continue;
    const latest = state.latest.get(d.id);
    const m = (d.metrics || []).find((x) => latest?.has(x.key));
    const badge = m ? formatValue(latest.get(m.key).value, m.unit).slice(0, 16) : null;
    out.push({ id: d.id, name: d.name || d.id, position: d.position, status: d.status, simulated: !!d.simulated, badge, state: triggered.has(d.id) ? 'triggered' : 'normal' });
  }
  return out;
}

function viewContexts(state) {
  return [...state.contexts.values()].map((c) => {
    const rules = [...state.rules.values()].filter((r) => r.scope?.context_id === c.id);
    const triggered = rules.some((r) => r.state === 'triggered');
    const sm = state.summaries.get(c.id);
    const withAvg = (sm?.metrics || []).filter((x) => typeof x.avg === 'number');
    // The badge shows the most telling metric: air quality first, then temperature, then whatever comes first.
    const first = ['no2', 'pm25', 'temp'].map((k) => withAvg.find((x) => x.metric === k)).find(Boolean) || withAvg[0];
    return {
      id: c.id, name: c.name || c.id, footprint: c.footprint, base_m: c.base_m ?? 0, height_m: c.height_m ?? null,
      tone: c.tone || 1, state: triggered ? 'triggered' : rules.length ? 'ok' : 'unknown',
      badge: first ? `${first.metric} ${formatValue(first.avg, first.unit)}`.slice(0, 24) : null,
    };
  });
}

async function main() {
  // Until the daemon sends the Omarchy language (Theme.language), the browser's language is the best guess.
  const t = switchableI18n(await loadI18n((u) => win.fetch(u), pickLanguage(null, win.navigator.language)));
  doc.documentElement.lang = t.lang;
  doc.documentElement.dir = t.dir;
  translateStatic(t);
  applyTheme(doc.documentElement, null);
  // What studio.open asked for (view, device, context) is read once, before the address is cleaned.
  const start = startView(win.location.search);
  // map.snapshot: only the map, full window, no chrome; set before the map is created so it starts at full size.
  const snap = snapshotSpec(win.location.search);
  if (snap) doc.documentElement.classList.add('snapshot');
  // The session token arrives once in the query string; the server then uses a cookie. Drop it from the address.
  if (win.location.search.includes('s=') || start.view) win.history.replaceState(null, '', win.location.pathname);

  const store = new Store();
  const ctx = { doc, win, t, store, ...bind(doc), el: (id) => doc.getElementById(id) };
  // Resolves once the first snapshot is in the store and notifications are subscribed. An import started before
  // that would be overwritten by the (older) snapshot, so importers wait for it.
  let markReady;
  ctx.ready = new Promise((r) => { markReady = r; });
  ctx.toaster = createToaster(ctx);
  ctx.prompt = (o) => prompt(ctx, o);
  const conn = ctx.el('conn');

  ctx.rpc = new RpcClient({
    url: `${win.location.protocol === 'https:' ? 'wss' : 'ws'}://${win.location.host}/rpc`,
    hello: { client: 'studio', version: STUDIO_VERSION, contracts_version: CONTRACTS_VERSION },
    onNotification: (method, params) => store.notify(method, params),
    onState: (state) => {
      store.state.conn = state;
      conn.textContent = state === 'open' ? '' : state === 'connecting' ? t('conn.connecting') : t('conn.closed');
      conn.classList.toggle('bad', state === 'closed');
    },
    onOpen: () => initialLoad(),
  });
  ctx.approvals = createApprovals(ctx);

  // ----- map -----
  const { view: map, real } = await loadMapView(ctx.el('map'), { dataBase: '/data' });
  ctx.map = map;
  ctx.mapIsReal = real;
  const hint = ctx.el('map-hint');
  const undo = [];
  const redo = [];

  ctx.select = (sel) => {
    store.update(['selection'], (s) => { s.selection = sel; });
    map.call('setSelection', sel ? { kind: sel.kind, id: sel.id } : { kind: null, id: null }).catch(() => {});
  };
  ctx.fly = () => {
    const sel = store.state.selection;
    if (!sel) return map.call('fit', { all: true }).catch(() => {});
    return map.call('fit', sel.kind === 'device' ? { device_id: sel.id } : { context_id: sel.id }).catch(() => {});
  };

  async function placeDevice(device, position, record = true) {
    const before = device.position || null;
    try {
      const r = await ctx.rpc.call('device.place', { device_id: device.id, position });
      if (r?.device) store.update(['devices'], (s) => upsertDevice(s, r.device));
      if (record) {
        undo.push({ undo: () => (before ? placeDevice(device, before, false) : unplaceDevice(device, false)), redo: () => placeDevice(device, position, false) });
        redo.length = 0;
      }
    } catch (err) {
      ctx.toaster.error(err);
    }
  }
  async function unplaceDevice(device, record = true) {
    const before = device.position || null;
    try {
      const r = await ctx.rpc.call('device.unplace', { device_id: device.id });
      store.update(['devices'], (s) => upsertDevice(s, r?.device || { ...device, position: null }));
      if (record && before) {
        undo.push({ undo: () => placeDevice(device, before, false), redo: () => unplaceDevice(device, false) });
        redo.length = 0;
      }
    } catch (err) {
      ctx.toaster.error(err);
    }
  }
  const selectedDevice = () => (store.state.selection?.kind === 'device' ? store.state.devices.get(store.state.selection.id) : null);

  ctx.mapActions = {
    place() {
      const d = selectedDevice();
      if (!d) return ctx.toaster.toast({ title: t('map.select_first') });
      hint.textContent = t('map.place_hint', d.name);
      map.call('setMode', { mode: 'place_device', subject_id: d.id });
      ctx.el('map').focus();
    },
    unplace() { const d = selectedDevice(); if (d) unplaceDevice(d); },
    context() {
      hint.textContent = t('map.context_hint');
      map.call('setMode', { mode: 'draw_context', subject_id: null });
      ctx.el('map').focus();
    },
    building() {
      hint.textContent = t('map.building_hint');
      map.call('setMode', { mode: 'pick_building', subject_id: null });
      ctx.el('map').focus();
    },
    height(delta) {
      const d = selectedDevice();
      if (!d?.position) return;
      placeDevice(d, { ...d.position, height_m: Math.max(0, Math.round(((d.position.height_m || 0) + delta) * 2) / 2) });
    },
    async model() {
      const r = await ctx.prompt({ title: t('model.title'), intro: t('model.intro'), fields: [{ name: 'path', label: t('model.path'), required: true, placeholder: '/home/…/shed.obj' }], submit: t('model.import') });
      if (!r) return;
      try {
        const res = await ctx.rpc.call('model.import', { path: r.path });
        const id = res?.model?.id || res?.asset?.id;
        if (id) {
          hint.textContent = t('map.model_hint');
          map.call('setMode', { mode: 'place_model', subject_id: id });
        }
      } catch (err) {
        ctx.toaster.error(err);
      }
    },
    cancel() {
      hint.textContent = '';
      map.call('setMode', { mode: 'navigate', subject_id: null }).catch(() => {});
    },
  };

  map.on('picked', (p) => {
    if (p.kind === 'device' || p.kind === 'context') ctx.select({ kind: p.kind, id: p.id });
  });
  map.on('modeChanged', (p) => { if (p.mode === 'navigate') hint.textContent = ''; });
  map.on('placed', async (p) => {
    hint.textContent = '';
    if (p.mode === 'place_device' && p.subject_id) {
      const d = store.state.devices.get(p.subject_id);
      if (d) placeDevice(d, { ...p.position, height_m: d.position?.height_m ?? p.position.height_m ?? 0 });
    } else if (p.mode === 'place_model' && p.subject_id) {
      try { await ctx.rpc.call('model.place', { model_id: p.subject_id, position: p.position }); refresh.models(); } catch (err) { ctx.toaster.error(err); }
    }
  });
  async function createContext(footprint, extra = {}) {
    const r = await ctx.prompt({ title: t('context.new_title'), fields: [{ name: 'name', label: t('context.name'), required: true, maxlength: 60 }], submit: t('context.create') });
    if (!r) return;
    const used = new Set([...store.state.contexts.values()].map((c) => c.tone));
    const tone = [1, 2, 3, 4, 5, 6].find((n) => !used.has(n)) || 1;
    try {
      const res = await ctx.rpc.call('context.create', { id: slug(r.name), name: r.name, footprint, tone, ...extra });
      if (res?.context) {
        store.update(['contexts'], (s) => s.contexts.set(res.context.id, res.context));
        ctx.select({ kind: 'context', id: res.context.id });
        ctx.toaster.toast({ title: t('context.created', res.context.name, (res.included || []).length) });
      }
    } catch (err) {
      ctx.toaster.error(err);
    }
  }
  map.on('contextDrawn', (p) => { hint.textContent = ''; createContext(p.footprint); });
  map.on('buildingPicked', (p) => { hint.textContent = ''; createContext(p.footprint, { height_m: p.height_m }); });
  // Area and model load failures get a lasting banner with Retry on the map (ui/mapchrome.js), not a toast.
  map.on('error', (p) => { if (p.code !== 'AREA_LOAD_FAILED' && p.code !== 'MODEL_LOAD_FAILED') ctx.toaster.toast({ title: p.message || t('map.error'), kind: 'error' }); });

  // ----- refreshers -----
  const refresh = {
    // After an import the device.changed burst may arrive before this connection has subscribed (the first
    // system.status can take seconds), so importers re-read the list instead of relying on notifications.
    async devices() {
      try {
        const [r, latest] = await Promise.all([ctx.rpc.call('device.list', {}), ctx.rpc.call('telemetry.latest', {}).catch(() => null)]);
        store.update(['devices', 'telemetry'], (s) => {
          for (const d of r.devices || []) upsertDevice(s, d);
          if (latest) addSamples(s, latest.samples);
        });
      } catch (err) { ctx.toaster.error(err); }
    },
    async contexts() {
      try {
        const r = await ctx.rpc.call('context.list', {});
        store.update(['contexts', 'contexts:loaded'], (s) => { s.contexts = new Map((r.contexts || []).map((c) => [c.id, c])); });
        for (const c of r.contexts || []) {
          ctx.rpc.call('context.summary', { context_id: c.id, window_s: 300 }).then((sm) => store.update(['summaries'], (s) => s.summaries.set(c.id, sm))).catch(() => {});
        }
      } catch (err) { ctx.toaster.error(err); }
    },
    summary(id) {
      return ctx.rpc.call('context.summary', { context_id: id, window_s: 300 }).then((sm) => store.update(['summaries'], (s) => s.summaries.set(id, sm))).catch(() => {});
    },
    async rules() {
      try {
        const r = await ctx.rpc.call('rule.list', {});
        store.update(['rules'], (s) => { s.rules = new Map((r.rules || []).map((x) => [x.id, x])); });
      } catch (err) { ctx.toaster.error(err); }
    },
    async map() {
      try {
        const r = await ctx.rpc.call('map.show', {});
        store.update(['map:areas'], (s) => { s.map = r; });
      } catch (err) { ctx.toaster.error(err); }
    },
    async models() {
      try {
        const r = await ctx.rpc.call('model.list', {});
        store.update(['models'], (s) => { s.models = r; });
      } catch (err) { ctx.toaster.error(err); }
    },
  };
  ctx.refresh = refresh;
  ctx.serialBoard = (port) => serial.boardFor(port);

  // ----- drawer -----
  const panes = {};
  let openDrawer = null;
  let lastPane = 'serial';
  const drawerToggle = ctx.el('drawer-toggle');
  ctx.drawer = {
    open(name, opts) {
      openDrawer = name;
      lastPane = name;
      doc.body.classList.remove('drawer-closed');
      drawerToggle.setAttribute('aria-expanded', 'true');
      for (const n of ['serial', 'sketch', 'events']) {
        ctx.el(`pane-${n}`).hidden = n !== name;
        ctx.el(`tab-${n}`).setAttribute('aria-selected', String(n === name));
      }
      if (name !== 'sketch') panes.sketch?.hide();
      panes[name]?.show(opts);
    },
    close() {
      openDrawer = null;
      doc.body.classList.add('drawer-closed');
      drawerToggle.setAttribute('aria-expanded', 'false');
      for (const n of ['serial', 'sketch', 'events']) {
        ctx.el(`pane-${n}`).hidden = true;
        ctx.el(`tab-${n}`).setAttribute('aria-selected', 'false');
      }
      panes.sketch?.hide();
    },
    toggle(name) { if (openDrawer === name) this.close(); else this.open(name); },
    current: () => openDrawer,
  };
  for (const tab of doc.querySelectorAll('[data-drawer]')) tab.addEventListener('click', () => ctx.drawer.toggle(tab.dataset.drawer));
  // The strip's arrow opens the last pane used (Serial the first time) at the height it had, or closes the drawer.
  drawerToggle.addEventListener('click', () => { if (openDrawer) ctx.drawer.close(); else ctx.drawer.open(lastPane); });
  ctx.el('drawer-status').addEventListener('click', () => ctx.drawer.open('serial'));
  // The strip says what the bench is doing even while the drawer is closed: the open port, a job, or that none is.
  function paintDrawerStatus() {
    const st = store.state;
    const el = ctx.el('drawer-status');
    const ports = [...(st.ports?.values?.() || [])];
    const open = ports.find((p) => p.state === 'monitor' || p.state === 'device' || p.state === 'flashing');
    const job = [...st.jobs.values()].pop();
    ctx.clear(el);
    if (open) {
      const name = String(open.port || '').replace(/^[/]dev[/]/, '');
      const lines = st.serial?.get?.(open.port)?.lines || [];
      const last = lines.length ? lines[lines.length - 1].ts : null;
      el.append(ctx.h('span', { class: 'st on', 'aria-hidden': 'true', text: '●' }),
        open.state === 'flashing' ? t('strip.flashing', name, open.baud || 115200, last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : '—')
          : last ? t('strip.open', name, open.baud || 115200, Math.max(0, Math.round((Date.now() - last) / 1000))) : t('strip.open_quiet', name, open.baud || 115200));
    } else if (job) {
      el.append(ctx.h('span', { class: 'st on', 'aria-hidden': 'true', text: '↻' }), t('jobs.running', job.phase || t(`jobs.kind.${job.kind}`), typeof job.percent === 'number' ? `${Math.round(job.percent)} %` : ''));
    } else {
      el.append(ctx.h('span', { class: 'st', 'aria-hidden': 'true', text: '○' }), ports.length ? t('strip.closed', ports.length) : t('strip.none'));
    }
    el.setAttribute('aria-label', `${el.textContent}. ${t('strip.open_serial')}`);
  }
  store.subscribe((changes) => { if (changes.some((c) => ['ports', 'serial', 'jobs', 'lang'].includes(c))) paintDrawerStatus(); });
  win.setInterval(paintDrawerStatus, 2000);

  // ----- layout: the rail collapses to icons (\\), the inspector opens with a selection and hides with I; remembered -----
  const LAYOUT_KEY = 'twinlet.layout';
  const layout = { rail: win.innerWidth >= 900, inspector: true };
  try { const l = JSON.parse(win.localStorage.getItem(LAYOUT_KEY) || '{}') || {}; if (typeof l.rail === 'boolean') layout.rail = l.rail; if (typeof l.inspector === 'boolean') layout.inspector = l.inspector; } catch { /* defaults */ }
  const saveLayout = () => { try { win.localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* private window */ } };
  const railBtn = ctx.el('rail-collapse');
  let panesReady = false; // the panel sizes below are set up after the layout; until then there is nothing to size
  function paintLayout() {
    doc.body.classList.toggle('rail-mini', !layout.rail);
    railBtn.setAttribute('aria-expanded', String(layout.rail));
    const words = layout.rail ? t('layout.collapse_rail') : t('layout.expand_rail');
    railBtn.setAttribute('aria-label', words);
    railBtn.removeAttribute('title');
    railBtn.dataset.tip = `${words}  \\`;
    doc.body.classList.toggle('insp-open', !!store.state.selection && layout.inspector);
    if (panesReady) applySizes(false);
  }
  ctx.layout = {
    setRail(on) { layout.rail = !!on; saveLayout(); paintLayout(); },
    toggleRail() { this.setRail(!layout.rail); },
    setInspector(on) { layout.inspector = !!on; saveLayout(); paintLayout(); },
    toggleInspector() { this.setInspector(!layout.inspector); },
    state: () => ({ ...layout, inspectorOpen: doc.body.classList.contains('insp-open') }),
  };
  railBtn.addEventListener('click', () => ctx.layout.toggleRail());
  let selKey = null;
  store.subscribe((changes, st) => {
    if (!changes.includes('selection')) return;
    // Another selection shows the inspector again, even if it was hidden for the last one.
    const k = st.selection ? `${st.selection.kind}:${st.selection.id}` : null;
    if (k && k !== selKey && !layout.inspector) { layout.inspector = true; saveLayout(); }
    selKey = k;
    paintLayout();
  });

  // ----- panel sizes (11-studio-ia.md § 10): drag handles on the rail, the inspector, the drawer and the drawer's
  // columns; double-click resets; the keyboard works on a focused handle; under a threshold a panel collapses; the map
  // keeps 40 % of the window; remembered per layout mode (docked, or the inspector floating under 1100 px) -----
  const root = doc.documentElement;
  const sizes = readSizes(win.localStorage.getItem(PANES_KEY));
  const DRAWER_KEY = 'twinlet.drawer';
  const drawerState = { max: false };
  try { const d = JSON.parse(win.localStorage.getItem(DRAWER_KEY) || '{}') || {}; drawerState.max = d.max === true; if (Number.isFinite(d.px) && !sizes.docked.drawer) { sizes.docked.drawer = d.px; sizes.floating.drawer = d.px; } } catch { /* defaults */ }
  const grip = ctx.el('drawer-grip');
  const maxBtn = ctx.el('drawer-max');
  let cur = null;
  const vp = () => ({ w: Math.max(1, win.innerWidth || 1), h: Math.max(1, win.innerHeight || 1) });
  const inspOpen = () => doc.body.classList.contains('insp-open');
  const saveSizes = () => {
    try {
      win.localStorage.setItem(PANES_KEY, JSON.stringify(sizes));
      win.localStorage.setItem(DRAWER_KEY, JSON.stringify({ max: drawerState.max }));
    } catch { /* private window */ }
  };
  const splitters = [];
  cur = resolvePanes(sizes, vp().w, vp().h, { railMini: !layout.rail, inspOpen: inspOpen() });
  panesReady = true;
  function applySizes(store = true) {
    const { w, h } = vp();
    cur = resolvePanes(sizes, w, h, { railMini: !layout.rail, inspOpen: inspOpen() });
    root.style.setProperty('--rail-w', `${cur.rail}px`);
    root.style.setProperty('--insp-w', `${cur.insp}px`);
    root.style.setProperty('--ports-w', `${cur.ports}px`);
    root.style.setProperty('--live-w', `${cur.live}px`);
    root.style.setProperty('--detail-w', `${cur.detail}px`);
    const maxH = Math.max(160, h - 120);
    root.style.setProperty('--drawer-size', `${drawerState.max ? maxH : cur.drawer}px`);
    doc.body.classList.toggle('drawer-max', drawerState.max);
    doc.body.classList.toggle('ports-hidden', cur.portsHidden);
    doc.body.dataset.layout = cur.mode;
    maxBtn.setAttribute('aria-pressed', String(drawerState.max));
    maxBtn.textContent = drawerState.max ? t('drawer.restore') : t('drawer.maximise');
    for (const sp of splitters) sp.refresh();
    if (store) saveSizes();
  }
  const mode = () => layoutMode(vp().w);
  const mine = () => sizes[mode()];
  // The rail: collapsing sends it to its icon strip; dragging out of the strip opens it again.
  splitters.push(attachSplitter(ctx.el('split-rail'), {
    axis: 'x', grow: 1, win, doc, controls: 'sidebar', label: t('layout.resize_rail'), collapsedText: t('layout.collapsed'), collapsedSize: RAIL_MINI,
    size: () => (layout.rail ? cur.rail : null),
    limits: () => limitsFor('rail', vp().w, vp().h, inspOpen() ? cur.insp : 0),
    set: (px, { commit }) => {
      if (px === null) { if (layout.rail) { layout.rail = false; paintLayout(); } }
      else { mine().rail = px; if (!layout.rail) { layout.rail = true; paintLayout(); } else applySizes(false); }
      if (commit) { saveLayout(); saveSizes(); }
    },
    reset: () => { delete mine().rail; ctx.layout.setRail(true); applySizes(); },
    toggle: () => ctx.layout.toggleRail(),
  }));
  // The inspector: collapsing hides it (the selection stays; I or another selection shows it again).
  splitters.push(attachSplitter(ctx.el('split-insp'), {
    axis: 'x', grow: -1, win, doc, controls: 'inspector', label: t('layout.resize_inspector'), collapsedText: t('layout.collapsed'),
    size: () => (inspOpen() ? cur.insp : null),
    limits: () => limitsFor('insp', vp().w, vp().h, layout.rail ? cur.rail : RAIL_MINI),
    set: (px, { commit }) => {
      if (px === null) { if (layout.inspector) { layout.inspector = false; paintLayout(); } }
      else { mine().insp = px; if (!layout.inspector) { layout.inspector = true; paintLayout(); } else applySizes(false); }
      if (commit) { saveLayout(); saveSizes(); }
    },
    reset: () => { delete mine().insp; applySizes(); },
    toggle: () => ctx.layout.toggleInspector(),
  }));
  // The drawer: its top edge. Dragged down to the strip it closes; Enter (or Maximise) fills the window.
  splitters.push(attachSplitter(grip, {
    axis: 'y', grow: -1, win, doc, controls: 'drawer', label: t('drawer.resize'), collapsedText: t('layout.collapsed'),
    size: () => (ctx.drawer.current() ? (drawerState.max ? Math.max(160, vp().h - 120) : cur.drawer) : null),
    limits: () => limitsFor('drawer', vp().w, vp().h),
    set: (px, { commit }) => {
      drawerState.max = false;
      if (px === null) { if (commit) ctx.drawer.close(); }
      else { mine().drawer = px; applySizes(false); }
      if (commit) saveSizes();
    },
    reset: () => { drawerState.max = false; delete mine().drawer; applySizes(); },
    toggle: () => { drawerState.max = !drawerState.max; applySizes(); },
  }));
  // The drawer's own columns: the serial ports list (from ui/serial.js) and the live values beside the log.
  ctx.panes = {
    column(el, pane, opts = {}) {
      const sp = attachSplitter(el, {
        axis: 'x', grow: pane === 'ports' ? 1 : -1, win, doc, label: t(pane === 'live' ? 'layout.resize_live' : pane === 'detail' ? 'layout.resize_detail' : 'layout.resize_ports'), collapsedText: t('layout.collapsed'),
        size: () => (pane === 'ports' && cur.portsHidden ? null : cur[pane]),
        limits: () => limitsFor(pane, vp().w, vp().h),
        set: (px, { commit }) => {
          if (px === null) {
            if (pane === 'ports') sizes.cols.portsHidden = true;
            else if (commit) opts.collapse?.();
          } else { sizes.cols[pane] = px; if (pane === 'ports') delete sizes.cols.portsHidden; }
          applySizes(commit);
        },
        reset: () => { delete sizes.cols[pane]; delete sizes.cols[`${pane}Hidden`]; applySizes(); },
        toggle: () => { if (pane === 'ports') { if (sizes.cols.portsHidden) delete sizes.cols.portsHidden; else sizes.cols.portsHidden = true; applySizes(); } else opts.collapse?.(); },
      });
      splitters.push(sp);
      return { refresh: sp.refresh, dispose() { sp.dispose(); const i = splitters.indexOf(sp); if (i >= 0) splitters.splice(i, 1); } };
    },
    sizes: () => ({ ...cur }),
    reset() { for (const k of Object.keys(sizes)) sizes[k] = {}; drawerState.max = false; layout.rail = true; layout.inspector = true; saveLayout(); paintLayout(); applySizes(); },
  };
  maxBtn.addEventListener('click', () => { drawerState.max = !drawerState.max; if (!ctx.drawer.current()) ctx.drawer.open('serial'); applySizes(); });
  win.addEventListener('resize', () => applySizes(false));
  ctx.drawerSize = {
    apply: applySizes,
    set: (px, max = false) => { if (px === null) delete mine().drawer; else mine().drawer = px; drawerState.max = max; applySizes(); },
  };
  ctx.fitSoon = () => win.setTimeout(() => map.call('fit', { all: true }).catch(() => {}), 400);

  // ----- actions: one registry for the + menu, the palette, the empty states and the keys -----
  async function newSim() {
    const r = await ctx.prompt({ title: t('sim.title'), fields: [
      { name: 'preset', label: t('sim.preset'), type: 'select', value: 'climate', options: ['climate', 'blink', 'door', 'power', 'motion'].map((p) => ({ value: p, label: t(`sim.preset.${p}`) })) },
      { name: 'name', label: t('sim.name'), maxlength: 60, placeholder: t('sim.name_placeholder') }], submit: t('sim.create') });
    if (!r) return;
    const base = slug(r.name || `sim-${r.preset}`);
    let id = base;
    for (let n = 2; store.state.devices.has(id); n++) id = `${base}-${n}`.slice(0, 40);
    try {
      const res = await ctx.rpc.call('sim.create', { preset: r.preset, id, ...(r.name ? { name: r.name } : {}), start: true });
      if (res?.device) { store.update(['devices'], (s) => upsertDevice(s, res.device)); ctx.select({ kind: 'device', id: res.device.id }); }
    } catch (err) { ctx.toaster.error(err); }
  }
  const ACTIONS = [];
  const action = (id, group, ic, labelKey, run, key = '') => ACTIONS.push({ id, group, icon: ic, labelKey, run, key });
  // The board catalogue for the board model picker (studio/catalogue/boards.json; lib/boards.js).
  let boardCat = { chips: [], boards: [] };
  loadCatalogue((u) => win.fetch(u)).then((c) => { boardCat = c; });
  ctx.boardCatalogue = () => boardCat;
  action('device.add', 'add', 'plus', 'act.add_device', () => ctx.addWizard?.open());
  action('devices.manage', 'view', 'table', 'act.manage_devices', () => ctx.devmgr?.toggle(), 'D');
  action('sim.new', 'add', 'sim', 'act.new_sim', () => newSim());
  action('device.real', 'add', 'usb', 'act.add_real', () => ctx.drawer.open('serial'));
  action('context.draw', 'add', 'draw', 'act.draw_context', () => ctx.mapActions.context(), 'C');
  action('context.building', 'add', 'building', 'act.building', () => ctx.mapActions.building(), 'B');
  action('model.import', 'add', 'model', 'act.model', () => ctx.mapActions.model(), 'M');
  action('ws.open', 'workspace', 'folderOpen', 'act.ws_open', () => ctx.workspace.openFolder());
  action('ws.export', 'workspace', 'download', 'act.ws_export', () => ctx.workspace.exportTo());
  action('ws.demo', 'workspace', 'demo', 'act.ws_demo', () => ctx.workspace.loadDemo());
  action('ws.new', 'workspace', 'fileNew', 'act.ws_new', () => ctx.workspace.newEmpty());
  action('sketch.new', 'sketch', 'fileNew', 'act.sketch_new', () => { ctx.drawer.open('sketch'); panes.sketch.newSketch?.(); });
  action('sketch.open', 'sketch', 'upload', 'act.sketch_open', () => { ctx.drawer.open('sketch'); panes.sketch.openImport?.(); });
  action('sketch.compile', 'sketch', 'build', 'act.compile', () => { if (ctx.drawer.current() !== 'sketch') ctx.drawer.open('sketch'); panes.sketch.compile(); }, 'Ctrl+B');
  action('sketch.flash', 'sketch', 'flash', 'act.flash', () => { if (ctx.drawer.current() !== 'sketch') ctx.drawer.open('sketch'); panes.sketch.flash(); }, 'Ctrl+U');
  action('drawer.serial', 'view', 'serial', 'act.serial', () => ctx.drawer.open('serial'), 'L');
  action('drawer.sketch', 'view', 'code', 'act.sketch', () => ctx.drawer.open('sketch'), 'E');
  action('drawer.events', 'view', 'events', 'act.events', () => ctx.drawer.open('events'), 'V');
  action('map.search', 'view', 'search', 'act.place_search', () => ctx.mapChrome.openSearch(), 'Ctrl+F');
  action('map.home', 'view', 'home', 'act.go_home', () => ctx.mapChrome.goHome(), '0');
  action('map.set_home', 'view', 'home', 'act.set_home', () => ctx.mapChrome.setHomeHere());
  action('map.fit', 'view', 'fit', 'act.fit', () => ctx.mapChrome.fitAll(), 'A');
  action('map.nav', 'view', 'orbit', 'act.nav_mode', () => ctx.mapChrome.toggleNavMode(), 'O');
  action('map.style', 'view', 'palette', 'act.map_style', () => ctx.mapChrome.cycleStyle(), 'S');
  action('map.legend', 'view', 'legend', 'act.legend', () => ctx.mapChrome.toggleLegend(), 'G');
  action('layout.rail', 'view', 'sidebar', 'act.rail', () => ctx.layout.toggleRail(), '\\');
  action('layout.inspector', 'view', 'panel', 'act.inspector', () => ctx.layout.toggleInspector(), 'I');
  action('settings', 'help', 'gear', 'act.settings', () => ctx.el('btn-settings').click());
  action('shortcuts', 'help', 'keyboard', 'act.shortcuts', () => dialogs.openShortcuts(), '?');
  action('about', 'help', 'info', 'act.about', () => dialogs.openAbout(), 'F1');
  ctx.actions = {
    list: () => ACTIONS.map((a) => ({ id: a.id, group: a.group, icon: a.icon, key: a.key, label: t(a.labelKey), words: t.has(`${a.labelKey}_words`) ? t(`${a.labelKey}_words`) : '' })),
    run: (id) => { const a = ACTIONS.find((x) => x.id === id); if (a) a.run(); return !!a; },
  };

  // ----- panels -----
  mountMembership(ctx);
  const sidebar = mountSidebar(ctx);
  mountInspector(ctx);
  const serial = mountSerial(ctx);
  panes.serial = serial;
  panes.sketch = mountSketch(ctx);
  ctx.sketchView = panes.sketch;
  panes.events = mountEvents(ctx);
  const dialogs = mountDialogs(ctx);
  mountWorkspace(ctx);
  mountPalette(ctx);
  mountFirstRun(ctx);
  ctx.mapChrome = mountMapChrome(ctx);
  mountKinds(ctx);
  ctx.boards = mountConnBar(ctx);
  ctx.addWizard = createAddWizard(ctx, { catalogue: () => boardCat });
  const devmgr = mountDevMgr(ctx, { catalogue: () => boardCat, wizard: ctx.addWizard });
  ctx.panes.column(devmgr.split, 'detail', { collapse: () => devmgr.setView({ active: null }) });
  ctx.el('rail-manage').addEventListener('click', () => devmgr.show());
  store.subscribe((changes) => { if (changes.some((c) => c === 'ports' || c === 'devices') && ctx.el('dlg-wizard').open) ctx.addWizard.paint(); });
  ctx.drawer.close();
  paintLayout();
  paintDrawerStatus();
  // The rail's + menu and the top bar's search box.
  function paintAddMenu() {
    ctx.rerender(ctx.el('rail-add-items'), () => ['device.add', 'devices.manage', 'sim.new', 'device.real', 'context.draw', 'context.building'].map((id) => {
      const a = ctx.actions.list().find((x) => x.id === id);
      return ctx.h('button', { type: 'button', role: 'menuitem', dataset: { fk: `add:${id}` }, onclick: () => { ctx.el('rail-add').removeAttribute('open'); ctx.actions.run(id); } },
        icon(ctx.s, a.icon), ctx.h('span', { text: a.label }), a.key ? ctx.h('kbd', { text: a.key }) : null);
    }));
    ctx.el('rail-add').querySelector('summary')?.setAttribute('aria-label', t('side.add'));
    ctx.el('rail-add').querySelector('summary')?.setAttribute('data-tip', t('side.add'));
    ctx.el('rail-manage').setAttribute('aria-label', t('side.manage'));
    ctx.el('rail-manage').setAttribute('data-tip', `${t('side.manage')}  D`);
  }
  paintAddMenu();
  ctx.el('cmd-box').addEventListener('click', () => ctx.palette.open(''));

  // ----- language: follows Omarchy's choice live (theme.show, then theme.changed) -----
  let langWanted = t.lang;
  async function switchLanguage(lang) {
    langWanted = lang;
    const next = await loadI18n((u) => win.fetch(u), lang);
    if (langWanted !== lang) return; // a newer change arrived while this one was loading
    t.use(next);
    doc.documentElement.lang = t.lang;
    doc.documentElement.dir = t.dir;
    translateStatic(t);
    // Views captured `t` itself, which now answers in the new language: ask them to repaint. An approval sheet that
    // is already showing is left alone (repainting it would move focus and re-arm Approve); open dialogs keep their
    // words until they are opened again.
    paintLayout();
    paintAddMenu();
    for (const [id, key] of [['split-rail', 'layout.resize_rail'], ['split-insp', 'layout.resize_inspector'], ['drawer-grip', 'drawer.resize']]) ctx.el(id).setAttribute('aria-label', t(key));
    store.update(['lang', 'devices', 'telemetry', 'contexts', 'rules', 'summaries', 'events', 'jobs', 'ports', 'sims', 'status']);
    if (store.state.conn !== 'open') ctx.rpc.onState(store.state.conn);
  }
  store.subscribe((changes, s) => {
    if (!changes.includes('theme')) return;
    const lang = pickLanguage(s.theme?.language, win.navigator.language);
    if (lang !== langWanted) switchLanguage(lang).catch((err) => console.warn('language', err.message));
  });

  // ----- store → map, theme, chips, announcements -----
  const pushDevices = () => map.call('setDevices', viewDevices(store.state, ctx.kindFilter?.shows)).catch(() => {});
  const pushDevicesSoon = throttle(pushDevices, 500, win);
  const jobsEl = ctx.el('jobs');
  const chip = ctx.el('demo-chip');
  let lastEventId = null;
  store.subscribe((changes, s) => {
    if (changes.includes('theme')) {
      // The map gets the theme through the map chrome, transformed by the chosen map style (lib/mapstyle.js).
      applyTheme(doc.documentElement, s.theme);
    }
    // Telemetry alone repaints the markers at most twice a second (there may be hundreds of devices);
    // anything else (devices, rules, the type filter) at once.
    if (changes.some((c) => ['devices', 'rules', 'filter'].includes(c))) pushDevices();
    else if (changes.includes('telemetry')) pushDevicesSoon();
    if (changes.some((c) => ['contexts', 'rules', 'summaries'].includes(c))) map.call('setContexts', viewContexts(s)).catch(() => {});
    if (changes.includes('map:areas') || changes.includes('devices')) {
      if (changes.includes('map:areas')) map.call('setAreas', s.map.areas || []).catch(() => {});
      chip.hidden = !isDemoWorkspace(s.map.areas, [...s.devices.values()]);
      chip.textContent = DEMO.chip;
    }
    if (changes.includes('models')) map.call('setModels', { assets: s.models.models || [], instances: s.models.instances || [] }).catch(() => {});
    if (changes.includes('map:changed:home') || changes.includes('map:changed:areas')) refresh.map();
    if (changes.includes('map:changed:models') || changes.includes('map:changed:instances')) refresh.models();
    if (changes.includes('contexts:stale')) refresh.contexts();
    if (changes.includes('rules:stale')) refresh.rules();
    if (changes.includes('jobs')) {
      const job = [...s.jobs.values()].pop();
      jobsEl.textContent = job ? t('jobs.running', job.phase || t(`jobs.kind.${job.kind}`), typeof job.percent === 'number' ? `${Math.round(job.percent)} %` : '') : '';
    }
    if (changes.includes('events') && s.events[0] && s.events[0].id !== lastEventId) {
      lastEventId = s.events[0].id;
      const e = s.events[0];
      const name = (id) => s.devices.get(id)?.name || id;
      const say = { device_offline: () => t('announce.offline', name(e.device_id)), device_online: () => t('announce.online', name(e.device_id)),
        rule_triggered: () => t('announce.rule_triggered', e.message), rule_cleared: () => t('announce.rule_cleared', e.message) }[e.type];
      if (say) ctx.toaster.announce(say());
      if (e.type?.startsWith('rule_')) refresh.rules();
    }
  });
  // The members of the selected context stand out on the map (a view extension until the bridge has it: request U1).
  let lit = '';
  store.subscribe((changes, s) => {
    if (!changes.some((c) => c === 'selection' || c === 'members' || c === 'devices')) return;
    const ids = s.selection?.kind === 'context' ? ctx.membership.membersOf(s.selection.id).map((m) => m.device_id) : null;
    const key = ids ? ids.join(',') + '|' + s.selection.id : '';
    if (key === lit) return;
    lit = key;
    try { map.ext?.setHighlight?.(ids); } catch { /* plan view: no highlight */ }
  });

  // Menus (<details class="menu">): a click elsewhere or Esc closes them; choosing an item closes the top bar's.
  doc.addEventListener('click', (ev) => {
    for (const m of doc.querySelectorAll('details.menu[open]')) if (!m.contains(ev.target)) m.removeAttribute('open');
    const item = ev.target?.closest?.('#top-more-items button');
    if (item) ctx.el('top-more').removeAttribute('open');
    // One menu at a time: opening one closes the others.
    const opened = ev.target?.closest?.('details.menu > summary')?.parentNode;
    if (opened) for (const m of doc.querySelectorAll('details.menu[open]')) if (m !== opened && !m.contains(opened)) m.removeAttribute('open');
  });
  doc.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const m = ev.target?.closest?.('details.menu[open]');
    if (m) { ev.preventDefault(); ev.stopPropagation(); m.removeAttribute('open'); m.querySelector('summary')?.focus(); }
  }, true);

  // map.focus from an agent or the CLI: move the camera as asked.
  store.subscribe((changes, s) => {
    if (!changes.includes('focus') || !s.focus) return;
    const f = s.focus;
    if (f.camera) map.call('setCamera', { camera: f.camera }).catch(() => {});
    else if (f.device_id) { ctx.select({ kind: 'device', id: f.device_id }); map.call('fit', { device_id: f.device_id }).catch(() => {}); }
    else if (f.context_id) { ctx.select({ kind: 'context', id: f.context_id }); map.call('fit', { context_id: f.context_id }).catch(() => {}); }
  });

  // ----- initial snapshot, then live notifications -----
  async function initialLoad() {
    const call = (m, p = {}) => ctx.rpc.call(m, p).catch((err) => { console.warn(m, err.message); return null; });
    const [status, devices, latest, contexts, rules, approvals, theme, mapInfo, models, ports, events, sims] = await Promise.all([
      call('system.status'), call('device.list'), call('telemetry.latest'), call('context.list'), call('rule.list'),
      call('approval.list'), call('theme.show'), call('map.show'), call('model.list'), call('serial.ports'), call('event.list', { limit: 200 }), call('sim.list'),
    ]);
    store.update(['status', 'devices', 'telemetry', 'contexts', 'contexts:loaded', 'rules', 'approvals', 'theme', 'map:areas', 'models', 'ports', 'events', 'sims'], (s) => {
      s.status = status;
      if (devices) { s.devices = new Map(); for (const d of devices.devices || []) upsertDevice(s, d); }
      if (latest) addSamples(s, latest.samples);
      if (contexts) s.contexts = new Map((contexts.contexts || []).map((c) => [c.id, c]));
      if (rules) s.rules = new Map((rules.rules || []).map((r) => [r.id, r]));
      if (approvals) for (const a of approvals.approvals || []) if (a.state === 'pending') s.approvals.set(a.id, { approval: a, method: '', params_summary: '' });
      if (theme?.theme) s.theme = theme.theme;
      if (mapInfo) s.map = mapInfo;
      if (models) s.models = models;
      if (ports) setPorts(s, ports.ports);
      if (events) for (const e of [...(events.events || [])].reverse()) addEvent(s, e);
      if (sims) s.sims = new Map((sims.sims || []).map((x) => [x.spec.id, x]));
    });
    if (mapInfo?.home) map.call('setCamera', { camera: { lat: mapInfo.home.lat, lon: mapInfo.home.lon, zoom: mapInfo.home.zoom ?? 16 }, animate: false }).catch(() => {});
    for (const c of store.state.contexts.values()) {
      call('context.summary', { context_id: c.id, window_s: 300 }).then((sm) => sm && store.update(['summaries'], (s) => s.summaries.set(c.id, sm)));
    }
    if (snap && !snapDone) {
      snapDone = true;
      // Let the store listeners hand areas, devices, contexts and models to the view, frame what was asked for,
      // then wait until the view has loaded every file and painted. The daemon screenshots on this flag.
      await new Promise((r) => win.setTimeout(r, 50));
      await map.call('setOptions', { labels: snap.labels }).catch(() => {});
      // Selected first: the view frames a context with the members the selection highlights.
      if (snap.device_id || snap.context_id) ctx.select(snap.device_id ? { kind: 'device', id: snap.device_id } : { kind: 'context', id: snap.context_id });
      await frameSnapshot(map, snap).catch(() => {});
      await map.call('whenIdle').catch(() => {});
      win.__twinletSnapshotCamera = await map.call('getCamera').catch(() => null);
      win.__twinletSnapshot = 'ready';
      doc.title = 'twinlet-snapshot-ready';
    }
    // Subscribing after the snapshot: everything that arrives from here on is newer than what was just read.
    await call('events.subscribe', { topics: TOPICS });
    markReady();
    if (!startDone) {
      startDone = true;
      const sel = start.device_id && store.state.devices.has(start.device_id) ? { kind: 'device', id: start.device_id }
        : start.context_id && store.state.contexts.has(start.context_id) ? { kind: 'context', id: start.context_id } : null;
      if (sel) { ctx.select(sel); ctx.fly(); }
    }
  }
  let startDone = false;
  let snapDone = false;

  // ----- keyboard -----
  doc.addEventListener('keydown', (ev) => {
    if (doc.querySelector('dialog[open]')) return; // dialogs handle their own keys (Esc closes them)
    const action = actionFor(ev, { typing: isTypingTarget(ev.target) });
    if (!action) return;
    // The device manager covers the map: it takes Esc, D and /, and the map's own keys do nothing under it.
    if (ctx.devmgr?.isOpen() && ctx.devmgr.key(action, ev)) return;
    const run = {
      palette: () => ctx.palette.open(''),
      rail: () => ctx.layout.toggleRail(),
      inspector: () => ctx.layout.toggleInspector(),
      devices: () => ctx.devmgr?.toggle(),
      shortcuts: () => dialogs.openShortcuts(),
      about: () => dialogs.openAbout(),
      filter: () => sidebar.focusFilter(),
      'drawer:serial': () => ctx.drawer.toggle('serial'),
      'drawer:sketch': () => ctx.drawer.toggle('sketch'),
      'drawer:events': () => ctx.drawer.toggle('events'),
      compile: () => { if (ctx.drawer.current() !== 'sketch') ctx.drawer.open('sketch'); panes.sketch.compile(); },
      flash: () => { if (ctx.drawer.current() !== 'sketch') ctx.drawer.open('sketch'); panes.sketch.flash(); },
      mark: () => { if (ctx.drawer.current() !== 'serial') ctx.drawer.open('serial'); ctx.serialView?.mark(); },
      undo: async () => { const u = undo.pop(); if (u) { await u.undo(); redo.push(u); } },
      redo: async () => { const r = redo.pop(); if (r) { await r.redo(); undo.push(r); } },
      cancel: () => {
        // Esc steps back one thing: a map mode, then a text field, then the inspector (the selection).
        const inMode = !!hint.textContent;
        ctx.mapActions.cancel();
        if (isTypingTarget(ev.target)) ev.target.blur();
        else if (!inMode && store.state.selection && !ev.target?.closest?.('.drawer')) {
          const back = store.state.selection;
          ctx.select(null);
          doc.querySelector(`[data-fk="${back.kind}:${back.id}:head"]`)?.focus?.({ preventScroll: true });
        }
      },
      fly: () => ctx.fly(),
      home: () => ctx.mapChrome.goHome(),
      'place-search': () => ctx.mapChrome.openSearch(),
      'zoom-in': () => ctx.mapChrome.zoomBy(1),
      'zoom-out': () => ctx.mapChrome.zoomBy(-1),
      north: () => ctx.mapChrome.north(),
      tilt: () => ctx.mapChrome.tilt(),
      'fit-all': () => ctx.mapChrome.fitAll(),
      'nav-mode': () => ctx.mapChrome.toggleNavMode(),
      'layer:buildings': () => ctx.mapChrome.toggleLayer('buildings'),
      'layer:contexts': () => ctx.mapChrome.toggleLayer('contexts'),
      'layer:labels': () => ctx.mapChrome.toggleLayer('labels'),
      'map-style': () => ctx.mapChrome.cycleStyle(),
      legend: () => ctx.mapChrome.toggleLegend(),
      heat: () => ctx.heat?.toggleHeat(),
      rotate: async () => { ctx.mapChrome.dismissHint(); const c = await map.call('getCamera'); map.call('setCamera', { camera: { ...c, bearing: ((c.bearing ?? 0) + 30) % 360, pitch: (c.pitch ?? 0) > 0 ? c.pitch : 50 } }); },
      place: () => ctx.mapActions.place(),
      lower: () => ctx.mapActions.height(-0.5),
      raise: () => ctx.mapActions.height(0.5),
      context: () => ctx.mapActions.context(),
      building: () => ctx.mapActions.building(),
      model: () => ctx.mapActions.model(),
      up: () => sidebar.move(-1),
      down: () => sidebar.move(1),
    }[action];
    if (!run) return;
    // Ctrl+F is place search on the map; over the device manager or in the drawer (the serial log) it stays the
    // browser's find.
    if (action === 'place-search' && (ctx.devmgr?.isOpen() || ev.target?.closest?.('.drawer'))) return;
    // Arrow keys belong to whatever has focus unless it is the page itself.
    if ((action === 'up' || action === 'down') && ev.target !== doc.body) return;
    ev.preventDefault();
    run();
  });

  // studio.open {view}: About opens at once (it fills in the runtime version when the snapshot arrives); the
  // drawers open on their tab. "map" is the default layout.
  if (start.view === 'about') dialogs.openAbout();
  else if (start.view === 'serial' || start.view === 'sketch' || start.view === 'events') ctx.drawer.open(start.view);

  // Exposed for the end-to-end test and for debugging in the studio's own window. Same-origin only.
  win.__twinlet = { store, rpc: ctx.rpc, ctx };
  ctx.rpc.connect();
}

main().catch((err) => {
  console.error(err);
  const conn = doc.getElementById('conn');
  if (conn) conn.textContent = String(err?.message || err);
});
