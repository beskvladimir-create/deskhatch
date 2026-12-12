// Talking to a shelf from the CLI and the MCP server.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeZip, readZip, safeRelPath } = require('./zip');

const HOME = process.env.DESKHATCH_HOME || path.join(os.homedir(), '.deskhatch');
const SAVED = path.join(HOME, 'shelf.json');
const MAX_DOWNLOAD = 200 * 1024 * 1024;

function isLocalHost(h) {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
}

/// A shelf URL must be https, except on this machine.
function checkShelfUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (_) { throw new Error(`not a URL: ${raw}`); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalHost(u.hostname))) {
    throw new Error('the shelf must be reached over https (plain http only for localhost)');
  }
  return u.origin;
}

function saved() {
  try { return JSON.parse(fs.readFileSync(SAVED, 'utf8')); } catch (_) { return {}; }
}

function saveLogin(url, token) {
  const origin = checkShelfUrl(url);
  if (!/^dhs_[A-Za-z0-9_-]{20,96}$/.test(token)) throw new Error('that does not look like a shelf token (dhs_…)');
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(SAVED, JSON.stringify({ url: origin, token }, null, 2), { mode: 0o600 });
  fs.chmodSync(SAVED, 0o600);
  return origin;
}

/// Shelf URL and token: flags, then environment, then `deskhatch shelf login`.
function target(flagUrl) {
  const s = saved();
  const url = flagUrl || process.env.DESKHATCH_SHELF_URL || s.url;
  if (!url) throw new Error('no shelf given: pass --shelf <url>, set DESKHATCH_SHELF_URL, or run "deskhatch shelf login <url>"');
  const origin = checkShelfUrl(url);
  let token = process.env.DESKHATCH_SHELF_TOKEN || null;
  if (!token && s.url === origin) token = s.token;
  return { origin, token };
}

async function call(t, method, p, { body, headers = {}, query } = {}) {
  const url = new URL(p, t.origin);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const h = { ...headers };
  if (t.token) h.authorization = `Bearer ${t.token}`;
  if (body && !Buffer.isBuffer(body)) { h['content-type'] = 'application/json'; body = JSON.stringify(body); }
  if (Buffer.isBuffer(body)) h['content-type'] = h['content-type'] || 'application/octet-stream';
  const res = await fetch(url, { method, headers: h, body, redirect: 'error', signal: AbortSignal.timeout(10 * 60 * 1000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `the shelf answered ${res.status}`);
  return data;
}

/// Zip an app folder. Links are skipped, as the runtime skips them on unpack.
function packFolder(dir) {
  const root = path.resolve(dir);
  if (!fs.existsSync(path.join(root, 'app.json'))) throw new Error(`${dir} has no app.json`);
  const entries = [];
  let total = 0;
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      if (name === '.DS_Store' || name === '.git') continue;
      const full = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full, r);
      else if (st.isFile()) {
        if (!safeRelPath(r)) throw new Error(`cannot package ${r}`);
        total += st.size;
        if (total > MAX_DOWNLOAD || entries.length >= 5000) throw new Error('the folder is larger than a package may be (200 MB, 5000 files)');
        entries.push([r, fs.readFileSync(full)]);
      }
    }
  };
  walk(root, '');
  return writeZip(entries);
}

/// What to upload for a path: a .hatch or .html as it is, a folder zipped.
function payloadFor(p, { filesOnly = false } = {}) {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) throw new Error(`${p} is a link; give the file itself`);
  if (st.isDirectory()) {
    if (filesOnly) throw new Error(`${p} is a folder; give an .html or .hatch file`);
    return packFolder(p);
  }
  if (!st.isFile()) throw new Error(`${p} is not a file`);
  if (!/\.(html?|hatch)$/i.test(p)) throw new Error('publish an .html page, a .hatch package or an app folder');
  if (st.size > 64 * 1024 * 1024) throw new Error(`${p} is larger than 64 MB`);
  return fs.readFileSync(p);
}

async function publish(t, buf, opts = {}) {
  if (!t.token) throw new Error('no token for this shelf: run "deskhatch shelf login <url>" or set DESKHATCH_SHELF_TOKEN');
  return call(t, 'POST', '/api/apps', {
    body: buf,
    query: { slug: opts.slug, name: opts.name, tags: opts.tags, visibility: opts.visibility, notes: opts.notes, description: opts.description },
  });
}

/// Download a package from a shelf link into a temporary .hatch file. No redirects are
/// followed, the size is capped, and the result must be a valid package.
async function downloadPackage(link) {
  const u = new URL(link);
  checkShelfUrl(u.origin);
  if (!/^\/d\/[^/]+\/[a-z0-9-]+\.hatch$/.test(u.pathname)) throw new Error('not a shelf download link');
  const res = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!res.ok) throw new Error(res.status === 404 ? 'the link has expired; get a new one from the shelf' : `the shelf answered ${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_DOWNLOAD) throw new Error('the package is larger than 200 MB');
  const chunks = [];
  let got = 0;
  for await (const c of res.body) {
    got += c.length;
    if (got > MAX_DOWNLOAD) throw new Error('the package is larger than 200 MB');
    chunks.push(Buffer.from(c));
  }
  const buf = Buffer.concat(chunks);
  readZip(buf); // refuse anything ambiguous before the runtime sees it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskhatch-shelf-'));
  const file = path.join(dir, path.basename(u.pathname));
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return file;
}

module.exports = { target, call, publish, payloadFor, packFolder, downloadPackage, saveLogin, checkShelfUrl, readZip };
