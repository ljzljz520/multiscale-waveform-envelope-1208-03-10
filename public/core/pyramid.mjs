/**
 * Multi-resolution min/max index over a Float32Array.
 *
 * Level L covers blocks of `MIN_BLOCK << L` samples. Every block stores the
 * exact minimum and maximum of its samples and, for each, the absolute sample
 * index of its *first* occurrence. Levels are combined bottom-up, so the
 * index is exact: a query never sees an averaged or decimated value, which is
 * what keeps a two-sample overshoot visible when 40 M samples fit on screen.
 */

export const MIN_BLOCK = 64;

export function blockSizeForLevel(level) {
  return MIN_BLOCK << level;
}

export function blockCountForLevel(n, level) {
  return Math.ceil(n / blockSizeForLevel(level));
}

/** Number of levels needed so the top level has a single block. */
export function levelCount(n) {
  let levels = 1;
  while (blockCountForLevel(n, levels - 1) > 1) levels++;
  return levels;
}

/**
 * Build level 0 blocks [b0, b1) from `raw` into caller-provided arrays.
 * `out` holds mn/mx (Float32Array) and amn/amx (Int32Array), indexed by block.
 * Returns nothing; this is the hot parallel loop.
 */
export function buildLevel0(raw, n, b0, b1, mn, mx, amn, amx) {
  const size = MIN_BLOCK;
  const limit = Math.min(b1, Math.ceil(n / size));
  for (let b = b0; b < limit; b++) {
    const a = b * size;
    const z = Math.min(n, a + size);
    let vMin = raw[a], vMax = raw[a];
    let iMin = a, iMax = a;
    for (let i = a + 1; i < z; i++) {
      const v = raw[i];
      if (v < vMin) { vMin = v; iMin = i; }
      else if (v === vMin && i < iMin) { iMin = i; }
      if (v > vMax) { vMax = v; iMax = i; }
      else if (v === vMax && i < iMax) { iMax = i; }
    }
    mn[b] = vMin; mx[b] = vMax; amn[b] = iMin; amx[b] = iMax;
  }
}

/**
 * Build upper-level blocks [b0, b1) by merging pairs of the previous level.
 * Ties keep the earlier absolute sample index, i.e. first occurrence.
 */
export function buildUpperLevel(prev, prevCount, b0, b1, mn, mx, amn, amx) {
  const limit = Math.min(b1, Math.ceil(prevCount / 2));
  for (let b = b0; b < limit; b++) {
    const c0 = b * 2;
    const c1 = Math.min(prevCount, c0 + 2);
    let vMin = prev.mn[c0], vMax = prev.mx[c0];
    let iMin = prev.amn[c0], iMax = prev.amx[c0];
    for (let c = c0 + 1; c < c1; c++) {
      const pm = prev.mn[c], px = prev.mx[c], pim = prev.amn[c], pix = prev.amx[c];
      if (pm < vMin || (pm === vMin && pim < iMin)) { vMin = pm; iMin = pim; }
      if (px > vMax || (px === vMax && pix < iMax)) { vMax = px; iMax = pix; }
    }
    mn[b] = vMin; mx[b] = vMax; amn[b] = iMin; amx[b] = iMax;
  }
}

/**
 * Allocate every level into SharedArrayBuffers and describe them.
 * Small datasets still get full levels; level count stays logarithmic.
 */
export function allocatePyramid(n) {
  const levels = [];
  const lv = levelCount(n);
  for (let l = 0; l < lv; l++) {
    const size = blockSizeForLevel(l);
    const count = blockCountForLevel(n, l);
    levels.push({
      level: l,
      size,
      count,
      mn: new Float32Array(new SharedArrayBuffer(count * 4)),
      mx: new Float32Array(new SharedArrayBuffer(count * 4)),
      amn: new Int32Array(new SharedArrayBuffer(count * 4)),
      amx: new Int32Array(new SharedArrayBuffer(count * 4)),
    });
  }
  return levels;
}

/** Single-threaded build over the whole record, for tests and fallbacks. */
export function buildPyramidSync(raw, n = raw.length) {
  const levels = allocatePyramid(n);
  const l0 = levels[0];
  buildLevel0(raw, n, 0, l0.count, l0.mn, l0.mx, l0.amn, l0.amx);
  for (let l = 1; l < levels.length; l++) {
    const prev = levels[l - 1], cur = levels[l];
    buildUpperLevel(prev, prev.count, 0, cur.count, cur.mn, cur.mx, cur.amn, cur.amx);
  }
  return levels;
}

/** Global min/max and their first-occurrence indices from the top level. */
export function globalExtremes(levels) {
  const top = levels[levels.length - 1];
  if (top.count === 1) {
    return { min: top.mn[0], max: top.mx[0], argMin: top.amn[0], argMax: top.amx[0] };
  }
  // Should not happen for a complete pyramid, but stay exact if it does.
  let min = Infinity, max = -Infinity, argMin = 0, argMax = 0;
  for (let b = 0; b < top.count; b++) {
    if (top.mn[b] < min) { min = top.mn[b]; argMin = top.amn[b]; }
    if (top.mx[b] > max) { max = top.mx[b]; argMax = top.amx[b]; }
  }
  return { min, max, argMin, argMax };
}

/** Total index bytes (four arrays per level) for a record of length n. */
export function indexBytes(n) {
  let total = 0;
  const lv = levelCount(n);
  for (let l = 0; l < lv; l++) total += blockCountForLevel(n, l) * 16;
  return total;
}
