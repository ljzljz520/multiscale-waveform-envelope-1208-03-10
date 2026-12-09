/**
 * Exact envelope queries and viewport maths.
 *
 * A screen column p of viewport [start, start+span) maps to the integer
 * sample interval [floor(start+p*span/W), floor(start+(p+1)*span/W)). Those
 * intervals cover the viewport with no gaps and no overlaps, so no sample —
 * and therefore no two-sample overshoot — can fall between pixels. Column
 * extremes come straight from the pyramid and are never interpolated.
 */

import { MIN_BLOCK } from './pyramid.mjs';

const LOG_MIN_BLOCK = 6; // log2(MIN_BLOCK)
const MIN_BLOCK_MASK = MIN_BLOCK - 1;

export function sampleAt(start, span, width, x) {
  return start + (x / width) * span;
}

export function xOfSample(start, span, width, sample) {
  return ((sample - start) / span) * width;
}

/** Integer sample interval for screen column p (clamped to [0, n)). */
export function columnBounds(start, span, width, p, n) {
  const a = Math.max(0, Math.min(n, Math.floor(start + (p / width) * span)));
  const b = Math.max(a, Math.min(n, Math.floor(start + ((p + 1) / width) * span)));
  return [a, b];
}

/**
 * Exact min/max over raw range [a, b) plus the absolute index of the first
 * occurrence of each. Greedy largest-aligned-power-of-two decomposition
 * against the pyramid, raw scan for the sub-block remainder.
 */
export function queryRangeInto(levels, raw, n, a, b, out, base) {
  if (a < 0) a = 0;
  if (b > n) b = n;
  let vMin = Infinity, vMax = -Infinity, iMin = -1, iMax = -1;

  while (a < b && (a & MIN_BLOCK_MASK) !== 0) {
    const v = raw[a];
    if (vMin === Infinity || v < vMin) { vMin = v; iMin = a; }
    if (vMax === -Infinity || v > vMax) { vMax = v; iMax = a; }
    a++;
  }

  const topSize = levels[levels.length - 1].size;

  while (a < b) {
    let s = 1 << (31 - Math.clz32(b - a));
    if (s > topSize) s = topSize;
    while (s > MIN_BLOCK && (a & (s - 1)) !== 0) s >>= 1;
    if (s < MIN_BLOCK) break;

    const L = levels[31 - Math.clz32(s >> LOG_MIN_BLOCK)];
    const bi = a / s;
    const bm = L.mn[bi], bx = L.mx[bi];
    if (vMin === Infinity || bm < vMin || (bm === vMin && L.amn[bi] < iMin)) {
      vMin = bm; iMin = L.amn[bi];
    }
    if (vMax === -Infinity || bx > vMax || (bx === vMax && L.amx[bi] < iMax)) {
      vMax = bx; iMax = L.amx[bi];
    }
    a += s;
  }

  while (a < b) {
    const v = raw[a];
    if (vMin === Infinity || v < vMin) { vMin = v; iMin = a; }
    else if (v === vMin && a < iMin) iMin = a;
    if (vMax === -Infinity || v > vMax) { vMax = v; iMax = a; }
    else if (v === vMax && a < iMax) iMax = a;
    a++;
  }

  out[base] = vMin; out[base + 1] = vMax; out[base + 2] = iMin; out[base + 3] = iMax;
}

export function queryRange(levels, raw, n, a, b) {
  const out = new Float64Array(4);
  queryRangeInto(levels, raw, n, a, b, out, 0);
  return { min: out[0], max: out[1], argMin: out[2], argMax: out[3] };
}

/**
 * Fill columns [col0, col1) of a width-column viewport. Writes min/max
 * (Float32) and first-occurrence indices (Int32).
 *
 * Two regimes:
 *  - span >= width: column p owns the half-open interval
 *    [floor(x_p), floor(x_{p+1})). The intervals tile the viewport, so every
 *    sample belongs to exactly one column and a two-sample overshoot cannot
 *    slip between pixels.
 *  - span < width: a single sample spans several pixels. Each column owns
 *    [floor(x_p), ceil(x_p)+1) — the sample it starts at plus any sample the
 *    pixel overlaps — so adjacent columns share one sample and the trace
 *    stays continuous. A column with a genuine gap keeps [floor, ceil) and
 *    becomes empty; those columns are simply skipped when drawing.
 */
export function queryColumns(levels, raw, n, start, span, width, col0, col1,
  outMin, outMax, outArgMin, outArgMax, scratch) {
  const tmp = scratch || new Float64Array(4);
  const last = Math.min(col1, width);
  const zoomedIn = span < width;
  for (let p = col0; p < last; p++) {
    const xa = start + (p / width) * span;
    const xb = start + ((p + 1) / width) * span;
    const a = Math.max(0, Math.floor(xa));
    const b = Math.max(a, Math.min(n, Math.floor(xb)));
    if (zoomedIn) {
      const pa = Math.floor(xa);
      const pb = Math.min(n, Math.ceil(xb) + 1);
      if (pb <= pa) {
        outMin[p] = NaN; outMax[p] = NaN; outArgMin[p] = -1; outArgMax[p] = -1;
        continue;
      }
      queryRangeInto(levels, raw, n, Math.max(0, pa), pb, tmp, 0);
      outMin[p] = tmp[0]; outMax[p] = tmp[1];
      outArgMin[p] = tmp[2]; outArgMax[p] = tmp[3];
      continue;
    }
    if (b <= a) {
      outMin[p] = NaN; outMax[p] = NaN; outArgMin[p] = -1; outArgMax[p] = -1;
      continue;
    }
    queryRangeInto(levels, raw, n, a, b, tmp, 0);
    outMin[p] = tmp[0]; outMax[p] = tmp[1];
    outArgMin[p] = tmp[2]; outArgMax[p] = tmp[3];
  }
}

/**
 * Finest pyramid level whose block count still fits in `width` bars. The
 * strip then draws one exact block per bar (values unchanged, bar widths
 * extended to neighbours) and every block is exact, so a two-sample pulse
 * remains visible even at 40 M samples.
 */
export function stripLevel(levels, width) {
  for (let l = levels.length - 1; l >= 0; l--) {
    if (levels[l].count <= width) return l;
  }
  return 0;
}

/**
 * Level-0 blocks whose extreme sticks out of its local neighbourhood: narrow
 * transients (a 1-3 sample overshoot in otherwise quiet data) that are easy
 * to miss by eye. Plateaus stay quiet because their neighbourhood contains
 * them.
 */
export function detectNarrowPulses(levels, b0, b1, threshold) {
  const L = levels[0];
  const found = [];
  const radius = 6;
  const end = Math.min(L.count - radius, b1);
  for (let b = Math.max(radius, b0); b < end; b++) {
    let nearMin = Infinity, nearMax = -Infinity;
    for (let k = b - radius; k <= b + radius; k++) {
      if (k === b) continue;
      if (L.mn[k] < nearMin) nearMin = L.mn[k];
      if (L.mx[k] > nearMax) nearMax = L.mx[k];
    }
    if (L.mx[b] - nearMax >= threshold) {
      found.push({ sample: L.amx[b], value: L.mx[b], dir: 1, amp: L.mx[b] - nearMax });
    } else if (nearMin - L.mn[b] >= threshold) {
      found.push({ sample: L.amn[b], value: L.mn[b], dir: -1, amp: nearMin - L.mn[b] });
    }
  }
  return found;
}
