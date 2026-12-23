#!/usr/bin/env node
// Local development server: one origin serving the site (docs/), the admin (admin/ at /admin/),
// the real ingest Worker code (/api, /f/<slug>) and an in-memory fake of Supabase (/supabase).
// No Docker, no accounts, no secrets. Data lives in memory and is gone when you stop it.
// Static files get the production headers (vercel.json for the site, dist-admin/_headers for /admin/), so a
// CSP or framing problem shows up locally too. Run `bash scripts/assemble-admin.sh` once for the admin's.
//   node scripts/dev-server.mjs [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';
import { createFake, DEV_SERVICE_KEY } from './fake-supabase.mjs';
import { loadVercel, vercelHeaders, loadAdmin, adminHeaders } from './static-headers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2] || process.env.PORT || 3400);
// Loopback only by default, so the dev server is not reachable from the network. Set HOST to widen it deliberately.
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY = 1_048_576;   // bytes accepted per request; the largest legitimate body (an admin form save) is far smaller
const fake = createFake();
const env = { SUPABASE_URL: `http://localhost:${port}/supabase`, SUPABASE_SERVICE_KEY: DEV_SERVICE_KEY, CHALLENGE_SECRET: 'dev-only-secret', MIN_FILL_MS: process.env.MIN_FILL_MS ?? '1500' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.pdf': 'application/pdf', '.csv': 'text/csv' };

// The Worker calls fetch() for Supabase; route those to the in-memory fake.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  return url.startsWith(env.SUPABASE_URL) ? fake(new Request(url, init)) : realFetch(input, init);
};

// Production headers for a static path. Read on every request, so edits to vercel.json show up at once.
// HSTS is left out: on http://localhost it means nothing, and a browser that kept it would break other local servers.
function staticHeaders(pathname) {
  let h = {};
  try {
    if (pathname.startsWith('/admin/')) h = fs.existsSync(path.join(root, 'dist-admin/_headers')) ? adminHeaders(pathname.slice('/admin'.length), loadAdmin()) : {};
    else h = vercelHeaders(pathname, loadVercel());
  } catch { /* a broken config shows up in the tests */ }
  delete h['strict-transport-security'];
  return h;
}

// True when `file` resolves (symlinks included) to a location inside `base`.
function isInside(base, file) {
  try {
    const rel = path.relative(fs.realpathSync(base), fs.realpathSync(file));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch { return false; }
}

// Only files inside `base` (docs/ or admin/) are served, never anything else under the repository root.
function serveFile(res, base, file, pathname) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory() || !isInside(base, file)) return false;
  res.writeHead(200, { ...staticHeaders(pathname), 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res); return true;
}

function fail(res, status, message) {
  if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain' });
  if (!res.writableEnded) res.end(message);
}

// Refuses an oversized request before anything is buffered. The Worker applies its own, smaller limit later
// (100 KB), but only after the body has been read here, so the cap has to be enforced at ingress.
function tooLarge(req, res) {
  if (res.headersSent) return;
  res.writeHead(413, { 'content-type': 'text/plain', connection: 'close' });
  res.end('too large', () => req.destroy());
}

async function handle(req, res) {
  let url, p;
  try {
    url = new URL(req.url, `http://localhost:${port}`);
    p = decodeURIComponent(url.pathname);
  } catch {
    req.resume();
    return fail(res, 400, 'bad request');
  }
  // Reject malformed encodings, NUL bytes, backslashes and any dot-segment after decoding (e.g. %2e%2e%2f).
  if (p.includes('\0') || p.includes('\\') || p.split('/').some((s) => s === '..')) {
    req.resume();
    return fail(res, 400, 'bad request');
  }
  const declared = req.headers['content-length'];
  if (declared !== undefined && !(Number(declared) <= MAX_BODY)) return tooLarge(req, res);
  const chunks = []; let size = 0;
  try {
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) { chunks.length = 0; return tooLarge(req, res); }   // chunked or understated bodies
      chunks.push(c);
    }
  } catch { return; }                                                          // client aborted mid-body
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const request = new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
  let out;
  if (url.pathname.startsWith('/supabase/')) out = await fake(request);
  else if (url.pathname.startsWith('/api/')) out = await worker.fetch(request, env);
  else if (/^\/f\/[a-z0-9-]+\/?$/.test(url.pathname)) { const f = path.join(root, 'docs/f/index.html'); res.writeHead(200, { ...staticHeaders(url.pathname), 'content-type': TYPES['.html'], 'cache-control': 'no-cache' }); return fs.createReadStream(f).pipe(res); }
  if (out) { res.writeHead(out.status, Object.fromEntries(out.headers)); return res.end(Buffer.from(await out.arrayBuffer())); }

  if (p.endsWith('/')) p += 'index.html';
  const docsDir = path.join(root, 'docs'), adminDir = path.join(root, 'admin');
  const candidates = p.startsWith('/admin/') ? [[adminDir, path.join(root, p.replace(/^\/admin\//, 'admin/'))]] : [];
  candidates.push([docsDir, path.join(docsDir, p)]);
  if (candidates.some(([base, f]) => serveFile(res, base, f, url.pathname))) return;
  res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
}

// A failure while handling one request must never become an unhandled rejection, which would stop the server.
http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('request failed:', err);
    fail(res, 500, 'internal error');
  });
}).listen(port, HOST, () => console.log(`CalmWeb dev server: http://localhost:${port}   admin: http://localhost:${port}/admin/  (sign in with any email and any password)`));
