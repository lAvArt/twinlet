// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Headless-Chromium screenshot with a request audit, over the DevTools protocol (no Puppeteer):
//   node studio/tools/shoot.mjs --url URL --out file.png [--width 1280] [--height 800] [--wait JS] [--eval JS] [--full 1]
// --eval runs in the page after load (awaited); --wait polls until it is truthy (10 s). Prints every request whose
// origin differs from the page's and exits 1 if there was any. Rendering uses SwiftShader; no GPU is requested,
// and every host except 127.0.0.1 resolves to nothing.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const width = Number(args.width || 1280);
const height = Number(args.height || 800);
const origin = new URL(args.url).origin;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), 'twinlet-shot-'));
const browser = spawn(args.chromium || 'chromium', [
  '--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
  `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--hide-scrollbars', 'about:blank',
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
const logs = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); return; }
  if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
  if (m.method === 'Network.webSocketCreated') requests.push(m.params.url);
  if (m.method === 'Runtime.consoleAPICalled') logs.push(`${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
  if (m.method === 'Runtime.exceptionThrown') logs.push(`exception: ${m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text}`);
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
let code = 0;
try {
  await page('Network.enable');
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  await page('Page.navigate', { url: args.url });
  const end = Date.now() + 10000;
  while (Date.now() < end) { try { if (await evaluate("document.readyState === 'complete'")) break; } catch { /* loading */ } await sleep(100); }
  if (args.eval) await evaluate(args.eval);
  if (args.wait) {
    const until = Date.now() + 15000;
    let ok = false;
    while (Date.now() < until && !ok) { try { ok = !!(await evaluate(args.wait)); } catch { /* not yet */ } if (!ok) await sleep(150); }
    if (!ok) { console.error('wait condition not met'); code = 1; }
  }
  await sleep(Number(args.settle || 400));
  const shot = await page('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!args.full, ...(args.full ? { clip: await evaluate(`({x:0,y:0,width:${width},height:document.documentElement.scrollHeight,scale:1})`) } : {}) });
  writeFileSync(args.out, Buffer.from(shot.data, 'base64'));
  const outside = requests.filter((u) => !(u.startsWith(origin) || u.startsWith(origin.replace(/^http/, 'ws')) || u.startsWith('data:') || u.startsWith('blob:') || u === 'about:blank'));
  console.log(JSON.stringify({ out: args.out, requests: requests.length, outside }));
  if (args.log) writeFileSync(args.log, logs.join('\n') + '\n');
  if (outside.length) code = 1;
} catch (err) {
  console.error(err);
  code = 1;
} finally {
  ws.close();
  browser.kill('SIGTERM');
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(code);
