// The headers the static hosts send: vercel.json for the public site (docs/ on Vercel, behind the Worker) and
// dist-admin/_headers for the admin. Form pages (/f/...) must stay embeddable in any site; nothing else may be framed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadVercel, vercelHeaders, loadAdmin, adminHeaders } from '../scripts/static-headers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";
const STRICT_CSP = `${BASE}; frame-ancestors 'none'; upgrade-insecure-requests`;
const FRAME_CSP = `${BASE}; frame-ancestors *; upgrade-insecure-requests`;
const COMMON = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=(), browsing-topics=()',
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
  'cross-origin-opener-policy': 'same-origin',
};
const ADMIN_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https://ollgltkprkydgqepzrrx.supabase.co; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'";

test('public site: strict headers on every path that is not a form page', () => {
  const strict = { ...COMMON, 'content-security-policy': STRICT_CSP, 'x-frame-options': 'DENY', 'cross-origin-resource-policy': 'same-origin' };
  assert.deepEqual(vercelHeaders('/'), { ...strict, 'x-robots-tag': 'noindex, nofollow' });
  for (const p of ['/index.html', '/forms/forms.css', '/forms/core.js', '/tokens.css', '/assets/og-image.png', '/assets/fonts/caprasimo-latin.woff2', '/fx/', '/forms/f/x']) {
    assert.deepEqual(vercelHeaders(p), strict, p);
  }
  // /f without a slash only redirects to /f/ (trailingSlash), and is not framable itself
  assert.deepEqual(vercelHeaders('/f'), { ...strict, 'x-robots-tag': 'noindex, nofollow' });
});

test('public site: form pages are embeddable, with one CSP and no X-Frame-Options', () => {
  const frame = { ...COMMON, 'content-security-policy': FRAME_CSP, 'cross-origin-resource-policy': 'cross-origin', 'x-robots-tag': 'noindex, nofollow' };
  for (const p of ['/f/', '/f/index.html', '/f/case-study', '/f/case-study/', '/f/app.js']) {
    const h = vercelHeaders(p);
    assert.deepEqual(h, frame, p);
    assert.equal(h['x-frame-options'], undefined, p);
  }
});

test('public site: no header is set by two matching rules, so the result never depends on how Vercel merges them', () => {
  const rules = loadVercel();
  for (const p of ['/', '/index.html', '/forms/forms.css', '/assets/og-image.png', '/f/', '/f/case-study/', '/f/app.js', '/f/index.html']) {
    const seen = new Map();
    for (const r of rules.filter((x) => x.re.test(p))) for (const { key } of r.headers) {
      assert.ok(!seen.has(key.toLowerCase()), `${p}: ${key} set by both ${seen.get(key.toLowerCase())} and ${r.source}`);
      seen.set(key.toLowerCase(), r.source);
    }
  }
  // Access-Control-Allow-Origin is never set here; Vercel's default one is removed by the Worker
  assert.ok(rules.every((r) => r.headers.every((h) => !/^access-control-/i.test(h.key))));
});

test('admin: assembled _headers carry the CSP, HSTS and no framing; the page is never cached', () => {
  execFileSync('bash', [path.join(root, 'scripts/assemble-admin.sh')], { stdio: 'ignore' });
  const text = fs.readFileSync(path.join(root, 'dist-admin/_headers'), 'utf8');
  assert.match(text, /frame-ancestors 'none'/);
  const rules = loadAdmin();
  const every = {
    'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
    'content-security-policy': ADMIN_CSP, 'strict-transport-security': 'max-age=63072000; includeSubDomains',
    'permissions-policy': COMMON['permissions-policy'], 'cross-origin-opener-policy': 'same-origin',
  };
  assert.deepEqual(adminHeaders('/app.js', rules), every);
  assert.deepEqual(adminHeaders('/forms/render.js', rules), every);
  assert.deepEqual(adminHeaders('/', rules), { ...every, 'cache-control': 'no-store' });
  assert.deepEqual(adminHeaders('/index.html', rules), { ...every, 'cache-control': 'no-store' });
  // the CSP allows the one Supabase project the admin talks to (admin/config.js), nothing wider
  const config = fs.readFileSync(path.join(root, 'admin/config.js'), 'utf8');
  const host = config.match(/supabaseUrl: '(https:\/\/[^']+)'/)[1];
  assert.ok(ADMIN_CSP.includes(`connect-src 'self' ${host};`));
  assert.ok(!/\*\.supabase\.co/.test(text));
});

const metaCsp = (file) => fs.readFileSync(path.join(root, file), 'utf8').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
const directives = (csp) => Object.fromEntries(csp.split(';').map((d) => d.trim()).filter(Boolean).map((d) => { const [k, ...v] = d.split(/\s+/); return [k, v.join(' ')]; }));

test('every HTML meta CSP has object-src none and agrees with the header CSP on what may run or connect', () => {
  const pages = [['docs/index.html', '/'], ['docs/f/index.html', '/f/'], ['admin/index.html', null]];
  for (const [file, route] of pages) {
    const meta = directives(metaCsp(file));
    assert.equal(meta['object-src'], "'none'", file);
    assert.equal(meta['base-uri'], "'none'", file);
    assert.equal(meta['form-action'], "'none'", file);
    const header = directives(route ? vercelHeaders(route)['content-security-policy'] : ADMIN_CSP);
    for (const k of ['script-src', 'style-src', 'connect-src', 'object-src', 'base-uri', 'form-action']) {
      if (meta[k] !== undefined) assert.equal(header[k], meta[k], `${file}: ${k}`);
    }
  }
  assert.equal(directives(metaCsp('admin/index.html'))['connect-src'], "'self' https://ollgltkprkydgqepzrrx.supabase.co");
});
