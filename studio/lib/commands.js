// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Device commands as controls: what to draw for each declared argument type, which values to suggest, and what to
// say when a command fails. Pure functions (no DOM); ui/commands.js draws them and the plugin's lib/model.js keeps
// the same wording rules (tests/plugin/parity-test.mjs).
//
// A command a device declares (CommandDecl) has `args`: name → bool | int | number | string.
//  - no arguments          → one button that sends at once;
//  - exactly one bool      → a switch (on/off) that sends when flipped, showing the device's current value when it
//                            reports a metric of the same name (`led`);
//  - anything else         → a small form: text with suggestions, whole numbers (a 0–100 slider for percentages),
//                            numbers, on/off; one Send button.

const PERCENT = /^(percent|pct|brightness|level|duty|volume|pos(ition)?)$/;

/** 'button' | 'switch' | 'form' */
export function commandKind(cmd) {
  const args = Object.entries(cmd?.args || {});
  if (!args.length) return 'button';
  if (args.length === 1 && args[0][1] === 'bool') return 'switch';
  return 'form';
}

/** Words such as "try heartbeat, breathe, aurora or off" in a device's refusal become suggestions. */
export function suggestionsFromText(text) {
  const m = String(text || '').match(/\b(?:try|one of|use|choose|options?:?|expected)\s+(.+)$/i);
  if (!m) return [];
  return [...new Set(m[1].replace(/[.;)]+$/, '').split(/\s*(?:,|\bor\b|\band\b|\|)\s*/).map((w) => w.trim().replace(/^["'`]|["'`]$/g, ''))
    .filter((w) => /^[\w.+-]{1,24}$/.test(w)))].slice(0, 16);
}

/**
 * The controls for one command: [{name, type, control, min, max, step, value, suggestions}].
 * `latest` is the device's Map(metric → {value}); `remembered` is {argName: [values]} (sent before, or learned from a
 * refusal), newest first.
 */
export function argControls(cmd, latest, remembered = {}) {
  return Object.entries(cmd?.args || {}).map(([name, type]) => {
    const current = latest?.get?.(name)?.value ?? (Object.keys(cmd.args).length === 1 ? latest?.get?.(cmd.name)?.value : undefined);
    const spec = { name, type, control: 'text', min: null, max: null, step: null, value: '', suggestions: [] };
    if (type === 'bool') {
      spec.control = 'switch';
      spec.value = typeof current === 'boolean' ? current : false;
    } else if (type === 'int' || type === 'number') {
      spec.control = type === 'int' && PERCENT.test(name) ? 'range' : 'number';
      spec.step = type === 'int' ? 1 : 'any';
      if (spec.control === 'range') { spec.min = 0; spec.max = 100; }
      spec.value = typeof current === 'number' ? String(current) : spec.control === 'range' ? '50' : '';
      spec.suggestions = (remembered[name] || []).filter((v) => Number.isFinite(Number(v))).slice(0, 6).map(String);
    } else {
      spec.control = 'text';
      const seen = [...(remembered[name] || [])];
      if (typeof current === 'string' && current) seen.push(current);
      spec.suggestions = [...new Set(seen.map(String))].slice(0, 16);
      spec.value = '';
    }
    return spec;
  });
}

/** Form strings → arguments by declared type. Throws {arg, why} for a value that does not fit. */
export function readArgs(cmd, raw) {
  const out = {};
  for (const [name, type] of Object.entries(cmd?.args || {})) {
    const v = raw[name];
    if (type === 'bool') { out[name] = v === true || v === 'true' || v === 'on'; continue; }
    const text = String(v ?? '').trim();
    if (type === 'int') {
      if (!/^-?\d+$/.test(text)) throw Object.assign(new Error(name), { arg: name, why: 'int' });
      out[name] = parseInt(text, 10);
    } else if (type === 'number') {
      const n = Number(text);
      if (text === '' || !Number.isFinite(n)) throw Object.assign(new Error(name), { arg: name, why: 'number' });
      out[name] = n;
    } else {
      if (!text) throw Object.assign(new Error(name), { arg: name, why: 'string' });
      out[name] = text;
    }
  }
  return out;
}

/** Remembers sent values per argument, newest first, at most 8 each. Pure: returns the new record. */
export function rememberArgs(record, args) {
  const next = { ...(record || {}) };
  for (const [k, v] of Object.entries(args || {})) {
    if (typeof v === 'boolean') continue;
    next[k] = [String(v), ...(next[k] || []).filter((x) => x !== String(v))].slice(0, 8);
  }
  return next;
}

/**
 * What to tell a person when a command did not go through: {title, message, next, code, suggestions}.
 * `t` is the i18n function; `device` and `cmd` give the names. The code goes to a details line, never the sentence.
 */
export function commandProblem(err, t, { device, cmd } = {}) {
  const code = err?.code || 'INTERNAL';
  const dev = device?.name || device?.id || '';
  const what = cmd?.label || cmd?.name || '';
  const d = err?.details || {};
  const known = {
    DEVICE_OFFLINE: ['cmd.err.offline', 'cmd.next.offline'],
    COMMAND_TIMEOUT: ['cmd.err.timeout', 'cmd.next.timeout'],
    COMMAND_REJECTED: ['cmd.err.rejected', 'cmd.next.rejected'],
    COMMAND_UNKNOWN: ['cmd.err.unknown', 'cmd.next.unknown'],
    INVALID_PARAMS: ['cmd.err.invalid', 'cmd.next.invalid'],
    DEVICE_PENDING: ['cmd.err.pending', 'cmd.next.pending'],
    APPROVAL_DENIED: ['cmd.err.denied', 'cmd.next.denied'],
    APPROVAL_DENIED_LOCAL: ['cmd.err.denied', 'cmd.next.denied'],
    APPROVAL_EXPIRED: ['cmd.err.expired', 'cmd.next.expired'],
    APPROVAL_PENDING: ['cmd.err.expired', 'cmd.next.expired'],
    DAEMON_UNAVAILABLE: ['cmd.err.daemon', 'cmd.next.daemon'],
  }[code];
  const said = typeof d.device_message === 'string' ? d.device_message : '';
  if (!known) {
    return { code, title: t('cmd.err.generic', what, dev), message: err?.message || '', next: err?.hint ? '' : t('cmd.next.generic'), suggestions: [] };
  }
  return {
    code,
    title: t(known[0], what, dev, said),
    message: code === 'COMMAND_REJECTED' ? '' : code === 'INVALID_PARAMS' ? (err?.message || '') : '',
    next: t(known[1], what, dev),
    suggestions: code === 'COMMAND_REJECTED' ? suggestionsFromText(said || err?.message) : [],
  };
}

/** One line for a command that went through: "Done in 120 ms · led on". */
export function commandDone(result, t) {
  const r = result?.result && typeof result.result === 'object' ? Object.entries(result.result).slice(0, 3).map(([k, v]) => `${k} ${typeof v === 'boolean' ? (v ? t('value.on') : t('value.off')) : String(v)}`).join(' · ') : '';
  const ms = Number.isFinite(result?.elapsed_ms) ? t('cmd.done_ms', result.elapsed_ms) : t('cmd.done');
  return r ? `${ms} · ${r}` : ms;
}
