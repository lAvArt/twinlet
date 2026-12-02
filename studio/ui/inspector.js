// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// The inspector: what the selected device or context is doing right now, its commands as buttons, a 10-minute
// sparkline, and a rule written as one sentence with blanks (05-ux.md § Studio).

import { ago, buildRule, coerceArgs, formatValue, slug, sparkline, statusOf, STATUS_SHAPES } from '../lib/models.js';

const SPARK_W = 260;
const SPARK_H = 40;

export function mountInspector(ctx) {
  const { h, s, clear, t } = ctx;
  const root = ctx.el('inspector');
  let spark = { key: null, points: [], metric: null, unit: null };
  let contextDetail = null;

  function empty() {
    clear(root);
    root.appendChild(h('div', { class: 'empty insp-empty' },
      h('p', { class: 'insp-empty-title', text: t('insp.nothing') }),
      h('p', { class: 'hint', text: t('insp.nothing_hint') }),
      h('ul', { class: 'insp-keys' },
        h('li', {}, h('kbd', { text: '↑ ↓' }), h('span', { text: t('keys.move') })),
        h('li', {}, h('kbd', { text: 'F' }), h('span', { text: t('keys.fly') })),
        h('li', {}, h('kbd', { text: '?' }), h('span', { text: t('keys.shortcuts') })))));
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
      const [show, summary] = await Promise.all([
        ctx.rpc.call('context.show', { context_id: id }),
        ctx.rpc.call('context.summary', { context_id: id, window_s: 300 }),
      ]);
      contextDetail = { id, show, summary };
      ctx.store.update(['summaries'], (st) => st.summaries.set(id, summary));
    } catch (err) {
      contextDetail = { id, error: err };
    }
    render();
  }

  function commandControls(device) {
    const wrap = h('div', { class: 'cmds' });
    for (const cmd of device.commands || []) {
      const label = cmd.label || cmd.name;
      const args = Object.entries(cmd.args || {});
      if (!args.length) {
        wrap.appendChild(h('button', { type: 'button', text: label, onclick: () => send(device, cmd, {}) }));
        continue;
      }
      const inputs = {};
      const form = h('form', { class: 'cmd-form', onsubmit: (ev) => {
        ev.preventDefault();
        const raw = {};
        for (const [name, el] of Object.entries(inputs)) raw[name] = el.type === 'checkbox' ? el.checked : el.value;
        try {
          send(device, cmd, coerceArgs(cmd, raw));
        } catch (bad) {
          ctx.toaster.toast({ title: t('insp.bad_arg', bad.message), kind: 'error' });
        }
      } }, h('strong', { text: label }));
      for (const [name, type] of args) {
        const id = `arg-${device.id}-${cmd.name}-${name}`;
        const input = type === 'bool'
          ? h('input', { type: 'checkbox', id })
          : h('input', { type: type === 'string' ? 'text' : 'number', step: type === 'int' ? '1' : 'any', id, required: true, size: 6 });
        inputs[name] = input;
        form.appendChild(h('label', { for: id, class: 'field-row' }, h('span', { text: name }), input));
      }
      form.appendChild(h('button', { type: 'submit', text: t('insp.send') }));
      wrap.appendChild(form);
    }
    return wrap;
  }

  async function send(device, cmd, args) {
    try {
      const r = await ctx.approvals.act('command.send', { device_id: device.id, name: cmd.name, args });
      ctx.toaster.toast({ title: r.ok ? t('insp.cmd_ok', cmd.label || cmd.name, device.name) : t('insp.cmd_failed', cmd.label || cmd.name) });
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  function ruleSentence(scope, metrics) {
    if (!metrics.length) return null;
    const agg = h('select', { 'aria-label': t('rule.aggregate') }, ['avg', 'last', 'min', 'max'].map((a) => h('option', { value: a, text: t(`rule.agg.${a}`) })));
    const metric = h('select', { 'aria-label': t('rule.metric') }, metrics.map((m) => h('option', { value: m, text: m })));
    const win = h('input', { type: 'number', min: '0', max: '1440', step: '1', value: '5', 'aria-label': t('rule.window') });
    const op = h('select', { 'aria-label': t('rule.op') }, [['gt', 'above'], ['lt', 'below'], ['ge', 'at_least'], ['le', 'at_most'], ['eq', 'equal'], ['ne', 'not_equal']]
      .map(([v, k]) => h('option', { value: v, text: t(`rule.op.${k}`) })));
    const value = h('input', { type: 'text', size: 5, required: true, value: '', 'aria-label': t('rule.value') });
    const hold = h('input', { type: 'number', min: '0', max: '60', step: '1', value: '1', 'aria-label': t('rule.hold') });
    // One sentence, with the blanks in reading order (translations reorder whole sentences, so the words between
    // the blanks come from separate keys).
    const form = h('form', { class: 'rule-sentence', onsubmit: async (ev) => {
      ev.preventDefault();
      const opText = op.selectedOptions[0]?.textContent || op.value;
      const rule = buildRule({
        id: slug(`${scope.context_id || scope.device_id}-${metric.value}-${op.value}-${value.value}`),
        name: `${metric.value} ${opText} ${value.value}`.trim().slice(0, 60),
        scope, aggregate: agg.value, metric: metric.value, windowMin: win.value, op: op.value, value: value.value, holdMin: hold.value,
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
    return form;
  }

  function rulesList(filterFn) {
    const rules = [...ctx.store.state.rules.values()].filter(filterFn);
    if (!rules.length) return h('p', { class: 'hint', text: t('rule.none') });
    return h('ul', { class: 'rows' }, rules.map((r) => h('li', { class: 'row' },
      h('span', { class: 'shape', 'aria-hidden': 'true', text: r.state === 'triggered' ? '▲' : r.state === 'ok' ? '✓' : '?' }),
      h('span', { class: 'name', text: r.name || r.id }),
      h('button', { type: 'button', class: 'ghost', text: t('common.remove'), 'aria-label': t('rule.remove', r.name || r.id), onclick: async () => {
        try { await ctx.rpc.call('rule.remove', { rule_id: r.id }); ctx.refresh.rules(); } catch (err) { ctx.toaster.error(err); }
      } }),
      h('span', { class: 'sub', text: t(`rule.state.${r.state || 'unknown'}`) }))));
  }

  function renderDevice(device) {
    const st = ctx.store.state;
    const status = statusOf(device);
    const latest = st.latest.get(device.id) || new Map();
    const now = Date.now();
    const seen = status === 'offline' ? t('device.last_seen', ago(device.last_seen, now, t)) : device.last_seen ? ago(device.last_seen, now, t) : t('device.never_seen');
    clear(root);
    root.appendChild(h('h2', { text: device.name || device.id }));
    root.appendChild(h('div', { class: 'state' }, `${STATUS_SHAPES[status]} ${t(`status.${status}`)} · ${seen}`));
    const metrics = h('dl', { class: 'metrics' });
    for (const m of device.metrics || []) {
      const sample = latest.get(m.key);
      metrics.appendChild(h('dt', { text: m.label || m.key }));
      metrics.appendChild(h('dd', { text: sample ? formatValue(sample.value, m.unit) : '—' }));
    }
    if ((device.metrics || []).length) root.appendChild(metrics);
    else root.appendChild(h('p', { class: 'hint', text: t('insp.no_metrics') }));

    if (spark.key === device.id && spark.metric) {
      const pts = spark.points;
      const line = sparkline(pts, SPARK_W, SPARK_H);
      // No values yet: one quiet line instead of an empty 40 px box.
      if (line) {
        const coords = line.split(' ');
        const last = coords[coords.length - 1].split(',');
        root.appendChild(s('svg', { class: 'spark', viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': t('insp.spark_label', spark.metric) },
          s('polygon', { class: 'area', points: `0,${SPARK_H} ${line} ${last[0]},${SPARK_H}` }),
          s('polyline', { points: line })));
        root.appendChild(h('div', { class: 'spark-cap', text: t('insp.spark', spark.metric) }));
      } else {
        root.appendChild(h('div', { class: 'spark-cap spark-none', text: t('insp.spark_empty', spark.metric) }));
      }
    }

    if ((device.commands || []).length) {
      root.appendChild(h('div', { class: 'section-title', text: t('insp.commands') }));
      root.appendChild(commandControls(device));
      if (!device.simulated) root.appendChild(h('p', { class: 'hint', text: t('insp.real_hint') }));
    }

    root.appendChild(h('div', { class: 'section-title', text: t('insp.map') }));
    root.appendChild(h('div', { class: 'cmds' },
      h('button', { type: 'button', 'aria-keyshortcuts': 'P', text: device.position ? t('insp.move') : t('insp.place'), onclick: () => ctx.mapActions.place() }),
      device.position ? h('button', { type: 'button', 'aria-keyshortcuts': 'F', text: t('insp.fly'), onclick: () => ctx.fly() }) : null,
      device.position ? h('button', { type: 'button', text: t('insp.unplace'), onclick: () => ctx.mapActions.unplace(device) }) : null));
    if (device.position) {
      root.appendChild(h('p', { class: 'hint', text: t('insp.height', formatValue(device.position.height_m ?? 0, 'm')) }));
    }

    root.appendChild(h('div', { class: 'section-title', text: t('insp.rules') }));
    root.appendChild(rulesList((r) => r.scope?.device_id === device.id));
    const numeric = (device.metrics || []).filter((m) => m.kind === 'number').map((m) => m.key);
    const sentence = ruleSentence({ device_id: device.id }, numeric);
    if (sentence) root.appendChild(sentence);

    root.appendChild(h('div', { class: 'section-title', text: t('insp.details') }));
    const tr = device.transport || {};
    const kv = [
      ['insp.id', device.id],
      ['insp.kind', device.kind],
      ['insp.board', device.board || t('insp.board_unknown')],
      ['insp.transport', tr.type === 'serial' ? `${t('transport.serial')} · ${tr.port}` : tr.type === 'tcp' ? `${t('transport.tcp')}${tr.peer ? ' · ' + tr.peer : ''}` : tr.type === 'ssh' ? `${t('transport.ssh')} · ${tr.target}` : (tr.type || '—')],
      ['insp.firmware', device.firmware ? `${device.firmware.name} ${device.firmware.ver}${device.firmware.build ? ' · ' + device.firmware.build : ''}` : '—'],
      ['insp.tags', (device.tags || []).join(', ') || '—'],
    ];
    root.appendChild(h('dl', { class: 'kv' }, kv.flatMap(([k, v]) => [h('dt', { text: t(k) }), h('dd', { text: String(v) })])));
    root.appendChild(h('div', { class: 'cmds' },
      tr.type === 'serial' ? h('button', { type: 'button', text: t('insp.open_serial'), onclick: () => ctx.drawer.open('serial', { port: tr.port }) }) : null,
      !device.simulated ? h('button', { type: 'button', text: t('insp.flash'), onclick: () => ctx.drawer.open('sketch', { deviceId: device.id }) }) : null,
      h('button', { type: 'button', text: t('insp.rename'), onclick: () => rename(device) })));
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

  function renderContext(c) {
    clear(root);
    const triggered = [...ctx.store.state.rules.values()].some((r) => r.scope?.context_id === c.id && r.state === 'triggered');
    root.appendChild(h('h2', { text: c.name || c.id }));
    root.appendChild(h('div', { class: 'state', text: `${triggered ? '! ' + t('context.triggered') : '▣ ' + t('context.word')}` }));
    if (c.description) root.appendChild(h('p', { text: c.description }));
    const detail = contextDetail?.id === c.id ? contextDetail : null;
    if (detail?.summary) {
      const sm = detail.summary;
      root.appendChild(h('p', { class: 'muted', text: t('context.online', sm.devices?.online ?? 0, sm.devices?.total ?? 0) }));
      const dl = h('dl', { class: 'metrics' });
      for (const m of sm.metrics || []) {
        dl.appendChild(h('dt', { text: m.metric }));
        const parts = [];
        if (m.avg !== null && m.avg !== undefined) parts.push(t('context.avg_short', formatValue(m.avg, m.unit)));
        if (m.min !== null && m.min !== undefined) parts.push(t('context.min_short', formatValue(m.min, m.unit)));
        if (m.max !== null && m.max !== undefined) parts.push(t('context.max_short', formatValue(m.max, m.unit)));
        if (!parts.length && m.last !== null && m.last !== undefined) parts.push(formatValue(m.last, m.unit));
        dl.appendChild(h('dd', { text: parts.join(' · ') || '—' }));
      }
      root.appendChild(dl);
    }
    if (detail?.show) {
      root.appendChild(h('div', { class: 'section-title', text: t('context.members') }));
      const members = detail.show.devices || [];
      if (!members.length) root.appendChild(h('p', { class: 'hint', text: t('context.no_members') }));
      root.appendChild(h('ul', { class: 'rows' }, members.map((m) => {
        const d = ctx.store.state.devices.get(m.device_id);
        return h('li', { class: 'row', onclick: () => ctx.select({ kind: 'device', id: m.device_id }) },
          h('span', { class: 'shape', 'aria-hidden': 'true', text: STATUS_SHAPES[statusOf(d || { status: m.status })] }),
          h('span', { class: 'name', text: d?.name || m.device_id }),
          h('span', { class: 'when', text: t(`context.via.${m.via}`) }));
      })));
    }
    root.appendChild(h('div', { class: 'section-title', text: t('insp.rules') }));
    root.appendChild(rulesList((r) => r.scope?.context_id === c.id));
    const metrics = [...new Set((detail?.summary?.metrics || []).map((m) => m.metric))];
    const sentence = ruleSentence({ context_id: c.id }, metrics);
    if (sentence) root.appendChild(sentence);
    root.appendChild(h('div', { class: 'cmds' },
      h('button', { type: 'button', 'aria-keyshortcuts': 'F', text: t('insp.fly'), onclick: () => ctx.fly() }),
      h('button', { type: 'button', class: 'danger', text: t('context.remove'), onclick: () => removeContext(c) })));
  }

  async function removeContext(c) {
    try {
      await ctx.approvals.act('context.remove', { context_id: c.id });
      ctx.store.update(['contexts', 'selection'], (st) => { st.contexts.delete(c.id); st.selection = null; });
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  function render() {
    const sel = ctx.store.state.selection;
    if (!sel) return empty();
    if (sel.kind === 'device') {
      const d = ctx.store.state.devices.get(sel.id);
      return d ? renderDevice(d) : empty();
    }
    if (sel.kind === 'context') {
      const c = ctx.store.state.contexts.get(sel.id);
      return c ? renderContext(c) : empty();
    }
    return empty();
  }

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
    // Do not rebuild while the person is typing in a form inside the inspector.
    if (root.contains(ctx.doc.activeElement) && ctx.doc.activeElement.matches('input, select, textarea')) return;
    if (changes.some((c) => ['devices', 'telemetry', 'rules', 'contexts'].includes(c))) render();
  });
  render();
  return { render };
}
