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
      if (typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected') el[key] = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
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

/** Binds h/s to one document so UI modules can write `const {h} = bind(document)`. */
export function bind(doc) {
  return {
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => s(doc, tag, attrs, ...children),
    clear,
  };
}
