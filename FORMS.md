# CalmForms: the CalmCampus forms platform

A custom form builder and public form pages in the CalmCampus design system, running on cc.braunf.com. Built instead of Tally or Google Forms so that the look, the privacy promise and the wellness-specific question types are ours. The first form to run on it is an anonymous demand case study (template `case-study`).

## How it fits together

```
 respondent ──► cc.braunf.com/f/<slug>   static shell (Vercel) served via the Worker route
            ──► cc.braunf.com/api/*      Cloudflare Worker: validates, spam-checks, stores
                                              │  service key, server to server
                                              ▼
                                         Supabase Postgres (EU region), RLS on every table

 admin     ──► ccadmin.braunf.com       static admin site (Cloudflare), email + password sign-in
            ──► Supabase directly         RLS lets only users in `admins` read or write anything
```

| Part | Where | Notes |
|---|---|---|
| Design tokens | `docs/tokens.css` | Shared by the site, the forms and the admin. Dark values live in `docs/forms/forms.css`. |
| Form logic | `docs/forms/core.js` | Document model, show-if logic, validation, summaries, CSV. Pure functions, used by the browser **and** the Worker, so the server enforces what the respondent sees. |
| Renderer | `docs/forms/render.js` | The whole respondent flow, and the admin's live preview. DOM built with `textContent` only. |
| Public page | `docs/f/` | `/f/<slug>`; strict CSP (`'self'` only). |
| Templates | `docs/forms/templates.js` | Case study, student stress 2026 (with university, non-students exit after question 1), waitlist, pilot intake, quick feedback. |
| Ingest Worker | `worker/` | `/api/*`: challenge, submit, reach, follow-up, delete. |
| Database | `supabase/migrations/` | Tables, RLS, the respondent functions. Tests in `supabase/tests/`. |
| Admin | `admin/` | Builder, settings, sharing, results. Assembled for deployment by `scripts/assemble-admin.sh`. |

## Privacy model, and how it is enforced

**Anonymous (default).** There is no account, cookie, local ID, IP, user agent or fingerprint stored with an answer.

- Respondents never call Supabase. They call the Worker, which stores only the cleaned answers. Supabase sees the Worker's address, not the respondent's. The Worker does not log requests (`observability` is off) and passes no client headers on.
- An answer row is `id` (random uuid), `form_id`, `version`, `week` (the Monday of the ISO week) and `answers`. No `created_at`, no serial id, nothing about insert order. Tables and exports are shuffled. The database tests assert this column list.
- Drop-off uses plain per-page counters (`page_reach`) with no id.
- A waitlist or follow-up email on an anonymous form is a **separate request into a separate table** (`follow_ups`), week-rounded, with no id shared with any answer. The form says so.
- Answers on the device while filling in are `localStorage` only, cleared on send. "Remember it was answered" is a flag on the device and is not enforced by the server; that is the price of anonymity.
- Insertion order is a side channel (Postgres keeps physical row order and a per-transaction `xmin`), so an hourly job (`reshuffle_anonymous`) rewrites the anonymous tables in random order inside one transaction. The test asserts every row then shares one `xmin`. What remains: someone watching the database live between two runs, and a backup taken between runs. Supabase's own API logs time-stamp calls but, because respondents go through the Worker, they hold no respondent IP.
- The admin never shows a breakdown or filter result of fewer than 5 responses (`MIN_GROUP` in `core.js`).

**Identified.** For forms where you must know who answered. It collects only the fields the form asks for, with a consent checkbox, a per-form retention period (the hourly job deletes expired rows) and a deletion code the respondent can use at `cc.braunf.com/f/`. Only a hash of the code is stored.

**Spam without CAPTCHA.** A signed, expiring challenge from the Worker, a small proof-of-work solved in the browser (`docs/forms/pow.js`), a minimum fill time, a honeypot field, and optional Cloudflare rate limiting. Nothing identifying is stored with the answer. The replay guard is in-memory per Worker instance: it is best effort, which is fine for spam, and not a security boundary.

**Honest limits, also stated to respondents.** The network provider in front of the Worker (Cloudflare) sees the IP address while delivering a request; we do not store it. In anonymous forms, free text can identify someone, so the form warns respondents and the admin warns when there are few responses. Anonymous answers cannot be deleted by respondents, because nobody can tell which are theirs.

Surveys differ from the app: the CalmCampus app keeps its data on the phone, but a form has to send answers to a server. The privacy notice on every form says so plainly.

**Crisis wording** is Belgian by default (the same helplines as the app: Tele-Onthaal 106, Zelfmoordlijn 1813, 112). For a form aimed at another country, such as the Netherlands later, set “Custom crisis wording” in the form's Settings instead of changing the default.

## Data model

- `forms`: slug, title, `status` (draft, published, closed, archived), `privacy_mode`, `draft` (the editable document), `settings`, `current_version`.
- `form_versions`: a frozen copy per publish. Editing a live form never corrupts earlier answers, and results can be read per version.
- Document: `{ pages: [{ id, title, blocks: [{ id, type, label, help, required, options, other, min, max, minLabel, maxLabel, maxLength, show_if }] }] }`. `show_if` is `{ all | any: [{ q, op, value }] }` over earlier questions. `{{blockId}}` in text pipes an earlier answer in.
- Question types: short and long text, email, number, date, single and multiple choice, dropdown, ranking, yes/no, rating, number scale, mood/energy slider, illustrated scale, “How’s your week been?”, plus text, image and divider blocks.
- Themes are not data. There is one theme, the CalmCampus design system, with two safe options (accent sage or terracotta, cover circles) and light/dark by system setting.
- Not built yet: matrix questions, file upload (deliberately skipped: it adds storage, malware and EXIF risk for little gain on anonymous forms), per-block validation patterns, email or webhook notification, linking forms to pilots.

## Local development (no accounts, no Docker)

```bash
node scripts/dev-server.mjs          # http://localhost:3400 , admin at /admin/ , sign in with any email and password
node scripts/seed-dev.mjs            # publishes the four templates: /f/case-study, /f/waitlist, ...
node --test tests/*.test.mjs         # core, proof-of-work and Worker tests
bash supabase/tests/run.sh           # migration, RLS and anonymity tests (needs PostgreSQL 14+ binaries)
python3 scripts/check-site.py        # links resolve, nothing loads from third parties
```

The dev server serves the site, the admin, the real Worker code and an in-memory stand-in for Supabase (`scripts/fake-supabase.mjs`). Data is lost when it stops.

## Going live

None of this is automated, because it creates accounts and changes DNS. Do these once.

1. **Supabase** (EU region: Frankfurt or Ireland). Create a project, then run `supabase/migrations/*.sql` (SQL editor, or `supabase db push`).
   - Authentication: turn **off** “Allow new users to sign up” and keep the Email provider on. Supabase's default email sender is fine: sign-in is email + password, with an emailed link as a fallback (no custom template needed).
   - URL Configuration: set the Site URL to your admin address (needed only for the emailed-link fallback).
   - Create your admin user (Authentication → Users → Add user), then in the SQL editor: `insert into public.admins (user_id) select id from auth.users where email = 'you@example.com';`
2. **Admin config.** Put the project URL and the **anon** key in `admin/config.js` (both are public by design; RLS protects the data). Never put the service key anywhere in the repo.
3. **Worker.** In `worker/`: `npx wrangler secret put SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `CHALLENGE_SECRET` (a long random string), then `npx wrangler deploy` (the routes for `/api/*`, `/f/*`, `/forms/*` and `/tokens.css` are already in `wrangler.toml`; they take effect once the `cc` DNS record is proxied). This needs braunf.com on Cloudflare with the `cc` record proxied. *(DNS change: yours to make.)*
4. **Admin hosting.** `bash scripts/deploy-admin.sh` assembles the admin and deploys it as a small static Cloudflare site (`calmweb-admin`, config in `admin/wrangler.toml`), at its own address on workers.dev. The admin runs at `https://ccadmin.braunf.com` (added in the Cloudflare dashboard: the site → Domains → Add Domain). Names go one level under braunf.com because the free certificate covers `*.braunf.com` but not deeper names. *(DNS change: yours to make.)* Optionally put Cloudflare Access in front as a second lock. Re-run the script after changing anything under `admin/` or the shared form files.
5. **Create the first form.** Sign in at ccadmin.braunf.com, New form, “Student stress & support: demand case study”, review the words, Settings → check the privacy notice, Publish. The link is `https://cc.braunf.com/f/case-study`.

The public files are now served by Vercel behind the Worker (see "Running it").

## Moving to form.calmcampus.app and admin.calmcampus.app

Today the forms run at `cc.braunf.com/f/<slug>` (public files from CalmWeb's GitHub Pages copy of `docs/f/`, `docs/forms/`, `docs/tokens.css`, plus the Worker routes) and the admin at `ccadmin.braunf.com`. This repo is now the source; CalmWeb keeps frozen copies of the public form files, checked against this repo by its Source sync workflow, so the old links keep working.

Status (27 Nov 2026): done. Forms are live at form.calmcampus.app (Worker deployed with the new routes), the admin at admin.calmcampus.app (deployed with `publicOrigin` = form.calmcampus.app), and cc.braunf.com/f/ and ccadmin.braunf.com still work.

1. DNS (calmcampus.app zone): `form` CNAME `calmcampus-fv.github.io`. Start DNS only (grey cloud).
2. GitHub: CalmForms Settings > Pages > Custom domain `form.calmcampus.app`; wait for the certificate, tick Enforce HTTPS.
3. Cloudflare: switch the `form` record to Proxied (SSL/TLS mode Full (strict)) and `cd worker && npx wrangler deploy` (the `form.calmcampus.app` routes are in `worker/wrangler.toml`). Keep the `cc.braunf.com` routes.
4. Admin: in the `calmweb-admin` Worker, Settings > Domains & Routes > Add custom domain `admin.calmcampus.app` (keep `ccadmin.braunf.com`). Set `publicOrigin` in `admin/config.js` to `https://form.calmcampus.app` and run `bash scripts/deploy-admin.sh`, so new share links use the new address.
5. Supabase: Authentication > URL Configuration: Site URL `https://admin.calmcampus.app`, and keep `https://ccadmin.braunf.com` in Redirect URLs (the emailed sign-in link goes to the Site URL).
6. If Cloudflare Access is ever put in front of the admin, add `admin.calmcampus.app` to the same Access application.

Old links: `cc.braunf.com/f/<slug>` keeps working through the existing Worker routes and CalmWeb's copies. If cc.braunf.com later redirects to calmcampus.app, exclude `/api/*` from that redirect (a redirect breaks form submissions in flight) and send `/f/*` to `form.calmcampus.app/f/*`.

## Running it

- **Where things live.** Code: this repo (CalmCampus-FV/CalmForms); CalmWeb serves frozen copies of `docs/f/`, `docs/forms/` and `docs/tokens.css` until the cutover. Supabase project in Frankfurt (data). Cloudflare Worker `calmweb-forms` on `form.calmcampus.app/*` and `cc.braunf.com/api/*`, `/f/*`, `/forms/*`, `/tokens.css`: it answers `/api/*` and fetches every other path from `ORIGIN` (`https://calmforms.vercel.app`, set in `worker/wrangler.toml`). Cloudflare static site `calmweb-admin` at `admin.calmcampus.app` and `ccadmin.braunf.com`. The public form files are built and served by Vercel from `main` (`docs/`, `vercel.json`).
- **Shipping a change.** Public form files: merge to `main` (Vercel deploys; a failing `scripts/check-site.py` stops the deploy). Admin or shared form files: `bash scripts/deploy-admin.sh`. Worker: `cd worker && npx wrangler deploy`. Database changes: add a new migration file, never edit one that has already run.
- **Settings only apply when you publish.** The response limit, the dates and the privacy-notice wording are part of a form's published version.
- **Dates.** Leave Opens and Closes empty unless you mean them; the admin refuses to publish a closing time in the past.
- **Cloudflare cache.** Set the zone's Browser Cache TTL to “Respect Existing Headers”, otherwise browsers may keep the form's files for 4 hours after an update.
- **Security headers.** The public site's come from `vercel.json` (strict CSP, no framing, HSTS, nosniff, no referrer; form pages under `/f/` keep the same CSP but may be embedded by any site). The Worker strips Vercel's `Access-Control-Allow-Origin: *`, sends its own headers on `/api/*`, refuses POSTs from other origins and anything that isn't JSON. The admin's are in `scripts/assemble-admin.sh` (`_headers`), and only go live with `bash scripts/deploy-admin.sh`.
- **Keys.** The Supabase secret key lives only in the Worker's secrets. To rotate it, create a new key in Supabase, `npx wrangler secret put SUPABASE_SERVICE_KEY`, then delete the old one.
- **Backups.** Download the CSV from Results every few days. The free Supabase plan pauses a project after a week without activity; unpause it in the dashboard if that happens.
- **Leaving a group out of the results.** A form can hide later questions for some answers (for example non-students leave after question 1), but a submission is still stored. In Results, choose the question under “Filter by answer…”, switch “is” to “is not” and pick the answer to leave out: the counts, charts and table then exclude that group. The CSV and JSON downloads always contain every response, so drop those rows in the spreadsheet.
- **Not built yet.** Matrix questions, notifications, linking forms to pilots, a retention period for follow-up emails.
