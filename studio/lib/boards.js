// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The board catalogue for the board picker (docs/design/11-studio-ia.md § 12.7). The daemon's catalogue
// (crates/twinlet-serial/data/boards.json, 473 boards) has no control-API method yet (request D8), so the studio
// ships a slim copy, `studio/catalogue/boards.json`, made by `studio/tools/boards-data.mjs` with `slimCatalogue` and
// kept equal to the source by test/boards.test.js. Pure: catalogue and port objects in, plain objects out.

import { familyOf as platformFamily } from './devsummary.js';

export { deviceFamily } from './devsummary.js';

/** Board families for chips and the manager's Board filter, in the order they are shown. */
export const FAMILIES = ['esp32', 'esp8266', 'avr', 'megaavr', 'samd', 'rp2040', 'renesas', 'nrf52'];
/** Families a device can be in besides the catalogue's: a Linux board, or no board known. */
export const EXTRA_FAMILIES = ['linux', 'unknown'];

const CHIP_FAMILY = {
  esp32: 'esp32', esp32s2: 'esp32', esp32s3: 'esp32', esp32c2: 'esp32', esp32c3: 'esp32', esp32c5: 'esp32', esp32c6: 'esp32',
  esp32c61: 'esp32', esp32h2: 'esp32', esp32p4: 'esp32', esp8266: 'esp8266', esp8285: 'esp8266', atmega328p: 'avr',
  atmega2560: 'avr', atmega32u4: 'avr', atmega4809: 'megaavr', samd21: 'samd', ra4m1: 'renesas', rp2040: 'rp2040',
  rp2350: 'rp2040', nrf52840: 'nrf52',
};
/** The catalogue's family of a chip id ('esp32c6' → 'esp32'), or null. */
export function chipFamily(chip) {
  return CHIP_FAMILY[String(chip || '').toLowerCase()] || null;
}

/** The family of an FQBN: from the catalogue's chip when the board is known, else from its platform part. */
export function familyOf(fqbn, catalogue = null) {
  const b = catalogue ? boardByFqbn(catalogue, fqbn) : null;
  return (b && chipFamily(b.chip)) || platformFamily(fqbn);
}

/** The slim copy the studio ships: no download addresses, only what the picker shows and matches on. */
export function slimCatalogue(src) {
  const chips = (src.chips || []).map((c) => ({ id: c.id, name: c.name, family: chipFamily(c.id) || 'other', default_fqbn: c.default_fqbn || null }));
  const boards = (src.boards || []).filter((b) => b && typeof b.fqbn === 'string').map((b) => ({
    fqbn: b.fqbn, name: String(b.name || b.fqbn), chip: b.chip || null, usb: Array.isArray(b.usb) ? b.usb.map((u) => String(u).toLowerCase()) : [], native_usb: !!b.native_usb,
  }));
  return { source: 'crates/twinlet-serial/data/boards.json', revision: src.revision ?? null, updated: src.updated ?? null, chips, boards };
}

const indexes = new WeakMap();
function index(cat) {
  let ix = indexes.get(cat);
  if (!ix) {
    ix = { byFqbn: new Map(), byUsb: new Map() };
    for (const b of cat?.boards || []) {
      ix.byFqbn.set(b.fqbn, b);
      for (const u of b.usb || []) { if (!ix.byUsb.has(u)) ix.byUsb.set(u, []); ix.byUsb.get(u).push(b); }
    }
    indexes.set(cat, ix);
  }
  return ix;
}

export function boardByFqbn(cat, fqbn) {
  return cat ? index(cat).byFqbn.get(String(fqbn || '')) || null : null;
}

/** A board's display name: the catalogue's, else the FQBN's last part. */
export function boardName(cat, fqbn) {
  const b = boardByFqbn(cat, fqbn);
  if (b) return b.name;
  const f = String(fqbn || '');
  return f ? f.split(':').pop() : '';
}

/** The chip's display name ('esp32c6' → 'ESP32-C6'). */
export function chipName(cat, chip) {
  const c = (cat?.chips || []).find((x) => x.id === chip);
  return c ? c.name : String(chip || '').toUpperCase();
}

/** The chips of one family, in catalogue order, with how many boards each has. */
export function familyChips(cat, family) {
  const counts = new Map();
  for (const b of cat?.boards || []) if (chipFamily(b.chip) === family) counts.set(b.chip, (counts.get(b.chip) || 0) + 1);
  return (cat?.chips || []).filter((c) => counts.has(c.id)).map((c) => ({ id: c.id, name: c.name, count: counts.get(c.id) }));
}

/** How many boards per family (for the chips' counts). */
export function familyCounts(cat) {
  const out = {};
  for (const f of FAMILIES) out[f] = 0;
  for (const b of cat?.boards || []) { const f = chipFamily(b.chip); if (f) out[f] = (out[f] || 0) + 1; }
  return out;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[\s_\-:./()[\]]+/g, '');

/**
 * Boards matching a search and the chosen family / chip, best first: exact name or FQBN, then the start of the
 * name, then anywhere; the board's chip default (the "Dev Module") before the others with the same score.
 * Each word of the query must match (name, FQBN, chip name or USB id).
 */
export function searchBoards(cat, { query = '', family = null, chip = null, limit = 200 } = {}) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const defaults = new Set((cat?.chips || []).map((c) => c.default_fqbn).filter(Boolean));
  const out = [];
  for (const b of cat?.boards || []) {
    if (family && chipFamily(b.chip) !== family) continue;
    if (chip && b.chip !== chip) continue;
    const hay = `${b.name} ${b.fqbn} ${chipName(cat, b.chip)} ${(b.usb || []).join(' ')}`.toLowerCase();
    const hayN = norm(hay);
    if (!words.every((w) => hay.includes(w) || hayN.includes(norm(w)))) continue;
    const q = words.join(' ');
    const n = b.name.toLowerCase();
    let score = 0;
    if (q && (n === q || b.fqbn.toLowerCase() === q)) score = 3;
    else if (q && n.startsWith(q)) score = 2;
    else if (q) score = 1;
    out.push({ b, score: score + (defaults.has(b.fqbn) ? 0.5 : 0) });
  }
  out.sort((x, y) => y.score - x.score || x.b.name.localeCompare(y.b.name));
  return out.slice(0, limit).map((x) => x.b);
}

/**
 * What the picker shows first for a device: the board chosen for its port or the device's own board, then the port's
 * candidates (best first, with why), each once. `ambiguous` says the USB id fits several chips ("Which board?"),
 * `usb` is that id. Candidates the catalogue does not know are kept with their own names.
 */
export function likelyBoards(cat, { device = null, port = null } = {}) {
  const out = [];
  const seen = new Set();
  const add = (fqbn, why, likely) => {
    if (!fqbn || seen.has(fqbn)) return;
    seen.add(fqbn);
    const b = boardByFqbn(cat, fqbn);
    out.push({ fqbn, name: b?.name || why?.name || boardName(cat, fqbn), chip: b?.chip || null, why: why?.why || '', likely: !!likely, current: false });
  };
  const current = (typeof port?.board === 'string' && port.board) || (typeof device?.board === 'string' && device.board) || null;
  if (current) { add(current, null, false); out[0].current = true; }
  const cands = Array.isArray(port?.candidates) ? port.candidates : [];
  cands.forEach((c, i) => add(c?.fqbn, c, i === 0));
  const usb = port?.usb?.vid && port?.usb?.pid ? `${String(port.usb.vid).toLowerCase()}:${String(port.usb.pid).toLowerCase()}` : null;
  const chips = new Set(cands.map((c) => boardByFqbn(cat, c?.fqbn)?.chip).filter(Boolean));
  return { list: out, ambiguous: cands.length > 1, chips: [...chips].map((c) => chipName(cat, c)), usb };
}

/** True when a board talks over the chip's own USB, so the baud rate is ignored (ESP32-S3/C3/C6, RP2040, Leonardo). */
export function ignoresBaud(cat, fqbn, port = null) {
  if (port && port.native_usb === true) return true;
  const b = boardByFqbn(cat, fqbn);
  return !!b?.native_usb;
}

/** Loads the shipped catalogue; a failure gives an empty one (the picker then offers the port's candidates only). */
export async function loadCatalogue(fetchFn) {
  try {
    const r = await fetchFn('catalogue/boards.json');
    if (r?.ok) {
      const cat = await r.json();
      if (cat && Array.isArray(cat.boards)) return cat;
    }
  } catch { /* offline or missing: the empty catalogue below */ }
  return { revision: null, chips: [], boards: [] };
}
