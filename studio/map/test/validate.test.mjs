// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Bridge payload validation. The validators in ../validate.js are hand-written (the page cannot read contracts/);
// this test evaluates the contract schemas themselves with a small JSON Schema reader and checks that both agree on
// valid payloads and on hundreds of mutated ones. Where validate.js is deliberately stricter than the schema, the
// case must be listed in STRICTER.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CALLS, validateCall } from '../validate.js';

const root = new URL('../../../', import.meta.url);
const read = (p) => JSON.parse(readFileSync(new URL(p, root)));
const bridge = read('contracts/viewer/bridge.json');
const defs = read('contracts/data-model/defs.schema.json');
const DEFS_ID = 'https://twinlet.invalid/contracts/data-model/defs.schema.json';

// ---- a small JSON Schema 2020-12 reader (the keywords these contracts use) ----------------------------------
function resolveRef(ref, doc) {
  const [base, frag] = ref.split('#');
  const target = base === DEFS_ID ? defs : base === '' ? doc : null;
  if (!target) throw new Error(`unresolvable $ref ${ref}`);
  return { schema: frag.split('/').slice(1).reduce((s, k) => s[k], target), doc: target };
}

function typeOk(t, v) {
  switch (t) {
    case 'null': return v === null;
    case 'boolean': return typeof v === 'boolean';
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return Number.isInteger(v);
    case 'array': return Array.isArray(v);
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
    default: throw new Error(`type ${t}`);
  }
}

function valid(schema, v, doc = bridge) {
  if (schema === true || schema === undefined) return true;
  if (schema === false) return false;
  if (schema.$ref) {
    const r = resolveRef(schema.$ref, doc);
    if (!valid(r.schema, v, r.doc)) return false;
  }
  if (schema.type && ![].concat(schema.type).some((t) => typeOk(t, v))) return false;
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(v)) return false;
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) return false;
  if (schema.anyOf && !schema.anyOf.some((s) => valid(s, v, doc))) return false;
  if (schema.oneOf && schema.oneOf.filter((s) => valid(s, v, doc)).length !== 1) return false;
  if (schema.allOf && !schema.allOf.every((s) => valid(s, v, doc))) return false;
  if (typeof v === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) return false;
    if (schema.maxLength !== undefined && [...v].length > schema.maxLength) return false;
    if (schema.minLength !== undefined && [...v].length < schema.minLength) return false;
  }
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) return false;
    if (schema.maximum !== undefined && v > schema.maximum) return false;
    if (schema.exclusiveMinimum !== undefined && v <= schema.exclusiveMinimum) return false;
    if (schema.exclusiveMaximum !== undefined && v >= schema.exclusiveMaximum) return false;
  }
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) return false;
    if (schema.maxItems !== undefined && v.length > schema.maxItems) return false;
    const pre = schema.prefixItems || [];
    for (let i = 0; i < v.length; i++) {
      const s = i < pre.length ? pre[i] : schema.items;
      if (s !== undefined && !valid(s, v[i], doc)) return false;
    }
  }
  if (typeOk('object', v)) {
    for (const k of schema.required || []) if (!(k in v)) return false;
    for (const [k, val] of Object.entries(v)) {
      if (schema.properties && k in schema.properties) {
        if (!valid(schema.properties[k], val, doc)) return false;
      } else if (schema.additionalProperties !== undefined && !valid(schema.additionalProperties, val, doc)) return false;
    }
  }
  return true;
}

function schemaAccepts(call, payload) {
  const s = bridge.calls[call].payload;
  if (s === null) return payload === null || payload === undefined;
  return valid(s, payload);
}

// ---- valid payloads -----------------------------------------------------------------------------------------
const ws = read('demo/workspace.json');
const ctxExample = read('contracts/examples/context.json');
const theme = JSON.parse(readFileSync(new URL('../fixtures/theme-dark.json', import.meta.url)));
const viewDevices = ws.devices.map((d, i) => ({ id: d.id, name: d.name, position: d.position, status: d.status, simulated: d.simulated, badge: i ? 'NO2 41.2' : null, state: i % 2 ? 'triggered' : 'normal', pulse: i === 0 }));
const viewContexts = [...ws.contexts, ctxExample].map((c, i) => ({ id: c.id, name: c.name, footprint: c.footprint, base_m: c.base_m ?? 0, height_m: c.height_m ?? null, tone: c.tone ?? 1, state: ['ok', 'triggered', 'unknown'][i % 3], badge: i ? null : '2 devices' }));

const VALID = {
  setTheme: [theme, JSON.parse(readFileSync(new URL('../fixtures/theme-light.json', import.meta.url)))],
  setAreas: [ws.areas, []],
  setDevices: [viewDevices, viewDevices.map(({ id, name, position, status }) => ({ id, name, position, status }))],
  setContexts: [viewContexts],
  setModels: [{ assets: ws.models, instances: ws.model_instances }, { assets: [], instances: [] }],
  setCamera: [{ camera: { lat: 54.97, lon: -1.61, zoom: 16, pitch: 55, bearing: -20 }, animate: false }, { camera: { lat: 0, lon: 0 } }],
  getCamera: [null, undefined],
  fit: [{ all: true }, { device_id: 'uo-bigg-market' }, { context_id: 'grainger-town' }, { area_id: 'demo' }, {}],
  setSelection: [{ kind: 'device', id: 'x' }, { kind: null, id: null }, { kind: 'building', id: 'w123' }],
  setMode: [{ mode: 'draw_context' }, { mode: 'place_device', subject_id: 'uo-bigg-market' }, { mode: 'navigate', subject_id: null }],
  setOptions: [{ labels: false, attribution: true, reduced_motion: true, max_fps: 30 }, {}],
  whenIdle: [null],
};

// Cases where validate.js is intentionally stricter than the schema (colours must be #rrggbb as the Theme
// description says, so a bad value can never reach MapLibre's paint properties or the page's CSS).
const STRICTER = [/^setTheme:.*(background|surface|raised|line|foreground|muted|accent|on_accent|ok|warn|bad|series)/];

// ---- mutations ----------------------------------------------------------------------------------------------
const WRONG = ['', 'x', -1, 1.5, 1e9, -1e9, 99, true, null, [], {}, 'ZZ', '#12345', 'a'.repeat(80)];

function* mutate(v, path = '') {
  if (Array.isArray(v)) {
    if (v.length) {
      yield [`${path}[] empty`, []];
      for (const [p, m] of mutate(v[0], `${path}[0]`)) yield [p, [m, ...v.slice(1)]];
    }
    yield [`${path} not-array`, { ...v }];
    return;
  }
  if (v && typeof v === 'object') {
    yield [`${path}.extra`, { ...v, zz_unknown: 1 }];
    for (const k of Object.keys(v)) {
      const { [k]: _, ...rest } = v;
      yield [`${path}.${k} removed`, rest];
      for (const w of WRONG) yield [`${path}.${k}=${JSON.stringify(w).slice(0, 20)}`, { ...v, [k]: w }];
      if (path.split('.').length < 4) for (const [p, m] of mutate(v[k], `${path}.${k}`)) yield [p, { ...v, [k]: m }];
    }
  }
}

test('every bridge call has a validator and nothing else does', () => {
  assert.deepEqual(Object.keys(CALLS).sort(), Object.keys(bridge.calls).sort());
  assert.match(validateCall('nope', {}), /unknown call/);
});

test('valid payloads pass both the contract schema and validate.js', () => {
  for (const [call, payloads] of Object.entries(VALID)) {
    for (const p of payloads) {
      assert.ok(schemaAccepts(call, p), `${call}: fixture is not schema-valid: ${String(JSON.stringify(p)).slice(0, 200)}`);
      assert.equal(validateCall(call, p), null, `${call}: validate.js refused a valid payload`);
    }
  }
});

test('validate.js agrees with the contract on mutated payloads', () => {
  let checked = 0;
  const disagreements = [];
  for (const [call, payloads] of Object.entries(VALID)) {
    for (const p of payloads) {
      if (p === null || p === undefined) {
        for (const w of [{}, 1, 'x']) assert.ok(validateCall(call, w) && !schemaAccepts(call, w), `${call} takes no payload`);
        continue;
      }
      for (const [label, m] of mutate(p)) {
        const schema = schemaAccepts(call, m);
        const ours = validateCall(call, m) === null;
        checked++;
        if (schema !== ours) {
          const key = `${call}:${label}`;
          if (!ours && schema && STRICTER.some((re) => re.test(key))) continue;
          disagreements.push(`${key} schema=${schema} validate.js=${ours}`);
        }
      }
    }
  }
  assert.ok(checked > 1000, `only ${checked} mutations`);
  assert.deepEqual(disagreements.slice(0, 20), []);
});

test('hostile strings are just data (validators only check shape)', () => {
  const name = '<img src=x onerror=alert(1)>{{x}}';
  assert.equal(validateCall('setDevices', [{ id: 'a', name, position: { lat: 0, lon: 0 }, status: 'online' }]), null);
  assert.ok(validateCall('setTheme', { ...theme, accent: 'red;background:url(x)' }));
});
