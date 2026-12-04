// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The connection life cycle of each real board (docs/design/11-studio-ia.md § 9): plugged in → connecting →
// online, or silent / printing, restarting, flashing, busy, no access, unplugged. Pure: devices, serial ports and
// the serial lines the daemon sent in, plain objects out. The contract has no per-port handshake state, so it is
// read from what the port's monitor ring already says: the broker's info markers ("opened…", "board is back",
// "closed", and since the serial auto-open work its link markers "link online|printing|silent|connecting: …", which
// every client reads the same way), the challenges it wrote (tx lines) and what the board printed (rx lines). With a
// daemon that writes no link markers the state is inferred from the rest, as before.
//
// Written in the plain JavaScript the shell plugin's lib/model.js also speaks: the plugin has the same functions
// with the same results, and tests/plugin/parity-test.mjs feeds both the same fixtures.

/** How long without a byte (or an answer) before an open port counts as silent; also the "printing" window. */
export var SILENT_AFTER_MS = 10000;
/** Challenges without a hello before the port counts as silent even if it opened less than 10 s ago. */
export var SILENT_AFTER_CHALLENGES = 5;

/**
 * Every state: a glyph (shape is the cue that is not colour), a tone (the colour family the page maps to Theme
 * tokens: idle = muted grey, wait = warn/amber, ok = green-ish ok, alert = orange between warn and bad, bad = red),
 * whether it pulses (never under reduced motion), and how urgent it is (higher sorts first in the collapsed group).
 */
export var CONN_STATES = {
  plugged: { glyph: '•', tone: 'idle', pulse: false, rank: 2 },
  connecting: { glyph: '◔', tone: 'wait', pulse: true, rank: 4 },
  online: { glyph: '●', tone: 'ok', pulse: false, rank: 1 },
  printing: { glyph: '◑', tone: 'wait', pulse: false, rank: 5 },
  silent: { glyph: '◆', tone: 'alert', pulse: false, rank: 6 },
  restarting: { glyph: '◌', tone: 'wait', pulse: true, rank: 3 },
  flashing: { glyph: '↻', tone: 'wait', pulse: true, rank: 3 },
  busy: { glyph: '■', tone: 'bad', pulse: false, rank: 7 },
  denied: { glyph: '⊘', tone: 'bad', pulse: false, rank: 7 },
  unplugged: { glyph: '○', tone: 'idle', pulse: false, rank: 0 },
  offline: { glyph: '○', tone: 'idle', pulse: false, rank: 0 },
};

function str(v) { return typeof v === 'string' ? v : ''; }
function low(v) { return str(v).toLowerCase(); }

// Info markers the broker writes into a port's ring (crates/twinlet-serial broker.rs; kept literally there).
var START_RE = /^(opened\b|board is back\b|reopened\b)/;
var END_RE = /^(closed\b|released for upload\b|the board has not come back\b|port disconnected$)/;
var AWAY_RE = /^(board restarted, waiting for it to come back|port disconnected, waiting for it to come back)/;
var NO_ANSWER_RE = /^no answer from the board\b/;
var LINK_RE = /^link (connecting|online|printing|silent)\b/;
var PROBES_RE = /\((\d+) challenges? sent/;
var CHALLENGE_RE = /^\{\s*"t"\s*:\s*"challenge"/;
var HELLO_RE = /^\{.*"t"\s*:\s*"hello"/;

/**
 * What the newest stretch of a port's ring says (since it was last opened or came back):
 *   start: ts of the marker that began it (null when the ring holds no marker, e.g. lines from before a reload)
 *   auto: it was opened automatically · challenges: challenges written · lastRx: ts of the newest received line
 *   hello: the board said hello · noAnswer: the broker gave up asking quickly · away: waiting for the board to
 *   come back · ended: the stretch ended (closed, lent to an upload, did not come back) · link: the daemon's newest
 *   link marker (connecting, online, printing, silent; null without one) · linkTs: its time · probes: challenges it
 *   counted in that marker (null when it gave none)
 */
export function portActivity(lines) {
  var out = { start: null, auto: false, challenges: 0, firstTs: null, lastRx: null, rx: 0, hello: false, noAnswer: false, away: false, ended: false, link: null, linkTs: null, probes: null };
  var list = Array.isArray(lines) ? lines : [];
  var awayOpen = true; // the newest away marker counts only if no start marker came after it
  for (var i = list.length - 1; i >= 0; i--) {
    var l = list[i];
    if (!l || typeof l !== 'object') continue;
    var text = str(l.text).trim();
    var ts = Number.isFinite(l.ts) ? l.ts : null;
    if (l.dir === 'info') {
      if (START_RE.test(text)) { out.start = ts; out.auto = /^opened automatically\b/.test(text); break; }
      if (END_RE.test(text)) { out.ended = out.firstTs === null; break; }
      if (AWAY_RE.test(text)) { if (awayOpen) out.away = true; break; }
      if (NO_ANSWER_RE.test(text)) out.noAnswer = true;
      var lm = out.link === null ? LINK_RE.exec(text) : null;
      if (lm) {
        out.link = lm[1];
        out.linkTs = ts;
        var pm = PROBES_RE.exec(text);
        out.probes = pm ? Number(pm[1]) : /no challenge sent/.test(text) ? 0 : null;
      }
      continue;
    }
    awayOpen = false;
    if (ts !== null) out.firstTs = ts;
    if (l.dir === 'tx' && CHALLENGE_RE.test(text)) out.challenges++;
    else if (l.dir === 'rx') {
      out.rx++;
      if (out.lastRx === null && ts !== null) out.lastRx = ts;
      if (HELLO_RE.test(text)) out.hello = true;
    }
  }
  return out;
}

function usbOf(v) { return v && typeof v === 'object' && v.usb && typeof v.usb === 'object' ? v.usb : null; }

/** Does a registered device's serial transport describe this port? USB serial number first, then by-id, then path. */
export function portMatchesDevice(port, device) {
  if (!port || !device || !device.transport || device.transport.type !== 'serial') return false;
  if (str(port.device_id) && port.device_id === device.id) return true;
  var a = usbOf(device.transport);
  var b = usbOf(port);
  if (a && b && str(a.serial) && str(b.serial)) {
    return low(a.serial) === low(b.serial) && low(a.vid) === low(b.vid) && low(a.pid) === low(b.pid);
  }
  if (a && b && str(a.by_id) && str(b.by_id)) return a.by_id === b.by_id;
  return str(device.transport.port) !== '' && device.transport.port === port.port;
}

/**
 * The state of one board. Inputs (all optional; step 3's daemon can feed richer ones without changing callers):
 *   device    a registered Device (status, last_seen, transport) or null
 *   port      a SerialPort (state, access, away) plus `opened_at` (ms) when known: the daemon's own field later,
 *             today the time the studio first saw the port open (boardConnections' `opts.openedAt`)
 *   activity  portActivity() of the port's ring (markers, challenges, rx times, hello)
 *   now       ms
 * Out: one key of CONN_STATES.
 */
export function connectionState(device, port, activity, now) {
  var act = activity || portActivity([]);
  // A board on the network (Wi-Fi, SSH) has no port: online, waiting for approval, or offline.
  if (device && (!device.transport || device.transport.type !== 'serial')) {
    return device.status === 'online' ? 'online' : device.status === 'pending' ? 'connecting' : 'offline';
  }
  // No port seen (the list may not be loaded yet): a live session still means the board is there.
  if (!port) return device && device.status === 'online' ? 'online' : 'unplugged';
  if (port.access === 'denied') return 'denied';
  if (port.state === 'external') return 'busy';
  if (port.state === 'flashing') return 'flashing';
  if (port.away || act.away) return 'restarting';
  var open = port.state === 'monitor' || port.state === 'device';
  if (!open) return 'plugged';
  var online = device ? device.status === 'online' : port.state === 'device';
  if (online) return 'online';
  // The daemon's own word, the same for every client. A line received after a "silent" marker is printing.
  if (act.link) {
    if (act.link === 'silent' && act.lastRx !== null && act.linkTs !== null && act.lastRx > act.linkTs) return 'printing';
    return act.link;
  }
  var t = Number.isFinite(now) ? now : 0;
  if (act.lastRx !== null && t - act.lastRx < SILENT_AFTER_MS) return 'printing';
  if (act.noAnswer || act.challenges >= SILENT_AFTER_CHALLENGES) return 'silent';
  // Quiet since when: the newest open/back marker, else when the port was seen open, else its oldest kept line.
  var since = act.start !== null ? act.start : Number.isFinite(port.opened_at) ? port.opened_at : act.firstTs;
  if (since !== null && t - since >= SILENT_AFTER_MS) return 'silent';
  return 'connecting';
}

/** "esp32:esp32:esp32c6" → "ESP32-C6"; else the catalogue's name for it; else the adapter's family, shortened. */
export function boardShort(fqbn, port) {
  var f = str(fqbn);
  var last = f.split(':').pop() || '';
  var m = /^esp32([a-z]\d+)?$/i.exec(last);
  if (m) return m[1] ? 'ESP32-' + m[1].toUpperCase() : 'ESP32';
  if (/^esp8266$/i.test(last) || /^esp8266:/i.test(f) && !last) return 'ESP8266';
  var cands = port && Array.isArray(port.candidates) ? port.candidates : [];
  for (var i = 0; i < cands.length; i++) if (cands[i] && cands[i].fqbn === f && str(cands[i].name)) return str(cands[i].name).slice(0, 32);
  if (f) return last.slice(0, 32);
  if (cands.length === 1 && cands[0] && str(cands[0].name)) return str(cands[0].name).slice(0, 32);
  var guess = str(port && (port.board_guess || port.chip || port.product));
  var cut = guess.indexOf(' (');
  return (cut > 0 ? guess.slice(0, cut) : guess).slice(0, 32);
}

function shortPort(p) { var s = str(p); var i = s.lastIndexOf('/'); return i >= 0 ? s.slice(i + 1) : s; }

/**
 * Every real board the top bar shows, most urgent first: registered real devices (serial ones with or without
 * their port; network ones online or offline) and ports with no device yet. `rings` maps a port path to its lines
 * (an array, or an object with `lines`); `opts.openedAt` maps a port path to when it was first seen open.
 *   { key, device_id, name, port, portName, board, state, glyph, tone, pulse, auto }
 */
export function boardConnections(devices, ports, rings, now, opts) {
  var openedAt = opts && opts.openedAt ? opts.openedAt : null;
  var withOpened = function (p) {
    if (!p || !openedAt || Number.isFinite(p.opened_at)) return p;
    var t = typeof openedAt.get === 'function' ? openedAt.get(p.port) : openedAt[p.port];
    if (!Number.isFinite(t)) return p;
    var copy = {};
    for (var k in p) copy[k] = p[k];
    copy.opened_at = t;
    return copy;
  };
  var devs = Array.isArray(devices) ? devices : [];
  var list = Array.isArray(ports) ? ports : [];
  var ringOf = function (p) {
    if (!rings || !p) return [];
    var r = typeof rings.get === 'function' ? rings.get(p) : rings[p];
    return Array.isArray(r) ? r : r && Array.isArray(r.lines) ? r.lines : [];
  };
  var used = {};
  var out = [];
  var push = function (key, device, port, name) {
    var act = port ? portActivity(ringOf(port.port)) : portActivity([]);
    var state = connectionState(device, withOpened(port), act, now);
    var s = CONN_STATES[state];
    var path = port ? str(port.port) : str(device && device.transport && device.transport.port);
    out.push({
      key: key, device_id: device ? device.id : null, name: name, port: path, portName: shortPort(path),
      board: boardShort(device && device.board || port && port.board, port), state: state, glyph: s.glyph, tone: s.tone,
      pulse: s.pulse, auto: act.auto,
    });
  };
  for (var i = 0; i < devs.length; i++) {
    var d = devs[i];
    if (!d || d.simulated || !d.transport) continue;
    if (d.transport.type !== 'serial') { push('dev:' + d.id, d, null, str(d.name) || d.id); continue; }
    var hit = null;
    for (var j = 0; j < list.length; j++) if (!used[j] && portMatchesDevice(list[j], d)) { hit = j; break; }
    if (hit !== null) used[hit] = true;
    push('dev:' + d.id, d, hit !== null ? list[hit] : null, str(d.name) || d.id);
  }
  for (var k = 0; k < list.length; k++) {
    var p = list[k];
    if (used[k] || !p || typeof p.port !== 'string') continue;
    // A port that vanished and was never open is not a board on the bench any more.
    if (p.away && p.state !== 'monitor' && p.state !== 'device' && p.state !== 'flashing') continue;
    push('port:' + p.port, null, p, '');
  }
  out.sort(function (a, b) {
    var r = CONN_STATES[b.state].rank - CONN_STATES[a.state].rank;
    if (r) return r;
    return (a.name || a.portName) < (b.name || b.portName) ? -1 : (a.name || a.portName) > (b.name || b.portName) ? 1 : 0;
  });
  return out;
}

/** Simulated devices, for the top bar when no real board is there: how many, how many online. */
export function simSummary(devices) {
  var n = 0;
  var on = 0;
  var devs = Array.isArray(devices) ? devices : [];
  for (var i = 0; i < devs.length; i++) if (devs[i] && devs[i].simulated) { n++; if (devs[i].status === 'online') on++; }
  return { count: n, online: on };
}

/**
 * What the top bar draws: up to `max` chips; more boards collapse into one group chip ("3 boards ●●●") whose
 * dots are the boards' glyphs, most urgent first. With no real board: the simulators (collapsed) and the hint.
 */
export function barModel(entries, sims, maxChips) {
  var list = Array.isArray(entries) ? entries : [];
  var max = maxChips || 2;
  var s = sims || { count: 0, online: 0 };
  if (!list.length) return { mode: 'empty', chips: [], group: null, sims: s.count ? s : null };
  if (list.length <= max) return { mode: 'chips', chips: list, group: null, sims: null };
  var dots = [];
  for (var i = 0; i < list.length && i < 5; i++) dots.push({ glyph: list[i].glyph, tone: list[i].tone, state: list[i].state });
  return { mode: 'group', chips: [], group: { count: list.length, dots: dots, worst: list[0].state }, sims: null };
}

/**
 * Changes worth a toast between two looks at the boards (null `before` = the first look: nothing to say).
 *   kind: connected (became online) · plugged (a new board appeared) · silent (an open board stopped answering) ·
 *         unplugged (a board's port went away)
 */
export function connectionChanges(before, after) {
  var out = [];
  if (!before) return out;
  var prev = {};
  for (var i = 0; i < before.length; i++) if (before[i]) prev[before[i].key] = before[i];
  for (var j = 0; j < (after || []).length; j++) {
    var a = after[j];
    var b = prev[a.key];
    if (a.state === 'online' && (!b || b.state !== 'online')) out.push({ kind: 'connected', entry: a });
    else if (!b || b.state === 'unplugged') { if (a.state !== 'unplugged') out.push({ kind: 'plugged', entry: a }); }
    else if (a.state === 'silent' && b.state !== 'silent') out.push({ kind: 'silent', entry: a });
    else if (a.state === 'unplugged' && b.state !== 'unplugged') out.push({ kind: 'unplugged', entry: a });
  }
  return out;
}

/** The connection entry of one real device (null for simulators), from the studio's state: devices, ports, rings. */
export function deviceConnection(state, device, now, opts) {
  if (!state || !device || device.simulated || !device.transport) return null;
  var ports = state.ports && typeof state.ports.values === 'function' ? Array.from(state.ports.values()) : [];
  var list = boardConnections([device], ports, state.serial, now, opts || (state.openedAt ? { openedAt: state.openedAt } : null));
  for (var i = 0; i < list.length; i++) if (list[i].device_id === device.id) return list[i];
  return null;
}
