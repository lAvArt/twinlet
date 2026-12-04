// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// How a mouse, a touchpad, a touch screen and the keyboard move the map's camera. Shared by the 3D view (index.js)
// and the plan view (lib/map-stub.js).
//
// The first half is pure: the constants (every speed and threshold is here) and the functions that turn one input
// event into an intent (pan, orbit, zoom), unit-tested in test/nav.test.mjs. The second half, attachNavigation,
// binds them to the DOM events of the map element and drives a small camera adapter:
//
//   adapter = { panBy(dx, dy, ev), orbitBy(dBearing, dPitch, ev), zoomAt(dz, x, y, ev), canOrbit(),
//               begin(), end() }   // begin/end bracket a gesture and its glide
//
// Mouse:    drag = the mode's action (Pan: move, Orbit: turn and tilt); Shift+drag = the other one; right-drag,
//           middle-drag and Ctrl+drag always turn and tilt; wheel zooms; Shift+wheel turns, Alt+wheel tilts.
// Touchpad: two-finger scroll moves (or zooms, by choice); pinch zooms (Chromium sends it as a wheel event with
//           ctrlKey); Shift or Alt + two fingers turn (sideways) and tilt (up and down).
// Touch:    one finger = the mode's action; two fingers pinch to zoom, twist to turn, and slide up or down together
//           to tilt.
// Keys (map focused): arrows move, Shift+arrows turn and tilt, Home fits everything (+ - N T are studio keys).

// ---- constants ---------------------------------------------------------------------------------------------------
export const NAV_MODES = Object.freeze(['pan', 'orbit']);
export const TOUCHPAD_SCROLL = Object.freeze(['pan', 'zoom']);

export const PITCH_MIN = 0;
export const PITCH_MAX = 70;
/** A press that moves less than this (CSS px) is a click, not a drag. */
export const DRAG_START_PX = 3;
/** Turning and tilting with a dragged pointer: degrees per CSS pixel. */
export const ORBIT_DEG_PER_PX = Object.freeze({ bearing: 0.5, pitch: 0.35 });

export const WHEEL = Object.freeze({
  linePx: 40, // deltaMode 1 (lines) in pixels
  pagePx: 800, // deltaMode 2 (pages)
  burstGapMs: 200, // events closer than this belong to one gesture (one touchpad swipe, one spin of the wheel)
  notchMinPx: 50, // a mouse wheel notch is at least this many pixels (Chromium: 100 or 120, older Linux 53)
  smallPx: 16, // steps under this come from a touchpad
  mouseZoomPerPx: 0.005, // a 100 px notch zooms by half a level
  mouseZoomMinStep: 0.15,
  zoomMaxStep: 1.5,
  pinchZoomPerPx: 0.01, // Chromium's pinch: ctrlKey wheel, deltaY ~ -100 * ln(scale)
  touchpadZoomPerPx: 0.008, // when two-finger scroll is set to zoom
  touchpadOrbit: Object.freeze({ bearing: 0.3, pitch: 0.2 }), // degrees per px with Shift or Alt
  mouseOrbit: Object.freeze({ bearing: 0.15, pitch: 0.1 }), // Shift+wheel: 100 px notch = 15 degrees
});

export const TOUCH = Object.freeze({
  lockPx: 6, // two fingers decide what they do once one of them has moved this far
  tiltStartPx: 8, // both fingers moving up or down together by this much = tilt
  tiltMaxSpread: 0.12, // ... while their distance changes by less than this (log ratio)
  tiltDegPerPx: 0.4,
});

export const INERTIA = Object.freeze({
  sampleMs: 100, // release speed from the last 100 ms of movement
  stillMs: 60, // no glide when the pointer stood still this long before release
  minSpeed: 150, // px/s of pointer movement to glide at all
  maxSpeed: 4000,
  decayMs: 300, // speed falls by e every 300 ms; total glide = speed x 0.3 s
  stopPan: 8, // px/s
  stopOrbit: 1.5, // degrees/s
});

export const KEYS = Object.freeze({ panPx: 120, turnDeg: 15, tiltDeg: 10 });
/** The orbit pad's buttons: one press turns or tilts by a step; holding keeps going at this rate. */
export const HOLD = Object.freeze({ turnDegPerS: 75, tiltDegPerS: 40, delayMs: 280 });

// ---- pure functions ----------------------------------------------------------------------------------------------
export const otherMode = (m) => (m === 'orbit' ? 'pan' : 'orbit');
export const isNavMode = (m) => NAV_MODES.includes(m);

/** Bearing in (-180, 180]. */
export function wrapBearing(b) {
  const x = ((((Number(b) || 0) + 180) % 360) + 360) % 360 - 180;
  return x === -180 ? 180 : x;
}

export const clampPitch = (p) => Math.max(PITCH_MIN, Math.min(PITCH_MAX, Number(p) || 0));

/**
 * What a press-and-drag does. Right, middle and Ctrl (or Meta) always turn and tilt; otherwise the mode decides and
 * Shift swaps it. Without orbit (the plan view) everything moves.
 * @returns {'pan'|'orbit'}
 */
export function dragAction({ button = 0, shiftKey = false, ctrlKey = false, metaKey = false } = {}, mode = 'pan', canOrbit = true) {
  if (!canOrbit) return 'pan';
  if (button === 1 || button === 2 || ctrlKey || metaKey) return 'orbit';
  const base = mode === 'orbit' ? 'orbit' : 'pan';
  return shiftKey ? otherMode(base) : base;
}

/** Why the drag does what it does, for the diagnostics line. */
export function dragReason({ button = 0, shiftKey = false, ctrlKey = false, metaKey = false } = {}, canOrbit = true) {
  if (!canOrbit) return 'no_orbit';
  if (button === 2) return 'right_button';
  if (button === 1) return 'middle_button';
  if (ctrlKey || metaKey) return 'ctrl';
  return shiftKey ? 'shift' : 'mode';
}

/** A wheel event's movement in CSS pixels, whatever unit it came in. */
export function wheelPixels(ev) {
  const k = ev.deltaMode === 1 ? WHEEL.linePx : ev.deltaMode === 2 ? WHEEL.pagePx : 1;
  return { dx: (Number(ev.deltaX) || 0) * k, dy: (Number(ev.deltaY) || 0) * k };
}

const fractional = (v) => Math.abs(v - Math.round(v)) > 0.01;

/** A mouse wheel notch: a big whole step, or the legacy wheelDeltaY in multiples of 120. */
function looksLikeNotch(ev, dx, dy) {
  const a = Math.abs(dy) || Math.abs(dx);
  if (a < WHEEL.notchMinPx) return false;
  const legacy = Number(ev.wheelDeltaY ?? ev.wheelDelta ?? 0);
  if (legacy && legacy % 120 === 0) return true;
  return !fractional(dy) && !fractional(dx) && (dx === 0 || dy === 0);
}

/** Memory of the wheel events seen so far (one per map). */
export function createWheelState() {
  return { lastAt: -Infinity, burst: null, last: null };
}

/**
 * Mouse wheel or touchpad? Browsers do not say, so it is judged from the event: line or page steps are a mouse;
 * Ctrl with a small or fractional step is a touchpad pinch (Chromium sends pinches that way); a sideways component
 * without Shift, fractional pixels or small steps are a touchpad; a whole step of 50 px or more (or wheelDeltaY in
 * multiples of 120) is a wheel notch. Events less than 200 ms apart are one gesture and keep its verdict (and its
 * reason), so a touchpad swipe that speeds up does not turn into a zoom halfway.
 * @returns {{device: 'mouse'|'touchpad', pinch: boolean, ctrl: boolean, dx: number, dy: number, reason: string, sameGesture: boolean}}
 */
export function classifyWheel(state, ev, now) {
  const { dx, dy } = wheelPixels(ev);
  const fresh = now - state.lastAt > WHEEL.burstGapMs;
  state.lastAt = now;
  if (fresh || !state.burst) state.burst = { device: null, reason: null };
  const b = state.burst;
  const size = Math.max(Math.abs(dx), Math.abs(dy));
  let device;
  let reason;
  if (ev.deltaMode === 1 || ev.deltaMode === 2) { device = 'mouse'; reason = 'lines'; }
  else if (ev.ctrlKey) {
    const notch = looksLikeNotch(ev, dx, dy);
    device = notch ? 'mouse' : 'touchpad';
    reason = notch ? 'ctrl_notch' : 'pinch';
  } else if (b.device) { device = b.device; reason = b.reason; }
  else if (dx !== 0 && !ev.shiftKey && !ev.altKey) { device = 'touchpad'; reason = 'sideways'; }
  else if (looksLikeNotch(ev, dx, dy)) { device = 'mouse'; reason = 'notch'; }
  else if ((fractional(dy) || fractional(dx)) && size < WHEEL.notchMinPx) { device = 'touchpad'; reason = 'fraction'; }
  else if (size < WHEEL.smallPx) { device = 'touchpad'; reason = 'small'; }
  else if (state.last) { device = state.last; reason = 'as_before'; }
  else { device = size >= WHEEL.notchMinPx ? 'mouse' : 'touchpad'; reason = 'size'; }
  const same = !ev.ctrlKey && !!b.device;
  if (!ev.ctrlKey && !b.device) { b.device = device; b.reason = reason; }
  state.last = device;
  return { device, pinch: !!ev.ctrlKey && device === 'touchpad', ctrl: !!ev.ctrlKey, dx, dy, reason, sameGesture: same };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * What one classified wheel event does to the camera.
 * @param cls classifyWheel's answer
 * @param mods {shiftKey, altKey}
 * @param prefs {touchpad: 'pan'|'zoom'}
 * @returns {{action: 'zoom'|'pan'|'orbit', dz?: number, dx?: number, dy?: number, bearing?: number, pitch?: number}}
 */
export function wheelIntent(cls, mods = {}, prefs = {}, canOrbit = true) {
  const { dx, dy } = cls;
  if (cls.ctrl) {
    const dz = cls.pinch ? -dy * WHEEL.pinchZoomPerPx : mouseZoom(dy);
    return { action: 'zoom', dz: clamp(dz, -WHEEL.zoomMaxStep, WHEEL.zoomMaxStep) };
  }
  const orbit = canOrbit && (mods.shiftKey || mods.altKey);
  if (cls.device === 'mouse') {
    // Chromium turns Shift+wheel into sideways steps: so Shift+wheel turns, Alt+wheel tilts.
    if (orbit) return { action: 'orbit', bearing: dx * WHEEL.mouseOrbit.bearing, pitch: -dy * WHEEL.mouseOrbit.pitch };
    if (mods.shiftKey || mods.altKey) return { action: 'none' };
    return { action: 'zoom', dz: mouseZoom(dy) };
  }
  if (orbit) return { action: 'orbit', bearing: dx * WHEEL.touchpadOrbit.bearing, pitch: -dy * WHEEL.touchpadOrbit.pitch };
  if (prefs.touchpad === 'zoom') return { action: 'zoom', dz: clamp(-dy * WHEEL.touchpadZoomPerPx, -WHEEL.zoomMaxStep, WHEEL.zoomMaxStep) };
  return { action: 'pan', dx, dy };
}

function mouseZoom(dy) {
  if (!dy) return 0;
  const dz = -dy * WHEEL.mouseZoomPerPx;
  const sized = Math.sign(dz) * Math.max(WHEEL.mouseZoomMinStep, Math.abs(dz));
  return clamp(sized, -WHEEL.zoomMaxStep, WHEEL.zoomMaxStep);
}

/** Two touches at the start of a two-finger gesture. */
export function twoFingerStart(a, b) {
  return { a: { ...a }, b: { ...b }, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), angle: Math.atan2(b.y - a.y, b.x - a.x) };
}

/**
 * How two fingers moved since `from`: zoom (levels), turn (degrees of bearing: a clockwise twist turns the map
 * clockwise), the midpoint's movement, and the average vertical movement.
 */
export function twoFingerChange(from, a, b) {
  const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  let turn = ((angle - from.angle) * 180) / Math.PI;
  turn = wrapBearing(turn);
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  return { zoom: Math.log2(dist / from.dist), bearing: -turn, mid: { dx: mid.x - from.mid.x, dy: mid.y - from.mid.y }, dy: mid.y - from.mid.y, at: mid };
}

/**
 * What a two-finger gesture is, once decided: 'tilt' when both fingers, side by side, slide up or down together
 * without spreading; otherwise 'zoomrotate' (pinch, twist and move together). null while undecided.
 */
export function classifyTwoFinger(start, a, b) {
  const da = { x: a.x - start.a.x, y: a.y - start.a.y };
  const db = { x: b.x - start.b.x, y: b.y - start.b.y };
  if (Math.max(Math.hypot(da.x, da.y), Math.hypot(db.x, db.y)) < TOUCH.lockPx) return null;
  const sideBySide = Math.abs(start.b.y - start.a.y) < Math.abs(start.b.x - start.a.x);
  const spread = Math.abs(Math.log(Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)) / start.dist));
  if (sideBySide && spread < TOUCH.tiltMaxSpread) {
    const moved = (d) => Math.hypot(d.x, d.y);
    const upright = (d) => d.y !== 0 && Math.abs(d.x) <= Math.abs(d.y) * 0.6;
    const both = upright(da) && upright(db) && Math.sign(da.y) === Math.sign(db.y);
    if (both && Math.min(Math.abs(da.y), Math.abs(db.y)) >= TOUCH.tiltStartPx) return 'tilt';
    // Touch events come one finger at a time: one finger sliding up or down may be a tilt whose other half is late.
    const lone = (upright(da) && moved(db) < TOUCH.lockPx) || (upright(db) && moved(da) < TOUCH.lockPx);
    if ((both || lone) && Math.max(moved(da), moved(db)) < TOUCH.tiltStartPx * 4) return null;
  }
  return 'zoomrotate';
}

/**
 * Release speed (px/s) from movement samples {t, dx, dy}: the last INERTIA.sampleMs of movement, none when the
 * pointer stood still before letting go.
 */
export function releaseVelocity(samples, now) {
  if (!samples.length || now - samples[samples.length - 1].t > INERTIA.stillMs) return { vx: 0, vy: 0 };
  const recent = samples.filter((s) => now - s.t <= INERTIA.sampleMs);
  if (recent.length < 2) return { vx: 0, vy: 0 };
  // Each sample holds the movement since the one before it: the span runs from the first sample to the last.
  const span = Math.max(16, recent[recent.length - 1].t - recent[0].t);
  let sx = 0;
  let sy = 0;
  for (const s of recent.slice(1)) { sx += s.dx; sy += s.dy; }
  let vx = (sx / span) * 1000;
  let vy = (sy / span) * 1000;
  const speed = Math.hypot(vx, vy);
  if (speed > INERTIA.maxSpeed) { vx *= INERTIA.maxSpeed / speed; vy *= INERTIA.maxSpeed / speed; }
  return { vx, vy };
}

export const glides = (v) => Math.hypot(v.vx, v.vy) >= INERTIA.minSpeed;

/**
 * One frame of a glide: the speed after `dtMs` and the distance covered meanwhile (the exact integral of an
 * exponential decay, so the whole glide covers speed x decayMs / 1000 whatever the frame rate).
 */
export function inertiaStep(v, dtMs) {
  const f = Math.exp(-dtMs / INERTIA.decayMs);
  const d = (v * INERTIA.decayMs * (1 - f)) / 1000;
  return { v: v * f, d };
}

/** The starting speed of a glide that covers `distance` in total (keyboard steps and pad taps glide this way). */
export const impulseFor = (distance) => (distance * 1000) / INERTIA.decayMs;

/** The movement of a key on the focused map, or null. */
export function keyIntent({ key, shiftKey = false, altKey = false, ctrlKey = false, metaKey = false }, canOrbit = true) {
  if (altKey || ctrlKey || metaKey) return null;
  const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
  if (dir) {
    if (shiftKey) return canOrbit ? { action: 'orbit', bearing: dir[0] * KEYS.turnDeg, pitch: -dir[1] * KEYS.tiltDeg } : null;
    return { action: 'pan', dx: dir[0] * KEYS.panPx, dy: dir[1] * KEYS.panPx };
  }
  if (key === 'Home' && !shiftKey) return { action: 'home' };
  return null;
}

/** The facts of one gesture, for Settings > Navigation (numbers rounded; text is assembled by the studio). */
export function gestureFacts(source, ev, verdict) {
  const r = (v) => Math.round((Number(v) || 0) * 10) / 10;
  return {
    source, // 'wheel' | 'pointer' | 'touch' | 'key'
    unit: source === 'wheel' ? (ev.deltaMode === 1 ? 'line' : ev.deltaMode === 2 ? 'page' : 'pixel') : null,
    dx: source === 'wheel' ? r(ev.deltaX) : null,
    dy: source === 'wheel' ? r(ev.deltaY) : null,
    ctrl: !!ev.ctrlKey,
    shift: !!ev.shiftKey,
    alt: !!ev.altKey,
    pointer: ev.pointerType || null,
    button: typeof ev.button === 'number' ? ev.button : null,
    device: verdict.device, // 'mouse' | 'touchpad' | 'touch' | 'pen' | 'keyboard'
    action: verdict.action, // 'pan' | 'orbit' | 'zoom' | 'tilt' | 'zoomrotate' | 'none'
    reason: verdict.reason || null,
    at: Date.now(),
  };
}

// ---- the DOM half --------------------------------------------------------------------------------------------------

/**
 * Binds navigation to `el` (the focusable map element). `options.ignore(target)` keeps events from controls that
 * sit inside the map; `options.onHome()` runs for Home; `options.reducedMotion()` turns glides off.
 */
export function attachNavigation(el, adapter, options = {}) {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const now = () => win.performance.now();
  const raf = (f) => win.requestAnimationFrame(f);
  const reduced = () => !!options.reducedMotion?.();
  const ignore = (t) => !!options.ignore?.(t);
  const canOrbit = () => adapter.canOrbit?.() !== false;
  let mode = 'pan';
  let prefs = { touchpad: 'pan' };
  const wheelState = createWheelState();
  const listeners = new Set();
  let last = null;
  const pointers = new Map(); // pointerId -> {x, y, type}
  let drag = null;
  let two = null;
  let glide = null; // {vx, vy, vb, vp, t}
  let hold = null; // {bearing, pitch (deg/s), t, from}
  let wheelUntil = 0;
  let wheelTimer = null;
  let active = false;
  let swallowClick = false;

  function note(facts) {
    last = facts;
    for (const fn of listeners) { try { fn(facts); } catch (e) { console.error('navigation listener failed', e); } }
  }

  function setActivity() {
    const on = !!(drag?.moved || two?.kind || glide || hold || now() < wheelUntil);
    if (on === active) return;
    active = on;
    el.classList.toggle('tw-nav-active', on);
    if (on) adapter.begin?.(); else adapter.end?.();
  }

  function paintMode() {
    el.classList.toggle('tw-nav-pan', mode === 'pan' || !canOrbit());
    el.classList.toggle('tw-nav-orbit', mode === 'orbit' && canOrbit());
  }

  const rel = (ev) => {
    const r = el.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  };

  // ---- glides (inertia, keyboard steps, pad taps) ----
  function addGlide({ vx = 0, vy = 0, vb = 0, vp = 0 }) {
    if (!glide) {
      glide = { vx: 0, vy: 0, vb: 0, vp: 0, t: now() };
      raf(glideFrame);
    }
    glide.vx += vx; glide.vy += vy; glide.vb += vb; glide.vp += vp;
    setActivity();
  }
  function glideFrame() {
    if (!glide) return;
    const t = now();
    const dt = Math.min(1000, Math.max(0, t - glide.t)); // exact for any frame time: a slow frame covers more
    glide.t = t;
    const x = inertiaStep(glide.vx, dt);
    const y = inertiaStep(glide.vy, dt);
    const b = inertiaStep(glide.vb, dt);
    const p = inertiaStep(glide.vp, dt);
    glide.vx = x.v; glide.vy = y.v; glide.vb = b.v; glide.vp = p.v;
    if (x.d || y.d) adapter.panBy(x.d, y.d, null);
    if (b.d || p.d) adapter.orbitBy(b.d, p.d, null);
    const still = Math.hypot(glide.vx, glide.vy) < INERTIA.stopPan && Math.hypot(glide.vb, glide.vp) < INERTIA.stopOrbit;
    if (still) { glide = null; setActivity(); return; }
    raf(glideFrame);
  }
  function stopGlide() {
    if (!glide) return;
    glide = null;
    setActivity();
  }

  /** A step that glides to its end (or jumps, with reduced motion). */
  function step({ dx = 0, dy = 0, bearing = 0, pitch = 0 }, ev = null) {
    if (reduced()) {
      if (dx || dy) adapter.panBy(dx, dy, ev);
      if (bearing || pitch) adapter.orbitBy(bearing, pitch, ev);
      return;
    }
    addGlide({ vx: impulseFor(dx), vy: impulseFor(dy), vb: impulseFor(bearing), vp: impulseFor(pitch) });
  }

  // ---- press and hold (the orbit pad) ----
  function holdFrame() {
    if (!hold) return;
    const t = now();
    const dt = Math.min(250, Math.max(0, t - hold.t)); // a stalled tab does not jump far on resume
    hold.t = t;
    if (t >= hold.from) adapter.orbitBy((hold.bearing * dt) / 1000, (hold.pitch * dt) / 1000, null);
    raf(holdFrame);
  }
  function setHold(spec) {
    if (!spec) { hold = null; setActivity(); return; }
    if (!canOrbit()) return;
    const first = !hold;
    hold = { bearing: spec.bearing || 0, pitch: spec.pitch || 0, t: now(), from: now() + HOLD.delayMs };
    if (first) raf(holdFrame);
    setActivity();
  }

  // ---- pointers ----
  function onDown(ev) {
    if (ignore(ev.target)) return;
    if (ev.pointerType !== 'touch' && ![0, 1, 2].includes(ev.button)) return;
    if (ev.button === 1) ev.preventDefault(); // no autoscroll
    swallowClick = false;
    stopGlide();
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, type: ev.pointerType });
    if (ev.pointerType === 'touch' && pointers.size === 2) {
      endDrag(null, false);
      const [a, b] = [...pointers.values()];
      two = { start: twoFingerStart(a, b), from: twoFingerStart(a, b), kind: null };
      return;
    }
    if (pointers.size !== 1) return;
    const action = dragAction(ev, mode, canOrbit());
    drag = { id: ev.pointerId, action, x: ev.clientX, y: ev.clientY, sx: ev.clientX, sy: ev.clientY, moved: false, samples: [],
      facts: { device: ev.pointerType === 'touch' ? 'touch' : ev.pointerType === 'pen' ? 'pen' : 'mouse', action, reason: dragReason(ev, canOrbit()) }, ev };
  }

  function onMove(ev) {
    const p = pointers.get(ev.pointerId);
    if (!p) return;
    p.x = ev.clientX;
    p.y = ev.clientY;
    if (two) return twoMove(ev);
    if (!drag || drag.id !== ev.pointerId) return;
    if (ev.pointerType === 'mouse' && ev.buttons === 0) return endDrag(ev, true); // released outside the window
    if (!drag.moved) {
      if (Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) < DRAG_START_PX) return;
      drag.moved = true;
      try { el.setPointerCapture(ev.pointerId); } catch { /* not capturable (synthetic) */ }
      el.classList.add('tw-nav-dragging', `tw-nav-dragging-${drag.action}`);
      note(gestureFacts(ev.pointerType === 'touch' ? 'touch' : 'pointer', drag.ev, drag.facts));
      setActivity();
    }
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    drag.x = ev.clientX;
    drag.y = ev.clientY;
    drag.samples.push({ t: now(), dx, dy });
    if (drag.samples.length > 12) drag.samples.shift();
    if (drag.action === 'pan') adapter.panBy(-dx, -dy, ev);
    else adapter.orbitBy(dx * ORBIT_DEG_PER_PX.bearing, -dy * ORBIT_DEG_PER_PX.pitch, ev);
  }

  function endDrag(ev, letGo) {
    if (!drag) return;
    const d = drag;
    drag = null;
    el.classList.remove('tw-nav-dragging', 'tw-nav-dragging-pan', 'tw-nav-dragging-orbit');
    if (ev) { try { el.releasePointerCapture(ev.pointerId); } catch { /* not captured */ } }
    if (d.moved) {
      swallowClick = true;
      const v = letGo ? releaseVelocity(d.samples, now()) : { vx: 0, vy: 0 };
      if (!reduced() && glides(v)) {
        if (d.action === 'pan') addGlide({ vx: -v.vx, vy: -v.vy });
        else addGlide({ vb: v.vx * ORBIT_DEG_PER_PX.bearing, vp: -v.vy * ORBIT_DEG_PER_PX.pitch });
      }
    }
    setActivity();
  }

  function twoMove(ev) {
    const [a, b] = [...pointers.values()];
    if (!a || !b) return;
    if (!two.kind) {
      two.kind = classifyTwoFinger(two.start, a, b);
      if (!two.kind) return;
      two.from = twoFingerStart(a, b);
      note(gestureFacts('touch', ev, { device: 'touch', action: two.kind, reason: 'two_fingers' }));
      setActivity();
      return;
    }
    const ch = twoFingerChange(two.from, a, b);
    const r = el.getBoundingClientRect();
    if (two.kind === 'tilt') adapter.orbitBy(0, -ch.dy * TOUCH.tiltDegPerPx, ev);
    else {
      if (ch.mid.dx || ch.mid.dy) adapter.panBy(-ch.mid.dx, -ch.mid.dy, ev);
      if (ch.zoom) adapter.zoomAt(ch.zoom, ch.at.x - r.left, ch.at.y - r.top, ev);
      if (ch.bearing && canOrbit()) adapter.orbitBy(ch.bearing, 0, ev);
    }
    two.from = twoFingerStart(a, b);
  }

  const onCancel = (ev) => onUp(ev, false);
  function onUp(ev, letGo = true) {
    if (!pointers.has(ev.pointerId)) return;
    pointers.delete(ev.pointerId);
    if (two) {
      if (pointers.size < 2) {
        if (two.kind) swallowClick = true;
        two = null;
        drag = null; // the finger left on the screen does nothing until it lifts
        setActivity();
      }
      return;
    }
    if (drag && drag.id === ev.pointerId) endDrag(ev, letGo);
  }

  function onClick(ev) {
    if (!swallowClick) return;
    swallowClick = false;
    ev.stopPropagation();
    ev.preventDefault();
  }

  // ---- wheel ----
  function onWheel(ev) {
    if (ignore(ev.target)) return;
    ev.preventDefault(); // no page scroll, no back swipe, no browser zoom
    stopGlide();
    const cls = classifyWheel(wheelState, ev, now());
    const intent = wheelIntent(cls, ev, prefs, canOrbit());
    const at = rel(ev);
    if (intent.action === 'zoom' && intent.dz) adapter.zoomAt(intent.dz, at.x, at.y, ev);
    else if (intent.action === 'pan') adapter.panBy(intent.dx, intent.dy, ev);
    else if (intent.action === 'orbit') adapter.orbitBy(intent.bearing, intent.pitch, ev);
    note(gestureFacts('wheel', ev, { device: cls.device, action: cls.pinch ? 'pinch' : intent.action, reason: cls.reason }));
    wheelUntil = now() + WHEEL.burstGapMs;
    setActivity();
    win.clearTimeout(wheelTimer);
    wheelTimer = win.setTimeout(() => setActivity(), WHEEL.burstGapMs + 20);
  }

  // ---- keys ----
  function onKey(ev) {
    if (ev.defaultPrevented || ignore(ev.target)) return;
    const k = keyIntent(ev, canOrbit());
    if (!k) return;
    ev.preventDefault();
    if (k.action === 'home') { options.onHome?.(); return; }
    note(gestureFacts('key', ev, { device: 'keyboard', action: k.action, reason: ev.shiftKey ? 'shift' : 'mode' }));
    step(k, ev);
  }

  const onContext = (ev) => { if (!ignore(ev.target)) ev.preventDefault(); };
  const onAux = (ev) => { if (ev.button === 1) ev.preventDefault(); };
  const onLost = (ev) => { if (drag && drag.id === ev.pointerId && drag.moved) endDrag(null, false); };

  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onCancel);
  el.addEventListener('lostpointercapture', onLost);
  el.addEventListener('click', onClick, true);
  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('keydown', onKey);
  el.addEventListener('contextmenu', onContext);
  el.addEventListener('auxclick', onAux);
  paintMode();

  return {
    mode: () => mode,
    setMode(m) { if (isNavMode(m)) { mode = m; paintMode(); } return mode; },
    prefs: () => ({ ...prefs }),
    setPrefs(p = {}) { if (TOUCHPAD_SCROLL.includes(p.touchpad)) prefs = { ...prefs, touchpad: p.touchpad }; return { ...prefs }; },
    lastGesture: () => (last ? { ...last } : null),
    onGesture(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** A smooth step: {dx, dy} pixels of panning, {bearing, pitch} degrees. */
    step,
    /** Keep turning/tilting at {bearing, pitch} degrees per second until hold(null). */
    hold: setHold,
    /** Re-read canOrbit (the view switched) and repaint the mode classes. */
    refresh: paintMode,
    stop() { stopGlide(); setHold(null); },
    isActive: () => active,
    destroy() {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
      el.removeEventListener('lostpointercapture', onLost);
      el.removeEventListener('click', onClick, true);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('keydown', onKey);
      el.removeEventListener('contextmenu', onContext);
      el.removeEventListener('auxclick', onAux);
      glide = null;
      hold = null;
    },
  };
}

/** The view.ext.nav object over an attachNavigation controller (also used by the plan view). */
export function navExt(nav, orbit) {
  const get = () => ({ mode: nav.mode(), touchpad: nav.prefs().touchpad, orbit });
  const probes = new Set();
  const noop = () => {};
  return {
    get,
    set(p = {}) {
      if (p.mode) nav.setMode(p.mode);
      if (p.touchpad) nav.setPrefs({ touchpad: p.touchpad });
      for (const pr of probes) { pr.setMode(nav.mode()); pr.setPrefs(nav.prefs()); }
      return get();
    },
    /**
     * Judge gestures over another element exactly as the map would (same mode and touchpad choice) without moving
     * anything: Settings > Navigation's try box. Returns a function that detaches it.
     */
    probe(el, onFacts) {
      const pr = attachNavigation(el, { panBy: noop, orbitBy: noop, zoomAt: noop, canOrbit: () => orbit }, { reducedMotion: () => true });
      pr.setMode(nav.mode());
      pr.setPrefs(nav.prefs());
      const off = pr.onGesture(onFacts);
      probes.add(pr);
      return () => { off(); pr.destroy(); probes.delete(pr); };
    },
    lastGesture: () => nav.lastGesture(),
    onGesture: (fn) => nav.onGesture(fn),
    step: (s) => nav.step(s),
    hold: (s) => nav.hold(s),
    stop: () => nav.stop(),
  };
}
