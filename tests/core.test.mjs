import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_BLOCK, levelCount, blockCountForLevel, indexBytes, buildPyramidSync,
} from '../public/core/pyramid.mjs';
import {
  queryRange, queryColumns, columnBounds, stripLevel, detectNarrowPulses,
} from '../public/core/overview.mjs';

function brute(raw, a, b) {
  let min = Infinity, max = -Infinity, argMin = -1, argMax = -1;
  for (let i = a; i < b; i++) {
    const v = raw[i];
    if (v < min) { min = v; argMin = i; } else if (v === min && argMin < 0) argMin = i;
    if (v > max) { max = v; argMax = i; } else if (v === max && argMax < 0) argMax = i;
  }
  return { min, max, argMin, argMax };
}

function random(n, seed) {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = Math.round((rnd() * 2 - 1) * 1000) / 1000;
  return a;
}

test('pyramid level geometry', () => {
  assert.equal(levelCount(1), 1);
  assert.equal(levelCount(MIN_BLOCK), 1);
  assert.equal(levelCount(MIN_BLOCK + 1), 2);
  assert.equal(levelCount(40_000_000), 21);
  assert.equal(blockCountForLevel(40_000_000, 0), 625_000);
  const bytes = indexBytes(40_000_000);
  assert.ok(bytes <= 40_000_000 * 0.55, `index ${bytes} bytes stays under ~half the raw data`);
});

test('queries match brute force exactly, including first-occurrence ties', () => {
  const n = 10_000 + 7;
  const raw = random(n, 7);
  for (let i = 0; i < n; i += 101) raw[i] = 0; // lots of ties at 0
  const levels = buildPyramidSync(raw);
  const cases = [
    [0, n], [0, 1], [0, 64], [1, 64], [63, 65], [0, 100], [100, 9999],
    [9999, 10007], [4321, 4322], [1234, 5678], [n - 1, n],
  ];
  for (const [a, b] of cases) {
    const got = queryRange(levels, raw, n, a, b);
    const want = brute(raw, a, b);
    assert.deepEqual(
      { min: got.min, max: got.max, argMin: got.argMin, argMax: got.argMax },
      want, `range [${a},${b})`);
  }
  // Randomised ranges
  let s = 99;
  for (let k = 0; k < 200; k++) {
    s = (s * 1103515245 + 12345) >>> 0;
    const a = s % n;
    s = (s * 1103515245 + 12345) >>> 0;
    const b = Math.min(n, a + (s % 5000));
    const got = queryRange(levels, raw, n, a, b);
    assert.deepEqual(got, brute(raw, a, b), `random range ${k}`);
  }
});

test('ties resolve to the first occurrence inside and across blocks', () => {
  const raw = new Float32Array(4096).fill(0);
  raw[100] = 5; raw[200] = 5; raw[300] = -5; raw[400] = -5;
  const levels = buildPyramidSync(raw);
  const g = queryRange(levels, raw, raw.length, 64, 1024);
  assert.equal(g.max, 5);
  assert.equal(g.argMax, 100);
  assert.equal(g.min, -5);
  assert.equal(g.argMin, 300);
  // A range that starts after the first tie must report the later one.
  const h = queryRange(levels, raw, raw.length, 150, 1024);
  assert.equal(h.argMax, 200);
  assert.equal(h.argMin, 300);
  // Whole record
  const w = queryRange(levels, raw, raw.length, 0, raw.length);
  assert.equal(w.argMax, 100);
  assert.equal(w.argMin, 300);
});

test('every screen column covers the samples it claims (no gaps or overlaps)', () => {
  const n = 40_000_000;
  for (const [start, span] of [[0, 40_000_000], [123.4, 40_000_000], [1e6, 999_999.5], [0, 1.5]]) {
    let prevEnd = -1;
    for (let p = 0; p < 1920; p++) {
      const [a, b] = columnBounds(start, span, 1920, p, n);
      if (a < 0) continue;
      if (b > a) {
        assert.ok(a >= prevEnd, `column ${p} starts before previous ended: ${a} < ${prevEnd}`);
        prevEnd = b;
      }
    }
    const lastB = columnBounds(start, span, 1920, 1919, n)[1];
    const expectEnd = Math.min(n, Math.floor(start + span));
    assert.equal(lastB, expectEnd, `viewport end ${start}+${span}`);
  }
});

test('two-sample overshoot survives a full-record overview column', () => {
  const n = 40_000_000;
  const raw = new Float32Array(n);
  // A 2-sample overshoot deep in the record
  const c = 27_654_321;
  raw[c] = 0.97; raw[c - 1] = -0.93;
  const levels = buildPyramidSync(raw);
  const width = 1920, span = n, start = 0;
  const outMin = new Float32Array(width), outMax = new Float32Array(width);
  const argMin = new Int32Array(width), argMax = new Int32Array(width);
  queryColumns(levels, raw, n, start, span, width, 0, width, outMin, outMax, argMin, argMax);
  const pMax = Math.floor((c / span) * width);
  const pMin = Math.floor(((c - 1) / span) * width);
  assert.ok(outMax[pMax] >= raw[c], `column ${pMax} max ${outMax[pMax]} >= ${raw[c]}`);
  assert.ok(outMin[pMin] <= raw[c - 1], `column ${pMin} min ${outMin[pMin]} <= ${raw[c - 1]}`);
  // And the first-occurrence index points back at the real sample.
  if (outMax[pMax] === raw[c]) assert.equal(argMax[pMax], c);
  if (outMin[pMin] === raw[c - 1]) assert.equal(argMin[pMin], c - 1);
});

test('strip level fits the viewport width and stays exact', () => {
  const n = 40_000_000;
  const raw = random(n, 3);
  raw[30_000_123] = 2; raw[30_000_124] = 1.9;
  const levels = buildPyramidSync(raw);
  const l = stripLevel(levels, 1920);
  const L = levels[l];
  assert.ok(L.count <= 1920, `strip level count ${L.count} <= 1920`);
  const barMax = L.amx[Math.floor(30_000_123 / L.size)];
  assert.ok(barMax === 30_000_123 || barMax === 30_000_124, `bar argmax ${barMax}`);
});

test('detectNarrowPulses finds 2-sample spikes and not plateaus', () => {
  const n = 1_000_000;
  const raw = new Float32Array(n);
  const centers = [100_032, 250_048, 800_064];
  for (const c of centers) { raw[c] = 0.9; raw[c + 1] = 0.85; }
  const levels = buildPyramidSync(raw);
  const found = detectNarrowPulses(levels, 0, levels[0].count, 0.1);
  const samples = found.map(f => f.sample).sort((a, b) => a - b);
  assert.deepEqual(samples, centers.length ? centers : []);
  // A flat plateau must not be flagged.
  const flat = new Float32Array(n).fill(0.3);
  flat[500_000] = 0.31;
  const fl = buildPyramidSync(flat);
  assert.equal(detectNarrowPulses(fl, 0, fl[0].count, 0.1).length, 0);
});
