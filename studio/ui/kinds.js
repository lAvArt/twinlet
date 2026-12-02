// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Map tools that keep many devices readable: type chips in the legend (a filter shared with the device list) and
// heat colouring by one metric (a toggle on the map toolbar, `H`). The heat layer itself is the view's
// (`view.ext.setHeat`, feature-detected: the plan view has none, so the button is hidden there).

import { KINDS, deviceKind, heatMetrics, heatValues, kindCounts, throttle } from '../lib/kinds.js';

const KINDS_KEY = 'twinlet.kinds';

export function mountKinds(ctx) {
  const { h, s, t, store } = ctx;
  const stage = ctx.el('stage');
  const ext = ctx.map.ext || {};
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

  // ---------- toolbar: Heat ----------
  const icon = (paths) => s('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false', class: 'ico' }, ...paths.map((d) => s('path', { d })));
  const label = t('heat.title');
  const btnHeat = h('button', {
    type: 'button', id: 'map-heat', class: 'mc-btn', 'data-tip': `${label}  H`, 'aria-label': label, 'aria-keyshortcuts': 'H',
    'aria-pressed': 'false', 'aria-expanded': 'false', 'aria-controls': 'map-heat-panel', 'aria-haspopup': 'true',
    onclick: () => toggleHeatPanel(),
  }, icon(['M8 2c2 3 4 4.5 4 7.5A4 4 0 0 1 4 9.5C4 7 6 5.5 8 2z']));
  const heatPanel = h('div', { id: 'map-heat-panel', class: 'mc-panel heat-panel', role: 'group', 'aria-label': label, hidden: true });
  const group = h('div', { class: 'mc-group heat-tools' }, btnHeat);
  const toolbar = stage.querySelector('.map-toolbar');
  toolbar?.insertBefore(group, toolbar.querySelector('.mc-panel'));
  toolbar?.appendChild(heatPanel);
  if (!ext.setHeat) group.hidden = true;

  // ---------- heat legend ----------
  const heatLegend = h('div', { id: 'map-heat-legend', class: 'map-heat-legend', role: 'status', hidden: true, 'data-map-obstacle': '' });
  stage.append(heatLegend);

  // ---------- legend: type chips ----------
  const legend = ctx.el('map-legend');
  const chipBox = h('div', { class: 'type-chips', role: 'group', 'aria-label': t('kind.types') });
  if (legend) legend.insertBefore(h('div', { class: 'lg-types' }, h('h3', { text: t('kind.types') }), chipBox), legend.firstChild);

  function renderChips() {
    ctx.clear(chipBox);
    const counts = kindCounts([...store.state.devices.values()].filter((d) => d.position));
    if (!counts.length) { chipBox.appendChild(h('p', { class: 'hint', text: t('kind.types_none') })); return; }
    for (const { kind, count } of counts) {
      const on = !hidden.has(kind);
      chipBox.appendChild(h('button', {
        type: 'button', class: ['type-chip', `kind-${kind}`, on && 'on'], 'aria-pressed': String(on), dataset: { kind },
        title: t(on ? 'kind.hide' : 'kind.show', t(`kind.${kind}`)),
        onclick: () => ctx.kindFilter.toggle(kind),
      }, h('span', { class: 'kind-dot', 'aria-hidden': 'true' }), h('span', { text: t(`kind.${kind}`) }), h('span', { class: 'count', text: String(count) })));
    }
  }

  // ---------- heat colouring by one metric ----------
  const heat = { metric: null };
  function shownDevices() { return [...store.state.devices.values()].filter((d) => d.position && ctx.kindFilter.shows(d)); }
  function renderHeatPanel() {
    ctx.clear(heatPanel);
    const metrics = heatMetrics(shownDevices(), store.state.latest);
    heatPanel.appendChild(h('div', { class: 'mc-panel-title', text: t('heat.by') }));
    const radio = (value, text) => {
      const input = h('input', { type: 'radio', name: 'map-heat', value, checked: (heat.metric || '') === value, onchange: () => setHeat(value || null) });
      return h('label', { class: 'mc-radio' }, input, h('span', { text }));
    };
    heatPanel.appendChild(radio('', t('heat.off')));
    for (const m of metrics) heatPanel.appendChild(radio(m.key, `${m.key.toUpperCase()}${m.unit ? ` (${m.unit})` : ''} · ${m.count}`));
    if (!metrics.length) heatPanel.appendChild(h('p', { class: 'hint', text: t('heat.none') }));
    heatPanel.appendChild(h('p', { class: 'hint', text: t('heat.hint') }));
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
      h('span', { class: 'hl-name', text: `${heat.metric.toUpperCase()} · ${t('heat.devices', hv.count)}` }),
      h('span', { class: 'hl-lo', text: `${hv.domain[0]}` }),
      h('span', { class: 'hl-ramp', 'aria-hidden': 'true' }),
      h('span', { class: 'hl-hi', text: `${hv.domain[1]} ${hv.unit}` }));
    heatLegend.title = t('heat.domain');
    heatLegend.hidden = false;
  }
  const paintHeatSoon = throttle(paintHeat, 1000, ctx.win);

  store.subscribe((changes) => {
    if (changes.some((c) => ['devices', 'map:areas', 'filter', 'lang'].includes(c))) renderChips();
    if (heat.metric && changes.some((c) => ['telemetry', 'devices', 'filter'].includes(c))) paintHeatSoon();
  });
  renderChips();

  const api = { setHeat, toggleHeat, heat: () => heat.metric };
  ctx.heat = api;
  return api;
}
