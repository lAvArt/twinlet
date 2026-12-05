// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Everything the studio lays over the map: the toolbar (Pan | Orbit, zoom, Home and its menu, compass / reset north,
// 2D-3D tilt, fit all, the orbit pad, layers and map style), place search (top left; ui/placesearch.js), the scale
// bar, the legend, the first-use hint, and the map's empty, offline and error states. Navigation itself (drags, wheel, touchpad, touch, keys on the focused map) is the view's
// (studio/map/nav.js); this file keeps the person's choices (twinlet.nav) and hands them over through view.ext.nav.
// It drives the view only through contracts/viewer/bridge.json (setCamera, getCamera, fit, setOptions, setTheme),
// so it works the same over the 3D view and the plan view; layer visibility uses the view's optional `ext`
// (docs/design/10-requests-UI2.md) and the buttons that need it are hidden when a view has none.
// Map style presets are Theme -> Theme transforms (lib/mapstyle.js) handed to the view with setTheme, so they follow
// every live Omarchy theme change. Preferences are remembered in localStorage (per browser profile).

import { NAV_PREFS_KEY, PRESETS, needleRotation, nextPreset, presetTheme, readNavPrefs, readPrefs, scaleBar, tiltCamera } from '../lib/mapstyle.js';
import { describeHome, formatLatLon, homeLabel, makeHome, shortLabel, shouldAutoHome } from '../lib/place.js';
import { normalizeTheme } from '../lib/theme.js';
import { icon as setIcon } from './icons.js';
import { createPlaceSearch } from './placesearch.js';

const PREFS_KEY = 'twinlet.map';
// The first-use hint stays this long after the map was first used, saying what the input was taken for.
const HINT_LINGER_MS = 4000;
// The orbit pad: one press turns or tilts by a step; holding keeps going at a rate (degrees, degrees per second).
const PAD = { turn: 15, tilt: 10, turnRate: 75, tiltRate: 40 };

export function mountMapChrome(ctx) {
  const { h, s, t, store } = ctx;
  const stage = ctx.el('stage');
  const map = ctx.map;
  const ext = map.ext || null;
  const real = ctx.mapIsReal;
  let prefs = { style: 'theme', layers: { buildings: true, contexts: true, labels: true }, legend: false, hintSeen: false };
  try { prefs = readPrefs(ctx.win.localStorage.getItem(PREFS_KEY)); } catch { /* private window: defaults */ }
  const save = () => { try { ctx.win.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* not kept */ } };
  let camera = { lat: 0, lon: 0, zoom: 15, pitch: 0, bearing: 0 };
  let studioTheme = normalizeTheme(null);
  // Navigation: the Pan / Orbit mode (Space held = the other one for now), what touchpad scrolling does, the hint.
  const navApi = ext?.nav || null;
  const canOrbit = real && !!navApi;
  let nav = { mode: 'pan', touchpad: 'pan', hintSeen: false };
  try { nav = readNavPrefs(ctx.win.localStorage.getItem(NAV_PREFS_KEY)); } catch { /* private window: defaults */ }
  const saveNav = () => { try { ctx.win.localStorage.setItem(NAV_PREFS_KEY, JSON.stringify(nav)); } catch { /* not kept */ } };
  let spaceHeld = false;
  let detected = null; // 'mouse' | 'touchpad' | 'touch', from the gestures seen

  // ---------- icons: the studio's one set (ui/icons.js) ----------
  const icon = (name) => setIcon(s, name);
  const ICONS = { plus: 'plus', minus: 'minus', fit: 'fit', layers: 'layers', legend: 'legend', close: 'close', pan: 'hand', orbit: 'orbit',
    turnLeft: 'turnLeft', turnRight: 'turnRight', tiltUp: 'tiltUp', tiltDown: 'tiltDown' };

  // Every toolbar button has a tooltip with its name and key (data-tip, drawn in CSS) and an accessible name.
  const button = (id, label, key, body, onclick, extra = {}) => h('button', {
    type: 'button', id, class: 'mc-btn', 'data-tip': key ? `${label}  ${key}` : label, 'aria-label': label,
    ...(key ? { 'aria-keyshortcuts': key } : {}), onclick, ...extra,
  }, body);

  // ---------- toolbar ----------
  const needle = s('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false', class: 'ico needle' },
    s('path', { d: 'M8 1.5 10.5 8h-5z', class: 'north' }), s('path', { d: 'M8 14.5 5.5 8h5z', class: 'south' }));
  const tiltLabel = h('span', { class: 'mc-text', text: '3D' });
  const btnIn = button('map-zoom-in', t('mapui.zoom_in'), '+', icon(ICONS.plus), () => zoomBy(1));
  const btnOut = button('map-zoom-out', t('mapui.zoom_out'), '-', icon(ICONS.minus), () => zoomBy(-1));
  const btnNorth = button('map-north', t('mapui.north'), 'N', needle, () => north());
  const btnTilt = button('map-tilt', t('mapui.tilt'), 'T', tiltLabel, () => tilt(), { 'aria-pressed': 'false' });
  const btnFit = button('map-fit', t('mapui.fit'), 'A', icon(ICONS.fit), () => fitAll());
  // Home: the button goes there (or, with none yet, opens its menu); the chevron opens the menu (what home is, Go
  // home, Set home to this view). The button says whether there is a home.
  const btnHome = button('map-home', t('mapui.home_go'), '0', icon('home'), () => goHome());
  const btnHomeMenu = h('button', { type: 'button', id: 'map-home-menu', class: 'mc-btn mc-chev', 'aria-label': t('mapui.home_menu'), 'data-tip': t('mapui.home_menu'),
    'aria-expanded': 'false', 'aria-controls': 'map-home-panel', 'aria-haspopup': 'true', onclick: () => toggleHomePanel() }, icon('chevronDown'));
  const homeLabelEl = h('p', { id: 'map-home-label', class: 'mc-home-label' });
  const homeNoteEl = h('p', { id: 'map-home-note', class: 'hint' });
  const btnGoHome = h('button', { type: 'button', id: 'map-home-go', class: 'small', text: t('mapui.home_go'), onclick: () => { toggleHomePanel(false); goHome(); btnHome.focus(); } });
  const btnSetHome = h('button', { type: 'button', id: 'map-home-set', class: 'small', text: t('mapui.home_set_here'), onclick: () => { toggleHomePanel(false); setHomeHere(); btnHome.focus(); } });
  const homePanel = h('div', { id: 'map-home-panel', class: 'mc-panel mc-home-panel', role: 'group', 'aria-label': t('mapui.home'), hidden: true },
    h('div', { class: 'mc-panel-title', text: t('mapui.home') }), homeLabelEl, homeNoteEl, h('div', { class: 'mc-home-acts' }, btnGoHome, btnSetHome));
  const btnLayers = button('map-layers', t('mapui.layers'), null, icon(ICONS.layers), () => togglePanel(), { 'aria-expanded': 'false', 'aria-controls': 'map-layers-panel', 'aria-haspopup': 'true' });
  // The legend is a labelled button at the bottom left that opens a popover (closed by default, remembered).
  const btnLegend = h('button', { type: 'button', id: 'map-legend-btn', class: 'legend-btn', 'aria-expanded': 'false', 'aria-controls': 'map-legend', 'aria-keyshortcuts': 'G', title: `${t('mapui.legend')} (G)`, onclick: () => toggleLegend() },
    icon(ICONS.legend), h('span', { text: t('mapui.legend') }));
  // Pan | Orbit: what a plain drag does. Pressed state on the toolbar; O switches; Space held swaps for now.
  const btnPan = button('map-nav-pan', t('mapui.nav_pan_tip'), 'O', icon(ICONS.pan), () => setNavMode('pan'), { 'aria-pressed': 'true', 'aria-label': t('mapui.nav_pan') });
  const btnOrbit = button('map-nav-orbit', t('mapui.nav_orbit_tip'), 'O', icon(ICONS.orbit), () => setNavMode('orbit'), { 'aria-pressed': 'false', 'aria-label': t('mapui.nav_orbit') });
  const modeGroup = h('div', { class: 'mc-group mc-mode', role: 'group', 'aria-label': t('mapui.nav_mode') }, btnPan, btnOrbit);
  // The orbit pad: press for a step, hold to keep turning or tilting (for precision, and without a pointer: Shift+arrows).
  const padButton = (id, label, key, aria, ic, spec) => {
    const b = button(id, label, key, icon(ic), (ev) => { if (ev.detail === 0) padStep(spec); }, { 'aria-keyshortcuts': aria });
    b.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || b.disabled) return;
      try { b.setPointerCapture(ev.pointerId); } catch { /* synthetic */ }
      padStep(spec);
      navApi?.hold({ bearing: Math.sign(spec.bearing || 0) * PAD.turnRate, pitch: Math.sign(spec.pitch || 0) * PAD.tiltRate });
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(type, () => navApi?.hold(null));
    return b;
  };
  const btnTurnL = padButton('map-turn-left', t('mapui.turn_left'), 'Shift+←', 'Shift+ArrowLeft', ICONS.turnLeft, { bearing: -PAD.turn });
  const btnTurnR = padButton('map-turn-right', t('mapui.turn_right'), 'Shift+→', 'Shift+ArrowRight', ICONS.turnRight, { bearing: PAD.turn });
  const btnTiltUp = padButton('map-tilt-up', t('mapui.tilt_up'), 'Shift+↑', 'Shift+ArrowUp', ICONS.tiltUp, { pitch: PAD.tilt });
  const btnTiltDown = padButton('map-tilt-down', t('mapui.tilt_down'), 'Shift+↓', 'Shift+ArrowDown', ICONS.tiltDown, { pitch: -PAD.tilt });
  const pad = h('div', { class: 'mc-group mc-pad', role: 'group', 'aria-label': t('mapui.pad') }, btnTurnL, btnTurnR, btnTiltUp, btnTiltDown);
  if (!real) {
    for (const b of [btnNorth, btnTilt, btnOrbit, btnTurnL, btnTurnR, btnTiltUp, btnTiltDown]) { b.disabled = true; b.dataset.tip = t('mapui.plan_only'); }
  }

  const layerBox = (name, key) => {
    const input = h('input', { type: 'checkbox', id: `map-layer-${name}`, checked: prefs.layers[name], onchange: () => setLayer(name, input.checked) });
    return h('label', { class: 'mc-check', title: `${t(`mapui.layer_${name}`)} (${key})` }, input, h('span', { text: t(`mapui.layer_${name}`) }), h('kbd', { text: key }));
  };
  const styleRadios = PRESETS.map((p) => {
    const input = h('input', { type: 'radio', name: 'map-style', value: p, id: `map-style-${p}`, checked: prefs.style === p, onchange: () => setStyle(p) });
    return h('label', { class: 'mc-radio' }, input, h('span', { class: `mc-swatch sw-${p}`, 'aria-hidden': 'true' }), h('span', { text: t(`mapui.style_${p}`) }));
  });
  const layerRows = [layerBox('labels', '3')];
  if (ext?.setLayers) layerRows.unshift(layerBox('contexts', '2'));
  if (ext?.setLayers && real) layerRows.unshift(layerBox('buildings', '1'));
  const panel = h('div', { id: 'map-layers-panel', class: 'mc-panel', role: 'group', 'aria-label': t('mapui.layers'), hidden: true },
    h('div', { class: 'mc-panel-title', text: t('mapui.show') }), ...layerRows,
    h('div', { class: 'mc-panel-title', text: t('mapui.style') }),
    h('div', { role: 'radiogroup', 'aria-label': t('mapui.style'), class: 'mc-radios' }, ...styleRadios),
    h('p', { class: 'hint', text: t('mapui.style_hint') }));
  const toolbar = h('div', { class: 'map-toolbar', role: 'toolbar', 'aria-label': t('mapui.toolbar'), 'data-map-obstacle': '' },
    modeGroup,
    h('div', { class: 'mc-group' }, btnIn, btnOut),
    h('div', { class: 'mc-group mc-home' }, btnHome, btnHomeMenu),
    h('div', { class: 'mc-group' }, btnNorth, btnTilt, btnFit),
    pad,
    h('div', { class: 'mc-group' }, btnLayers),
    panel,
    homePanel);

  // ---------- scale bar ----------
  const scaleLine = h('span', { class: 'mc-scale-line' });
  const scaleText = h('span', { class: 'mc-scale-text' });
  const scale = h('div', { class: 'map-scale', 'aria-hidden': 'true' }, scaleLine, scaleText);

  // ---------- legend ----------
  const item = (shape, label) => h('li', {}, h('span', { class: `lg-shape ${shape}`, 'aria-hidden': 'true' }, shape === 'lg-alert' ? '!' : shape === 'lg-sim' ? 's' : ''), h('span', { text: label }));
  const legend = h('section', { id: 'map-legend', class: 'map-legend', 'aria-label': t('mapui.legend'), hidden: !prefs.legend, tabindex: '-1' },
    h('h3', { text: t('mapui.legend_devices') }),
    h('ul', {},
      item('lg-online', t('mapui.lg_online')), item('lg-sim', t('mapui.lg_sim')), item('lg-offline', t('mapui.lg_offline')),
      item('lg-never', t('mapui.lg_never')), item('lg-pending', t('mapui.lg_pending')), item('lg-alert', t('mapui.lg_alert')),
      item('lg-selected', t('mapui.lg_selected'))),
    h('h3', { text: t('mapui.legend_contexts') }),
    h('ul', {}, item('lg-ctx', t('mapui.lg_ctx')), item('lg-ctx-alert', t('mapui.lg_ctx_alert')), item('lg-ctx-selected', t('mapui.lg_ctx_selected'))),
    h('p', { class: 'hint', text: t('mapui.lg_labels') }));

  // ---------- first-use hint ----------
  // It speaks to the input in use (a touch screen from the start; a touchpad or a mouse once one has been seen) and
  // to the mode; once the map has been used it says what it saw for a few seconds, then goes, for good.
  const hintText = h('span', { id: 'map-firsthint-text' });
  const hint = h('div', { class: 'map-firsthint', role: 'note', hidden: nav.hintSeen, 'data-map-obstacle': '' }, hintText,
    h('button', { type: 'button', id: 'map-hint-close', class: 'mc-btn', 'aria-label': t('mapui.hint_close'), title: t('mapui.hint_close'), onclick: () => dismissHint() }, icon(ICONS.close)));
  const inputKind = () => detected || (ctx.win.matchMedia?.('(pointer: coarse)')?.matches ? 'touch' : 'mouse');
  function hintKey() {
    if (!real) return 'mapui.hint_plan';
    const k = inputKind();
    const orbit = effectiveMode() === 'orbit';
    if (k === 'touch') return 'mapui.hint_touch';
    if (k === 'touchpad') return orbit ? 'mapui.hint_touchpad_orbit' : 'mapui.hint_touchpad';
    return orbit ? 'mapui.hint_mouse_orbit' : 'mapui.hint_mouse';
  }
  const paintHint = () => { hintText.textContent = t(hintKey()); };
  let hintTimer = null;
  function hintUsed() {
    if (nav.hintSeen || hint.hidden) return;
    nav.hintSeen = true;
    saveNav();
    hintTimer = ctx.win.setTimeout(() => { hint.hidden = true; }, HINT_LINGER_MS);
  }
  function dismissHint() {
    ctx.win.clearTimeout(hintTimer);
    hint.hidden = true;
    if (nav.hintSeen) return;
    nav.hintSeen = true;
    saveNav();
  }

  // ---------- states: plan view, area errors, empty map ----------
  const planNote = h('div', { class: 'map-note', role: 'status', hidden: real, title: t('mapui.plan_why') }, t('mapui.plan_note'));
  const errorText = h('span', {});
  const errorBar = h('div', { class: 'map-banner bad', role: 'alert', hidden: true }, errorText,
    h('button', { type: 'button', class: 'small', text: t('mapui.retry'), onclick: () => retryAreas() }),
    h('button', { type: 'button', class: 'small ghost', 'aria-label': t('mapui.dismiss'), title: t('mapui.dismiss'), onclick: () => { errorBar.hidden = true; failed.clear(); } }, icon(ICONS.close)));
  const failed = new Set();
  map.on('error', (p) => {
    if (p.code !== 'AREA_LOAD_FAILED' && p.code !== 'MODEL_LOAD_FAILED') return;
    failed.add(p.message.split(':')[0]);
    errorText.textContent = t('mapui.area_failed', [...failed].join(', '));
    errorBar.hidden = false;
  });
  async function retryAreas() {
    errorBar.hidden = true;
    failed.clear();
    const areas = store.state.map?.areas || [];
    await map.call('setAreas', []).catch(() => {});
    await map.call('setAreas', areas).catch(() => {});
  }

  const empty = h('section', { id: 'map-empty', class: 'map-empty', hidden: true, 'aria-labelledby': 'map-empty-title' });
  // Place search: one component, over the map (top left) or, while the map is empty, inside the empty state.
  const placeSearch = createPlaceSearch(ctx, { downloaded: (r, res, before) => downloaded(r, res, before), used: () => dismissHint() });
  const topLeft = h('div', { class: 'map-topleft' }, placeSearch.el, planNote);

  function renderEmpty() {
    const st = store.state;
    const noAreas = !(st.map?.areas || []).length;
    const firstRunShown = !ctx.el('first-run').hidden;
    const placed = [...st.devices.values()].some((d) => d.position);
    empty.hidden = !noAreas || firstRunShown || st.conn !== 'open';
    const compact = placed || st.contexts.size > 0;
    stage.classList.toggle('map-is-empty', !empty.hidden && !compact);
    if (empty.hidden) {
      if (placeSearch.el.parentNode !== topLeft) topLeft.insertBefore(placeSearch.el, topLeft.firstChild);
      placeSearch.setPlacement('map');
      return;
    }
    empty.classList.toggle('compact', compact);
    const network = st.map?.network !== false;
    const hadFocus = placeSearch.el.contains(ctx.doc.activeElement) ? ctx.doc.activeElement : null;
    ctx.clear(empty);
    empty.appendChild(h('div', { class: 'me-art', 'aria-hidden': 'true' }, ...[0, 1, 2, 3, 4].map((i) => h('span', { class: `me-block b${i}` }))));
    const body = h('div', { class: 'me-body' },
      h('h2', { id: 'map-empty-title', text: t('mapui.empty_title') }),
      h('p', { text: t('mapui.empty_body') }));
    // Offline, the bundled demo is the thing that works: it becomes the main action (the search says how to turn
    // internet features on).
    const demo = h('button', { type: 'button', id: 'map-load-demo', class: network ? '' : 'primary', text: t('mapui.load_demo'), onclick: () => (ctx.workspace ? ctx.workspace.loadDemo() : loadDemo()) });
    body.append(placeSearch.el, h('div', { class: 'me-or' }, h('span', { class: 'muted', text: t('mapui.or') }), demo));
    body.appendChild(h('p', { class: 'hint', text: t('mapui.empty_note') }));
    empty.appendChild(body);
    placeSearch.setPlacement('empty');
    placeSearch.render();
    if (hadFocus && ctx.doc.activeElement !== hadFocus) hadFocus.focus?.();
  }

  // ---------- home ----------
  const homeNow = () => store.state.map?.home || null;
  function paintHome() {
    const home = homeNow();
    const words = describeHome(home);
    btnHome.classList.toggle('no-home', !home);
    btnHome.setAttribute('aria-label', home ? t('mapui.home_go_to', words) : t('mapui.home_none_tip'));
    btnHome.dataset.tip = `${home ? t('mapui.home_go_to', words) : t('mapui.home_none_tip')}  0`;
    homeLabelEl.textContent = home ? words : t('mapui.home_none');
    homeNoteEl.textContent = home ? (home.label ? formatLatLon(home.lat, home.lon) : '') : t('mapui.home_none_hint');
    homeNoteEl.hidden = !homeNoteEl.textContent;
    btnGoHome.disabled = !home;
    btnSetHome.className = home ? 'small' : 'small primary';
  }
  function toggleHomePanel(force) {
    const open = typeof force === 'boolean' ? force : homePanel.hidden;
    if (open) { togglePanel(false); paintHome(); homePanel.style.top = `${btnHome.parentNode?.offsetTop ?? 0}px`; }
    homePanel.hidden = !open;
    btnHomeMenu.setAttribute('aria-expanded', String(open));
    if (open) (btnGoHome.disabled ? btnSetHome : btnGoHome).focus();
  }
  homePanel.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); toggleHomePanel(false); btnHomeMenu.focus(); } });
  /** Fly to the saved home; with none yet, the menu opens and says so. */
  async function goHome() {
    dismissHint();
    const home = homeNow();
    if (!home) { toggleHomePanel(true); return false; }
    await map.call('setCamera', { camera: { lat: home.lat, lon: home.lon, zoom: home.zoom ?? 16, pitch: 0, bearing: 0 } }).catch(() => {});
    ctx.toaster.announce?.(t('mapui.went_home', describeHome(home)));
    return true;
  }
  /** Save a home, say where it is, and offer Undo when there was one before (map.set_home cannot clear a home). */
  async function saveHome(home, { title, message = '', undo = true } = {}) {
    const prev = homeNow();
    try {
      await ctx.rpc.call('map.set_home', { home });
    } catch (err) {
      ctx.toaster.error(err);
      return null;
    }
    store.update(['map:home'], (s) => { s.map = { ...s.map, home }; });
    ctx.toaster.toast({ title: title || t('mapui.home_set', describeHome(home)), message, key: 'map-home',
      action: undo && prev ? { label: t('mapui.undo'), run: () => restoreHome(prev) } : null });
    return home;
  }
  async function restoreHome(prev) {
    try {
      await ctx.rpc.call('map.set_home', { home: prev });
      store.update(['map:home'], (s) => { s.map = { ...s.map, home: prev }; });
      ctx.toaster.toast({ title: t('mapui.home_restored', describeHome(prev)), key: 'map-home' });
    } catch (err) { ctx.toaster.error(err); }
  }
  /** Home = the view now: named after the downloaded area it is in, else its position (no network is asked). */
  async function setHomeHere() {
    const c = await cam();
    return saveHome(makeHome(c, homeLabel(c, { areas: store.state.map?.areas || [] })));
  }
  /** Home = a found place, with its name. */
  const setHomeTo = (place) => saveHome(makeHome({ lat: place.lat, lon: place.lon, zoom: place.zoom ?? 16 }, homeLabel(place, { label: place.label })));
  // After a download: the first area becomes home when there is none yet, and the toast says so.
  async function downloaded(r, res, before) {
    const name = shortLabel(r.label) || res?.area?.name || '';
    if (shouldAutoHome(before)) {
      const done = await saveHome(makeHome({ lat: r.lat, lon: r.lon, zoom: 16 }, name), { title: t('mapui.downloaded_home', name), message: t('mapui.downloaded_home_note'), undo: false });
      if (done) return;
    }
    ctx.toaster.toast({ title: t('mapui.downloaded', name) });
  }
  function openSearch() {
    dismissHint();
    placeSearch.open();
  }

  async function loadDemo() {
    try {
      await ctx.ready; // the studio's first snapshot must not land after the import and hide it
      const res = await ctx.approvals.act('workspace.import', { path: 'demo', mode: 'merge' });
      const a = res?.added || {};
      ctx.toaster.toast({ title: t('mapui.demo_loaded', a.devices ?? 0, a.contexts ?? 0) });
      await Promise.all([ctx.refresh.devices?.(), ctx.refresh.map(), ctx.refresh.contexts(), ctx.refresh.rules(), ctx.refresh.models()]);
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  const foot = h('div', { class: 'map-foot', 'data-map-obstacle': '' }, btnLegend, scale, legend);
  stage.append(toolbar, foot, hint, topLeft, errorBar, empty);

  // ---------- navigation ----------
  const effectiveMode = () => (canOrbit ? (spaceHeld ? (nav.mode === 'orbit' ? 'pan' : 'orbit') : nav.mode) : 'pan');
  function applyNav() {
    const m = effectiveMode();
    navApi?.set({ mode: m, touchpad: nav.touchpad });
    btnPan.setAttribute('aria-pressed', String(m === 'pan'));
    btnOrbit.setAttribute('aria-pressed', String(m === 'orbit'));
    modeGroup.classList.toggle('held', spaceHeld);
    stage.dataset.nav = m;
    paintHint();
  }
  function setNavMode(m, announce = true) {
    if (m !== 'pan' && m !== 'orbit') return nav.mode;
    if (m === 'orbit' && !canOrbit) return nav.mode;
    const changed = nav.mode !== m;
    nav.mode = m;
    saveNav();
    applyNav();
    if (announce && changed) ctx.toaster.announce?.(t(m === 'orbit' ? 'mapui.nav_now_orbit' : 'mapui.nav_now_pan'));
    return nav.mode;
  }
  const toggleNavMode = () => setNavMode(nav.mode === 'orbit' ? 'pan' : 'orbit');
  function setTouchpad(v) {
    nav.touchpad = v === 'zoom' ? 'zoom' : 'pan';
    saveNav();
    applyNav();
    return nav.touchpad;
  }
  function padStep({ bearing = 0, pitch = 0 }) {
    dismissHint();
    if (!real) return;
    if (navApi) { navApi.step({ bearing, pitch }); return; }
    cam().then((c) => map.call('setCamera', { camera: { ...c, bearing: (c.bearing ?? 0) + bearing, pitch: Math.max(0, Math.min(70, (c.pitch ?? 0) + pitch)) } })).catch(() => {});
  }
  // Space held (focus on the page or the map, not on a control) swaps Pan and Orbit until it is let go.
  const mapEl = ctx.el('map');
  const spaceTarget = (el) => !el || el === ctx.doc.body || el === mapEl || !!mapEl?.contains(el);
  ctx.doc.addEventListener('keydown', (ev) => {
    if (ev.key !== ' ' || ev.ctrlKey || ev.altKey || ev.metaKey || !canOrbit) return;
    if (!spaceTarget(ev.target) || ctx.doc.querySelector('dialog[open]') || ctx.devmgr?.state?.().open) return;
    ev.preventDefault();
    if (spaceHeld) return;
    spaceHeld = true;
    applyNav();
  });
  const releaseSpace = () => { if (!spaceHeld) return; spaceHeld = false; applyNav(); };
  ctx.doc.addEventListener('keyup', (ev) => { if (ev.key === ' ') releaseSpace(); });
  ctx.win.addEventListener('blur', releaseSpace);
  // The gestures the view sees say which input is in use (for the hint).
  navApi?.onGesture?.((g) => {
    const k = g.device === 'touchpad' ? 'touchpad' : g.device === 'touch' ? 'touch' : g.device === 'mouse' || g.device === 'pen' ? 'mouse' : null;
    if (k && k !== detected) { detected = k; paintHint(); }
  });

  // ---------- actions ----------
  async function cam() {
    try { camera = { ...camera, ...(await map.call('getCamera')) }; } catch { /* keep the last one */ }
    return camera;
  }
  async function zoomBy(d) {
    dismissHint();
    const c = await cam();
    await map.call('setCamera', { camera: { ...c, zoom: Math.max(0, Math.min(22, (c.zoom ?? 15) + d)) } }).catch(() => {});
  }
  async function north() {
    dismissHint();
    if (!real) return;
    const c = await cam();
    await map.call('setCamera', { camera: { ...c, bearing: 0 } }).catch(() => {});
  }
  async function tilt() {
    dismissHint();
    if (!real) return;
    await map.call('setCamera', { camera: tiltCamera(await cam()) }).catch(() => {});
  }
  async function fitAll() {
    dismissHint();
    await map.call('fit', { all: true }).catch(() => {});
  }
  function applyLayers() {
    if (ext?.setLayers) ext.setLayers({ buildings: prefs.layers.buildings, contexts: prefs.layers.contexts });
    map.call('setOptions', { labels: prefs.layers.labels }).catch(() => {});
    for (const name of ['buildings', 'contexts', 'labels']) {
      const box = ctx.doc.getElementById(`map-layer-${name}`);
      if (box) box.checked = prefs.layers[name];
    }
  }
  function setLayer(name, on) {
    if (!(name in prefs.layers)) return;
    if ((name === 'buildings' || name === 'contexts') && !ext?.setLayers) return;
    if (name === 'buildings' && !real) return;
    prefs.layers[name] = on;
    save();
    applyLayers();
    ctx.toaster.announce?.(t(on ? 'mapui.layer_on' : 'mapui.layer_off', t(`mapui.layer_${name}`)));
  }
  const toggleLayer = (name) => setLayer(name, !prefs.layers[name]);
  function setStyle(p) {
    if (!PRESETS.includes(p)) return;
    prefs.style = p;
    save();
    for (const r of panel.querySelectorAll('input[name="map-style"]')) r.checked = r.value === p;
    stage.dataset.mapStyle = p;
    return map.call('setTheme', presetTheme(studioTheme, p)).catch(() => {});
  }
  function cycleStyle() {
    const p = nextPreset(prefs.style);
    setStyle(p);
    ctx.toaster.announce?.(t('mapui.style_now', t(`mapui.style_${p}`)));
  }
  function toggleLegend(force) {
    prefs.legend = typeof force === 'boolean' ? force : !prefs.legend;
    legend.hidden = !prefs.legend;
    btnLegend.setAttribute('aria-expanded', String(prefs.legend));
    save();
  }
  legend.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); toggleLegend(false); btnLegend.focus(); } });
  function togglePanel(force) {
    const open = typeof force === 'boolean' ? force : panel.hidden;
    if (open && !homePanel.hidden) toggleHomePanel(false);
    panel.hidden = !open;
    btnLayers.setAttribute('aria-expanded', String(open));
    if (open) panel.querySelector('input')?.focus();
  }
  panel.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); togglePanel(false); btnLayers.focus(); } });
  ctx.doc.addEventListener('pointerdown', (ev) => {
    if (!panel.hidden && !toolbar.contains(ev.target)) togglePanel(false);
    if (!homePanel.hidden && !homePanel.contains(ev.target) && ev.target !== btnHomeMenu && !btnHomeMenu.contains(ev.target)) toggleHomePanel(false);
  });

  // ---------- camera-driven parts ----------
  function paintCamera(c) {
    camera = { ...camera, ...c };
    const rot = needleRotation(camera.bearing);
    needle.style.transform = `rotate(${rot}deg)`;
    btnNorth.classList.toggle('turned', Math.abs(rot) > 0.5);
    const tilted = (camera.pitch ?? 0) > 5;
    tiltLabel.textContent = tilted ? '2D' : '3D';
    btnTilt.setAttribute('aria-pressed', String(tilted));
    btnTilt.setAttribute('aria-label', tilted ? t('mapui.tilt_flat') : t('mapui.tilt'));
    const sb = scaleBar(camera.lat ?? 0, camera.zoom ?? 15, 96);
    scaleLine.style.width = `${sb.px}px`;
    scaleText.textContent = sb.label;
  }
  map.on('cameraChanged', (c) => paintCamera(c));
  cam().then(paintCamera);
  // The hint goes away a few seconds after the person first uses the map themselves.
  for (const type of ['pointerdown', 'wheel', 'keydown']) mapEl.addEventListener(type, () => hintUsed(), { passive: true, once: true });

  // ---------- store ----------
  store.subscribe((changes, st) => {
    if (changes.includes('theme')) {
      studioTheme = normalizeTheme(st.theme);
      setStyle(prefs.style);
    }
    if (changes.some((c) => ['map:areas', 'devices', 'contexts', 'status'].includes(c))) renderEmpty();
    if (changes.some((c) => c === 'map:areas' || c === 'map:home' || c === 'lang')) paintHome();
    if (changes.includes('map:areas')) placeSearch.render();
  });
  // conn changes do not go through the store's change list: poll it cheaply via the rpc state hook.
  const onState = ctx.rpc.onState;
  ctx.rpc.onState = (state) => { onState?.(state); renderEmpty(); };

  applyLayers();
  applyNav();
  toggleLegend(prefs.legend);
  setStyle(prefs.style);
  renderEmpty();
  paintHome();

  return {
    presets: () => [...PRESETS],
    style: () => prefs.style,
    setStyle,
    cycleStyle,
    themeFor: (theme) => presetTheme(normalizeTheme(theme), prefs.style),
    setLayer,
    toggleLayer,
    layers: () => ({ ...prefs.layers }),
    toggleLegend,
    togglePanel,
    zoomBy,
    north,
    tilt,
    fitAll,
    renderEmpty,
    dismissHint,
    openSearch,
    placeSearch,
    goHome,
    setHomeHere,
    setHomeTo,
    saveHome,
    toggleHomePanel,
    home: homeNow,
    navMode: () => nav.mode,
    effectiveMode,
    setNavMode,
    toggleNavMode,
    touchpad: () => nav.touchpad,
    setTouchpad,
    canOrbit: () => canOrbit,
    padStep,
  };
}
