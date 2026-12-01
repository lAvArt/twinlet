// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Settings, About (F1) and the shortcuts sheet.

import { KEYMAP } from '../lib/keys.js';
import { BRAND, COPYRIGHT, DEMO, DISCLOSURE_HEAD, DISCLOSURE_ROWS, DISCLOSURE_TAIL, LICENCE, LIMITS, THIRD_PARTY, TRADEMARK } from '../lib/notices.js';
import { OSM_COPYRIGHT, STUDIO_VERSION, TWINISE_CTA } from '../lib/version.js';
import { externalLink } from './common.js';

function closeButton(ctx, dlg) {
  return ctx.h('button', { type: 'button', text: ctx.t('common.close'), onclick: () => dlg.close() });
}

export function mountDialogs(ctx) {
  const { h, clear, t } = ctx;

  // ---------- About ----------
  const about = ctx.el('dlg-about');
  function openAbout() {
    clear(about);
    const st = ctx.store.state;
    const daemon = st.status?.version;
    const body = h('div', { class: 'about-body' },
      h('h2', { id: 'about-title', text: t('about.title') }),
      h('p', { text: t('about.what') }),
      h('dl', { class: 'kv' },
        h('dt', { text: t('about.studio_version') }), h('dd', { text: STUDIO_VERSION }),
        h('dt', { text: t('about.runtime_version') }), h('dd', { text: daemon || t('about.unknown') })),
      h('h3', { text: t('about.licence') }),
      h('p', { text: `${LICENCE} ${COPYRIGHT}.` }),
      h('p', { class: 'muted', text: TRADEMARK }),
      h('h3', { text: t('about.notices') }),
      h('ul', {}, THIRD_PARTY.map((n) => h('li', {}, h('strong', { text: n.name }), ` · ${n.licence} · ${n.note}`)),
        h('li', {}, externalLink(ctx, OSM_COPYRIGHT, t('about.osm_link')))),
      h('p', { class: 'muted', text: t('about.notices_file') }),
      h('h3', { text: t('about.demo') }),
      h('p', { text: `${DEMO.credit} ${DEMO.replayed(DEMO.recorded)}` }),
      h('p', { class: 'muted', text: DEMO.citation }),
      h('p', { class: 'muted', text: DEMO.noAffiliation }),
      h('h3', { text: t('about.network') }),
      h('table', { class: 'disclosure' },
        h('thead', {}, h('tr', {}, DISCLOSURE_HEAD.map((c) => h('th', { scope: 'col', text: c })))),
        h('tbody', {}, DISCLOSURE_ROWS.map((r) => h('tr', {}, r.map((c) => h('td', { text: c })))))),
      h('p', { class: 'muted', text: DISCLOSURE_TAIL }),
      h('h3', { text: t('about.limits') }),
      h('p', { text: LIMITS }),
      // The brand block: the only Twinise surface in the studio. Twinise brand rules, not the desktop theme.
      h('section', { class: 'brand', 'aria-label': BRAND.mark },
        h('span', { class: 'corner c-tl', 'aria-hidden': 'true' }), h('span', { class: 'corner c-tr', 'aria-hidden': 'true' }),
        h('span', { class: 'corner c-bl', 'aria-hidden': 'true' }), h('span', { class: 'corner c-br', 'aria-hidden': 'true' }),
        h('img', { class: 'lockup', src: 'brand/powered-by-twinise-dark.svg', alt: BRAND.mark, width: '266', height: '48' }),
        h('p', { class: 'owner', text: BRAND.owner }),
        h('p', { class: 'clarifier', text: BRAND.clarifier }),
        externalLink(ctx, TWINISE_CTA, BRAND.cta, { id: 'twinise-cta' })),
      h('div', { class: 'actions' }, closeButton(ctx, about)));
    about.appendChild(body);
    about.showModal();
    about.querySelector('h2').setAttribute('tabindex', '-1');
    about.querySelector('h2').focus();
  }

  // ---------- Shortcuts ----------
  const shortcuts = ctx.el('dlg-shortcuts');
  function openShortcuts() {
    clear(shortcuts);
    shortcuts.appendChild(h('div', {},
      h('h2', { id: 'shortcuts-title', text: t('keys.title') }),
      h('div', { class: 'shortcuts-grid' }, KEYMAP.flatMap((k) => [h('kbd', { text: k.keys }), h('span', { text: t(k.label) })])),
      h('p', { class: 'hint', text: t('keys.q_note') }),
      h('div', { class: 'actions' }, closeButton(ctx, shortcuts))));
    shortcuts.showModal();
  }

  // ---------- Settings ----------
  const settings = ctx.el('dlg-settings');
  async function openSettings() {
    clear(settings);
    const wrap = h('div', {}, h('h2', { id: 'settings-title', text: t('settings.title') }));
    settings.appendChild(wrap);
    settings.showModal();

    const [wifi, status, mapInfo] = await Promise.all([
      ctx.rpc.call('wifi.list', {}).catch(() => ({ networks: [] })),
      ctx.rpc.call('system.status', {}).catch(() => ctx.store.state.status),
      ctx.rpc.call('map.show', {}).catch(() => ctx.store.state.map),
    ]);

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

    // Approval mode: shown, not editable here (the control API has no setter; see HANDOFF contract issues).
    const mode = status?.approval_mode || 'desktop';
    wrap.appendChild(h('fieldset', {}, h('legend', { text: t('settings.approval') }),
      h('p', { text: t(`settings.approval_${mode}`) }),
      h('p', { class: 'hint' }, t('settings.approval_how'), ' ', h('code', { text: '[safety] approval = "desktop" | "agent" | "off"' }))));

    // Map home and network features
    const network = mapInfo?.network;
    wrap.appendChild(h('fieldset', {}, h('legend', { text: t('settings.map') }),
      h('p', { text: mapInfo?.home ? t('settings.home_is', mapInfo.home.label || `${mapInfo.home.lat.toFixed(4)}, ${mapInfo.home.lon.toFixed(4)}`) : t('settings.home_none') }),
      h('button', { type: 'button', text: t('settings.home_set'), onclick: async () => {
        try {
          const cam = await ctx.map.call('getCamera');
          await ctx.rpc.call('map.set_home', { home: { lat: cam.lat, lon: cam.lon, zoom: cam.zoom ?? 16 } });
          ctx.toaster.toast({ title: t('settings.home_saved') });
        } catch (err) { ctx.toaster.error(err); }
      } }),
      h('p', { class: 'hint', text: network ? t('settings.network_on') : t('settings.network_off') }),
      h('p', { class: 'hint' }, t('settings.network_how'), ' ', h('code', { text: 'map.network = false · map.geocoder = "off"' }))));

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

    wrap.appendChild(h('div', { class: 'actions' }, closeButton(ctx, settings)));
  }

  ctx.el('btn-about').addEventListener('click', openAbout);
  ctx.el('btn-shortcuts').addEventListener('click', openShortcuts);
  ctx.el('btn-settings').addEventListener('click', openSettings);
  return { openAbout, openShortcuts, openSettings };
}
