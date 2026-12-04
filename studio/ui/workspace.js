// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The Workspace menu in the top bar (docs/design/11-studio-ia.md § 4): open a workspace folder, export one, the last
// five, the bundled demo, start empty. What the owner calls a project is a workspace; the studio says "workspace" only.
// Paths are typed or pasted (a browser cannot give the daemon a real path), checked first (lib/workspace.js), and
// the daemon's answer is turned into words: what failed and what to try. A studio click is the person's own consent,
// so the daemon runs `workspace.import {mode: replace}` without the approval sheet; the dialog says what it deletes.
// The name and the recent list are remembered in this browser.

import { addRecent, checkPath, DEFAULT_NAME, DEMO_NAME, importProblem, nameFromPath, pathTail, readPrefs } from '../lib/workspace.js';
import { rerender } from '../lib/dom.js';
import { closeX, copyText, showDialog } from './common.js';
import { icon } from './icons.js';

const KEY = 'twinlet.workspace';

export function mountWorkspace(ctx) {
  const { h, s, t, clear } = ctx;
  const menu = ctx.el('ws-menu');
  const items = ctx.el('ws-items');
  const nameEl = ctx.el('ws-name');
  let prefs = readPrefs(null);
  try { prefs = readPrefs(ctx.win?.localStorage?.getItem(KEY)); } catch { /* defaults */ }
  const save = () => { try { ctx.win?.localStorage?.setItem(KEY, JSON.stringify(prefs)); } catch { /* private window */ } };

  function paintMenu() {
    nameEl.textContent = prefs.name;
    menu.querySelector('summary')?.setAttribute('aria-label', t('ws.menu_label', prefs.name));
    menu.querySelector('summary')?.setAttribute('title', prefs.path ? `${prefs.name} · ${prefs.path}` : prefs.name);
    const item = (id, ic, label, onclick, extra = null) => h('button', { type: 'button', role: 'menuitem', dataset: { fk: `ws:${id}` }, onclick: (ev) => { menu.removeAttribute('open'); onclick(ev); } },
      icon(s, ic), h('span', { text: label }), extra);
    rerender(items, () => [
      h('div', { class: 'menu-title', dataset: { key: 'cur' }, text: prefs.path ? t('ws.current_at', pathTail(prefs.path)) : t('ws.current_here') }),
      item('open', 'folderOpen', t('ws.open'), () => openFolder()),
      item('export', 'download', t('ws.export'), () => exportTo()),
      item('devices', 'table', t('ws.manage_devices'), () => ctx.devmgr?.show(), h('kbd', { text: 'D' })),
      prefs.recent.length ? h('hr', { class: 'menu-sep', dataset: { key: 'sep1' } }) : null,
      prefs.recent.length ? h('div', { class: 'menu-title', dataset: { key: 'recent' }, text: t('ws.recent') }) : null,
      ...prefs.recent.map((r) => h('button', { type: 'button', role: 'menuitem', dataset: { fk: `ws-recent:${r.path}` }, title: r.path,
        onclick: () => { menu.removeAttribute('open'); openFolder(r.path); } }, icon(s, 'folder'), h('span', { text: r.name }), h('span', { class: 'recent-path', text: pathTail(r.path) }))),
      h('hr', { class: 'menu-sep', dataset: { key: 'sep2' } }),
      item('demo', 'demo', t('ws.demo'), () => loadDemo()),
      item('new', 'fileNew', t('ws.new'), () => newEmpty()),
    ]);
  }

  // ---------- one dialog for the three tasks ----------
  const dlg = ctx.el('dlg-task');
  function openTask(title, body) {
    clear(dlg);
    dlg.append(h('div', { class: 'dlg-head task-head' }, h('h2', { id: 'task-title', text: title }), closeX(ctx, dlg)), body);
    // A stray click outside must not throw away a typed path: × and Esc close it.
    showDialog(ctx, dlg, { backdrop: false });
    return dlg;
  }
  const errorLines = (el, title, next, code) => {
    clear(el);
    el.append(h('strong', { text: title }), next ? h('span', { text: next }) : null, code ? h('span', { class: 'details mono', text: t('error.details', code) }) : null);
  };

  async function refreshAll() {
    await Promise.all([ctx.refresh.devices?.(), ctx.refresh.map?.(), ctx.refresh.contexts?.(), ctx.refresh.rules?.(), ctx.refresh.models?.()]);
  }

  /** Open a workspace folder (or its workspace.json); replace what is open (default) or add to it. */
  function openFolder(prefill = '') {
    const listId = 'ws-recent-list';
    const input = h('input', { type: 'text', id: 'ws-path', autocomplete: 'off', spellcheck: 'false', value: prefill, list: listId, placeholder: t('ws.path_placeholder'), 'aria-describedby': 'ws-path-hint ws-error' });
    const err = h('div', { class: 'error', id: 'ws-error', role: 'alert' });
    const go = h('button', { type: 'submit', class: 'primary', id: 'ws-open-go', text: t('ws.open_go') });
    const mode = (v, checked) => h('label', {}, h('input', { type: 'radio', name: 'ws-mode', value: v, checked }),
      h('span', {}, h('span', { class: 't', text: t(`ws.mode_${v}`) }), h('span', { class: 'd', text: t(`ws.mode_${v}_d`) })));
    const form = h('form', { class: 'task-body', onsubmit: async (ev) => {
      ev.preventDefault();
      const path = input.value.trim();
      const ok = checkPath(path);
      if (!ok.ok) { errorLines(err, t(`ws.path.${ok.why}`), t('ws.path_next')); input.focus(); return; }
      const m = form.querySelector('input[name="ws-mode"]:checked')?.value === 'merge' ? 'merge' : 'replace';
      go.disabled = true;
      go.textContent = t('ws.opening');
      clear(err);
      try {
        await ctx.ready;
        const res = await ctx.approvals.act('workspace.import', { path, mode: m });
        const a = res?.added || {};
        if (m === 'replace') { prefs.name = nameFromPath(path); prefs.path = path; }
        prefs.recent = addRecent(prefs.recent, { path, name: nameFromPath(path), at: Date.now() });
        save();
        paintMenu();
        dlg.close();
        ctx.store.update(['selection'], (st) => { if (m === 'replace') st.selection = null; });
        ctx.toaster.toast({ title: t(m === 'replace' ? 'ws.opened' : 'ws.added', nameFromPath(path), a.devices ?? 0, a.contexts ?? 0) });
        await refreshAll();
        ctx.fitSoon?.();
      } catch (e) {
        if (e?.code === 'APPROVAL_DENIED_LOCAL') { go.disabled = false; go.textContent = t('ws.open_go'); return; }
        const p = importProblem(e);
        errorLines(err, t(`ws.err.${p.kind}`, pathTail(path, 3)), t(`ws.next.${p.kind}`), p.code);
        go.disabled = false;
        go.textContent = t('ws.open_go');
        input.focus();
      }
    } },
    h('p', { class: 'muted', text: t('ws.open_intro') }),
    h('div', { class: 'field' }, h('label', { for: 'ws-path', text: t('ws.path') }), input,
      h('span', { class: 'hint', id: 'ws-path-hint', text: t('ws.path_hint') }),
      h('datalist', { id: listId }, prefs.recent.map((r) => h('option', { value: r.path, label: r.name })))),
    prefs.recent.length ? h('div', { class: 'chips', 'aria-label': t('ws.recent') }, prefs.recent.map((r) => h('button', { type: 'button', class: 'chip small', title: r.path, text: r.name, onclick: () => { input.value = r.path; input.focus(); } }))) : null,
    h('fieldset', { class: 'choice' }, h('legend', { class: 'sr-only', text: t('ws.mode') }), mode('replace', true), mode('merge', false)),
    err,
    h('div', { class: 'actions' }, h('button', { type: 'button', text: t('common.cancel'), onclick: () => dlg.close() }), go));
    openTask(t('ws.open_title'), form);
    input.focus();
    return dlg;
  }

  /** Export to a folder (empty = the data folder's exports/<time>/); the answer shows the path with Copy. */
  function exportTo() {
    const input = h('input', { type: 'text', id: 'ws-export-path', autocomplete: 'off', spellcheck: 'false', placeholder: t('ws.export_placeholder') });
    const files = h('input', { type: 'checkbox', id: 'ws-export-files', checked: true });
    const err = h('div', { class: 'error', role: 'alert' });
    const done = h('div', { class: 'ok-line', hidden: true, role: 'status' });
    const go = h('button', { type: 'submit', class: 'primary', id: 'ws-export-go', text: t('ws.export_go') });
    const form = h('form', { class: 'task-body', onsubmit: async (ev) => {
      ev.preventDefault();
      const path = input.value.trim();
      if (path) { const ok = checkPath(path); if (!ok.ok) { errorLines(err, t(`ws.path.${ok.why}`), t('ws.path_next')); input.focus(); return; } }
      go.disabled = true;
      clear(err);
      try {
        const r = await ctx.rpc.call('workspace.export', { ...(path ? { path } : {}), include_files: !!files.checked });
        prefs.recent = addRecent(prefs.recent, { path: r.path, name: prefs.name, at: Date.now() });
        save();
        paintMenu();
        clear(done);
        done.hidden = false;
        done.append(h('span', { text: t('ws.exported') }), h('code', { class: 'mono', text: r.path }), h('button', { type: 'button', class: 'small', text: t('common.copy'), onclick: () => copyText(ctx, r.path) }));
        go.textContent = t('common.close');
        go.disabled = false;
        go.type = 'button';
        go.onclick = () => dlg.close();
      } catch (e) {
        const p = importProblem(e);
        errorLines(err, t('ws.export_failed'), p.detail || t('ws.next.generic'), p.code);
        go.disabled = false;
      }
    } },
    h('p', { class: 'muted', text: t('ws.export_intro') }),
    h('div', { class: 'field' }, h('label', { for: 'ws-export-path', text: t('ws.export_path') }), input, h('span', { class: 'hint', text: t('ws.export_hint') })),
    h('label', { class: 'check-row', for: 'ws-export-files' }, files, h('span', { text: t('ws.export_files') })),
    err, done,
    h('div', { class: 'actions' }, h('button', { type: 'button', text: t('common.cancel'), onclick: () => dlg.close() }), go));
    openTask(t('ws.export_title'), form);
    input.focus();
    return dlg;
  }

  async function loadDemo() {
    try {
      await ctx.ready; // the studio's first snapshot must not land after the import and hide it
      const wasEmpty = ctx.store.state.devices.size === 0 && ctx.store.state.contexts.size === 0;
      const res = await ctx.approvals.act('workspace.import', { path: 'demo', mode: 'merge' });
      const a = res?.added || {};
      if (wasEmpty) { prefs.name = DEMO_NAME; prefs.path = ''; save(); paintMenu(); }
      ctx.toaster.toast({ title: t('mapui.demo_loaded', a.devices ?? 0, a.contexts ?? 0) });
      await refreshAll();
      ctx.fitSoon?.();
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  /** Start empty: ask first, save a copy by default, then remove rules, contexts, simulators and devices (request W1). */
  function newEmpty() {
    const st = ctx.store.state;
    const counts = { devices: st.devices.size, contexts: st.contexts.size, rules: st.rules.size };
    const keep = h('input', { type: 'checkbox', id: 'ws-new-copy', checked: true });
    const progress = h('p', { class: 'muted', role: 'status', 'aria-live': 'polite' });
    const err = h('div', { class: 'error', role: 'alert' });
    const go = h('button', { type: 'submit', class: 'destructive', id: 'ws-new-go', text: t('ws.new_go') });
    const form = h('form', { class: 'task-body', onsubmit: async (ev) => {
      ev.preventDefault();
      go.disabled = true;
      clear(err);
      try {
        if (keep.checked) {
          progress.textContent = t('ws.new_saving');
          const r = await ctx.rpc.call('workspace.export', { include_files: true });
          prefs.recent = addRecent(prefs.recent, { path: r.path, name: prefs.name, at: Date.now() });
        }
        const now = ctx.store.state;
        const steps = [
          ...[...now.rules.values()].map((r) => ['rule.remove', { rule_id: r.id }]),
          ...[...now.contexts.values()].map((c) => ['context.remove', { context_id: c.id }]),
          ...[...now.devices.values()].map((d) => (d.simulated ? ['sim.remove', { sim_id: d.id }] : ['device.remove', { device_id: d.id }])),
        ];
        let n = 0;
        for (const [method, params] of steps) {
          progress.textContent = t('ws.new_removing', ++n, steps.length);
          try { await ctx.approvals.act(method, params); } catch (e) { if (e?.code !== 'NOT_FOUND') throw e; }
        }
        prefs.name = DEFAULT_NAME;
        prefs.path = '';
        save();
        paintMenu();
        ctx.store.update(['devices', 'contexts', 'rules', 'selection'], (s2) => { s2.devices.clear(); s2.contexts.clear(); s2.rules.clear(); s2.selection = null; });
        dlg.close();
        ctx.toaster.toast({ title: t('ws.new_done') });
        await refreshAll();
      } catch (e) {
        errorLines(err, t('ws.new_failed'), e?.message || '', e?.code || '');
        go.disabled = false;
      }
    } },
    h('p', { text: t('ws.new_intro', counts.devices, counts.contexts, counts.rules) }),
    h('label', { class: 'check-row', for: 'ws-new-copy' }, keep, h('span', { text: t('ws.new_copy') })),
    h('p', { class: 'hint', text: t('ws.new_keeps') }),
    progress, err,
    h('div', { class: 'actions' }, h('button', { type: 'button', text: t('common.cancel'), onclick: () => dlg.close() }), go));
    openTask(t('ws.new_title'), form);
    dlg.querySelector('button[type="button"]')?.focus();
    return dlg;
  }

  ctx.store.subscribe((changes) => { if (changes.includes('lang')) paintMenu(); });
  paintMenu();
  const api = { openFolder, exportTo, loadDemo, newEmpty, name: () => prefs.name, recent: () => prefs.recent.map((r) => ({ ...r })) };
  ctx.workspace = api;
  return api;
}
