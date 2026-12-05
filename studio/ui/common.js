// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Small shared pieces: toasts, the live region, error display, a prompt dialog and clipboard copy.
// Error copy follows 05-ux.md: the title says what happened, then the message and the one next step; the code sits
// on a separate details line for bug reports, never in the sentence.

export function errorParts(err, t) {
  const code = err?.code || 'INTERNAL';
  const titleKey = `error.${code}.title`;
  return {
    title: t.has(titleKey) ? t(titleKey) : t('error.generic.title'),
    message: err?.message || '',
    hint: err?.hint || '',
    code,
  };
}

export function createToaster(ctx) {
  const { h } = ctx;
  const host = ctx.el('toasts');
  const live = ctx.el('live');
  // `key`: a newer toast with the same key replaces the one still showing (a board that is plugged in and then
  // connects says so once, in its latest words).
  // `action`: one button on the toast ({ label, run }, e.g. Undo); choosing it runs it and closes the toast. A toast
  // with an action stays a little longer, so there is time to reach it.
  function toast({ title, message = '', hint = '', code = '', kind = 'info', ms = 6000, key = '', action = null }) {
    if (key) for (const old of [...host.children]) if (old.dataset?.key === key) old.remove();
    const node = h('div', { class: ['toast', kind === 'error' && 'error'], role: kind === 'error' ? 'alert' : 'status', dataset: key ? { key } : {} },
      h('strong', { text: title }),
      message ? h('div', { text: message }) : null,
      hint ? h('div', { class: 'muted', text: hint }) : null,
      code ? h('div', { class: 'details', text: ctx.t('error.details', code) }) : null,
      action ? h('div', { class: 'toast-actions' }, h('button', { type: 'button', class: 'small', text: action.label, onclick: () => { node.remove(); action.run(); } })) : null);
    host.appendChild(node);
    while (host.children.length > 4) host.removeChild(host.firstChild);
    setTimeout(() => node.remove(), (kind === 'error' ? ms * 2 : ms) + (action ? 4000 : 0));
  }
  return {
    toast,
    error(err) {
      if (err?.code === 'APPROVAL_DENIED_LOCAL') return; // the person said no; nothing to report
      toast({ ...errorParts(err, ctx.t), kind: 'error' });
    },
    announce(text) {
      if (!text) return;
      // Re-setting the same text would not be announced again, so clear first.
      live.textContent = '';
      setTimeout(() => { live.textContent = text; }, 30);
    },
  };
}

// ---- dialogs: a close button in the corner, a click outside closes, Esc closes, the focus goes back -------------
// For information dialogs (About, Settings, Shortcuts, pickers). The approval sheet is never dismissed this way (it
// must be decided explicitly) and prompts keep their own buttons (a stray click must not throw away typed text).

/** True when a pointer event on the <dialog> element landed on its backdrop (outside the dialog's box). */
export function onBackdrop(dlg, ev) {
  if (!ev || ev.target !== dlg) return false;
  const r = dlg.getBoundingClientRect?.();
  if (!r) return true;
  return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
}

/**
 * Makes a <dialog> dismissible: a click that both starts and ends on the backdrop closes it (a drag that starts
 * inside, e.g. selecting text, and ends outside does not), Esc closes it (the browser's own cancel), and when it
 * closes the focus returns to whatever opened it.
 */
export function dismissible(dlg, { backdrop = true } = {}) {
  if (dlg.__dismissible) return dlg;
  dlg.__dismissible = true;
  let downOutside = false;
  if (backdrop) {
    dlg.addEventListener('pointerdown', (ev) => { downOutside = onBackdrop(dlg, ev); });
    dlg.addEventListener('click', (ev) => {
      const up = onBackdrop(dlg, ev);
      if (downOutside && up) dlg.close();
      downOutside = false;
    });
  }
  dlg.addEventListener('close', () => {
    let opener = dlg.__opener;
    dlg.__opener = null;
    // Opened from a menu that has closed since: the menu's own button gets the focus.
    const menu = opener?.closest?.('details');
    if (menu && !menu.open) opener = menu.querySelector('summary') || opener;
    if (opener && opener.isConnected !== false && typeof opener.focus === 'function') opener.focus();
  });
  return dlg;
}

/** Opens a dialog as a modal, remembering the opener for the focus to return to. */
export function showDialog(ctx, dlg, opts) {
  dismissible(dlg, opts);
  if (!dlg.open) {
    const a = ctx.doc.activeElement;
    dlg.__opener = a && a !== ctx.doc.body ? a : null;
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.open = true;
  }
  return dlg;
}

/** The × in a dialog's corner. */
export function closeX(ctx, dlg) {
  return ctx.h('button', { type: 'button', class: 'dlg-x ghost', 'aria-label': ctx.t('common.close'), title: ctx.t('common.close'), text: '×', onclick: () => dlg.close() });
}

/** A modal prompt with labelled fields. Resolves to {name: value} or null when cancelled. */
export function prompt(ctx, { title, intro, fields, submit, cancel, danger = false }) {
  const { h, clear } = ctx;
  const dlg = ctx.el('dlg-prompt');
  clear(dlg);
  return new Promise((resolve) => {
    const inputs = {};
    const form = h('form', { method: 'dialog' },
      h('h2', { id: 'prompt-title', text: title }),
      intro ? h('p', { class: 'muted', text: intro }) : null,
      fields.map((f) => {
        const id = `prompt-${f.name}`;
        let input;
        if (f.type === 'select') {
          input = h('select', { id, name: f.name }, (f.options || []).map((o) => h('option', { value: o.value, text: o.label, selected: o.value === f.value })));
        } else if (f.type === 'textarea') {
          input = h('textarea', { id, name: f.name, rows: 6, maxlength: f.maxlength, spellcheck: 'true' });
          input.value = f.value ?? '';
        } else {
          input = h('input', { id, name: f.name, type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder || '', autocomplete: 'off', spellcheck: 'false', required: f.required, maxlength: f.maxlength, pattern: f.pattern });
        }
        inputs[f.name] = input;
        return h('div', { class: 'field' }, h('label', { for: id, text: f.label }), input, f.hint ? h('span', { class: 'hint', text: f.hint }) : null);
      }),
      h('div', { class: 'actions' },
        h('button', { type: 'button', value: 'cancel', text: cancel || ctx.t('common.cancel'), onclick: () => dlg.close('cancel') }),
        h('button', { type: 'submit', value: 'ok', class: danger ? 'destructive' : 'primary', text: submit || ctx.t('common.ok') })));
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (!form.reportValidity()) return;
      dlg.close('ok');
    });
    dlg.appendChild(form);
    dlg.addEventListener('close', function onClose() {
      dlg.removeEventListener('close', onClose);
      if (dlg.returnValue !== 'ok') return resolve(null);
      const out = {};
      for (const [k, el] of Object.entries(inputs)) out[k] = el.value;
      resolve(out);
    });
    dlg.returnValue = '';
    showDialog(ctx, dlg, { backdrop: false });
    const first = Object.values(inputs)[0];
    if (first) first.focus();
  });
}

export async function copyText(ctx, text) {
  try {
    await ctx.win.navigator.clipboard.writeText(text);
    ctx.toaster.toast({ title: ctx.t('common.copied'), ms: 2500 });
  } catch {
    ctx.toaster.toast({ title: ctx.t('common.copy_failed'), message: text, kind: 'error' });
  }
}

/**
 * Opens a link in the user's browser, only from a click. While the daemon is connected the click asks it to open
 * the address in the default browser (`system.open_url`, which accepts only project.json urls.open_allowed);
 * otherwise, or if that fails, the anchor's own target=_blank behaviour is used. No referrer, no opener.
 */
export function externalLink(ctx, href, text, attrs = {}) {
  return ctx.h('a', { href, target: '_blank', rel: 'noopener noreferrer', ...attrs, text, onclick: (ev) => openExternal(ctx, href, ev) });
}

/** The click handler behind externalLink, separate so tests can drive it. */
export function openExternal(ctx, href, ev) {
  if (!ctx.rpc || ctx.store?.state?.conn !== 'open') return null; // the browser follows the link as usual
  ev?.preventDefault?.();
  return Promise.resolve()
    .then(() => ctx.rpc.call('system.open_url', { url: href }))
    .then((r) => { if (!r?.opened) throw new Error('not opened'); return true; })
    .catch(() => {
      try { ctx.win?.open?.(href, '_blank', 'noopener,noreferrer'); } catch { /* blocked: the link stays visible */ }
      return false;
    });
}
