// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Workspaces and sketches from disk, the pure part (docs/design/11-studio-ia.md § 4). What the owner calls a project
// is a workspace: the daemon keeps one open workspace; on disk a workspace is a folder with workspace.json (what
// `workspace.export` writes). A browser page cannot hand the daemon a real path (the directory picker gives a handle
// without one), so the studio asks for a typed or pasted absolute path and checks the obvious first. Sketches are the
// other way round: the browser can read files the person picks, so a sketch is imported by reading its files here and
// sending their text with `sketch.create` + `sketch.write` (request W2 asks for a real import).

import { slug } from './models.js';

export const DEFAULT_NAME = 'My workspace';
export const DEMO_NAME = 'Newcastle demo';
export const RECENT_MAX = 5;

/** Is this something the daemon can open? {ok, why}: why = empty | tilde | relative | long | bad. */
export function checkPath(path) {
  const p = String(path ?? '').trim();
  if (!p) return { ok: false, why: 'empty' };
  if (p.length > 1024) return { ok: false, why: 'long' };
  if (/[\u0000-\u001f]/.test(p)) return { ok: false, why: 'bad' };
  if (p.startsWith('~')) return { ok: false, why: 'tilde' };
  if (!p.startsWith('/')) return { ok: false, why: 'relative' };
  return { ok: true, why: '' };
}

/** "/home/me/twinlet/bench/workspace.json" → "…/twinlet/bench" (the folder, its last `n` parts). */
export function pathTail(path, n = 2) {
  const parts = String(path || '').replace(/\/workspace\.json$/i, '').split('/').filter(Boolean);
  if (!parts.length) return '/';
  return parts.length <= n ? `/${parts.join('/')}` : `…/${parts.slice(-n).join('/')}`;
}

/** The workspace's name from its folder: "/home/me/bench/workspace.json" → "bench". */
export function nameFromPath(path) {
  const parts = String(path || '').replace(/\/workspace\.json$/i, '').split('/').filter(Boolean);
  return (parts[parts.length - 1] || '').slice(0, 60) || DEFAULT_NAME;
}

/** Recent workspaces, newest first, one entry per path, at most `max`. Pure: returns a new list. */
export function addRecent(list, entry, max = RECENT_MAX) {
  const path = String(entry?.path || '').trim();
  const clean = (Array.isArray(list) ? list : []).filter((x) => x && typeof x.path === 'string' && x.path !== path);
  if (!path) return clean.slice(0, max);
  return [{ path, name: String(entry.name || nameFromPath(path)).slice(0, 60), at: Number.isFinite(entry.at) ? entry.at : 0 }, ...clean].slice(0, max);
}

/** What the studio remembers in this browser: {name, path, recent}. Anything malformed falls back to defaults. */
export function readPrefs(text) {
  let o = {};
  try { o = JSON.parse(text || '{}') || {}; } catch { o = {}; }
  const recent = Array.isArray(o.recent) ? o.recent.filter((x) => x && typeof x.path === 'string' && checkPath(x.path).ok).slice(0, RECENT_MAX)
    .map((x) => ({ path: x.path, name: typeof x.name === 'string' ? x.name.slice(0, 60) : nameFromPath(x.path), at: Number.isFinite(x.at) ? x.at : 0 })) : [];
  return { name: typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 60) : DEFAULT_NAME, path: typeof o.path === 'string' ? o.path : '', recent };
}

/**
 * Why opening a workspace failed, as i18n key suffixes: {kind, detail, code}. kind = missing | denied | notws |
 * folder | network | generic. The words (what failed, what to try) come from `ws.err.<kind>` / `ws.next.<kind>`.
 */
export function importProblem(err) {
  const code = err?.code || err?.data?.code || 'INTERNAL';
  const detail = String(err?.details?.detail || err?.data?.details?.detail || err?.message || '');
  let kind = 'generic';
  if (code === 'FILE_UNREADABLE' || code === 'INVALID_PARAMS') {
    if (/not a Twinlet workspace/i.test(detail)) kind = 'notws';
    else if (/permission denied/i.test(detail)) kind = 'denied';
    else if (/is a directory|not a directory/i.test(detail)) kind = 'folder';
    else kind = 'missing';
  } else if (code === 'DAEMON_UNAVAILABLE') kind = 'network';
  return { kind, detail: detail.slice(0, 200), code };
}

const SOURCE = /\.(ino|py|h|hpp|c|cpp|cc|s|txt|json|md)$/i;
export const SKETCH_FILE_MAX = 400000;
export const SKETCH_FILES_MAX = 40;
// contracts $defs/SketchFile.path
const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

/**
 * Plans the import of a sketch the person picked: `files` = [{name, path, text}] where `path` is the relative path the
 * browser gives (webkitRelativePath: "blink/blink.ino") or the bare name. Returns {id, kind, main, extra, skipped}:
 * the main file is the .ino named like its folder, else the first .ino, else the first .py; `extra` are the other
 * source files by their path inside the folder; `skipped` says what was left out and why (too big, not source, too
 * many). `taken` is the set of sketch ids already used: the id gets -2, -3… when it clashes. null when nothing fits.
 */
export function planSketchImport(files, taken = new Set()) {
  const list = (Array.isArray(files) ? files : []).filter((f) => f && typeof f.name === 'string');
  const skipped = [];
  const usable = [];
  for (const f of list) {
    const rel = String(f.path || f.name).replace(/^\/+/, '');
    if (!SOURCE.test(f.name)) { skipped.push({ path: rel, why: 'type' }); continue; }
    if (typeof f.text !== 'string' || f.text.length > SKETCH_FILE_MAX) { skipped.push({ path: rel, why: 'size' }); continue; }
    if (rel.split('/').some((p) => p === '..' || p.startsWith('.'))) { skipped.push({ path: rel, why: 'type' }); continue; }
    usable.push({ ...f, rel });
  }
  const folderOf = (rel) => (rel.includes('/') ? rel.split('/')[0] : '');
  const base = (name) => name.replace(/\.[^.]+$/, '');
  const inos = usable.filter((f) => /\.ino$/i.test(f.name));
  const pys = usable.filter((f) => /\.py$/i.test(f.name));
  const main = inos.find((f) => folderOf(f.rel) && base(f.name) === folderOf(f.rel)) || inos[0] || pys[0] || null;
  if (!main) return null;
  const kind = /\.py$/i.test(main.name) ? 'python' : 'arduino';
  const folder = folderOf(main.rel);
  let id = slug(folder || base(main.name)) || 'sketch';
  const stem = id;
  for (let n = 2; taken.has(id); n++) id = `${stem}-${n}`.slice(0, 40);
  const strip = (rel) => (folder && rel.startsWith(`${folder}/`) ? rel.slice(folder.length + 1) : rel);
  const extra = [];
  for (const f of usable) {
    if (f === main) continue;
    const path = strip(f.rel);
    // A sketch is one flat folder (SketchFile.path has no "/"): files in sub-folders are left out, and said so.
    if (path.includes('/')) { skipped.push({ path: f.rel, why: 'nested' }); continue; }
    if (!FILE_NAME.test(path)) { skipped.push({ path: f.rel, why: 'name' }); continue; }
    // Arduino builds every .ino in the folder as one sketch; a second .ino is kept as it is.
    if (extra.length >= SKETCH_FILES_MAX - 1) { skipped.push({ path: f.rel, why: 'many' }); continue; }
    extra.push({ path, text: f.text });
  }
  return { id, kind, main: { name: main.name, text: main.text }, extra, skipped };
}
