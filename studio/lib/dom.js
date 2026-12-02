// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The only way the studio builds elements. Text always goes in through `textContent` (never innerHTML), because
// device names, serial lines, USB product strings and log messages are untrusted and may look like markup.

const SVG_NS = 'http://www.w3.org/2000/svg';

function setAttrs(el, attrs) {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = Array.isArray(value) ? value.filter(Boolean).join(' ') : value;
    else if (key === 'text') el.textContent = String(value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) {
      // Listeners only: a string here would become an inline handler, which the page policy forbids anyway.
      if (typeof value === 'function') listen(el, key.slice(2).toLowerCase(), value);
    } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected') el[key] = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
}

// Each element built here keeps its handlers in `el.__on` behind one dispatching listener per event type, so that
// `morph` can hand an existing element the handlers of the freshly built one (closures with the current data).
function listen(el, type, fn) {
  if (!el.__on) el.__on = {};
  if (!el.__on[type]) el.addEventListener(type, (ev) => el.__on[type]?.(ev));
  el.__on[type] = fn;
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') el.appendChild(el.ownerDocument.createTextNode(String(child)));
    else el.appendChild(child);
  }
}

/** h('div', {class: 'x'}, 'text', child, [more]) — strings become text nodes, never markup. */
export function h(doc, tag, attrs = {}, ...children) {
  const el = doc.createElement(tag);
  setAttrs(el, attrs || {});
  append(el, children);
  return el;
}

export function s(doc, tag, attrs = {}, ...children) {
  const el = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null) continue;
    if (key === 'text') el.textContent = String(value);
    else if (key.startsWith('on')) {
      if (typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    } else el.setAttribute(key, String(value));
  }
  append(el, children);
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

// ---- morph: patch the live DOM to look like freshly built nodes, keeping every node that can stay ----------------
//
// Views rebuild their content with h() on every change; rebuilding by `clear` + append throws away the scroll
// position of inner boxes, the focused control, what a person typed, open <details> and in-flight clicks. `morph`
// instead walks the fresh tree and changes the existing nodes in place: same tag (and same key, when there is one)
// keeps the node and updates its attributes, text and handlers. Keys are `data-fk`, `data-key` or `id`.
// Left alone on purpose: the value/checked of form controls (unless the fresh one has data-live), the `open` of a
// <details> (the person's choice), and a style attribute the fresh node does not set.

const isMapAttrs = (el) => typeof el.attributes?.keys === 'function' && !('length' in el.attributes);
function attrNames(el) {
  if (!el.attributes) return [];
  return isMapAttrs(el) ? [...el.attributes.keys()] : [...el.attributes].map((a) => a.name);
}
function keyOf(n) {
  if (n.nodeType !== 1) return null;
  return n.dataset?.fk || n.dataset?.key || n.getAttribute?.('id') || null;
}
function sameKind(a, b) {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  return a.tagName === b.tagName && (a.namespaceURI || '') === (b.namespaceURI || '');
}

function morphElement(old, fresh) {
  const keepOpen = old.tagName === 'DETAILS' || old.tagName === 'DIALOG';
  const live = !!fresh.dataset?.live;
  for (const name of attrNames(old)) {
    if (fresh.getAttribute(name) !== null) continue;
    if ((name === 'open' && keepOpen) || name === 'style') continue;
    if ((name === 'value' || name === 'checked') && !live) continue;
    old.removeAttribute(name);
  }
  for (const name of attrNames(fresh)) {
    if (name === 'open' && keepOpen && !live) continue;
    const v = fresh.getAttribute(name);
    if (old.getAttribute(name) !== v) old.setAttribute(name, v);
  }
  // Properties the small test DOM does not reflect into attributes (a real DOM reflects them; setting is harmless).
  if (old.namespaceURI !== SVG_NS && old.className !== fresh.className) old.className = fresh.className;
  if (old.hidden !== fresh.hidden) old.hidden = fresh.hidden;
  if ('disabled' in fresh && old.disabled !== fresh.disabled) old.disabled = fresh.disabled;
  if (isMapAttrs(old) && old.dataset && fresh.dataset) {
    for (const k of Object.keys(old.dataset)) if (!(k in fresh.dataset)) delete old.dataset[k];
    Object.assign(old.dataset, fresh.dataset);
  }
  if (live && 'value' in fresh && old.value !== fresh.value && old !== old.ownerDocument?.activeElement) old.value = fresh.value;
  if (live && 'checked' in fresh && old.checked !== fresh.checked) old.checked = fresh.checked;
  if (fresh.__on) {
    for (const [type, fn] of Object.entries(fresh.__on)) listen(old, type, fn);
    for (const type of Object.keys(old.__on || {})) if (!(type in fresh.__on)) old.__on[type] = null;
  } else if (old.__on) {
    for (const type of Object.keys(old.__on)) old.__on[type] = null;
  }
  // A textarea's text is its value once a person has typed; leave its children alone.
  if (old.tagName === 'TEXTAREA') return;
  patch(old, [...fresh.childNodes]);
}

/** Makes `parent`'s children look like `fresh` (an array of nodes, usually just built with h()). */
export function patch(parent, fresh) {
  const list = (Array.isArray(fresh) ? fresh : [fresh]).flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false)
    .map((n) => (typeof n === 'string' || typeof n === 'number' ? parent.ownerDocument.createTextNode(String(n)) : n));
  const olds = [...parent.childNodes];
  const keyed = new Map();
  for (const o of olds) { const k = keyOf(o); if (k && !keyed.has(k)) keyed.set(k, o); }
  const unkeyed = olds.filter((o) => !keyOf(o));
  const used = new Set();
  let u = 0;
  const result = [];
  for (const f of list) {
    const k = keyOf(f);
    let o = null;
    if (k) {
      o = keyed.get(k) || null;
      if (o && (used.has(o) || !sameKind(o, f))) o = null;
    } else {
      while (u < unkeyed.length && used.has(unkeyed[u])) u++;
      const cand = unkeyed[u];
      if (cand && sameKind(cand, f)) { o = cand; u++; }
    }
    if (o) {
      used.add(o);
      if (o.nodeType === 1) morphElement(o, f);
      else if (o.data !== f.data) o.data = f.data;
      result.push(o);
    } else {
      result.push(f);
    }
  }
  for (const o of olds) if (!used.has(o)) parent.removeChild(o);
  result.forEach((n, i) => {
    const cur = parent.childNodes[i];
    if (cur !== n) parent.insertBefore(n, cur || null);
  });
  return parent;
}

/**
 * Re-renders `container` with `build()` (which returns the new children) without moving the reader: keeps the
 * scroll position of `scroller` (default: the container) and, when the focused element had to be replaced, puts the
 * focus back on the element with the same key, without scrolling to it.
 */
export function rerender(container, build, scroller = container) {
  const doc = container.ownerDocument;
  const top = scroller?.scrollTop;
  const active = doc?.activeElement;
  const key = active && container.contains(active) ? keyOf(active) : null;
  patch(container, build());
  if (key && !container.contains(doc.activeElement)) {
    const sel = `[data-fk="${String(key).replace(/["\\]/g, '\\$&')}"]`;
    const again = container.querySelector(sel);
    again?.focus?.({ preventScroll: true });
  }
  if (scroller && typeof top === 'number' && scroller.scrollTop !== top) scroller.scrollTop = top;
  return container;
}

/** Binds h/s to one document so UI modules can write `const {h} = bind(document)`. */
export function bind(doc) {
  return {
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => s(doc, tag, attrs, ...children),
    clear,
    patch,
    rerender,
  };
}
