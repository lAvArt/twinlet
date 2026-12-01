// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The studio's state and how control-API notifications change it. `reduce` is pure apart from mutating the state
// object it is given, and returns the names of the parts that changed so the UI repaints only those.

import { SerialRing } from './models.js';

export const TOPICS = ['devices', 'telemetry', 'logs', 'events', 'approvals', 'jobs', 'map', 'contexts', 'sims', 'serial', 'theme'];

export function createState() {
  return {
    conn: 'connecting',
    status: null,
    devices: new Map(),
    latest: new Map(), // device id → Map(metric → {value, ts})
    contexts: new Map(),
    summaries: new Map(), // context id → context.summary result
    rules: new Map(),
    events: [],
    approvals: new Map(), // id → {approval, method, params_summary}
    approvalOutcomes: new Map(), // id → 'approved' | 'denied' | 'expired', for requests decided elsewhere
    sims: new Map(),
    ports: new Map(), // port → SerialPort (+ away: true when it vanished while open)
    serial: new Map(), // port → SerialRing
    jobs: new Map(),
    theme: null,
    map: { home: null, areas: [], attribution: '', network: false },
    models: { models: [], instances: [] },
    logs: [],
    selection: null, // {kind: 'device'|'context', id}
    focus: null, // last map.focus request
  };
}

const MAX_EVENTS = 500;
const MAX_LOGS = 500;

export function ring(state, port) {
  let r = state.serial.get(port);
  if (!r) {
    r = new SerialRing();
    state.serial.set(port, r);
  }
  return r;
}

export function setPorts(state, ports) {
  const next = new Map();
  for (const p of ports || []) if (p && typeof p.port === 'string') next.set(p.port, { ...p, away: false });
  // A port that disappears while it is open in the monitor is kept as "away": native-USB boards drop off the bus
  // on reset and upload and come back; the monitor keeps its text (05-ux.md § Serial tab).
  for (const [name, old] of state.ports) {
    if (next.has(name)) continue;
    const r = state.serial.get(name);
    if (old.state === 'monitor' || old.state === 'device' || old.state === 'flashing' || (r && r.lines.length)) {
      next.set(name, { ...old, away: true });
    }
  }
  state.ports = next;
}

export function upsertDevice(state, device) {
  if (!device || typeof device.id !== 'string') return;
  state.devices.set(device.id, device);
}

export function addSamples(state, samples) {
  for (const s of samples || []) {
    if (!s || typeof s.device_id !== 'string' || typeof s.metric !== 'string') continue;
    let m = state.latest.get(s.device_id);
    if (!m) {
      m = new Map();
      state.latest.set(s.device_id, m);
    }
    const prev = m.get(s.metric);
    if (!prev || !(prev.ts > s.ts)) m.set(s.metric, { value: s.value, ts: s.ts });
    const d = state.devices.get(s.device_id);
    if (d && (!d.last_seen || d.last_seen < s.ts)) state.devices.set(s.device_id, { ...d, last_seen: s.ts });
  }
}

export function addEvent(state, event) {
  if (!event || typeof event.type !== 'string') return false;
  if (state.events.some((e) => e.id === event.id && e.ts === event.ts && e.type === event.type)) return false;
  state.events.unshift(event);
  if (state.events.length > MAX_EVENTS) state.events.length = MAX_EVENTS;
  return true;
}

/** Applies one notification. Returns the list of changed areas (strings) for the UI. */
export function reduce(state, method, params) {
  const p = params || {};
  switch (method) {
    case 'device.changed':
      upsertDevice(state, p.device);
      return ['devices'];
    case 'device.removed':
      state.devices.delete(p.device_id);
      state.latest.delete(p.device_id);
      if (state.selection?.kind === 'device' && state.selection.id === p.device_id) state.selection = null;
      return ['devices', 'selection'];
    case 'telemetry.sample':
      addSamples(state, p.samples);
      return ['telemetry'];
    case 'log.entry':
      if (p.entry) {
        state.logs.unshift(p.entry);
        if (state.logs.length > MAX_LOGS) state.logs.length = MAX_LOGS;
      }
      return ['logs'];
    case 'event.new':
      return addEvent(state, p.event) ? ['events'] : [];
    case 'approval.changed': {
      const a = p.approval;
      if (!a || typeof a.id !== 'string') return [];
      if (a.state === 'pending') state.approvals.set(a.id, { approval: a, method: p.method || '', params_summary: p.params_summary || '' });
      else {
        state.approvals.delete(a.id);
        state.approvalOutcomes.set(a.id, a.state);
        if (state.approvalOutcomes.size > 100) state.approvalOutcomes.delete(state.approvalOutcomes.keys().next().value);
      }
      return ['approvals'];
    }
    case 'job.progress':
      if (typeof p.job_id === 'string') {
        if (p.done) state.jobs.delete(p.job_id);
        else state.jobs.set(p.job_id, { ...state.jobs.get(p.job_id), ...p });
      }
      return ['jobs'];
    case 'map.changed':
      // Re-read with map.show / model.list (methods.json notes); the app does that on these names.
      return ['map:changed:' + (p.what || 'home')];
    case 'map.focus':
      state.focus = p;
      return ['focus'];
    case 'context.changed':
      return [p.what === 'rules' ? 'rules:stale' : 'contexts:stale'];
    case 'sim.changed':
      if (p.sim?.spec?.id) state.sims.set(p.sim.spec.id, p.sim);
      return ['sims'];
    case 'serial.line':
      if (typeof p.port === 'string' && Array.isArray(p.lines)) ring(state, p.port).push(p.lines);
      return ['serial:' + p.port];
    case 'serial.ports_changed':
      setPorts(state, p.ports);
      return ['ports'];
    case 'theme.changed':
      state.theme = p.theme || null;
      return ['theme'];
    default:
      return [];
  }
}

export class Store {
  constructor() {
    this.state = createState();
    this.listeners = new Set();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(changes) {
    if (!changes.length) return;
    for (const fn of this.listeners) {
      try {
        fn(changes, this.state);
      } catch (err) {
        console.error('view update failed', err);
      }
    }
  }

  notify(method, params) {
    this.emit(reduce(this.state, method, params));
  }

  /** Mutate the state with `fn`, then announce `changes`. */
  update(changes, fn) {
    if (fn) fn(this.state);
    this.emit(Array.isArray(changes) ? changes : [changes]);
  }
}
