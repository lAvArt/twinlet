// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// A device's Settings (docs/design/11-studio-ia.md § 12.7), the device manager's Settings tab. One form per device
// with Save and Revert: a draft kept apart from the device, so live updates under the form never overwrite what is
// being typed; "● n unsaved changes"; problems in plain words under each field; and beside each field a tag saying
// what applying it takes (applies at once · sent to the device · reopens the port · this browser · asks for approval ·
// next daemon update). The logic is lib/devmgr.js (settingsFrom, validateSettings, settingsDiff, settingsPlan).
//
// Nothing here writes to a board: a new speed on an open port changes it in place (the daemon reads at the new
// speed); "Reset on open" is only a preference, used when the studio opens the port, through the approval path.

import { boardByFqbn, ignoresBaud, likelyBoards } from '../lib/boards.js';
import {
  exportSettings, FIELD_APPLY, importSettings, intervalChoices, LINE_ENDINGS, movedPort, parseBaud, parseTags, PREFS_KEY, prefsFor, PROTOCOLS,
  readPrefs, settingsDiff, settingsFrom, settingsPlan, SIGNAL_FIELDS, SIGNAL_KINDS, signalDefaults, validateSettings,
} from '../lib/devmgr.js';
import { COMMON_BAUD_RATES, DEFAULT_BAUD_RATE, OTHER_BAUD_RATES } from '../lib/devsummary.js';
import { upsertDevice } from '../lib/store.js';
import { openBoardPicker } from './boardpick.js';
import { icon } from './icons.js';

const clone = (v) => JSON.parse(JSON.stringify(v));

export function createSettings(ctx, { repaint, catalogue }) {
  const { h, s, t } = ctx;
  const drafts = new Map(); // device id → { base0, draft, errors, status, customBaud, sshCheck, busy }
  const st = () => ctx.store.state;
  const readAllPrefs = () => readPrefs(ctx.win?.localStorage?.getItem(PREFS_KEY));
  const simOf = (id) => st().sims?.get?.(id) || [...(st().sims?.values?.() || [])].find((x) => x.device_id === id) || null;
  const portsList = () => [...(st().ports?.values?.() || [])];

  function baseOf(device) {
    return settingsFrom(device, {
      prefs: prefsFor(readAllPrefs(), device.id), sim: simOf(device.id),
      contexts: (ctx.membership?.contextsOf(device.id) || []).map((c) => ({ context_id: c.id, via: c.via })),
    });
  }

  /** The device's draft; a draft without changes follows the device (so a rename elsewhere shows at once). */
  function entry(device) {
    const base = baseOf(device);
    let e = drafts.get(device.id);
    if (!e || (!e.busy && settingsDiff(e.base0, e.draft).length === 0)) {
      // Same object kept: an SSH check or a save in flight writes its answer into it.
      if (!e) { e = {}; drafts.set(device.id, e); }
      e.base0 = base;
      e.draft = clone(base);
    }
    return { base, e };
  }
  const changedOf = (e) => settingsDiff(e.base0, e.draft);

  function set(device, patch) {
    const { e } = entry(device);
    Object.assign(e.draft, patch);
    // Plain-word errors show as you type, for the fields you changed (Save stays off until they are fixed).
    const changed = changedOf(e);
    e.errors = Object.fromEntries(Object.entries(validateSettings(e.draft)).filter(([k]) => changed.includes(k)));
    e.status = null;
    repaint();
  }

  // ---------- small pieces ----------
  const applyTag = (field) => h('span', { class: ['apply', `apply-${FIELD_APPLY[field] || 'now'}`], text: t(`dm.apply.${FIELD_APPLY[field] || 'now'}`) });
  function row(device, field, label, control, { hint = null, id = null, wide = false } = {}) {
    const { e } = entry(device);
    const changed = changedOf(e).includes(field);
    const err = e.errors?.[field];
    return h('div', { class: ['set-row', changed && 'changed', err && 'invalid', wide && 'wide'], dataset: { key: `set:${field}` } },
      h(id ? 'label' : 'span', { class: 'set-label', ...(id ? { for: id } : {}), text: label }),
      h('div', { class: 'set-ctl' }, control,
        hint ? h('p', { class: 'hint', text: hint }) : null,
        err ? h('p', { class: 'field-err', role: 'alert', id: `${id || field}-err`, text: t(err) }) : null),
      applyTag(field));
  }
  const group = (key, title, children) => h('fieldset', { class: 'set-group', dataset: { key: `grp:${key}` } }, h('legend', { text: title }), children);
  const later = (field, label, control) => h('div', { class: 'set-row later', dataset: { key: `set:${field}` } },
    h('span', { class: 'set-label', text: label }), h('div', { class: 'set-ctl' }, control), applyTag(field));

  function radios(device, field, name, values, cur, labelOf, { disabled = false } = {}) {
    return h('div', { class: 'seg', role: 'radiogroup', 'aria-label': name }, values.map((v) => h('button', {
      type: 'button', role: 'radio', class: 'seg-btn', 'aria-checked': String(cur === v), disabled, dataset: { fk: `set-${field}:${device.id}:${v}` },
      onclick: () => set(device, { [field]: v }),
    }, labelOf(v))));
  }

  // ---------- general ----------
  function general(device, d) {
    const cat = catalogue();
    const port = d.transport === 'serial' ? st().ports?.get?.(d.port) : null;
    const board = d.board ? boardByFqbn(cat, d.board) : null;
    const likely = likelyBoards(cat, { device: { board: d.board }, port });
    const ctxs = [...(st().contexts?.values?.() || [])].sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
    const inside = new Set((ctx.membership?.contextsOf(device.id) || []).filter((c) => c.via === 'inside').map((c) => c.id));
    const nid = `set-name-${device.id}`;
    const out = [
      row(device, 'name', t('dm.f.name'), h('input', { type: 'text', id: nid, maxlength: 60, value: d.name, dataset: { fk: nid, live: '1' }, 'aria-describedby': `${nid}-err`,
        oninput: (ev) => set(device, { name: ev.target.value }) }), { id: nid }),
      h('div', { class: 'set-row', dataset: { key: 'set:id' } }, h('span', { class: 'set-label', text: t('dm.f.id') }),
        h('div', { class: 'set-ctl' }, h('code', { text: d.id }), h('span', { class: 'hint', text: t('dm.f.id_hint') })), h('span', { class: 'apply' })),
      later('kind', t('dm.f.kind'), radios(device, 'kind', t('dm.f.kind'), ['arduino', 'linux', 'other', 'sim'], d.kind, (k) => t(`dm.kind.${k}`), { disabled: true })),
      d.kind === 'sim' ? null : row(device, 'board', t('dm.f.board'), h('div', { class: 'board-field' },
        h('span', { class: 'board-name', text: d.board ? (board?.name || d.board.split(':').pop()) : t('dm.board_none') }),
        d.board ? h('code', { class: 'muted', text: d.board }) : null,
        h('button', { type: 'button', class: 'small', dataset: { fk: `set-board:${device.id}` }, text: t('dm.board_change'), onclick: async () => {
          const got = await openBoardPicker(ctx, { catalogue: cat, device: { board: d.board }, port, current: d.board });
          if (got !== null) set(device, { board: got });
        } })),
      { hint: !d.board && likely.ambiguous ? t('bp.ambiguous', likely.chips.join(' · '), likely.usb || '—') : null }),
      row(device, 'tags', t('dm.f.tags'), tagEditor(device, d)),
      row(device, 'notes', t('dm.f.notes'), h('textarea', { id: `set-notes-${device.id}`, rows: 3, maxlength: 500, dataset: { fk: `set-notes-${device.id}`, live: '1' }, value: d.notes,
        oninput: (ev) => set(device, { notes: ev.target.value }) }), { id: `set-notes-${device.id}` }),
    ];
    if (d.kind !== 'sim') {
      const choices = intervalChoices(d.interval_ms);
      out.push(row(device, 'interval_ms', t('dm.f.interval'), h('div', { class: 'seg-line' },
        h('div', { class: 'seg', role: 'radiogroup', 'aria-label': t('dm.f.interval') }, choices.map((c) => h('button', { type: 'button', role: 'radio', class: 'seg-btn', 'aria-checked': String(d.interval_ms === c.value),
          dataset: { fk: `set-interval:${device.id}:${c.value}` }, text: c.label, onclick: () => set(device, { interval_ms: c.value }) }))),
        h('label', { class: 'inline-num' }, h('span', { text: t('dm.f.custom_ms') }), h('input', { type: 'number', min: 100, max: 86400000, step: 100, value: d.interval_ms, dataset: { fk: `set-interval-n:${device.id}`, live: '1' },
          'aria-label': t('dm.f.interval_ms'), oninput: (ev) => set(device, { interval_ms: Number(ev.target.value) }) }))),
      { hint: t('dm.f.interval_hint') }));
    }
    out.push(row(device, 'contexts', t('dm.f.contexts'), ctxs.length
      ? h('div', { class: 'ctx-checks' }, ctxs.map((c) => inside.has(c.id)
        ? h('label', { class: 'check-row muted', title: t('dm.ctx_inside_hint') }, h('input', { type: 'checkbox', checked: true, disabled: true }), h('span', { text: t('dm.ctx_inside', c.name || c.id) }))
        : h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: d.contexts.includes(c.id), dataset: { fk: `set-ctx:${device.id}:${c.id}`, live: '1' },
          onchange: (ev) => set(device, { contexts: ev.target.checked ? [...new Set([...d.contexts, c.id])] : d.contexts.filter((x) => x !== c.id) }) }), h('span', { text: c.name || c.id }))))
      : h('p', { class: 'hint', text: t('members.device_no_contexts') })));
    out.push(d.placed
      ? row(device, 'height_m', t('dm.f.position'), h('div', { class: 'field-inline' },
        h('span', { class: 'muted', text: `${device.position.lat.toFixed(5)}, ${device.position.lon.toFixed(5)}` }),
        h('label', { class: 'inline-num' }, h('span', { text: t('dm.f.height') }), h('input', { type: 'number', min: 0, max: 1000, step: 0.5, value: d.height_m, dataset: { fk: `set-height:${device.id}`, live: '1' },
          oninput: (ev) => set(device, { height_m: ev.target.value === '' ? NaN : Number(ev.target.value) }) }), h('span', { text: 'm' })),
        h('button', { type: 'button', class: 'small tertiary', dataset: { fk: `set-show:${device.id}` }, onclick: () => ctx.devmgr?.showOnMap(device.id) }, icon(s, 'target'), h('span', { text: t('dm.show_on_map') }))))
      : h('div', { class: 'set-row', dataset: { key: 'set:position' } }, h('span', { class: 'set-label', text: t('dm.f.position') }),
        h('div', { class: 'set-ctl' }, h('span', { class: 'muted', text: t('insp.not_placed_short') }), ' ',
          h('button', { type: 'button', class: 'small', dataset: { fk: `set-place:${device.id}` }, onclick: () => ctx.devmgr?.placeOnMap(device.id) }, icon(s, 'pin'), h('span', { text: t('insp.place') }))), h('span', { class: 'apply' })));
    return group('general', t('dm.g.general'), out);
  }

  function tagEditor(device, d) {
    const add = (text) => { const more = parseTags(text); if (more.length) set(device, { tags: [...new Set([...d.tags, ...more])] }); };
    return h('div', { class: 'tag-edit' },
      d.tags.map((tag) => h('span', { class: 'chip tag', dataset: { key: `tag:${tag}` } }, h('span', { text: tag }),
        h('button', { type: 'button', class: 'ghost icon', 'aria-label': t('dm.tag_remove', tag), title: t('dm.tag_remove', tag), text: '×', dataset: { fk: `set-tag-x:${device.id}:${tag}` },
          onclick: () => set(device, { tags: d.tags.filter((x) => x !== tag) }) }))),
      h('input', { type: 'text', class: 'tag-input', placeholder: t('dm.tag_add'), 'aria-label': t('dm.tag_add'), dataset: { fk: `set-tag-in:${device.id}` }, maxlength: 60,
        onkeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ',') { ev.preventDefault(); add(ev.target.value); ev.target.value = ''; } },
        onblur: (ev) => { if (ev.target.value) { add(ev.target.value); ev.target.value = ''; } } }));
  }

  // ---------- serial ----------
  function serialGroup(device, d, e) {
    const cat = catalogue();
    const ports = portsList().filter((p) => !p.away);
    const here = ports.some((p) => p.port === d.port);
    const moved = movedPort(device, ports);
    const portName = (p) => String(p.port || '').replace(/^\/dev\//, '');
    const describe = (p) => [portName(p), p.board ? p.board.split(':').pop() : (p.candidates?.[0]?.name || p.chip || p.product || ''), p.usb?.by_id || ''].filter(Boolean).join(' · ');
    const options = [...(here ? [] : [{ value: d.port, label: t('dm.port_missing', String(d.port || '—').replace(/^\/dev\//, '')) }]), ...ports.map((p) => ({ value: p.port, label: describe(p) }))];
    const pid = `set-port-${device.id}`;
    const port = st().ports?.get?.(d.port);
    const ignores = ignoresBaud(cat, d.board, port);
    const custom = e.customBaud || ![...COMMON_BAUD_RATES, ...OTHER_BAUD_RATES].includes(d.baud);
    const bid = `set-baud-${device.id}`;
    const baudLabel = (b) => (b === DEFAULT_BAUD_RATE ? t('dm.baud_default', b.toLocaleString('en').replace(/,/g, ' ')) : b === 74880 ? t('dm.baud_74880') : b.toLocaleString('en').replace(/,/g, ' '));
    const baudSelect = h('select', { id: bid, dataset: { fk: bid, live: '1' }, value: custom ? 'custom' : String(d.baud),
      onchange: (ev) => {
        if (ev.target.value === 'custom') { entry(device).e.customBaud = true; repaint(); return; }
        entry(device).e.customBaud = false;
        set(device, { baud: Number(ev.target.value) });
      } },
    h('optgroup', { label: t('dm.baud_common') }, COMMON_BAUD_RATES.map((b) => h('option', { value: String(b), text: baudLabel(b), selected: !custom && d.baud === b }))),
    h('optgroup', { label: t('dm.baud_other') }, OTHER_BAUD_RATES.map((b) => h('option', { value: String(b), text: baudLabel(b), selected: !custom && d.baud === b }))),
    h('option', { value: 'custom', text: t('dm.baud_custom'), selected: custom }));
    const out = [
      moved ? h('div', { class: 'conn-banner tone-wait', role: 'status', dataset: { key: 'moved' } }, h('span', { text: t('dm.moved', portName(moved)) }),
        h('span', { class: 'acts' }, h('button', { type: 'button', class: 'small', dataset: { fk: `set-moved:${device.id}` }, text: t('dm.use_port', portName(moved)), onclick: () => set(device, { port: moved.port }) }))) : null,
      row(device, 'port', t('dm.f.port'), h('select', { id: pid, dataset: { fk: pid, live: '1' }, value: d.port, onchange: (ev) => set(device, { port: ev.target.value }) },
        options.map((o) => h('option', { value: o.value, text: o.label, selected: o.value === d.port }))), { id: pid, hint: here ? t('dm.port_follows') : t('dm.port_not_here') }),
      row(device, 'baud', t('dm.f.baud'), h('div', { class: 'field-inline' }, baudSelect,
        custom ? h('input', { type: 'text', inputmode: 'numeric', class: 'baud-custom', value: String(d.baud), 'aria-label': t('dm.baud_custom_label'), dataset: { fk: `set-baud-n:${device.id}`, live: '1' },
          oninput: (ev) => set(device, { baud: parseBaud(ev.target.value) }) }) : null),
      { id: bid, hint: ignores ? t('dm.baud_native') : t('dm.baud_hint') }),
      later('serial_format', t('dm.f.format'), h('div', { class: 'field-inline' }, ...[['data_bits', '8', ['5', '6', '7', '8']], ['parity', 'none', ['none', 'even', 'odd']], ['stop_bits', '1', ['1', '2']], ['flow', 'none', ['none', 'rtscts', 'xonxoff']]]
        .map(([k, v, list]) => h('label', { class: 'inline-num' }, h('span', { text: t(`dm.f.${k}`) }), h('select', { disabled: true, 'aria-label': t(`dm.f.${k}`) }, list.map((x) => h('option', { value: x, text: t.has(`dm.v.${x}`) ? t(`dm.v.${x}`) : x, selected: x === v }))))))),
      row(device, 'line_ending', t('dm.f.ending'), radios(device, 'line_ending', t('dm.f.ending'), LINE_ENDINGS, d.line_ending, (x) => t(`dm.ending.${x}`)), { hint: t('dm.ending_hint') }),
      // The daemon opens registered boards when they are plugged in; turning that off is a config.toml key the
      // contract has no settings field for yet (10-requests-SERIAL.md S2, S3), so the box shows it, read-only.
      row(device, 'auto_open', t('dm.f.auto_open'), h('label', { class: 'check-row muted' }, h('input', { type: 'checkbox', checked: true, disabled: true, dataset: { fk: `set-auto:${device.id}` } }),
        h('span', { text: t('dm.auto_open') })), { hint: t('dm.auto_open_hint', device.id) }),
      row(device, 'reset_on_open', t('dm.f.reset'), h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: d.reset_on_open, dataset: { fk: `set-reset:${device.id}`, live: '1' },
        onchange: (ev) => set(device, { reset_on_open: !!ev.target.checked }) }), h('span', { text: t('dm.reset') })), { hint: t('dm.reset_warn') }),
      later('protocol', t('dm.f.protocol'), radios(device, 'protocol', t('dm.f.protocol'), PROTOCOLS, d.protocol, (x) => t(`dm.protocol.${x}`), { disabled: true })),
      later('encoding', t('dm.f.encoding'), h('select', { disabled: true, 'aria-label': t('dm.f.encoding') }, ['utf8', 'latin1'].map((x) => h('option', { value: x, text: t(`dm.v.${x}`) })))),
      row(device, 'timestamps', t('dm.f.timestamps'), h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: d.timestamps, dataset: { fk: `set-ts:${device.id}`, live: '1' },
        onchange: (ev) => set(device, { timestamps: !!ev.target.checked }) }), h('span', { text: t('dm.timestamps') }))),
    ];
    return group('serial', t('dm.g.serial'), out);
  }

  function lanGroup(device, d) {
    const pairing = device.status === 'pending' ? t('dm.pair.pending') : device.status === 'online' ? t('dm.pair.paired') : t('dm.pair.known');
    return group('lan', t('dm.g.lan'), [
      h('div', { class: 'set-row', dataset: { key: 'set:peer' } }, h('span', { class: 'set-label', text: t('dm.f.address') }), h('div', { class: 'set-ctl' }, h('code', { text: d.peer || '—' }), h('span', { class: 'hint', text: t('dm.address_hint') })), h('span', { class: 'apply' })),
      h('div', { class: 'set-row', dataset: { key: 'set:pairing' } }, h('span', { class: 'set-label', text: t('dm.f.pairing') }), h('div', { class: 'set-ctl' }, h('span', { text: pairing })), h('span', { class: 'apply' })),
      later('repair', t('dm.f.repair'), h('button', { type: 'button', class: 'small', disabled: true, text: t('dm.repair') })),
    ]);
  }

  function sshGroup(device, d, e) {
    const id = `set-target-${device.id}`;
    const check = e.sshCheck;
    return group('ssh', t('dm.g.ssh'), [
      row(device, 'target', t('dm.f.target'), h('div', { class: 'field-inline' },
        h('input', { type: 'text', id, value: d.target, placeholder: 'pi@garden.local', spellcheck: 'false', autocomplete: 'off', dataset: { fk: id, live: '1' }, oninput: (ev) => set(device, { target: ev.target.value }) }),
        h('button', { type: 'button', class: 'small', dataset: { fk: `set-ssh-check:${device.id}` }, disabled: e.sshCheck?.busy, text: t('dm.ssh_check'), onclick: () => sshCheck(device, d.target) })),
      { id, hint: t('dm.target_hint') }),
      check && !check.busy ? h('p', { class: ['ok-line', check.ok ? 'ok' : 'bad'], role: 'status', dataset: { key: 'ssh-result' },
        text: check.ok ? t('dm.ssh_ok', check.python || '—', check.arch || '—') : t('dm.ssh_bad', check.detail || '') }) : null,
    ]);
  }

  async function sshCheck(device, target) {
    const e = entry(device).e;
    e.sshCheck = { busy: true };
    repaint();
    try { e.sshCheck = await ctx.rpc.call('ssh.check', { target: String(target || '').trim() }); } catch (err) { e.sshCheck = { ok: false, detail: err?.message || '' }; }
    repaint();
  }

  function simGroup(device, d, e) {
    const sim = simOf(device.id);
    const metrics = d.sim_metrics || [];
    const field = (m, i, k) => h('label', { class: 'inline-num' }, h('span', { text: t.has(`dm.sig.${k}`) ? t(`dm.sig.${k}`) : k }),
      h('input', { type: 'number', step: 'any', value: m.signal[k] ?? '', dataset: { fk: `set-sig:${device.id}:${m.key}:${k}`, live: '1' },
        oninput: (ev) => { const next = clone(metrics); next[i].signal[k] = ev.target.value === '' ? NaN : Number(ev.target.value); set(device, { sim_metrics: next }); } }));
    const inj = e.inject || (e.inject = { fault: 'disconnect', for_s: 10, metric: metrics[0]?.key || '', value: '' });
    return group('sim', t('dm.g.sim'), [
      row(device, 'sim_interval_ms', t('dm.f.sim_interval'), h('input', { type: 'number', min: 100, step: 100, value: d.sim_interval_ms ?? '', dataset: { fk: `set-sim-int:${device.id}`, live: '1' },
        oninput: (ev) => set(device, { sim_interval_ms: Number(ev.target.value) }) }), { hint: t('dm.sim_interval_hint') }),
      row(device, 'sim_metrics', t('dm.f.signals'), metrics.length ? h('ul', { class: 'sig-list' }, metrics.map((m, i) => h('li', { class: 'sig', dataset: { key: `sig:${m.key}` } },
        h('span', { class: 'sig-key', text: m.unit ? `${m.key} (${m.unit})` : m.key }),
        SIGNAL_KINDS.includes(m.signal.kind)
          ? h('select', { 'aria-label': t('dm.sig.kind', m.key), dataset: { fk: `set-sig-kind:${device.id}:${m.key}`, live: '1' }, value: m.signal.kind,
            onchange: (ev) => { const next = clone(metrics); next[i].signal = signalDefaults(ev.target.value, m.signal); set(device, { sim_metrics: next }); } },
          SIGNAL_KINDS.map((k) => h('option', { value: k, text: t(`dm.sigkind.${k}`), selected: k === m.signal.kind })))
          : h('span', { class: 'muted', text: t.has(`dm.sigkind.${m.signal.kind}`) ? t(`dm.sigkind.${m.signal.kind}`) : m.signal.kind }),
        (SIGNAL_FIELDS[m.signal.kind] || []).filter((k) => k !== 'key' && (k !== 'value' || typeof m.signal.value === 'number')).map((k) => field(m, i, k)))))
        : h('p', { class: 'hint', text: t('dm.no_signals') })),
      h('div', { class: 'set-row', dataset: { key: 'set:run' } }, h('span', { class: 'set-label', text: t('dm.f.running') }),
        h('div', { class: 'set-ctl field-inline' }, h('span', { text: sim?.running ? t('dm.sim_running') : t('dm.sim_stopped') }),
          h('button', { type: 'button', class: 'small', dataset: { fk: `set-sim-run:${device.id}` }, text: sim?.running ? t('dm.sim_stop') : t('dm.sim_start'), onclick: () => simRun(device, !sim?.running) })),
        applyTag('sim_interval_ms')),
      h('div', { class: 'set-row', dataset: { key: 'set:inject' } }, h('span', { class: 'set-label', text: t('dm.f.inject') }),
        h('div', { class: 'set-ctl' },
          h('div', { class: 'field-inline' },
            h('select', { 'aria-label': t('dm.inject_fault'), dataset: { fk: `set-inj-fault:${device.id}`, live: '1' }, value: inj.fault, onchange: (ev) => { inj.fault = ev.target.value; } },
              ['disconnect', 'freeze', 'garbage'].map((f) => h('option', { value: f, text: t(`dm.fault.${f}`), selected: f === inj.fault }))),
            h('label', { class: 'inline-num' }, h('span', { text: t('dm.inject_for') }), h('input', { type: 'number', min: 1, max: 3600, value: inj.for_s, dataset: { fk: `set-inj-for:${device.id}`, live: '1' }, oninput: (ev) => { inj.for_s = Number(ev.target.value); } }), h('span', { text: 's' })),
            h('button', { type: 'button', class: 'small', dataset: { fk: `set-inj-go:${device.id}` }, text: t('dm.inject'), onclick: () => simInject(device, { fault: inj.fault, for_s: inj.for_s }) })),
          metrics.length ? h('div', { class: 'field-inline' },
            h('select', { 'aria-label': t('dm.inject_metric'), dataset: { fk: `set-inj-metric:${device.id}`, live: '1' }, value: inj.metric, onchange: (ev) => { inj.metric = ev.target.value; } }, metrics.map((m) => h('option', { value: m.key, text: m.key, selected: m.key === inj.metric }))),
            h('input', { type: 'text', size: 6, 'aria-label': t('dm.inject_value'), placeholder: t('dm.inject_value'), dataset: { fk: `set-inj-val:${device.id}` }, oninput: (ev) => { inj.value = ev.target.value; } }),
            h('button', { type: 'button', class: 'small', dataset: { fk: `set-inj-set:${device.id}` }, text: t('dm.inject_set'), onclick: () => {
              const raw = String(inj.value).trim();
              const v = raw === 'true' ? true : raw === 'false' ? false : raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw;
              if (raw === '') return;
              simInject(device, { set: { [inj.metric]: v }, for_s: inj.for_s });
            } })) : null,
          h('p', { class: 'hint', text: t('dm.inject_hint') })),
        h('span', { class: 'apply apply-now', text: t('dm.apply.now') })),
    ]);
  }

  async function simRun(device, on) {
    try {
      const r = await ctx.rpc.call(on ? 'sim.start' : 'sim.stop', { sim_id: simOf(device.id)?.spec?.id || device.id });
      if (r?.sim) ctx.store.update(['sims'], (x) => x.sims.set(r.sim.spec.id, r.sim));
    } catch (err) { ctx.toaster.error(err); }
    repaint();
  }

  async function simInject(device, params) {
    try {
      await ctx.rpc.call('sim.inject', { sim_id: simOf(device.id)?.spec?.id || device.id, ...params });
      ctx.toaster.toast({ title: t('dm.injected', device.name || device.id, params.for_s), ms: 3000 });
    } catch (err) { ctx.toaster.error(err); }
  }

  // ---------- save / revert / import / export ----------
  async function save(device) {
    const { base, e } = entry(device);
    const changed = changedOf(e);
    if (!changed.length) return true;
    const draft = { ...base };
    for (const k of changed) draft[k] = e.draft[k];
    e.errors = Object.fromEntries(Object.entries(validateSettings(draft)).filter(([k]) => changed.includes(k)));
    if (Object.keys(e.errors).length) { e.status = { kind: 'error', text: t('dm.fix_first') }; repaint(); return false; }
    const port = st().ports?.get?.(draft.port);
    const plan = settingsPlan(base, draft, { device, sim: simOf(device.id), portPresent: !!port && !port.away, portOpen: !!ctx.serialView?.isOpen?.(draft.port), usbFor: (p) => st().ports?.get?.(p)?.usb || null });
    e.busy = true;
    e.status = { kind: 'busy', text: t('dm.saving') };
    repaint();
    const failed = [];
    const step = async (what, fn) => { try { await fn(); } catch (err) { failed.push({ what, err }); } };
    if (plan.update) await step('update', async () => { const r = await ctx.rpc.call('device.update', plan.update); if (r?.device) ctx.store.update(['devices'], (x) => upsertDevice(x, r.device)); });
    if (plan.setBoard) await step('board', () => ctx.rpc.call('serial.set_board', plan.setBoard));
    for (const c of plan.assign) await step('contexts', () => ctx.rpc.call('context.assign', { context_id: c, members: [{ device_id: device.id }] }));
    for (const c of plan.unassign) await step('contexts', () => ctx.rpc.call('context.unassign', { context_id: c, device_ids: [device.id] }));
    if (plan.assign.length || plan.unassign.length) await Promise.all([...plan.assign, ...plan.unassign].map((c) => ctx.membership?.load(c)));
    if (plan.place) await step('place', async () => { const r = await ctx.rpc.call('device.place', plan.place); if (r?.device) ctx.store.update(['devices'], (x) => upsertDevice(x, r.device)); });
    if (plan.sim) await step('sim', async () => { const r = await ctx.rpc.call('sim.update', plan.sim); if (r?.sim) ctx.store.update(['sims'], (x) => x.sims.set(r.sim.spec.id, r.sim)); });
    if (plan.prefs) {
      const all = readAllPrefs();
      all[device.id] = plan.prefs;
      try { ctx.win?.localStorage?.setItem(PREFS_KEY, JSON.stringify(all)); } catch { /* private window */ }
    }
    // The monitor opens the port at the device's speed from now on; an open port changes speed in place.
    if (changed.includes('baud') && port && ctx.serialView?.setBaud) ctx.serialView.setBaud(draft.port, draft.baud, { reopen: !!plan.reopen });
    e.busy = false;
    if (failed.length) {
      e.status = { kind: 'error', text: t('dm.save_failed', failed.map((f) => t(`dm.part.${f.what}`)).join(', '), failed[0].err?.message || '') };
      ctx.toaster.error(failed[0].err);
    } else {
      drafts.delete(device.id);
      const fresh = entry(ctx.store.state.devices.get(device.id) || device).e;
      fresh.status = { kind: 'ok', text: t('dm.saved', plan.changed.length) };
      ctx.toaster.announce(t('dm.saved', plan.changed.length));
    }
    repaint();
    return !failed.length;
  }

  function revert(device) {
    const e = drafts.get(device.id);
    drafts.delete(device.id);
    const fresh = entry(device).e;
    if (e?.sshCheck) fresh.sshCheck = e.sshCheck;
    fresh.status = { kind: 'ok', text: t('dm.reverted') };
    repaint();
  }

  function exportOne(device) {
    const data = exportSettings(device, { prefs: prefsFor(readAllPrefs(), device.id), sim: simOf(device.id) });
    ctx.devmgr?.download(`${device.id}.twinlet-device.json`, data);
  }

  async function importInto(device) {
    const text = await ctx.devmgr?.pickFile();
    if (text === null || text === undefined) return;
    const { e } = entry(device);
    const r = importSettings(text, e.draft);
    if (!r.ok) { e.status = { kind: 'error', text: r.problems.map((p) => t(p)).join(' ') }; repaint(); return; }
    Object.assign(e.draft, r.patch);
    e.errors = validateSettings(e.draft);
    e.status = { kind: 'ok', text: [t('dm.imported', Object.keys(r.patch).length), ...r.problems.map((p) => t(p))].join(' ') };
    repaint();
  }

  // ---------- the form ----------
  function body(device) {
    const { e } = entry(device);
    const d = e.draft;
    const changed = changedOf(e);
    // Only the fields you changed can stop a save: a value the daemon already holds is not yours to fix here.
    const errors = validateSettings({ ...e.base0, ...Object.fromEntries(changed.map((k) => [k, d[k]])) });
    const invalid = changed.some((k) => errors[k]);
    return [
      h('div', { class: 'set-head', dataset: { key: 'set-head' } },
        h('h3', { class: 'block-title', text: t('dm.settings_title') }),
        h('span', { class: ['dirty', changed.length && 'on'], role: 'status', dataset: { key: 'dirty' }, text: changed.length ? t('dm.unsaved', changed.length) : t('dm.all_saved') })),
      h('form', { class: 'set-form', dataset: { fk: `set-form:${device.id}` }, novalidate: true, onsubmit: (ev) => { ev.preventDefault(); save(device); } },
        general(device, d),
        d.transport === 'serial' ? serialGroup(device, d, e) : null,
        d.transport === 'tcp' && !device.simulated ? lanGroup(device, d) : null,
        d.transport === 'ssh' ? sshGroup(device, d, e) : null,
        d.kind === 'sim' ? simGroup(device, d, e) : null,
        h('div', { class: 'set-foot', dataset: { key: 'set-foot' } },
          e.status ? h('p', { class: ['set-status', e.status.kind], role: e.status.kind === 'error' ? 'alert' : 'status', text: e.status.text }) : h('span', {}),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'tertiary small', dataset: { fk: `set-import:${device.id}` }, onclick: () => importInto(device) }, icon(s, 'upload'), h('span', { text: t('dm.import') })),
          h('button', { type: 'button', class: 'tertiary small', dataset: { fk: `set-export:${device.id}` }, onclick: () => exportOne(device) }, icon(s, 'download'), h('span', { text: t('dm.export_one') })),
          h('button', { type: 'button', dataset: { fk: `set-revert:${device.id}` }, disabled: !changed.length || e.busy, text: t('dm.revert'), onclick: () => revert(device) }),
          h('button', { type: 'submit', class: 'primary', dataset: { fk: `set-save:${device.id}` }, disabled: !changed.length || invalid || e.busy, text: t('common.save') }))),
    ];
  }

  return {
    body,
    save,
    revert,
    exportOne,
    importInto,
    /** How many fields of this device's form differ from what is saved. */
    dirty: (id) => { const e = drafts.get(id); return e ? changedOf(e).length : 0; },
    discard: (id) => drafts.delete(id),
    draft: (id) => drafts.get(id)?.draft || null,
  };
}
