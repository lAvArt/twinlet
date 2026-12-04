// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The device manager (docs/design/11-studio-ia.md § 12): a full-width view over the rail, the map and the inspector
// (they stay as they were underneath, made inert), with the top bar and the drawer strip left in place. A toolbar
// (← Map, search, Columns, Export, + Add device), filter chips and menus, the Pending band, the table (role="grid";
// keyed rows patched in place; virtualised above 200 rows), the bulk bar for checked rows and the detail pane (the
// inspector's tabs plus Settings and History). The logic lives in lib/devmgr.js; this file only draws and calls.

import { boardByFqbn, familyOf, FAMILIES, EXTRA_FAMILIES } from '../lib/boards.js';
import { CONN_STATES, deviceConnection } from '../lib/connection.js';
import {
  applyTags, chipCounts, COLUMNS, duplicateParams, exportMany, exportSettings, filterRows, filtersActive, flattenGroups, groupRows, GROUPS, KIND_IDS,
  managerRow, parseTags, PREFS_KEY, prefsFor, pruneSelection, rangeIds, readPrefs, ROW_H, scrollToShow, sortRows, STATE_GLYPH, STATUS_CHIPS, visibleColumns, windowOf,
} from '../lib/devmgr.js';
import { pendingQueue, settingsSummary } from '../lib/devsummary.js';
import { ago } from '../lib/models.js';
import { throttle } from '../lib/kinds.js';
import { upsertDevice } from '../lib/store.js';
import { createCommands } from './commands.js';
import { createSettings } from './devsettings.js';
import { icon } from './icons.js';

const VIEW_KEY = 'twinlet.devices.view';
const NOTNOW_KEY = 'twinlet.devices.notnow';
const DETAIL_TABS = ['commands', 'rules', 'contexts', 'details', 'settings', 'history'];
const COL_W = {
  select: '2.25rem', status: '8.5rem', name: 'minmax(9rem, 1.4fr)', kind: '7.5rem', board: 'minmax(6.5rem, .8fr)', connection: 'minmax(10rem, 1.3fr)',
  firmware: 'minmax(7rem, .8fr)', seen: '5.5rem', contexts: 'minmax(6rem, .8fr)', tags: 'minmax(6rem, .7fr)', id: 'minmax(7rem, .8fr)',
};

export function mountDevMgr(ctx, { catalogue = () => ({ chips: [], boards: [] }), wizard = null } = {}) {
  const { h, s, t } = ctx;
  const root = ctx.el('devmgr');
  const doc = ctx.doc;
  const win = ctx.win || {};
  const store = ctx.store;
  const lsGet = (k) => { try { return win.localStorage?.getItem(k) ?? null; } catch { return null; } };
  const lsSet = (k, v) => { try { win.localStorage?.setItem(k, v); } catch { /* private window */ } };

  const view = { sort: 'status', dir: 'asc', q: '', status: 'all', origin: 'all', kinds: [], contexts: [], families: [], group: 'none', folded: [], columns: null, tab: 'settings', active: null, activeKey: null };
  try {
    const v = JSON.parse(lsGet(VIEW_KEY) || '{}') || {};
    for (const k of ['sort', 'dir', 'status', 'origin', 'group', 'tab']) if (typeof v[k] === 'string') view[k] = v[k];
    for (const k of ['kinds', 'contexts', 'families', 'folded']) if (Array.isArray(v[k])) view[k] = v[k].filter((x) => typeof x === 'string');
    if (Array.isArray(v.columns)) view.columns = v.columns.filter((x) => COLUMNS.some((c) => c.id === x));
    if (!DETAIL_TABS.includes(view.tab)) view.tab = 'settings';
    if (!GROUPS.includes(view.group)) view.group = 'none';
  } catch { /* defaults */ }
  const saveView = () => lsSet(VIEW_KEY, JSON.stringify({ sort: view.sort, dir: view.dir, status: view.status, origin: view.origin, kinds: view.kinds, contexts: view.contexts, families: view.families, group: view.group, folded: view.folded, columns: view.columns, tab: view.tab }));
  let notNow = [];
  try { const n = JSON.parse(lsGet(NOTNOW_KEY) || '[]'); if (Array.isArray(n)) notNow = n.filter((x) => typeof x === 'string'); } catch { /* none */ }

  let isOpen = false;
  let opener = null;
  let checked = new Set();
  let anchor = null;
  let items = [];
  let lastRows = [];
  const history = new Map(); // device id → {events, logs, loading, error, at}
  const commands = createCommands(ctx, () => paintDetail());
  const settings = createSettings(ctx, { repaint: () => { paintDetail(); }, catalogue });

  // ---------- skeleton (built once) ----------
  const bar = h('div', { class: 'mgr-bar' });
  const filters = h('div', { class: 'mgr-filters' });
  const pending = h('div', { class: 'mgr-pending' });
  const grid = h('div', { class: 'mgr-grid', role: 'grid', 'aria-labelledby': 'mgr-title', 'aria-multiselectable': 'true', dataset: { fk: 'mgr-grid' } });
  const scroller = h('div', { class: 'mgr-scroll', dataset: { fk: 'mgr-scroll' } }, grid);
  const bulk = h('div', { class: 'mgr-bulk', role: 'toolbar', 'aria-label': t('dm.bulk_label') });
  const left = h('div', { class: 'mgr-left' }, scroller, bulk);
  const split = h('div', { id: 'split-detail', class: 'splitter split-x mgr-split' });
  const detail = h('aside', { class: 'mgr-detail', id: 'mgr-detail', 'aria-label': t('dm.detail_label'), tabindex: '-1' });
  const main = h('div', { class: 'mgr-main' }, left, split, detail);
  root.append(bar, filters, pending, main);
  root.setAttribute('aria-labelledby', 'mgr-title');

  // ---------- data ----------
  const cat = () => catalogue() || { chips: [], boards: [] };
  const portsList = () => [...(store.state.ports?.values?.() || [])];
  function rowsNow() {
    const st = store.state;
    const now = Date.now();
    const ports = portsList();
    const triggered = new Set([...st.rules.values()].filter((r) => r.state === 'triggered' && r.scope?.device_id).map((r) => r.scope.device_id));
    const c = cat();
    const name = (f) => (familyOf(f, c) === 'esp32' ? null : boardByFqbn(c, f)?.name || null);
    return [...st.devices.values()].map((d) => {
      const tr = d.transport || {};
      const port = tr.type === 'serial' ? ports.find((p) => p.port === tr.port || (p.device_id && p.device_id === d.id)) : null;
      return managerRow(d, {
        conn: d.status === 'pending' ? null : deviceConnection(st, d, now), alert: triggered.has(d.id), ports,
        contexts: ctx.membership ? ctx.membership.contextsOf(d.id) : [], catalogueName: name,
        ambiguous: !!port && Array.isArray(port.candidates) && port.candidates.length > 1,
      });
    });
  }
  const filterSpec = () => ({ q: view.q, status: view.status, origin: view.origin, kinds: view.kinds, contexts: view.contexts, families: view.families });

  // ---------- open / close ----------
  const COVERED = ['sidebar', 'stage', 'inspector', 'split-rail', 'split-insp'];
  function show(opts = {}) {
    if (!isOpen) {
      const a = doc.activeElement;
      opener = a && a !== doc.body ? a : null;
      isOpen = true;
      root.hidden = false;
      doc.body.classList.add('mgr-open');
      for (const id of COVERED) { const el = ctx.el(id); if (el) el.inert = true; }
      ctx.membership?.loadAll?.();
      ctx.drawerSize?.apply?.(false);
    }
    if (opts.device && store.state.devices.has(opts.device)) { view.active = opts.device; view.activeKey = null; loadHistoryIfShown(); }
    if (opts.tab && DETAIL_TABS.includes(opts.tab)) view.tab = opts.tab;
    if (opts.filter) Object.assign(view, opts.filter);
    paint();
    if (opts.device && opts.tab) detail.querySelector('[data-fk="mgr-detail-title"]')?.focus?.({ preventScroll: true });
    else bar.querySelector('[data-fk="mgr-search"]')?.focus?.({ preventScroll: true });
  }
  async function hide() {
    if (!isOpen) return true;
    if (!(await leaveOk(view.active))) return false;
    isOpen = false;
    root.hidden = true;
    doc.body.classList.remove('mgr-open');
    for (const id of COVERED) { const el = ctx.el(id); if (el) el.inert = false; }
    const back = opener && opener.isConnected !== false ? opener : ctx.el('map');
    opener = null;
    back?.focus?.({ preventScroll: true });
    return true;
  }
  async function leaveOk(id) {
    const n = id ? settings.dirty(id) : 0;
    if (!n) return true;
    const d = store.state.devices.get(id);
    const r = await ctx.prompt({ title: t('dm.unsaved_title', d?.name || id), intro: t('dm.unsaved_body', n), fields: [], submit: t('dm.discard'), cancel: t('dm.keep_editing'), danger: true });
    if (!r) return false;
    settings.discard(id);
    return true;
  }
  async function setActive(id, key = null, { focusDetail = false } = {}) {
    if (id !== view.active && !(await leaveOk(view.active))) return;
    view.active = id;
    view.activeKey = key;
    loadHistoryIfShown();
    paintTable();
    paintDetail();
    if (focusDetail) detail.querySelector('[data-fk="mgr-detail-title"]')?.focus?.({ preventScroll: true });
  }

  // ---------- toolbar ----------
  function paintBar(rows) {
    const shown = filterRows(rows, filterSpec());
    ctx.rerender(bar, () => [
      h('button', { type: 'button', class: 'tertiary mgr-back', dataset: { fk: 'mgr-back' }, 'aria-keyshortcuts': 'D', title: t('dm.back_title'), onclick: () => hide() },
        h('span', { 'aria-hidden': 'true', text: '←' }), h('span', { text: t('dm.back') })),
      h('h2', { id: 'mgr-title', class: 'mgr-title' }, h('span', { text: t('dm.title') }), h('span', { class: 'count', text: shown.length === rows.length ? String(rows.length) : t('dm.count_of', shown.length, rows.length) })),
      h('div', { class: 'mgr-search' }, icon(s, 'search'),
        h('input', { type: 'search', dataset: { fk: 'mgr-search' }, value: view.q, placeholder: t('dm.search'), 'aria-label': t('dm.search'), 'aria-keyshortcuts': '/', autocomplete: 'off', spellcheck: 'false',
          oninput: (ev) => { view.q = ev.target.value; paintSoon(); },
          onkeydown: (ev) => { if (ev.key === 'ArrowDown') { ev.preventDefault(); focusRow(0); } } })),
      h('span', { class: 'spacer' }),
      columnsMenu(),
      h('button', { type: 'button', dataset: { fk: 'mgr-export' }, title: t('dm.export_title'), onclick: () => exportRows(checked.size ? [...checked] : shown.map((r) => r.id)) }, icon(s, 'download'), h('span', { text: checked.size ? t('dm.export_n', checked.size) : t('dm.export') })),
      h('button', { type: 'button', class: 'primary', dataset: { fk: 'mgr-add' }, onclick: () => wizard?.open() }, icon(s, 'plus'), h('span', { text: t('dm.add') })),
    ]);
  }

  function menu(key, label, body, { cls = '', summaryText = null, active = false } = {}) {
    return h('details', { class: ['menu', 'mgr-menu', cls, active && 'active'], dataset: { fk: `mgr-menu:${key}`, menu: 'mgr' } },
      h('summary', { dataset: { fk: `mgr-menu:${key}:summary` }, 'aria-haspopup': 'true' }, h('span', { text: summaryText || label })),
      h('div', { class: 'menu-body start', role: 'group', 'aria-label': label }, body));
  }
  function checkItem(fk, label, on, fn, extra = null) {
    return h('label', { class: 'menu-item mgr-check' },
      h('input', { type: 'checkbox', checked: on, dataset: { fk, live: '1' }, onchange: (ev) => fn(!!ev.target.checked) }), h('span', { text: label }), extra ? h('span', { class: 'count', text: String(extra) }) : null);
  }

  function columnsMenu() {
    const cols = visibleColumns(view.columns, tableWidth());
    return menu('columns', t('dm.columns'), COLUMNS.map((c) => checkItem(`mgr-col:${c.id}`, t(`dm.col.${c.id}`), cols.includes(c.id), (on) => {
      if (c.fixed) return;
      const next = new Set(cols);
      if (on) next.add(c.id); else next.delete(c.id);
      view.columns = COLUMNS.map((x) => x.id).filter((x) => next.has(x));
      saveView();
      paint();
    })).concat([h('hr', { class: 'menu-sep' }), h('button', { type: 'button', class: 'menu-item-btn', dataset: { fk: 'mgr-col:reset' }, text: t('dm.columns_reset'), onclick: () => { view.columns = null; saveView(); paint(); } })]),
    { summaryText: t('dm.columns') });
  }

  // ---------- filter chips and menus ----------
  function paintFilters(rows) {
    const counts = chipCounts(rows, filterSpec());
    const contexts = [...store.state.contexts.values()].sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
    const famsSeen = new Set(rows.map((r) => r.family));
    const menuSummary = (label, list, nameOf) => (list.length ? t('dm.menu_on', label, nameOf(list[0]), list.length > 1 ? `+${list.length - 1}` : '') : label);
    const toggleIn = (key, id, on) => { const set = new Set(view[key]); if (on) set.add(id); else set.delete(id); view[key] = [...set]; saveView(); paint(); };
    const ctxName = (id) => (id === '' ? t('dm.ctx_none') : store.state.contexts.get(id)?.name || id);
    ctx.rerender(filters, () => [
      h('div', { class: 'filter-chips mgr-chips', role: 'radiogroup', 'aria-label': t('dm.status_filter') }, STATUS_CHIPS.map((c) => h('button', {
        type: 'button', role: 'radio', class: 'fchip', 'aria-checked': String(view.status === c), dataset: { fk: `mgr-chip:${c}` },
        onclick: () => { view.status = c; saveView(); paint(); },
      }, h('span', { text: t(`dm.chip.${c}`) }), h('span', { class: 'n', text: String(counts[c] ?? 0) })))),
      h('span', { class: 'mgr-sep', 'aria-hidden': 'true' }),
      h('div', { class: 'filter-chips mgr-chips', role: 'group', 'aria-label': t('dm.origin_filter') }, ['real', 'sim'].map((o) => h('button', {
        type: 'button', class: 'fchip', 'aria-pressed': String(view.origin === o), dataset: { fk: `mgr-origin:${o}` },
        onclick: () => { view.origin = view.origin === o ? 'all' : o; saveView(); paint(); },
      }, h('span', { text: t(`dm.origin.${o}`) }), h('span', { class: 'n', text: String(counts[o] ?? 0) })))),
      h('span', { class: 'mgr-sep', 'aria-hidden': 'true' }),
      menu('kind', t('dm.f.kind'), KIND_IDS.map((k) => checkItem(`mgr-kind:${k}`, t(`dm.kind.${k}`), view.kinds.includes(k), (on) => toggleIn('kinds', k, on), rows.filter((r) => r.kind === k).length)),
        { summaryText: menuSummary(t('dm.f.kind'), view.kinds, (k) => t(`dm.kind.${k}`)), active: view.kinds.length > 0 }),
      menu('context', t('dm.f.contexts'), [...contexts.map((c) => checkItem(`mgr-ctx:${c.id}`, c.name || c.id, view.contexts.includes(c.id), (on) => toggleIn('contexts', c.id, on), rows.filter((r) => r.contexts.some((x) => x.id === c.id)).length)),
        checkItem('mgr-ctx:', t('dm.ctx_none'), view.contexts.includes(''), (on) => toggleIn('contexts', '', on), rows.filter((r) => !r.contexts.length).length)],
      { summaryText: menuSummary(t('dm.f.contexts'), view.contexts, ctxName), active: view.contexts.length > 0 }),
      menu('board', t('dm.board_family'), [...FAMILIES, ...EXTRA_FAMILIES].filter((f) => famsSeen.has(f) || view.families.includes(f)).map((f) => checkItem(`mgr-fam:${f}`, t(`dm.family.${f}`), view.families.includes(f), (on) => toggleIn('families', f, on), rows.filter((r) => r.family === f).length))
        .concat(famsSeen.size ? [] : [h('p', { class: 'hint', text: t('dm.none_yet') })]),
      { summaryText: menuSummary(t('dm.board_family'), view.families, (f) => t(`dm.family.${f}`)), active: view.families.length > 0 }),
      filtersActive(filterSpec()) ? h('button', { type: 'button', class: 'tertiary small', dataset: { fk: 'mgr-clear' }, text: t('dm.clear_filters'), onclick: () => {
        Object.assign(view, { q: '', status: 'all', origin: 'all', kinds: [], contexts: [], families: [] });
        const q = bar.querySelector('[data-fk="mgr-search"]');
        if (q) q.value = '';
        saveView();
        paint();
      } }) : null,
      h('span', { class: 'spacer' }),
      menu('group', t('dm.group'), GROUPS.map((g) => h('button', { type: 'button', role: 'menuitemradio', class: 'menu-item-btn', 'aria-checked': String(view.group === g), dataset: { fk: `mgr-group:${g}` },
        onclick: (ev) => { ev.currentTarget?.closest?.('details')?.removeAttribute?.('open'); view.group = g; saveView(); paint(); } },
      h('span', { 'aria-hidden': 'true', class: 'mark', text: view.group === g ? '●' : '' }), h('span', { text: t(`dm.group.${g}`) }))),
      { summaryText: t('dm.group_on', t(`dm.group.${view.group}`)), cls: 'end' }),
    ]);
  }

  // ---------- pending approval ----------
  function paintPending() {
    const devs = [...store.state.devices.values()];
    const q = pendingQueue(devs, notNow);
    const hiddenN = pendingQueue(devs, []).length - q.length;
    const lan = store.state.status?.link?.lan;
    ctx.rerender(pending, () => (q.length || hiddenN ? [h('details', { class: 'mgr-pend', open: true, dataset: { fk: 'mgr-pend' } },
      h('summary', { dataset: { fk: 'mgr-pend:summary' } }, h('span', { class: 'shape', 'aria-hidden': 'true', text: '!' }),
        h('strong', { text: t('dm.pending_n', q.length) }), h('span', { class: 'muted', text: t('dm.pending_why') })),
      lan === false ? h('p', { class: 'hint', dataset: { key: 'lan-off' } }, h('span', { text: t('dm.lan_off') }), ' ',
        h('button', { type: 'button', class: 'link', dataset: { fk: 'mgr-lan-settings' }, text: t('dm.open_settings'), onclick: () => ctx.el('btn-settings')?.click?.() })) : null,
      h('ul', { class: 'pend-list' }, q.map((p) => h('li', { class: 'pend-row', dataset: { key: `pend:${p.id}` } },
        h('span', { class: 'shape', 'aria-hidden': 'true', text: '!' }),
        h('span', { class: 'pend-name', text: p.name }),
        h('span', { class: 'muted', text: [p.address ? t('dm.pending_from', p.address) : '', p.seen ? t('dm.pending_seen', ago(p.seen, Date.now(), t)) : '', p.board].filter(Boolean).join(' · ') }),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'small primary', dataset: { fk: `mgr-approve:${p.id}` }, text: t('dm.approve'), onclick: () => approve(p) }),
        h('button', { type: 'button', class: 'small', dataset: { fk: `mgr-notnow:${p.id}` }, title: t('dm.not_now_title'), text: t('dm.not_now'), onclick: () => { notNow = [...new Set([...notNow, p.id])]; lsSet(NOTNOW_KEY, JSON.stringify(notNow)); paint(); } })))),
      hiddenN ? h('p', { class: 'hint', dataset: { key: 'notnow' } }, h('span', { text: t('dm.put_off', hiddenN) }), ' ',
        h('button', { type: 'button', class: 'link', dataset: { fk: 'mgr-notnow-show' }, text: t('dm.show_again'), onclick: () => { notNow = []; lsSet(NOTNOW_KEY, '[]'); paint(); } })) : null)] : []));
  }

  async function approve(p) {
    const r = await ctx.prompt({ title: t('dm.approve_title', p.name), intro: t('dm.approve_intro', p.address || '—'), fields: [{ name: 'name', label: t('dm.f.name'), value: p.name, required: true, maxlength: 60 }], submit: t('dm.approve_go') });
    if (!r) return;
    try {
      const res = await ctx.approvals.act('device.approve', { device_id: p.id, name: r.name });
      if (res?.device) store.update(['devices'], (st) => upsertDevice(st, res.device));
      ctx.toaster.toast({ title: t('dm.approved', r.name) });
      ctx.refresh?.devices?.();
    } catch (err) { ctx.toaster.error(err); }
  }

  // ---------- the table ----------
  function cell(col, r) {
    switch (col) {
      case 'status': {
        const tone = CONN_STATES[r.state]?.tone || (r.state === 'pending' ? 'wait' : r.state === 'simulated' ? 'ok' : 'idle');
        const glyph = r.alert ? '▲' : STATE_GLYPH[r.state] || '○';
        const word = r.pending ? t('status.pending') : CONN_STATES[r.state] ? t(`board.state.${r.state}`) : t(`status.${r.state}`);
        return [h('span', { class: ['shape', `tone-${r.alert ? 'bad' : tone}`], 'aria-hidden': 'true', text: glyph }), h('span', { class: ['word', `tone-${tone}`], text: r.alert ? t('dm.alert_word', word) : word })];
      }
      case 'name': return [h('span', { class: 'nm', text: r.name }), r.name !== r.id ? h('span', { class: 'sub', text: r.id }) : null];
      case 'kind': return t(`dm.kind.${r.kind}`);
      case 'board': return r.board ? h('span', { title: r.board, text: r.boardName }) : r.ambiguous ? h('span', { class: 'warn-text', text: t('dm.which_board') }) : h('span', { class: 'muted', text: '—' });
      case 'connection': {
        const c = r.conn;
        if (c.type === 'usb') return [h('span', { class: c.present ? '' : 'muted', text: t(c.present ? 'dm.conn.usb' : 'dm.conn.usb_missing', c.portName || '—', String(c.baud)) })];
        if (c.type === 'lan') return t('dm.conn.lan', c.address || t('dm.conn.no_address'));
        if (c.type === 'ssh') return t('dm.conn.ssh', c.target);
        if (c.type === 'sim') return t('dm.conn.sim');
        return h('span', { class: 'muted', text: '—' });
      }
      case 'firmware': return r.firmware || h('span', { class: 'muted', text: '—' });
      case 'seen': return r.seen ? ago(r.seen, Date.now(), t) : h('span', { class: 'muted', text: t('time.never') });
      case 'contexts': return r.contexts.length ? r.contexts.map((c) => c.name).join(', ') : h('span', { class: 'muted', text: '—' });
      case 'tags': return r.tags.length ? r.tags.join(', ') : h('span', { class: 'muted', text: '—' });
      case 'id': return h('code', { text: r.id });
      default: return '';
    }
  }

  function header(cols) {
    const all = items.filter((i) => i.type === 'row');
    const ids = [...new Set(all.map((i) => i.row.id))];
    const allOn = ids.length > 0 && ids.every((id) => checked.has(id));
    return h('div', { role: 'row', class: 'mgr-row mgr-head', 'aria-rowindex': '1', dataset: { fk: 'mgr-head' } },
      h('div', { role: 'columnheader', class: 'c-select' }, h('input', { type: 'checkbox', checked: allOn, dataset: { fk: 'mgr-check-all', live: '1' }, 'aria-label': t('dm.check_all'),
        onchange: (ev) => { checked = ev.target.checked ? new Set(ids) : new Set(); paintTable(); paintBulk(); paintBar(lastRows); } })),
      cols.map((c) => {
        const on = view.sort === c;
        return h('div', { role: 'columnheader', class: `c-${c}`, 'aria-sort': on ? (view.dir === 'asc' ? 'ascending' : 'descending') : 'none', dataset: { key: `hd:${c}` } },
          h('button', { type: 'button', class: 'sort', dataset: { fk: `mgr-sort:${c}` }, onclick: () => { if (view.sort === c) view.dir = view.dir === 'asc' ? 'desc' : 'asc'; else { view.sort = c; view.dir = 'asc'; } saveView(); paintTable(); } },
            h('span', { text: t(`dm.col.${c}`) }), on ? h('span', { class: 'arrow', 'aria-hidden': 'true', text: view.dir === 'asc' ? '▾' : '▴' }) : null));
      }));
  }

  function rowEl(item, index, cols) {
    const r = item.row;
    const active = view.active === r.id && (!view.activeKey || view.activeKey === item.key);
    const on = checked.has(r.id);
    return h('div', {
      role: 'row', class: ['mgr-row', active && 'active', on && 'checked', r.pending && 'pending', r.alert && 'alert'], id: `mgr-r-${index}`, tabindex: active ? '0' : '-1',
      'aria-rowindex': String(index + 2), 'aria-selected': String(on), dataset: { fk: `mgr-row:${item.key}`, id: r.id },
      onclick: (ev) => {
        if (ev.shiftKey && anchor) { for (const id of rangeIds(orderIds(), anchor, r.id)) checked.add(id); paintAll(); return; }
        if (ev.ctrlKey || ev.metaKey) { toggleCheck(r.id); return; }
        anchor = r.id;
        setActive(r.id, item.key);
      },
      ondblclick: () => setActive(r.id, item.key, { focusDetail: true }),
    },
    h('div', { role: 'gridcell', class: 'c-select' }, h('input', { type: 'checkbox', checked: on, tabindex: '-1', dataset: { fk: `mgr-check:${item.key}`, live: '1' }, 'aria-label': t('dm.check_one', r.name),
      onclick: (ev) => { ev.stopPropagation?.(); if (ev.shiftKey && anchor) { for (const id of rangeIds(orderIds(), anchor, r.id)) checked.add(id); anchor = r.id; paintAll(); } else { anchor = r.id; toggleCheck(r.id); } } })),
    cols.map((c) => h('div', { role: 'gridcell', class: `c-${c}` }, cell(c, r))));
  }

  function groupEl(item, index, cols) {
    const g = item.group;
    const label = g.kind === 'context' ? (g.id ? g.name : t('dm.ctx_none')) : g.kind === 'kind' ? t(`dm.kind.${g.id}`) : t(`dm.connkind.${g.id}`);
    return h('div', { role: 'row', class: 'mgr-row mgr-group', 'aria-rowindex': String(index + 2), dataset: { fk: `mgr-${item.key}` } },
      h('div', { role: 'gridcell', class: 'c-group', 'aria-colspan': String(cols.length + 1) },
        h('button', { type: 'button', class: 'fold', 'aria-expanded': String(!item.folded), dataset: { fk: `mgr-fold:${g.key}` }, onclick: () => {
          const set = new Set(view.folded);
          if (set.has(g.key)) set.delete(g.key); else set.add(g.key);
          view.folded = [...set];
          saveView();
          paintTable();
        } }, h('span', { class: 'chev', 'aria-hidden': 'true', text: item.folded ? '▸' : '▾' }), h('strong', { text: label }), h('span', { class: 'count', text: String(item.count) }))));
  }

  const orderIds = () => [...new Set(items.filter((i) => i.type === 'row').map((i) => i.row.id))];
  function toggleCheck(id) {
    if (checked.has(id)) checked.delete(id); else checked.add(id);
    paintTable();
    paintBulk();
    paintBar(lastRows);
  }

  let headH = ROW_H;
  /** The width the table has (the window less the detail pane): picks the compact columns when it is narrow. */
  const tableWidth = () => scroller.clientWidth || Math.max(0, (win.innerWidth || 1600) - (view.active ? 480 : 0));
  function paintTable() {
    const rows = lastRows;
    const cols = visibleColumns(view.columns, tableWidth());
    const shown = sortRows(filterRows(rows, filterSpec()), view.sort, view.dir);
    items = flattenGroups(groupRows(shown, view.group, [...store.state.contexts.values()]), new Set(view.folded));
    checked = pruneSelection(checked, rows.map((r) => r.id));
    const vh = scroller.clientHeight || 600;
    const w = windowOf(items.length, scroller.scrollTop || 0, vh - headH);
    grid.setAttribute('aria-rowcount', String(items.length + 1));
    grid.setAttribute('aria-colcount', String(cols.length + 1));
    grid.dataset.virtual = w.virtual ? '1' : '';
    grid.style?.setProperty?.('--mgr-cols', ['select', ...cols].map((c) => COL_W[c]).join(' '));
    ctx.rerender(grid, () => [
      header(cols),
      w.virtual ? h('div', { class: 'mgr-pad', role: 'presentation', dataset: { key: 'pad-top' } }) : null,
      items.slice(w.start, w.end).map((it, i) => (it.type === 'group' ? groupEl(it, w.start + i, cols) : rowEl(it, w.start + i, cols))),
      w.virtual ? h('div', { class: 'mgr-pad', role: 'presentation', dataset: { key: 'pad-bottom' } }) : null,
      !items.length ? h('div', { role: 'row', class: 'mgr-empty', dataset: { key: 'empty' } }, h('div', { role: 'gridcell' },
        rows.length ? h('p', { text: t('dm.empty_filtered') }) : h('p', { text: t('dm.empty') }),
        rows.length ? h('button', { type: 'button', dataset: { fk: 'mgr-empty-clear' }, text: t('dm.clear_filters'), onclick: () => { Object.assign(view, { q: '', status: 'all', origin: 'all', kinds: [], contexts: [], families: [] }); saveView(); paint(); } })
          : h('button', { type: 'button', class: 'primary', dataset: { fk: 'mgr-empty-add' }, onclick: () => wizard?.open() }, icon(s, 'plus'), h('span', { text: t('dm.add') })))) : null,
    ], scroller);
    if (w.virtual) {
      grid.querySelector('[data-key="pad-top"]')?.style?.setProperty?.('height', `${w.padTop}px`);
      grid.querySelector('[data-key="pad-bottom"]')?.style?.setProperty?.('height', `${w.padBottom}px`);
    }
    const hd = grid.querySelector('[data-fk="mgr-head"]');
    if (hd?.offsetHeight) headH = hd.offsetHeight;
  }

  function focusRow(index) {
    const rowsIdx = items.map((it, i) => (it.type === 'row' ? i : -1)).filter((i) => i >= 0);
    if (!rowsIdx.length) return;
    const i = rowsIdx.reduce((best, x) => (Math.abs(x - index) < Math.abs(best - index) ? x : best), rowsIdx[0]);
    const it = items[i];
    view.active = it.row.id;
    view.activeKey = it.key;
    anchor = anchor || it.row.id;
    const cur = scroller.scrollTop || 0;
    const next = scrollToShow(i, cur, scroller.clientHeight || 600, ROW_H, headH);
    if (next !== cur) scroller.scrollTop = next;
    paintTable();
    paintDetailSoon();
    grid.querySelector(`[data-fk="mgr-row:${String(it.key).replace(/["\\]/g, '\\$&')}"]`)?.focus?.({ preventScroll: false });
  }
  const activeIndex = () => {
    const i = items.findIndex((it) => it.type === 'row' && it.row.id === view.active && (!view.activeKey || it.key === view.activeKey));
    return i >= 0 ? i : items.findIndex((it) => it.type === 'row');
  };

  grid.addEventListener('keydown', (ev) => {
    const tgt = ev.target;
    if (tgt?.tagName === 'INPUT' && tgt.type !== 'checkbox') return;
    const i = activeIndex();
    const page = Math.max(1, Math.floor(((scroller.clientHeight || 600) - headH) / ROW_H) - 1);
    const step = (to) => {
      ev.preventDefault();
      const prev = view.active;
      const rowsIdx = items.map((it, k) => (it.type === 'row' ? k : -1)).filter((k) => k >= 0);
      let target = to;
      if (to > i) target = rowsIdx.find((k) => k >= to) ?? rowsIdx[rowsIdx.length - 1];
      else target = [...rowsIdx].reverse().find((k) => k <= to) ?? rowsIdx[0];
      if (target === undefined) return;
      if (settings.dirty(prev) && items[target]?.row?.id !== prev) { leaveOk(prev).then((ok) => { if (ok) focusRow(target); }); return; }
      focusRow(target);
      if (ev.shiftKey && anchor) { for (const id of rangeIds(orderIds(), anchor, items[target].row.id)) checked.add(id); paintAll(); }
    };
    switch (ev.key) {
      case 'ArrowDown': return step(i + 1);
      case 'ArrowUp': return step(i - 1);
      case 'Home': return step(0);
      case 'End': return step(items.length - 1);
      case 'PageDown': return step(i + page);
      case 'PageUp': return step(i - page);
      case ' ': if (view.active) { ev.preventDefault(); anchor = view.active; toggleCheck(view.active); } return undefined;
      case 'Enter': case 'ArrowRight': if (view.active) { ev.preventDefault(); detail.querySelector('[data-fk="mgr-detail-title"]')?.focus?.({ preventScroll: true }); } return undefined;
      case 'a': case 'A':
        if (ev.ctrlKey || ev.metaKey) { ev.preventDefault(); checked = new Set(orderIds()); paintAll(); }
        return undefined;
      case 'Escape':
        if (checked.size) { ev.preventDefault(); ev.stopPropagation?.(); checked = new Set(); paintAll(); }
        return undefined;
      default: return undefined;
    }
  });
  detail.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowLeft' && ev.target?.dataset?.fk === 'mgr-detail-title') { ev.preventDefault(); focusRow(activeIndex()); }
  });
  const onScroll = throttle(() => { if (grid.dataset.virtual) paintTable(); }, 50, win.setTimeout ? win : globalThis);
  scroller.addEventListener('scroll', onScroll);

  // ---------- bulk actions ----------
  function paintBulk() {
    const ids = [...checked];
    const st = store.state;
    const contexts = [...st.contexts.values()].sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
    const assignedIn = contexts.filter((c) => ids.some((id) => (ctx.membership?.contextsOf(id) || []).some((x) => x.id === c.id && x.via === 'assigned')));
    ctx.rerender(bulk, () => (ids.length ? [
      h('strong', { class: 'n', role: 'status', text: t('dm.selected_n', ids.length) }),
      menu('bulk-add', t('dm.bulk_add_ctx'), contexts.length ? contexts.map((c) => h('button', { type: 'button', role: 'menuitem', class: 'menu-item-btn', dataset: { fk: `mgr-bulk-add:${c.id}` }, text: c.name || c.id,
        onclick: async (ev) => { ev.currentTarget?.closest?.('details')?.removeAttribute?.('open'); await ctx.membership?.assign(c.id, ids); paint(); } }))
        : [h('p', { class: 'hint', text: t('members.device_no_contexts') })], { summaryText: t('dm.bulk_add_ctx'), cls: 'up' }),
      assignedIn.length ? menu('bulk-out', t('dm.bulk_out_ctx'), assignedIn.map((c) => h('button', { type: 'button', role: 'menuitem', class: 'menu-item-btn', dataset: { fk: `mgr-bulk-out:${c.id}` }, text: c.name || c.id,
        onclick: async (ev) => {
          ev.currentTarget?.closest?.('details')?.removeAttribute?.('open');
          const mine = ids.filter((id) => (ctx.membership?.contextsOf(id) || []).some((x) => x.id === c.id && x.via === 'assigned'));
          await ctx.membership?.unassign(c.id, mine);
          paint();
        } })), { summaryText: t('dm.bulk_out_ctx'), cls: 'up' }) : null,
      h('button', { type: 'button', class: 'small', dataset: { fk: 'mgr-bulk-tags' }, text: t('dm.bulk_tags'), onclick: () => bulkTags(ids) }),
      h('button', { type: 'button', class: 'small', dataset: { fk: 'mgr-bulk-connect' }, text: t('dm.bulk_connect'), onclick: () => bulkConnect(ids, true) }),
      h('button', { type: 'button', class: 'small', dataset: { fk: 'mgr-bulk-disconnect' }, text: t('dm.bulk_disconnect'), onclick: () => bulkConnect(ids, false) }),
      h('button', { type: 'button', class: 'small', dataset: { fk: 'mgr-bulk-export' }, text: t('dm.export'), onclick: () => exportRows(ids) }),
      h('button', { type: 'button', class: 'small destructive', dataset: { fk: 'mgr-bulk-remove' }, text: t('dm.bulk_remove'), onclick: () => bulkRemove(ids) }),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'small tertiary', dataset: { fk: 'mgr-bulk-clear' }, text: t('dm.bulk_clear'), onclick: () => { checked = new Set(); paintAll(); } }),
    ] : []));
    bulk.hidden = !ids.length;
  }

  async function bulkTags(ids) {
    const r = await ctx.prompt({ title: t('dm.tags_title', ids.length), intro: t('dm.tags_intro'), fields: [
      { name: 'add', label: t('dm.tags_add'), placeholder: 'bench, lights', maxlength: 200 },
      { name: 'remove', label: t('dm.tags_remove'), maxlength: 200 }], submit: t('common.save') });
    if (!r) return;
    const add = parseTags(r.add);
    const remove = parseTags(r.remove);
    if (!add.length && !remove.length) return;
    await runEach(ids, async (d) => {
      const res = await ctx.rpc.call('device.update', { device_id: d.id, tags: applyTags(d.tags, add, remove) });
      if (res?.device) store.update(['devices'], (st) => upsertDevice(st, res.device));
    }, 'dm.done_tags');
  }

  async function bulkConnect(ids, on) {
    let skipped = 0;
    await runEach(ids, async (d) => {
      if (d.simulated) {
        const r = await ctx.rpc.call(on ? 'sim.start' : 'sim.stop', { sim_id: d.id });
        if (r?.sim) store.update(['sims'], (st) => st.sims.set(r.sim.spec.id, r.sim));
        return;
      }
      const tr = d.transport || {};
      const p = tr.type === 'serial' ? portsList().find((x) => !x.away && (x.port === tr.port || x.device_id === d.id)) : null;
      if (!p || !ctx.serialView) { skipped++; return; }
      // Reads only: opening the port writes nothing to the board (a restart would ask first; bulk never restarts).
      if (on) { if (!ctx.serialView.isOpen(p.port)) await ctx.serialView.open(p.port); } else if (ctx.serialView.isOpen(p.port)) await ctx.serialView.close(p.port);
    }, on ? 'dm.done_connect' : 'dm.done_disconnect', () => skipped);
  }

  async function bulkRemove(ids) {
    const names = ids.map((id) => store.state.devices.get(id)?.name || id);
    const r = await ctx.prompt({ title: t('dm.remove_title', ids.length), intro: `${names.slice(0, 8).join(', ')}${names.length > 8 ? ` ${t('dm.and_more', names.length - 8)}` : ''}. ${t('dm.remove_body')}`,
      fields: [{ name: 'keep', label: t('dm.remove_keep'), type: 'select', value: 'no', options: [{ value: 'no', label: t('dm.remove_keep_no') }, { value: 'yes', label: t('dm.remove_keep_yes') }] }],
      submit: t('dm.remove_go', ids.length), danger: true });
    if (!r) return;
    const keep = r.keep === 'yes' ? { keep_history: true } : {};
    await runEach(ids, async (d) => {
      if (d.simulated) await ctx.approvals.act('sim.remove', { sim_id: d.id, ...keep });
      else await ctx.approvals.act('device.remove', { device_id: d.id, ...keep });
      store.update(['devices', 'selection'], (st) => { st.devices.delete(d.id); if (st.selection?.kind === 'device' && st.selection.id === d.id) st.selection = null; });
      if (view.active === d.id) { view.active = null; settings.discard(d.id); }
    }, keep.keep_history ? 'dm.done_forget' : 'dm.done_remove');
  }

  /** Runs one call per device; one toast with the outcome; the failed ones stay checked. */
  async function runEach(ids, fn, doneKey, skippedOf = () => 0) {
    const failed = [];
    let ok = 0;
    for (const id of ids) {
      const d = store.state.devices.get(id);
      if (!d) continue;
      try { await fn(d); ok++; } catch (err) { failed.push({ id, err }); }
    }
    const skipped = skippedOf();
    checked = new Set(failed.map((f) => f.id));
    const parts = [t(doneKey, ok - skipped)];
    if (skipped) parts.push(t('dm.skipped', skipped));
    if (failed.length) parts.push(t('dm.failed', failed.length, failed[0].err?.message || ''));
    ctx.toaster.toast({ title: parts.join(' · '), kind: failed.length ? 'error' : 'info' });
    paint();
  }

  function exportRows(ids) {
    const all = readPrefs(lsGet(PREFS_KEY));
    const list = ids.map((id) => store.state.devices.get(id)).filter(Boolean);
    if (!list.length) return;
    const sim = (id) => store.state.sims?.get?.(id) || null;
    const data = list.length === 1 ? exportSettings(list[0], { prefs: prefsFor(all, list[0].id), sim: sim(list[0].id) })
      : exportMany(list.map((d) => ({ device: d, prefs: prefsFor(all, d.id), sim: sim(d.id) })));
    download(list.length === 1 ? `${list[0].id}.twinlet-device.json` : `twinlet-devices-${list.length}.json`, data);
  }

  /** Saves JSON as a file through the browser's own download (no window, nothing leaves the computer). */
  function download(name, data) {
    const text = JSON.stringify(data, null, 2);
    api.lastDownload = { name, text };
    try {
      const blob = new win.Blob([text], { type: 'application/json' });
      const url = win.URL.createObjectURL(blob);
      const a = h('a', { href: url, download: name });
      doc.body.appendChild(a);
      a.click();
      a.remove();
      win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
    } catch { /* no Blob (tests): lastDownload has it */ }
    ctx.toaster.toast({ title: t('dm.exported', name), ms: 3000 });
  }

  /** Asks for one file and resolves to its text (null when cancelled). */
  function pickFile() {
    return new Promise((resolve) => {
      const input = h('input', { type: 'file', accept: 'application/json,.json', class: 'sr-only' });
      input.addEventListener('change', async () => {
        const f = input.files?.[0];
        input.remove();
        resolve(f ? await f.text() : null);
      });
      input.addEventListener('cancel', () => { input.remove(); resolve(null); });
      doc.body.appendChild(input);
      input.click();
    });
  }

  // ---------- the detail pane ----------
  function loadHistoryIfShown() {
    if (view.tab !== 'history' || !view.active) return;
    const id = view.active;
    const cur = history.get(id);
    if (cur && (cur.loading || Date.now() - cur.at < 10000)) return;
    loadHistory(id);
  }
  async function loadHistory(id) {
    history.set(id, { ...(history.get(id) || {}), loading: true, at: Date.now() });
    paintDetailSoon();
    const [ev, logs] = await Promise.all([
      ctx.rpc.call('event.list', { device_id: id, limit: 20 }).catch((err) => ({ error: err })),
      ctx.rpc.call('device.logs', { device_id: id, limit: 20 }).catch((err) => ({ error: err })),
    ]);
    history.set(id, { events: [...(ev?.events || [])].sort((a, b) => b.ts - a.ts).slice(0, 20), logs: [...(logs?.entries || [])].sort((a, b) => b.ts - a.ts).slice(0, 20), error: ev?.error || logs?.error || null, loading: false, at: Date.now() });
    paintDetail();
  }

  function historyBody(d) {
    const hx = history.get(d.id);
    const now = Date.now();
    if (!hx || (hx.loading && !hx.events)) return [h('p', { class: 'hint', dataset: { key: 'hist-loading' }, text: t('dm.hist_loading') })];
    return [
      h('div', { class: 'panel-actions', dataset: { key: 'hist-acts' } },
        h('button', { type: 'button', class: 'small', dataset: { fk: 'mgr-hist-refresh' }, text: t('dm.hist_refresh'), onclick: () => loadHistory(d.id) }),
        h('button', { type: 'button', class: 'small tertiary', dataset: { fk: 'mgr-hist-all' }, text: t('dm.hist_all'), onclick: () => ctx.drawer.open('events') })),
      hx.error ? h('p', { class: 'hint', text: hx.error.message || t('error.generic.title') }) : null,
      h('section', { dataset: { key: 'hist-events' }, 'aria-labelledby': 'hist-ev-t' }, h('h3', { class: 'block-title', id: 'hist-ev-t', text: t('dm.hist_events', hx.events?.length || 0) }),
        hx.events?.length ? h('ol', { class: 'hist-list' }, hx.events.map((e) => h('li', { dataset: { key: `ev:${e.id}` } },
          h('span', { class: 'when', text: ago(e.ts, now, t) }), h('span', { class: 'what', text: t.has(`event.${e.type}`) ? t(`event.${e.type}`) : e.type }), e.message ? h('span', { class: 'msg', text: e.message }) : null)))
          : h('p', { class: 'hint', text: t('dm.hist_no_events') })),
      h('section', { dataset: { key: 'hist-logs' }, 'aria-labelledby': 'hist-log-t' }, h('h3', { class: 'block-title', id: 'hist-log-t', text: t('dm.hist_logs', hx.logs?.length || 0) }),
        hx.logs?.length ? h('ol', { class: 'hist-list logs' }, hx.logs.map((l, i) => h('li', { class: `lv-${l.level}`, dataset: { key: `log:${l.ts}:${i}` } },
          h('span', { class: 'when', text: ago(l.ts, now, t) }), h('span', { class: 'what', text: `${l.level} · ${l.source}` }), h('span', { class: 'msg', text: l.msg }))))
          : h('p', { class: 'hint', text: t('dm.hist_no_logs') })),
    ];
  }

  function detailKebab(d) {
    const tr = d.transport || {};
    const items2 = [
      { id: 'map', label: d.position ? t('dm.show_on_map') : t('insp.place'), icon: d.position ? 'target' : 'pin', run: () => (d.position ? showOnMap(d.id) : placeOnMap(d.id)) },
      tr.type === 'serial' ? { id: 'serial', label: t('insp.open_serial'), icon: 'serial', run: () => ctx.drawer.open('serial', { port: tr.port }) } : null,
      { id: 'duplicate', label: t('dm.duplicate'), icon: 'plus', run: () => duplicate(d) },
      { id: 'export', label: t('dm.export_one'), icon: 'download', run: () => settings.exportOne(d) },
      { id: 'import', label: t('dm.import'), icon: 'upload', run: () => { view.tab = 'settings'; saveView(); paintDetail(); settings.importInto(d); } },
      d.simulated ? null : { id: 'forget', label: t('dm.forget'), icon: 'trash', danger: true, run: () => removeOne(d, true) },
      { id: 'remove', label: t('insp.remove'), icon: 'trash', danger: true, run: () => removeOne(d, false) },
    ].filter(Boolean);
    return h('details', { class: 'menu insp-kebab', dataset: { fk: 'mgr-more', menu: 'mgr' } },
      h('summary', { class: 'icon-btn', dataset: { fk: 'mgr-more:summary' }, 'aria-label': t('insp.more_label'), title: t('insp.more_label') }, icon(s, 'kebab')),
      h('div', { class: 'menu-body', role: 'menu' }, items2.map((x) => h('button', { type: 'button', role: 'menuitem', class: x.danger ? 'danger' : '', dataset: { fk: `mgr-more:${x.id}` },
        onclick: (ev) => { ev.currentTarget?.closest?.('details')?.removeAttribute?.('open'); x.run(); } }, icon(s, x.icon), h('span', { text: x.label })))));
  }

  async function removeOne(d, keepHistory) {
    const ok = await ctx.inspector?.removeDevice(d, { keepHistory });
    if (ok) { settings.discard(d.id); if (view.active === d.id) view.active = null; paint(); }
  }

  async function duplicate(d) {
    const sim = store.state.sims?.get?.(d.id) || null;
    const { method, params } = duplicateParams(d, { sim, taken: [...store.state.devices.keys()], copyWord: t('dm.copy_word') });
    try {
      const r = await ctx.rpc.call(method, params);
      if (r?.device) store.update(['devices'], (st) => upsertDevice(st, r.device));
      if (r?.sim) store.update(['sims'], (st) => st.sims.set(r.sim.spec.id, r.sim));
      const id = r?.device?.id || params.id || params.spec?.id;
      ctx.toaster.toast({ title: t('dm.duplicated', r?.device?.name || params.name || id) });
      if (id) setActive(id, null);
    } catch (err) { ctx.toaster.error(err); }
  }

  function showOnMap(id) {
    hide().then((ok) => { if (ok) { ctx.select({ kind: 'device', id }); ctx.fly(); } });
  }
  function placeOnMap(id) {
    hide().then((ok) => { if (ok) { ctx.select({ kind: 'device', id }); ctx.mapActions.place(); } });
  }

  function paintDetail() {
    const d = view.active ? store.state.devices.get(view.active) : null;
    detail.dataset.subject = d ? d.id : '';
    root.classList.toggle('has-detail', !!d);
    if (!d) {
      ctx.rerender(detail, () => [h('div', { class: 'mgr-detail-empty', dataset: { key: 'none' } },
        h('p', { text: t('dm.detail_none') }), h('p', { class: 'hint', text: t('dm.detail_keys') }))]);
      return;
    }
    const st = store.state;
    const r = lastRows.find((x) => x.id === d.id) || managerRow(d, {});
    const tone = CONN_STATES[r.state]?.tone || (r.state === 'pending' ? 'wait' : r.state === 'simulated' ? 'ok' : 'idle');
    const sum = settingsSummary(d, portsList()).map((p) => t(`dm.sum.${p.k}`, String(p.v))).join(' · ');
    const devRules = [...st.rules.values()].filter((x) => x.scope?.device_id === d.id);
    const counts = { commands: (d.commands || []).length, rules: devRules.length, contexts: (ctx.membership?.contextsOf(d.id) || []).length, settings: settings.dirty(d.id) };
    const tab = view.tab;
    let bodyNodes;
    if (tab === 'settings') bodyNodes = settings.body(d);
    else if (tab === 'history') bodyNodes = historyBody(d);
    else bodyNodes = ctx.inspector?.deviceTab ? ctx.inspector.deviceTab(d, tab, commands) : [];
    ctx.rerender(detail, () => [
      h('div', { class: 'insp-head', dataset: { key: 'head' } },
        h('span', { class: ['shape', 'conn', `tone-${r.alert ? 'bad' : tone}`], 'aria-hidden': 'true', text: r.alert ? '▲' : STATE_GLYPH[r.state] || '○' }),
        h('h2', { id: 'mgr-detail-title', tabindex: '-1', dataset: { fk: 'mgr-detail-title' }, text: d.name || d.id }),
        detailKebab(d),
        h('button', { type: 'button', class: 'icon-btn', dataset: { fk: 'mgr-detail-close' }, 'aria-label': t('dm.detail_close'), title: t('dm.detail_close'), onclick: () => setActive(null) }, icon(s, 'close'))),
      h('div', { class: 'insp-sub', dataset: { key: 'sub' } },
        h('span', { class: ['conn-word', `tone-${tone}`], text: r.pending ? t('status.pending') : CONN_STATES[r.state] ? t(`board.state.${r.state}`) : t(`status.${r.state}`) }),
        sum ? h('span', { 'aria-hidden': 'true', text: '·' }) : null, sum ? h('span', { text: sum }) : null),
      h('div', { class: 'insp-tabs', role: 'tablist', 'aria-label': t('insp.sections'), dataset: { key: 'mgr-tabs' } }, DETAIL_TABS.map((name) => h('button', {
        type: 'button', role: 'tab', id: `mgr-tab-${name}`, 'aria-selected': String(tab === name), 'aria-controls': 'mgr-panel', tabindex: tab === name ? '0' : '-1', dataset: { fk: `mgr-tab:${name}` },
        onclick: () => { view.tab = name; saveView(); loadHistoryIfShown(); paintDetail(); },
        onkeydown: (ev) => {
          if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
          ev.preventDefault();
          const i = DETAIL_TABS.indexOf(view.tab) + (ev.key === 'ArrowRight' ? 1 : -1);
          view.tab = DETAIL_TABS[(i + DETAIL_TABS.length) % DETAIL_TABS.length];
          saveView();
          loadHistoryIfShown();
          paintDetail();
          detail.querySelector(`[data-fk="mgr-tab:${view.tab}"]`)?.focus?.();
        },
      }, h('span', { text: t(`dm.tab.${name}`) }), counts[name] ? h('span', { class: ['count', name === 'settings' && 'dirty-n'], text: String(counts[name]) }) : null))),
      h('div', { class: ['insp-panel', `mgr-panel-${tab}`], id: 'mgr-panel', role: 'tabpanel', 'aria-labelledby': `mgr-tab-${tab}`, dataset: { key: `mgr-panel:${tab}` } }, bodyNodes),
    ]);
  }

  // ---------- painting ----------
  function paintAll() { paintBar(lastRows); paintTable(); paintBulk(); }
  function paint() {
    if (!isOpen) return;
    lastRows = rowsNow();
    paintBar(lastRows);
    paintFilters(lastRows);
    paintPending();
    paintTable();
    paintBulk();
    paintDetail();
  }
  const paintSoon = throttle(() => paint(), 120, win.setTimeout ? win : globalThis);
  const paintDetailSoon = throttle(() => paintDetail(), 200, win.setTimeout ? win : globalThis);
  const paintLive = throttle(() => paint(), 1000, win.setTimeout ? win : globalThis);
  store.subscribe((changes) => {
    if (!isOpen) return;
    if (changes.some((c) => ['devices', 'rules', 'contexts', 'members', 'ports', 'sims', 'lang', 'status'].includes(c))) paint();
    else if (changes.includes('telemetry') || changes.some((c) => typeof c === 'string' && c.startsWith('serial:'))) paintLive();
  });
  win.setInterval?.(() => { if (isOpen) paintLive(); }, 5000)?.unref?.();
  root.hidden = true;

  const api = {
    show, hide, paint,
    isOpen: () => isOpen,
    toggle: () => (isOpen ? hide() : show()),
    showOnMap, placeOnMap, download, pickFile,
    lastDownload: null,
    focusSearch: () => bar.querySelector('[data-fk="mgr-search"]')?.focus?.(),
    /** Keys while the manager is open (app.js asks first): true when handled here. */
    key(action, ev) {
      if (!isOpen) return false;
      if (action === 'devices') { ev?.preventDefault?.(); hide(); return true; }
      if (action === 'filter') { ev?.preventDefault?.(); api.focusSearch(); return true; }
      if (action === 'cancel') {
        ev?.preventDefault?.();
        // In the search box: Esc empties it, then leaves. In a form field: Esc only leaves the field.
        if (ev?.target?.dataset?.fk === 'mgr-search' && ev.target.value) { ev.target.value = ''; view.q = ''; paint(); return true; }
        if (ev?.target?.dataset?.fk !== 'mgr-search' && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ev?.target?.tagName)) { ev.target.blur?.(); return true; }
        if (checked.size) { checked = new Set(); paintAll(); return true; }
        hide();
        return true;
      }
      // The map's keys do nothing under the manager; the palette, help, the drawer and the sketch keys still work.
      return !['palette', 'shortcuts', 'about', 'drawer:serial', 'drawer:sketch', 'drawer:events', 'compile', 'flash', 'mark', 'undo', 'redo'].includes(action);
    },
    /** For tests and the screenshot tool. */
    state: () => ({ ...view, checked: [...checked], items: items.length, open: isOpen }),
    check(ids) { checked = new Set(ids); paintAll(); },
    setView(patch) { Object.assign(view, patch); saveView(); paint(); },
    settings,
    split,
  };
  ctx.devmgr = api;
  return api;
}

