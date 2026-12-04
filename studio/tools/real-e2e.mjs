// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Drives the studio served by a sandbox daemon (studio/tools/real-e2e.sh sets it up) and checks, against the real
// control API: a context shows its devices, "Add devices…" adds several (one without a position), × takes one out,
// a device's Contexts section adds it to a context, the map highlights the members; the Sketch drawer lists a sketch
// made from the command line, says where it runs and offers "Compile for esp32c6 / Flash to Bench board", and picks up
// a sketch created while it is open; every command of the cue-light board works from the inspector (button, text
// with a refusal and its suggestions, slider, switch) and an unplugged board gives a plain message with a next step;
// map snapshots of a 1 km context and of a device frame the whole region and its members.
// Screenshots go to --out as <tag>-real-*.png. Headless Chromium; nothing leaves 127.0.0.1.
//
//   node studio/tools/real-e2e.mjs --url 'http://127.0.0.1:N/?s=TOKEN' --out DIR --tag after3 --bench-pid PID

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, outsideOrigin, sleep } from './cdp.mjs';
import * as geo from '../map/geometry.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => { if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]); return acc; }, []));
const out = args.out || 'docs/qa/out/ui';
const tag = args.tag || 'after3';
mkdirSync(out, { recursive: true });
const origin = new URL(args.url).origin;
const bin = process.env.TWINLET_BIN || 'twinlet';
const cli = (...a) => JSON.parse(execFileSync(bin, [...a, '--json'], { encoding: 'utf8' }));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

const b = await launch({ chromium: args.chromium || 'chromium', width: 1440, height: 900 });
const ev = (x) => b.evaluate(x);
const shot = async (name) => { const f = join(out, `${tag}-real-${name}.png`); await b.shot(f); console.log(f); };
const status = (dev, cmd) => ev(`document.querySelector('[data-fk="cmd-status:${dev}:${cmd}"]')?.textContent || ''`);

try {
  await b.page('Page.navigate', { url: args.url });
  check('studio connects to the sandbox daemon', await b.waitFor(`window.__twinlet && window.__twinlet.store.state.conn === 'open' && window.__twinlet.store.state.devices.has('bench-board')`, 20000));
  await ev(`localStorage.setItem('twinlet.map', JSON.stringify({ style: 'theme', layers: { buildings: true, contexts: true, labels: true }, legend: false, hintSeen: true })); localStorage.setItem('twinlet.nav', JSON.stringify({ hintSeen: true }))`);
  // Place the simulated device inside the context so it is an "inside" member; bench-board stays unplaced.
  cli('device', 'place', '--params', JSON.stringify({ device_id: 'desk-climate', position: { lat: 54.9784, lon: -1.6177, height_m: 1 } }));
  await ev(`window.__twinlet.ctx.map.call('setCamera', { camera: { lat: 54.9784, lon: -1.6177, zoom: 17.5 }, animate: false })`);

  // ---- item 1: a context and its devices ----
  await ev(`window.__twinlet.ctx.select({ kind: 'context', id: 'bench' })`);
  await ev(`window.__twinlet.ctx.inspector.setTab('devices')`);
  const inside = await b.waitFor(`document.querySelectorAll('#inspector .member-list > li').length === 1 && /Desk climate/.test(document.getElementById('inspector').textContent)`, 8000);
  check('selecting a context lists its devices (a placed device inside the area counts)', inside, await ev(`document.querySelector('.members-section')?.textContent?.slice(0, 160)`));
  const lit = await b.waitFor(`document.querySelectorAll('.tw-device.tw-member').length >= 1`, 4000);
  check('the map highlights the members of the selected context', lit, await ev(`JSON.stringify({ member: document.querySelectorAll('.tw-device.tw-member').length, dimmed: document.querySelectorAll('.tw-device.tw-dimmed').length })`));
  // The context's figures arrive after the selection and push the actions down: wait for the inspector to settle.
  await b.waitFor(`document.querySelectorAll('#inspector .tile').length > 0`, 4000);
  // ... and for the inspector to have slid fully in (the body's columns ease; a busy SwiftShader frame can hold that up).
  await b.waitFor(`(() => { const r = document.getElementById('members-add')?.getBoundingClientRect(); return !!r && r.width > 0 && r.right <= innerWidth; })()`, 5000);
  await sleep(400);
  await b.click('#members-add');
  await b.waitFor(`document.getElementById('dlg-pick')?.open`, 3000);
  const offered = await ev(`[...document.querySelectorAll('#pick-list input[type=checkbox]')].map(i => i.value)`);
  await shot('context-picker');
  await ev(`(() => { const s = document.getElementById('pick-search'); s.value = 'bench'; s.dispatchEvent(new Event('input')); })()`);
  await sleep(100);
  await b.click('[data-fk="pick:bench-board"]');
  await b.click('#pick-submit');
  const added = await b.waitFor(`!document.getElementById('dlg-pick').open && document.querySelectorAll('#inspector .member-list > li').length === 2`, 6000);
  const shown = cli('context', 'show', '--context-id', 'bench');
  check('"Add devices…" offers devices not in it (also without a position) and adds the chosen ones', offered.includes('bench-board') && !offered.includes('desk-climate') && added && shown.devices.some((d) => d.device_id === 'bench-board' && d.via === 'assigned'),
    JSON.stringify({ offered, members: shown.devices }));
  await shot('context-members');
  await b.click('[data-fk="member-remove:bench:bench-board"]');
  const removed = await b.waitFor(`document.querySelectorAll('#inspector .member-list > li').length === 1`, 6000);
  check('× takes a device added by hand out of the context', removed && !cli('context', 'show', '--context-id', 'bench').devices.some((d) => d.device_id === 'bench-board'));

  // ---- item 1 (device side) and item 5: the bench board's inspector ----
  await ev(`window.__twinlet.ctx.select({ kind: 'device', id: 'bench-board' })`);
  await ev(`window.__twinlet.ctx.inspector.setTab('contexts')`);
  await b.waitFor(`!!document.getElementById('device-context-add')`, 4000);
  await b.click('#device-context-add');
  await b.waitFor(`document.getElementById('dlg-pick')?.open`, 3000);
  await b.click('[data-fk="pick:bench"]');
  await b.click('#pick-submit');
  const viaDevice = await b.waitFor(`!document.getElementById('dlg-pick').open && !!document.querySelector('[data-fk="ctx-open:bench"]')`, 6000);
  check('a device\'s Contexts tab adds it to a context', viaDevice && cli('context', 'show', '--context-id', 'bench').devices.some((d) => d.device_id === 'bench-board'));

  // ---- fourth pass: the primary actions strip against the board (Identify, the Cue chooser, Turn LED off/on) ----
  await b.waitFor(`!!document.querySelector('[data-fk="pa:bench-board:identify"]')`, 4000);
  const strip = await ev(`[...document.querySelectorAll('.actions-strip > button, .actions-strip > details > summary')].map((x) => x.textContent.trim())`);
  await b.click('[data-fk="pa:bench-board:identify"]');
  const paIdent = await b.waitFor(`/Done/.test(document.querySelector('[data-fk="strip-cmd-status:bench-board:identify"]')?.textContent || '')`, 6000);
  await b.click('[data-fk="pa-choose:bench-board:cue:summary"]');
  await b.waitFor(`document.querySelector('[data-fk="pa-choose:bench-board:cue"]').open`, 2000);
  await shot('primary-cue-chooser');
  await ev(`(() => { const i = document.querySelector('[data-fk="pa-other:bench-board:cue"]'); i.value = 'rainbow'; })()`);
  await b.click('[data-fk="pa-send:bench-board:cue"]');
  const paCue = await b.waitFor(`window.__twinlet.store.state.latest.get('bench-board')?.get('cue')?.value === 'rainbow'`, 6000);
  check('primary actions: Identify, the Cue chooser (Other… types one) and the LED toggle reach the board', strip[0] === 'Identify' && /^Cue/.test(strip[1]) && /^Turn LED (off|on)$/.test(strip[2]) && paIdent && paCue, JSON.stringify(strip));
  await ev(`window.__twinlet.ctx.inspector.setTab('commands')`);
  await b.waitFor(`!!document.querySelector('[data-fk="cmdrow:bench-board:cue"]')`, 3000);
  // The Commands tab: rows with a form are folded; unfold them to use the forms.
  await ev(`(() => { for (const n of ['cue', 'brightness']) document.querySelector('[data-fk="cmdrow:bench-board:' + n + '"]').open = true; })()`);

  await b.click('[data-fk="cmd:bench-board:identify"]');
  check('identify (no arguments) is sent and says it is done', await b.waitFor(`/Done/.test(document.querySelector('[data-fk="cmd-status:bench-board:identify"]')?.textContent || '')`, 6000), await status('bench-board', 'identify'));
  await ev(`(() => { const i = document.querySelector('[data-fk="arg:bench-board:cue:name"]'); i.value = 'aurora'; })()`);
  await b.click('[data-fk="cmdsend:bench-board:cue"]');
  const cueOk = await b.waitFor(`/Done/.test(document.querySelector('[data-fk="cmd-status:bench-board:cue"]')?.textContent || '')`, 6000);
  check('cue with a name (string argument) reaches the board', cueOk && await b.waitFor(`window.__twinlet.store.state.latest.get('bench-board')?.get('cue')?.value === 'aurora'`, 4000), await status('bench-board', 'cue'));
  await ev(`(() => { const i = document.querySelector('[data-fk="arg:bench-board:cue:name"]'); i.value = 'disco'; })()`);
  await b.click('[data-fk="cmdsend:bench-board:cue"]');
  const refused = await b.waitFor(`/said no/.test(document.querySelector('[data-fk="cmd-status:bench-board:cue"]')?.textContent || '')`, 6000);
  const chips = await ev(`[...document.querySelectorAll('[data-fk="cmd-status:bench-board:cue"] .cmd-sugg button')].map(b => b.textContent)`);
  await shot('command-refused');
  check('a refusal is shown in plain words with the values the board accepts as one-click suggestions', refused && chips.includes('breathe'), JSON.stringify({ text: await status('bench-board', 'cue'), chips }));
  await b.click('[data-fk="cmd-sugg:bench-board:cue:breathe"]');
  const sugg = await b.waitFor(`window.__twinlet.store.state.latest.get('bench-board')?.get('cue')?.value === 'breathe'`, 6000);
  check('a suggestion sends at once', sugg, sugg ? '' : JSON.stringify({ status: await status('bench-board', 'cue'), cue: await ev(`window.__twinlet.store.state.latest.get('bench-board')?.get('cue')?.value`), n: await ev(`document.querySelectorAll('[data-fk="cmd-sugg:bench-board:cue:breathe"]').length`) }));
  await ev(`(() => { const i = document.querySelector('[data-fk="arg:bench-board:brightness:percent"]'); i.value = '30'; i.dispatchEvent(new Event('input')); })()`);
  await b.click('[data-fk="cmdsend:bench-board:brightness"]');
  check('brightness (whole number, 0–100) is sent', await b.waitFor(`/Done/.test(document.querySelector('[data-fk="cmd-status:bench-board:brightness"]')?.textContent || '')`, 6000), await status('bench-board', 'brightness'));
  const ledBefore = await ev(`window.__twinlet.store.state.latest.get('bench-board')?.get('led')?.value`);
  await b.click('[data-fk="cmd:bench-board:led"]');
  const ledFlip = await b.waitFor(`window.__twinlet.store.state.latest.get('bench-board')?.get('led')?.value === ${!ledBefore}`, 6000);
  check('the led switch shows the board\'s state and flips it', ledFlip, await status('bench-board', 'led'));
  await shot('commands');

  // ---- item 4: the Sketch drawer ----
  await b.click('[data-fk="more:device:summary"]');
  await b.click('[data-fk="more-item:flash"]');
  const opened = await b.waitFor(`!document.getElementById('pane-sketch').hidden && /on Bench board|on bench-board/.test(document.querySelector('.sketch-list')?.textContent || '')`, 8000);
  const bar = await ev(`({ compile: document.getElementById('sk-compile')?.textContent, flash: document.getElementById('sk-flash')?.textContent, title: document.querySelector('.sk-title')?.textContent })`);
  check('the Sketch drawer lists the CLI-made sketch, built for esp32c6 and running on the bench board, and opens it', opened && /blink/.test(bar.title || '') && bar.compile === 'Compile for esp32c6' && /^Flash to Bench board|^Flash to bench-board/.test(bar.flash || ''), JSON.stringify(bar));
  await shot('sketch');
  cli('sketch', 'create', '--id', 'cue-light-2', '--template', 'blink-report');
  check('a sketch created from the command line while the drawer is open appears by itself', await b.waitFor(`/cue-light-2/.test(document.querySelector('.sketch-list')?.textContent || '')`, 9000));
  await ev(`window.__twinlet.ctx.drawer.close()`);

  // ---- item 5: the board goes away ----
  try { process.kill(Number(args['bench-pid'])); } catch { /* already gone */ }
  await b.waitFor(`window.__twinlet.store.state.devices.get('bench-board')?.status === 'offline'`, 30000);
  await b.click('[data-fk="cmd:bench-board:identify"]');
  const offline = await b.waitFor(`/not connected/.test(document.querySelector('[data-fk="cmd-status:bench-board:identify"]')?.textContent || '')`, 15000);
  check('an unplugged board gives a plain message with what to do next (no raw error)', offline && /USB cable/.test(await status('bench-board', 'identify')), await status('bench-board', 'identify'));
  await shot('command-offline');

  // ---- map_snapshot {"context_id"} / {"device_id"} frame the whole region (docs/qa/city-prompt-run.md item 3) ----
  // The bundled demo plus a 1 km context whose two members are far apart (one outside the circle), snapshotted by
  // the daemon's headless browser; every point of the outline and both members must project inside the picture
  // with the camera the snapshot reports (geometry.js screenPoint, which map-e2e checks against MapLibre).
  {
    const repo = fileURLToPath(new URL('../..', import.meta.url));
    cli('workspace', 'import', '--path', join(repo, 'demo'), '--mode', 'merge');
    cli('context', 'create', '--params', JSON.stringify({ id: 'city-centre', name: 'City centre', around: { lat: 54.9745, lon: -1.614, radius_m: 1000 }, auto_include: false,
      members: [{ device_id: 'uo-queen-victoria-rd' }, { device_id: 'uo-gateshead-hwy' }] }));
    const ctx = cli('context', 'show', '--context-id', 'city-centre');
    const devs = cli('device', 'list').devices;
    const pos = (id) => devs.find((d) => d.id === id).position;
    const view = { width: 1024, height: 640 };
    const inside = (cam, pts) => pts.filter((p) => { const s = geo.screenPoint(cam, view, p); return !s || s[0] < 0 || s[0] > view.width || s[1] < 0 || s[1] > view.height; });
    const snap = cli('map', 'snapshot', '--params', JSON.stringify({ context_id: 'city-centre', ...view }));
    const ring = (ctx.context || ctx).footprint.coordinates[0];
    const members = ['uo-queen-victoria-rd', 'uo-gateshead-hwy'].map((id) => [pos(id).lon, pos(id).lat]);
    const outside = snap.camera ? inside(snap.camera, [...ring, ...members]) : ['no camera'];
    check('map_snapshot of a 1 km context shows its whole outline and both members (not street level)',
      outside.length === 0 && snap.camera.zoom < 15.5 && snap.camera.pitch > 30, `${JSON.stringify(snap.camera)} outside: ${outside.length}`);
    copyFileSync(snap.path, join(out, `${tag}-real-snapshot-context.png`));
    const dsnap = cli('map', 'snapshot', '--params', JSON.stringify({ device_id: 'uo-bigg-market', ...view }));
    const at = geo.screenPoint(dsnap.camera, view, [pos('uo-bigg-market').lon, pos('uo-bigg-market').lat]);
    check('map_snapshot of a device puts it in the middle with its street around it',
      at && Math.abs(at[0] - view.width / 2) < 60 && Math.abs(at[1] - view.height / 2) < 60 && dsnap.camera.zoom > 15 && dsnap.camera.zoom < 18.6, `${JSON.stringify(dsnap.camera)} at ${at}`);
    copyFileSync(dsnap.path, join(out, `${tag}-real-snapshot-device.png`));
  }

  check('no request left 127.0.0.1', outsideOrigin(b.requests, origin).length === 0, JSON.stringify(outsideOrigin(b.requests, origin)));
  check('no uncaught errors in the page', b.errors.filter((e) => !/404/.test(String(e))).length === 0, b.errors.slice(0, 3).join(' / '));
} catch (err) {
  console.error('real-e2e error:', err);
  results.push({ name: 'driver', ok: false, detail: String(err) });
  try { await shot('99-error'); } catch { /* gone */ }
} finally {
  await b.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`real-e2e: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
