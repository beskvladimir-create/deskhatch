// deskhatch shelf server. Two listeners: the UI/API origin and the content origin.
// Architecture and threat model: docs/shelf.md.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { Store } = require('./store');
const { readZip, writeZip, ZipError } = require('./zip');
const M = require('./manifest');
const { remix } = require('./remix');

const UI_DIR = path.join(__dirname, 'ui');
const TICKET_TTL = 3600 * 1000;
const JSON_LIMIT = 1024 * 1024;
const own = (o, k) => Object.hasOwn(o, k);

const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
};
const mimeOf = (p) => MIME[(p.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

function createShelf(opts = {}) {
  const host = opts.host || '127.0.0.1';
  const port = opts.port ?? 8787;
  const contentPort = opts.contentPort ?? (port === 0 ? 0 : port + 1);
  const cfg = {
    allowPublic: !!opts.allowPublic,
    maxBody: opts.maxBody || 64 * 1024 * 1024,
    llm: opts.llm && opts.llm.endpoint && opts.llm.model ? opts.llm : null,
    trustProxy: !!opts.trustProxy,
  };
  const store = opts.store || new Store(opts.data || './shelf-data');
  let uiUrl = opts.url ? new URL(opts.url) : null;
  let contentUrl = opts.contentUrl ? new URL(opts.contentUrl) : null;

  const failedLogins = new Map(); // address -> [timestamps]
  const remixes = new Map(); // user -> [timestamps]
  const recent = (map, key, windowMs) => {
    const now = Date.now();
    if (map.size > 10000) {
      for (const [k, v] of map) if (!v.length || now - v[v.length - 1] >= windowMs) map.delete(k);
      if (map.size > 10000) map.clear();
    }
    const list = (map.get(key) || []).filter((t) => now - t < windowMs);
    map.set(key, list);
    return list;
  };

  const uiOrigin = () => uiUrl.origin;
  const contentOrigin = () => contentUrl.origin;
  const secureCookies = () => uiUrl.protocol === 'https:';

  // --- capabilities -----------------------------------------------------------------------

  const sign = (kind, versionId, exp) =>
    crypto.createHmac('sha256', store.secret).update(`${kind}|${versionId}|${exp}`).digest('base64url').slice(0, 32);

  function ticket(kind, versionId) {
    const exp = Date.now() + TICKET_TTL;
    return `${versionId}.${exp}.${sign(kind, versionId, exp)}`;
  }

  function checkTicket(kind, t) {
    const m = /^([0-9a-f]{24})\.([0-9]{13})\.([A-Za-z0-9_-]{32})$/.exec(t || '');
    if (!m) return null;
    const [, vid, exp, sig] = m;
    if (Number(exp) < Date.now()) return null;
    const want = Buffer.from(sign(kind, vid, exp));
    if (!crypto.timingSafeEqual(want, Buffer.from(sig))) return null;
    return findVersion(vid);
  }

  function findVersion(vid) {
    for (const app of Object.values(store.db.apps)) {
      const v = app.versions.find((x) => x.id === vid);
      if (v) return { app, v };
    }
    return null;
  }

  // --- access -----------------------------------------------------------------------------

  const getApp = (slug) => (M.validId(slug) && own(store.db.apps, slug) ? store.db.apps[slug] : null);
  const isAdmin = (u) => !!u && u.role === 'admin';
  function canSee(u, app) {
    if (app.visibility === 'public') return cfg.allowPublic || !!u;
    if (app.visibility === 'team') return !!u;
    return !!u && (app.owner === u.name || isAdmin(u));
  }
  const canEdit = (u, app) => !!u && (app.owner === u.name || isAdmin(u));

  function cookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }

  function auth(req) {
    const h = String(req.headers.authorization || '');
    if (h.startsWith('Bearer ')) {
      const u = store.userByToken(h.slice(7).trim());
      if (!u) throw new HttpError(401, 'unknown token');
      return { user: u, via: 'token' };
    }
    const sid = cookies(req).dhs_session;
    if (sid) {
      const u = store.userBySession(sid);
      if (u) return { user: u, via: 'cookie' };
    }
    return { user: null, via: null };
  }

  // A state-changing request that relies on the cookie must come from our own UI.
  function guardCsrf(req, via) {
    if (via !== 'cookie' && via !== 'login') return;
    if (req.headers['x-shelf'] !== '1' || req.headers.origin !== uiOrigin()) {
      throw new HttpError(403, 'cross-site request refused');
    }
  }

  // Behind a proxy (--trust-proxy) the client is the last address the proxy added; anything
  // to the left of it was sent by the client and proves nothing.
  const address = (req) => {
    let a = req.socket.remoteAddress || '?';
    if (cfg.trustProxy) {
      const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
      if (hops.length) a = hops[hops.length - 1];
    }
    return a.slice(0, 64);
  };

  // --- bodies -----------------------------------------------------------------------------

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > limit) { req.resume(); return reject(new HttpError(413, 'request body too large')); }
      const chunks = [];
      let got = 0;
      req.on('data', (c) => {
        got += c.length;
        if (got > limit) { reject(new HttpError(413, 'request body too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async function readJson(req) {
    const b = await readBody(req, JSON_LIMIT);
    if (!b.length) return {};
    try {
      const v = JSON.parse(b.toString('utf8'));
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
      return v;
    } catch (_) {
      throw new HttpError(400, 'expected a JSON object');
    }
  }

  // --- responses --------------------------------------------------------------------------

  const COMMON = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
  };

  function uiHeaders() {
    return {
      ...COMMON,
      'content-security-policy': [
        "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
        "connect-src 'self'", `frame-src ${contentOrigin()}`, "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
      ].join('; '),
      'x-frame-options': 'DENY',
      'cross-origin-resource-policy': 'same-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    };
  }

  function send(res, status, body, headers = {}) {
    if (res.headersSent) return;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    res.writeHead(status, { 'content-length': buf.length, ...headers });
    res.end(res.req.method === 'HEAD' ? undefined : buf);
  }
  const json = (res, status, obj, extra = {}) =>
    send(res, status, JSON.stringify(obj), { ...uiHeaders(), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });

  // --- views of apps ----------------------------------------------------------------------

  const current = (app) => app.versions.find((v) => v.id === app.current) || app.versions[app.versions.length - 1];

  function summary(app) {
    const v = current(app);
    return {
      slug: app.slug, name: app.name, description: app.description || '', tags: app.tags, owner: app.owner,
      visibility: app.visibility, pinned: !!app.pinned, tier: v.manifest.permissions, version: v.n,
      versions: app.versions.length, updated: app.updated, created: app.created, counts: app.counts,
      parent: app.parent || null,
    };
  }

  function detail(app, u) {
    return {
      ...summary(app),
      canEdit: canEdit(u, app),
      asks: asks(current(app).manifest),
      history: app.versions.map((v) => ({
        n: v.n, at: v.at, by: v.by, notes: v.notes || '', tier: v.manifest.permissions,
        current: v.id === app.current, files: Object.keys(v.files).length,
      })).reverse(),
    };
  }

  // What installing this version would ask the runtime for; shown before install.
  function asks(m) {
    const out = [];
    if (m.permissions !== 'web') out.push(`permission tier: ${m.permissions}`);
    if (m.allowedHosts && m.allowedHosts.length) out.push(`network: ${m.allowedHosts.join(', ')}`);
    if (m.hotkeys && Object.keys(m.hotkeys).length) out.push(`global hotkeys: ${Object.values(m.hotkeys).join(', ')}`);
    if (m.llm && m.llm.endpoint) out.push(`model endpoint: ${m.llm.endpoint}`);
    return out;
  }

  // --- publishing -------------------------------------------------------------------------

  function cleanTags(raw) {
    const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
    const out = [];
    for (const t of list) {
      const s = String(t).trim().toLowerCase();
      if (!s) continue;
      if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(s)) throw new HttpError(400, `tag ${JSON.stringify(s)}: use a-z, 0-9 and -, up to 24 characters`);
      if (!out.includes(s)) out.push(s);
    }
    if (out.length > 8) throw new HttpError(400, 'at most 8 tags');
    return out;
  }

  function cleanText(v, what, max) {
    if (v === undefined || v === null) return undefined;
    const s = String(v).trim();
    if (M.hasControl(s) || [...s].length > max) throw new HttpError(400, `${what} must be one line of at most ${max} characters`);
    return s;
  }

  function cleanVisibility(v, fallback) {
    if (v === undefined || v === null || v === '' || v === fallback) return fallback;
    if (!['private', 'team', 'public'].includes(v)) throw new HttpError(400, 'visibility must be private, team or public');
    if (v === 'public' && !cfg.allowPublic) throw new HttpError(400, 'this shelf does not allow public apps (start it with --allow-public)');
    return v;
  }

  function freeSlug(base) {
    if (!own(store.db.apps, base)) return base;
    const stem = base.slice(0, 58).replace(/-+$/, '');
    for (let n = 2; n < 10000; n++) if (!own(store.db.apps, `${stem}-${n}`)) return `${stem}-${n}`;
    throw new HttpError(409, 'no free name');
  }

  /// Turn an upload (zip or HTML) into {manifest, files: Map}.
  function unpack(buf, nameHint) {
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
      let files;
      try { files = readZip(buf); } catch (e) { throw new HttpError(400, e instanceof ZipError ? e.message : 'not a valid package'); }
      if (!files.has('app.json')) throw new HttpError(400, 'the package has no app.json');
      let raw;
      try { raw = JSON.parse(files.get('app.json').toString('utf8')); } catch (_) { throw new HttpError(400, 'app.json is not valid JSON'); }
      let m;
      try { m = M.validate(raw, files); } catch (e) { throw new HttpError(400, e.message); }
      return { manifest: m, files, fromHtml: false };
    }
    const html = buf.toString('utf8');
    if (!/<\s*(!doctype\s+html|html|head|body|script|div|title)/i.test(html.slice(0, 65536))) {
      throw new HttpError(400, 'upload a .hatch package or an HTML page');
    }
    const name = nameHint || M.htmlTitle(html) || 'App';
    const m = M.forHtml(name);
    return { manifest: m, files: new Map([['index.html', buf]]), fromHtml: true };
  }

  function addVersion(app, manifest, files, by, notes, parent) {
    const m = { ...manifest, id: app.slug };
    const stored = {};
    for (const [p, data] of files) {
      if (p === 'app.json') continue;
      stored[p] = { sha: store.putBlob(data), size: data.length };
    }
    const mjson = Buffer.from(JSON.stringify(m, null, 2));
    stored['app.json'] = { sha: store.putBlob(mjson), size: mjson.length };
    const v = {
      id: crypto.randomBytes(12).toString('hex'), n: app.versions.length ? app.versions[app.versions.length - 1].n + 1 : 1,
      at: new Date().toISOString(), by, notes: notes || '', manifest: m, files: stored,
    };
    if (parent) v.parent = parent;
    app.versions.push(v);
    app.current = v.id;
    app.name = m.name;
    app.description = m.description || app.description || '';
    app.updated = v.at;
    return v;
  }

  function publish(u, buf, q) {
    const name = cleanText(q.name, 'name', 64);
    const { manifest, files, fromHtml } = unpack(buf, name);
    if (name && !fromHtml) manifest.name = M.cleanName(name);
    const desc = cleanText(q.description, 'description', 500);
    if (desc !== undefined) manifest.description = desc;
    const notes = cleanText(q.notes, 'notes', 500);
    const tags = q.tags !== undefined ? cleanTags(q.tags) : undefined;
    let slug = q.slug ? String(q.slug) : null;
    if (slug && !M.validId(slug)) throw new HttpError(400, 'slug must be 1-64 characters of a-z, 0-9 and -');
    if (!slug) slug = fromHtml ? freeSlug(manifest.id) : manifest.id;
    let app = getApp(slug);
    if (app) {
      if (!canEdit(u, app)) throw new HttpError(409, `the slug "${slug}" is not available; publish with another slug`);
      if (q.visibility) app.visibility = cleanVisibility(q.visibility, app.visibility);
      if (tags) app.tags = tags;
    } else {
      const now = new Date().toISOString();
      app = {
        slug, owner: u.name, visibility: cleanVisibility(q.visibility, q.defaultVisibility || 'team'), tags: tags || [],
        pinned: false, created: now, updated: now, versions: [], current: null, counts: { views: 0, installs: 0, remixes: 0 },
      };
      store.db.apps[slug] = app;
    }
    const v = addVersion(app, manifest, files, u.name, notes, q.parent);
    if (q.parent) app.parent = q.parent;
    store.save();
    return { app, v };
  }

  // Built once per version and kept on disk: versions never change.
  function packageOf(v) {
    const p = store.packagePath(v.id);
    if (fs.existsSync(p)) return p;
    const entries = Object.keys(v.files).sort().map((f) => [f, store.getBlob(v.files[f].sha)]);
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, writeZip(entries), { mode: 0o600 });
    fs.renameSync(tmp, p);
    return p;
  }

  // --- UI/API server ----------------------------------------------------------------------

  async function handleUi(req, res) {
    if (req.headers.host !== uiUrl.host) return send(res, 421, 'wrong host', COMMON);
    const url = new URL(req.url, uiOrigin());
    const p = url.pathname;
    const method = req.method;

    // Static UI.
    if ((method === 'GET' || method === 'HEAD') && !p.startsWith('/api/') && !p.startsWith('/d/')) {
      const files = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/favicon.svg': 'favicon.svg' };
      if (!own(files, p)) return send(res, 404, 'not found', uiHeaders());
      const f = files[p];
      return send(res, 200, fs.readFileSync(path.join(UI_DIR, f)), { ...uiHeaders(), 'content-type': mimeOf(f), 'cache-control': 'no-cache' });
    }

    // Package download through a signed link: /d/<ticket>/<slug>.hatch
    if ((method === 'GET' || method === 'HEAD') && p.startsWith('/d/')) {
      const m = /^\/d\/([^/]+)\/([a-z0-9-]+)\.hatch$/.exec(p);
      const hit = m && checkTicket('download', m[1]);
      if (!hit) return send(res, 404, 'this link has expired; open the app on the shelf for a new one', uiHeaders());
      const headers = {
        ...uiHeaders(), 'content-type': 'application/x-deskhatch', 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="${hit.app.slug}.hatch"`,
      };
      if (method === 'HEAD') { res.writeHead(200, headers); return res.end(); }
      const file = packageOf(hit.v);
      hit.app.counts.installs++;
      store.saveSoon();
      res.writeHead(200, { ...headers, 'content-length': fs.statSync(file).size });
      return fs.createReadStream(file).pipe(res);
    }

    const { user, via } = auth(req);
    const mutating = method !== 'GET' && method !== 'HEAD';
    if (mutating) guardCsrf(req, via);
    const parts = p.split('/').filter(Boolean); // ["api", ...]

    if (p === '/api/config' && method === 'GET') {
      return json(res, 200, {
        user: user ? { name: user.name, role: user.role } : null,
        allowPublic: cfg.allowPublic, remix: !!cfg.llm, contentOrigin: contentOrigin(), maxBody: cfg.maxBody,
      });
    }

    if (p === '/api/login' && method === 'POST') {
      guardCsrf(req, 'login');
      const addr = address(req);
      const body = await readJson(req);
      // A valid token always signs in, so nobody can lock others out by failing on purpose.
      // Tokens are 256-bit random; the limit only slows down noise.
      const u = store.userByToken(String(body.token || '').trim());
      if (!u) {
        const fails = recent(failedLogins, addr, 600000);
        if (fails.length >= 10) throw new HttpError(429, 'too many failed sign-ins; try again in ten minutes');
        fails.push(Date.now());
        throw new HttpError(401, 'unknown token');
      }
      const sid = store.createSession(u.name);
      const cookie = `dhs_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureCookies() ? '; Secure' : ''}`;
      return json(res, 200, { name: u.name, role: u.role }, { 'set-cookie': cookie });
    }

    if (p === '/api/logout' && method === 'POST') {
      const sid = cookies(req).dhs_session;
      if (sid) store.dropSession(sid);
      return json(res, 200, {}, { 'set-cookie': `dhs_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookies() ? '; Secure' : ''}` });
    }

    if (p === '/api/apps' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').toLowerCase().slice(0, 200);
      const tag = url.searchParams.get('tag');
      const owner = url.searchParams.get('owner');
      const list = Object.values(store.db.apps)
        .filter((a) => canSee(user, a))
        .filter((a) => !tag || a.tags.includes(tag))
        .filter((a) => !owner || a.owner === owner)
        .filter((a) => !q || [a.name, a.description, a.slug, a.owner, ...a.tags].join(' ').toLowerCase().includes(q))
        .sort((a, b) => (b.pinned - a.pinned) || (b.updated > a.updated ? 1 : b.updated < a.updated ? -1 : 0))
        .map(summary);
      return json(res, 200, { apps: list });
    }

    if (p === '/api/apps' && method === 'POST') {
      if (!user) throw new HttpError(401, 'sign in to publish');
      const body = await readBody(req, cfg.maxBody);
      const q = Object.fromEntries(url.searchParams);
      delete q.parent; delete q.defaultVisibility;
      const { app, v } = publish(user, body, q);
      return json(res, 201, { app: summary(app), version: v.n, url: `${uiOrigin()}/#/app/${app.slug}` });
    }

    if (parts[0] === 'api' && parts[1] === 'apps' && parts[2]) {
      const app = getApp(parts[2]);
      if (!app || !canSee(user, app)) throw new HttpError(404, 'no such app');
      const action = parts[3] || '';
      if (parts.length > 4) throw new HttpError(404, 'not found');

      if (!action && method === 'GET') return json(res, 200, detail(app, user));

      if (action === 'preview' && method === 'POST') {
        const body = await readJson(req);
        const v = body.version ? app.versions.find((x) => x.n === Number(body.version)) : current(app);
        if (!v) throw new HttpError(404, 'no such version');
        app.counts.views++;
        store.saveSoon();
        return json(res, 200, { url: `${contentOrigin()}/c/${ticket('preview', v.id)}/${v.manifest.entry}` });
      }

      if (action === 'link' && method === 'POST') {
        const body = await readJson(req);
        const v = body.version ? app.versions.find((x) => x.n === Number(body.version)) : current(app);
        if (!v) throw new HttpError(404, 'no such version');
        const link = `${uiOrigin()}/d/${ticket('download', v.id)}/${app.slug}.hatch`;
        return json(res, 200, { url: link, command: `npx deskhatch install "${link}"`, expiresIn: TICKET_TTL / 1000 });
      }

      if (action === 'remix' && method === 'POST') {
        if (!user) throw new HttpError(401, 'sign in to remix');
        if (!cfg.llm) throw new HttpError(501, 'remix is not set up on this shelf (start it with --llm-endpoint and --llm-model)');
        const used = recent(remixes, user.name, 3600000);
        if (used.length >= 20) throw new HttpError(429, 'at most 20 remixes an hour');
        used.push(Date.now()); // counted before any await, so parallel requests cannot slip past
        const body = await readJson(req);
        const request = String(body.request || '').replace(/\r\n?/g, '\n').trim();
        if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(request) || [...request].length > 4000) {
          throw new HttpError(400, 'the request must be text of at most 4000 characters');
        }
        const v = current(app);
        if (!own(store.db.apps, app.slug)) throw new HttpError(409, 'the app was deleted');
        const html = store.getBlob(v.files[v.manifest.entry].sha).toString('utf8');
        const parentFiles = new Map(Object.keys(v.files).filter((f) => f !== 'app.json').map((f) => [f, store.getBlob(v.files[f].sha)]));
        let out;
        try {
          out = await remix({ html, request, tier: v.manifest.permissions, ...cfg.llm });
        } catch (e) {
          throw new HttpError(502, e.message);
        }
        const files = parentFiles;
        files.set(v.manifest.entry, Buffer.from(out));
        const manifest = { ...v.manifest, name: M.cleanName(`${v.manifest.name} remix`).slice(0, 64), version: '0.1.0' };
        // The model wrote this page, steered by whoever wrote the parent. It keeps the parent's
        // tier (a remix of a folder tool still needs folders), and installing it asks again.
        const slug = freeSlug(`${app.slug.slice(0, 56).replace(/-+$/, '')}-remix`);
        // Build the new app the same way a publish does, starting private.
        const now = new Date().toISOString();
        const fresh = {
          slug, owner: user.name, visibility: 'private', tags: app.tags.slice(), pinned: false, created: now, updated: now,
          versions: [], current: null, counts: { views: 0, installs: 0, remixes: 0 }, parent: { slug: app.slug, version: v.n },
        };
        store.db.apps[slug] = fresh;
        addVersion(fresh, manifest, files, user.name, `remix of ${app.slug} v${v.n}: ${request.replace(/\s+/g, ' ')}`.slice(0, 500), { slug: app.slug, version: v.n });
        app.counts.remixes++;
        store.save();
        return json(res, 201, { app: summary(fresh), url: `${uiOrigin()}/#/app/${slug}` });
      }

      if (action === 'current' && method === 'POST') {
        if (!canEdit(user, app)) throw new HttpError(403, 'only the owner or an admin can change this app');
        const body = await readJson(req);
        const v = app.versions.find((x) => x.n === Number(body.version));
        if (!v) throw new HttpError(404, 'no such version');
        app.current = v.id;
        app.name = v.manifest.name;
        app.description = v.manifest.description || app.description;
        app.updated = new Date().toISOString();
        store.save();
        return json(res, 200, detail(app, user));
      }

      if (action === 'settings' && method === 'POST') {
        if (!canEdit(user, app)) throw new HttpError(403, 'only the owner or an admin can change this app');
        const body = await readJson(req);
        if (body.pinned !== undefined) {
          if (!isAdmin(user)) throw new HttpError(403, 'only an admin can pin apps');
          app.pinned = !!body.pinned;
        }
        if (body.visibility !== undefined) app.visibility = cleanVisibility(body.visibility, app.visibility);
        if (body.tags !== undefined) app.tags = cleanTags(body.tags);
        if (body.description !== undefined) app.description = cleanText(body.description, 'description', 500);
        store.save();
        return json(res, 200, detail(app, user));
      }

      if (!action && method === 'DELETE') {
        if (!canEdit(user, app)) throw new HttpError(403, 'only the owner or an admin can delete this app');
        delete store.db.apps[app.slug];
        store.save();
        store.sweep();
        return json(res, 200, {});
      }
      throw new HttpError(405, 'method not allowed');
    }

    // Users: admins only.
    if (p === '/api/users' || p.startsWith('/api/users/')) {
      if (!isAdmin(user)) throw new HttpError(403, 'admins only');
      if (p === '/api/users' && method === 'GET') {
        return json(res, 200, { users: Object.values(store.db.users).map((u) => ({ name: u.name, role: u.role, created: u.created })) });
      }
      if (p === '/api/users' && method === 'POST') {
        const body = await readJson(req);
        let token;
        try { token = store.createUser(String(body.name || ''), body.role === 'admin' ? 'admin' : 'member'); } catch (e) { throw new HttpError(400, e.message); }
        return json(res, 201, { name: body.name, token });
      }
      let name;
      try { name = decodeURIComponent(parts[2] || ''); } catch (_) { throw new HttpError(400, 'bad user name'); }
      if (parts.length === 4 && parts[3] === 'token' && method === 'POST') {
        try { return json(res, 200, { name, token: store.resetToken(name) }); } catch (e) { throw new HttpError(404, e.message); }
      }
      if (parts.length === 3 && method === 'DELETE') {
        if (name === user.name) throw new HttpError(400, 'you cannot remove yourself');
        try { store.removeUser(name); } catch (e) { throw new HttpError(404, e.message); }
        return json(res, 200, {});
      }
    }
    throw new HttpError(404, 'not found');
  }

  // --- content server ---------------------------------------------------------------------

  const SHIM = fs.readFileSync(path.join(__dirname, 'shim.js'));

  function contentHeaders(nonce = null) {
    // Scripts run only in HTML responses, and only with that response's nonce, which the shim
    // gives to the app's real scripts. No 'unsafe-inline': javascript: URLs and documents
    // written inline into child frames cannot run code. 'unsafe-eval' lets the shim compile
    // inline on* handlers in the page's own window. Any other file runs no script at all.
    const scripts = nonce
      ? `script-src 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval'; require-trusted-types-for 'script'; trusted-types default deskhatch-raw`
      : "script-src 'none'";
    return {
      ...COMMON,
      'content-security-policy': [
        'sandbox allow-scripts allow-modals',
        "default-src 'none'",
        scripts,
        `style-src 'self' ${contentOrigin()} 'unsafe-inline'`,
        `img-src 'self' ${contentOrigin()} data: blob:`,
        `font-src 'self' ${contentOrigin()} data:`,
        `media-src 'self' ${contentOrigin()} data: blob:`,
        "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "worker-src 'none'", "object-src 'none'",
        `frame-ancestors ${uiOrigin()}`,
      ].join('; '),
      'cache-control': 'private, max-age=300',
      'x-dns-prefetch-control': 'off',
    };
  }

  // An HTML page is sent as a bootstrap: the shim, then the app's HTML as data. The shim
  // reads it with the browser's parser and starts it; see shim.js.
  function bootstrap(html, nonce) {
    const data = JSON.stringify(html.toString('utf8')).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    return Buffer.from(
      '<!doctype html><html><head><meta charset="utf-8">' +
      `<script type="application/json" id="__deskhatch_page">${data}</script>` +
      `<script nonce="${nonce}" src="/_shim.js"></script></head><body></body></html>`,
    );
  }

  function handleContent(req, res) {
    if (req.headers.host !== contentUrl.host) return send(res, 421, 'wrong host', COMMON);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed', COMMON);
    const url = new URL(req.url, contentOrigin());
    if (url.pathname === '/_shim.js') {
      return send(res, 200, SHIM, { ...contentHeaders(), 'content-type': MIME.js, 'cache-control': 'no-cache' });
    }
    const m = /^\/c\/([^/]+)\/(.*)$/.exec(url.pathname);
    const hit = m && checkTicket('preview', m[1]);
    if (!hit) return send(res, 404, 'not found', contentHeaders());
    let rel;
    try { rel = decodeURIComponent(m[2]); } catch (_) { return send(res, 400, 'bad path', contentHeaders()); }
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    if (rel === 'app.json' || !own(hit.v.files, rel)) return send(res, 404, 'not found', contentHeaders());
    let data = store.getBlob(hit.v.files[rel].sha);
    const type = mimeOf(rel);
    if (type.startsWith('text/html')) {
      const nonce = crypto.randomBytes(18).toString('base64url');
      return send(res, 200, bootstrap(data, nonce), { ...contentHeaders(nonce), 'content-type': type, 'cache-control': 'no-store' });
    }
    return send(res, 200, data, { ...contentHeaders(), 'content-type': type });
  }

  // --- wiring -----------------------------------------------------------------------------

  function wrap(handler, headers) {
    return (req, res) => {
      Promise.resolve()
        .then(() => handler(req, res))
        .catch((e) => {
          const status = e instanceof HttpError ? e.status : 500;
          if (status === 500) process.stderr.write(`shelf: ${e && e.stack || e}\n`);
          const msg = status === 500 ? 'internal error' : e.message;
          if (!res.headersSent) {
            send(res, status, JSON.stringify({ error: msg }), { ...headers(), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          }
        });
    };
  }

  const ui = http.createServer(wrap(handleUi, uiHeaders));
  const content = http.createServer(wrap(handleContent, contentHeaders));
  for (const s of [ui, content]) {
    s.requestTimeout = 120000;
    s.headersTimeout = 20000;
  }

  async function listen() {
    await new Promise((r, j) => ui.listen(port, host, r).on('error', j));
    await new Promise((r, j) => content.listen(contentPort, host, r).on('error', j));
    const shown = host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '127.0.0.1' : host;
    if (!uiUrl) uiUrl = new URL(`http://${shown}:${ui.address().port}`);
    if (!contentUrl) contentUrl = new URL(`http://${shown}:${content.address().port}`);
    if (uiUrl.origin === contentUrl.origin) throw new Error('the shelf URL and the content URL must be different origins');
    return { url: uiOrigin(), contentUrl: contentOrigin() };
  }

  function close() {
    store.flush();
    return Promise.all([ui, content].map((s) => new Promise((r) => { s.closeAllConnections && s.closeAllConnections(); s.close(() => r()); })));
  }

  return { listen, close, store, ui, content, publish: (u, b, q) => publish(u, b, q) };
}

module.exports = { createShelf };
