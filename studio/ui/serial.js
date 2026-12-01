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
  boardChoice, chipBadge, classifyLine, clockText, historyAdd, historyStep, LINE_GLYPHS, lineMatches, logFileName, logText,
  matchSegments, metricSeries, portShortName, portStatus, quickSends, shownText, statusBar, usbId, writeParams,
} from '../lib/monitor.js';
import { ring, setPorts } from '../lib/store.js';
import { BAUD_RATES, DEFAULT_BAUD } from '../lib/version.js';

const PREFS_KEY = 'twinlet.serial.prefs';
const VIEW_KEY = 'twinlet.serial.view';
const HISTORY_KEY = 'twinlet.serial.history';
const EXPANDED_KEY = 'twinlet.serial.expanded';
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

/** One log line: a gutter glyph for its kind, an optional time, and the text (values and matches set apart). */
export function lineNode(ctx, line, { timestamps = false, query = '' } = {}) {
  const { h } = ctx;
  const kind = classifyLine(line);
  const node = h('span', { class: ['ln', kind] });
  node.appendChild(h('span', { class: 'g', 'aria-hidden': 'true', text: LINE_GLYPHS[kind] }));
  if (timestamps) node.appendChild(h('span', { class: 'ts', text: clockText(line.ts) }));
  const text = shownText(line);
  const body = h('span', { class: 'tx' });
  if (query) {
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
  // Timestamps are on unless the person turned them off; follow starts on.
  const view = { timestamps: saved.timestamps !== false, follow: true, paused: false, filter: '', ending: ['lf', 'crlf', 'cr', 'none'].includes(saved.ending) ? saved.ending : 'lf', chart: saved.chart !== false };
  let rendered = { port: null, count: 0, first: null };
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
  pane.appendChild(h('div', { class: 'serial' }, portsCol, monitor));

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

  function keepFocus(container, fn) {
    const key = container.contains(ctx.doc.activeElement) ? ctx.doc.activeElement?.dataset?.fk : null;
    fn();
    if (key) container.querySelector(fkSel(key))?.focus();
  }

  function renderPorts() {
    keepFocus(portsEl, () => {
      clear(portsEl);
      const ports = portList();
      portsCol.classList.toggle('none', !ports.length);
      if (!ports.length) {
        portsEl.appendChild(h('li', { class: 'empty-state' },
          h('strong', { text: t('serial.none_title') }),
          h('p', { text: t('serial.none_body') }),
          h('p', { class: 'hint', text: t('serial.none_hint') })));
        return;
      }
      if (!selected || !ctx.store.state.ports.has(selected)) selected = (ports.find((p) => p.state === 'monitor' || p.state === 'device') || ports[0]).port;
      for (const p of ports) portsEl.appendChild(portCard(p));
    });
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
    return h('li', { class: ['port', isSel && 'selected', open && 'expanded', `st-${st.key}`], dataset: { port: p.port } },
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
    const other = h('select', { 'aria-label': t('serial.board_other'), dataset: fk('other'), onchange: () => { if (other.value === '-') pickBoard(p, null); else if (other.value) pickBoard(p, other.value); } },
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
    if (changed) { adoptOpen = false; view.paused = false; unseen = 0; view.follow = true; histIndex = null; }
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

  function baudFor(p) {
    return prefs[adapterKey(p)]?.baud || p?.baud || DEFAULT_BAUD;
  }

  async function open(port, { reset = false } = {}) {
    const p = ctx.store.state.ports.get(port);
    const baud = baudFor(p);
    try {
      const r = await ctx.rpc.call('serial.open', { port, baud, reset, line_ending: view.ending });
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

  function shownLines(port = selected) {
    return linesOf(port).filter((l) => lineMatches(l, view.filter));
  }

  async function copyLog() {
    const sel = ctx.win.getSelection?.();
    const inLog = sel && logEl && !sel.isCollapsed && logEl.contains(sel.anchorNode);
    const text = inLog ? String(sel) : logText(shownLines(), view.timestamps);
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
    const preview = previewBridge(linesOf(p.port));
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
  let filterRefocus = false;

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

  function buildMonitor(p) {
    clear(monitor);
    rendered = { port: selected, count: 0, first: null };
    logEl = jumpEl = liveEl = statusEl = countEl = pauseBtn = null;
    if (!p) {
      monitor.appendChild(h('div', { class: 'mon-empty' },
        h('strong', { text: t('serial.monitor_empty_title') }),
        h('p', { class: 'hint', text: t('serial.monitor_empty_body') })));
      return;
    }
    const st = portStatus(p);
    const key = adapterKey(p);
    const bl = boardLine(p);
    const baud = h('select', { 'aria-label': t('serial.baud'), title: t('serial.baud_hint'), onchange: () => {
      prefs[key] = { ...prefs[key], baud: Number(baud.value) };
      save(ctx.win, PREFS_KEY, prefs);
      if (st.isOpen) open(p.port);
    } }, BAUD_RATES.map((b) => h('option', { value: String(b), text: t('serial.baud_n', String(b)), selected: b === baudFor(p) })));
    const toggle = (label, on, fn, extra = {}) => h('button', { type: 'button', class: ['toggle', 'small'], 'aria-pressed': String(on), text: label, onclick: fn, ...extra });
    pauseBtn = toggle(view.paused ? t('serial.resume') : t('serial.pause'), view.paused, () => { view.paused = !view.paused; if (view.paused) pausedAt = shownLines().length; renderMonitor(true); }, { title: t('serial.pause_hint') });
    const filter = h('input', { type: 'search', class: 'mono filter', size: 14, placeholder: t('serial.filter'), 'aria-label': t('serial.filter'), value: view.filter,
      oninput: () => { view.filter = filter.value; filterRefocus = true; renderMonitor(true); },
      onkeydown: (ev) => { if (ev.key === 'Escape' && filter.value) { ev.stopPropagation(); filter.value = ''; view.filter = ''; renderMonitor(true); } } });
    countEl = h('span', { class: 'match-count', 'aria-live': 'polite' });
    monitor.appendChild(h('div', { class: 'mon-head' },
      h('span', { class: ['pc-dot', `st-${st.key}`], 'aria-hidden': 'true', text: st.glyph }),
      h('strong', { class: 'mono', text: p.port }),
      bl.text ? h('span', { class: ['mon-board', bl.ask && 'ask'], text: bl.text }) : null,
      h('span', { class: 'spacer' }),
      baud,
      st.isOpen ? pauseBtn : null,
      toggle(t('serial.timestamps'), view.timestamps, () => { view.timestamps = !view.timestamps; saveView(); renderMonitor(true); }),
      h('span', { class: 'filter-box' }, filter, countEl),
      h('button', { type: 'button', class: 'small', title: t('serial.copy_hint'), text: t('serial.copy'), onclick: copyLog }),
      h('button', { type: 'button', class: 'small', title: t('serial.save_hint'), text: t('serial.save'), onclick: saveLog }),
      h('button', { type: 'button', class: 'small ghost', title: t('serial.clear_hint'), text: t('serial.clear'), onclick: () => { ring(ctx.store.state, p.port).clear(); renderMonitor(true); } }),
      toggle(t('serial.chart'), view.chart, () => { view.chart = !view.chart; saveView(); renderMonitor(true); }, { title: t('serial.chart_hint') })));

    if (adoptOpen && !p.device_id) monitor.appendChild(adoptBox(p));

    const body = h('div', { class: 'mon-body' });
    const wrap = h('div', { class: 'log-wrap' });
    const lines = linesOf(p.port);
    if (!lines.length) wrap.appendChild(emptyState(p));
    logEl = h('pre', { class: 'log', role: 'log', 'aria-live': 'off', 'aria-label': t('serial.log_label', p.port), tabindex: '0', hidden: !lines.length });
    // Only a person scrolling (wheel, touch, keys, the scroll bar) stops following; a rebuild of the log does not.
    let lastUser = 0;
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) logEl.addEventListener(type, () => { lastUser = Date.now(); });
    const pre = logEl;
    pre.addEventListener('scroll', () => {
      // A log that was replaced by a rebuild may still report one last scroll: ignore it.
      if (pre !== logEl || pre.hidden) return;
      if (Date.now() - lastUser > 1500) { if (view.follow && !view.paused) scrollEnd(); return; }
      const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 8;
      if (!atEnd && view.follow) view.follow = false;
      else if (atEnd && !view.follow) { view.follow = true; unseen = 0; }
      updateJump();
    });
    jumpEl = h('button', { type: 'button', class: 'jump', hidden: true, onclick: () => { view.follow = true; unseen = 0; if (view.paused) { view.paused = false; renderMonitor(true); } scrollEnd(); updateJump(); } });
    add(wrap, logEl, jumpEl);
    body.appendChild(wrap);
    if (view.chart) {
      liveEl = h('aside', { class: 'live', 'aria-label': t('serial.live_title') });
      body.appendChild(liveEl);
    }
    monitor.appendChild(body);
    appendLines(true);

    // ---- send ----
    const input = h('input', { type: 'text', class: 'send-input', 'aria-label': t('serial.send_label'), placeholder: st.isOpen ? t('serial.send_placeholder') : t('serial.send_closed'),
      disabled: !st.isOpen || st.key === 'flashing', autocomplete: 'off', spellcheck: 'false', maxlength: 1990,
      onkeydown: (ev) => {
        if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
        ev.preventDefault();
        if (histIndex === null) draft = input.value;
        const r = historyStep(history, histIndex ?? history.length, ev.key === 'ArrowUp' ? -1 : 1);
        histIndex = r.index;
        input.value = r.index >= history.length ? draft : r.text;
        input.setSelectionRange(input.value.length, input.value.length);
      } });
    const ending = h('select', { 'aria-label': t('serial.ending'), title: t('serial.ending_hint'), disabled: !st.isOpen, onchange: () => { view.ending = ending.value; saveView(); } },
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
    if (filterRefocus) { filterRefocus = false; filter.focus(); filter.setSelectionRange(filter.value.length, filter.value.length); }
  }

  function saveView() {
    save(ctx.win, VIEW_KEY, { timestamps: view.timestamps, ending: view.ending, chart: view.chart });
  }

  function appendLines(fresh = false) {
    if (!logEl) return;
    const all = shownLines();
    const lines = view.paused ? all.slice(0, pausedAt) : all;
    const opts = { timestamps: view.timestamps, query: view.filter };
    const needFull = fresh || rendered.first !== (lines[0] || null) || lines.length < rendered.count;
    const frag = ctx.doc.createDocumentFragment();
    if (needFull) {
      clear(logEl);
      for (const l of lines) frag.appendChild(lineNode(ctx, l, opts));
    } else {
      for (let i = rendered.count; i < lines.length; i++) frag.appendChild(lineNode(ctx, lines[i], opts));
    }
    const added = needFull ? 0 : lines.length - rendered.count;
    logEl.appendChild(frag);
    rendered.count = lines.length;
    rendered.first = lines[0] || null;
    if (logEl.hidden && linesOf(selected).length) { logEl.hidden = false; logEl.parentNode.querySelector('.mon-empty')?.remove(); }
    if (!view.follow) unseen += added;
    if (countEl) countEl.textContent = view.filter ? t('serial.matches', all.length) : '';
    if (pauseBtn) pauseBtn.textContent = view.paused ? t('serial.resume_n', Math.max(0, all.length - pausedAt)) : t('serial.pause');
    if (view.follow && !view.paused) scrollEnd();
    updateJump();
    renderLive();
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
    // The side column is there only while there is something to plot; the toggle stays in the bar.
    liveEl.hidden = !series.length;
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
    add(statusEl, 
      part(`${sb.glyph} ${stateWord(p)}`, `st-${sb.state}`),
      part(sb.baud ? t('serial.baud_n', String(sb.baud)) : t('serial.baud_n', String(baudFor(p)))),
      part(t('serial.sb.lines', nf(sb.lines))),
      portStatus(p).isOpen ? part(t('serial.sb.rate', nf(sb.rate))) : null,
      portStatus(p).isOpen ? part(t('serial.sb.last', fmtAge(sb.lastAgeMs))) : null,
      h('span', { class: 'spacer' }),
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
    /** For the end-to-end test and the screenshot tool: select a port, optionally (un)folding its card. */
    select(port, opts = {}) { if (ctx.store.state.ports.has(port)) select(port, opts); },
    isExpanded: (port) => expanded.has(port),
    logText: () => logText(shownLines(), view.timestamps),
    view: () => ({ ...view, history: history.slice() }),
  };
  ctx.serialView = api;
  return api;
}
