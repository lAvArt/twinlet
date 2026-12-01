// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Events drawer: newest first, waiting approvals at the top. Event messages can quote device names, so they are
// plain text.

import { eventRow } from '../lib/models.js';

export function mountEvents(ctx) {
  const { h, clear, t } = ctx;
  const pane = ctx.el('pane-events');
  const root = h('div', { class: 'events' });
  pane.appendChild(root);

  function render() {
    clear(root);
    const waiting = ctx.approvals.pending();
    if (waiting.length) {
      root.appendChild(h('div', { class: 'notice' },
        h('strong', { text: t('events.waiting', waiting.length) }),
        h('ul', {}, waiting.map((w) => h('li', { text: w.approval.summary }))),
        h('button', { type: 'button', class: 'primary', text: t('events.review'), onclick: () => ctx.el('approval-badge').click() })));
    }
    const now = Date.now();
    const events = ctx.store.state.events;
    if (!events.length) {
      root.appendChild(h('p', { class: 'empty', text: t('events.none') }));
      return;
    }
    root.appendChild(h('ol', { 'aria-label': t('drawer.events') }, events.slice(0, 300).map((e) => {
      const row = eventRow(e, now, t);
      return h('li', { class: row.type, onclick: row.deviceId ? () => ctx.select({ kind: 'device', id: row.deviceId }) : row.contextId ? () => ctx.select({ kind: 'context', id: row.contextId }) : undefined },
        h('span', { class: 'shape', 'aria-hidden': 'true', text: row.shape }),
        h('span', {}, h('span', { class: 'sr-only', text: row.typeWord + ': ' }), row.message || row.typeWord),
        h('span', { class: 'when', text: row.when }));
    })));
  }

  ctx.store.subscribe((changes) => {
    if (!pane.hidden && (changes.includes('events') || changes.includes('approvals'))) render();
  });
  render();
  return { show: render };
}
