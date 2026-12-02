// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The approval sheet (05-ux.md § Activity tab, 03-mcp.md § approval). A studio session is one of the two places a
// person may approve. Safety rules carried over from the panel:
//  - Approve is never the focused control when the sheet opens (focus goes to the heading);
//  - Enter never approves, not even on the Approve button (it needs a click or Space);
//  - Approve only arms after a short pause, so a click meant for something else cannot land on it.
// Escape hides the sheet without deciding; the top-bar badge brings it back while anything is waiting.

import { isApprovalRequired, RpcError } from '../lib/rpc.js';

const ARM_MS = 700;

export function createApprovals(ctx) {
  const { h, clear, t } = ctx;
  const sheet = ctx.el('approval-sheet');
  const badge = ctx.el('approval-badge');
  const waiters = new Map(); // approval id → [{resolve, reject}]
  let shownId = null;
  let dismissed = new Set();
  let tick = null;

  const pending = () => [...ctx.store.state.approvals.values()]
    .filter((x) => x.approval.state === 'pending')
    .sort((a, b) => a.approval.expires_at - b.approval.expires_at);

  function settle(id, decision) {
    for (const w of waiters.get(id) || []) {
      if (decision === 'approve') w.resolve();
      else w.reject(new RpcError({ code: -32000, data: { code: decision === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_DENIED_LOCAL', message: t(decision === 'expired' ? 'approval.expired' : 'approval.denied') } }));
    }
    waiters.delete(id);
  }

  async function decide(entry, decision, always) {
    const id = entry.approval.id;
    try {
      await ctx.rpc.call('approval.decide', { id, decision, ...(always ? { always: true } : {}) });
    } catch (err) {
      ctx.toaster.error(err);
      return;
    }
    settle(id, decision);
    ctx.store.update(['approvals'], (s) => s.approvals.delete(id));
  }

  function render() {
    const list = pending();
    badge.hidden = list.length === 0;
    badge.textContent = list.length ? t('approval.badge', list.length) : '';
    // Approvals that disappeared (decided elsewhere, expired) release their waiters.
    for (const id of [...waiters.keys()]) {
      if (!ctx.store.state.approvals.has(id)) {
        const outcome = ctx.store.state.approvalOutcomes.get(id);
        settle(id, outcome === 'approved' ? 'approve' : outcome === 'denied' ? 'deny' : 'expired');
      }
    }
    const next = list.find((x) => !dismissed.has(x.approval.id));
    if (!next) {
      if (sheet.open) sheet.close();
      shownId = null;
      return;
    }
    if (shownId === next.approval.id && sheet.open) {
      // Keep the open sheet stable; only refresh the count of others waiting.
      const count = sheet.querySelector('.count');
      if (count) count.textContent = list.length > 1 ? t('approval.more', list.length - 1) : '';
      return;
    }
    show(next, list.length);
  }

  function show(entry, total) {
    const a = entry.approval;
    shownId = a.id;
    clear(sheet);
    const always = h('input', { type: 'checkbox', id: 'approval-always' });
    const isCommand = entry.method === 'command.send' || entry.method === 'command_send';
    const approve = h('button', { type: 'button', class: 'primary', id: 'approval-approve', disabled: true, text: t('approval.approve') });
    const deny = h('button', { type: 'button', id: 'approval-deny', text: t('approval.deny') });
    const expires = h('span', { class: 'expires' });
    const heading = h('h2', { id: 'approval-title', tabindex: '-1', text: t(a.mode === 'agent' ? 'approval.title_agent' : 'approval.title') });
    sheet.appendChild(h('div', {},
      heading,
      // The summary is built by the daemon from device names and arguments: plain text only.
      h('p', { class: 'summary', text: a.summary }),
      a.effects?.length ? h('ul', {}, a.effects.map((e) => h('li', { text: e }))) : null,
      entry.params_summary ? h('p', { class: 'muted mono', text: entry.params_summary }) : null,
      h('div', { class: 'actions' },
        isCommand ? h('label', { class: 'field-row' }, always, h('span', { text: t('approval.always') })) : null,
        h('span', { class: 'spacer' }),
        expires,
        deny,
        approve),
      h('p', { class: 'count', text: total > 1 ? t('approval.more', total - 1) : '' }),
      h('p', { class: 'hint', text: t('approval.keys') })));

    // Enter must never approve: swallow it on the button (Space and clicks still work).
    approve.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ev.preventDefault(); });
    approve.addEventListener('click', () => { if (!approve.disabled) decide(entry, 'approve', always.checked); });
    deny.addEventListener('click', () => decide(entry, 'deny', false));
    // Enter anywhere else in the sheet does nothing either (a <dialog> has no default button, but be explicit).
    sheet.onkeydown = (ev) => {
      if (ev.key === 'Enter' && ev.target !== deny) ev.preventDefault();
    };
    sheet.oncancel = (ev) => {
      ev.preventDefault();
      dismissed.add(a.id);
      sheet.close();
      shownId = null;
      render();
    };

    const update = () => {
      const left = Math.max(0, Math.round((a.expires_at - Date.now()) / 1000));
      expires.textContent = a.expires_at > 0 ? t('approval.expires', `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`) : '';
    };
    update();
    clearInterval(tick);
    tick = setInterval(update, 1000);
    tick?.unref?.(); // lets unit tests under Node exit; a no-op in the browser
    if (!sheet.open) sheet.showModal();
    heading.focus();
    setTimeout(() => { if (shownId === a.id) approve.disabled = false; }, ARM_MS)?.unref?.();
  }

  badge.addEventListener('click', () => { dismissed = new Set(); render(); });
  ctx.store.subscribe((changes) => { if (changes.includes('approvals')) render(); });

  /**
   * Runs a control-API call that may answer `approval_required`: shows the sheet, waits for the person, then
   * repeats the call with the approval id (03-mcp.md § approval).
   */
  async function act(method, params = {}, { onWaiting } = {}) {
    let result = await ctx.rpc.call(method, params);
    if (!isApprovalRequired(result)) return result;
    const a = result.approval;
    // The caller can say so where the person is looking ("Waiting for your approval…").
    try { onWaiting?.(a); } catch { /* display only */ }
    const wait = new Promise((resolve, reject) => {
      if (!waiters.has(a.id)) waiters.set(a.id, []);
      waiters.get(a.id).push({ resolve, reject });
    });
    ctx.store.update(['approvals'], (s) => {
      if (!s.approvals.has(a.id)) s.approvals.set(a.id, { approval: { ...a, state: 'pending' }, method, params_summary: '' });
    });
    dismissed.delete(a.id);
    render();
    await wait;
    result = await ctx.rpc.call(method, { ...params, approval: a.id });
    if (isApprovalRequired(result)) throw new RpcError({ code: -32000, data: { code: 'APPROVAL_PENDING', message: t('approval.still_pending') } });
    return result;
  }

  /** Brings the sheet back (after Esc) for a request that is still waiting. */
  function reopen() { dismissed = new Set(); render(); }

  return { act, render, pending, reopen };
}
