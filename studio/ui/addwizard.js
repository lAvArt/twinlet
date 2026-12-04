// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Add a device (docs/design/11-studio-ia.md § 12.8): three steps in one dialog (how it connects · name and board ·
// check), one filled button per step, Back always possible, errors in words with what to try next.
//   USB board        serial.adopt {port, id, name, board, bridge} — opens the port to read; writes only the
//                    protocol's hello challenge, exactly as the serial pane's "Make this a device" does
//   Simulator        sim.create {preset, id, name, start}
//   LAN device       device.add {kind: arduino, transport: tcp} (pairing: flash the starter sketch, or approve it)
//   Raspberry Pi     device.add {kind: linux, transport: ssh}, after ssh.check

import { boardByFqbn, likelyBoards } from '../lib/boards.js';
import { freeId, validateSettings } from '../lib/devmgr.js';
import { slug } from '../lib/models.js';
import { upsertDevice } from '../lib/store.js';
import { openBoardPicker } from './boardpick.js';
import { closeX, errorParts, showDialog } from './common.js';
import { icon } from './icons.js';

const KINDS = ['usb', 'sim', 'lan', 'ssh'];
const PRESETS = ['climate', 'blink', 'door', 'power', 'motion'];

export function createAddWizard(ctx, { catalogue }) {
  const { h, s, t } = ctx;
  const dlg = ctx.el('dlg-wizard');
  let w = null;
  const ports = () => [...(ctx.store.state.ports?.values?.() || [])].filter((p) => !p.away);
  const portName = (p) => String(p || '').replace(/^\/dev\//, '');

  function fresh(kind = 'usb') {
    return { step: 1, kind, port: null, format: 'auto', preset: 'climate', target: '', ssh: null, name: '', id: '', idTouched: false, board: null, busy: false, error: null };
  }

  /** What a port is, in words: the board it likely is, and whether it can be used now. */
  function portFacts(p) {
    const cands = Array.isArray(p.candidates) ? p.candidates : [];
    const chosen = typeof p.board === 'string' && p.board ? boardByFqbn(catalogue(), p.board)?.name || p.board.split(':').pop() : null;
    const model = chosen || (cands.length === 1 ? t('wz.likely', cands[0].name) : cands.length > 1 ? t('dm.which_board') : p.board_guess || p.chip || p.product || t('wz.unknown_board'));
    const dev = p.device_id ? ctx.store.state.devices.get(p.device_id) : null;
    let access = 'free';
    if (p.access === 'denied') access = 'denied';
    else if (dev) access = 'device';
    else if (p.state === 'external') access = 'busy';
    else if (p.state === 'flashing') access = 'flashing';
    else if (p.state === 'monitor') access = 'open';
    return { model, access, dev, usable: access === 'free' || access === 'open', chip: [p.chip, p.product].filter(Boolean).join(' · ') };
  }

  function canNext() {
    if (w.step === 1) {
      if (w.kind === 'usb') { const p = ports().find((x) => x.port === w.port); return !!p && portFacts(p).usable; }
      if (w.kind === 'ssh') return !validateSettings({ name: 'x', kind: 'linux', interval_ms: 5000, transport: 'ssh', target: w.target }).target;
      return true;
    }
    if (w.step === 2) return !!String(w.name).trim() && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(w.id) && !ctx.store.state.devices.has(w.id);
    return !w.busy;
  }

  function setName(name) {
    w.name = name;
    if (!w.idTouched) w.id = freeId(slug(name || defaultName()) || 'device', [...ctx.store.state.devices.keys()]);
    paint();
  }
  function defaultName() {
    if (w.kind === 'usb') { const p = ports().find((x) => x.port === w.port); const b = w.board ? boardByFqbn(catalogue(), w.board)?.name : null; return b || (p ? portFacts(p).model : t('wz.kind.usb')); }
    if (w.kind === 'sim') return t(`sim.preset.${w.preset}`).replace(/\s*\(.*\)$/, '');
    if (w.kind === 'ssh') return String(w.target).replace(/^.*@/, '').replace(/\..*$/, '') || t('wz.kind.ssh');
    return t('wz.kind.lan');
  }

  // ---------- steps ----------
  function step1() {
    const kindRadios = h('div', { class: 'wz-kinds', role: 'radiogroup', 'aria-label': t('wz.how') }, KINDS.map((k) => h('button', {
      type: 'button', role: 'radio', class: 'wz-kind', 'aria-checked': String(w.kind === k), dataset: { fk: `wz-kind:${k}` },
      onclick: () => { w.kind = k; w.error = null; paint(); },
    }, icon(s, { usb: 'usb', sim: 'sim', lan: 'layers', ssh: 'code' }[k]), h('span', { class: 'wz-k-name', text: t(`wz.kind.${k}`) }), h('span', { class: 'wz-k-what', text: t(`wz.kind_what.${k}`) }))));
    let more;
    if (w.kind === 'usb') {
      const list = ports();
      if (!w.port || !list.some((p) => p.port === w.port)) w.port = list.find((p) => portFacts(p).usable)?.port || null;
      more = [
        h('div', { class: 'wz-sub-head' }, h('h3', { class: 'block-title', text: t('wz.usb_found', list.length) }),
          h('button', { type: 'button', class: 'small', dataset: { fk: 'wz-look-again' }, text: t('wz.look_again'), onclick: async () => { await ctx.serialView?.refresh?.(); paint(); } })),
        list.length ? h('div', { class: 'wz-ports', role: 'radiogroup', 'aria-label': t('wz.usb_found', list.length) }, list.map((p) => {
          const f = portFacts(p);
          return h('div', { class: ['wz-port', !f.usable && 'off'], dataset: { key: `wz-port:${p.port}` } },
            h('button', { type: 'button', role: 'radio', class: 'wz-port-pick', 'aria-checked': String(w.port === p.port), disabled: !f.usable, dataset: { fk: `wz-port:${p.port}` },
              onclick: () => { w.port = p.port; w.board = null; paint(); } },
            h('span', { class: 'bp-mark', 'aria-hidden': 'true', text: w.port === p.port ? '●' : '○' }),
            h('strong', { text: portName(p.port) }), h('span', { text: f.model }), f.chip ? h('span', { class: 'muted', text: f.chip }) : null,
            h('span', { class: ['wz-access', `acc-${f.access}`], text: f.dev ? t('wz.access.device', f.dev.name || f.dev.id) : t(`wz.access.${f.access}`) })),
            f.access === 'denied' ? h('button', { type: 'button', class: 'small', dataset: { fk: `wz-allow:${p.port}` }, text: t('serial.allow_short'), onclick: async () => { await ctx.serialView?.allowAccess?.(); paint(); } }) : null);
        })) : h('p', { class: 'hint', dataset: { key: 'wz-none' }, text: t('wz.usb_none') }),
        h('fieldset', { class: 'wz-format' }, h('legend', { text: t('wz.talks') }), ['auto', 'kv'].map((f) => h('label', { class: 'check-row' },
          h('input', { type: 'radio', name: 'wz-format', checked: w.format === f, dataset: { fk: `wz-format:${f}`, live: '1' }, onchange: () => { w.format = f; } }), h('span', { text: t(`wz.format.${f}`) })))),
      ];
    } else if (w.kind === 'sim') {
      more = [h('div', { class: 'wz-presets', role: 'radiogroup', 'aria-label': t('sim.preset') }, PRESETS.map((p) => h('button', {
        type: 'button', role: 'radio', class: 'wz-preset', 'aria-checked': String(w.preset === p), dataset: { fk: `wz-preset:${p}` }, onclick: () => { w.preset = p; paint(); },
      }, h('strong', { text: t(`sim.preset.${p}`) }), h('span', { class: 'muted', text: t(`wz.preset_what.${p}`) }))))];
    } else if (w.kind === 'lan') {
      const lan = ctx.store.state.status?.link?.lan;
      more = [h('div', { class: 'wz-lan', dataset: { key: 'wz-lan' } },
        h('p', { text: t('wz.lan_how') }),
        h('ol', { class: 'wz-steps-text' }, h('li', { text: t('wz.lan_1') }), h('li', { text: t('wz.lan_2') }), h('li', { text: t('wz.lan_3') })),
        h('p', { class: ['wz-note', lan ? 'ok' : 'warn'], text: lan ? t('wz.lan_on') : t('wz.lan_off') }),
        lan ? null : h('button', { type: 'button', class: 'small', dataset: { fk: 'wz-lan-settings' }, text: t('dm.open_settings'), onclick: () => { dlg.close(); ctx.el('btn-settings')?.click?.(); } }))];
    } else {
      more = [h('div', { class: 'field', dataset: { key: 'wz-ssh' } },
        h('label', { for: 'wz-target', text: t('dm.f.target') }),
        h('div', { class: 'field-inline' },
          h('input', { id: 'wz-target', type: 'text', value: w.target, placeholder: 'pi@garden.local', autocomplete: 'off', spellcheck: 'false', dataset: { fk: 'wz-target', live: '1' },
            oninput: (ev) => { w.target = ev.target.value; w.ssh = null; paintFoot(); } }),
          h('button', { type: 'button', class: 'small', dataset: { fk: 'wz-ssh-check' }, disabled: w.ssh?.busy, text: t('dm.ssh_check'), onclick: () => sshCheck() })),
        h('span', { class: 'hint', text: t('dm.target_hint') }),
        w.ssh && !w.ssh.busy ? h('p', { class: ['ok-line', w.ssh.ok ? 'ok' : 'bad'], role: 'status', text: w.ssh.ok ? t('dm.ssh_ok', w.ssh.python || '—', w.ssh.arch || '—') : t('dm.ssh_bad', w.ssh.detail || '') }) : null)];
    }
    return [kindRadios, h('div', { class: 'wz-more', dataset: { key: `wz-more:${w.kind}` } }, more)];
  }

  async function sshCheck() {
    w.ssh = { busy: true };
    paint();
    try { w.ssh = await ctx.rpc.call('ssh.check', { target: String(w.target).trim() }); } catch (err) { w.ssh = { ok: false, detail: err?.message || '' }; }
    paint();
  }

  function step2() {
    if (!w.name) { w.name = defaultName(); if (!w.idTouched) w.id = freeId(slug(w.name) || 'device', [...ctx.store.state.devices.keys()]); }
    const port = w.kind === 'usb' ? ports().find((p) => p.port === w.port) : null;
    if (w.kind === 'usb' && w.board === null) w.board = port?.board || (port?.candidates?.length === 1 ? port.candidates[0].fqbn : '') || '';
    const likely = likelyBoards(catalogue(), { port });
    const taken = ctx.store.state.devices.has(w.id);
    return [
      h('div', { class: 'field' }, h('label', { for: 'wz-name', text: t('dm.f.name') }),
        h('input', { id: 'wz-name', type: 'text', maxlength: 60, value: w.name, dataset: { fk: 'wz-name', live: '1' }, oninput: (ev) => setName(ev.target.value) })),
      h('div', { class: 'field' }, h('label', { for: 'wz-id', text: t('dm.f.id') }),
        h('input', { id: 'wz-id', type: 'text', maxlength: 40, value: w.id, spellcheck: 'false', dataset: { fk: 'wz-id', live: '1' }, oninput: (ev) => { w.id = ev.target.value; w.idTouched = true; paintFoot(); } }),
        h('span', { class: taken ? 'field-err' : 'hint', text: taken ? t('wz.id_taken', w.id) : t('wz.id_hint') })),
      w.kind === 'usb' || w.kind === 'lan' ? h('div', { class: 'field' }, h('span', { class: 'set-label', text: t('dm.f.board') }),
        h('div', { class: 'board-field' },
          h('span', { class: 'board-name', text: w.board ? (boardByFqbn(catalogue(), w.board)?.name || w.board) : t('dm.board_none') }),
          h('button', { type: 'button', class: 'small', dataset: { fk: 'wz-board' }, text: t('dm.board_change'), onclick: async () => {
            const got = await openBoardPicker(ctx, { catalogue: catalogue(), port, current: w.board || '' });
            if (got !== null) { w.board = got; paint(); }
          } })),
        !w.board && likely.ambiguous ? h('span', { class: 'hint', text: t('bp.ambiguous', likely.chips.join(' · '), likely.usb || '—') }) : h('span', { class: 'hint', text: t('wz.board_hint') })) : null,
    ];
  }

  function step3() {
    const what = {
      usb: () => t('wz.do_usb', portName(w.port)),
      sim: () => t('wz.do_sim', t(`sim.preset.${w.preset}`)),
      lan: () => t('wz.do_lan'),
      ssh: () => t('wz.do_ssh', String(w.target).trim()),
    }[w.kind]();
    return [
      h('dl', { class: 'kv wz-sum' },
        h('dt', { text: t('wz.how') }), h('dd', { text: t(`wz.kind.${w.kind}`) }),
        h('dt', { text: t('dm.f.name') }), h('dd', { text: w.name }),
        h('dt', { text: t('dm.f.id') }), h('dd', { text: w.id }),
        w.kind === 'usb' ? [h('dt', { text: t('dm.f.port') }), h('dd', { text: portName(w.port) })] : null,
        w.kind === 'ssh' ? [h('dt', { text: t('dm.f.target') }), h('dd', { text: w.target })] : null,
        w.board ? [h('dt', { text: t('dm.f.board') }), h('dd', { text: boardByFqbn(catalogue(), w.board)?.name || w.board })] : null),
      h('p', { class: 'wz-what', text: what }),
      w.kind === 'usb' ? h('p', { class: 'hint', text: t('wz.usb_safe') }) : null,
    ];
  }

  async function finish() {
    w.busy = true;
    w.error = null;
    paint();
    const name = String(w.name).trim();
    try {
      let r;
      if (w.kind === 'usb') r = await ctx.rpc.call('serial.adopt', { port: w.port, id: w.id, name, bridge: { format: w.format }, ...(w.board ? { board: w.board } : {}) });
      else if (w.kind === 'sim') r = await ctx.rpc.call('sim.create', { preset: w.preset, id: w.id, name, start: true });
      else if (w.kind === 'lan') r = await ctx.rpc.call('device.add', { id: w.id, name, kind: 'arduino', transport: { type: 'tcp' }, ...(w.board ? { board: w.board } : {}) });
      else r = await ctx.rpc.call('device.add', { id: w.id, name, kind: 'linux', transport: { type: 'ssh', target: String(w.target).trim() } });
      if (r?.device) ctx.store.update(['devices'], (st) => upsertDevice(st, r.device));
      if (r?.sim) ctx.store.update(['sims'], (st) => st.sims.set(r.sim.spec.id, r.sim));
      ctx.refresh?.devices?.();
      ctx.toaster.toast({ title: t('wz.added', name) });
      const id = r?.device?.id || w.id;
      w.busy = false;
      dlg.close();
      if (ctx.devmgr?.isOpen()) ctx.devmgr.show({ device: id });
      else ctx.select?.({ kind: 'device', id });
    } catch (err) {
      w.busy = false;
      w.error = errorParts(err, t);
      paint();
    }
  }

  // ---------- frame ----------
  let body;
  let foot;
  function paintFoot() {
    ctx.rerender(foot, () => [
      w.step > 1 ? h('button', { type: 'button', dataset: { fk: 'wz-back' }, text: t('wz.back'), onclick: () => { w.step -= 1; w.error = null; paint(); } }) : null,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', dataset: { fk: 'wz-cancel' }, text: t('common.cancel'), onclick: () => dlg.close() }),
      w.step < 3
        ? h('button', { type: 'button', class: 'primary', dataset: { fk: 'wz-next' }, disabled: !canNext(), text: t('wz.next'), onclick: () => { if (canNext()) { w.step += 1; paint(); } } })
        : h('button', { type: 'button', class: 'primary', dataset: { fk: 'wz-finish' }, disabled: w.busy, text: w.busy ? t('wz.adding') : t('wz.finish'), onclick: () => finish() }),
    ]);
  }
  function paint() {
    if (!w) return;
    ctx.rerender(stepper, () => [1, 2, 3].map((n) => h('li', { class: [w.step === n && 'on', w.step > n && 'done'], 'aria-current': w.step === n ? 'step' : null, dataset: { key: `st:${n}` } },
      h('span', { class: 'n', text: String(n) }), h('span', { text: t(`wz.step.${n}`) }))));
    ctx.rerender(body, () => [
      ...(w.step === 1 ? step1() : w.step === 2 ? step2() : step3()),
      w.error ? h('div', { class: 'error', role: 'alert', dataset: { key: 'wz-error' } }, h('strong', { text: w.error.title }), w.error.message ? h('span', { text: w.error.message }) : null, h('span', { text: w.error.hint || t('wz.try_again') })) : null,
    ]);
    paintFoot();
  }
  let stepper;

  function open(kind = 'usb') {
    w = fresh(KINDS.includes(kind) ? kind : 'usb');
    ctx.clear(dlg);
    stepper = h('ol', { class: 'wz-stepper', 'aria-label': t('wz.steps') });
    body = h('div', { class: 'task-body wz-body' });
    foot = h('div', { class: 'actions wz-foot' });
    dlg.append(h('div', { class: 'dlg-head task-head' }, h('h2', { id: 'wizard-title', text: t('wz.title') }), stepper, closeX(ctx, dlg)), body, foot);
    paint();
    showDialog(ctx, dlg, { backdrop: false });
    dlg.querySelector(`[data-fk="wz-kind:${w.kind}"]`)?.focus?.();
    if (w.kind === 'usb') ctx.serialView?.refresh?.()?.then?.(() => paint());
    return dlg;
  }

  return { open, state: () => (w ? { ...w } : null), paint };
}
