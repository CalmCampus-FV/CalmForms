// Admin modules that run without a DOM: sign-out, session refresh, link-name retries, paging and the embed snippet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { embedSnippet } from '../admin/embed.js';

const KEY = 'cc-admin-session';
function browser(session) {
  const store = new Map(session ? [[KEY, JSON.stringify(session)]] : []);
  globalThis.location = { hostname: 'localhost', origin: 'http://localhost:4330', hash: '#/', pathname: '/admin/' };
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  return store;
}
let n = 0;
const freshStore = () => import(`../admin/store.js?fresh=${++n}`); // a new module instance, so it reads storage again

test('sign-out calls Supabase logout with the session and clears it from storage', async () => {
  const store = browser({ access_token: 'acc-123', refresh_token: 'ref-456', user: { email: 'a@b.eu' } });
  const calls = [];
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return new Response(null, { status: 204 }); };
  const { auth } = await freshStore();
  assert.equal(auth.signedIn, true);
  await auth.signOut();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://localhost:4330/supabase/auth/v1/logout');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer acc-123');
  assert.equal(store.has(KEY), false, 'session removed from localStorage');
  assert.equal(auth.signedIn, false);
  assert.equal(auth.email, '');
});

test('sign-out clears the session even when the logout call fails', async () => {
  const store = browser({ access_token: 'acc', refresh_token: 'ref', user: {} });
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  const { auth } = await freshStore();
  await auth.signOut();
  assert.equal(store.has(KEY), false);
  assert.equal(auth.signedIn, false);
});

test('an unsolicited magic-link callback does not replace the signed-in session', async () => {
  const store = browser({ access_token: 'mine', refresh_token: 'r', user: { email: 'me@b.eu' } });
  let replaced = 0;
  globalThis.history = { replaceState: () => { replaced++; } };
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); return Response.json({ id: 'x', email: 'attacker@b.eu' }); };
  const { auth } = await freshStore();
  globalThis.location.hash = '#access_token=attacker-token&refresh_token=ar&type=magiclink';
  assert.equal(await auth.consumeHash(), false);
  assert.equal(JSON.parse(store.get(KEY)).access_token, 'mine');
  assert.equal(auth.email, 'me@b.eu');
  assert.equal(replaced, 1, 'the fragment is removed from the address');
  assert.deepEqual(calls, [], 'the token is not even sent anywhere');
});

test('a magic-link callback is accepted once, for the address this browser asked for, and expires', async () => {
  const store = browser(null);
  globalThis.history = { replaceState: () => {} };
  let who = 'me@b.eu';
  globalThis.fetch = async (url) => String(url).endsWith('/auth/v1/otp') ? Response.json({}) : Response.json({ id: 'x', email: who });
  const { auth } = await freshStore();
  const hash = '#access_token=tok&refresh_token=r&type=magiclink';

  await auth.sendLink(' Me@B.eu ');
  globalThis.location.hash = hash;
  assert.equal(await auth.consumeHash(), true);
  assert.equal(auth.email, 'me@b.eu');
  globalThis.location.hash = hash;
  assert.equal(await auth.consumeHash(), false, 'a second use is refused');

  await auth.signOut();
  await auth.sendLink('me@b.eu'); who = 'attacker@b.eu';
  globalThis.location.hash = hash;
  assert.equal(await auth.consumeHash(), false, 'a token for another address is refused');
  assert.equal(auth.signedIn, false);

  who = 'me@b.eu';
  await auth.sendLink('me@b.eu');
  store.set('cc-admin-login', JSON.stringify({ email: 'me@b.eu', exp: Date.now() - 1 }));
  globalThis.location.hash = hash;
  assert.equal(await auth.consumeHash(), false, 'an expired request is refused');
  assert.equal(auth.signedIn, false);
});

test('embed snippet escapes the title and address for an HTML attribute', () => {
  const s = embedSnippet('https://form.calmcampus.app/f/demo', 'A "calm" <form> & co');
  assert.equal(s, '<iframe src="https://form.calmcampus.app/f/demo" title="A &quot;calm&quot; &lt;form&gt; &amp; co" width="100%" height="720" style="border:0" loading="lazy"></iframe>');
  const evil = embedSnippet('https://form.calmcampus.app/f/x', '"><script>alert(1)</script>');
  assert.equal(evil.match(/title="([^"]*)"/)[1], '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.ok(!evil.includes('<script>'), evil);
});

test('an expired session is refreshed once and the request retried with the new token', async () => {
  const store = browser({ access_token: 'old', refresh_token: 'ref', user: { email: 'a@b.eu' } });
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    seen.push(`${init.method || 'GET'} ${String(url).replace('http://localhost:4330/supabase', '')} ${init.headers?.authorization || '-'}`);
    if (String(url).includes('grant_type=refresh_token')) return Response.json({ access_token: 'new', refresh_token: 'ref2', user: { email: 'a@b.eu' } });
    return init.headers?.authorization === 'Bearer new' ? Response.json([{ id: 'f1' }]) : Response.json({}, { status: 401 });
  };
  const { db } = await freshStore();
  assert.deepEqual(await db.listForms(), [{ id: 'f1' }]);
  assert.deepEqual(seen.map((s) => s.replace(/\?.*? /, ' ')), ['GET /rest/v1/forms Bearer old', 'POST /auth/v1/token -', 'GET /rest/v1/forms Bearer new']);
  assert.equal(JSON.parse(store.get(KEY)).access_token, 'new');
});

test('a new form takes the next free link name, and gives up after 20 tries', async () => {
  browser({ access_token: 'acc', refresh_token: 'ref', user: {} });
  const slugs = [];
  let free = 3;
  globalThis.fetch = async (url, init = {}) => {
    const { slug } = JSON.parse(init.body);
    slugs.push(slug);
    return slugs.length === free ? Response.json([{ id: 'new', slug }], { status: 201 }) : Response.json({ code: '23505', message: 'duplicate key' }, { status: 409 });
  };
  const { db } = await freshStore();
  assert.deepEqual(await db.createForm({ slug: 'demo', title: 'Demo' }), { id: 'new', slug: 'demo-3' });
  assert.deepEqual(slugs, ['demo', 'demo-2', 'demo-3']);
  slugs.length = 0; free = 0;
  await assert.rejects(db.createForm({ slug: 'demo', title: 'Demo' }), /Couldn’t find a free slug\./);
  assert.equal(slugs.length, 20);
  globalThis.fetch = async () => Response.json({ message: 'boom' }, { status: 500 });
  await assert.rejects(db.createForm({ slug: 'demo', title: 'Demo' }), (e) => e.message === 'boom' && e.status === 500);
});

test('results are read in pages of 1000, so none are cut off', async () => {
  browser({ access_token: 'acc', refresh_token: 'ref', user: {} });
  const offsets = [];
  globalThis.fetch = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    offsets.push(offset);
    return Response.json(Array.from({ length: offset === 0 ? 1000 : 5 }, (_, i) => ({ id: offset + i })));
  };
  const { db } = await freshStore();
  assert.equal((await db.responses('f1')).length, 1005);
  assert.deepEqual(offsets, [0, 1000]);
});
