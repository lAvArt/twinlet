// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// "Copy diagnostics" in About: a plain-text summary a person can paste into a bug report. Only facts about the
// software are collected (versions, modes, counts, yes/no states); then everything goes through `redact`, which
// removes what could identify the person or their place even if it slipped in: home folders and paths with the user
// name, host names, network addresses other than loopback, MAC addresses, serial numbers, tokens and keys, e-mail
// addresses. The summary ends by saying what was left out. Nothing is sent anywhere: the text goes to the clipboard.

const RULES = [
  // [kind, pattern, replacement]
  ['token', /([?&](?:s|token|key)=)[^&\s]+/gi, '$1[removed]'],
  ['email', /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '[e-mail removed]'],
  ['mac', /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, '[MAC removed]'],
  ['address', /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/g, '[address removed]'],
  ['address', /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, '[address removed]'],
  ['path', /(?:\/home|\/Users|\/var\/home)\/[^/\s"']+/g, '~'],
  ['serial', /\b(?:serial(?:[ _-]?(?:number|no))?|sn)\s*[:=]\s*\S+/gi, 'serial [removed]'],
  ['token', /\b[A-Za-z0-9_-]{32,}\b/g, '[long code removed]'],
];

/**
 * Removes personal details from `text`. `user` and `host` (when known) are removed wherever they appear as words.
 * Returns {text, removed: [kinds]} with each kind once, in a fixed order.
 */
export function redact(text, { user = '', host = '' } = {}) {
  let out = String(text ?? '');
  const removed = new Set();
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [kind, re, rep] of RULES) {
    const next = out.replace(re, rep);
    if (next !== out) removed.add(kind);
    out = next;
  }
  for (const [kind, word] of [['user', user], ['host', host]]) {
    if (!word || String(word).length < 2) continue;
    const re = new RegExp(`(^|[^A-Za-z0-9_-])${esc(String(word))}(?=$|[^A-Za-z0-9_-])`, 'gi');
    const next = out.replace(re, `$1[${kind} removed]`);
    if (next !== out) removed.add(kind);
    out = next;
  }
  const order = ['path', 'user', 'host', 'address', 'mac', 'serial', 'token', 'email'];
  return { text: out, removed: order.filter((k) => removed.has(k)) };
}

/** The user name in a home path such as /home/ana/.local/share/twinlet, or ''. */
export function userFromPath(p) {
  const m = String(p || '').match(/^(?:\/home|\/Users|\/var\/home)\/([^/\s]+)/);
  return m ? m[1] : '';
}

/** The data folder from a sketch folder (<data>/sketches/<id>), shown with ~ for the home folder. */
export function dataFolderFrom(sketchDir) {
  const m = String(sketchDir || '').match(/^(.*)\/sketches\/[^/]+\/?$/);
  return m ? m[1] : '';
}

/**
 * The diagnostics text. `info` holds what the studio already knows: {studio, contracts, status, settings, toolchain,
 * theme, address, dataDir, language, userAgent}. Returns {text, removed} after redaction. Never includes device names,
 * port names, Wi-Fi networks, map areas or anything a device printed.
 */
export function diagnosticsText(info, t) {
  const st = info.status || {};
  const set = info.settings || {};
  const tc = info.toolchain || {};
  const yes = (v) => (v === true ? t('about.yes') : v === false ? t('about.no') : t('about.not_reported'));
  const lines = [
    'Twinlet diagnostics',
    `studio ${info.studio} · runtime ${st.version || t('about.not_reported')} · contracts ${info.contracts}${st.contracts_version && st.contracts_version !== info.contracts ? ` (runtime speaks ${st.contracts_version})` : ''}`,
    `service: ${info.conn === 'open' ? 'connected' : info.conn || 'unknown'}${Number.isFinite(st.uptime_s) ? `, up ${Math.round(st.uptime_s / 60)} min` : ''}`,
    `approval mode: ${set.approval_mode || st.approval_mode || 'unknown'}`,
    `internet features: ${set.network === undefined ? 'unknown' : set.network ? 'on' : 'off'} · LAN listening: ${st.link?.lan ? 'on' : 'off'}`,
    `rendering: ${set.rendering || 'unknown'} · map: ${info.map3d ? '3D' : 'plan view'}`,
    `arduino-cli: ${tc.arduino_cli?.version || (tc.arduino_cli === null ? 'not installed' : 'unknown')} · board families: ${(tc.platforms || []).map((p) => `${p.id} ${p.version}`).join(', ') || 'none'}`,
    `serial access: ${st.serial?.access || 'unknown'} · ports: ${st.serial?.ports ?? '?'} · open: ${st.serial?.open ?? 0}`,
    `devices: ${st.counts?.devices ?? '?'} (online ${st.counts?.online ?? '?'}, simulated ${st.counts?.simulated ?? '?'}) · contexts: ${st.counts?.contexts ?? '?'} · rules triggered: ${st.counts?.rules_triggered ?? 0}`,
    `Wi-Fi saved: ${yes(st.wifi_configured)} · toolchain ready: ${yes(st.toolchain_ready)}`,
    `theme: ${info.theme?.mode || 'default'} · language: ${info.language || 'en'}`,
    `studio address: ${info.address || 'unknown'} · data folder: ${info.dataDir || 'not reported'}`,
    info.userAgent ? `browser: ${info.userAgent}` : null,
    ...(Array.isArray(st.attention) && st.attention.length ? ['needs attention:', ...st.attention.slice(0, 6).map((a) => `- ${a}`)] : []),
  ].filter(Boolean);
  const r = redact(lines.join('\n'), { user: info.user, host: info.host });
  const left = [t('about.left_out_always'), ...r.removed.map((k) => t(`about.left_out.${k}`))];
  return { text: `${r.text}\n${t('about.left_out', left.join(', '))}`, removed: r.removed };
}
