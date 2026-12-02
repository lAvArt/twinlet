// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Text for the About screen that must stay word for word with the design documents. The network disclosure is
// docs/design/06-branding-marketing.md § Network disclosure (verbatim, also in the README and on the site); the
// Twinise sentences are the approved set in 06 § Claims check and 08-decisions.md (5, 11, 12). These are kept in
// one place, in English, because they are legal and privacy statements: a translation must be reviewed, not
// machine-filled. A unit test compares them with the README.

export const COPYRIGHT = 'Copyright (c) 2026 Twinise and LAS Leicester Ltd';
export const LICENCE = 'MIT licence.';
export const TRADEMARK = 'The Twinise name and logo are trademarks of their owner and are not covered by the MIT licence.';

export const BRAND = {
  mark: 'Powered by Twinise',
  owner: 'A Twinise open-source project',
  clarifier: 'Twinlet is built and maintained with the support of Twinise. It runs entirely on your computer and does not connect to Twinise or anyone else.',
  cta: 'Discover what Twinise can do at full scale →',
};

// CR4: the edge of the tool, stated as facts about Twinlet only. No upsell, no statement about anyone else.
export const LIMITS = 'Twinlet is built for one desk: one computer, one person, tens of devices, a network you trust, and about a month of history. It has no accounts, no remote access and no encryption on the local network. That is on purpose; it keeps the whole thing understandable.';

export const DISCLOSURE_HEAD = ['Twinlet connects to', 'When', 'Sends', 'Can be turned off'];
export const DISCLOSURE_ROWS = [
  ['The Overpass API (public OpenStreetMap data server; address configurable)', 'Only when you or your agent download a map area', 'The rectangle\'s coordinates', 'Yes: map.network = false, or import a file'],
  ['Nominatim (public OpenStreetMap place search)', 'Only when you or your agent search for a place', 'The search text', 'Yes: map.geocoder = "off"'],
  ['This project\'s GitHub release page', 'When you press Set up or Update in the panel', 'A plain download request for the runtime (checked against a SHA-256 in the plugin before use)', 'It is the install; nothing is fetched without the click'],
  ['The Arduino project\'s release page and the Arduino and board vendors\' package servers, through arduino-cli', 'Only when you first build for a board family, after you approve', 'What a download of arduino-cli and a board package sends', 'Yes: do not install; an existing arduino-cli and installed cores are used as they are'],
  ['This project\'s repository on GitHub (the board catalogue, boards.json)', 'Only when you or your agent ask for a newer board catalogue', 'A plain download request for the file and its SHA-256', 'Yes: internet features off in Settings; the built-in catalogue keeps working'],
  ['The Urban Observatory API (Newcastle University\'s public sensor data)', 'Only when you or your agent load the optional city demo, the first time', 'Requests for its sensor list and one recorded day', 'Yes: internet features off in Settings; the bundled demo needs nothing'],
  ['Devices on your own network or cable', 'When you connect them', 'The protocol in docs/design/02-protocols.md', 'Yes: LAN listening is off by default'],
];
export const DISCLOSURE_TAIL = 'Nothing else. No account, no keys, no analytics, no automatic update check, no crash reports. The studio page is sealed to this computer (its content policy allows no other host). Loading or enabling the plugin contacts nothing. The "Discover Twinise" link opens your browser only if you click it; it carries a campaign tag in the URL (utm_source=twinlet) so the website can count arrivals, and nothing about you or your devices.';

export const THIRD_PARTY = [
  { name: 'MapLibre GL JS 6.20.0', licence: 'BSD-3-Clause', note: 'Map rendering (loaded from the runtime, never from the web).' },
  { name: 'three.js 0.187.0', licence: 'MIT', note: '3D models on the map.' },
  { name: 'OpenStreetMap data', licence: 'ODbL 1.0', note: '© OpenStreetMap contributors. Map areas, including the bundled demo area.' },
  { name: 'Space Grotesk', licence: 'SIL Open Font License 1.1', note: 'The words of the "Powered by" mark, as outlines.' },
];

// Shown under "Third-party licences" in About, after THIRD_PARTY (kept in step with THIRD_PARTY_NOTICES.md).
export const EXTRA_PARTY = [
  { name: 'Urban Observatory sensor data', licence: 'CC BY 4.0', note: '© Newcastle University, Urban Observatory. The bundled demo and the optional city demo.' },
  { name: 'arduino-cli', licence: 'GPL-3.0', note: 'Not included: your own copy is used, or the pinned release is downloaded after you approve, and run as a separate program.' },
  { name: 'Rust crates in the runtime', licence: 'MIT, Apache-2.0, BSD and similar permissive licences', note: 'The full list with versions is in THIRD_PARTY_NOTICES.md.' },
  { name: 'SQLite', licence: 'Public domain', note: 'Bundled through rusqlite.' },
];

// Links in About. Only the project's own repository (contracts/project.json urls.open_allowed): opened in the
// browser by a click, with nothing added to the address.
const REPO = 'https://github.com/lAvArt/twinlet';
export const LINKS = {
  readme: `${REPO}#readme`,
  agent: `${REPO}#ask-your-agent`,
  doctor: `${REPO}#support`,
  issue: `${REPO}/issues/new/choose`,
  licence: `${REPO}/blob/main/LICENSE`,
  notices: `${REPO}/blob/main/THIRD_PARTY_NOTICES.md`,
};

// CR3 / 06 § Newcastle demo rules. The recording date and the citation (as published by Newcastle University) come from
// the demo's own metadata, demo/demo.json; a unit test keeps them in step. Without a date the sentence leaves it out.
export const DEMO = {
  chip: 'Demo: recorded public data, replayed. Not live.',
  credit: 'Sensor data © Newcastle University, Urban Observatory, CC BY 4.0.',
  citation: 'James, PM; Dawson, RJ; Harris, N; Joncyzk, J (2014). Urban Observatory Environment. Newcastle University. Dataset. doi:10.17634/154300-19',
  replayed: (date) => (date ? `Recorded ${date} and replayed on this computer.` : 'Recorded and replayed on this computer.'),
  noAffiliation: 'Twinlet and Twinise are not affiliated with or endorsed by Newcastle University or the Urban Observatory.',
  recorded: '30 November 2026',
};
