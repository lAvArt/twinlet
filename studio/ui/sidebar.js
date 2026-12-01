// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The device and context lists: the list equivalent of everything on the map, so the 3D view is never the only
// way in (05-ux.md § Accessibility). Every row is one dense line until it is unfolded (click, Enter or →; fold with
// ← or Esc): a device shows its state, name, connection, one or two live values and age; unfolded, all its values,
// board, connection, firmware, commands, rules, recent log lines and the map actions. A device that needs a look
// (a triggered rule, waiting for approval, offline) stays marked while folded. Which rows are unfolded is
// remembered per device and context in this browser. ↑ ↓ move the selection; F flies the map to it.

import { ago, contextRow, contextState, deviceAttention, deviceRow, filterDevices, formatValue, sortDevices, statusOf, STATUS_SHAPES, transportBadge, valueSummary } from '../lib/models.js';

const EXPANDED_KEY = 'twinlet.sidebar.expanded';

/** "2 s", "5 min", "3 h", "2 d": the folded row has no room for "ago". */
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
  const { h, clear, t } = ctx;
  const list = ctx.el('device-list');
  const ctxList = ctx.el('context-list');
  const filter = ctx.el('filter');
  const empty = ctx.el('device-empty');
  const ctxEmpty = ctx.el('context-empty');
  filter.placeholder = t('side.filter');
  filter.setAttribute('aria-label', t('side.filter'));

  const expanded = { device: new Set(), context: new Set() };
  try {
    const saved = JSON.parse(ctx.win?.localStorage?.getItem(EXPANDED_KEY) || '{}') || {};
    for (const k of ['device', 'context']) for (const id of Array.isArray(saved[k]) ? saved[k] : []) if (typeof id === 'string') expanded[k].add(id);
  } catch { /* nothing remembered */ }
  function remember() {
    try { ctx.win?.localStorage?.setItem(EXPANDED_KEY, JSON.stringify({ device: [...expanded.device], context: [...expanded.context] })); } catch { /* private window */ }
  }

  // "Expand all / Collapse all" for each list, next to its heading.
  const toggles = {};
  for (const kind of ['device', 'context']) {
    const head = (kind === 'device' ? list : ctxList).parentNode?.querySelector?.('.list-head');
    const btn = h('button', { type: 'button', class: 'ghost small all-toggle', onclick: () => { allToggle(kind); } });
    toggles[kind] = btn;
    head?.appendChild(btn);
  }

  let query = '';
  filter.addEventListener('input', () => { query = filter.value; render(); });
  filter.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { filter.value = ''; query = ''; render(); focusRow(0); }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); }
  });

  function visibleDevices() {
    return filterDevices(sortDevices([...ctx.store.state.devices.values()]), query);
  }
  function visibleContexts() {
    return [...ctx.store.state.contexts.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  function keepFocus(fn) {
    const active = ctx.doc.activeElement;
    const key = (list.contains(active) || ctxList.contains(active)) ? active?.dataset?.fk : null;
    fn();
    if (key) (list.querySelector(fkSel(key)) || ctxList.querySelector(fkSel(key)))?.focus();
  }

  function setExpanded(kind, id, on) {
    if (on) expanded[kind].add(id); else expanded[kind].delete(id);
    remember();
    render();
  }

  function allToggle(kind) {
    const ids = (kind === 'device' ? visibleDevices() : visibleContexts()).map((x) => x.id);
    const allOpen = ids.length > 0 && ids.every((id) => expanded[kind].has(id));
    for (const id of ids) if (allOpen) expanded[kind].delete(id); else expanded[kind].add(id);
    remember();
    render();
  }

  function rowKeys(ev, kind, id) {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); move(ev.key === 'ArrowDown' ? 1 : -1); }
    else if (ev.key === 'ArrowRight' && !expanded[kind].has(id)) { ev.preventDefault(); setExpanded(kind, id, true); }
    else if ((ev.key === 'ArrowLeft' || ev.key === 'Escape') && expanded[kind].has(id)) { ev.preventDefault(); ev.stopPropagation(); setExpanded(kind, id, false); }
  }

  function headButton(kind, id, isSel, isOpen, label, children) {
    return h('button', {
      type: 'button', class: 'row-head', dataset: { fk: `${kind}:${id}:head` }, 'aria-expanded': String(isOpen), 'aria-controls': `${kind}-detail-${id}`,
      'aria-current': isSel ? 'true' : null, 'aria-label': label,
      // A click selects the row and unfolds it; a second click on the selected row folds it again.
      onclick: () => { const wasSel = isSel; ctx.select({ kind, id }); setExpanded(kind, id, wasSel ? !isOpen : true); },
      ondblclick: () => ctx.fly(),
      onkeydown: (ev) => rowKeys(ev, kind, id),
    }, children);
  }

  function deviceDetail(d, row, attention) {
    const s = ctx.store.state;
    const latest = s.latest.get(d.id) || new Map();
    const tr = d.transport || {};
    const fk = (x) => ({ fk: `device:${d.id}:${x}` });
    const facts = [
      [t('insp.board'), d.board || t('insp.board_unknown')],
      [t('insp.transport'), tr.type === 'serial' ? `${t('transport.serial')} · ${tr.port}` : tr.type === 'tcp' ? `${t('transport.tcp')}${tr.peer ? ' · ' + tr.peer : ''}` : tr.type === 'ssh' ? `${t('transport.ssh')} · ${tr.target}` : d.simulated ? t('status.simulated') : (tr.type || '—')],
      [t('insp.firmware'), d.firmware ? `${d.firmware.name} ${d.firmware.ver}${d.firmware.build ? ' · ' + d.firmware.build : ''}` : '—'],
    ];
    const rules = [...s.rules.values()].filter((r) => r.scope?.device_id === d.id);
    const logs = (s.logs || []).filter((l) => l.device_id === d.id).slice(0, 3);
    const commands = d.commands || [];
    return h('div', { class: 'row-detail', id: `device-detail-${d.id}`, role: 'region', 'aria-label': t('side.details_for', row.name) },
      attention.flag ? h('p', { class: ['attn', `attn-${attention.reasons[0]}`] }, attention.reasons.map((r) => t(`side.attn.${r}`, ago(d.last_seen, Date.now(), t))).join(' · ')) : null,
      (d.metrics || []).length
        ? h('dl', { class: 'metrics compact' }, (d.metrics || []).flatMap((m) => {
          const sample = latest.get(m.key);
          return [h('dt', { text: m.label || m.key }), h('dd', { text: sample ? formatValue(sample.value, m.unit) : '—' })];
        }))
        : h('p', { class: 'hint', text: t('insp.no_metrics') }),
      h('dl', { class: 'kv compact' }, facts.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: String(v) })])),
      commands.length ? h('div', { class: 'mini-title', text: t('insp.commands') }) : null,
      commands.length ? h('div', { class: 'cmds' }, commands.map((c) => h('button', {
        type: 'button', class: 'small', dataset: fk(`cmd:${c.name}`), text: c.label || c.name,
        title: Object.keys(c.args || {}).length ? t('side.cmd_args') : '',
        onclick: () => (Object.keys(c.args || {}).length ? ctx.select({ kind: 'device', id: d.id }) : sendCommand(d, c)),
      }))) : null,
      h('div', { class: 'mini-title', text: t('insp.rules') }),
      rules.length
        ? h('ul', { class: 'mini-list' }, rules.map((r) => h('li', { class: r.state === 'triggered' ? 'bad' : '' },
          h('span', { class: 'shape', 'aria-hidden': 'true', text: r.state === 'triggered' ? '▲' : r.state === 'ok' ? '✓' : '?' }),
          h('span', { text: `${r.name || r.id} · ${t(`rule.state.${r.state || 'unknown'}`)}` }))))
        : h('p', { class: 'hint', text: t('rule.none') }),
      logs.length ? h('div', { class: 'mini-title', text: t('side.logs') }) : null,
      logs.length ? h('ul', { class: 'mini-list mono' }, logs.map((l) => h('li', { text: `${l.level} · ${l.msg}` }))) : null,
      h('div', { class: 'cmds' },
        h('button', { type: 'button', class: 'small', dataset: fk('place'), 'aria-keyshortcuts': 'P', text: d.position ? t('insp.move') : t('insp.place'), onclick: () => { ctx.select({ kind: 'device', id: d.id }); ctx.mapActions?.place(); } }),
        d.position ? h('button', { type: 'button', class: 'small', dataset: fk('fly'), 'aria-keyshortcuts': 'F', text: t('insp.fly'), onclick: () => { ctx.select({ kind: 'device', id: d.id }); ctx.fly(); } }) : null,
        tr.type === 'serial' ? h('button', { type: 'button', class: 'small', dataset: fk('serial'), text: t('insp.open_serial'), onclick: () => ctx.drawer?.open('serial', { port: tr.port }) }) : null,
        !d.simulated ? h('button', { type: 'button', class: 'small', dataset: fk('flash'), text: t('insp.flash'), onclick: () => ctx.drawer?.open('sketch', { deviceId: d.id }) }) : null));
  }

  async function sendCommand(d, c) {
    if (!ctx.approvals) return;
    try {
      const r = await ctx.approvals.act('command.send', { device_id: d.id, name: c.name, args: {} });
      ctx.toaster.toast({ title: r.ok ? t('insp.cmd_ok', c.label || c.name, d.name) : t('insp.cmd_failed', c.label || c.name) });
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  function contextDetail(c, row, st) {
    const s = ctx.store.state;
    const sm = s.summaries.get(c.id);
    const memberIds = [...new Set([...(c.members || []), ...((s.contextMembers?.get?.(c.id)) || [])])];
    const rules = [...s.rules.values()].filter((r) => r.scope?.context_id === c.id);
    return h('div', { class: 'row-detail', id: `context-detail-${c.id}`, role: 'region', 'aria-label': t('side.details_for', row.name) },
      st.triggered ? h('p', { class: 'attn attn-rule', text: t('side.attn.rule') }) : null,
      sm ? h('p', { class: 'muted', text: t('context.online', sm.devices?.online ?? 0, sm.devices?.total ?? 0) }) : null,
      sm?.metrics?.length ? h('dl', { class: 'metrics compact' }, sm.metrics.flatMap((m) => {
        const parts = [];
        if (m.avg !== null && m.avg !== undefined) parts.push(t('context.avg_short', formatValue(m.avg, m.unit)));
        if (m.min !== null && m.min !== undefined) parts.push(t('context.min_short', formatValue(m.min, m.unit)));
        if (m.max !== null && m.max !== undefined) parts.push(t('context.max_short', formatValue(m.max, m.unit)));
        if (!parts.length && m.last !== null && m.last !== undefined) parts.push(formatValue(typeof m.last === 'object' ? m.last.value : m.last, m.unit));
        return [h('dt', { text: m.metric }), h('dd', { text: parts.join(' · ') || '—' })];
      })) : null,
      h('div', { class: 'mini-title', text: t('context.members') }),
      memberIds.length
        ? h('ul', { class: 'mini-list' }, memberIds.map((id) => {
          const d = s.devices.get(id);
          return h('li', {}, h('button', { type: 'button', class: 'link', dataset: { fk: `context:${c.id}:m:${id}` }, onclick: () => ctx.select({ kind: 'device', id }) },
            h('span', { class: 'shape', 'aria-hidden': 'true', text: STATUS_SHAPES[statusOf(d)] }), ` ${d?.name || id}`));
        }))
        : h('p', { class: 'hint', text: t('context.no_members') }),
      rules.length ? h('div', { class: 'mini-title', text: t('insp.rules') }) : null,
      rules.length ? h('ul', { class: 'mini-list' }, rules.map((r) => h('li', { class: r.state === 'triggered' ? 'bad' : '' },
        h('span', { class: 'shape', 'aria-hidden': 'true', text: r.state === 'triggered' ? '▲' : r.state === 'ok' ? '✓' : '?' }),
        h('span', { text: `${r.name || r.id} · ${t(`rule.state.${r.state || 'unknown'}`)}` })))) : null,
      h('div', { class: 'cmds' }, h('button', { type: 'button', class: 'small', dataset: { fk: `context:${c.id}:fly` }, 'aria-keyshortcuts': 'F', text: t('insp.fly'), onclick: () => { ctx.select({ kind: 'context', id: c.id }); ctx.fly(); } })));
  }

  function render() {
    keepFocus(renderLists);
  }

  function renderLists() {
    const s = ctx.store.state;
    const now = Date.now();
    const devices = visibleDevices();
    const rules = [...s.rules.values()];
    clear(list);
    for (const d of devices) {
      const row = deviceRow(d, s.latest.get(d.id), now, t);
      const attention = deviceAttention(d, rules);
      const badge = transportBadge(d);
      const selected = s.selection?.kind === 'device' && s.selection.id === d.id;
      const open = expanded.device.has(d.id);
      const attnWords = attention.reasons.map((r) => t(`side.attn_short.${r}`)).join(', ');
      list.appendChild(h('li', {
        class: ['row', `status-${row.status}`, selected && 'selected', open && 'expanded', attention.flag && `attn-${attention.reasons[0]}`], id: `dev-${d.id}`,
        dataset: { kind: 'device', id: d.id },
      },
      headButton('device', d.id, selected, open, [row.name, row.statusWord, attnWords, row.summary, row.freshness].filter(Boolean).join(', '), [
        h('span', { class: 'shape', 'aria-hidden': 'true', text: row.shape }),
        h('span', { class: 'name', text: row.name }),
        badge ? h('span', { class: 'badge', 'aria-hidden': 'true', text: t(`side.badge.${badge}`) }) : null,
        // Folded, the row has room for the first value; all of them are one click away.
        h('span', { class: 'vals', 'aria-hidden': 'true', text: row.status === 'offline' || row.status === 'never_seen' ? row.statusWord : (valueSummary(d, s.latest.get(d.id), 1) || row.statusWord) }),
        h('span', { class: 'when', 'aria-hidden': 'true', text: row.status === 'never_seen' ? '' : shortAgo(d.last_seen, now, t) }),
        h('span', { class: 'mark', 'aria-hidden': 'true', title: attnWords, text: attention.reasons[0] === 'rule' ? attention.mark : '' }),
        h('span', { class: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }),
      ]),
      open ? deviceDetail(d, row, attention) : null));
    }
    ctx.el('device-count').textContent = String(s.devices.size);
    empty.hidden = devices.length > 0;
    empty.textContent = s.devices.size ? t('side.no_match') : t('side.no_devices');

    clear(ctxList);
    const contexts = visibleContexts();
    for (const c of contexts) {
      const row = contextRow(c, s.summaries.get(c.id), t);
      const st = contextState(c, s.summaries.get(c.id), rules);
      const selected = s.selection?.kind === 'context' && s.selection.id === c.id;
      const open = expanded.context.has(c.id);
      ctxList.appendChild(h('li', {
        class: ['row', 'context', `tone-${row.tone}`, st.triggered && 'triggered', selected && 'selected', open && 'expanded'], id: `ctx-${c.id}`,
        dataset: { kind: 'context', id: c.id },
      },
      headButton('context', c.id, selected, open, [row.name, st.triggered ? t('context.triggered') : '', t('side.members', st.members), row.summary].filter(Boolean).join(', '), [
        h('span', { class: 'shape', 'aria-hidden': 'true', text: st.mark }),
        h('span', { class: 'name', text: row.name }),
        h('span', { class: 'vals', 'aria-hidden': 'true', text: st.online !== null ? t('context.online', st.online, st.members) : t('side.members', st.members) }),
        h('span', { class: 'when', 'aria-hidden': 'true', text: st.triggered ? t('context.triggered') : '' }),
        h('span', { class: 'mark', 'aria-hidden': 'true', text: st.triggered ? '▲' : '' }),
        h('span', { class: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }),
      ]),
      open ? contextDetail(c, row, st) : null));
    }
    ctx.el('context-count').textContent = String(s.contexts.size);
    ctxEmpty.hidden = contexts.length > 0;
    ctxEmpty.textContent = t('side.no_contexts');

    for (const [kind, items] of [['device', devices], ['context', contexts]]) {
      const btn = toggles[kind];
      const allOpen = items.length > 0 && items.every((x) => expanded[kind].has(x.id));
      btn.textContent = allOpen ? t('side.collapse_all') : t('side.expand_all');
      btn.hidden = items.length === 0;
      btn.setAttribute('aria-label', `${allOpen ? t('side.collapse_all') : t('side.expand_all')}: ${kind === 'device' ? t('side.devices') : t('side.contexts')}`);
    }
  }

  function heads() {
    return [...list.children, ...ctxList.children].map((li) => li.querySelector?.('.row-head') || null).filter(Boolean);
  }

  function focusRow(i) {
    const all = heads();
    all[Math.max(0, Math.min(all.length - 1, i))]?.focus();
  }

  /** Moves the selection through devices then contexts, and the focus with it. */
  function move(delta) {
    const rows = [...list.children, ...ctxList.children];
    if (!rows.length) return;
    const sel = ctx.store.state.selection;
    const cur = rows.findIndex((r) => sel && r.dataset.kind === sel.kind && r.dataset.id === sel.id);
    const next = rows[Math.max(0, Math.min(rows.length - 1, cur < 0 ? 0 : cur + delta))];
    ctx.select({ kind: next.dataset.kind, id: next.dataset.id });
    const head = (next.dataset.kind === 'device' ? list : ctxList).querySelector(fkSel(`${next.dataset.kind}:${next.dataset.id}:head`));
    head?.focus();
    head?.scrollIntoView?.({ block: 'nearest' });
  }

  ctx.store.subscribe((changes) => {
    if (changes.some((c) => ['devices', 'telemetry', 'contexts', 'summaries', 'rules', 'selection', 'logs', 'lang'].includes(c))) render();
  });
  // Refresh the "4 s ago" column.
  setInterval(render, 5000)?.unref?.();
  render();
  const api = {
    render, move,
    focusFilter: () => { filter.focus(); filter.select(); },
    setExpanded: (kind, id, on) => setExpanded(kind, id, on),
    isExpanded: (kind, id) => expanded[kind]?.has(id) || false,
    expandAll: () => { for (const k of ['device', 'context']) for (const x of k === 'device' ? visibleDevices() : visibleContexts()) expanded[k].add(x.id); remember(); render(); },
    collapseAll: () => { expanded.device.clear(); expanded.context.clear(); remember(); render(); },
  };
  ctx.sidebar = api;
  return api;
}
