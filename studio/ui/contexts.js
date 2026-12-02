// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Which devices are in which context, and the controls to change it.
//
// A device is in a context when it was added by hand (Context.members, `context.assign`) or, with auto_include, when
// its position lies inside the context's area. `context.show` resolves both (`via: assigned | inside`), so the
// studio reads it per context and keeps the answers in `state.members` (context id → [{device_id, via, status}]).
// Devices without a position can still be members: they are added by hand.
//
// The inspector shows a context's members (state, latest value, click to select, remove) with an "Add devices…"
// picker (search, several at once), and a device's contexts with "Add to a context…". The map highlights the
// members of the selected context (ui/app wiring); a device row can also be dragged onto a context row.

import { rerender } from '../lib/dom.js';
import { formatValue, statusOf, STATUS_SHAPES } from '../lib/models.js';
import { closeX, showDialog } from './common.js';

/** Members of a context from a `context.show` answer, or (before it arrives) from the assigned list alone. */
export function resolvedMembers(context, shown) {
  if (shown) return shown;
  return (context?.members || []).map((m) => ({ device_id: typeof m === 'string' ? m : m?.device_id, via: 'assigned', status: null })).filter((m) => m.device_id);
}

/** Devices a picker may offer for a context: not already members, filtered by a query on name, id and tags. */
export function pickable(devices, members, query = '') {
  const inside = new Set((members || []).map((m) => m.device_id));
  const q = String(query || '').trim().toLowerCase();
  return [...devices].filter((d) => !inside.has(d.id))
    .filter((d) => !q || [d.name, d.id, d.board, ...(d.tags || [])].some((x) => String(x || '').toLowerCase().includes(q)))
    .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
}

/** The contexts a device is in, from the members map: [{id, name, via}]. */
export function contextsOfDevice(deviceId, contexts, membersMap) {
  const out = [];
  for (const c of contexts) {
    const m = resolvedMembers(c, membersMap.get(c.id)).find((x) => x.device_id === deviceId);
    if (m) out.push({ id: c.id, name: c.name || c.id, via: m.via });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function mountMembership(ctx) {
  const { h, t } = ctx;
  const store = ctx.store;
  if (!store.state.members) store.state.members = new Map();

  async function load(id) {
    try {
      const r = await ctx.rpc.call('context.show', { context_id: id });
      if (r?.context?.id && r.context.id !== id) return; // an answer about another context is not used
      store.update(['members'], (s) => {
        s.members.set(id, r.devices || []);
        if (r.context) s.contexts.set(id, r.context);
      });
    } catch { /* the assigned list stands in until the next try */ }
  }
  function loadAll() {
    return Promise.all([...store.state.contexts.keys()].map(load));
  }

  const api = {
    load, loadAll,
    membersOf: (id) => resolvedMembers(store.state.contexts.get(id), store.state.members.get(id)),
    contextsOf: (deviceId) => contextsOfDevice(deviceId, [...store.state.contexts.values()], store.state.members),
    async assign(contextId, deviceIds) {
      const ids = [...new Set(deviceIds)].filter(Boolean);
      if (!ids.length) return false;
      const c = store.state.contexts.get(contextId);
      try {
        const r = await ctx.rpc.call('context.assign', { context_id: contextId, members: ids.map((device_id) => ({ device_id })) });
        if (r?.context) store.update(['contexts'], (s) => s.contexts.set(contextId, r.context));
        await load(contextId);
        ctx.refresh?.summary?.(contextId);
        const name = (id) => store.state.devices.get(id)?.name || id;
        ctx.toaster.toast({ title: ids.length === 1 ? t('members.added_one', name(ids[0]), c?.name || contextId) : t('members.added', ids.length, c?.name || contextId), ms: 3000 });
        return true;
      } catch (err) {
        ctx.toaster.error(err);
        return false;
      }
    },
    async unassign(contextId, deviceIds) {
      const c = store.state.contexts.get(contextId);
      try {
        const r = await ctx.rpc.call('context.unassign', { context_id: contextId, device_ids: deviceIds });
        if (r?.context) store.update(['contexts'], (s) => s.contexts.set(contextId, r.context));
        await load(contextId);
        ctx.refresh?.summary?.(contextId);
        const d = store.state.devices.get(deviceIds[0]);
        ctx.toaster.toast({ title: t('members.removed', d?.name || deviceIds[0], c?.name || contextId), ms: 3000 });
        return true;
      } catch (err) {
        ctx.toaster.error(err);
        return false;
      }
    },
    openPicker,
    openContextPicker,
    membersSection,
    deviceContextsSection,
  };

  // ---- the members of a context, for the inspector ----
  function membersSection(c) {
    const s = store.state;
    const members = api.membersOf(c.id);
    const rows = members.map((m) => {
      const d = s.devices.get(m.device_id);
      const latest = s.latest.get(m.device_id);
      const metric = (d?.metrics || []).find((x) => latest?.has(x.key));
      const value = metric ? `${metric.label || metric.key} ${formatValue(latest.get(metric.key).value, metric.unit)}` : '';
      const status = statusOf(d || { status: m.status });
      const name = d?.name || m.device_id;
      return h('li', { class: ['member', `status-${status}`], dataset: { key: `member:${m.device_id}` } },
        h('button', { type: 'button', class: 'member-main', dataset: { fk: `member:${c.id}:${m.device_id}` }, title: t('members.select', name),
          'aria-label': [name, t(`status.${status}`), value, t(`members.via.${m.via}`)].filter(Boolean).join(', '), onclick: () => ctx.select({ kind: 'device', id: m.device_id }) },
        h('span', { class: 'shape', 'aria-hidden': 'true', text: STATUS_SHAPES[status] }),
        h('span', { class: 'name', text: name }),
        h('span', { class: 'val', 'aria-hidden': 'true', text: value || t(`status.${status}`) }),
        h('span', { class: 'via', 'aria-hidden': 'true', text: t(`members.via_short.${m.via}`) })),
        m.via === 'assigned'
          ? h('button', { type: 'button', class: 'ghost icon member-remove', dataset: { fk: `member-remove:${c.id}:${m.device_id}` }, 'aria-label': t('members.remove', name, c.name || c.id), title: t('members.remove', name, c.name || c.id), text: '×',
            onclick: () => api.unassign(c.id, [m.device_id]) })
          : h('span', { class: 'member-inside', title: t('members.inside_hint'), 'aria-hidden': 'true' }));
    });
    return h('section', { class: 'insp-section members-section', dataset: { key: 'members' }, 'aria-labelledby': 'members-title' },
      h('div', { class: 'section-head' },
        h('h3', { class: 'section-title', id: 'members-title', text: t('members.title', members.length) }),
        h('button', { type: 'button', class: 'small', id: 'members-add', dataset: { fk: 'members-add' }, text: t('members.add'), onclick: () => openPicker(c.id) })),
      members.length
        ? h('ul', { class: 'member-list' }, rows)
        : h('p', { class: 'hint', text: t('members.empty') }),
      members.some((m) => m.via === 'inside') ? h('p', { class: 'hint', text: t('members.inside_note') }) : null);
  }

  // ---- the contexts of a device, for the inspector ----
  function deviceContextsSection(d) {
    const ins = api.contextsOf(d.id);
    const hasContexts = store.state.contexts.size > 0;
    return h('section', { class: 'insp-section', dataset: { key: 'contexts' }, 'aria-labelledby': 'dev-contexts-title' },
      h('div', { class: 'section-head' },
        h('h3', { class: 'section-title', id: 'dev-contexts-title', text: t('members.device_title') }),
        hasContexts ? h('button', { type: 'button', class: 'small', id: 'device-context-add', dataset: { fk: 'device-context-add' }, text: t('members.add_to'), onclick: () => openContextPicker(d.id) }) : null),
      ins.length
        ? h('ul', { class: 'chips' }, ins.map((c) => h('li', { class: 'chip ctx-chip', dataset: { key: `ctx:${c.id}` } },
          h('button', { type: 'button', class: 'link', dataset: { fk: `ctx-open:${c.id}` }, text: c.name, title: t(`members.via.${c.via}`), onclick: () => ctx.select({ kind: 'context', id: c.id }) }),
          c.via === 'assigned' ? h('button', { type: 'button', class: 'ghost icon', dataset: { fk: `ctx-remove:${c.id}` }, 'aria-label': t('members.remove', d.name || d.id, c.name), title: t('members.remove', d.name || d.id, c.name), text: '×', onclick: () => api.unassign(c.id, [d.id]) }) : null)))
        : h('p', { class: 'hint', text: hasContexts ? t('members.device_none') : t('members.device_no_contexts') }));
  }

  // ---- pickers (one dialog, made on first use) ----
  let dlg = null;
  function dialog() {
    if (dlg) return dlg;
    dlg = h('dialog', { id: 'dlg-pick', class: 'dialog picker', 'aria-labelledby': 'pick-title' });
    ctx.doc.body.appendChild(dlg);
    return dlg;
  }

  /**
   * A searchable checklist. `items` [{id, label, sub}], `submit(ids)` resolves to true when done. Enter in the search
   * box with exactly one match adds it; Space toggles the focused row.
   */
  function picker({ title, intro, items, submitLabel, emptyText, submit }) {
    const d = dialog();
    const chosen = new Set();
    const search = h('input', { type: 'search', id: 'pick-search', autocomplete: 'off', spellcheck: 'false', placeholder: t('members.search'), 'aria-label': t('members.search') });
    const listEl = h('ul', { class: 'pick-list', id: 'pick-list', role: 'group', 'aria-label': title });
    const count = h('span', { class: 'muted', id: 'pick-count', 'aria-live': 'polite' });
    const go = h('button', { type: 'button', class: 'primary', id: 'pick-submit', disabled: true, text: submitLabel(0) });
    const shown = () => {
      const q = String(search.value || '').trim().toLowerCase();
      return items.filter((x) => !q || `${x.label} ${x.sub || ''} ${x.id}`.toLowerCase().includes(q));
    };
    function paint() {
      const rows = shown();
      rerender(listEl, () => (rows.length ? rows.map((x) => h('li', { dataset: { key: `pick:${x.id}` } },
        h('label', { class: 'pick-row' },
          h('input', { type: 'checkbox', value: x.id, dataset: { fk: `pick:${x.id}`, live: '1' }, checked: chosen.has(x.id), onchange: (ev) => { if (ev.target.checked) chosen.add(x.id); else chosen.delete(x.id); paint(); } }),
          h('span', { class: 'shape', 'aria-hidden': 'true', text: x.shape || '' }),
          h('span', { class: 'name', text: x.label }),
          x.sub ? h('span', { class: 'sub', text: x.sub }) : null)))
        : [h('li', { class: 'hint', dataset: { key: 'none' }, text: items.length ? t('members.no_match') : emptyText })]));
      count.textContent = chosen.size ? t('members.chosen', chosen.size) : '';
      go.disabled = chosen.size === 0;
      go.textContent = submitLabel(chosen.size);
    }
    search.addEventListener('input', paint);
    search.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const rows = shown();
      if (rows.length === 1) { chosen.add(rows[0].id); paint(); }
      if (chosen.size) go.click();
    });
    go.addEventListener('click', async () => {
      if (!chosen.size) return;
      go.disabled = true;
      if (await submit([...chosen])) d.close();
      else go.disabled = false;
    });
    while (d.firstChild) d.removeChild(d.firstChild);
    d.appendChild(h('div', { class: 'dlg-body' },
      h('div', { class: 'dlg-head' }, h('h2', { id: 'pick-title', text: title }), closeX(ctx, d)),
      intro ? h('p', { class: 'muted', text: intro }) : null,
      search, listEl,
      h('div', { class: 'actions' }, count, h('span', { class: 'spacer' }),
        h('button', { type: 'button', text: t('common.cancel'), onclick: () => d.close() }), go)));
    paint();
    showDialog(ctx, d);
    search.focus();
    return d;
  }

  function openPicker(contextId) {
    const c = store.state.contexts.get(contextId);
    if (!c) return null;
    const items = pickable(store.state.devices.values(), api.membersOf(contextId)).map((d) => ({
      id: d.id, label: d.name || d.id, shape: STATUS_SHAPES[statusOf(d)],
      sub: [t(`status.${statusOf(d)}`), d.position ? '' : t('members.no_position')].filter(Boolean).join(' · '),
    }));
    return picker({
      title: t('members.pick_title', c.name || c.id), intro: t('members.pick_intro'), items,
      emptyText: store.state.devices.size ? t('members.all_in') : t('members.no_devices'),
      submitLabel: (n) => (n ? t('members.add_n', n) : t('members.add_none')),
      submit: (ids) => api.assign(contextId, ids),
    });
  }

  function openContextPicker(deviceId) {
    const d = store.state.devices.get(deviceId);
    if (!d) return null;
    const already = new Set(api.contextsOf(deviceId).map((x) => x.id));
    const items = [...store.state.contexts.values()].filter((c) => !already.has(c.id))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map((c) => ({ id: c.id, label: c.name || c.id, shape: '▣', sub: t('side.members', api.membersOf(c.id).length) }));
    return picker({
      title: t('members.pick_ctx_title', d.name || d.id), intro: '', items,
      emptyText: t('members.in_all'),
      submitLabel: (n) => (n ? t('members.add_to_n', n) : t('members.add_none')),
      submit: async (ids) => {
        let ok = true;
        for (const id of ids) ok = (await api.assign(id, [deviceId])) && ok;
        return ok;
      },
    });
  }

  // Keep the members current: on context changes, and when a device moves (inside/outside an area may change).
  let positions = '';
  let pending = null;
  const soon = () => { if (!pending) pending = setTimeout(() => { pending = null; loadAll(); }, 250); pending?.unref?.(); };
  store.subscribe((changes, s) => {
    if (changes.includes('contexts:loaded')) soon();
    if (changes.includes('devices')) {
      const sig = [...s.devices.values()].map((d) => `${d.id}:${d.position ? `${d.position.lat},${d.position.lon}` : '-'}`).join('|');
      if (sig !== positions) { const first = positions === ''; positions = sig; if (!first) soon(); }
    }
  });

  ctx.membership = api;
  return api;
}
