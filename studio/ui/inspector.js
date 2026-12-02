// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The inspector: what the selected device or context is doing right now (05-ux.md § Studio).
// Device: name and state, values, a 10-minute sparkline, its commands (ui/commands.js), where it is on the map, the
// contexts it is in, then Rules and Details folded, and the rarely used actions under More.
// Context: name and state, its figures, its devices (with "Add devices…" and remove), Rules folded, Fly to it, and
// Remove under More.
// Repaints patch the DOM in place (lib/dom.js), so the scroll position, focus, typed values and open sections stay.

import { throttle } from '../lib/kinds.js';
import { rerender } from '../lib/dom.js';
import { ago, buildRule, formatValue, slug, sparkline, statusOf, STATUS_SHAPES } from '../lib/models.js';
import { createCommands } from './commands.js';

const SPARK_W = 260;
const SPARK_H = 40;

export function mountInspector(ctx) {
  const { h, s, clear, t } = ctx;
  const root = ctx.el('inspector');
  let spark = { key: null, points: [], metric: null, unit: null };
  let contextDetail = null;
  const commands = createCommands(ctx, () => render());

  function emptyView() {
    return [h('div', { class: 'empty insp-empty', dataset: { key: 'empty' } },
      h('p', { class: 'insp-empty-title', text: t('insp.nothing') }),
      h('p', { class: 'hint', text: t('insp.nothing_hint') }),
      h('ul', { class: 'insp-keys' },
        h('li', {}, h('kbd', { text: '↑ ↓' }), h('span', { text: t('keys.move') })),
        h('li', {}, h('kbd', { text: 'F' }), h('span', { text: t('keys.fly') })),
        h('li', {}, h('kbd', { text: '?' }), h('span', { text: t('keys.shortcuts') }))))];
  }

  async function loadSpark(device) {
    const metric = device.metrics?.find((m) => m.kind === 'number');
    if (!metric) { spark = { key: device.id, points: [], metric: null }; return; }
    try {
      const r = await ctx.rpc.call('telemetry.query', { device_id: device.id, metric: metric.key, last_s: 600, bucket_s: 15, aggregate: 'avg' });
      spark = { key: device.id, points: (r.points || []).filter((p) => typeof p.value === 'number'), metric: metric.key, unit: r.unit ?? metric.unit ?? null };
    } catch {
      spark = { key: device.id, points: [], metric: metric.key, unit: metric.unit ?? null };
    }
    render();
  }

  async function loadContext(id) {
    try {
      const summary = await ctx.rpc.call('context.summary', { context_id: id, window_s: 300 });
      contextDetail = { id, summary };
      ctx.store.update(['summaries'], (st) => st.summaries.set(id, summary));
    } catch (err) {
      contextDetail = { id, error: err };
    }
    ctx.membership?.load(id);
    render();
  }

  function ruleSentence(scope, metrics) {
    if (!metrics.length) return null;
    const key = scope.context_id || scope.device_id;
    const agg = h('select', { 'aria-label': t('rule.aggregate'), dataset: { fk: `rule-agg:${key}` } }, ['avg', 'last', 'min', 'max'].map((a) => h('option', { value: a, text: t(`rule.agg.${a}`) })));
    const metric = h('select', { 'aria-label': t('rule.metric'), dataset: { fk: `rule-metric:${key}` } }, metrics.map((m) => h('option', { value: m, text: m })));
    const win = h('input', { type: 'number', min: '0', max: '1440', step: '1', value: '5', 'aria-label': t('rule.window'), dataset: { fk: `rule-win:${key}` } });
    const op = h('select', { 'aria-label': t('rule.op'), dataset: { fk: `rule-op:${key}` } }, [['gt', 'above'], ['lt', 'below'], ['ge', 'at_least'], ['le', 'at_most'], ['eq', 'equal'], ['ne', 'not_equal']]
      .map(([v, k]) => h('option', { value: v, text: t(`rule.op.${k}`) })));
    const value = h('input', { type: 'text', size: 5, required: true, value: '', 'aria-label': t('rule.value'), dataset: { fk: `rule-value:${key}` } });
    const hold = h('input', { type: 'number', min: '0', max: '60', step: '1', value: '1', 'aria-label': t('rule.hold'), dataset: { fk: `rule-hold:${key}` } });
    // One sentence, with the blanks in reading order (translations reorder whole sentences, so the words between
    // the blanks come from separate keys). Values are read from the live form at submit time (it may be an older node).
    return h('form', { class: 'rule-sentence', dataset: { fk: `rule-form:${key}` }, onsubmit: async (ev) => {
      ev.preventDefault();
      const f = ev.currentTarget || ev.target;
      const get = (k) => f.querySelector(`[data-fk="${k}:${key}"]`);
      const opEl = get('rule-op');
      const opText = opEl.selectedOptions?.[0]?.textContent || opEl.value;
      const rule = buildRule({
        id: slug(`${key}-${get('rule-metric').value}-${opEl.value}-${get('rule-value').value}`),
        name: `${get('rule-metric').value} ${opText} ${get('rule-value').value}`.trim().slice(0, 60),
        scope, aggregate: get('rule-agg').value, metric: get('rule-metric').value, windowMin: get('rule-win').value, op: opEl.value, value: get('rule-value').value, holdMin: get('rule-hold').value,
      });
      try {
        await ctx.approvals.act('rule.create', { rule });
        ctx.toaster.toast({ title: t('rule.created') });
        ctx.refresh.rules();
      } catch (err) {
        ctx.toaster.error(err);
      }
    } },
    h('span', { text: t('rule.when') }), agg, metric, h('span', { text: t('rule.over') }), win, h('span', { text: t('rule.min_is') }),
    op, value, h('span', { text: t('rule.for') }), hold, h('span', { text: t('rule.min_tell') }),
    h('div', { class: 'rule-actions' }, h('button', { type: 'submit', text: t('rule.create') })));
  }

  function rulesBlock(filterFn, scope, metrics) {
    const rules = [...ctx.store.state.rules.values()].filter(filterFn);
    const triggered = rules.some((r) => r.state === 'triggered');
    return h('details', { class: ['insp-fold', triggered && 'bad'], dataset: { fk: 'fold:rules' }, open: triggered },
      h('summary', { dataset: { fk: 'fold:rules:summary' }, text: rules.length ? t('insp.rules_n', rules.length) : t('insp.rules') }),
      rules.length
        ? h('ul', { class: 'rows' }, rules.map((r) => h('li', { class: 'row', dataset: { key: `rule:${r.id}` } },
          h('span', { class: 'shape', 'aria-hidden': 'true', text: r.state === 'triggered' ? '▲' : r.state === 'ok' ? '✓' : '?' }),
          h('span', { class: 'name', text: r.name || r.id }),
          h('button', { type: 'button', class: 'ghost icon', text: '×', title: t('rule.remove', r.name || r.id), 'aria-label': t('rule.remove', r.name || r.id), onclick: async () => {
            try { await ctx.rpc.call('rule.remove', { rule_id: r.id }); ctx.refresh.rules(); } catch (err) { ctx.toaster.error(err); }
          } }),
          h('span', { class: 'sub', text: t(`rule.state.${r.state || 'unknown'}`) }))))
        : h('p', { class: 'hint', text: t('rule.none') }),
      ruleSentence(scope, metrics));
  }

  /** A "More" menu: rarely used actions, out of the way. items: [{label, onclick, danger}] */
  function moreMenu(key, items) {
    const list = items.filter(Boolean);
    if (!list.length) return null;
    return h('details', { class: 'menu insp-more', dataset: { fk: `more:${key}`, menu: 'insp' } },
      h('summary', { class: 'small', dataset: { fk: `more:${key}:summary` }, 'aria-label': t('insp.more_label'), text: t('insp.more') }),
      h('div', { class: 'menu-body', role: 'menu' }, list.map((x) => h('button', { type: 'button', role: 'menuitem', class: x.danger ? 'danger' : '', text: x.label, dataset: { fk: `more-item:${x.label}` },
        onclick: (ev) => { ev.currentTarget?.closest?.('details')?.removeAttribute?.('open'); x.onclick(); } }))));
  }

  function deviceView(device) {
    const st = ctx.store.state;
    const status = statusOf(device);
    const latest = st.latest.get(device.id) || new Map();
    const now = Date.now();
    const seen = status === 'offline' ? t('device.last_seen', ago(device.last_seen, now, t)) : device.last_seen ? ago(device.last_seen, now, t) : t('device.never_seen');
    const out = [];
    const tr = device.transport || {};
    out.push(h('div', { class: 'insp-head', dataset: { key: 'head' } },
      h('h2', { text: device.name || device.id }),
      moreMenu('device', [
        { label: t('insp.rename'), onclick: () => rename(device) },
        device.position ? { label: t('insp.unplace'), onclick: () => ctx.mapActions.unplace(device) } : null,
        tr.type === 'serial' ? { label: t('insp.open_serial'), onclick: () => ctx.drawer.open('serial', { port: tr.port }) } : null,
        !device.simulated ? { label: t('insp.flash'), onclick: () => ctx.drawer.open('sketch', { deviceId: device.id }) } : null,
      ])));
    out.push(h('div', { class: ['state', `status-${status}`], dataset: { key: 'state' } }, `${STATUS_SHAPES[status]} ${t(`status.${status}`)} · ${seen}`));
    if ((device.metrics || []).length) {
      out.push(h('dl', { class: 'metrics', dataset: { key: 'metrics' } }, (device.metrics || []).flatMap((m) => {
        const sample = latest.get(m.key);
        return [h('dt', { text: m.label || m.key }), h('dd', { text: sample ? formatValue(sample.value, m.unit) : '—' })];
      })));
    } else out.push(h('p', { class: 'hint', dataset: { key: 'nometrics' }, text: t('insp.no_metrics') }));

    if (spark.key === device.id && spark.metric) {
      const line = sparkline(spark.points, SPARK_W, SPARK_H);
      // No values yet: one quiet line instead of an empty 40 px box.
      if (line) {
        const coords = line.split(' ');
        const last = coords[coords.length - 1].split(',');
        out.push(s('svg', { class: 'spark', 'data-key': 'spark', viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': t('insp.spark_label', spark.metric) },
          s('polygon', { class: 'area', points: `0,${SPARK_H} ${line} ${last[0]},${SPARK_H}` }),
          s('polyline', { points: line })));
        out.push(h('div', { class: 'spark-cap', dataset: { key: 'spark-cap' }, text: t('insp.spark', spark.metric) }));
      } else {
        out.push(h('div', { class: 'spark-cap spark-none', dataset: { key: 'spark-cap' }, text: t('insp.spark_empty', spark.metric) }));
      }
    }

    out.push(commands.section(device));

    out.push(h('section', { class: 'insp-section', dataset: { key: 'map' }, 'aria-labelledby': 'insp-map-title' },
      h('h3', { class: 'section-title', id: 'insp-map-title', text: t('insp.map') }),
      h('div', { class: 'cmds' },
        h('button', { type: 'button', 'aria-keyshortcuts': 'P', dataset: { fk: 'insp-place' }, text: device.position ? t('insp.move') : t('insp.place'), onclick: () => ctx.mapActions.place() }),
        device.position ? h('button', { type: 'button', 'aria-keyshortcuts': 'F', dataset: { fk: 'insp-fly' }, text: t('insp.fly'), onclick: () => ctx.fly() }) : null),
      h('p', { class: 'hint', text: device.position ? t('insp.height', formatValue(device.position.height_m ?? 0, 'm')) : t('insp.not_placed') })));

    if (ctx.membership) out.push(ctx.membership.deviceContextsSection(device));

    const numeric = (device.metrics || []).filter((m) => m.kind === 'number').map((m) => m.key);
    out.push(rulesBlock((r) => r.scope?.device_id === device.id, { device_id: device.id }, numeric));

    const kv = [
      ['insp.id', device.id],
      ['insp.kind', device.kind],
      ['insp.board', device.board || t('insp.board_unknown')],
      ['insp.transport', tr.type === 'serial' ? `${t('transport.serial')} · ${tr.port}` : tr.type === 'tcp' ? `${t('transport.tcp')}${tr.peer ? ' · ' + tr.peer : ''}` : tr.type === 'ssh' ? `${t('transport.ssh')} · ${tr.target}` : (tr.type || '—')],
      ['insp.firmware', device.firmware ? `${device.firmware.name} ${device.firmware.ver}${device.firmware.build ? ' · ' + device.firmware.build : ''}` : '—'],
      ['insp.tags', (device.tags || []).join(', ') || '—'],
    ];
    out.push(h('details', { class: 'insp-fold', dataset: { fk: 'fold:details' } },
      h('summary', { dataset: { fk: 'fold:details:summary' }, text: t('insp.details') }),
      h('dl', { class: 'kv' }, kv.flatMap(([k, v]) => [h('dt', { text: t(k) }), h('dd', { text: String(v) })]))));
    return out;
  }

  async function rename(device) {
    const r = await ctx.prompt({ title: t('insp.rename_title'), fields: [{ name: 'name', label: t('insp.name'), value: device.name, required: true, maxlength: 60 }], submit: t('common.save') });
    if (!r) return;
    try {
      const res = await ctx.rpc.call('device.update', { device_id: device.id, name: r.name });
      if (res?.device) ctx.store.update(['devices'], (st) => st.devices.set(res.device.id, res.device));
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  function contextView(c) {
    const st = ctx.store.state;
    const triggered = [...st.rules.values()].some((r) => r.scope?.context_id === c.id && r.state === 'triggered');
    const out = [];
    out.push(h('div', { class: 'insp-head', dataset: { key: 'head' } },
      h('h2', { text: c.name || c.id }),
      moreMenu('context', [{ label: t('context.remove'), danger: true, onclick: () => removeContext(c) }])));
    const sm = st.summaries.get(c.id) || (contextDetail?.id === c.id ? contextDetail.summary : null);
    out.push(h('div', { class: ['state', triggered && 'bad'], dataset: { key: 'state' } },
      `${triggered ? '▲ ' + t('context.triggered') : '▣ ' + t('context.word')}${sm ? ' · ' + t('context.online', sm.devices?.online ?? 0, sm.devices?.total ?? 0) : ''}`));
    if (c.description) out.push(h('p', { dataset: { key: 'desc' }, text: c.description }));
    if (sm?.metrics?.length) {
      out.push(h('dl', { class: 'metrics', dataset: { key: 'metrics' } }, (sm.metrics || []).flatMap((m) => {
        const parts = [];
        if (m.avg !== null && m.avg !== undefined) parts.push(t('context.avg_short', formatValue(m.avg, m.unit)));
        if (m.min !== null && m.min !== undefined) parts.push(t('context.min_short', formatValue(m.min, m.unit)));
        if (m.max !== null && m.max !== undefined) parts.push(t('context.max_short', formatValue(m.max, m.unit)));
        if (!parts.length && m.last !== null && m.last !== undefined) parts.push(formatValue(typeof m.last === 'object' ? m.last.value : m.last, m.unit));
        return [h('dt', { text: m.metric }), h('dd', { text: parts.join(' · ') || '—' })];
      })));
    }
    if (ctx.membership) out.push(ctx.membership.membersSection(c));
    out.push(h('div', { class: 'cmds', dataset: { key: 'ctx-actions' } },
      h('button', { type: 'button', 'aria-keyshortcuts': 'F', dataset: { fk: 'ctx-fly' }, text: t('insp.fly'), onclick: () => ctx.fly() })));
    const metrics = [...new Set((sm?.metrics || []).map((m) => m.metric))];
    out.push(rulesBlock((r) => r.scope?.context_id === c.id, { context_id: c.id }, metrics));
    return out;
  }

  async function removeContext(c) {
    const ok = await ctx.prompt({ title: t('context.remove_title', c.name || c.id), intro: t('context.remove_body'), fields: [], submit: t('context.remove') });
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
    rerender(root, () => (d ? deviceView(d) : c ? contextView(c) : emptyView()), root);
  }
  const renderSoon = throttle(render, 1000, ctx.win || globalThis);

  let lastSel = null;
  ctx.store.subscribe((changes, st) => {
    const sel = st.selection;
    const key = sel ? `${sel.kind}:${sel.id}` : null;
    if (changes.includes('selection') && key !== lastSel) {
      lastSel = key;
      if (sel?.kind === 'device' && st.devices.get(sel.id)) loadSpark(st.devices.get(sel.id));
      if (sel?.kind === 'context') loadContext(sel.id);
      render();
      return;
    }
    if (changes.some((c) => ['devices', 'rules', 'contexts', 'members', 'lang'].includes(c))) render();
    else if (changes.some((c) => ['telemetry', 'summaries'].includes(c))) renderSoon();
  });
  render();
  return { render };
}
