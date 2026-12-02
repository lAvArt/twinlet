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

// What the chip's boot ROM (and the ESP-IDF second-stage bootloader) prints before the sketch starts: ESP32 family
// ("ESP-ROM:", "rst:0x1 (POWERON)…", "load:0x…", "entry 0x…") and ESP8266 ("ets Jan  8 2013,rst cause:2…").
const BOOT_RE = /^(?:ets [A-Z][a-z]{2} +\d{1,2} \d{4}|ESP-ROM:|Build:[A-Z][a-z]{2} +\d|rst:0x[0-9a-f]+|boot:0x[0-9a-f]+|configsip: ?\d|clk_drv:0x|mode:(?:DIO|QIO|DOUT|QOUT|FAST_READ|SLOW_READ)\b|load:0x[0-9a-f]+|load 0x[0-9a-f]+, len|entry 0x[0-9a-f]+|SPIWP:0x|Saved PC:0x|waiting for download|ho \d+ tail \d+ room \d+|tail \d+$|chksum 0x|csum 0x|rst cause:\d|boot mode:\(|I \(\d+\) boot[:.]|ESP-IDF v\d)/i;

/** True for a received line that the chip's boot ROM or bootloader printed, not the sketch. */
export function isBootLine(line) {
  return !!line && line.dir === 'rx' && BOOT_RE.test(String(line.text || '').trimStart());
}

/**
 * rx | tx | info | error | boot | data (a line of numeric values the live chart can plot). An error word wins over
 * boot (a brownout reset line is an error); boot wins over values (`mode:DIO, clock div:1` is not a reading).
 */
export function classifyLine(line) {
  if (!line) return 'rx';
  if (line.dir === 'info') return 'info';
  if (line.dir === 'tx') return 'tx';
  const text = String(line.text || '');
  if (ERROR_RE.test(text)) return 'error';
  if (isBootLine(line)) return 'boot';
  return parseValues(text) ? 'data' : 'rx';
}

/** A glyph per kind for the log's gutter, so the kind never depends on colour alone. */
export const LINE_GLYPHS = { rx: ' ', data: ' ', tx: '→', info: '·', error: '!', boot: '◦' };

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
    if (!l || l.dir !== 'rx' || isBootLine(l)) continue;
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

// ---- Reading tools (second pass): times, bytes, wrong speed, find, marks, boot folding --------------------------

/** How the time column reads: off, the clock, the time since the first line shown, or since the line before. */
export const TIME_MODES = ['off', 'clock', 'since', 'delta'];

/** "+0.250", "+12.345", "+1:02.345", "+1:02:03.456" (a minus sign for negative durations). */
export function durationText(ms) {
  const n = Number(ms) || 0;
  const sign = n < 0 ? '−' : '+';
  let a = Math.round(Math.abs(n));
  const milli = a % 1000; a = (a - milli) / 1000;
  const sec = a % 60; a = (a - sec) / 60;
  const min = a % 60; const hrs = (a - min) / 60;
  const p = (v, w = 2) => String(v).padStart(w, '0');
  if (hrs) return `${sign}${hrs}:${p(min)}:${p(sec)}.${p(milli, 3)}`;
  if (min) return `${sign}${min}:${p(sec)}.${p(milli, 3)}`;
  return `${sign}${sec}.${p(milli, 3)}`;
}

/** The time column for one line: `firstTs` is the first line shown, `prevTs` the line before it (or null). */
export function timeText(mode, ts, firstTs, prevTs) {
  if (mode === 'since') return durationText(ts - (Number.isFinite(firstTs) ? firstTs : ts));
  if (mode === 'delta') return durationText(Number.isFinite(prevTs) ? ts - prevTs : 0);
  return clockText(ts);
}

/**
 * The bytes of a line as the board sent them. The daemon shows bytes that are not UTF-8 as `\xNN`
 * (SerialLine.text); those become the byte again, everything else is UTF-8 encoded.
 */
export function lineBytes(text) {
  const s = String(text ?? '');
  const out = [];
  const hex = /^[0-9a-fA-F]{2}$/;
  for (let i = 0; i < s.length;) {
    if (s[i] === '\\' && s[i + 1] === 'x' && hex.test(s.slice(i + 2, i + 4))) { out.push(parseInt(s.slice(i + 2, i + 4), 16)); i += 4; continue; }
    const cp = s.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return out;
}

/** Hex view of a line: "48 69 0D" and its printable ASCII "Hi.", at most `max` bytes (then `more` says how many). */
export function hexText(text, max = 256) {
  const bytes = lineBytes(text);
  const shown = bytes.slice(0, max);
  return {
    hex: shown.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' '),
    ascii: shown.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join(''),
    count: bytes.length,
    more: Math.max(0, bytes.length - shown.length),
  };
}

/** Speeds people actually use, most likely first (74880 is what ESP chips' boot ROM prints at on some boards). */
export const COMMON_BAUDS = [115200, 9600, 74880, 57600, 38400, 19200, 230400, 460800, 921600];

/**
 * How garbled the newest received text looks: bytes that are not text (`\xNN`), the replacement character and
 * control characters, against all characters, over the last `n` received lines.
 */
export function garbleScore(lines, n = 40) {
  const src = Array.isArray(lines) ? lines : [];
  let chars = 0;
  let bad = 0;
  let seen = 0;
  for (let i = src.length - 1; i >= 0 && seen < n; i--) {
    const l = src[i];
    if (!l || l.dir !== 'rx') continue;
    seen++;
    const s = String(l.text || '');
    const esc = s.match(/\\x[0-9a-fA-F]{2}/g);
    const escN = esc ? esc.length : 0;
    const rest = escN ? s.replace(/\\x[0-9a-fA-F]{2}/g, '') : s;
    const ctrl = rest.match(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f�]/g);
    chars += rest.length + escN;
    bad += escN + (ctrl ? ctrl.length : 0);
  }
  return { lines: seen, chars, bad, ratio: chars ? Math.round((bad / chars) * 1000) / 1000 : 0 };
}

/**
 * A hint when the text looks like a wrong speed: null when it reads fine, else the ratio and up to three other
 * speeds to try. Changing the speed only reopens the port; nothing is written to the board.
 */
export function baudHint(lines, baud) {
  const g = garbleScore(lines);
  if (g.chars < 24 || g.ratio < 0.2) return null;
  return { ratio: g.ratio, suggest: COMMON_BAUDS.filter((b) => b !== baud).slice(0, 3) };
}

/** Indices of the lines whose text contains `query` (case-insensitive); none for an empty query. */
export function findMatches(lines, query) {
  const out = [];
  if (!query) return out;
  const src = Array.isArray(lines) ? lines : [];
  for (let i = 0; i < src.length; i++) if (lineMatches(src[i], query)) out.push(i);
  return out;
}

/** Next (+1) or previous (−1) match, wrapping around; −1 when there is none. `current` −1 = none chosen yet. */
export function stepMatch(count, current, delta) {
  if (!count) return -1;
  if (!Number.isInteger(current) || current < 0 || current >= count) return delta < 0 ? count - 1 : 0;
  return (((current + delta) % count) + count) % count;
}

/** What identifies a line for a mark: its seq, or (the studio's own notes have none) its time and text. */
export function markKey(line) {
  return typeof line?.seq === 'number' ? `s${line.seq}` : `t${line?.ts ?? 0}:${String(line?.text ?? '').slice(0, 40)}`;
}

/** Adds a mark on `line`, or removes it when it is there; ordered by time, at most `max` (the oldest go). */
export function markToggle(marks, line, max = 50) {
  const list = Array.isArray(marks) ? marks : [];
  if (!line) return list.slice();
  const key = markKey(line);
  if (list.some((m) => m.key === key)) return list.filter((m) => m.key !== key);
  const out = [...list, { key, seq: typeof line.seq === 'number' ? line.seq : null, ts: line.ts ?? 0, text: String(line.text ?? '').slice(0, 80) }];
  out.sort((a, b) => a.ts - b.ts || (a.seq ?? 0) - (b.seq ?? 0));
  return out.length > max ? out.slice(out.length - max) : out;
}

/**
 * The log with each run of at least `min` boot-ROM lines folded into one item: {line, index} for ordinary lines,
 * {boot: true, index, count, lines} for a fold (index = its first line).
 */
export function foldBoot(lines, min = 3) {
  const src = Array.isArray(lines) ? lines : [];
  const out = [];
  for (let i = 0; i < src.length;) {
    if (classifyLine(src[i]) === 'boot') {
      let j = i;
      while (j < src.length && classifyLine(src[j]) === 'boot') j++;
      if (j - i >= min) { out.push({ boot: true, index: i, count: j - i, lines: src.slice(i, j) }); i = j; continue; }
    }
    out.push({ line: src[i], index: i });
    i++;
  }
  return out;
}

// ---- Plot ------------------------------------------------------------------------------------------------------

/** Time windows the plot offers, smallest first; 0 = everything held. */
export const PLOT_WINDOWS = [10000, 30000, 60000, 300000, 900000, 0];

/** The next window when zooming in (delta −1) or out (+1). */
export function plotZoom(windowMs, delta) {
  const i = PLOT_WINDOWS.indexOf(windowMs);
  const at = i < 0 ? 2 : i;
  return PLOT_WINDOWS[Math.max(0, Math.min(PLOT_WINDOWS.length - 1, at + (delta < 0 ? -1 : 1)))];
}

/**
 * Every numeric series printed on the port, on one time axis: [t0, t1] is the window (ending at `end`, or the
 * newest value), each series has its points inside it (plus the one just before, so a line enters from the edge),
 * its own min/max, its last value and its tone (1-6, in order of first appearance). `yMin`/`yMax` cover the
 * series that are not hidden, for a shared scale. At most `maxPoints` points per series (evenly thinned).
 */
export function plotData(lines, { windowMs = 60000, end = null, hidden = [], maxMetrics = 8, maxPoints = 1500 } = {}) {
  const src = Array.isArray(lines) ? lines : [];
  const all = new Map();
  let newest = 0;
  for (const l of src) {
    if (!l || l.dir !== 'rx' || isBootLine(l)) continue;
    const v = parseValues(l.text);
    if (!v) continue;
    for (const k of Object.keys(v)) {
      let s = all.get(k);
      if (!s) {
        if (all.size >= maxMetrics) continue;
        s = { key: k, tone: (all.size % 6) + 1, raw: [] };
        all.set(k, s);
      }
      s.raw.push({ ts: l.ts, value: v[k] });
      if (l.ts > newest) newest = l.ts;
    }
  }
  const t1 = Number.isFinite(end) && end > 0 ? end : newest;
  let oldest = t1;
  for (const s of all.values()) if (s.raw.length && s.raw[0].ts < oldest) oldest = s.raw[0].ts;
  const t0 = windowMs > 0 ? t1 - windowMs : oldest;
  const hide = new Set(Array.isArray(hidden) ? hidden : []);
  const series = [];
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const s of all.values()) {
    const raw = s.raw;
    // A value seen once is more likely a start-up detail than a reading (as in metricSeries).
    if (raw.length < 2) continue;
    let from = 0;
    while (from < raw.length && raw[from].ts < t0) from++;
    let to = raw.length;
    while (to > 0 && raw[to - 1].ts > t1) to--;
    let pts = raw.slice(Math.max(0, from - 1), to);
    if (pts.length > maxPoints) {
      const step = pts.length / maxPoints;
      const thin = [];
      for (let i = 0; i < maxPoints; i++) thin.push(pts[Math.floor(i * step)]);
      thin[thin.length - 1] = pts[pts.length - 1];
      pts = thin;
    }
    let min = Infinity;
    let max = -Infinity;
    for (const p of pts) { if (p.value < min) min = p.value; if (p.value > max) max = p.value; }
    if (!pts.length) { min = raw[raw.length - 1].value; max = min; }
    const visible = !hide.has(s.key);
    if (visible && pts.length) { yMin = Math.min(yMin, min); yMax = Math.max(yMax, max); }
    series.push({ key: s.key, tone: s.tone, points: pts, min, max, last: raw[raw.length - 1].value, visible });
  }
  if (!Number.isFinite(yMin)) { yMin = 0; yMax = 1; }
  return { t0, t1, series, yMin, yMax };
}

/** About `count` round tick values covering [min, max] (1, 2 or 5 times a power of ten). */
export function niceTicks(min, max, count = 4) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) return [min];
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const raw = (hi - lo) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((x) => x >= raw) || 10 * mag;
  const dec = Math.max(0, -Math.floor(Math.log10(step)));
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number((Math.round(v / step) * step).toFixed(dec)));
  return out;
}

/** SVG polyline points for a series in a w×h box: time t0…t1 left to right, y0…y1 bottom to top. */
export function plotPoints(points, t0, t1, y0, y1, w, h) {
  const dt = t1 - t0 || 1;
  const dy = y1 - y0 || 1;
  const flat = y1 === y0;
  return (Array.isArray(points) ? points : []).map((p) => {
    const x = ((p.ts - t0) / dt) * w;
    const y = flat ? h / 2 : h - ((p.value - y0) / dy) * h;
    return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
  }).join(' ');
}

/** Each series' value at time `ts` (the newest point at or before it), for the plot's read-out. */
export function valuesAt(series, ts) {
  return (Array.isArray(series) ? series : []).map((s) => {
    let v = null;
    for (const p of s.points || []) { if (p.ts <= ts) v = p.value; else break; }
    return { key: s.key, tone: s.tone, value: v };
  });
}

// ---- Layout per port --------------------------------------------------------------------------------------------

export const LAYOUT_DEFAULTS = Object.freeze({
  mode: 'log', wrap: true, time: 'clock', hex: false, boot: 'dim', chart: true, find: false, plotWindow: 60000, plotScale: 'each', hidden: [],
});

/** A remembered layout made safe: unknown values fall back to `base` (the last layout used), then the defaults. */
export function normaliseLayout(saved, base = LAYOUT_DEFAULTS) {
  const s = saved && typeof saved === 'object' ? saved : {};
  const b = { ...LAYOUT_DEFAULTS, ...(base && typeof base === 'object' ? base : {}) };
  const pick = (k, ok) => (ok(s[k]) ? s[k] : ok(b[k]) ? b[k] : LAYOUT_DEFAULTS[k]);
  return {
    mode: pick('mode', (v) => v === 'log' || v === 'plot'),
    wrap: pick('wrap', (v) => typeof v === 'boolean'),
    time: pick('time', (v) => TIME_MODES.includes(v)),
    hex: pick('hex', (v) => typeof v === 'boolean'),
    boot: pick('boot', (v) => v === 'dim' || v === 'fold'),
    chart: pick('chart', (v) => typeof v === 'boolean'),
    find: pick('find', (v) => typeof v === 'boolean'),
    plotWindow: pick('plotWindow', (v) => PLOT_WINDOWS.includes(v)),
    plotScale: pick('plotScale', (v) => v === 'each' || v === 'shared'),
    hidden: (Array.isArray(s.hidden) ? s.hidden : Array.isArray(b.hidden) ? b.hidden : []).filter((x) => typeof x === 'string').slice(0, 16),
  };
}
