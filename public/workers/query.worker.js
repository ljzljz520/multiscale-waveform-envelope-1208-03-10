/**
 * Query worker. Four run in parallel, each owning a contiguous range of
 * screen columns. Results are written into SharedArrayBuffers and announced
 * by an id, so the main thread never copies envelopes between workers and
 * the render loop.
 *
 * Staleness: the main thread stores the newest requested generation in a
 * shared Int32Array before posting. A worker processing generation g checks
 * that cell first; if a newer generation already exists, it returns at once
 * (with a `stale` reply) instead of computing an envelope nobody will paint.
 * During a fast zoom sweep this keeps the four workers on the newest viewport
 * rather than grinding through a queue of superseded ones.
 */

import { queryColumns } from '../core/overview.mjs';

let raw = null;
let n = 0;
let levels = [];
let outMin, outMax, outArgMin, outArgMax;
let genCell = null;

self.addEventListener('message', (e) => {
  const msg = e.data;
  if (msg.type === 'init') {
    raw = new Float32Array(msg.rawBuffer);
    n = msg.n;
    levels = unwrapLevels(msg);
    outMin = new Float32Array(msg.outBuffers[0]);
    outMax = new Float32Array(msg.outBuffers[1]);
    outArgMin = new Int32Array(msg.outBuffers[2]);
    outArgMax = new Int32Array(msg.outBuffers[3]);
    genCell = new Int32Array(msg.genBuffer);
    self.postMessage({ type: 'ready' });
    return;
  }

  if (msg.type === 'query') {
    const newest = Atomics.load(genCell, 0);
    if (msg.gen < newest) {
      self.postMessage({ type: 'stale', id: msg.id, gen: msg.gen });
      return;
    }
    const { id, start, span, width, col0, col1 } = msg;
    const t0 = performance.now();
    queryColumns(levels, raw, n, start, span, width, col0, col1,
      outMin, outMax, outArgMin, outArgMax);
    self.postMessage({ type: 'columns', id, gen: msg.gen, col0, col1, ms: performance.now() - t0 });
  }
});

function unwrapLevels(msg) {
  const out = [];
  for (let l = 0; l < msg.levels.length; l++) {
    const d = msg.levels[l];
    out.push({
      level: l,
      size: d.size,
      count: d.count,
      mn: new Float32Array(msg.bufs[d.idx]),
      mx: new Float32Array(msg.bufs[d.idx + 1]),
      amn: new Int32Array(msg.bufs[d.idx + 2]),
      amx: new Int32Array(msg.bufs[d.idx + 3]),
    });
  }
  return out;
}
