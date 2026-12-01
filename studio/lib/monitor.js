// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Pure models for the serial monitor and the port cards: data in, plain objects out, no DOM. The shell plugin has
// the same functions with the same names and results in lib/model.js; tests/plugin/parity-test.mjs feeds both the
// same fixtures, so the studio and the panel always agree on a port's state, its one main action, which board to
// suggest first, how a line is classified and what the live values are.

// ---- Ports -----------------------------------------------------------------------------------------------------

// Shape plus a word for every state, never colour alone (05-ux.md).
export const PORT_GLYPHS = { open: '●', device: '●', closed: '○', busy: '◐', denied: '⊘', away: '◌', flashing: '↻' };

/**
 * The state a port card shows and its one main action.
 *   key:     open | device | closed | busy | denied | away | flashing
 *   primary: close | open | allow | retry | wait
 * `away` is a port that vanished while open (built-in USB boards restarting); Twinlet keeps following it.
 */
export function portStatus(p) {
  const port = p || {};
  let key;
  if (port.away) key = 'away';
  else if (port.access === 'denied') key = 'denied';
  else if (port.state === 'external') key = 'busy';
  else if (port.state === 'flashing') key = 'flashing';
  else if (port.state === 'device') key = 'device';
  else if (port.state === 'monitor') key = 'open';
  else key = 'closed';
  const primary = { open: 'close', device: 'close', closed: 'open', denied: 'allow', busy: 'retry', away: 'wait', flashing: 'wait' }[key];
  return { key, glyph: PORT_GLYPHS[key], primary, isOpen: key === 'open' || key === 'device' || key === 'flashing' };
}

/** "/dev/ttyACM0" → "ttyACM0". */
export function portShortName(port) {
  const s = String(port || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

/** The adapter in a few words for a badge: "Espressif built-in USB (…)" → "Espressif built-in USB". */
export function chipBadge(p) {
  const chip = String(p?.chip || p?.product || '');
  const cut = chip.indexOf(' (');
  return (cut > 0 ? chip.slice(0, cut) : chip).slice(0, 40);
}

/** "303a:1001", or "" when the port has no USB identity. */
export function usbId(p) {
  const u = p?.usb;
  return u && u.vid && u.pid ? `${String(u.vid).toLowerCase()}:${String(u.pid).toLowerCase()}` : '';
}

/**
 * What the card says about the board, and what it offers when it must ask.
 *   mode: chosen (a person picked it; remembered by the daemon) | identified (one candidate) |
 *         ask (several candidates, nothing chosen) | unknown (no candidate)
 * For `ask`, `likely` is the first candidate (the daemon lists them best first) and `others` the rest.
 */
export function boardChoice(p) {
  const cands = (Array.isArray(p?.candidates) ? p.candidates : []).filter((c) => c && typeof c.fqbn === 'string')
    .map((c) => ({ fqbn: c.fqbn, name: String(c.name || c.fqbn), why: String(c.why || '') }));
  const board = typeof p?.board === 'string' && p.board ? p.board : '';
  if (board) {
    const hit = cands.find((c) => c.fqbn === board);
    return { mode: 'chosen', fqbn: board, name: hit ? hit.name : board, likely: null, others: cands.filter((c) => c.fqbn !== board), candidates: cands };
  }
  if (cands.length === 1) return { mode: 'identified', fqbn: cands[0].fqbn, name: cands[0].name, likely: null, others: [], candidates: cands, why: cands[0].why };
  if (cands.length > 1) return { mode: 'ask', fqbn: '', name: '', likely: cands[0], others: cands.slice(1), candidates: cands };
  return { mode: 'unknown', fqbn: '', name: String(p?.board_guess || ''), likely: null, others: [], candidates: cands };
}

/**
 * Keeps a port that vanished while it was open (or still has lines on screen) as `away`, so the monitor holds its
 * text while a built-in USB board restarts (05-ux.md). `keep(name)` says whether lines are held for it.
 */
export function mergePorts(previous, next, keep) {
  const out = [];
  const seen = new Set();
  for (const p of next || []) if (p && typeof p.port === 'string') { out.push({ ...p, away: false }); seen.add(p.port); }
  for (const old of previous || []) {
    if (!old || seen.has(old.port)) continue;
    if (old.state === 'monitor' || old.state === 'device' || old.state === 'flashing' || (keep && keep(old.port))) out.push({ ...old, away: true });
  }
  return out;
}

// ---- Lines -----------------------------------------------------------------------------------------------------

// What makes a printed line an error: the usual words, ESP-IDF's "E (123)" prefix, resets and crashes.
const ERROR_RE = /^E \(\d+\)|(^|[^a-z])(error|fail(ed|ure)?|fatal|panic|abort(ed)?|exception|guru meditation|brownout|backtrace|assert(ion)? failed)([^a-z]|$)/i;
const KV_RE = /([A-Za-z_][\w.]{0,23})\s*[=:]\s*(-?\d+(?:\.\d+)?)(?![\w.])/g;

/** Numeric values printed on one line: JSON objects first, then `name=value` / `name: value` pairs; null if none. */
export function parseValues(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (s[0] === '{') {
    try {
      const obj = JSON.parse(s);
      const values = {};
      let n = 0;
      for (const k of Object.keys(obj || {})) if (typeof obj[k] === 'number' && Number.isFinite(obj[k]) && n < 16) { values[k.slice(0, 24)] = obj[k]; n++; }
      return n ? values : null;
    } catch {
      // not JSON: try pairs
    }
  }
  const values = {};
  let n = 0;
  for (const m of s.matchAll(KV_RE)) {
    if (n >= 16) break;
    values[m[1]] = Number(m[2]);
    n++;
  }
  return n ? values : null;
}

/** rx | tx | info | error | data (a line of numeric values the live chart can plot). */
export function classifyLine(line) {
  if (!line) return 'rx';
  if (line.dir === 'info') return 'info';
  if (line.dir === 'tx') return 'tx';
  const text = String(line.text || '');
  if (ERROR_RE.test(text)) return 'error';
  return parseValues(text) ? 'data' : 'rx';
}

/** A glyph per kind for the log's gutter, so the kind never depends on colour alone. */
export const LINE_GLYPHS = { rx: ' ', data: ' ', tx: '→', info: '·', error: '!' };

/** How a line reads on screen (the gutter carries the kind): Twinlet's own markers are set apart as "— … —". */
export function shownText(line) {
  return line?.dir === 'info' ? `— ${line.text} —` : String(line?.text ?? '');
}

/** Case-insensitive substring test; an empty query matches everything. */
export function lineMatches(line, query) {
  const q = String(query || '').toLowerCase();
  return !q || String(line?.text ?? '').toLowerCase().includes(q);
}

/** Splits text into [{text, match}] around every case-insensitive occurrence of query, for highlighting. */
export function matchSegments(text, query) {
  const s = String(text ?? '');
  const q = String(query || '');
  if (!q) return [{ text: s, match: false }];
  const low = s.toLowerCase();
  const lq = q.toLowerCase();
  const out = [];
  let i = 0;
  for (;;) {
    const at = low.indexOf(lq, i);
    if (at < 0) break;
    if (at > i) out.push({ text: s.slice(i, at), match: false });
    out.push({ text: s.slice(at, at + q.length), match: true });
    i = at + q.length;
  }
  if (i < s.length || !out.length) out.push({ text: s.slice(i), match: false });
  return out;
}

/**
 * Live values for the mini chart: every numeric metric seen in the newest lines, in order of first appearance,
 * with its last value and up to `maxPoints` points [{ts, value}].
 */
export function metricSeries(lines, maxMetrics = 6, maxPoints = 60) {
  const src = Array.isArray(lines) ? lines : [];
  const series = new Map();
  const from = Math.max(0, src.length - 1000);
  for (let i = from; i < src.length; i++) {
    const l = src[i];
    if (!l || l.dir !== 'rx') continue;
    const v = parseValues(l.text);
    if (!v) continue;
    for (const k of Object.keys(v)) {
      let s = series.get(k);
      if (!s) {
        if (series.size >= maxMetrics) continue;
        s = { key: k, last: v[k], points: [] };
        series.set(k, s);
      }
      s.last = v[k];
      s.points.push({ ts: l.ts, value: v[k] });
      if (s.points.length > maxPoints) s.points.shift();
    }
  }
  // A value seen once is more likely a start-up detail (`clock div:1`) than a reading; it needs two to plot.
  return [...series.values()].filter((s) => s.points.length >= 2);
}

/** Lines the board printed per second over the last `windowMs`, one decimal. */
export function lineRate(lines, now, windowMs = 10000) {
  const src = Array.isArray(lines) ? lines : [];
  let n = 0;
  for (let i = src.length - 1; i >= 0; i--) {
    const l = src[i];
    if (!l || l.dir !== 'rx') continue;
    if (now - l.ts > windowMs) break;
    if (l.ts <= now) n++;
  }
  return Math.round((n / (windowMs / 1000)) * 10) / 10;
}

/** Time of the newest line the board printed, or 0. */
export function lastRxTs(lines) {
  const src = Array.isArray(lines) ? lines : [];
  for (let i = src.length - 1; i >= 0; i--) if (src[i] && src[i].dir === 'rx') return src[i].ts || 0;
  return 0;
}

/** "12:00:01.250" in local time. */
export function clockText(ts) {
  const d = new Date(ts);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** The log as plain text for Copy and Save: what you sent starts with "> ", Twinlet's notes are "— … —". */
export function logText(lines, timestamps) {
  return (Array.isArray(lines) ? lines : []).map((l) => {
    const body = l.dir === 'tx' ? `> ${l.text}` : shownText(l);
    return timestamps ? `${clockText(l.ts)}  ${body}` : body;
  }).join('\n') + (lines && lines.length ? '\n' : '');
}

/** "twinlet-ttyACM0-20261201-120001.log" */
export function logFileName(port, now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  const safe = portShortName(port).replace(/[^A-Za-z0-9_.-]/g, '_') || 'serial';
  return `twinlet-${safe}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.log`;
}

// ---- Sending ---------------------------------------------------------------------------------------------------

export const HISTORY_MAX = 30;

/** Adds a sent line to the history (newest last), dropping an earlier copy of it. */
export function historyAdd(list, text, max = HISTORY_MAX) {
  const s = String(text ?? '');
  if (!s) return Array.isArray(list) ? list.slice() : [];
  const out = (Array.isArray(list) ? list : []).filter((x) => x !== s);
  out.push(s);
  return out.length > max ? out.slice(out.length - max) : out;
}

/**
 * Up (delta -1) and Down (+1) through the history. `index` runs 0…length; length is the empty line being typed.
 * Returns the new index and the text to put in the box.
 */
export function historyStep(list, index, delta) {
  const l = Array.isArray(list) ? list : [];
  const cur = Number.isInteger(index) ? index : l.length;
  const next = Math.max(0, Math.min(l.length, cur + delta));
  return { index: next, text: next >= l.length ? '' : l[next] };
}

/** The quick-send chips: the last few different lines sent, newest first. */
export function quickSends(list, n = 5) {
  return (Array.isArray(list) ? list : []).slice(-n).reverse();
}

/** serial.write params for a line a person typed: the chosen ending is appended here (newline: false). */
export const LINE_ENDINGS = { lf: '\n', crlf: '\r\n', cr: '\r', none: '' };
export function writeParams(port, text, ending) {
  const e = Object.prototype.hasOwnProperty.call(LINE_ENDINGS, ending) ? LINE_ENDINGS[ending] : '\n';
  let data = String(text ?? '');
  if (data.length + e.length > 2000) data = data.slice(0, 2000 - e.length);
  return { port: String(port), data: data + e, newline: false };
}

// ---- Status bar ------------------------------------------------------------------------------------------------

/** What the status bar under the log says. */
export function statusBar(p, lines, now) {
  const st = portStatus(p);
  const src = Array.isArray(lines) ? lines : [];
  const last = lastRxTs(src);
  return {
    port: String(p?.port || ''),
    state: st.key,
    glyph: st.glyph,
    baud: typeof p?.baud === 'number' ? p.baud : null,
    lines: src.length,
    rate: st.isOpen ? lineRate(src, now) : 0,
    lastAgeMs: last ? Math.max(0, now - last) : null,
  };
}
