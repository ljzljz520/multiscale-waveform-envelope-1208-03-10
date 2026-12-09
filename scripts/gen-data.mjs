import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'data');
fs.mkdirSync(out, { recursive: true });

function writeBin(name, arr) {
  const f = path.join(out, `${name}.bin`);
  fs.writeFileSync(f, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
  console.log(`${f}: ${arr.length} samples, ${(arr.byteLength / 1024 / 1024).toFixed(1)} MiB`);
}

/** Deterministic PRNG so tests get identical ground truth on every run. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 40 M point scale test. Three sine bands plus 20 narrow transients whose
 * width is 1-3 samples. Targets sit inside a single 64-sample index block,
 * so two-sample overshoots are the case the overview must preserve.
 */
function makeScale(n) {
  const rand = mulberry32(0x51CA11E);
  const a = new Float32Array(n);
  const targets = [];
  for (let i = 0; i < n; i++) {
    a[i] = Math.sin(i * 0.001 + Math.sin(i * 1e-5) * 40) * 0.08
      + Math.sin(i * 0.00031) * 0.05
      + Math.sin(i * 0.173) * 0.01;
  }
  for (let k = 0; k < 20; k++) {
    const center = 64 * (1000 + Math.floor(rand() * (n / 64 - 2000)));
    const width = k % 4 === 0 ? 1 : k % 4 === 1 ? 2 : k % 4 === 2 ? 3 : 2;
    const sign = k % 2 ? -1 : 1;
    const amp = 0.55 + rand() * 0.4;
    for (let j = 0; j < width; j++) a[center + j] += sign * amp * (1 - j / (width + 1));
    targets.push({ center, width, sign, amp });
  }
  return { arr: a, targets };
}

/** Narrow pulses: a 2-sample overshoot inside 4096 quiet samples, repeated. */
function makeNarrow(n) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = Math.sin(i * 0.002) * 0.02 + (i % 997 === 0 ? 0.004 : 0);
  const targets = [];
  for (let c = 2048 + 100; c + 3 < n; c += 4096) {
    a[c] = 0.9; a[c + 1] = 0.85; a[c - 1] = -0.7;
    targets.push({ center: c, width: 2 });
  }
  return { arr: a, targets };
}

const scale = makeScale(40_000_000);
writeBin('scale-40m', scale.arr);
fs.writeFileSync(path.join(out, 'scale-40m.targets.json'), JSON.stringify({ n: 40_000_000, targets: scale.targets }));

writeBin('narrow-1m', makeNarrow(1_000_000).arr);
