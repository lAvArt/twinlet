// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// The studio against the REAL daemon (tests/e2e/studio.sh): headless Chromium over the DevTools protocol, the page
// served by `twinlet daemon` itself (session token, cookie, Host/Origin checks, CSP) with the demo workspace and a
// simulated device in it. Checks: the page connects; the device list shows the demo devices; the 3D map module (not
// the plan-view fallback) is mounted and draws; the demo chip and the Observatory credit are visible; About opens
// from ?view=about with the brand block; Settings reads settings.show and a studio session may change the approval
// mode with settings.set (and gets it back); no request left the origin; no uncaught errors. Screenshots to --out.
//
//   node tests/e2e/studio-real.mjs --url 'http://127.0.0.1:N/?s=TOKEN' --out DIR [--chromium chromium] [--preview FILE]

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const url = args.url;
const out = args.out || 'studio/test/out';
const chromium = args.chromium || 'chromium';
const origin = new URL(url).origin;
mkdirSync(out, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), 'twinlet-e2e-'));
// Rendering is forced onto SwiftShader (ANGLE's CPU renderer): WebGL works for the map, and the discrete GPU is never
// requested. The resolver rule makes
// every host name except 127.0.0.1 unresolvable, so even an attempted outside request cannot leave the machine.
const browser = spawn(chromium, [
  '--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${profile}`,
  '--remote-debugging-port=0', '--window-size=1440,900', '--force-device-scale-factor=1', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('chromium did not start')), 20000);
  browser.stderr.on('data', (d) => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
  browser.on('exit', (code) => reject(new Error(`chromium exited ${code}`)));
});

const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 1;
const waiting = new Map();
const handlers = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && waiting.has(msg.id)) {
    const { resolve, reject } = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
  } else if (msg.method) {
    for (const h of handlers) h(msg);
  }
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const page = (method, params) => send(method, params, sessionId);

const requests = [];
const consoleErrors = [];
const consoleAll = [];
handlers.push((m) => {
  if (m.sessionId !== sessionId) return;
  if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
  if (m.method === 'Network.webSocketCreated') requests.push(m.params.url);
  if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  if (m.method === 'Runtime.consoleAPICalled') consoleAll.push(`${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
});
await page('Network.enable');
await page('Runtime.enable');
await page('Page.enable');
await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

const evaluate = async (expression) => {
  const r = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (expression, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await evaluate(expression)) return true; } catch { /* page not ready */ }
    await sleep(100);
  }
  return false;
};
const shot = async (name) => {
  const { data } = await page('Page.captureScreenshot', { format: 'png' });
  const file = join(out, name);
  writeFileSync(file, Buffer.from(data, 'base64'));
  return file;
};
const key = async (k, code = k, extra = {}) => {
  const text = k.length === 1 ? k : k === 'Enter' ? '\r' : undefined;
  const vk = { Enter: 13, Escape: 27, F1: 112 }[k] ?? (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0);
  await page('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, text, ...extra });
  await page('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, ...extra });
};
const click = async (selector) => {
  const box = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2}; })()`);
  if (!box) throw new Error(`no element ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
};
const decideCalls = () => evaluate(`window.__twinlet.rpc.log.filter(e => e.method === 'approval.decide').map(e => e.params.decision)`);

let exitCode = 1;
try {
  const base = url;
  await page('Page.navigate', { url: base });
  const connected = await waitFor(`!!window.__twinlet && window.__twinlet.store && window.__twinlet.store.state && window.__twinlet.store.state.devices && window.__twinlet.store.state.devices.size > 0`, 20000);
  check('the page connects to the real daemon and loads devices', connected);
  const listed = await waitFor(`document.querySelectorAll('#device-list li.row').length >= 5`, 15000);
  const names = await evaluate(`[...document.querySelectorAll('#device-list li .name')].map(e => e.textContent)`);
  check('device list shows the demo devices and the simulator', listed, names.join(', '));
  const real = await waitFor(`!!(window.__twinlet.ctx && window.__twinlet.ctx.mapIsReal)`, 20000);
  check('the 3D map module is mounted (not the plan-view fallback)', real);
  const canvas = await waitFor(`!!document.querySelector('canvas.maplibregl-canvas, .maplibregl-canvas')`, 15000);
  check('the map draws into a WebGL canvas', canvas);
  await sleep(4000);
  const chip = await evaluate(`document.body.innerText.includes('Demo: recorded public data, replayed. Not live.')`);
  check('the demo chip is shown', chip);
  const credit = await evaluate(`document.body.innerText.includes('Urban Observatory')`);
  check('the Observatory credit is visible on the map', credit);
  const top = await evaluate(`(() => { const e = document.elementFromPoint(690, 300); return e ? (e.id || '') + ' ' + e.className + ' ' + e.tagName : 'none'; })()`);
  check('the map itself receives clicks (nothing invisible covers it)', /maplibregl-canvas|tw-/.test(top), top);
  const toasts = await evaluate(`(document.getElementById('toasts')?.innerText || '').trim()`);
  check('no error toast on the page', !toasts, toasts);
  await shot('real-01-map.png');
  if (args.preview) {
    // The marketplace still: 1280×800, a demo sensor selected (inspector filled), the camera tilted over the city.
    await page('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await evaluate(`(async () => { const c = window.__twinlet.ctx; c.select({ kind: 'device', id: 'uo-bigg-market' });
      await c.map.call('setCamera', { camera: { lat: 54.9718, lon: -1.6158, zoom: 16.1, pitch: 58, bearing: -28 }, animate: false });
      await c.map.call('whenIdle'); return true; })()`);
    await sleep(2500);
    await evaluate(`window.__twinlet.ctx.map.call('whenIdle')`);
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    writeFileSync(args.preview, Buffer.from(data, 'base64'));
    await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }

  const st = await evaluate(`window.__twinlet.rpc.call('settings.show').then(r => r.settings)`);
  check('settings.show answers in the studio', st && st.approval_mode === 'desktop', JSON.stringify(st));
  const set1 = await evaluate(`window.__twinlet.rpc.call('settings.set', {approval_mode: 'agent'}).then(r => r.settings.approval_mode, e => 'error: ' + (e.data && e.data.code))`);
  const set2 = await evaluate(`window.__twinlet.rpc.call('settings.set', {approval_mode: 'desktop'}).then(r => r.settings.approval_mode, e => 'error: ' + (e.data && e.data.code))`);
  check('a studio session (a person) may change the approval mode', set1 === 'agent' && set2 === 'desktop', `${set1} then ${set2}`);
  const lang = await evaluate(`window.__twinlet.store.state.theme && window.__twinlet.store.state.theme.language`);
  check('theme carries the display language', typeof lang === 'string' && lang.length >= 2, String(lang));
  // Settings sits in the top bar's ... menu (docs/design/11-studio-ia.md).
  await click('#top-more > summary');
  await waitFor(`document.getElementById('top-more').open`, 2000);
  await click('#btn-settings');
  const settings = await waitFor(`document.getElementById('dlg-settings').open`, 4000);
  check('Settings opens against the real daemon', settings);
  await shot('real-02-settings.png');
  await key('Escape', 'Escape');

  const aboutUrl = base + (base.includes('?') ? '&' : '?') + 'view=about';
  await page('Page.navigate', { url: aboutUrl });
  const about = await waitFor(`document.getElementById('dlg-about') && document.getElementById('dlg-about').open`, 15000);
  const brand = about ? await evaluate(`document.querySelector('.brand') ? document.querySelector('.brand').textContent : ''`) : '';
  check('?view=about opens About with the brand block', about && brand.includes('A Twinise open-source project'), brand.slice(0, 80));
  await shot('real-03-about.png');

  const outside = requests.filter((u) => !(u.startsWith(origin + '/') || u === origin || u.startsWith(origin.replace('http', 'ws') + '/') || u.startsWith('data:') || u.startsWith('blob:') || u === 'about:blank'));
  check('no request leaves the origin', outside.length === 0, `${requests.length} requests; outside: ${JSON.stringify(outside.slice(0, 5))}`);
  const realErrors = consoleErrors.filter((e) => !/Failed to load resource: the server responded with a status of 404/.test(String(e)));
  check('no uncaught errors in the page', realErrors.length === 0, realErrors.slice(0, 3).join(' / '));
  writeFileSync(join(out, 'real-requests.txt'), requests.join('\n') + '\n');
  writeFileSync(join(out, 'real-console.txt'), consoleAll.join('\n') + '\n');
  exitCode = results.every((r) => r.ok) ? 0 : 1;
} catch (err) {
  console.error('studio-real driver error:', err);
  try { await shot('real-99-error.png'); } catch { /* browser gone */ }
} finally {
  writeFileSync(join(out, 'real-results.json'), JSON.stringify(results, null, 1) + '\n');
  try { ws.close(); } catch { /* closed */ }
  browser.kill('SIGTERM');
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(exitCode);
