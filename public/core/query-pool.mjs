import { numberOfWorkers, describeLevels, levelBuffers } from './data.mjs';

/**
 * Main-thread query orchestration.
 *
 * Each request is a generation carrying its own (start, span). The 1920
 * columns are split across four workers; results land in SharedArrayBuffers.
 * A worker processes messages in order, and the four slices are disjoint, so
 * generation g is only considered complete once all four workers reply for g.
 * At that point the shared arrays hold exactly g's envelope for all columns.
 *
 * The newest completed generation is painted. Older completions that were
 * superseded are dropped rather than painted, so the screen never shows a
 * frame with a mix of two viewports. Coalescing happens by construction: N
 * gesture requests always produce exactly N worker queries, but only the
 * latest completed generation is drawn, so oversampling costs CPU, never
 * correctness. Latency is recorded per painted generation: request arrival at
 * the pool -> all four worker replies -> onFrame (the paint) returning.
 */
export class QueryPool {
  constructor(levels, raw, n, width) {
    this.levels = levels;
    this.raw = raw;
    this.n = n;
    this.width = width;
    this.gen = 0;
    this.paintedGen = 0;
    this.nextId = 1;
    this.count = numberOfWorkers();
    this.workers = [];
    this.outMin = new Float32Array(new SharedArrayBuffer(width * 4));
    this.outMax = new Float32Array(new SharedArrayBuffer(width * 4));
    this.outArgMin = new Int32Array(new SharedArrayBuffer(width * 4));
    this.outArgMax = new Int32Array(new SharedArrayBuffer(width * 4));
    this.genCell = new Int32Array(new SharedArrayBuffer(4));
    /** (view) => void, called to paint a completed generation */
    this.onFrame = null;
    this.pending = new Map();
    this.latency = [];
    /** paintLatency = time the paint callback itself takes (canvas work). */
    this.paintLatency = [];
    /** generations accepted for painting; used by tests/benchmarks */
    this.painted = [];
    this.maxInFlight = this.count * 3;
  }

  async init() {
    const bufs = levelBuffers(this.levels);
    const desc = describeLevels(this.levels);
    const outBuffers = [
      this.outMin.buffer, this.outMax.buffer, this.outArgMin.buffer, this.outArgMax.buffer,
    ];
    for (let i = 0; i < this.count; i++) {
      const w = new Worker('./workers/query.worker.js', { type: 'module' });
      const ready = new Promise((resolve, reject) => {
        w.addEventListener('message', (e) => { if (e.data.type === 'ready') resolve(); });
        w.addEventListener('error', (e) => reject(new Error(`query worker: ${e.message || e}`)));
      });
      this.workers.push(w);
      w.postMessage({
        type: 'init', rawBuffer: this.raw.buffer, n: this.n, levels: desc, bufs, outBuffers,
        genBuffer: this.genCell.buffer,
      });
      await ready;
      w.onmessage = (e) => this._onColumns(e.data);
    }
  }

  _onColumns(msg) {
    if (msg.type !== 'columns' && msg.type !== 'stale') return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    entry.done++;
    if (msg.type === 'stale') entry.stale++;
    if (entry.done < this.count) return;
    this.pending.delete(msg.id);
    // A generation with any stale slice is incomplete: some shared slots still
    // hold another generation's data, so it must never be painted.
    if (entry.stale > 0) return;
    // Paint only the newest requested viewport. Older completed generations
    // are dropped, so the columns on screen always belong to the axes on
    // screen. Painting happens right here, synchronously, rather than in a
    // rAF: the completion arrives inside a worker message event, so a frame
    // is already imminent, and deferring would risk drawing this view's
    // columns under a newer request's axes.
    if (entry.gen !== this.gen) return;
    this.paintedGen = entry.gen;
    this.painted.push(entry.gen);
    const t0 = performance.now();
    if (this.onFrame) this.onFrame(entry.view);
    this.paintLatency.push(performance.now() - t0);
    // Latency = gesture request arrives -> all four replies -> painted.
    this.latency.push(performance.now() - entry.requestedAt);
  }

  /**
   * Ask for the envelope of `view` = {start, span}. Returns the generation
   * number. Latency is measured from the moment the request reaches the pool.
   */
  request(view) {
    this.gen++;
    const id = this.nextId++;
    this.pending.set(id, {
      gen: this.gen,
      done: 0,
      stale: 0,
      requestedAt: performance.now(),
      view: { start: view.start, span: view.span, n: this.n },
    });
    // Publish the newest generation before posting, so workers can skip
    // queries that a later request has already made obsolete.
    Atomics.store(this.genCell, 0, this.gen);
    // Bound the backlog: if the user spins faster than we can draw, drop the
    // oldest still-queued generation's bookkeeping. Its messages are already
    // in worker queues and will run, but we will not paint its partial result.
    if (this.pending.size > this.maxInFlight) {
      const oldest = this.pending.keys().next().value;
      this.pending.delete(oldest);
    }
    const gen = this.gen;
    for (let i = 0; i < this.count; i++) {
      const lo = Math.floor((i * this.width) / this.count);
      const hi = Math.floor(((i + 1) * this.width) / this.count);
      this.workers[i].postMessage({
        type: 'query', id, gen, start: view.start, span: view.span, width: this.width,
        col0: lo, col1: hi,
      });
    }
    return gen;
  }

  terminate() {
    for (const w of this.workers) w.terminate();
    this.workers = [];
  }
}
