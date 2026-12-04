// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The left rail (docs/design/11-studio-ia.md § 3): one list at a time, Devices | Contexts, with counts; a filter
// field (/), filter chips (All, Online, Alerts, Real, Simulated; lib/models.js chipMatches) and, for large workspaces,
// type chips; one "+" menu. Rows are one line and never unfold: status shape, name, one key value, age, an alert
// mark. Selecting a row selects it on the map and opens the inspector, where every detail and action lives. ↑ ↓ Home
// End move, Enter moves the focus into the inspector, double-click flies to it; ← → on the tabs switch lists.
// The list equivalent of everything on the map, so the 3D view is never the only way in (05-ux.md § Accessibility).
//
// Repaints patch the rows in place (lib/dom.js `rerender`): the scroll position and the focused row survive
// telemetry. A device row can be dragged onto the Contexts tab (it switches) and dropped on a context.
// Collapsed (`\`), the rail is a strip of icons with the counts. Tab, chip and collapse are remembered.

import { groupDevices, kindCounts, throttle } from '../lib/kinds.js';
import { rerender } from '../lib/dom.js';
import { deviceConnection } from '../lib/connection.js';
import { chipMatches, contextRow, contextState, deviceAttention, deviceRow, filterDevices, FILTER_CHIPS, sortDevices, valueSummary } from '../lib/models.js';
import { icon } from './icons.js';

const PREFS_KEY = 'twinlet.rail';
const GROUPS_KEY = 'twinlet.sidebar.groups';
// Longer device lists (over GROUP_MIN devices) are grouped by context, folded, with type chips above them.
const GROUP_MIN = 20;
const DRAG_TYPE = 'application/x-twinlet-device';

/** "2 s", "5 min", "3 h", "2 d": a row has no room for "ago". */
function shortAgo(ts, now, t) {
  if (!Number.isFinite(ts)) return '';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return t('time.short.s', s);
  const m = Math.round(s / 60);
  if (m < 60) return t('time.short.m', m);
  const h = Math.round(m / 60);
  return h < 48 ? t('time.short.h', h) : t('time.short.d', Math.round(h / 24));
}
const fkSel = (key) => `[data-fk="${String(key).replace(/["\\]/g, '\\$&')}"]`;

export function mountSidebar(ctx) {
  const { h, s, t } = ctx;
  const list = ctx.el('device-list');
  const ctxList = ctx.el('context-list');
  const filter = ctx.el('filter');
  const empty = ctx.el('device-empty');
  const ctxEmpty = ctx.el('context-empty');
  const chipsEl = ctx.el('rail-chips');
  const tabs = { devices: ctx.el('rail-tab-devices'), contexts: ctx.el('rail-tab-contexts') };
  const panels = { devices: ctx.el('rail-devices'), contexts: ctx.el('rail-contexts') };
  const iconsEl = ctx.doc.querySelector?.('.rail-icons') || null;
  const store = () => ctx.win?.localStorage;

  const prefs = { tab: 'devices', chip: 'all' };
  try {
    const p = JSON.parse(store()?.getItem(PREFS_KEY) || '{}') || {};
    if (p.tab === 'contexts') prefs.tab = 'contexts';
    if (FILTER_CHIPS.includes(p.chip)) prefs.chip = p.chip;
  } catch { /* defaults */ }
  const save = () => { try { store()?.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* private window */ } };

  let query = '';
  function placeholder() {
    const words = prefs.tab === 'devices' ? t('side.filter') : t('side.filter_contexts');
    filter.placeholder = words;
    filter.setAttribute('aria-label', words);
  }
  filter.addEventListener('input', () => { query = filter.value; render(); });
  filter.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && filter.value) { ev.stopPropagation(); filter.value = ''; query = ''; render(); }
    else if (ev.key === 'Escape') { filter.blur(); }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); }
    if (ev.key === 'Enter') { ev.preventDefault(); const r = rowItems()[0]; if (r) { ctx.select({ kind: r.dataset.kind, id: r.dataset.id }); focusSelected(); } }
  });

  // ---- tabs ----
  function setTab(tab) {
    if (tab !== 'devices' && tab !== 'contexts') return;
    prefs.tab = tab;
    save();
    render();
  }
  for (const [name, el] of Object.entries(tabs)) {
    if (!el) continue;
    el.addEventListener('click', () => setTab(name));
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
        ev.preventDefault();
        const next = name === 'devices' ? 'contexts' : 'devices';
        setTab(next);
        tabs[next]?.focus();
      }
    });
  }
  // Drag a device over the Contexts tab: it switches, so the device can be dropped on a context.
  tabs.contexts?.addEventListener('dragover', (ev) => {
    if (![...(ev.dataTransfer?.types || [])].includes(DRAG_TYPE)) return;
    ev.preventDefault();
    tabs.contexts.classList.add('drop');
    if (prefs.tab !== 'contexts') setTab('contexts');
  });
  tabs.contexts?.addEventListener('dragleave', () => tabs.contexts.classList.remove('drop'));
  tabs.contexts?.addEventListener('drop', () => tabs.contexts.classList.remove('drop'));

  // ---- groups for large workspaces (by context id; '' = in no context), remembered ----
  const openGroups = new Set();
  try { for (const id of JSON.parse(store()?.getItem(GROUPS_KEY) || '[]') || []) if (typeof id === 'string') openGroups.add(id); } catch { /* none */ }
  const closedGroups = new Set();
  let autoOpen = new Set();
  function toggleGroup(id) {
    const auto = autoOpen.has(id);
    if (openGroups.has(id) || (auto && !closedGroups.has(id))) { openGroups.delete(id); if (auto) closedGroups.add(id); } else { openGroups.add(id); closedGroups.delete(id); }
    try { store()?.setItem(GROUPS_KEY, JSON.stringify([...openGroups])); } catch { /* private window */ }
    render();
  }

  // Type chips (shared with the map legend through ctx.kindFilter, ui/kinds.js), only for large or mixed workspaces.
  const typeRow = h('div', { class: 'type-chips side-chips', role: 'group', 'aria-label': t('side.types'), hidden: true });
  chipsEl?.parentNode?.insertBefore?.(typeRow, chipsEl.nextSibling || null);

  function allDevices() { return [...ctx.store.state.devices.values()]; }
  function visibleDevices() {
    const shows = ctx.kindFilter?.shows || (() => true);
    const rules = [...ctx.store.state.rules.values()];
    return filterDevices(sortDevices(allDevices()), query).filter(shows).filter((d) => chipMatches(prefs.chip, d, rules));
  }
  function visibleContexts() {
    const q = query.trim().toLowerCase();
    return [...ctx.store.state.contexts.values()].filter((c) => !q || `${c.name || ''} ${c.id}`.toLowerCase().includes(q))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  function rowKeys(ev, kind, id) {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); move(ev.key === 'ArrowDown' ? 1 : -1); }
    else if (ev.key === 'Home' || ev.key === 'End') { ev.preventDefault(); move(ev.key === 'Home' ? -1e6 : 1e6); }
    else if (ev.key === 'Enter' || ev.key === 'ArrowRight') { ev.preventDefault(); ctx.select({ kind, id }); ctx.inspector?.focus?.(); }
  }

  function headButton(kind, id, isSel, label, children) {
    return h('button', {
      type: 'button', class: 'row-head', role: 'option', dataset: { fk: `${kind}:${id}:head` }, 'aria-selected': String(isSel), 'aria-label': label, tabindex: isSel ? '0' : '-1',
      onclick: () => ctx.select({ kind, id }),
      ondblclick: () => ctx.fly(),
      onkeydown: (ev) => rowKeys(ev, kind, id),
    }, children);
  }

  // Devices of the selected context are marked in the list too (the map highlights them).
  let highlightIds = null;

  function deviceLi(d, st, now, rules) {
    const row = deviceRow(d, st.latest.get(d.id), now, t);
    const attention = deviceAttention(d, rules);
    const selected = st.selection?.kind === 'device' && st.selection.id === d.id;
    const member = highlightIds?.has(d.id);
    const attnWords = attention.reasons.map((r) => t(`side.attn_short.${r}`)).join(', ');
    // One key value, the number and its unit only (the metric's name is in the row's label and the inspector), so it
    // still reads in a narrow rail.
    const first = valueSummary(d, st.latest.get(d.id), 1);
    // A real board shows its connection (plugged in, connecting, silent, unplugged…) with the same shape and word
    // as the top bar's chip; while it is online the row shows its value as usual.
    const conn = deviceConnection(st, d, now);
    const connWord = conn && conn.state !== 'online' ? t(`board.state.${conn.state}`) : '';
    let value = row.status === 'offline' || row.status === 'never_seen' ? row.statusWord : (first ? first.replace(/^\S+\s/, '') : row.statusWord);
    if (connWord) value = connWord;
    return h('li', {
      class: ['row', `status-${row.status}`, selected && 'selected', member && 'member', attention.flag && `attn-${attention.reasons[0]}`], id: `dev-${d.id}`,
      dataset: { kind: 'device', id: d.id, fk: `li:device:${d.id}` }, draggable: 'true',
      ondragstart: (ev) => { ev.dataTransfer?.setData(DRAG_TYPE, d.id); ev.dataTransfer?.setData('text/plain', d.name || d.id); if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'link'; },
    },
    headButton('device', d.id, selected, [row.name, connWord || row.statusWord, attnWords, row.summary, row.freshness].filter(Boolean).join(', '), [
      h('span', { class: ['shape', conn && 'conn', conn && `tone-${conn.tone}`, conn?.pulse && 'pulse'], 'aria-hidden': 'true', title: conn ? t(`board.state.${conn.state}`) : null, text: conn ? conn.glyph : row.shape }),
      h('span', { class: 'name', text: row.name }),
      h('span', { class: 'vals', 'aria-hidden': 'true', title: first || '', text: value }),
      h('span', { class: 'when', 'aria-hidden': 'true', text: row.status === 'never_seen' ? '' : shortAgo(d.last_seen, now, t) }),
      h('span', { class: 'mark', 'aria-hidden': 'true', title: attnWords, text: attention.reasons[0] === 'rule' ? '▲' : attention.reasons[0] === 'pending' ? '!' : '' }),
    ]));
  }

  function deviceItems(st, devices, rules, now) {
    const out = [];
    if (devices.length > GROUP_MIN && st.contexts.size > 0) {
      const triggered = new Set(rules.filter((r) => r.state === 'triggered' && r.scope?.context_id).map((r) => r.scope.context_id));
      const devAlert = new Set(rules.filter((r) => r.state === 'triggered' && r.scope?.device_id).map((r) => r.scope.device_id));
      const groups = groupDevices(devices, [...st.contexts.values()], devAlert);
      const selId = st.selection?.kind === 'device' ? st.selection.id : null;
      autoOpen = new Set(groups.filter((g) => triggered.has(g.id) || g.alerts || (selId && g.devices.some((d) => d.id === selId))).map((g) => g.id));
      for (const g of groups) {
        const alert = triggered.has(g.id) || g.alerts > 0;
        const open = query.trim() !== '' || openGroups.has(g.id) || (autoOpen.has(g.id) && !closedGroups.has(g.id));
        const name = g.id ? g.name : t('side.group_other');
        const words = [name, t('side.group_count', g.devices.length), alert ? t('context.triggered') : ''].filter(Boolean).join(', ');
        out.push(h('li', { class: ['group-head', alert && 'triggered', open && 'open'], dataset: { group: g.id, fk: `li:group:${g.id}` } },
          h('button', { type: 'button', class: 'group-toggle', 'aria-expanded': String(open), 'aria-label': words, title: t('side.group_toggle', name), dataset: { fk: `group:${g.id}` }, onclick: () => toggleGroup(g.id) },
            h('span', { class: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }),
            h('span', { class: 'name', text: name }),
            h('span', { class: 'count', 'aria-hidden': 'true', text: String(g.devices.length) }),
            alert ? h('span', { class: 'mark', 'aria-hidden': 'true', text: '▲' }) : null)));
        if (open) for (const d of g.devices) out.push(deviceLi(d, st, now, rules));
      }
    } else {
      for (const d of devices) out.push(deviceLi(d, st, now, rules));
    }
    return out;
  }

  function contextItems(st, contexts, rules) {
    return contexts.map((c) => {
      const row = contextRow(c, st.summaries.get(c.id), t);
      const cs = contextState(c, st.summaries.get(c.id), rules);
      const n = ctx.membership ? ctx.membership.membersOf(c.id).length : cs.members;
      const selected = st.selection?.kind === 'context' && st.selection.id === c.id;
      return h('li', {
        class: ['row', 'context', `tone-${row.tone}`, cs.triggered && 'triggered', selected && 'selected'], id: `ctx-${c.id}`,
        dataset: { kind: 'context', id: c.id, fk: `li:context:${c.id}` },
        ondragover: (ev) => { if ([...(ev.dataTransfer?.types || [])].includes(DRAG_TYPE)) { ev.preventDefault(); ev.currentTarget?.classList?.add('drop'); } },
        ondragleave: (ev) => ev.currentTarget?.classList?.remove('drop'),
        ondrop: (ev) => {
          ev.preventDefault();
          ev.currentTarget?.classList?.remove('drop');
          const id = ev.dataTransfer?.getData(DRAG_TYPE);
          if (id) ctx.membership?.assign(c.id, [id]);
        },
      },
      headButton('context', c.id, selected, [row.name, cs.triggered ? t('context.triggered') : '', t('side.members', n), row.summary].filter(Boolean).join(', '), [
        h('span', { class: 'shape', 'aria-hidden': 'true', text: cs.triggered ? '▲' : '■' }),
        h('span', { class: 'name', text: row.name }),
        h('span', { class: 'vals', 'aria-hidden': 'true', text: cs.triggered ? t('context.triggered') : cs.online !== null ? t('context.online', cs.online, cs.members) : t('side.members', n) }),
        h('span', { class: 'when', 'aria-hidden': 'true', text: '' }),
        h('span', { class: 'mark', 'aria-hidden': 'true', text: cs.triggered ? '▲' : '' }),
      ]));
    });
  }

  function chipButtons(st, rules) {
    if (prefs.tab !== 'devices' || st.devices.size === 0) return [];
    const all = allDevices();
    return FILTER_CHIPS.map((chip) => {
      const on = prefs.chip === chip;
      const n = chip === 'all' ? all.length : all.filter((d) => chipMatches(chip, d, rules)).length;
      return h('button', { type: 'button', role: 'radio', class: 'fchip', 'aria-checked': String(on), dataset: { fk: `fchip:${chip}`, chip }, tabindex: on ? '0' : '-1',
        onclick: () => { prefs.chip = on && chip !== 'all' ? 'all' : chip; save(); render(); },
        onkeydown: (ev) => {
          if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
          ev.preventDefault();
          const i = FILTER_CHIPS.indexOf(prefs.chip) + (ev.key === 'ArrowRight' ? 1 : -1);
          prefs.chip = FILTER_CHIPS[(i + FILTER_CHIPS.length) % FILTER_CHIPS.length];
          save(); render();
          chipsEl.querySelector(fkSel(`fchip:${prefs.chip}`))?.focus();
        } },
      h('span', { text: t(`side.chip.${chip}`) }), chip !== 'all' && n ? h('span', { class: 'n', text: String(n) }) : null);
    });
  }

  function typeButtons(st) {
    const all = allDevices();
    const counts = kindCounts(all);
    const hidden = ctx.kindFilter?.hidden || new Set();
    typeRow.hidden = prefs.tab !== 'devices' || !ctx.kindFilter || (all.length <= GROUP_MIN && hidden.size === 0) || counts.length < 2;
    if (typeRow.hidden) return [];
    return counts.map(({ kind, count }) => {
      const on = !hidden.has(kind);
      return h('button', {
        type: 'button', class: ['type-chip', `kind-${kind}`, on && 'on'], 'aria-pressed': String(on), dataset: { kind, fk: `chip:${kind}` },
        title: t(on ? 'kind.hide' : 'kind.show', t(`kind.${kind}`)), onclick: () => ctx.kindFilter.toggle(kind),
      }, h('span', { class: 'kind-dot', 'aria-hidden': 'true' }), h('span', { text: t(`kind.${kind}`) }), h('span', { class: 'count', text: String(count) }));
    });
  }

  function emptyState(kind, st) {
    if (kind === 'devices') {
      if (st.devices.size) return [h('p', { text: t('side.no_match') }), h('button', { type: 'button', class: 'small', text: t('side.show_all'), onclick: () => { prefs.chip = 'all'; filter.value = ''; query = ''; save(); render(); } })];
      return [h('p', { text: t('side.no_devices') }), h('p', { class: 'hint', text: t('side.no_devices_hint') }),
        h('button', { type: 'button', class: 'primary', dataset: { fk: 'empty-new-sim' }, text: t('act.new_sim'), onclick: () => ctx.actions?.run('sim.new') }),
        h('button', { type: 'button', dataset: { fk: 'empty-add-device' }, text: t('act.add_device'), onclick: () => ctx.actions?.run('device.add') })];
    }
    if (st.contexts.size) return [h('p', { text: t('side.no_match') })];
    return [h('p', { text: t('side.no_contexts') }), h('p', { class: 'hint', text: t('side.no_contexts_hint') }),
      h('button', { type: 'button', class: 'primary', text: t('act.draw_context'), onclick: () => ctx.actions?.run('context.draw') })];
  }

  // The collapsed rail (48 px): one 40 px button per list, its count as a small superscript, the current list marked
  // with the accent edge, and a tooltip with the name, the count and what needs a look.
  function iconStrip(st, rules) {
    const alerts = allDevices().filter((d) => chipMatches('alerts', d, rules)).length;
    const short = (n) => (n > 99 ? '99+' : String(n));
    const btn = (tab, ic, n, label, alert) => h('button', {
      type: 'button', class: ['rail-icon', alert && 'alert'], 'aria-label': label, 'aria-current': prefs.tab === tab ? 'true' : 'false',
      'data-tip': label, dataset: { fk: `rail-icon:${tab}` },
      onclick: () => { setTab(tab); ctx.layout?.setRail(true); },
    }, icon(s, ic), n > 0 ? h('span', { class: 'n', 'aria-hidden': 'true', text: short(n) }) : null);
    const devWords = alerts > 0 ? `${t('side.devices_n', st.devices.size)} · ${t('side.alerts_n', alerts)}` : t('side.devices_n', st.devices.size);
    return [
      btn('devices', 'device', st.devices.size, devWords, alerts > 0),
      btn('contexts', 'context', st.contexts.size, t('side.contexts_n', st.contexts.size), false),
    ];
  }

  function render() {
    const st = ctx.store.state;
    const now = Date.now();
    const rules = [...st.rules.values()];
    const onDevices = prefs.tab === 'devices';
    highlightIds = st.selection?.kind === 'context' && ctx.membership ? new Set(ctx.membership.membersOf(st.selection.id).map((m) => m.device_id)) : null;
    for (const [name, el] of Object.entries(tabs)) {
      if (!el) continue;
      el.setAttribute('aria-selected', String(prefs.tab === name));
      el.tabIndex = prefs.tab === name ? 0 : -1;
      if (panels[name]) panels[name].hidden = prefs.tab !== name;
    }
    placeholder();
    if (chipsEl) {
      chipsEl.setAttribute('aria-label', t('side.chips'));
      rerender(chipsEl, () => chipButtons(st, rules));
    }
    rerender(typeRow, () => typeButtons(st));
    if (onDevices) {
      const devices = visibleDevices();
      rerender(list, () => deviceItems(st, devices, rules, now), panels.devices);
      empty.hidden = devices.length > 0;
      if (!empty.hidden) rerender(empty, () => emptyState('devices', st));
    } else {
      const contexts = visibleContexts();
      rerender(ctxList, () => contextItems(st, contexts, rules), panels.contexts);
      ctxEmpty.hidden = contexts.length > 0;
      if (!ctxEmpty.hidden) rerender(ctxEmpty, () => emptyState('contexts', st));
    }
    ctx.el('device-count').textContent = String(st.devices.size);
    ctx.el('context-count').textContent = String(st.contexts.size);
    if (iconsEl) rerender(iconsEl, () => iconStrip(st, rules));
  }

  const rowItems = () => [...(prefs.tab === 'devices' ? list : ctxList).children].filter((r) => r.dataset.kind);
  function focusSelected() {
    const sel = ctx.store.state.selection;
    if (!sel) return;
    const lst = sel.kind === 'device' ? list : ctxList;
    const head = lst.querySelector(fkSel(`${sel.kind}:${sel.id}:head`));
    head?.focus?.();
    head?.scrollIntoView?.({ block: 'nearest' });
  }

  /** Moves the selection through the shown list, and the focus with it. */
  function move(delta) {
    const rows = rowItems();
    if (!rows.length) return;
    const sel = ctx.store.state.selection;
    const cur = rows.findIndex((r) => sel && r.dataset.kind === sel.kind && r.dataset.id === sel.id);
    const next = rows[Math.max(0, Math.min(rows.length - 1, cur < 0 ? 0 : cur + delta))];
    ctx.select({ kind: next.dataset.kind, id: next.dataset.id });
    focusSelected();
  }

  // Selecting something on the map shows its list.
  ctx.store.subscribe((changes, st) => {
    if (changes.includes('selection') && st.selection) {
      const want = st.selection.kind === 'context' ? 'contexts' : 'devices';
      if (want !== prefs.tab) { prefs.tab = want; save(); }
    }
  });
  // Values alone repaint the list at most once a second; anything a person did, or a change of devices, contexts or
  // rules, repaints at once.
  const renderSoon = throttle(render, 1000, ctx.win || globalThis);
  ctx.store.subscribe((changes) => {
    if (changes.some((c) => ['devices', 'contexts', 'rules', 'selection', 'lang', 'filter', 'members', 'ports'].includes(c))) render();
    else if (changes.some((c) => ['telemetry', 'summaries'].includes(c))) renderSoon();
  });
  // Refresh the "4 s" column.
  setInterval(render, 5000)?.unref?.();
  render();
  const api = {
    render, move, setTab, focusSelected,
    tab: () => prefs.tab,
    chip: () => prefs.chip,
    setChip: (c) => { if (FILTER_CHIPS.includes(c)) { prefs.chip = c; save(); render(); } },
    focusFilter: () => { filter.focus(); filter.select(); },
  };
  ctx.sidebar = api;
  return api;
}
