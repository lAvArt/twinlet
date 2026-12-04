// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The top bar's board chips (docs/design/11-studio-ia.md § 9): each real board that is plugged in, connecting,
// online, silent or unplugged, as a small chip with a shape, a colour from the theme and a word. A click opens the
// board in the inspector (a port with no device opens the serial monitor); the chip's ▾ menu has Open serial
// monitor, Reconnect, Restart… and Close port. Many boards fold into "3 boards ●●●" with a popover. With no real
// board the bar says "Plug in a board" (subtle, dismissible) and shows the simulators as one quiet chip.
// A board that connects or is plugged in gets a toast and one short highlight (none under reduced motion).

import { barModel, boardConnections, connectionChanges, simSummary } from '../lib/connection.js';
import { throttle } from '../lib/kinds.js';
import { ring } from '../lib/store.js';

const HINT_KEY = 'twinlet.boards.hint';
const MAX_CHIPS = 2;

export function mountConnBar(ctx) {
  const { t, h, store, win } = ctx;
  const host = ctx.el('boards');
  let before = null;
  let entries = [];
  let hintDismissed = false;
  try { hintDismissed = win.localStorage?.getItem(HINT_KEY) === 'dismissed'; } catch { /* private window */ }
  const flashing = new Map(); // key -> until (ms): the chip highlights once after it connects or appears
  const seeded = new Set(); // ports whose recent lines were read once (a reload starts with an empty ring)

  const word = (state) => t(`board.state.${state}`);
  const why = (e) => t(`board.why.${e.state}`, e.name || e.portName, e.portName || e.port);
  const title = (e) => e.name || t('board.unnamed', e.board || e.portName);
  const detail = (e) => [e.board, e.port].filter(Boolean).join(', ');

  function portOf(e) { return e.port ? store.state.ports.get(e.port) : null; }

  async function call(method, params) {
    try { return await ctx.rpc.call(method, params); } catch (err) { ctx.toaster.error(err); return null; }
  }
  // Actions. Opening and closing go through the serial pane when it is there (it keeps the monitor's own state).
  const act = {
    inspect(e) {
      if (e.device_id) { ctx.select({ kind: 'device', id: e.device_id }); return; }
      act.monitor(e);
    },
    monitor(e) {
      ctx.drawer.open('serial');
      if (e.port) ctx.serialView?.select?.(e.port);
    },
    // Reconnect: close and open again without restarting the board (the serial pane's own open keeps its ring).
    async reconnect(e) {
      const p = portOf(e);
      if (!e.port || !p) return ctx.toaster.toast({ title: t('board.not_plugged', title(e)), kind: 'error' });
      const open = p.state === 'monitor' || p.state === 'device';
      if (ctx.serialView?.open) {
        if (open) await ctx.serialView.close(e.port);
        await ctx.serialView.open(e.port);
      } else {
        if (open) await call('serial.close', { port: e.port });
        if (!(await call('serial.open', { port: e.port, baud: p.baud || undefined }))) return;
      }
      ctx.toaster.toast({ title: t('board.reconnecting', title(e)), ms: 3000 });
    },
    // Restart…: asks first, then opens the port with a reset through the approval path (the daemon may want one).
    async restart(e) {
      if (!e.port || !portOf(e)) return ctx.toaster.toast({ title: t('board.not_plugged', title(e)), kind: 'error' });
      const ok = await ctx.prompt({ title: t('board.restart_title', title(e)), intro: t('serial.restart_hint'), fields: [], submit: t('serial.restart') });
      if (!ok) return;
      const p = portOf(e);
      const params = { port: e.port, baud: p?.baud || undefined, reset: true };
      try {
        await (ctx.approvals?.act ? ctx.approvals.act('serial.open', params) : ctx.rpc.call('serial.open', params));
        ring(store.state, e.port).mark?.(t('serial.reset_marker'));
        store.update([`serial:${e.port}`]);
        ctx.toaster.toast({ title: t('board.restarted', title(e)), ms: 3000 });
      } catch (err) { ctx.toaster.error(err); }
    },
    async close(e) {
      if (!e.port) return;
      if (ctx.serialView?.close) await ctx.serialView.close(e.port);
      else if (!(await call('serial.close', { port: e.port }))) return;
      ctx.toaster.toast({ title: t('board.closed', title(e)), message: t('board.closed_hint'), ms: 5000 });
    },
  };

  function menuItems(e) {
    const p = portOf(e);
    const open = p && (p.state === 'monitor' || p.state === 'device');
    const item = (key, fn, opts = {}) => h('button', { type: 'button', role: 'menuitem', class: opts.danger && 'danger', disabled: !!opts.disabled, dataset: { fk: `board:${e.key}:${key}` },
      onclick: (ev) => { ev.currentTarget.closest?.('details')?.removeAttribute('open'); fn(e); } }, h('span', { text: t(`board.menu.${key}`) }));
    return [
      h('div', { class: 'menu-title', text: [title(e), detail(e)].filter(Boolean).join(' · ') }),
      h('p', { class: 'board-why', text: why(e) }),
      e.device_id ? item('inspect', act.inspect) : null,
      item('monitor', act.monitor),
      item(open ? 'reconnect' : 'connect', act.reconnect, { disabled: !p }),
      item('restart', act.restart, { disabled: !open }),
      h('hr', { class: 'menu-sep' }),
      item('close', act.close, { disabled: !open, danger: true }),
    ];
  }

  function dot(e, extra) {
    return h('span', { class: ['bdot', `tone-${e.tone}`, `st-${e.state}`, e.pulse && 'pulse', extra], 'aria-hidden': 'true', text: e.glyph });
  }

  function chip(e) {
    const now = Date.now();
    const lit = (flashing.get(e.key) || 0) > now;
    const label = `${title(e)}: ${word(e.state)}${detail(e) ? ` (${detail(e)})` : ''}`;
    return h('div', { class: ['bchip', `st-${e.state}`, lit && 'lit'], dataset: { key: e.key, state: e.state }, role: 'group', 'aria-label': label },
      h('button', { type: 'button', class: 'bchip-main', dataset: { fk: `board:${e.key}` }, title: `${label}\n${why(e)}`, 'aria-label': `${label}. ${e.device_id ? t('board.open_inspector') : t('board.open_monitor')}`, onclick: () => act.inspect(e) },
        dot(e),
        h('span', { class: 'bchip-name', text: title(e) }),
        h('span', { class: 'bchip-state', text: word(e.state) })),
      h('details', { class: 'menu bchip-menu', dataset: { menu: `board:${e.key}` } },
        h('summary', { class: 'bchip-caret', 'aria-label': t('board.actions', title(e)), title: t('board.actions', title(e)), dataset: { fk: `board:${e.key}:menu` } }),
        h('div', { class: 'menu-body board-menu', role: 'menu' }, ...menuItems(e))));
  }

  function groupChip(model) {
    const g = model.group;
    const label = t('board.group', g.count);
    return h('details', { class: ['menu', 'bgroup', `st-${g.worst}`], dataset: { menu: 'boards', key: 'group' } },
      h('summary', { class: 'bgroup-btn', dataset: { fk: 'boards:group' }, 'aria-label': `${label}: ${entries.map((e) => `${title(e)} ${word(e.state)}`).join(', ')}` },
        h('span', { class: 'bchip-name', text: label }),
        h('span', { class: 'bdots', 'aria-hidden': 'true' }, ...g.dots.map((d) => h('span', { class: ['bdot', `tone-${d.tone}`, `st-${d.state}`], text: d.glyph })))),
      h('div', { class: 'menu-body boards-pop', role: 'menu' },
        h('div', { class: 'menu-title', text: label }),
        ...entries.map((e) => h('div', { class: ['bpop-row', `st-${e.state}`], dataset: { key: e.key } },
          h('button', { type: 'button', role: 'menuitem', class: 'bpop-main', dataset: { fk: `board:${e.key}` }, title: why(e), onclick: (ev) => { ev.currentTarget.closest('details')?.removeAttribute('open'); act.inspect(e); } },
            dot(e), h('span', { class: 'bchip-name', text: title(e) }), h('span', { class: 'bchip-state', text: word(e.state) }), h('span', { class: 'bpop-detail', text: [e.board, e.portName].filter(Boolean).join(' · ') })),
          h('details', { class: 'menu bchip-menu' },
            h('summary', { class: 'bchip-caret', 'aria-label': t('board.actions', title(e)), dataset: { fk: `board:${e.key}:menu` } }),
            h('div', { class: 'menu-body board-menu', role: 'menu' }, ...menuItems(e)))))));
  }

  function emptyState(model) {
    const out = [];
    if (model.sims) {
      out.push(h('button', { type: 'button', class: ['bchip-main', 'bsims'], dataset: { fk: 'boards:sims' }, title: t('board.sims_hint'),
        onclick: () => { ctx.sidebar?.setTab?.('devices'); ctx.sidebar?.setChip?.('simulated'); } },
      h('span', { class: ['bdot', model.sims.online ? 'tone-ok' : 'tone-idle'], 'aria-hidden': 'true', text: '◍' }),
      h('span', { class: 'bchip-name', text: t('board.sims', model.sims.count) })));
    }
    if (!hintDismissed) {
      out.push(h('span', { class: 'bhint', dataset: { key: 'hint' } },
        h('button', { type: 'button', class: 'bhint-text', dataset: { fk: 'boards:hint' }, title: t('board.hint_long'), onclick: () => ctx.drawer.open('serial') }, h('span', { 'aria-hidden': 'true', class: 'bdot tone-idle st-unplugged', text: '○' }), h('span', { text: t('board.hint') })),
        h('button', { type: 'button', class: 'bhint-x', dataset: { fk: 'boards:hint:x' }, 'aria-label': t('board.hint_dismiss'), title: t('board.hint_dismiss'),
          onclick: () => { hintDismissed = true; try { win.localStorage?.setItem(HINT_KEY, 'dismissed'); } catch { /* private window */ } render(); } }, '×')));
    }
    return out;
  }

  function seed() {
    // A reload starts with empty rings: read the recent lines of open ports once, so the state is right at once.
    for (const p of store.state.ports.values()) {
      if (!p || seeded.has(p.port)) continue;
      if (p.state !== 'monitor' && p.state !== 'device' && p.state !== 'flashing') continue;
      seeded.add(p.port);
      ctx.rpc.call('serial.read', { port: p.port, max_lines: 200 }).then((r) => {
        if (r?.lines?.length) store.update([`serial:${p.port}`], (st) => { ring(st, p.port).push(r.lines); });
      }).catch(() => seeded.delete(p.port));
    }
  }

  function announce(changes) {
    for (const c of changes) {
      const e = c.entry;
      flashing.set(e.key, Date.now() + 1600);
      const where = detail(e);
      const key = `board:${e.key}`;
      if (c.kind === 'connected') ctx.toaster.toast({ key, title: where ? t('board.toast.connected', title(e), where) : t('board.toast.connected_plain', title(e)), ms: 5000 });
      else if (c.kind === 'plugged') ctx.toaster.toast({ key, title: where ? t('board.toast.plugged', title(e), where) : t('board.toast.plugged_plain', title(e)), ms: 5000 });
      else if (c.kind === 'silent') ctx.toaster.toast({ key, title: t('board.toast.silent', title(e)), message: why(e), ms: 9000 });
      else if (c.kind === 'unplugged') ctx.toaster.toast({ key, title: t('board.toast.unplugged', title(e)), ms: 4000 });
    }
    if (changes.length) win.setTimeout(() => render(), 1700);
  }

  function render() {
    if (!host) return;
    const st = store.state;
    const now = Date.now();
    // When each port was first seen open: the 10 s "silent" clock starts there when the ring holds no open marker.
    if (!(st.openedAt instanceof Map)) st.openedAt = new Map();
    for (const p of st.ports.values()) {
      const isOpen = p && (p.state === 'monitor' || p.state === 'device');
      if (isOpen && !st.openedAt.has(p.port)) st.openedAt.set(p.port, now);
      else if (!isOpen && p) st.openedAt.delete(p.port);
    }
    entries = boardConnections([...st.devices.values()], [...st.ports.values()], st.serial, now, { openedAt: st.openedAt });
    if (ctx.ready && !ctx.readySeen) return; // the first snapshot is not in yet
    const changes = connectionChanges(before, entries);
    before = entries;
    const model = barModel(entries, simSummary([...st.devices.values()]), MAX_CHIPS);
    // In-place patching keeps a menu that is open across a repaint (the states tick every few seconds).
    const kids = model.mode === 'chips' ? model.chips.map(chip) : model.mode === 'group' ? [groupChip(model)] : emptyState(model);
    ctx.rerender(host, () => kids);
    host.dataset.mode = model.mode;
    host.setAttribute('aria-label', t('board.group_label'));
    announce(changes);
    ctx.store.state.boards = entries;
  }
  const renderSoon = throttle(render, 500, win);
  store.subscribe((changes) => {
    if (changes.some((c) => c === 'devices' || c === 'ports' || c === 'lang')) { seed(); render(); }
    else if (changes.some((c) => typeof c === 'string' && c.startsWith('serial:'))) renderSoon();
  });
  // Time moves states on by itself (connecting → silent after 10 s, printing → silent).
  win.setInterval(render, 2000);
  if (ctx.ready) ctx.ready.then(() => { ctx.readySeen = true; seed(); render(); });
  else render();
  return {
    render,
    entries: () => entries.slice(),
    act,
    dismissHint(on = true) { hintDismissed = on; try { if (on) win.localStorage?.setItem(HINT_KEY, 'dismissed'); else win.localStorage?.removeItem(HINT_KEY); } catch { /* private */ } render(); },
  };
}
