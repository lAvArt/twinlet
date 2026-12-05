// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// End-to-end checks of the map and its chrome (run by studio/test/e2e.sh after e2e-driver.mjs), in headless
// Chromium (studio/tools/cdp.mjs: SwiftShader, no window) against serve.mjs --data demo in front of
// `twinlet mock-control --ws`. The demo workspace is staged into the page's store as the daemon would load it.
// Checks: the empty state and its actions, toolbar buttons and their keys, layer toggles and map styles remembered
// across a reload, live theme changes through a style, label decluttering (no two ordinary labels overlap; alerts
// and the selection always in full; hover discloses), the context hover summary, reduced motion, focus rings and
// text contrast of the chrome in dark and light themes, the plan view without WebGL, and that nothing left the
// origin. Navigation (studio/map/nav.js) is driven with synthetic input as Chromium delivers it: mouse drags with
// each button and modifier in Pan and Orbit, Space held, a flick; wheel events with touchpad-sized fractional pixel
// deltas, Ctrl pinch, a mouse notch, Shift/Alt scrolls; touch points (one finger, pinch, twist, two-finger tilt);
// keys on the focused map; the orbit pad; Settings > Navigation's readout. Real hardware is not covered: a touchpad
// on Wayland sends what Chromium makes of it, which the readout shows. Prints PASS/FAIL lines; exit 0 only if every
// check passed.
//
//   node studio/tools/map-e2e.mjs --url http://127.0.0.1:N/ --out studio/test/out [--chromium chromium]

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, outsideOrigin, sleep } from './cdp.mjs';
import { fixtureThemes } from './omarchy-theme.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const out = args.out || 'studio/test/out';
const origin = new URL(args.url).origin;
const themes = fixtureThemes();
mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  map: ${name}${detail ? '  — ' + detail : ''}`);
};

const STAGE = `async (empty) => {
  const tw = window.__twinlet;
  const ws = await (await fetch('/data/workspace.json')).json();
  const now = Date.now();
  const latest = new Map(ws.devices.map((d, i) => [d.id, new Map([['temp', { value: 10 + i, ts: now - 2000 }]])]));
  const devices = ws.devices.map((d) => ({ ...d, status: 'online', simulated: true, last_seen: now - 2000, metrics: [{ key: 'temp', unit: 'C' }] }));
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    devices.push({ id: 'crowd-' + i, name: 'Crowded test device number ' + i, kind: 'sim', simulated: true, status: 'online', last_seen: now,
      position: { lat: 54.9716 + Math.sin(a) * 0.0004, lon: -1.6147 + Math.cos(a) * 0.0006, height_m: 2 }, metrics: [{ key: 'temp', unit: 'C' }] });
    latest.set('crowd-' + i, new Map([['temp', { value: 20 + i, ts: now }]]));
  }
  const rules = ws.rules.map((r) => ({ ...r, state: r.id === 'grainger-town-no2' || r.id === 'queen-victoria-rd-silent' ? 'triggered' : 'ok' }));
  rules.push({ id: 'crowd-rule', name: 'x', scope: { device_id: 'crowd-3' }, kind: 'threshold', metric: 'temp', op: 'gt', value: 1, state: 'triggered' });
  document.getElementById('approval-sheet').close();
  tw.store.update(['status', 'devices', 'telemetry', 'contexts', 'rules', 'map:areas', 'models', 'approvals', 'jobs'], (s) => {
    s.status = { ...(s.status || {}), first_run: false };
    s.devices = new Map(empty ? [] : devices.map((d) => [d.id, d]));
    s.latest = latest;
    s.contexts = new Map(empty ? [] : ws.contexts.map((c) => [c.id, c]));
    s.rules = new Map(empty ? [] : rules.map((r) => [r.id, r]));
    s.map = empty ? { home: null, areas: [], network: false, attribution: '' } : { home: ws.home, areas: ws.areas, network: false, attribution: ws.areas[0].attribution };
    s.models = { models: [], instances: [] };
    s.approvals.clear();
  });
  await tw.ctx.map.call('setCamera', { camera: { lat: 54.9718, lon: -1.6150, zoom: 15.6, pitch: 40, bearing: 0 }, animate: false });
  await tw.ctx.map.call('whenIdle');
  return true;
}`;

// Text contrast of chrome elements against the colour actually behind them (walks up to the first opaque background).
const CONTRAST = `(selectors) => {
  // rgb()/rgba(), and color(srgb r g b / a), which is how Chromium reports color-mix() results.
  const rgb = (c) => { const s = c.match(/color\\(srgb ([^)]+)\\)/); if (s) { const p = s[1].split(/[ \\/]+/).filter(Boolean).map(Number); return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p.length > 3 ? p[3] : 1 }; }
    const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const v = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: v[0], g: v[1], b: v[2], a: v.length > 3 ? v[3] : 1 }; };
  const lum = ({ r, g, b }) => { const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const bgOf = (el) => { for (let n = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c && c.a > 0.85) return c; } return rgb(getComputedStyle(document.body).backgroundColor); };
  const outp = [];
  for (const sel of selectors) for (const el of document.querySelectorAll(sel)) {
    if (!el.offsetParent || !el.textContent.trim()) continue;
    const fg = rgb(getComputedStyle(el).color);
    outp.push({ sel, text: el.textContent.trim().slice(0, 24), ratio: +ratio(fg, bgOf(el)).toFixed(2) });
  }
  return outp;
}`;

async function session(extra = []) {
  const b = await launch({ chromium: args.chromium, extraArgs: extra });
  await b.page('Page.navigate', { url: args.url });
  if (!(await b.waitFor(`!!window.__twinlet && window.__twinlet.store.state.conn === 'open'`, 15000))) throw new Error('studio did not connect');
  await b.waitFor(`document.getElementById('approval-sheet').open`, 3000);
  await b.evaluate(`(() => { const d = document.getElementById('approval-sheet'); if (d.open) d.close(); window.__twinlet.store.update(['approvals'], (s) => s.approvals.clear()); })()`);
  await sleep(1200);
  return b;
}
const cam = (b) => b.evaluate(`window.__twinlet.ctx.map.call('getCamera')`);
// Navigation input (tenth pass): a mouse drag (it stands still before the release, so nothing glides), a
// wheel event as Chromium sends it (CDP modifiers: Alt 1, Ctrl 2, Meta 4, Shift 8), and touch points.
const MOD = { alt: 1, ctrl: 2, shift: 8 };
async function drag(b, from, dx, dy, { button = 'left', modifiers = 0, steps = 8 } = {}) {
  const buttons = { left: 1, right: 2, middle: 4 }[button];
  await b.mouse('mouseMoved', from.x, from.y, { modifiers });
  await b.mouse('mousePressed', from.x, from.y, { button, buttons, clickCount: 1, modifiers });
  for (let i = 1; i <= steps; i++) {
    await b.mouse('mouseMoved', from.x + (dx * i) / steps, from.y + (dy * i) / steps, { button, buttons, modifiers });
    await sleep(16);
  }
  await sleep(140);
  await b.mouse('mouseReleased', from.x + dx, from.y + dy, { button, buttons: 0, clickCount: 1, modifiers });
  await sleep(250);
}
const wheel = (b, at, dx, dy, modifiers = 0) => b.page('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: dx, deltaY: dy, modifiers });
async function wheels(b, at, n, dx, dy, modifiers = 0) {
  for (let i = 0; i < n; i++) { await wheel(b, at, dx, dy, modifiers); await sleep(16); }
  await sleep(450); // the gesture is over (burst gap 200 ms) and the frame is drawn
}
/** Two fingers from a and b to a2 and b2 in `steps` moves (touch points, as a touch screen sends them). */
async function twoFingers(b, [a, c], [a2, c2], steps = 10) {
  const pt = (p, id) => ({ x: Math.round(p.x), y: Math.round(p.y), id, radiusX: 4, radiusY: 4, force: 1 });
  await b.page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt(a, 1)] });
  await b.page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt(a, 1), pt(c, 2)] });
  for (let i = 1; i <= steps; i++) {
    const f = i / steps;
    const at = (p, q) => ({ x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f });
    await b.page('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pt(at(a, a2), 1), pt(at(c, c2), 2)] });
    await sleep(16);
  }
  await sleep(120);
  await b.page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(300);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const moved = (c0, c1) => Math.abs(c1.lon - c0.lon) > 1e-5 || Math.abs(c1.lat - c0.lat) > 1e-5;
const blur = (b) => b.evaluate(`document.activeElement && document.activeElement.blur()`);

let code = 1;
const browsers = [];
try {
  const b = await session();
  browsers.push(b);
  await b.evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes.dark)} })`);
  check('the real 3D map is loaded (WebGL through SwiftShader)', await b.evaluate(`window.__twinlet.ctx.mapIsReal`));

  // ---- empty map ----
  await b.evaluate(`(${STAGE})(true)`);
  const emptyShown = await b.waitFor(`!document.getElementById('map-empty').hidden && !!document.getElementById('map-load-demo')`, 3000);
  const navHidden = await b.evaluate(`getComputedStyle(document.querySelector('.map-toolbar')).display === 'none'`);
  check('no area yet: the map explains itself and offers Search a place and Load the demo (navigation hidden)', emptyShown && navHidden);
  const offlineNote = await b.evaluate(`!!document.querySelector('#map-empty .ps-offline') && document.getElementById('map-load-demo').classList.contains('primary')`);
  check('offline: the note says why, and the bundled demo becomes the main action', offlineNote);
  await b.shot(join(out, 'map-01-empty.png'));
  await b.evaluate(`(() => { const i = document.getElementById('map-search'); i.value = 'Newcastle'; i.form.requestSubmit(); })()`);
  await b.waitFor(`!document.querySelector('#map-empty button[type=submit]').disabled`, 4000);
  const searched = await b.evaluate(`window.__twinlet.rpc.log.some((e) => e.method === 'map.search' && e.params.query === 'Newcastle')`);
  const answered = await b.evaluate(`!!document.querySelector('#map-empty .ps-result, #map-empty .ps-error, #map-empty .ps-live p')`);
  check('Search a place asks map.search and shows the places or the reason it could not', searched && answered,
    await b.evaluate(`(document.querySelector('#map-empty .ps-result, #map-empty .ps-error, #map-empty .ps-live p')||{}).textContent || ''`));
  await b.click('#map-load-demo');
  await sleep(500);
  check('Load the demo asks workspace.import for the bundled demo (merge)', await b.evaluate(`window.__twinlet.rpc.log.some((e) => e.method === 'workspace.import' && e.params.path === 'demo' && e.params.mode === 'merge')`));
  await b.evaluate(`(() => { const d = document.getElementById('approval-sheet'); if (d.open) d.close(); window.__twinlet.store.update(['approvals'], (s) => s.approvals.clear()); })()`);

  // ---- the demo, crowded ----
  await b.evaluate(`(${STAGE})(false)`);
  await sleep(800);
  check('with an area the empty state goes away and the toolbar is back', await b.evaluate(`document.getElementById('map-empty').hidden && getComputedStyle(document.querySelector('.map-toolbar')).display !== 'none'`));
  const unlabelled = await b.evaluate(`[...document.querySelectorAll('.map-toolbar button, .map-firsthint button, .map-banner button')].filter((x) => !x.getAttribute('aria-label') && !x.textContent.trim()).length`);
  check('every map control has an accessible name', unlabelled === 0, `${unlabelled} without`);

  // Labels: ordinary full/short labels never overlap; alerts and the selection are in full.
  const overlaps = `(() => {
    const boxes = [...document.querySelectorAll('.tw-device:not(.tw-l-none):not(.tw-triggered):not(.tw-selected):not(.tw-hover) .tw-label, .tw-context-label:not(.tw-l-none):not(.tw-triggered)')]
      .filter((n) => getComputedStyle(n).visibility !== 'hidden' && getComputedStyle(n).display !== 'none').map((n) => n.getBoundingClientRect());
    let hits = 0;
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], c = boxes[j];
      if (a.left < c.right - 1 && c.left < a.right - 1 && a.top < c.bottom - 1 && c.top < a.bottom - 1) hits++;
    }
    const modes = {}; for (const d of document.querySelectorAll('.tw-device')) { const m = [...d.classList].find((x) => x.startsWith('tw-l-')); modes[m] = (modes[m] || 0) + 1; }
    return { shown: boxes.length, hits, modes };
  })()`;
  const lay = await b.evaluate(overlaps);
  check('crowded labels are decluttered: none of the shown labels overlap, some fall back to chips or hide', lay.hits === 0 && (lay.modes['tw-l-short'] || 0) + (lay.modes['tw-l-none'] || 0) > 0, JSON.stringify(lay));
  const alert = await b.evaluate(`(() => { const m = document.getElementById('map').getBoundingClientRect();
    const on = [...document.querySelectorAll('.tw-device.tw-triggered')].filter((d) => { const r = d.querySelector('.tw-mark').getBoundingClientRect(); return r.x > m.x && r.x < m.right && r.y > m.y && r.y < m.bottom; });
    return on.map((d) => [...d.classList].find((c) => c.startsWith('tw-l-'))); })()`);
  check('devices with a triggered rule are drawn as alerts with their full labels', alert.length > 0 && alert.every((m) => m === 'tw-l-full'), JSON.stringify(alert));
  await b.shot(join(out, 'map-02-crowded.png'));

  // Selection: focus ring + full label; the camera eases to a device outside the middle of the view.
  await b.evaluate(`window.__twinlet.ctx.select({ kind: 'device', id: 'uo-gateshead-hwy' })`);
  // The inspector opens and narrows the map, the camera eases, the labels are laid out again: wait for all of it.
  const sel = await b.waitFor(`(() => { const d = [...document.querySelectorAll('.tw-device.tw-selected')]; return d.length === 1 && d[0].classList.contains('tw-l-full'); })()`, 2500);
  await b.evaluate(`window.__twinlet.ctx.map.call('whenIdle')`);
  await sleep(300);
  const c1 = await cam(b);
  check('the selected device gets a focus ring and its full label, and the camera eases to it (zoom and tilt kept)', sel && Math.abs(c1.lon - -1.60341) < 0.003 && Math.abs(c1.zoom - 15.6) < 0.01 && Math.abs(c1.pitch - 40) < 0.5, JSON.stringify(c1));
  await b.evaluate(`window.__twinlet.ctx.select(null)`);
  await b.evaluate(`window.__twinlet.ctx.map.call('setCamera', { camera: { lat: 54.9718, lon: -1.6150, zoom: 15.6, pitch: 40, bearing: 0 }, animate: false })`);
  await b.evaluate(`window.__twinlet.ctx.map.call('whenIdle')`);
  await sleep(500); // the inspector has closed and the map widened: let the markers and labels settle

  // Hover discloses the full label of a hidden or short one.
  const target = await b.evaluate(`(() => { const m = document.getElementById('map').getBoundingClientRect();
    for (const d of document.querySelectorAll('.tw-device.tw-l-none .tw-mark, .tw-device.tw-l-short .tw-mark')) {
      const r = d.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (x > m.x + 10 && x < m.right - 60 && y > m.y + 10 && y < m.bottom - 40 && d.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    return null; })()`);
  let hoverOk = false;
  const under = target ? await b.evaluate(`(() => { const e = document.elementFromPoint(${target.x}, ${target.y}); return e ? e.className + ' < ' + (e.parentElement && e.parentElement.className) : 'nothing'; })()`) : 'no target';
  if (target) {
    await b.mouse('mouseMoved', target.x, target.y);
    hoverOk = await b.waitFor(`!!document.querySelector('.tw-device.tw-hover.tw-l-full')`, 2000);
    await b.mouse('mouseMoved', 5, 5);
  }
  check('pointing at a marker shows its full label', hoverOk, under);

  // Context hover summary.
  const ctr = await b.evaluate(`(async () => { const ws = await (await fetch('/data/workspace.json')).json(); const c = ws.contexts.find((x) => x.id === 'tyne-riverside'); const r = c.footprint.coordinates[0]; const lon = r.reduce((s, p) => s + p[0], 0) / r.length, lat = r.reduce((s, p) => s + p[1], 0) / r.length; const p = window.__twinlet.ctx.map.ext.project(lon, lat); const m = document.getElementById('map').getBoundingClientRect(); return { x: m.x + p.x, y: m.y + p.y }; })()`);
  await b.evaluate(`window.__twinlet.ctx.map.call('fit', { context_id: 'tyne-riverside' })`);
  await b.evaluate(`window.__twinlet.ctx.map.call('whenIdle')`);
  const ctr2 = await b.evaluate(`(async () => { const ws = await (await fetch('/data/workspace.json')).json(); const c = ws.contexts.find((x) => x.id === 'tyne-riverside'); const r = c.footprint.coordinates[0]; const lon = r.reduce((s, p) => s + p[0], 0) / r.length, lat = r.reduce((s, p) => s + p[1], 0) / r.length; const p = window.__twinlet.ctx.map.ext.project(lon, lat); const m = document.getElementById('map').getBoundingClientRect(); return { x: m.x + p.x, y: m.y + p.y }; })()`);
  void ctr;
  await b.mouse('mouseMoved', ctr2.x, ctr2.y);
  await sleep(100);
  await b.mouse('mouseMoved', ctr2.x + 2, ctr2.y + 1);
  const tip = await b.waitFor(`(() => { const t = document.querySelector('.tw-tooltip'); return t && !t.hidden && t.textContent.includes('Tyne riverside'); })()`, 2000);
  check('hovering a context shows its summary (name, state, value)', tip, tip ? await b.evaluate(`document.querySelector('.tw-tooltip').textContent`) : '');
  await b.mouse('mouseMoved', 5, 5);

  // Fit (Fly to selection, Show on the map, device/context snapshots) keeps a whole context, its members and its
  // label in the part of the map nobody covers, flat and tilted, for a 25 m, a demo-sized and a 1 km context whose
  // member lies outside it (the city prompt run's "City centre", docs/qa/city-prompt-run.md item 3), with the
  // inspector docked (wide window) or floating over the map (narrow), and the rail expanded or collapsed; and MapLibre
  // draws the points where geometry.js screenPoint (the framing maths) says.
  const FIT_RUN = `async (cases) => {
    const tw = window.__twinlet;
    const geo = await import('/map/geometry.js');
    const circle = (lat, lon, r) => { const ring = []; for (let i = 0; i <= 16; i++) { const a = i / 16 * 2 * Math.PI; ring.push([lon + r * Math.sin(a) / (111320 * Math.cos(lat * Math.PI / 180)), lat + r * Math.cos(a) / 111320]); } return { type: 'Polygon', coordinates: [ring] }; };
    const extra = [
      { id: 'fit-big', name: 'City centre', footprint: circle(54.9745, -1.614, 1000), members: [{ device_id: 'uo-queen-victoria-rd' }, { device_id: 'uo-gateshead-hwy' }], auto_include: false, created_at: Date.now() },
      { id: 'fit-small', name: 'Bigg Market corner', footprint: circle(54.97149, -1.614848, 25), members: [], auto_include: true, created_at: Date.now() },
    ];
    tw.store.update(['contexts'], (s) => { for (const c of extra) s.contexts.set(c.id, c); });
    await new Promise((r) => setTimeout(r, 100));
    const settle = () => new Promise((r) => setTimeout(r, 450)); // the panels slide in 150 ms
    const out = [];
    let worst = 0;
    for (const [id, pitch, bearing] of cases) {
      tw.ctx.select(null);
      await settle();
      await tw.ctx.map.call('setCamera', { camera: { lat: 54.9745, lon: -1.614, zoom: 15, pitch, bearing }, animate: false });
      tw.ctx.select({ kind: 'context', id }); // as Fly to selection: the inspector opens, the members are highlighted
      await tw.ctx.map.call('fit', { context_id: id });
      await tw.ctx.map.call('whenIdle');
      await settle();
      const cam = await tw.ctx.map.call('getCamera');
      const m = document.querySelector('.tw-map').getBoundingClientRect();
      // What is left to see: the map minus a floating inspector over its right side.
      const ins = document.getElementById('inspector').getBoundingClientRect();
      const visRight = ins.width && ins.left < m.right && ins.right > m.left ? ins.left : m.right;
      const c = tw.store.state.contexts.get(id);
      const pts = geo.contextPoints(c, [...tw.store.state.devices.values()]);
      const framed = tw.ctx.map.ext.frame({ context_id: id }).points.length;
      const bad = [];
      for (const p of pts) {
        const s = tw.ctx.map.ext.project(p[0], p[1]);
        const g = geo.screenPoint(cam, { width: m.width, height: m.height }, [p[0], p[1], 0]);
        worst = Math.max(worst, Math.hypot(s.x - g[0], s.y - g[1]));
        const x = m.left + s.x;
        if (!(x >= m.left && x <= visRight && s.y >= 0 && s.y <= m.height)) bad.push(p.slice(0, 2).map((v) => v.toFixed(5)).join(','));
      }
      const label = [...document.querySelectorAll('.tw-context-label')].find((n) => n.textContent.includes(c.name));
      const r = label && label.getBoundingClientRect();
      const labelIn = !!r && r.left >= m.left - 1 && r.right <= visRight + 1 && r.top >= m.top - 1 && r.bottom <= m.bottom + 1;
      out.push({ id, pitch, bearing, zoom: +cam.zoom.toFixed(2), bad: bad.length, labelIn, framed, need: pts.length + 1, why: bad.join(' '), map: Math.round(m.width), vis: Math.round(visRight - m.left) });
    }
    tw.store.update(['contexts'], (s) => { for (const c of extra) s.contexts.delete(c.id); });
    tw.ctx.select(null);
    return { out, worst };
  }`;
  const wide = [['fit-small', 0, 0], ['fit-small', 50, 30], ['grainger-town', 0, 0], ['grainger-town', 50, 0], ['grainger-town', 50, 30], ['fit-big', 0, 0], ['fit-big', 50, 0], ['fit-big', 50, 30]];
  const fitRes = await b.evaluate(`(${FIT_RUN})(${JSON.stringify(wide)})`);
  const layouts = [];
  // The rail collapsed (wide window, inspector docked), then a narrow window (inspector floats over the map).
  await b.evaluate(`window.__twinlet.ctx.layout.setRail(false)`);
  layouts.push(['rail collapsed', await b.evaluate(`(${FIT_RUN})(${JSON.stringify([['fit-big', 50, 0], ['grainger-town', 0, 0]])})`)]);
  await b.evaluate(`window.__twinlet.ctx.layout.setRail(true)`);
  await b.page('Emulation.setDeviceMetricsOverride', { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  layouts.push(['narrow, inspector floating', await b.evaluate(`(${FIT_RUN})(${JSON.stringify([['fit-big', 50, 0], ['fit-big', 0, 0], ['grainger-town', 50, 30]])})`)]);
  await b.evaluate(`window.__twinlet.ctx.layout.setRail(false)`);
  layouts.push(['narrow, rail collapsed', await b.evaluate(`(${FIT_RUN})(${JSON.stringify([['fit-big', 50, 0]])})`)]);
  await b.evaluate(`window.__twinlet.ctx.layout.setRail(true)`);
  await b.page('Emulation.clearDeviceMetricsOverride', {});
  await sleep(400);
  for (const [name, res] of layouts) {
    check(`fit keeps a context, its members and its label clear of the panels (${name})`,
      res.out.every((r) => r.bad === 0 && r.labelIn && r.framed >= r.need),
      JSON.stringify(res.out.map((r) => `${r.id}@${r.pitch}/${r.bearing}: z${r.zoom} map ${r.map} visible ${r.vis} out ${r.bad} label ${r.labelIn} ${r.why}`)));
    fitRes.worst = Math.max(fitRes.worst, res.worst);
  }
  const floating = layouts[1][1].out[0];
  check('with the inspector floating over a narrow map, fit frames the part it leaves visible', floating.vis < floating.map - 100, JSON.stringify(floating));
  check('fit keeps every point of a context and its members inside the view, flat and tilted, small to 1 km',
    fitRes.out.every((r) => r.bad === 0), JSON.stringify(fitRes.out.map((r) => `${r.id}@${r.pitch}/${r.bearing}: z${r.zoom} out ${r.bad} ${r.why}`)));
  check('fit frames a context\'s outline, its members and its label', fitRes.out.every((r) => r.framed >= r.need), JSON.stringify(fitRes.out.filter((r) => r.framed < r.need)));
  check('fit keeps the context label in view', fitRes.out.every((r) => r.labelIn), JSON.stringify(fitRes.out.filter((r) => !r.labelIn)));
  const bigZoom = fitRes.out.find((r) => r.id === 'fit-big' && r.pitch === 50).zoom;
  check('a 1 km context is framed whole (about zoom 14), not at street level', bigZoom > 13 && bigZoom < 15.2, String(bigZoom));
  check('the framing maths agree with MapLibre\'s projection (within 2 px)', fitRes.worst < 2, `${fitRes.worst.toFixed(2)} px`);
  await b.evaluate(`window.__twinlet.ctx.map.call('setCamera', { camera: { lat: 54.9718, lon: -1.6150, zoom: 15.6, pitch: 40, bearing: 0 }, animate: false })`);

  // ---- toolbar and keys ----
  await blur(b);
  let c = await cam(b);
  await b.click('#map-zoom-in');
  await sleep(500);
  const z1 = (await cam(b)).zoom;
  await blur(b);
  await b.key('-', 'Minus');
  await sleep(500);
  const z2 = (await cam(b)).zoom;
  check('zoom in (button) and zoom out (-) change the zoom by one step', Math.abs(z1 - c.zoom - 1) < 0.05 && Math.abs(z1 - z2 - 1) < 0.05, `${c.zoom} → ${z1} → ${z2}`);
  await b.key('r', 'KeyR');
  await sleep(500);
  const turned = (await cam(b)).bearing;
  const needleTurned = await b.evaluate(`document.getElementById('map-north').classList.contains('turned')`);
  await b.key('n', 'KeyN');
  await sleep(500);
  check('R turns the map, the compass shows it; N turns it back to north', Math.abs(turned) > 1 && needleTurned && Math.abs((await cam(b)).bearing) < 0.5, `bearing ${turned}`);
  c = await cam(b);
  await b.key('t', 'KeyT');
  await sleep(500);
  const p1 = (await cam(b)).pitch;
  await b.click('#map-tilt');
  await sleep(500);
  const p2 = (await cam(b)).pitch;
  check('T and the 2D/3D button switch between flat and tilted', c.pitch > 5 ? p1 < 1 && p2 > 50 : p1 > 50 && p2 < 1, `${c.pitch} → ${p1} → ${p2}`);
  await b.key('a', 'KeyA');
  await sleep(600);
  const fitCalls = await b.evaluate(`window.__twinlet.ctx.map.call('getCamera')`);

  // ---- navigation: Pan | Orbit, drags, touchpad, touch, keys, the orbit pad (tenth pass) ----
  {
  const START = { lat: 54.9718, lon: -1.6150, zoom: 15.6, pitch: 40, bearing: 0 };
  const reset = async (extra = {}) => {
    await b.evaluate(`window.__twinlet.ctx.map.call('setCamera', { camera: ${JSON.stringify({ ...START, ...extra })}, animate: false })`);
    await sleep(250);
    return cam(b);
  };
  const mc = (expr) => b.evaluate(`window.__twinlet.ctx.mapChrome.${expr}`);
  const mid = await b.evaluate(`(() => { const r = document.getElementById('map').getBoundingClientRect(); return { x: Math.round(r.x + r.width * 0.45), y: Math.round(r.y + r.height * 0.55) }; })()`);
  await mc(`setNavMode('pan', false)`);
  await blur(b);
  const toolbarOrder = await b.evaluate(`[...document.querySelectorAll('.map-toolbar .mc-btn')].map((x) => x.id).join(' ')`);
  check('the toolbar starts with Pan | Orbit, then zoom and Home (with its menu), and has the orbit pad beside compass, 2D/3D and fit',
    /^map-nav-pan map-nav-orbit map-zoom-in map-zoom-out map-home map-home-menu map-north map-tilt map-fit map-turn-left map-turn-right map-tilt-up map-tilt-down map-layers/.test(toolbarOrder), toolbarOrder);
  const tips = await b.evaluate(`[document.getElementById('map-nav-pan').dataset.tip, document.getElementById('map-nav-orbit').dataset.tip, document.getElementById('map-turn-left').dataset.tip]`);
  check('the mode tooltips name the shortcuts (O, Shift, Space; Shift+arrows on the pad)', tips[0].includes('Shift') && tips[0].includes('Space') && tips[0].endsWith('O') && tips[2].includes('Shift+'), JSON.stringify(tips));
  let c0 = await reset();
  await drag(b, mid, 160, 0);
  let c1 = await cam(b);
  check('Pan: a left-drag moves the map (no turn, no tilt)', moved(c0, c1) && near(c1.bearing, 0, 0.1) && near(c1.pitch, 40, 0.1), `${JSON.stringify(c0)} → ${JSON.stringify(c1)}`);
  c0 = await reset();
  await drag(b, mid, 80, -40, { modifiers: MOD.shift });
  c1 = await cam(b);
  check('Pan: Shift+drag turns and tilts instead', Math.abs(c1.bearing) > 20 && c1.pitch > 45 && !moved(c0, c1), JSON.stringify(c1));
  for (const [name, opts] of [['right-drag', { button: 'right' }], ['Ctrl+drag', { modifiers: MOD.ctrl }], ['middle-drag', { button: 'middle' }]]) {
    c0 = await reset();
    await drag(b, mid, 80, -40, opts);
    c1 = await cam(b);
    check(`Pan: ${name} turns and tilts`, Math.abs(c1.bearing) > 20 && c1.pitch > 45, JSON.stringify(c1));
  }
  // Right-drag shows no context menu.
  await b.evaluate(`(() => { window.__ctxMenus = []; document.addEventListener('contextmenu', (e) => window.__ctxMenus.push(e.defaultPrevented)); })()`);
  await drag(b, mid, 40, 0, { button: 'right' });
  await b.mouse('mousePressed', mid.x, mid.y, { button: 'right', buttons: 2, clickCount: 1 });
  await b.mouse('mouseReleased', mid.x, mid.y, { button: 'right', buttons: 0, clickCount: 1 });
  await sleep(150);
  const menus = await b.evaluate(`window.__ctxMenus`);
  check('no browser context menu over the map (right-drag and right-click)', menus.every((x) => x === true), JSON.stringify(menus));

  // Orbit (the toolbar button): a plain drag turns and tilts; Shift+drag moves; cursor and pressed state follow.
  await b.click('#map-nav-orbit');
  await sleep(100);
  const orbitUi = await b.evaluate(`({ pressed: document.getElementById('map-nav-orbit').getAttribute('aria-pressed'), pan: document.getElementById('map-nav-pan').getAttribute('aria-pressed'),
    cls: !!document.querySelector('#map.tw-nav-orbit, #map .tw-nav-orbit'), cursor: getComputedStyle(document.querySelector('.tw-nav-orbit') || document.body).cursor })`);
  check('the Orbit button is pressed, and the map shows the orbit cursor', orbitUi.pressed === 'true' && orbitUi.pan === 'false' && orbitUi.cls && orbitUi.cursor.includes('orbit-cursor.svg'), JSON.stringify(orbitUi));
  c0 = await reset();
  await drag(b, mid, 80, -40);
  c1 = await cam(b);
  check('Orbit: a left-drag turns (sideways) and tilts (up)', near(c1.bearing, 40, 4) && c1.pitch > 45 && !moved(c0, c1), JSON.stringify(c1));
  c0 = await reset();
  await drag(b, mid, 160, 0, { modifiers: MOD.shift });
  c1 = await cam(b);
  check('Orbit: Shift+drag moves instead', moved(c0, c1) && near(c1.bearing, 0, 0.1), JSON.stringify(c1));
  await reset();
  await drag(b, mid, 0, -500, { steps: 12 });
  const high = (await cam(b)).pitch;
  await drag(b, mid, 0, 600, { steps: 12 });
  const flat = (await cam(b)).pitch;
  await drag(b, mid, 900, 0, { steps: 12 });
  const wrapped = (await cam(b)).bearing;
  check('tilt stops at 70° and at flat; the bearing wraps', near(high, 70, 0.01) && near(flat, 0, 0.01) && wrapped > -180 && wrapped <= 180, `${high} / ${flat} / ${wrapped}`);
  // O switches back; Space held swaps for the drag only.
  await blur(b);
  await b.key('o', 'KeyO');
  await sleep(100);
  check('O switches between Pan and Orbit', (await mc('navMode()')) === 'pan' && (await b.evaluate(`document.getElementById('map-nav-pan').getAttribute('aria-pressed')`)) === 'true');
  c0 = await reset();
  await b.page('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
  const heldUi = await b.evaluate(`({ held: document.querySelector('.mc-mode').classList.contains('held'), orbit: document.getElementById('map-nav-orbit').getAttribute('aria-pressed') })`);
  await drag(b, mid, 80, -40);
  await b.page('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  c1 = await cam(b);
  const afterSpace = await mc('effectiveMode()');
  check('holding Space in Pan turns and tilts for that drag, then Pan is back', heldUi.held && heldUi.orbit === 'true' && Math.abs(c1.bearing) > 20 && afterSpace === 'pan', `${JSON.stringify(heldUi)} ${JSON.stringify(c1)} → ${afterSpace}`);
  // Inertia: a flick keeps gliding a little after the release; a drag that stopped does not.
  await reset();
  // The flick runs inside the page (pointer events 16 ms apart, the release right after the last move): over CDP a
  // slow SwiftShader frame can hold the release back past the 60 ms that count as "stood still", and no glide is due.
  await b.evaluate(`new Promise((done) => {
    const el = document.getElementById('map');
    const at = (type, x, buttons) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0, buttons, clientX: x, clientY: ${mid.y} }));
    const wait = (ms) => { const t = performance.now() + ms; while (performance.now() < t) { /* a steady 60 Hz hand */ } };
    at('pointerdown', ${mid.x}, 1);
    for (let i = 1; i <= 6; i++) { wait(16); at('pointermove', ${mid.x} + i * 35, 1); }
    at('pointerup', ${mid.x} + 6 * 35, 0);
    done();
  })`);
  const g0 = await cam(b);
  await sleep(600);
  const g1 = await cam(b);
  await sleep(2500);
  const g2 = await cam(b);
  await sleep(400);
  const g3 = await cam(b);
  check('a flick glides on after the release, and settles', Math.abs(g1.lon - g0.lon) > 1e-6 && g2.lon === g3.lon, `${g0.lon} → ${g1.lon} → ${g2.lon} = ${g3.lon}`);
  // A drag that starts on a marker moves the map and does not select it; a click still selects.
  await reset();
  const FIND_MARKER = `() => { const m = document.getElementById('map').getBoundingClientRect();
    for (const d of document.querySelectorAll('.tw-device .tw-mark')) { const r = d.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (x > m.x + 40 && x < m.right - 260 && y > m.y + 40 && y < m.bottom - 140 && d.contains(document.elementFromPoint(x, y))) return { x: Math.round(x), y: Math.round(y) }; }
    return null; }`;
  const marker = await b.evaluate(`(${FIND_MARKER})()`);
  if (marker) {
    await b.evaluate(`window.__twinlet.ctx.select(null)`);
    const m0 = await cam(b);
    await drag(b, marker, 120, 30);
    const selDrag = (await b.evaluate(`window.__twinlet.store.state.selection`)) || (moved(m0, await cam(b)) ? null : 'did not move');
    await reset();
    await sleep(200);
    const again = await b.evaluate(`(${FIND_MARKER})()`);
    if (again) Object.assign(marker, again);
    await b.mouse('mouseMoved', marker.x, marker.y);
    await b.mouse('mousePressed', marker.x, marker.y, { button: 'left', buttons: 1, clickCount: 1 });
    await b.mouse('mouseReleased', marker.x, marker.y, { button: 'left', buttons: 0, clickCount: 1 });
    await sleep(300);
    const selClick = await b.evaluate(`window.__twinlet.store.state.selection`);
    check('a drag that starts on a device moves the map without selecting it; a click still selects', !selDrag && selClick?.kind === 'device', `${JSON.stringify(selDrag)} / ${JSON.stringify(selClick)}`);
    await b.evaluate(`window.__twinlet.ctx.select(null)`);
    await sleep(400);
  } else check('a drag that starts on a device moves the map without selecting it; a click still selects', false, 'no marker in view');

  // Touchpad (wheel events as Chromium sends them): two-finger scroll moves, pinch (Ctrl) zooms, a wheel notch zooms.
  c0 = await reset();
  await wheels(b, mid, 12, 1.3, 4.5);
  c1 = await cam(b);
  let g = await b.evaluate(`window.__twinlet.ctx.map.ext.nav.lastGesture()`);
  const padHint = await b.evaluate(`document.getElementById('map-firsthint-text').textContent`);
  check('touchpad two-finger scroll (small fractional pixel deltas) moves the map, zoom kept', moved(c0, c1) && near(c1.zoom, c0.zoom, 0.001) && g.device === 'touchpad' && g.action === 'pan', `${JSON.stringify(c1)} ${JSON.stringify(g)}`);
  check('the first-use hint speaks to a touchpad once one is seen', /two fingers/i.test(padHint), padHint);
  c0 = await reset();
  await wheels(b, mid, 10, 0, -5.5, MOD.ctrl);
  c1 = await cam(b);
  g = await b.evaluate(`window.__twinlet.ctx.map.ext.nav.lastGesture()`);
  check('touchpad pinch (Ctrl+wheel, small deltas) zooms in', c1.zoom > c0.zoom + 0.3 && g.action === 'pinch', `${c0.zoom} → ${c1.zoom} ${JSON.stringify(g)}`);
  c0 = await reset();
  await wheels(b, mid, 1, 0, 100);
  c1 = await cam(b);
  g = await b.evaluate(`window.__twinlet.ctx.map.ext.nav.lastGesture()`);
  check('a mouse wheel notch zooms out (it does not pan)', c1.zoom < c0.zoom - 0.2 && g.device === 'mouse' && g.action === 'zoom', `${c0.zoom} → ${c1.zoom} ${JSON.stringify(g)}`);
  for (const [name, mod] of [['Shift', MOD.shift], ['Alt', MOD.alt]]) {
    c0 = await reset();
    await wheels(b, mid, 12, 4, -3.5, mod);
    c1 = await cam(b);
    check(`${name} + two-finger scroll turns and tilts`, (Math.abs(c1.bearing) > 2 || Math.abs(c1.pitch - 40) > 2) && near(c1.zoom, c0.zoom, 0.001), JSON.stringify(c1));
  }
  await mc(`setTouchpad('zoom')`);
  c0 = await reset();
  await wheels(b, mid, 12, 0, 4.5);
  c1 = await cam(b);
  await mc(`setTouchpad('pan')`);
  check('with "Touchpad two-finger scroll: zooms" the same scroll zooms instead', c1.zoom < c0.zoom - 0.1, `${c0.zoom} → ${c1.zoom}`);

  // Touch screen: one finger moves, two fingers pinch, twist and tilt.
  c0 = await reset();
  await b.page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: mid.x, y: mid.y, id: 1 }] });
  for (let i = 1; i <= 8; i++) { await b.page('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: mid.x + i * 15, y: mid.y, id: 1 }] }); await sleep(16); }
  await sleep(120);
  await b.page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(300);
  c1 = await cam(b);
  check('touch: one finger moves the map', moved(c0, c1) && near(c1.bearing, 0, 0.1), JSON.stringify(c1));
  c0 = await reset();
  await twoFingers(b, [{ x: mid.x - 40, y: mid.y }, { x: mid.x + 40, y: mid.y }], [{ x: mid.x - 140, y: mid.y }, { x: mid.x + 140, y: mid.y }]);
  c1 = await cam(b);
  check('touch: two fingers apart zoom in', c1.zoom > c0.zoom + 0.8, `${c0.zoom} → ${c1.zoom}`);
  c0 = await reset();
  const ang = (deg, r) => ({ x: mid.x + Math.cos((deg * Math.PI) / 180) * r, y: mid.y + Math.sin((deg * Math.PI) / 180) * r });
  await twoFingers(b, [ang(180, 90), ang(0, 90)], [ang(220, 90), ang(40, 90)]);
  c1 = await cam(b);
  check('touch: twisting two fingers turns the map', Math.abs(c1.bearing) > 20, JSON.stringify(c1));
  c0 = await reset();
  await twoFingers(b, [{ x: mid.x - 60, y: mid.y + 60 }, { x: mid.x + 60, y: mid.y + 60 }], [{ x: mid.x - 60, y: mid.y - 40 }, { x: mid.x + 60, y: mid.y - 40 }]);
  c1 = await cam(b);
  check('touch: two fingers sliding up tilt the map (zoom kept)', c1.pitch > c0.pitch + 10 && near(c1.zoom, c0.zoom, 0.05), `${c0.pitch} → ${c1.pitch}, zoom ${c1.zoom}`);

  // Keys on the focused map: arrows move, Shift+arrows turn and tilt, + zooms one step (not twice), Home fits all.
  c0 = await reset();
  await b.evaluate(`document.getElementById('map').focus()`);
  await b.key('ArrowRight', 'ArrowRight');
  await sleep(1500); // a step glides to its end (slow frames in SwiftShader)
  c1 = await cam(b);
  await b.key('ArrowRight', 'ArrowRight', { modifiers: MOD.shift });
  await b.key('ArrowUp', 'ArrowUp', { modifiers: MOD.shift });
  await sleep(1500);
  const c2 = await cam(b);
  await b.key('+', 'Equal');
  await sleep(1000);
  const c3 = await cam(b);
  check('focused map: arrows move, Shift+arrows turn 15° and tilt 10°, + zooms one step',
    moved(c0, c1) && near(c2.bearing, 15, 1) && near(c2.pitch, 50, 1) && near(c3.zoom, c2.zoom + 1, 0.05), `${JSON.stringify(c1)} ${JSON.stringify(c2)} zoom ${c3.zoom}`);
  await b.key('Home', 'Home');
  await sleep(1200);
  const home = await cam(b);
  check('focused map: Home shows everything (the same as A)', near(home.lat, fitCalls.lat, 0.003) && near(home.zoom, fitCalls.zoom, 0.3), `${JSON.stringify(home)} vs ${JSON.stringify(fitCalls)}`);

  // The orbit pad: Enter on a button turns one step; holding a button keeps turning until it is let go.
  c0 = await reset();
  await b.evaluate(`document.getElementById('map-turn-left').focus()`);
  await b.key('Enter', 'Enter');
  await sleep(1500);
  const stepped = (await cam(b)).bearing;
  await b.evaluate(`document.getElementById('map-tilt-up').focus()`);
  await b.key('Enter', 'Enter');
  await sleep(1500);
  const tilted = (await cam(b)).pitch;
  await blur(b);
  const tr = await b.box('#map-turn-right');
  await reset();
  await b.mouse('mouseMoved', tr.x, tr.y);
  await b.mouse('mousePressed', tr.x, tr.y, { button: 'left', buttons: 1, clickCount: 1 });
  await sleep(900);
  await b.mouse('mouseReleased', tr.x, tr.y, { button: 'left', buttons: 0, clickCount: 1 });
  await sleep(400);
  const held1 = (await cam(b)).bearing;
  await sleep(400);
  const held2 = (await cam(b)).bearing;
  check('orbit pad: Enter turns 15° and tilts 10°; holding keeps turning and stops on release',
    near(stepped, -15, 1) && near(tilted, 50, 1) && held1 > 30 && near(held1, held2, 0.6), `${stepped} / ${tilted} / ${held1} → ${held2}`);
  await b.mouse('mouseMoved', 5, 5);

  // Settings > Navigation: the choices and the last gesture seen, with a box to try one.
  await reset();
  await wheels(b, mid, 6, 0, 3.2);
  await b.evaluate(`document.getElementById('btn-settings').click()`);
  await sleep(500);
  const diag0 = await b.evaluate(`document.getElementById('nav-diag')?.textContent || ''`);
  const tryAt = await b.box('#nav-try');
  await wheels(b, tryAt, 3, 0, -4, MOD.ctrl);
  const diag1 = await b.evaluate(`document.getElementById('nav-diag')?.textContent || ''`);
  await b.click('#set-nav-mode-orbit');
  await sleep(100);
  const fromSettings = await b.evaluate(`({ mode: window.__twinlet.ctx.mapChrome.navMode(), pressed: document.getElementById('map-nav-orbit').getAttribute('aria-pressed') })`);
  await b.evaluate(`document.querySelector('dialog[open]')?.close()`);
  check('Settings > Navigation shows the last gesture ("wheel pixel deltaY=3.2 ctrl=false → treated as touchpad pan")',
    /^wheel pixel deltaY=3\.2 ctrl=false → treated as touchpad pan/.test(diag0), diag0);
  check('... its try box judges a gesture without moving the map, and the drag mode can be chosen there',
    /ctrl=true → treated as touchpad pinch zoom/.test(diag1) && fromSettings.mode === 'orbit' && fromSettings.pressed === 'true', `${diag1} ${JSON.stringify(fromSettings)}`);
  await sleep(200);
  }
  check('A fits all devices and contexts', Math.abs(fitCalls.lat - 54.974) < 0.01, JSON.stringify(fitCalls));

  // Layers: labels (3), contexts (2), buildings (1); remembered across a reload.
  await b.key('3', 'Digit3');
  await sleep(200);
  const noLabels = await b.evaluate(`document.querySelector('.tw-map').classList.contains('tw-nolabels')`);
  await b.key('2', 'Digit2');
  await b.key('1', 'Digit1');
  await sleep(300);
  const lyr = await b.evaluate(`window.__twinlet.ctx.map.ext.getLayers()`);
  check('1 2 3 hide buildings, contexts and labels', noLabels && lyr.buildings === false && lyr.contexts === false, JSON.stringify(lyr));
  await b.shot(join(out, 'map-03-layers-off.png'));

  // Style: Neon, then a live theme change still restyles through it.
  await b.evaluate(`window.__twinlet.ctx.mapChrome.setStyle('neon')`);
  await sleep(300);
  const groundNeon = await b.evaluate(`document.querySelector('.tw-map').style.getPropertyValue('--tw-bg')`);
  await b.evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes.light)} })`);
  await sleep(300);
  const groundNeonLight = await b.evaluate(`document.querySelector('.tw-map').style.getPropertyValue('--tw-bg')`);
  check('a map style restyles the map, and a live Omarchy theme change restyles it through the same style', groundNeon && groundNeonLight && groundNeon !== groundNeonLight, `${groundNeon} → ${groundNeonLight}`);
  await b.key('g', 'KeyG');
  await sleep(150);
  const legend = await b.evaluate(`!document.getElementById('map-legend').hidden && document.getElementById('map-legend-btn').getAttribute('aria-expanded') === 'true'`);
  check('G opens the legend popover (expanded state exposed)', legend);

  // Reload: everything above is remembered.
  await b.page('Page.reload', {});
  await b.waitFor(`!!window.__twinlet && window.__twinlet.store.state.conn === 'open'`, 15000);
  await sleep(800);
  const kept = await b.evaluate(`({ style: window.__twinlet.ctx.mapChrome.style(), layers: window.__twinlet.ctx.mapChrome.layers(), legend: !document.getElementById('map-legend').hidden, hint: document.querySelector('.map-firsthint').hidden,
    nav: window.__twinlet.ctx.mapChrome.navMode(), navPressed: document.getElementById('map-nav-orbit').getAttribute('aria-pressed'), viewMode: window.__twinlet.ctx.map.ext.nav.get().mode })`);
  check('map style, layers, legend and the dismissed first-use hint are remembered across a reload', kept.style === 'neon' && !kept.layers.labels && !kept.layers.buildings && kept.legend && kept.hint, JSON.stringify(kept));
  check('the Pan / Orbit choice is remembered across a reload (toolbar and view agree)', kept.nav === 'orbit' && kept.navPressed === 'true' && kept.viewMode === 'orbit', JSON.stringify(kept));
  await b.evaluate(`(() => { localStorage.removeItem('twinlet.map'); localStorage.removeItem('twinlet.nav'); })()`);

  // ---- reduced motion, focus, contrast ----
  await b.page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await b.page('Page.reload', {});
  await b.waitFor(`!!window.__twinlet && window.__twinlet.store.state.conn === 'open'`, 15000);
  await b.waitFor(`document.getElementById('approval-sheet').open`, 3000);
  await b.evaluate(`(() => { const d = document.getElementById('approval-sheet'); if (d.open) d.close(); window.__twinlet.store.update(['approvals'], (s) => s.approvals.clear()); })()`);
  await sleep(1000);
  const firstHint = await b.evaluate(`!document.querySelector('.map-firsthint').hidden`);
  await b.evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes.dark)} })`);
  await b.evaluate(`(${STAGE})(false)`);
  await sleep(500);
  const anim = await b.evaluate(`(() => { const r = document.querySelector('.tw-device.tw-triggered .tw-ring'); return r ? getComputedStyle(r).animationName : 'missing'; })()`);
  check('reduced motion: the alert halo does not animate (it stays as a still ring)', anim === 'none', anim);
  const hintWords = await b.evaluate(`document.getElementById('map-firsthint-text').textContent`);
  check('the first-use hint shows on a fresh profile, for a mouse in Pan', firstHint && /^Drag to move · Shift\+drag or right-drag to turn and tilt/.test(hintWords), hintWords);
  await drag(b, { x: 700, y: 450 }, 60, 0);
  const lingers = await b.evaluate(`!document.querySelector('.map-firsthint').hidden`);
  const goes = await b.waitFor(`document.querySelector('.map-firsthint').hidden`, 6000);
  check('... stays a few seconds once the map is used, then goes', lingers && goes);
  await b.page('Emulation.setEmulatedMedia', { features: [] });

  await b.evaluate(`document.getElementById('map-zoom-in').focus()`);
  await b.key('Tab', 'Tab');
  const focusRing = await b.evaluate(`(() => { const a = document.activeElement; const s = getComputedStyle(a); return { id: a.id, outline: s.outlineStyle + ' ' + s.outlineWidth }; })()`);
  check('Tab moves through the toolbar with a visible focus ring', focusRing.id === 'map-zoom-out' && !focusRing.outline.startsWith('none'), JSON.stringify(focusRing));
  await b.evaluate(`window.__twinlet.ctx.mapChrome.toggleLegend(true); window.__twinlet.ctx.mapChrome.togglePanel(true)`);
  const sels = ['.mc-btn .mc-text', '.mc-panel label span', '.mc-panel .hint', '.mc-panel-title', '.map-legend li span:not(.lg-shape)', '.map-legend h3', '.map-legend .hint', '.mc-scale-text', '.map-note', '.tw-device .tw-name', '.tw-device .tw-badge', '.tw-context-label .tw-name', '.tw-attribution'];
  for (const theme of ['dark', 'light']) {
    await b.evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes[theme])} })`);
    await sleep(300);
    const r = await b.evaluate(`(${CONTRAST})(${JSON.stringify(sels)})`);
    const low = r.filter((x) => x.ratio < 4.5);
    check(`text on the map chrome and labels reads at 4.5:1 or more (${theme})`, r.length > 10 && low.length === 0, low.length ? JSON.stringify(low.slice(0, 4)) : `${r.length} texts, lowest ${Math.min(...r.map((x) => x.ratio))}`);
    await b.shot(join(out, `map-04-chrome-${theme}.png`));
  }
  await b.evaluate(`window.__twinlet.ctx.mapChrome.toggleLegend(false); window.__twinlet.ctx.mapChrome.togglePanel(false)`);

  // The rest of the studio: every visible text in the top bar, the lists, the inspector and the drawer tabs.
  await b.evaluate(`window.__twinlet.ctx.select({ kind: 'device', id: 'uo-bigg-market' })`);
  await sleep(400);
  const LEAVES = `(() => { const out = []; for (const root of document.querySelectorAll('.topbar, .rail, .inspector, .drawer-bar')) for (const el of root.querySelectorAll('*')) {
    // Text drawn at font-size 0 is not shown (the board chips' marks are CSS shapes; their glyph is kept for copy).
    if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(el).fontSize) > 0) { el.dataset.audit = '1'; } } return true; })()`;
  for (const theme of ['dark', 'light']) {
    await b.evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes[theme])} })`);
    await sleep(300);
    await b.evaluate(LEAVES);
    const r = await b.evaluate(`(${CONTRAST})(['[data-audit]'])`);
    // A lone symbol (state shape) is a graphic: WCAG asks 3:1 for it; words need 4.5:1.
    const low = r.filter((x) => x.ratio < (/^[^\p{L}\p{N}]$/u.test(x.text) ? 3 : 4.5));
    check(`studio text (top bar, lists, inspector, drawer tabs) reads at 4.5:1 or more (${theme})`, r.length > 20 && low.length === 0, low.length ? JSON.stringify(low.slice(0, 5)) : `${r.length} texts, lowest ${Math.min(...r.map((x) => x.ratio))}`);
  }
  await b.evaluate(`window.__twinlet.ctx.select(null)`);

  const outside = outsideOrigin(b.requests, origin);
  check('no request left the origin (3D map)', outside.length === 0, `${b.requests.length} requests; outside: ${JSON.stringify(outside.slice(0, 3))}`);
  const errs = b.errors.filter((e) => !/Failed to load resource: the server responded with a status of 404/.test(String(e)));
  check('no uncaught errors (3D map)', errs.length === 0, errs.slice(0, 3).join(' / '));

  // ---- plan view (no WebGL) ----
  const s = await session(['--disable-webgl', '--disable-3d-apis']);
  browsers.push(s);
  await s.evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes.dark)} })`);
  await s.evaluate(`(${STAGE})(false)`);
  await sleep(400);
  const plan = await s.evaluate(`({ real: window.__twinlet.ctx.mapIsReal, note: !document.querySelector('.map-note').hidden, north: document.getElementById('map-north').disabled, tilt: document.getElementById('map-tilt').disabled,
    labels: document.querySelectorAll('.map-stub .device .label').length, devices: document.querySelectorAll('.map-stub .device').length, hatch: document.querySelectorAll('.map-stub .context .hatch').length })`);
  check('without WebGL the plan view says so, keeps zoom/fit/layers, disables only turn and tilt, and declutters labels',
    !plan.real && plan.note && plan.north && plan.tilt && plan.labels > 0 && plan.labels < plan.devices && plan.hatch > 0, JSON.stringify(plan));
  const before = await cam(s);
  const underPlan = await s.evaluate(`(() => { const e = document.elementFromPoint(700, 450); return e ? e.tagName + '.' + e.getAttribute('class') : 'nothing'; })()`);
  await s.mouse('mousePressed', 700, 450, { button: 'left', clickCount: 1, buttons: 1 });
  await s.mouse('mouseMoved', 760, 480, { button: 'left', buttons: 1 });
  await s.mouse('mouseMoved', 800, 500, { button: 'left', buttons: 1 });
  await s.mouse('mouseReleased', 800, 500, { button: 'left', clickCount: 1 });
  await sleep(200);
  const after = await cam(s);
  await s.click('#map-zoom-in');
  await sleep(200);
  const zoomed = await cam(s);
  const planNav = await s.evaluate(`({ orbit: document.getElementById('map-nav-orbit').disabled, orbitTip: document.getElementById('map-nav-orbit').dataset.tip, pad: document.getElementById('map-turn-left').disabled, pan: document.getElementById('map-nav-pan').getAttribute('aria-pressed'), ext: window.__twinlet.ctx.map.ext.nav.get() })`);
  check('plan view: Orbit and the orbit pad are disabled with "Only in the 3D map"; Pan stays', planNav.orbit && planNav.pad && planNav.orbitTip === 'Only in the 3D map' && planNav.pan === 'true' && planNav.ext.orbit === false, JSON.stringify(planNav));
  const pmid = { x: 700, y: 450 };
  let q0 = await cam(s);
  await wheels(s, pmid, 12, 1.3, 4.5);
  let q1 = await cam(s);
  check('plan view: touchpad two-finger scroll moves the map, zoom kept', moved(q0, q1) && near(q1.zoom, q0.zoom, 0.001), `${JSON.stringify(q0)} → ${JSON.stringify(q1)}`);
  q0 = q1;
  await wheels(s, pmid, 10, 0, -5.5, MOD.ctrl);
  q1 = await cam(s);
  const pz = q1.zoom;
  await wheels(s, pmid, 1, 0, 100);
  const pz2 = (await cam(s)).zoom;
  check('plan view: pinch zooms in and a wheel notch zooms out', pz > q0.zoom + 0.3 && pz2 < pz - 0.2, `${q0.zoom} → ${pz} → ${pz2}`);
  q0 = await cam(s);
  await drag(s, pmid, 100, 0, { modifiers: MOD.shift });
  await drag(s, pmid, 100, 0, { button: 'right' });
  q1 = await cam(s);
  check('plan view: Shift+drag and right-drag move (there is no orbit), no turn', moved(q0, q1) && !(q1.bearing), JSON.stringify(q1));
  check('the plan view pans with a drag and zooms from the toolbar', Math.abs(after.lon - before.lon) > 1e-5 && Math.abs(zoomed.zoom - after.zoom - 1) < 0.01, `${underPlan}: ${JSON.stringify(before)} → ${JSON.stringify(after)} → zoom ${zoomed.zoom}`);
  await s.shot(join(out, 'map-05-plan-view.png'));
  const errs2 = s.errors.filter((e) => !/Failed to load resource: the server responded with a status of 404/.test(String(e)));
  check('no uncaught errors (plan view)', errs2.length === 0, errs2.slice(0, 3).join(' / '));

  code = results.every((r) => r.ok) ? 0 : 1;
} catch (err) {
  console.error('map e2e error:', err);
  try { await browsers[browsers.length - 1]?.shot(join(out, 'map-99-error.png')); } catch { /* gone */ }
} finally {
  writeFileSync(join(out, 'map-results.json'), JSON.stringify(results, null, 1) + '\n');
  for (const b of browsers) await b.close();
}
process.exit(code);
