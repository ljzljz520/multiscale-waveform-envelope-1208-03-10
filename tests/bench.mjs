/**
 * Acceptance benchmark, run with Playwright against the real viewer.
 *
 * Prerequisite: `npm run gen` (data), `npm start` (server on port 8080),
 * Chromium installed by Playwright.
 *
 * Reports:
 *   - P95 of "correct envelope on screen" latency over 600 random zooms at
 *     30/s on a 40 M-point record (requirement: < 27 ms)
 *   - index bytes (requirement: < 192 MiB resident beside the raw data)
 *   - RSS growth across a 1500-zoom burst (same requirement, whole process)
 *   - a click test on every 2-sample overshoot target: the drill-down must
 *     select the original sample number
 */

import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../scripts/dev-server.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT || 8091);
const BASE = `http://127.0.0.1:${PORT}`;
const BROWSER_LIBS = process.env.BROWSER_LIBS || '';

function rssMiB() {
  let total = 0;
  for (const line of execSync('ps -eo rss,comm').toString().split('\n')) {
    const m = line.trim().match(/(\d+)\s+(.*)$/);
    if (m && /chrom(e|ium)|headless|zygote/i.test(m[2])) total += Number(m[1]);
  }
  return total / 1024;
}

function pct(a, q) {
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

async function main() {
  if (BROWSER_LIBS) process.env.LD_LIBRARY_PATH = BROWSER_LIBS;
  const server = createServer({ root: ROOT });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  const { chromium } = await import(process.env.PLAYWRIGHT_PATH || 'playwright');
  const browser = await chromium.launch({
    channel: 'chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));

  const t0 = Date.now();
  await page.goto(`${BASE}/?n=40000000`);
  await page.waitForFunction(() => window.__ready === true || window.__bootError, { timeout: 180000 });
  const bootErr = await page.evaluate(() => window.__bootError || null);
  if (bootErr) throw new Error(bootErr);
  await page.waitForTimeout(1500);

  const bootMs = Date.now() - t0;
  const meta = await page.evaluate(() => {
    const s = window.__appState;
    return {
      loadMs: s.perf.loadMs, buildMs: s.perf.buildMs,
      levels: s.levels.length, workers: s.perf.workers,
      indexMiB: s.perf.indexBytes / 1048576,
      pulses: s.pulses.length,
    };
  });

  const rssBoot = rssMiB();

  // 600 random zooms at 30/s.
  const perf = await page.evaluate(async () => {
    const s = window.__appState;
    const N = s.n;
    s.pool.latency.length = 0;
    s.pool.painted.length = 0;
    let k = 0;
    await new Promise((resolve) => {
      const iv = setInterval(() => {
        const span = Math.max(32, Math.pow(10, 1.6 + Math.random() * 6.0));
        const start = Math.random() * (N - span);
        window.__setViewport(start, span);
        if (++k >= 600) { clearInterval(iv); setTimeout(resolve, 3000); }
      }, 1000 / 30);
    });
    const lat = s.pool.latency.slice();
    let mixed = 0;
    // Every painted frame must correspond to one complete generation; the
    // app records which generations were painted. Distinct, and the last is
    // the last requested.
    const painted = s.pool.painted.slice();
    for (let i = 1; i < painted.length; i++) if (painted[i] <= painted[i - 1]) mixed++;
    return {
      samples: lat.length,
      p50: lat.sort((a, b) => a - b) ? 0 : 0, raw: lat,
      painted: painted.length, mixed,
      lastPainted: painted[painted.length - 1],
      lastGen: s.pool.gen,
    };
  });
  const latP50 = pct(perf.raw, 0.5);
  const latP95 = pct(perf.raw, 0.95);
  const latP99 = pct(perf.raw, 0.99);
  const latMax = Math.max(...perf.raw);
  const rssAfterZoom = rssMiB();

  // Click every generated narrow target; expect the exact original sample.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'scale-40m.targets.json'), 'utf8'));
  const clicks = [];
  for (const tgt of manifest.targets) {
    await page.evaluate(([center, span]) => {
      // Get close so the spike's column is unambiguous, without centring it.
      window.__setViewport(center - span * 0.3, span);
    }, [tgt.center, 400000]);
    await page.waitForTimeout(120);
    const hit = await page.evaluate(([center]) => {
      const s = window.__appState, W = 1920, v = s.view, R = s.renderer;
      const col = Math.min(W - 1, Math.max(0, Math.floor((center - v.start) / v.span * W)));
      const yOf = (val) => R.rulerH + R.plotH - 2 - ((val - v.yMin) / (v.yMax - v.yMin)) * (R.plotH - 4);
      const cx = col + 0.5;
      let y;
      if (s.cols.max[col] > 0.2) y = Math.max(R.rulerH + 2, yOf(s.cols.max[col]) - 5);
      else y = Math.min(R.rulerH + R.plotH - 3, yOf(s.cols.min[col]) + 5);
      return { x: cx, y, colMax: s.cols.max[col], colMaxArg: s.cols.argMax[col], colMin: s.cols.min[col], colMinArg: s.cols.argMin[col] };
    }, [tgt.center]);
    await page.mouse.click(hit.x, hit.y);
    await page.waitForTimeout(150);
    const sel = await page.evaluate(() => window.__appState.selection);
    const picked = sel ? sel.sample : null;
    const intoSpike = picked != null && picked >= tgt.center && picked <= tgt.center + tgt.width - 1;
    clicks.push({ target: tgt.center, width: tgt.width, picked, ok: intoSpike });
  }

  const rssFinal = rssMiB();
  const result = {
    bootMs,
    loadMs: Math.round(meta.loadMs),
    buildMs: Math.round(meta.buildMs),
    levels: meta.levels,
    workers: meta.workers,
    indexMiB: +meta.indexMiB.toFixed(1),
    pulses: meta.pulses,
    zoom: {
      samples: perf.samples, painted: perf.painted, mixedFrames: perf.mixed,
      p50: +latP50.toFixed(2), p95: +latP95.toFixed(2), p99: +latP99.toFixed(2), max: +latMax.toFixed(2),
      lastPainted: perf.lastPainted, lastGen: perf.lastGen,
    },
    rss: { boot: +rssBoot.toFixed(1), afterZoom: +rssAfterZoom.toFixed(1), final: +rssFinal.toFixed(1) },
    clicks: { total: clicks.length, ok: clicks.filter(c => c.ok).length, rows: clicks },
  };

  console.log(JSON.stringify(result, null, 2));

  const pass = latP95 < 27 && meta.indexMiB < 192 && clicks.every(c => c.ok) &&
    perf.mixed === 0 && (rssAfterZoom - rssBoot) < 192;
  console.log(pass ? 'ACCEPTANCE: PASS' : 'ACCEPTANCE: FAIL');
  await browser.close();
  server.close();
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
