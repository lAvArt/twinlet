// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The serial monitor in the drawer (05-ux.md § Serial tab; the studio keeps all 5,000 lines).
//
// Left: one card per port, folded to one line (state dot and word, name, board or "Which board?", its one main
// action). Unfolded: adapter, USB id, by-id path, the board choice and the port's other actions. Right: the log of
// the selected port, with line kinds set apart (received, sent, Twinlet's notes, values, errors), follow with "jump
// to latest", pause, filter with highlighted matches, timestamps, copy and save, live values with a mini chart, a
// send box with history and quick-send chips, and a status bar. Every line from a board is untrusted text and is
// only ever set through textContent. The pure parts live in lib/monitor.js, shared in behaviour with the panel.

import { previewBridge, slug, sparkline } from '../lib/models.js';
import {
  baudHint, boardChoice, chipBadge, classifyLine, clockText, findMatches, foldBoot, hexText, historyAdd, historyStep, LINE_GLYPHS,
  lineMatches, logFileName, logText, markKey, markToggle, matchSegments, metricSeries, niceTicks, normaliseLayout, plotData,
  plotPoints, plotZoom, portShortName, portStatus, quickSends, shownText, statusBar, stepMatch, timeText, usbId, valuesAt, writeParams,
} from '../lib/monitor.js';
import { PREFS_KEY as DEVICE_PREFS_KEY, readPrefs as readDevicePrefs } from '../lib/devmgr.js';
import { rerender } from '../lib/dom.js';
import { ring, setPorts } from '../lib/store.js';
import { BAUD_RATES, DEFAULT_BAUD } from '../lib/version.js';

const PREFS_KEY = 'twinlet.serial.prefs';
const VIEW_KEY = 'twinlet.serial.view';
const HISTORY_KEY = 'twinlet.serial.history';
const EXPANDED_KEY = 'twinlet.serial.expanded';
// How the monitor is laid out, per adapter (log or plot, wrap, hex, times, boot lines, panels, plot window), and the
// last layout used, which a port seen for the first time starts from.
const LAYOUT_KEY = 'twinlet.serial.layout';
const LAYOUT_LAST_KEY = 'twinlet.serial.layout.last';
const fkSel = (key) => `[data-fk="${String(key).replace(/["\\]/g, '\\$&')}"]`;
const KV_SPLIT = /([A-Za-z_][\w.]{0,23})(\s*[=:]\s*)(-?\d+(?:\.\d+)?)(?![\w.])/g;

function load(win, key, fallback) {
  try {
    const v = JSON.parse(win.localStorage.getItem(key) || 'null');
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
function add(el, ...kids) {
  for (const k of kids.flat()) if (k) el.appendChild(k);
  return el;
}
function save(win, key, value) {
  try { win.localStorage.setItem(key, JSON.stringify(value)); } catch { /* private window: not remembered */ }
}
function loadPrefs(win) {
  const prefs = load(win, PREFS_KEY, {});
  if (!prefs || typeof prefs !== 'object') return {};
  // Earlier studios kept the board choice here too; the daemon keeps it now, so a stale copy is dropped.
  for (const v of Object.values(prefs)) if (v && typeof v === 'object') delete v.board;
  return prefs;
}

/**
 * The baud rate is remembered per adapter (its USB identity), not per /dev name, in this browser. The board choice
 * is kept by the daemon (`serial.set_board`, by USB serial number) and comes back as SerialPort.board.
 */
export function adapterKey(port) {
  const u = port?.usb;
  return u ? `${u.vid}:${u.pid}:${u.serial || u.by_id || ''}` : port?.port || '';
}

/** The board a person chose for this port (SerialPort.board), or null. */
export function boardOf(port) {
  return typeof port?.board === 'string' && port.board ? port.board : null;
}

/** The chosen board's name when it is one of the candidates, else its FQBN. */
export function chosenName(port) {
  return boardOf(port) ? boardChoice(port).name : '';
}

/**
 * One log line: a gutter glyph for its kind, an optional time, and the text (values and matches set apart).
 * opts: time ('off' | 'clock' | 'since' | 'delta'; `timestamps: true` = 'clock'), firstTs/prevTs for the relative
 * times, query (highlighted), hex (bytes instead of text), marked, sentTitle (tooltip of a line you sent).
 */
export function lineNode(ctx, line, opts = {}) {
  const { h } = ctx;
  const { query = '', hex = false, marked = false } = opts;
  const time = opts.time ?? (opts.timestamps ? 'clock' : 'off');
  const kind = classifyLine(line);
  const node = h('span', { class: ['ln', kind, marked && 'marked', hex && line.dir !== 'info' && 'hex'], dataset: { k: markKey(line) }, title: kind === 'tx' ? opts.sentTitle || null : null });
  node.appendChild(h('span', { class: 'g', 'aria-hidden': 'true', text: LINE_GLYPHS[kind] }));
  if (time !== 'off') node.appendChild(h('span', { class: 'ts', text: time === 'clock' ? clockText(line.ts) : timeText(time, line.ts, opts.firstTs, opts.prevTs) }));
  const text = shownText(line);
  const body = h('span', { class: 'tx' });
  if (hex && line.dir !== 'info') {
    const x = hexText(line.text);
    body.appendChild(h('span', { class: 'hx', text: x.hex }));
    body.appendChild(h('span', { class: 'as', text: `|${x.ascii}|` }));
    if (x.more) body.appendChild(h('span', { class: 'more', text: `+${x.more}` }));
  } else if (query) {
    for (const seg of matchSegments(text, query)) body.appendChild(seg.match ? h('mark', { text: seg.text }) : ctx.doc.createTextNode(seg.text));
  } else if (kind === 'data') {
    let i = 0;
    for (const m of text.matchAll(KV_SPLIT)) {
      if (m.index > i) body.appendChild(ctx.doc.createTextNode(text.slice(i, m.index)));
      body.appendChild(h('span', { class: 'k', text: m[1] + m[2] }));
      body.appendChild(h('span', { class: 'v', text: m[3] }));
      i = m.index + m[0].length;
    }
    if (i < text.length) body.appendChild(ctx.doc.createTextNode(text.slice(i)));
  } else {
    body.appendChild(ctx.doc.createTextNode(text));
  }
  node.appendChild(body);
  return node;
}

export function mountSerial(ctx) {
  const { h, s, clear, t } = ctx;
  const pane = ctx.el('pane-serial');
  const prefs = loadPrefs(ctx.win);
  const saved = load(ctx.win, VIEW_KEY, {}) || {};
  let history = (load(ctx.win, HISTORY_KEY, []) || []).filter((x) => typeof x === 'string').slice(-30);
  const expanded = new Map(Object.entries(load(ctx.win, EXPANDED_KEY, {}) || {}));
  let access = 'ok';
  let fix = null;
  let selected = null;
  // Follow starts on; the ending is one choice for every port.
  const view = { follow: true, paused: false, pausedTs: 0, filter: '', cur: -1, ending: ['lf', 'crlf', 'cr', 'none'].includes(saved.ending) ? saved.ending : 'lf' };
  // The layout: per adapter, starting from the last one used. Studios before the layout kept only times and chart.
  const layouts = load(ctx.win, LAYOUT_KEY, {}) || {};
  let lastLayout = normaliseLayout(load(ctx.win, LAYOUT_LAST_KEY, null), { time: saved.timestamps === false ? 'off' : 'clock', chart: saved.chart !== false });
  let lay = lastLayout;
  const marks = new Map(); // port -> [{key, seq, ts, text}] (this session only: seq restarts when a port reopens)
  const dismissed = new Set(); // `${port}:${hint}` suggestions a person closed
  const bootOpen = new Set(); // mark keys of the first line of boot folds a person unfolded
  let menuOpen = null; // which toolbar menu stays open across a rebuild
  let cursorK = null; // the keyboard line cursor in the log (mark key)
  let rendered = { port: null, count: 0, first: null, lastTs: null, lastBoot: false };
  let pausedAt = 0; // lines on screen when paused
  let unseen = 0; // lines that arrived while scrolled up
  let adoptOpen = false;
  let changing = new Set(); // ports whose board choice is being changed
  let histIndex = null;
  let draft = '';

  const portsEl = h('ul', { class: 'ports', role: 'list', 'aria-label': t('serial.ports') });
  const portsCol = h('div', { class: 'ports-col' },
    h('div', { class: 'ports-head' },
      h('h3', { class: 'section-title', text: t('serial.ports') }),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'ghost small', text: t('serial.look_again'), title: t('serial.look_again_hint'), onclick: () => refreshPorts() })),
    portsEl);
  const monitor = h('div', { class: 'monitor' });
  const serialEl = h('div', { class: 'serial' }, portsCol, monitor);
  pane.appendChild(serialEl);
  // Drag handles (app.js ctx.panes): between the ports list and the monitor, and before the live values.
  const portsGrip = h('div', { class: 'col-grip ports-grip', dataset: { fk: 'grip:ports' } });
  serialEl.appendChild(portsGrip);
  ctx.panes?.column(portsGrip, 'ports');
  let liveGrip = null;
  let liveSplit = null;

  const portList = () => [...ctx.store.state.ports.values()];
  const linesOf = (port) => ctx.store.state.serial.get(port)?.lines || [];

  async function refreshPorts() {
    try {
      const r = await ctx.rpc.call('serial.ports', {});
      access = r.access;
      fix = r.fix ?? null;
      ctx.store.update(['ports'], (st) => setPorts(st, r.ports));
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  function stateWord(p) {
    const st = portStatus(p);
    if (st.key === 'busy') return t('serial.state.external', p.holder || t('serial.another_program'));
    if (st.key === 'away') return p.native_usb ? t('serial.state.away_native') : t('serial.state.away');
    return t(`serial.state.${st.key}`);
  }

  function boardLine(p) {
    const b = boardChoice(p);
    if (b.mode === 'chosen' || b.mode === 'identified') return { text: b.name, ask: false };
    if (b.mode === 'ask') return { text: t('serial.which_short'), ask: true };
    return { text: b.name || chipBadge(p), ask: false };
  }

  // ---- port cards ----

  function setExpanded(port, on) {
    if (on) expanded.set(port, true); else expanded.delete(port);
    save(ctx.win, EXPANDED_KEY, Object.fromEntries(expanded));
  }

  function primaryButton(p) {
    const st = portStatus(p);
    const label = { close: t('serial.close'), open: t('serial.open'), allow: t('serial.allow_short'), retry: t('serial.try_again'), wait: t('serial.wait') }[st.primary];
    const run = { close: () => close(p.port), open: () => open(p.port), allow: () => allowAccess(), retry: () => refreshPorts(), wait: null }[st.primary];
    return h('button', {
      type: 'button', class: ['pc-main', st.primary === 'open' || st.primary === 'allow' ? 'primary' : ''], dataset: { fk: `port:${p.port}:main` },
      'aria-label': `${label} ${p.port}`, disabled: !run, text: label, onclick: (ev) => { ev.stopPropagation(); select(p.port); run?.(); },
    });
  }

  // The port cards are patched in place (lib/dom.js): a card being read, the focused button and the list's scroll
  // position survive port changes (re-focusing a rebuilt card used to scroll it back into view).
  function renderPorts() {
    rerender(portsEl, () => {
      const ports = portList();
      portsCol.classList.toggle('none', !ports.length);
      if (!ports.length) {
        return [h('li', { class: 'empty-state', dataset: { key: 'empty' } },
          h('strong', { text: t('serial.none_title') }),
          h('p', { text: t('serial.none_body') }),
          h('p', { class: 'hint', text: t('serial.none_hint') }))];
      }
      if (!selected || !ctx.store.state.ports.has(selected)) selected = (ports.find((p) => p.state === 'monitor' || p.state === 'device') || ports[0]).port;
      return ports.map((p) => portCard(p));
    }, portsCol);
  }

  function portCard(p) {
    const st = portStatus(p);
    const isSel = p.port === selected;
    const open = expanded.has(p.port);
    const bl = boardLine(p);
    const detailId = `pc-detail-${slug(p.port)}`;
    const head = h('button', {
      type: 'button', class: 'pc-head', dataset: { fk: `port:${p.port}:head`, port: p.port }, 'aria-expanded': String(open), 'aria-controls': detailId,
      'aria-current': isSel ? 'true' : null, title: p.port,
      // A click selects the port and unfolds its card; a second click on the selected port folds it again.
      onclick: () => { const wasSel = selected === p.port; setExpanded(p.port, wasSel ? !open : true); select(p.port); },
      onkeydown: (ev) => portKey(ev, p),
    },
    h('span', { class: ['pc-dot', `st-${st.key}`], 'aria-hidden': 'true', text: st.glyph }),
    h('span', { class: 'pc-name', text: portShortName(p.port) }),
    h('span', { class: ['pc-board', bl.ask && 'ask'], text: bl.text }),
    h('span', { class: ['pc-state', `st-${st.key}`], text: stateWord(p) }),
    h('span', { class: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }));
    return h('li', { class: ['port', isSel && 'selected', open && 'expanded', `st-${st.key}`], dataset: { port: p.port, key: `li:port:${p.port}` } },
      h('div', { class: 'pc-row' }, head, primaryButton(p)),
      open ? portDetail(p, detailId) : null);
  }

  function portKey(ev, p) {
    const heads = [...portsEl.querySelectorAll('.pc-head')];
    const i = heads.indexOf(ev.currentTarget);
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const next = heads[Math.max(0, Math.min(heads.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)))];
      if (next) { select(next.dataset.port); portsEl.querySelector(fkSel(next.dataset.fk))?.focus(); }
    } else if (ev.key === 'ArrowRight' && !expanded.has(p.port)) {
      ev.preventDefault(); setExpanded(p.port, true); renderPorts();
    } else if ((ev.key === 'ArrowLeft' || ev.key === 'Escape') && expanded.has(p.port)) {
      ev.preventDefault(); ev.stopPropagation(); setExpanded(p.port, false); renderPorts();
    } else if (ev.key === 'o' || ev.key === 'O') {
      ev.preventDefault(); ev.stopPropagation(); toggleOpen(p.port);
    }
  }

  function portDetail(p, id) {
    const st = portStatus(p);
    const u = p.usb || {};
    const facts = [
      [t('serial.f.adapter'), p.chip || p.product || '—'],
      [t('serial.f.usb_id'), usbId(p) || '—'],
      u.serial ? [t('serial.f.serial'), u.serial] : null,
      u.by_id ? [t('serial.f.by_id'), u.by_id] : null,
      [t('serial.f.port'), p.port],
    ].filter(Boolean);
    const device = p.device_id ? ctx.store.state.devices.get(p.device_id) : null;
    return h('div', { class: 'pc-detail', id, role: 'region', 'aria-label': t('serial.details_for', p.port) },
      h('div', { class: 'badges' },
        chipBadge(p) ? h('span', { class: 'badge', text: chipBadge(p) }) : null,
        usbId(p) ? h('span', { class: 'badge mono', text: usbId(p) }) : null,
        p.native_usb ? h('span', { class: 'badge', title: t('serial.native_hint'), text: t('serial.native') }) : null),
      st.key === 'denied' ? accessBlock() : null,
      st.key === 'busy' ? h('p', { class: 'note' }, h('strong', { text: t('serial.busy_title') }), ' ', t('serial.busy_body', p.holder || t('serial.another_program'))) : null,
      st.key === 'away' ? h('p', { class: 'note', text: p.native_usb ? t('serial.away_native') : t('serial.away') }) : null,
      boardBlock(p),
      h('div', { class: 'pc-actions' },
        device
          ? h('button', { type: 'button', dataset: { fk: `port:${p.port}:device` }, text: t('serial.is_device', device.name), onclick: () => ctx.select({ kind: 'device', id: device.id }) })
          : h('button', { type: 'button', dataset: { fk: `port:${p.port}:adopt` }, disabled: !st.isOpen || st.key === 'flashing', title: st.isOpen ? '' : t('serial.adopt_needs_open'), text: t('serial.make_device'), onclick: () => { select(p.port); adoptOpen = true; renderMonitor(true); } }),
        h('button', { type: 'button', dataset: { fk: `port:${p.port}:flash` }, text: t('serial.flash'), disabled: st.key === 'denied', onclick: () => ctx.drawer.open('sketch', { port: p.port, deviceId: p.device_id || null, board: boardOf(p) }) }),
        st.isOpen && st.key !== 'flashing' ? h('button', { type: 'button', dataset: { fk: `port:${p.port}:restart` }, text: t('serial.restart'), title: t('serial.restart_hint'), onclick: () => open(p.port, { reset: true }) }) : null),
      st.isOpen ? h('p', { class: 'hint', text: t('serial.restart_hint') }) : null,
      h('details', { class: 'more' }, h('summary', { text: t('serial.boot_title') }), h('p', { class: 'hint', text: t('serial.boot_body') })),
      h('dl', { class: 'kv facts' }, facts.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { class: 'mono', text: String(v) })])));
  }

  function boardBlock(p) {
    const b = boardChoice(p);
    const fk = (x) => ({ fk: `port:${p.port}:board:${x}` });
    if (b.mode === 'unknown') return null;
    if ((b.mode === 'chosen' || b.mode === 'identified') && !changing.has(p.port)) {
      return h('div', { class: 'board-pick done' },
        h('span', {}, h('span', { class: 'muted', text: t('serial.board') + ' ' }), h('strong', { text: b.name }), ' ',
          h('span', { class: 'hint', text: b.mode === 'chosen' ? t('serial.board_yours') : t('serial.board_from', b.why || usbId(p)) })),
        b.candidates.length > 1 || b.mode === 'chosen' ? h('button', { type: 'button', class: 'ghost small', dataset: fk('change'), text: t('serial.board_change'), onclick: () => { changing.add(p.port); renderPorts(); } }) : null,
        b.mode === 'chosen' ? h('button', { type: 'button', class: 'ghost small', dataset: fk('forget'), text: t('serial.board_forget'), onclick: () => pickBoard(p, null) }) : null);
    }
    const likely = b.likely || b.candidates[0];
    const others = b.candidates.filter((c) => c !== likely);
    const other = h('select', { 'aria-label': t('serial.board_other'), dataset: fk('other'), onchange: (ev) => { const v = ev.target.value; if (v === '-') pickBoard(p, null); else if (v) pickBoard(p, v); } },
      h('option', { value: '', text: t('serial.board_other') }),
      others.map((c) => h('option', { value: c.fqbn, text: c.name })),
      h('option', { value: '-', text: t('serial.something_else') }));
    return h('div', { class: 'board-pick ask', role: 'group', 'aria-label': t('serial.which_title') },
      h('strong', { text: t('serial.which_title') }),
      h('p', { class: 'hint', text: t('serial.which_body') }),
      likely ? h('div', { class: 'field-row' },
        h('button', { type: 'button', class: 'primary', dataset: fk('likely'), title: likely.why || '', text: t('serial.board_use', likely.name), onclick: () => pickBoard(p, likely.fqbn) }),
        h('span', { class: 'hint', text: t('serial.board_likely') })) : null,
      h('div', { class: 'field-row' }, other,
        h('button', { type: 'button', class: 'ghost small', dataset: fk('identify'), text: t('serial.identify_passive'), onclick: () => identify(p, 'passive') })),
      h('details', { class: 'more' }, h('summary', { text: t('serial.identify_more') }),
        h('p', { class: 'hint', text: t('serial.identify_reset_hint') }),
        h('button', { type: 'button', class: 'small', dataset: fk('reset'), text: t('serial.identify_reset'), onclick: () => identify(p, 'reset') })),
      changing.has(p.port) ? h('button', { type: 'button', class: 'ghost small', dataset: fk('keep'), text: t('common.cancel'), onclick: () => { changing.delete(p.port); renderPorts(); } }) : null);
  }

  function accessBlock() {
    return h('div', { class: 'access', role: 'region', 'aria-label': t('serial.denied_title') },
      h('strong', { text: t('serial.denied_title') }),
      h('p', { text: t('serial.denied_body') }),
      h('div', { class: 'field-row' }, h('button', { type: 'button', class: 'primary', text: t('serial.allow'), onclick: allowAccess })),
      h('details', {}, h('summary', { text: t('serial.what_this_does') }),
        h('p', { text: t('serial.what_body') }),
        h('p', { class: 'mono', text: '/etc/udev/rules.d/70-twinlet-serial.rules' }),
        h('p', { text: t('serial.group_alt') }),
        h('p', { class: 'mono', text: 'sudo usermod -aG uucp $USER' })),
      fix ? h('p', { class: 'hint', text: fix }) : null);
  }

  // ---- actions ----

  function select(port, { expand } = {}) {
    const changed = selected !== port;
    selected = port;
    if (expand !== undefined) setExpanded(port, !!expand);
    if (changed) { adoptOpen = false; view.paused = false; unseen = 0; view.follow = true; view.cur = -1; histIndex = null; cursorK = null; loadLayout(); }
    renderPorts();
    portsEl.querySelector(fkSel(`port:${port}:head`))?.scrollIntoView?.({ block: 'nearest' });
    renderMonitor(true);
    const p = ctx.store.state.ports.get(port);
    if (changed && p && portStatus(p).isOpen && !linesOf(port).length) backfill(port);
  }

  /** Reads what the daemon already holds for a port: newest first, then older pages up to the 5,000-line ring. */
  async function backfill(port) {
    try {
      const first = await ctx.rpc.call('serial.read', { port, max_lines: 500 });
      ring(ctx.store.state, port).push(first.lines);
      let from = Math.max(0, (first.next_seq ?? 0) - 5000);
      const target = first.lines?.[0]?.seq ?? 0;
      for (let i = 0; i < 9 && from < target; i++) {
        const page = await ctx.rpc.call('serial.read', { port, since_seq: from, max_lines: 500 });
        if (!page.lines?.length) break;
        ring(ctx.store.state, port).push(page.lines);
        const last = page.lines[page.lines.length - 1].seq;
        if (last <= from) break;
        from = last;
      }
      ctx.store.update(['serial:' + port]);
    } catch (err) {
      if (err.code !== 'SERIAL_NOT_OPEN') ctx.toaster.error(err);
    }
  }

  /** The speed to open a port at: the one chosen in the monitor, else the device's own (Settings), else the port's. */
  function baudFor(p) {
    const dev = p?.device_id ? ctx.store.state.devices.get(p.device_id) : [...ctx.store.state.devices.values()].find((d) => d.transport?.type === 'serial' && d.transport.port === p?.port);
    const own = dev?.transport?.type === 'serial' && Number.isInteger(dev.transport.baud) ? dev.transport.baud : null;
    return prefs[adapterKey(p)]?.baud || own || p?.baud || DEFAULT_BAUD;
  }

  /** The device's own serial choices from its Settings (kept in this browser until the daemon keeps them, D5). */
  function devicePrefs(p) {
    const dev = p?.device_id ? ctx.store.state.devices.get(p.device_id) : [...ctx.store.state.devices.values()].find((d) => d.transport?.type === 'serial' && d.transport.port === p?.port);
    if (!dev) return null;
    let all = {};
    try { all = readDevicePrefs(ctx.win?.localStorage?.getItem(DEVICE_PREFS_KEY)); } catch { /* private window */ }
    return all[dev.id] || null;
  }

  async function open(port, { reset = false } = {}) {
    const p = ctx.store.state.ports.get(port);
    const baud = baudFor(p);
    const own = devicePrefs(p);
    // "Restart the board each time the port is opened" (off unless chosen); the line ending the device was set to.
    if (own?.reset_on_open) reset = true;
    if (own?.line_ending && ['lf', 'crlf', 'cr', 'none'].includes(own.line_ending)) view.ending = own.line_ending;
    try {
      // Restarting the board (DTR/RTS) goes through the approval path; reading alone does not need it.
      const params = { port, baud, reset, line_ending: view.ending };
      const r = reset ? await ctx.approvals.act('serial.open', params) : await ctx.rpc.call('serial.open', params);
      ctx.store.update(['ports'], (st) => {
        const cur = st.ports.get(port);
        const got = r.port && r.port.port === port ? r.port : null;
        st.ports.set(port, { ...(cur || { port }), ...(got || {}), state: got?.state || 'monitor', baud: got?.baud ?? baud, away: false });
      });
      if (reset) ring(ctx.store.state, port).mark(t('serial.reset_marker'));
      await backfill(port);
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  async function close(port) {
    try {
      await ctx.rpc.call('serial.close', { port });
      ctx.store.update(['ports'], (st) => {
        const cur = st.ports.get(port);
        if (cur) st.ports.set(port, { ...cur, state: 'closed' });
      });
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  function toggleOpen(port = selected) {
    const p = ctx.store.state.ports.get(port);
    if (!p) return;
    const st = portStatus(p);
    if (st.primary === 'close') close(p.port);
    else if (st.primary === 'open') open(p.port);
    else if (st.primary === 'allow') allowAccess();
    else if (st.primary === 'retry') refreshPorts();
  }

  async function sendLine(port, text) {
    if (!text && view.ending === 'none') return false;
    try {
      // A person typing here is the approval for the write (05-ux.md); the daemon decides whether it still asks.
      // The ending is appended here, so the choice works whatever the port was opened with.
      await ctx.approvals.act('serial.write', writeParams(port, text, view.ending));
      history = historyAdd(history, text);
      save(ctx.win, HISTORY_KEY, history);
      histIndex = null;
      return true;
    } catch (err) {
      ctx.toaster.error(err);
      return false;
    }
  }

  async function pickBoard(p, fqbn) {
    changing.delete(p.port);
    try {
      const r = await ctx.rpc.call('serial.set_board', { port: p.port, fqbn: fqbn || null });
      ctx.store.update(['ports'], (st) => {
        const cur = st.ports.get(p.port);
        const got = r?.port && r.port.port === p.port ? r.port : null;
        if (cur) st.ports.set(p.port, { ...cur, ...(got || {}), board: got && 'board' in got ? got.board : fqbn || null });
      });
    } catch (err) {
      ctx.toaster.error(err);
      return;
    }
    // A port that is already a device also gets the board on the device itself, as before.
    if (p.device_id && fqbn) {
      try { await ctx.rpc.call('device.update', { device_id: p.device_id, board: fqbn }); } catch (err) { ctx.toaster.error(err); }
    }
  }

  async function identify(p, probe) {
    try {
      const r = await ctx.approvals.act('board.identify', { port: p.port, probe });
      ctx.store.update(['ports'], (st) => {
        const cur = st.ports.get(p.port);
        if (cur) st.ports.set(p.port, { ...cur, candidates: r.candidates || cur.candidates });
      });
      if (r.fqbn) pickBoard(p, r.fqbn);
      else ctx.toaster.toast({ title: t('serial.identify_many'), message: (r.evidence || []).join(' · ') });
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  async function allowAccess() {
    try {
      const r = await ctx.approvals.act('serial.request_access', { method: 'udev' });
      if (r.access === 'ok') ctx.toaster.toast({ title: t('serial.access_ok') });
      else ctx.toaster.toast({ title: t('serial.access_unchanged') });
    } catch (err) {
      if (err.code === 'APPROVAL_DENIED_LOCAL' || err.code === 'APPROVAL_DENIED') ctx.toaster.toast({ title: t('serial.access_unchanged') });
      else ctx.toaster.error(err);
    }
    refreshPorts();
  }

  async function adopt(p, name, format) {
    try {
      const r = await ctx.rpc.call('serial.adopt', { port: p.port, id: slug(name), name, bridge: { format }, ...(boardOf(p) ? { board: boardOf(p) } : {}) });
      if (r.device) ctx.store.update(['devices', 'ports'], (st) => {
        st.devices.set(r.device.id, r.device);
        const cur = st.ports.get(p.port);
        if (cur) st.ports.set(p.port, { ...cur, device_id: r.device.id, state: 'device' });
      });
      adoptOpen = false;
      ctx.toaster.toast({ title: t('serial.adopted', r.device?.name || name) });
      renderMonitor(true);
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  /** The lines on screen: in Filter mode only the matching ones; in Find mode all of them (matches are marked). */
  function shownLines(port = selected) {
    const all = linesOf(port);
    return lay.find || !view.filter ? all : all.filter((l) => lineMatches(l, view.filter));
  }

  async function copyText(text, title) {
    try {
      await ctx.win.navigator.clipboard.writeText(text);
      ctx.toaster.toast({ title, ms: 2500 });
      return true;
    } catch {
      ctx.toaster.toast({ title: t('common.copy_failed'), kind: 'error' });
      return false;
    }
  }

  async function copyLog() {
    const sel = ctx.win.getSelection?.();
    const inLog = sel && logEl && !sel.isCollapsed && logEl.contains(sel.anchorNode);
    const text = inLog ? String(sel) : logText(shownLines(), lay.time !== 'off');
    try {
      await ctx.win.navigator.clipboard.writeText(text);
      ctx.toaster.toast({ title: inLog ? t('serial.copied_selection') : t('serial.copied_lines', shownLines().length), ms: 2500 });
    } catch {
      ctx.toaster.toast({ title: t('common.copy_failed'), kind: 'error' });
    }
  }

  function saveLog() {
    const p = ctx.store.state.ports.get(selected);
    if (!p) return;
    const name = logFileName(p.port, Date.now());
    const blob = new ctx.win.Blob([logText(shownLines(), true)], { type: 'text/plain' });
    const url = ctx.win.URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name, hidden: true });
    ctx.doc.body.appendChild(a);
    a.click();
    a.remove();
    ctx.win.setTimeout(() => ctx.win.URL.revokeObjectURL(url), 2000);
    ctx.toaster.toast({ title: t('serial.saved', name), ms: 4000 });
  }

  function adoptBox(p) {
    const preview = previewBridge(linesOf(p.port).slice(-300));
    const name = h('input', { type: 'text', id: 'adopt-name', value: p.board_guess ? t('serial.default_name') : '', maxlength: 60, required: true });
    const keys = preview ? Object.keys(preview.values) : [];
    return h('form', { class: 'adopt', onsubmit: (ev) => { ev.preventDefault(); if (name.value.trim()) adopt(p, name.value.trim(), preview?.format || 'auto'); } },
      h('strong', { text: preview ? t(`serial.looks_${preview.format}`, keys.join(', ')) : t('serial.looks_unknown') }),
      preview ? h('div', { class: 'mono hint', text: Object.entries(preview.values).map(([k, v]) => `${k} = ${v}`).join('   ') }) : null,
      h('label', { for: 'adopt-name', text: t('serial.device_name') }), name,
      h('div', { class: 'field-row' },
        h('button', { type: 'submit', class: 'primary', text: t('serial.make_device') }),
        h('button', { type: 'button', text: t('common.cancel'), onclick: () => { adoptOpen = false; renderMonitor(true); } })));
  }

  // ---- monitor ----

  let logEl = null;
  let jumpEl = null;
  let liveEl = null;
  let statusEl = null;
  let countEl = null;
  let pauseBtn = null;
  let suggestEl = null;
  let suggestKey = null;
  let plotEl = null;
  let toolsEl = null; // Copy / Mark beside the line under the pointer or the keyboard cursor
  let toolsLine = null;
  let cursorNode = null;
  let marksSummary = null;
  let marksBody = null;
  let filterRefocus = false;
  let layoutPort = null;
  const kSel = (key) => `[data-k="${String(key).replace(/["\\]/g, '\\$&')}"]`;
  const hasClass = (el, c) => String(el?.className || '').split(' ').includes(c);

  function loadLayout() {
    const p = ctx.store.state.ports.get(selected);
    lay = normaliseLayout(p ? layouts[adapterKey(p)] : null, lastLayout);
    layoutPort = selected;
  }

  /** Changes the layout of the selected port (remembered for its adapter and as the last one used). */
  function setLay(patch, rebuild = true) {
    lay = normaliseLayout({ ...lay, ...patch }, lay);
    lastLayout = lay;
    const p = ctx.store.state.ports.get(selected);
    if (p) {
      const key = adapterKey(p);
      delete layouts[key];
      layouts[key] = lay;
      const keys = Object.keys(layouts);
      for (const old of keys.slice(0, Math.max(0, keys.length - 40))) delete layouts[old];
    }
    save(ctx.win, LAYOUT_KEY, layouts);
    save(ctx.win, LAYOUT_LAST_KEY, lay);
    if (rebuild) renderMonitor(true);
  }

  function renderMonitor(full = false) {
    if (full || rendered.port !== selected || !monitor.firstChild) buildMonitor(ctx.store.state.ports.get(selected));
    else appendLines();
  }

  function emptyState(p) {
    const st = portStatus(p);
    const box = h('div', { class: 'mon-empty' });
    if (st.key === 'closed') {
      add(box, h('strong', { text: t('serial.closed_title') }), h('p', { text: t('serial.closed_body') }),
        h('div', { class: 'field-row' }, h('button', { type: 'button', class: 'primary', id: 'serial-open', 'aria-keyshortcuts': 'O', text: t('serial.open_at', String(baudFor(p))), onclick: () => open(p.port) })));
    } else if (st.key === 'denied') {
      add(box, accessBlock());
    } else if (st.key === 'busy') {
      add(box, h('strong', { text: t('serial.busy_title') }), h('p', { text: t('serial.busy_body', p.holder || t('serial.another_program')) }),
        h('div', { class: 'field-row' }, h('button', { type: 'button', text: t('serial.try_again'), onclick: () => refreshPorts() })));
    } else if (st.key === 'away') {
      add(box, h('strong', { text: p.native_usb ? t('serial.away_native') : t('serial.away') }), h('p', { class: 'hint', text: t('serial.away_hint') }));
    } else {
      add(box, h('strong', { text: t('serial.listening', String(p.baud || baudFor(p))) }), h('p', { class: 'hint', text: t('serial.listening_hint') }));
    }
    return box;
  }

  /** A toolbar menu (a disclosure: Space/Enter opens it, Esc closes it); it stays open across a rebuild. */
  function menu(name, label, children, title) {
    const summary = h('summary', { class: 'menu-btn', dataset: { fk: `menu:${name}` }, title: title || null, text: label });
    const d = h('details', { class: 'menu', dataset: { menu: name } }, summary, h('div', { class: 'menu-body' }, children));
    d.addEventListener('toggle', () => { if (d.open) menuOpen = name; else if (menuOpen === name) menuOpen = null; });
    d.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && d.open) { ev.preventDefault(); ev.stopPropagation(); d.open = false; menuOpen = null; summary.focus(); }
    });
    if (menuOpen === name) d.open = true;
    return { el: d, summary };
  }

  function check(fk, label, on, fn, hint) {
    const box = h('input', { type: 'checkbox', checked: on, dataset: { fk } });
    box.addEventListener('change', () => fn(box.checked));
    return h('label', { class: 'menu-item', title: hint || null }, box, h('span', { text: label }));
  }

  function choice(fk, label, value, options, fn) {
    const sel = h('select', { dataset: { fk }, 'aria-label': label }, options.map(([v, text]) => h('option', { value: v, text, selected: v === value })));
    sel.addEventListener('change', () => fn(sel.value));
    return h('label', { class: 'menu-item' }, h('span', { text: label }), sel);
  }

  function setBaud(p, b) {
    const key = adapterKey(p);
    prefs[key] = { ...prefs[key], baud: Number(b) };
    save(ctx.win, PREFS_KEY, prefs);
    // Reopening at another speed reads only; nothing is written to the board.
    if (portStatus(p).isOpen) open(p.port);
    else renderMonitor(true);
  }

  function newestTs(port = selected) {
    const all = linesOf(port);
    return all.length ? all[all.length - 1].ts : Date.now();
  }

  function setPaused(on, ts) {
    view.paused = on;
    if (on) { pausedAt = shownLines().length; view.pausedTs = ts ?? newestTs(); }
    renderMonitor(true);
  }

  function buildMonitor(p) {
    const keepScroll = logEl && !view.follow && rendered.port === selected ? logEl.scrollTop : null;
    const active = ctx.doc.activeElement;
    const focusFk = active && monitor.contains(active) ? active.dataset?.fk : null;
    clear(monitor);
    if (layoutPort !== selected) loadLayout();
    rendered = { port: selected, count: 0, first: null, lastTs: null, lastBoot: false };
    logEl = jumpEl = liveEl = statusEl = countEl = pauseBtn = suggestEl = plotEl = toolsEl = cursorNode = marksSummary = marksBody = null;
    suggestKey = null;
    toolsLine = null;
    if (!p) {
      monitor.appendChild(h('div', { class: 'mon-empty' },
        h('strong', { text: t('serial.monitor_empty_title') }),
        h('p', { class: 'hint', text: t('serial.monitor_empty_body') })));
      return;
    }
    const st = portStatus(p);
    const bl = boardLine(p);
    const baud = h('select', { 'aria-label': t('serial.baud'), title: t('serial.baud_hint'), dataset: { fk: 'baud' }, onchange: () => setBaud(p, baud.value) },
      BAUD_RATES.map((b) => h('option', { value: String(b), text: t('serial.baud_n', String(b)), selected: b === baudFor(p) })));
    const toggle = (label, on, fn, extra = {}) => h('button', { type: 'button', class: ['toggle', 'small'], 'aria-pressed': String(on), text: label, onclick: fn, ...extra });
    pauseBtn = toggle(view.paused ? t('serial.resume') : t('serial.pause'), view.paused, () => setPaused(!view.paused), { title: t('serial.pause_hint'), dataset: { fk: 'pause' } });

    // Log or plot.
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': t('serial.mode') },
      ['log', 'plot'].map((m) => h('button', { type: 'button', class: 'small', 'aria-pressed': String(lay.mode === m), dataset: { fk: `mode:${m}` }, title: t(`serial.mode.${m}_hint`), text: t(`serial.mode.${m}`), onclick: () => { if (lay.mode !== m) setLay({ mode: m }); } })));

    // Search: Filter hides the other lines; Find keeps them and steps through the matches.
    const qmode = h('select', { class: 'q-mode', 'aria-label': t('serial.q_mode'), title: t('serial.q_mode_hint'), dataset: { fk: 'qmode' } },
      h('option', { value: 'filter', text: t('serial.q_filter'), selected: !lay.find }),
      h('option', { value: 'find', text: t('serial.q_find'), selected: lay.find }));
    qmode.addEventListener('change', () => { view.cur = -1; setLay({ find: qmode.value === 'find' }); });
    const filter = h('input', { type: 'search', class: 'mono filter', size: 14, placeholder: lay.find ? t('serial.find') : t('serial.filter'), 'aria-label': lay.find ? t('serial.find') : t('serial.filter'), value: view.filter, dataset: { fk: 'query' },
      oninput: () => { view.filter = filter.value; view.cur = -1; filterRefocus = true; renderMonitor(true); },
      onkeydown: (ev) => {
        if (ev.key === 'Escape' && filter.value) { ev.stopPropagation(); filter.value = ''; view.filter = ''; view.cur = -1; filterRefocus = true; renderMonitor(true); }
        else if (ev.key === 'Enter' && lay.find) { ev.preventDefault(); stepFind(ev.shiftKey ? -1 : 1); }
      } });
    countEl = h('span', { class: 'match-count', 'aria-live': 'polite' });
    const findBtns = lay.find ? [
      h('button', { type: 'button', class: 'small icon', dataset: { fk: 'find-prev' }, 'aria-label': t('serial.find_prev'), title: t('serial.find_prev_hint'), text: '↑', disabled: !view.filter, onclick: () => stepFind(-1) }),
      h('button', { type: 'button', class: 'small icon', dataset: { fk: 'find-next' }, 'aria-label': t('serial.find_next'), title: t('serial.find_next_hint'), text: '↓', disabled: !view.filter, onclick: () => stepFind(1) }),
    ] : [];

    // Marks.
    const pm = marks.get(p.port) || [];
    marksBody = h('div', { class: 'marks-body' });
    const mk = menu('marks', marksLabel(pm), [
      h('button', { type: 'button', class: 'small', dataset: { fk: 'mark-now' }, 'aria-keyshortcuts': 'Control+M', title: t('serial.mark_now_hint'), text: t('serial.mark_now'), onclick: () => markNow() }),
      marksBody,
    ], t('serial.marks_hint'));
    marksSummary = mk.summary;
    renderMarks();

    // What the log shows.
    const viewMenu = menu('view', t('serial.view'), [
      check('wrap', t('serial.wrap'), lay.wrap, (on) => setLay({ wrap: on }), t('serial.wrap_hint')),
      check('hex', t('serial.hex'), lay.hex, (on) => setLay({ hex: on }), t('serial.hex_hint')),
      choice('time', t('serial.times'), lay.time, [['off', t('serial.time.off')], ['clock', t('serial.time.clock')], ['since', t('serial.time.since')], ['delta', t('serial.time.delta')]], (v) => setLay({ time: v })),
      choice('boot', t('serial.boot_lines'), lay.boot, [['dim', t('serial.boot.dim')], ['fold', t('serial.boot.fold')]], (v) => setLay({ boot: v })),
      lay.mode === 'log' ? check('chart', t('serial.chart'), lay.chart, (on) => setLay({ chart: on }), t('serial.chart_hint')) : null,
      h('hr', { class: 'menu-sep' }),
      h('div', { class: 'menu-row' },
        h('button', { type: 'button', class: 'small', dataset: { fk: 'save' }, title: t('serial.save_hint'), text: t('serial.save'), onclick: saveLog }),
        h('button', { type: 'button', class: 'small', dataset: { fk: 'clear' }, title: t('serial.clear_hint'), text: t('serial.clear'), onclick: () => { ring(ctx.store.state, p.port).clear(); marks.delete(p.port); cursorK = null; renderMonitor(true); } })),
    ], t('serial.view_hint'));

    monitor.appendChild(h('div', { class: 'mon-head' },
      // The port and its board give way first when the toolbar is short of room.
      h('span', { class: 'mon-id' },
        h('span', { class: ['pc-dot', `st-${st.key}`], 'aria-hidden': 'true', text: st.glyph }),
        h('strong', { class: 'mono mon-port', title: p.port, text: portShortName(p.port) }),
        bl.text ? h('span', { class: ['mon-board', bl.ask && 'ask'], title: bl.text, text: bl.text }) : null),
      baud,
      st.isOpen ? pauseBtn : null,
      seg,
      h('span', { class: 'filter-box' }, qmode, filter, findBtns, countEl),
      mk.el,
      h('button', { type: 'button', class: 'small', dataset: { fk: 'copy' }, title: t('serial.copy_hint'), text: t('serial.copy'), onclick: copyLog }),
      viewMenu.el));

    suggestEl = h('div', { class: 'suggest', role: 'status', hidden: true });
    monitor.appendChild(suggestEl);
    if (adoptOpen && !p.device_id) monitor.appendChild(adoptBox(p));

    const body = h('div', { class: 'mon-body' });
    const lines = linesOf(p.port);
    if (lay.mode === 'plot') {
      plotEl = h('div', { class: 'plot', role: 'region', 'aria-label': t('serial.plot_title') });
      body.appendChild(plotEl);
      monitor.appendChild(body);
    } else {
      const wrap = h('div', { class: 'log-wrap' });
      if (!lines.length) wrap.appendChild(emptyState(p));
      logEl = h('pre', { class: ['log', lay.wrap ? 'wrap' : 'nowrap', lay.boot === 'dim' && 'dim-boot'], role: 'log', 'aria-live': 'off', 'aria-label': t('serial.log_label', p.port), 'aria-keyshortcuts': 'ArrowUp ArrowDown C M', title: t('serial.log_keys'), tabindex: '0', hidden: !lines.length });
      // Only a person scrolling (wheel, touch, keys, the scroll bar) stops following; a rebuild of the log does not.
      let lastUser = 0;
      for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) logEl.addEventListener(type, () => { lastUser = Date.now(); });
      const pre = logEl;
      pre.addEventListener('scroll', () => {
        // A log that was replaced by a rebuild may still report one last scroll: ignore it.
        if (pre !== logEl || pre.hidden) return;
        placeTools();
        if (Date.now() - lastUser > 1500) { if (view.follow && !view.paused) scrollEnd(); return; }
        const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 8;
        if (!atEnd && view.follow) view.follow = false;
        else if (atEnd && !view.follow) { view.follow = true; unseen = 0; }
        updateJump();
      });
      pre.addEventListener('keydown', (ev) => logKey(ev));
      pre.addEventListener('pointerover', (ev) => {
        const node = ev.target?.closest?.('.ln');
        if (node && node.dataset.k && node.parentNode === pre) showTools(node);
      });
      jumpEl = h('button', { type: 'button', class: 'jump', hidden: true, onclick: () => { view.follow = true; unseen = 0; if (view.paused) { view.paused = false; renderMonitor(true); } scrollEnd(); updateJump(); } });
      toolsEl = h('div', { class: 'line-tools', hidden: true, role: 'group', 'aria-label': t('serial.line_tools') },
        h('button', { type: 'button', class: 'small', dataset: { fk: 'line-copy' }, 'aria-label': t('serial.copy_line'), title: t('serial.copy_line'), text: t('serial.copy_line_short'), onclick: () => { if (toolsLine) copyLine(toolsLine); } }),
        h('button', { type: 'button', class: 'small', dataset: { fk: 'line-mark' }, 'aria-label': t('serial.mark_line'), title: t('serial.mark_line'), text: t('serial.mark_line_short'), onclick: () => { if (toolsLine) toggleMarkKey(toolsLine); } }));
      wrap.addEventListener('pointerleave', () => { if (cursorNode) showTools(cursorNode); else hideTools(); });
      add(wrap, logEl, toolsEl, jumpEl);
      body.appendChild(wrap);
      liveSplit?.dispose();
      liveSplit = null;
      liveGrip = null;
      if (lay.chart) {
        liveEl = h('aside', { class: 'live', 'aria-label': t('serial.live_title') });
        liveGrip = h('div', { class: 'col-grip live-grip', dataset: { fk: 'grip:live' }, hidden: true });
        body.appendChild(liveGrip);
        body.appendChild(liveEl);
        liveSplit = ctx.panes?.column(liveGrip, 'live', { collapse: () => setLay({ chart: false }) }) || null;
      }
      monitor.appendChild(body);
    }
    appendLines(true);
    if (plotEl && typeof ctx.win.ResizeObserver === 'function') {
      let last = 0;
      const node = plotEl;
      new ctx.win.ResizeObserver(() => {
        if (node !== plotEl) return;
        const w = node.clientWidth;
        if (Math.abs(w - last) > 4) { last = w; renderPlot(); }
      }).observe(node);
    }

    // ---- send ----
    const input = h('input', { type: 'text', class: 'send-input', 'aria-label': t('serial.send_label'), placeholder: st.isOpen ? t('serial.send_placeholder') : t('serial.send_closed'),
      disabled: !st.isOpen || st.key === 'flashing', autocomplete: 'off', spellcheck: 'false', maxlength: 1990, dataset: { fk: 'send' },
      onkeydown: (ev) => {
        if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
        ev.preventDefault();
        if (histIndex === null) draft = input.value;
        const r = historyStep(history, histIndex ?? history.length, ev.key === 'ArrowUp' ? -1 : 1);
        histIndex = r.index;
        input.value = r.index >= history.length ? draft : r.text;
        input.setSelectionRange(input.value.length, input.value.length);
      } });
    const ending = h('select', { 'aria-label': t('serial.ending'), title: t('serial.ending_hint'), disabled: !st.isOpen, dataset: { fk: 'ending' }, onchange: () => { view.ending = ending.value; saveView(); } },
      ['lf', 'crlf', 'cr', 'none'].map((v) => h('option', { value: v, text: t(`serial.ending.${v}`), selected: v === view.ending })));
    const form = h('form', { class: 'mon-send', onsubmit: async (ev) => {
      ev.preventDefault();
      if (await sendLine(p.port, input.value)) { input.value = ''; draft = ''; renderChips(); }
    } },
    h('span', { class: 'mono prompt', 'aria-hidden': 'true', text: '>' }), input, ending,
    h('button', { type: 'submit', disabled: !st.isOpen || st.key === 'flashing', text: t('serial.send') }));
    monitor.appendChild(form);
    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': t('serial.quick') });
    function renderChips() {
      clear(chips);
      const q = quickSends(history);
      chips.hidden = !q.length || !st.isOpen;
      if (!q.length) return;
      chips.appendChild(h('span', { class: 'hint', text: t('serial.quick') }));
      for (const c of q) chips.appendChild(h('button', { type: 'button', class: 'chip-btn mono', title: t('serial.quick_hint', c), text: c, onclick: () => sendLine(p.port, c).then((ok) => ok && renderChips()) }));
    }
    renderChips();
    monitor.appendChild(chips);

    statusEl = h('div', { class: 'status-bar', role: 'status', 'aria-live': 'off' });
    monitor.appendChild(statusEl);
    renderStatus();
    if (keepScroll !== null && logEl) logEl.scrollTop = keepScroll;
    if (filterRefocus) { filterRefocus = false; filter.focus(); filter.setSelectionRange(filter.value.length, filter.value.length); }
    else if (focusFk) monitor.querySelector(fkSel(focusFk))?.focus();
  }

  function saveView() {
    save(ctx.win, VIEW_KEY, { ending: view.ending });
  }

  function foldNode(item, key, isOpen) {
    return h('button', {
      type: 'button', class: ['ln', 'boot', 'fold'], dataset: { fold: key }, 'aria-expanded': String(isOpen), title: t('serial.boot_fold_hint'),
      onclick: () => {
        if (bootOpen.has(key)) bootOpen.delete(key); else bootOpen.add(key);
        const top = logEl ? logEl.scrollTop : 0;
        appendLines(true);
        if (logEl && !view.follow) logEl.scrollTop = top;
      },
    },
    h('span', { class: 'g', 'aria-hidden': 'true', text: isOpen ? '▾' : '▸' }),
    h('span', { class: 'tx', text: isOpen ? t('serial.boot_fold_open', item.count) : t('serial.boot_fold', item.count, String(item.lines[0].text).slice(0, 48)) }));
  }

  function appendLines(fresh = false) {
    const p = ctx.store.state.ports.get(selected);
    renderSuggest(p);
    if (lay.mode === 'plot') {
      renderPlot();
      updatePause(shownLines());
      return;
    }
    if (!logEl) return;
    const all = shownLines();
    const lines = view.paused ? all.slice(0, pausedAt) : all;
    const marked = new Set((marks.get(selected) || []).map((m) => m.key));
    const opts = { time: lay.time, firstTs: lines[0]?.ts, query: view.filter, hex: lay.hex, sentTitle: t('serial.sent_title') };
    const fold = lay.boot === 'fold';
    let needFull = fresh || rendered.first !== (lines[0] || null) || lines.length < rendered.count;
    if (!needFull && fold) {
      if (rendered.lastBoot) needFull = true;
      else for (let i = rendered.count; i < lines.length; i++) if (classifyLine(lines[i]) === 'boot') { needFull = true; break; }
    }
    const frag = ctx.doc.createDocumentFragment();
    const one = (l, prevTs) => lineNode(ctx, l, { ...opts, prevTs, marked: marked.has(markKey(l)) });
    let prevTs = needFull ? null : rendered.lastTs;
    if (needFull) {
      clear(logEl);
      cursorNode = null;
      if (fold) {
        for (const item of foldBoot(lines)) {
          if (!item.boot) { frag.appendChild(one(item.line, prevTs)); prevTs = item.line.ts; continue; }
          const key = markKey(item.lines[0]);
          const isOpen = bootOpen.has(key);
          frag.appendChild(foldNode(item, key, isOpen));
          if (isOpen) for (const l of item.lines) { frag.appendChild(one(l, prevTs)); prevTs = l.ts; }
          else prevTs = item.lines[item.lines.length - 1].ts;
        }
      } else {
        for (const l of lines) { frag.appendChild(one(l, prevTs)); prevTs = l.ts; }
      }
    } else {
      for (let i = rendered.count; i < lines.length; i++) { frag.appendChild(one(lines[i], prevTs)); prevTs = lines[i].ts; }
    }
    const added = needFull ? 0 : lines.length - rendered.count;
    logEl.appendChild(frag);
    rendered.count = lines.length;
    rendered.first = lines[0] || null;
    rendered.lastTs = lines.length ? lines[lines.length - 1].ts : null;
    rendered.lastBoot = lines.length ? classifyLine(lines[lines.length - 1]) === 'boot' : false;
    if (logEl.hidden && linesOf(selected).length) { logEl.hidden = false; logEl.parentNode.querySelector('.mon-empty')?.remove(); }
    if (!view.follow) unseen += added;
    updateCount(all);
    updatePause(all);
    if (needFull) {
      if (cursorK) { const n = logEl.querySelector(kSel(cursorK)); if (n) { cursorNode = n; n.classList.add('cursor'); } }
      if (lay.find && view.cur >= 0) markCurrent(false);
    }
    if (view.follow && !view.paused) scrollEnd();
    updateJump();
    renderLive();
  }

  function updateCount(all) {
    if (!countEl) return;
    if (!view.filter) { countEl.textContent = ''; return; }
    if (!lay.find) { countEl.textContent = t('serial.matches', all.length); return; }
    const n = findMatches(all, view.filter).length;
    countEl.textContent = !n ? t('serial.find_none') : view.cur >= 0 ? t('serial.find_n_of_m', Math.min(view.cur + 1, n), n) : t('serial.find_total', n);
  }

  function updatePause(all) {
    if (pauseBtn) pauseBtn.textContent = view.paused ? t('serial.resume_n', Math.max(0, all.length - pausedAt)) : t('serial.pause');
  }

  // ---- find ----

  function stepFind(delta) {
    if (!view.filter) return;
    const matches = findMatches(shownLines(), view.filter);
    view.cur = stepMatch(matches.length, view.cur, delta);
    if (view.cur < 0) { updateCount(shownLines()); return; }
    markCurrent(true);
    updateCount(shownLines());
  }

  /** Sets the current Find match apart and (when asked) scrolls to it, unfolding boot lines or resuming if needed. */
  function markCurrent(scroll) {
    if (!logEl) return;
    const all = shownLines();
    const matches = findMatches(all, view.filter);
    const line = all[matches[view.cur]];
    for (const n of logEl.querySelectorAll('.cur')) n.classList.remove('cur');
    if (!line) return;
    const key = markKey(line);
    let node = logEl.querySelector(kSel(key));
    if (!node && scroll && reveal(line)) node = logEl?.querySelector(kSel(key));
    if (!node) return;
    node.classList.add('cur');
    if (scroll) { view.follow = false; node.scrollIntoView?.({ block: 'center' }); updateJump(); }
  }

  /** Makes a line that is held but not on screen (paused past it, inside a boot fold, filtered out) visible. */
  function reveal(line) {
    let rebuild = false;
    if (lay.mode === 'plot') { setLay({ mode: 'log' }, false); rebuild = true; }
    if (!lay.find && view.filter && !lineMatches(line, view.filter)) { view.filter = ''; rebuild = true; }
    if (view.paused && shownLines().indexOf(line) >= pausedAt) { view.paused = false; rebuild = true; }
    if (lay.boot === 'fold' && classifyLine(line) === 'boot') {
      const shown = shownLines();
      const i = shown.indexOf(line);
      const item = foldBoot(shown).find((x) => x.boot && i >= x.index && i < x.index + x.count);
      if (item) { bootOpen.add(markKey(item.lines[0])); rebuild = true; }
    }
    if (rebuild) { view.follow = false; renderMonitor(true); }
    return rebuild;
  }

  // ---- marks and the line cursor ----

  function marksLabel(list) {
    return list.length ? t('serial.marks_n', list.length) : t('serial.marks');
  }

  function renderMarks() {
    if (!marksBody) return;
    const list = marks.get(selected) || [];
    if (marksSummary) marksSummary.textContent = marksLabel(list);
    clear(marksBody);
    if (!list.length) { marksBody.appendChild(h('p', { class: 'hint', text: t('serial.marks_empty') })); return; }
    marksBody.appendChild(h('ul', { class: 'mark-list', role: 'list' }, list.map((m) => h('li', {},
      h('button', { type: 'button', class: 'mark-go', dataset: { fk: `mark:${m.key}` }, title: t('serial.mark_go'), onclick: () => jumpTo(m.key) },
        h('span', { class: 'ts mono', text: clockText(m.ts) }), h('span', { class: 'mono mt', text: m.text || '—' })),
      h('button', { type: 'button', class: 'ghost small icon', 'aria-label': t('serial.mark_remove', clockText(m.ts)), title: t('serial.mark_remove', clockText(m.ts)), text: '×', onclick: () => toggleMarkKey(m.key) })))));
    marksBody.appendChild(h('button', { type: 'button', class: 'ghost small', dataset: { fk: 'marks-clear' }, text: t('serial.marks_clear'), onclick: () => { marks.delete(selected); for (const n of logEl?.querySelectorAll('.marked') || []) n.classList.remove('marked'); renderMarks(); renderStatus(); } }));
  }

  function lineByKey(key) {
    return linesOf(selected).find((l) => markKey(l) === key) || null;
  }

  function toggleMark(line) {
    if (!line || !selected) return;
    const key = markKey(line);
    const list = markToggle(marks.get(selected), line);
    marks.set(selected, list);
    const on = list.some((m) => m.key === key);
    logEl?.querySelector(kSel(key))?.classList.toggle('marked', on);
    renderMarks();
    renderStatus(); // the status bar shows the count too
    ctx.toaster.toast({ title: on ? t('serial.marked', clockText(line.ts)) : t('serial.unmarked', clockText(line.ts)), ms: 1800 });
  }

  function toggleMarkKey(key) { toggleMark(lineByKey(key)); }

  /** "Mark this moment": the line under the cursor, else the newest line on screen. */
  function markNow() {
    if (!selected) return;
    const shown = shownLines();
    const visible = view.paused ? shown.slice(0, pausedAt) : shown;
    const line = (cursorK && lineByKey(cursorK)) || visible[visible.length - 1];
    if (!line) { ctx.toaster.toast({ title: t('serial.mark_none'), ms: 2500 }); return; }
    toggleMark(line);
  }

  function jumpTo(key) {
    const line = lineByKey(key);
    if (!line) { ctx.toaster.toast({ title: t('serial.mark_gone'), ms: 3000 }); return; }
    let node = logEl?.querySelector(kSel(key));
    if (!node && reveal(line)) node = logEl?.querySelector(kSel(key));
    if (!node) return;
    view.follow = false;
    setCursor(key, node, 'center');
    node.classList.add('flash');
    ctx.win.setTimeout?.(() => node.classList.remove('flash'), 1600);
    logEl.focus?.();
    updateJump();
  }

  function setCursor(key, node, block = 'nearest') {
    if (cursorNode) cursorNode.classList.remove('cursor');
    cursorK = key;
    cursorNode = node || null;
    if (!node) { hideTools(); return; }
    node.classList.add('cursor');
    node.scrollIntoView?.({ block });
    showTools(node);
  }

  async function copyLine(key) {
    const line = lineByKey(key);
    if (line) await copyText(logText([line], false).replace(/\n$/, ''), t('serial.copied_line'));
  }

  function logKey(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const stop = () => { ev.preventDefault(); ev.stopPropagation(); };
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      const nodes = [...logEl.querySelectorAll('.ln')].filter((n) => n.dataset.k);
      if (!nodes.length) return;
      stop();
      let i = nodes.findIndex((n) => n.dataset.k === cursorK);
      if (i < 0) i = ev.key === 'ArrowUp' ? nodes.length : -1;
      i = Math.max(0, Math.min(nodes.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)));
      view.follow = false;
      setCursor(nodes[i].dataset.k, nodes[i]);
      updateJump();
    } else if ((ev.key === 'c' || ev.key === 'C' || ev.key === 'Enter') && cursorK) {
      stop();
      copyLine(cursorK);
    } else if ((ev.key === 'm' || ev.key === 'M') && cursorK) {
      stop();
      toggleMarkKey(cursorK);
    } else if (ev.key === 'Escape' && cursorK) {
      stop();
      setCursor(null, null);
    }
  }

  function showTools(node) {
    if (!toolsEl || !node) return;
    toolsLine = node.dataset.k;
    toolsEl.hidden = false;
    toolsEl._node = node;
    placeTools();
  }

  function placeTools() {
    const node = toolsEl?._node;
    if (!node || !logEl || toolsEl.hidden) return;
    const top = node.offsetTop - logEl.scrollTop + logEl.offsetTop;
    if (!Number.isFinite(top)) return;
    const visible = top > logEl.offsetTop - 4 && top < logEl.offsetTop + logEl.clientHeight - 8;
    toolsEl.style.top = `${Math.round(top)}px`;
    toolsEl.classList.toggle('off', !visible);
  }

  function hideTools() {
    if (!toolsEl) return;
    toolsEl.hidden = true;
    toolsEl._node = null;
    toolsLine = null;
  }

  // ---- suggestions: wrong speed, values that could become a device ----

  function renderSuggest(p) {
    if (!suggestEl || !p) return;
    const st = portStatus(p);
    const lines = linesOf(p.port);
    const curBaud = p.baud || baudFor(p);
    const bh = st.isOpen && !dismissed.has(`${p.port}:baud`) ? baudHint(lines, curBaud) : null;
    let key = '';
    let seriesKeys = [];
    if (bh) key = `baud:${curBaud}:${bh.suggest.join(',')}`;
    else if (st.isOpen && !p.device_id && !adoptOpen && !dismissed.has(`${p.port}:adopt`)) {
      seriesKeys = metricSeries(lines.slice(-400)).map((x) => x.key);
      if (seriesKeys.length) key = `adopt:${seriesKeys.join(',')}`;
    }
    if (key === suggestKey) return;
    suggestKey = key;
    clear(suggestEl);
    suggestEl.hidden = !key;
    suggestEl.className = ['suggest', bh ? 'warn' : ''].filter(Boolean).join(' ');
    if (!key) return;
    const close = (hint) => h('button', { type: 'button', class: 'ghost small icon', 'aria-label': t('serial.hint_dismiss'), title: t('serial.hint_dismiss'), text: '×',
      onclick: () => { dismissed.add(`${p.port}:${hint}`); suggestKey = null; renderSuggest(p); } });
    if (bh) {
      add(suggestEl,
        h('span', { class: 'sg-glyph', 'aria-hidden': 'true', text: '?' }),
        h('span', { class: 'sg-text', title: `${t('serial.garbled_title')} ${t('serial.garbled_body', String(curBaud))}` }, h('strong', { text: t('serial.garbled_title') }), ' ', t('serial.garbled_body', String(curBaud))),
        bh.suggest.map((b) => h('button', { type: 'button', class: 'small', dataset: { fk: `try-baud:${b}` }, text: t('serial.baud_try', String(b)), onclick: () => setBaud(p, b) })),
        close('baud'));
    } else {
      add(suggestEl,
        h('span', { class: 'sg-glyph', 'aria-hidden': 'true', text: '≈' }),
        h('span', { class: 'sg-text', title: `${t('serial.values_title', seriesKeys.slice(0, 4).join(', '))} ${t('serial.values_body')}` }, h('strong', { text: t('serial.values_title', seriesKeys.slice(0, 4).join(', ')) }), ' ', t('serial.values_body')),
        h('button', { type: 'button', class: 'small primary', dataset: { fk: 'suggest-adopt' }, text: t('serial.make_device'), onclick: () => { adoptOpen = true; renderMonitor(true); } }),
        close('adopt'));
    }
  }

  // ---- plot ----

  const num = (v) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000));
  const spanText = (ms) => (ms < 60000 ? t('serial.plot_s', ms / 1000) : t('serial.plot_min', ms / 60000));
  const padRange = (a, b) => (a === b ? [a - 1, b + 1] : [a - (b - a) * 0.06, b + (b - a) * 0.06]);

  function toggleSeries(key) {
    const hidden = new Set(lay.hidden);
    if (hidden.has(key)) hidden.delete(key); else hidden.add(key);
    setLay({ hidden: [...hidden] }, false);
    renderPlot();
  }

  /** Moves a paused plot back (−1) or forward (+1) by half a window; moving past the newest value resumes. */
  function pan(dir) {
    const span = lay.plotWindow;
    if (!span) return;
    const newest = newestTs();
    if (!view.paused) { view.paused = true; pausedAt = shownLines().length; view.pausedTs = newest; }
    view.pausedTs += (dir * span) / 2;
    if (view.pausedTs >= newest) { view.paused = false; view.pausedTs = 0; }
    renderMonitor(true);
  }

  function zoom(delta) {
    setLay({ plotWindow: plotZoom(lay.plotWindow, delta) }, false);
    renderPlot();
  }

  function renderPlot() {
    if (!plotEl) return;
    const focusFk = plotEl.contains(ctx.doc.activeElement) ? ctx.doc.activeElement?.dataset?.fk : null;
    const pd = plotData(linesOf(selected), { windowMs: lay.plotWindow, end: view.paused ? view.pausedTs : null, hidden: lay.hidden });
    clear(plotEl);
    const winLabel = lay.plotWindow ? t('serial.plot_last', spanText(lay.plotWindow)) : t('serial.plot_all');
    const icon = (fk, glyph, label, fn, disabled = false) => h('button', { type: 'button', class: 'small icon', dataset: { fk }, 'aria-label': label, title: label, text: glyph, disabled, onclick: fn });
    plotEl.appendChild(h('div', { class: 'plot-bar' },
      h('div', { class: 'legend', role: 'group', 'aria-label': t('serial.plot_legend') }, pd.series.map((se) => h('button', {
        type: 'button', class: ['lg', `tone-${se.tone}`], 'aria-pressed': String(se.visible), dataset: { fk: `lg:${se.key}` }, title: t('serial.plot_toggle', se.key), onclick: () => toggleSeries(se.key),
      },
      h('span', { class: 'sw', 'aria-hidden': 'true' }),
      h('span', { class: 'lk mono', text: se.key }),
      h('span', { class: 'lv mono', text: num(se.last) }),
      h('span', { class: 'lr mono', text: `${num(se.min)}–${num(se.max)}` })))),
      h('span', { class: 'spacer' }),
      h('div', { class: 'plot-ctl', role: 'group', 'aria-label': t('serial.plot_controls') },
        icon('plot-back', '‹', t('serial.plot_back'), () => pan(-1), !lay.plotWindow),
        icon('plot-in', '+', t('serial.plot_in'), () => zoom(-1), lay.plotWindow === 10000),
        h('span', { class: 'win mono', text: winLabel }),
        icon('plot-out', '−', t('serial.plot_out'), () => zoom(1), lay.plotWindow === 0),
        icon('plot-fwd', '›', t('serial.plot_fwd'), () => pan(1), !view.paused || !lay.plotWindow),
        h('button', { type: 'button', class: ['small', 'toggle'], dataset: { fk: 'plot-scale' }, 'aria-pressed': String(lay.plotScale === 'shared'), title: t('serial.plot_shared_hint'), text: t('serial.plot_shared'),
          onclick: () => { setLay({ plotScale: lay.plotScale === 'shared' ? 'each' : 'shared' }, false); renderPlot(); } }))));
    if (!pd.series.length) {
      plotEl.appendChild(h('div', { class: 'mon-empty' }, h('strong', { text: t('serial.plot_empty_title') }), h('p', { class: 'hint', text: t('serial.plot_empty_body') })));
      if (focusFk) plotEl.querySelector(fkSel(focusFk))?.focus();
      return;
    }
    const box = h('div', { class: 'plot-box', tabindex: '0', dataset: { fk: 'plot-box' }, 'aria-keyshortcuts': '+ - ArrowLeft ArrowRight', title: t('serial.plot_keys') });
    plotEl.appendChild(box);
    const W = Math.max(240, Math.round(box.clientWidth || plotEl.clientWidth || 640));
    const H = Math.max(90, Math.round(box.clientHeight || 220));
    const shared = lay.plotScale === 'shared';
    const ML = shared ? 52 : 10;
    const MR = 12;
    const MT = 8;
    const MB = 20;
    const pw = W - ML - MR;
    const ph = H - MT - MB;
    const span = pd.t1 - pd.t0 || 1;
    const shownKeys = pd.series.filter((x) => x.visible).map((x) => x.key);
    const svgEl = s('svg', { class: 'plot-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': t('serial.plot_label', shownKeys.join(', ') || '—', winLabel) });
    // Time axis: seconds (or minutes) before the end of the window.
    const unit = span >= 180000 ? 60000 : 1000;
    for (const v of niceTicks(-span / unit, 0, Math.max(2, Math.round(pw / 110)))) {
      const x = ML + ((v * unit + span) / span) * pw;
      if (x < ML - 1 || x > ML + pw + 1) continue;
      svgEl.appendChild(s('line', { class: 'grid', x1: x, x2: x, y1: MT, y2: MT + ph }));
      const n = String(v).replace('-', '−');
      const label = v === 0 ? (view.paused ? clockText(pd.t1).slice(0, 8) : t('serial.plot_now')) : unit === 60000 ? t('serial.plot_min', n) : t('serial.plot_s', n);
      const anchor = v === 0 ? 'end' : x < ML + 24 ? 'start' : 'middle';
      svgEl.appendChild(s('text', { class: 'tick', x, y: H - 5, 'text-anchor': anchor, text: label }));
    }
    // Value axis: labelled when the scale is shared; light quarter lines when each series has its own.
    const [sy0, sy1] = padRange(pd.yMin, pd.yMax);
    if (shared) {
      for (const v of niceTicks(sy0, sy1, Math.max(2, Math.round(ph / 40)))) {
        const y = MT + ph - ((v - sy0) / (sy1 - sy0)) * ph;
        svgEl.appendChild(s('line', { class: 'grid', x1: ML, x2: ML + pw, y1: y, y2: y }));
        svgEl.appendChild(s('text', { class: 'tick', x: ML - 6, y: y + 4, 'text-anchor': 'end', text: num(v) }));
      }
    } else {
      for (const f of [0, 0.25, 0.5, 0.75, 1]) svgEl.appendChild(s('line', { class: 'grid', x1: ML, x2: ML + pw, y1: MT + ph * f, y2: MT + ph * f }));
    }
    const g = s('g', { transform: `translate(${ML} ${MT})` });
    for (const se of pd.series) {
      if (!se.visible || !se.points.length) continue;
      const [y0, y1] = shared ? [sy0, sy1] : padRange(se.min, se.max);
      g.appendChild(s('polyline', { class: `pl tone-${se.tone}`, points: plotPoints(se.points, pd.t0, pd.t1, y0, y1, pw, ph) }));
    }
    svgEl.appendChild(g);
    const cross = s('line', { class: 'cross', x1: 0, x2: 0, y1: MT, y2: MT + ph, visibility: 'hidden' });
    svgEl.appendChild(cross);
    const readout = h('div', { class: 'readout', hidden: true });
    const hide = () => { cross.setAttribute('visibility', 'hidden'); readout.hidden = true; };
    svgEl.addEventListener('pointermove', (ev) => {
      const r = svgEl.getBoundingClientRect?.();
      if (!r) return;
      const x = ev.clientX - r.left;
      if (x < ML || x > ML + pw) return hide();
      const ts = pd.t0 + ((x - ML) / pw) * span;
      cross.setAttribute('x1', String(x));
      cross.setAttribute('x2', String(x));
      cross.setAttribute('visibility', 'visible');
      clear(readout);
      readout.appendChild(h('span', { class: 'ts mono', text: clockText(ts) }));
      for (const v of valuesAt(pd.series.filter((se) => se.visible), ts)) {
        readout.appendChild(h('span', { class: ['rv', `tone-${v.tone}`] }, h('span', { class: 'sw', 'aria-hidden': 'true' }), h('span', { class: 'mono', text: `${v.key} ${v.value === null ? '—' : num(v.value)}` })));
      }
      readout.hidden = false;
      readout.style.left = `${Math.round(Math.min(x + 12, W - 180))}px`;
    });
    svgEl.addEventListener('pointerleave', hide);
    svgEl.addEventListener('wheel', (ev) => { ev.preventDefault(); zoom(ev.deltaY > 0 ? 1 : -1); }, { passive: false });
    box.addEventListener('keydown', (ev) => {
      const k = ev.key;
      if (k === '+' || k === '=') zoom(-1);
      else if (k === '-' || k === '_') zoom(1);
      else if (k === 'ArrowLeft') pan(-1);
      else if (k === 'ArrowRight' && view.paused) pan(1);
      else return;
      ev.preventDefault();
      ev.stopPropagation();
    });
    add(box, svgEl, readout);
    if (focusFk) plotEl.querySelector(fkSel(focusFk))?.focus();
  }

  function updateJump() {
    if (!jumpEl) return;
    const behind = !view.follow || view.paused;
    jumpEl.hidden = !behind || !logEl || logEl.hidden;
    const waiting = view.paused ? Math.max(0, shownLines().length - pausedAt) : unseen;
    jumpEl.textContent = waiting ? t('serial.jump_n', waiting) : t('serial.jump');
  }

  function renderLive() {
    if (!liveEl) return;
    clear(liveEl);
    const series = metricSeries(linesOf(selected));
    // The side column is there only while there is something to plot; the toggle stays in the View menu.
    liveEl.hidden = !series.length;
    if (liveGrip) liveGrip.hidden = !series.length;
    liveEl.parentNode?.classList.toggle('with-live', series.length > 0);
    liveEl.appendChild(h('h3', { class: 'section-title', text: t('serial.live_title') }));
    if (!series.length) {
      liveEl.appendChild(h('p', { class: 'hint', text: t('serial.live_empty') }));
      return;
    }
    const W = 120;
    const H = 26;
    series.forEach((m, n) => {
      const pts = sparkline(m.points, W, H);
      liveEl.appendChild(h('div', { class: ['metric', `tone-${(n % 6) + 1}`] },
        h('span', { class: 'm-key', text: m.key }),
        h('span', { class: 'm-val', text: String(m.last) }),
        s('svg', { class: 'm-spark', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': t('serial.live_spark', m.key, m.points.length) },
          pts ? s('polyline', { points: pts }) : null)));
    });
    liveEl.appendChild(h('button', { type: 'button', class: 'small', dataset: { fk: 'live-plot' }, text: t('serial.live_open_plot'), onclick: () => setLay({ mode: 'plot' }) }));
    liveEl.appendChild(h('p', { class: 'hint', text: t('serial.live_hint') }));
  }

  function fmtAge(ms) {
    if (ms === null) return t('serial.sb.no_line');
    const sec = Math.round(ms / 1000);
    return sec < 60 ? t('serial.sb.age_s', sec) : sec < 3600 ? t('serial.sb.age_m', Math.round(sec / 60)) : t('serial.sb.age_h', Math.round(sec / 3600));
  }

  function renderStatus() {
    if (!statusEl) return;
    const p = ctx.store.state.ports.get(selected);
    if (!p) return;
    const sb = statusBar(p, linesOf(p.port), Date.now());
    const nf = (n) => n.toLocaleString(ctx.t.lang || undefined);
    clear(statusEl);
    const part = (text, cls) => h('span', { class: ['sb', cls], text });
    const nMarks = (marks.get(p.port) || []).length;
    add(statusEl,
      part(`${sb.glyph} ${stateWord(p)}`, `st-${sb.state}`),
      part(sb.baud ? t('serial.baud_n', String(sb.baud)) : t('serial.baud_n', String(baudFor(p)))),
      part(t('serial.sb.lines', nf(sb.lines))),
      portStatus(p).isOpen ? part(t('serial.sb.rate', nf(sb.rate))) : null,
      portStatus(p).isOpen ? part(t('serial.sb.last', fmtAge(sb.lastAgeMs))) : null,
      h('span', { class: 'spacer' }),
      nMarks ? part(t('serial.marks_n', nMarks), 'muted') : null,
      view.paused ? part(t('serial.sb.paused'), 'warn') : null,
      !view.follow && !view.paused && sb.lines ? part(t('serial.sb.scrolled'), 'muted') : null);
  }

  function scrollEnd() {
    if (logEl) logEl.scrollTop = logEl.scrollHeight;
  }

  let pendingFrame = false;
  ctx.store.subscribe((changes) => {
    if (changes.includes('ports') || changes.includes('lang')) {
      renderPorts();
      const editing = monitor.contains(ctx.doc.activeElement) && ctx.doc.activeElement.matches('input[type="text"], select');
      if (!editing || rendered.port !== selected) renderMonitor(true);
      else renderStatus();
      return;
    }
    if (changes.includes('devices')) renderPorts();
    if (changes.includes('serial:' + selected) && !pendingFrame) {
      // Batch bursts of lines into one paint.
      pendingFrame = true;
      ctx.win.requestAnimationFrame(() => { pendingFrame = false; renderMonitor(false); renderStatus(); });
    }
  });
  // The status bar's rate and "last line" age move on their own.
  ctx.win.setInterval?.(() => { if (!pane.hidden) renderStatus(); }, 1000)?.unref?.();

  renderPorts();
  renderMonitor(true);

  const api = {
    refresh: refreshPorts,
    show(opts = {}) {
      refreshPorts().then(() => { if (opts.port && ctx.store.state.ports.has(opts.port)) select(opts.port); });
    },
    toggleOpen: () => toggleOpen(selected),
    selected: () => selected,
    boardFor(port) { return boardOf(ctx.store.state.ports.get(port)); },
    /** The speed the port would open at, and setting it (as the monitor's speed menu does; reopens an open port). */
    baudFor: (port) => baudFor(ctx.store.state.ports.get(port) || { port }),
    setBaud(port, baud, { reopen = true } = {}) {
      const p = ctx.store.state.ports.get(port);
      if (!p) return;
      const key = adapterKey(p);
      prefs[key] = { ...prefs[key], baud: Number(baud) };
      save(ctx.win, PREFS_KEY, prefs);
      if (reopen && portStatus(p).isOpen) open(p.port); else renderMonitor(true);
    },
    isOpen: (port) => { const p = ctx.store.state.ports.get(port); return !!p && portStatus(p).isOpen; },
    allowAccess: () => allowAccess(),
    /** For the end-to-end test and the screenshot tool: select a port, optionally (un)folding its card. */
    select(port, opts = {}) { if (ctx.store.state.ports.has(port)) select(port, opts); },
    /** Open (optionally restarting the board) or close a port, as the port card's buttons do (the top bar uses these). */
    open: (port, opts) => open(port, opts),
    close: (port) => close(port),
    isExpanded: (port) => expanded.has(port),
    logText: () => logText(shownLines(), lay.time !== 'off'),
    view: () => ({ ...view, history: history.slice(), layout: { ...lay }, marks: (marks.get(selected) || []).slice() }),
    /** Ctrl+M: mark the line under the cursor, or the newest one. */
    mark: () => markNow(),
    /** For the tests and the screenshot tool: change the selected port's layout (as the View menu does). */
    setLayout(patch) { setLay(patch || {}); },
    /** For the tests and the screenshot tool: type into the search box, in Filter or Find mode. */
    search(query, { find = lay.find, step = 0 } = {}) {
      view.filter = String(query || '');
      view.cur = -1;
      if (find !== lay.find) setLay({ find }, false);
      renderMonitor(true);
      for (let i = 0; i < step; i++) stepFind(1);
    },
    jumpToMark: (key) => jumpTo(key),
  };
  ctx.serialView = api;
  return api;
}
