// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Sketch drawer: a plain monospace editor with line numbers and light highlighting (no editor framework),
// Ctrl+B compile, Ctrl+U flash, diagnostics in plain language under it (click to jump), and the serial monitor
// beside it so flash → boot messages → telemetry is one glance (05-ux.md). The file on disk is the truth: it is
// re-read while the drawer is open, and when it changed under unsaved edits the person chooses which to keep.

import { rerender } from '../lib/dom.js';
import { ago, slug } from '../lib/models.js';
import { boardShort, buildBoard, devicesRunning, sketchForDevice, sortSketches } from '../lib/sketches.js';
import { lineNode } from './serial.js';

const POLL_MS = 3000;
// The list is re-read while the drawer is open: sketches made from the command line or by an agent have no
// notification of their own (request U2 in docs/design/10-requests-UI3.md), so this is how they appear.
const LIST_MS = 4000;
const KEYWORDS = new Set(['void', 'int', 'float', 'double', 'bool', 'char', 'long', 'unsigned', 'const', 'static', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'true', 'false', 'include', 'define', 'struct', 'class', 'public', 'private', 'uint8_t', 'uint16_t', 'uint32_t', 'int32_t', 'String', 'auto', 'nullptr', 'def', 'import', 'from', 'None', 'True', 'False', 'and', 'or', 'not', 'in', 'as', 'with', 'try', 'except']);

/** Splits one line into [{cls, text}] for highlighting. Pure; text is later set with textContent. */
export function tokenize(line) {
  const out = [];
  const re = /(\/\/.*$|#.*$)|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_]\w*)|(\s+|.)/g;
  let m;
  while ((m = re.exec(line))) {
    if (m[1]) out.push({ cls: m[1].startsWith('#') && /^#\s*(include|define|if|endif|ifdef|ifndef|else|pragma)\b/.test(m[1]) ? 'pp' : 'cm', text: m[1] });
    else if (m[2]) out.push({ cls: 'st', text: m[2] });
    else if (m[3]) out.push({ cls: 'nu', text: m[3] });
    else if (m[4]) out.push({ cls: KEYWORDS.has(m[4]) ? 'kw' : '', text: m[4] });
    else out.push({ cls: '', text: m[5] });
  }
  return out;
}

export function mountSketch(ctx) {
  const { h, clear, t } = ctx;
  const pane = ctx.el('pane-sketch');
  let sketches = [];
  let current = null; // {sketch, path, base, sha, dirty}
  let target = { deviceId: null, port: null, board: null };
  let diagnostics = [];
  let lastResult = null;
  let busy = null; // 'compile' | 'flash'
  let split = true;
  let poll = null;

  const listEl = h('div', { class: 'sketch-list', role: 'listbox', 'aria-label': t('sketch.list') });
  const wrap = h('div', { class: 'editor-wrap' });
  const side = h('div', { class: 'monitor' });
  const root = h('div', { class: ['sketch', split && 'split'] }, listEl, wrap, side);
  pane.appendChild(root);

  const gutter = h('div', { class: 'gutter', 'aria-hidden': 'true' });
  const code = h('textarea', { class: 'code', spellcheck: 'false', autocomplete: 'off', wrap: 'off', 'aria-label': t('sketch.editor') });
  const shade = h('pre', { class: 'code-shade', 'aria-hidden': 'true' });
  const codeBox = h('div', { class: 'code-box' }, shade, code);
  const editor = h('div', { class: 'editor' }, gutter, codeBox);
  const bar = h('div', { class: 'editor-bar' });
  const progress = h('div', { class: 'progress', hidden: true }, h('span'));
  const diagsEl = h('div', { class: 'diags', role: 'region', 'aria-label': t('sketch.problems') });

  function paintCode() {
    const text = code.value;
    const lines = text.split('\n');
    gutter.textContent = lines.map((_, i) => String(i + 1)).join('\n');
    clear(shade);
    const frag = ctx.doc.createDocumentFragment();
    lines.forEach((line, i) => {
      for (const tok of tokenize(line)) frag.appendChild(tok.cls ? h('span', { class: `hl-${tok.cls}`, text: tok.text }) : ctx.doc.createTextNode(tok.text));
      if (i < lines.length - 1) frag.appendChild(ctx.doc.createTextNode('\n'));
    });
    shade.appendChild(frag);
    code.rows = Math.max(lines.length + 1, 8);
  }
  code.addEventListener('input', () => { if (current) current.dirty = true; paintCode(); renderBar(); });
  code.addEventListener('keydown', (ev) => {
    if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey) {
      // Two spaces, as the templates use; Shift+Tab still leaves the editor for keyboard users.
      ev.preventDefault();
      const { selectionStart: a, selectionEnd: b } = code;
      code.setRangeText('  ', a, b, 'end');
      code.dispatchEvent(new Event('input'));
    } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      save();
    }
  });

  let listErr = null;
  let listTimer = null;
  async function loadList({ quiet = false } = {}) {
    try {
      const r = await ctx.rpc.call('sketch.list', {});
      sketches = r.sketches || [];
      listErr = null;
      if (current) {
        const fresh = sketches.find((x) => x.id === current.sketch.id);
        if (fresh) current = { ...current, sketch: fresh };
      }
    } catch (err) {
      listErr = err;
      if (!quiet) ctx.toaster.error(err);
    }
    renderList();
    return sketches;
  }

  function devices() { return [...ctx.store.state.devices.values()]; }

  function renderList() {
    const now = Date.now();
    const rows = sortSketches(sketches, devices()).map((sk) => {
      const running = devicesRunning(sk, devices());
      const lb = sk.last_build;
      const built = lb ? t(lb.ok ? 'sketch.built_for' : 'sketch.failed_for', boardShort(lb.board) || t('sketch.board_unknown'), ago(lb.at, now, t)) : t('sketch.never_built');
      const selected = current?.sketch.id === sk.id;
      return h('div', { class: ['row', running.length && 'running'], role: 'option', tabindex: '0', 'aria-selected': String(selected), dataset: { fk: `sk:${sk.id}` },
        'aria-label': [sk.id, built, running.length ? t('sketch.runs_on', running.map((d) => d.name).join(', ')) : ''].filter(Boolean).join(', '),
        onclick: () => openSketch(sk), onkeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openSketch(sk); } } },
      h('span', { class: 'name', text: sk.id }),
      h('span', { class: 'sub', text: built }),
      running.length ? h('span', { class: 'sub runs', text: `● ${t('sketch.runs_on', running.map((d) => d.name).join(', '))}` }) : null);
    });
    rerender(listEl, () => [
      h('div', { class: 'sk-list-head', dataset: { key: 'head' } }, h('strong', { text: t('sketch.list_title', sketches.length) }),
        h('button', { type: 'button', class: 'small ghost', dataset: { fk: 'sk-new' }, text: t('sketch.new_short'), title: t('sketch.new'), onclick: newSketch })),
      ...rows,
      !sketches.length ? h('div', { class: 'empty', dataset: { key: 'empty' } }, h('p', { text: listErr ? t('sketch.list_failed') : t('sketch.none') }), h('p', { class: 'hint', text: t('sketch.none_hint') })) : null,
    ]);
  }

  /** The drawer was opened for a device: open the sketch it runs (if nothing else is open) and aim at it. */
  function followDevice(deviceId) {
    const d = ctx.store.state.devices.get(deviceId);
    if (!d || current) return;
    const sk = sketchForDevice(d, sketches);
    if (sk) openSketch(sk);
  }

  async function newSketch() {
    let templates = [];
    try { templates = (await ctx.rpc.call('template.list', {})).templates || []; } catch { /* offer the default only */ }
    const options = templates.length
      ? templates.map((tp) => ({ value: tp.id, label: `${tp.title || tp.id}${tp.summary ? ' — ' + tp.summary : ''}` }))
      : [{ value: 'blink-report', label: 'blink-report' }];
    const r = await ctx.prompt({
      title: t('sketch.new_title'),
      fields: [
        { name: 'name', label: t('sketch.name'), required: true, maxlength: 40, hint: t('sketch.name_hint') },
        { name: 'template', label: t('sketch.template'), type: 'select', options, value: options.find((o) => o.value === 'blink-report') ? 'blink-report' : options[0].value },
      ],
      submit: t('sketch.create'),
    });
    if (!r) return;
    try {
      const res = await ctx.rpc.call('sketch.create', { id: slug(r.name), template: r.template, ...(target.board ? { board: target.board } : {}) });
      await loadList();
      if (res.sketch) openSketch(res.sketch);
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  async function openSketch(sk, path) {
    if (current?.dirty && !(await confirmDiscard())) return;
    try {
      const r = await ctx.rpc.call('sketch.read', { sketch_id: sk.id, ...(path ? { path } : {}) });
      current = { sketch: sk, path: r.path, base: r.content, sha: r.sha256, dirty: false };
      autoTarget();
      code.value = r.content;
      diagnostics = [];
      lastResult = null;
      paintCode();
      render();
      startPolling();
    } catch (err) {
      ctx.toaster.error(err);
    }
  }

  async function confirmDiscard() {
    const r = await ctx.prompt({ title: t('sketch.discard_title'), intro: t('sketch.discard_body'), fields: [], submit: t('sketch.discard') });
    return !!r;
  }

  function startPolling() {
    clearInterval(poll);
    poll = setInterval(checkDisk, POLL_MS);
  }

  /** The file on disk is the truth: pick up edits made by an agent or another editor. */
  async function checkDisk() {
    if (!current || pane.hidden) return;
    let r;
    try { r = await ctx.rpc.call('sketch.read', { sketch_id: current.sketch.id, path: current.path }); } catch { return; }
    if (r.sha256 === current.sha) return;
    if (!current.dirty) {
      current = { ...current, base: r.content, sha: r.sha256 };
      const pos = code.selectionStart;
      code.value = r.content;
      code.selectionStart = code.selectionEnd = Math.min(pos, r.content.length);
      paintCode();
      ctx.toaster.toast({ title: t('sketch.reloaded', current.path), ms: 2500 });
      return;
    }
    clearInterval(poll);
    const keep = await ctx.prompt({
      title: t('sketch.conflict_title'), intro: t('sketch.conflict_body', current.path),
      fields: [{ name: 'which', label: t('sketch.conflict_choice'), type: 'select', value: 'mine', options: [
        { value: 'mine', label: t('sketch.keep_mine') }, { value: 'disk', label: t('sketch.keep_disk') }] }],
      submit: t('common.ok'),
    });
    if (keep && keep.which === 'disk') {
      current = { ...current, base: r.content, sha: r.sha256, dirty: false };
      code.value = r.content;
      paintCode();
    } else {
      // Keep the editor's text; the next save overwrites the disk version knowingly.
      current = { ...current, sha: r.sha256 };
    }
    startPolling();
  }

  async function save() {
    if (!current) return false;
    if (!current.dirty) return true;
    try {
      const r = await ctx.rpc.call('sketch.write', { sketch_id: current.sketch.id, path: current.path, content: code.value, if_sha256: current.sha });
      current = { ...current, sha: r.sha256, base: code.value, dirty: false };
      renderBar();
      return true;
    } catch (err) {
      ctx.toaster.error(err);
      checkDisk();
      return false;
    }
  }

  function boardArg() {
    if (target.board) return { board: target.board };
    if (target.deviceId) return { device_id: target.deviceId };
    // No target chosen: the board this sketch was last built for.
    const b = buildBoard(null, current?.sketch);
    return b ? { board: b } : {};
  }

  /** With no target chosen, aim at the one device that runs this sketch, or the only real device there is. */
  function autoTarget() {
    if (target.deviceId || target.port || !current) return;
    const real = devices().filter((d) => !d.simulated);
    const runs = devicesRunning(current.sketch, real);
    const pick = runs.length === 1 ? ctx.store.state.devices.get(runs[0].id) : real.length === 1 ? real[0] : null;
    if (pick) target = { deviceId: pick.id, port: null, board: pick.board || null };
  }

  async function compile() {
    if (!current || busy) return;
    if (!(await save())) return;
    busy = 'compile';
    renderBar();
    try {
      const r = await ctx.rpc.call('sketch.compile', { sketch_id: current.sketch.id, ...boardArg() });
      lastResult = r;
      diagnostics = r.diagnostics || [];
    } catch (err) {
      handleBuildError(err);
    } finally {
      busy = null;
      render();
      loadList({ quiet: true });
    }
  }

  async function flash() {
    if (!current || busy) return;
    if (!(await save())) return;
    const params = { sketch_id: current.sketch.id };
    if (target.deviceId) params.device_id = target.deviceId;
    else if (target.port && target.board) params.target = { via: 'serial', port: target.port, board: target.board };
    else {
      ctx.toaster.toast({ title: t('sketch.no_target'), message: t('sketch.no_target_hint'), kind: 'error' });
      return;
    }
    busy = 'flash';
    renderBar();
    try {
      const r = await ctx.approvals.act('sketch.flash', params);
      lastResult = r;
      ctx.toaster.toast({ title: r.online ? t('sketch.flashed_online', r.build) : t('sketch.flashed_silent') });
    } catch (err) {
      handleBuildError(err);
    } finally {
      busy = null;
      render();
      loadList({ quiet: true });
    }
  }

  function handleBuildError(err) {
    if (err.code === 'BOARD_AMBIGUOUS') {
      const c = err.details?.candidates;
      const names = Array.isArray(c) ? c : typeof c === 'string' ? c.split(/,\s*/) : [];
      ambiguous = names.map((x) => (typeof x === 'string' ? { fqbn: x, name: x } : x));
      render();
      return;
    }
    if (err.code === 'COMPILE_FAILED' && Array.isArray(err.details?.diagnostics)) diagnostics = err.details.diagnostics;
    ctx.toaster.error(err);
  }
  let ambiguous = null;

  function targetOptions() {
    const opts = [{ value: '', label: t('sketch.target_none') }];
    for (const d of ctx.store.state.devices.values()) {
      if (d.simulated) continue;
      opts.push({ value: `device:${d.id}`, label: t('sketch.target_device', d.name) });
    }
    for (const p of ctx.store.state.ports.values()) {
      if (p.device_id) continue;
      opts.push({ value: `port:${p.port}`, label: t('sketch.target_port', p.port) });
    }
    return opts;
  }

  function renderBar() {
    clear(bar);
    const sel = h('select', { 'aria-label': t('sketch.target'), onchange: () => {
      const [kind, id] = sel.value.split(/:(.*)/s);
      target = kind === 'device' ? { deviceId: id, port: null, board: ctx.store.state.devices.get(id)?.board || null }
        : kind === 'port' ? { deviceId: null, port: id, board: ctx.serialBoard(id) } : { deviceId: null, port: null, board: null };
      render();
    } }, targetOptions().map((o) => h('option', { value: o.value, text: o.label,
      selected: o.value === (target.deviceId ? `device:${target.deviceId}` : target.port ? `port:${target.port}` : '') })));
    const title = current ? `${current.sketch.id} / ${current.path}` : t('sketch.pick');
    // The title gives way first; an unsaved file says so in words as well as with the dot.
    bar.appendChild(h('span', { class: 'sk-title', title },
      h('strong', { text: title }),
      current?.dirty ? h('span', { class: 'sk-dirty', title: t('sketch.unsaved'), text: ` • ${t('sketch.unsaved')}` }) : null));
    bar.appendChild(sel);
    const board = buildBoard(target, current?.sketch);
    const devName = target.deviceId ? (ctx.store.state.devices.get(target.deviceId)?.name || target.deviceId) : target.port || '';
    bar.appendChild(h('span', { class: ['hint', 'mono', 'sk-board'], title: board || t('sketch.board_unknown'), text: board ? boardShort(board) : t('sketch.board_unknown') }));
    bar.appendChild(h('button', { type: 'button', class: 'small', id: 'sk-compile', disabled: !current || !!busy, 'aria-keyshortcuts': 'Control+B', title: t('sketch.compile_hint'), text: busy === 'compile' ? t('sketch.compiling') : board ? t('sketch.compile_for', boardShort(board)) : t('sketch.compile'), onclick: compile }));
    bar.appendChild(h('button', { type: 'button', class: 'small primary', id: 'sk-flash', disabled: !current || !!busy, 'aria-keyshortcuts': 'Control+U', title: devName ? t('sketch.flash_hint') : t('sketch.no_target_hint'), text: busy === 'flash' ? t('sketch.flashing') : devName ? t('sketch.flash_to', devName) : t('sketch.flash'), onclick: flash }));
    bar.appendChild(h('button', { type: 'button', class: ['small', 'toggle'], 'aria-pressed': String(split), title: t('sketch.split_hint'), text: t('sketch.split'), onclick: () => { split = !split; render(); } }));
  }

  function renderDiags() {
    clear(diagsEl);
    if (ambiguous?.length) {
      diagsEl.appendChild(h('div', { class: 'notice' },
        h('strong', { text: t('error.BOARD_AMBIGUOUS.title') }),
        h('span', { text: t('sketch.pick_board') }),
        h('div', { class: 'which' }, ambiguous.map((c) => h('button', { type: 'button', text: c.name || c.fqbn, onclick: () => { target.board = c.fqbn; ambiguous = null; render(); } })))));
    }
    if (lastResult && lastResult.ok !== undefined && !diagnostics.length) {
      const size = lastResult.size_bytes && lastResult.max_bytes ? t('sketch.size', lastResult.size_bytes, lastResult.max_bytes) : '';
      diagsEl.appendChild(h('div', { class: 'diag', text: lastResult.ok ? `${t('sketch.ok', lastResult.board || target.board || '')} ${size}` : t('sketch.failed') }));
    }
    if (diagnostics.length) {
      diagsEl.appendChild(h('div', { class: 'diag', text: t('sketch.problems_count', diagnostics.length) }));
      for (const d of diagnostics) {
        diagsEl.appendChild(h('button', { type: 'button', class: 'diag', onclick: () => jumpTo(d.line, d.column) },
          `${d.severity === 'error' ? '×' : '!'} ${d.file}${d.line ? ':' + d.line : ''} ${d.message}`,
          d.explain ? h('span', { class: 'explain', text: d.explain }) : null));
      }
    }
  }

  function jumpTo(line, column) {
    if (!line) return;
    const lines = code.value.split('\n');
    let pos = 0;
    for (let i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
    pos += Math.max(0, (column || 1) - 1);
    code.focus();
    code.setSelectionRange(pos, pos);
    const lh = parseFloat(ctx.win.getComputedStyle(code).lineHeight) || 18;
    editor.scrollTop = Math.max(0, (line - 3) * lh);
  }

  function renderSide() {
    clear(side);
    if (!split) return;
    const port = target.port || (target.deviceId && ctx.store.state.devices.get(target.deviceId)?.transport?.port) || null;
    side.appendChild(h('div', { class: 'mon-bar' },
      h('strong', { class: 'mono', text: port ? t('sketch.side_title', port) : t('sketch.side_none') }),
      port ? h('button', { type: 'button', class: 'small ghost', title: t('sketch.side_open_hint'), text: t('sketch.side_open'), onclick: () => ctx.drawer.open('serial', { port }) }) : null));
    const r = port ? ctx.store.state.serial.get(port) : null;
    const lines = (r?.lines || []).slice(-400);
    if (!lines.length) {
      side.appendChild(h('div', { class: 'mon-empty' }, h('p', { class: 'hint', text: port ? t('sketch.side_quiet') : t('sketch.side_none_hint') })));
      return;
    }
    const log = h('pre', { class: 'log wrap dim-boot', role: 'log', 'aria-live': 'off', 'aria-label': port ? t('serial.log_label', port) : t('drawer.serial') });
    for (const l of lines) log.appendChild(lineNode(ctx, l, { sentTitle: t('serial.sent_title') }));
    side.appendChild(log);
    log.scrollTop = log.scrollHeight;
  }

  function renderJob() {
    const jobs = [...ctx.store.state.jobs.values()].filter((j) => j.kind === 'compile' || j.kind === 'flash' || j.kind === 'install_core');
    const job = jobs[jobs.length - 1];
    progress.hidden = !job;
    if (job) {
      const known = typeof job.percent === 'number';
      const pct = known ? Math.max(0, Math.min(100, job.percent)) : 100;
      progress.firstChild.style.width = `${pct}%`;
      progress.classList.toggle('unknown', !known);
      progress.setAttribute('role', 'progressbar');
      if (known) progress.setAttribute('aria-valuenow', String(Math.round(pct))); else progress.removeAttribute('aria-valuenow');
      progress.setAttribute('aria-label', job.phase || job.kind);
      progress.title = known ? `${job.phase || job.kind} · ${Math.round(pct)}%` : job.phase || job.kind;
    }
  }

  function render() {
    root.className = ['sketch', split && 'split'].filter(Boolean).join(' ');
    clear(wrap);
    renderBar();
    wrap.appendChild(bar);
    wrap.appendChild(progress);
    if (current) {
      wrap.appendChild(editor);
    } else {
      wrap.appendChild(h('div', { class: 'mon-empty sk-empty' },
        h('strong', { text: t('sketch.pick_title') }),
        h('p', { text: t('sketch.pick_hint') }),
        h('div', { class: 'field-row' }, h('button', { type: 'button', class: 'primary', text: t('sketch.new'), onclick: newSketch })),
        h('p', { class: 'hint', text: t('sketch.keys_hint') })));
    }
    renderDiags();
    wrap.appendChild(diagsEl);
    renderList();
    renderSide();
    renderJob();
  }

  ctx.store.subscribe((changes) => {
    if (pane.hidden) return;
    if (changes.includes('jobs')) {
      renderJob();
      // A build or upload started elsewhere (CLI, agent) changes a sketch's last build: re-read the list after it.
      if (![...ctx.store.state.jobs.values()].some((j) => j.kind === 'compile' || j.kind === 'flash')) loadList({ quiet: true });
    }
    if (changes.includes('devices')) renderList();
    const port = target.port || (target.deviceId && ctx.store.state.devices.get(target.deviceId)?.transport?.port);
    if (split && port && changes.includes('serial:' + port)) renderSide();
    if (changes.includes('ports') || changes.includes('devices')) {
      if (!bar.contains(ctx.doc.activeElement)) renderBar();
    }
  });

  render();
  return {
    show(opts = {}) {
      if (opts.deviceId || opts.port) {
        target = { deviceId: opts.deviceId || null, port: opts.port || null, board: opts.board || (opts.deviceId ? ctx.store.state.devices.get(opts.deviceId)?.board : null) || null };
      }
      loadList().then(() => { if (opts.deviceId) followDevice(opts.deviceId); });
      render();
      if (current) startPolling();
      clearInterval(listTimer);
      listTimer = setInterval(() => { if (!pane.hidden) loadList({ quiet: true }); }, LIST_MS);
      listTimer?.unref?.();
    },
    hide() { clearInterval(poll); clearInterval(listTimer); },
    list: () => sketches,
    compile,
    flash,
  };
}
