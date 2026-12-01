// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Drives headless Chromium over the DevTools protocol (Node's built-in WebSocket; no Puppeteer) against the studio
// served by serve.mjs in front of `twinlet mock-control --ws`. Checks, in order:
//   1. the approval sheet appears (mock-control pushes one approval.changed), Approve is not focused, and Enter —
//      on the sheet and on the Approve button itself — does not approve (no approval.decide is sent);
//   2. the device list renders after creating a simulated device from the sidebar;
//   2b. device rows are folded to one line and unfold/fold with a click and the arrow keys;
//   3. the serial drawer (key L) lists the example ports as one-line cards with one main action each, unfolds a card
//      with the board question, opens /dev/ttyACM0 and shows the example lines with their kinds, the status bar,
//      filter highlighting, pause/resume, and the drawer's maximise and keyboard resize;
//   4. About (F1) shows the brand block with the tagged link; Settings opens;
//   5. no request left the page's origin (every Network.requestWillBeSent / webSocketCreated URL is checked).
// Screenshots go to --out. Exit code 0 only if every check passed.
//
//   node studio/tools/e2e-driver.mjs --url http://127.0.0.1:N/ --out studio/test/out [--chromium chromium]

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
  const vk = { Enter: 13, Escape: 27, F1: 112, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[k] ?? (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0);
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
  await page('Page.navigate', { url });

  // 2. approval sheet
  const sheet = await waitFor(`document.getElementById('approval-sheet').open`);
  check('approval sheet appears', sheet);
  const focused = await evaluate(`document.activeElement && (document.activeElement.id || document.activeElement.tagName)`);
  check('Approve is not the focused control when the sheet opens', focused !== 'approval-approve', `focus on ${focused}`);
  await shot('01-approval-sheet.png');
  await key('Enter', 'Enter');
  await sleep(900); // past the arming delay
  await evaluate(`document.getElementById('approval-approve').focus()`);
  await key('Enter', 'Enter');
  await sleep(300);
  const stillOpen = await evaluate(`document.getElementById('approval-sheet').open`);
  const decided = await decideCalls();
  check('Enter does not approve (sheet and Approve button)', stillOpen && !decided.includes('approve'), `approval.decide calls: ${JSON.stringify(decided)}`);
  await key('Escape', 'Escape');
  const hidden = await waitFor(`!document.getElementById('approval-sheet').open`, 3000);
  check('Esc hides the sheet without deciding', hidden && !(await decideCalls()).length);

  // mock-control's device.list is empty (and its device.changed is followed by device.removed), so a device is
  // made the way a person would: New simulated device → Create. sim.create replays the contract example.
  await click('#btn-new-sim');
  const prompted = await waitFor(`document.getElementById('dlg-prompt').open`, 3000);
  if (prompted) await click('#dlg-prompt button[type="submit"]');
  const listed = await waitFor(`document.querySelectorAll('#device-list li.row').length > 0`, 5000);
  const names = listed ? await evaluate(`[...document.querySelectorAll('#device-list li .name')].map(e => e.textContent)`) : [];
  check('device list renders (after New simulated device)', listed, names.join(', '));
  const inspected = listed && await waitFor(`document.querySelector('#inspector h2')?.textContent.length > 0`, 3000);
  check('inspector shows the selected device', inspected, inspected ? await evaluate(`document.querySelector('#inspector h2').textContent`) : '');
  await shot('02-devices.png');

  // 2b. compact device rows: one line until unfolded (click, →), folded again with ←; expand all / collapse all
  const rowHead = `#device-list li.row .row-head`;
  const folded = await evaluate(`document.querySelectorAll('#device-list .row-detail').length === 0 && document.querySelector('${rowHead}')?.getAttribute('aria-expanded') === 'false'`);
  await click(rowHead);
  const unfolded = await waitFor(`!!document.querySelector('#device-list .row-detail') && document.querySelector('${rowHead}').getAttribute('aria-expanded') === 'true'`, 2000);
  await evaluate(`document.querySelector('${rowHead}').focus()`);
  await key('ArrowLeft', 'ArrowLeft');
  const refolded = await waitFor(`document.querySelectorAll('#device-list .row-detail').length === 0`, 2000);
  const allBtn = await evaluate(`[...document.querySelectorAll('.all-toggle')].map(b => b.textContent)`);
  check('device rows start folded, unfold on click, fold with ←; expand-all control present', folded && unfolded && refolded && allBtn.includes('Expand all'), JSON.stringify({ folded, unfolded, refolded, allBtn }));

  // 3. serial drawer
  await evaluate(`document.activeElement && document.activeElement.blur()`);
  await key('l', 'KeyL');
  const drawer = await waitFor(`!document.getElementById('pane-serial').hidden`, 3000);
  const ports = drawer && await waitFor(`!!document.querySelector('.port[data-port="/dev/ttyACM0"]')`, 5000);
  check('serial drawer opens with L and lists the example ports as one-line cards', drawer && ports && await evaluate(`document.querySelectorAll('.pc-detail').length === 0`),
    ports ? (await evaluate(`[...document.querySelectorAll('.port .pc-name')].map(e => e.textContent).join(', ')`)) : '');
  if (ports) {
    const mains = await evaluate(`Object.fromEntries([...document.querySelectorAll('.port')].map(li => [li.dataset.port, li.querySelector('.pc-main').textContent]))`);
    check('each port has one main action for its state (no access → Allow access, closed → Open)', mains['/dev/ttyUSB0'] === 'Allow access' && mains['/dev/ttyACM0'] === 'Open', JSON.stringify(mains));
    await click('.port[data-port="/dev/ttyACM0"] .pc-head');
    const pick = await waitFor(`!!document.querySelector('.port[data-port="/dev/ttyACM0"] .board-pick.ask')`, 3000);
    const likely = pick ? await evaluate(`document.querySelector('.board-pick.ask button.primary').textContent`) : '';
    check('a click unfolds the card: board question with the likely board first, the rest under Other…', pick && likely === 'Use ESP32S3 Dev Module', likely);
    await waitFor(`!!document.getElementById('serial-open')`, 3000);
    await click('#serial-open');
    const lines = await waitFor(`(() => { const t = document.querySelector('.log')?.textContent || ''; return t.includes('temp=21.4 hum=40') && t.includes('— released for upload —'); })()`, 5000);
    const text = await evaluate(`[...document.querySelectorAll('.log .ln')].map(e => e.className + ': ' + e.textContent).join(' | ')`);
    check('serial drawer shows the example lines, values and Twinlet notes set apart', lines && await evaluate(`!!document.querySelector('.log .ln.data .v') && !!document.querySelector('.log .ln.info')`), text);
    const closes = await evaluate(`[...document.querySelectorAll('#pane-serial button')].filter(b => b.textContent === 'Close port').length`);
    check('"Close port" appears once, as the open port\'s main action', closes === 1, `${closes}`);
    const bar = await evaluate(`document.querySelector('.status-bar')?.textContent || ''`);
    check('status bar shows state, baud, lines and rate', /open/.test(bar) && /115200 baud/.test(bar) && /lines\/s/.test(bar), bar);
    // Filter with highlighted matches, then clear it.
    await evaluate(`(() => { const f = document.querySelector('.mon-head input[type="search"]'); f.focus(); f.value = 'HUM'; f.dispatchEvent(new Event('input')); })()`);
    const marked = await waitFor(`[...document.querySelectorAll('.log mark')].some(m => m.textContent === 'hum')`, 2000);
    check('filter is case-insensitive and highlights matches', marked);
    await evaluate(`(() => { const f = document.querySelector('.mon-head input[type="search"]'); f.value = ''; f.dispatchEvent(new Event('input')); f.blur(); })()`);
    // Pause and resume.
    await evaluate(`[...document.querySelectorAll('.mon-head button')].find(b => b.textContent === 'Pause').click()`);
    const paused = await waitFor(`/Paused/.test(document.querySelector('.status-bar').textContent)`, 2000);
    await evaluate(`[...document.querySelectorAll('.mon-head button')].find(b => b.textContent.startsWith('Resume')).click()`);
    check('pause freezes the view and says so; resume continues', paused && await evaluate(`!/Paused/.test(document.querySelector('.status-bar').textContent)`));
    // Drawer: maximise and back, and the grip resizes from the keyboard.
    const h0 = await evaluate(`document.getElementById('drawer').getBoundingClientRect().height`);
    await click('#drawer-max');
    const h1 = await evaluate(`document.getElementById('drawer').getBoundingClientRect().height`);
    await click('#drawer-max');
    await evaluate(`document.getElementById('drawer-grip').focus()`);
    await key('ArrowUp', 'ArrowUp');
    const h2 = await evaluate(`document.getElementById('drawer').getBoundingClientRect().height`);
    check('the drawer maximises, restores, and grows with ↑ on its grip', h1 > h0 + 200 && h2 > h0, JSON.stringify({ h0, h1, h2 }));
    await evaluate(`window.__twinlet.ctx.drawerSize.set(null)`);
    await evaluate(`document.activeElement && document.activeElement.blur()`);
  }
  await shot('03-serial-drawer.png');

  // 4. About and Settings
  await evaluate(`document.activeElement && document.activeElement.blur()`);
  await key('F1', 'F1');
  const about = await waitFor(`document.getElementById('dlg-about').open`, 3000);
  const cta = about ? await evaluate(`document.getElementById('twinise-cta')?.getAttribute('href')`) : null;
  const brandText = about ? await evaluate(`document.querySelector('.brand')?.textContent`) : '';
  check('About opens with F1 and shows the brand block', about && cta === 'https://twinise.com/?utm_source=twinlet&utm_medium=oss&utm_campaign=powered-by&utm_content=app-about'
    && brandText.includes('A Twinise open-source project') && brandText.includes('does not connect to Twinise or anyone else'), cta || 'no link');
  await shot('04-about-top.png');
  await evaluate(`document.querySelector('.brand').scrollIntoView({block: 'end'})`);
  await shot('05-about-brand.png');
  await key('Escape', 'Escape');
  await waitFor(`!document.getElementById('dlg-about').open`, 2000);
  await click('#btn-settings');
  const settings = await waitFor(`document.getElementById('dlg-settings').open && !!document.getElementById('wifi-pass')`, 4000);
  const passType = settings ? await evaluate(`document.getElementById('wifi-pass').type`) : '';
  check('Settings opens; the Wi-Fi password field is a password field', settings && passType === 'password');
  await shot('06-settings.png');
  await key('Escape', 'Escape');
  await waitFor(`!document.getElementById('dlg-settings').open`, 2000);

  // Visual only (state injected from the page, not from the daemon): the first-run doors and a light theme.
  await evaluate(`(() => { const s = window.__twinlet.store; s.update(['status', 'devices'], (st) => { st.status = { ...(st.status || {}), first_run: true }; st.devices.clear(); }); })()`);
  await waitFor(`!document.getElementById('first-run').hidden`, 2000);
  await shot('07-first-run-injected.png');
  await evaluate(`window.__twinlet.store.notify('theme.changed', { theme: { mode: 'light', background: '#f5f5f0', surface: '#ebebe4', line: '#c8c8c0', foreground: '#2b2b2b', muted: '#8a8a8a', accent: '#c25d00', on_accent: '#ffffff', ok: '#2b2b2b', warn: '#c25d00', bad: '#c62828', series: ['#c25d00', '#00838f', '#8e24aa', '#2e7d32', '#ef6c00', '#1565c0'] } })`);
  await sleep(200);
  const contrastOk = await evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--muted').trim()`);
  await shot('08-theme-light-injected.png');
  check('theme.changed restyles live (muted token nudged for contrast)', contrastOk && contrastOk !== '#8a8a8a', `--muted = ${contrastOk}`);

  // 5. origin check
  const outside = requests.filter((u) => !(u.startsWith(origin + '/') || u === origin || u.startsWith(origin.replace('http', 'ws') + '/') || u.startsWith('data:') || u.startsWith('blob:') || u === 'about:blank'));
  check('no request leaves the origin', outside.length === 0, `${requests.length} requests; outside: ${JSON.stringify(outside)}`);
  const realErrors = consoleErrors.filter((e) => !/Failed to load resource: the server responded with a status of 404/.test(String(e)));
  check('no uncaught errors in the page', realErrors.length === 0, realErrors.slice(0, 3).join(' / '));
  writeFileSync(join(out, 'requests.txt'), requests.join('\n') + '\n');
  writeFileSync(join(out, 'console.txt'), consoleAll.join('\n') + '\n');
  const mapKind = await evaluate(`window.__twinlet.ctx.mapIsReal ? '3D map (studio/map)' : 'plan view (studio/map not loaded)'`);
  console.log(`info  map view: ${mapKind}`);

  exitCode = results.every((r) => r.ok) ? 0 : 1;
} catch (err) {
  console.error('e2e driver error:', err);
  try { await shot('99-error.png'); } catch { /* browser gone */ }
} finally {
  writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 1) + '\n');
  try { ws.close(); } catch { /* closed */ }
  browser.kill('SIGTERM');
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(exitCode);
