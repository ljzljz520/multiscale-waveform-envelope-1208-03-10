/**
 * Index build worker. Four run in parallel over the shared raw buffer.
 *
 * Level 0 block ranges are split evenly. Each upper level is split too, but
 * levels must not overlap in time: a block merges its two children, so all
 * workers barrier after finishing a level (Atomics on a shared counter)
 * before merging the next. Upper-level output ranges are disjoint, so no
 * two workers ever write the same word.
 */

import { buildLevel0, buildUpperLevel } from '../core/pyramid.mjs';

self.addEventListener('message', (e) => {
  const msg = e.data;
  if (msg.type === 'init') {
    self.postMessage({ type: 'ready' });
    return;
  }
  if (msg.type !== 'build') return;

  const raw = new Float32Array(msg.rawBuffer);
  const n = msg.n;
  const workers = msg.workers;
  const widx = msg.workerIndex;
  const ctl = new Int32Array(msg.control);
  const levels = unwrapLevels(msg);

  const t0 = performance.now();

  const l0 = levels[0];
  const per = Math.ceil(l0.count / workers);
  const b0 = widx * per;
  const b1 = Math.min(l0.count, b0 + per);
  buildLevel0(raw, n, b0, b1, l0.mn, l0.mx, l0.amn, l0.amx);
  barrier(ctl, 0, workers);

  for (let l = 1; l < levels.length; l++) {
    const prev = levels[l - 1], cur = levels[l];
    const cPer = Math.ceil(cur.count / workers);
    const cb0 = widx * cPer;
    const cb1 = Math.min(cur.count, cb0 + cPer);
    if (cb0 < cb1) {
      buildUpperLevel(prev, prev.count, cb0, cb1, cur.mn, cur.mx, cur.amn, cur.amx);
    }
    barrier(ctl, l, workers);
  }

  self.postMessage({ type: 'built', workerIndex: widx, ms: performance.now() - t0 });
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

function barrier(ctl, level, workers) {
  const arrived = Atomics.add(ctl, level * 2, 1) + 1;
  if (arrived === workers) {
    Atomics.store(ctl, level * 2 + 1, 1);
    Atomics.notify(ctl, level * 2 + 1);
  } else {
    while (Atomics.load(ctl, level * 2 + 1) === 0) {
      Atomics.wait(ctl, level * 2 + 1, 0, 100);
    }
  }
}
