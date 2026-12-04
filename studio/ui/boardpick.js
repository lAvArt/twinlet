// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// "Which board is it?": the board model picker of the device Settings and the add-a-device wizard
// (docs/design/11-studio-ia.md § 12.7). The likely boards first (the one chosen now, then the port's candidates with
// why), the "several chips share this USB id" ambiguity in words, then the whole catalogue (lib/boards.js) by search,
// family chips and, inside ESP32, chip chips. Resolves to an FQBN, '' for "Not sure" (no board), or null (cancelled).

import { FAMILIES, familyChips, familyCounts, likelyBoards, searchBoards } from '../lib/boards.js';
import { closeX, showDialog } from './common.js';

const SHOWN = 120;

export function openBoardPicker(ctx, { catalogue, device = null, port = null, current = '' } = {}) {
  const { h, t } = ctx;
  const dlg = ctx.el('dlg-board');
  const cat = catalogue || { chips: [], boards: [] };
  const likely = likelyBoards(cat, { device: current ? { board: current } : device, port });
  const counts = familyCounts(cat);
  // When several chips share the port's USB id nothing is chosen for you: the person picks the one on their desk.
  const st = { q: '', family: null, chip: null, pick: current || (likely.ambiguous ? '' : likely.list[0]?.fqbn) || '' };
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; resolve(v); dlg.close(); };
    const choose = (fqbn) => { st.pick = fqbn; paint(); };

    function option(b, extra = {}) {
      const on = st.pick === b.fqbn;
      return h('button', {
        type: 'button', role: 'option', class: ['bp-opt', on && 'on'], 'aria-selected': String(on), dataset: { fk: `bp:${extra.where || 'all'}:${b.fqbn}` },
        onclick: () => choose(b.fqbn), ondblclick: () => finish(b.fqbn),
        onkeydown: (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); finish(b.fqbn); } },
      },
      h('span', { class: 'bp-mark', 'aria-hidden': 'true', text: on ? '●' : '○' }),
      h('span', { class: 'bp-name', text: b.name }),
      extra.likely ? h('span', { class: 'bp-tag', text: t('bp.likely') }) : null,
      extra.current ? h('span', { class: 'bp-tag', text: t('bp.current') }) : null,
      h('span', { class: 'bp-fqbn', text: b.fqbn }),
      extra.why ? h('span', { class: 'bp-why', text: extra.why }) : null);
    }

    function paint() {
      const found = searchBoards(cat, { query: st.q, family: st.family, chip: st.chip, limit: 2000 });
      const shown = found.slice(0, SHOWN);
      const chips = st.family ? familyChips(cat, st.family) : [];
      ctx.rerender(body, () => [
        likely.list.length ? h('section', { class: 'bp-likely', dataset: { key: 'likely' }, 'aria-labelledby': 'bp-likely-t' },
          h('h3', { class: 'block-title', id: 'bp-likely-t', text: t('bp.likely_title') }),
          likely.ambiguous ? h('p', { class: 'bp-amb', dataset: { key: 'amb' }, text: t('bp.ambiguous', likely.chips.join(' · ') || '—', likely.usb || '—') }) : null,
          h('div', { role: 'listbox', 'aria-labelledby': 'bp-likely-t', class: 'bp-list' }, likely.list.map((x) => option(x, { where: 'likely', likely: x.likely && !likely.ambiguous, current: x.current, why: x.why })))) : null,
        h('section', { class: 'bp-all', dataset: { key: 'all' }, 'aria-labelledby': 'bp-all-t' },
          h('h3', { class: 'block-title', id: 'bp-all-t', text: t('bp.all_title', cat.boards.length) }),
          h('input', { type: 'search', class: 'bp-search', id: 'bp-search', dataset: { fk: 'bp-search' }, placeholder: t('bp.search'), 'aria-label': t('bp.search'), autocomplete: 'off', spellcheck: 'false',
            oninput: (ev) => { st.q = ev.target.value; paint(); } }),
          h('div', { class: 'filter-chips bp-fams', role: 'radiogroup', 'aria-label': t('bp.families') },
            [null, ...FAMILIES].map((f) => h('button', { type: 'button', role: 'radio', class: 'fchip', 'aria-checked': String(st.family === f), dataset: { fk: `bp-fam:${f || 'all'}` },
              onclick: () => { st.family = f; st.chip = null; paint(); } }, h('span', { text: f ? t(`dm.family.${f}`) : t('dm.chip.all') }), h('span', { class: 'count', text: String(f ? counts[f] : cat.boards.length) })))),
          chips.length > 1 ? h('div', { class: 'filter-chips bp-chips', role: 'radiogroup', 'aria-label': t('bp.chips'), dataset: { key: 'chips' } },
            [null, ...chips].map((c) => h('button', { type: 'button', role: 'radio', class: 'fchip', 'aria-checked': String(st.chip === (c?.id ?? null)), dataset: { fk: `bp-chip:${c?.id || 'all'}` },
              onclick: () => { st.chip = c?.id ?? null; paint(); } }, h('span', { text: c ? c.name : t('dm.chip.all') }), c ? h('span', { class: 'count', text: String(c.count) }) : null))) : null,
          shown.length
            ? h('div', { role: 'listbox', 'aria-labelledby': 'bp-all-t', class: 'bp-list bp-scroll', dataset: { key: 'results' } }, shown.map((b) => option(b)))
            : h('p', { class: 'hint', text: cat.boards.length ? t('bp.none') : t('bp.no_catalogue') }),
          found.length > SHOWN ? h('p', { class: 'hint', dataset: { key: 'more' }, text: t('bp.more', SHOWN, found.length) }) : null),
      ]);
      ctx.rerender(foot, () => [
        h('button', { type: 'button', class: 'tertiary', dataset: { fk: 'bp-none' }, text: t('bp.not_sure'), onclick: () => finish('') }),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', dataset: { fk: 'bp-cancel' }, text: t('common.cancel'), onclick: () => finish(null) }),
        h('button', { type: 'button', class: 'primary', dataset: { fk: 'bp-use' }, disabled: !st.pick, text: t('bp.use'), onclick: () => finish(st.pick) }),
      ]);
    }

    ctx.clear(dlg);
    const body = h('div', { class: 'task-body bp-body' });
    const foot = h('div', { class: 'actions bp-foot' });
    dlg.append(h('div', { class: 'dlg-head task-head' }, h('h2', { id: 'board-title', text: t('bp.title') }), closeX(ctx, dlg)), body, foot);
    dlg.addEventListener('close', function onClose() { dlg.removeEventListener('close', onClose); if (!done) { done = true; resolve(null); } });
    paint();
    showDialog(ctx, dlg, { backdrop: false });
    dlg.querySelector('[data-fk="bp-search"]')?.focus?.();
  });
}
