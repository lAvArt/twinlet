// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// A device's commands in the inspector, drawn from the argument types it declared (lib/commands.js): a button for a
// command without arguments, a switch for one on/off argument, otherwise a small form (text with suggestions, whole
// numbers with a slider for percentages, numbers, on/off). Each command has one status line under it, in words:
// "Sending…", "Waiting for your approval…" (with the approval sheet), "Done in 120 ms · led on", or what went wrong and
// what to do next. A studio click is a person's own action, so the daemon usually runs it at once; when it does ask
// for approval (another mode, another client), the sheet opens and the line says so.

import { argControls, commandDone, commandKind, commandProblem, readArgs, rememberArgs } from '../lib/commands.js';

const HIST_KEY = 'twinlet.commands';

export function createCommands(ctx, repaint) {
  const { h, t } = ctx;
  const status = new Map(); // `${device}:${command}` → {state, title, message, next, code, suggestions, at}
  let hist = {};
  try { hist = JSON.parse(ctx.win?.localStorage?.getItem(HIST_KEY) || '{}') || {}; } catch { hist = {}; }
  const remembered = (d, c) => hist[`${d.id}:${c.name}`] || {};
  function remember(d, c, args, extra) {
    const key = `${d.id}:${c.name}`;
    hist[key] = rememberArgs(hist[key], args);
    if (extra) for (const [k, vals] of Object.entries(extra)) hist[key][k] = [...new Set([...(hist[key][k] || []), ...vals])].slice(0, 16);
    try { ctx.win?.localStorage?.setItem(HIST_KEY, JSON.stringify(hist)); } catch { /* private window */ }
  }

  function set(d, c, st) { status.set(`${d.id}:${c.name}`, { ...st, at: Date.now() }); repaint(); }

  async function send(d, c, args) {
    set(d, c, { state: 'sending', title: t('cmd.sending', c.label || c.name) });
    try {
      const r = await ctx.approvals.act('command.send', { device_id: d.id, name: c.name, args }, {
        onWaiting: () => set(d, c, { state: 'waiting', title: t('cmd.waiting'), next: d.simulated ? '' : t('cmd.waiting_hint') }),
      });
      remember(d, c, args);
      set(d, c, { state: 'ok', title: commandDone(r, t) });
      return true;
    } catch (err) {
      const p = commandProblem(err, t, { device: d, cmd: c });
      // A refusal that lists the accepted values teaches the suggestions for next time.
      const strArg = Object.entries(c.args || {}).find(([, ty]) => ty === 'string');
      if (p.suggestions.length && strArg) remember(d, c, {}, { [strArg[0]]: p.suggestions });
      set(d, c, { state: 'error', ...p });
      return false;
    }
  }

  function statusLine(d, c) {
    const st = status.get(`${d.id}:${c.name}`);
    const fk = `cmd-status:${d.id}:${c.name}`;
    if (!st) return h('p', { class: 'cmd-status', dataset: { fk }, role: 'status', 'aria-live': 'polite' });
    return h('div', { class: ['cmd-status', `cmd-${st.state}`], dataset: { fk }, role: st.state === 'error' ? 'alert' : 'status', 'aria-live': 'polite' },
      h('span', { class: 'cmd-glyph', 'aria-hidden': 'true', text: { sending: '…', waiting: '?', ok: '✓', error: '×' }[st.state] }),
      h('span', { class: 'cmd-words' },
        h('strong', { text: st.title }),
        st.message ? h('span', { text: ` ${st.message}` }) : null,
        st.next ? h('span', { class: 'cmd-next', text: ` ${st.next}` }) : null,
        st.code && st.state === 'error' ? h('span', { class: 'details', text: ` ${t('error.details', st.code)}` }) : null),
      st.state === 'waiting' ? h('button', { type: 'button', class: 'small', text: t('cmd.show_approval'), onclick: () => ctx.approvals.reopen?.() }) : null,
      st.suggestions?.length ? h('span', { class: 'cmd-sugg' }, st.suggestions.slice(0, 8).map((v) => h('button', { type: 'button', class: 'chip small', text: v, dataset: { fk: `cmd-sugg:${d.id}:${c.name}:${v}` },
        onclick: () => { const strArg = Object.entries(c.args || {}).find(([, ty]) => ty === 'string'); if (strArg) send(d, c, { ...fillDefaults(c), [strArg[0]]: v }); } }))) : null);
  }

  /** Arguments other than the one a suggestion fills (only used for single-string commands in practice). */
  function fillDefaults(c) {
    const out = {};
    for (const [k, ty] of Object.entries(c.args || {})) if (ty === 'bool') out[k] = false;
    return out;
  }

  function control(d, c, spec) {
    const id = `arg-${d.id}-${c.name}-${spec.name}`;
    const fk = `arg:${d.id}:${c.name}:${spec.name}`;
    if (spec.control === 'switch') {
      return h('label', { class: 'field-row switch-row', for: id },
        h('input', { type: 'checkbox', role: 'switch', id, name: spec.name, dataset: { fk } }), h('span', { text: spec.name }));
    }
    const listId = spec.suggestions.length ? `${id}-list` : null;
    const input = spec.control === 'range'
      ? h('input', { type: 'number', id, name: spec.name, min: String(spec.min), max: String(spec.max), step: '1', inputmode: 'numeric', required: true, dataset: { fk }, value: spec.value, class: 'num' })
      : spec.control === 'number'
        ? h('input', { type: 'number', id, name: spec.name, step: String(spec.step), inputmode: spec.type === 'int' ? 'numeric' : 'decimal', required: true, dataset: { fk }, value: spec.value, class: 'num', list: listId })
        : h('input', { type: 'text', id, name: spec.name, required: true, autocomplete: 'off', spellcheck: 'false', dataset: { fk }, list: listId, placeholder: spec.suggestions[0] ? t('cmd.eg', spec.suggestions.slice(0, 3).join(', ')) : t(`cmd.type.${spec.type}`) });
    const slider = spec.control === 'range'
      ? h('input', { type: 'range', min: String(spec.min), max: String(spec.max), step: '1', value: spec.value, 'aria-label': spec.name, dataset: { fk: `${fk}:slider` }, tabindex: '-1',
        // Handlers look their partner up at event time: after a repaint the live nodes are the old ones (lib/dom.js).
        oninput: (ev) => { const n = ev.target.parentNode?.querySelector?.(`[data-fk="${fk}"]`); if (n) n.value = ev.target.value; } })
      : null;
    if (slider) {
      input.addEventListener('input', (ev) => { const sl = ev.target.parentNode?.querySelector?.(`[data-fk="${fk}:slider"]`); if (sl) sl.value = ev.target.value; });
    }
    return h('label', { class: 'field-row arg-row', for: id },
      h('span', { class: 'arg-name', text: spec.name }),
      slider, input,
      spec.control === 'range' ? h('span', { class: 'muted', 'aria-hidden': 'true', text: '%' }) : null,
      listId ? h('datalist', { id: listId }, spec.suggestions.map((v) => h('option', { value: v }))) : null);
  }

  /** The commands section for a device (null when it has none). */
  function section(d) {
    const cmds = d.commands || [];
    if (!cmds.length) return null;
    const latest = ctx.store.state.latest.get(d.id);
    const items = cmds.map((c) => {
      const label = c.label || c.name;
      const kind = commandKind(c);
      const st = status.get(`${d.id}:${c.name}`);
      const busy = st && (st.state === 'sending' || st.state === 'waiting');
      if (kind === 'button') {
        return h('li', { class: 'cmd cmd-button', dataset: { key: `cmd:${c.name}` } },
          h('button', { type: 'button', class: 'cmd-go', disabled: !!busy, dataset: { fk: `cmd:${d.id}:${c.name}` }, text: label, onclick: () => send(d, c, {}) }),
          statusLine(d, c));
      }
      const specs = argControls(c, latest, remembered(d, c));
      if (kind === 'switch') {
        const spec = specs[0];
        const known = latest?.has?.(spec.name) || latest?.has?.(c.name);
        const on = !!spec.value;
        // The switch shows what the device last reported; flipping it sends the other state.
        return h('li', { class: 'cmd cmd-switch', dataset: { key: `cmd:${c.name}` } },
          h('div', { class: 'cmd-line' },
            h('span', { class: 'cmd-label', id: `cmdl-${d.id}-${c.name}`, text: label }),
            h('button', { type: 'button', role: 'switch', class: ['switch', on && 'on'], 'aria-checked': String(on), 'aria-labelledby': `cmdl-${d.id}-${c.name}`, disabled: !!busy,
              dataset: { fk: `cmd:${d.id}:${c.name}` }, title: known ? '' : t('cmd.switch_unknown'),
              onclick: () => send(d, c, { [spec.name]: !on }) }, h('span', { class: 'knob', 'aria-hidden': 'true' }), h('span', { class: 'sw-word', text: on ? t('value.on') : t('value.off') }))),
          statusLine(d, c));
      }
      const form = h('form', { class: 'cmd-form', dataset: { fk: `cmdform:${d.id}:${c.name}` }, novalidate: true, onsubmit: (ev) => {
        ev.preventDefault();
        const live = ev.currentTarget || ev.target;
        const raw = {};
        for (const spec of specs) {
          const el = live.querySelector(`[data-fk="arg:${d.id}:${c.name}:${spec.name}"]`);
          raw[spec.name] = spec.control === 'switch' ? !!el?.checked : el?.value ?? '';
        }
        try {
          send(d, c, readArgs(c, raw));
        } catch (bad) {
          set(d, c, { state: 'error', title: t(`cmd.bad.${bad.why || 'string'}`, bad.arg || ''), next: '' });
          live.querySelector(`[data-fk="arg:${d.id}:${c.name}:${bad.arg}"]`)?.focus?.();
        }
      } },
      h('span', { class: 'cmd-label', text: label }),
      specs.map((spec) => control(d, c, spec)),
      h('button', { type: 'submit', class: 'small', disabled: !!busy, dataset: { fk: `cmdsend:${d.id}:${c.name}` }, text: t('cmd.send', label) }));
      return h('li', { class: 'cmd cmd-formed', dataset: { key: `cmd:${c.name}` } }, form, statusLine(d, c));
    });
    return h('section', { class: 'insp-section', dataset: { key: 'commands' }, 'aria-labelledby': 'cmds-title' },
      h('h3', { class: 'section-title', id: 'cmds-title', text: t('insp.commands') }),
      h('ul', { class: 'cmd-list' }, items),
      d.simulated ? null : h('p', { class: 'hint', text: t('cmd.real_hint') }));
  }

  return { section, send, status: (d, c) => status.get(`${d.id}:${c}`) || null };
}
