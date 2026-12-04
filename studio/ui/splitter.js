// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// One drag handle between two panels (docs/design/11-studio-ia.md § 10): an 8 px hit area with a hairline that
// lights on hover and while dragged, the resize cursor, double-click returns to the default, and the keyboard
// (focus it: arrows 16 px, Shift+arrows 64 px, Page keys, Home = smallest, End = largest, Enter collapses or opens).
// It is a focusable `role="separator"` with aria-valuenow/min/max, so a screen reader says how wide the panel is.
//
//   attachSplitter(el, {
//     axis: 'x' | 'y',            the direction it moves in
//     grow: 1 | -1,               +1: moving right/down makes the panel bigger (rail, live values seen from the log…);
//                                 -1: moving right/down makes it smaller (inspector, drawer)
//     size(), limits(),           the panel's current size and {min, max, snap} now
//     set(px | null, {commit}),   null = collapse; commit = the drag ended (remember it)
//     collapsedSize               where a drag of a collapsed panel starts from (the rail's 48 px strip; else 0)
//     reset(), toggle(),          double-click / Enter
//     label, win, doc
//   })
// The returned object has `refresh()` (re-reads size and limits into the aria attributes) and `dispose()`.

import { keyStep } from '../lib/panes.js';

export function attachSplitter(el, o) {
  const doc = o.doc || el.ownerDocument;
  const win = o.win || doc.defaultView || globalThis;
  const grow = o.grow === -1 ? -1 : 1;
  el.setAttribute('role', 'separator');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-orientation', o.axis === 'y' ? 'horizontal' : 'vertical');
  if (o.label) el.setAttribute('aria-label', o.label);
  if (o.controls) el.setAttribute('aria-controls', o.controls);
  el.classList.add('splitter');
  el.classList.add(o.axis === 'y' ? 'split-y' : 'split-x');
  const rtl = () => o.axis === 'x' && (doc.documentElement?.dir === 'rtl');

  function refresh() {
    const lim = o.limits();
    const cur = o.size();
    el.setAttribute('aria-valuemin', String(Math.round(lim.min)));
    el.setAttribute('aria-valuemax', String(Math.round(lim.max)));
    el.setAttribute('aria-valuenow', String(Math.round(cur ?? 0)));
    if (cur === null || cur === undefined) el.setAttribute('aria-valuetext', o.collapsedText || 'collapsed');
    else el.removeAttribute('aria-valuetext');
  }

  // Drag: the size follows the pointer from where the press began; under the snap threshold the panel collapses
  // (shown live), and letting go there leaves it collapsed.
  let drag = null;
  const onMove = (e) => {
    if (!drag) return;
    const pos = o.axis === 'y' ? e.clientY : e.clientX;
    const dir = grow * (rtl() ? -1 : 1);
    const want = drag.start + dir * (pos - drag.from);
    const lim = o.limits();
    drag.last = want < lim.snap ? null : Math.max(lim.min, Math.min(lim.max, Math.round(want)));
    o.set(drag.last, { commit: false });
    refresh();
  };
  const onUp = () => {
    if (!drag) return;
    const last = drag.last;
    drag = null;
    el.classList.remove('dragging');
    for (const c of ['resizing', 'resizing-x', 'resizing-y']) doc.body?.classList?.remove(c);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    if (last !== undefined) o.set(last, { commit: true });
    refresh();
  };
  const onDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    el.focus?.({ preventScroll: true });
    el.setPointerCapture?.(e.pointerId);
    drag = { from: o.axis === 'y' ? e.clientY : e.clientX, start: o.size() ?? (o.collapsedSize || 0), last: undefined };
    el.classList.add('dragging');
    doc.body?.classList?.add('resizing');
    doc.body?.classList?.add(o.axis === 'y' ? 'resizing-y' : 'resizing-x');
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  };
  const onDbl = (e) => { e.preventDefault?.(); o.reset(); refresh(); };
  const onKey = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); o.toggle?.(); refresh(); return; }
    const lim = o.limits();
    const cur = o.size() ?? lim.min;
    // ← → move the handle: on a vertical handle → makes a left-hand panel bigger and a right-hand one smaller.
    // ↑ ↓ always mean bigger / smaller (a drawer grows as its top edge moves up).
    let key = e.key;
    if (grow === -1 && (key === 'ArrowLeft' || key === 'ArrowRight')) key = key === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft';
    const next = keyStep(key, cur, lim, e.shiftKey, rtl());
    if (next === null) return;
    e.preventDefault();
    o.set(Math.max(lim.min, Math.min(lim.max, Math.round(next))), { commit: true });
    refresh();
  };
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('dblclick', onDbl);
  el.addEventListener('keydown', onKey);
  win.addEventListener?.('blur', onUp);
  refresh();
  return {
    refresh,
    dispose() {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('dblclick', onDbl);
      el.removeEventListener('keydown', onKey);
      win.removeEventListener?.('blur', onUp);
    },
  };
}
