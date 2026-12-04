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
const shot = async (name, clip) => { const f = join(out, `${tag}-ia-${name}.png`); await b.shot(f, clip); files.push(f); console.log(f); };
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
  await ev(`localStorage.setItem('twinlet.map', JSON.stringify({ style: 'theme', layers: { buildings: true, contexts: true, labels: true }, legend: false, hintSeen: true })); localStorage.setItem('twinlet.nav', JSON.stringify({ hintSeen: true }))`);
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
    // ---- connection chips, drag handles, the search magnifier (11-studio-ia.md § 9-10; studios that have them) ----
    if (await has(`window.__twinlet.ctx.boards && window.__twinlet.ctx.panes`)) {
      await select(null);
      await closeAll();
      // Each state from a pretend board injected into the store (the sandbox's real ports are put back afterwards).
      const board = (state, opts = {}) => ev(`(() => {
        const T = window.__twinlet; const now = Date.now(); const usb = { vid: '303a', pid: '1001', serial: 'IA' }; const P = '/dev/ttyACM7';
        T.store.update(['devices', 'ports', 'serial:' + P], (st) => {
          if (!st.iaKeep) st.iaKeep = { ports: new Map(st.ports), devices: new Map(st.devices) };
          st.ports.clear(); st.devices.clear(); for (const [k, v] of st.iaKeep.devices) if (v.simulated) st.devices.set(k, v);
          st.openedAt = new Map(); st.serial.delete(P);
          const portState = { plugged: 'closed', connecting: 'monitor', online: 'device', silent: 'monitor', busy: 'external', denied: 'closed', printing: 'monitor' }[${JSON.stringify(state)}];
          if (${JSON.stringify(state)} !== 'none') st.devices.set('bench-c6', { id: 'bench-c6', name: 'Bench board', kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32c6', status: ${JSON.stringify(state)} === 'online' ? 'online' : 'offline', last_seen: now - 600000, transport: { type: 'serial', port: P, usb }, metrics: [], commands: [], created_at: 1 });
          if (portState) st.ports.set(P, { port: P, access: ${JSON.stringify(state)} === 'denied' ? 'denied' : 'ok', state: portState, holder: ${JSON.stringify(state)} === 'busy' ? 'arduino-ide' : null, usb, native_usb: true, candidates: [{ fqbn: 'esp32:esp32:esp32c6', name: 'ESP32C6 Dev Module' }], baud: 115200, device_id: ${JSON.stringify(state)} === 'online' ? 'bench-c6' : null });
          if (${JSON.stringify(state)} === 'silent') st.openedAt.set(P, now - 15000);
          if (${JSON.stringify(state)} === 'connecting') st.openedAt.set(P, now);
          if (${JSON.stringify(!!opts.many)}) for (const [i, s, n] of [[1, 'device', 'Greenhouse'], [2, 'closed', null]]) {
            const p = '/dev/ttyUSB' + i; const u = { vid: '1a86', pid: '7523', serial: 'S' + i };
            st.ports.set(p, { port: p, access: 'ok', state: s, usb: u, candidates: [{ fqbn: 'esp32:esp32:esp32', name: 'ESP32 Dev Module' }] });
            if (n) st.devices.set('extra-' + i, { id: 'extra-' + i, name: n, kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32s3', status: 'online', last_seen: now, transport: { type: 'serial', port: p, usb: u }, metrics: [], commands: [], created_at: 1 });
          }
        });
        if (${JSON.stringify(state)} === 'printing') T.store.notify('serial.line', { port: P, lines: [{ seq: 1, ts: now - 1500, dir: 'rx', text: 'temp=21.4 hum=40' }] });
        T.ctx.boards.render();
      })()`);
      const restore = () => ev(`(() => { const T = window.__twinlet; T.store.update(['devices', 'ports'], (st) => { if (!st.iaKeep) return; st.ports.clear(); st.devices.clear(); for (const [k, v] of st.iaKeep.ports) st.ports.set(k, v); for (const [k, v] of st.iaKeep.devices) st.devices.set(k, v); delete st.iaKeep; }); T.ctx.boards.render(); })()`);
      const bar = { x: 0, y: 0, width: 1000, height: 40 };
      for (const st of ['plugged', 'connecting', 'online', 'printing', 'silent', 'busy', 'denied', 'unplugged', 'none']) {
        await board(st);
        await sleep(1900); // past the chip's 1.6 s "just changed" ring
        await shot(`${theme}-board-${st}`, bar);
      }
      await board('silent', { many: true });
      await sleep(1900);
      await shot(`${theme}-board-group`, bar);
      await ev(`document.querySelector('#boards .bgroup').open = true`);
      await sleep(250);
      await shot(`${theme}-board-group-open`, { x: 0, y: 0, width: 1000, height: 260 });
      await ev(`document.querySelector('#boards .bgroup').open = false`);
      await board('silent');
      await sleep(250);
      await ev(`document.querySelector('#boards .bchip-menu').open = true`);
      await sleep(250);
      await shot(`${theme}-board-menu`, { x: 0, y: 0, width: 1000, height: 360 });
      await closeAll();
      await select({ kind: 'device', id: 'bench-c6' });
      await shot(`${theme}-board-silent-inspector`);
      await select(null);
      await restore();
      await sleep(300);
      // The search magnifier: closed, hovered, focused from the keyboard.
      const top = { x: 600, y: 0, width: 1000, height: 40 };
      await shot(`${theme}-search-closed`, top);
      const c = await b.box('#cmd-box');
      await b.mouse('mouseMoved', c.x, c.y);
      await sleep(400);
      await shot(`${theme}-search-hover`, top);
      await b.mouse('mouseMoved', 800, 500);
      await ev(`document.getElementById('cmd-box').focus({ focusVisible: true })`);
      await sleep(400);
      await shot(`${theme}-search-focus`, top);
      await ev(`document.activeElement.blur()`);
      // Drag handles: hovered, and the panels after a drag (rail wider, inspector wider, drawer columns).
      await select({ kind: 'device', id: 'bench-board' });
      await ev(`window.__twinlet.ctx.panes.reset()`);
      await sleep(300);
      const sr = await b.box('#split-rail');
      await b.mouse('mouseMoved', sr.x, sr.y);
      await sleep(300);
      await shot(`${theme}-resize-hover`);
      const drag = async (sel, dx, dy = 0) => {
        const p = await b.box(sel);
        await b.mouse('mouseMoved', p.x, p.y);
        await b.mouse('mousePressed', p.x, p.y, { button: 'left', buttons: 1, clickCount: 1 });
        for (let i = 1; i <= 6; i++) { await b.mouse('mouseMoved', p.x + dx * i / 6, p.y + dy * i / 6, { button: 'left', buttons: 1 }); await sleep(20); }
        await b.mouse('mouseReleased', p.x + dx, p.y + dy, { button: 'left', clickCount: 1 });
        await sleep(300);
      };
      await drag('#split-rail', 100);
      await drag('#split-insp', -160);
      await ev(`window.__twinlet.ctx.drawer.open('serial')`);
      await sleep(800);
      await drag('.ports-grip', 80);
      const m = await measure();
      const z = await ev(`window.__twinlet.ctx.panes.sizes()`);
      await shot(`${theme}-resize-dragged`);
      check(`${theme}: the drags moved the rail, the inspector and the ports column; the map keeps ${m.mapShare} % of the window (width ≥ 40 %)`,
        z.rail > 288 && z.insp > 352 && z.ports > 280 && m.stage && m.stage.w >= 0.4 * m.W - 1, JSON.stringify({ z, stage: m.stage, W: m.W }));
      await ev(`window.__twinlet.ctx.drawer.close(); window.__twinlet.ctx.panes.reset()`);
      await b.mouse('mouseMoved', 800, 500);
      // The collapsed rail with a tooltip.
      await ev(`window.__twinlet.ctx.layout.setRail(false)`);
      await sleep(400);
      const ri = await b.box('.rail-icon');
      await b.mouse('mouseMoved', ri.x, ri.y);
      await sleep(400);
      await shot(`${theme}-rail-collapsed-tip`, { x: 0, y: 0, width: 420, height: 240 });
      await b.mouse('mouseMoved', 800, 500);
      await ev(`window.__twinlet.ctx.layout.setRail(true)`);
      await sleep(300);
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
