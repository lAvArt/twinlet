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
  function toast({ title, message = '', hint = '', code = '', kind = 'info', ms = 6000 }) {
    const node = h('div', { class: ['toast', kind === 'error' && 'error'], role: kind === 'error' ? 'alert' : 'status' },
      h('strong', { text: title }),
      message ? h('div', { text: message }) : null,
      hint ? h('div', { class: 'muted', text: hint }) : null,
      code ? h('div', { class: 'details', text: ctx.t('error.details', code) }) : null);
    host.appendChild(node);
    while (host.children.length > 4) host.removeChild(host.firstChild);
    setTimeout(() => node.remove(), kind === 'error' ? ms * 2 : ms);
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

/** A modal prompt with labelled fields. Resolves to {name: value} or null when cancelled. */
export function prompt(ctx, { title, intro, fields, submit, cancel }) {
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
        } else {
          input = h('input', { id, name: f.name, type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder || '', autocomplete: 'off', spellcheck: 'false', required: f.required, maxlength: f.maxlength, pattern: f.pattern });
        }
        inputs[f.name] = input;
        return h('div', { class: 'field' }, h('label', { for: id, text: f.label }), input, f.hint ? h('span', { class: 'hint', text: f.hint }) : null);
      }),
      h('div', { class: 'actions' },
        h('button', { type: 'button', value: 'cancel', text: cancel || ctx.t('common.cancel'), onclick: () => dlg.close('cancel') }),
        h('button', { type: 'submit', value: 'ok', class: 'primary', text: submit || ctx.t('common.ok') })));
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
    dlg.showModal();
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
