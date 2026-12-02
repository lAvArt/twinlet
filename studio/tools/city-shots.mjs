// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// The city demo through the studio, end to end against a sandbox daemon (studio/tools/city-shots.sh starts it):
// the empty map card offers "Load all of Newcastle", the dialog explains it, the load runs on its own connection
// with progress, buildings follow, then the scenes the owner asked for are photographed in the dark and the light
// fixture themes: the loaded city, zoomed-out density (dots and cluster chips), a zoomed-in cluster fanned out, the
// heat layer (NO2) and contexts in alert. Also records level-of-detail and frame figures. Headless Chromium on
// SwiftShader; every host but 127.0.0.1 is unresolvable for the browser, and no request may leave the page's origin.
//
//   node studio/tools/city-shots.mjs --url 'http://127.0.0.1:N/?s=TOKEN' --out DIR [--chromium chromium] [--wait-done 600]

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, outsideOrigin, sleep } from './cdp.mjs';
import { fixtureThemes } from './omarchy-theme.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => { if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]); return acc; }, []));
const out = args.out || 'docs/qa/out/city';
mkdirSync(out, { recursive: true });
const origin = new URL(args.url).origin;
const themes = fixtureThemes();
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

const b = await launch({ chromium: args.chromium || 'chromium', width: 1440, height: 900 });
const ev = (x) => b.evaluate(x);
const shot = async (name) => { const f = join(out, `${name}.png`); await b.shot(f); console.log(f); return f; };
const setTheme = async (name) => { await ev(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes[name])} })`); await sleep(600); };
const camera = async (c) => { await ev(`window.__twinlet.ctx.map.call('setCamera', { camera: ${JSON.stringify(c)}, animate: false })`); await sleep(400); await ev(`window.__twinlet.ctx.map.call('whenIdle')`); await sleep(700); };
const figures = {};

try {
  await b.page('Page.navigate', { url: args.url });
  check('studio connects to the sandbox daemon', await b.waitFor(`window.__twinlet && window.__twinlet.store.state.conn === 'open'`, 20000));
  await setTheme('dark');
  await ev(`localStorage.setItem('twinlet.map', JSON.stringify({ style: 'theme', layers: { buildings: true, contexts: true, labels: true }, legend: false, hintSeen: true }))`);
  check('the empty map card offers "Load all of Newcastle"', await b.waitFor(`!!document.querySelector('#map-load-city') && !document.querySelector('#map-empty').hidden`, 10000));
  await shot('dark-empty-card');
  await b.click('#map-load-city');
  check('the dialog explains the download before anything happens', await b.waitFor(`document.querySelector('#dlg-city')?.open && /Urban Observatory/.test(document.querySelector('#dlg-city').textContent) && /Not live/.test(document.querySelector('#dlg-city').textContent)`, 5000));
  await shot('dark-dialog');
  await b.click('#city-load');
  check('a progress card appears', await b.waitFor(`!document.querySelector('#city-card').hidden`, 5000));
  await sleep(300);
  await shot('dark-progress');
  const doneIn = Number(args['wait-done'] || 600) * 1000;
  const t0 = Date.now();
  const done = await b.waitFor(`window.__twinlet.ctx.city.job()?.state === 'done' || window.__twinlet.ctx.city.job()?.state === 'error'`, doneIn);
  const job = await ev(`window.__twinlet.ctx.city.job()`);
  figures.load_s = Math.round((Date.now() - t0) / 100) / 10;
  check('the load finishes', done && job?.state === 'done', JSON.stringify({ ...job, line: undefined }));
  figures.card_text = await ev(`document.querySelector('#city-card').innerText`);
  const st = await ev(`(() => { const s = window.__twinlet.store.state; return { devices: s.devices.size, contexts: s.contexts.size, rules: s.rules.size, areas: (s.map.areas || []).map((a) => a.id) }; })()`);
  figures.state = st;
  if (args.quick) throw new Error('quick: ' + JSON.stringify(figures));
  check('devices, contexts and rules arrived', st.devices > 10 && st.contexts >= 5 && st.rules >= 5, JSON.stringify(st));
  // Let the replays report and the rules (15 s window, 9 s hold) decide.
  check('replayed values arrive', await b.waitFor(`[...window.__twinlet.store.state.latest.values()].length > 10`, 30000));
  await sleep(26000);
  await ev(`window.__twinlet.ctx.refresh.rules()`);
  await sleep(1500);
  const alerts = await ev(`[...window.__twinlet.store.state.rules.values()].filter((r) => r.state === 'triggered').map((r) => r.scope.context_id || r.scope.device_id)`);
  figures.alerting = alerts;
  check('some neighbourhoods are in alert (NO2 over 40 ug/m3 in the replay)', alerts.length > 0, alerts.join(', '));
  check('the coverage note is shown', await ev(`!document.querySelector('#city-note').hidden && /not live/.test(document.querySelector('#city-note').textContent)`));
  check('the device list is grouped by neighbourhood', await ev(`document.querySelectorAll('#device-list .group-head').length >= 5`));
  check('type chips in the legend and the list', await ev(`!!document.querySelector('#map-legend .type-chip.kind-air') && !!document.querySelector('.side-chips .type-chip.kind-air')`));

  for (const theme of ['dark', 'light']) {
    await setTheme(theme);
    // The loaded city after the fly-over, with the result card.
    await ev(`window.__twinlet.ctx.city.fitCity()`);
    await sleep(3800);
    await ev(`window.__twinlet.ctx.map.call('whenIdle')`);
    await shot(`${theme}-loaded`);
    await ev(`document.querySelector('#city-card').hidden = true`);
    // Zoomed-out density: GPU dots and cluster chips with counts.
    await camera({ lat: 54.968, lon: -1.6, zoom: 11.2, pitch: 0, bearing: 0 });
    const lodOut = await ev(`window.__twinlet.ctx.map.ext.lod()`);
    figures[`${theme}_lod_zoomed_out`] = lodOut;
    if (theme === 'dark') check('zoomed out: dense mode with cluster chips and dots, no DOM markers', lodOut.dense && lodOut.clusters > 0 && lodOut.dom <= 1, JSON.stringify(lodOut));
    await shot(`${theme}-density-zoomed-out`);
    // Middle zoom: the nine sensors at Queen Victoria Road are one chip.
    await camera({ lat: 54.976, lon: -1.612, zoom: 13.2, pitch: 0, bearing: 0 });
    await shot(`${theme}-cluster-chip`);
    // Zoomed in: the same nine fanned out on a ring, each its own marker.
    await camera({ lat: 54.97912, lon: -1.61768, zoom: 17.2, pitch: 45, bearing: -20 });
    const lodIn = await ev(`window.__twinlet.ctx.map.ext.lod()`);
    figures[`${theme}_lod_zoomed_in`] = lodIn;
    if (theme === 'dark') check('zoomed in: full markers in view, fanned out', lodIn.detail && lodIn.dom >= 9, JSON.stringify(lodIn));
    await shot(`${theme}-cluster-zoomed-in`);
    // Heat colouring by NO2.
    await camera({ lat: 54.975, lon: -1.6, zoom: 12.2, pitch: 30, bearing: 0 });
    const metric = await ev(`window.__twinlet.ctx.city.setHeat('no2')`);
    await sleep(1500);
    const legendShown = await ev(`!document.querySelector('#map-heat-legend').hidden`);
    if (theme === 'dark') check('the heat layer colours by NO2', metric === 'no2' && legendShown, await ev(`document.querySelector('#map-heat-legend').textContent`));
    await shot(`${theme}-heat-no2`);
    await ev(`window.__twinlet.ctx.city.setHeat(null)`);
    // Contexts in alert, tilted, legend open.
    await ev(`window.__twinlet.ctx.mapChrome.toggleLegend(true)`);
    await camera({ lat: 54.981, lon: -1.6, zoom: 12.6, pitch: 50, bearing: -25 });
    const trig = await ev(`[...window.__twinlet.store.state.rules.values()].find((r) => r.state === 'triggered' && r.scope.context_id)?.scope.context_id || null`);
    if (trig) await ev(`window.__twinlet.ctx.select({ kind: 'context', id: ${JSON.stringify(trig)} })`);
    await sleep(900);
    await shot(`${theme}-alert-contexts`);
    await ev(`window.__twinlet.ctx.mapChrome.toggleLegend(false)`);
    await ev(`window.__twinlet.ctx.select(null)`);
  }

  // Frame figures at the zoomed-out city view (SwiftShader: CPU rendering, not a GPU figure).
  await setTheme('dark');
  await camera({ lat: 54.968, lon: -1.6, zoom: 11.2, pitch: 0, bearing: 0 });
  figures.idle_fps = await ev(`new Promise((r) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 3000) requestAnimationFrame(f); else r(Math.round(n / 3)); }; requestAnimationFrame(f); })`);
  figures.pan_fps = await ev(`new Promise((r) => { const m = window.__twinlet.ctx.map; let n = 0; const t0 = performance.now(); const f = async () => { n++; const c = await m.call('getCamera'); m.call('setCamera', { camera: { ...c, bearing: (c.bearing + 1.5) % 360 }, animate: false }); if (performance.now() - t0 < 3000) requestAnimationFrame(f); else r(Math.round(n / 3)); }; requestAnimationFrame(f); })`);
  figures.stats = await ev(`window.__twinlet.ctx.map.ext.stats()`);
  figures.heap_mb = await ev(`performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576 * 10) / 10 : null`);
  // The tour starts and any key stops it.
  await ev(`window.__twinlet.ctx.city.startTour()`);
  await sleep(1200);
  const touring = await ev(`window.__twinlet.ctx.city.tour().running`);
  await b.key('x');
  await sleep(300);
  check('the tour runs and a key press stops it', touring && !(await ev(`window.__twinlet.ctx.city.tour().running`)));
  const outside = outsideOrigin(b.requests, origin);
  check('no request left the studio origin', outside.length === 0, outside.slice(0, 3).join(' '));
  check('no uncaught errors', b.errors.length === 0, b.errors.slice(0, 3).join(' | '));
} catch (e) {
  check('city shots ran', false, e.stack || String(e));
} finally {
  writeFileSync(join(out, 'city-shots.json'), JSON.stringify({ results, figures, console: b.consoleLines.slice(-40) }, null, 2) + '\n');
  await b.close();
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
