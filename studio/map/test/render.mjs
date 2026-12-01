// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Headless render check of the map view (run by render.sh). It serves the repository on 127.0.0.1 with the
// studio's exact Content-Security-Policy, starts headless Chromium with software WebGL (SwiftShader: no GPU, no
// window, no focus change) and every host name resolving to nothing except 127.0.0.1, drives dev.html over the
// DevTools protocol, and checks: the page reports success, the screenshot is not blank, the attribution is shown,
// and no request (page or worker) left the page's own origin. Screenshots go to studio/map/test/out/.

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const outDir = join(here, 'out');
const CSP = "default-src 'self'; connect-src 'self'"; // contracts/project.json studio.auth, as the daemon sends it
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.geojson': 'application/json', '.obj': 'text/plain', '.mtl': 'text/plain', '.csv': 'text/csv', '.png': 'image/png', '.svg': 'image/svg+xml' };

function serve() {
  const served = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    const file = join(repo, path);
    served.push(url.pathname);
    if (!file.startsWith(repo) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Security-Policy': CSP });
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Content-Security-Policy': CSP, 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, served })));
}

function findChromium() {
  // The real binary, not distribution wrappers that add desktop flags or extensions.
  for (const c of [process.env.CHROMIUM, '/usr/lib/chromium/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable']) if (c && existsSync(c)) return c;
  return 'chromium';
}

async function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'twinlet-render-'));
  const args = [
    '--headless=new', '--disable-extensions', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--window-size=1280,800', '--hide-scrollbars', '--mute-audio',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-pings', '--disable-domain-reliability',
    '--disable-features=MediaRouter,OptimizationHints,Translate', 'about:blank',
  ];
  const proc = spawn(findChromium(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d));
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  if (!existsSync(portFile)) throw new Error(`Chromium did not start:\n${stderr.slice(-2000)}`);
  await new Promise((r) => setTimeout(r, 100));
  const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
  return { proc, profile, ws: `ws://127.0.0.1:${port}${path}`, stderr: () => stderr };
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.waiting = new Map();
    this.handlers = [];
    this.ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && this.waiting.has(msg.id)) {
        const { ok, fail } = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        msg.error ? fail(new Error(JSON.stringify(msg.error))) : ok(msg.result);
      } else for (const h of this.handlers) h(msg);
    };
  }
  open() {
    return new Promise((ok, fail) => {
      this.ws.onopen = ok;
      this.ws.onerror = fail;
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((ok, fail) => this.waiting.set(id, { ok, fail }));
  }
}

/** Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced: what Chromium writes). */
function decodePng(buf) {
  let pos = 8;
  let w = 0, h = 0, ct = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      ct = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0;
  if (!bpp) throw new Error(`unsupported PNG colour type ${ct}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let p = v;
      if (f === 1) p = v + a;
      else if (f === 2) p = v + b;
      else if (f === 3) p = v + ((a + b) >> 1);
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      px[y * stride + x] = p & 255;
    }
  }
  return { w, h, bpp, px };
}

function pixelStats(png) {
  const { w, h, bpp, px } = png;
  const colours = new Set();
  const counts = new Map();
  for (let i = 0; i < w * h; i += 3) {
    const k = (px[i * bpp] << 16) | (px[i * bpp + 1] << 8) | px[i * bpp + 2];
    colours.add(k);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const top = Math.max(...counts.values());
  return { distinct: colours.size, dominantShare: top / Math.ceil((w * h) / 3) };
}

async function run(cdp, browserUrlBase, query, name, origin) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const requests = [];
  const consoleErrors = [];
  const sessions = new Set([sessionId]);
  cdp.handlers.push(async (msg) => {
    if (!msg.sessionId || ![...sessions].includes(msg.sessionId)) return;
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    if (msg.method === 'Target.attachedToTarget') {
      // Workers (MapLibre's tile worker): record their requests too.
      const s = msg.params.sessionId;
      sessions.add(s);
      await cdp.send('Network.enable', {}, s).catch(() => {});
      await cdp.send('Runtime.runIfWaitingForDebugger', {}, s).catch(() => {});
    }
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  await cdp.send('Page.navigate', { url: `${browserUrlBase}/studio/map/dev.html?${query}` }, sessionId);
  let report = null;
  for (let i = 0; i < 450; i++) {
    const r = await cdp.send('Runtime.evaluate', { expression: "document.documentElement.dataset.idle === 'true' ? JSON.stringify(window.__twReport) : ''", returnByValue: true }, sessionId);
    if (r.result.value) {
      report = JSON.parse(r.result.value);
      break;
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  const attrBox = (
    await cdp.send('Runtime.evaluate', {
      expression: "(() => { const e = document.querySelector('.tw-attribution'); if (!e) return null; const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height, text: e.textContent, visible: getComputedStyle(e).display !== 'none'}; })()",
      returnByValue: true,
    }, sessionId)
  ).result.value;
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const png = Buffer.from(shot.data, 'base64');
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${name}.png`);
  writeFileSync(file, png);
  await cdp.send('Target.closeTarget', { targetId });
  const stats = pixelStats(decodePng(png));
  const foreign = requests.filter((u) => !u.startsWith(origin + '/') && !u.startsWith('data:') && !u.startsWith('blob:' + origin));
  const checks = {
    report_ok: !!report?.ok,
    non_blank: stats.distinct > 200 && stats.dominantShare < 0.9,
    attribution_shown: !!attrBox?.visible && attrBox.w > 0 && attrBox.y + attrBox.h <= 800 && attrBox.text.includes('© OpenStreetMap contributors'),
    same_origin_only: foreign.length === 0 && requests.length > 0,
    no_console_errors: consoleErrors.length === 0,
  };
  return { name, file, checks, stats, requests: requests.length, foreign, consoleErrors, report };
}

const { server, port } = await serve();
const origin = `http://127.0.0.1:${port}`;
const chrome = await launch();
let results = [];
try {
  const cdp = new Cdp(chrome.ws);
  await cdp.open();
  results.push(await run(cdp, origin, 'devices=3&contexts=1&snapshot=1', 'render-acceptance', origin));
  results.push(await run(cdp, origin, 'snapshot=1', 'render-demo', origin));
  results.push(await run(cdp, origin, 'snapshot=1&theme=light', 'render-demo-light', origin));
  results.push(await run(cdp, origin, 'snapshot=1&focus=model', 'render-model', origin));
  await cdp.send('Browser.close').catch(() => {});
} finally {
  chrome.proc.kill('SIGTERM');
  server.close();
  setTimeout(() => rmSync(chrome.profile, { recursive: true, force: true }), 500);
}
let failed = false;
for (const r of results) {
  const bad = Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k);
  if (bad.length) failed = true;
  console.log(JSON.stringify({
    screenshot: r.file.replace(repo + '/', ''),
    checks: r.checks,
    distinct_colours: r.stats.distinct,
    dominant_share: Number(r.stats.dominantShare.toFixed(3)),
    requests: r.requests,
    foreign_requests: r.foreign,
    console_errors: r.consoleErrors.slice(0, 5),
    webgl: r.report?.webgl,
    counts: r.report?.counts,
    contexts: r.report?.contexts,
    attribution: r.report?.attribution,
    errors: r.report?.errors,
  }));
}
console.log(failed ? 'render: FAILED' : 'render: OK');
process.exit(failed ? 1 : 0);
