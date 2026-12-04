// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
// Alignment pass (docs/design/11-studio-ia.md § 9-10): the page's own structure and the rules that keep it on the
// grid. The behaviour in a browser (hover widths, positions, the palette) is checked by tools/e2e-driver.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const en = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url)));
const rule = (sel) => { const i = css.indexOf(`${sel} {`); assert.ok(i >= 0, `no rule for ${sel}`); return css.slice(i, css.indexOf('}', i)); };

test('search is a labelled magnifier in a slot of its own width; it opens over the free space, not into its neighbours', () => {
  const slot = /<div class="cmd-slot">\s*<button type="button" id="cmd-box"([^>]*)>/.exec(html);
  assert.ok(slot, 'the button sits in .cmd-slot');
  assert.match(slot[1], /aria-label="Search or run a command"/);
  assert.match(slot[1], /aria-keyshortcuts="Control\+K"/);
  assert.match(slot[1], /aria-haspopup="dialog"/);
  assert.equal(en['top.search_label'], 'Search or run a command');
  assert.match(rule('.cmd-slot'), /flex: none; width: var\(--ctl\)/, 'the slot never grows: nothing beside it moves');
  assert.match(rule('.cmd-box'), /position: absolute;[^}]*inset-inline-end: 0;[^}]*width: var\(--ctl\)/, 'the button is anchored at the slot\'s end');
  const open = /@media \(min-width: 900px\) \{\s*\.cmd-box:is\(:hover, :focus-visible\) \{([^}]*)\}/.exec(css);
  assert.ok(open, 'it opens on hover and keyboard focus, only from 900 px up');
  assert.match(open[1], /width: min\(26rem, 36vw\)/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{\s*\.cmd-box \{ transition: width/, 'the 150 ms width change only without reduced motion');
});

test('the top bar, the rail head and the inspector head share one 40 px band; the mark has a fixed cell', () => {
  assert.match(css, /--top-h: 2\.5rem/);
  assert.match(rule('.rail-head'), /height: var\(--top-h\)/);
  assert.match(rule('.insp-head'), /height: var\(--top-h\)/);
  assert.match(rule('.mark'), /grid-template-columns: var\(--rail-mini\) auto;[^}]*width: 7rem;[^}]*flex: none/);
  assert.match(css, /\.mark \{ width: var\(--rail-mini\); \} \.mark-word \{ display: none; \}/, 'narrow windows keep the mark alone');
});

test('the collapsed rail: 40 px buttons, superscript counts, the current list marked, tooltips beside the strip', () => {
  assert.match(html, /<nav class="rail-icons" aria-label="Lists"/, 'the strip is a labelled navigation, not hidden from screen readers');
  assert.match(css, /body\.rail-mini \.rail-collapse, body\.rail-mini \.rail-add > summary\.icon-btn, \.rail-icon \{[^}]*width: 2\.5rem; height: 2\.5rem/);
  assert.match(rule('.rail-icon .n'), /position: absolute; top: 2px; inset-inline-end: 2px/);
  assert.match(css, /\.rail-icon\[aria-current="true"\]::before \{[^}]*background: var\(--accent\)/);
  assert.match(css, /body\.rail-mini \.rail \[data-tip\]:hover::after[^{]*\{[^}]*inset-inline-start: calc\(100% \+ var\(--sp-2\)\)/);
  assert.match(css, /body\.rail-mini \.rail-add \.menu-body \{ top: 0; inset-inline-start: calc\(100% \+ var\(--sp-1\)\); \}/, 'the + menu opens beside the strip');
});

test('every drag handle is an 8 px separator; the rail and inspector handles are in the page', () => {
  assert.match(html, /<div id="split-rail" class="splitter split-x"/);
  assert.match(html, /<div id="split-insp" class="splitter split-x"/);
  assert.match(html, /id="drawer-grip" class="drawer-grip" role="separator"/);
  assert.match(css, /#split-rail, #split-insp \{[^}]*width: 8px/);
  assert.match(rule('.drawer-grip'), /height: 8px/);
  assert.match(rule('.col-grip'), /width: 8px/);
});

test('the connection colours come from the theme: green, amber, orange, red, grey, each 3:1 on the surface, amber ≠ orange', async () => {
  const { normalizeTheme, stateColours, themeVars, contrast } = await import('../lib/theme.js');
  const { fixtureThemes } = await import('../tools/omarchy-theme.mjs');
  for (const input of [...Object.values(fixtureThemes()), {}, { background: '#ffffff', mode: 'light' }]) {
    const th = normalizeTheme(input);
    const c = stateColours(th);
    for (const k of ['wait', 'ok', 'alert', 'bad']) assert.ok(contrast(c[k], th.surface) >= 3 - 1e-9, `${k} ${c[k]} on ${th.surface}`);
    assert.notEqual(c.wait, c.alert, 'connecting and silent never share a colour');
    assert.equal(c.idle, th.muted);
    assert.equal(themeVars(th)['--st-alert'], c.alert);
  }
  assert.match(css, /\.bdot \{[^}]*width: 8px; height: 8px; font-size: 0/, 'the mark is a shape; the glyph is for copy and tests');
});
