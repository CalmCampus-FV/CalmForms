import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { makeChallenge } from '../worker/src/index.js';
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
const post = (path, body) => new Request(`https://cc.braunf.com${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'UA-secret' } });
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
