// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// A deliberately small DOM for unit tests: enough for lib/dom.js and the list views. It has no HTML parser at all
// and `innerHTML` throws, so a test passes only if the code under test builds nodes and sets textContent.

class Node {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  appendChild(child) {
    if (child.nodeType === 11) { for (const c of [...child.childNodes]) this.appendChild(c); return child; }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = this.childNodes.indexOf(ref);
    child.parentNode = this;
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, child);
    return child;
  }
  removeChild(child) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    // Like a browser: removing the focused element (or its ancestor) drops the focus to the body.
    const doc = this.ownerDocument;
    if (doc && doc.activeElement) { for (let n = doc.activeElement; n; n = n.parentNode) if (n === child) { doc.activeElement = doc.body; break; } }
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  append(...nodes) { for (const n of nodes) this.appendChild(typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n); }
  get firstChild() { return this.childNodes[0] || null; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { this.childNodes = []; if (v !== '') this.appendChild(this.ownerDocument.createTextNode(String(v))); }
}

class Text extends Node {
  constructor(doc, data) { super(doc); this.nodeType = 3; this.data = String(data); }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

class Fragment extends Node {
  constructor(doc) { super(doc); this.nodeType = 11; }
}

class Element extends Node {
  constructor(doc, tag, ns) {
    super(doc);
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns || 'http://www.w3.org/1999/xhtml';
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.style = { setProperty: (k, v) => { this.style[k] = v; } };
    this.className = '';
    this.hidden = false;
    this.disabled = false; // like a browser's form controls: the property is always there
  }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener() {}
  focus() { this.ownerDocument.activeElement = this; }
  blur() {}
  select() {}
  setSelectionRange() {}
  scrollIntoView() {}
  matches() { return false; }
  contains(el) { for (let n = el; n; n = n.parentNode) if (n === this) return true; return false; }
  get classList() { const self = this; return { toggle(c, on) { const s = new Set(self.className.split(' ').filter(Boolean)); if (on) s.add(c); else s.delete(c); self.className = [...s].join(' '); }, add(c) { this.toggle(c, true); }, remove(c) { this.toggle(c, false); } }; }
  set innerHTML(_) { throw new Error('innerHTML is not allowed'); }
  get innerHTML() { throw new Error('innerHTML is not allowed'); }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML is not allowed'); }
  /** Supports `[attr="value"]` (data-* attributes read from dataset), `.class` and `tag.class`: all the views use. */
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const m = sel.match(/^\[([\w-]+)="((?:[^"\\]|\\.)*)"\]$/);
    const c = sel.match(/^([a-z]*)\.([\w-]+)$/);
    const attr = (el, k) => (k.startsWith('data-') ? el.dataset[k.slice(5).replace(/-([a-z])/g, (_, x) => x.toUpperCase())] ?? el.getAttribute(k) : el.getAttribute(k));
    const hit = (el) => (m ? attr(el, m[1]) === m[2].replace(/\\(.)/g, '$1')
      : c ? (!c[1] || el.tagName === c[1].toUpperCase()) && el.className.split(' ').includes(c[2]) : false);
    const out = [];
    const walk = (n) => { for (const ch of n.children) { if (hit(ch)) out.push(ch); walk(ch); } };
    walk(this);
    return out;
  }
  /** All descendant elements, for assertions. */
  all() { const out = []; const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } }; walk(this); return out; }
}

export function createDocument() {
  const doc = {
    activeElement: null,
    createElement: (tag) => new Element(doc, tag),
    createElementNS: (ns, tag) => new Element(doc, tag, ns),
    createTextNode: (data) => new Text(doc, data),
    createDocumentFragment: () => new Fragment(doc),
  };
  doc.body = new Element(doc, 'body');
  doc.byId = new Map();
  doc.make = (id, tag = 'div') => { const el = new Element(doc, tag); el.setAttribute('id', id); doc.byId.set(id, el); doc.body.appendChild(el); return el; };
  doc.getElementById = (id) => doc.byId.get(id) || null;
  return doc;
}
