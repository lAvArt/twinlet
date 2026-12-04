// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Drives the device manager in the studio served by a sandbox daemon (studio/tools/devices-e2e.sh sets it up) and
// checks it against the real control API: D, the rail button and the Workspace menu open it; search, chips and sort
// narrow and order the table; the Pending board is approved through the approval sheet; Tags… on checked rows
// changes each device; Settings saves name, report interval and baud rate of a USB board (on a port that does not
// exist: nothing is opened) and a simulator's interval; the wizard adds a simulator and a Raspberry Pi over SSH (a
// stub ssh); History lists events; Export writes no secrets; Esc goes back to the map. Then the screenshots: dark and
// light at 1280x720, 1600x1000 and 150 % (2560x1600 screen), plus the wizard, the board picker and the bulk bar.
// Headless Chromium; nothing leaves 127.0.0.1.
//
//   node studio/tools/devices-e2e.mjs --url 'http://127.0.0.1:N/?s=TOKEN' --out DIR --tag after9 [--only checks|shots]

import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch, outsideOrigin, sleep } from './cdp.mjs';
import { fixtureThemes } from './omarchy-theme.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => { if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]); return acc; }, []));
const out = args.out || 'docs/qa/out/ui';
const tag = args.tag || 'after9';
const only = args.only || '';
mkdirSync(out, { recursive: true });
const origin = new URL(args.url).origin;
const bin = process.env.TWINLET_BIN || 'twinlet';
const cli = (...a) => JSON.parse(execFileSync(bin, [...a, '--json'], { encoding: 'utf8' }));
const devShow = (id) => { const r = cli('device', 'show', '--device-id', id); return r.device || r; };
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const themes = fixtureThemes();

const b = await launch({ chromium: args.chromium || 'chromium', width: 1600, height: 1000 });
const ev = (x) => b.evaluate(x);
const S = (fk) => `[data-fk=${JSON.stringify(fk)}]`;
const shot = async (name) => { await ev(`for (const t of document.querySelectorAll('.toast')) t.remove()`); const f = join(out, `${tag}-devices-${name}.png`); await b.shot(f); console.log(f); };
const size = async (w, h, scale = 1) => { await b.page('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile: false }); await sleep(450); };
const has = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
const text = (sel) => ev(`document.querySelector(${JSON.stringify(sel)})?.textContent || ''`);
const typeInto = (sel, value, type = 'input') => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event(${JSON.stringify(type)}, { bubbles: true })); return true; })()`);
const rows = () => ev(`[...document.querySelectorAll('#devmgr .mgr-row[data-id]')].map((r) => r.dataset.id)`);
const prompt = async (values) => {
  await b.waitFor(`document.getElementById('dlg-prompt')?.open`, 4000);
  for (const [k, v] of Object.entries(values)) await typeInto(`#prompt-${k}`, v, k === 'keep' ? 'change' : 'input');
  await b.click('#dlg-prompt button[type=submit]');
};
// The approval sheet, when the daemon asks for one (the studio's own calls in this sandbox may not need it).
const approveSheet = async () => {
  if (!(await b.waitFor(`document.getElementById('approval-sheet')?.open`, 2500))) return null;
  await b.waitFor(`!document.getElementById('approval-approve').disabled`, 4000);
  await b.click('#approval-approve');
  return b.waitFor(`!document.getElementById('approval-sheet').open`, 4000);
};
const closeAll = () => ev(`(() => { for (const t of document.querySelectorAll('.toast')) t.remove(); for (const d of document.querySelectorAll('dialog[open]')) d.close(); for (const m of document.querySelectorAll('details.menu[open]')) m.removeAttribute('open'); })()`);
const FAKE_PORTS = [
  { port: '/dev/ttyACM0', state: 'closed', access: 'ok', usb: { vid: '303a', pid: '1001', serial: 'F4:12:FA:00:11:22', by_id: '/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_F4:12:FA:00:11:22-if00' }, chip: 'Espressif built-in USB', candidates: [{ fqbn: 'esp32:esp32:esp32s3', name: 'ESP32S3 Dev Module' }, { fqbn: 'esp32:esp32:esp32c3', name: 'ESP32C3 Dev Module' }, { fqbn: 'esp32:esp32:esp32c6', name: 'ESP32C6 Dev Module' }] },
  { port: '/dev/ttyUSB0', state: 'closed', access: 'denied', usb: { vid: '1a86', pid: '7523' }, chip: 'CH340', candidates: [{ fqbn: 'arduino:avr:nano', name: 'Arduino Nano' }] },
  { port: '/dev/ttyACM1', state: 'closed', access: 'ok', usb: { vid: '2341', pid: '0043' }, product: 'Arduino Uno', candidates: [{ fqbn: 'arduino:avr:uno', name: 'Arduino Uno' }] },
];
// Pretend ports for the pictures only (the store, not the daemon): no real port is ever listed, opened or chosen.
const fakePorts = () => ev(`window.__twinlet.store.update(['ports'], (st) => { st.ports = new Map(${JSON.stringify(FAKE_PORTS)}.map((p) => [p.port, p])); })`);

try {
  await b.page('Page.navigate', { url: args.url });
  check('studio connects to the sandbox daemon', await b.waitFor(`window.__twinlet && window.__twinlet.store.state.conn === 'open' && [...window.__twinlet.store.state.devices.values()].some((d) => d.status === 'pending') && window.__twinlet.store.state.devices.has('bench-uno')`, 20000));
  // The pending board's id is the one the daemon gives it (from its hello); it gets "garden-esp" when approved.
  const pid = await ev(`[...window.__twinlet.store.state.devices.values()].find((d) => d.status === 'pending').id`);
  await ev(`localStorage.setItem('twinlet.map', JSON.stringify({ style: 'theme', layers: { buildings: true, contexts: true, labels: true }, legend: false, hintSeen: true })); localStorage.setItem('twinlet.nav', JSON.stringify({ hintSeen: true }))`);
  await ev(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes.dark)} })`);
  await sleep(1200);
  const total = await ev(`window.__twinlet.store.state.devices.size`);

  if (only !== 'shots') {
    // ---- open it three ways ----
    await ev(`document.activeElement?.blur?.()`);
    await b.key('d', 'KeyD');
    const byKey = await b.waitFor(`document.body.classList.contains('mgr-open') && !document.getElementById('devmgr').hidden`, 3000);
    const n = (await rows()).length;
    check('D opens the device manager over the map, with one row per device', byKey && n === total, `${n} rows of ${total}`);
    check('the map, the rail and the inspector are inert under it', await ev(`['sidebar', 'stage', 'inspector'].every((id) => document.getElementById(id).inert)`));
    await b.key('Escape', 'Escape');
    check('Esc goes back to the map', await b.waitFor(`!document.body.classList.contains('mgr-open')`, 2000));
    // The rail head's own button shows from a 300 px rail; narrower it is the + menu's "Manage devices".
    const wide = await ev(`document.getElementById('rail-manage').getBoundingClientRect().width > 0`);
    if (wide) await b.click('#rail-manage');
    else { await b.click('#rail-add > summary'); await b.click(S('add:devices.manage')); }
    const byRail = await b.waitFor(`document.body.classList.contains('mgr-open')`, 2000);
    await ev(`window.__twinlet.ctx.devmgr.hide()`);
    await b.click('#ws-menu > summary');
    await b.click(S('ws:devices'));
    const byMenu = await b.waitFor(`document.body.classList.contains('mgr-open')`, 2000);
    const inPalette = await ev(`window.__twinlet.ctx.actions.list().some((a) => a.id === 'devices.manage' && a.key === 'D')`);
    check('the rail head (Manage, or + ▸ Manage devices on a narrow rail), the Workspace menu and the palette open it too', byRail && byMenu && inPalette, wide ? 'rail button' : '+ menu');

    // ---- search, chips, sort ----
    await typeInto(`#devmgr ${S('mgr-search')}`, 'Desk');
    await sleep(300);
    const found = await rows();
    check('search narrows the table', found.includes('desk-climate') && found.length < total, JSON.stringify(found));
    await typeInto(`#devmgr ${S('mgr-search')}`, '');
    await sleep(300);
    await b.click(S('mgr-chip:pending'));
    const pend = await rows();
    check('the Pending chip shows the board waiting for approval', pend.length === 1 && pend[0] === pid, JSON.stringify(pend));
    await b.click(S('mgr-chip:all'));
    await b.click(S('mgr-origin:sim'));
    const sims = await rows();
    const simsOk = await ev(`${JSON.stringify(sims)}.every((id) => window.__twinlet.store.state.devices.get(id)?.simulated)`);
    check('Simulated shows only simulators', sims.length > 0 && simsOk, `${sims.length}`);
    await b.click(S('mgr-origin:sim'));
    await b.click(S('mgr-sort:name'));
    const asc = await rows();
    await b.click(S('mgr-sort:name'));
    const desc = await rows();
    check('a column header sorts, a second click reverses', JSON.stringify([...asc].reverse()) === JSON.stringify(desc) && asc.length === total);
    await b.click(S('mgr-sort:status'));

    // ---- keyboard ----
    const order = await rows();
    await b.click(`${S(`mgr-row:r:${order[0]}`)} .c-name`);
    await b.waitFor(`document.getElementById('mgr-detail')?.dataset.subject === ${JSON.stringify(order[0])}`, 2000);
    await ev(`document.querySelector('${S(`mgr-row:r:${order[0]}`)}').focus()`);
    await b.key('ArrowDown', 'ArrowDown');
    await sleep(400);
    const moved = await ev(`document.getElementById('mgr-detail').dataset.subject`);
    const focused = await ev(`document.activeElement?.dataset?.id`);
    check('↓ moves to the next row (focus and detail follow)', moved === order[1] && focused === order[1], `${order[0]} → ${moved} (focus ${focused})`);
    await b.key(' ', 'Space');
    await sleep(100);
    check('Space checks the row (the bulk bar appears)', await ev(`window.__twinlet.ctx.devmgr.state().checked.length === 1 && !document.querySelector('#devmgr .mgr-bulk').hidden`));
    await ev(`window.__twinlet.ctx.devmgr.check([])`);

    // ---- pending: approve through the approval sheet ----
    await b.click(S(`mgr-approve:${pid}`));
    await prompt({ name: 'Garden ESP' });
    const sheet = await approveSheet();
    const approved = await b.waitFor(`![...window.__twinlet.store.state.devices.values()].some((d) => d.status === 'pending')`, 6000);
    let shown = null;
    try { shown = cli('device', 'list').devices.find((d) => d.name === 'Garden ESP'); } catch { /* not stored */ }
    check('Approve… on a pending board asks for its name, then goes through the approval path (device.approve)', sheet !== false && approved && shown?.name === 'Garden ESP', JSON.stringify({ sheet, status: shown?.status, name: shown?.name }));

    // ---- bulk tags ----
    await ev(`window.__twinlet.ctx.devmgr.check(['desk-climate', 'bench-uno'])`);
    await b.click(S('mgr-bulk-tags'));
    await prompt({ add: 'e2e, lab' });
    const tagged = await b.waitFor(`['desk-climate', 'bench-uno'].every((id) => (window.__twinlet.store.state.devices.get(id)?.tags || []).includes('lab'))`, 5000);
    check('Tags… adds tags to every checked device (device.update)', tagged && devShow('bench-uno').tags.includes('e2e') && devShow('bench-uno').tags.includes('bench'), JSON.stringify(devShow('bench-uno').tags));
    await ev(`window.__twinlet.ctx.devmgr.check([])`);

    // ---- settings of a USB board (the port does not exist: nothing is opened) ----
    await ev(`window.__twinlet.ctx.devmgr.show({ device: 'bench-uno', tab: 'settings' })`);
    await b.waitFor(`!!document.querySelector('${S('set-name-bench-uno')}')`, 3000);
    check('a board whose port is not plugged in says so', /not plugged in/.test(await text('#mgr-detail')));
    await typeInto(S('set-name-bench-uno'), '');
    await sleep(100);
    const err = await text('#mgr-detail .field-err');
    const saveOff = await ev(`document.querySelector('${S('set-save:bench-uno')}').disabled`);
    check('an empty name says what is wrong in words and keeps Save off', /name is needed/i.test(err) && saveOff, err);
    await typeInto(S('set-name-bench-uno'), 'Bench Uno R3');
    await b.click(S('set-interval:bench-uno:10000'));
    await typeInto(S('set-baud-bench-uno'), '57600', 'change');
    await sleep(100);
    const dirty = await text('#mgr-detail .dirty');
    const hit = await ev(`(() => { const e = document.querySelector('${S('set-save:bench-uno')}'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e; })()`);
    check('nothing (a toast) covers the Save button', hit);
    await b.click(S('set-save:bench-uno'));
    const saved = await b.waitFor(`window.__twinlet.store.state.devices.get('bench-uno')?.name === 'Bench Uno R3'`, 5000);
    const status = await text('#mgr-detail .set-status');
    const uno = devShow('bench-uno');
    check('Settings saves name, report interval and baud rate (device.update), with a count of unsaved changes first', saved && /3 unsaved/.test(dirty) && uno.interval_ms === 10000 && uno.transport.baud === 57600 && uno.transport.port === '/dev/twinlet-e2e-none',
      JSON.stringify({ dirty, status, name: uno.name, interval: uno.interval_ms, transport: uno.transport }));
    await typeInto(S('set-baud-bench-uno'), 'custom', 'change');
    await sleep(100);
    await typeInto(S('set-baud-n:bench-uno'), '12');
    await sleep(100);
    check('a custom baud rate out of range is refused in words', /300 to 4 000 000/.test(await text('#mgr-detail')) && await ev(`document.querySelector('${S('set-save:bench-uno')}').disabled`));
    await b.click(S('set-revert:bench-uno'));
    check('Revert goes back to the saved values', await b.waitFor(`window.__twinlet.ctx.devmgr.settings.dirty('bench-uno') === 0`, 2000));

    // ---- settings of a simulator ----
    await ev(`window.__twinlet.ctx.devmgr.show({ device: 'desk-climate', tab: 'settings' })`);
    await b.waitFor(`!!document.querySelector('${S('set-sim-int:desk-climate')}')`, 3000);
    await typeInto(S('set-sim-int:desk-climate'), '2000');
    await b.click(S('set-save:desk-climate'));
    await sleep(800);
    const sim = cli('sim', 'list').sims.find((x) => x.spec?.id === 'desk-climate' || x.device_id === 'desk-climate') || {};
    const spec = sim.spec || {};
    check('a simulator\'s interval is saved through sim.update', spec.interval_ms === 2000, JSON.stringify({ interval: spec.interval_ms }));

    // ---- history ----
    await b.click(S('mgr-tab:history'));
    const hist = await b.waitFor(`/Last events/.test(document.getElementById('mgr-detail').textContent)`, 4000);
    check('History lists the last events and log lines of the device', hist, (await text("#mgr-panel")).slice(0, 300));

    // ---- export ----
    await ev(`window.__twinlet.ctx.devmgr.check(['bench-uno', ${JSON.stringify(shown?.id || pid)}, 'desk-climate'])`);
    await b.click(S('mgr-bulk-export'));
    const dl = await ev(`window.__twinlet.ctx.devmgr.lastDownload`);
    const parsed = JSON.parse(dl?.text || '{}');
    check('Export writes the settings of the checked devices as JSON without keys or secrets', parsed.devices?.length === 3 && !/key|secret|token|password/i.test(JSON.stringify(parsed).replace(/"key"\s*:\s*"[^"]*"/g, '')), dl?.name);
    await ev(`window.__twinlet.ctx.devmgr.check([])`);

    // ---- the wizard: a simulator, then a Raspberry Pi over SSH ----
    await b.click(S('mgr-add'));
    await b.waitFor(`document.getElementById('dlg-wizard')?.open`, 2000);
    await b.click(S('wz-kind:sim'));
    await b.click(S('wz-preset:door'));
    await b.click(S('wz-next'));
    await typeInto(S('wz-name'), 'Shed door');
    await b.click(S('wz-next'));
    await b.click(S('wz-finish'));
    const simAdded = await b.waitFor(`window.__twinlet.store.state.devices.has('shed-door') && !document.getElementById('dlg-wizard').open`, 6000);
    check('the wizard adds a simulator (sim.create) and shows it in the detail', simAdded && await b.waitFor(`document.getElementById('mgr-detail').dataset.subject === 'shed-door'`, 2000));
    await b.click(S('mgr-add'));
    await b.waitFor(`document.getElementById('dlg-wizard')?.open`, 2000);
    await b.click(S('wz-kind:ssh'));
    await typeInto(S('wz-target'), 'pi@nowhere');
    await b.click(S('wz-ssh-check'));
    const bad = await b.waitFor(`/Could not connect/.test(document.getElementById('dlg-wizard').textContent)`, 8000);
    await typeInto(S('wz-target'), 'pi@bench-pi');
    await b.click(S('wz-ssh-check'));
    const good = await b.waitFor(`/Python 3\\.11\\.2 · aarch64/.test(document.getElementById('dlg-wizard').textContent)`, 8000);
    check('the SSH check says in words when a Pi cannot be reached, and what it found when it can', bad && good);
    await b.click(S('wz-next'));
    await b.click(S('wz-next'));
    await b.click(S('wz-finish'));
    const piAdded = await b.waitFor(`window.__twinlet.store.state.devices.has('bench-pi')`, 6000);
    const pi = piAdded ? devShow('bench-pi') : {};
    check('the wizard adds a Raspberry Pi (device.add linux over ssh)', pi.kind === 'linux' && pi.transport?.type === 'ssh' && pi.transport?.target === 'pi@bench-pi', JSON.stringify(pi.transport));

    // ---- remove with confirm (keeps history: Forget) ----
    await ev(`window.__twinlet.ctx.devmgr.check(['shed-door'])`);
    await b.click(S('mgr-bulk-remove'));
    await prompt({ keep: 'no' });
    await approveSheet();
    const gone = await b.waitFor(`!window.__twinlet.store.state.devices.has('shed-door')`, 6000);
    check('Remove… on checked rows asks first and removes them', gone && !cli('device', 'list').devices.some((d) => d.id === 'shed-door'));

    await b.key('Escape', 'Escape');
    await b.key('Escape', 'Escape');
    check('Esc leaves the manager; the map is back', await b.waitFor(`!document.body.classList.contains('mgr-open') && !document.getElementById('stage').inert`, 3000));
  }

  if (only !== 'checks') {
    // ---- screenshots ----
    const sizes = [[1280, 720, 1], [1600, 1000, 1], [1707, 1067, 1.5]];
    const label = ([w, h, s]) => (s === 1 ? `${w}x${h}` : '2560x1600@150');
    for (const theme of ['dark', 'light']) {
      await ev(`window.__twinlet.store.notify('theme.changed', { theme: ${JSON.stringify(themes[theme])} })`);
      await sleep(400);
      for (const sz of sizes) {
        await size(...sz);
        await closeAll();
        await ev(`window.__twinlet.ctx.devmgr.setView({ q: '', status: 'all', origin: 'all', kinds: [], contexts: [], families: [], group: 'none', sort: 'status', dir: 'asc' })`);
        await ev(`window.__twinlet.ctx.devmgr.show({ device: 'bench-uno', tab: 'settings' })`);
        await sleep(500);
        await ev(`document.querySelector('#devmgr .mgr-scroll').scrollTop = 0; document.getElementById('mgr-detail').scrollTop = 0`);
        await shot(`${theme}-settings-${label(sz)}`);
        const m = await ev(`({ hscroll: document.documentElement.scrollWidth > innerWidth + 1, over: [...document.querySelectorAll('#devmgr *')].filter((e) => { if (e.getBoundingClientRect().right <= innerWidth + 1) return false; for (let a = e.parentElement; a && a.id !== 'devmgr'; a = a.parentElement) if (getComputedStyle(a).overflowX !== 'visible') return false; return true; }).map((e) => e.className || e.tagName).slice(0, 5) })`);
        const tabs = await ev(`(() => { const l = document.querySelector('#mgr-detail .insp-tabs'); return l.scrollWidth <= l.clientWidth + 1; })()`);
        const cols = await ev(`(() => { const s = document.querySelector('#devmgr .mgr-scroll'); return s.scrollWidth <= s.clientWidth + 1; })()`);
        check(`${theme} ${label(sz)}: no horizontal scroll (page, table, detail tabs); nothing past the window edge`, !m.hscroll && !m.over.length && tabs && cols, JSON.stringify({ ...m, tabs, cols }));
      }
      await size(1600, 1000);
      await ev(`window.__twinlet.ctx.devmgr.show({ device: 'desk-climate', tab: 'settings' })`);
      await sleep(400);
      await shot(`${theme}-sim-settings`);
      await ev(`window.__twinlet.ctx.devmgr.show({ device: 'bench-pi', tab: 'settings' })`);
      await sleep(400);
      await shot(`${theme}-ssh-settings`);
      await ev(`window.__twinlet.ctx.devmgr.show({ device: 'bench-uno', tab: 'history' })`);
      await sleep(900);
      await shot(`${theme}-history`);
      await ev(`window.__twinlet.ctx.devmgr.setView({ group: 'kind' })`);
      await ev(`window.__twinlet.ctx.devmgr.check(['desk-climate', 'bench-uno', 'bench-pi'])`);
      await sleep(300);
      await shot(`${theme}-grouped-bulk`);
      await ev(`window.__twinlet.ctx.devmgr.check([])`);
      await ev(`window.__twinlet.ctx.devmgr.setView({ group: 'none' })`);
      await fakePorts();
      await closeAll();
      await ev(`window.__twinlet.ctx.addWizard.open('usb')`);
      await sleep(600);
      await fakePorts(); // after the wizard's own "look again"
      await ev(`window.__twinlet.ctx.addWizard.paint(); for (const t of document.querySelectorAll('.toast')) t.remove()`);
      await sleep(200);
      await shot(`${theme}-wizard-usb`);
      await ev(`document.querySelector('${S('wz-kind:lan')}').click()`);
      await sleep(200);
      await shot(`${theme}-wizard-lan`);
      await closeAll();
      await ev(`window.__twinlet.ctx.devmgr.show({ device: 'bench-uno', tab: 'settings' })`);
      await sleep(300);
      await fakePorts();
      // The board picker for a port shared by several ESP32 chips (the pretend ACM0; nothing is opened).
      await ev(`(async () => { const { openBoardPicker } = await import('./ui/boardpick.js'); window.__bp = openBoardPicker(window.__twinlet.ctx, { catalogue: window.__twinlet.ctx.boardCatalogue?.() || null, port: window.__twinlet.store.state.ports.get('/dev/ttyACM0'), current: '' }); return true; })()`);
      await sleep(500);
      await ev(`for (const t of document.querySelectorAll('.toast')) t.remove()`);
      await shot(`${theme}-board-picker`);
      await closeAll();
    }
    await ev(`window.__twinlet.ctx.devmgr.hide()`);
  }

  check('no request left 127.0.0.1', outsideOrigin(b.requests, origin).length === 0, JSON.stringify(outsideOrigin(b.requests, origin)));
  check('no uncaught errors in the page', b.errors.filter((e) => !/404/.test(String(e))).length === 0, b.errors.slice(0, 3).join(' / '));
} catch (err) {
  console.error('devices-e2e error:', err);
  results.push({ name: 'driver', ok: false, detail: String(err) });
  try { await shot('99-error'); } catch { /* gone */ }
} finally {
  await b.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`devices-e2e: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
