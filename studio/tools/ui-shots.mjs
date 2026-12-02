// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Screenshots of the studio's Serial drawer and device list in fixed scenes, for the before/after record in
// docs/qa/out/ui/. Drives headless Chromium over the DevTools protocol (no Puppeteer) against the studio served by
// serve.mjs in front of `twinlet mock-control --ws`. The scenes (tests/fixtures/ui/scenes.json) are injected into the
// page's store as the daemon's notifications would arrive; no serial port is ever opened. The two themes are
// derived from Omarchy colors.toml files the way the daemon does (05-ux.md § The Omarchy look).
//
//   node studio/tools/ui-shots.mjs --url http://127.0.0.1:N/ --out docs/qa/out/ui --tag after [--chromium chromium]
// Prints one line per file; exit 1 when a scene could not be set up or a request left the origin.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const fixtures = new URL('../../tests/fixtures/ui/', import.meta.url);
const scenes = JSON.parse(readFileSync(new URL('scenes.json', fixtures)));
const out = args.out || 'docs/qa/out/ui';
const tag = args.tag || 'after';
const origin = new URL(args.url).origin;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(out, { recursive: true });

// ---- the daemon's Theme derivation (crates/twinlet-daemon/src/theme.rs), enough for screenshots ----
function toml(text) {
  const o = {};
  for (const m of text.matchAll(/^\s*([a-z_]+)\s*=\s*"([^"]*)"/gm)) o[m[1]] = m[2];
  return o;
}
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const hex = (c) => '#' + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => hex(rgb(a).map((v, i) => v + (rgb(b)[i] - v) * t));
const lum = (h) => { const l = rgb(h).map((c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const dist = (a, b) => Math.hypot(...rgb(a).map((v, i) => v - rgb(b)[i]));
function deriveTheme(c) {
  const bg = c.background || '#121212';
  const fg = c.foreground || '#dddddd';
  const surface = c.lighter_background || mix(bg, fg, 0.06);
  let muted = c.light_foreground || mix(fg, bg, 0.4);
  for (let t = 0.05; contrast(muted, bg) < 4.5 && t <= 1; t += 0.05) muted = mix(c.light_foreground || mix(fg, bg, 0.4), fg, t);
  const accent = c.accent || '#ffd60a';
  const series = [];
  for (const k of ['accent', 'cyan', 'magenta', 'green', 'orange', 'blue']) {
    const v = c[k];
    if (v && dist(v, fg) >= 40 && dist(v, bg) >= 40 && series.every((s) => dist(s, v) >= 40) && series.length < 6) series.push(v);
  }
  while (series.length < 6) series.push(mix(accent, fg, 0.17 * series.length));
  return {
    mode: c.mode === 'light' ? 'light' : 'dark', background: bg, surface, raised: mix(surface, fg, 0.06), line: c.muted || mix(bg, fg, 0.18),
    foreground: fg, muted, accent, on_accent: contrast('#000000', accent) >= contrast('#ffffff', accent) ? '#000000' : '#ffffff',
    ok: fg, warn: accent, bad: c.red && contrast(c.red, bg) >= 3 ? c.red : '#e5484d', series, radius: 0,
  };
}
const themes = {
  dark: deriveTheme(toml(readFileSync(new URL('colors-dark.toml', fixtures), 'utf8'))),
  light: deriveTheme(toml(readFileSync(new URL('colors-light.toml', fixtures), 'utf8'))),
};

// ---- browser ----
const profile = mkdtempSync(join(tmpdir(), 'twinlet-uishots-'));
const browser = spawn(args.chromium || 'chromium', [
  '--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
  '--window-size=1440,900', '--force-device-scale-factor=1', '--hide-scrollbars', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  browser.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) resolve(m[1]); });
  browser.on('exit', (c) => reject(new Error(`chromium exited ${c}`)));
  setTimeout(() => reject(new Error('chromium did not start')), 20000);
});
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 1;
const waiting = new Map();
const requests = [];
const errors = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); return; }
  if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
  if (m.method === 'Network.webSocketCreated') requests.push(m.params.url);
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const n = id++;
  waiting.set(n, { resolve, reject });
  ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const page = (m, p) => send(m, p, sessionId);
const evaluate = async (expression) => {
  const r = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (expression, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await evaluate(expression)) return true; } catch { /* not ready */ } await sleep(100); }
  return false;
};
const click = async (selector) => {
  const box = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({block:'nearest'}); const r = e.getBoundingClientRect(); return {x: r.x + Math.min(r.width/2, 60), y: r.y + Math.min(r.height/2, 14)}; })()`);
  if (!box) throw new Error(`no element ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
};
const shot = async (name) => {
  const { data } = await page('Page.captureScreenshot', { format: 'png' });
  const file = join(out, `${tag}-studio-${name}.png`);
  writeFileSync(file, Buffer.from(data, 'base64'));
  console.log(file);
};

// Scenes are written relative to "now" so ages read naturally.
const now = Date.now();
const ports = scenes.ports;
const lines = Object.fromEntries(Object.entries(scenes.lines).map(([p, ls]) => [p, ls.map((l, i) => ({ seq: i + 1, ts: now + l.dt, dir: l.dir, text: l.text }))]));
const devices = scenes.devices.map(({ last_seen_dt: dt, ...d }) => ({ ...d, last_seen: now + dt }));
const samples = scenes.samples.map(({ dt, ...s }) => ({ ...s, ts: now + dt }));

let code = 0;
try {
  await page('Network.enable');
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url: args.url });
  if (!(await waitFor(`!!window.__twinlet && window.__twinlet.store.state.conn === 'open'`, 15000))) throw new Error('studio did not connect');
  // The mock pushes one approval at subscribe time; put the sheet away (Esc) so it does not cover the drawer.
  await waitFor(`document.getElementById('approval-sheet').open`, 3000);
  await evaluate(`(() => { const d = document.getElementById('approval-sheet'); if (d.open) d.close(); })()`);
  await evaluate(`(() => { const s = window.__twinlet.store; s.update(['approvals'], (st) => st.approvals.clear()); })()`);
  const inject = `(() => {
    const s = window.__twinlet.store;
    for (const d of ${JSON.stringify(devices)}) s.notify('device.changed', { device: d });
    s.notify('telemetry.sample', { samples: ${JSON.stringify(samples)} });
    s.update(['contexts', 'summaries', 'rules'], (st) => {
      st.contexts = new Map(${JSON.stringify(scenes.contexts)}.map((c) => [c.id, c]));
      st.summaries = new Map(Object.entries(${JSON.stringify(scenes.summaries)}));
      st.rules = new Map(${JSON.stringify(scenes.rules)}.map((r) => [r.id, r]));
    });
    return s.state.devices.size;
  })()`;

  for (const theme of ['dark', 'light']) {
    await evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes[theme])} })`);
    await evaluate(inject);
    // ---- Serial drawer ----
    await evaluate(`window.__twinlet.ctx.drawer.open('serial')`);
    await sleep(700); // the drawer re-reads serial.ports from the mock; the scene replaces it afterwards
    await evaluate(`(() => { const s = window.__twinlet.store; s.notify('serial.ports_changed', { ports: ${JSON.stringify(ports)} });
      for (const [p, ls] of Object.entries(${JSON.stringify(lines)})) { const r = s.state.serial.get(p); if (r) r.clear(); s.notify('serial.line', { port: p, lines: ls }); } })()`);
    await sleep(200);
    const api = await evaluate(`typeof window.__twinlet.ctx.serialView?.select === 'function'`);
    const pick = async (port, expand) => {
      if (api) await evaluate(`window.__twinlet.ctx.serialView.select(${JSON.stringify(port)}, { expand: ${expand} })`);
      else await click(`.port[data-port="${port}"]`);
      await sleep(350);
    };
    // Studios with the per-port layout (second UI pass) get the extra serial scenes; older copies (--studio) skip them.
    const layoutApi = await evaluate(`typeof window.__twinlet.ctx.serialView?.setLayout === 'function'`);
    const layout = async (patch) => { await evaluate(`window.__twinlet.ctx.serialView.setLayout(${JSON.stringify(patch)})`); await sleep(250); };
    const DEFAULT_LAYOUT = { mode: 'log', wrap: true, time: 'clock', hex: false, boot: 'dim', chart: true, find: false, plotWindow: 60000, plotScale: 'each', hidden: [] };
    await pick('/dev/ttyACM0', false);
    if (layoutApi) { await layout(DEFAULT_LAYOUT); await evaluate(`window.__twinlet.ctx.serialView.search('')`); }
    await shot(`${theme}-serial-open`);
    if (layoutApi) {
      const menuOpen = (name, on) => evaluate(`(() => { const d = document.querySelector('details.menu[data-menu="${name}"]'); if (d) d.open = ${on}; })()`);
      // Plot: every series on one time axis.
      await layout({ mode: 'plot' });
      await sleep(250);
      await shot(`${theme}-serial-plot`);
      await layout({ plotScale: 'shared', hidden: ['light'] });
      await shot(`${theme}-serial-plot-shared`);
      await layout(DEFAULT_LAYOUT);
      // Find with next/previous, two marks, the marks menu open.
      await evaluate(`(() => { const v = window.__twinlet.ctx.serialView; v.search('hum=37', { find: true, step: 3 }); })()`);
      // Start from no marks (the previous theme's run left one on the same line).
      await menuOpen('marks', true);
      await evaluate(`document.querySelector('[data-fk="marks-clear"]')?.click()`);
      await menuOpen('marks', false);
      await evaluate(`(() => { const s = window.__twinlet.store; const ls = s.state.serial.get('/dev/ttyACM0').lines; const v = window.__twinlet.ctx.serialView;
        document.querySelector('.log').focus(); v.mark(); })()`);
      await evaluate(`(() => { const s = window.__twinlet.store; const ls = s.state.serial.get('/dev/ttyACM0').lines; const v = window.__twinlet.ctx.serialView;
        const k = 's' + ls.find((l) => l.dir === 'tx').seq; const n = document.querySelector('.log [data-k="' + k + '"]'); n && n.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })); })()`);
      await sleep(200);
      await menuOpen('marks', true);
      await sleep(200);
      await shot(`${theme}-serial-find-marks`);
      await menuOpen('marks', false);
      await evaluate(`window.__twinlet.ctx.serialView.search('', { find: false })`);
      // Boot lines folded, times since the first line, the View menu open.
      await layout({ boot: 'fold', time: 'since' });
      await evaluate(`(() => { const l = document.querySelector('.log'); l.scrollTop = 0; l.dispatchEvent(new WheelEvent('wheel')); })()`);
      await menuOpen('view', true);
      await sleep(200);
      await shot(`${theme}-serial-boot-view-menu`);
      await menuOpen('view', false);
      // Garbled text (a board printing at 9600 read at 115200): the speed hint and the bytes in hex.
      // The port is read afresh: everything on screen is what a wrong speed looks like.
      await evaluate(`(() => { const s = window.__twinlet.store; const r = s.state.serial.get('/dev/ttyACM0'); r.clear(); const v = window.__twinlet.ctx.serialView; v.select('/dev/ttyUSB0'); v.select('/dev/ttyACM0', { expand: false });
        const ls = ${JSON.stringify(scenes.garbled || [])}.map((l, i) => ({ seq: 900 + i, ts: Date.now() + l.dt, dir: l.dir, text: l.text })); s.notify('serial.line', { port: '/dev/ttyACM0', lines: ls }); })()`);
      await layout({ ...DEFAULT_LAYOUT, hex: true });
      await shot(`${theme}-serial-garbled-hex`);
      // The drawer at the two window sizes the owner uses most (logical pixels), with the scene's lines back.
      await layout(DEFAULT_LAYOUT);
      await evaluate(`(() => { const s = window.__twinlet.store; s.state.serial.get('/dev/ttyACM0').clear(); s.notify('serial.line', { port: '/dev/ttyACM0', lines: ${JSON.stringify(lines['/dev/ttyACM0'])} }); })()`);
      for (const [w, hgt] of [[1280, 720], [1600, 1000]]) {
        await page('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 1, mobile: false });
        await evaluate(`window.__twinlet.ctx.serialView.select('/dev/ttyACM0', { expand: false })`);
        await sleep(400);
        await shot(`${theme}-serial-${w}x${hgt}`);
        await layout({ mode: 'plot' });
        await sleep(300);
        await shot(`${theme}-serial-plot-${w}x${hgt}`);
        await layout(DEFAULT_LAYOUT);
      }
      await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
    }
    await pick('/dev/ttyUSB0', true);
    await shot(`${theme}-serial-no-access`);
    if (api) await evaluate(`window.__twinlet.ctx.serialView.select('/dev/ttyUSB0', { expand: false })`);
    await pick('/dev/ttyACM1', true);
    await shot(`${theme}-serial-which-board`);
    if (layoutApi) {
      // Sketch drawer: nothing picked yet, then the mock's example sketch open, aimed at the open port.
      if (api) await evaluate(`window.__twinlet.ctx.serialView.select('/dev/ttyACM1', { expand: false })`);
      await evaluate(`window.__twinlet.ctx.drawer.open('sketch', { port: '/dev/ttyACM0', board: 'esp32:esp32:esp32s3' })`);
      await sleep(700);
      await shot(`${theme}-sketch-empty`);
      const opened = await evaluate(`(() => { const r = document.querySelector('.sketch-list .row'); if (r) r.click(); return !!r; })()`);
      if (opened) {
        await waitFor(`!!document.querySelector('.code-box textarea') && document.querySelector('.code-box textarea').value.length > 0`, 3000);
        await sleep(300);
        await shot(`${theme}-sketch-open`);
      }
      await evaluate(`window.__twinlet.ctx.drawer.open('serial')`);
      await sleep(400);
    }
    await evaluate(`window.__twinlet.store.notify('serial.ports_changed', { ports: [] })`);
    await evaluate(`(() => { const s = window.__twinlet.store; for (const r of s.state.serial.values()) r.clear(); s.update(['ports'], (st) => st.ports.clear()); })()`);
    await sleep(300);
    await shot(`${theme}-serial-empty`);
    // ---- Device list ----
    await evaluate(`window.__twinlet.ctx.drawer.close()`);
    await evaluate(`window.__twinlet.ctx.select(null)`);
    await sleep(250);
    await shot(`${theme}-devices`);
    const expandApi = await evaluate(`typeof window.__twinlet.ctx.sidebar?.setExpanded === 'function'`);
    if (expandApi) await evaluate(`(() => { const sb = window.__twinlet.ctx.sidebar; sb.collapseAll(); sb.setExpanded('device', 'bench-board', true); sb.setExpanded('context', 'studio', true); })()`);
    await evaluate(`window.__twinlet.ctx.select({ kind: 'device', id: 'bench-board' })`);
    await sleep(350);
    await shot(`${theme}-devices-expanded`);
    if (expandApi) await evaluate(`window.__twinlet.ctx.sidebar.collapseAll()`);
    // ---- Inspector (third pass): a device with commands, a context with its devices ----
    await evaluate(`document.getElementById('inspector').scrollTop = 0`);
    await sleep(250);
    await shot(`${theme}-inspector-device`);
    await evaluate(`window.__twinlet.ctx.select({ kind: 'context', id: 'studio' })`);
    await sleep(500);
    await shot(`${theme}-inspector-context`);
    await evaluate(`window.__twinlet.ctx.select(null)`);
    // ---- About (button may sit in the top bar or in its More menu) ----
    await evaluate(`document.getElementById('btn-about').click()`);
    await waitFor(`document.getElementById('dlg-about').open`, 2000);
    await sleep(400);
    await shot(`${theme}-about`);
    if (await evaluate(`!!document.getElementById('about-tab-running')`)) {
      await evaluate(`document.getElementById('about-tab-running').click()`);
      await sleep(600);
      await shot(`${theme}-about-running`);
    }
    await evaluate(`document.getElementById('dlg-about').close()`);
    await sleep(200);
  }
  const outside = requests.filter((u) => !(u.startsWith(origin) || u.startsWith(origin.replace(/^http/, 'ws')) || u.startsWith('data:') || u.startsWith('blob:') || u === 'about:blank'));
  if (outside.length) { console.error('requests left the origin:', outside); code = 1; }
  if (errors.length) { console.error('page errors:', errors.slice(0, 5)); code = 1; }
} catch (err) {
  console.error('ui-shots:', err);
  code = 1;
} finally {
  ws.close();
  browser.kill('SIGTERM');
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(code);
