// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Settings, About (F1) and the shortcuts sheet.

import { dataFolderFrom, diagnosticsText, userFromPath } from '../lib/diagnostics.js';
import { rerender } from '../lib/dom.js';
import { KEYMAP } from '../lib/keys.js';
import { describeGesture } from '../lib/mapstyle.js';
import { describeHome, homeLabel, makeHome } from '../lib/place.js';
import { BRAND, COPYRIGHT, DEMO, DISCLOSURE_HEAD, DISCLOSURE_ROWS, DISCLOSURE_TAIL, EXTRA_PARTY, LICENCE, LIMITS, LINKS, THIRD_PARTY, TRADEMARK } from '../lib/notices.js';
import { AGENT_COMMAND, CONTRACTS_VERSION, OSM_COPYRIGHT, STUDIO_VERSION, TWINISE_CTA } from '../lib/version.js';
import { closeX, copyText, externalLink, showDialog } from './common.js';

const APPROVAL_MODES = ['desktop', 'agent', 'off'];

function closeButton(ctx, dlg) {
  return ctx.h('button', { type: 'button', text: ctx.t('common.close'), onclick: () => dlg.close() });
}

export function mountDialogs(ctx) {
  const { h, clear, t } = ctx;

  // ---------- About ----------
  // Short by default: who made it, the versions, three steps to get going, links, and the Powered-by block. What is
  // running (with Copy diagnostics) and the licences and credits are one tab away.
  const about = ctx.el('dlg-about');
  let aboutTab = 'overview';
  let aboutInfo = {};

  async function loadAboutInfo() {
    const call = (m) => ctx.rpc.call(m, {}).catch(() => null);
    const [status, settings, toolchain, sketches] = await Promise.all([call('system.status'), call('settings.show'), call('toolchain.status'), call('sketch.list')]);
    const dir = (sketches?.sketches || []).map((x) => x.dir).find(Boolean) || '';
    aboutInfo = { status: status || ctx.store.state.status, settings: settings?.settings || null, toolchain, dataDir: dataFolderFrom(dir), user: userFromPath(dir) };
    if (about.open) paintAbout();
  }

  function info() {
    const st = ctx.store.state;
    return {
      studio: STUDIO_VERSION, contracts: CONTRACTS_VERSION, conn: st.conn, status: aboutInfo.status || st.status, settings: aboutInfo.settings,
      toolchain: aboutInfo.toolchain, theme: st.theme, language: t.lang, address: ctx.win?.location?.origin || '', map3d: !!ctx.mapIsReal,
      dataDir: aboutInfo.dataDir ? aboutInfo.dataDir.replace(/^(?:\/home|\/Users|\/var\/home)\/[^/]+/, '~') : '', user: aboutInfo.user,
      userAgent: ctx.win?.navigator?.userAgent ? ctx.win.navigator.userAgent.replace(/\s*\(.*?\)\s*/g, ' ').trim() : '',
    };
  }

  function overviewTab() {
    const link = (href, label, id) => h('li', {}, externalLink(ctx, href, label, { id }));
    return [
      h('section', { class: 'about-steps', 'aria-labelledby': 'about-start' },
        h('h3', { id: 'about-start', text: t('about.start') }),
        h('ol', {},
          h('li', {}, h('strong', { text: t('about.step1') }), ' ', h('span', { class: 'muted', text: t('about.step1_more') })),
          h('li', {}, h('strong', { text: t('about.step2') }), ' ', h('span', { class: 'muted', text: t('about.step2_more') })),
          h('li', {}, h('strong', { text: t('about.step3') }), ' ', h('code', { class: 'mono', text: AGENT_COMMAND }), ' ',
            h('button', { type: 'button', class: 'small ghost', id: 'about-copy-agent', text: t('common.copy'), onclick: () => copyText(ctx, AGENT_COMMAND) })))),
      h('section', { class: 'about-links', 'aria-labelledby': 'about-links-title' },
        h('h3', { id: 'about-links-title', text: t('about.links') }),
        h('ul', { class: 'link-list' },
          link(LINKS.readme, t('about.link_readme'), 'about-readme'),
          link(LINKS.agent, t('about.link_agent'), 'about-agent'),
          link(LINKS.doctor, t('about.link_doctor'), 'about-doctor'),
          link(LINKS.issue, t('about.link_issue'), 'about-issue'),
          link(LINKS.licence, t('about.link_licence'), 'about-licence'),
          link(LINKS.notices, t('about.link_notices'), 'about-notices'),
          h('li', {}, h('button', { type: 'button', class: 'link', id: 'about-shortcuts', text: t('about.link_shortcuts'), onclick: () => { about.close(); openShortcuts(); } })))),
      // The brand block: the only Twinise surface in the studio. Twinise brand rules, not the desktop theme.
      h('section', { class: 'brand', 'aria-label': BRAND.mark },
        h('span', { class: 'corner c-tl', 'aria-hidden': 'true' }), h('span', { class: 'corner c-tr', 'aria-hidden': 'true' }),
        h('span', { class: 'corner c-bl', 'aria-hidden': 'true' }), h('span', { class: 'corner c-br', 'aria-hidden': 'true' }),
        h('img', { class: 'lockup', src: 'brand/powered-by-twinise-dark.svg', alt: BRAND.mark, width: '266', height: '48' }),
        h('p', { class: 'owner', text: BRAND.owner }),
        h('p', { class: 'clarifier', text: BRAND.clarifier }),
        externalLink(ctx, TWINISE_CTA, BRAND.cta, { id: 'twinise-cta' })),
    ];
  }

  function runningTab() {
    const i = info();
    const st = i.status || {};
    const set = i.settings || {};
    const tc = i.toolchain;
    const nr = t('about.not_reported');
    const rows = [
      [t('about.run_service'), i.conn === 'open' ? (Number.isFinite(st.uptime_s) ? t('about.run_connected', Math.max(1, Math.round(st.uptime_s / 60))) : t('about.run_connected_short')) : t('conn.closed')],
      [t('about.runtime_version'), st.version || nr],
      [t('about.contracts_version'), String(st.contracts_version || CONTRACTS_VERSION)],
      [t('about.run_address'), i.address || nr],
      [t('about.run_data'), i.dataDir || nr],
      [t('about.run_approval'), set.approval_mode || st.approval_mode ? t(`settings.approval_choice_${set.approval_mode || st.approval_mode}`) : nr],
      [t('about.run_network'), set.network === undefined ? nr : set.network ? t('about.on') : t('about.off')],
      [t('about.run_lan'), st.link?.lan ? t('about.on') : t('about.off')],
      [t('about.run_toolchain'), tc ? (tc.arduino_cli ? `arduino-cli ${tc.arduino_cli.version}` : t('about.not_installed')) : nr],
      [t('about.run_boards'), tc ? ((tc.platforms || []).map((p) => `${p.id} ${p.version}`).join(', ') || t('about.none')) : nr],
      [t('about.run_catalogue'), nr],
      [t('about.run_theme'), i.theme ? t('about.theme_desktop', t(`about.mode_${i.theme.mode}`)) : t('about.theme_default')],
      [t('about.run_map'), i.map3d ? t('about.map_3d') : t('about.map_plan')],
    ];
    const note = h('p', { class: 'hint', id: 'diag-note', 'aria-live': 'polite' });
    return [
      h('dl', { class: 'kv about-running' }, rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: String(v) })])),
      h('div', { class: 'actions start' },
        h('button', { type: 'button', id: 'about-diagnostics', class: 'primary', text: t('about.copy_diag'), onclick: async () => {
          const d = diagnosticsText(info(), t);
          await copyText(ctx, d.text);
          const n = about.querySelector('[id="diag-note"]');
          if (n) n.textContent = t('about.diag_note');
        } })),
      h('p', { class: 'hint', text: t('about.diag_what') }),
      note,
    ];
  }

  function legalTab() {
    return [
      h('h3', { text: t('about.licence') }),
      h('p', { text: `${LICENCE} ${COPYRIGHT}.` }),
      h('p', { class: 'muted', text: TRADEMARK }),
      h('h3', { text: t('about.limits') }),
      h('p', { text: LIMITS }),
      h('h3', { text: t('about.demo') }),
      h('p', { text: `${DEMO.credit} ${DEMO.replayed(DEMO.recorded)}` }),
      h('p', { class: 'muted', text: DEMO.citation }),
      h('p', { class: 'muted', text: DEMO.noAffiliation }),
      h('p', {}, externalLink(ctx, OSM_COPYRIGHT, t('about.osm_link'))),
      h('details', { class: 'about-fold', id: 'about-third-party' },
        h('summary', { text: t('about.notices') }),
        h('ul', {}, [...THIRD_PARTY, ...EXTRA_PARTY].map((n) => h('li', {}, h('strong', { text: n.name }), ` · ${n.licence} · ${n.note}`))),
        h('p', { class: 'muted', text: t('about.notices_file') })),
      h('details', { class: 'about-fold', id: 'about-network' },
        h('summary', { text: t('about.network') }),
        h('table', { class: 'disclosure' },
          h('thead', {}, h('tr', {}, DISCLOSURE_HEAD.map((c) => h('th', { scope: 'col', text: c })))),
          h('tbody', {}, DISCLOSURE_ROWS.map((r) => h('tr', {}, r.map((c) => h('td', { text: c })))))),
        h('p', { class: 'muted', text: DISCLOSURE_TAIL })),
    ];
  }

  function paintAbout() {
    const tabs = [['overview', t('about.tab_overview')], ['running', t('about.tab_running')], ['legal', t('about.tab_legal')]];
    const st = ctx.store.state;
    const runtime = (aboutInfo.status || st.status)?.version;
    const body = { overview: overviewTab, running: runningTab, legal: legalTab }[aboutTab]();
    rerender(about, () => [h('div', { class: 'about-body', dataset: { key: 'about-body' } },
      h('div', { class: 'about-head dlg-head' },
        h('img', { class: 'about-mark', src: 'brand/twinlet-mark.svg', alt: '', width: '40', height: '40' }),
        h('div', { class: 'about-id' },
          h('h2', { id: 'about-title', tabindex: '-1', text: t('about.title') }),
          h('p', { class: 'about-what', text: t('about.what') }),
          h('p', { class: 'muted about-versions' },
            t('about.v_studio', STUDIO_VERSION), ' · ', t('about.v_runtime'), ' ', h('span', { id: 'about-runtime', text: runtime || t('about.unknown') }),
            ' · ', t('about.v_contracts', CONTRACTS_VERSION))),
        closeX(ctx, about)),
      h('div', { class: 'tabs', role: 'tablist', 'aria-label': t('about.title') }, tabs.map(([k, label]) => h('button', {
        type: 'button', role: 'tab', id: `about-tab-${k}`, 'aria-selected': String(aboutTab === k), 'aria-controls': 'about-panel', tabindex: aboutTab === k ? '0' : '-1', text: label,
        onclick: () => { aboutTab = k; paintAbout(); },
        onkeydown: (ev) => {
          const i = tabs.findIndex(([x]) => x === k);
          const n = ev.key === 'ArrowRight' ? i + 1 : ev.key === 'ArrowLeft' ? i - 1 : ev.key === 'Home' ? 0 : ev.key === 'End' ? tabs.length - 1 : null;
          if (n === null) return;
          ev.preventDefault();
          aboutTab = tabs[(n + tabs.length) % tabs.length][0];
          paintAbout();
          about.querySelector(`[id="about-tab-${aboutTab}"]`)?.focus();
        },
      }))),
      h('div', { class: 'about-panel', id: 'about-panel', role: 'tabpanel', 'aria-labelledby': `about-tab-${aboutTab}`, dataset: { key: `panel:${aboutTab}` } }, body))]);
  }

  function openAbout(tab = 'overview') {
    aboutTab = typeof tab === 'string' ? tab : 'overview';
    clear(about);
    paintAbout();
    showDialog(ctx, about);
    about.querySelector('[id="about-title"]')?.focus();
    loadAboutInfo();
  }

  // ---------- Shortcuts ----------
  const shortcuts = ctx.el('dlg-shortcuts');
  function openShortcuts() {
    clear(shortcuts);
    shortcuts.appendChild(h('div', {},
      h('h2', { id: 'shortcuts-title', text: t('keys.title') }),
      h('div', { class: 'shortcuts-grid' }, KEYMAP.flatMap((k) => [h('kbd', { text: k.keys }), h('span', { text: t(k.label) })])),
      movingSection(),
      h('p', { class: 'hint', text: t('keys.q_note') }),
      h('div', { class: 'actions' }, closeButton(ctx, shortcuts))));
    shortcuts.firstChild.insertBefore(h('div', { class: 'dlg-head' }, shortcuts.querySelector('[id="shortcuts-title"]'), closeX(ctx, shortcuts)), shortcuts.firstChild.firstChild);
    showDialog(ctx, shortcuts);
  }

  /** "Moving around the map": a small drawing of what an Orbit drag does, and mouse / touchpad / touch side by side. */
  function movingSection() {
    const { s } = ctx;
    const row = (name, m, p, tc) => h('tr', {}, h('th', { scope: 'row', text: t(`keys.row_${name}`) }), h('td', { text: t(m) }), h('td', { text: t(p) }), h('td', { text: t(tc) }));
    const diagram = s('svg', { viewBox: '0 0 236 84', width: 236, height: 84, role: 'img', 'aria-label': t('keys.diagram_label'), class: 'moving-diagram' },
      s('path', { d: 'M14 64h92L88 42H32z', class: 'md-ground' }),
      s('path', { d: 'M50 56V36l10-5 10 5v20l-10 5z', class: 'md-block' }),
      s('path', { d: 'M50 36l10 5 10-5M60 41v20', class: 'md-block' }),
      s('path', { d: 'M18 68c10 12 78 12 88 0', class: 'md-arrow' }),
      s('path', { d: 'M100 69 106 68v6', class: 'md-arrow' }),
      s('path', { d: 'M116 66c9-13 9-34 0-48', class: 'md-arrow' }),
      s('path', { d: 'M111 21l5-4 3 6', class: 'md-arrow' }),
      s('text', { x: 132, y: 36, class: 'md-text' }, `↔ ${t('keys.diagram_turn')}`),
      s('text', { x: 132, y: 56, class: 'md-text' }, `↕ ${t('keys.diagram_tilt')}`));
    return h('section', { class: 'moving', 'aria-labelledby': 'moving-title' },
      h('h3', { id: 'moving-title', text: t('keys.moving') }),
      diagram,
      h('table', { class: 'moving-table' },
        h('thead', {}, h('tr', {}, h('td'), h('th', { scope: 'col', text: t('keys.col_mouse') }), h('th', { scope: 'col', text: t('keys.col_touchpad') }), h('th', { scope: 'col', text: t('keys.col_touch') }))),
        h('tbody', {},
          row('move', 'keys.mouse_move', 'keys.pad_move', 'keys.touch_move'),
          row('turn', 'keys.mouse_turn', 'keys.pad_turn', 'keys.touch_turn'),
          row('zoom', 'keys.mouse_zoom', 'keys.pad_zoom', 'keys.touch_zoom'))),
      h('p', { class: 'hint', text: t('keys.moving_note') }));
  }

  /**
   * Settings > Navigation: the Pan / Orbit choice and what a touchpad's two-finger scroll does (both kept by the map
   * chrome, the same as its toolbar), and a readout of the last gesture with a box to try one, so a person can see
   * what Twinlet made of their touchpad or mouse.
   */
  function navigationFieldset(dlg) {
    const mc = ctx.mapChrome;
    const navApi = ctx.map?.ext?.nav;
    if (!mc) return null;
    // name: the radio group (and id prefix); words: the catalogue prefix of each choice's label.
    const radios = (name, words, values, current, label, disabled, pick) => h('div', { role: 'radiogroup', 'aria-label': label },
      values.map((v) => {
        const input = h('input', { type: 'radio', name, id: `${name}-${v}`, value: v, checked: v === current, disabled: !!disabled(v) });
        input.addEventListener('change', () => { if (input.checked) pick(v); });
        return h('label', { class: 'field-row', for: `${name}-${v}` }, input, h('span', { text: t(`${words}_${v}`) }));
      }));
    const readout = h('output', { id: 'nav-diag', class: 'nav-diag', 'aria-live': 'polite' });
    const paint = (g) => { readout.textContent = describeGesture(t, g); };
    paint(navApi?.lastGesture?.() || null);
    const tryBox = h('div', { id: 'nav-try', class: 'nav-try', tabindex: '0', 'aria-describedby': 'nav-diag' }, t('settings.nav_try'));
    const off = navApi?.onGesture?.(paint);
    const detach = navApi?.probe?.(tryBox, paint);
    dlg.addEventListener('close', () => { off?.(); detach?.(); }, { once: true });
    return h('fieldset', { id: 'set-nav' }, h('legend', { text: t('settings.nav') }),
      h('p', { class: 'field-label', text: t('settings.nav_mode') }),
      radios('set-nav-mode', 'settings.nav_mode', ['pan', 'orbit'], mc.navMode(), t('settings.nav_mode'), (v) => v === 'orbit' && !mc.canOrbit(), (v) => mc.setNavMode(v)),
      mc.canOrbit() ? null : h('p', { class: 'hint', text: t('settings.nav_plan') }),
      h('p', { class: 'field-label', text: t('settings.nav_touchpad') }),
      radios('set-nav-touchpad', 'settings.nav_touchpad', ['pan', 'zoom'], mc.touchpad(), t('settings.nav_touchpad'), () => false, (v) => mc.setTouchpad(v)),
      h('p', { class: 'hint', text: t('settings.nav_touchpad_hint') }),
      h('div', { class: 'nav-seen' }, h('span', { class: 'field-label', text: t('settings.nav_seen') }), readout),
      tryBox);
  }

  // ---------- Settings ----------
  const settings = ctx.el('dlg-settings');
  async function openSettings() {
    clear(settings);
    const wrap = h('div', {}, h('div', { class: 'dlg-head' }, h('h2', { id: 'settings-title', text: t('settings.title') }), closeX(ctx, settings)));
    settings.appendChild(wrap);
    showDialog(ctx, settings);

    const [wifi, status, mapInfo, shown] = await Promise.all([
      ctx.rpc.call('wifi.list', {}).catch(() => ({ networks: [] })),
      ctx.rpc.call('system.status', {}).catch(() => ctx.store.state.status),
      ctx.rpc.call('map.show', {}).catch(() => ctx.store.state.map),
      ctx.rpc.call('settings.show', {}).catch(() => null),
    ]);
    // A studio session counts as a person, so it may change these (settings.set, class `human`). Without an answer
    // from settings.show the values are shown read-only from system.status and map.show.
    let current = shown?.settings || null;

    // Wi-Fi: passwords are only ever typed here or in `twinlet wifi add`, and never read back.
    const ssid = h('input', { id: 'wifi-ssid', type: 'text', maxlength: 32, required: true, autocomplete: 'off', spellcheck: 'false' });
    const pass = h('input', { id: 'wifi-pass', type: 'password', maxlength: 63, required: true, autocomplete: 'new-password' });
    const def = h('input', { id: 'wifi-default', type: 'checkbox', checked: true });
    const wifiList = h('ul', { class: 'rows' });
    const renderWifi = (nets) => {
      clear(wifiList);
      if (!nets.length) wifiList.appendChild(h('li', { class: 'empty', text: t('settings.wifi_none') }));
      for (const n of nets) {
        wifiList.appendChild(h('li', { class: 'row' },
          h('span', { class: 'shape', 'aria-hidden': 'true', text: n.default ? '★' : '·' }),
          h('span', { class: 'name', text: n.ssid }),
          h('button', { type: 'button', class: 'ghost', text: t('common.remove'), 'aria-label': t('settings.wifi_remove', n.ssid), onclick: async () => {
            try { await ctx.rpc.call('wifi.set', { ssid: n.ssid, password: null }); renderWifi((await ctx.rpc.call('wifi.list', {})).networks || []); } catch (err) { ctx.toaster.error(err); }
          } })));
      }
    };
    renderWifi(wifi.networks || []);
    wrap.appendChild(h('fieldset', {},
      h('legend', { text: t('settings.wifi') }),
      h('p', { class: 'hint', text: t('settings.wifi_hint') }),
      wifiList,
      h('form', { class: 'field-row', onsubmit: async (ev) => {
        ev.preventDefault();
        try {
          await ctx.rpc.call('wifi.set', { ssid: ssid.value, password: pass.value, default: def.checked });
          pass.value = '';
          ssid.value = '';
          renderWifi((await ctx.rpc.call('wifi.list', {})).networks || []);
          ctx.toaster.toast({ title: t('settings.wifi_saved') });
        } catch (err) {
          pass.value = '';
          ctx.toaster.error(err);
        }
      } },
      h('label', { for: 'wifi-ssid', text: t('settings.ssid') }), ssid,
      h('label', { for: 'wifi-pass', text: t('settings.password') }), pass,
      h('label', { class: 'field-row' }, def, h('span', { text: t('settings.default') })),
      h('button', { type: 'submit', text: t('common.save') }))));

    // LAN listening
    const lan = h('input', { type: 'checkbox', id: 'set-lan', checked: !!status?.link?.lan });
    const lanNote = h('p', { class: 'hint', text: status?.link?.lan ? t('settings.lan_on', (status.link.addresses || []).join(', ') || '—', status.link.port) : t('settings.lan_off') });
    lan.addEventListener('change', async () => {
      const want = lan.checked;
      try {
        const r = await ctx.approvals.act('link.set_lan', { enabled: want });
        lanNote.textContent = r.lan ? t('settings.lan_on', (r.addresses || []).join(', ') || '—', status?.link?.port ?? '') : t('settings.lan_off');
        lan.checked = !!r.lan;
      } catch (err) {
        lan.checked = !want;
        ctx.toaster.error(err);
      }
    });
    wrap.appendChild(h('fieldset', {}, h('legend', { text: t('settings.lan') }),
      h('label', { class: 'field-row', for: 'set-lan' }, lan, h('span', { text: t('settings.lan_label') })),
      lanNote,
      h('p', { class: 'hint', text: t('settings.lan_warning') })));

    wrap.appendChild(approvalFieldset(current, status?.approval_mode || 'desktop'));

    // Map home and internet features
    const network = current ? current.network : mapInfo?.network;
    const netBox = h('input', { type: 'checkbox', id: 'set-network', checked: !!network, disabled: !current });
    const netNote = h('p', { class: 'hint', text: network ? t('settings.network_on') : t('settings.network_off') });
    netBox.addEventListener('change', async () => {
      const want = netBox.checked;
      const next = await change({ network: want });
      netBox.checked = next ? !!next.network : !want;
      netNote.textContent = netBox.checked ? t('settings.network_on') : t('settings.network_off');
      if (next) ctx.store.state.map.network = !!next.network;
    });
    // Home: what it is (its label, else its position), Go home, and Make the current view the home. Both go through
    // the map chrome (ui/mapchrome.js), which names the place in a toast with Undo; the Home button on the map does
    // the same.
    const homeText = (home) => (home ? t('settings.home_is', describeHome(home)) : t('settings.home_none'));
    const homeLine = h('p', { id: 'set-home-label', text: homeText(mapInfo?.home) });
    const goHomeBtn = h('button', { type: 'button', id: 'set-home-go', text: t('settings.home_go'), disabled: !mapInfo?.home, onclick: async () => {
      settings.close();
      await ctx.mapChrome?.goHome();
    } });
    wrap.appendChild(h('fieldset', {}, h('legend', { text: t('settings.map') }),
      homeLine,
      h('div', { class: 'field-row' }, goHomeBtn,
        h('button', { type: 'button', id: 'set-home-here', text: t('settings.home_set'), onclick: async () => {
          try {
            let home = null;
            if (ctx.mapChrome?.setHomeHere) home = await ctx.mapChrome.setHomeHere();
            else {
              const cam = await ctx.map.call('getCamera');
              home = makeHome(cam, homeLabel(cam, { areas: ctx.store.state.map?.areas || [] }));
              await ctx.rpc.call('map.set_home', { home });
              ctx.toaster.toast({ title: t('mapui.home_set', describeHome(home)) });
            }
            if (home) { homeLine.textContent = homeText(home); goHomeBtn.disabled = false; }
          } catch (err) { ctx.toaster.error(err); }
        } })),
      h('label', { class: 'field-row', for: 'set-network' }, netBox, h('span', { text: t('settings.network_label') })),
      netNote));

    const navSet = navigationFieldset(settings);
    if (navSet) wrap.appendChild(navSet);

    // The studio window's rendering path: read by `twinlet studio` when it starts the window.
    const soft = h('input', { type: 'checkbox', id: 'set-rendering', checked: current?.rendering === 'software', disabled: !current });
    soft.addEventListener('change', async () => {
      const want = soft.checked;
      const next = await change({ rendering: want ? 'software' : 'auto' });
      soft.checked = next ? next.rendering === 'software' : !want;
      if (next) ctx.toaster.toast({ title: t('settings.rendering_saved') });
    });
    wrap.appendChild(h('fieldset', {}, h('legend', { text: t('settings.rendering') }),
      h('label', { class: 'field-row', for: 'set-rendering' }, soft, h('span', { text: t('settings.rendering_label') })),
      h('p', { class: 'hint', text: t('settings.rendering_hint') })));

    // Checks
    const checks = h('ul', { class: 'rows' });
    wrap.appendChild(h('fieldset', {}, h('legend', { text: t('settings.doctor') }),
      h('button', { type: 'button', text: t('settings.doctor_run'), onclick: async () => {
        clear(checks);
        try {
          const r = await ctx.rpc.call('system.doctor', {});
          for (const c of r.checks || []) {
            checks.appendChild(h('li', { class: 'row' },
              h('span', { class: 'shape', 'aria-hidden': 'true', text: c.ok ? '✓' : '×' }),
              h('span', { class: 'name' }, h('span', { class: 'sr-only', text: c.ok ? t('settings.check_ok') : t('settings.check_bad') }), c.title),
              h('span'),
              c.detail || c.fix ? h('span', { class: 'sub', text: [c.detail, c.fix].filter(Boolean).join(' · ') }) : null));
          }
        } catch (err) { ctx.toaster.error(err); }
      } }), checks));

    wrap.appendChild(h('p', { class: 'hint', text: current ? t('settings.stored') : t('settings.read_only') }));
    wrap.appendChild(h('div', { class: 'actions' }, closeButton(ctx, settings)));

    /** settings.set with one change; resolves to the new Settings, or null after showing the error. */
    async function change(params) {
      try {
        const r = await ctx.rpc.call('settings.set', params);
        if (r?.settings) current = r.settings;
        return r?.settings || null;
      } catch (err) {
        ctx.toaster.error(err);
        return null;
      }
    }

    function approvalFieldset(now, fallbackMode) {
      const name = 'set-approval';
      let mode = now?.approval_mode || fallbackMode;
      const desc = h('p', { text: t(`settings.approval_${mode}`) });
      const warning = h('p', { class: 'warning', role: 'note', text: t('settings.approval_off_warning') });
      warning.hidden = mode !== 'off';
      const radios = APPROVAL_MODES.map((m) => h('input', { type: 'radio', name, id: `${name}-${m}`, value: m, checked: m === mode, disabled: !now }));
      const show = (m) => {
        for (const r of radios) r.checked = r.value === m;
        desc.textContent = t(`settings.approval_${m}`);
        warning.hidden = m !== 'off';
      };
      for (const r of radios) {
        r.addEventListener('change', async () => {
          if (!r.checked || r.value === mode) return;
          const want = r.value;
          // Off means nothing asks before a real device changes: say so and ask once more.
          if (want === 'off') {
            const ok = await ctx.prompt({ title: t('settings.approval_off_title'), intro: t('settings.approval_off_warning'), fields: [], submit: t('settings.approval_off_confirm') });
            if (!ok) return show(mode);
          }
          const next = await change({ approval_mode: want });
          if (next) mode = next.approval_mode;
          show(mode);
          if (next) ctx.toaster.toast({ title: t('settings.approval_saved') });
        });
      }
      return h('fieldset', {}, h('legend', { text: t('settings.approval') }),
        h('div', { role: 'radiogroup', 'aria-label': t('settings.approval') },
          APPROVAL_MODES.map((m, i) => h('label', { class: 'field-row', for: `${name}-${m}` }, radios[i], h('span', { text: t(`settings.approval_choice_${m}`) })))),
        desc, warning);
    }
  }

  // About can open before the first snapshot (studio.open with view "about"): fill in the runtime when it arrives.
  ctx.store.subscribe((changes, st) => {
    if (!changes.includes('status') || !about.open) return;
    const dd = about.querySelector('[id="about-runtime"]');
    if (dd) dd.textContent = st.status?.version || t('about.unknown');
  });

  ctx.el('btn-about').addEventListener('click', () => openAbout());
  ctx.el('btn-shortcuts').addEventListener('click', openShortcuts);
  ctx.el('btn-settings').addEventListener('click', openSettings);
  return { openAbout, openShortcuts, openSettings };
}
