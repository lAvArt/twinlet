# 10 · Requests from the second UI pass (studio map and serial monitor, 2026-12-02)

Each row is a change the pass needs in `contracts/` (read-only for implementers), with the workaround in place today.

## Map

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| M1 | WP0/WP9 (`contracts/viewer/bridge.json`) | Layer visibility in `setOptions`: `layers: {buildings: boolean, contexts: boolean}` (labels already exist), so the toolbar's layer toggles are part of the bridge | The 3D view and the plan view expose `view.ext.setLayers({buildings, contexts})` / `getLayers()` (feature-detected, documented like `destroy`); the studio hides a toggle when a view has no `ext` |
| M2 | WP0/WP9 (bridge) | `project {lat, lon} -> {x, y}` (screen position in the map's box), for hosts that place things over the map (and for tests) | `view.ext.project(lon, lat)` |
| M3 | WP0/WP9 (bridge, `ViewDevice`) | `stale: boolean` (or a `last_seen_s`), so a device whose values stopped while it is still "online" can be drawn differently; `DeviceStatus` has no stale state | Not drawn: markers show online / offline / never seen / pending / alert / simulated only |
| M4 | WP0/WP9 (`defs.Position` or `ViewDevice`) | Optional `accuracy_m`, for a halo showing position accuracy (GPS-placed devices) | No accuracy halo |
| M5 | WP0/WP9 (bridge events) | `cameraChanged` while the camera moves (throttled), not only on `moveend`, so the compass and scale bar follow a drag smoothly | The compass and scale bar update when a move ends |
| M6 | WP0/WP9 (bridge, optional) | A `style` hint in `setTheme` (or `setOptions.style`) if a future map style needs more than a Theme can carry | Map styles are Theme -> Theme transforms in `studio/lib/mapstyle.js` handed over with `setTheme`; the view derives its palette from any Theme, so none is needed today |
