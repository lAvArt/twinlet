// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// lib/dom.js patch/rerender: views repaint by patching the live DOM, so the nodes a person is using (scrolled box,
// focused control, typed text, open <details>) survive a repaint.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { h, patch, rerender } from '../lib/dom.js';
import { createDocument } from './fake-dom.js';

const rows = (doc, items) => items.map((x) => h(doc, 'li', { dataset: { fk: `row:${x.id}` }, class: ['row', x.on && 'on'] },
  h(doc, 'button', { type: 'button', dataset: { fk: `row:${x.id}:head` }, onclick: () => x.clicked.push(x.v) }, h(doc, 'span', { class: 'v', text: String(x.v) }))));

test('patch keeps the same nodes, updates text, classes and handlers in place', () => {
  const doc = createDocument();
  const ul = doc.make('list', 'ul');
  const clicked = [];
  patch(ul, rows(doc, [{ id: 'a', v: 1, clicked }, { id: 'b', v: 2, clicked }]));
  const [liA, liB] = ul.children;
  const headA = liA.children[0];
  patch(ul, rows(doc, [{ id: 'a', v: 10, on: true, clicked }, { id: 'b', v: 20, clicked }]));
  assert.equal(ul.children[0], liA, 'row a kept');
  assert.equal(ul.children[1], liB, 'row b kept');
  assert.equal(liA.children[0], headA, 'button kept');
  assert.equal(liA.textContent, '10');
  assert.equal(liA.className, 'row on');
  // The kept button now runs the fresh handler (with the fresh value).
  for (const fn of headA.listeners.get('click')) fn({});
  assert.deepEqual(clicked, [10]);
});

test('patch reorders keyed rows, adds and removes without touching the others', () => {
  const doc = createDocument();
  const ul = doc.make('list', 'ul');
  const c = [];
  patch(ul, rows(doc, [{ id: 'a', v: 1, clicked: c }, { id: 'b', v: 2, clicked: c }, { id: 'c', v: 3, clicked: c }]));
  const b = ul.children[1];
  patch(ul, rows(doc, [{ id: 'b', v: 2, clicked: c }, { id: 'd', v: 4, clicked: c }, { id: 'a', v: 1, clicked: c }]));
  assert.deepEqual(ul.children.map((li) => li.dataset.fk), ['row:b', 'row:d', 'row:a']);
  assert.equal(ul.children[0], b);
});

test('patch leaves typed text, open <details> and unset styles alone', () => {
  const doc = createDocument();
  const box = doc.make('box');
  const build = () => [h(doc, 'input', { type: 'text', dataset: { fk: 'q' } }), h(doc, 'details', { dataset: { fk: 'more' } }, h(doc, 'summary', { text: 'More' }))];
  patch(box, build());
  const [input, details] = box.children;
  input.value = 'aurora';
  details.setAttribute('open', '');
  input.setAttribute('style', 'width: 40px');
  patch(box, build());
  assert.equal(box.children[0], input);
  assert.equal(input.value, 'aurora');
  assert.equal(details.getAttribute('open'), '');
  assert.equal(input.getAttribute('style'), 'width: 40px');
  // data-live opts a control in: its value follows the fresh one.
  const sw = () => [h(doc, 'input', { type: 'checkbox', dataset: { fk: 'q', live: '1' }, checked: true })];
  patch(box, sw());
  assert.equal(box.children[0].checked, true);
});

test('rerender keeps the scroll position and the focus', () => {
  const doc = createDocument();
  const ul = doc.make('list', 'ul');
  const c = [];
  rerender(ul, () => rows(doc, [{ id: 'a', v: 1, clicked: c }, { id: 'b', v: 2, clicked: c }]));
  ul.scrollTop = 120;
  const head = ul.children[1].children[0];
  head.focus();
  rerender(ul, () => rows(doc, [{ id: 'a', v: 5, clicked: c }, { id: 'b', v: 6, clicked: c }]));
  assert.equal(ul.scrollTop, 120);
  assert.equal(doc.activeElement, head);
  // Even when the focused node has to be replaced (different tag), the focus comes back to the same key.
  rerender(ul, () => [h(doc, 'li', { dataset: { fk: 'row:b' } }, h(doc, 'a', { dataset: { fk: 'row:b:head' }, text: 'x' }))]);
  assert.equal(doc.activeElement?.dataset?.fk, 'row:b:head');
  assert.equal(ul.scrollTop, 120);
});
