/**
 * Canvas renderer, three stacked regions:
 *
 *  A  ruler      sample-number ticks for the current viewport
 *  B  plot       exact per-column envelope of the current viewport
 *  C  strip      whole-record exact envelope, narrow-pulse locator ticks, the
 *                current viewport window, and the "two sample" sample band
 *
 * Rule for B: whenever span >= pixel count, each pixel is one exact sample
 * interval. When span < pixel count, a single sample spans several pixels,
 * so adjacent columns share samples and the trace is drawn as a staircase
 * polyline (hold the last value to the next column, then step). No
 * interpolation, no averaging, no anti-alias merging of a 2-sample spike.
 *
 * Rule for C: the strip is always the *whole* record, so a transient stays at
 * its true position and a click can jump to it from anywhere.
 */

const C = {
  bg: '#070b14',
  pane: '#0c1322',
  grid: '#141d33',
  envelope: '#5cc8ff',
  line: '#c7e9ff',
  stripBg: '#080d18',
  stripEnv: '#2b5d80',
  pulse: '#ffb454',
  pulseHot: '#ffe1a6',
  viewport: '#7ea6ff',
  selection: '#ffd166',
  text: '#8b9cc6',
  dim: '#5d6c90',
  hover: '#e8efff',
};

export class Renderer {
  constructor({ canvas, width, height, rulerH = 24, stripH = 96, dpr = 1 }) {
    this.canvas = canvas;
    this.W = width;
    this.H = height;
    this.rulerH = rulerH;
    this.stripH = stripH;
    this.dpr = dpr;
    this.plotH = height - rulerH - stripH;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /**
   * @param {object} s
   *   cols     current viewport columns {min,max,argMin,argMax}, length W
   *   global   whole-record columns, length W
   *   pulses   [{sample,value,dir}] narrow transients (absolute samples)
   *   view     {start,span,n,yMin,yMax,globalMin,globalMax}
   *   selection {sample,value} | null
   *   hover     {x, sample,min,max,argMin,argMax, inStrip} | null
   *   hot       currently hovered pulse object | null
   */
  draw(s) {
    this.hotPulse = s.hot || null;
    const ctx = this.ctx;
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, this.W, this.H);

    this._ruler(s.view);
    const py = this.rulerH;
    ctx.fillStyle = C.pane;
    ctx.fillRect(0, py, this.W, this.plotH);
    this._grid(py);
    if (s.view.span >= this.W) this._envelope(s.cols, s.view, py, this.plotH);
    else this._polyline(s.cols, s.view, py, this.plotH);
    if (s.selection) this._selection(s.selection, s.view, py, this.plotH);

    const sy = py + this.plotH;
    this._strip(s.global, s.pulses, s.view, sy, this.stripH);

    if (s.hover) this._hover(s.hover, s.view, py, sy + this.stripH);
  }

  _y(v, view, y, h) {
    return y + h - 2 - ((v - view.yMin) / (view.yMax - view.yMin || 1)) * (h - 4);
  }

  _ruler(view) {
    const ctx = this.ctx;
    ctx.fillStyle = '#050810';
    ctx.fillRect(0, 0, this.W, this.rulerH);
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'middle';
    const step = niceStep(view.span / 8);
    for (let smp = Math.ceil(view.start / step) * step; smp <= view.start + view.span; smp += step) {
      if (smp < 0 || smp > view.n) continue;
      const x = Math.round(((smp - view.start) / view.span) * this.W);
      ctx.fillStyle = C.text;
      ctx.fillRect(x, this.rulerH - 5, 1, 5);
      ctx.fillText(formatSamples(smp), x + 3, this.rulerH / 2 - 2);
    }
  }

  _grid(y) {
    const ctx = this.ctx;
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = 0; k <= 4; k++) {
      const gy = Math.round(y + (k / 4) * this.plotH) + 0.5;
      ctx.moveTo(0, gy); ctx.lineTo(this.W, gy);
    }
    ctx.stroke();
  }

  _envelope(cols, view, y, h) {
    this.lastYMin = view.yMin; this.lastYMax = view.yMax;
    const ctx = this.ctx;
    ctx.strokeStyle = C.envelope;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < this.W; x++) {
      const mn = cols.min[x];
      if (!Number.isFinite(mn)) continue;
      const a = this._y(mn, view, y, h);
      const b = this._y(cols.max[x], view, y, h);
      const lo = Math.min(a, b), hi = Math.max(a, b);
      // Each column is a vertical 1px stroke from exact min to exact max.
      ctx.moveTo(x + 0.5, lo);
      ctx.lineTo(x + 0.5, hi);
    }
    ctx.stroke();
  }

  /**
   * Sub-pixel zoom: at 7.5 px/sample a two-sample overshoot is a 15 px spike.
   * Columns share samples, so the trace is drawn as a staircase: hold the
   * last value to the next column, then step. This keeps the spike connected
   * instead of rendering it as an isolated dot.
   */
  _polyline(cols, view, y, h) {
    this.lastYMin = view.yMin; this.lastYMax = view.yMax;
    const ctx = this.ctx;
    ctx.strokeStyle = C.line;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let prevY = null, prevX = 0;
    for (let x = 0; x < this.W; x++) {
      if (!Number.isFinite(cols.min[x])) continue;
      const yy = this._y((cols.min[x] + cols.max[x]) / 2, view, y, h);
      if (prevY == null) {
        ctx.moveTo(x + 0.5, yy);
      } else {
        ctx.lineTo(prevX + 0.5, yy);
        ctx.lineTo(x + 0.5, yy);
      }
      prevY = yy; prevX = x;
    }
    ctx.stroke();
    ctx.fillStyle = C.line;
    for (let x = 0; x < this.W; x++) {
      const mn = cols.min[x];
      if (!Number.isFinite(mn)) continue;
      const yy = Math.round(this._y(mn, view, y, h));
      ctx.fillRect(x, yy - 1, 1, 2);
    }
  }

  _selection(sel, view, y, h) {
    const ctx = this.ctx;
    const x = ((sel.sample - view.start) / view.span) * this.W;
    const py = this._y(sel.value, view, y, h);
    if (x > -2 && x < this.W + 2) {
      ctx.strokeStyle = C.selection;
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, y); ctx.lineTo(Math.round(x) + 0.5, y + h);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // The horizontal marker always spans the pane so the selected level is
    // readable even when the sample scrolls off the side.
    ctx.strokeStyle = C.selection;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(py) + 0.5); ctx.lineTo(this.W, Math.round(py) + 0.5);
    ctx.stroke();
    ctx.fillStyle = C.selection;
    ctx.fillRect(0, Math.round(py) - 4, 3, 9);
    ctx.fillRect(this.W - 3, Math.round(py) - 4, 3, 9);
    ctx.font = '11px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillText(`#${sel.sample} = ${fmtVal(sel.value)}`, 12, Math.max(y + 10, Math.round(py) - 9));
  }

  /**
   * Strip = whole record, so it is drawn with a fixed global mapping:
   * x = sample / n * W, y from globalMin..globalMax.
   */
  _strip(global, pulses, view, y, h) {
    const ctx = this.ctx;
    ctx.fillStyle = C.stripBg;
    ctx.fillRect(0, y, this.W, h);

    const lo = view.globalMin, hi = view.globalMax;
    const pad = (hi - lo) * 0.08 || 0.01;
    const gLo = lo - pad, gHi = hi + pad;
    const laneTop = y + 22;
    const laneH = h - 44;
    const gy = (v) => laneTop + laneH - ((v - gLo) / (gHi - gLo)) * laneH;
    this.stripGY = gy;

    ctx.strokeStyle = '#0e1730';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const mid = gy((gLo + gHi) / 2);
    ctx.moveTo(0, Math.round(mid) + 0.5); ctx.lineTo(this.W, Math.round(mid) + 0.5);
    ctx.stroke();

    ctx.strokeStyle = C.stripEnv;
    ctx.beginPath();
    for (let x = 0; x < this.W; x++) {
      if (!Number.isFinite(global.min[x])) continue;
      const a = gy(global.min[x]), b = gy(global.max[x]);
      ctx.moveTo(x + 0.5, Math.min(a, b));
      ctx.lineTo(x + 0.5, Math.max(a, b));
    }
    ctx.stroke();

    // Viewport window (the span currently shown above).
    const x0 = Math.max(0, (view.start / view.n) * this.W);
    const x1 = Math.min(this.W, ((view.start + view.span) / view.n) * this.W);
    ctx.fillStyle = 'rgba(126,166,255,0.10)';
    ctx.fillRect(x0, laneTop - 2, Math.max(1, x1 - x0), laneH + 4);
    ctx.strokeStyle = C.viewport;
    ctx.lineWidth = 1;
    if (x1 - x0 >= 2) {
      ctx.strokeRect(Math.round(x0) + 0.5, laneTop - 1.5, Math.max(2, Math.round(x1 - x0)), laneH + 3);
    } else {
      ctx.fillStyle = C.viewport;
      ctx.fillRect(Math.round((view.start / view.n) * this.W), laneTop - 2, 2, laneH + 4);
    }

    // Narrow-pulse locator ticks: a stem to the marker plus a triangle, so a
    // 2-sample overshoot that is sub-pixel-thin at this scale still shows.
    for (const p of pulses) {
      const px = (p.sample / view.n) * this.W;
      if (px < -2 || px > this.W + 2) continue;
      const hot = p === this.hotPulse;
      const py = gy(p.value);
      ctx.fillStyle = hot ? C.pulseHot : C.pulse;
      ctx.fillRect(Math.round(px), Math.min(py, laneTop + laneH), 1, Math.abs(laneTop + laneH - py));
      const tipY = laneTop + laneH + 6;
      ctx.beginPath();
      ctx.moveTo(px, tipY);
      ctx.lineTo(px + 4, tipY + 7);
      ctx.lineTo(px - 4, tipY + 7);
      ctx.closePath();
      ctx.fill();
    }

    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = C.text;
    ctx.textBaseline = 'middle';
    ctx.fillText('窄脉冲样带 · 整条记录精确包络', 8, y + 12);
    ctx.fillStyle = C.pulse;
    ctx.fillText(`窄脉冲 ${pulses.length} 处 · 点击三角可定位`, 232, y + 12);
    ctx.fillStyle = C.dim;
    ctx.textAlign = 'right';
    ctx.fillText(`${fmtVal(lo)} … ${fmtVal(hi)}`, this.W - 8, y + 12);
    ctx.textAlign = 'left';
  }

  _hover(hv, view, py, bottom) {
    const ctx = this.ctx;
    const x = Math.round(hv.x) + 0.5;
    ctx.strokeStyle = '#d7e2ff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, py); ctx.lineTo(x, bottom);
    ctx.stroke();
    const text = hv.strip
      ? (hv.sample >= 0 ? `窄脉冲 @ ${hv.sample} · 值 ${fmtVal(hv.max)}` : `整条记录 · 位置 ${hv.sample}`)
      : `x ${hv.sample} · min ${fmtVal(hv.min)} @ ${hv.argMin} · max ${fmtVal(hv.max)} @ ${hv.argMax}`;
    ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    const w = ctx.measureText(text).width + 14;
    const bx = Math.min(this.W - w - 2, Math.max(2, hv.x + 10));
    const by = py + 6;
    ctx.fillStyle = 'rgba(4,8,18,0.95)';
    ctx.fillRect(bx, by, w, 22);
    ctx.strokeStyle = '#3a5484';
    ctx.strokeRect(bx + 0.5, by + 0.5, w, 21);
    ctx.fillStyle = C.hover;
    ctx.fillText(text, bx + 7, by + 11);
  }

  yToValue(yPix, view, y, h) {
    return view.yMin + ((y + h - 2 - yPix) / (h - 4)) * (view.yMax - view.yMin);
  }
}

export function niceStep(raw) {
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

export function formatSamples(smp) {
  const v = Math.round(smp);
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'G';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(2) + 'k';
  return String(v);
}

export function fmtVal(v) {
  if (!Number.isFinite(v)) return String(v);
  if (v === 0) return '0';
  const a = Math.abs(v);
  return a >= 1e-3 ? v.toFixed(4) : v.toExponential(2);
}
