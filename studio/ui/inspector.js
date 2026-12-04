// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The inspector: a task panel for the selected device or context (docs/design/11-studio-ia.md § 3).
// Device: header (shape, name, ⋮ menu, ×) and one line (state · last seen · connection); a needs-a-look banner; Now
// (the latest values as tiles with 10-minute sparklines); the primary actions strip (ui/commands.js); tabs Commands ·
// Rules · Contexts · Details; the Danger zone (take off the map, remove) folded at the bottom.
// Context: header and line (members online, triggered); Now (per-metric figures); primary Add devices… · Fly to it ·
// New rule…; tabs Devices · Rules · Appearance; Danger zone (remove).
// Nothing selected: no inspector (app.js closes the column). Repaints patch the DOM in place (lib/dom.js), so the
// scroll position, focus, typed values and open rows stay. The chosen tab is remembered per kind.

import { throttle } from '../lib/kinds.js';
import { rerender } from '../lib/dom.js';
import { deviceConnection } from '../lib/connection.js';
import { ago, buildRule, deviceAttention, formatValue, slug, sparkline, statusOf, STATUS_SHAPES, transportBadge } from '../lib/models.js';
import { closeX, showDialog } from './common.js';
import { createCommands } from './commands.js';
import { icon } from './icons.js';

const SPARK_W = 120;
const SPARK_H = 18;
const TABS_KEY = 'twinlet.inspector';
const DEVICE_TABS = ['commands', 'rules', 'contexts', 'details'];
const CONTEXT_TABS = ['devices', 'rules', 'appearance'];

export function mountInspector(ctx) {
  const { h, s, clear, t } = ctx;
  const root = ctx.el('inspector');
  const sparks = new Map(); // device id → Map(metric → points)
  const commands = createCommands(ctx, () => render());
  const tabs = { device: 'commands', context: 'devices' };
  try {
    const saved = JSON.parse(ctx.win?.localStorage?.getItem(TABS_KEY) || '{}') || {};
    if (DEVICE_TABS.includes(saved.device)) tabs.device = saved.device;
    if (CONTEXT_TABS.includes(saved.context)) tabs.context = saved.context;
  } catch { /* defaults */ }
  function setTab(name) {
    const sel = ctx.store.state.selection;
    const kind = sel?.kind === 'context' ? 'context' : 'device';
    if (!(kind === 'device' ? DEVICE_TABS : CONTEXT_TABS).includes(name)) return;
    tabs[kind] = name;
    try { ctx.win?.localStorage?.setItem(TABS_KEY, JSON.stringify(tabs)); } catch { /* private window */ }
    render();
  }

  async function loadSparks(device) {
    const numeric = (device.metrics || []).filter((m) => m.kind === 'number').slice(0, 6);
    const got = new Map();
    await Promise.all(numeric.map(async (m) => {
      try {
        const r = await ctx.rpc.call('telemetry.query', { device_id: device.id, metric: m.key, last_s: 600, bucket_s: 30, aggregate: 'avg' });
        got.set(m.key, (r.points || []).filter((p) => typeof p.value === 'number'));
      } catch { got.set(m.key, []); }
    }));
    sparks.set(device.id, got);
    render();
  }

  async function loadContext(id) {
    try {
      const summary = await ctx.rpc.call('context.summary', { context_id: id, window_s: 300 });
      ctx.store.update(['summaries'], (st) => st.summaries.set(id, summary));
    } catch { /* the figures stay as they were */ }
    ctx.membership?.load(id);
    render();
  }

  // ---------- small pieces ----------
  /** The ⋮ menu: rarely used actions, out of the way. items: [{label, icon, key, onclick}] */
  function kebab(key, items) {
    const list = items.filter(Boolean);
    return h('details', { class: 'menu insp-kebab', dataset: { fk: `more:${key}`, menu: 'insp' } },
      h('summary', { class: 'icon-btn', dataset: { fk: `more:${key}:summary` }, 'aria-label': t('insp.more_label'), title: t('insp.more_label') }, icon(s, 'kebab')),
      h('div', { class: 'menu-body', role: 'menu' }, list.map((x) => h('button', { type: 'button', role: 'menuitem', class: x.danger ? 'danger' : '', dataset: { fk: `more-item:${x.id || x.label}` },
        onclick: (ev) => { ev.currentTarget?.closest?.('details')?.removeAttribute?.('open'); x.onclick(); } },
      x.icon ? icon(s, x.icon) : null, h('span', { text: x.label }), x.key ? h('kbd', { text: x.key }) : null))));
  }

  const closeBtn = () => h('button', { type: 'button', class: 'icon-btn', dataset: { fk: 'insp-close' }, 'aria-label': t('insp.close'), title: `${t('insp.close')} (Esc)`, onclick: () => { ctx.select(null); } }, icon(s, 'close'));

  function tabBar(kind, list, counts, bad = {}) {
    const cur = tabs[kind];
    return h('div', { class: 'insp-tabs', role: 'tablist', 'aria-label': t('insp.sections'), dataset: { key: `tabs:${kind}` } }, list.map((name) => h('button', {
      type: 'button', role: 'tab', id: `insp-tab-${name}`, 'aria-selected': String(cur === name), 'aria-controls': 'insp-panel', tabindex: cur === name ? '0' : '-1', class: bad[name] ? 'bad' : '',
      dataset: { fk: `insp-tab:${name}` }, onclick: () => setTab(name),
      onkeydown: (ev) => {
        if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
        ev.preventDefault();
        const i = list.indexOf(cur) + (ev.key === 'ArrowRight' ? 1 : -1);
        setTab(list[(i + list.length) % list.length]);
        root.querySelector(`[data-fk="insp-tab:${tabs[kind]}"]`)?.focus();
      },
    }, h('span', { text: t(`insp.tab.${name}`) }), counts[name] ? h('span', { class: 'count', text: String(counts[name]) }) : null)));
  }

  function panel(kind, children) {
    return h('div', { class: 'insp-panel', id: 'insp-panel', role: 'tabpanel', 'aria-labelledby': `insp-tab-${tabs[kind]}`, dataset: { key: `panel:${kind}:${tabs[kind]}` } }, children);
  }

  function danger(key, items) {
    const list = items.filter(Boolean);
    if (!list.length) return null;
    return h('details', { class: 'danger-zone', dataset: { fk: `danger:${key}` } },
      h('summary', { dataset: { fk: `danger:${key}:summary` }, text: t('insp.danger') }),
      h('div', {}, list.map((x) => [x.note ? h('p', { text: x.note }) : null,
        h('button', { type: 'button', class: x.destructive ? 'destructive' : '', dataset: { fk: `danger-item:${x.id}` }, onclick: x.onclick }, x.icon ? icon(s, x.icon) : null, h('span', { text: x.label }))])));
  }

  function tile(key, label, value, unit, points, sub) {
    const line = points && points.length > 1 ? sparkline(points, SPARK_W, SPARK_H) : '';
    let spark = null;
    if (line) {
      const coords = line.split(' ');
      const last = coords[coords.length - 1].split(',');
      spark = s('svg', { class: 'spark', viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': t('insp.spark_label', label) },
        s('polygon', { class: 'area', points: `0,${SPARK_H} ${line} ${last[0]},${SPARK_H}` }), s('polyline', { points: line }));
    }
    return h('div', { class: 'tile', dataset: { key: `tile:${key}` } },
      h('span', { class: 'k', text: label }),
      h('span', { class: 'v' }, value, unit ? h('span', { class: 'u', text: unit }) : null),
      sub ? h('span', { class: 'sub', text: sub }) : null,
      spark);
  }

  // ---------- rules: list in the tab, the builder in a dialog ----------
  function ruleList(filterFn) {
    const rules = [...ctx.store.state.rules.values()].filter(filterFn);
    if (!rules.length) return h('p', { class: 'hint', dataset: { key: 'norules' }, text: t('rule.none') });
    return h('ul', { class: 'rule-list', dataset: { key: 'rules' } }, rules.map((r) => h('li', { class: ['rule-item', r.state === 'triggered' && 'triggered'], dataset: { key: `rule:${r.id}` } },
      h('span', { class: 'shape', 'aria-hidden': 'true', text: r.state === 'triggered' ? '▲' : r.state === 'ok' ? '✓' : '?' }),
      h('span', { class: 'name', text: r.name || r.id }),
      h('button', { type: 'button', class: 'ghost icon', text: '×', title: t('rule.remove', r.name || r.id), 'aria-label': t('rule.remove', r.name || r.id), onclick: async () => {
        try { await ctx.rpc.call('rule.remove', { rule_id: r.id }); ctx.refresh.rules(); } catch (err) { ctx.toaster.error(err); }
      } }),
      h('span', { class: 'state', text: t(`rule.state.${r.state || 'unknown'}`) }))));
  }

  function ruleSentence(scope, metrics, onDone) {
    const key = scope.context_id || scope.device_id;
    const agg = h('select', { 'aria-label': t('rule.aggregate'), dataset: { fk: `rule-agg:${key}` } }, ['avg', 'last', 'min', 'max'].map((a) => h('option', { value: a, text: t(`rule.agg.${a}`) })));
    const metric = h('select', { 'aria-label': t('rule.metric'), dataset: { fk: `rule-metric:${key}` } }, metrics.map((m) => h('option', { value: m, text: m })));
    const win = h('input', { type: 'number', min: '0', max: '1440', step: '1', value: '5', 'aria-label': t('rule.window'), dataset: { fk: `rule-win:${key}` } });
    const op = h('select', { 'aria-label': t('rule.op'), dataset: { fk: `rule-op:${key}` } }, [['gt', 'above'], ['lt', 'below'], ['ge', 'at_least'], ['le', 'at_most'], ['eq', 'equal'], ['ne', 'not_equal']]
      .map(([v, k]) => h('option', { value: v, text: t(`rule.op.${k}`) })));
    const value = h('input', { type: 'text', size: 5, required: true, value: '', placeholder: t('rule.value_placeholder'), 'aria-label': t('rule.value'), dataset: { fk: `rule-value:${key}` } });
    const hold = h('input', { type: 'number', min: '0', max: '60', step: '1', value: '1', 'aria-label': t('rule.hold'), dataset: { fk: `rule-hold:${key}` } });
    const error = h('p', { class: 'error', role: 'alert' });
    // One sentence, with the blanks in reading order (translations reorder whole sentences, so the words between the
    // blanks come from separate keys).
    const form = h('form', { class: 'task-body', dataset: { fk: `rule-form:${key}` }, onsubmit: async (ev) => {
      ev.preventDefault();
      if (!String(value.value).trim()) { error.textContent = t('rule.need_value'); value.focus(); return; }
      const opText = op.selectedOptions?.[0]?.textContent || op.value;
      const rule = buildRule({
        id: slug(`${key}-${metric.value}-${op.value}-${value.value}`),
        name: `${metric.value} ${opText} ${value.value}`.trim().slice(0, 60),
        scope, aggregate: agg.value, metric: metric.value, windowMin: win.value, op: op.value, value: value.value, holdMin: hold.value,
      });
      try {
        await ctx.approvals.act('rule.create', { rule });
        ctx.toaster.toast({ title: t('rule.created') });
        ctx.refresh.rules();
        onDone();
      } catch (err) {
        error.textContent = `${err?.message || ''} ${err?.hint || ''}`.trim() || t('error.generic.title');
      }
    } },
    h('div', { class: 'rule-sentence' },
      h('span', { text: t('rule.when') }), agg, metric, h('span', { text: t('rule.over') }), win, h('span', { text: t('rule.min_is') }),
      op, value, h('span', { text: t('rule.for') }), hold, h('span', { text: t('rule.min_tell') })),
    error,
    h('div', { class: 'actions' }, h('button', { type: 'button', text: t('common.cancel'), onclick: () => onDone() }), h('button', { type: 'submit', class: 'primary', dataset: { fk: `rule-create:${key}` }, text: t('rule.create') })));
    return { form, first: agg };
  }

  /** "New rule…": the sentence builder in a small dialog. */
  function newRule(subject = null) {
    const sel = subject || ctx.store.state.selection;
    if (!sel) return null;
    const st = ctx.store.state;
    const scope = sel.kind === 'device' ? { device_id: sel.id } : { context_id: sel.id };
    const metrics = sel.kind === 'device'
      ? (st.devices.get(sel.id)?.metrics || []).filter((m) => m.kind === 'number').map((m) => m.key)
      : [...new Set((st.summaries.get(sel.id)?.metrics || []).map((m) => m.metric))];
    const name = sel.kind === 'device' ? (st.devices.get(sel.id)?.name || sel.id) : (st.contexts.get(sel.id)?.name || sel.id);
    const dlg = ctx.el('dlg-task');
    clear(dlg);
    const head = h('div', { class: 'dlg-head task-head' }, h('h2', { id: 'task-title', text: t('rule.new_title', name) }), closeX(ctx, dlg));
    if (!metrics.length) {
      dlg.append(head, h('div', { class: 'task-body' }, h('p', { text: t('rule.no_metrics') }), h('div', { class: 'actions' }, h('button', { type: 'button', text: t('common.close'), onclick: () => dlg.close() }))));
      showDialog(ctx, dlg, { backdrop: false });
      return dlg;
    }
    const { form, first } = ruleSentence(scope, metrics, () => dlg.close());
    dlg.append(head, form);
    showDialog(ctx, dlg, { backdrop: false });
    first.focus();
    return dlg;
  }

  // ---------- device ----------
  function connectionWords(device) {
    const tr = device.transport || {};
    if (device.simulated) return t('status.simulated');
    if (tr.type === 'serial') return `${t('transport.serial')} · ${tr.port}`;
    if (tr.type === 'tcp') return `${t('transport.tcp')}${tr.peer ? ' · ' + tr.peer : ''}`;
    if (tr.type === 'ssh') return `${t('transport.ssh')} · ${tr.target}`;
    return tr.type || '—';
  }

  function deviceView(device) {
    const st = ctx.store.state;
    const status = statusOf(device);
    const latest = st.latest.get(device.id) || new Map();
    const now = Date.now();
    const rules = [...st.rules.values()];
    const attention = deviceAttention(device, rules);
    const tr = device.transport || {};
    const badge = transportBadge(device);
    const seen = status === 'offline' ? t('device.last_seen', ago(device.last_seen, now, t)) : device.last_seen ? ago(device.last_seen, now, t) : t('device.never_seen');
    // A real board's connection (11-studio-ia.md § 9): the same shape and word as its top-bar chip.
    const conn = deviceConnection(st, device, now);
    const out = [];
    const ruleMark = attention.reasons[0] === 'rule';
    out.push(h('div', { class: 'insp-head', dataset: { key: 'head' } },
      h('span', { class: ['shape', `status-${status}`, ruleMark && 'bad', !ruleMark && conn && 'conn', !ruleMark && conn && `tone-${conn.tone}`, !ruleMark && conn?.pulse && 'pulse'], 'aria-hidden': 'true', text: ruleMark ? '▲' : conn ? conn.glyph : STATUS_SHAPES[status] }),
      h('h2', { id: 'insp-title', tabindex: '-1', text: device.name || device.id }),
      kebab('device', [
        { id: 'rename', label: t('insp.rename'), icon: 'edit', onclick: () => rename(device) },
        ctx.devmgr ? { id: 'settings', label: t('dm.settings_item'), icon: 'gear', key: 'D', onclick: () => ctx.devmgr.show({ device: device.id, tab: 'settings' }) } : null,
        { id: 'place', label: device.position ? t('insp.move') : t('insp.place'), icon: 'pin', key: 'P', onclick: () => ctx.mapActions.place() },
        device.position ? { id: 'fly', label: t('insp.fly'), icon: 'target', key: 'F', onclick: () => ctx.fly() } : null,
        tr.type === 'serial' ? { id: 'serial', label: t('insp.open_serial'), icon: 'serial', onclick: () => ctx.drawer.open('serial', { port: tr.port }) } : null,
        !device.simulated ? { id: 'flash', label: t('insp.flash'), icon: 'flash', onclick: () => ctx.drawer.open('sketch', { deviceId: device.id }) } : null,
      ]),
      closeBtn()));
    out.push(h('div', { class: 'insp-sub', dataset: { key: 'sub' } },
      // A real board's state word is its connection (the same word as its top-bar chip); others say their status.
      conn && conn.state !== 'offline'
        ? h('span', { class: ['state', 'conn-word', `tone-${conn.tone}`], dataset: { key: 'conn' }, text: t(`board.state.${conn.state}`) })
        : h('span', { class: ['state', `status-${status}`], text: t(`status.${status}`) }),
      h('span', { 'aria-hidden': 'true', text: '·' }), h('span', { text: seen }),
      badge ? h('span', { class: 'badge', title: connectionWords(device), text: t(`side.badge.${badge}`) }) : null));
    // When the board is there but not answering (or cannot be reached), say why and offer the next step.
    if (conn && ['silent', 'printing', 'busy', 'denied', 'plugged', 'unplugged', 'restarting'].includes(conn.state)) {
      const a = ctx.boards?.act;
      const btn = (key, fn) => h('button', { type: 'button', class: 'small', dataset: { fk: `conn:${key}` }, text: t(`board.menu.${key}`), onclick: () => fn(conn) });
      out.push(h('div', { class: ['conn-banner', `tone-${conn.tone}`], role: conn.state === 'silent' ? 'alert' : 'status', dataset: { key: 'conn-banner' } },
        h('span', { text: t(`board.why.${conn.state}`, device.name || device.id, conn.portName || conn.port) }),
        a ? h('span', { class: 'acts' },
          conn.state === 'plugged' ? btn('connect', a.reconnect) : null,
          conn.state === 'silent' || conn.state === 'printing' ? btn('monitor', a.monitor) : null,
          conn.state === 'silent' ? btn('restart', a.restart) : null,
          conn.state === 'silent' ? btn('reconnect', a.reconnect) : null) : null));
    }
    const connSays = conn && ['silent', 'printing', 'busy', 'denied', 'plugged', 'unplugged', 'restarting'].includes(conn.state);
    // The connection banner already says why an offline board is offline; the other reasons still show.
    const reasons = connSays ? attention.reasons.filter((x) => x !== 'offline') : attention.reasons;
    if (attention.flag && reasons.length) {
      const r = reasons[0];
      out.push(h('p', { class: ['insp-banner', r], role: r === 'rule' ? 'alert' : 'status', dataset: { key: 'banner' } },
        reasons.map((x) => t(`side.attn.${x}`, ago(device.last_seen, now, t))).join(' · ')));
    }
    // Now: the latest values, each with its 10-minute line when it is a number.
    const mine = sparks.get(device.id) || new Map();
    const tiles = (device.metrics || []).map((m) => {
      const sample = latest.get(m.key);
      const v = sample ? formatValue(sample.value, null) : '—';
      return tile(m.key, m.label || m.key, v, sample && m.unit ? m.unit : '', m.kind === 'number' ? mine.get(m.key) : null, null);
    });
    out.push(h('section', { class: 'insp-block', dataset: { key: 'now' }, 'aria-labelledby': 'now-title' },
      h('h3', { class: 'block-title', id: 'now-title' }, h('span', { text: t('insp.now') }), device.last_seen && status !== 'never_seen' ? h('span', { class: 'muted', text: '' }) : null),
      tiles.length ? h('div', { class: 'now' }, tiles) : h('p', { class: 'hint', text: t('insp.no_metrics') }),
      device.position ? null : h('p', { class: 'place-note', dataset: { key: 'place-note' } }, h('span', { text: t('insp.not_placed_short') }),
        h('button', { type: 'button', class: 'small', 'aria-keyshortcuts': 'P', dataset: { fk: 'insp-place' }, onclick: () => ctx.mapActions.place() }, icon(s, 'pin'), h('span', { text: t('insp.place') })))));
    const strip = commands.strip(device);
    if (strip) out.push(strip);

    const devRules = rules.filter((r) => r.scope?.device_id === device.id);
    const inCtx = ctx.membership ? ctx.membership.contextsOf(device.id) : [];
    out.push(tabBar('device', DEVICE_TABS, { commands: (device.commands || []).length, rules: devRules.length, contexts: inCtx.length }, { rules: devRules.some((r) => r.state === 'triggered') }));
    out.push(panel('device', deviceTabBody(device, tabs.device)));
    out.push(danger('device', [
      device.position ? { id: 'unplace', label: t('insp.unplace'), icon: 'pin', onclick: () => ctx.mapActions.unplace(device) } : null,
      { id: 'remove', label: t('insp.remove'), icon: 'trash', destructive: true, note: t('insp.remove_note'), onclick: () => removeDevice(device) },
    ]));
    return out;
  }

  /** The body of one device tab (Commands · Rules · Contexts · Details); the device manager's detail pane uses it too. */
  function deviceTabBody(device, tab, cmds = commands) {
    if (tab === 'commands') return cmds.list(device);
    if (tab === 'rules') {
      return [ruleList((r) => r.scope?.device_id === device.id),
        h('div', { class: 'panel-actions' }, h('button', { type: 'button', dataset: { fk: 'new-rule' }, onclick: () => newRule({ kind: 'device', id: device.id }) }, icon(s, 'rule'), h('span', { text: t('rule.new') })))];
    }
    if (tab === 'contexts') return ctx.membership ? ctx.membership.deviceContextsSection(device) : [];
    const pos = device.position ? `${device.position.lat.toFixed(5)}, ${device.position.lon.toFixed(5)} · ${t('insp.height_short', formatValue(device.position.height_m ?? 0, 'm'))}` : t('insp.not_placed_short');
    const kv = [
      ['insp.id', device.id], ['insp.kind', device.kind], ['insp.board', device.board || t('insp.board_unknown')],
      ['insp.transport', connectionWords(device)],
      ['insp.firmware', device.firmware ? `${device.firmware.name} ${device.firmware.ver}${device.firmware.build ? ' · ' + device.firmware.build : ''}` : '—'],
      ['insp.position', pos], ['insp.tags', (device.tags || []).join(', ') || '—'],
    ];
    return [
      h('dl', { class: 'kv', dataset: { key: 'kv' } }, kv.flatMap(([k, v]) => [h('dt', { text: t(k) }), h('dd', { text: String(v) })])),
      device.position ? h('p', { class: 'hint', dataset: { key: 'height-hint' }, text: t('insp.height_keys') }) : null,
      h('div', { class: 'notes-box', dataset: { key: 'notes' } },
        h('h3', { class: 'block-title' }, h('span', { text: t('insp.notes') }), h('button', { type: 'button', class: 'small tertiary', dataset: { fk: 'notes-edit' }, onclick: () => editNotes(device) }, icon(s, 'edit'), h('span', { text: t('insp.notes_edit') }))),
        h('p', { class: device.notes ? '' : 'hint', text: device.notes || t('insp.notes_none') })),
    ];
  }

  async function rename(device) {
    const r = await ctx.prompt({ title: t('insp.rename_title'), fields: [{ name: 'name', label: t('insp.name'), value: device.name, required: true, maxlength: 60 }], submit: t('common.save') });
    if (!r) return;
    try {
      const res = await ctx.rpc.call('device.update', { device_id: device.id, name: r.name });
      if (res?.device) ctx.store.update(['devices'], (st) => st.devices.set(res.device.id, res.device));
    } catch (err) { ctx.toaster.error(err); }
  }

  async function editNotes(device) {
    const r = await ctx.prompt({ title: t('insp.notes_title', device.name || device.id), fields: [{ name: 'notes', label: t('insp.notes'), type: 'textarea', value: device.notes || '', maxlength: 2000 }], submit: t('common.save') });
    if (!r) return;
    try {
      const res = await ctx.rpc.call('device.update', { device_id: device.id, notes: r.notes });
      if (res?.device) ctx.store.update(['devices'], (st) => st.devices.set(res.device.id, res.device));
    } catch (err) { ctx.toaster.error(err); }
  }

  /** Remove (history too) or, with keepHistory, Forget (the registration and key go, the history stays). */
  async function removeDevice(device, { keepHistory = false } = {}) {
    const name = device.name || device.id;
    const ok = await ctx.prompt(keepHistory
      ? { title: t('dm.forget_title', name), intro: t('dm.forget_body'), fields: [], submit: t('dm.forget'), danger: true }
      : { title: t('insp.remove_title', name), intro: device.simulated ? t('insp.remove_body_sim') : t('insp.remove_body'), fields: [], submit: t('insp.remove'), danger: true });
    if (!ok) return false;
    const keep = keepHistory ? { keep_history: true } : {};
    try {
      if (device.simulated) await ctx.approvals.act('sim.remove', { sim_id: device.id, ...keep });
      else await ctx.approvals.act('device.remove', { device_id: device.id, ...keep });
      ctx.store.update(['devices', 'selection'], (st) => { st.devices.delete(device.id); if (st.selection?.kind === 'device' && st.selection.id === device.id) st.selection = null; });
      ctx.toaster.toast({ title: t(keepHistory ? 'dm.forgotten' : 'insp.removed', name) });
      return true;
    } catch (err) { ctx.toaster.error(err); return false; }
  }

  // ---------- context ----------
  function contextView(c) {
    const st = ctx.store.state;
    const rules = [...st.rules.values()].filter((r) => r.scope?.context_id === c.id);
    const triggered = rules.some((r) => r.state === 'triggered');
    const sm = st.summaries.get(c.id) || null;
    const members = ctx.membership ? ctx.membership.membersOf(c.id) : [];
    const out = [];
    out.push(h('div', { class: ['insp-head', `tone-${c.tone || 1}`], dataset: { key: 'head' } },
      h('span', { class: ['shape', triggered ? 'bad' : 'tone'], 'aria-hidden': 'true', text: triggered ? '▲' : '■' }),
      h('h2', { id: 'insp-title', tabindex: '-1', text: c.name || c.id }),
      kebab('context', [
        { id: 'rename', label: t('insp.rename'), icon: 'edit', onclick: () => renameContext(c) },
        { id: 'fly', label: t('insp.fly'), icon: 'target', key: 'F', onclick: () => ctx.fly() },
      ]),
      closeBtn()));
    out.push(h('div', { class: 'insp-sub', dataset: { key: 'sub' } },
      h('span', { class: triggered ? 'bad' : '', text: triggered ? t('context.triggered') : t('context.word') }),
      h('span', { 'aria-hidden': 'true', text: '·' }),
      h('span', { text: sm ? t('context.online', sm.devices?.online ?? 0, sm.devices?.total ?? 0) : t('side.members', members.length) })));
    if (c.description) out.push(h('p', { class: 'insp-block hint', dataset: { key: 'desc' }, text: c.description }));
    const tiles = (sm?.metrics || []).slice(0, 8).map((m) => {
      const v = m.avg ?? (typeof m.last === 'object' && m.last ? m.last.value : m.last);
      const range = m.min !== null && m.min !== undefined && m.max !== null && m.max !== undefined ? t('context.range', formatValue(m.min, null), formatValue(m.max, m.unit)) : '';
      return tile(m.metric, m.avg !== null && m.avg !== undefined ? t('context.avg_of', m.metric) : m.metric, v === null || v === undefined ? '—' : formatValue(v, null), m.unit || '', null, range);
    });
    out.push(h('section', { class: 'insp-block', dataset: { key: 'now' }, 'aria-labelledby': 'now-title' },
      h('h3', { class: 'block-title', id: 'now-title' }, h('span', { text: t('context.now') })),
      tiles.length ? h('div', { class: 'now' }, tiles) : h('p', { class: 'hint', text: members.length ? t('context.no_figures') : t('members.empty') })));
    out.push(h('section', { class: 'insp-block', dataset: { key: 'strip' }, 'aria-label': t('pa.title') },
      h('div', { class: 'actions-strip' },
        h('button', { type: 'button', class: 'primary', id: 'members-add', dataset: { fk: 'members-add' }, onclick: () => ctx.membership?.openPicker(c.id) }, icon(s, 'plus'), h('span', { text: t('members.add') })),
        h('button', { type: 'button', dataset: { fk: 'ctx-fly' }, 'aria-keyshortcuts': 'F', onclick: () => ctx.fly() }, icon(s, 'target'), h('span', { text: t('insp.fly') })),
        h('button', { type: 'button', dataset: { fk: 'ctx-new-rule' }, onclick: () => newRule() }, icon(s, 'rule'), h('span', { text: t('rule.new') })))));
    out.push(tabBar('context', CONTEXT_TABS, { devices: members.length, rules: rules.length }, { rules: triggered }));
    const tab = tabs.context;
    if (tab === 'devices') out.push(panel('context', ctx.membership ? ctx.membership.membersSection(c) : []));
    else if (tab === 'rules') {
      out.push(panel('context', [ruleList((r) => r.scope?.context_id === c.id),
        h('div', { class: 'panel-actions' }, h('button', { type: 'button', dataset: { fk: 'new-rule' }, onclick: () => newRule() }, icon(s, 'rule'), h('span', { text: t('rule.new') })))]));
    } else out.push(panel('context', appearance(c)));
    out.push(danger('context', [{ id: 'remove', label: t('context.remove'), icon: 'trash', destructive: true, note: t('context.remove_note'), onclick: () => removeContext(c) }]));
    return out;
  }

  function appearance(c) {
    const update = async (patch) => {
      try {
        const r = await ctx.rpc.call('context.update', { context_id: c.id, ...patch });
        if (r?.context) ctx.store.update(['contexts'], (st) => st.contexts.set(c.id, r.context));
        else ctx.refresh.contexts();
      } catch (err) { ctx.toaster.error(err); }
    };
    const heightFk = `ctx-height:${c.id}`;
    return [
      h('div', { class: 'field', dataset: { key: 'tone' } }, h('span', { class: 'block-title', id: 'tone-label', text: t('context.colour') }),
        h('div', { class: 'tone-pick', role: 'radiogroup', 'aria-labelledby': 'tone-label' }, [1, 2, 3, 4, 5, 6].map((n) => h('button', {
          type: 'button', role: 'radio', class: `tone-${n}`, 'aria-checked': String((c.tone || 1) === n), 'aria-label': t('context.colour_n', n), dataset: { fk: `tone:${n}` },
          onclick: () => update({ tone: n }) }, h('span', { 'aria-hidden': 'true' }))))),
      h('form', { class: 'field', dataset: { key: 'height' }, onsubmit: (ev) => {
        ev.preventDefault();
        const v = (ev.currentTarget || ev.target).querySelector(`[data-fk="${heightFk}"]`)?.value;
        update({ height_m: v === '' ? null : Math.max(0, Math.min(1000, Number(v))) });
      } },
      h('label', { for: 'ctx-height', text: t('context.height') }),
      h('div', { class: 'field-inline' },
        h('input', { type: 'number', id: 'ctx-height', min: '0', max: '1000', step: '0.5', value: c.height_m ?? '', placeholder: t('context.height_flat'), dataset: { fk: heightFk } }),
        h('span', { class: 'muted', text: 'm' }), h('button', { type: 'submit', class: 'small', text: t('common.save') })),
      h('span', { class: 'hint', text: t('context.height_hint') })),
      h('label', { class: 'check-row', dataset: { key: 'auto' } },
        h('input', { type: 'checkbox', checked: c.auto_include !== false, dataset: { fk: `ctx-auto:${c.id}`, live: '1' }, onchange: (ev) => update({ auto_include: !!ev.target.checked }) }),
        h('span', { text: t('context.auto_include') })),
    ];
  }

  async function renameContext(c) {
    const r = await ctx.prompt({ title: t('context.rename_title'), fields: [{ name: 'name', label: t('context.name'), value: c.name, required: true, maxlength: 60 }], submit: t('common.save') });
    if (!r) return;
    try {
      const res = await ctx.rpc.call('context.update', { context_id: c.id, name: r.name });
      if (res?.context) ctx.store.update(['contexts'], (st) => st.contexts.set(c.id, res.context));
    } catch (err) { ctx.toaster.error(err); }
  }

  async function removeContext(c) {
    const ok = await ctx.prompt({ title: t('context.remove_title', c.name || c.id), intro: t('context.remove_body'), fields: [], submit: t('context.remove'), danger: true });
    if (!ok) return;
    try {
      await ctx.approvals.act('context.remove', { context_id: c.id });
      ctx.store.update(['contexts', 'selection'], (st) => { st.contexts.delete(c.id); st.selection = null; });
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  let shownKey = null;
  function render() {
    const sel = ctx.store.state.selection;
    const d = sel?.kind === 'device' ? ctx.store.state.devices.get(sel.id) : null;
    const c = sel?.kind === 'context' ? ctx.store.state.contexts.get(sel.id) : null;
    const key = d ? `device:${d.id}` : c ? `context:${c.id}` : null;
    // Another subject starts from the top with fresh controls; the same subject is patched in place.
    if (key !== shownKey) { clear(root); root.scrollTop = 0; shownKey = key; }
    root.dataset.subject = key || '';
    root.setAttribute('aria-label', d ? t('insp.label_device', d.name || d.id) : c ? t('insp.label_context', c.name || c.id) : t('insp.label'));
    rerender(root, () => (d ? deviceView(d) : c ? contextView(c) : []), root);
  }
  const renderSoon = throttle(render, 1000, ctx.win || globalThis);

  let lastSel = null;
  ctx.store.subscribe((changes, st) => {
    const sel = st.selection;
    const key = sel ? `${sel.kind}:${sel.id}` : null;
    if (changes.includes('selection') && key !== lastSel) {
      lastSel = key;
      if (sel?.kind === 'device' && st.devices.get(sel.id)) loadSparks(st.devices.get(sel.id));
      if (sel?.kind === 'context') loadContext(sel.id);
      render();
      return;
    }
    if (changes.some((x) => ['devices', 'rules', 'contexts', 'members', 'lang', 'ports'].includes(x))) render();
    else if (changes.some((x) => ['telemetry', 'summaries'].includes(x))) renderSoon();
    // A real board's own serial lines move its connection state (connecting → online or silent).
    else if (sel?.kind === 'device' && changes.some((x) => typeof x === 'string' && x.startsWith('serial:'))) renderSoon();
  });
  // Time alone moves a board from connecting to silent: look again every few seconds while a real one is shown.
  const tick = setInterval(() => { const sel = ctx.store.state.selection; if (sel?.kind === 'device' && !ctx.store.state.devices.get(sel.id)?.simulated) render(); }, 3000);
  tick?.unref?.();
  render();
  const api = {
    render, setTab, newRule,
    /** For the device manager: the body of a device tab, with the manager's own command status (`cmds`). */
    deviceTab: (device, tab, cmds) => deviceTabBody(device, tab, cmds),
    removeDevice: (device, opts) => removeDevice(device, opts),
    tab: () => tabs[ctx.store.state.selection?.kind === 'context' ? 'context' : 'device'],
    focus: () => { const hd = root.querySelector('#insp-title'); hd?.focus?.({ preventScroll: true }); },
  };
  ctx.inspector = api;
  return api;
}
