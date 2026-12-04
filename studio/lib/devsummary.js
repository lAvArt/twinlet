// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Device facts the device manager (studio) and the panel's Devices tab both show (docs/design/11-studio-ia.md
// § 12.10): a board's family, the baud rates on offer, a device's settings in one line, the pending queue. Pure.
//
// Written in the plain JavaScript the shell plugin's lib/model.js also speaks: the plugin has the same functions
// with the same results, and tests/plugin/parity-test.mjs feeds both the same fixtures.

/** The board families in the order the chips show them. */
export var FAMILY_IDS = ['esp32', 'esp8266', 'avr', 'megaavr', 'samd', 'rp2040', 'renesas', 'nrf52', 'linux', 'unknown'];

var PLATFORM_FAMILY = [
  [/^(esp32|arduino:esp32)(:|$)/, 'esp32'], [/^esp8266(:|$)/, 'esp8266'], [/^arduino:avr(:|$)/, 'avr'],
  [/^arduino:megaavr(:|$)/, 'megaavr'], [/^arduino:samd(:|$)/, 'samd'], [/^(rp2040|arduino:mbed_rp2040)(:|$)/, 'rp2040'],
  [/^arduino:renesas/, 'renesas'], [/^arduino:mbed_nano(:|$)/, 'nrf52'],
];

function str(v) { return typeof v === 'string' ? v : ''; }

/** The family of an FQBN from its platform part ('esp32:esp32:esp32c6' → 'esp32'); null when not one of them. */
export function familyOf(fqbn) {
  var f = str(fqbn);
  if (!f) return null;
  for (var i = 0; i < PLATFORM_FAMILY.length; i++) if (PLATFORM_FAMILY[i][0].test(f)) return PLATFORM_FAMILY[i][1];
  return null;
}

/** The family a device is filed under: its board's; a Linux board without one is 'linux'; otherwise 'unknown'. */
export function deviceFamily(device) {
  var fam = familyOf(device && device.board);
  if (fam) return fam;
  return device && device.kind === 'linux' ? 'linux' : 'unknown';
}

/** The usual speeds first (115200 is the default; 74880 is what an ESP8266 prints its boot messages at), then the rest. */
export var COMMON_BAUD_RATES = [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600, 1500000, 2000000];
export var OTHER_BAUD_RATES = [300, 600, 1200, 2400, 4800, 14400, 28800, 31250, 76800, 128000, 250000, 256000, 500000, 1000000];
export var DEFAULT_BAUD_RATE = 115200;
export var MIN_BAUD = 300;
export var MAX_BAUD = 4000000;

/** Is this a speed the port can be opened at (a whole number the daemon accepts)? */
export function validBaud(v) {
  return typeof v === 'number' && Math.floor(v) === v && v >= MIN_BAUD && v <= MAX_BAUD;
}

/** "250 ms", "5 s", "1.5 s", "2 min", "1 h". */
export function intervalText(ms) {
  if (typeof ms !== 'number' || !(ms > 0)) return '';
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) { var s = Math.round(ms / 100) / 10; return (Math.floor(s) === s ? String(s) : s.toFixed(1)) + ' s'; }
  if (ms < 3600000) { var m = Math.round(ms / 6000) / 10; return (Math.floor(m) === m ? String(m) : m.toFixed(1)) + ' min'; }
  var h = Math.round(ms / 360000) / 10;
  return (Math.floor(h) === h ? String(h) : h.toFixed(1)) + ' h';
}

function shortPort(p) { var s = str(p); var i = s.lastIndexOf('/'); return i >= 0 ? s.slice(i + 1) : s; }

/** "esp32:esp32:esp32c6" → "ESP32-C6"; other boards: the FQBN's last part. */
export function boardLabel(fqbn) {
  var f = str(fqbn);
  if (!f) return '';
  var last = f.split(':').pop() || '';
  var m = /^esp32([a-z]\d+)?$/i.exec(last);
  if (m) return m[1] ? 'ESP32-' + m[1].toUpperCase() : 'ESP32';
  return last;
}

/**
 * How a device is reached, as data the views put into words:
 *   type   usb | lan | ssh | sim | none
 *   port, portName, baud, present (the port is plugged in now), address (LAN peer), target (SSH)
 * `ports` is the list of SerialPort objects present now (for `present`).
 */
export function connectionOf(device, ports) {
  var out = { type: 'none', port: '', portName: '', baud: null, present: false, address: '', target: '' };
  if (!device) return out;
  if (device.simulated) { out.type = 'sim'; return out; }
  var tr = device.transport || {};
  if (tr.type === 'serial') {
    out.type = 'usb';
    out.port = str(tr.port);
    out.portName = shortPort(tr.port);
    out.baud = typeof tr.baud === 'number' ? tr.baud : DEFAULT_BAUD_RATE;
    var list = Array.isArray(ports) ? ports : [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p && !p.away && (p.port === tr.port || (p.device_id && p.device_id === device.id))) { out.present = true; break; }
    }
  } else if (tr.type === 'tcp') {
    out.type = 'lan';
    out.address = str(tr.peer);
  } else if (tr.type === 'ssh') {
    out.type = 'ssh';
    out.target = str(tr.target);
  }
  return out;
}

/**
 * A device's settings in one line, as keyed parts the views translate: [{k, v}] with k one of
 * usb, missing (USB port not plugged in), baud, lan, ssh, sim, board, every, protocol.
 */
export function settingsSummary(device, ports) {
  var out = [];
  if (!device) return out;
  var c = connectionOf(device, ports);
  if (c.type === 'usb') {
    out.push({ k: c.present ? 'usb' : 'missing', v: c.portName });
    out.push({ k: 'baud', v: c.baud });
  } else if (c.type === 'lan') out.push({ k: 'lan', v: c.address });
  else if (c.type === 'ssh') out.push({ k: 'ssh', v: c.target });
  else if (c.type === 'sim') out.push({ k: 'sim', v: '' });
  if (str(device.board)) out.push({ k: 'board', v: boardLabel(device.board) });
  if (typeof device.interval_ms === 'number') out.push({ k: 'every', v: intervalText(device.interval_ms) });
  if (device.bridge && str(device.bridge.format)) out.push({ k: 'protocol', v: device.bridge.format });
  return out;
}

/**
 * LAN devices waiting for approval, oldest first, without the ones a person put off ("Not now") in this browser:
 *   { id, name, address, board, seen }
 * `hidden` is an array of ids or an object {id: true}.
 */
export function pendingQueue(devices, hidden) {
  var list = Array.isArray(devices) ? devices : [];
  var hide = {};
  if (Array.isArray(hidden)) { for (var i = 0; i < hidden.length; i++) hide[hidden[i]] = true; } else if (hidden && typeof hidden === 'object') hide = hidden;
  var out = [];
  for (var j = 0; j < list.length; j++) {
    var d = list[j];
    if (!d || d.status !== 'pending' || hide[d.id] === true) continue;
    var tr = d.transport || {};
    out.push({ id: d.id, name: str(d.name) || d.id, address: tr.type === 'tcp' ? str(tr.peer) : '', board: boardLabel(d.board), seen: typeof d.last_seen === 'number' ? d.last_seen : null });
  }
  out.sort(function (a, b) {
    var x = a.seen === null ? Infinity : a.seen;
    var y = b.seen === null ? Infinity : b.seen;
    return x !== y ? x - y : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return out;
}
