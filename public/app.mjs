import { loadRaw, buildPyramidParallel, numberOfWorkers } from './core/data.mjs';
import { QueryPool } from './core/query-pool.mjs';
import { Renderer } from './core/renderer.mjs';
import { queryColumns, detectNarrowPulses } from './core/overview.mjs';

const WIDTH = 1920;

export function getState() { return state; }

const state = {
  n: 0,
  raw: null,
  levels: null,
  extremes: null,
  pool: null,
  renderer: null,
  view: { start: 0, span: 0, yMin: -1, yMax: 1, globalMin: -1, globalMax: 1 },
  renderView: { start: 0, span: 0, yMin: -1, yMax: 1 },
  cols: null,
  globalCols: null,
  pulses: [],
  selection: null,
  hover: null,
  autoY: true,
  perf: null,
};

function qs(name) { return new URLSearchParams(location.search).get(name); }

async function boot() {
  const n = Number(qs('n') || 40_000_000);
  const url = qs('data') || (n === 1_000_000 ? './data/narrow-1m.bin' : './data/scale-40m.bin');
  state.n = n;

  const status = document.getElementById('status');
  status.textContent = '载入原始数据…';

  const tLoad = performance.now();
  const { raw, buffer } = await loadRaw(url, n, (p) => {
    status.textContent = `载入原始数据 ${(p * 100).toFixed(0)}%`;
  });
  state.raw = raw;
  const loadMs = performance.now() - tLoad;

  status.textContent = '并行构建多分辨率索引…';
  const tBuild = performance.now();
  const { levels, extremes } = await buildPyramidParallel(buffer, n, (p) => {
    status.textContent = `构建索引 ${(p * 100).toFixed(0)}%`;
  });
  const buildMs = performance.now() - tBuild;
  state.levels = levels;
  state.extremes = extremes;
  state.view.globalMin = extremes.min;
  state.view.globalMax = extremes.max;

  const canvas = document.getElementById('wave');
  state.renderer = new Renderer({ canvas, width: WIDTH, height: window.innerHeight - 8 });

  state.globalCols = newColumnBuffer(WIDTH);
  queryColumns(levels, raw, n, 0, n, WIDTH, 0, WIDTH,
    state.globalCols.min, state.globalCols.max, state.globalCols.argMin, state.globalCols.argMax);
  state.pulses = detectNarrowPulses(levels, 0, levels[0].count,
    (extremes.max - extremes.min) * 0.22).sort((a, b) => a.sample - b.sample);
  state.perf = {
    loadMs, buildMs, workers: numberOfWorkers(),
    indexBytes: levels.reduce((t, L) => t + L.count * 16, 0),
  };

  state.pool = new QueryPool(levels, raw, n, WIDTH);
  state.cols = {
    min: state.pool.outMin, max: state.pool.outMax,
    argMin: state.pool.outArgMin, argMax: state.pool.outArgMax,
  };
  state.view.yMin = extremes.min - 0.02;
  state.view.yMax = extremes.max + 0.02;
  state.pool.onFrame = (view) => {
    // Columns in the shared arrays belong to exactly this viewport, so the
    // axes drawn must come from it too — never from the newer, still-queued
    // gesture. That keeps every rendered frame internally consistent.
    state.renderView.start = view.start;
    state.renderView.span = view.span;
    if (state.autoY) retargetY();
    draw();
    updateReadout();
  };
  await state.pool.init();

  state.view.span = n;
  state.view.start = 0;
  requestFrame();

  status.style.display = 'none';
  installInput();
  document.getElementById('hud').textContent =
    `${formatCount(n)} 点 · ${state.levels.length} 级索引 · ${(state.perf.indexBytes / 1048576).toFixed(1)} MiB · ` +
    `载入 ${loadMs.toFixed(0)}ms · 建索引 ${buildMs.toFixed(0)}ms · ${numberOfWorkers()} 核`;
  window.__appState = state;
  window.__ready = true;
  updateReadout();
  draw();
}

function newColumnBuffer(width) {
  return {
    min: new Float32Array(width), max: new Float32Array(width),
    argMin: new Int32Array(width), argMax: new Int32Array(width),
  };
}

/**
 * Update the viewport and ask the workers for a fresh envelope.
 * The vertical bounds are chosen from the true per-column extremes when new
 * columns arrive (retargetY), not from the samples that happen to be visible,
 * so a fast sine stays readable and a tall spike still fits on screen.
 */
function requestFrame() {
  state.pool.request(state.view);
  updateReadout();
}

function retargetY() {
  const v = state.renderView;
  let lo = Infinity, hi = -Infinity;
  const c = state.cols;
  for (let x = 0; x < WIDTH; x++) {
    const mn = c.min[x], mx = c.max[x];
    if (!Number.isFinite(mn)) continue;
    if (mn < lo) lo = mn;
    if (mx > hi) hi = mx;
  }
  if (!Number.isFinite(lo)) { lo = state.view.globalMin; hi = state.view.globalMax; }
  // The scale is the envelope's own extremes, so every column's true min and
  // max is inside the pane. A two-sample overshoot therefore keeps its full
  // height instead of being clipped to fit the slower body of the trace.
  const pad = (hi - lo) * 0.03 || 0.01;
  const wantLo = lo - pad, wantHi = hi + pad;
  const dy = v.yMax - v.yMin;
  const need = dy <= 0 || wantLo < v.yMin - dy * 0.5 || wantHi > v.yMax + dy * 0.5 ||
    wantLo > v.yMin + dy * 0.05 || wantHi < v.yMax - dy * 0.05;
  if (!need) return;
  v.yMin = wantLo; v.yMax = wantHi;
}

function clampView(start, span) {
  const n = state.n;
  span = Math.min(n, Math.max(2, span));
  start = Math.max(0, Math.min(n - span, start));
  state.view.start = start;
  state.view.span = span;
}

function setViewport(start, span) {
  clampView(start, span);
  state.selection = null;
  requestFrame();
}

function snapshot() {
  return { n: state.n, levels: state.levels, raw: state.raw, view: state.view, pulses: state.pulses };
}

function installInput() {
  const snap = snapshot();
  const canvas = state.renderer.canvas;
  const H = () => state.renderer.H;
  const stripTop = () => state.renderer.rulerH + state.renderer.plotH;

  const zoomAt = (x, factor) => {
    const v = state.view;
    const anchor = v.start + (x / WIDTH) * v.span;
    const span = Math.min(snap.n, Math.max(2, v.span * factor));
    setViewport(anchor - (x / WIDTH) * span, span);
  };

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomAt(e.clientX - canvas.getBoundingClientRect().left, Math.exp(e.deltaY * 0.0016));
  }, { passive: false });

  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, start: state.view.start, span: state.view.span, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (drag) {
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 3) drag.moved = true;
      if (drag.moved) {
        setViewport(drag.start - (dx / WIDTH) * drag.span, drag.span);
        return;
      }
    }
    state.hover = hoverInfo(x, y);
    draw();
  });
  canvas.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const wasDrag = drag.moved;
    drag = null;
    if (!wasDrag) onClick(x, y);
  });
  canvas.addEventListener('pointerleave', () => {
    if (state.hover) { state.hover = null; draw(); }
  });

  function hoverInfo(x, y) {
    const v = state.view;
    const col = Math.max(0, Math.min(WIDTH - 1, Math.floor(x)));
    const c = state.cols;
    const hp = nearestPulse(x);
    state.hotPulse = hp;
    if (y >= stripTop()) {
      // In the strip, report the pulse under the cursor, not a viewport column
      // that the strip does not represent.
      return {
        x,
        sample: hp ? hp.sample : Math.floor((x / WIDTH) * snap.n),
        min: hp ? hp.value : 0, max: hp ? hp.value : 0,
        argMin: hp ? hp.sample : -1, argMax: hp ? hp.sample : -1,
        strip: true,
      };
    }
    return {
      x,
      sample: Math.floor(v.start + (x / WIDTH) * v.span),
      min: c.min[col], max: c.max[col], argMin: c.argMin[col], argMax: c.argMax[col],
      strip: false,
    };
  }

  /**
   * Plot clicks: the target is always the exact extreme under the pixel.
   * Ties are already resolved to the first occurrence by the query, so
   * clicking a plateau lands on its earliest sample. Clicking over an empty
   * part of the envelope (a narrow spike pokes above or below it) uses the
   * column's true extreme, which may lie far from the cursor's x.
   * The drill-down zooms so one sample spans several pixels: 256-sample
   * window at 1920 px is ~0.13 samples/px, so a two-sample overshoot is a
   * clear feature and its sample number is readable on the ruler.
   */
  const DRILL_SPAN = 256;

  function onClick(x, y) {
    const v = state.view;
    const col = Math.max(0, Math.min(WIDTH - 1, Math.floor(x)));
    if (y >= stripTop()) {
      const p = nearestPulse(x);
      if (p) { jumpToPulse(p); return; }
      const sample = (x / WIDTH) * state.n;
      setViewport(sample - v.span / 2, v.span);
      return;
    }
    if (y < state.renderer.rulerH) return;
    const c = state.cols;
    const sampleUnder = Math.floor(v.start + (x / WIDTH) * v.span);
    if (!Number.isFinite(c.min[col])) { jump(sampleUnder); return; }
    const py0 = state.renderer.rulerH, ph = state.renderer.plotH;
    const yOf = (val) => py0 + ph - 2 - ((val - v.yMin) / (v.yMax - v.yMin || 1)) * (ph - 4);
    const top = yOf(c.max[col]), bot = yOf(c.min[col]);
    let sample;
    if (y < Math.min(top, bot)) sample = c.argMax[col];
    else if (y > Math.max(top, bot)) sample = c.argMin[col];
    else sample = sampleUnder;
    jump(sample);
  }

  function jump(sample) {
    const value = rawValue(sample);
    const span = Math.min(state.view.span, DRILL_SPAN);
    setViewport(sample - span / 2 + 0.5, span);
    state.selection = { sample, value };
  }

  function rawValue(sample) {
    const i = Math.max(0, Math.min(state.n - 1, Math.round(sample)));
    return state.raw[i];
  }

  function nearestPulse(x) {
    let best = null, bestD = 9;
    for (const p of snap.pulses) {
      const px = (p.sample / state.n) * WIDTH;
      const d = Math.abs(px - x);
      if (d <= bestD) { bestD = d; best = p; }
    }
    return best;
  }

  function jumpToPulse(p) {
    const span = 256;
    setViewport(p.sample - span / 2 + 0.5, span);
    state.selection = { sample: p.sample, value: p.value };
  }

  window.__setViewport = (start, span) => setViewport(start, span);
  window.__clickAt = (x, y) => onClick(x, y);
  window.__jumpPulse = (index) => jumpToPulse(snap.pulses[index]);
  window.__reset = () => setViewport(0, snap.n);
  window.__hoverAt = (x, y) => { state.hover = hoverInfo(x, y); draw(); };
  window.__perf = () => state.perf;
  window.__state = () => state;
}

function draw() {
  const s = state;
  if (!s.renderer || !s.cols) return;
  const rv = s.renderView;
  s.renderer.draw({
    cols: s.cols,
    global: s.globalCols,
    pulses: s.pulses,
    view: {
      start: rv.start, span: rv.span, n: s.n,
      yMin: rv.yMin, yMax: rv.yMax,
      globalMin: s.view.globalMin, globalMax: s.view.globalMax,
    },
    selection: s.selection,
    hover: s.hover,
    hot: s.hotPulse,
  });
}

function updateReadout(selected) {
  const r = document.getElementById('readout');
  if (!r) return;
  const v = state.view;
  const per = v.span / WIDTH;
  r.textContent = `start=${Math.round(v.start)} span=${Math.round(v.span)} ` +
    `· ${per >= 1 ? per.toFixed(1) + ' 采样/px' : (WIDTH / v.span).toFixed(1) + ' px/采样'}` +
    (selected != null ? ` · 选中 #${selected}` : '');
}

function formatCount(c) {
  if (c >= 1e9) return (c / 1e9).toFixed(2) + 'G';
  if (c >= 1e6) return (c / 1e6).toFixed(1) + 'M';
  if (c >= 1e3) return (c / 1e3).toFixed(1) + 'k';
  return String(c);
}

window.addEventListener('resize', () => {
  if (!state.renderer) return;
  state.renderer = new Renderer({
    canvas: state.renderer.canvas, width: WIDTH, height: window.innerHeight - 8,
  });
  draw();
});

if (typeof document !== 'undefined') {
  boot().catch((err) => {
    console.error(err);
    const status = document.getElementById('status');
    if (status) status.textContent = '失败：' + err.message;
    window.__bootError = String(err && err.stack ? err.stack : err);
  });
}

