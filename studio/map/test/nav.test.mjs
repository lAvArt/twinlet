// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_NAV_PREFS, INERTIA, KEYS, ORBIT_DEG_PER_PX, PITCH_MAX, WHEEL, attachNavigation, clampPitch, classifyTwoFinger, classifyWheel,
  createWheelState, dragAction, dragReason, glides, impulseFor, inertiaStep, keyIntent, otherMode, readNavPrefs, releaseVelocity,
  twoFingerChange, twoFingerStart, wheelIntent, wheelPixels, wrapBearing,
} from '../nav.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const wheel = (o) => ({ deltaMode: 0, deltaX: 0, deltaY: 0, ctrlKey: false, shiftKey: false, altKey: false, ...o });

// A run of wheel events, `gap` ms apart, through one detector; returns every verdict.
function run(events, gap = 16, state = createWheelState(), t0 = 1000) {
  return events.map((e, i) => classifyWheel(state, wheel(e), t0 + i * gap));
}

test('modes, bearing wrap and the pitch clamp', () => {
  assert.equal(otherMode('pan'), 'orbit');
  assert.equal(otherMode('orbit'), 'pan');
  assert.equal(wrapBearing(190), -170);
  assert.equal(wrapBearing(-180), 180);
  assert.equal(wrapBearing(540), 180);
  assert.equal(wrapBearing(-725), -5);
  assert.equal(clampPitch(-4), 0);
  assert.equal(clampPitch(85), PITCH_MAX);
  assert.equal(PITCH_MAX, 70);
});

test('preferences: defaults, junk and the two choices', () => {
  assert.deepEqual(readNavPrefs(''), { ...DEFAULT_NAV_PREFS });
  assert.deepEqual(readNavPrefs('{nope'), readNavPrefs(''));
  assert.deepEqual(readNavPrefs(JSON.stringify({ mode: 'orbit', touchpad: 'zoom', hintSeen: true })), { mode: 'orbit', touchpad: 'zoom', hintSeen: true });
  assert.deepEqual(readNavPrefs(JSON.stringify({ mode: 'spin', touchpad: 'fly', hintSeen: 'yes' })), { ...DEFAULT_NAV_PREFS });
});

test('a drag: the mode decides, Shift swaps, right/middle/Ctrl always turn, no orbit in the plan view', () => {
  assert.equal(dragAction({ button: 0 }, 'pan'), 'pan');
  assert.equal(dragAction({ button: 0 }, 'orbit'), 'orbit');
  assert.equal(dragAction({ button: 0, shiftKey: true }, 'pan'), 'orbit');
  assert.equal(dragAction({ button: 0, shiftKey: true }, 'orbit'), 'pan');
  assert.equal(dragAction({ button: 2 }, 'pan'), 'orbit');
  assert.equal(dragAction({ button: 2 }, 'orbit'), 'orbit');
  assert.equal(dragAction({ button: 1 }, 'pan'), 'orbit');
  assert.equal(dragAction({ button: 0, ctrlKey: true }, 'pan'), 'orbit');
  assert.equal(dragAction({ button: 0, metaKey: true }, 'pan'), 'orbit');
  for (const e of [{ button: 2 }, { button: 0, shiftKey: true }, { button: 0, ctrlKey: true }]) assert.equal(dragAction(e, 'orbit', false), 'pan');
  assert.equal(dragReason({ button: 2 }), 'right_button');
  assert.equal(dragReason({ button: 0, shiftKey: true }), 'shift');
  assert.equal(dragReason({ button: 0 }, false), 'no_orbit');
});

test('wheel deltas in pixels whatever the unit', () => {
  assert.deepEqual(wheelPixels(wheel({ deltaY: 3, deltaMode: 1 })), { dx: 0, dy: 3 * WHEEL.linePx });
  assert.deepEqual(wheelPixels(wheel({ deltaY: -1, deltaMode: 2 })), { dx: 0, dy: -WHEEL.pagePx });
  assert.deepEqual(wheelPixels(wheel({ deltaX: 2.5, deltaY: 4 })), { dx: 2.5, dy: 4 });
});

test('a mouse wheel: whole notches of 100 or 120 px, legacy wheelDeltaY, lines', () => {
  for (const dy of [100, -100, 120, 53, -240]) assert.equal(run([{ deltaY: dy }])[0].device, 'mouse', String(dy));
  assert.equal(run([{ deltaY: 66.7, wheelDeltaY: -120 }])[0].device, 'mouse', 'a notch scaled by the display factor');
  assert.equal(run([{ deltaY: 3, deltaMode: 1 }])[0].reason, 'lines');
  // A spinning wheel: one gesture of notches, all of them a mouse.
  assert.ok(run([{ deltaY: 100 }, { deltaY: 100 }, { deltaY: 200 }], 40).every((v) => v.device === 'mouse'));
});

test('a touchpad: small or fractional pixels, a sideways component, a fast stream that keeps its verdict', () => {
  assert.equal(run([{ deltaY: 3.2 }])[0].device, 'touchpad');
  assert.equal(run([{ deltaY: 3.2 }])[0].reason, 'fraction');
  assert.equal(run([{ deltaY: 4 }])[0].reason, 'small');
  assert.equal(run([{ deltaX: 6, deltaY: 30 }])[0].reason, 'sideways');
  assert.equal(run([{ deltaY: 22.75 }])[0].device, 'touchpad');
  // A swipe that speeds up to whole 60 px steps stays a touchpad pan (it began small, 16 ms apart).
  const swipe = run([{ deltaY: 2.5 }, { deltaY: 9.1 }, { deltaY: 31.4 }, { deltaY: 60 }, { deltaY: 100 }]);
  assert.ok(swipe.every((v) => v.device === 'touchpad'), JSON.stringify(swipe));
  assert.equal(swipe[4].reason, 'same_gesture');
  // After a pause, a new gesture is judged afresh.
  const state = createWheelState();
  run([{ deltaY: 3.3 }], 16, state, 1000);
  assert.equal(run([{ deltaY: 120 }], 16, state, 3000)[0].device, 'mouse');
});

test('Ctrl: a touchpad pinch (small, fractional) or Ctrl + a wheel notch; both zoom', () => {
  const pinch = run([{ deltaY: -3.7, ctrlKey: true }])[0];
  assert.equal(pinch.device, 'touchpad');
  assert.equal(pinch.pinch, true);
  assert.equal(pinch.reason, 'pinch');
  const ctrlWheel = run([{ deltaY: 100, ctrlKey: true }])[0];
  assert.equal(ctrlWheel.device, 'mouse');
  assert.equal(ctrlWheel.pinch, false);
  const zoomIn = wheelIntent(pinch, {}, {});
  assert.equal(zoomIn.action, 'zoom');
  near(zoomIn.dz, 3.7 * WHEEL.pinchZoomPerPx);
  const out = wheelIntent(ctrlWheel, {}, {});
  assert.equal(out.action, 'zoom');
  assert.ok(out.dz < 0);
  // A pinch in the middle of a pan does not change what the pan is.
  const state = createWheelState();
  const seq = run([{ deltaY: 2.1 }, { deltaY: -1.5, ctrlKey: true }, { deltaY: 2.4 }], 16, state);
  assert.deepEqual(seq.map((v) => v.device), ['touchpad', 'touchpad', 'touchpad']);
});

test('what a wheel event does: mouse zooms, touchpad pans (or zooms by choice), Shift/Alt turn and tilt', () => {
  const mouse = { device: 'mouse', ctrl: false, pinch: false, dx: 0, dy: 100 };
  const m = wheelIntent(mouse, {}, {});
  assert.equal(m.action, 'zoom');
  near(m.dz, -0.5);
  near(wheelIntent({ ...mouse, dy: 10 }, {}, {}).dz, -WHEEL.mouseZoomMinStep, 1e-9);
  near(wheelIntent({ ...mouse, dy: -5000 }, {}, {}).dz, WHEEL.zoomMaxStep, 1e-9);
  // Chromium turns Shift+wheel sideways: Shift+wheel turns; Alt+wheel tilts.
  const turn = wheelIntent({ ...mouse, dx: 100, dy: 0 }, { shiftKey: true }, {});
  assert.equal(turn.action, 'orbit');
  near(turn.bearing, 100 * WHEEL.mouseOrbit.bearing);
  const tilt = wheelIntent(mouse, { altKey: true }, {});
  near(tilt.pitch, -100 * WHEEL.mouseOrbit.pitch);
  assert.equal(wheelIntent(mouse, { shiftKey: true }, {}, false).action, 'none', 'no orbit in the plan view');

  const pad = { device: 'touchpad', ctrl: false, pinch: false, dx: -4, dy: 3.2 };
  assert.deepEqual(wheelIntent(pad, {}, { touchpad: 'pan' }), { action: 'pan', dx: -4, dy: 3.2 });
  assert.deepEqual(wheelIntent(pad, {}, {}), { action: 'pan', dx: -4, dy: 3.2 }, 'pan is the default');
  const z = wheelIntent(pad, {}, { touchpad: 'zoom' });
  assert.equal(z.action, 'zoom');
  near(z.dz, -3.2 * WHEEL.touchpadZoomPerPx);
  const o = wheelIntent(pad, { shiftKey: true }, {});
  assert.equal(o.action, 'orbit');
  near(o.bearing, -4 * WHEEL.touchpadOrbit.bearing);
  near(o.pitch, -3.2 * WHEEL.touchpadOrbit.pitch);
  assert.equal(wheelIntent(pad, { altKey: true }, {}).action, 'orbit');
  assert.equal(wheelIntent(pad, { altKey: true }, {}, false).action, 'pan', 'the plan view pans');
});

test('two fingers: pinch, twist, and side-by-side fingers sliding together tilt', () => {
  const a = { x: 100, y: 300 };
  const b = { x: 300, y: 300 };
  const s = twoFingerStart(a, b);
  assert.equal(classifyTwoFinger(s, { x: 101, y: 301 }, b), null, 'undecided while still');
  assert.equal(classifyTwoFinger(s, { x: 100, y: 280 }, { x: 300, y: 279 }), 'tilt');
  assert.equal(classifyTwoFinger(s, { x: 100, y: 296 }, { x: 300, y: 295 }), null, 'a tilt not yet sure');
  assert.equal(classifyTwoFinger(s, { x: 80, y: 300 }, { x: 320, y: 300 }), 'zoomrotate', 'spreading');
  assert.equal(classifyTwoFinger(s, { x: 100, y: 320 }, { x: 300, y: 280 }), 'zoomrotate', 'twisting');
  // Fingers one above the other moving down are a pan of the pair, not a tilt.
  const v = twoFingerStart({ x: 200, y: 100 }, { x: 200, y: 300 });
  assert.equal(classifyTwoFinger(v, { x: 200, y: 130 }, { x: 200, y: 330 }), 'zoomrotate');

  const spread = twoFingerChange(s, { x: 0, y: 300 }, { x: 400, y: 300 });
  near(spread.zoom, 1);
  near(spread.bearing, 0);
  const twist = twoFingerChange(s, { x: 200 - 100 * Math.cos(0.1), y: 300 - 100 * Math.sin(0.1) }, { x: 200 + 100 * Math.cos(0.1), y: 300 + 100 * Math.sin(0.1) });
  near(twist.bearing, -(0.1 * 180) / Math.PI, 1e-9);
  near(twist.zoom, 0, 1e-9);
  assert.deepEqual(twoFingerChange(s, { x: 110, y: 290 }, { x: 310, y: 290 }).mid, { dx: 10, dy: -10 });
});

test('inertia: release speed from the last moves, exponential decay that covers speed x decay in total', () => {
  const samples = [{ t: 944, dx: 0, dy: 0 }, { t: 960, dx: 10, dy: 0 }, { t: 976, dx: 10, dy: 0 }, { t: 992, dx: 10, dy: 0 }];
  const v = releaseVelocity(samples, 1000);
  near(v.vx, 625, 1e-9); // 10 px every 16 ms
  assert.equal(v.vy, 0);
  assert.equal(glides(v), true);
  assert.deepEqual(releaseVelocity(samples, 992 + INERTIA.stillMs + 1), { vx: 0, vy: 0 }, 'stood still before letting go');
  assert.deepEqual(releaseVelocity([{ t: 990, dx: 5, dy: 0 }], 1000), { vx: 0, vy: 0 });
  const fast = releaseVelocity([{ t: 990, dx: 0, dy: 0 }, { t: 998, dx: 500, dy: 0 }], 1000);
  near(Math.hypot(fast.vx, fast.vy), INERTIA.maxSpeed, 1e-6);
  // Frame rate does not change the distance.
  const total = (dt) => { let s = 1000; let d = 0; for (let t = 0; t < 4000; t += dt) { const r = inertiaStep(s, dt); s = r.v; d += r.d; } return d; };
  near(total(16), 1000 * INERTIA.decayMs / 1000, 0.01);
  near(total(33), total(16), 0.01);
  let s = impulseFor(100);
  let d = 0;
  for (let t = 0; t < 5000; t += 16) { const r = inertiaStep(s, 16); s = r.v; d += r.d; }
  near(d, 100, 0.01);
});

test('keys on the focused map: arrows move, Shift+arrows turn and tilt, Home fits', () => {
  assert.deepEqual(keyIntent({ key: 'ArrowLeft' }), { action: 'pan', dx: -KEYS.panPx, dy: 0 });
  assert.deepEqual(keyIntent({ key: 'ArrowDown' }), { action: 'pan', dx: 0, dy: KEYS.panPx });
  assert.deepEqual(keyIntent({ key: 'ArrowRight', shiftKey: true }), { action: 'orbit', bearing: KEYS.turnDeg, pitch: -0 });
  assert.deepEqual(keyIntent({ key: 'ArrowUp', shiftKey: true }), { action: 'orbit', bearing: 0, pitch: KEYS.tiltDeg });
  assert.equal(keyIntent({ key: 'ArrowUp', shiftKey: true }, false), null);
  assert.deepEqual(keyIntent({ key: 'Home' }), { action: 'home' });
  assert.equal(keyIntent({ key: 'ArrowLeft', ctrlKey: true }), null);
  assert.equal(keyIntent({ key: 'x' }), null);
});

// ---- the DOM half, on a tiny fake element ----------------------------------------------------------------------
function fakeMap({ canOrbit = true, reduced = false } = {}) {
  let t = 0;
  const frames = [];
  const win = {
    performance: { now: () => t },
    requestAnimationFrame: (f) => frames.push(f),
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const handlers = {};
  const classes = new Set();
  const el = {
    ownerDocument: { defaultView: win },
    addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
    removeEventListener: () => {},
    classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 800, height: 600 }),
    setPointerCapture() {},
    releasePointerCapture() {},
  };
  const calls = [];
  const adapter = {
    panBy: (dx, dy) => calls.push(['pan', dx, dy]),
    orbitBy: (b, p) => calls.push(['orbit', b, p]),
    zoomAt: (dz, x, y) => calls.push(['zoom', dz, x, y]),
    canOrbit: () => canOrbit,
    begin: () => calls.push(['begin']),
    end: () => calls.push(['end']),
  };
  const nav = attachNavigation(el, adapter, { reducedMotion: () => reduced, onHome: () => calls.push(['home']) });
  const fire = (type, ev) => {
    const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, target: el, ...ev };
    for (const fn of handlers[type] || []) fn(e);
    return e;
  };
  const tick = (ms = 16) => { t += ms; const f = frames.splice(0); for (const fn of f) fn(); };
  const advance = (ms) => { t += ms; };
  return { nav, fire, calls, classes, tick, advance };
}

const ptr = (o) => ({ pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: 100, clientY: 100, ...o });

test('controller: a plain drag pans in Pan mode, orbits in Orbit mode; Shift swaps; a click after a drag is swallowed', () => {
  const m = fakeMap();
  m.fire('pointerdown', ptr({}));
  m.fire('pointermove', ptr({ clientX: 101 }));
  assert.equal(m.calls.length, 0, 'under the drag threshold');
  m.fire('pointermove', ptr({ clientX: 110, clientY: 104 }));
  assert.deepEqual(m.calls.slice(-1)[0], ['pan', -10, -4]);
  assert.ok(m.classes.has('tw-nav-dragging-pan'));
  m.advance(200); // stood still: no glide
  m.fire('pointerup', ptr({ clientX: 110, clientY: 104, buttons: 0 }));
  assert.equal(m.fire('click', {}).defaultPrevented, true, 'the click that ends a drag selects nothing');
  assert.equal(m.fire('click', {}).defaultPrevented, false, 'the next click is a click');
  assert.equal(m.nav.lastGesture().action, 'pan');

  m.nav.setMode('orbit');
  assert.ok(m.classes.has('tw-nav-orbit'));
  m.calls.length = 0;
  m.fire('pointerdown', ptr({}));
  m.fire('pointermove', ptr({ clientX: 120, clientY: 90 }));
  const [kind, b, p] = m.calls.find((c) => c[0] === 'orbit');
  assert.equal(kind, 'orbit');
  near(b, 20 * ORBIT_DEG_PER_PX.bearing);
  near(p, 10 * ORBIT_DEG_PER_PX.pitch);
  m.fire('pointerup', ptr({ buttons: 0 }));
  m.calls.length = 0;
  m.fire('pointerdown', ptr({ shiftKey: true }));
  m.fire('pointermove', ptr({ clientX: 130, shiftKey: true }));
  assert.equal(m.calls.find((c) => c[0] !== 'begin')[0], 'pan', 'Shift+drag in Orbit mode moves');
  m.fire('pointerup', ptr({ buttons: 0 }));
});

test('controller: right-drag turns, a quick flick glides and stops, reduced motion does not glide', () => {
  const m = fakeMap();
  m.fire('pointerdown', ptr({ button: 2, buttons: 2 }));
  for (let i = 1; i <= 5; i++) { m.advance(16); m.fire('pointermove', ptr({ clientX: 100 + i * 20, buttons: 2 })); }
  assert.ok(m.calls.some((c) => c[0] === 'orbit'));
  m.fire('pointerup', ptr({ button: 2, buttons: 0 }));
  const before = m.calls.length;
  m.tick(); m.tick();
  assert.ok(m.calls.length > before, 'the turn glides on');
  for (let i = 0; i < 200; i++) m.tick();
  assert.deepEqual(m.calls.slice(-1)[0], ['end'], 'and comes to rest');
  assert.equal(m.fire('contextmenu', {}).defaultPrevented, true, 'no context menu over the map');

  const r = fakeMap({ reduced: true });
  r.fire('pointerdown', ptr({}));
  for (let i = 1; i <= 5; i++) { r.advance(16); r.fire('pointermove', ptr({ clientX: 100 + i * 20 })); }
  r.fire('pointerup', ptr({ buttons: 0 }));
  const n = r.calls.length;
  r.tick(); r.tick();
  assert.equal(r.calls.length, n, 'no glide under reduced motion');
});

test('controller: wheel events become pans, pinch zooms and wheel zooms; the last one is described', () => {
  const m = fakeMap();
  const e = m.fire('wheel', { deltaMode: 0, deltaX: 0, deltaY: 3.2, ctrlKey: false, clientX: 410, clientY: 320 });
  assert.equal(e.defaultPrevented, true, 'never scrolls the page or swipes back');
  assert.deepEqual(m.calls.filter((c) => c[0] === 'pan')[0], ['pan', 0, 3.2]);
  const g = m.nav.lastGesture();
  assert.equal(g.source, 'wheel');
  assert.equal(g.unit, 'pixel');
  assert.equal(g.dy, 3.2);
  assert.equal(g.ctrl, false);
  assert.equal(g.device, 'touchpad');
  assert.equal(g.action, 'pan');
  m.advance(500);
  m.fire('wheel', { deltaMode: 0, deltaX: 0, deltaY: -4.5, ctrlKey: true, clientX: 410, clientY: 320 });
  const z = m.calls.filter((c) => c[0] === 'zoom').pop();
  near(z[1], 4.5 * WHEEL.pinchZoomPerPx);
  assert.deepEqual(z.slice(2), [400, 300], 'around the pointer, in the map\'s own pixels');
  assert.equal(m.nav.lastGesture().action, 'pinch');
  m.advance(500);
  m.fire('wheel', { deltaMode: 0, deltaX: 0, deltaY: 100, clientX: 410, clientY: 320 });
  assert.ok(m.calls.filter((c) => c[0] === 'zoom').pop()[1] < 0, 'a wheel notch zooms out');
  m.nav.setPrefs({ touchpad: 'zoom' });
  m.advance(500);
  m.fire('wheel', { deltaMode: 0, deltaX: 0, deltaY: 2.5, clientX: 410, clientY: 320 });
  assert.equal(m.nav.lastGesture().action, 'zoom', 'two-finger scroll set to zoom');
});

test('controller: two touches pinch and twist, or slide together to tilt; keys step; the plan view never orbits', () => {
  const m = fakeMap();
  const t = (id, x, y) => ({ pointerId: id, pointerType: 'touch', button: 0, buttons: 1, clientX: x, clientY: y });
  m.fire('pointerdown', t(1, 300, 300));
  m.fire('pointerdown', t(2, 500, 300));
  m.fire('pointermove', t(1, 300, 280));
  m.fire('pointermove', t(2, 500, 280));
  assert.equal(m.nav.lastGesture().action, 'tilt');
  m.fire('pointermove', t(1, 300, 250));
  assert.ok(m.calls.some((c) => c[0] === 'orbit' && c[1] === 0 && c[2] > 0), 'sliding up tilts');
  m.fire('pointerup', t(1, 300, 250));
  m.fire('pointerup', t(2, 500, 250));

  m.calls.length = 0;
  m.fire('pointerdown', t(1, 300, 300));
  m.fire('pointerdown', t(2, 500, 300));
  m.fire('pointermove', t(1, 250, 300));
  m.fire('pointermove', t(2, 550, 300));
  assert.equal(m.nav.lastGesture().action, 'zoomrotate');
  m.fire('pointermove', t(2, 600, 300));
  assert.ok(m.calls.some((c) => c[0] === 'zoom' && c[1] > 0), 'spreading zooms in');
  m.fire('pointerup', t(1, 250, 300));
  m.fire('pointerup', t(2, 600, 300));

  const r = fakeMap({ reduced: true });
  r.fire('keydown', { key: 'ArrowRight' });
  assert.deepEqual(r.calls.filter((c) => c[0] === 'pan')[0], ['pan', KEYS.panPx, 0]);
  r.fire('keydown', { key: 'ArrowLeft', shiftKey: true });
  assert.deepEqual(r.calls.filter((c) => c[0] === 'orbit')[0], ['orbit', -KEYS.turnDeg, -0]);
  r.fire('keydown', { key: 'Home' });
  assert.deepEqual(r.calls.slice(-1)[0], ['home']);

  const plan = fakeMap({ canOrbit: false });
  plan.nav.setMode('orbit');
  assert.ok(plan.classes.has('tw-nav-pan') && !plan.classes.has('tw-nav-orbit'));
  plan.fire('pointerdown', ptr({ button: 2, buttons: 2 }));
  plan.fire('pointermove', ptr({ clientX: 140, buttons: 2 }));
  plan.fire('wheel', { deltaMode: 0, deltaX: 5, deltaY: 1.5, shiftKey: true, clientX: 0, clientY: 0 });
  plan.fire('keydown', { key: 'ArrowUp', shiftKey: true });
  plan.nav.hold({ bearing: 75 });
  plan.tick(400);
  assert.ok(!plan.calls.some((c) => c[0] === 'orbit'), JSON.stringify(plan.calls));
});

test('controller: the orbit pad holds a turn until released', () => {
  const m = fakeMap();
  m.nav.hold({ bearing: 75 });
  m.tick(100);
  assert.ok(!m.calls.some((c) => c[0] === 'orbit'), 'not before the hold delay');
  m.tick(200); m.tick(16); m.tick(16);
  const turns = m.calls.filter((c) => c[0] === 'orbit');
  assert.ok(turns.length >= 2 && turns.every((c) => c[1] > 0), JSON.stringify(turns));
  m.nav.hold(null);
  const n = m.calls.length;
  m.tick(); m.tick();
  assert.equal(m.calls.filter((c) => c[0] === 'orbit').length, m.calls.slice(0, n).filter((c) => c[0] === 'orbit').length);
});
