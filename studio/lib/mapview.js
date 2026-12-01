// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Mounts the map through the one interface the studio and the map share: createMapView(element, {dataBase}),
// contracts/viewer/bridge.json. The real 3D view is WP4's module under studio/map/; until it is present (or if it
// fails to start, e.g. without WebGL) the plan-view stand-in is used, so the rest of the studio always works.

export const MAP_MODULE = '../map/index.js';

export async function loadMapView(element, { dataBase = '/data', importer = (p) => import(p) } = {}) {
  try {
    const mod = await importer(MAP_MODULE);
    if (typeof mod.createMapView === 'function') {
      const view = await mod.createMapView(element, { dataBase });
      return { view, real: true };
    }
  } catch (err) {
    // Not merged yet, or no WebGL: fall through to the plan view and say so in the console only.
    console.info('3D map not available, using the plan view:', err?.message || err);
  }
  while (element.firstChild) element.removeChild(element.firstChild);
  const { createMapView } = await import('./map-stub.js');
  return { view: await createMapView(element, { dataBase }), real: false };
}
