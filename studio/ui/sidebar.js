// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The device and context lists: the list equivalent of everything on the map, so the 3D view is never the only
// way in (05-ux.md § Accessibility). Arrow keys move the selection; Enter flies the map to it.

import { contextRow, deviceRow, filterDevices, sortDevices } from '../lib/models.js';

export function mountSidebar(ctx) {
  const { h, clear, t } = ctx;
  const list = ctx.el('device-list');
  const ctxList = ctx.el('context-list');
  const filter = ctx.el('filter');
  const empty = ctx.el('device-empty');
  const ctxEmpty = ctx.el('context-empty');
  filter.placeholder = t('side.filter');
  filter.setAttribute('aria-label', t('side.filter'));

  let query = '';
  filter.addEventListener('input', () => { query = filter.value; render(); });
  filter.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { filter.value = ''; query = ''; render(); list.focus(); }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); list.focus(); move(1); }
  });

  function visibleDevices() {
    return filterDevices(sortDevices([...ctx.store.state.devices.values()]), query);
  }

  function render() {
    const s = ctx.store.state;
    const now = Date.now();
    const devices = visibleDevices();
    clear(list);
    for (const d of devices) {
      const row = deviceRow(d, s.latest.get(d.id), now, t);
      const selected = s.selection?.kind === 'device' && s.selection.id === d.id;
      list.appendChild(h('li', {
        class: ['row', `status-${row.status}`], role: 'option', id: `dev-${d.id}`, 'aria-selected': String(selected),
        dataset: { kind: 'device', id: d.id }, onclick: () => ctx.select({ kind: 'device', id: d.id }),
        ondblclick: () => ctx.fly(),
      },
      h('span', { class: 'shape', 'aria-hidden': 'true', text: row.shape }),
      h('span', { class: 'name', text: row.name }),
      h('span', { class: 'when', text: row.freshness }),
      h('span', { class: 'sub' }, h('span', { class: 'sr-only', text: row.statusWord + '. ' }), row.summary || row.statusWord)));
    }
    ctx.el('device-count').textContent = String(s.devices.size);
    empty.hidden = devices.length > 0;
    empty.textContent = s.devices.size ? t('side.no_match') : t('side.no_devices');
    if (selectedIn(list)) list.setAttribute('aria-activedescendant', selectedIn(list).id);
    else list.removeAttribute('aria-activedescendant');

    clear(ctxList);
    const contexts = [...s.contexts.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const c of contexts) {
      const row = contextRow(c, s.summaries.get(c.id), t);
      const triggered = [...s.rules.values()].some((r) => r.scope?.context_id === c.id && r.state === 'triggered');
      const selected = s.selection?.kind === 'context' && s.selection.id === c.id;
      ctxList.appendChild(h('li', {
        class: ['row', 'context', `tone-${row.tone}`, triggered && 'triggered'], role: 'option', id: `ctx-${c.id}`,
        'aria-selected': String(selected), dataset: { kind: 'context', id: c.id },
        onclick: () => ctx.select({ kind: 'context', id: c.id }), ondblclick: () => ctx.fly(),
      },
      h('span', { class: 'shape', 'aria-hidden': 'true', text: triggered ? '!' : row.shape }),
      h('span', { class: 'name', text: row.name }),
      h('span', { class: 'when', text: triggered ? t('context.triggered') : '' }),
      h('span', { class: 'sub', text: row.summary })));
    }
    ctx.el('context-count').textContent = String(s.contexts.size);
    ctxEmpty.hidden = contexts.length > 0;
    ctxEmpty.textContent = t('side.no_contexts');
  }

  function selectedIn(ul) {
    return ul.querySelector('[aria-selected="true"]');
  }

  /** Moves the selection through devices then contexts. */
  function move(delta) {
    const rows = [...list.children, ...ctxList.children];
    if (!rows.length) return;
    const cur = rows.findIndex((r) => r.getAttribute('aria-selected') === 'true');
    const next = rows[Math.max(0, Math.min(rows.length - 1, cur < 0 ? 0 : cur + delta))];
    ctx.select({ kind: next.dataset.kind, id: next.dataset.id });
    (next.dataset.kind === 'device' ? list : ctxList).focus();
    next.scrollIntoView({ block: 'nearest' });
  }

  for (const ul of [list, ctxList]) {
    ul.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); move(-1); }
      else if (ev.key === 'Enter') { ev.preventDefault(); ctx.fly(); }
    });
  }

  ctx.store.subscribe((changes) => {
    if (changes.some((c) => ['devices', 'telemetry', 'contexts', 'summaries', 'rules', 'selection'].includes(c))) render();
  });
  // Refresh the "4 s ago" column.
  setInterval(render, 5000)?.unref?.();
  render();
  return { render, move, focusFilter: () => { filter.focus(); filter.select(); } };
}
