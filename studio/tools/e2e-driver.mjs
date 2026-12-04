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
//   4b. the search magnifier, the panels' drag handles and the board chips (fifthPass);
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

// ---- Third UI pass: dialogs close from the corner / backdrop / Esc, the list keeps its place, commands say what
// happens (approval included) ----
const mouseAt = async (type, x, y) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
async function thirdPass() {
  // Dialogs (owner item 7). About: × in the corner, a click on the backdrop closes, a drag from inside to the backdrop
  // does not, Esc closes, and the focus goes back to what opened it.
  await click('#top-more > summary');
  const menu = await waitFor(`document.getElementById('top-more').open`, 1500);
  await click('#btn-about');
  const opened = await waitFor(`document.getElementById('dlg-about').open`, 2000);
  check('the top bar\'s More menu opens About', menu && opened);
  const x = await evaluate(`!!document.querySelector('#dlg-about .dlg-x')`);
  await click('#dlg-about .dlg-x');
  const closedX = await waitFor(`!document.getElementById('dlg-about').open`, 1500);
  const focusBack = await waitFor(`document.activeElement?.id === 'btn-about' || document.activeElement?.closest?.('#top-more')`, 1500);
  check('About has a close button in its corner; closing gives the focus back to the opener', x && closedX && focusBack, await evaluate(`document.activeElement?.id || document.activeElement?.tagName`));
  await key('F1', 'F1');
  await waitFor(`document.getElementById('dlg-about').open`, 2000);
  const r = await evaluate(`(() => { const b = document.getElementById('dlg-about').getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; })()`);
  await mouseAt('mousePressed', r.l + 30, r.t + 30);
  await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8, button: 'left' });
  await mouseAt('mouseReleased', 8, 8);
  await sleep(200);
  const stillOpen = await evaluate(`document.getElementById('dlg-about').open`);
  await mouseAt('mousePressed', 8, 8);
  await mouseAt('mouseReleased', 8, 8);
  const backdropClosed = await waitFor(`!document.getElementById('dlg-about').open`, 1500);
  check('a click on the backdrop closes About; a drag that starts inside does not', stillOpen && backdropClosed, JSON.stringify({ stillOpen, backdropClosed }));
  await key('F1', 'F1');
  await waitFor(`document.getElementById('dlg-about').open`, 2000);
  const tabs = await evaluate(`[...document.querySelectorAll('#dlg-about [role=tab]')].map(t => t.textContent)`);
  await click('#about-tab-running');
  const running = await waitFor(`!!document.getElementById('about-diagnostics') && /Approvals/.test(document.getElementById('about-panel').textContent)`, 3000);
  await shot('10-about-running.png');
  const diag = await evaluate(`(async () => { const { diagnosticsText } = await import('/lib/diagnostics.js'); const c = window.__twinlet.ctx; return diagnosticsText({ studio: '0.1.0', contracts: 1, conn: c.store.state.conn, status: c.store.state.status, address: location.origin + '/?s=secret-token', dataDir: '/home/someone/.local/share/twinlet', user: 'someone' }, c.t).text; })()`);
  check('About: Overview / What\'s running / Licences tabs; diagnostics leave out paths, user and tokens', tabs.length === 3 && running && !/someone|secret-token/.test(diag) && /Left out:/.test(diag), JSON.stringify(tabs));
  await key('Escape', 'Escape');
  check('Esc closes About', await waitFor(`!document.getElementById('dlg-about').open`, 1500));
  await click('#top-more > summary');
  await waitFor(`document.getElementById('top-more').open`, 1500);
  await click('#btn-settings');
  await waitFor(`document.getElementById('dlg-settings').open`, 3000);
  const sx = await evaluate(`!!document.querySelector('#dlg-settings .dlg-x')`);
  await mouseAt('mousePressed', 8, 8);
  await mouseAt('mouseReleased', 8, 8);
  check('Settings has the corner × and closes from the backdrop too', sx && await waitFor(`!document.getElementById('dlg-settings').open`, 1500));

  // The list keeps its place (owner item 2): 60 devices, unfold one, focus a row, scroll down, push telemetry for
  // all of them, wait past the repaint throttle: same scroll position, same focused row, the row still unfolded.
  await evaluate(`(() => {
    const s = window.__twinlet.store;
    s.update(['devices', 'telemetry'], (st) => {
      for (let i = 0; i < 60; i++) {
        const id = 'scroll-' + String(i).padStart(2, '0');
        st.devices.set(id, { id, name: 'Scroll test ' + String(i).padStart(2, '0'), kind: 'sim', simulated: true, status: 'online', transport: { type: 'sim' }, metrics: [{ key: 'temp', unit: 'C', kind: 'number' }], commands: [], created_at: 1, last_seen: Date.now() });
      }
    });
  })()`);
  await sleep(300);
  await evaluate(`window.__twinlet.ctx.sidebar.setTab('devices'); window.__twinlet.ctx.sidebar.setChip('all')`);
  await click('[data-fk="device:scroll-10:head"]');
  await evaluate(`document.querySelector('[data-fk="device:scroll-10:head"]').focus()`);
  const before = await evaluate(`(() => { const sb = document.getElementById('rail-devices'); sb.scrollTop = 900; return sb.scrollTop; })()`);
  for (let n = 0; n < 4; n++) {
    await evaluate(`window.__twinlet.store.notify('telemetry.sample', { samples: [...window.__twinlet.store.state.devices.keys()].filter(k => k.startsWith('scroll-')).map((k, i) => ({ device_id: k, metric: 'temp', value: 20 + Math.random() * 5, ts: Date.now() })) })`);
    await sleep(450);
  }
  await sleep(1200);
  const after = await evaluate(`({ top: document.getElementById('rail-devices').scrollTop, focus: document.activeElement?.dataset?.fk || null, sel: document.querySelector('[data-fk="device:scroll-10:head"]').getAttribute('aria-selected') })`);
  check('telemetry repaints keep the device list\'s scroll position, focus and selection', before > 300 && after.top === before && after.focus === 'device:scroll-10:head' && after.sel === 'true', JSON.stringify({ before, ...after }));
  await shot('11-list-after-telemetry.png');
  await evaluate(`(() => { const s = window.__twinlet.store; s.update(['devices'], (st) => { for (const k of [...st.devices.keys()]) if (k.startsWith('scroll-')) st.devices.delete(k); }); })()`);

  // Commands (owner item 5) against mock-control, which answers command.send with approval_required first: the
  // control says "Waiting for your approval…", the sheet opens, Approve sends it again and the line says it is done.
  // The contract example's device (desk-sensor, led {on: bool}) is added to the page's store: mock-control answers
  // exactly that command.send from contracts/examples/control-calls.json.
  await evaluate(`window.__twinlet.store.update(['devices'], (st) => st.devices.set('desk-sensor', { id: 'desk-sensor', name: 'Desk sensor', kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32', transport: { type: 'serial', port: '/dev/ttyUSB0' }, status: 'online', metrics: [{ key: 'temp', unit: 'C', kind: 'number' }], commands: [{ name: 'led', args: { on: 'bool' } }, { name: 'cue', args: { name: 'string' } }, { name: 'brightness', args: { percent: 'int' } }, { name: 'identify' }], created_at: 1, last_seen: Date.now() }))`);
  const target = { id: 'desk-sensor', cmd: 'led' };
  {
    await evaluate(`window.__twinlet.ctx.select({ kind: 'device', id: ${JSON.stringify(target.id)} })`);
    await waitFor(`!!document.querySelector('[data-fk="cmd:${target.id}:${target.cmd}"]')`, 3000);
    await click(`[data-fk="cmd:${target.id}:${target.cmd}"]`);
    const waiting = await waitFor(`/Waiting for your approval/.test(document.querySelector('[data-fk="cmd-status:${target.id}:${target.cmd}"]')?.textContent || '') && document.getElementById('approval-sheet').open`, 4000);
    await shot('12-command-waiting.png');
    await sleep(900);
    await click('#approval-approve');
    const done = await waitFor(`/Done/.test(document.querySelector('[data-fk="cmd-status:${target.id}:${target.cmd}"]')?.textContent || '')`, 5000);
    check('a command that needs approval says so in words, opens the sheet, and reports when it is done', waiting && done, await evaluate(`document.querySelector('[data-fk="cmd-status:${target.id}:${target.cmd}"]')?.textContent`));
    await shot('13-command-done.png');
  }
  const forms = await evaluate(`({ text: !!document.querySelector('[data-fk="arg:desk-sensor:cue:name"]')?.matches('input[type=text]'), range: !!document.querySelector('[data-fk="arg:desk-sensor:brightness:percent:slider"]'), sw: document.querySelector('[data-fk="cmd:desk-sensor:led"]')?.getAttribute('role'), btn: document.querySelector('[data-fk="cmd:desk-sensor:identify"]')?.tagName })`);
  check('command controls follow the argument types (text, 0–100 slider, switch, button)', forms.text && forms.range && forms.sw === 'switch' && forms.btn === 'BUTTON', JSON.stringify(forms));
  await evaluate(`window.__twinlet.ctx.select(null); window.__twinlet.store.update(['devices'], (st) => st.devices.delete('desk-sensor'))`);
}

// ---- Fourth UI pass (11-studio-ia.md): palette, workspace dialog, primary actions, legend, drawer strip ----
async function fourthPass() {
  await evaluate(`document.activeElement && document.activeElement.blur(); window.__twinlet.ctx.drawer.close()`);
  // Ctrl+K: the palette lists actions; typing narrows; Enter runs the highlighted one.
  await key('k', 'KeyK', { modifiers: 2 });
  const pal = await waitFor(`document.getElementById('dlg-palette').open && document.activeElement?.id === 'pal-input'`, 2000);
  await evaluate(`(() => { const i = document.getElementById('pal-input'); i.value = 'project'; i.dispatchEvent(new Event('input')); })()`);
  const found = await evaluate(`window.__twinlet.ctx.palette.entries().map((e) => e.id)`);
  await shot('14-palette.png');
  await key('Enter', 'Enter');
  const wsOpen = await waitFor(`document.getElementById('dlg-task').open && !!document.getElementById('ws-path')`, 2000);
  check('Ctrl+K opens the palette; "project" finds Open workspace; Enter runs it', pal && found[0] === 'ws.open' && wsOpen, JSON.stringify(found));
  // The path is checked before the daemon is asked, and the problem is said in words.
  await evaluate(`(() => { const i = document.getElementById('ws-path'); i.value = '~/bench'; document.getElementById('ws-open-go').click(); })()`);
  const said = await waitFor(`/full path, starting with \\//.test(document.getElementById('ws-error').textContent)`, 2000);
  const asked = await evaluate(`window.__twinlet.rpc.log.filter(e => e.method === 'workspace.import').length`);
  await shot('15-workspace-open.png');
  check('Open workspace: a ~ path is refused in words before the daemon is asked', said && asked === 0, await evaluate(`document.getElementById('ws-error').textContent`));
  await key('Escape', 'Escape');
  await waitFor(`!document.getElementById('dlg-task').open`, 1500);
  // The legend is behind a labelled button, closed by default; G opens it; the choice is remembered.
  await evaluate(`document.activeElement && document.activeElement.blur()`);
  const legendClosed = await evaluate(`document.getElementById('map-legend').hidden && !!document.querySelector('#map-legend-btn span')?.textContent`);
  await key('g', 'KeyG');
  const legendOpen = await waitFor(`!document.getElementById('map-legend').hidden && document.getElementById('map-legend-btn').getAttribute('aria-expanded') === 'true'`, 1500);
  await key('g', 'KeyG');
  check('the legend is a labelled button, closed by default; G opens and closes it', legendClosed && legendOpen && await waitFor(`document.getElementById('map-legend').hidden`, 1500));
  // The "+" menu of the collapsed (48 px) rail opens to the right, whole, and above the map.
  await evaluate(`window.__twinlet.ctx.layout?.setRail?.(false)`);
  await sleep(300);
  await evaluate(`document.getElementById('rail-add').open = true`);
  await sleep(300);
  const addMenu = await evaluate(`(() => {
    const b = document.getElementById('rail-add-items'); const r = b.getBoundingClientRect();
    const mid = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20));
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight, items: b.querySelectorAll('[role=menuitem]').length, top_hit: !!(mid && b.contains(mid)) };
  })()`);
  check('the "+" menu of the collapsed rail opens whole inside the window and above the map',
    addMenu.left >= 0 && addMenu.right <= addMenu.w && addMenu.bottom <= addMenu.h && addMenu.items >= 3 && addMenu.top_hit, JSON.stringify(addMenu));
  await evaluate(`document.getElementById('rail-add').open = false`);
  await evaluate(`window.__twinlet.ctx.layout?.setRail?.(true)`);
  await sleep(300);
  // The drawer strip says the port's state while closed; the toolbar buttons have tooltips.
  const strip = await evaluate(`document.getElementById('drawer-status').textContent`);
  const tips = await evaluate(`[...document.querySelectorAll('.map-toolbar .mc-btn')].every((b) => b.dataset.tip && b.getAttribute('aria-label'))`);
  check('the closed drawer is a strip with the port\'s state; every map button has a tooltip and a name', /open|No port|No board/.test(strip) && tips, strip);
  // Primary actions for a device with the bench board's commands: Identify (filled), a Cue chooser, Turn LED off.
  await evaluate(`window.__twinlet.store.update(['devices', 'telemetry'], (st) => { st.devices.set('desk-sensor', { id: 'desk-sensor', name: 'Desk sensor', kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32', transport: { type: 'serial', port: '/dev/ttyUSB0' }, status: 'online', metrics: [{ key: 'led', kind: 'boolean' }], commands: [{ name: 'cue', args: { name: 'string' } }, { name: 'led', args: { on: 'bool' } }, { name: 'identify' }], created_at: 1, last_seen: Date.now() }); st.latest.set('desk-sensor', new Map([['led', { value: true, ts: Date.now() }]])); })`);
  await evaluate(`window.__twinlet.ctx.select({ kind: 'device', id: 'desk-sensor' })`);
  await waitFor(`!!document.querySelector('[data-fk="pa:desk-sensor:identify"]')`, 3000);
  const strip2 = await evaluate(`({ first: document.querySelector('.actions-strip > button')?.className, texts: [...document.querySelectorAll('.actions-strip > button, .actions-strip > details > summary')].map((b) => b.textContent.trim()) })`);
  await shot('16-inspector-primary.png');
  check('primary actions: Identify filled first, a Cue chooser, "Turn LED off"', strip2.first === 'primary' && JSON.stringify(strip2.texts) === JSON.stringify(['Identify', 'Cue', 'Turn LED off']), JSON.stringify(strip2));
  await evaluate(`window.__twinlet.ctx.select(null); window.__twinlet.store.update(['devices'], (st) => st.devices.delete('desk-sensor'))`);
}

// ---- Fifth pass (11-studio-ia.md § 9-10): the search magnifier, the panels' drag handles, the board chips ----
// Pointer moves and drags go through Input.dispatchMouseEvent. Board states are injected through the store (the mock
// daemon's ports are not changed); the chip menu is only opened, never used.
const drag = async (sel, dx, dy = 0) => {
  const b = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const P = (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
  await P('mouseMoved', b.x, b.y, { button: 'none' });
  await P('mousePressed', b.x, b.y, { clickCount: 1, buttons: 1 });
  for (let i = 1; i <= 6; i++) { await P('mouseMoved', b.x + dx * i / 6, b.y + dy * i / 6, { buttons: 1 }); await sleep(20); }
  await P('mouseReleased', b.x + dx, b.y + dy, { clickCount: 1 });
  await sleep(250);
};
async function fifthPass() {
  await evaluate(`document.activeElement && document.activeElement.blur(); window.__twinlet.ctx.drawer.close(); window.__twinlet.ctx.select(null)`);
  await sleep(200);
  // The magnifier opens over the free space on hover; nothing beside it moves; a click opens the palette as before.
  const where = `(() => { const q = (s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r ? Math.round(r.left) + ',' + Math.round(r.width) : ''; };
    return { box: document.getElementById('cmd-box').getBoundingClientRect().width, ws: q('#ws-menu'), boards: q('#boards'), more: q('#top-more'), slot: q('.cmd-slot') }; })()`;
  const before = await evaluate(where);
  const c = await evaluate(`(() => { const r = document.getElementById('cmd-box').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: 'none' });
  await sleep(450);
  const hovered = await evaluate(where);
  await shot('20-search-hover.png');
  check('the magnifier opens into a search field on hover without moving the workspace menu, the chips or ⋯',
    before.box <= 32 && hovered.box >= 200 && hovered.ws === before.ws && hovered.boards === before.boards && hovered.more === before.more && hovered.slot === before.slot,
    JSON.stringify({ before, hovered }));
  await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 400, button: 'none' });
  await sleep(450);
  const closed = await evaluate(`document.getElementById('cmd-box').getBoundingClientRect().width`);
  await click('#cmd-box');
  const pal = await waitFor(`document.getElementById('dlg-palette').open`, 2000);
  await key('Escape', 'Escape');
  await waitFor(`!document.getElementById('dlg-palette').open`, 1500);
  await evaluate(`document.activeElement && document.activeElement.blur()`);
  await key('k', 'KeyK', { modifiers: 2 });
  const palK = await waitFor(`document.getElementById('dlg-palette').open`, 2000);
  await key('Escape', 'Escape');
  await waitFor(`!document.getElementById('dlg-palette').open`, 1500);
  const aria = await evaluate(`(() => { const b = document.getElementById('cmd-box'); return b.getAttribute('aria-label') + '|' + b.getAttribute('aria-keyshortcuts'); })()`);
  check('it closes when the pointer leaves; a click and Ctrl+K open the palette; it is named with its shortcut',
    closed <= 32 && pal && palK && aria === 'Search or run a command|Control+K', `${closed} ${aria}`);

  // Drag handles: the rail and the inspector, the map keeps 40 %, double-click resets, keys, the map re-fits.
  await evaluate(`window.__twinlet.ctx.panes.reset(); window.__twinlet.ctx.select({ kind: 'device', id: window.__twinlet.store.state.devices.keys().next().value })`);
  await sleep(400);
  const s0 = await evaluate(`window.__twinlet.ctx.panes.sizes()`);
  await drag('#split-rail', 80);
  const s1 = await evaluate(`window.__twinlet.ctx.panes.sizes()`);
  await drag('#split-insp', -2000);
  const s2 = await evaluate(`({ ...window.__twinlet.ctx.panes.sizes(), map: document.getElementById('stage').getBoundingClientRect().width, canvas: (document.querySelector('#map canvas') || document.getElementById('map')).getBoundingClientRect().width, vw: innerWidth })`);
  await shot('21-panels-dragged.png');
  check('the rail and the inspector follow a drag; the map keeps at least 40 % of the window and its canvas re-fits',
    s1.rail >= s0.rail + 70 && s2.insp > s0.insp && s2.map >= 0.4 * s2.vw - 1 && Math.abs(s2.canvas - s2.map) <= 2, JSON.stringify({ s0: [s0.rail, s0.insp], s1: s1.rail, s2 }));
  const stored = await evaluate(`JSON.parse(localStorage.getItem('twinlet.panes') || '{}')`);
  await evaluate(`document.getElementById('split-rail').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await sleep(200);
  const s3 = await evaluate(`window.__twinlet.ctx.panes.sizes()`);
  await evaluate(`document.getElementById('split-rail').focus()`);
  await key('ArrowRight', 'ArrowRight');
  const s4 = await evaluate(`({ rail: window.__twinlet.ctx.panes.sizes().rail, now: document.getElementById('split-rail').getAttribute('aria-valuenow'), role: document.getElementById('split-rail').getAttribute('role') })`);
  await key('End', 'End');
  const s5 = await evaluate(`({ rail: window.__twinlet.ctx.panes.sizes().rail, max: +document.getElementById('split-rail').getAttribute('aria-valuemax') })`);
  check('sizes are kept per layout mode; double-click resets; arrows and End move a focused handle (role=separator, aria-valuenow)',
    stored.docked?.rail === s1.rail && s3.rail === s0.rail && s4.rail === s0.rail + 16 && s4.now === String(s4.rail) && s4.role === 'separator' && s5.rail === s5.max,
    JSON.stringify({ stored: stored.docked, s3: s3.rail, s4, s5 }));
  await drag('#split-rail', -400);
  const snapped = await evaluate(`({ mini: document.body.classList.contains('rail-mini'), w: document.getElementById('sidebar').getBoundingClientRect().width })`);
  check('dragging the rail under its threshold snaps it to the 48 px strip', snapped.mini && Math.round(snapped.w) === 48, JSON.stringify(snapped));
  // The window narrower than 1100 px is the floating layout, with its own sizes.
  await page('Emulation.setDeviceMetricsOverride', { width: 1000, height: 800, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const floating = await evaluate(`({ mode: document.body.dataset.layout, rail: window.__twinlet.ctx.panes.sizes().rail })`);
  await page('Emulation.clearDeviceMetricsOverride');
  await sleep(300);
  check('under 1100 px the layout is "floating" with its own sizes', floating.mode === 'floating', JSON.stringify(floating));
  await evaluate(`window.__twinlet.ctx.panes.reset(); window.__twinlet.ctx.select(null)`);
  // The drawer and its ports column.
  await evaluate(`window.__twinlet.ctx.drawer.open('serial')`);
  await waitFor(`!!document.querySelector('.ports-grip')`, 3000);
  const d0 = await evaluate(`window.__twinlet.ctx.panes.sizes()`);
  await drag('#drawer-grip', 0, -80);
  await drag('.ports-grip', 60);
  const d1 = await evaluate(`({ ...window.__twinlet.ctx.panes.sizes(), max: +document.getElementById('drawer-grip').getAttribute('aria-valuemax') })`);
  await shot('22-drawer-columns.png');
  check('the drawer\'s top edge and its ports column follow a drag', d1.drawer >= Math.min(d0.drawer + 70, d1.max) && d1.drawer > d0.drawer && d1.ports >= d0.ports + 50, JSON.stringify({ d0: [d0.drawer, d0.ports], d1: [d1.drawer, d1.ports, d1.max] }));
  await evaluate(`window.__twinlet.ctx.panes.reset(); window.__twinlet.ctx.drawer.close()`);

  // Board chips: one per real board, with a state word and a shape; a silent board says so; many fold into one.
  const inject = (state, extra = '') => evaluate(`(() => {
    const T = window.__twinlet; const now = Date.now(); const usb = { vid: '303a', pid: '1001', serial: 'E2E' };
    T.store.update(['devices', 'ports'], (st) => {
      if (!st.e2eKeep) { st.e2eKeep = new Map(st.ports); st.ports.clear(); }
      st.devices.set('e2e-board', { id: 'e2e-board', name: 'Bench board', kind: 'arduino', simulated: false, board: 'esp32:esp32:esp32c6', status: 'offline', last_seen: now - 60000, transport: { type: 'serial', port: '/dev/ttyE2E', usb }, metrics: [], commands: [], created_at: 1 });
      st.ports.set('/dev/ttyE2E', { port: '/dev/ttyE2E', access: 'ok', state: ${JSON.stringify(state)}, usb, candidates: [{ fqbn: 'esp32:esp32:esp32c6', name: 'ESP32C6 Dev Module' }], baud: 115200 });
      st.openedAt = st.openedAt || new Map(); st.openedAt.set('/dev/ttyE2E', now - 15000);
      ${extra}
    });
    T.ctx.boards.render();
  })()`);
  await inject('monitor');
  await sleep(200);
  const chip = await evaluate(`(() => { const c = [...document.querySelectorAll('#boards .bchip')].find((e) => e.textContent.includes('Bench board')); const top = document.querySelector('.topbar').getBoundingClientRect();
    return c ? { cls: c.className, text: c.textContent, h: Math.round(c.getBoundingClientRect().height), inBar: c.getBoundingClientRect().bottom <= top.bottom, dot: getComputedStyle(c.querySelector('.bdot')).width } : null; })()`);
  await shot('23-board-silent.png');
  check('a quiet open port shows its board as "silent" in the top bar (a shape and a word, not colour alone)',
    chip && /st-silent/.test(chip.cls) && /silent/.test(chip.text) && chip.inBar && chip.dot === '8px', JSON.stringify(chip));
  await evaluate(`document.querySelector('#boards .bchip-menu').open = true`);
  await sleep(150);
  const menu = await evaluate(`[...document.querySelectorAll('#boards .bchip-menu [role=menuitem]')].map((b) => b.textContent.trim())`);
  await shot('24-board-menu.png');
  await evaluate(`document.querySelector('#boards .bchip-menu').open = false`);
  check('the chip menu offers the inspector, the serial monitor, Reconnect, Restart… and Close port', ['Open serial monitor', 'Reconnect', 'Restart…', 'Close port'].every((w) => menu.includes(w)), JSON.stringify(menu));
  await inject('device', `for (const i of [1, 2]) st.ports.set('/dev/ttyE2E' + i, { port: '/dev/ttyE2E' + i, access: 'ok', state: 'closed', usb: { vid: '1a86', pid: '7523', serial: 'E' + i }, candidates: [] });`);
  await sleep(200);
  const group = await evaluate(`document.querySelector('#boards .bgroup > summary')?.textContent || ''`);
  check('three boards fold into one "3 boards" chip with their marks', /3 boards/.test(group), group);
  await evaluate(`window.__twinlet.store.update(['devices', 'ports'], (st) => { st.devices.delete('e2e-board'); st.ports.clear(); for (const [k, v] of st.e2eKeep || []) st.ports.set(k, v); delete st.e2eKeep; }); window.__twinlet.ctx.boards.render()`);
}

const decideCalls = () => evaluate(`window.__twinlet.rpc.log.filter(e => e.method === 'approval.decide').map(e => e.params.decision)`);

// ---- Serial monitor, second pass: marks, Find, plot, per-line tools, layout per port, contrast, small windows ----
// Runs on the open /dev/ttyACM0 of mock-control; lines are added through the store as the daemon's serial.line
// notifications would arrive. Nothing is written to any port (checked at the end through the RPC log).
const CONTRAST_JS = `(() => {
  // rgb()/rgba(), and color(srgb r g b / a) which is how Chromium reports color-mix() results.
  const rgba = (c) => {
    const s = c.match(/color\\(srgb ([^)]+)\\)/);
    if (s) { const p = s[1].split(/[ \\/]+/).filter(Boolean).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p.length > 3 ? p[3] : 1]; }
    const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  const over = (top, under) => { const a = top[3]; return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1); };
  const bgOf = (el) => { const stack = []; for (let n = el; n && n.nodeType === 1; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c && c[3] > 0) stack.push(c); if (c && c[3] >= 1) break; }
    let out = [255, 255, 255, 1]; for (let i = stack.length - 1; i >= 0; i--) out = over(stack[i], out); return out; };
  const lum = (c) => { const l = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const out = {};
  for (const [name, sel, prop] of [['sent line', '.log .ln.tx .tx'], ['error line', '.log .ln.error .tx'], ['boot line (dimmed)', '.log.dim-boot .ln.boot .tx'], ['note', '.log .ln.info .tx'],
    ['time', '.log .ts'], ['match count', '.match-count'], ['suggestion', '.suggest .sg-text'], ['status bar', '.status-bar .sb'], ['menu button', '.menu > summary'], ['plot tick', '.plot-svg .tick', 'fill'], ['legend range', '.lg .lr'], ['which board', '.pc-board.ask'], ['no access', '.pc-state.st-denied'], ['hint', '#pane-serial .hint']]) {
    const el = document.querySelector(sel); if (!el) continue;
    const fg = rgba(getComputedStyle(el)[prop || 'color']); if (!fg) continue;
    const bg = bgOf(el); out[name] = Math.round(ratio(over(fg, bg), bg) * 100) / 100;
  }
  return out;
})()`;

async function serialSecondPass() {
  const port = '/dev/ttyACM0';
  const now = Date.now();
  const add = (lines) => evaluate(`window.__twinlet.store.notify('serial.line', { port: ${JSON.stringify(port)}, lines: ${JSON.stringify(lines)} })`);
  const numeric = Array.from({ length: 24 }, (_, i) => ({ seq: 5000 + i, ts: now - (24 - i) * 1000, dir: 'rx', text: `temp=${(20 + Math.sin(i / 3)).toFixed(1)} hum=${40 + (i % 5)}` }));
  await add([{ seq: 4990, ts: now - 30000, dir: 'rx', text: 'rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)' }, { seq: 4991, ts: now - 29990, dir: 'rx', text: 'E (12) sensor: did not answer' },
    { seq: 4992, ts: now - 29980, dir: 'tx', text: 'status' }, ...numeric]);
  await sleep(300);
  const writesBefore = await evaluate(`window.__twinlet.rpc.log.filter(e => e.method === 'serial.write').length`);

  // Ctrl+M marks the newest line; the marks menu says so.
  await evaluate(`document.activeElement && document.activeElement.blur()`);
  await key('m', 'KeyM', { modifiers: 2 });
  const marked = await waitFor(`document.querySelector('summary[data-fk="menu:marks"]')?.textContent === '◆ Marks (1)' && !!document.querySelector('.log .ln.marked')`, 2000);
  check('Ctrl+M marks the newest serial line; the Marks menu counts it', marked, await evaluate(`document.querySelector('summary[data-fk="menu:marks"]')?.textContent`));

  // Find keeps every line and steps through the matches with Enter.
  const shownBefore = await evaluate(`document.querySelectorAll('.log .ln').length`);
  await evaluate(`(() => { const m = document.querySelector('.q-mode'); m.value = 'find'; m.dispatchEvent(new Event('change')); })()`);
  await evaluate(`(() => { const f = document.querySelector('.mon-head input[type="search"]'); f.focus(); f.value = 'hum=42'; f.dispatchEvent(new Event('input')); })()`);
  await sleep(150);
  await key('Enter', 'Enter');
  await key('Enter', 'Enter');
  const find = await evaluate(`(() => { const c = document.querySelector('.match-count').textContent; const cur = document.querySelector('.log .ln.cur'); const log = document.querySelector('.log').getBoundingClientRect();
    const r = cur && cur.getBoundingClientRect(); return { c, n: document.querySelectorAll('.log .ln').length, cur: cur && cur.textContent, inView: !!r && r.top >= log.top - 1 && r.bottom <= log.bottom + 1 }; })()`);
  check('Find keeps every line, Enter steps to the next match ("2 of n"), the match is scrolled into view',
    /^2 of \d+$/.test(find.c) && find.n === shownBefore && /hum=42/.test(find.cur || '') && find.inView, JSON.stringify(find));
  await evaluate(`(() => { const f = document.querySelector('.mon-head input[type="search"]'); f.value = ''; f.dispatchEvent(new Event('input')); const m = document.querySelector('.q-mode'); m.value = 'filter'; m.dispatchEvent(new Event('change')); document.activeElement.blur(); })()`);

  // Copy / Mark appear beside the line under the pointer.
  const lineBox = await evaluate(`(() => { const ln = [...document.querySelectorAll('.log .ln')].at(-3); ln.scrollIntoView({ block: 'center' }); const r = ln.getBoundingClientRect(); return { x: r.x + 80, y: r.y + r.height / 2 }; })()`);
  await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lineBox.x, y: lineBox.y });
  const tools = await waitFor(`(() => { const t = document.querySelector('.line-tools'); return t && !t.hidden && getComputedStyle(t).visibility === 'visible'; })()`, 2000);
  check('Copy and Mark appear beside the line under the pointer', tools);

  // Contrast of the log's line kinds and the toolbar, in this theme.
  await evaluate(`window.__twinlet.ctx.serialView.setLayout({ mode: 'log' })`);
  const darkContrast = await evaluate(CONTRAST_JS);
  const low = (o) => Object.entries(o).filter(([, v]) => v < 4.5);
  check('serial text contrast is at least 4.5:1 (log kinds, times, status, menus)', Object.keys(darkContrast).length >= 6 && low(darkContrast).length === 0, JSON.stringify(darkContrast));

  // Plot: all series on one axis; the wheel zooms out; the choice is remembered for this adapter.
  await click('button[data-fk="mode:plot"]');
  const plotted = await waitFor(`document.querySelectorAll('.plot-svg polyline.pl').length >= 2`, 3000);
  const win0 = await evaluate(`document.querySelector('.plot-ctl .win')?.textContent`);
  const box = await evaluate(`(() => { const r = document.querySelector('.plot-svg').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await page('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: 120 });
  await sleep(250);
  const win1 = await evaluate(`document.querySelector('.plot-ctl .win')?.textContent`);
  const keys = await evaluate(`document.querySelectorAll('.legend .lg').length`);
  const plotContrast = await evaluate(CONTRAST_JS);
  check('Plot draws every series on one time axis with a legend; the wheel zooms out', plotted && keys >= 2 && win0 === 'Last 1 min' && win1 === 'Last 5 min', JSON.stringify({ keys, win0, win1 }));
  check('plot text contrast is at least 4.5:1', low(plotContrast).length === 0, JSON.stringify(plotContrast));
  const remembered = await evaluate(`Object.values(JSON.parse(localStorage.getItem('twinlet.serial.layout') || '{}')).some((l) => l.mode === 'plot' && l.plotWindow === 300000)`);
  check('the monitor layout is remembered per adapter', remembered);

  // Light theme: the same contrast checks, then the theme that was there before.
  const before = await evaluate(`JSON.stringify(window.__twinlet.store.state.theme)`);
  await evaluate(`window.__twinlet.store.notify('theme.changed', { theme: { mode: 'light', background: '#f5f5f0', surface: '#ebebe4', line: '#c8c8c0', foreground: '#2b2b2b', muted: '#6f6f6f', accent: '#c25d00', on_accent: '#ffffff', ok: '#2b2b2b', warn: '#c25d00', bad: '#c62828', series: ['#c25d00', '#00838f', '#8e24aa', '#2e7d32', '#ef6c00', '#1565c0'] } })`);
  await sleep(250);
  const lightPlot = await evaluate(CONTRAST_JS);
  await evaluate(`window.__twinlet.ctx.serialView.setLayout({ mode: 'log' })`);
  await sleep(200);
  const lightLog = await evaluate(CONTRAST_JS);
  await shot('03b-serial-light.png');
  if (before && before !== 'null' && before !== 'undefined') await evaluate(`window.__twinlet.store.notify('theme.changed', { theme: ${before} })`);
  check('light theme: serial text contrast is at least 4.5:1', low(lightPlot).length === 0 && low(lightLog).length === 0, JSON.stringify({ ...lightLog, ...Object.fromEntries(Object.entries(lightPlot).map(([k, v]) => [`plot ${k}`, v])) }));

  // Keyboard: a toolbar menu shows a focus ring; Esc closes it.
  await evaluate(`document.querySelector('summary[data-fk="menu:view"]').focus()`);
  await key(' ', 'Space');
  const menuOpened = await waitFor(`document.querySelector('details.menu[data-menu="view"]').open`, 1500);
  await key('Escape', 'Escape');
  const ring = await evaluate(`(() => { const s = document.querySelector('summary[data-fk="menu:view"]'); const cs = getComputedStyle(s); return { focused: document.activeElement === s, visible: s.matches(':focus-visible'), outline: cs.outlineStyle + ' ' + cs.outlineWidth, open: s.parentElement.open }; })()`);
  check('the More menu opens with Space, closes with Esc, and its button keeps a visible focus ring', menuOpened && ring.focused && !ring.open && ring.visible && ring.outline.startsWith('solid') && parseFloat(ring.outline.split(' ')[1]) >= 2, JSON.stringify(ring));
  await evaluate(`document.activeElement && document.activeElement.blur()`);

  // 1280×720: the toolbar is one row and the log keeps room to read.
  await page('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const small = await evaluate(`(() => { const h = document.querySelector('.mon-head').getBoundingClientRect().height; const l = document.querySelector('.log').clientHeight; return { head: Math.round(h), log: l }; })()`);
  await shot('03c-serial-1280x720.png');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  check('at 1280×720 the monitor toolbar is one row and the log is at least 150 px tall', small.head <= 36 && small.log >= 150, JSON.stringify(small));

  const writesAfter = await evaluate(`window.__twinlet.rpc.log.filter(e => e.method === 'serial.write').length`);
  check('none of this wrote to the port', writesAfter === writesBefore, `${writesBefore} → ${writesAfter}`);
}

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
  await click('#rail-add > summary');
  await waitFor(`document.getElementById('rail-add').open`, 1500);
  await click('[data-fk="add:sim.new"]');
  const prompted = await waitFor(`document.getElementById('dlg-prompt').open`, 3000);
  if (prompted) await click('#dlg-prompt button[type="submit"]');
  const listed = await waitFor(`document.querySelectorAll('#device-list li.row').length > 0`, 5000);
  const names = listed ? await evaluate(`[...document.querySelectorAll('#device-list li .name')].map(e => e.textContent)`) : [];
  check('device list renders (after New simulated device)', listed, names.join(', '));
  const inspected = listed && await waitFor(`document.querySelector('#inspector h2')?.textContent.length > 0`, 3000);
  check('inspector shows the selected device', inspected, inspected ? await evaluate(`document.querySelector('#inspector h2').textContent`) : '');
  await shot('02-devices.png');

  // 2b. the rail (11-studio-ia.md): one line per row that never unfolds; a click selects and opens the inspector;
  // Esc closes it; \\ collapses the rail to icons and back.
  const rowHead = `#device-list li.row .row-head`;
  const oneLine = await evaluate(`document.querySelectorAll('#device-list .row-detail').length === 0 && document.querySelector('${rowHead}')?.getAttribute('aria-expanded') === null`);
  await click(rowHead);
  const opened = await waitFor(`document.body.classList.contains('insp-open') && !!document.querySelector('#inspector [role="tab"]')`, 2000);
  await evaluate(`document.querySelector('${rowHead}').focus()`);
  await key('Escape', 'Escape');
  const closed = await waitFor(`!document.body.classList.contains('insp-open') && !window.__twinlet.store.state.selection`, 2000);
  await key('\\', 'Backslash');
  const mini = await waitFor(`document.body.classList.contains('rail-mini')`, 1500);
  await key('\\', 'Backslash');
  const back = await waitFor(`!document.body.classList.contains('rail-mini')`, 1500);
  check('rail rows are one line; a click opens the inspector, Esc closes it; \\ collapses the rail and brings it back', oneLine && opened && closed && mini && back, JSON.stringify({ oneLine, opened, closed, mini, back }));
  await evaluate(`document.activeElement && document.activeElement.blur()`);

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
  if (ports) await serialSecondPass();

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
  await click('#top-more > summary');
  await waitFor(`document.getElementById('top-more').open`, 1500);
  await click('#btn-settings');
  const settings = await waitFor(`document.getElementById('dlg-settings').open && !!document.getElementById('wifi-pass')`, 4000);
  const passType = settings ? await evaluate(`document.getElementById('wifi-pass').type`) : '';
  check('Settings opens; the Wi-Fi password field is a password field', settings && passType === 'password');
  await shot('06-settings.png');
  await key('Escape', 'Escape');
  await waitFor(`!document.getElementById('dlg-settings').open`, 2000);

  await thirdPass();
  await fourthPass();
  await fifthPass();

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
