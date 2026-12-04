// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionFor, isTypingTarget } from '../lib/keys.js';

test('the studio key map (05-ux.md)', () => {
  const cases = {
    '?': 'shortcuts', '/': 'filter', f: 'fly', 0: 'home', '+': 'zoom-in', '-': 'zoom-out', r: 'rotate', p: 'place', '[': 'lower', ']': 'raise',
    c: 'context', b: 'building', m: 'model', l: 'drawer:serial', e: 'drawer:sketch', v: 'drawer:events', F1: 'about', Escape: 'cancel', P: 'place',
  };
  for (const [key, action] of Object.entries(cases)) assert.equal(actionFor({ key: String(key) }), action, key);
  assert.equal(actionFor({ key: 'b', ctrlKey: true }), 'compile');
  assert.equal(actionFor({ key: 'u', ctrlKey: true }), 'flash');
  // map toolbar equivalents
  const map = { n: 'north', t: 'tilt', a: 'fit-all', 1: 'layer:buildings', 2: 'layer:contexts', 3: 'layer:labels', s: 'map-style', g: 'legend', N: 'north' };
  for (const [key, action] of Object.entries(map)) assert.equal(actionFor({ key: String(key) }), action, key);
  assert.equal(actionFor({ key: 's', ctrlKey: true }), null, 'Ctrl+S stays the browser\'s');
  assert.equal(actionFor({ key: 'z', ctrlKey: true }), 'undo');
  assert.equal(actionFor({ key: 'Z', ctrlKey: true, shiftKey: true }), 'redo');
  assert.equal(actionFor({ key: 'm', ctrlKey: true }), 'mark', 'Ctrl+M marks a moment in the serial log');
  assert.equal(actionFor({ key: 'm', ctrlKey: true }, { typing: true }), 'mark', 'also while typing in the send box');
});

test('Q is left to Hyprland, and typing in a field never triggers single-letter keys', () => {
  assert.equal(actionFor({ key: 'q' }), null);
  assert.equal(actionFor({ key: 'p' }, { typing: true }), null);
  assert.equal(actionFor({ key: '/' }, { typing: true }), null);
  assert.equal(actionFor({ key: 'Escape' }, { typing: true }), 'cancel');
  assert.equal(actionFor({ key: 'b', ctrlKey: true }, { typing: true }), 'compile');
  assert.equal(actionFor({ key: 'z', ctrlKey: true }, { typing: true }), null, 'the editor keeps its own undo');
  assert.equal(actionFor({ key: 'p', altKey: true }), null);
});

test('what counts as typing', () => {
  assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isTypingTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isTypingTarget(null), false);
});

test('fourth pass: the palette, the rail and the inspector (11-studio-ia.md)', () => {
  assert.equal(actionFor({ key: 'k', ctrlKey: true }), 'palette');
  assert.equal(actionFor({ key: 'K', ctrlKey: true }, { typing: true }), 'palette', 'Ctrl+K works from a text field too');
  assert.equal(actionFor({ key: '\\' }), 'rail');
  assert.equal(actionFor({ key: 'i' }), 'inspector');
  assert.equal(actionFor({ key: 'i' }, { typing: true }), null);
});

test('tenth pass: O switches Pan and Orbit; the focused map keeps its own keys (listed, not global)', async () => {
  const { KEYMAP } = await import('../lib/keys.js');
  assert.equal(actionFor({ key: 'o' }), 'nav-mode');
  assert.equal(actionFor({ key: 'O' }), 'nav-mode');
  assert.equal(actionFor({ key: 'o' }, { typing: true }), null);
  assert.equal(actionFor({ key: 'Home' }), null, 'Home belongs to the focused map');
  assert.equal(actionFor({ key: ' ' }), null, 'Space is held on the map, not a studio action');
  for (const a of ['nav-mode', 'nav-hold', 'map-move', 'map-orbit', 'map-home']) assert.ok(KEYMAP.some((k) => k.action === a), a);
});
