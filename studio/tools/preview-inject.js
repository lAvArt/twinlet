// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Evaluated in the studio page by `studio/tools/shoot.mjs --eval` to stage the marketplace still (preview.png): it
// loads the bundled demo workspace and one recorded row of each replay file from /data (serve.mjs --data demo) into
// the page's own store, as the daemon would after `workspace_import demo`. Used only to make an image; the result
// is labelled with the demo chip and the map's attribution like any demo view.
(async () => {
  for (let i = 0; i < 200 && !window.__twinlet; i++) await new Promise((r) => setTimeout(r, 50));
  const tw = window.__twinlet;
  await new Promise((r) => setTimeout(r, 1500)); // let the snapshot and mock notifications land first
  const ws = await (await fetch('/data/workspace.json')).json();
  const latest = new Map();
  const now = Date.now();
  for (const d of ws.devices) {
    const csv = await (await fetch(`/data/replay/${d.id}.csv`)).text();
    const rows = csv.trim().split('\n').map((l) => l.split(','));
    const head = rows[0];
    const row = rows[57] || rows[rows.length - 1]; // 14:00 UTC on the recording day
    latest.set(d.id, new Map(head.slice(1).map((k, i) => [k, { value: Number(row[i + 1]), ts: now - 4000 }])));
  }
  document.getElementById('approval-sheet').close();
  tw.store.update(['status', 'devices', 'telemetry', 'contexts', 'rules', 'map:areas', 'models', 'approvals', 'jobs'], (s) => {
    s.status = { ...(s.status || {}), first_run: false, version: '0.1.0' };
    s.devices = new Map(ws.devices.map((d) => [d.id, { ...d, status: 'online', simulated: true, last_seen: now - 4000 }]));
    s.latest = latest;
    s.contexts = new Map(ws.contexts.map((c) => [c.id, c]));
    s.rules = new Map(ws.rules.map((r) => [r.id, { ...r, state: 'ok' }]));
    s.map = { home: ws.home, areas: ws.areas, network: false, attribution: ws.areas[0].attribution };
    s.models = { models: ws.models, instances: ws.model_instances };
    s.approvals.clear();
    s.jobs.clear();
  });
  document.getElementById('jobs').textContent = '';
  tw.ctx.select({ kind: 'device', id: 'uo-bigg-market' });
  await tw.ctx.map.call('setCamera', { camera: { lat: 54.9722, lon: -1.6150, zoom: 14.9, pitch: 50, bearing: -18 }, animate: false });
  await tw.ctx.map.call('whenIdle');
  window.__previewReady = true;
})();
