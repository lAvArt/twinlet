// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The device manager's logic (docs/design/11-studio-ia.md § 12): table rows, search, filter chips, sorting,
// grouping, the window of rows a virtualised table draws, row selection, and the Settings form (its model, plain-word
// validation, what changed, and the calls a Save makes), one device's settings as a JSON file, duplicates and the
// re-enumerated port. Pure: plain objects in, plain objects out; the words come from i18n in the views.

import { CONN_STATES } from './connection.js';
import { boardLabel, connectionOf, DEFAULT_BAUD_RATE, deviceFamily, intervalText, MAX_BAUD, MIN_BAUD, validBaud } from './devsummary.js';

// ---------------------------------------------------------------------------------------------------------------
// Columns

/** Every column; `def` = shown by default, `compact` = also shown by default in a narrow window, `fixed` = always. */
export const COLUMNS = [
  { id: 'status', def: true, compact: true },
  { id: 'name', def: true, compact: true, fixed: true },
  { id: 'kind', def: true, compact: false },
  { id: 'board', def: true, compact: true },
  { id: 'connection', def: true, compact: true },
  { id: 'firmware', def: false, compact: false },
  { id: 'seen', def: true, compact: false },
  { id: 'contexts', def: true, compact: true },
  { id: 'tags', def: false, compact: false },
  { id: 'id', def: false, compact: false },
];
export const SORTABLE = ['status', 'name', 'kind', 'board', 'connection', 'firmware', 'seen', 'contexts', 'tags', 'id'];
/** Below this width of the table itself (not the window) the compact columns are the default. */
export const COMPACT_BELOW = 1000;

/** The columns to show: the remembered choice (ids) if any, else the defaults for this width; Name always. */
export function visibleColumns(chosen, width = 1200) {
  const want = Array.isArray(chosen) && chosen.length ? new Set(chosen) : null;
  return COLUMNS.filter((c) => c.fixed || (want ? want.has(c.id) : width < COMPACT_BELOW ? c.compact : c.def)).map((c) => c.id);
}

// ---------------------------------------------------------------------------------------------------------------
// Rows

/** How urgent a state is for sorting (higher first); an alert (a triggered rule) goes above all of them. */
export const STATE_RANK = {
  busy: 70, denied: 70, silent: 60, printing: 50, pending: 45, connecting: 40, restarting: 30, flashing: 30, plugged: 20,
  online: 10, simulated: 10, offline: 0, unplugged: 0, never_seen: 0,
};
export const STATE_GLYPH = { ...Object.fromEntries(Object.entries(CONN_STATES).map(([k, v]) => [k, v.glyph])), pending: '!', simulated: '◍', never_seen: '◌' };

/**
 * One table row. env: { conn (lib/connection.js deviceConnection, or null), alert (a rule about it is triggered),
 * contexts [{id, name, via}], ports (SerialPort list), catalogueName(fqbn) (optional) }.
 */
export function managerRow(device, env = {}) {
  const d = device || {};
  const pending = d.status === 'pending';
  let state;
  if (pending) state = 'pending';
  else if (env.conn && d.transport?.type === 'serial') state = env.conn.state;
  else if (env.conn && env.conn.state === 'online') state = 'online';
  else if (d.simulated) state = d.status === 'online' ? 'simulated' : 'offline';
  else state = ['online', 'offline', 'never_seen'].includes(d.status) ? d.status : 'never_seen';
  const conn = connectionOf(d, env.ports || []);
  const board = typeof d.board === 'string' && d.board ? d.board : null;
  const fw = d.firmware ? `${d.firmware.name || ''} ${d.firmware.ver || ''}`.trim() : '';
  const contexts = Array.isArray(env.contexts) ? env.contexts : [];
  return {
    id: d.id, name: d.name || d.id, simulated: !!d.simulated, pending, status: d.status, state,
    rank: (env.alert ? 1000 : 0) + (STATE_RANK[state] ?? 0), alert: !!env.alert,
    online: d.status === 'online' || state === 'online' || state === 'printing',
    kind: d.simulated ? 'sim' : ['arduino', 'linux', 'other'].includes(d.kind) ? d.kind : 'other',
    board, boardName: board ? (env.catalogueName?.(board) || boardLabel(board)) : '', ambiguous: !board && !!env.ambiguous,
    family: deviceFamily(d), conn,
    connSort: `${conn.type}:${conn.portName || conn.address || conn.target}`,
    firmware: fw, seen: Number.isFinite(d.last_seen) ? d.last_seen : null,
    contexts, tags: Array.isArray(d.tags) ? d.tags : [], notes: typeof d.notes === 'string' ? d.notes : '',
    interval: d.interval_ms ?? null,
  };
}

/** Words a search matches: name, id, board name and FQBN, port, address, SSH target, tags, notes, firmware. */
export function rowText(row) {
  return [row.name, row.id, row.boardName, row.board, row.conn?.port, row.conn?.address, row.conn?.target, row.firmware, ...(row.tags || []), row.notes]
    .filter(Boolean).join(' ').toLowerCase();
}

// ---------------------------------------------------------------------------------------------------------------
// Filters

export const STATUS_CHIPS = ['all', 'online', 'offline', 'alerts', 'pending'];
export const KIND_IDS = ['arduino', 'linux', 'other', 'sim'];

/** Does a row pass the status chip? alerts = a triggered rule, or a board that is silent, busy or refused access. */
export function statusMatches(chip, row) {
  if (chip === 'online') return row.online && !row.pending;
  if (chip === 'offline') return !row.online && !row.pending;
  if (chip === 'alerts') return row.alert || ['silent', 'busy', 'denied'].includes(row.state);
  if (chip === 'pending') return row.pending;
  return true;
}

/**
 * f: { q, status ('all'…), origin ('all' | 'real' | 'sim'), kinds [], contexts [] ('' = in no context), families [] }.
 * Inside one list the choices widen the result (or); across them they narrow it (and).
 */
export function filterRows(rows, f = {}) {
  const q = String(f.q || '').trim().toLowerCase();
  const words = q ? q.split(/\s+/) : [];
  const kinds = new Set(f.kinds || []);
  const ctxs = new Set(f.contexts || []);
  const fams = new Set(f.families || []);
  return rows.filter((r) => {
    if (!statusMatches(f.status || 'all', r)) return false;
    if (f.origin === 'real' && r.simulated) return false;
    if (f.origin === 'sim' && !r.simulated) return false;
    if (kinds.size && !kinds.has(r.kind)) return false;
    if (fams.size && !fams.has(r.family)) return false;
    if (ctxs.size) {
      const ids = r.contexts.map((c) => c.id);
      if (!(ids.some((id) => ctxs.has(id)) || (ctxs.has('') && ids.length === 0))) return false;
    }
    if (words.length) { const text = rowText(r); if (!words.every((w) => text.includes(w))) return false; }
    return true;
  });
}

/** How many rows each chip would show, with the other filters as they are (for the chips' counts). */
export function chipCounts(rows, f = {}) {
  const base = filterRows(rows, { ...f, status: 'all', origin: 'all' });
  const out = {};
  for (const s of STATUS_CHIPS) out[s] = base.filter((r) => statusMatches(s, r) && (f.origin === 'real' ? !r.simulated : f.origin === 'sim' ? r.simulated : true)).length;
  const byStatus = base.filter((r) => statusMatches(f.status || 'all', r));
  out.real = byStatus.filter((r) => !r.simulated).length;
  out.sim = byStatus.filter((r) => r.simulated).length;
  return out;
}

/** True when any filter narrows the list (for "Clear filters"). */
export function filtersActive(f = {}) {
  return !!(String(f.q || '').trim() || (f.status && f.status !== 'all') || (f.origin && f.origin !== 'all') || (f.kinds || []).length || (f.contexts || []).length || (f.families || []).length);
}

// ---------------------------------------------------------------------------------------------------------------
// Sorting and grouping

const cmpText = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
const SORT_KEYS = {
  status: (a, b) => b.rank - a.rank,
  name: (a, b) => cmpText(a.name, b.name),
  kind: (a, b) => KIND_IDS.indexOf(a.kind) - KIND_IDS.indexOf(b.kind),
  board: (a, b) => (!a.boardName - !b.boardName) || cmpText(a.boardName, b.boardName),
  connection: (a, b) => cmpText(a.connSort, b.connSort),
  firmware: (a, b) => (!a.firmware - !b.firmware) || cmpText(a.firmware, b.firmware),
  seen: (a, b) => (b.seen ?? -Infinity) - (a.seen ?? -Infinity),
  contexts: (a, b) => (b.contexts.length - a.contexts.length) || cmpText(a.contexts[0]?.name, b.contexts[0]?.name),
  tags: (a, b) => (!a.tags.length - !b.tags.length) || cmpText(a.tags.join(','), b.tags.join(',')),
  id: (a, b) => cmpText(a.id, b.id),
};

/**
 * Sorted copy. `dir` 'asc' means the natural order of the column (most urgent status first, newest seen first, A→Z);
 * 'desc' reverses it. Ties: name, then id, so the order never jumps between repaints.
 */
export function sortRows(rows, key = 'status', dir = 'asc') {
  const by = SORT_KEYS[key] || SORT_KEYS.status;
  const sign = dir === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => sign * by(a, b) || cmpText(a.name, b.name) || cmpText(a.id, b.id));
}

export const GROUPS = ['none', 'context', 'kind', 'connection'];
const CONN_ORDER = ['usb', 'lan', 'ssh', 'sim', 'none'];

/**
 * Groups for the table: [{key, kind: 'context'|'kind'|'connection', id, rows}]. A device in two contexts is in both
 * groups; devices in none go last (id ''). Groups keep the rows' order. 'none' gives one group with every row.
 */
export function groupRows(rows, by = 'none', contexts = []) {
  if (!GROUPS.includes(by) || by === 'none') return [{ key: 'all', kind: 'none', id: '', rows }];
  const map = new Map();
  const put = (id, r) => { if (!map.has(id)) map.set(id, []); map.get(id).push(r); };
  for (const r of rows) {
    if (by === 'context') { if (r.contexts.length) for (const c of r.contexts) put(c.id, r); else put('', r); }
    else if (by === 'kind') put(r.kind, r);
    else put(r.conn?.type || 'none', r);
  }
  let order;
  if (by === 'context') {
    const names = new Map((contexts || []).map((c) => [c.id, c.name || c.id]));
    for (const r of rows) for (const c of r.contexts) if (!names.has(c.id)) names.set(c.id, c.name || c.id);
    order = [...map.keys()].filter((k) => k !== '').sort((a, b) => cmpText(names.get(a), names.get(b)));
    if (map.has('')) order.push('');
    return order.map((id) => ({ key: `context:${id}`, kind: 'context', id, name: id ? names.get(id) : '', rows: map.get(id) }));
  }
  order = (by === 'kind' ? KIND_IDS : CONN_ORDER).filter((k) => map.has(k));
  return order.map((id) => ({ key: `${by}:${id}`, kind: by, id, rows: map.get(id) }));
}

/**
 * The table's items in order: group headers (unless ungrouped) and rows; the rows of a folded group are left out.
 * Every item has a stable key: `g:<group key>` or `r:<group key>:<id>` (a device in two groups is two items).
 */
export function flattenGroups(groups, folded = new Set()) {
  const out = [];
  const single = groups.length === 1 && groups[0].kind === 'none';
  for (const g of groups) {
    if (!single) out.push({ type: 'group', key: `g:${g.key}`, group: g, count: g.rows.length, folded: folded.has(g.key) });
    if (!single && folded.has(g.key)) continue;
    for (const r of g.rows) out.push({ type: 'row', key: single ? `r:${r.id}` : `r:${g.key}:${r.id}`, row: r, group: g.key });
  }
  return out;
}

/** Over this many items the table draws only the rows in view. */
export const VIRTUAL_ABOVE = 200;
export const ROW_H = 32;

/**
 * Which items a virtualised table draws: [start, end) with `overscan` items above and below the view, and the
 * spacer heights before and after them. Fewer than VIRTUAL_ABOVE items: everything.
 */
export function windowOf(total, scrollTop, viewH, rowH = ROW_H, overscan = 8, threshold = VIRTUAL_ABOVE) {
  if (total <= threshold) return { start: 0, end: total, padTop: 0, padBottom: 0, virtual: false };
  const first = Math.max(0, Math.floor(Math.max(0, scrollTop) / rowH) - overscan);
  const shown = Math.ceil(Math.max(0, viewH) / rowH) + 2 * overscan;
  const start = Math.min(first, Math.max(0, total - shown));
  const end = Math.min(total, start + shown);
  return { start, end, padTop: start * rowH, padBottom: (total - end) * rowH, virtual: true };
}

/** The scrollTop that brings item `index` into view (unchanged when it already is). */
export function scrollToShow(index, scrollTop, viewH, rowH = ROW_H, headH = 0) {
  const top = index * rowH;
  const bottom = top + rowH;
  if (top < scrollTop) return Math.max(0, top);
  if (bottom > scrollTop + viewH - headH) return Math.max(0, bottom - viewH + headH);
  return scrollTop;
}

// ---------------------------------------------------------------------------------------------------------------
// Selection

/** The ids from `anchor` to `id` in the table's order (inclusive); just [id] when the anchor is not shown. */
export function rangeIds(order, anchor, id) {
  const a = order.indexOf(anchor);
  const b = order.indexOf(id);
  if (a < 0 || b < 0) return [id];
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return order.slice(lo, hi + 1);
}

/** Keeps only the checked ids that still exist (a removed device leaves the selection). */
export function pruneSelection(selected, ids) {
  const keep = new Set(ids);
  return new Set([...selected].filter((id) => keep.has(id)));
}

// ---------------------------------------------------------------------------------------------------------------
// Tags

export const MAX_TAGS = 16;
export const MAX_TAG_LEN = 24;

/** "bench, lights  desk" → ['bench', 'lights', 'desk'] (commas or spaces; duplicates dropped; order kept). */
export function parseTags(text) {
  const out = [];
  for (const t of String(text || '').split(/[,\s]+/)) { const x = t.trim(); if (x && !out.includes(x)) out.push(x); }
  return out;
}

/** The bulk Tags action on one device: add, then remove; at most MAX_TAGS kept. */
export function applyTags(tags, add = [], remove = []) {
  const drop = new Set(remove);
  const out = [];
  for (const t of [...(tags || []), ...add]) if (!drop.has(t) && !out.includes(t)) out.push(t);
  return out.slice(0, MAX_TAGS);
}

// ---------------------------------------------------------------------------------------------------------------
// Settings

export const LINE_ENDINGS = ['none', 'lf', 'cr', 'crlf'];
export const PROTOCOLS = ['tlp', 'kv', 'auto'];
export const INTERVAL_PRESETS = [1000, 2000, 5000, 10000, 30000, 60000, 300000];
export const KINDS = ['arduino', 'linux', 'other', 'sim'];

/** What a field needs to take effect, in words the form shows beside it (i18n `dm.apply.<x>`). */
export const FIELD_APPLY = {
  name: 'now', board: 'now', tags: 'now', notes: 'now', interval_ms: 'device', contexts: 'now', height_m: 'now',
  port: 'reopen', baud: 'reopen', line_ending: 'browser', timestamps: 'browser', auto_open: 'config', reset_on_open: 'approval',
  target: 'reconnect', sim_interval_ms: 'now', sim_metrics: 'now', kind: 'next', protocol: 'next', serial_format: 'next', encoding: 'next',
};

/** Per-device preferences kept in this browser until the daemon keeps them (requests D4, D5). */
export const PREFS_KEY = 'twinlet.devices.prefs';
export const PREF_DEFAULTS = { line_ending: 'lf', auto_open: false, reset_on_open: false, timestamps: true };

export function readPrefs(raw) {
  let v = null;
  try { v = JSON.parse(raw || 'null'); } catch { v = null; }
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const [id, p] of Object.entries(v)) {
    if (!p || typeof p !== 'object') continue;
    const q = {};
    if (LINE_ENDINGS.includes(p.line_ending)) q.line_ending = p.line_ending;
    for (const k of ['auto_open', 'reset_on_open', 'timestamps']) if (typeof p[k] === 'boolean') q[k] = p[k];
    out[id] = q;
  }
  return out;
}

export function prefsFor(prefs, id) {
  return { ...PREF_DEFAULTS, ...((prefs && prefs[id]) || {}) };
}

/** The signal fields the form offers per kind (the rest of a spec is kept as it is). */
export const SIGNAL_FIELDS = {
  const: ['value'], sine: ['min', 'max', 'period_s'], ramp: ['from', 'to', 'period_s'], square: ['low', 'high', 'period_s'],
  walk: ['start', 'step', 'min', 'max'], noise: ['mean', 'sd'], steps: ['dwell_s'], state: ['key'], replay: [], sum: [], clamp: ['min', 'max'],
};

/**
 * The form's model of a device: what Save compares against and what the fields show.
 * opts: { prefs (prefsFor), sim (Sim or null), contexts [{context_id|id, via}] }
 */
export function settingsFrom(device, opts = {}) {
  const d = device || {};
  const tr = d.transport || {};
  const p = { ...PREF_DEFAULTS, ...(opts.prefs || {}) };
  const spec = opts.sim?.spec || null;
  return {
    id: d.id || '', name: d.name || '', kind: d.simulated ? 'sim' : d.kind || 'other', board: d.board || '',
    tags: Array.isArray(d.tags) ? [...d.tags] : [], notes: d.notes || '', interval_ms: d.interval_ms ?? 5000,
    contexts: (opts.contexts || []).filter((m) => (m.via || 'assigned') === 'assigned').map((m) => m.context_id || m.id).sort(),
    placed: !!d.position, height_m: d.position ? d.position.height_m ?? 0 : null,
    transport: tr.type || (d.simulated ? 'sim' : 'none'),
    port: tr.type === 'serial' ? tr.port || '' : '', usb: tr.type === 'serial' ? tr.usb || null : null,
    baud: tr.type === 'serial' ? (typeof tr.baud === 'number' ? tr.baud : DEFAULT_BAUD_RATE) : DEFAULT_BAUD_RATE,
    target: tr.type === 'ssh' ? tr.target || '' : '', peer: tr.type === 'tcp' ? tr.peer || '' : '',
    protocol: d.bridge ? (d.bridge.format === 'auto' ? 'auto' : 'kv') : 'tlp',
    line_ending: p.line_ending, auto_open: p.auto_open, reset_on_open: p.reset_on_open, timestamps: p.timestamps,
    sim_interval_ms: spec ? spec.interval_ms ?? 2000 : null,
    sim_metrics: spec ? (spec.metrics || []).map((m) => ({ key: m.key, unit: m.unit || '', signal: { ...(m.signal || { kind: 'const' }) } })) : [],
  };
}

/** The kinds the form can switch a signal to, and their starting numbers (from the old signal's range when it had one). */
export const SIGNAL_KINDS = ['const', 'sine', 'ramp', 'square', 'walk', 'noise'];
export function signalDefaults(kind, from = {}) {
  const lo = Number.isFinite(from.min) ? from.min : Number.isFinite(from.from) ? from.from : Number.isFinite(from.low) ? from.low : 0;
  const hi = Number.isFinite(from.max) ? from.max : Number.isFinite(from.to) ? from.to : Number.isFinite(from.high) ? from.high : 100;
  const period = Number.isFinite(from.period_s) ? from.period_s : 60;
  switch (kind) {
    case 'const': return { kind, value: typeof from.value === 'number' ? from.value : lo };
    case 'sine': return { kind, min: lo, max: hi, period_s: period };
    case 'ramp': return { kind, from: lo, to: hi, period_s: period };
    case 'square': return { kind, low: lo, high: hi, period_s: period };
    case 'walk': return { kind, start: (lo + hi) / 2, step: Math.max(0.1, Math.abs(hi - lo) / 50), min: lo, max: hi };
    case 'noise': return { kind, mean: (lo + hi) / 2, sd: Math.max(0.1, Math.abs(hi - lo) / 10) };
    default: return { kind };
  }
}

const EDITABLE = ['name', 'board', 'tags', 'notes', 'interval_ms', 'contexts', 'height_m', 'port', 'baud', 'line_ending', 'auto_open', 'reset_on_open', 'timestamps', 'target', 'sim_interval_ms', 'sim_metrics'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The fields whose value in the draft differs from the saved one (tags and contexts compare as sets). */
export function settingsDiff(base, draft) {
  const out = [];
  for (const k of EDITABLE) {
    let a = base?.[k];
    let b = draft?.[k];
    if (k === 'tags' || k === 'contexts') { a = [...(a || [])].sort(); b = [...(b || [])].sort(); }
    if (k === 'port') { if ((a || '') !== (b || '')) out.push(k); continue; }
    if (!same(a ?? null, b ?? null)) out.push(k);
  }
  return out;
}

const SSH_TARGET = /^([A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._-]*(:\d{1,5})?$/;

/** Plain-word problems per field (i18n keys `dm.err.*`); an empty object means the draft can be saved. */
export function validateSettings(draft) {
  const e = {};
  const d = draft || {};
  const name = String(d.name ?? '').trim();
  if (!name) e.name = 'dm.err.name_needed';
  else if (name.length > 60) e.name = 'dm.err.name_long';
  const tags = d.tags || [];
  if (tags.length > MAX_TAGS || tags.some((t) => !t || String(t).length > MAX_TAG_LEN || /[,\s]/.test(String(t)))) e.tags = 'dm.err.tags';
  if (String(d.notes || '').length > 500) e.notes = 'dm.err.notes_long';
  if (d.kind !== 'sim' && (!Number.isInteger(d.interval_ms) || d.interval_ms < 100 || d.interval_ms > 86400000)) e.interval_ms = 'dm.err.interval';
  if (d.transport === 'serial') {
    if (!validBaud(d.baud)) e.baud = 'dm.err.baud';
    if (!String(d.port || '').startsWith('/dev/')) e.port = 'dm.err.port';
  }
  if (d.transport === 'ssh' && !SSH_TARGET.test(String(d.target || '').trim())) e.target = 'dm.err.target';
  if (d.placed && (typeof d.height_m !== 'number' || !Number.isFinite(d.height_m) || d.height_m < 0 || d.height_m > 1000)) e.height_m = 'dm.err.height';
  if (d.kind === 'sim' && d.sim_interval_ms !== null && (!Number.isInteger(d.sim_interval_ms) || d.sim_interval_ms < 100 || d.sim_interval_ms > 86400000)) e.sim_interval_ms = 'dm.err.interval';
  if (d.kind === 'sim' && (d.sim_metrics || []).some((m) => (SIGNAL_FIELDS[m.signal?.kind] || []).some((k) => k !== 'key' && k in (m.signal || {}) && k !== 'value' && (typeof m.signal[k] !== 'number' || !Number.isFinite(m.signal[k]))))) e.sim_metrics = 'dm.err.signal';
  return e;
}

/**
 * The calls a Save makes for the changed fields, in order (`settingsDiff(base, draft)` decides which):
 *   update  device.update params (name, board, tags, notes, interval_ms, transport) or null
 *   setBoard serial.set_board {port, fqbn} when the board changed and the device's port is plugged in
 *   assign / unassign  context ids to add the device to / take it out of
 *   place   device.place params when the height changed on a placed device
 *   prefs   the browser preferences to keep (line ending, auto open, reset on open, timestamps) or null
 *   sim     sim.update {sim_id, spec} when the simulator's interval or signals changed
 *   reopen  {port, baud} when the speed changed and the port is open (the speed changes in place; nothing written)
 * opts: { device, sim (Sim), portPresent (bool), portOpen (bool), usbFor(port) → UsbId for a newly chosen port }
 */
export function settingsPlan(base, draft, opts = {}) {
  const changed = new Set(settingsDiff(base, draft));
  const device = opts.device || {};
  const plan = { update: null, setBoard: null, assign: [], unassign: [], place: null, prefs: null, sim: null, reopen: null, changed: [...changed] };
  const upd = {};
  if (changed.has('name')) upd.name = String(draft.name).trim();
  if (changed.has('board')) upd.board = draft.board;
  if (changed.has('tags')) upd.tags = [...draft.tags];
  if (changed.has('notes')) upd.notes = draft.notes;
  if (changed.has('interval_ms') && draft.kind !== 'sim') upd.interval_ms = draft.interval_ms;
  if (draft.transport === 'serial' && (changed.has('port') || changed.has('baud'))) {
    const usb = changed.has('port') ? (opts.usbFor?.(draft.port) ?? null) : draft.usb;
    upd.transport = { type: 'serial', port: draft.port, baud: draft.baud, ...(usb ? { usb } : {}) };
  }
  if (draft.transport === 'ssh' && changed.has('target')) {
    const cur = device.transport || {};
    upd.transport = { type: 'ssh', target: String(draft.target).trim(), ...(cur.command ? { command: cur.command } : {}) };
  }
  if (Object.keys(upd).length && draft.kind !== 'sim') plan.update = { device_id: base.id, ...upd };
  else if (draft.kind === 'sim' && (upd.name || upd.tags || upd.notes !== undefined || upd.board)) {
    const { interval_ms: _i, transport: _t, ...rest } = upd;
    if (Object.keys(rest).length) plan.update = { device_id: base.id, ...rest };
  }
  if (changed.has('board') && draft.board && draft.transport === 'serial' && opts.portPresent && /^[^:]+:[^:]+:[^:]+$/.test(draft.board)) plan.setBoard = { port: draft.port, fqbn: draft.board };
  if (changed.has('contexts')) {
    const a = new Set(base.contexts || []);
    const b = new Set(draft.contexts || []);
    plan.assign = [...b].filter((x) => !a.has(x));
    plan.unassign = [...a].filter((x) => !b.has(x));
  }
  if (changed.has('height_m') && draft.placed && device.position) plan.place = { device_id: base.id, position: { ...device.position, height_m: draft.height_m } };
  if (['line_ending', 'auto_open', 'reset_on_open', 'timestamps'].some((k) => changed.has(k))) {
    plan.prefs = { line_ending: draft.line_ending, auto_open: !!draft.auto_open, reset_on_open: !!draft.reset_on_open, timestamps: !!draft.timestamps };
  }
  if (draft.kind === 'sim' && opts.sim?.spec && (changed.has('sim_interval_ms') || changed.has('sim_metrics'))) {
    const spec = { ...opts.sim.spec, interval_ms: draft.sim_interval_ms };
    const byKey = new Map((draft.sim_metrics || []).map((m) => [m.key, m]));
    spec.metrics = (opts.sim.spec.metrics || []).map((m) => (byKey.has(m.key) ? { ...m, signal: { ...byKey.get(m.key).signal } } : m));
    plan.sim = { sim_id: opts.sim.spec.id || base.id, spec };
  }
  if (changed.has('baud') && !changed.has('port') && opts.portOpen && draft.transport === 'serial') plan.reopen = { port: draft.port, baud: draft.baud };
  return plan;
}

/** Interval presets plus the device's own value when it is not one of them (so the field always shows it). */
export function intervalChoices(ms) {
  const list = [...INTERVAL_PRESETS];
  if (Number.isInteger(ms) && !list.includes(ms)) list.push(ms);
  return list.sort((a, b) => a - b).map((v) => ({ value: v, label: intervalText(v), custom: !INTERVAL_PRESETS.includes(v) }));
}

/** "1500000" / "1,500,000" / "1 500 000" → 1500000; anything else → NaN. */
export function parseBaud(text) {
  const s = String(text ?? '').replace(/[\s,._']/g, '');
  return /^\d+$/.test(s) ? Number(s) : NaN;
}

export { MIN_BAUD, MAX_BAUD };

// ---------------------------------------------------------------------------------------------------------------
// One device's settings as a file; duplicates; the port a board moved to

export const EXPORT_FORMAT = 'twinlet.device-settings';
const SECRET_KEY = /(key|pass|secret|token|wifi|ssid|psk)/i;

function stripSecrets(v) {
  if (Array.isArray(v)) return v.map(stripSecrets);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!SECRET_KEY.test(k)) out[k] = stripSecrets(x);
  return out;
}

/** One device's settings: no pairing key, no Wi-Fi, no history, no LAN address. */
export function exportSettings(device, { prefs = null, sim = null, now = Date.now() } = {}) {
  const d = device || {};
  let transport = d.transport ? { ...d.transport } : null;
  if (transport?.type === 'tcp') transport = { type: 'tcp' };
  return stripSecrets({
    format: EXPORT_FORMAT, version: 1, exported_at: now,
    device: { id: d.id, name: d.name, kind: d.simulated ? 'sim' : d.kind, board: d.board ?? null, tags: d.tags || [], notes: d.notes || '', interval_ms: d.interval_ms ?? null, transport, bridge: d.bridge ?? null },
    sim: sim?.spec || null,
    prefs: prefs || null,
  });
}

/** Several devices in one file (the bulk Export). */
export function exportMany(items, now = Date.now()) {
  return { format: `${EXPORT_FORMAT}-list`, version: 1, exported_at: now, devices: items.map((x) => exportSettings(x.device, { ...x, now })) };
}

/**
 * Reads a settings file onto a device's form: the values that apply to it (name, board, tags, notes, interval,
 * speed and the browser preferences; never its id, port or type). Returns { ok, patch, problems: [i18n keys] }.
 */
export function importSettings(json, draft) {
  let v = json;
  if (typeof json === 'string') { try { v = JSON.parse(json); } catch { return { ok: false, patch: {}, problems: ['dm.import.not_json'] }; } }
  if (!v || typeof v !== 'object' || v.format !== EXPORT_FORMAT || !v.device) return { ok: false, patch: {}, problems: ['dm.import.not_ours'] };
  if (v.version !== 1) return { ok: false, patch: {}, problems: ['dm.import.version'] };
  const s = stripSecrets(v.device);
  const patch = {};
  const problems = [];
  if (typeof s.name === 'string' && s.name.trim()) patch.name = s.name.slice(0, 60);
  if (typeof s.board === 'string' && /^[^:\s]+:[^:\s]+:[^:\s]+$/.test(s.board)) patch.board = s.board;
  if (Array.isArray(s.tags)) patch.tags = s.tags.filter((t) => typeof t === 'string' && t && t.length <= MAX_TAG_LEN && !/[,\s]/.test(t)).slice(0, MAX_TAGS);
  if (typeof s.notes === 'string') patch.notes = s.notes.slice(0, 500);
  if (Number.isInteger(s.interval_ms) && s.interval_ms >= 100) patch.interval_ms = s.interval_ms;
  if (draft?.transport === 'serial' && s.transport?.type === 'serial' && validBaud(s.transport.baud)) patch.baud = s.transport.baud;
  if (s.kind && draft?.kind && s.kind !== draft.kind) problems.push('dm.import.other_kind');
  const p = v.prefs && typeof v.prefs === 'object' ? v.prefs : {};
  if (LINE_ENDINGS.includes(p.line_ending)) patch.line_ending = p.line_ending;
  for (const k of ['auto_open', 'reset_on_open', 'timestamps']) if (typeof p[k] === 'boolean') patch[k] = p[k];
  return { ok: true, patch, problems };
}

/** A free id like `base-2`, `base-3`… (40 characters at most). */
export function freeId(base, taken) {
  const has = taken instanceof Set ? (x) => taken.has(x) : taken instanceof Map ? (x) => taken.has(x) : (x) => (taken || []).includes(x);
  const b = String(base || 'device').slice(0, 40);
  if (!has(b)) return b;
  for (let n = 2; ; n++) {
    const sfx = `-${n}`;
    const id = `${b.slice(0, 40 - sfx.length).replace(/-+$/, '')}${sfx}`;
    if (!has(id)) return id;
  }
}

/** device.add params for a copy (not connected: no transport), or sim.create params for a simulator's copy. */
export function duplicateParams(device, { sim = null, taken = [], copyWord = 'copy' } = {}) {
  const d = device || {};
  const id = freeId(`${d.id}-copy`, taken);
  const name = `${d.name || d.id} ${copyWord}`.slice(0, 60);
  if (d.simulated) {
    const spec = sim?.spec ? { ...sim.spec, id, name } : null;
    if (spec) delete spec.uid;
    return { method: 'sim.create', params: spec ? { spec, id, name, start: true } : { preset: 'climate', id, name, start: true } };
  }
  const params = { id, name, kind: ['arduino', 'linux', 'other'].includes(d.kind) ? d.kind : 'other' };
  if (d.board) params.board = d.board;
  if ((d.tags || []).length) params.tags = [...d.tags];
  if (d.notes) params.notes = d.notes;
  if (Number.isInteger(d.interval_ms)) params.interval_ms = d.interval_ms;
  return { method: 'device.add', params };
}

/**
 * The port a USB device's board moved to: its own node is not there (or went away) and a port with the same USB
 * serial number or by-id name is present under another node. Null otherwise.
 */
export function movedPort(device, ports) {
  const tr = device?.transport;
  if (!tr || tr.type !== 'serial') return null;
  const list = (ports || []).filter((p) => p && !p.away);
  if (list.some((p) => p.port === tr.port)) return null;
  const u = tr.usb;
  if (!u) return null;
  const low = (x) => String(x || '').toLowerCase();
  return list.find((p) => p.usb && ((u.serial && low(p.usb.serial) === low(u.serial) && low(p.usb.vid) === low(u.vid) && low(p.usb.pid) === low(u.pid)) || (u.by_id && p.usb.by_id === u.by_id))) || null;
}
