// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Pure view models: data in, plain objects out. Nothing here touches the DOM, so it is unit-tested directly.

import { SERIAL_RING_LINES } from './version.js';

// Status is a shape plus a word, never colour alone (05-ux.md).
export const STATUS_SHAPES = { online: '●', offline: '○', never_seen: '◌', simulated: '◍', pending: '!' };

export function statusOf(device) {
  if (!device) return 'never_seen';
  if (device.status === 'pending') return 'pending';
  if (device.simulated && device.status === 'online') return 'simulated';
  return ['online', 'offline', 'never_seen'].includes(device.status) ? device.status : 'never_seen';
}

export function statusShape(device) {
  return STATUS_SHAPES[statusOf(device)];
}

/** "4 s ago", "3 h ago"; t is the i18n function, now in ms. */
export function ago(ts, now, t) {
  if (!Number.isFinite(ts)) return t('time.never');
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return t('time.seconds', s);
  const m = Math.round(s / 60);
  if (m < 60) return t('time.minutes', m);
  const h = Math.round(m / 60);
  if (h < 48) return t('time.hours', h);
  return t('time.days', Math.round(h / 24));
}

export function formatValue(value, unit) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value === 'number') {
    const v = Number.isInteger(value) ? String(value) : (Math.round(value * 10) / 10).toFixed(1);
    return unit ? `${v} ${unit}` : v;
  }
  const text = String(value);
  return unit ? `${text} ${unit}` : text;
}

/** Short summary for a device row, e.g. "temp 21.4 C · led off". */
export function valueSummary(device, latest, max = 2) {
  if (!device || !Array.isArray(device.metrics)) return '';
  const parts = [];
  for (const m of device.metrics) {
    if (parts.length >= max) break;
    const sample = latest && latest.get ? latest.get(m.key) : undefined;
    if (!sample) continue;
    parts.push(`${m.key} ${formatValue(sample.value, m.unit)}`);
  }
  return parts.join(' · ');
}

export function deviceRow(device, latest, now, t) {
  const status = statusOf(device);
  const summary = valueSummary(device, latest);
  let freshness = '';
  if (status === 'offline' || status === 'never_seen') freshness = status === 'never_seen' ? t('device.never_seen') : t('device.last_seen', ago(device.last_seen, now, t));
  else if (device.last_seen) freshness = ago(device.last_seen, now, t);
  return {
    id: device.id,
    name: device.name || device.id,
    shape: STATUS_SHAPES[status],
    status,
    statusWord: t(`status.${status}`),
    summary,
    freshness,
    placed: !!device.position,
  };
}

/**
 * Why a device needs a look, even while its row is folded: a rule about it is triggered, it waits for approval
 * (a new LAN device), or it went offline. Most urgent first. `rules` is an iterable of Rule objects.
 */
export function deviceAttention(device, rules) {
  const reasons = [];
  if (!device) return { flag: false, reasons, mark: '' };
  for (const r of rules || []) {
    if (r && r.state === 'triggered' && r.scope?.device_id === device.id) { reasons.push('rule'); break; }
  }
  if (device.status === 'pending') reasons.push('pending');
  if (device.status === 'offline') reasons.push('offline');
  const mark = reasons[0] === 'rule' ? '▲' : reasons[0] === 'pending' ? '!' : reasons[0] === 'offline' ? '○' : '';
  return { flag: reasons.length > 0, reasons, mark };
}

// ---- the list's filter chips and the inspector's primary actions (11-studio-ia.md; the panel's lib/model.js has
// the same rules, held equal by tests/plugin/parity-test.mjs) ----

/** The rail's filter chips, one at a time. */
export const FILTER_CHIPS = ['all', 'online', 'alerts', 'real', 'simulated'];

/** Does a device pass a filter chip? "alerts": a rule about it is triggered or it waits for approval. */
export function chipMatches(chip, device, rules) {
  if (!device || typeof device !== 'object') return false;
  if (chip === 'online') return device.status === 'online';
  if (chip === 'alerts') return deviceAttention(device, rules).reasons.some((r) => r === 'rule' || r === 'pending');
  if (chip === 'real') return device.simulated !== true;
  if (chip === 'simulated') return device.simulated === true;
  return true;
}

const ACRONYMS = ['led', 'rgb', 'pwm', 'ir', 'uv', 'gps', 'adc', 'dac', 'io', 'ota', 'co2', 'usb'];
const IDENTIFY_LIKE = /^(identify|ident|locate|find_me|blink|wink|ping|beep|flash_led)$/;

/** A command's label as a button says it: the author's label as written, else the name ("led" → "LED", "set_mode" → "Set mode", "cue" → "Cue"). */
export function commandTitle(cmd) {
  if (!cmd || typeof cmd !== 'object') return '';
  if (typeof cmd.label === 'string' && cmd.label.trim()) return cmd.label.trim().slice(0, 40);
  const words = String(cmd.name || '').replace(/_/g, ' ').trim();
  if (!words) return '';
  return words.split(' ').map((w, i) => (ACRONYMS.includes(w.toLowerCase()) ? w.toUpperCase() : i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

/**
 * At most three actions for the inspector's (and the panel's) primary strip, from what the device declares:
 * a command without arguments (an identify-like one first) → {kind: 'button'}; a command with one text argument →
 * {kind: 'choose', arg}; a command with one on/off argument → {kind: 'toggle', arg, current, next} where `current` is
 * what the device last reported (`values[arg]`, else `values[name]`; null when unknown) and `next` what a click sends.
 * Then more buttons and toggles while there is room. `values` is {metric: latest value}.
 */
export function primaryActions(commands, values, max = 3) {
  const list = (Array.isArray(commands) ? commands : []).filter((c) => c && typeof c === 'object' && typeof c.name === 'string').slice(0, 12);
  const vals = values && typeof values === 'object' ? values : {};
  const argsOf = (c) => (c.args && typeof c.args === 'object' ? Object.keys(c.args) : []);
  const buttons = list.filter((c) => argsOf(c).length === 0);
  const strings = list.filter((c) => argsOf(c).length === 1 && c.args[argsOf(c)[0]] === 'string');
  const toggles = list.filter((c) => argsOf(c).length === 1 && c.args[argsOf(c)[0]] === 'bool');
  buttons.sort((a, b) => (IDENTIFY_LIKE.test(b.name) ? 1 : 0) - (IDENTIFY_LIKE.test(a.name) ? 1 : 0));
  const out = [];
  const button = (c) => ({ kind: 'button', name: c.name, title: commandTitle(c), arg: '', current: null, next: null });
  const choose = (c) => ({ kind: 'choose', name: c.name, title: commandTitle(c), arg: argsOf(c)[0], current: typeof vals[argsOf(c)[0]] === 'string' ? vals[argsOf(c)[0]] : typeof vals[c.name] === 'string' ? vals[c.name] : null, next: null });
  const toggle = (c) => {
    const a = argsOf(c)[0];
    const cur = typeof vals[a] === 'boolean' ? vals[a] : typeof vals[c.name] === 'boolean' ? vals[c.name] : null;
    return { kind: 'toggle', name: c.name, title: commandTitle(c), arg: a, current: cur, next: cur !== true };
  };
  if (buttons[0]) out.push(button(buttons[0]));
  if (strings[0]) out.push(choose(strings[0]));
  if (toggles[0]) out.push(toggle(toggles[0]));
  for (const c of buttons.slice(1)) if (out.length < max) out.push(button(c));
  for (const c of toggles.slice(1)) if (out.length < max) out.push(toggle(c));
  return out.slice(0, max);
}

/** How the device is connected, as a short badge: sim | usb | net | ssh | '' (the words come from i18n). */
export function transportBadge(device) {
  if (!device) return '';
  if (device.simulated) return 'sim';
  const type = device.transport?.type;
  return type === 'serial' ? 'usb' : type === 'tcp' ? 'net' : type === 'ssh' ? 'ssh' : '';
}

/** A context's folded row: member count and one state mark (▲ a rule is triggered, ▣ otherwise). */
export function contextState(context, summary, rules) {
  const triggered = [...(rules || [])].some((r) => r && r.state === 'triggered' && r.scope?.context_id === context?.id);
  const total = Number.isFinite(summary?.devices?.total) ? summary.devices.total : (context?.members || []).length;
  return { triggered, members: total, online: summary?.devices?.online ?? null, mark: triggered ? '▲' : '▣' };
}

/** Sort: online first, then simulated, pending, offline, never seen; then by name. */
export function sortDevices(devices) {
  const order = { pending: 0, online: 1, simulated: 2, offline: 3, never_seen: 4 };
  return [...devices].sort((a, b) => (order[statusOf(a)] - order[statusOf(b)]) || String(a.name).localeCompare(String(b.name)));
}

export function filterDevices(devices, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return devices;
  return devices.filter((d) => [d.name, d.id, ...(d.tags || [])].some((x) => String(x || '').toLowerCase().includes(q)));
}

export function contextRow(context, summary, t) {
  const total = summary?.devices?.total;
  const online = summary?.devices?.online;
  const first = summary?.metrics?.find((m) => m.avg !== undefined && m.avg !== null) || summary?.metrics?.[0];
  const parts = [];
  if (first) {
    const v = first.avg ?? first.last;
    if (v !== undefined && v !== null) parts.push(t('context.avg', first.metric, formatValue(typeof v === 'object' ? v.value : v, first.unit)));
  }
  if (Number.isFinite(total)) parts.push(t('context.online', online ?? 0, total));
  return { id: context.id, name: context.name || context.id, shape: '▣', tone: context.tone || 1, summary: parts.join(' · ') };
}

export const EVENT_SHAPES = {
  rule_triggered: '▲', rule_cleared: '△', device_online: '●', device_offline: '○', device_pending: '!',
  firmware_changed: '↻', command_sent: '→', command_acked: '✓', command_failed: '×', flash_done: '↻',
  approval_requested: '?', approval_decided: '✓', auth_failed: '×',
};

export function eventRow(event, now, t) {
  return {
    id: event.id,
    shape: EVENT_SHAPES[event.type] || '·',
    type: event.type,
    typeWord: t(`event.${event.type}`),
    message: String(event.message ?? ''),
    when: ago(event.ts, now, t),
    deviceId: event.device_id || null,
    contextId: event.context_id || null,
  };
}

/** Which events the live region announces (05-ux.md: "Desk sensor went offline" and rule changes). */
export function announcement(event, devices, t) {
  const name = (id) => devices.get(id)?.name || id;
  switch (event.type) {
    case 'device_offline': return t('announce.offline', name(event.device_id));
    case 'device_online': return t('announce.online', name(event.device_id));
    case 'rule_triggered': return t('announce.rule_triggered', String(event.message ?? ''));
    case 'rule_cleared': return t('announce.rule_cleared', String(event.message ?? ''));
    default: return null;
  }
}

/** Fixed-size ring of serial lines for one port, ordered by seq; keeps the newest SERIAL_RING_LINES. */
export class SerialRing {
  constructor(capacity = SERIAL_RING_LINES) {
    this.capacity = capacity;
    this.lines = [];
    this.lastSeq = -1;
    this.dropped = 0;
  }

  /** Adds lines, ignoring any seq already held (backfill and live notifications may overlap). */
  push(lines) {
    let added = 0;
    for (const line of lines || []) {
      if (!line || typeof line.seq !== 'number') continue;
      if (line.seq <= this.lastSeq) {
        if (this.lines.some((l) => l.seq === line.seq)) continue;
        // An older line arriving late (backfill): insert in order.
        const i = this.lines.findIndex((l) => l.seq > line.seq);
        this.lines.splice(i < 0 ? this.lines.length : i, 0, normLine(line));
      } else {
        this.lines.push(normLine(line));
        this.lastSeq = line.seq;
      }
      added++;
    }
    if (this.lines.length > this.capacity) {
      const over = this.lines.length - this.capacity;
      this.lines.splice(0, over);
      this.dropped += over;
    }
    return added;
  }

  /** A marker written by the studio itself (shown like the daemon's info lines). */
  mark(text, ts = Date.now()) {
    this.lines.push({ seq: null, ts, dir: 'info', text: String(text) });
    if (this.lines.length > this.capacity) this.lines.shift();
  }

  clear() {
    this.lines = [];
  }

  view(filter) {
    const q = String(filter || '');
    return q ? this.lines.filter((l) => l.text.includes(q)) : this.lines;
  }
}

function normLine(line) {
  return { seq: line.seq, ts: line.ts, dir: line.dir === 'tx' || line.dir === 'info' ? line.dir : 'rx', text: String(line.text ?? '') };
}

/** How a line is displayed: Twinlet's own markers are set apart as "— … —". */
export function lineText(line) {
  return line.dir === 'info' ? `— ${line.text} —` : line.dir === 'tx' ? `> ${line.text}` : line.text;
}

export function formatClock(ts) {
  const d = new Date(ts);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/**
 * Live preview for "Make this a device": guesses how lines read, the way the bridge's `auto` format does
 * (json → kv → csv). The daemon does the real parsing; this only shows the user what to expect.
 */
export function previewBridge(lines) {
  const texts = (lines || []).filter((l) => l.dir === 'rx').map((l) => l.text.trim()).filter(Boolean).slice(-20);
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i];
    if (text.startsWith('{')) {
      try {
        const obj = JSON.parse(text);
        const values = {};
        for (const [k, v] of Object.entries(obj)) if (typeof v === 'number' || typeof v === 'boolean') values[k] = v;
        if (Object.keys(values).length) return { format: 'json', values };
      } catch {
        // not JSON; try the next format
      }
    }
    const kv = [...text.matchAll(/([A-Za-z_][\w.]{0,23})\s*[=:]\s*(-?\d+(?:\.\d+)?)/g)];
    if (kv.length) {
      const values = {};
      for (const [, k, v] of kv) values[k] = Number(v);
      return { format: 'kv', values };
    }
    const parts = text.split(/[,;\t]/).map((p) => p.trim());
    if (parts.length > 1 && parts.every((p) => /^-?\d+(\.\d+)?$/.test(p))) {
      const values = {};
      parts.forEach((p, n) => { values[`v${n + 1}`] = Number(p); });
      return { format: 'csv', values };
    }
  }
  return null;
}

/** True when the loaded workspace is the bundled demo (Newcastle replay): CR3's chip must then be shown. */
export function isDemoWorkspace(areas, devices) {
  if ((areas || []).some((a) => a && (a.source === 'bundled' || a.id === 'demo'))) return true;
  for (const d of devices || []) if (Array.isArray(d.tags) && d.tags.includes('demo')) return true;
  return false;
}

/** Points for a sparkline: [{ts, value}] → SVG polyline string in a w×h box. */
export function sparkline(points, w, h) {
  const nums = (points || []).filter((p) => typeof p.value === 'number');
  if (nums.length < 2) return '';
  const t0 = nums[0].ts;
  const t1 = nums[nums.length - 1].ts;
  let lo = Math.min(...nums.map((p) => p.value));
  let hi = Math.max(...nums.map((p) => p.value));
  if (hi === lo) { hi += 1; lo -= 1; }
  const span = t1 - t0 || 1;
  return nums.map((p) => `${(((p.ts - t0) / span) * w).toFixed(1)},${(h - ((p.value - lo) / (hi - lo)) * h).toFixed(1)}`).join(' ');
}

/** Builds command arguments from form strings according to the declared ArgType. */
export function coerceArgs(decl, raw) {
  const out = {};
  for (const [name, type] of Object.entries(decl?.args || {})) {
    const v = raw[name];
    if (type === 'bool') out[name] = v === true || v === 'true' || v === 'on';
    else if (type === 'int') { const n = parseInt(v, 10); if (!Number.isFinite(n)) throw new Error(name); out[name] = n; }
    else if (type === 'number') { const n = Number(v); if (v === '' || !Number.isFinite(n)) throw new Error(name); out[name] = n; }
    else out[name] = String(v ?? '');
  }
  return out;
}

/** "When average temp over 5 min is above 28, for 1 min, tell me." → Rule (contracts $defs/Rule). */
export function buildRule({ id, name, scope, aggregate, metric, windowMin, op, value, holdMin }) {
  const num = Number(value);
  return {
    id, name,
    scope,
    kind: 'threshold',
    metric,
    aggregate,
    window_s: Math.round(Number(windowMin || 0) * 60),
    op,
    value: Number.isFinite(num) && String(value).trim() !== '' ? num : String(value),
    hold_s: Math.round(Number(holdMin || 0) * 60),
    enabled: true,
  };
}

export function slug(text) {
  const out = String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s_-]/g, '').trim()
    .replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return out || 'item';
}

// studio.open's `view` values (contracts/control-api/methods.json) that the page acts on when it loads.
export const START_VIEWS = ['map', 'sketch', 'serial', 'events', 'about'];

/**
 * What `twinlet studio` / studio.open asked the page to show first: `?view=…&device=…&context=…` from the address
 * the daemon opened. Unknown views and ids that are not plain slugs are ignored.
 */
// map.snapshot: the daemon opens `/?snapshot=<json>` in a headless browser. The spec is {camera?, device_id?,
// context_id?, width, height, labels}; anything malformed means "not a snapshot" (the normal studio loads).
export function snapshotSpec(search) {
  let q;
  try { q = new URLSearchParams(String(search || '')); } catch { return null; }
  const raw = q.get('snapshot');
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const id = (x) => (typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(x) ? x : null);
    const cam = v.camera && typeof v.camera === 'object' && Number.isFinite(v.camera.lat) && Number.isFinite(v.camera.lon) ? v.camera : null;
    const num = (x, lo, hi, dflt) => (Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : dflt);
    return {
      camera: cam, device_id: id(v.device_id), context_id: id(v.context_id), labels: v.labels !== false,
      pitch: num(v.pitch, 0, 80, SNAPSHOT_PITCH), bearing: num(v.bearing, -360, 360, 0),
    };
  } catch {
    return null;
  }
}

// A device or context snapshot without an explicit camera is framed by the view's own `fit` (the same framing as
// Fly to selection) from this tilt, so the region and its members are in the picture whatever their size.
export const SNAPSHOT_PITCH = 50;

/** Point the map for a snapshot spec: its camera, else tilt to spec.pitch/bearing and `fit` the device or context. */
export async function frameSnapshot(map, snap) {
  if (snap.camera) return map.call('setCamera', { camera: snap.camera, animate: false });
  if (!snap.device_id && !snap.context_id) return null;
  const here = await map.call('getCamera');
  await map.call('setCamera', { camera: { lat: here.lat, lon: here.lon, pitch: snap.pitch, bearing: snap.bearing }, animate: false });
  return map.call('fit', snap.device_id ? { device_id: snap.device_id } : { context_id: snap.context_id });
}

export function startView(search) {
  let q;
  try { q = new URLSearchParams(String(search || '')); } catch { return { view: null, device_id: null, context_id: null }; }
  const id = (v) => (typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v) ? v : null);
  const view = q.get('view');
  return { view: START_VIEWS.includes(view) ? view : null, device_id: id(q.get('device')), context_id: id(q.get('context')) };
}
