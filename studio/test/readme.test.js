// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// The network disclosure and the Twinise sentences must read the same in the studio's About, the README and the
// site (06-branding-marketing.md: "verbatim"). This compares them after removing Markdown/HTML formatting.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BRAND, DEMO, DISCLOSURE_ROWS, DISCLOSURE_TAIL, LIMITS } from '../lib/notices.js';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const plain = (s) => s
  .replace(/<[^>]+>/g, '')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[`*]/g, '')
  .replace(/&amp;/g, '&').replace(/&rarr;/g, '→').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ');

for (const file of ['README.md', 'site/index.html']) {
  test(`${file}: network disclosure, limits and Twinise sentences match the studio's About`, (t) => {
    let text;
    try { text = plain(read(file)); } catch { t.skip(`${file} not present`); return; }
    for (const row of DISCLOSURE_ROWS) for (const cell of row) assert.ok(text.includes(plain(cell)), `${file} lacks: ${cell}`);
    assert.ok(text.includes(plain(DISCLOSURE_TAIL)), `${file} lacks the "Nothing else" paragraph`);
    assert.ok(text.includes(plain(LIMITS)), `${file} lacks the limits paragraph`);
    for (const s of [BRAND.mark, BRAND.owner, BRAND.clarifier, BRAND.cta]) assert.ok(text.includes(s), `${file} lacks: ${s}`);
    assert.ok(text.includes(DEMO.noAffiliation), `${file} lacks the no-affiliation line`);
  });

  test(`${file}: every Twinise link carries the approved tag and a fixed surface name`, (t) => {
    let raw;
    try { raw = read(file); } catch { t.skip(`${file} not present`); return; }
    const links = [...raw.matchAll(/https?:\/\/(?:www\.)?twinise\.com[^\s"'<>)]*/g)].map((m) => m[0].replace(/&amp;/g, '&'));
    assert.ok(links.length > 0);
    const allowed = file === 'README.md' ? ['readme-top', 'readme-limits', 'readme-footer'] : ['site'];
    for (const l of links) {
      const u = new URL(l);
      assert.equal(u.searchParams.get('utm_source'), 'twinlet', l);
      assert.equal(u.searchParams.get('utm_medium'), 'oss', l);
      assert.equal(u.searchParams.get('utm_campaign'), 'powered-by', l);
      assert.ok(allowed.includes(u.searchParams.get('utm_content')), l);
      assert.deepEqual([...u.searchParams.keys()].sort(), ['utm_campaign', 'utm_content', 'utm_medium', 'utm_source'], l);
    }
  });
}
