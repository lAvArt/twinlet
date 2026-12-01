// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Fake host for dev.html: reads a workspace folder (default: the bundled demo), turns it into bridge payloads the way
// the studio does from the control API, and drives the map view. Used by test/render.sh for the headless check.

import { createMapView } from './index.js';

const q = new URLSearchParams(location.search);
const dataBase = q.get('data') || '../../demo';
const maxDevices = q.has('devices') ? Number(q.get('devices')) : Infinity;
const maxContexts = q.has('contexts') ? Number(q.get('contexts')) : Infinity;
const row = q.has('t') ? Number(q.get('t')) : 72; // 18:00 in the recorded day: the evening peak
const snapshot = q.get('snapshot') === '1';
if (snapshot) document.body.classList.add('snapshot');

const logEl = document.getElementById('log');
const reportEl = document.getElementById('report');
const events = [];
const errors = [];
function log(name, payload) {
  events.push(name);
  logEl.textContent = `${name} ${JSON.stringify(payload)}\n` + logEl.textContent.slice(0, 4000);
}

async function getJSON(path) {
  const r = await fetch(new URL(path, new URL(dataBase.replace(/\/?$/, '/'), location.href)));
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

async function getText(path) {
  const r = await fetch(new URL(path, new URL(dataBase.replace(/\/?$/, '/'), location.href)));
  return r.ok ? r.text() : '';
}

const short = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1));

/** The value of each metric at replay row `i` (what a live studio would get from telemetry). */
async function replayValues(sim, i) {
  const out = {};
  for (const m of sim?.metrics || []) {
    if (m.signal?.kind !== 'replay') continue;
    const lines = (await getText(m.signal.file)).trim().split('\n');
    const header = lines[0].split(',');
    const rows = lines.slice(1);
    const col = header.indexOf(m.signal.column);
    const cells = rows[Math.max(0, Math.min(rows.length - 1, i))]?.split(',');
    if (col > 0 && cells) out[m.key] = { value: Number(cells[col]), unit: m.unit || '' };
  }
  return out;
}

function inRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

async function main() {
  const ws = await getJSON('workspace.json');
  const demo = await getJSON('demo.json').catch(() => null);
  document.getElementById('chip').textContent = demo?.chip || '';
  const themes = { dark: await (await fetch('fixtures/theme-dark.json')).json(), light: await (await fetch('fixtures/theme-light.json')).json() };

  const view = await createMapView(document.getElementById('map'), { dataBase });
  let readyInfo = null;
  for (const name of ['ready', 'picked', 'placed', 'contextDrawn', 'buildingPicked', 'cameraChanged', 'modeChanged', 'error']) {
    view.on(name, (p) => {
      log(name, p);
      if (name === 'error') errors.push(p);
      if (name === 'ready') readyInfo = p;
    });
  }

  await view.call('setTheme', themes[q.get('theme') || 'dark']);
  await view.call('setAreas', ws.areas || []);

  const sims = new Map((ws.sims || []).map((s) => [s.id, s]));
  const values = new Map();
  const devices = [];
  for (const d of (ws.devices || []).filter((d) => d.position).slice(0, maxDevices)) {
    const v = await replayValues(sims.get(d.id), row);
    values.set(d.id, v);
    const first = v.no2 ? ['no2', v.no2] : Object.entries(v)[0];
    devices.push({
      id: d.id,
      name: d.name,
      position: d.position,
      status: 'online',
      simulated: d.simulated,
      badge: first ? `${first[0] === 'no2' ? 'NO2 ' : ''}${short(first[1].value)}`.slice(0, 16) : null,
      state: 'normal',
    });
  }

  // Evaluate the demo's threshold rules on this replay row, as the daemon would on live samples.
  const contexts = [];
  for (const c of (ws.contexts || []).slice(0, maxContexts)) {
    const ring = c.footprint.coordinates[0];
    const members = devices.filter((d) => inRing([d.position.lon, d.position.lat], ring));
    let state = 'unknown';
    let badge = `${members.length} device${members.length === 1 ? '' : 's'}`;
    for (const r of (ws.rules || []).filter((r) => r.scope?.context_id === c.id && r.kind === 'threshold')) {
      const vals = members.map((d) => values.get(d.id)?.[r.metric]?.value).filter((x) => Number.isFinite(x));
      if (vals.length) {
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        state = avg > r.value ? 'triggered' : 'ok';
        badge = `${r.metric.toUpperCase()} avg ${short(avg)}`;
        if (state === 'triggered') for (const d of members) d.state = 'triggered';
      }
    }
    contexts.push({ id: c.id, name: c.name, footprint: c.footprint, base_m: c.base_m ?? 0, height_m: c.height_m ?? null, tone: c.tone ?? 1, state, badge });
  }

  await view.call('setDevices', devices);
  await view.call('setContexts', contexts);
  await view.call('setModels', { assets: ws.models || [], instances: ws.model_instances || [] });
  await view.call('setOptions', { labels: true, reduced_motion: snapshot });
  const cam = await view.call('fit', { all: true });
  const inst = (ws.model_instances || [])[0];
  if (q.get('focus') === 'model' && inst) {
    // Close-up of the sample model: proves the three.js layer draws, at a scale where a 6 m shed is visible.
    await view.call('setCamera', { camera: { lat: inst.position.lat, lon: inst.position.lon, zoom: 19.6, pitch: 60, bearing: 20 }, animate: false });
  } else {
    await view.call('setCamera', { camera: { lat: cam.lat, lon: cam.lon, zoom: cam.zoom + 0.55, pitch: 50, bearing: -15 }, animate: false });
  }

  // Wire the side panel.
  document.querySelectorAll('[data-mode]').forEach((b) =>
    b.addEventListener('click', () => view.call('setMode', { mode: b.dataset.mode, subject_id: devices[0]?.id ?? null })),
  );
  document.querySelectorAll('[data-theme]').forEach((b) => b.addEventListener('click', () => view.call('setTheme', themes[b.dataset.theme])));
  document.querySelector('[data-fit]').addEventListener('click', () => view.call('fit', { all: true }));
  document.querySelector('[data-pulse]').addEventListener('click', () => view.call('setDevices', devices.map((d) => ({ ...d, pulse: true }))));

  const idle = await view.call('whenIdle', null);
  const report = {
    ok: idle.ok && errors.length === 0,
    idle,
    version: readyInfo?.version ?? null,
    webgl: readyInfo?.webgl ?? null,
    counts: { areas: (ws.areas || []).length, devices: devices.length, contexts: contexts.length, models: (ws.model_instances || []).length },
    contexts: contexts.map((c) => ({ id: c.id, state: c.state, badge: c.badge })),
    attribution: document.querySelector('.tw-attribution')?.textContent ?? '',
    camera: await view.call('getCamera', null),
    events: [...new Set(events)],
    errors,
    resources: performance.getEntriesByType('resource').map((e) => e.name),
  };
  reportEl.textContent = JSON.stringify(report, null, 1);
  window.__twReport = report;
  document.documentElement.dataset.idle = 'true';
}

main().catch((e) => {
  errors.push({ code: 'DEV_PAGE', message: String(e?.message || e) });
  window.__twReport = { ok: false, errors };
  reportEl.textContent = JSON.stringify(window.__twReport, null, 1);
  document.documentElement.dataset.idle = 'true';
});
