import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

/**
 * Static server for the viewer.
 *
 * - Serves `public/` at `/`.
 * - Serves raw float32 datasets from `data/` at `/data/<name>.bin` with
 *   Range support, so the viewer can stream a 160 MB recording without
 *   buffering it twice.
 * - Sends COOP/COEP/CORP headers: SharedArrayBuffer (used to hand query
 *   results from four workers to the render loop without copying) needs a
 *   cross-origin isolated context.
 * - Sends `Cache-Control: no-store` so a re-run always serves current files.
 */
export function createServer({ root = ROOT } = {}) {
  return http.createServer(async (req, res) => {
    try {
      await handle(req, res, root);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(err && err.stack ? err.stack : err));
    }
  });
}

async function handle(req, res, root) {
  const url = new URL(req.url, 'http://local');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';

  if (rel.startsWith('/data/') && rel.endsWith('.bin')) {
    const name = path.basename(rel).slice(0, -4);
    return serveData(req, res, root, name);
  }

  const file = path.join(root, 'public', rel);
  if (!file.startsWith(path.join(root, 'public'))) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  let stat;
  try { stat = await fs.promises.stat(file); } catch { res.writeHead(404); res.end('not found'); return; }
  if (!stat.isFile()) { res.writeHead(404); res.end('not found'); return; }

  const ext = path.extname(file);
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

function serveData(req, res, root, name) {
  const file = path.join(root, 'data', `${name}.bin`);
  let stat;
  try { stat = fs.statSync(file); } catch { res.writeHead(404); res.end('no dataset'); return; }
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d+)-(?:(\d+))?/.exec(range);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      if (start >= stat.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); res.end(); return;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const server = createServer();
  server.listen(port, () => console.log(`wave viewer: http://127.0.0.1:${port}/`));
}
