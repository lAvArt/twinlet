// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The studio's one icon set (docs/design/11-studio-ia.md § 5): inline SVG, a 16 px box, 1.5 stroke, round caps,
// currentColor. Paths only; nothing is loaded from anywhere.

export const PATHS = {
  plus: ['M8 3v10M3 8h10'],
  minus: ['M3 8h10'],
  close: ['M4 4l8 8M12 4l-8 8'],
  search: ['M7 12.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM11 11l3.5 3.5'],
  more: ['M3 8h.01M8 8h.01M13 8h.01'],
  kebab: ['M8 3h.01M8 8h.01M8 13h.01'],
  device: ['M4.5 2.5h7v11h-7z', 'M7 11h2'],
  table: ['M2 3h12v10H2z', 'M2 6.5h12M2 9.5h12M6 3v10'],
  sim: ['M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11z', 'M6 6.5c1-1 3-1 4 0M6.5 9.5h3'],
  usb: ['M8 1.5v9', 'M5.5 4 8 1.5 10.5 4', 'M5 7v2l3 2 3-2V6', 'M8 10.5v4'],
  context: ['M2.5 4.5 8 2l5.5 2.5v7L8 14l-5.5-2.5z', 'M2.5 4.5 8 7l5.5-2.5M8 7v7'],
  draw: ['M3 12.5 5 4l7 1.5 1.5 6-6.5 2z', 'M3 12.5h.01M5 4h.01M12 5.5h.01M13.5 11.5h.01'],
  building: ['M3 14V4l5-2v12M8 6h5v8M5 6h1M5 8.5h1M5 11h1M10 8.5h1M10 11h1M2 14h12'],
  model: ['M8 1.5 14 5v6l-6 3.5L2 11V5z', 'M2 5l6 3.5L14 5M8 8.5v6'],
  folder: ['M2 4.5h4l1.5 1.5H14v7H2z'],
  folderOpen: ['M2 4.5h4l1.5 1.5H13v2', 'M2 4.5v8.5h10l2-5H4l-2 5'],
  download: ['M8 2v8M4.5 6.5 8 10l3.5-3.5M3 13.5h10'],
  upload: ['M8 10V2M4.5 5.5 8 2l3.5 3.5M3 13.5h10'],
  demo: ['M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12z', 'M6.5 5.5v5l4-2.5z'],
  fileNew: ['M4 1.5h5L12 4.5V14.5H4z', 'M9 1.5v3h3M8 7.5v4M6 9.5h4'],
  file: ['M4 1.5h5L12 4.5V14.5H4z', 'M9 1.5v3h3'],
  trash: ['M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 9h6l.5-9'],
  serial: ['M2 3h12v10H2z', 'M4.5 6l2 2-2 2M8 10h3.5'],
  code: ['M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5'],
  events: ['M3 4h10M3 8h10M3 12h6'],
  build: ['M3 8.5 6.5 12 13 4'],
  flash: ['M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z'],
  fit: ['M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4', 'M6 6h4v4H6z'],
  layers: ['M8 2 14 5.5 8 9 2 5.5z', 'M2 8.5 8 12l6-3.5', 'M2 11.5 8 15l6-3.5'],
  legend: ['M3 4h1.5M7 4h6M3 8h1.5M7 8h6M3 12h1.5M7 12h6'],
  cube: ['M8 1.5 14 5v6l-6 3.5L2 11V5z', 'M2 5l6 3.5L14 5M8 8.5v6'],
  palette: ['M8 14a6 6 0 1 1 6-6c0 1.5-1 2-2.2 2H10a1.5 1.5 0 0 0-1 2.6c.4.5.2 1.4-1 1.4z', 'M5 7h.01M7.5 4.5h.01M10.5 5.5h.01'],
  sidebar: ['M2 3h12v10H2zM6 3v10'],
  panel: ['M2 3h12v10H2zM10 3v10'],
  gear: ['M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4'],
  keyboard: ['M1.5 4h13v8h-13z', 'M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M5 9.5h6'],
  info: ['M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12z', 'M8 7.5v4M8 5h.01'],
  pin: ['M8 14.5s4.5-4.2 4.5-8a4.5 4.5 0 0 0-9 0c0 3.8 4.5 8 4.5 8z', 'M8 8a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z'],
  target: ['M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11z', 'M8 1v3M8 12v3M1 8h3M12 8h3'],
  rule: ['M2.5 4h11M2.5 8h7M2.5 12h4', 'M12 10v4M10 12h4'],
  edit: ['M10.5 2.5l3 3L6 13H3v-3z'],
  chevronDown: ['M4 6l4 4 4-4'],
  chevronUp: ['M4 10l4-4 4 4'],
  identify: ['M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2'],
  power: ['M8 1.5v6', 'M4.5 4a5 5 0 1 0 7 0'],
  play: ['M5 3l8 5-8 5z'],
  // Map navigation: Pan (a hand), Orbit (a path around a point), and the orbit pad's turn and tilt steps.
  hand: ['M5.5 8.5V3.8a1 1 0 0 1 2 0V7.5', 'M7.5 7V2.8a1 1 0 0 1 2 0V7', 'M9.5 7V3.6a1 1 0 0 1 2 0V8', 'M11.5 7.5V5.6a1 1 0 0 1 2 0V10a4.5 4.5 0 0 1-4.5 4.5H8.4a4 4 0 0 1-3.3-1.8L2.8 9.3a1.1 1.1 0 0 1 1.8-1.2l.9 1.2'],
  orbit: ['M3.2 11A5.5 5.5 0 1 1 8 13.5', 'M10 12.2 8 13.5l1.4 1.9', 'M6.3 10V6.7L8 5.6l1.7 1.1V10z'],
  turnLeft: ['M14 11a5 5 0 0 0-10 0', 'M6.2 9 4 11.2 1.8 9'],
  turnRight: ['M2 11a5 5 0 0 1 10 0', 'M9.8 9 12 11.2 14.2 9'],
  tiltUp: ['M1.5 13.5h13l-3-3.5h-7z', 'M8 8V2', 'M5.8 4.2 8 2l2.2 2.2'],
  tiltDown: ['M1.5 13.5h13l-3-3.5h-7z', 'M8 2v6', 'M5.8 5.8 8 8l2.2-2.2'],
  // The map's home position (toolbar Home button, its menu, the palette).
  home: ['M2 7.5 8 2.5l6 5', 'M3.75 6.25v7.25h3v-4h2.5v4h3V6.25'],
};

/** An icon as an SVG element; `s` is ctx.s (SVG builder bound to the document). */
export function icon(s, name, extra = {}) {
  const paths = PATHS[name] || PATHS.info;
  return s('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false', class: 'ico', ...extra }, ...paths.map((d) => s('path', { d })));
}
