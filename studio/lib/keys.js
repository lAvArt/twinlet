// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The studio's keyboard map (05-ux.md § Studio keys). `actionFor` is pure: event-like object in, action name out.
// `Q` is deliberately unbound: it belongs to Hyprland's close binding, and this is a browser window.
// Space (held), the arrows, Shift+arrows and Home on the focused map are handled by the map itself (studio/map/nav.js,
// ui/mapchrome.js); they are listed here for the Shortcuts sheet only.

export const KEYMAP = [
  { keys: 'Ctrl+K', action: 'palette', label: 'keys.palette' },
  { keys: '?', action: 'shortcuts', label: 'keys.shortcuts' },
  { keys: '/', action: 'filter', label: 'keys.filter' },
  { keys: '↑ ↓', action: 'move', label: 'keys.move' },
  { keys: 'Tab', action: 'focus', label: 'keys.focus' },
  { keys: '\\', action: 'rail', label: 'keys.rail' },
  { keys: 'I', action: 'inspector', label: 'keys.inspector' },
  { keys: 'D', action: 'devices', label: 'keys.devices' },
  { keys: 'F', action: 'fly', label: 'keys.fly' },
  { keys: '0', action: 'home', label: 'keys.home' },
  { keys: 'Ctrl+F', action: 'place-search', label: 'keys.place_search' },
  { keys: '+ −', action: 'zoom', label: 'keys.zoom' },
  { keys: 'O', action: 'nav-mode', label: 'keys.nav_mode' },
  { keys: 'Space', action: 'nav-hold', label: 'keys.nav_space' },
  { keys: '← → ↑ ↓', action: 'map-move', label: 'keys.map_arrows' },
  { keys: 'Shift+← → ↑ ↓', action: 'map-orbit', label: 'keys.map_orbit' },
  { keys: 'Home', action: 'map-home', label: 'keys.map_home' },
  { keys: 'R', action: 'rotate', label: 'keys.rotate' },
  { keys: 'N', action: 'north', label: 'keys.north' },
  { keys: 'T', action: 'tilt', label: 'keys.tilt' },
  { keys: 'A', action: 'fit-all', label: 'keys.fit_all' },
  { keys: '1 2 3', action: 'layers', label: 'keys.layers' },
  { keys: 'S', action: 'map-style', label: 'keys.map_style' },
  { keys: 'G', action: 'legend', label: 'keys.legend' },
  { keys: 'H', action: 'heat', label: 'keys.heat' },
  { keys: 'P', action: 'place', label: 'keys.place' },
  { keys: '[ ]', action: 'height', label: 'keys.height' },
  { keys: 'C', action: 'context', label: 'keys.context' },
  { keys: 'B', action: 'building', label: 'keys.building' },
  { keys: 'M', action: 'model', label: 'keys.model' },
  { keys: 'L', action: 'drawer:serial', label: 'keys.serial' },
  { keys: 'E', action: 'drawer:sketch', label: 'keys.sketch' },
  { keys: 'V', action: 'drawer:events', label: 'keys.events' },
  { keys: 'Ctrl+B', action: 'compile', label: 'keys.compile' },
  { keys: 'Ctrl+U', action: 'flash', label: 'keys.flash' },
  { keys: 'Ctrl+Z', action: 'undo', label: 'keys.undo' },
  { keys: 'Ctrl+Shift+Z', action: 'redo', label: 'keys.redo' },
  { keys: 'Esc', action: 'cancel', label: 'keys.cancel' },
  { keys: 'F1', action: 'about', label: 'keys.about' },
  { keys: 'Ctrl+M', action: 'mark', label: 'keys.mark' },
];

const PLAIN = {
  '?': 'shortcuts', '/': 'filter', f: 'fly', 0: 'home', '+': 'zoom-in', '=': 'zoom-in', '-': 'zoom-out',
  r: 'rotate', p: 'place', '[': 'lower', ']': 'raise', c: 'context', b: 'building', m: 'model',
  n: 'north', t: 'tilt', a: 'fit-all', o: 'nav-mode', 1: 'layer:buildings', 2: 'layer:contexts', 3: 'layer:labels', s: 'map-style', g: 'legend', h: 'heat',
  '\\': 'rail', i: 'inspector', d: 'devices', l: 'drawer:serial', e: 'drawer:sketch', v: 'drawer:events', ArrowUp: 'up', ArrowDown: 'down',
};

/**
 * @param {{key: string, ctrlKey?: boolean, metaKey?: boolean, shiftKey?: boolean, altKey?: boolean}} e
 * @param {{typing?: boolean}} ctx typing = focus is in a text field (only Esc, F1 and Ctrl+B/U/Z apply there)
 */
export function actionFor(e, ctx = {}) {
  const key = e.key;
  if (key === 'Escape') return 'cancel';
  if (key === 'F1') return 'about';
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && !e.altKey) {
    const k = String(key).toLowerCase();
    if (k === 'k') return 'palette';
    if (k === 'b') return 'compile';
    if (k === 'u') return 'flash';
    if (k === 'm' && !e.shiftKey) return 'mark';
    if (k === 'f' && !e.shiftKey) return 'place-search';
    if (k === 'z') return ctx.typing ? null : e.shiftKey ? 'redo' : 'undo';
    return null;
  }
  if (ctx.typing || e.altKey) return null;
  const plain = PLAIN[key] ?? PLAIN[String(key).toLowerCase()];
  return plain || null;
}

export function isTypingTarget(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'textarea' || el.isContentEditable) return true;
  if (tag === 'select') return true;
  if (tag === 'input') {
    const type = (el.type || 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(type);
  }
  return false;
}
