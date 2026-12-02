// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Which device runs which sketch, for the Sketch drawer. Pure. A device runs a sketch when Twinlet flashed it
// (firmware.sketch_id) or when the build it reports (firmware.build) is the sketch's last build. A sketch made from
// the command line or by an agent has no board of its own (board: null) until it is built; its last build says
// which board it was built for.

/** Board names people say: "esp32:esp32:esp32c6" → "esp32c6". */
export function boardShort(fqbn) {
  const s = String(fqbn || '');
  return s.includes(':') ? s.split(':').pop() : s;
}

/** Devices that run this sketch now: [{id, name, how: 'flashed' | 'build'}]. */
export function devicesRunning(sketch, devices) {
  const out = [];
  const build = sketch?.last_build?.build || null;
  for (const d of devices || []) {
    const fw = d?.firmware;
    if (!fw) continue;
    if (fw.sketch_id && fw.sketch_id === sketch.id) out.push({ id: d.id, name: d.name || d.id, how: 'flashed' });
    else if (build && fw.build && fw.build === build) out.push({ id: d.id, name: d.name || d.id, how: 'build' });
  }
  return out;
}

/** The sketch a device runs, if any of `sketches` matches. */
export function sketchForDevice(device, sketches) {
  const fw = device?.firmware;
  if (!fw) return null;
  return (sketches || []).find((s) => fw.sketch_id && s.id === fw.sketch_id)
    || (sketches || []).find((s) => fw.build && s.last_build?.build === fw.build) || null;
}

/** The board to build for: the target's, else the sketch's own, else the board of its last build. */
export function buildBoard(target, sketch) {
  return target?.board || sketch?.board || sketch?.last_build?.board || null;
}

/** Sketches sorted for the list: the ones running on a device first, then the newest builds, then by name. */
export function sortSketches(sketches, devices) {
  const running = (s) => (devicesRunning(s, devices).length ? 1 : 0);
  return [...(sketches || [])].sort((a, b) => (running(b) - running(a)) || ((b.last_build?.at || 0) - (a.last_build?.at || 0)) || String(a.id).localeCompare(String(b.id)));
}
