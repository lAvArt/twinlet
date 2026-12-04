// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// A tiny DevTools-protocol driver for headless Chromium (Node's built-in WebSocket; no Puppeteer), shared by the
// map screenshot tool and the map end-to-end checks. Rendering is forced onto SwiftShader (ANGLE's CPU renderer)
// so the discrete GPU is never asked for, every host name except 127.0.0.1 is unresolvable, and the profile lives in
// a temporary directory that is removed afterwards. Opens no window.
//
//   const b = await launch({ chromium, width: 1440, height: 900, extraArgs: ['--disable-webgl'] });
//   await b.page('Page.navigate', { url });  await b.waitFor('!!window.__twinlet');  await b.shot('x.png');
//   await b.close();

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ chromium = 'chromium', width = 1440, height = 900, extraArgs = [] } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'twinlet-cdp-'));
  const browser = spawn(chromium, [
    '--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--hide-scrollbars', ...extraArgs, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('chromium did not start')), 20000);
    browser.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    browser.on('exit', (c) => reject(new Error(`chromium exited ${c}`)));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let next = 1;
  const waiting = new Map();
  const requests = [];
  const errors = [];
  const consoleLines = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result);
      return;
    }
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
    if (m.method === 'Network.webSocketCreated') requests.push(m.params.url);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    if (m.method === 'Runtime.consoleAPICalled') {
      const text = m.params.args.map((a) => a.value ?? a.description).join(' ');
      consoleLines.push(`${m.params.type}: ${text}`);
      if (m.params.type === 'error') errors.push(text);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const n = next++;
    waiting.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (m, p) => send(m, p, sessionId);
  await page('Network.enable');
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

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
  // `clip` (CSS pixels, optional): only that part of the page, e.g. the top bar.
  const shot = async (file, clip) => {
    const { data } = await page('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: false } : {}) });
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  };
  // Scrolled into the middle first: a click outside the viewport (a long inspector) lands nowhere, and one at the
  // bottom edge can land on a toast.
  const box = (selector) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2, w: r.width, h: r.height}; })()`);
  const click = async (selector) => {
    const b = await box(selector);
    if (!b) throw new Error(`no element ${selector}`);
    for (const type of ['mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x: b.x, y: b.y, button: 'left', clickCount: 1 });
  };
  const mouse = (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, button: 'none', ...extra });
  const key = async (k, code = k, extra = {}) => {
    const text = k.length === 1 ? k : k === 'Enter' ? '\r' : undefined;
    const vk = { Enter: 13, Escape: 27, Tab: 9, F1: 112, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, '+': 187, '-': 189 }[k] ?? (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0);
    await page('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, text, ...extra });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, ...extra });
  };
  const close = async () => {
    try { ws.close(); } catch { /* closed */ }
    browser.kill('SIGTERM');
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
  };
  return { page, evaluate, waitFor, shot, click, box, mouse, key, close, requests, errors, consoleLines };
}

/** Requests that went anywhere but the page's own origin (data:/blob:/about:blank are local). */
export function outsideOrigin(requests, origin) {
  const wsOrigin = origin.replace(/^http/, 'ws');
  return requests.filter((u) => !(u === origin || u.startsWith(origin + '/') || u.startsWith(wsOrigin + '/') || u.startsWith('data:') || u.startsWith('blob:') || u === 'about:blank'));
}
