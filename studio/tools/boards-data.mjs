// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Writes the studio's copy of the board catalogue (studio/catalogue/boards.json) from the daemon's
// (crates/twinlet-serial/data/boards.json) with lib/boards.js slimCatalogue: no download addresses, only what the
// board picker shows and matches on. test/boards.test.js fails when the copy is out of date; run this to fix it.
//
//   node studio/tools/boards-data.mjs

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slimCatalogue } from '../lib/boards.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = JSON.parse(readFileSync(join(repo, 'crates/twinlet-serial/data/boards.json'), 'utf8'));
const out = join(repo, 'studio/catalogue/boards.json');
mkdirSync(dirname(out), { recursive: true });
const slim = slimCatalogue(src);
writeFileSync(out, JSON.stringify(slim) + '\n');
console.log(`${out}: ${slim.boards.length} boards, revision ${slim.revision}`);
