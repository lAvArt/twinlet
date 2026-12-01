// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// First run: three doors (05-ux.md § Setup states, "Ready, first run"). Shown only while there is no device at all,
// and never takes focus by itself.

import { AGENT_COMMAND } from '../lib/version.js';
import { copyText } from './common.js';

export function mountFirstRun(ctx) {
  const { h, clear, t } = ctx;
  const root = ctx.el('first-run');
  let dismissed = false;

  async function trySim() {
    // A fresh id each time, so a second simulated device does not collide with the first.
    const taken = new Set([...ctx.store.state.devices.keys()]);
    let id = 'sim-climate';
    for (let n = 2; taken.has(id); n++) id = `sim-climate-${n}`;
    try {
      const r = await ctx.rpc.call('sim.create', { preset: 'climate', id, start: true });
      if (r.device) {
        ctx.store.update(['devices'], (s) => s.devices.set(r.device.id, r.device));
        ctx.select({ kind: 'device', id: r.device.id });
      }
      ctx.toaster.toast({ title: t('first.sim_done') });
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  function render() {
    const s = ctx.store.state;
    const show = !dismissed && s.status?.first_run === true && s.devices.size === 0;
    root.hidden = !show;
    if (!show) return;
    clear(root);
    root.appendChild(h('h2', { id: 'first-run-title', text: t('first.title') }));
    root.appendChild(h('p', { class: 'muted', text: t('first.body') }));
    root.appendChild(h('div', { class: 'doors' },
      h('div', { class: 'door' },
        h('strong', { text: t('first.sim') }), h('span', { class: 'hint', text: t('first.sim_hint') }),
        h('button', { type: 'button', class: 'primary', id: 'door-sim', text: t('first.sim_go'), onclick: trySim })),
      h('div', { class: 'door' },
        h('strong', { text: t('first.board') }), h('span', { class: 'hint', text: t('first.board_hint') }),
        h('button', { type: 'button', text: t('first.board_go'), onclick: () => ctx.drawer.open('serial') })),
      h('div', { class: 'door' },
        h('strong', { text: t('first.agent') }), h('span', { class: 'hint', text: t('first.agent_hint') }),
        h('div', { class: 'copy-line' }, h('code', { text: AGENT_COMMAND })),
        h('button', { type: 'button', text: t('first.copy'), onclick: () => copyText(ctx, AGENT_COMMAND) }))));
    root.appendChild(h('button', { type: 'button', class: 'ghost', text: t('first.later'), onclick: () => { dismissed = true; render(); } }));
  }

  ctx.store.subscribe((changes) => { if (changes.includes('devices') || changes.includes('status')) render(); });
  render();
  return { render, trySim };
}
