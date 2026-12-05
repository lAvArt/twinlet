// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Place search on the map: one component, used in two places. Over the map (top left, clear of the toolbar on the
// right and the legend and scale at the bottom) it is a magnifier button that opens a search field (Ctrl+F, or the
// palette's "Search for a place"); in the empty map it is shown open, in the middle. A search asks map.search (the
// public OpenStreetMap geocoder through the daemon) for up to three places. Each place has two actions: Go there
// (moves the camera; nothing is downloaded, nothing to approve) and Download map here (map.fetch_area through the
// approval flow, with a choice of size). Picking the row itself is Go there. Busy, error and "internet features are
// off" states are shown in the panel; the last has a button that turns internet features on and searches again.

import { cameraFor, DEFAULT_RADIUS, errorInfo, pickRadius, radiusChoices, shortLabel, splitLabel } from '../lib/place.js';
import { icon as setIcon } from './icons.js';

const PREFS_KEY = 'twinlet.place';

/**
 * @param {object} ctx the studio context (h, t, store, rpc, map, approvals, refresh, toaster, win, doc)
 * @param {object} hooks
 * @param {(result: object, res: object, before: object) => (void|Promise<void>)} [hooks.downloaded] after an area
 *   arrived (the map chrome makes the first one home); `before` is map.show's home and areas from before.
 * @param {() => void} [hooks.used] the map was used (the first-use hint may go)
 */
export function createPlaceSearch(ctx, hooks = {}) {
  const { h, t } = ctx;
  const icon = (name) => setIcon(ctx.s, name);
  const choices = radiusChoices();
  let radius = DEFAULT_RADIUS;
  try { radius = pickRadius(JSON.parse(ctx.win.localStorage.getItem(PREFS_KEY) || '{}')?.radius, choices); } catch { /* defaults */ }
  const save = () => { try { ctx.win.localStorage.setItem(PREFS_KEY, JSON.stringify({ radius })); } catch { /* not kept */ } };

  let placement = 'map'; // 'map': the collapsible control over the map; 'empty': open, inside the empty map
  let state = { open: false, query: '', busy: false, results: null, error: null, code: null, fetching: -1, waiting: false, current: -1, netBusy: false };
  const set = (patch) => { state = { ...state, ...patch }; render(); };

  // ---------- the parts that stay (the field keeps what was typed and the focus) ----------
  const label = t('mapui.place_search');
  const toggle = h('button', { type: 'button', id: 'map-search-toggle', class: 'mc-btn ps-toggle', 'aria-label': label, 'data-tip': `${label}  Ctrl+F`,
    'aria-keyshortcuts': 'Control+F', 'aria-expanded': 'false', 'aria-controls': 'map-search-panel', onclick: () => (state.open ? close() : open()) }, icon('search'));
  const input = h('input', { type: 'search', id: 'map-search', autocomplete: 'off', spellcheck: 'false', minlength: 2, maxlength: 120,
    placeholder: t('mapui.search_placeholder'), 'aria-label': t('mapui.search_label'), 'aria-controls': 'map-search-results' });
  const submit = h('button', { type: 'submit', id: 'map-search-go', class: 'primary', text: t('mapui.search') });
  const closeBtn = h('button', { type: 'button', id: 'map-search-close', class: 'ghost ps-close', 'aria-label': t('mapui.search_close'), title: t('mapui.search_close'), onclick: () => close(true) }, icon('close'));
  const form = h('form', { class: 'ps-form', role: 'search', 'aria-label': label, onsubmit: (ev) => { ev.preventDefault(); search(input.value); } }, input, submit, closeBtn);
  const live = h('div', { class: 'ps-live', role: 'status', 'aria-live': 'polite' });
  const list = h('ul', { id: 'map-search-results', class: 'ps-results', 'aria-label': t('mapui.results'), hidden: true });
  const select = h('select', { id: 'map-search-radius', onchange: () => { radius = pickRadius(select.value, choices); save(); } },
    ...choices.map((r) => h('option', { value: String(r), selected: r === radius, text: t('mapui.radius_option', r, r * 2) })));
  select.value = String(radius);
  const sizeRow = h('div', { class: 'ps-size', hidden: true }, h('label', { for: 'map-search-radius', text: t('mapui.radius_label') }), select);
  const panel = h('div', { id: 'map-search-panel', class: 'ps-panel', hidden: true }, form, live, list, sizeRow);
  const root = h('div', { id: 'map-place-search', class: 'place-search', 'data-map-obstacle': '' }, toggle, panel);

  // ---------- keys: Esc closes (over the map); ↓ from the field goes to the places; ↑ ↓ move between them ----------
  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && placement === 'map' && state.open) {
      ev.preventDefault();
      ev.stopPropagation();
      close(true);
      return;
    }
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    const rows = [...list.children];
    if (!rows.length) return;
    const from = ev.target;
    const row = rows.findIndex((r) => r.contains(from));
    if (from === input && ev.key === 'ArrowDown') {
      ev.preventDefault();
      rows[0].querySelector('.ps-go')?.focus();
      return;
    }
    if (row < 0) return;
    ev.preventDefault();
    const col = String(from.className || '').includes('ps-dl') ? '.ps-dl' : '.ps-go';
    const next = row + (ev.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) input.focus();
    else if (next < rows.length) rows[next].querySelector(col)?.focus();
  });

  // ---------- painting ----------
  const networkOff = () => ctx.store.state.map?.network === false;

  function render() {
    const inline = placement === 'empty';
    const shown = inline || state.open;
    root.classList.toggle('inline', inline);
    root.classList.toggle('open', shown);
    toggle.hidden = inline;
    closeBtn.hidden = inline;
    panel.hidden = !shown;
    toggle.setAttribute('aria-expanded', String(shown));
    submit.disabled = state.busy;
    submit.textContent = state.busy ? t('mapui.searching') : t('mapui.search');
    // Offline in the empty map, the demo is the main action there, so the search button steps back.
    submit.className = inline && networkOff() ? '' : 'primary';
    if (input.value !== state.query && ctx.doc.activeElement !== input) input.value = state.query;
    ctx.rerender(live, () => liveParts());
    ctx.rerender(list, () => rows());
    list.hidden = !(state.results && state.results.length);
    sizeRow.hidden = list.hidden;
  }

  function liveParts() {
    const out = [];
    if (state.busy) out.push(h('p', { class: 'ps-busy', dataset: { fk: 'busy' }, text: t('mapui.searching') }));
    if (state.waiting) out.push(h('p', { class: 'ps-busy', dataset: { fk: 'waiting' }, text: t('mapui.waiting_approval') }));
    else if (state.fetching >= 0 && state.results?.[state.fetching]) {
      out.push(h('p', { class: 'ps-busy', dataset: { fk: 'fetching' }, text: t('mapui.downloading_place', splitLabel(state.results[state.fetching].label).name, radius) }));
    }
    const off = networkOff() || state.code === 'NETWORK_DISABLED';
    if (off) {
      out.push(h('div', { class: 'ps-offline', role: 'note', dataset: { fk: 'offline' } },
        h('span', { text: t('settings.network_off') }),
        h('button', { type: 'button', id: 'map-search-network', class: 'small', disabled: state.netBusy, dataset: { fk: 'network' },
          text: state.netBusy ? t('mapui.network_turning_on') : t('mapui.network_turn_on'), onclick: () => turnOnNetwork() })));
    }
    // The service's own words too, unless they only repeat that internet features are off in Settings.
    if (state.error && !(state.code === 'NETWORK_DISABLED' && networkOff())) out.push(h('p', { class: 'ps-error', role: 'alert', dataset: { fk: 'error' }, text: state.error }));
    if (state.results && !state.results.length && !state.busy) out.push(h('p', { class: 'muted', dataset: { fk: 'none' }, text: t('mapui.no_results', state.query) }));
    return out;
  }

  function rows() {
    return (state.results || []).map((r, i) => {
      const { name, rest } = splitLabel(r.label);
      const busy = state.fetching === i;
      return h('li', { class: ['ps-result', state.current === i && 'current'], dataset: { fk: `place:${i}` }, title: r.label,
        onclick: (ev) => { if (!ev.target?.closest?.('button')) goThere(i); } },
      h('span', { class: 'ps-text' }, h('span', { class: 'ps-name', text: name }), rest ? h('span', { class: 'ps-rest', text: rest }) : null),
      h('span', { class: 'ps-acts' },
        h('button', { type: 'button', class: 'small ps-go', dataset: { fk: `go:${i}` }, 'aria-label': t('mapui.go_there_to', name), text: t('mapui.go_there'), onclick: () => goThere(i) }),
        h('button', { type: 'button', class: ['small', 'ps-dl', i === 0 && !networkOff() && 'primary'], dataset: { fk: `dl:${i}` }, disabled: state.fetching >= 0,
          'aria-label': t('mapui.download_here_at', name), text: busy ? t('mapui.downloading') : t('mapui.download_here'), onclick: () => download(i) })));
    });
  }

  // ---------- actions ----------
  function open() {
    if (placement === 'map') set({ open: true });
    ctx.win.setTimeout?.(() => { input.focus(); input.select?.(); }, 0);
  }
  function close(refocus = false) {
    if (placement !== 'map') return;
    set({ open: false });
    if (refocus) toggle.focus();
  }

  async function search(q) {
    const query = String(q || '').trim();
    if (query.length < 2) { set({ query, error: t('mapui.search_short'), code: 'SHORT', results: null }); input.focus(); return; }
    set({ query, busy: true, error: null, code: null, results: null, current: -1 });
    try {
      const r = await ctx.rpc.call('map.search', { query, limit: 3 });
      set({ busy: false, results: (r?.results || []).slice(0, 3) });
    } catch (err) {
      const e = errorInfo(err);
      set({ busy: false, error: e.message, code: e.code });
    }
    if (state.results?.length) ctx.toaster.announce?.(t('mapui.found', state.results.length));
  }

  async function goThere(i) {
    const r = state.results?.[i];
    if (!r) return;
    hooks.used?.();
    set({ current: i });
    const el = ctx.el('map');
    let keep = {};
    try { keep = (await ctx.map.call('getCamera')) || {}; } catch { /* no camera yet */ }
    await ctx.map.call('setCamera', { camera: cameraFor(r, el?.clientWidth || 800, el?.clientHeight || 600, { pitch: keep.pitch, bearing: keep.bearing }) }).catch(() => {});
    ctx.toaster.announce?.(t('mapui.went_to', splitLabel(r.label).name));
  }

  async function download(i) {
    const r = state.results?.[i];
    if (!r || state.fetching >= 0) return;
    hooks.used?.();
    const st = ctx.store.state;
    const before = { home: st.map?.home || null, areas: [...(st.map?.areas || [])] };
    set({ fetching: i, waiting: false, error: null, code: null });
    try {
      const res = await ctx.approvals.act('map.fetch_area', { center: { lat: r.lat, lon: r.lon }, radius_m: radius, name: shortLabel(r.label) },
        { onWaiting: () => set({ waiting: true }) });
      set({ waiting: false });
      await ctx.refresh.map();
      if (res?.area?.id) ctx.map.call('fit', { area_id: res.area.id }).catch(() => {});
      await hooks.downloaded?.(r, res, before);
      state = { ...state, query: '', results: null, fetching: -1, current: -1, open: false };
      input.value = '';
      render();
    } catch (err) {
      const e = errorInfo(err);
      if (e.code === 'APPROVAL_DENIED_LOCAL') set({ fetching: -1, waiting: false });
      else set({ fetching: -1, waiting: false, error: e.message, code: e.code });
    }
  }

  /** Internet features on (the same settings.set as Settings), then the search again. */
  async function turnOnNetwork() {
    set({ netBusy: true });
    try {
      const r = await ctx.rpc.call('settings.set', { network: true });
      const on = r?.settings ? !!r.settings.network : true;
      if (ctx.store.state.map) ctx.store.state.map.network = on;
      set({ netBusy: false, error: null, code: null });
      ctx.toaster.announce?.(t('settings.network_on'));
      if (on && state.query.length >= 2) await search(state.query);
      else input.focus();
    } catch (err) {
      const e = errorInfo(err);
      set({ netBusy: false, error: e.message, code: e.code === 'NETWORK_DISABLED' ? 'NETWORK_FAILED' : e.code });
    }
  }

  /** Over the map ('map') or inside the empty map ('empty'). */
  function setPlacement(p) {
    if (p !== 'map' && p !== 'empty') return;
    if (p === placement) return;
    placement = p;
    if (p === 'map') state = { ...state, open: !!(state.results?.length) };
    render();
  }

  render();
  return {
    el: root,
    input,
    open,
    close,
    search,
    goThere,
    download,
    turnOnNetwork,
    setPlacement,
    placement: () => placement,
    render,
    state: () => ({ ...state, radius, choices: [...choices] }),
    setRadius(r) { radius = pickRadius(r, choices); select.value = String(radius); save(); },
  };
}
