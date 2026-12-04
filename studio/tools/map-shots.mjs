// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Screenshots of the studio's map in fixed scenes, for the before/after record in docs/qa/out/ui/, plus a frame-rate
// and memory measurement. Drives headless Chromium (studio/tools/cdp.mjs, SwiftShader, no window) against the
// studio served by serve.mjs --data demo in front of `twinlet mock-control --ws`. The bundled Newcastle demo
// workspace is loaded into the page's own store, as the daemon would after `workspace_import demo` (the same staging
// as preview-inject.js); the "crowded" scene adds clearly fake devices near Grainger Town to stress the labels.
// Nothing leaves 127.0.0.1 and no serial port is touched.
//
//   node studio/tools/map-shots.mjs --url http://127.0.0.1:N/ --out docs/qa/out/ui --tag after [--chromium chromium]
//          [--only overview,empty,...] [--perf out.json] [--size 1280x720]

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, outsideOrigin, sleep } from './cdp.mjs';
import { fixtureThemes } from './omarchy-theme.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const out = args.out || 'docs/qa/out/ui';
const tag = args.tag || 'after';
const only = args.only ? new Set(args.only.split(',')) : null;
const [W, H] = (args.size || '1440x900').split('x').map(Number);
const sizeTag = args.size ? `-${args.size}` : '';
const want = (name) => !only || only.has(name);
const origin = new URL(args.url).origin;
const themes = fixtureThemes();
mkdirSync(out, { recursive: true });

// The demo workspace, staged into the store. `scene` picks alerts / extra devices.
const STAGE = `async (scene) => {
  const tw = window.__twinlet;
  const ws = await (await fetch('/data/workspace.json')).json();
  const latest = new Map();
  const now = Date.now();
  for (const d of ws.devices) {
    const csv = await (await fetch('/data/replay/' + d.id + '.csv')).text();
    const rows = csv.trim().split('\\n').map((l) => l.split(','));
    const head = rows[0];
    const row = rows[57] || rows[rows.length - 1];
    latest.set(d.id, new Map(head.slice(1).map((k, i) => [k, { value: Number(row[i + 1]), ts: now - 4000 }])));
  }
  let devices = ws.devices.map((d) => ({ ...d, status: 'online', simulated: true, last_seen: now - 4000 }));
  if (scene.crowded) {
    const names = ['Grey Street footfall counter', 'Monument bus stop air quality', 'Eldon Square roof weather', 'Theatre Royal stage door', 'Grainger Market cold room', 'Pilgrim Street noise logger', 'Blackett Street bike counter', 'Central Arcade humidity', 'Collingwood Street CO2', 'Mosley Street parking bay', 'Fenkle Street door sensor', 'Clayton Street LoRa gateway'];
    names.forEach((name, i) => {
      const id = 'fake-' + i;
      const a = (i / names.length) * Math.PI * 2;
      const r = 0.0009 + (i % 3) * 0.00045;
      devices.push({ id, name, kind: 'sim', simulated: i % 3 !== 0, status: i === 4 ? 'offline' : i === 7 ? 'never_seen' : i === 9 ? 'pending' : 'online', last_seen: now - 3000,
        position: { lat: 54.9718 + Math.sin(a) * r * 0.6, lon: -1.6135 + Math.cos(a) * r, height_m: 2 + (i % 4) * 4 }, metrics: [{ key: 'v', unit: i % 2 ? 'C' : '%' }], tags: ['demo'] });
      latest.set(id, new Map([['v', { value: 10 + i * 3.7, ts: now - 3000 }]]));
    });
  }
  const rules = ws.rules.map((r) => ({ ...r, state: scene.alerts && (r.id === 'grainger-town-no2' || r.id === 'queen-victoria-rd-silent') ? 'triggered' : 'ok' }));
  if (scene.alerts && scene.crowded) rules.push({ id: 'fake-rule', name: 'Cold room too warm', scope: { device_id: 'fake-4' }, kind: 'threshold', metric: 'v', op: 'gt', value: 5, state: 'triggered' });
  document.getElementById('approval-sheet').close();
  tw.store.update(['status', 'devices', 'telemetry', 'contexts', 'rules', 'map:areas', 'models', 'approvals', 'jobs'], (s) => {
    s.status = { ...(s.status || {}), first_run: false, version: '0.1.0' };
    s.devices = new Map(scene.empty ? [] : devices.map((d) => [d.id, d]));
    s.latest = latest;
    s.contexts = new Map(scene.empty ? [] : ws.contexts.map((c) => [c.id, c]));
    s.rules = new Map(scene.empty ? [] : rules.map((r) => [r.id, r]));
    s.map = scene.empty ? { home: null, areas: [], network: false } : { home: ws.home, areas: ws.areas, network: false, attribution: ws.areas[0].attribution };
    s.models = scene.empty ? { models: [], instances: [] } : { models: ws.models, instances: ws.model_instances };
    s.approvals.clear();
    s.jobs.clear();
  });
  document.getElementById('jobs').textContent = '';
  return devices.length;
}`;

async function session(extraArgs = []) {
  const b = await launch({ chromium: args.chromium, extraArgs, width: W, height: H });
  await b.page('Page.navigate', { url: args.url });
  if (!(await b.waitFor(`!!window.__twinlet && window.__twinlet.store.state.conn === 'open'`, 15000))) throw new Error('studio did not connect');
  await b.waitFor(`document.getElementById('approval-sheet').open`, 3000);
  await b.evaluate(`(() => { const d = document.getElementById('approval-sheet'); if (d.open) d.close(); window.__twinlet.store.update(['approvals'], (st) => st.approvals.clear()); })()`);
  await sleep(1500); // the mock's own notifications land first
  return b;
}

async function setTheme(b, name) {
  await b.evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes[name])} })`);
  await sleep(150);
}
async function stage(b, scene) {
  await b.evaluate(`(${STAGE})(${JSON.stringify(scene)})`);
  await b.evaluate(`window.__twinlet.ctx.select(${scene.select ? JSON.stringify({ kind: 'device', id: scene.select }) : 'null'})`);
  await b.evaluate(`(async () => { const m = window.__twinlet.ctx.map; if (${!!scene.camera}) await m.call('setCamera', { camera: ${JSON.stringify(scene.camera || {})}, animate: false }); await m.call('whenIdle'); })()`);
  await sleep(scene.settle ?? 600);
}
const file = (name) => join(out, `${tag}-map-${name}${sizeTag}.png`);
const CAM = { lat: 54.9722, lon: -1.6150, zoom: 14.9, pitch: 50, bearing: -18 };
const CROWD = { lat: 54.9719, lon: -1.6137, zoom: 15.6, pitch: 45, bearing: -10 };
const hasChrome = (b) => b.evaluate(`!!window.__twinlet.ctx.mapChrome`);

let code = 0;
const perf = {};
const browsers = [];
try {
  const b = await session();
  browsers.push(b);
  for (const theme of ['dark', 'light']) {
    await setTheme(b, theme);
    if (await hasChrome(b)) await b.evaluate(`window.__twinlet.ctx.mapChrome.setStyle('theme')`);
    if (want('overview')) {
      await stage(b, { alerts: true, camera: CAM });
      console.log(await b.shot(file(`${theme}-overview`)));
    }
    if (want('crowded')) {
      await stage(b, { alerts: true, crowded: true, camera: CROWD });
      console.log(await b.shot(file(`${theme}-crowded`)));
    }
    if (want('selected')) {
      await stage(b, { alerts: true, camera: CAM, select: 'uo-bigg-market', settle: 300 });
      await b.evaluate(`window.__twinlet.ctx.map.call('whenIdle')`);
      await sleep(500);
      console.log(await b.shot(file(`${theme}-selected`)));
    }
    if (want('empty')) {
      await stage(b, { empty: true });
      console.log(await b.shot(file(`${theme}-empty`)));
    }
  }
  // Navigation (tenth pass): the toolbar in Pan and in Orbit with the first-use hint, the Shortcuts sheet's "Moving
  // around the map", and Settings > Navigation with a gesture in the readout; dark and light.
  if (want('nav') && (await hasChrome(b))) {
    for (const theme of ['dark', 'light']) {
      await setTheme(b, theme);
      await stage(b, { alerts: true, camera: CAM });
      const bar = await b.evaluate(`(() => { const r = document.querySelector('.map-toolbar').getBoundingClientRect(); return { x: r.x - 330, y: r.y - 8, width: r.width + 338, height: r.height + 16 }; })()`);
      const hintClip = await b.evaluate(`(() => { const r = document.getElementById('map').getBoundingClientRect(); return { x: r.x, y: r.y + r.height - 120, width: r.width, height: 120 }; })()`);
      for (const mode of ['pan', 'orbit']) {
        await b.evaluate(`(() => { const mc = window.__twinlet.ctx.mapChrome; mc.setNavMode(${JSON.stringify(mode)}, false); const h = document.querySelector('.map-firsthint'); h.hidden = false; })()`);
        // a tooltip shows on the mode button that is pressed, as on hover
        await b.evaluate(`document.getElementById('map-nav-${mode}').focus({ focusVisible: true })`);
        await sleep(250);
        console.log(await b.shot(file(`nav-${mode}-${theme}`), bar));
        console.log(await b.shot(file(`nav-hint-${mode}-${theme}`), hintClip));
        await b.evaluate(`document.activeElement.blur()`);
      }
      await b.evaluate(`window.__twinlet.ctx.mapChrome.setNavMode('pan', false)`);
      await b.evaluate(`window.__twinlet.ctx.openShortcuts ? window.__twinlet.ctx.openShortcuts() : document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }))`);
      await sleep(300);
      await b.evaluate(`document.querySelector('.moving')?.scrollIntoView({ block: 'start' })`);
      await sleep(150);
      const sheet = await b.evaluate(`(() => { const d = document.querySelector('dialog[open]'); if (!d) return null; const r = d.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
      if (sheet) console.log(await b.shot(file(`nav-shortcuts-${theme}`), sheet));
      await b.evaluate(`document.querySelector('dialog[open]')?.close()`);
      await b.evaluate(`window.__twinlet.ctx.openSettings ? window.__twinlet.ctx.openSettings() : document.getElementById('btn-settings')?.click()`);
      await sleep(400);
      await b.evaluate(`document.getElementById('set-nav')?.scrollIntoView({ block: 'start' })`);
      const tryBox = await b.box('#nav-try');
      if (tryBox) {
        for (let i = 0; i < 4; i++) { await b.page('Input.dispatchMouseEvent', { type: 'mouseWheel', x: tryBox.x, y: tryBox.y, deltaX: 0, deltaY: 3.2 }); await sleep(16); }
      }
      await sleep(200);
      const set = await b.evaluate(`(() => { const f = document.getElementById('set-nav'); if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.x - 8, y: r.y - 8, width: r.width + 16, height: r.height + 16 }; })()`);
      if (set) console.log(await b.shot(file(`nav-settings-${theme}`), set));
      await b.evaluate(`document.querySelector('dialog[open]')?.close()`);
    }
  }
  // Map styles: every preset the toolbar offers, dark and light.
  if (want('presets') && (await hasChrome(b))) {
    const presets = await b.evaluate(`window.__twinlet.ctx.mapChrome.presets()`);
    for (const theme of ['dark', 'light']) {
      await setTheme(b, theme);
      await stage(b, { alerts: true, camera: CAM });
      for (const p of presets) {
        await b.evaluate(`window.__twinlet.ctx.mapChrome.setStyle(${JSON.stringify(p)})`);
        await b.evaluate(`window.__twinlet.ctx.map.call('whenIdle')`);
        await sleep(400);
        console.log(await b.shot(file(`style-${p}-${theme}`)));
      }
      await b.evaluate(`window.__twinlet.ctx.mapChrome.setStyle('theme')`);
    }
  }
  // Frame rate while the camera orbits continuously (one jumpTo per frame) and the JS heap before/after.
  if (want('perf') || args.perf) {
    await setTheme(b, 'dark');
    await stage(b, { alerts: true, crowded: true, camera: CAM });
    perf.real = await b.evaluate(`window.__twinlet.ctx.mapIsReal`);
    perf.renderer = await b.evaluate(`(() => { const c = document.createElement('canvas').getContext('webgl2'); if (!c) return 'none'; const e = c.getExtension('WEBGL_debug_renderer_info'); return e ? c.getParameter(e.UNMASKED_RENDERER_WEBGL) : c.getParameter(c.RENDERER); })()`);
    perf.devices = await b.evaluate(`window.__twinlet.store.state.devices.size`);
    await b.page('HeapProfiler.collectGarbage', {});
    perf.heap_before_mb = await b.evaluate(`performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null`);
    perf.orbit = await b.evaluate(`(async () => {
      const m = window.__twinlet.ctx.map;
      const c0 = await m.call('getCamera');
      const frames = [];
      let bearing = c0.bearing || 0;
      const t0 = performance.now();
      await new Promise((done) => {
        const step = (t) => {
          frames.push(t);
          bearing += 0.6;
          m.call('setCamera', { camera: { ...c0, bearing }, animate: false });
          if (t - t0 < 5000) requestAnimationFrame(step); else done();
        };
        requestAnimationFrame(step);
      });
      const gaps = frames.slice(1).map((t, i) => t - frames[i]).sort((a, b) => a - b);
      const secs = (frames[frames.length - 1] - frames[0]) / 1000;
      return { frames: frames.length, seconds: +secs.toFixed(2), fps: +((frames.length - 1) / secs).toFixed(1),
        p50_ms: +gaps[Math.floor(gaps.length * 0.5)].toFixed(1), p95_ms: +gaps[Math.floor(gaps.length * 0.95)].toFixed(1) };
    })()`);
    perf.idle_fps = await b.evaluate(`new Promise((done) => { let n = 0; const t0 = performance.now(); const f = (t) => { n++; if (t - t0 < 2000) requestAnimationFrame(f); else done(+(n / ((t - t0) / 1000)).toFixed(1)); }; requestAnimationFrame(f); })`);
    await b.page('HeapProfiler.collectGarbage', {});
    perf.heap_after_mb = await b.evaluate(`performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null`);
    perf.label_layout_ms = await b.evaluate(`window.__twinlet.ctx.map.ext?.stats ? window.__twinlet.ctx.map.ext.stats() : null`);
    console.log('perf', JSON.stringify(perf));
    if (args.perf) writeFileSync(args.perf, JSON.stringify(perf, null, 1) + '\n');
  }
  const outside = outsideOrigin(b.requests, origin);
  if (outside.length) { console.error('requests left the origin:', outside); code = 1; }
  if (b.errors.length) { console.error('page errors:', b.errors.slice(0, 5)); code = 1; }

  // Without WebGL the studio falls back to the plan view.
  if (want('stub')) {
    const s = await session(['--disable-webgl', '--disable-3d-apis']);
    browsers.push(s);
    for (const theme of ['dark', 'light']) {
      await setTheme(s, theme);
      await stage(s, { alerts: true, camera: { lat: 54.9735, lon: -1.6150, zoom: 14.4 } });
      console.log(await s.shot(file(`${theme}-nowebgl`)));
    }
    if (s.errors.length) { console.error('page errors (plan view):', s.errors.slice(0, 5)); code = 1; }
  }
} catch (err) {
  console.error('map-shots:', err);
  code = 1;
} finally {
  for (const b of browsers) await b.close();
}
process.exit(code);
