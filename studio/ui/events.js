// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Events drawer: newest first, waiting approvals at the top. Event messages can quote device names, so they are
// plain text.

import { rerender } from '../lib/dom.js';
import { eventRow } from '../lib/models.js';

export function mountEvents(ctx) {
  const { h, t } = ctx;
  const pane = ctx.el('pane-events');
  const root = h('div', { class: 'events' });
  pane.appendChild(root);

  // Rows are keyed by event and patched in place, so a new event does not move what a person is reading or the
  // focus (lib/dom.js). A row that points at a device or context is a button.
  function render() {
    rerender(root, () => {
      const out = [];
      const waiting = ctx.approvals.pending();
      if (waiting.length) {
        out.push(h('div', { class: 'notice', dataset: { key: 'waiting' } },
          h('strong', { text: t('events.waiting', waiting.length) }),
          h('ul', {}, waiting.map((w) => h('li', { dataset: { key: w.approval.id }, text: w.approval.summary }))),
          h('button', { type: 'button', class: 'primary', dataset: { fk: 'events-review' }, text: t('events.review'), onclick: () => ctx.approvals.reopen() })));
      }
      const now = Date.now();
      const events = ctx.store.state.events;
      if (!events.length) {
        out.push(h('p', { class: 'empty', dataset: { key: 'none' }, text: t('events.none') }));
        return out;
      }
      out.push(h('ol', { 'aria-label': t('drawer.events'), dataset: { key: 'list' } }, events.slice(0, 300).map((e) => {
        const row = eventRow(e, now, t);
        const go = row.deviceId ? () => ctx.select({ kind: 'device', id: row.deviceId }) : row.contextId ? () => ctx.select({ kind: 'context', id: row.contextId }) : null;
        const body = [
          h('span', { class: 'shape', 'aria-hidden': 'true', text: row.shape }),
          h('span', {}, h('span', { class: 'sr-only', text: row.typeWord + ': ' }), row.message || row.typeWord),
          h('span', { class: 'when', text: row.when }),
        ];
        const key = `ev:${e.id ?? ''}:${e.ts}:${e.type}`;
        return h('li', { class: row.type, dataset: { key } }, go ? h('button', { type: 'button', class: 'ev-go', dataset: { fk: `go:${key}` }, onclick: go }, body) : h('span', { class: 'ev-go' }, body));
      })));
      return out;
    }, root);
  }

  ctx.store.subscribe((changes) => {
    if (!pane.hidden && (changes.includes('events') || changes.includes('approvals'))) render();
  });
  render();
  return { show: render };
}
