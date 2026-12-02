// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// "Load all of Newcastle": the optional city demo (every environmental sensor the Newcastle Urban Observatory runs
// itself that reported on the recorded day, replayed), plus the map tools that make hundreds of devices readable:
// Fit city (a slow fly-over), an optional tour between contexts (off by default, stops on any input), heat colouring
// by one metric (a layer toggle on the map toolbar), type chips in the legend, and an honest coverage note.
//
// The download is the daemon's: `workspace.import {"path": "demo-city"}` on a connection of its own, so Cancel can
// simply close that connection (the daemon stops when the caller goes; what was downloaded is kept and the next
// load continues). Progress arrives as job.progress (kind import) on that connection. Buildings come afterwards
// from `map.fetch_area`, one tile at a time, each under the 4 km² limit; a busy map server is explained, not fatal.

import { CITY, KINDS, cityErrorKey, coverage, deviceKind, heatMetrics, heatValues, isCityDevice, kindCounts, throttle, tourStops } from '../lib/city.js';
import { RpcClient } from '../lib/rpc.js';
import { closeX, dismissible, showDialog } from './common.js';

const KINDS_KEY = 'twinlet.kinds';

export function mountCity(ctx) {
  const { h, s, t, store } = ctx;
  const stage = ctx.el('stage');
  const map = ctx.map;
  const ext = map.ext || {};
  const doc = ctx.doc;

  // ---------- type filter (shared by the map, the legend chips and the device list) ----------
  const hidden = new Set();
  try { for (const k of JSON.parse(ctx.win.localStorage.getItem(KINDS_KEY) || '[]')) if (KINDS.includes(k)) hidden.add(k); } catch { /* defaults */ }
  ctx.kindFilter = {
    hidden,
    shows: (d) => !hidden.has(deviceKind(d)),
    toggle(kind, on) {
      const show = typeof on === 'boolean' ? on : hidden.has(kind);
      if (show) hidden.delete(kind); else hidden.add(kind);
      try { ctx.win.localStorage.setItem(KINDS_KEY, JSON.stringify([...hidden])); } catch { /* not kept */ }
      store.update(['filter']);
    },
    clear() { hidden.clear(); try { ctx.win.localStorage.removeItem(KINDS_KEY); } catch { /* not kept */ } store.update(['filter']); },
  };

  // ---------- toolbar: Fit city, Tour, Heat ----------
  const icon = (paths) => s('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false', class: 'ico' }, ...paths.map((d) => s('path', { d })));
  const btn = (id, label, key, body, onclick, extra = {}) => h('button', { type: 'button', id, class: 'mc-btn', title: key ? `${label} (${key})` : label, 'aria-label': label, ...(key ? { 'aria-keyshortcuts': key } : {}), onclick, ...extra }, body);
  const btnCity = btn('map-fit-city', t('city.fit'), null, icon(['M2 13h12', 'M3 13V7l3-2v8', 'M7 13V4l3 1.5V13', 'M11 13V8l2 1v4']), () => fitCity());
  const btnTour = btn('map-tour', t('city.tour'), null, icon(['M5 3.5v9l7-4.5z']), () => (tour.running ? stopTour() : startTour()), { 'aria-pressed': 'false' });
  const btnHeat = btn('map-heat', t('city.heat'), 'H', icon(['M8 2c2 3 4 4.5 4 7.5A4 4 0 0 1 4 9.5C4 7 6 5.5 8 2z']), () => toggleHeatPanel(), { 'aria-pressed': 'false', 'aria-expanded': 'false', 'aria-controls': 'map-heat-panel', 'aria-haspopup': 'true' });
  const heatPanel = h('div', { id: 'map-heat-panel', class: 'mc-panel heat-panel', role: 'group', 'aria-label': t('city.heat'), hidden: true });
  const group = h('div', { class: 'mc-group city-tools' }, btnCity, btnTour, btnHeat);
  const toolbar = stage.querySelector('.map-toolbar');
  toolbar?.insertBefore(group, toolbar.querySelector('.mc-panel'));
  toolbar?.appendChild(heatPanel);
  if (!ext.setHeat) btnHeat.hidden = true;

  // ---------- heat legend, coverage note, progress card ----------
  const heatLegend = h('div', { id: 'map-heat-legend', class: 'map-heat-legend', role: 'status', hidden: true, 'data-map-obstacle': '' });
  const note = h('div', { id: 'city-note', class: 'map-note city-note', role: 'note', hidden: true, 'data-map-obstacle': '' });
  const card = h('section', { id: 'city-card', class: 'city-card', 'aria-labelledby': 'city-card-title', 'aria-live': 'polite', hidden: true, 'data-map-obstacle': '' });
  stage.append(heatLegend, note, card);

  // ---------- legend: type chips ----------
  const legend = ctx.el('map-legend');
  const chipBox = h('div', { class: 'type-chips', role: 'group', 'aria-label': t('city.types') });
  if (legend) legend.insertBefore(h('div', { class: 'lg-types' }, h('h3', { text: t('city.types') }), chipBox), legend.firstChild);

  function renderChips() {
    ctx.clear(chipBox);
    const counts = kindCounts([...store.state.devices.values()].filter((d) => d.position));
    if (!counts.length) { chipBox.appendChild(h('p', { class: 'hint', text: t('city.types_none') })); return; }
    for (const { kind, count } of counts) {
      const on = !hidden.has(kind);
      chipBox.appendChild(h('button', {
        type: 'button', class: ['type-chip', `kind-${kind}`, on && 'on'], 'aria-pressed': String(on), dataset: { kind },
        title: t(on ? 'city.type_hide' : 'city.type_show', t(`city.kind.${kind}`)),
        onclick: () => ctx.kindFilter.toggle(kind),
      }, h('span', { class: 'kind-dot', 'aria-hidden': 'true' }), h('span', { text: t(`city.kind.${kind}`) }), h('span', { class: 'count', text: String(count) })));
    }
  }

  // ---------- topbar entry ----------
  // In the top bar's More menu (rarely used), or beside Settings when there is no menu.
  const topBtn = h('button', { type: 'button', id: 'btn-city', role: 'menuitem', class: 'ghost', text: t('city.top'), title: t('city.top_title'), onclick: () => { ctx.el('top-more')?.removeAttribute('open'); open(); } });
  const moreItems = ctx.el('top-more-items');
  if (moreItems) moreItems.insertBefore(topBtn, moreItems.firstChild); else ctx.el('btn-settings')?.before(topBtn);

  // ---------- the explanation dialog ----------
  const dlg = h('dialog', { id: 'dlg-city', class: 'dialog city-dialog', 'aria-labelledby': 'city-title' });
  dismissible(dlg);
  doc.body.appendChild(dlg);

  function open() {
    ctx.clear(dlg);
    const st = store.state;
    const network = st.map?.network !== false;
    const loaded = [...st.devices.values()].some(isCityDevice);
    const go = h('button', { type: 'button', class: 'primary', id: 'city-load', text: loaded ? t('city.load_again') : t('city.load'), onclick: () => { dlg.close(); load(); } });
    dlg.append(
      h('div', { class: 'dlg-head' }, h('h2', { id: 'city-title', text: t('city.title') }), closeX(ctx, dlg)),
      h('p', { text: t('city.intro') }),
      h('ul', { class: 'city-facts' },
        h('li', { text: t('city.fact_download', CITY.sizeMb, CITY.api) }),
        h('li', { text: t('city.fact_buildings', CITY.tiles.length) }),
        h('li', { text: t('city.fact_labels') }),
        h('li', { text: t('city.fact_private') })),
      !network ? h('p', { class: 'me-offline', role: 'note' }, t('city.offline'), ' ',
        h('button', { type: 'button', class: 'link', text: t('mapui.open_settings'), onclick: () => { dlg.close(); ctx.el('btn-settings').click(); } })) : null,
      loaded ? h('p', { class: 'hint', text: t('city.loaded_note') }) : null,
      h('p', { class: 'hint credit', text: t('city.credit') }),
      h('div', { class: 'actions' },
        h('button', { type: 'button', text: t('common.cancel'), onclick: () => dlg.close() }),
        go));
    showDialog(ctx, dlg);
    go.focus();
  }

  // ---------- loading ----------
  let job = null; // {conn, cancelled, phase, percent, line, state}

  function showCard(state) {
    job = { ...(job || {}), ...state };
    ctx.clear(card);
    card.hidden = false;
    const j = job;
    const title = h('h3', { id: 'city-card-title', text: j.title || t('city.loading') });
    card.appendChild(title);
    if (j.state === 'running') {
      const pct = typeof j.percent === 'number' ? Math.max(2, Math.min(100, j.percent)) : null;
      const fill = h('span', {});
      if (pct !== null) fill.style.width = `${pct}%`; // CSSOM, not a style attribute (the page policy allows no inline styles)
      card.append(
        h('div', { class: ['city-bar', pct === null && 'indeterminate'], role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', ...(pct !== null ? { 'aria-valuenow': String(Math.round(pct)) } : {}), 'aria-label': t('city.loading') }, fill),
        h('p', { class: 'city-line', text: j.line || t('city.starting') }),
        h('div', { class: 'actions' }, h('button', { type: 'button', id: 'city-cancel', text: t('city.cancel'), onclick: () => cancel() })));
    } else if (j.state === 'done') {
      card.append(
        h('p', { text: j.summary }),
        j.buildings ? h('p', { class: j.buildingsOk ? 'muted' : 'warn-text', text: j.buildings }) : null,
        h('p', { class: 'chip demo city-chip', text: t('city.chip') }),
        h('div', { class: 'actions' },
          h('button', { type: 'button', class: 'primary', text: t('city.fit'), onclick: () => fitCity() }),
          ext.flyTo ? h('button', { type: 'button', text: t('city.tour_start'), onclick: () => startTour() }) : null,
          j.missing?.length ? h('button', { type: 'button', text: t('city.buildings_retry'), onclick: () => buildings(j.missing) }) : null,
          h('button', { type: 'button', class: 'ghost', text: t('common.close'), onclick: () => { card.hidden = true; } })));
    } else if (j.state === 'error') {
      card.append(
        h('p', { class: 'bad-text', role: 'alert', text: j.message }),
        j.detail ? h('p', { class: 'muted small', text: j.detail }) : null,
        h('div', { class: 'actions' },
          j.code === 'NETWORK_DISABLED' ? h('button', { type: 'button', text: t('mapui.open_settings'), onclick: () => ctx.el('btn-settings').click() }) : null,
          h('button', { type: 'button', class: 'primary', text: t('city.retry'), onclick: () => load() }),
          h('button', { type: 'button', class: 'ghost', text: t('common.close'), onclick: () => { card.hidden = true; } })));
    }
  }

  async function load() {
    if (job?.state === 'running') return;
    stopTour();
    const conn = new RpcClient({
      url: ctx.rpc.url,
      hello: ctx.rpc.hello,
      onNotification: (method, p) => {
        if (method !== 'job.progress' || p.kind !== 'import' || job?.conn !== conn) return;
        showCard({ percent: typeof p.percent === 'number' ? p.percent : job.percent, line: p.line || job.line });
      },
    });
    job = { conn, cancelled: false, state: 'running', title: t('city.loading'), percent: 0, line: t('city.starting'), missing: [] };
    showCard({});
    await ctx.ready; // the studio's first snapshot must not land after the import and hide it
    conn.connect();
    let res;
    try {
      await conn.call('events.subscribe', { topics: ['jobs'] });
      res = await conn.call('workspace.import', { path: CITY.alias, mode: 'merge' });
    } catch (err) {
      const cancelled = job.cancelled;
      conn.close();
      showCard({ state: 'error', title: cancelled ? t('city.stopped') : t('city.failed'), code: err?.code, message: t(cityErrorKey(err?.code, { cancelled })), detail: cancelled ? '' : [err?.message, err?.hint].filter(Boolean).join(' ') });
      return;
    }
    conn.close();
    await Promise.all([ctx.refresh.devices?.(), ctx.refresh.map(), ctx.refresh.contexts(), ctx.refresh.rules()]);
    const a = res?.added || {};
    job.summary = t('city.summary', a.sims ?? 0, a.contexts ?? 0, a.rules ?? 0, (res?.skipped || []).length);
    await buildings(CITY.tiles.map((x) => x.id));
  }

  async function buildings(ids) {
    const tiles = CITY.tiles.filter((x) => ids.includes(x.id));
    const missing = [];
    let busy = false;
    job = { ...(job || {}), cancelled: false, conn: null };
    for (const [i, tile] of tiles.entries()) {
      if (job.cancelled) { missing.push(...tiles.slice(i).map((x) => x.id)); break; }
      showCard({ state: 'running', title: t('city.buildings_title'), percent: Math.round((i / tiles.length) * 100), line: t('city.buildings_line', i + 1, tiles.length, tile.name) });
      try {
        await ctx.approvals.act('map.fetch_area', { id: tile.id, name: tile.name, bbox: [...tile.bbox] });
      } catch (err) {
        missing.push(tile.id);
        if (err?.code === 'UPSTREAM_BUSY' || err?.code === 'UPSTREAM_FAILED') busy = true;
        if (err?.code === 'NETWORK_DISABLED') { missing.push(...tiles.slice(i + 1).map((x) => x.id)); break; }
      }
    }
    await ctx.refresh.map();
    const done = CITY.tiles.length - coverage(store.state.map?.areas, []).missing.length;
    const text = missing.length
      ? t(busy ? 'city.buildings_busy' : 'city.buildings_some', done, CITY.tiles.length)
      : t('city.buildings_all', CITY.tiles.length);
    showCard({ state: 'done', title: t('city.done_title'), summary: job.summary || t('city.summary_again'), buildings: text, buildingsOk: !missing.length, missing });
    renderNote();
    fitCity();
  }

  function cancel() {
    if (!job || job.state !== 'running') return;
    job.cancelled = true;
    job.conn?.close(); // the daemon notices the closed connection and stops the download
    if (!job.conn) showCard({ line: t('city.stopping') });
  }

  // ---------- Fit city: a slow fly-over to all city devices (or everything) ----------
  function cityBounds() {
    const pts = [...store.state.devices.values()].filter((d) => d.position && ctx.kindFilter.shows(d)).map((d) => [d.position.lon, d.position.lat]);
    const city = [...store.state.devices.values()].filter((d) => d.position && isCityDevice(d)).map((d) => [d.position.lon, d.position.lat]);
    const use = city.length > 1 ? city : pts;
    if (use.length < 2) return null;
    const lons = use.map((p) => p[0]);
    const lats = use.map((p) => p[1]);
    return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  }

  async function fitCity() {
    ctx.mapChrome?.dismissHint?.();
    const b = cityBounds();
    if (!b || !ext.flyTo || !ext.cameraFor) return map.call('fit', { all: true }).catch(() => {});
    const cam = ext.cameraFor({ bbox: b });
    if (!cam) return null;
    return ext.flyTo({ ...cam, zoom: Math.max(10, cam.zoom - 0.15), pitch: 48, bearing: -18 }, { duration: 3200 });
  }

  // ---------- the tour (off by default; any input stops it) ----------
  const tour = { running: false, timer: null, i: 0 };
  const stopOnInput = (ev) => { if (ev.target?.closest?.('#map-tour')) return; stopTour(); };
  function startTour() {
    if (!ext.flyTo || tour.running) return;
    const alerting = new Set([...store.state.rules.values()].filter((r) => r.state === 'triggered' && r.scope?.context_id).map((r) => r.scope.context_id));
    const contexts = [...store.state.contexts.values()];
    const stops = tourStops(contexts.some((c) => c.id.startsWith('city-')) ? contexts.filter((c) => c.id.startsWith('city-')) : contexts, alerting);
    if (!stops.length) { ctx.toaster.toast({ title: t('city.tour_none') }); return; }
    tour.running = true;
    tour.stops = stops;
    tour.i = 0;
    btnTour.setAttribute('aria-pressed', 'true');
    btnTour.title = t('city.tour_stop');
    btnTour.setAttribute('aria-label', t('city.tour_stop'));
    card.hidden = true;
    for (const type of ['pointerdown', 'wheel', 'keydown']) doc.addEventListener(type, stopOnInput, { capture: true, passive: true });
    ctx.toaster.announce(t('city.tour_on'));
    next();
  }
  async function next() {
    if (!tour.running) return;
    const stop = tour.stops[tour.i % tour.stops.length];
    tour.i++;
    ctx.select({ kind: 'context', id: stop.id });
    await ext.flyTo({ lon: stop.lon, lat: stop.lat, zoom: 15.2, pitch: 56, bearing: (tour.i * 40) % 360 - 60 }, { duration: 3600 });
    if (!tour.running) return;
    tour.timer = ctx.win.setTimeout(next, stop.alert ? 7000 : 4500);
  }
  function stopTour() {
    if (!tour.running) return;
    tour.running = false;
    ctx.win.clearTimeout(tour.timer);
    ext.stop?.();
    for (const type of ['pointerdown', 'wheel', 'keydown']) doc.removeEventListener(type, stopOnInput, { capture: true });
    btnTour.setAttribute('aria-pressed', 'false');
    btnTour.title = t('city.tour');
    btnTour.setAttribute('aria-label', t('city.tour'));
    ctx.toaster.announce(t('city.tour_off'));
  }

  // ---------- heat colouring by one metric ----------
  const heat = { metric: null };
  function shownDevices() { return [...store.state.devices.values()].filter((d) => d.position && ctx.kindFilter.shows(d)); }
  function renderHeatPanel() {
    ctx.clear(heatPanel);
    const metrics = heatMetrics(shownDevices(), store.state.latest);
    heatPanel.appendChild(h('div', { class: 'mc-panel-title', text: t('city.heat_by') }));
    const radio = (value, label) => {
      const input = h('input', { type: 'radio', name: 'map-heat', value, checked: (heat.metric || '') === value, onchange: () => setHeat(value || null) });
      return h('label', { class: 'mc-radio' }, input, h('span', { text: label }));
    };
    heatPanel.appendChild(radio('', t('city.heat_off')));
    for (const m of metrics) heatPanel.appendChild(radio(m.key, `${m.key.toUpperCase()}${m.unit ? ` (${m.unit})` : ''} · ${m.count}`));
    if (!metrics.length) heatPanel.appendChild(h('p', { class: 'hint', text: t('city.heat_none') }));
    heatPanel.appendChild(h('p', { class: 'hint', text: t('city.heat_hint') }));
  }
  function toggleHeatPanel(force) {
    const openNow = typeof force === 'boolean' ? force : heatPanel.hidden;
    if (openNow) renderHeatPanel();
    heatPanel.hidden = !openNow;
    btnHeat.setAttribute('aria-expanded', String(openNow));
    if (openNow) heatPanel.querySelector('input')?.focus();
  }
  heatPanel.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); toggleHeatPanel(false); btnHeat.focus(); } });
  doc.addEventListener('pointerdown', (ev) => { if (!heatPanel.hidden && !heatPanel.contains(ev.target) && ev.target !== btnHeat && !btnHeat.contains(ev.target)) toggleHeatPanel(false); });

  function setHeat(metric) {
    if (!ext.setHeat) return null;
    heat.metric = metric;
    btnHeat.setAttribute('aria-pressed', String(!!metric));
    btnHeat.classList.toggle('on', !!metric);
    paintHeat();
    return heat.metric;
  }
  function toggleHeat() {
    if (heat.metric) return setHeat(null);
    const m = heatMetrics(shownDevices(), store.state.latest)[0];
    return setHeat(m ? m.key : null);
  }
  function paintHeat() {
    if (!ext.setHeat) return;
    if (!heat.metric) {
      ext.setHeat(null);
      heatLegend.hidden = true;
      return;
    }
    const hv = heatValues(shownDevices(), store.state.latest, heat.metric);
    ext.setHeat({ values: hv.values });
    ctx.clear(heatLegend);
    heatLegend.append(
      h('span', { class: 'hl-name', text: `${heat.metric.toUpperCase()} · ${t('city.heat_devices', hv.count)}` }),
      h('span', { class: 'hl-lo', text: `${hv.domain[0]}` }),
      h('span', { class: 'hl-ramp', 'aria-hidden': 'true' }),
      h('span', { class: 'hl-hi', text: `${hv.domain[1]} ${hv.unit}` }));
    heatLegend.title = t('city.heat_domain');
    heatLegend.hidden = false;
  }
  const paintHeatSoon = throttle(paintHeat, 1000, ctx.win);

  // ---------- coverage note ----------
  function renderNote() {
    const st = store.state;
    const cv = coverage(st.map?.areas || [], [...st.devices.values()]);
    note.hidden = cv.sensors === 0;
    const showCity = cv.sensors > 0;
    btnCity.hidden = !showCity && st.devices.size < 2;
    btnTour.hidden = !ext.flyTo || st.contexts.size === 0;
    if (note.hidden) return;
    note.textContent = t('city.note', cv.sensors, cv.sensorKm2, cv.tiles, cv.buildingKm2, CITY.tiles.length);
    note.title = t('city.note_title');
  }

  store.subscribe((changes) => {
    if (changes.some((c) => ['devices', 'map:areas', 'contexts', 'filter', 'lang'].includes(c))) { renderChips(); renderNote(); }
    if (heat.metric && changes.some((c) => ['telemetry', 'devices', 'filter'].includes(c))) paintHeatSoon();
  });
  renderChips();
  renderNote();

  const api = {
    open, load, cancel, fitCity, startTour, stopTour, setHeat, toggleHeat,
    tour: () => ({ running: tour.running, stops: tour.stops?.map((x) => x.id) || [] }),
    heat: () => heat.metric,
    job: () => (job ? { state: job.state, percent: job.percent, line: job.line, missing: job.missing || [] } : null),
    renderNote,
  };
  ctx.city = api;
  return api;
}
