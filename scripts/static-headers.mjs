// Reads the response headers the two static hosts add, so the dev server sends the same ones and the tests can
// check them: vercel.json ("headers", for docs/ on Vercel) and dist-admin/_headers (Cloudflare static assets,
// written by scripts/assemble-admin.sh). Only the pattern forms this repo uses are supported.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Vercel source -> RegExp: regex groups as written, `:name*` for any rest of the path, `:name` for one segment.
export function vercelSource(source) {
  const re = source.replace(/\/:(\w+)\*/g, '(?:/.*)?').replace(/:(\w+)/g, '[^/]+');
  return new RegExp(`^${re}$`);
}

export function loadVercel(file = path.join(root, 'vercel.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).headers.map((r) => ({ source: r.source, re: vercelSource(r.source), headers: r.headers }));
}

// Every rule that matches applies, a later one winning for the same header (Vercel's order).
export function vercelHeaders(pathname, rules = loadVercel()) {
  const out = {};
  for (const r of rules) if (r.re.test(pathname)) for (const { key, value } of r.headers) out[key.toLowerCase()] = value;
  return out;
}

// _headers: a path line (`/*` splat allowed), then indented `Name: value` lines.
export function loadAdmin(file = path.join(root, 'dist-admin/_headers')) {
  const rules = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { rules.push({ source: line.trim(), re: new RegExp(`^${line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`), headers: [] }); continue; }
    const i = line.indexOf(':');
    rules.at(-1).headers.push({ key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() });
  }
  return rules;
}
export const adminHeaders = (pathname, rules = loadAdmin()) => vercelHeaders(pathname, rules);
