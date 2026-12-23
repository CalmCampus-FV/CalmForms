#!/usr/bin/env node
// End-to-end tests in headless Chromium against the local stack: scripts/dev-server.mjs (the real Worker
// code, the production headers and CSP) with the in-memory fake Supabase, seeded by scripts/seed-dev.mjs.
// Covers the public form page (docs/f/, docs/forms/) and the admin (admin/). Any page error, console
// error or CSP violation fails the run, except a request a step expects to fail.
// With E2E_COVERAGE=<file>, the browser's V8 coverage is written there as LCOV, with repo-relative paths.
//   bash scripts/assemble-admin.sh && E2E_COVERAGE=lcov-e2e.info node tests/e2e.mjs
// Needs playwright (npm i --no-save --ignore-scripts playwright@1.48.2) and its Chromium.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = { authorization: 'Bearer dev-admin-token', apikey: 'dev', 'content-type': 'application/json', prefer: 'return=representation' };
const WEEKS = ['2026-11-30', '2026-12-07', '2026-12-14'];
const coverage = [];
let BASE = '';

// ── Local stack ─────────────────────────────────────────────────────────────────────────
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

async function startServer() {
  if (!fs.existsSync(path.join(ROOT, 'dist-admin/_headers'))) throw new Error('dist-admin/_headers is missing: run bash scripts/assemble-admin.sh first.');
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/dev-server.mjs'), String(port)], { cwd: ROOT, env: { ...process.env, MIN_FILL_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    const up = await fetch(`${base}/`).then((r) => r.ok, () => false);
    if (up) return { child, base };
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`The dev server did not start:\n${log}`);
}

// Admin access to the fake Supabase, for seeding and for checking what the UI saved.
async function sb(route, { method = 'GET', body } = {}) {
  const r = await fetch(`${BASE}/supabase/rest/v1/${route}`, { method, headers: ADMIN, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.ok(r.ok, `${method} ${route}: ${r.status}`);
  return r.status === 204 ? null : r.json();
}
const formBySlug = async (slug) => (await sb(`forms?slug=eq.${slug}&select=*`))[0];
const setStatus = (id, status) => sb(`forms?id=eq.${id}`, { method: 'PATCH', body: { status } });

async function createPublished(form) {
  const [f] = await sb('forms', { method: 'POST', body: form });
  await sb('rpc/publish_form', { method: 'POST', body: { p_form_id: f.id } });
  return f;
}

// ── Browser sessions: errors fail the run, coverage is kept ─────────────────────────────────
async function open(browser, { allow = [], permissions = [] } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true, permissions });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const session = { context, page, allow: [...allow], problems: [] };
  page.on('pageerror', (e) => session.problems.push(`page error: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = `${m.text()} ${m.location().url || ''}`;
    const csp = /CSP violation|Content Security Policy/.test(text);
    if (csp || !session.allow.some((re) => re.test(text))) session.problems.push(`console error: ${text}`);
  });
  page.on('dialog', (d) => d.accept());
  await page.coverage.startJSCoverage({ resetOnNavigation: false });
  return session;
}

async function close(session) {
  coverage.push(...(await session.page.coverage.stopJSCoverage()));
  await session.context.close();
  assert.deepEqual(session.problems, [], 'no page errors, console errors or CSP violations');
}

const text = (page, selector) => page.locator(selector).first().textContent();
async function seeToast(page, message) {
  const shown = page.locator('#toast.on', { hasText: message });
  await shown.waitFor();
  assert.equal(await shown.textContent(), message);
}
const savedState = (page) => page.locator('.stateline', { hasText: /^Saved$/ }).waitFor(); // waitForFunction needs eval, which the admin CSP refuses
const card = (page, slug) => page.locator('article.card').filter({ has: page.locator('.meta span', { hasText: new RegExp(`^/f/${slug}$`) }) });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const firstStat = (page, n) => page.locator('.stats .stat').first().locator('b', { hasText: new RegExp(`^${n}$`) }).waitFor();

async function download(page, click) {
  const [file] = await Promise.all([page.waitForEvent('download'), click()]);
  return { name: file.suggestedFilename(), body: fs.readFileSync(await file.path(), 'utf8') };
}

// ── Seed data ───────────────────────────────────────────────────────────────────────────
const opt = (...labels) => labels.map((label, i) => ({ id: `o${i + 1}`, label }));
const ALL_TYPES = {
  slug: 'e2e-all-types', title: 'Every block type', privacy_mode: 'anonymous',
  settings: { view: 'pages', cover: 'terracotta', accent: 'sage', one_per_device: true, intro: 'First paragraph.\n\nSecond paragraph.', crisis: 'Test crisis note.' },
  draft: { pages: [
    { id: 'p-text', title: 'Text', blocks: [
      { id: 'name', type: 'short_text', label: 'A short answer', required: true, maxLength: 80 },
      { id: 'mail', type: 'email', label: 'An email' },
      { id: 'num', type: 'number', label: 'A number', min: 1, max: 10 },
      { id: 'day', type: 'date', label: 'A date' },
      { id: 'long', type: 'long_text', label: 'A long answer', help: 'Some help.' },
    ] },
    { id: 'p-choice', title: 'Choices', blocks: [
      { id: 'one', type: 'single_choice', label: 'Pick one', options: opt('Red', 'Green'), other: true },
      { id: 'many', type: 'multi_choice', label: 'Pick some', options: opt('Tea', 'Coffee', 'Water'), other: true, maxChoices: 2 },
      { id: 'list', type: 'dropdown', label: 'From a list', options: opt('North', 'South'), other: true },
      { id: 'rank', type: 'ranking', label: 'Rank these', options: opt('Sleep', 'Food', 'Friends') },
      { id: 'yn', type: 'yes_no', label: 'Yes or no?' },
    ] },
    { id: 'p-scale', title: 'Scales', blocks: [
      { id: 'stars', type: 'rating', label: 'Stars' },
      { id: 'scale', type: 'scale', label: 'A scale', max: 5, minLabel: 'Low', maxLabel: 'High' },
      { id: 'mood', type: 'mood_slider', label: 'Energy' },
      { id: 'faces', type: 'illustrated_scale', label: 'Faces', minLabel: 'Sad', maxLabel: 'Happy' },
      { id: 'week', type: 'week_scale', label: 'Your week' },
    ] },
    { id: 'p-end', title: 'Thanks, {{name}}', blocks: [
      { id: 'info', type: 'info_text', text: 'You said {{yn}} and picked {{one}}.\n\nSecond paragraph.' },
      { id: 'pic', type: 'info_image', src: 'assets/screens/home.png', alt: 'The home screen' },
      { id: 'line', type: 'divider' },
      { id: 'why', type: 'short_text', label: 'Why {{one}}?', show_if: { all: [{ q: 'yn', op: 'eq', value: 'yes' }] } },
    ] },
  ] },
};

async function seed() {
  await promisify(execFile)(process.execPath, [path.join(ROOT, 'scripts/seed-dev.mjs'), BASE], { cwd: ROOT });
  const all = await createPublished(ALL_TYPES);
  const cs = await formBySlug('case-study');
  // Enough case-study responses for every breakdown, three weeks, two versions, more than one page of rows
  const rows = Array.from({ length: 105 }, (_, i) => ({
    form_id: cs.id, version: i < 100 ? 1 : 2, week: WEEKS[i % 3],
    answers: { level: `o${(i % 4) + 1}`, exhausted: `o${(i % 3) + 1}`, cope: i % 5 ? ['o1', 'o2'] : ['other'], 'cope.other': i % 5 ? undefined : 'Go for a run', checkin: 'o1', where: 'o2', privacy: (i % 5) + 1, stop: `reason ${i}`, ...(i === 7 ? { more: 'needle in the haystack' } : {}) },
  }));
  await sb('responses', { method: 'POST', body: rows });
  await sb('rpc/publish_form', { method: 'POST', body: { p_form_id: cs.id } });
  await sb('page_reach', { method: 'POST', body: ['p-you', 'p-now', 'p-idea', 'p-more'].map((page_id, i) => ({ form_id: cs.id, version: 1, page_id, reached: 130 - i * 5 })) });
  await sb('follow_ups', { method: 'POST', body: ['a@uni.be', 'b@uni.be'].map((contact) => ({ id: crypto.randomUUID(), form_id: cs.id, week: WEEKS[0], contact })) });
  const typed = Array.from({ length: 6 }, (_, i) => ({ form_id: all.id, version: 1, week: WEEKS[i % 2], answers: { name: `n${i}`, num: i + 1, one: 'o1', many: ['o1'], rank: ['o2', 'o1', 'o3'], yn: i % 2 ? 'yes' : 'no', stars: 4, week: 3 } }));
  await sb('responses', { method: 'POST', body: typed });
}

// ── Public form page ────────────────────────────────────────────────────────────────────
async function publicMissingAndDelete(browser) {
  const s = await open(browser, { allow: [/status of 404.*\/api\/f\/does-not-exist/, /status of 400.*\/api\/delete/, /ERR_FAILED.*\/api\/f\/feedback/, /Failed to load resource: net::ERR_FAILED/] });
  const { page } = s;
  await page.goto(`${BASE}/f/`);
  assert.equal(await text(page, 'h1'), 'Delete my answers');
  await page.getByLabel('Deletion code').fill('short');
  await button(page, 'Delete').click();
  await page.locator('.cc-err', { hasText: 'We couldn’t find that code' }).waitFor();
  await page.getByLabel('Deletion code').fill('A'.repeat(32));
  await button(page, 'Delete').click();
  await page.locator('.cc-err', { hasText: 'We couldn’t find that code' }).waitFor();

  await page.goto(`${BASE}/f/does-not-exist`);
  await page.getByRole('heading', { name: 'We can’t find that form' }).waitFor();

  await page.route('**/api/f/feedback', (r) => r.abort('failed'));
  await page.goto(`${BASE}/f/feedback`);
  await page.getByRole('heading', { name: 'Something went wrong' }).waitFor();
  await page.unroute('**/api/f/feedback');
  await close(s);
}

async function publicAllTypes(browser) {
  const s = await open(browser);
  const { page } = s;
  await page.goto(`${BASE}/f/e2e-all-types`);
  assert.equal(await text(page, 'h1'), 'Every block type');
  assert.equal(await page.locator('.cc-lead').count(), 2, 'intro paragraphs');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.accent), 'sage');
  await page.locator('.cc-notice summary').click();
  await button(page, 'Start').click();

  // Page 1: required and format errors, then valid answers
  await button(page, 'Next').click();
  await page.locator('.cc-err', { hasText: 'This one is marked required.' }).waitFor();
  await page.getByLabel(/A short answer/).fill('Robin');
  await page.getByLabel(/An email/).fill('not-an-email');
  await page.getByLabel(/A number/).fill('42');
  await button(page, 'Next').click();
  await page.locator('.cc-err', { hasText: 'That doesn’t look like an email address.' }).waitFor();
  await page.locator('.cc-err', { hasText: 'Please enter 10 or less.' }).waitFor();
  await page.getByLabel(/An email/).fill('robin@uni.be');
  await page.getByLabel(/A number/).fill('7');
  await page.getByLabel(/A date/).fill('2026-12-01');
  await page.getByLabel(/A long answer/).fill('Some longer words.');
  assert.equal(await text(page, '.cc-count'), '18 / 2000');
  await button(page, 'Next').click();

  // Page 2: choices with "Other", ranking, yes/no; Back keeps the answers
  await page.getByRole('heading', { name: 'Choices' }).waitFor();
  await page.locator('[data-id="one"] .cc-choice', { hasText: 'Other' }).click();
  await page.locator('[data-id="one"] .cc-other-in').fill('Blue');
  await page.locator('[data-id="many"] .cc-choice', { hasText: 'Tea' }).click();
  await page.locator('[data-id="many"] .cc-choice', { hasText: 'Coffee' }).click();
  await page.locator('[data-id="many"] .cc-choice', { hasText: 'Coffee' }).click();
  await page.locator('[data-id="many"] .cc-choice', { hasText: 'Other' }).click();
  await page.locator('[data-id="many"] .cc-other-in').fill('Juice');
  await page.locator('[data-id="list"] select').selectOption('other');
  await page.locator('[data-id="list"] .cc-other-in').fill('East');
  await page.getByRole('button', { name: 'Move Sleep down' }).click();
  await page.getByRole('button', { name: 'Move Sleep up' }).click();
  await page.getByRole('button', { name: 'Move Food down' }).click();
  await button(page, 'This order is right').click();
  await page.locator('[data-id="yn"] .cc-choice', { hasText: 'Yes' }).click();
  await button(page, 'Back').click();
  assert.equal(await page.getByLabel(/A short answer/).inputValue(), 'Robin');
  await button(page, 'Next').click();
  await button(page, 'Next').click();

  // Page 3: every scale; then a reload resumes where we left off
  await page.getByRole('heading', { name: 'Scales' }).waitFor();
  await page.locator('[data-id="stars"] .cc-choice').nth(3).click();
  await page.locator('[data-id="scale"] .cc-choice').nth(4).click();
  await page.locator('[data-id="mood"] input[type=range]').evaluate((el) => { el.value = '4'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.equal(await text(page, '[data-id="mood"] output'), 'Good');
  await page.getByLabel('5 of 5: Energised').check();
  await page.getByLabel('Great').check();
  await page.reload();
  await page.locator('.cc-warn', { hasText: 'We kept your earlier answers' }).waitFor();
  await button(page, 'Continue').click();
  await page.getByRole('heading', { name: 'Scales' }).waitFor();
  await button(page, 'Next').click();

  // Page 4: piped text, image, divider, a question shown because of an earlier answer
  await page.getByRole('heading', { name: 'Thanks, Robin' }).waitFor();
  assert.equal(await text(page, '.cc-info p'), 'You said yes and picked Blue.');
  await page.locator('.cc-img img').waitFor();
  await page.getByLabel(/Why Blue\?/).fill('Calm');
  await button(page, 'Send').click();
  await page.getByRole('heading', { name: 'All done' }).waitFor();
  assert.equal(await text(page, '.cc-crisis'), 'Test crisis note.');

  const all = await formBySlug('e2e-all-types');
  const mine = (await sb(`responses?form_id=eq.${all.id}&select=answers`)).map((r) => r.answers).find((a) => a.name === 'Robin');
  assert.deepEqual(mine, { name: 'Robin', mail: 'robin@uni.be', num: 7, day: '2026-12-01', long: 'Some longer words.', one: 'other', 'one.other': 'Blue', many: ['o1', 'other'], 'many.other': 'Juice', list: 'other', 'list.other': 'East', rank: ['o1', 'o3', 'o2'], yn: 'yes', stars: 4, scale: 5, mood: 4, faces: 5, week: 5, why: 'Calm' });

  // Answered before on this device; start again, then "Start over" clears what was kept
  await page.goto(`${BASE}/f/e2e-all-types`);
  await page.locator('.cc-warn', { hasText: 'already answered on this device' }).waitFor();
  await button(page, 'Start').click();
  await page.getByLabel(/A short answer/).fill('Sam');
  await page.reload();
  await button(page, 'Start over').click();
  await button(page, 'Start').waitFor();
  assert.equal(await button(page, 'Start over').count(), 0);
  await close(s);
}

async function publicStepsAndErrors(browser) {
  const s = await open(browser, { allow: [/status of (422|429|500)/, /ERR_FAILED/] });
  const { page } = s;
  await page.goto(`${BASE}/f/feedback`);
  await button(page, 'Start').click();
  await page.getByLabel('Good').check();
  await button(page, 'Next').click();
  await page.getByLabel(/one thing we could do better/).fill('More plants');

  // The Worker answers 429, then the network fails, then it rejects an answer: each has its own screen
  await page.route('**/api/f/feedback/submit', (r) => r.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"busy"}' }));
  await button(page, 'Send').click();
  await page.getByRole('heading', { name: 'A lot of people at once' }).waitFor();
  await page.unroute('**/api/f/feedback/submit');
  await page.route('**/api/f/feedback/submit', (r) => r.abort('failed'));
  await button(page, 'Try again').click();
  await page.getByRole('heading', { name: 'That didn’t go through' }).waitFor();
  await page.unroute('**/api/f/feedback/submit');
  await page.route('**/api/f/feedback/submit', (r) => r.fulfill({ status: 422, contentType: 'application/json', body: '{"error":"invalid","errors":{"week":"Please pick a value from 1 to 5."}}' }));
  await button(page, 'Try again').click();
  await page.locator('[data-id="week"] .cc-err', { hasText: 'Please pick a value from 1 to 5.' }).waitFor();
  await page.unroute('**/api/f/feedback/submit');
  await button(page, 'Next').click();
  await button(page, 'Send').click();
  await page.getByRole('heading', { name: 'All done' }).waitFor();
  await close(s);
}

async function publicFollowUp(browser) {
  const s = await open(browser);
  const { page } = s;
  const cs = await formBySlug('case-study');
  const before = (await sb(`follow_ups?form_id=eq.${cs.id}&select=id`)).length;
  await page.goto(`${BASE}/f/case-study`);
  await button(page, 'Start').click();
  await page.locator('.cc-choice', { hasText: 'Master' }).click();
  await button(page, 'Next').click();
  await page.locator('[data-id="exhausted"] .cc-choice', { hasText: 'Sometimes' }).click();
  await button(page, 'Next').click();
  await page.locator('[data-id="checkin"] .cc-choice', { hasText: 'Maybe' }).click();
  await page.locator('[data-id="where"] .cc-choice', { hasText: 'By email' }).click();
  await button(page, 'Next').click();
  await button(page, 'Send').click();
  await page.getByRole('heading', { name: 'All done' }).waitFor();
  await page.locator('#fu-mail').fill('nope');
  await button(page, 'Keep me posted').click();
  await page.locator('.cc-follow .cc-err', { hasText: 'Please enter a valid email address.' }).waitFor();
  await page.locator('#fu-mail').fill('later@uni.be');
  await button(page, 'Keep me posted').click();
  await page.getByText('Thank you. We’ve saved your email, separately from your answers.').waitFor({ timeout: 15000 });
  assert.equal((await sb(`follow_ups?form_id=eq.${cs.id}&select=id`)).length, before + 1);
  await close(s);
}

async function publicIdentifiedAndDelete(browser) {
  const s = await open(browser);
  const { page } = s;
  const wl = await formBySlug('waitlist');
  await page.goto(`${BASE}/f/waitlist`);
  await page.locator('.cc-promise', { hasText: 'This one isn’t anonymous' }).waitFor();
  await button(page, 'Start').click();
  await page.locator('select').selectOption({ label: 'Master' });
  await page.getByLabel(/Which university or school/).fill('KU Leuven');
  await button(page, 'Next').click();
  await page.getByRole('heading', { name: 'Your details' }).waitFor();
  await button(page, 'Back').click();
  await button(page, 'Next').click();
  await button(page, 'Send').click();
  await page.getByText('Please enter a valid email address.').waitFor();
  await page.locator('#c-name').fill('Robin');
  await page.locator('#c-mail').fill('robin@uni.be');
  await button(page, 'Send').click();
  await page.getByText('Please tick the box to agree').waitFor();
  await page.locator('#c-consent').check();
  await button(page, 'Send').click();
  const token = (await text(page, '.cc-token')).trim();
  assert.match(token, /^[\w-]{32}$/);
  const stored = await sb(`identified_responses?form_id=eq.${wl.id}&select=contact,answers`);
  assert.deepEqual(stored.map((r) => r.contact), [{ name: 'Robin', email: 'robin@uni.be' }]);

  await page.goto(`${BASE}/f/`);
  await page.getByLabel('Deletion code').fill(token);
  await button(page, 'Delete').click();
  await page.getByText('Done. Your answers and contact details have been deleted.').waitFor();
  assert.equal((await sb(`identified_responses?form_id=eq.${wl.id}&select=id`)).length, 0);
  await close(s);
}

async function publicClosed(browser) {
  const s = await open(browser, { allow: [/status of 410.*\/api\/f\/student-stress-2026\/submit/] });
  const { page } = s;
  const form = await formBySlug('student-stress-2026');
  await page.goto(`${BASE}/f/student-stress-2026`);
  await button(page, 'Start').click();
  // A non-student leaves after the first question: the button turns into Send
  await page.locator('.cc-choice', { hasText: 'Master' }).click();
  assert.equal(await text(page, '.cc-nav .cc-btn:not(.ghost)'), 'Next');
  await page.locator('.cc-choice', { hasText: 'I’m not a student' }).click();
  assert.equal(await text(page, '.cc-nav .cc-btn:not(.ghost)'), 'Send');
  await setStatus(form.id, 'closed');
  await button(page, 'Send').click();
  await page.getByRole('heading', { name: 'This form is closed' }).waitFor();
  await close(s);
  // A fresh visit (new browser context, so no cached form) gets the closed page straight away
  const again = await open(browser);
  await again.page.goto(`${BASE}/f/student-stress-2026`);
  await again.page.getByRole('heading', { name: 'This form is closed' }).waitFor();
  await setStatus(form.id, 'published');
  await close(again);
}

// ── Admin ───────────────────────────────────────────────────────────────────────────────
async function signIn(page) {
  await page.goto(`${BASE}/admin/`);
  await page.locator('#em').fill('dev@localhost');
  await page.locator('#pw').fill('any password');
  await button(page, 'Sign in').click();
  await page.getByRole('heading', { name: 'Your forms' }).waitFor();
  await page.locator('article.card').first().waitFor();
}

async function adminLoginAndList(browser) {
  const s = await open(browser, { permissions: ['clipboard-read', 'clipboard-write'], allow: [/status of 409.*\/supabase\/rest\/v1\/forms$/] });
  const { page } = s;
  await page.goto(`${BASE}/admin/`);
  assert.equal(page.url(), `${BASE}/admin/#/login`);
  await button(page, 'Email me a link instead').click();
  assert.equal(await text(page, '.msg'), 'Enter your email first.');
  await page.locator('#em').fill('dev@localhost');
  await button(page, 'Email me a link instead').click();
  await page.getByText('Check your email and open the link on this device.').waitFor();
  await button(page, 'Sign in').click();
  await page.getByRole('heading', { name: 'Your forms' }).waitFor();
  await page.locator('article.card').first().waitFor();
  assert.equal(await card(page, 'case-study').locator('.tag.published').count(), 1);
  assert.equal(await page.locator('article.card').count(), 6);
  assert.deepEqual(await card(page, 'waitlist').locator('.tag').allTextContents(), ['published', 'identified']);

  // Copy link, archive and unarchive
  await button(card(page, 'feedback'), 'Copy link').click();
  await seeToast(page, 'Copied');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${BASE}/f/feedback`);
  await button(card(page, 'waitlist'), 'Archive').click();
  await card(page, 'waitlist').locator('.tag.archived').waitFor();
  await button(card(page, 'waitlist'), 'Unarchive').click();
  await card(page, 'waitlist').locator('.tag.closed').waitFor();
  await setStatus((await formBySlug('waitlist')).id, 'published');

  // Duplicate, then delete the copy: the wrong name keeps it, the right one deletes it
  await button(card(page, 'feedback'), 'Duplicate').click();
  await page.waitForURL(/#\/f\/[\da-f-]{36}$/);
  await page.getByRole('link', { name: 'All forms' }).click();
  await card(page, 'feedback-copy').waitFor();
  await button(card(page, 'feedback-copy'), 'Delete').click();
  await page.locator('dialog input').fill('wrong');
  await button(page.locator('dialog'), 'Delete forever').click();
  await seeToast(page, 'Name didn’t match, nothing deleted');
  await button(card(page, 'feedback-copy'), 'Delete').click();
  await page.locator('dialog input').fill('feedback-copy');
  await button(page.locator('dialog'), 'Delete forever').click();
  await card(page, 'feedback-copy').waitFor({ state: 'detached' });

  // New form: cancel, then a template whose name is taken (the next free one is used)
  await button(page, 'New form').click();
  await button(page.locator('dialog'), 'Cancel').click();
  await button(page, 'New form').click();
  await page.locator('dialog').getByRole('button', { name: /Quick feedback/ }).click();
  await page.waitForURL(/#\/f\/[\da-f-]{36}$/);
  await page.getByRole('tab', { name: 'Results' }).click();
  await page.getByText('Nothing here yet. Publish the form and share the link.').waitFor();
  assert.ok(await formBySlug('feedback-2'));
  await close(s);
}

async function addBlock(page, type, label) {
  await page.locator('.outline .pg').last().getByRole('button', { name: '+ Add block' }).click();
  await page.locator('.addmenu').getByRole('button', { name: type, exact: true }).click();
  if (label) await page.getByLabel('Question', { exact: true }).fill(label);
}

async function editorBuild(page) {
  // Every block type, each with its own inspector fields
  assert.equal(await text(page, '.insp h2'), 'Start here');
  await page.locator('.outline').getByRole('button', { name: '+ Add block' }).click();
  await button(page.locator('.addmenu'), 'Cancel').click();
  await addBlock(page, 'Short text', 'What should we call you?');
  await page.getByLabel('Help text (optional)').fill('A first name is fine.');
  await page.getByLabel(/^Required/).check();
  await page.getByLabel('Maximum length').fill('80');
  await addBlock(page, 'Single choice', 'Pick a colour');
  await page.getByLabel('Option 1').fill('Red');
  await button(page, '+ Add option').click();
  await button(page.locator('.opt-row').nth(2), 'Remove option').click();
  await button(page.locator('.opt-row').first(), 'Move down').click();
  await button(page.locator('.opt-row').nth(1), 'Move up').click();
  await page.getByLabel('Add an “Other” option with a text box').check();
  await addBlock(page, 'Multiple choice', 'Pick some');
  await page.getByLabel('Limit how many can be picked').fill('2');
  await addBlock(page, 'Number scale', 'How calm?');
  await page.getByLabel('Highest value').fill('12');
  await page.getByLabel('Label for the lowest end').fill('Not at all');
  await page.getByLabel('Label for the highest end').fill('Very');
  await addBlock(page, 'Rating (stars)', 'Stars');
  await addBlock(page, 'Number', 'How many?');
  await page.getByLabel('Minimum').fill('1');
  await page.getByLabel('Maximum').fill('9');
  for (const [type, label] of [['Long text', 'Tell us more'], ['Email', 'Email'], ['Date', 'When?'], ['Dropdown', 'From a list'], ['Ranking', 'Rank'], ['Yes / No', 'Yes or no?']]) await addBlock(page, type, label);
  await addBlock(page, 'Mood / energy slider');
  await addBlock(page, 'Illustrated scale', 'Faces');
  await page.getByLabel('Label for the lowest end').fill('Sad');
  await addBlock(page, '“How’s your week been?”');
  await addBlock(page, 'Text');
  await page.getByLabel('Text', { exact: true }).fill('Thanks, {{q}}.');
  await addBlock(page, 'Image');
  await page.getByLabel('Image', { exact: true }).selectOption('assets/screens/home.png');
  await page.getByLabel('Description (alt text)').fill('The app');
  await addBlock(page, 'Divider');

  // Show-if logic on the last question
  await page.locator('.outline .blk', { hasText: 'Yes or no?' }).click();
  await button(page, '+ Add condition').click();
  const cond = (i, label) => page.locator('.cond-row').nth(i).getByLabel(label, { exact: true });
  await cond(0, 'Question').selectOption({ label: 'Pick a colour' });
  await cond(0, 'Value').selectOption({ label: 'Red' });
  await button(page, '+ Add condition').click();
  await cond(1, 'Condition').selectOption('answered');
  await page.locator('.insp').getByLabel('Match').selectOption('any');
  await cond(1, 'Question').selectOption({ label: 'How many?' });
  await cond(1, 'Condition').selectOption('gt');
  await cond(1, 'Value').fill('3');
  await button(page.locator('.cond-row').nth(1), 'Remove condition').click();
  await savedState(page);
  const blocks = (await sb(`forms?id=eq.${page.url().split('/f/')[1].slice(0, 36)}&select=draft`))[0].draft.pages[0].blocks;
  assert.deepEqual(blocks.find((b) => b.label === 'Yes or no?').show_if.any, [{ q: blocks[1].id, op: 'eq', value: blocks[1].options[0].id }]);
  assert.equal(blocks.find((b) => b.type === 'scale').max, 10, 'highest value is capped at 10');

  // Move, duplicate and delete a block; pages
  await button(page, '↑ Move up').click();
  await button(page, '↓ Move down').click();
  await button(page, 'Duplicate').click();
  await page.locator('.outline .blk', { hasText: 'Yes or no? (copy)' }).waitFor();
  await button(page.locator('.insp'), 'Delete').click();
  await seeToast(page, 'Block deleted');
  await button(page, '+ Add page').click();
  await page.getByLabel('Page title').fill('Second');
  await addBlock(page, 'Short text', 'On page two');
  await page.keyboard.press('Alt+ArrowUp');
  await page.locator('.outline .pg').first().locator('.blk', { hasText: 'On page two' }).waitFor();
  await page.keyboard.press('Alt+ArrowDown');
  await page.locator('.outline .pg').nth(1).locator('.blk', { hasText: 'On page two' }).waitFor();
  await button(page.locator('.outline'), 'Move page up').nth(1).click();
  await button(page.locator('.outline'), 'Move page down').first().click();
  await page.locator('.outline .pg-h .title', { hasText: 'Page 2: Second' }).click();
  await button(page, 'Delete page').click();
  await button(page.locator('dialog'), 'Cancel').click();
  await button(page, 'Delete page').click();
  await button(page.locator('dialog'), 'Delete').click();
  assert.equal(await page.locator('.outline .pg').count(), 1);
  await page.keyboard.press('Control+s');
  await savedState(page);
}

async function editorPreview(page) {
  await button(page, 'Preview').click();
  await button(page.locator('.seg'), 'Thank-you').click();
  await page.locator('.frame').getByText('Preview only: nothing was sent.').waitFor();
  // The wide toggle redraws the preview only (its own label stays "Wide"), so it is clicked on and off
  await button(page.locator('.seg'), 'Wide').click();
  await page.locator('.frame.wide').waitFor();
  await button(page.locator('.seg'), 'Wide').click();
  await page.locator('.frame.wide').waitFor({ state: 'detached' });
  await button(page.locator('.seg'), 'Intro').click();
  const frame = page.locator('.frame');
  await button(frame, 'Start').click();
  await button(frame, 'Send').click();
  await frame.locator('.cc-err', { hasText: 'This one is marked required.' }).waitFor();
  await frame.getByLabel(/What should we call you/).fill('Robin');
  await button(frame, 'Send').click();
  await frame.getByText('Preview only: nothing was sent.').waitFor();
  await button(page.locator('.seg'), 'Selected').click();
  await page.locator('.outline .blk', { hasText: 'Pick a colour' }).click();
  await frame.getByText('Pick a colour').first().waitFor();
}

async function editorSettings(page) {
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.getByLabel('Title', { exact: true }).fill('Built in the editor');
  assert.equal(await text(page, '.bar .crumb'), 'Built in the editor');
  await page.getByLabel('Link name').fill('Bad name!');
  await page.locator('.hint.msg.err', { hasText: 'Use 3–60 lowercase letters' }).waitFor();
  await page.getByLabel('Link name').fill('e2e-built');
  await page.getByLabel(/^Identified/).check();
  await page.getByLabel('Retention (days)').fill('30');
  await page.getByLabel('Purpose').fill('To test the editor.');
  await page.getByLabel('Consent wording').fill('I agree.');
  await page.getByLabel(/^Anonymous/).check();
  await page.getByLabel('Layout').selectOption('steps');
  await page.getByLabel('Accent').selectOption('sage');
  await page.getByLabel('Cover').selectOption('');
  await page.getByLabel('Intro').fill('A calm test form.');
  await page.getByLabel('Thank-you message').fill('Thanks!');
  await page.getByLabel('Redirect after sending (optional)').fill('http://example.org');
  const crisis = page.getByLabel(/Show the crisis resources note/);
  await crisis.uncheck();
  await crisis.check();
  await page.getByLabel('Custom crisis wording (optional)').fill('Custom note.');
  await page.getByLabel('Who sees the answers').fill('The test team.');
  await page.getByLabel('How long it’s kept').fill('Until the test ends.');
  await page.getByLabel('Contact address in the notice').fill('test@calmcampus.app');
  await page.getByLabel(/Offer an optional email box/).check();
  await page.getByLabel('Heading').fill('Stay in touch?');
  await page.getByLabel('Button').fill('Yes please');
  await page.getByLabel('Opens (optional)').fill('2026-01-01T09:00');
  await page.getByLabel('Closes (optional)').fill('2026-01-02T09:00');
  await page.getByLabel('Response limit').fill('500');
  await page.getByLabel(/Remember on the device/).check();
  await savedState(page);

  // Publishing refuses a past closing time and a redirect without https
  await button(page, 'Publish').click();
  await page.locator('dialog .problems', { hasText: 'The closing time has already passed' }).waitFor();
  assert.match(await text(page, 'dialog .problems'), /The redirect must start with https:\/\//);
  await button(page.locator('dialog'), 'OK').click();
  await button(page.locator('.field', { hasText: 'Closes (optional)' }), 'Clear').click();
  await button(page.locator('.field', { hasText: 'Opens (optional)' }), 'Clear').click();
  await page.getByLabel('Redirect after sending (optional)').fill('https://calmcampus.app/');
  await savedState(page);
  const f = (await sb('forms?slug=eq.e2e-built&select=title,settings'))[0];
  assert.equal(f.title, 'Built in the editor');
  assert.deepEqual(f.settings, {
    view: 'steps', accent: 'sage', intro: 'A calm test form.', thanks: 'Thanks!', redirect: 'https://calmcampus.app/', crisis: 'Custom note.',
    who: 'The test team.', retention_text: 'Until the test ends.', contact_email: 'test@calmcampus.app', max_responses: 500, one_per_device: true,
    retention_days: 30, purpose: 'To test the editor.', consent: 'I agree.', follow_up: { enabled: true, title: 'Stay in touch?', button: 'Yes please' },
  });
}

async function editorPublishAndShare(page) {
  await button(page, 'Publish').click();
  await button(page.locator('dialog'), 'Not yet').click();
  await button(page, 'Publish').click();
  await button(page.locator('dialog'), 'Publish').click();
  await seeToast(page, 'Published (version 1)');
  assert.equal(await text(page, '.bar .btn.sm:not(.ghost)'), 'Published ✓');

  await page.getByRole('tab', { name: 'Share' }).click();
  await page.locator('.share .tag.published').waitFor();
  await button(page.locator('.copy').first(), 'Copy').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${BASE}/f/e2e-built`);
  await button(page.locator('.copy').nth(1), 'Copy').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `<iframe src="${BASE}/f/e2e-built" title="Built in the editor" width="100%" height="720" style="border:0" loading="lazy"></iframe>`);
  await page.getByRole('link', { name: 'Open the public page ↗' }).waitFor();
  await button(page, 'Close the form').click();
  await seeToast(page, 'Closed');
  await button(page, 'Reopen').click();
  await seeToast(page, 'Reopened');

  // An edit makes "Publish changes"; a closed form offers "Publish & reopen"
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.getByLabel('Thank-you message').fill('Thank you!');
  await savedState(page);
  await button(page, 'Publish changes').click();
  await page.locator('#toast.on', { hasText: 'Published (version 2)' }).waitFor();
  await page.getByRole('tab', { name: 'Share' }).click();
  await button(page, 'Close the form').click();
  await button(page, 'Publish & reopen').click();
  await page.locator('#toast.on', { hasText: 'Published (version 3)' }).waitFor();
  await page.getByRole('tab', { name: 'Results' }).click();
  await page.getByText('No responses yet.', { exact: false }).waitFor();
}

async function adminEditor(browser) {
  const s = await open(browser, { permissions: ['clipboard-read', 'clipboard-write'] });
  const { page } = s;
  await page.setViewportSize({ width: 1500, height: 1000 });
  await signIn(page);
  await button(page, 'New form').click();
  await page.locator('dialog').getByRole('button', { name: /Blank form/ }).click();
  await page.waitForURL(/#\/f\/[\da-f-]{36}$/);
  await editorBuild(page);
  await editorPreview(page);
  await editorSettings(page);
  await editorPublishAndShare(page);
  await button(page, 'Sign out').click();
  await page.locator('#em').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('cc-admin-session')), null);
  await close(s);
}

async function adminResults(browser) {
  const s = await open(browser);
  const { page } = s;
  const cs = await formBySlug('case-study');
  await signIn(page);
  await page.goto(`${BASE}/admin/#/f/${cs.id}/results`);
  await page.getByRole('heading', { name: 'Responses by week' }).waitFor();
  const stats = await page.locator('.stats .stat b').allTextContents();
  const total = (await sb(`responses?form_id=eq.${cs.id}&select=id`)).length;
  const started = (await sb(`page_reach?form_id=eq.${cs.id}&page_id=eq.p-you&select=reached`)).reduce((a, r) => a + r.reached, 0);
  assert.deepEqual(stats, [String(total), String(started), `${Math.round((total / started) * 100)}%`, '3']);
  const weeks = [...new Set((await sb(`responses?form_id=eq.${cs.id}&select=week`)).map((r) => r.week))].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(await page.locator('h2:text("Responses by week") + .q-sum .bar-row > span:first-child').allTextContents(), weeks.map((w) => `Week of ${w}`));
  assert.ok(await page.locator('.q-sum .fill').first().evaluate((el) => el.style.width.endsWith('%')), 'bar widths set through CSSOM');

  // Versions, filters, search and the small-group guard
  await page.getByLabel('Version').selectOption('1');
  assert.equal(await text(page, '.stats .stat b'), '100');
  await page.getByLabel('Version').selectOption('all');
  await page.getByLabel('Filter by question').selectOption({ label: 'What level are you studying at?' });
  await page.getByLabel('Answer', { exact: true }).selectOption({ label: 'Bachelor' });
  await page.locator('.note', { hasText: 'responses match.' }).waitFor();
  await page.getByLabel('Match').selectOption('not');
  await page.locator('.note', { hasText: 'responses match.' }).waitFor();
  await page.getByLabel('Filter by question').selectOption('');
  await page.getByLabel('Search answers').fill('needle');
  await page.locator('.note', { hasText: 'Fewer than 5 responses match this filter' }).waitFor();
  await page.getByLabel('Search answers').fill('');
  await page.locator('.note', { hasText: 'Fewer than 5' }).waitFor({ state: 'detached' });
  await page.locator('.hint', { hasText: `Showing 100 of ${total}.` }).waitFor();
  await button(page, 'Show more').click();
  assert.equal(await page.locator('table.t tbody tr').count(), total);

  // Exports
  const csv = await download(page, () => button(page, 'Download CSV').click());
  assert.equal(csv.name, 'case-study-responses.csv');
  assert.equal(csv.body.trim().split('\r\n').length, total + 1);
  const json = await download(page, () => button(page, 'Download JSON').click());
  assert.equal(JSON.parse(json.body).responses.length, total);
  await page.locator('details summary', { hasText: 'Follow-up emails' }).click();
  const emails = await download(page, () => button(page, 'Download emails').click());
  assert.match(emails.body, /^email\r\n/);

  // Delete a follow-up, one response, then all
  const fu = (await sb(`follow_ups?form_id=eq.${cs.id}&select=id`)).length;
  await button(page.locator('details[open] .texts'), 'Remove').first().click();
  await page.locator('details summary', { hasText: `Follow-up emails (${fu - 1})` }).waitFor();
  await page.locator('table.t tbody tr').first().getByRole('button', { name: 'Delete' }).click();
  await button(page.locator('dialog'), 'Delete').click();
  await seeToast(page, 'Deleted');
  await firstStat(page, total - 1);
  await button(page, 'Delete all').click();
  await button(page.locator('dialog'), 'Delete all').click();
  await page.locator('.note', { hasText: 'No responses yet.' }).waitFor();
  assert.equal((await sb(`responses?form_id=eq.${cs.id}&select=id`)).length, 0);

  // Ranking, yes/no and numbers in a form with every type; a small group shows a warning
  const all = await formBySlug('e2e-all-types');
  await page.goto(`${BASE}/admin/#/f/${all.id}/results`);
  await page.locator('.q-sum h3', { hasText: 'Rank these' }).waitFor();
  assert.match(await page.locator('.q-sum', { hasText: 'Rank these' }).locator('.v').first().textContent(), /^avg #/);
  await page.getByLabel('Filter by question').selectOption({ label: 'Yes or no?' });
  await page.getByLabel('Answer', { exact: true }).selectOption('yes');
  await page.locator('.note', { hasText: 'Fewer than 5' }).waitFor();

  // Identified results: contact column, delete one, delete all
  const wl = await formBySlug('waitlist');
  await sb('identified_responses', { method: 'POST', body: [1, 2].map((i) => ({ id: crypto.randomUUID(), form_id: wl.id, version: 1, submitted_on: '2026-12-15', answers: { uni: `Uni ${i}` }, contact: { name: `P${i}`, email: `p${i}@uni.be` }, consented_at: '2026-12-15', retention_until: '2027-12-15' })) });
  await page.goto(`${BASE}/admin/#/f/${wl.id}/results`);
  await page.locator('table.t td', { hasText: 'P1 · p1@uni.be' }).waitFor();
  const idCsv = await download(page, () => button(page, 'Download CSV').click());
  assert.match(idCsv.body.split('\r\n')[0], /^week,name,email,/);
  await page.locator('table.t tbody tr').first().getByRole('button', { name: 'Delete' }).click();
  await button(page.locator('dialog'), 'Delete').click();
  await firstStat(page, 1);
  await button(page, 'Delete all').click();
  await button(page.locator('dialog'), 'Delete all').click();
  await page.locator('.note', { hasText: 'No responses yet.' }).waitFor();
  assert.equal((await sb(`identified_responses?form_id=eq.${wl.id}&select=id`)).length, 0);
  await close(s);
}

async function adminErrors(browser) {
  const s = await open(browser, { allow: [/status of (400|401|500)/, /ERR_FAILED|ERR_CONNECTION_REFUSED/] });
  const { page } = s;
  // Sign-in and link failures are shown under the form
  await page.route('**/supabase/auth/v1/**', (r) => r.fulfill({ status: 400, contentType: 'application/json', body: '{}' }));
  await page.goto(`${BASE}/admin/`);
  await page.locator('#em').fill('dev@localhost');
  await button(page, 'Sign in').click();
  await page.getByText('That email and password didn’t match.').waitFor();
  await button(page, 'Email me a link instead').click();
  await page.getByText('Couldn’t send a link. Check the address.').waitFor();
  await page.unroute('**/supabase/auth/v1/**');

  await signIn(page);
  const waitlist = card(page, 'waitlist');
  // A server error and a lost connection end in a toast
  await page.route('**/supabase/rest/v1/forms?id=eq.*', (r) => (r.request().method() === 'PATCH' ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"Request failed (500)"}' }) : r.continue()));
  await button(waitlist, 'Archive').click();
  await seeToast(page, 'Request failed (500)');
  await page.unroute('**/supabase/rest/v1/forms?id=eq.*');
  await page.route('**/supabase/**', (r) => r.abort('connectionrefused'));
  await button(waitlist, 'Archive').click();
  await seeToast(page, 'Couldn’t reach the server. Check your connection and try again.');
  await page.unroute('**/supabase/**');

  // A list that fails to load, a missing form, and a user who isn't an admin
  await page.route('**/supabase/rest/v1/forms?select=*', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"boom"}' }));
  await page.reload();
  await page.getByRole('heading', { name: 'Something went wrong' }).waitFor();
  await page.unroute('**/supabase/rest/v1/forms?select=*');
  await page.goto(`${BASE}/admin/#/f/00000000-0000-4000-8000-000000000000`);
  await page.getByText('Form not found.').waitFor();
  await page.route('**/supabase/rest/v1/admins?*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto(`${BASE}/admin/#/`);
  await page.getByRole('heading', { name: 'Not an admin' }).waitFor();
  await page.unroute('**/supabase/rest/v1/admins?*');

  // An expired session: the refresh is tried once, then it's back to sign-in
  await page.reload();
  await page.locator('article.card').first().waitFor();
  await page.route('**/supabase/rest/v1/forms?id=eq.*', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: '{}' }));
  await page.route('**/supabase/auth/v1/token?grant_type=refresh_token', (r) => r.fulfill({ status: 400, contentType: 'application/json', body: '{}' }));
  await button(waitlist, 'Archive').click();
  await seeToast(page, 'Please sign in again.');
  await page.locator('#em').waitFor();
  await page.unrouteAll();

  // Signing in through the emailed link puts the session in the URL fragment (only after this browser asked for a link)
  await page.locator('#em').fill('dev@localhost');
  await button(page, 'Email me a link instead').click();
  await page.getByText('Check your email and open the link on this device.').waitFor();
  await page.goto(`${BASE}/admin/#access_token=dev-admin-token&refresh_token=dev-refresh&type=magiclink`);
  await page.getByRole('heading', { name: 'Your forms' }).waitFor();
  assert.equal(page.url(), `${BASE}/admin/#/`);
  await close(s);
}

// ── V8 coverage to LCOV ─────────────────────────────────────────────────────────────────
function repoPath(url) {
  const { pathname } = new URL(url);
  const map = [[/^\/admin\/([\w-]+\.js)$/, 'admin/'], [/^\/forms\/([\w-]+\.js)$/, 'docs/forms/'], [/^\/f\/([\w-]+\.js)$/, 'docs/f/']];
  for (const [re, dir] of map) { const m = re.exec(pathname); if (m) return dir + m[1]; }
  return null;
}

// Count per character: outer ranges first, so a nested range (such as a block that never ran) overrides its parent.
function charCounts(entry) {
  const counts = new Int32Array(entry.source.length);
  const ranges = entry.functions.flatMap((f) => f.ranges).sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset));
  for (const r of ranges) counts.fill(r.count, r.startOffset, Math.min(r.endOffset, counts.length));
  return counts;
}

// Lines that hold code: blank lines and comment-only lines are not counted.
function codeLines(source) {
  const out = [];
  let inBlock = false, offset = 0;
  for (const [i, line] of source.split('\n').entries()) {
    const t = line.trim();
    const code = t !== '' && !inBlock && !t.startsWith('//') && !t.startsWith('/*');
    if (inBlock && t.includes('*/')) inBlock = false;
    else if (!inBlock && t.startsWith('/*') && !t.includes('*/')) inBlock = true;
    if (code) out.push({ line: i + 1, start: offset, end: offset + line.length });
    offset += line.length + 1;
  }
  return out;
}

function lineHits(entry) {
  const counts = charCounts(entry), hits = new Map();
  for (const { line, start, end } of codeLines(entry.source)) {
    let max = 0;
    for (let i = start; i < end; i++) if (!/\s/.test(entry.source[i])) max = Math.max(max, counts[i]);
    hits.set(line, max);
  }
  return hits;
}

function toLcov(entries) {
  const files = new Map();
  for (const entry of entries) {
    const file = repoPath(entry.url);
    if (!file) continue;
    if (entry.source !== fs.readFileSync(path.join(ROOT, file), 'utf8')) throw new Error(`${file}: the served source differs from the file`);
    const merged = files.get(file) || new Map();
    for (const [line, n] of lineHits(entry)) merged.set(line, (merged.get(line) || 0) + n);
    files.set(file, merged);
  }
  let out = '';
  const summary = [];
  for (const file of [...files.keys()].sort((a, b) => a.localeCompare(b))) {
    const lines = [...files.get(file)].sort((a, b) => a[0] - b[0]);
    const hit = lines.filter(([, n]) => n > 0).length;
    out += `TN:\nSF:${file}\n${lines.map(([l, n]) => `DA:${l},${n}`).join('\n')}\nLF:${lines.length}\nLH:${hit}\nend_of_record\n`;
    summary.push(`${file.padEnd(24)} ${((hit / lines.length) * 100).toFixed(1).padStart(6)}%  (${hit}/${lines.length} lines)`);
  }
  return { out, summary };
}

// ── Run ─────────────────────────────────────────────────────────────────────────────────
const STEPS = [
  ['public: deletion page, unknown form, load failure', publicMissingAndDelete],
  ['public: every block type, validation, resume', publicAllTypes],
  ['public: one question per step, send failures', publicStepsAndErrors],
  ['public: follow-up email after sending', publicFollowUp],
  ['public: identified form, deletion code', publicIdentifiedAndDelete],
  ['public: branching and a closed form', publicClosed],
  ['admin: sign-in, forms list, new form', adminLoginAndList],
  ['admin: editor, settings, publish, share', adminEditor],
  ['admin: results, filters, exports, deletion', adminResults],
  ['admin: error handling and sign-in paths', adminErrors],
];

const { child, base } = await startServer();
BASE = base;
let browser;
try {
  await seed();
  browser = await chromium.launch();
  for (const [name, run] of STEPS) {
    const t0 = Date.now();
    await run(browser);
    console.log(`ok - ${name} (${Date.now() - t0} ms)`);
  }
  if (process.env.E2E_COVERAGE) {
    const { out, summary } = toLcov(coverage);
    fs.writeFileSync(path.resolve(ROOT, process.env.E2E_COVERAGE), out);
    console.log(`\nBrowser coverage (${process.env.E2E_COVERAGE}):\n${summary.join('\n')}`);
  }
  console.log(`\nAll ${STEPS.length} end-to-end steps passed.`);
} finally {
  await browser?.close();
  child.kill();
}
