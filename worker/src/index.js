// CalmCampus forms Worker (form.calmcampus.app/*, and cc.braunf.com/api/*, /f/*, /forms/*, /tokens.css for old
// links; source: CalmCampus-FV/CalmForms). It answers /api/* itself and fetches every other path from ORIGIN
// (the Vercel deployment of docs/, https://calmforms.vercel.app).
//
// Why this exists: respondents must never call Supabase directly, because Supabase's API logs
// would record their IP. They call this Worker, and the Worker talks to Supabase with the
// service key. Nothing here logs, stores or forwards visitor IPs, user agents or headers.
//
// Spam: stateless HMAC-signed challenge + proof-of-work + minimum fill time + honeypot +
// optional edge rate limiting. No third-party CAPTCHA, no identifier stored with answers.

import { validateSubmission } from '../../docs/forms/core.js';
import { check as checkPow } from '../../docs/forms/pow.js';

const enc = new TextEncoder();
// Every API answer is data, never a page: it can't be framed, sniffed as HTML or run anything, and it
// carries no Access-Control header (the forms call /api/* from the same origin only).
const API_HEADERS = {
  'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...API_HEADERS, ...extra } });

// An error whose message is safe to show the visitor. Anything else becomes a plain "server error".
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');

const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function sign(secret, data) { return b64u(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data))); }

const POW_BITS = 16;       // ~65k hashes: a fraction of a second on a phone
const TOKEN_TTL_MS = 30 * 60 * 1000;
const MIN_FILL_MS = 4000;  // anything faster than this is not a person reading a form
const MAX_TOKEN = 512;     // a real challenge token is about 150 characters
const B64U = /^[A-Za-z0-9_-]+$/;

export async function makeChallenge(env, now = Date.now()) {
  const payload = b64u(enc.encode(JSON.stringify({ iat: now, exp: now + TOKEN_TTL_MS, n: crypto.randomUUID() })));
  return { token: `${payload}.${await sign(env.CHALLENGE_SECRET, payload)}`, bits: POW_BITS };
}

// In-isolate replay guard (best effort). It holds token nonces only, never answers or visitors.
const spent = new Map();
export async function verifyChallenge(env, token, counter, now = Date.now()) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN) return false;
  if (!Number.isSafeInteger(counter) || counter < 0) return false;
  const parts = token.split('.');
  if (parts.length !== 2 || !B64U.test(parts[0]) || !B64U.test(parts[1])) return false;
  const [payload, mac] = parts;
  // crypto.subtle.verify compares the MAC in constant time.
  let ok = false;
  try { ok = await crypto.subtle.verify('HMAC', await hmacKey(env.CHALLENGE_SECRET), unb64u(mac), enc.encode(payload)); } catch { return false; }
  if (!ok) return false;
  let p; try { p = JSON.parse(new TextDecoder().decode(unb64u(payload))); } catch { return false; }
  if (!p || !Number.isFinite(p.exp) || !Number.isFinite(p.iat) || typeof p.n !== 'string') return false;
  if (now > p.exp || now - p.iat < Number(env.MIN_FILL_MS ?? MIN_FILL_MS) || spent.has(p.n)) return false;
  if (!(await checkPow(token, counter, POW_BITS))) return false;
  for (const [k, exp] of spent) if (exp < now) spent.delete(k);
  spent.set(p.n, p.exp);
  return true;
}

async function rpc(env, fn, args) {
  const key = env.SUPABASE_SERVICE_KEY;
  const headers = { 'content-type': 'application/json', apikey: key };
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) });
  if (!res.ok) throw new Error(`rpc ${fn} ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const publicForm = (f) => ({ slug: f.slug, title: f.title, version: f.version, privacy_mode: f.privacy_mode, doc: f.doc, settings: publicSettings(f.settings), open: f.open });
// Settings the respondent needs; never leak internal fields.
const publicSettings = (s = {}) => ({ intro: s.intro, thanks: s.thanks, redirect: s.redirect, consent: s.consent, retention_days: s.retention_days, follow_up: s.follow_up, view: s.view, accent: s.accent, cover: s.cover, one_per_device: s.one_per_device, contact_email: s.contact_email, wellbeing: s.wellbeing, crisis: s.crisis, who: s.who, purpose: s.purpose, contact_fields: s.contact_fields, retention_text: s.retention_text });

// Reads a JSON object body of at most `max` bytes. A declared Content-Length over the limit is refused before
// reading anything, and the stream is cut as soon as it passes the limit, so a large body is never buffered.
async function readJson(request, max = 100_000) {
  const declared = request.headers.get('content-length');
  if (declared !== null && !(Number(declared) <= max)) throw new HttpError(413, 'too large');
  const chunks = []; let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { reader.cancel().catch(() => {}); throw new HttpError(413, 'too large'); }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size); let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  let body; try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new HttpError(400, 'bad json'); }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad json');
  return body;
}

// Same-origin check for state-changing requests. Browsers always send Origin on a POST; a request without
// one (curl, a server) is let through and still has to pass the challenge, proof-of-work and rate limit.
const ORIGINS = new Set(['https://form.calmcampus.app', 'https://cc.braunf.com']);
const originOk = (request, url) => { const o = request.headers.get('origin'); return o === null || ORIGINS.has(o) || o === url.origin; };

const PAGE_ID = /^[a-z0-9_-]{1,64}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const cleanText = (v, max) => (typeof v === 'string' ? v.replace(CONTROL, '').trim().slice(0, max) : '');

async function limited(env, request) {
  // Optional Cloudflare rate-limit binding, keyed on the connecting IP at the edge. The key lives
  // in edge memory for the window and is never written next to any answer.
  if (!env.RATE_LIMIT) return false;
  const { success } = await env.RATE_LIMIT.limit({ key: request.headers.get('cf-connecting-ip') || 'x' });
  return !success;
}

export async function handleApi(request, env, url) {
  const parts = url.pathname.replace(/^\/api\//, '').split('/');
  const method = request.method;
  // No CORS: OPTIONS and every other method get a plain 405 with no Access-Control header.
  if (method !== 'GET' && method !== 'POST') return json({ error: 'method not allowed' }, 405, { allow: 'GET, POST' });
  if (method === 'POST') {
    if (!originOk(request, url)) return json({ error: 'forbidden' }, 403);
    if (!/^application\/json(\s*;|$)/i.test(request.headers.get('content-type') || '')) return json({ error: 'unsupported media type' }, 415);
  }

  if (parts[0] === 'challenge' && method === 'GET') return json(await makeChallenge(env));

  if (parts[0] === 'delete' && method === 'POST') {
    if (await limited(env, request)) return json({ error: 'slow down' }, 429);
    const { token } = await readJson(request, 1000);
    if (typeof token !== 'string' || token.length < 20 || token.length > 64 || !B64U.test(token)) return json({ ok: false }, 400);
    const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(token)));
    return json({ ok: await rpc(env, 'delete_identified', { p_token_hash: hash }) });
  }

  if (parts[0] !== 'f' || !SLUG.test(parts[1] || '')) return json({ error: 'not found' }, 404);
  const slug = parts[1], action = parts[2];

  if (!action && method === 'GET') {
    const form = await rpc(env, 'get_public_form', { p_slug: slug });
    return form ? json(publicForm(form), 200, { 'cache-control': 'public, max-age=20' }) : json({ error: 'not found' }, 404);
  }

  if (action === 'reach' && method === 'POST') {
    if (await limited(env, request)) return json({ error: 'slow down' }, 429);
    const { version, page } = await readJson(request, 1000);
    // Only ids the builder makes and plausible versions reach the anonymous page_reach table.
    if (!Number.isInteger(version) || version < 1 || version >= 10000 || typeof page !== 'string' || !PAGE_ID.test(page)) return json({ error: 'invalid' }, 400);
    await rpc(env, 'track_page', { p_slug: slug, p_version: version, p_page_id: page });
    return json({ ok: true });
  }

  if ((action === 'submit' || action === 'follow-up') && method === 'POST') {
    if (await limited(env, request)) return json({ error: 'slow down' }, 429);
    const body = await readJson(request);
    if (body.website) return json({ ok: true });                         // honeypot: pretend success
    if (!(await verifyChallenge(env, body.token, body.pow))) return json({ error: 'challenge' }, 400);

    if (action === 'follow-up') {
      const c = typeof body.contact === 'string' ? body.contact.trim() : '';
      // Length first, so no long public input ever reaches the regex.
      if (!c || c.length > 320 || !EMAIL.test(c)) return json({ error: 'invalid' }, 400);
      return json({ ok: await rpc(env, 'submit_follow_up', { p_slug: slug, p_contact: c }) });
    }

    const form = await rpc(env, 'get_public_form', { p_slug: slug });
    if (!form || !form.open) return json({ error: 'closed' }, 410);
    const { ok, errors, clean } = validateSubmission(form.doc, body.answers);
    if (!ok) return json({ error: 'invalid', errors }, 422);

    if (form.privacy_mode === 'identified') {
      const contact = body.contact && typeof body.contact === 'object' ? body.contact : {};
      if (body.consent !== true) return json({ error: 'consent' }, 400);
      const cleanContact = {};
      for (const [k, max] of [['name', 200], ['email', 320]]) { const v = cleanText(contact?.[k], max); if (v) cleanContact[k] = v; }
      if (!cleanContact.email) return json({ error: 'invalid', errors: { email: 'required' } }, 422);
      const deleteToken = b64u(crypto.getRandomValues(new Uint8Array(24)));
      const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(deleteToken)));
      const stored = await rpc(env, 'submit_identified', { p_slug: slug, p_answers: clean, p_contact: cleanContact, p_token_hash: hash });
      return stored ? json({ ok: true, deleteToken }) : json({ error: 'closed' }, 410);
    }
    const stored = await rpc(env, 'submit_response', { p_slug: slug, p_answers: clean });
    return stored ? json({ ok: true }) : json({ error: 'closed' }, 410);
  }
  return json({ error: 'not found' }, 404);
}

const PASS_HEADERS = ['accept', 'accept-encoding', 'range', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'content-type'];

// Headers ORIGIN (Vercel) adds that visitors don't need: Vercel's default Access-Control-Allow-Origin: * on
// static files would let any site read them cross-origin, and the others only name the software.
const DROP_HEADERS = ['access-control-allow-origin', 'access-control-allow-credentials', 'access-control-expose-headers', 'x-powered-by', 'server'];
const stripOrigin = (res) => { const out = new Response(res.body, res); for (const k of DROP_HEADERS) out.headers.delete(k); return out; };

const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Link previews (LinkedIn, chat apps) read the HTML without running scripts, so the form's real title and
// intro are put into the page here. Falls back to the plain shell if the form can't be read.
async function withPreview(html, env, slug, url) {
  try {
    const f = await rpc(env, 'get_public_form', { p_slug: slug });
    if (!f) return html;
    const title = esc(`${f.title} · CalmCampus`);
    const desc = esc((f.settings?.intro || 'A short, anonymous form from CalmCampus.').slice(0, 200));
    const tags = `<meta name="description" content="${desc}">\n  <meta property="og:type" content="website">\n  <meta property="og:site_name" content="CalmCampus">\n  <meta property="og:title" content="${title}">\n  <meta property="og:description" content="${desc}">\n  <meta property="og:url" content="${esc(url.origin + url.pathname)}">\n  <meta property="og:image" content="${esc(url.origin)}/assets/og-image.png">\n  <meta name="twitter:card" content="summary_large_image">\n`;
    return html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`).replace('</head>', `  ${tags}</head>`);
  } catch { return html; }
}

export function buildValidatedUrl(baseUrl) {
  try {
    if (baseUrl.includes('/../') || /\/%2e%2e\//i.test(baseUrl)) {
      throw new Error('Invalid path');
    }
    const url = new URL(baseUrl);
    const allowedDomains = ['form.calmcampus.app', 'cc.braunf.com'];
    if (!allowedDomains.includes(url.hostname)) {
      throw new Error('Invalid host');
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('Invalid protocol');
    }
    return url.href;
  } catch {
    throw new Error('Invalid URL');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(request, env, url);
    } catch (e) {
      // Deliberately no logging of requests; only a generic failure goes back. Only our own HttpError
      // (too large, bad json) carries a message meant for the visitor; rpc and other errors never do.
      return e instanceof HttpError ? json({ error: e.message }, e.status) : json({ error: 'server error' }, 500);
    }
    // /f/<slug> serves the static form shell; everything else passes through to ORIGIN. The path is set on
    // the ORIGIN URL rather than resolved against it, so a path such as //other.host/x cannot leave ORIGIN.
    let target = null;
    if (env.ORIGIN) { target = new URL(env.ORIGIN); target.pathname = url.pathname; target.search = url.search; }
    // Visitors must never be left on an old form after an update, so the form's own files are always
    // revalidated (a cheap 304), and the edge keeps them for a minute only.
    const fresh = (res) => { const out = stripOrigin(res); out.headers.set('cache-control', 'no-cache'); return out; };
    if (/^\/f\/[a-z0-9]+(-[a-z0-9]+)*\/?$/.test(url.pathname)) {
      const shell = target ? new URL('/f/index.html', target) : new URL('/f/index.html', url);
      const res = await fetch(shell.toString(), { cf: { cacheTtl: 60, cacheEverything: true } });
      const html = res.ok ? await withPreview(await res.text(), env, url.pathname.split('/')[2], url) : null;
      const out = fresh(html === null ? res : new Response(html, res)); out.headers.set('x-robots-tag', 'noindex'); out.headers.set('referrer-policy', 'no-referrer'); out.headers.delete('content-length'); return out;
    }
    if (request.method === 'GET' && /^\/(forms\/|f\/[^/]+\.(js|css)$|tokens\.css$)/.test(url.pathname)) {
      return fresh(await fetch(target ? target.toString() : request, { cf: { cacheTtl: 60, cacheEverything: true } }));
    }
    if (!target) return stripOrigin(await fetch(new Request(buildValidatedUrl(request.url), request)));
    // Only the headers a static file needs (content negotiation, conditional and range requests) go on to
    // ORIGIN: never the visitor's IP headers, user agent, cookies or referrer.
    const headers = new Headers();
    for (const k of PASS_HEADERS) { const v = request.headers.get(k); if (v !== null) headers.set(k, v); }
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body;
    return stripOrigin(await fetch(target.toString(), { method: request.method, headers, body, redirect: 'manual' }));
  },

  // Hourly: delete identified responses past their retention date, and re-shuffle the anonymous
  // tables so insertion order (physical order, xmin) can't link a follow-up email to a response.
  async scheduled(_event, env) { await rpc(env, 'purge_expired', {}); await rpc(env, 'reshuffle_anonymous', {}); },
};
