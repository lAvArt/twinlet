// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Keeps the studio in step with contracts/: constants, error titles, catalogue keys, the map bridge, and the rules
// that make "no phone-home" checkable (no markup sinks, no outside URLs in the page's code).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KEYMAP } from '../lib/keys.js';
import { createMapView } from '../lib/map-stub.js';
import * as V from '../lib/version.js';
import { createDocument } from './fake-dom.js';

const studio = fileURLToPath(new URL('..', import.meta.url));
const repo = join(studio, '..');
const json = (p) => JSON.parse(readFileSync(join(repo, p), 'utf8'));
const project = json('contracts/project.json');
const errors = json('contracts/errors.json').errors;
const defs = json('contracts/data-model/defs.schema.json').$defs;
const methods = json('contracts/control-api/methods.json');
const bridge = json('contracts/viewer/bridge.json');
const en = JSON.parse(readFileSync(join(studio, 'i18n/en.json'), 'utf8'));

/** The studio's own sources: everything except the map module (WP4), tests, tools and generated output. */
function sources(dir = studio, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const rel = p.slice(studio.length);
    if (/^(map|test|tools|vendor)(\/|$)/.test(rel)) continue;
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(js|html|css)$/.test(name)) out.push(p);
  }
  return out;
}

test('constants mirror contracts/project.json', () => {
  assert.equal(V.STUDIO_VERSION, project.version);
  assert.equal(V.CONTRACTS_VERSION, project.contracts_version);
  assert.equal(V.SERIAL_RING_LINES, project.serial.ring_lines);
  assert.equal(V.DEFAULT_BAUD, project.serial.default_baud);
  assert.equal(V.OSM_COPYRIGHT, project.urls.osm_copyright);
  // Approved base tag (decision 5) plus the fixed surface name (CR2), nothing else.
  assert.equal(V.TWINISE_CTA, `${project.urls.twinise_cta}&utm_content=app-about`);
});

test('every error code has a title in the catalogue, matching errors.json', () => {
  const list = Array.isArray(errors) ? errors : Object.values(errors);
  for (const e of list) assert.equal(en[`error.${e.code}.title`], e.title, e.code);
});

test('every literal t(\'key\') in the studio exists in en.json', () => {
  const missing = [];
  for (const file of sources()) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)) if (!(m[1] in en)) missing.push(`${file.slice(studio.length)}: ${m[1]}`);
    for (const m of text.matchAll(/data-i18n="([^"]+)"/g)) if (!(m[1] in en)) missing.push(`${file.slice(studio.length)}: ${m[1]}`);
  }
  for (const k of KEYMAP) if (!(k.label in en)) missing.push(`keymap: ${k.label}`);
  assert.deepEqual(missing, []);
});

test('keys built from contract enums all have words', () => {
  const want = [
    ...defs.Event.properties.type.enum.map((x) => `event.${x}`),
    ...defs.SerialPort.properties.state.enum.map((x) => `serial.state.${x}`),
    ...defs.Config.properties.safety.properties.approval.enum.map((x) => `settings.approval_${x}`),
    ...methods.methods.find((m) => m.method === 'sim.create').params.properties.preset.enum.map((x) => `sim.preset.${x}`),
    ...methods.notifications.find((n) => n.method === 'job.progress').params.properties.kind.enum.map((x) => `jobs.kind.${x}`),
    ...defs.Rule.properties.state.enum.map((x) => `rule.state.${x}`),
    ...['assigned', 'inside'].map((x) => `context.via.${x}`),
  ];
  assert.deepEqual(want.filter((k) => !(k in en)), []);
});

test('the plan-view map implements every call and event name of contracts/viewer/bridge.json', async () => {
  const doc = createDocument();
  const el = doc.createElement('div');
  el.clientWidth = 800;
  el.clientHeight = 500;
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 500 });
  const view = await createMapView(el, { dataBase: '/data' });
  let ready = null;
  view.on('ready', (p) => { ready = p; });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(ready && typeof ready.version === 'string');
  const payloads = {
    setTheme: { mode: 'dark' }, setAreas: [], setDevices: [{ id: 'd', name: 'D', position: { lat: 54.97, lon: -1.61 }, status: 'online' }],
    setContexts: [{ id: 'c', name: 'C', footprint: { type: 'Polygon', coordinates: [[[-1.61, 54.97], [-1.6, 54.97], [-1.6, 54.98], [-1.61, 54.97]]] }, tone: 1, state: 'ok' }],
    setModels: { assets: [], instances: [] }, setCamera: { camera: { lat: 54.97, lon: -1.61, zoom: 15 } }, getCamera: null,
    fit: { all: true }, setSelection: { kind: 'device', id: 'd' }, setMode: { mode: 'navigate' }, setOptions: { labels: true, attribution: false }, whenIdle: null,
  };
  for (const name of Object.keys(bridge.calls)) {
    assert.ok(name in payloads, `test payload for ${name}`);
    await view.call(name, payloads[name]);
  }
  const cam = await view.call('getCamera');
  assert.equal(typeof cam.lat, 'number');
  assert.deepEqual(await view.call('whenIdle'), { ok: true });
  await assert.rejects(view.call('noSuchCall'));
  for (const ev of Object.keys(bridge.events)) assert.equal(typeof view.on(ev, () => {}), 'function', ev);
});

test('no markup sinks or dynamic code anywhere in the studio\'s own sources', () => {
  const bad = /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(|setAttribute\(\s*['"]on|setAttribute\(\s*['"]style/;
  const hits = sources().filter((f) => f.endsWith('.js') && bad.test(readFileSync(f, 'utf8')));
  assert.deepEqual(hits, []);
});

test('no outside host is referenced by the page\'s code except the click-only links', () => {
  // The project's own repository (About's links) is in project.json urls.open_allowed: opened only by a click.
  const allowed = new Set([V.TWINISE_CTA, V.OSM_COPYRIGHT, 'http://www.w3.org/2000/svg', json('contracts/project.json').urls.repository]);
  const found = [];
  for (const f of sources()) {
    for (const m of readFileSync(f, 'utf8').matchAll(/(?:https?|wss?):\/\/[^\s'"`)<>]+/g)) {
      const url = m[0].replace(/[.,;]+$/, '');
      if (!allowed.has(url)) found.push(`${f.slice(studio.length)}: ${url}`);
    }
  }
  assert.deepEqual(found, []);
});

test('the demo credit matches the demo\'s own metadata (demo/demo.json)', async (t) => {
  let demo;
  try { demo = json('demo/demo.json'); } catch { t.skip('demo/ not present'); return; }
  const { DEMO } = await import('../lib/notices.js');
  assert.equal(DEMO.chip, demo.chip);
  const d = new Date(`${demo.recorded.date}T12:00:00Z`);
  assert.equal(DEMO.recorded, d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }));
  const citation = demo.attribution.find((a) => a.citation).citation.replace('https://doi.org/', 'doi:');
  assert.equal(DEMO.citation, citation);
});

test('the studio\'s copy of the lockup is the brand file', () => {
  assert.equal(readFileSync(join(studio, 'brand/powered-by-twinise-dark.svg'), 'utf8'), readFileSync(join(repo, 'assets/brand/powered-by-twinise-dark.svg'), 'utf8'));
});
