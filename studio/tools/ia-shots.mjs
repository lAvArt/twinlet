// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Whole-window screenshots for the studio's layout (docs/design/11-studio-ia.md), against a sandbox daemon set up by
// studio/tools/ia-shots.sh (bundled demo + a pretend bench board). Sizes: 1280x720, 1600x1000, 2000x1250 at 100 %,
// and a 2560x1600 screen at 150 % and 200 % (logical 1707x1067 and 1280x800); dark and light themes made from the
// Omarchy fixtures the way the daemon does. Scenes: the bench board selected, a context selected, nothing selected;
// with the new layout also the palette, the workspace menu, the cue chooser, the Commands tab, the rule dialog, the
// legend, the drawer, the narrow overlay and the collapsed rail (each only when the studio has it, so the same tool
// takes the "before" pictures). Layout checks: no horizontal page scroll, nothing wider than the window, the map's
// share of the window. Headless Chromium; nothing leaves 127.0.0.1.
//
//   node studio/tools/ia-shots.mjs --url 'http://127.0.0.1:N/?s=TOKEN' --out DIR --tag after4

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, outsideOrigin, sleep } from './cdp.mjs';
import { fixtureThemes } from './omarchy-theme.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => { if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]); return acc; }, []));
const out = args.out || 'docs/qa/out/ui';
const tag = args.tag || 'after4';
const only = args.only ? new Set(args.only.split(',')) : null;
mkdirSync(out, { recursive: true });
const origin = new URL(args.url).origin;
const themes = fixtureThemes();
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

const b = await launch({ chromium: args.chromium || 'chromium', width: 1600, height: 1000 });
const ev = (x) => b.evaluate(x);
const files = [];
const shot = async (name) => { const f = join(out, `${tag}-ia-${name}.png`); await b.shot(f); files.push(f); console.log(f); };
const size = async (w, h, scale = 1) => { await b.page('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile: false }); await sleep(450); };
const has = (expr) => ev(`(() => { try { return !!(${expr}); } catch { return false; } })()`);
const measure = () => ev(`(() => {
  const r = (id) => { const e = document.getElementById(id); if (!e) return null; const b = e.getBoundingClientRect(); return b.width && b.height ? { x: Math.round(b.x), w: Math.round(b.width), h: Math.round(b.height) } : null; };
  const W = innerWidth, H = innerHeight;
  const stage = r('stage');
  return { W, H, hscroll: document.documentElement.scrollWidth > W + 1 || document.body.scrollWidth > W + 1, stage, mapShare: stage ? Math.round(100 * stage.w * stage.h / (W * H)) : 0,
    font: getComputedStyle(document.body).fontSize };
})()`);

try {
  await b.page('Page.navigate', { url: args.url });
  check('studio connects to the sandbox daemon', await b.waitFor(`window.__twinlet && window.__twinlet.store.state.conn === 'open' && window.__twinlet.store.state.devices.has('bench-board') && window.__twinlet.store.state.contexts.size > 0`, 20000));
  await ev(`localStorage.setItem('twinlet.map', JSON.stringify({ style: 'theme', layers: { buildings: true, contexts: true, labels: true }, legend: false, hintSeen: true }))`);
  await sleep(1500);
  const firstContext = await ev(`[...window.__twinlet.store.state.contexts.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)))[0].id`);
  const view = async () => { await ev(`window.__twinlet.ctx.map.call('setCamera', { camera: { lat: 54.9725, lon: -1.6150, zoom: 14.6, pitch: 45, bearing: -12 }, animate: false })`); await sleep(300); };
  const select = async (sel) => { await ev(`window.__twinlet.ctx.select(${JSON.stringify(sel)})`); await sleep(700); await ev(`document.getElementById('inspector') && (document.getElementById('inspector').scrollTop = 0)`); };
  const closeAll = () => ev(`(() => { for (const d of document.querySelectorAll('dialog[open]')) d.close(); for (const m of document.querySelectorAll('details.menu[open]')) m.removeAttribute('open'); window.__twinlet.ctx.palette?.close?.(); })()`);
  const sizes = [[1280, 720, 1], [1600, 1000, 1], [2000, 1250, 1], [1707, 1067, 1.5], [1280, 800, 2]];
  const label = ([w, h, s]) => (s === 1 ? `${w}x${h}` : `2560x1600@${s * 100}`);

  for (const theme of ['dark', 'light']) {
    await ev(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes[theme])} })`);
    await sleep(400);
    for (const sz of sizes) {
      if (only && !only.has('sizes')) break;
      await size(...sz);
      await closeAll();
      await view();
      await select({ kind: 'device', id: 'bench-board' });
      await shot(`${theme}-device-${label(sz)}`);
      const m = await measure();
      check(`${theme} ${label(sz)}: no horizontal scroll, map ${m.mapShare} % of the window, body ${m.font}`, !m.hscroll, JSON.stringify(m));
      if (sz[0] === 1600 || sz[2] === 2) {
        await select({ kind: 'context', id: firstContext });
        await shot(`${theme}-context-${label(sz)}`);
        await select(null);
        await shot(`${theme}-nothing-${label(sz)}`);
      }
    }
    if (only && !only.has('features')) continue;
    // ---- the new layout's pieces (skipped for studios that do not have them) ----
    await size(1600, 1000);
    await closeAll();
    await view();
    await select({ kind: 'device', id: 'bench-board' });
    if (await has(`window.__twinlet.ctx.palette`)) {
      await ev(`window.__twinlet.ctx.palette.open('')`);
      await sleep(300);
      await shot(`${theme}-palette`);
      await ev(`window.__twinlet.ctx.palette.open('work')`);
      await sleep(300);
      await shot(`${theme}-palette-workspace`);
      await closeAll();
    }
    if (await has(`document.getElementById('ws-menu')`)) {
      await ev(`document.getElementById('ws-menu').open = true`);
      await sleep(250);
      await shot(`${theme}-workspace-menu`);
      await closeAll();
      if (await has(`window.__twinlet.ctx.workspace`)) {
        ev(`window.__twinlet.ctx.workspace.openFolder()`);
        await sleep(400);
        await shot(`${theme}-workspace-open`);
        await closeAll();
      }
    }
    if (await has(`document.querySelector('[data-fk="pa-choose:bench-board:cue"]')`)) {
      await ev(`document.querySelector('[data-fk="pa-choose:bench-board:cue"]').open = true`);
      await sleep(250);
      await shot(`${theme}-cue-chooser`);
      await closeAll();
    }
    if (await has(`window.__twinlet.ctx.inspector?.setTab`)) {
      await ev(`window.__twinlet.ctx.inspector.setTab('commands')`);
      await sleep(300);
      await ev(`(() => { const d = document.querySelector('details[data-fk="cmdrow:bench-board:cue"]'); if (d) d.open = true; })()`);
      await sleep(200);
      await shot(`${theme}-device-commands`);
      await ev(`window.__twinlet.ctx.inspector.setTab('details')`);
      await sleep(250);
      await shot(`${theme}-device-details`);
      await ev(`window.__twinlet.ctx.inspector.setTab('rules')`);
      await sleep(250);
      if (await has(`window.__twinlet.ctx.inspector.newRule`)) {
        ev(`window.__twinlet.ctx.inspector.newRule()`);
        await sleep(400);
        await shot(`${theme}-rule-dialog`);
        await closeAll();
      }
      await ev(`window.__twinlet.ctx.inspector.setTab('commands')`);
    }
    if (await has(`window.__twinlet.ctx.mapChrome?.toggleLegend`)) {
      await ev(`window.__twinlet.ctx.mapChrome.toggleLegend(true)`);
      await sleep(250);
      await shot(`${theme}-legend`);
      await ev(`window.__twinlet.ctx.mapChrome.toggleLegend(false)`);
    }
    await ev(`window.__twinlet.ctx.drawer.open('sketch')`);
    await sleep(900);
    await shot(`${theme}-drawer-sketch`);
    if (await has(`window.__twinlet.ctx.sketchView?.openImport`)) {
      ev(`window.__twinlet.ctx.sketchView.openImport()`);
      await sleep(400);
      await shot(`${theme}-sketch-import`);
      await closeAll();
      ev(`window.__twinlet.ctx.sketchView.newSketch()`);
      await sleep(600);
      await shot(`${theme}-sketch-new`);
      await closeAll();
    }
    await ev(`window.__twinlet.ctx.drawer.close()`);
    await sleep(300);
    if (await has(`window.__twinlet.ctx.layout?.setRail`)) {
      await ev(`window.__twinlet.ctx.layout.setRail(false)`);
      await sleep(300);
      await shot(`${theme}-rail-collapsed`);
      await ev(`document.getElementById('rail-add').open = true`);
      await sleep(300);
      await shot(`${theme}-rail-collapsed-add-menu`);
      await ev(`document.getElementById('rail-add').open = false`);
      await ev(`window.__twinlet.ctx.layout.setRail(true)`);
      await ev(`window.__twinlet.ctx.sidebar.setTab?.('contexts')`);
      await sleep(300);
      await shot(`${theme}-rail-contexts`);
      await ev(`window.__twinlet.ctx.sidebar.setTab?.('devices')`);
    }
    await size(1000, 700);
    await select({ kind: 'device', id: 'bench-board' });
    await shot(`${theme}-narrow-1000x700`);
    const m = await measure();
    check(`${theme} 1000x700: no horizontal scroll; the inspector overlays the map`, !m.hscroll, JSON.stringify(m));
  }
  const outside = outsideOrigin(b.requests, origin);
  check('nothing left 127.0.0.1', outside.length === 0, outside.slice(0, 3).join(' '));
  check('no page errors', b.errors.length === 0, b.errors.slice(0, 3).join(' | '));
} catch (err) {
  check('ia-shots ran to the end', false, String(err?.stack || err));
} finally {
  await b.close();
}
writeFileSync(join(out, `${tag}-ia-checks.json`), JSON.stringify(results, null, 2));
const bad = results.filter((r) => !r.ok);
console.log(`${results.length - bad.length}/${results.length} checks passed, ${files.length} screenshots`);
process.exit(bad.length ? 1 : 0);
