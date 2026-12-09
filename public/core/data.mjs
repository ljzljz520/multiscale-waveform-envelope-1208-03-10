import {
  allocatePyramid, levelCount, globalExtremes,
} from '../core/pyramid.mjs';

/** Fetch a Float32 dataset into a SharedArrayBuffer, reporting 0..1 progress. */
export function loadRaw(url, n, onProgress) {
  const buffer = new SharedArrayBuffer(n * 4);
  const dst = new Float32Array(buffer);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onprogress = (e) => {
      if (onProgress && e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new Error(`failed to load ${url}`));
    xhr.onload = () => {
      if (xhr.status !== 200 && xhr.status !== 206) {
        reject(new Error(`HTTP ${xhr.status} for ${url}`)); return;
      }
      const view = new Float32Array(xhr.response);
      if (view.length !== n) {
        reject(new Error(`expected ${n} samples, got ${view.length}`)); return;
      }
      dst.set(view);
      if (onProgress) onProgress(1);
      resolve({ raw: dst, buffer });
    };
    xhr.send();
  });
}

function postBuildInit(worker, init) {
  return new Promise((resolve, reject) => {
    const done = (e) => { if (e.data.type === 'ready') { worker.removeEventListener('message', done); resolve(); } };
    worker.addEventListener('message', done);
    worker.addEventListener('error', (e) => reject(new Error(`build worker: ${e.message || e}`)));
    worker.postMessage(init);
  });
}

/** Spawn four build workers and let the host wait for every `built` message. */
export async function buildPyramidParallel(buffer, n, onProgress) {
  const levels = allocatePyramid(n);
  const workers = numberOfWorkers();
  const control = new SharedArrayBuffer(levelCount(n) * 2 * 4);

  const bufs = [];
  for (const L of levels) bufs.push(L.mn.buffer, L.mx.buffer, L.amn.buffer, L.amx.buffer);
  const desc = levels.map((L, l) => ({ size: L.size, count: L.count, idx: l * 4 }));

  const ws = [];
  for (let i = 0; i < workers; i++) {
    const w = new Worker('./workers/build.worker.js', { type: 'module' });
    ws.push(w);
    await postBuildInit(w, {
      type: 'init', rawBuffer: buffer, n, mode: 'build',
    });
  }

  let done = 0;
  await new Promise((resolve, reject) => {
    for (let i = 0; i < workers; i++) {
      const w = ws[i];
      w.addEventListener('message', (e) => {
        if (e.data.type === 'built') {
          done++;
          if (onProgress) onProgress(done / workers);
          if (done === workers) resolve();
        }
      });
      w.addEventListener('error', (e) => reject(new Error(`build worker: ${e.message || e}`)));
      w.postMessage({
        type: 'build', rawBuffer: buffer, n, workerIndex: i, workers,
        levels: desc, bufs, control,
      });
    }
  });
  for (const w of ws) w.terminate();

  const extremes = globalExtremes(levels);
  return { levels, extremes };
}

export function numberOfWorkers() {
  return 4;
}

export function describeLevels(levels) {
  return levels.map((L, l) => ({ size: L.size, count: L.count, idx: l * 4 }));
}

export function levelBuffers(levels) {
  const bufs = [];
  for (const L of levels) bufs.push(L.mn.buffer, L.mx.buffer, L.amn.buffer, L.amx.buffer);
  return bufs;
}
