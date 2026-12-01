// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The full-height serial monitor (05-ux.md § Serial tab; the studio keeps all 5,000 lines). Every line from a
// board is untrusted text and is only ever set through textContent. Markers written by Twinlet are set apart.

import { formatClock, lineText, previewBridge, slug } from '../lib/models.js';
import { ring, setPorts } from '../lib/store.js';
import { BAUD_RATES, DEFAULT_BAUD } from '../lib/version.js';

const PREFS_KEY = 'twinlet.serial.prefs';

function loadPrefs(win) {
  let prefs;
  try { prefs = JSON.parse(win.localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch { return {}; }
  // Earlier studios kept the board choice here too; the daemon keeps it now, so a stale copy is dropped.
  for (const v of Object.values(prefs)) if (v && typeof v === 'object') delete v.board;
  return prefs;
}
function savePrefs(win, prefs) {
  try { win.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* private window: not remembered */ }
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
  const fqbn = boardOf(port);
  if (!fqbn) return '';
  return (port.candidates || []).find((c) => c?.fqbn === fqbn)?.name || fqbn;
}

export function mountSerial(ctx) {
  const { h, clear, t } = ctx;
  const pane = ctx.el('pane-serial');
  const prefs = loadPrefs(ctx.win);
  let access = 'ok';
  let fix = null;
  let selected = null;
  let view = { timestamps: false, follow: true, filter: '', ending: 'lf' };
  let rendered = { port: null, count: 0, first: null, key: '' };
  let adoptOpen = false;

  const portsEl = h('div', { class: 'ports', role: 'listbox', 'aria-label': t('serial.ports') });
  const monitor = h('div', { class: 'monitor' });
  pane.appendChild(h('div', { class: 'serial' }, portsEl, monitor));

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

  function portState(p) {
    if (p.away) return p.native_usb ? t('serial.state.away_native') : t('serial.state.away');
    if (p.access === 'denied') return t('serial.state.denied');
    if (p.state === 'external') return t('serial.state.external', p.holder || t('serial.another_program'));
    return t(`serial.state.${p.state}`);
  }

  function renderPorts() {
    clear(portsEl);
    const ports = [...ctx.store.state.ports.values()];
    if (!ports.length) {
      portsEl.appendChild(h('div', { class: 'notice' },
        h('strong', { text: t('serial.none_title') }),
        h('span', { text: t('serial.none_body') }),
        h('p', { class: 'hint', text: t('serial.none_hint') })));
      return;
    }
    if (!selected || !ctx.store.state.ports.has(selected)) selected = (ports.find((p) => p.state === 'monitor') || ports[0]).port;
    for (const p of ports) {
      const sub = [p.chip || p.product, p.board_guess].filter(Boolean).join(' · ');
      portsEl.appendChild(h('div', {
        class: 'port', role: 'option', tabindex: '0', 'aria-selected': String(p.port === selected), dataset: { port: p.port },
        onclick: () => select(p.port), onkeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(p.port); } },
      },
      h('span', { class: 'p-state', text: portState(p) }),
      h('div', { class: 'p-name', text: p.port }),
      // USB product strings come from the device: plain text.
      h('div', { class: 'p-sub', text: sub }),
      boardOf(p) ? h('div', { class: 'p-sub', text: t('serial.board_chosen', chosenName(p)) })
        : p.candidates?.length > 1 ? h('div', { class: 'p-sub', text: t('serial.which_short') }) : null));
    }
  }

  function select(port) {
    selected = port;
    adoptOpen = false;
    renderPorts();
    renderMonitor(true);
    const p = ctx.store.state.ports.get(port);
    if (p && (p.state === 'monitor' || p.state === 'device' || p.state === 'flashing') && !ctx.store.state.serial.get(port)?.lines.length) backfill(port);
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

  async function open(port, { reset = false } = {}) {
    const p = ctx.store.state.ports.get(port);
    const key = adapterKey(p);
    const baud = prefs[key]?.baud || p?.baud || DEFAULT_BAUD;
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

  async function sendLine(port, input) {
    const data = input.value;
    if (!data && view.ending === 'none') return;
    try {
      // A person typing here is the approval for the write (05-ux.md); the daemon decides whether it still asks.
      await ctx.approvals.act('serial.write', { port, data, newline: view.ending !== 'none' });
      input.value = '';
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  async function pickBoard(p, fqbn) {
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

  function accessNotice() {
    return h('div', { class: 'notice', role: 'region', 'aria-label': t('serial.denied_title') },
      h('strong', { text: t('serial.denied_title') }),
      h('span', { text: t('serial.denied_body') }),
      h('div', { class: 'field-row' }, h('button', { type: 'button', class: 'primary', text: t('serial.allow'), onclick: allowAccess })),
      h('details', {}, h('summary', { text: t('serial.what_this_does') }),
        h('p', { text: t('serial.what_body') }),
        h('p', { class: 'mono', text: '/etc/udev/rules.d/70-twinlet-serial.rules' }),
        h('p', { text: t('serial.group_alt') }),
        h('p', { class: 'mono', text: 'sudo usermod -aG uucp $USER' })),
      fix ? h('p', { class: 'hint', text: fix }) : null);
  }

  function whichBoard(p) {
    const chosen = boardOf(p);
    const many = p.candidates?.length > 1;
    if (!many && !chosen) return null;
    const label = chosenName(p);
    if (!many) {
      // A choice stored earlier (here, by an agent, or on another port) for a board with one candidate or none.
      return h('div', { class: 'notice' },
        h('strong', { text: t('serial.board_chosen', label) }),
        h('div', { class: 'which' }, h('button', { type: 'button', class: 'ghost', text: t('serial.board_forget'), onclick: () => pickBoard(p, null) })));
    }
    return h('div', { class: 'notice' },
      h('strong', { text: chosen ? t('serial.board_chosen', label) : t('serial.which_title') }),
      chosen ? null : h('span', { text: t('serial.which_body') }),
      h('div', { class: 'which', role: 'group', 'aria-label': t('serial.which_title') },
        p.candidates.map((c) => h('button', { type: 'button', class: c.fqbn === chosen ? 'primary' : '', 'aria-pressed': String(c.fqbn === chosen), title: c.why || '', text: c.name, onclick: () => pickBoard(p, c.fqbn) })),
        h('button', { type: 'button', text: t('serial.something_else'), onclick: () => pickBoard(p, null) }),
        h('button', { type: 'button', class: 'ghost', text: t('serial.identify_passive'), onclick: () => identify(p, 'passive') }),
        h('button', { type: 'button', class: 'ghost', text: t('serial.identify_reset'), onclick: () => identify(p, 'reset') })));
  }

  function adoptBox(p) {
    const r = ctx.store.state.serial.get(p.port);
    const preview = previewBridge(r?.lines || []);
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

  function renderMonitor(full = false) {
    const p = ctx.store.state.ports.get(selected);
    if (full || rendered.port !== selected || !monitor.firstChild) buildMonitor(p);
    else appendLines();
  }

  let logEl = null;
  function buildMonitor(p) {
    clear(monitor);
    rendered = { port: selected, count: 0, first: null, key: '' };
    if (access === 'denied' && (!p || p.access === 'denied')) monitor.appendChild(accessNotice());
    if (!p) { logEl = null; return; }
    const key = adapterKey(p);
    const isOpen = ['monitor', 'device', 'flashing'].includes(p.state) && !p.away;
    const baud = h('select', { 'aria-label': t('serial.baud'), onchange: () => {
      prefs[key] = { ...prefs[key], baud: Number(baud.value) };
      savePrefs(ctx.win, prefs);
      if (isOpen) open(p.port);
    } }, BAUD_RATES.map((b) => h('option', { value: String(b), text: String(b), selected: b === (prefs[key]?.baud || p.baud || DEFAULT_BAUD) })));
    const ts = h('input', { type: 'checkbox', checked: view.timestamps, onchange: () => { view.timestamps = ts.checked; renderMonitor(true); } });
    const follow = h('input', { type: 'checkbox', checked: view.follow, onchange: () => { view.follow = follow.checked; if (view.follow) scrollEnd(); } });
    const filter = h('input', { type: 'search', class: 'mono', size: 14, placeholder: t('serial.filter'), 'aria-label': t('serial.filter'), value: view.filter,
      oninput: () => { view.filter = filter.value; renderMonitor(true); filterRefocus = true; } });
    monitor.appendChild(h('div', { class: 'mon-bar' },
      baud,
      h('label', {}, ts, h('span', { text: t('serial.timestamps') })),
      h('label', {}, follow, h('span', { text: t('serial.follow') })),
      filter,
      h('span', { class: 'spacer' }),
      isOpen
        ? h('button', { type: 'button', text: t('serial.reset'), title: t('serial.reset_hint'), onclick: () => open(p.port, { reset: true }) })
        : null,
      h('button', { type: 'button', text: t('serial.clear'), onclick: () => { ring(ctx.store.state, p.port).clear(); renderMonitor(true); } }),
      p.access === 'denied' ? null : isOpen
        ? h('button', { type: 'button', text: t('serial.close'), 'aria-keyshortcuts': 'O', onclick: () => close(p.port) })
        : h('button', { type: 'button', class: 'primary', id: 'serial-open', 'aria-keyshortcuts': 'O', disabled: p.away || p.state === 'external', text: t('serial.open'), onclick: () => open(p.port) })));
    if (p.state === 'external') monitor.appendChild(h('div', { class: 'notice' }, h('strong', { text: t('serial.busy_title') }), h('span', { text: t('serial.busy_body', p.holder || t('serial.another_program')) })));
    if (p.away) monitor.appendChild(h('div', { class: 'notice', text: p.native_usb ? t('serial.away_native') : t('serial.away') }));
    const wb = whichBoard(p);
    if (wb) monitor.appendChild(wb);

    logEl = h('pre', { class: 'log', role: 'log', 'aria-live': 'off', 'aria-label': t('serial.log_label', p.port), tabindex: '0' });
    logEl.addEventListener('scroll', () => {
      const atEnd = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 8;
      if (!atEnd && view.follow) { view.follow = false; follow.checked = false; }
      else if (atEnd && !view.follow) { view.follow = true; follow.checked = true; }
    });
    monitor.appendChild(logEl);
    appendLines(true);

    const input = h('input', { type: 'text', 'aria-label': t('serial.send_label'), placeholder: t('serial.send_placeholder'), disabled: !isOpen, autocomplete: 'off', spellcheck: 'false' });
    const ending = h('select', { 'aria-label': t('serial.ending'), disabled: !isOpen, onchange: () => { view.ending = ending.value; } },
      [['lf', 'LF'], ['crlf', 'CR LF'], ['cr', 'CR'], ['none', t('serial.ending_none')]].map(([v, l]) => h('option', { value: v, text: l, selected: v === view.ending })));
    const form = h('form', { class: 'mon-send', onsubmit: (ev) => { ev.preventDefault(); sendLine(p.port, input); } },
      h('span', { class: 'mono', 'aria-hidden': 'true', text: '>' }), input, ending,
      h('button', { type: 'submit', disabled: !isOpen, text: t('serial.send') }));
    monitor.appendChild(form);

    const device = p.device_id ? ctx.store.state.devices.get(p.device_id) : null;
    monitor.appendChild(h('div', { class: 'mon-send' },
      device
        ? h('button', { type: 'button', text: t('serial.is_device', device.name), onclick: () => ctx.select({ kind: 'device', id: device.id }) })
        : h('button', { type: 'button', disabled: !isOpen, text: t('serial.make_device'), onclick: () => { adoptOpen = true; renderMonitor(true); } }),
      h('button', { type: 'button', text: t('serial.flash'), disabled: p.access === 'denied', onclick: () => ctx.drawer.open('sketch', { port: p.port, deviceId: p.device_id || null, board: boardOf(p) }) }),
      isOpen ? h('button', { type: 'button', text: t('serial.close'), onclick: () => close(p.port) }) : null));
    if (adoptOpen && !device) monitor.appendChild(adoptBox(p));
    if (filterRefocus) { filterRefocus = false; filter.focus(); filter.setSelectionRange(filter.value.length, filter.value.length); }
  }
  let filterRefocus = false;

  function lineNode(line) {
    const node = h('span', { class: ['ln', line.dir] });
    if (view.timestamps) node.appendChild(h('span', { class: 'ts', text: formatClock(line.ts) }));
    node.appendChild(ctx.doc.createTextNode(lineText(line)));
    return node;
  }

  function appendLines(fresh = false) {
    if (!logEl) return;
    const r = ctx.store.state.serial.get(selected);
    const lines = r ? r.view(view.filter) : [];
    const needFull = fresh || view.filter || rendered.first !== (lines[0] || null) || lines.length < rendered.count;
    const frag = ctx.doc.createDocumentFragment();
    if (needFull) {
      clear(logEl);
      for (const l of lines) frag.appendChild(lineNode(l));
    } else {
      for (let i = rendered.count; i < lines.length; i++) frag.appendChild(lineNode(lines[i]));
    }
    logEl.appendChild(frag);
    rendered.count = lines.length;
    rendered.first = lines[0] || null;
    if (!lines.length && !logEl.firstChild) logEl.appendChild(h('span', { class: 'ln info', text: t('serial.no_lines') }));
    if (view.follow) scrollEnd();
  }

  function scrollEnd() {
    if (logEl) logEl.scrollTop = logEl.scrollHeight;
  }

  let pendingFrame = false;
  ctx.store.subscribe((changes) => {
    if (changes.includes('ports')) {
      renderPorts();
      renderMonitor(true);
      return;
    }
    if (changes.includes('serial:' + selected) && !pendingFrame) {
      // Batch bursts of lines into one paint.
      pendingFrame = true;
      ctx.win.requestAnimationFrame(() => { pendingFrame = false; renderMonitor(false); });
    }
  });

  renderPorts();
  renderMonitor(true);

  return {
    refresh: refreshPorts,
    show(opts = {}) {
      refreshPorts().then(() => { if (opts.port && ctx.store.state.ports.has(opts.port)) select(opts.port); });
    },
    toggleOpen() {
      const p = ctx.store.state.ports.get(selected);
      if (!p) return;
      if (['monitor', 'device', 'flashing'].includes(p.state)) close(p.port); else open(p.port);
    },
    selected: () => selected,
    boardFor(port) { return boardOf(ctx.store.state.ports.get(port)); },
  };
}
