// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Strings are whole sentences with %1, %2 … placeholders (05-ux.md § Accessibility). Lookup falls back from the
// exact language to its base language, then to English, then to the key itself, so a missing translation shows
// English rather than nothing, and a missing English string is visible as its key in tests.

const RTL = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ku']);

export function baseLanguage(tag) {
  return String(tag || 'en').toLowerCase().split(/[-_]/)[0] || 'en';
}

export function isRtl(tag) {
  return RTL.has(baseLanguage(tag));
}

export function format(template, args) {
  return String(template).replace(/%(\d)/g, (m, n) => {
    const v = args[Number(n) - 1];
    return v === undefined || v === null ? m : String(v);
  });
}

/**
 * catalogues: {en: {...}, tr: {...}, 'pt-br': {...}}; lang: a BCP 47 tag.
 * Returns t(key, ...args), plus the chain actually used.
 */
export function createI18n(catalogues, lang) {
  const tag = String(lang || 'en').toLowerCase();
  const chain = [...new Set([tag, baseLanguage(tag), 'en'])].filter((l) => catalogues[l]);
  const t = (key, ...args) => {
    for (const l of chain) {
      const v = catalogues[l][key];
      if (typeof v === 'string') return format(v, args);
    }
    return key;
  };
  t.has = (key) => chain.some((l) => typeof catalogues[l][key] === 'string');
  t.lang = tag;
  t.chain = chain;
  t.dir = isRtl(tag) ? 'rtl' : 'ltr';
  return t;
}

// The shape contracts $defs/Theme allows for `language` (Omarchy's ~/.config/omarchy/language).
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z]{2})?$/;

export function isLanguage(value) {
  return typeof value === 'string' && LANGUAGE.test(value);
}

/**
 * The language to show: the one Omarchy picked (Theme.language) when the daemon sends one, else the browser's,
 * else English. Anything that does not look like a language tag is ignored rather than fetched.
 */
export function pickLanguage(themeLanguage, browserLanguage) {
  if (isLanguage(themeLanguage)) return themeLanguage.toLowerCase();
  const b = String(browserLanguage || '').replace('_', '-');
  if (isLanguage(b)) return b.toLowerCase();
  if (isLanguage(baseLanguage(b))) return baseLanguage(b);
  return 'en';
}

/** Loads en plus the user's language from the studio's own catalogue folder; missing files are not errors. */
export async function loadI18n(fetchImpl, lang) {
  const catalogues = {};
  const want = [...new Set(['en', baseLanguage(lang), String(lang || 'en').toLowerCase()])];
  await Promise.all(want.map(async (l) => {
    try {
      const res = await fetchImpl(`i18n/${encodeURIComponent(l)}.json`);
      if (res.ok) catalogues[l] = await res.json();
    } catch {
      // A missing catalogue simply falls back to English.
    }
  }));
  if (!catalogues.en) catalogues.en = {};
  return createI18n(catalogues, lang);
}

/**
 * A t() that keeps its identity while the language changes underneath it, so views that captured `t` when they
 * were mounted pick up the new language on their next render. `t.use(next)` swaps in another createI18n result.
 */
export function switchableI18n(initial) {
  let cur = initial;
  const t = (key, ...args) => cur(key, ...args);
  t.has = (key) => cur.has(key);
  t.use = (next) => { cur = next; };
  for (const k of ['lang', 'chain', 'dir']) Object.defineProperty(t, k, { get: () => cur[k], enumerable: true });
  return t;
}
