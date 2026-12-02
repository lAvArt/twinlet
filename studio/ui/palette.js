// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The command palette (Ctrl+K, or the search box in the top bar; docs/design/11-studio-ia.md § 3): one list for every
// action (ctx.actions) and every device and context. Type to narrow, ↑ ↓ to move, Enter to run, Esc or a click
// outside to close; the focus goes back where it was. It is the long tail's home, so the screen itself stays short.

import { statusOf, STATUS_SHAPES } from '../lib/models.js';
import { rerender } from '../lib/dom.js';
import { showDialog } from './common.js';
import { icon } from './icons.js';

/** Scores how well `q` fits `text`: 3 starts with it, 2 a word starts with it, 1 contains it, 0 not at all. */
export function matchScore(text, q) {
  const a = String(text || '').toLowerCase();
  const b = String(q || '').trim().toLowerCase();
  if (!b) return 1;
  if (a.startsWith(b)) return 3;
  if (a.split(/[\s·/()…-]+/).some((w) => w.startsWith(b))) return 2;
  if (a.includes(b)) return 1;
  // Every word of the query somewhere in the text ("new dev" finds "New simulated device").
  const words = b.split(/\s+/).filter(Boolean);
  return words.length > 1 && words.every((w) => a.includes(w)) ? 1 : 0;
}

/** The entries for a query: actions first, then devices and contexts, best matches first, at most `max`. */
export function paletteEntries(actions, devices, contexts, q, max = 40) {
  const scored = [];
  for (const a of actions) {
    const sc = Math.max(matchScore(a.label, q), matchScore(a.words || '', q) ? 1 : 0);
    if (sc) scored.push({ ...a, type: 'action', score: sc + 0.5 });
  }
  if (String(q || '').trim()) {
    for (const d of devices) {
      const sc = Math.max(matchScore(d.name || d.id, q), matchScore(d.id, q));
      if (sc) scored.push({ type: 'device', id: d.id, label: d.name || d.id, sub: d.id, shape: STATUS_SHAPES[statusOf(d)], score: sc });
    }
    for (const c of contexts) {
      const sc = Math.max(matchScore(c.name || c.id, q), matchScore(c.id, q));
      if (sc) scored.push({ type: 'context', id: c.id, label: c.name || c.id, sub: c.id, shape: '■', score: sc });
    }
  }
  const order = { action: 0, device: 1, context: 2 };
  return scored.sort((x, y) => (order[x.type] - order[y.type]) || (y.score - x.score)).slice(0, max);
}

export function mountPalette(ctx) {
  const { h, s, t } = ctx;
  const dlg = ctx.el('dlg-palette');
  let query = '';
  let index = 0;
  let entries = [];
  const input = h('input', { type: 'search', id: 'pal-input', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'pal-list', 'aria-autocomplete': 'list', autocomplete: 'off', spellcheck: 'false' });
  const listEl = h('ul', { class: 'pal-list', id: 'pal-list', role: 'listbox', 'aria-label': t('pal.title') });
  dlg.setAttribute('aria-label', t('pal.title'));
  dlg.append(h('div', { class: 'pal' },
    h('div', { class: 'pal-search' }, icon(s, 'search'), input, h('kbd', { text: 'Esc' })),
    listEl,
    h('div', { class: 'pal-foot', 'aria-hidden': 'true' }, h('span', { text: t('pal.keys_move') }), h('span', { text: t('pal.keys_run') }), h('span', { text: t('pal.keys_close') }))));

  function compute() {
    const st = ctx.store.state;
    entries = paletteEntries(ctx.actions.list(), [...st.devices.values()], [...st.contexts.values()], query);
    if (index >= entries.length) index = Math.max(0, entries.length - 1);
  }
  function paint() {
    compute();
    rerender(listEl, () => {
      if (!entries.length) return [h('li', { class: 'pal-empty', dataset: { key: 'none' }, text: t('pal.none', query) })];
      const out = [];
      let group = null;
      entries.forEach((e, i) => {
        // Without a query the actions show in their groups (registered in order); with one, best first under one heading.
        const g = e.type === 'action' ? (query.trim() ? 'actions' : e.group || 'actions') : e.type;
        if (g !== group) { group = g; out.push(h('li', { class: 'pal-group', role: 'presentation', dataset: { key: `g:${g}` }, text: t(`pal.group.${g}`) })); }
        out.push(h('li', { class: 'pal-item', role: 'option', id: `pal-opt-${i}`, 'aria-selected': String(i === index), dataset: { key: `${e.type}:${e.id}`, fk: `pal:${e.type}:${e.id}` },
          onpointermove: () => { if (index !== i) { index = i; paint(); } }, onclick: () => runAt(i) },
        e.type === 'action' ? icon(s, e.icon || 'play') : h('span', { class: 'shape mono', 'aria-hidden': 'true', text: e.shape }),
        h('span', { class: 'label', text: e.label }),
        e.sub ? h('span', { class: 'sub', text: e.sub }) : null,
        e.key ? h('kbd', { text: e.key }) : null));
      });
      return out;
    });
    input.setAttribute('aria-activedescendant', entries.length ? `pal-opt-${index}` : '');
    listEl.querySelector(`#pal-opt-${index}`)?.scrollIntoView?.({ block: 'nearest' });
  }
  function runAt(i) {
    const e = entries[i];
    if (!e) return;
    close();
    if (e.type === 'action') ctx.actions.run(e.id);
    else { ctx.select({ kind: e.type, id: e.id }); ctx.fly(); }
  }
  input.addEventListener('input', () => { query = input.value; index = 0; paint(); });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); index = (index + (ev.key === 'ArrowDown' ? 1 : -1) + entries.length) % Math.max(1, entries.length); paint(); }
    else if (ev.key === 'Home' && !input.value) { ev.preventDefault(); index = 0; paint(); }
    else if (ev.key === 'Enter') { ev.preventDefault(); runAt(index); }
  });

  function open(q = '') {
    query = q;
    input.value = q;
    index = 0;
    input.placeholder = t('pal.placeholder');
    input.setAttribute('aria-label', t('pal.title'));
    paint();
    showDialog(ctx, dlg);
    input.focus();
  }
  function close() { if (dlg.open) dlg.close(); }
  const api = { open, close, isOpen: () => !!dlg.open, entries: () => entries.map((e) => ({ type: e.type, id: e.id, label: e.label })) };
  ctx.palette = api;
  return api;
}
