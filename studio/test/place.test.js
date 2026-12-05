// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Place search and home on the map (owner feedback: "I can't see a search for the map, set home is terrible to
// use"): the pure helpers (lib/place.js), the search component on the test DOM with a scripted rpc
// (ui/placesearch.js), and Home on the map chrome (ui/mapchrome.js): go home, set home with a named toast and Undo,
// the first download becoming home.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { h, rerender, s as svg } from '../lib/dom.js';
import { createI18n } from '../lib/i18n.js';
import { KEYMAP, actionFor } from '../lib/keys.js';
import * as P from '../lib/place.js';
import { Store } from '../lib/store.js';
import { mountMapChrome } from '../ui/mapchrome.js';
import { createPlaceSearch } from '../ui/placesearch.js';
import { createDocument } from './fake-dom.js';

const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const methods = JSON.parse(readFileSync(new URL('../../contracts/control-api/methods.json', import.meta.url))).methods;
const method = (name) => methods.find((m) => m.method === name);
const tick = () => new Promise((r) => setTimeout(r, 0));

// ---------- pure helpers ----------

test('download sizes: the wanted ones that the service accepts, the largest allowed instead of one it refuses', () => {
  const fetch = method('map.fetch_area').params.properties.radius_m;
  assert.equal(P.RADIUS_MAX, fetch.maximum, 'mirrors the contract maximum');
  assert.equal(P.RADIUS_MIN, fetch.minimum);
  assert.equal(P.DEFAULT_RADIUS, fetch.default);
  // 1500 m is over both the contract (1200) and the default 4 km² limit (a square of side 2 r): 1000 m instead.
  assert.deepEqual(P.radiusChoices(), [200, 400, 800, 1000]);
  assert.deepEqual(P.radiusChoices(1200, 100), [200, 400, 800, 1200]);
  assert.deepEqual(P.radiusChoices(2000, 100), [200, 400, 800, 1500]);
  assert.deepEqual(P.radiusChoices(1200, 1), [200, 400, 500]);
  for (const r of P.radiusChoices()) assert.ok(4 * (r / 1000) ** 2 <= P.MAX_AREA_KM2 && r <= fetch.maximum, `${r} m fits`);
  assert.equal(P.pickRadius('800'), 800);
  assert.equal(P.pickRadius(1500), 400, 'a size that is not offered falls back to the default');
  assert.equal(P.pickRadius(undefined), 400);
  assert.equal(P.pickRadius(1, [200, 500]), 500, 'the nearest to the default when the default is not offered');
});

test('places are shown as name + the rest; positions as "lat, lon"', () => {
  assert.deepEqual(P.splitLabel("Grey's Monument, Grainger Town, Newcastle upon Tyne, England"), { name: "Grey's Monument", rest: 'Grainger Town, Newcastle upon Tyne, England' });
  assert.deepEqual(P.splitLabel('Leicester'), { name: 'Leicester', rest: '' });
  assert.deepEqual(P.splitLabel(''), { name: '', rest: '' });
  assert.equal(P.shortLabel('Newcastle upon Tyne, Tyne and Wear, England, United Kingdom'), 'Newcastle upon Tyne, Tyne and Wear');
  assert.equal(P.shortLabel('x'.repeat(100)).length, 60);
  assert.equal(P.formatLatLon(54.97831, -1.61779), '54.9783, -1.6178');
  assert.equal(P.formatLatLon(-0.00001, 0), '0.0000, 0.0000', 'no "-0.0000"');
  assert.equal(P.formatLatLon(NaN, 1), '');
});

test('Go there frames the place when the geocoder gave its extent, else street level, keeping the tilt', () => {
  assert.equal(P.zoomForBBox(null), 16);
  const city = P.zoomForBBox([-1.78, 54.95, -1.53, 55.06], 1200, 800);
  const street = P.zoomForBBox([-1.6150, 54.9740, -1.6130, 54.9750], 1200, 800);
  assert.ok(city > 9 && city < 13, `city ${city}`);
  assert.equal(street, 17, 'capped at 17');
  assert.equal(P.zoomForBBox([0, 0, 0, 0]), 16);
  const cam = P.cameraFor({ lat: 54.97, lon: -1.61 }, 800, 600, { pitch: 40, bearing: 10 });
  assert.deepEqual(cam, { lat: 54.97, lon: -1.61, zoom: 16, pitch: 40, bearing: 10 });
});

test('a home is named after the found place, else the downloaded area it is in, else its position; no network', () => {
  const areas = [{ id: 'newcastle', name: 'Newcastle centre', bbox: [-1.63, 54.96, -1.60, 54.98] }, { id: 'far', name: 'Far away', bbox: [10, 10, 10.01, 10.01] }];
  assert.equal(P.homeLabel({ lat: 54.97, lon: -1.61 }, { label: "Grey's Monument, Grainger Town, Newcastle" }), "Grey's Monument, Grainger Town");
  assert.equal(P.homeLabel({ lat: 54.97, lon: -1.61 }, { areas }), 'Newcastle centre');
  assert.equal(P.homeLabel({ lat: 54.985, lon: -1.61 }, { areas }), 'Newcastle centre', 'nearest area within 1.5 km');
  assert.equal(P.homeLabel({ lat: 52.6, lon: -1.13 }, { areas }), '52.6000, -1.1300');
  assert.equal(P.homeLabel({ lat: 52.6, lon: -1.13 }), '52.6000, -1.1300');
  assert.equal(P.describeHome({ lat: 1, lon: 2, label: 'Studio' }), 'Studio');
  assert.equal(P.describeHome({ lat: 1, lon: 2 }), '1.0000, 2.0000');
  assert.equal(P.describeHome(null), '');
  assert.deepEqual(P.makeHome({ lat: 54.123456789, lon: -1.5, zoom: 15.6789 }, 'Here'), { lat: 54.123457, lon: -1.5, zoom: 15.68, label: 'Here' });
  assert.deepEqual(P.makeHome({ lat: 1, lon: 2 }), { lat: 1, lon: 2, zoom: 16 });
  // MapHome allows exactly these keys.
  const allowed = Object.keys(JSON.parse(readFileSync(new URL('../../contracts/data-model/defs.schema.json', import.meta.url))).$defs.MapHome.properties);
  for (const k of Object.keys(P.makeHome({ lat: 1, lon: 2, zoom: 3 }, 'x'))) assert.ok(allowed.includes(k), k);
  assert.equal(P.shouldAutoHome({ home: null, areas: [] }), true);
  assert.equal(P.shouldAutoHome({ home: null, areas: [{ id: 'a' }] }), false, 'only the first area');
  assert.equal(P.shouldAutoHome({ home: { lat: 1, lon: 2 }, areas: [] }), false, 'never over an existing home');
});

test('Ctrl+F opens place search (also from a text field); G stays the legend', () => {
  assert.equal(actionFor({ key: 'f', ctrlKey: true }), 'place-search');
  assert.equal(actionFor({ key: 'F', ctrlKey: true }, { typing: true }), 'place-search');
  assert.equal(actionFor({ key: 'f' }), 'fly');
  assert.equal(actionFor({ key: 'g' }), 'legend');
  assert.ok(KEYMAP.some((k) => k.action === 'place-search' && k.label in en));
});

// ---------- the search component on the test DOM ----------

function makeCtx(answers = {}, { network = true, home = null, areas = [] } = {}) {
  const doc = createDocument();
  doc.addEventListener = () => {};
  for (const id of ['stage', 'first-run', 'toasts', 'live']) doc.make(id);
  doc.getElementById('first-run').hidden = true;
  const mapEl = doc.make('map');
  mapEl.clientWidth = 1000;
  mapEl.clientHeight = 700;
  const calls = [];
  const viewCalls = [];
  const toasts = [];
  const announced = [];
  const store = new Store();
  store.state.conn = 'open';
  store.state.map = { home, areas, network, attribution: '' };
  let camera = { lat: 54.97, lon: -1.61, zoom: 15, pitch: 30, bearing: 0 };
  const ctx = {
    doc, store, t: createI18n({ en }, 'en'),
    h: (tag, attrs, ...children) => h(doc, tag, attrs, ...children),
    s: (tag, attrs, ...children) => svg(doc, tag, attrs, ...children),
    clear: (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; },
    rerender,
    el: (id) => doc.getElementById(id),
    win: { localStorage: { data: {}, getItem(k) { return this.data[k] ?? null; }, setItem(k, v) { this.data[k] = v; } }, setTimeout: (f) => f(), clearTimeout() {}, addEventListener() {}, matchMedia: () => ({ matches: false }) },
    rpc: {
      async call(m, params) {
        calls.push({ method: m, params });
        const a = answers[m];
        if (a instanceof Error) throw a;
        return typeof a === 'function' ? a(params) : a ?? {};
      },
    },
    map: {
      on() {},
      async call(name, payload) {
        viewCalls.push({ name, payload });
        if (name === 'getCamera') return camera;
        if (name === 'setCamera') camera = { ...camera, ...payload.camera };
        return null;
      },
    },
    mapIsReal: true,
    approvals: { act: async (m, params, opts) => { opts?.onWaiting?.({ id: 'ap_1' }); return ctx.rpc.call(m, params); } },
    refresh: { map: async () => { const r = await ctx.rpc.call('map.show', {}); if (r?.areas) store.update(['map:areas'], (s) => { s.map = { ...s.map, ...r }; }); } },
    toaster: { toast: (x) => toasts.push(x), error: (e) => toasts.push({ error: e }), announce: (x) => announced.push(x) },
  };
  return { ctx, calls, viewCalls, toasts, announced, camera: () => camera };
}

const find = (root, pred) => root.all().find(pred);
const byId = (root, id) => find(root, (e) => e.id === id);
const fire = (el, type, ev = {}) => { for (const fn of el.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el, ...ev }); };
const hasClass = (el, c) => String(el.className).split(' ').includes(c);
const PLACES = [
  { label: "Grey's Monument, Grainger Town, Newcastle upon Tyne, England", lat: 54.9741, lon: -1.6132 },
  { label: 'Newcastle upon Tyne, Tyne and Wear, England', lat: 54.9738, lon: -1.6132, bbox: [-1.78, 54.95, -1.53, 55.06] },
  { label: 'Newcastle-under-Lyme, Staffordshire, England', lat: 53.01, lon: -2.23 },
  { label: 'A fourth one the studio never shows', lat: 1, lon: 1 },
];

test('collapsed it is one magnifier button; opening shows the field; Esc closes and gives the focus back', () => {
  const { ctx } = makeCtx();
  const ps = createPlaceSearch(ctx);
  const toggle = byId(ps.el, 'map-search-toggle');
  const panel = byId(ps.el, 'map-search-panel');
  assert.equal(toggle.getAttribute('aria-label'), 'Search for a place');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(panel.hidden, true);
  assert.equal(ps.el.getAttribute('data-map-obstacle'), '', 'map labels keep clear of it');
  fire(toggle, 'click');
  assert.equal(panel.hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(ctx.doc.activeElement, ps.input, 'the field has the focus');
  fire(ps.el, 'keydown', { key: 'Escape', target: ps.input });
  assert.equal(panel.hidden, true);
  assert.equal(ctx.doc.activeElement, toggle);
});

test('search asks map.search for 3 places and shows each with Go there and Download map here', async () => {
  const { ctx, calls, viewCalls, announced } = makeCtx({ 'map.search': { results: PLACES } });
  const ps = createPlaceSearch(ctx);
  ps.open();
  ps.input.value = 'Newcastle';
  fire(byId(ps.el, 'map-search-panel').children[0], 'submit');
  assert.equal(byId(ps.el, 'map-search-go').disabled, true, 'busy while searching');
  assert.match(ps.el.textContent, /Searching…/);
  await tick();
  const search = calls.find((c) => c.method === 'map.search');
  assert.deepEqual(search.params, { query: 'Newcastle', limit: 3 });
  const p = method('map.search').params;
  assert.ok(search.params.limit <= p.properties.limit.maximum && search.params.query.length >= p.properties.query.minLength);
  const rows = byId(ps.el, 'map-search-results').children;
  assert.equal(rows.length, 3, 'at most three');
  assert.equal(find(rows[0], (e) => hasClass(e, 'ps-name')).textContent, "Grey's Monument");
  assert.equal(find(rows[0], (e) => hasClass(e, 'ps-go')).textContent, 'Go there');
  assert.equal(find(rows[0], (e) => hasClass(e, 'ps-dl')).textContent, 'Download map here');
  assert.equal(find(rows[0], (e) => hasClass(e, 'ps-go')).getAttribute('aria-label'), "Go to Grey's Monument (moves the map; nothing is downloaded)");
  assert.equal(byId(ps.el, 'map-search-radius').value, '400', 'default size 400 m');
  assert.ok(announced.includes('3 places found.'));

  // Picking the row itself is Go there: the camera moves (framed to the bbox), nothing is downloaded or approved.
  fire(rows[1], 'click', { target: rows[1] });
  await tick();
  const set = viewCalls.find((c) => c.name === 'setCamera');
  assert.equal(set.payload.camera.lat, PLACES[1].lat);
  assert.ok(set.payload.camera.zoom < 13, 'framed to the city');
  assert.equal(set.payload.camera.pitch, 30, 'keeps the tilt');
  assert.ok(!calls.some((c) => c.method === 'map.fetch_area'));
  assert.ok(hasClass(byId(ps.el, 'map-search-results').children[1], 'current'));

  // ↓ from the field goes to the first place's Go there; ↓ again to the next row.
  fire(ps.el, 'keydown', { key: 'ArrowDown', target: ps.input });
  const go0 = find(byId(ps.el, 'map-search-results').children[0], (e) => hasClass(e, 'ps-go'));
  assert.equal(ctx.doc.activeElement, go0);
  fire(ps.el, 'keydown', { key: 'ArrowDown', target: go0 });
  assert.equal(ctx.doc.activeElement, find(byId(ps.el, 'map-search-results').children[1], (e) => hasClass(e, 'ps-go')));
});

test('Download map here: the chosen size, the approval flow, then the area is framed and the search closes', async () => {
  const area = { id: 'greys-monument', name: "Grey's Monument, Grainger Town", bbox: [-1.618, 54.97, -1.608, 54.978] };
  const { ctx, calls, viewCalls } = makeCtx({ 'map.search': { results: PLACES }, 'map.fetch_area': { area, cached: false }, 'map.show': { home: null, areas: [area], network: true } });
  let downloaded = null;
  const ps = createPlaceSearch(ctx, { downloaded: (r, res, before) => { downloaded = { r, res, before }; } });
  ps.open();
  await ps.search('Newcastle');
  const select = byId(ps.el, 'map-search-radius');
  assert.deepEqual(select.children.map((o) => o.value), ['200', '400', '800', '1000']);
  assert.equal(select.children[1].textContent, '400 m around it (800 m across)');
  select.value = '800';
  fire(select, 'change');
  assert.equal(JSON.parse(ctx.win.localStorage.getItem('twinlet.place')).radius, 800, 'remembered');
  const dl = find(byId(ps.el, 'map-search-results').children[0], (e) => hasClass(e, 'ps-dl'));
  fire(dl, 'click');
  await tick(); await tick(); await tick();
  const fetch = calls.find((c) => c.method === 'map.fetch_area');
  assert.deepEqual(fetch.params, { center: { lat: PLACES[0].lat, lon: PLACES[0].lon }, radius_m: 800, name: "Grey's Monument, Grainger Town" });
  const props = method('map.fetch_area').params.properties;
  for (const k of Object.keys(fetch.params)) assert.ok(k in props, k);
  assert.ok(fetch.params.radius_m <= props.radius_m.maximum);
  assert.ok(viewCalls.some((c) => c.name === 'fit' && c.payload.area_id === 'greys-monument'));
  assert.deepEqual(downloaded.before, { home: null, areas: [] });
  assert.equal(ps.state().results, null);
  assert.equal(byId(ps.el, 'map-search-panel').hidden, true, 'closed after the download');
});

test('a failed search says why inline; with internet features off, one button turns them on and searches again', async () => {
  const off = Object.assign(new Error('Internet features are off.'), { code: 'NETWORK_DISABLED' });
  let netOn = false;
  const { ctx, calls } = makeCtx({
    'map.search': () => { if (!netOn) throw off; return { results: PLACES.slice(0, 1) }; },
    'settings.set': (p) => { netOn = !!p.network; return { settings: { approval_mode: 'desktop', network: netOn, rendering: 'auto' } }; },
  }, { network: false });
  const ps = createPlaceSearch(ctx);
  ps.open();
  assert.ok(byId(ps.el, 'map-search-network'), 'the offline note and its button show before searching');
  assert.match(ps.el.textContent, /Network features are off/);
  await ps.search('Newcastle');
  const btn = byId(ps.el, 'map-search-network');
  assert.equal(btn.textContent, 'Turn on network features');
  fire(btn, 'click');
  await tick(); await tick(); await tick();
  assert.deepEqual(calls.find((c) => c.method === 'settings.set').params, { network: true }, 'the same call Settings makes');
  assert.equal(ctx.store.state.map.network, true);
  assert.equal(calls.filter((c) => c.method === 'map.search').length, 2, 'searched again');
  assert.equal(byId(ps.el, 'map-search-network'), undefined);
  assert.equal(byId(ps.el, 'map-search-results').children.length, 1);

  const other = makeCtx({ 'map.search': Object.assign(new Error('The geocoder did not answer.'), { code: 'UPSTREAM_FAILED' }) });
  const ps2 = createPlaceSearch(other.ctx);
  ps2.open();
  await ps2.search('Leicester');
  assert.equal(find(ps2.el, (e) => hasClass(e, 'ps-error')).textContent, 'The geocoder did not answer.');
  await ps2.search('x');
  assert.equal(find(ps2.el, (e) => hasClass(e, 'ps-error')).textContent, 'Type at least two letters.');
});

test('in the empty map the same component is shown open, without the magnifier or the close button', () => {
  const { ctx } = makeCtx();
  const ps = createPlaceSearch(ctx);
  ps.setPlacement('empty');
  assert.equal(byId(ps.el, 'map-search-panel').hidden, false);
  assert.equal(byId(ps.el, 'map-search-toggle').hidden, true);
  assert.equal(byId(ps.el, 'map-search-close').hidden, true);
  ps.setPlacement('map');
  assert.equal(byId(ps.el, 'map-search-panel').hidden, true);
});

// ---------- Home and the empty state on the map chrome ----------

test('the empty map reuses the place search component (one #map-search) next to Load the demo', () => {
  const { ctx } = makeCtx({}, { network: true });
  const chrome = mountMapChrome(ctx);
  const stage = ctx.el('stage');
  const empty = byId(stage, 'map-empty');
  assert.equal(empty.hidden, false);
  assert.ok(byId(empty, 'map-search'), 'the search is inside the empty state');
  assert.ok(byId(empty, 'map-load-demo'));
  assert.equal(stage.all().filter((e) => e.id === 'map-search').length, 1, 'one search, not two copies');
  assert.equal(chrome.placeSearch.placement(), 'empty');
  // With an area the empty state goes and the search moves to the top left of the map, collapsed.
  ctx.store.update(['map:areas'], (s) => { s.map = { ...s.map, areas: [{ id: 'a', name: 'A', bbox: [0, 0, 1, 1] }] }; });
  assert.equal(empty.hidden, true);
  assert.equal(chrome.placeSearch.placement(), 'map');
  assert.ok(hasClass(chrome.placeSearch.el.parentNode, 'map-topleft'));
  assert.equal(byId(stage, 'map-search-toggle').hidden, false);
});

test('Home: with none the button opens the menu that says so; Set home names the place; Go home flies there', async () => {
  const areas = [{ id: 'newcastle', name: 'Newcastle centre', bbox: [-1.63, 54.96, -1.60, 54.98] }];
  const { ctx, calls, viewCalls, toasts } = makeCtx({ 'map.set_home': { ok: true } }, { areas });
  const chrome = mountMapChrome(ctx);
  const stage = ctx.el('stage');
  const btn = byId(stage, 'map-home');
  const panel = byId(stage, 'map-home-panel');
  assert.ok(hasClass(btn, 'no-home'));
  assert.equal(btn.getAttribute('aria-label'), 'Home: none yet (opens the Home menu)');
  fire(btn, 'click');
  await tick();
  assert.equal(panel.hidden, false, 'no home: the menu opens');
  assert.equal(byId(panel, 'map-home-label').textContent, 'No home yet.');
  assert.equal(byId(panel, 'map-home-go').disabled, true);
  assert.ok(!viewCalls.some((c) => c.name === 'setCamera'));

  fire(byId(panel, 'map-home-set'), 'click');
  await tick(); await tick();
  const set = calls.find((c) => c.method === 'map.set_home');
  assert.deepEqual(set.params, { home: { lat: 54.97, lon: -1.61, zoom: 15, label: 'Newcastle centre' } });
  for (const k of Object.keys(set.params.home)) assert.ok(['lat', 'lon', 'zoom', 'label'].includes(k));
  assert.equal(toasts.at(-1).title, 'Home set to Newcastle centre');
  assert.equal(toasts.at(-1).action, null, 'no Undo when there was no home before (map.set_home cannot clear it)');
  assert.ok(!hasClass(btn, 'no-home'));
  assert.equal(btn.getAttribute('aria-label'), 'Go home: Newcastle centre');

  // Move away, set again: the toast offers Undo, which puts the previous home back.
  await ctx.map.call('setCamera', { camera: { lat: 52.6, lon: -1.13, zoom: 14 } });
  await chrome.setHomeHere();
  assert.equal(toasts.at(-1).title, 'Home set to 52.6000, -1.1300');
  assert.equal(toasts.at(-1).action.label, 'Undo');
  toasts.at(-1).action.run();
  await tick(); await tick();
  assert.equal(calls.at(-1).params.home.label, 'Newcastle centre');
  assert.equal(ctx.store.state.map.home.label, 'Newcastle centre');
  assert.equal(toasts.at(-1).title, 'Home is Newcastle centre again.');

  // Go home: the camera flies to it, flat and north up.
  viewCalls.length = 0;
  fire(btn, 'click');
  await tick();
  const fly = viewCalls.find((c) => c.name === 'setCamera');
  assert.deepEqual(fly.payload.camera, { lat: 54.97, lon: -1.61, zoom: 15, pitch: 0, bearing: 0 });
});

test('the first download becomes home when there is none, and the toast says so', async () => {
  const area = { id: 'greys', name: "Grey's Monument", bbox: [-1.618, 54.97, -1.608, 54.978] };
  const { ctx, calls, toasts } = makeCtx({ 'map.search': { results: PLACES }, 'map.fetch_area': { area, cached: false }, 'map.show': { home: null, areas: [area], network: true }, 'map.set_home': { ok: true } });
  const chrome = mountMapChrome(ctx);
  await chrome.placeSearch.search('Newcastle');
  await chrome.placeSearch.download(0);
  const set = calls.find((c) => c.method === 'map.set_home');
  assert.deepEqual(set.params.home, { lat: PLACES[0].lat, lon: PLACES[0].lon, zoom: 16, label: "Grey's Monument, Grainger Town" });
  assert.equal(toasts.at(-1).title, "Map downloaded. Home set to Grey's Monument, Grainger Town");

  // A second download leaves home alone.
  calls.length = 0;
  await chrome.placeSearch.search('Newcastle');
  await chrome.placeSearch.download(1);
  assert.ok(!calls.some((c) => c.method === 'map.set_home'));
  assert.match(toasts.at(-1).title, /^Map downloaded: /);
});
