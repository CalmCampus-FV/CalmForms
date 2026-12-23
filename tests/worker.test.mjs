import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { makeChallenge, verifyChallenge, buildValidatedUrl } from '../worker/src/index.js';
import { solve } from '../docs/forms/pow.js';

const env = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_KEY: 'sb_secret_test', CHALLENGE_SECRET: 's3cret', MIN_FILL_MS: '0' };
const doc = { pages: [{ id: 'p1', blocks: [{ id: 'q1', type: 'single_choice', label: 'Q', required: true, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] }] };
const form = { slug: 'demo', title: 'Demo', version: 1, privacy_mode: 'anonymous', doc, settings: { thanks: 'Thanks', secret_internal: 'no' }, open: true };

function mockSupabase(overrides = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const fn = String(url).split('/rpc/')[1];
    const args = JSON.parse(init.body);
    calls.push({ fn, args, init });
    const out = { get_public_form: form, submit_response: true, submit_follow_up: true, track_page: null, ...overrides }[fn];
    return new Response(JSON.stringify(out), { status: 200 });
  };
  return calls;
}
const post = (path, body) => new Request(`https://cc.braunf.com${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'UA-secret' } });
async function pow() { const { token, bits } = await makeChallenge(env, Date.now() - 10_000); return { token, pow: await solve(token, bits) }; }

test('public form hides internal settings', async () => {
  mockSupabase();
  const res = await worker.fetch(new Request('https://cc.braunf.com/api/f/demo'), env);
  const body = await res.json();
  assert.equal(body.settings.thanks, 'Thanks');
  assert.equal(body.settings.secret_internal, undefined);
});

test('valid anonymous submission stores only the cleaned answers', async () => {
  const calls = mockSupabase();
  const res = await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'a', junk: 'x' }, ...(await pow()) }), env);
  assert.equal((await res.json()).ok, true);
  const store = calls.find((c) => c.fn === 'submit_response');
  assert.deepEqual(store.args, { p_slug: 'demo', p_answers: { q1: 'a' } });
  // nothing identifying reaches Supabase: no IP, no user agent, no forwarded headers
  const sent = JSON.stringify([store.init.headers, store.args]);
  assert.ok(!sent.includes('203.0.113.9') && !sent.includes('UA-secret'));
});

test('invalid answers are rejected before reaching the database', async () => {
  const calls = mockSupabase();
  const res = await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'nope' }, ...(await pow()) }), env);
  assert.equal(res.status, 422);
  assert.ok(!calls.some((c) => c.fn === 'submit_response'));
});

test('missing/forged challenge, reused challenge and too-fast submissions are rejected', async () => {
  mockSupabase();
  assert.equal((await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'a' } }), env)).status, 400);
  assert.equal((await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'a' }, token: 'a.b', pow: 1 }), env)).status, 400);
  const p = await pow();
  assert.equal((await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'a' }, ...p }), env)).status, 200);
  assert.equal((await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'a' }, ...p }), env)).status, 400);
  const fast = await makeChallenge(env, Date.now());
  const strict = { ...env, MIN_FILL_MS: '4000' };
  assert.equal((await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'a' }, token: fast.token, pow: await solve(fast.token, fast.bits) }), strict)).status, 400);
});

test('honeypot gets a fake success and stores nothing', async () => {
  const calls = mockSupabase();
  const res = await worker.fetch(post('/api/f/demo/submit', { website: 'http://spam', answers: {} }), env);
  assert.equal((await res.json()).ok, true);
  assert.equal(calls.length, 0);
});

test('closed form returns 410', async () => {
  mockSupabase({ get_public_form: { ...form, open: false } });
  const res = await worker.fetch(post('/api/f/demo/submit', { answers: { q1: 'a' }, ...(await pow()) }), env);
  assert.equal(res.status, 410);
});

test('follow-up is a separate call that carries no answers', async () => {
  const calls = mockSupabase();
  const res = await worker.fetch(post('/api/f/demo/follow-up', { contact: 'me@uni.be', ...(await pow()) }), env);
  assert.equal(res.status, 200);
  assert.deepEqual(calls.map((c) => c.fn), ['submit_follow_up']);
  assert.deepEqual(calls[0].args, { p_slug: 'demo', p_contact: 'me@uni.be' });
});

test('identified form needs consent and returns a delete token (only its hash is stored)', async () => {
  const calls = mockSupabase({ get_public_form: { ...form, privacy_mode: 'identified' }, submit_identified: true });
  const base = { answers: { q1: 'a' }, contact: { email: 'a@b.eu' } };
  assert.equal((await worker.fetch(post('/api/f/demo/submit', { ...base, ...(await pow()) }), env)).status, 400);
  const res = await worker.fetch(post('/api/f/demo/submit', { ...base, consent: true, ...(await pow()) }), env);
  const { deleteToken } = await res.json();
  const stored = calls.find((c) => c.fn === 'submit_identified').args;
  assert.ok(deleteToken.length > 20 && stored.p_token_hash && stored.p_token_hash !== deleteToken);
});

test('routing: /f/<slug> serves the form shell, /f/app.js and /f/ pass through untouched', async () => {
  const seen = [];
  globalThis.fetch = async (u) => { const url = String(u.url || u); seen.push(url); return new Response('<html>shell</html>', { status: 200, headers: { 'content-type': 'text/html' } }); };
  const shell = await worker.fetch(new Request('https://cc.braunf.com/f/my-form'), env);
  assert.ok(seen.some((u) => /\/f\/index\.html$/.test(u)), 'serves the shell');
  assert.equal(shell.headers.get('x-robots-tag'), 'noindex');
  await worker.fetch(new Request('https://cc.braunf.com/f/app.js'), env);
  assert.match(seen.at(-1), /\/f\/app\.js$/);
  await worker.fetch(new Request('https://cc.braunf.com/f/'), env);
  assert.match(seen.at(-1), /\/f\/$/);
});

test('routing works the same on form.calmcampus.app (new address) as on cc.braunf.com', async () => {
  const seen = [];
  globalThis.fetch = async (u) => { const url = String(u.url || u); seen.push(url); return new Response('<html>shell</html>', { status: 200, headers: { 'content-type': 'text/html' } }); };
  const shell = await worker.fetch(new Request('https://form.calmcampus.app/f/case-study'), env);
  assert.equal(shell.status, 200);
  assert.ok(seen.some((u) => u === 'https://form.calmcampus.app/f/index.html'), 'shell comes from the same host');
  await worker.fetch(new Request('https://form.calmcampus.app/tokens.css'), env);
  assert.equal(seen.at(-1), 'https://form.calmcampus.app/tokens.css');
});

test('scheduled job purges expired data and reshuffles anonymous tables', async () => {
  const calls = mockSupabase({ purge_expired: 0, reshuffle_anonymous: null });
  await worker.scheduled({}, env);
  assert.deepEqual(calls.map((c) => c.fn), ['purge_expired', 'reshuffle_anonymous']);
});

test('form shell carries the form title and intro for link previews, escaped', async () => {
  globalThis.fetch = async (u, init) => {
    const url = String(u.url || u);
    if (url.includes('/rpc/get_public_form')) return new Response(JSON.stringify({ ...form, title: 'Stress <b>& co</b>', settings: { intro: 'A "calm" intro' } }), { status: 200 });
    return new Response('<html><head><title>CalmCampus form</title></head><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const res = await worker.fetch(new Request('https://cc.braunf.com/f/demo'), env);
  const html = await res.text();
  assert.match(html, /<title>Stress &lt;b&gt;&amp; co&lt;\/b&gt; · CalmCampus<\/title>/);
  assert.match(html, /og:description" content="A &quot;calm&quot; intro"/);
  assert.match(html, /og:image" content="https:\/\/cc\.braunf\.com\/assets\/og-image\.png"/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});

test('with ORIGIN set, /api/* stays in the Worker and every other path comes from ORIGIN', async () => {
  const origin = { ...env, ORIGIN: 'https://calmforms.vercel.app' };
  const seen = [];
  globalThis.fetch = async (u) => {
    const url = String(u.url || u); seen.push(url);
    if (url.includes('/rpc/get_public_form')) return new Response(JSON.stringify(form), { status: 200 });
    return new Response('<html><head><title>CalmCampus form</title></head><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const get = async (path) => { seen.length = 0; const res = await worker.fetch(new Request(`https://form.calmcampus.app${path}`), origin); return { res, seen: [...seen] }; };

  // /api/*: answered by the Worker, which only talks to Supabase
  const api = await get('/api/f/demo');
  assert.equal((await api.res.json()).title, 'Demo');
  assert.deepEqual(api.seen, ['https://x.supabase.co/rest/v1/rpc/get_public_form']);

  // /f/<slug>: the shell is ORIGIN/f/index.html, with the link preview filled in for the request's own host
  const shell = await get('/f/case-study');
  assert.ok(shell.seen.includes('https://calmforms.vercel.app/f/index.html'));
  assert.equal(shell.res.headers.get('x-robots-tag'), 'noindex');
  assert.match(await shell.res.text(), /og:image" content="https:\/\/form\.calmcampus\.app\/assets\/og-image\.png"/);
  assert.ok((await get('/f/case-study/')).seen.includes('https://calmforms.vercel.app/f/index.html'));

  // the form's own files: from ORIGIN, always revalidated
  for (const path of ['/forms/core.js', '/f/app.js', '/tokens.css']) {
    const r = await get(path);
    assert.deepEqual(r.seen, [`https://calmforms.vercel.app${path}`]);
    assert.equal(r.res.headers.get('cache-control'), 'no-cache');
  }
  // everything else: passed through to ORIGIN, query string kept
  for (const path of ['/', '/f/', '/f/index.html', '/assets/og-image.png', '/assets/fonts/x.woff2?v=2']) {
    assert.deepEqual((await get(path)).seen, [`https://calmforms.vercel.app${path}`]);
  }
});

test('with ORIGIN set, a path cannot point the Worker at another host', async () => {
  const origin = { ...env, ORIGIN: 'https://calmforms.vercel.app' };
  const seen = [];
  globalThis.fetch = async (u) => { seen.push(new URL(String(u.url || u)).host); return new Response('x', { status: 404 }); };
  for (const path of ['//evil.example/x', '/\\evil.example/x', '/%2F%2Fevil.example/x', '/forms//evil.example/a.js']) {
    await worker.fetch(new Request(`https://form.calmcampus.app${path}`), origin);
  }
  assert.equal(seen.length, 4);
  assert.ok(seen.length > 0 && seen.every((h) => h === 'calmforms.vercel.app'), seen.join(', '));
});

test('with ORIGIN set, pass-through requests carry no identifying headers', async () => {
  const origin = { ...env, ORIGIN: 'https://calmforms.vercel.app' };
  let sent;
  globalThis.fetch = async (u, init) => { sent = new Headers(init?.headers); return new Response('x', { status: 200 }); };
  const identifying = {
    'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9', 'true-client-ip': '203.0.113.9',
    'cf-ipcountry': 'BE', 'forwarded': 'for=203.0.113.9', 'user-agent': 'UA-secret', cookie: 'id=1', referer: 'https://elsewhere.example/', 'accept-language': 'fr-BE',
  };
  const kept = { accept: 'image/png', 'accept-encoding': 'br', 'if-none-match': '"abc"', range: 'bytes=0-9' };
  for (const path of ['/', '/assets/og-image.png', '/f/index.html']) {
    sent = null;
    await worker.fetch(new Request(`https://form.calmcampus.app${path}`, { headers: { ...identifying, ...kept } }), origin);
    for (const k of Object.keys(identifying)) assert.equal(sent.get(k), null, `${path}: ${k} must not reach ORIGIN`);
    for (const [k, v] of Object.entries(kept)) assert.equal(sent.get(k), v, `${path}: ${k} is kept`);
  }
});

// ── Hardening: headers, CORS, origin, content type, body size, throttling, validation ──────────
const ORIGIN_ENV = { ...env, ORIGIN: 'https://calmforms.vercel.app' };
const api = (path, init = {}) => worker.fetch(new Request(`https://form.calmcampus.app${path}`, init), init.env || env);
const postAs = (path, body, headers = {}) => new Request(`https://form.calmcampus.app${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const noCors = (res) => [...res.headers.keys()].filter((k) => k.startsWith('access-control-'));

test('every API response carries the security headers and a JSON content type', async () => {
  mockSupabase();
  const responses = [
    await api('/api/challenge'), await api('/api/f/demo'), await api('/api/nope'),
    await worker.fetch(postAs('/api/f/demo/submit', { answers: { q1: 'a' } }), env),
    await worker.fetch(postAs('/api/f/demo/submit', '[1'), env),
  ];
  for (const res of responses) {
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
  }
  assert.equal(responses[0].headers.get('cache-control'), 'no-store');
  assert.equal(responses[1].headers.get('cache-control'), 'public, max-age=20', 'the public form (no personal data) may be cached briefly');
  for (const res of responses.slice(2)) assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('no CORS: /api never sends Access-Control headers, OPTIONS gets a plain 405', async () => {
  mockSupabase();
  const evil = { origin: 'https://evil.example' };
  assert.deepEqual(noCors(await api('/api/f/demo', { headers: evil })), []);
  assert.deepEqual(noCors(await api('/api/challenge', { headers: evil })), []);
  for (const path of ['/api/f/demo/submit', '/api/delete', '/api/challenge']) {
    const res = await api(path, { method: 'OPTIONS', headers: { ...evil, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    assert.equal(res.status, 405);
    assert.deepEqual(noCors(res), []);
  }
  for (const method of ['PUT', 'DELETE', 'PATCH']) assert.equal((await api('/api/f/demo/submit', { method })).status, 405);
  assert.deepEqual(noCors(await worker.fetch(postAs('/api/f/demo/submit', { answers: {} }, evil), env)), []);
});

test('POSTs from another origin are refused before anything is read or stored', async () => {
  const calls = mockSupabase();
  for (const path of ['/api/f/demo/submit', '/api/f/demo/follow-up', '/api/f/demo/reach', '/api/delete']) {
    for (const origin of ['https://evil.example', 'null', 'http://form.calmcampus.app', 'https://form.calmcampus.app.evil.example']) {
      const res = await worker.fetch(postAs(path, { token: 'x'.repeat(32), version: 1, page: 'p1', answers: { q1: 'a' } }, { origin }), env);
      assert.equal(res.status, 403, `${path} from ${origin}`);
    }
  }
  assert.equal(calls.length, 0);
  // the form's own origins, the old address and (for local development) the request's own origin are fine
  const ok = async (url, origin) => (await worker.fetch(new Request(url, { method: 'POST', body: JSON.stringify({ version: 1, page: 'p1' }), headers: { 'content-type': 'application/json', origin } }), env)).status;
  assert.equal(await ok('https://form.calmcampus.app/api/f/demo/reach', 'https://form.calmcampus.app'), 200);
  assert.equal(await ok('https://form.calmcampus.app/api/f/demo/reach', 'https://cc.braunf.com'), 200);
  assert.equal(await ok('https://cc.braunf.com/api/f/demo/reach', 'https://cc.braunf.com'), 200);
  assert.equal(await ok('http://localhost:4330/api/f/demo/reach', 'http://localhost:4330'), 200);
  assert.equal(await ok('http://localhost:4330/api/f/demo/reach', 'http://localhost:4331'), 403);
});

test('POST bodies must be declared as JSON (415 otherwise)', async () => {
  const calls = mockSupabase();
  // (no type: a string body is sent as text/plain, which is what a simple cross-site form post looks like)
  for (const type of [null, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonp']) {
    const headers = type ? { 'content-type': type } : {};
    const res = await worker.fetch(new Request('https://form.calmcampus.app/api/f/demo/reach', { method: 'POST', body: JSON.stringify({ version: 1, page: 'p1' }), headers }), env);
    assert.equal(res.status, 415, String(type));
  }
  assert.equal(calls.length, 0);
  assert.equal((await worker.fetch(postAs('/api/f/demo/reach', { version: 1, page: 'p1' }, { 'content-type': 'application/json; charset=utf-8' }), env)).status, 200);
});

test('too-large bodies are refused by Content-Length before reading, and cut off while streaming', async () => {
  const calls = mockSupabase();
  let pulled = false;
  const untouched = new ReadableStream({ pull() { pulled = true; throw new Error('must not be read'); } }, { highWaterMark: 0 });
  // a request object as the runtime hands it over: a declared length over the limit
  const declared = { url: 'https://form.calmcampus.app/api/f/demo/submit', method: 'POST', body: untouched,
    headers: new Headers({ 'content-type': 'application/json', 'content-length': '100001' }) };
  const r1 = await worker.fetch(declared, env);
  assert.equal(r1.status, 413);
  assert.equal((await r1.json()).error, 'too large');
  assert.equal(pulled, false, 'nothing is read when the declared length is too large');

  // no Content-Length (chunked): reading stops just past the limit
  let sent = 0;
  const endless = new ReadableStream({ pull(c) { sent += 16384; c.enqueue(new Uint8Array(16384).fill(32)); } });
  const r2 = await worker.fetch(new Request('https://form.calmcampus.app/api/f/demo/submit', { method: 'POST', body: endless, duplex: 'half', headers: { 'content-type': 'application/json' } }), env);
  assert.equal(r2.status, 413);
  assert.ok(sent < 200_000, `stopped reading after ${sent} bytes`);

  // the limit counts bytes, not characters: 40,000 three-byte characters are 120 KB
  const wide = JSON.stringify({ answers: { q1: '€'.repeat(40_000) } });
  assert.ok(wide.length < 100_000);
  assert.equal((await worker.fetch(postAs('/api/f/demo/submit', wide), env)).status, 413);
  // reach and delete take tiny bodies only
  assert.equal((await worker.fetch(postAs('/api/f/demo/reach', { version: 1, page: 'p1', pad: 'x'.repeat(1000) }), env)).status, 413);
  assert.equal((await worker.fetch(postAs('/api/delete', { token: 'a'.repeat(32), pad: 'x'.repeat(1000) }), env)).status, 413);
  assert.equal(calls.length, 0);
});

test('bodies must be a JSON object', async () => {
  const calls = mockSupabase();
  for (const path of ['/api/f/demo/submit', '/api/f/demo/follow-up', '/api/f/demo/reach', '/api/delete']) {
    for (const body of ['null', '[]', '[{"token":"x"}]', '"text"', '42', 'true', '{bad']) {
      const res = await worker.fetch(postAs(path, body), env);
      assert.equal(res.status, 400, `${path} ${body}`);
      assert.equal((await res.json()).error, 'bad json');
    }
  }
  assert.equal(calls.length, 0);
});

test('challenge check: valid tokens pass, tampered, oversized or odd input is refused', async () => {
  const { token, bits } = await makeChallenge(env, Date.now() - 10_000);
  const counter = await solve(token, bits);
  const [payload, mac] = token.split('.');
  const flip = (s, i) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
  assert.equal(await verifyChallenge(env, `${payload}.${flip(mac, 3)}`, counter), false, 'tampered MAC');
  assert.equal(await verifyChallenge(env, `${flip(payload, 5)}.${mac}`, counter), false, 'tampered payload');
  assert.equal(await verifyChallenge({ ...env, CHALLENGE_SECRET: 'other' }, token, counter), false, 'other secret');
  assert.equal(await verifyChallenge(env, `${payload}.${mac}.x`, counter), false, 'three parts');
  assert.equal(await verifyChallenge(env, `${payload}.${mac}=`, counter), false, 'non-base64url');
  assert.equal(await verifyChallenge(env, `${payload}.${mac}${'A'.repeat(600)}`, counter), false, 'over 512 characters');
  for (const bad of [-1, 1.5, NaN, Infinity, '1', null, undefined, 2 ** 60]) assert.equal(await verifyChallenge(env, token, bad), false, `counter ${bad}`);
  // a forged token whose payload is not an object
  assert.equal(await verifyChallenge(env, 'bnVsbA.' + mac, counter), false);
  assert.equal(await verifyChallenge(env, token, counter), true, 'the genuine token still passes');
  assert.equal(await verifyChallenge(env, token, counter), false, 'and only once');
});

test('delete and reach are throttled by the rate limit like submit and follow-up', async () => {
  const calls = mockSupabase();
  const keys = [];
  const limitedEnv = { ...env, RATE_LIMIT: { limit: async ({ key }) => { keys.push(key); return { success: false }; } } };
  const send = (path, body) => worker.fetch(postAs(path, body, { 'cf-connecting-ip': '203.0.113.9' }), limitedEnv);
  assert.equal((await send('/api/delete', { token: 'a'.repeat(32) })).status, 429);
  assert.equal((await send('/api/f/demo/reach', { version: 1, page: 'p1' })).status, 429);
  assert.equal((await send('/api/f/demo/submit', { answers: { q1: 'a' } })).status, 429);
  assert.equal((await send('/api/f/demo/follow-up', { contact: 'a@b.eu' })).status, 429);
  assert.equal(calls.length, 0);
  assert.equal(keys.length, 4);
  const openEnv = { ...env, RATE_LIMIT: { limit: async () => ({ success: true }) } };
  assert.equal((await worker.fetch(postAs('/api/f/demo/reach', { version: 1, page: 'p1' }), openEnv)).status, 200);
});

test('reach accepts only real-looking page ids and versions', async () => {
  const calls = mockSupabase();
  const junk = [
    { version: 1, page: 'P1' }, { version: 1, page: 'a b' }, { version: 1, page: '<script>' }, { version: 1, page: '' },
    { version: 1, page: 'x'.repeat(65) }, { version: 1, page: 'é' }, { version: 1, page: 42 }, { version: 1 },
    { version: 0, page: 'p1' }, { version: -1, page: 'p1' }, { version: 10000, page: 'p1' }, { version: 1.5, page: 'p1' }, { version: '1', page: 'p1' }, { page: 'p1' },
  ];
  for (const body of junk) assert.equal((await worker.fetch(postAs('/api/f/demo/reach', body), env)).status, 400, JSON.stringify(body));
  assert.equal(calls.length, 0);
  for (const page of ['p-you', 'p1', 'pk3j9x2', 'page_2', 'x'.repeat(64)]) assert.equal((await worker.fetch(postAs('/api/f/demo/reach', { version: 9999, page }), env)).status, 200, page);
  assert.deepEqual(calls[0].args, { p_slug: 'demo', p_version: 9999, p_page_id: 'p-you' });
});

test('delete tokens must look like the ones the Worker hands out', async () => {
  const calls = mockSupabase({ delete_identified: true });
  for (const token of ['short', 'a'.repeat(65), 'a'.repeat(30) + '+/', 'a'.repeat(30) + '==', 'a'.repeat(30) + ' x', 42, null]) {
    assert.equal((await worker.fetch(postAs('/api/delete', { token }), env)).status, 400, String(token));
  }
  assert.equal(calls.length, 0);
  const real = 'Ab3_-' + 'x'.repeat(27);
  const res = await worker.fetch(postAs('/api/delete', { token: real }), env);
  assert.equal(res.status, 200);
  assert.equal(calls[0].fn, 'delete_identified');
  assert.notEqual(calls[0].args.p_token_hash, real);
});

test('database errors never reach the visitor: always a plain "server error"', async () => {
  globalThis.fetch = async () => new Response('{"message":"relation secret_table does not exist","hint":"xyz"}', { status: 503 });
  for (const req of [new Request('https://form.calmcampus.app/api/f/demo'), postAs('/api/f/demo/reach', { version: 1, page: 'p1' }), postAs('/api/delete', { token: 'a'.repeat(32) })]) {
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.equal(text, '{"error":"server error"}');
  }
  // an error from deeper down that happens to carry a status property is still not shown
  globalThis.fetch = async () => { throw Object.assign(new Error('rpc get_public_form 401 with key sb_secret_test'), { status: 401 }); };
  const res = await worker.fetch(new Request('https://form.calmcampus.app/api/f/demo'), env);
  assert.equal(res.status, 500);
  assert.equal(await res.text(), '{"error":"server error"}');
});

test('identified mode: the name is capped and stripped of control characters', async () => {
  const calls = mockSupabase({ get_public_form: { ...form, privacy_mode: 'identified' }, submit_identified: true });
  const name = '  Ada\u0000\u0007 Lo\u001bve\u007flace\u0085 ' + 'n'.repeat(500);
  const res = await worker.fetch(postAs('/api/f/demo/submit', { answers: { q1: 'a' }, consent: true, contact: { name, email: ' a@b.eu\r\n', extra: 'dropped' }, ...(await pow()) }), env);
  assert.equal(res.status, 200);
  const { p_contact } = calls.find((c) => c.fn === 'submit_identified').args;
  assert.equal(p_contact.name.length, 200);
  assert.ok(p_contact.name.startsWith('Ada Lovelace '), p_contact.name.slice(0, 20));
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(p_contact.name));
  assert.deepEqual(Object.keys(p_contact).sort(), ['email', 'name']);
  assert.equal(p_contact.email, 'a@b.eu');
  // a contact that is not an object is treated as missing
  const r2 = await worker.fetch(postAs('/api/f/demo/submit', { answers: { q1: 'a' }, consent: true, contact: 'a@b.eu', ...(await pow()) }), env);
  assert.equal(r2.status, 422);
});

test('link preview escapes single quotes too', async () => {
  globalThis.fetch = async (u) => {
    const url = String(u.url || u);
    if (url.includes('/rpc/get_public_form')) return new Response(JSON.stringify({ ...form, title: "It's <ok>", settings: { intro: "a 'quoted' intro" } }), { status: 200 });
    return new Response('<html><head><title>CalmCampus form</title></head><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const html = await (await worker.fetch(new Request('https://form.calmcampus.app/f/demo'), env)).text();
  assert.match(html, /<title>It&#39;s &lt;ok&gt; · CalmCampus<\/title>/);
  assert.match(html, /og:description" content="a &#39;quoted&#39; intro"/);
  assert.ok(!html.includes("'quoted'"));
});

test("ORIGIN's Access-Control-Allow-Origin, X-Powered-By and Server never reach visitors; its security headers do", async () => {
  const csp = "default-src 'none'; frame-ancestors 'none'";
  globalThis.fetch = async (u) => {
    const url = String(u.url || u);
    if (url.includes('/rpc/get_public_form')) return new Response(JSON.stringify(form), { status: 200 });
    return new Response('<html><head><title>x</title></head></html>', { status: 200, headers: {
      'content-type': 'text/html', 'access-control-allow-origin': '*', 'x-powered-by': 'Vercel', server: 'Vercel',
      'content-security-policy': csp, 'x-content-type-options': 'nosniff', 'strict-transport-security': 'max-age=63072000' } });
  };
  for (const path of ['/', '/f/case-study', '/f/case-study/', '/f/', '/forms/core.js', '/f/app.js', '/tokens.css', '/assets/og-image.png']) {
    for (const e of [ORIGIN_ENV, env]) {
      const res = await worker.fetch(new Request(`https://form.calmcampus.app${path}`, { headers: { origin: 'https://evil.example' } }), e);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('access-control-allow-origin'), null, `${path}: ACAO stripped`);
      assert.equal(res.headers.get('x-powered-by'), null, path);
      assert.equal(res.headers.get('server'), null, path);
      assert.equal(res.headers.get('content-security-policy'), csp, `${path}: CSP kept`);
      assert.equal(res.headers.get('strict-transport-security'), 'max-age=63072000', path);
    }
  }
  // redirects from ORIGIN (trailing slash) pass through unchanged apart from the stripped headers
  globalThis.fetch = async () => new Response(null, { status: 308, headers: { location: '/f/', 'access-control-allow-origin': '*' } });
  const r = await worker.fetch(new Request('https://form.calmcampus.app/f'), ORIGIN_ENV);
  assert.equal(r.status, 308);
  assert.equal(r.headers.get('location'), '/f/');
  assert.equal(r.headers.get('access-control-allow-origin'), null);
});

test('follow-up email: valid accepted, over 320 characters refused, long input never slows the check', async () => {
  const calls = mockSupabase();
  const send = async (contact) => worker.fetch(post('/api/f/demo/follow-up', { contact, ...(await pow()) }), env);
  const ok = await send('student@kuleuven.be');
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.map((c) => c.args.p_contact), ['student@kuleuven.be']);

  const long = 'a'.repeat(311) + '@uni.be.eu'; // 321 characters, otherwise well-formed
  assert.equal(long.length, 321);
  const r1 = await send(long);
  assert.equal(r1.status, 400);
  assert.deepEqual(await r1.json(), { error: 'invalid' });
  assert.equal((await send('a'.repeat(308) + '@uni.be.eu')).status, 200, '318 characters is still fine');

  // inputs that make a backtracking email regex work hard: refused at once, by length or by the regex
  for (const contact of ['a@' + '.'.repeat(400), '.'.repeat(90_000), 'a@' + 'b.'.repeat(45_000), 'a@b' + '.b'.repeat(159), '', '   ', 42]) {
    const req = post('/api/f/demo/follow-up', { contact, ...(await pow()) }); // proof-of-work solved outside the timing
    const t0 = performance.now();
    const res = await worker.fetch(req, env);
    const ms = performance.now() - t0;
    assert.equal(res.status, 400, String(contact).slice(0, 20));
    assert.deepEqual(await res.json(), { error: 'invalid' });
    assert.ok(ms < 250, `took ${ms} ms`);
  }
  assert.equal(calls.filter((c) => c.fn === 'submit_follow_up').length, 2);
});

// Without ORIGIN (no [vars] set), every other path is fetched as requested, but only through
// buildValidatedUrl(): the two forms hosts, http(s) only, no "..", so the Worker can't be pointed elsewhere.
test('without ORIGIN, pass-through goes only to the forms hosts', async () => {
  const seen = [];
  globalThis.fetch = async (req) => { seen.push(`${req.method} ${req.url}`); return new Response('page', { status: 200, headers: { 'access-control-allow-origin': '*' } }); };
  for (const host of ['form.calmcampus.app', 'cc.braunf.com']) {
    const r = await worker.fetch(new Request(`https://${host}/some-page?x=1`), env);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'page');
    assert.equal(r.headers.get('access-control-allow-origin'), null, 'ORIGIN headers are still stripped');
  }
  assert.deepEqual(seen, ['GET https://form.calmcampus.app/some-page?x=1', 'GET https://cc.braunf.com/some-page?x=1']);
});

test('without ORIGIN, another host or a non-http(s) address is refused before anything is fetched', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('x'); };
  for (const url of ['https://evil.example/some-page', 'http://169.254.169.254/latest/meta-data', 'https://form.calmcampus.app.evil.example/x', 'ftp://form.calmcampus.app/some-page']) {
    await assert.rejects(worker.fetch(new Request(url), env), { message: 'Invalid URL' }, url);
  }
  assert.equal(calls, 0);
});

test('without ORIGIN, a request with ".." in its path is already resolved by the URL parser and stays on the same host', async () => {
  const seen = [];
  globalThis.fetch = async (req) => { seen.push(req.url); return new Response('x'); };
  for (const url of ['https://form.calmcampus.app/a/../b', 'https://form.calmcampus.app/a/%2e%2e/b']) await worker.fetch(new Request(url), env);
  assert.deepEqual(seen, ['https://form.calmcampus.app/b', 'https://form.calmcampus.app/b']);
});

// A Request never carries an unresolved ".." or an unparseable address, so those branches are checked on the helper itself.
test('buildValidatedUrl: allowed hosts pass, everything else throws "Invalid URL"', () => {
  assert.equal(buildValidatedUrl('https://form.calmcampus.app/some-page'), 'https://form.calmcampus.app/some-page');
  assert.equal(buildValidatedUrl('http://cc.braunf.com/f/demo?x=1'), 'http://cc.braunf.com/f/demo?x=1');
  for (const bad of [
    'https://form.calmcampus.app/a/../b',     // path traversal
    'https://form.calmcampus.app/a/%2e%2e/b', // encoded traversal
    'https://form.calmcampus.app/a/%2E%2E/b',
    'https://evil.example/some-page',         // another host
    'ftp://form.calmcampus.app/x',            // not http(s)
    'javascript://form.calmcampus.app/%0Aalert(1)',
    'not a url',                              // unparseable
    '',
  ]) assert.throws(() => buildValidatedUrl(bad), { message: 'Invalid URL' }, bad);
});
