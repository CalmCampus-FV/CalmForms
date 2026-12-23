// Admin modules that run without a DOM: sign-out and the embed snippet.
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

test('embed snippet escapes the title and address for an HTML attribute', () => {
  const s = embedSnippet('https://form.calmcampus.app/f/demo', 'A "calm" <form> & co');
  assert.equal(s, '<iframe src="https://form.calmcampus.app/f/demo" title="A &quot;calm&quot; &lt;form&gt; &amp; co" width="100%" height="720" style="border:0" loading="lazy"></iframe>');
  const evil = embedSnippet('https://form.calmcampus.app/f/x', '"><script>alert(1)</script>');
  assert.equal(evil.match(/title="([^"]*)"/)[1], '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.ok(!evil.includes('<script>'), evil);
});
