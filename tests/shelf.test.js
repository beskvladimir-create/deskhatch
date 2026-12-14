// Shelf tests: run with `node tests/shelf.test.js`. No runtime, no browser, no network.
// Every security rule in docs/shelf.md that can be checked over HTTP is checked here.
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const { createShelf } = require('../shelf/server');
const { readZip, writeZip, crc32 } = require('../shelf/zip');
const M = require('../shelf/manifest');
const { extractHtml } = require('../shelf/remix');

let failures = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(`ok   ${name}`); } catch (e) { failures++; results.push(`FAIL ${name}\n     ${e && e.stack || e}`); }
}

// --- helpers --------------------------------------------------------------------------------

function req(base, method, p, { headers = {}, body, host } = {}) {
  const u = new URL(p, base);
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (host) h.host = host;
    let data = body;
    if (data !== undefined && !Buffer.isBuffer(data) && typeof data !== 'string') { data = JSON.stringify(data); h['content-type'] = 'application/json'; }
    if (data !== undefined) h['content-length'] = Buffer.byteLength(data);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    r.on('error', reject);
    if (data !== undefined) r.write(data);
    r.end();
  });
}

const bearer = (t) => ({ authorization: `Bearer ${t}` });

function rawZip(entries) {
  // A zip writer that allows any name and a unix mode, for building hostile archives.
  const zlib = require('zlib');
  const locals = []; const central = []; let off = 0;
  for (const { name, data = Buffer.from('x'), mode = 0o100644, method = 8, lieCrc } of entries) {
    const nb = Buffer.from(name);
    const body = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = lieCrc ?? crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    locals.push(lh, nb, body);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE((mode << 16) >>> 0, 38); ch.writeUInt32LE(off, 42);
    central.push(ch, nb);
    off += 30 + nb.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const appJson = (extra = {}) => Buffer.from(JSON.stringify({ schema: 1, id: 'pkg-app', name: 'Pkg App', ...extra }));
const page = (title, body = '<h1>hi</h1>') => Buffer.from(`<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`);

// --- unit: zip and manifest -----------------------------------------------------------------

async function unitTests() {
  await test('zip round trip', () => {
    const z = writeZip([['app.json', appJson()], ['index.html', page('A')], ['assets/a.css', Buffer.from('body{}')]]);
    const f = readZip(z);
    assert.deepStrictEqual([...f.keys()].sort(), ['app.json', 'assets/a.css', 'index.html']);
    assert.strictEqual(f.get('assets/a.css').toString(), 'body{}');
  });
  const refuse = (what, entries, re) => test(`zip refuses ${what}`, () => assert.throws(() => readZip(rawZip(entries)), re));
  await refuse('parent paths', [{ name: '../evil' }], /not allowed/);
  await refuse('dot paths', [{ name: 'a/./b' }], /not allowed/);
  await refuse('absolute paths', [{ name: '/etc/passwd' }], /not allowed/);
  await refuse('backslashes', [{ name: 'a\\b' }], /not allowed/);
  await refuse('drive letters', [{ name: 'C:/x' }], /not allowed/);
  await refuse('control characters', [{ name: 'a\nb' }], /not allowed/);
  await refuse('case-insensitive duplicates', [{ name: 'Index.html' }, { name: 'index.html' }], /two entries/);
  await refuse('a file inside a file', [{ name: 'a' }, { name: 'a/b' }], /inside a file/);
  await refuse('a folder over a file', [{ name: 'a/b' }, { name: 'a' }], /also a folder/);
  await refuse('bad checksums', [{ name: 'a', lieCrc: 1 }], /checksum/);
  await refuse('unknown compression', [{ name: 'a', method: 12 }], /compression method/);
  await refuse('deep nesting', [{ name: Array(40).fill('d').join('/') }], /too deep/);
  await test('zip skips symlink entries', () => {
    const f = readZip(rawZip([{ name: 'link', mode: 0o120777, data: Buffer.from('/etc/passwd') }, { name: 'ok' }]));
    assert.deepStrictEqual([...f.keys()], ['ok']);
  });
  await test('zip refuses a bomb by what inflates, not by headers', () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 0);
    assert.throws(() => readZip(rawZip([{ name: 'a', data: big }]), { maxBytes: 1024 * 1024 }), /larger than/);
  });
  await test('zip refuses too many entries', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}` }));
    assert.throws(() => readZip(rawZip(many), { maxEntries: 10 }), /more than 10 files/);
  });
  await test('zip refuses entries that share data (review finding 2)', () => {
    const z = rawZip([{ name: 'x' }, { name: 'y' }]);
    // Point the second central entry at the first local header.
    const cd = z.readUInt32LE(z.length - 22 + 16);
    const second = cd + 46 + 1;
    z.writeUInt32LE(0, second + 42);
    assert.throws(() => readZip(z), /does not match its local header|overlap/);
  });
  await test('zip refuses a local header that names another file', () => {
    const z = rawZip([{ name: 'a' }]);
    z.write('b', 30); // the local name, not the central one
    assert.throws(() => readZip(z), /does not match its local header/);
  });
  await test('zip refuses garbage', () => assert.throws(() => readZip(Buffer.from('PK\x03\x04 not really')), /not a zip|corrupt/));

  const files = new Map([['index.html', page('x')]]);
  const ok = (m) => M.validate(m, files);
  const no = (what, m) => test(`manifest refuses ${what}`, () => assert.throws(() => ok(m), M.ManifestError));
  await test('manifest accepts a plain app', () => { assert.strictEqual(ok({ id: 'a-b', name: 'A B' }).permissions, 'web'); });
  await no('a bad id', { id: 'A_B', name: 'x' });
  await no('a reserved name', { id: 'x', name: 'Deskhatch' });
  await no('a name with a line break', { id: 'x', name: 'a\nb' });
  await no('a missing entry', { id: 'x', name: 'x', entry: 'main.html' });
  await no('an entry outside the package', { id: 'x', name: 'x', entry: '../index.html' });
  await no('an unknown tier', { id: 'x', name: 'x', permissions: 'root' });
  await no('http hosts', { id: 'x', name: 'x', allowedHosts: ['http://evil.test'] });
  await no('a hotkey without modifier', { id: 'x', name: 'x', hotkeys: { a: 'K' } });
  await no('a hotkey on Cmd+C', { id: 'x', name: 'x', hotkeys: { a: 'CmdOrCtrl+C' } });
  await no('an endpoint with a query', { id: 'x', name: 'x', llm: { endpoint: 'http://x/v1?k=1' } });
  await no('a name that is not text', { id: 'x', name: 42 });
  await no('a schema beyond u32 (review finding 8)', { id: 'x', name: 'x', schema: 1e10 });
  await no('a window width that is text', { id: 'x', name: 'x', window: { width: 'wide' } });
  await no('a tray flag that is text', { id: 'x', name: 'x', tray: { enabled: 'yes' } });
  await no('a hotkey name over 64 bytes', { id: 'x', name: 'x', hotkeys: { ['名'.repeat(30)]: 'CmdOrCtrl+Shift+K' } });
  await no('a model name over 200 bytes', { id: 'x', name: 'x', llm: { model: 'я'.repeat(120) } });
  await test('slugs and titles', () => {
    assert.strictEqual(M.slugify('Budget — Calc 2026!'), 'budget-calc-2026');
    assert.strictEqual(M.htmlTitle('<title>\n Hello\tWorld </title>'), 'Hello World');
  });
  await test('remix pulls the HTML out of a fenced reply', () => {
    assert.strictEqual(extractHtml('Sure!\n```html\n<!doctype html><html><b>x</b></html>\n```\nDone'), '<!doctype html><html><b>x</b></html>');
    assert.strictEqual(extractHtml('no html here'), null);
  });
}

// --- integration ----------------------------------------------------------------------------

async function integration() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-test-'));
  // A fake OpenAI-compatible model for remix; it records what it was sent.
  let modelSaw = null;
  const model = http.createServer((rq, rs) => {
    let b = ''; rq.on('data', (c) => { b += c; }); rq.on('end', () => {
      modelSaw = { headers: rq.headers, body: JSON.parse(b), url: rq.url };
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ choices: [{ message: { content: '```html\n<!doctype html><html><head><title>Dark</title></head><body>dark</body></html>\n```' } }] }));
    });
  });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const llm = { endpoint: `http://127.0.0.1:${model.address().port}/v1`, model: 'fake-coder', key: 'sk-secret-key' };

  const shelf = createShelf({ data, port: 0, contentPort: 0, llm });
  const { url, contentUrl } = await shelf.listen();
  const ui = (m, p, o) => req(url, m, p, o);
  const admin = shelf.store.createUser('admin', 'admin');
  const alice = shelf.store.createUser('alice', 'member');
  const bob = shelf.store.createUser('bob', 'member');

  await test('db and secret are private files', () => {
    assert.strictEqual(fs.statSync(path.join(data, 'secret')).mode & 0o077, 0);
    assert.strictEqual(fs.statSync(path.join(data, 'db.json')).mode & 0o077, 0);
  });

  await test('tokens are stored only as hashes', () => {
    const raw = fs.readFileSync(path.join(data, 'db.json'), 'utf8');
    assert(!raw.includes(alice) && !raw.includes(admin));
  });

  await test('UI has a strict content-security-policy', async () => {
    const r = await ui('GET', '/');
    assert.strictEqual(r.status, 200);
    const csp = r.headers['content-security-policy'];
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, new RegExp(`frame-src ${contentUrl}`));
    assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
    assert(!/\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write/.test(fs.readFileSync(path.join(__dirname, '..', 'shelf', 'ui', 'app.js'), 'utf8')));
    assert(!/<script>|style=/.test(fs.readFileSync(path.join(__dirname, '..', 'shelf', 'ui', 'index.html'), 'utf8')));
  });

  await test('a wrong Host header is refused (DNS rebinding)', async () => {
    assert.strictEqual((await ui('GET', '/api/config', { host: 'evil.test:80' })).status, 421);
    assert.strictEqual((await req(contentUrl, 'GET', '/_shim.js', { host: 'evil.test' })).status, 421);
  });

  await test('anonymous users see nothing and cannot publish', async () => {
    assert.deepStrictEqual((await ui('GET', '/api/apps')).json.apps, []);
    assert.strictEqual((await ui('POST', '/api/apps', { body: page('x') })).status, 401);
  });

  await test('an unknown token is refused', async () => {
    assert.strictEqual((await ui('GET', '/api/apps', { headers: bearer('dhs_nope') })).status, 401);
  });

  let r;
  await test('publish a bare page', async () => {
    r = await ui('POST', '/api/apps?tags=finance,tools', { headers: bearer(alice), body: page('Budget Calc') });
    assert.strictEqual(r.status, 201, r.body.toString());
    assert.strictEqual(r.json.app.slug, 'budget-calc');
    assert.strictEqual(r.json.app.tier, 'web');
    assert.strictEqual(r.json.app.visibility, 'team');
    assert.deepStrictEqual(r.json.app.tags, ['finance', 'tools']);
  });

  await test('the same page title gets a new slug instead of overwriting', async () => {
    r = await ui('POST', '/api/apps', { headers: bearer(bob), body: page('Budget Calc') });
    assert.strictEqual(r.json.app.slug, 'budget-calc-2');
  });

  await test('publish a package; the stored app.json carries the slug as id', async () => {
    const z = writeZip([['app.json', appJson({ permissions: 'desktop', hotkeys: { toggle: 'CmdOrCtrl+Shift+P' } })], ['index.html', page('P')], ['README.txt', Buffer.from('x')]]);
    r = await ui('POST', '/api/apps?visibility=private&slug=pkg', { headers: bearer(alice), body: z });
    assert.strictEqual(r.status, 201, r.body.toString());
    assert.strictEqual(r.json.app.tier, 'desktop');
    const d = await ui('GET', '/api/apps/pkg', { headers: bearer(alice) });
    assert(d.json.asks.some((a) => a.includes('desktop')) && d.json.asks.some((a) => a.includes('hotkeys')));
  });

  await test('publishing refuses hostile packages and non-HTML', async () => {
    const bad = [
      rawZip([{ name: '../app.json', data: appJson() }]),
      writeZip([['index.html', page('x')]]),
      writeZip([['app.json', Buffer.from('{nope')], ['index.html', page('x')]]),
      writeZip([['app.json', appJson({ name: 'a\u0007b' })], ['index.html', page('x')]]),
      Buffer.from('just text, not a page'),
    ];
    for (const b of bad) assert.strictEqual((await ui('POST', '/api/apps', { headers: bearer(alice), body: b })).status, 400);
  });

  await test('bad tags, slugs, notes and public visibility are refused', async () => {
    for (const q of ['tags=<script>', 'slug=Bad_Slug', 'notes=a%0Ab', 'visibility=public', 'visibility=world']) {
      assert.strictEqual((await ui('POST', `/api/apps?${q}`, { headers: bearer(alice), body: page('T') })).status, 400, q);
    }
  });

  await test('the body limit holds', async () => {
    const s2 = createShelf({ data: fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-small-')), port: 0, contentPort: 0, maxBody: 1000 });
    const w = await s2.listen();
    const t = s2.store.createUser('u', 'member');
    const res = await req(w.url, 'POST', '/api/apps', { headers: bearer(t), body: Buffer.alloc(5000, 0x41) });
    await s2.close();
    assert.strictEqual(res.status, 413);
  });

  await test('visibility: private apps are only for the owner and admins', async () => {
    const asBob = (await ui('GET', '/api/apps', { headers: bearer(bob) })).json.apps.map((a) => a.slug);
    assert(asBob.includes('budget-calc') && !asBob.includes('pkg'));
    assert.strictEqual((await ui('GET', '/api/apps/pkg', { headers: bearer(bob) })).status, 404);
    assert.strictEqual((await ui('POST', '/api/apps/pkg/preview', { headers: bearer(bob), body: {} })).status, 404);
    assert.strictEqual((await ui('POST', '/api/apps/pkg/link', { headers: bearer(bob), body: {} })).status, 404);
    assert.strictEqual((await ui('GET', '/api/apps/pkg', { headers: bearer(admin) })).status, 200);
  });

  await test('another member cannot publish over, change, pin or delete an app', async () => {
    assert.strictEqual((await ui('POST', '/api/apps?slug=budget-calc', { headers: bearer(bob), body: page('Mine now') })).status, 409);
    assert.strictEqual((await ui('POST', '/api/apps/budget-calc/settings', { headers: bearer(bob), body: { visibility: 'private' } })).status, 403);
    assert.strictEqual((await ui('POST', '/api/apps/budget-calc/current', { headers: bearer(bob), body: { version: 1 } })).status, 403);
    assert.strictEqual((await ui('DELETE', '/api/apps/budget-calc', { headers: bearer(bob) })).status, 403);
    assert.strictEqual((await ui('POST', '/api/apps/budget-calc/settings', { headers: bearer(alice), body: { pinned: true } })).status, 403);
    assert.strictEqual((await ui('POST', '/api/apps/budget-calc/settings', { headers: bearer(admin), body: { pinned: true } })).status, 200);
  });

  await test('prototype names are not apps or users', async () => {
    for (const s of ['constructor', 'hasownproperty', 'tostring']) {
      assert.strictEqual((await ui('GET', `/api/apps/${s}`, { headers: bearer(alice) })).status, 404);
    }
    assert.throws(() => shelf.store.resetToken('constructor'), /no user/);
  });

  await test('versions and rollback', async () => {
    r = await ui('POST', '/api/apps?slug=budget-calc&notes=dark%20mode', { headers: bearer(alice), body: page('Budget Calc', '<h1>v2</h1>') });
    assert.strictEqual(r.json.version, 2);
    let d = (await ui('GET', '/api/apps/budget-calc', { headers: bearer(alice) })).json;
    assert.strictEqual(d.version, 2);
    assert.strictEqual(d.history[0].notes, 'dark mode');
    d = (await ui('POST', '/api/apps/budget-calc/current', { headers: bearer(alice), body: { version: 1 } })).json;
    assert.strictEqual(d.version, 1);
    assert.strictEqual(d.versions, 2);
  });

  await test('pinned apps come first', async () => {
    const list = (await ui('GET', '/api/apps', { headers: bearer(bob) })).json.apps;
    assert.strictEqual(list[0].slug, 'budget-calc');
  });

  await test('search, tag and author filters', async () => {
    const q = async (s) => (await ui('GET', `/api/apps?${s}`, { headers: bearer(alice) })).json.apps.map((a) => a.slug).sort();
    assert.deepStrictEqual(await q('q=budget'), ['budget-calc', 'budget-calc-2']);
    assert.deepStrictEqual(await q('tag=finance'), ['budget-calc']);
    assert.deepStrictEqual(await q('owner=bob'), ['budget-calc-2']);
  });

  let previewUrl;
  await test('preview is served only from the content origin, sandboxed and offline', async () => {
    r = await ui('POST', '/api/apps/budget-calc/preview', { headers: bearer(alice), body: {} });
    previewUrl = r.json.url;
    assert(previewUrl.startsWith(contentUrl + '/c/'));
    const p = await req(contentUrl, 'GET', new URL(previewUrl).pathname);
    assert.strictEqual(p.status, 200);
    const csp = p.headers['content-security-policy'];
    assert.match(csp, /^sandbox allow-scripts allow-modals;/);
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.match(csp, new RegExp(`frame-ancestors ${url}`));
    assert.doesNotMatch(csp, /allow-same-origin|allow-popups|allow-top-navigation|unsafe-inline'[^;]*;\s*style/);
    const scriptSrc = /script-src ([^;]*)/.exec(csp)[1];
    assert.match(scriptSrc, /^'nonce-[A-Za-z0-9_-]{24}' 'strict-dynamic' 'unsafe-eval'$/, scriptSrc);
    assert.match(csp, /require-trusted-types-for 'script'; trusted-types default deskhatch-raw(;|$)/);
    assert.strictEqual(p.headers['referrer-policy'], 'no-referrer');
    const body = p.body.toString();
    const nonce = /'nonce-([^']+)'/.exec(scriptSrc)[1];
    // The app's HTML travels only as data; the only script with the nonce is the shim.
    assert.strictEqual((body.match(/<script/g) || []).length, 2);
    assert(body.includes(`<script nonce="${nonce}" src="/_shim.js"></script>`));
    assert(!/<h1>/.test(body) && body.includes('\\u003ch1>hi'));
    const again = await req(contentUrl, 'GET', new URL(previewUrl).pathname);
    assert.notStrictEqual(/'nonce-([^']+)'/.exec(again.headers['content-security-policy'])[1], nonce, 'a fresh nonce per response');
  });

  await test('content needs a valid, unexpired, matching capability', async () => {
    const pth = new URL(previewUrl).pathname;
    const [, , t] = pth.split('/');
    const [vid, exp, sig] = t.split('.');
    const tries = [
      `/c/${vid}.${exp}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}/index.html`, // always a different last char
      `/c/${vid}.${Number(exp) + 1000}.${sig}/index.html`,
      `/c/${'0'.repeat(24)}.${exp}.${sig}/index.html`,
      `/c/${vid}.${Date.now() - 1000}.${sig}/index.html`,
      `/c/${t}/app.json`,
      `/c/${t}/../../db.json`,
      `/c/${t}/%2e%2e/secret`,
      '/c/',
      '/',
    ];
    for (const x of tries) assert.strictEqual((await req(contentUrl, 'GET', x)).status, 404, x);
    assert.strictEqual((await req(contentUrl, 'POST', pth)).status, 405);
    // The UI origin never serves app content.
    assert.strictEqual((await ui('GET', pth)).status, 404);
  });

  await test('a download link is not a preview link and vice versa', async () => {
    const link = (await ui('POST', '/api/apps/budget-calc/link', { headers: bearer(alice), body: {} })).json.url;
    const dt = new URL(link).pathname.split('/')[2];
    const pt = new URL(previewUrl).pathname.split('/')[2];
    assert.strictEqual((await req(contentUrl, 'GET', `/c/${dt}/index.html`)).status, 404);
    assert.strictEqual((await ui('GET', `/d/${pt}/budget-calc.hatch`)).status, 404);
  });

  await test('download gives the previewed version as a valid package and counts the install', async () => {
    const link = (await ui('POST', '/api/apps/budget-calc/link', { headers: bearer(alice), body: {} })).json;
    assert.match(link.command, /^npx deskhatch install "http/);
    const d = await ui('GET', new URL(link.url).pathname);
    assert.strictEqual(d.status, 200);
    assert.match(d.headers['content-disposition'], /^attachment; filename="budget-calc.hatch"$/);
    const files = readZip(d.body);
    assert.match(files.get('index.html').toString(), /<h1>hi<\/h1>/); // v1 is current after the rollback
    const m = M.validate(JSON.parse(files.get('app.json').toString()), files);
    assert.strictEqual(m.id, 'budget-calc');
    const after = (await ui('GET', '/api/apps/budget-calc', { headers: bearer(alice) })).json.counts;
    assert(after.installs >= 1 && after.views >= 1);
  });

  // Cookie sessions and CSRF.
  let cookie;
  await test('sign-in sets an HttpOnly, SameSite=Strict session', async () => {
    const res = await ui('POST', '/api/login', { headers: { 'x-shelf': '1', origin: url }, body: { token: alice } });
    assert.strictEqual(res.status, 200);
    const c = res.headers['set-cookie'][0];
    assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Strict/); assert.doesNotMatch(c, new RegExp(alice));
    cookie = c.split(';')[0];
    assert.strictEqual((await ui('GET', '/api/config', { headers: { cookie } })).json.user.name, 'alice');
  });

  await test('cookie requests from another site are refused (CSRF)', async () => {
    const tries = [
      { cookie },
      { cookie, 'x-shelf': '1' },
      { cookie, 'x-shelf': '1', origin: 'http://evil.test' },
      { cookie, origin: url },
    ];
    for (const h of tries) assert.strictEqual((await ui('POST', '/api/apps/budget-calc/settings', { headers: h, body: { description: 'pwned' } })).status, 403);
    assert.strictEqual((await ui('POST', '/api/login', { headers: { origin: 'http://evil.test', 'x-shelf': '1' }, body: { token: alice } })).status, 403);
    const ok = await ui('POST', '/api/apps/budget-calc/settings', { headers: { cookie, 'x-shelf': '1', origin: url }, body: { description: 'fine' } });
    assert.strictEqual(ok.status, 200);
  });

  await test('sign-out ends the session', async () => {
    await ui('POST', '/api/logout', { headers: { cookie, 'x-shelf': '1', origin: url } });
    assert.strictEqual((await ui('GET', '/api/config', { headers: { cookie } })).json.user, null);
  });

  await test('failed sign-ins are limited', async () => {
    let last;
    for (let i = 0; i < 11; i++) last = await ui('POST', '/api/login', { headers: { 'x-shelf': '1', origin: url }, body: { token: `dhs_wrong${i}` } });
    assert.strictEqual(last.status, 429);
  });

  await test('remix: the key goes only to the configured model, the result is a private child app', async () => {
    r = await ui('POST', '/api/apps/budget-calc/remix', { headers: bearer(bob), body: { request: 'make it dark' } });
    assert.strictEqual(r.status, 201, r.body.toString());
    assert.strictEqual(modelSaw.headers.authorization, 'Bearer sk-secret-key');
    assert.strictEqual(modelSaw.body.model, 'fake-coder');
    assert.match(modelSaw.body.messages[1].content, /make it dark/);
    const app = r.json.app;
    assert.strictEqual(app.owner, 'bob');
    assert.strictEqual(app.visibility, 'private');
    assert.deepStrictEqual(app.parent, { slug: 'budget-calc', version: 1 });
    assert.strictEqual((await ui('GET', `/api/apps/${app.slug}`, { headers: bearer(alice) })).status, 404);
    assert.strictEqual((await ui('GET', '/api/apps/budget-calc', { headers: bearer(alice) })).json.counts.remixes, 1);
    const raw = fs.readFileSync(path.join(data, 'db.json'), 'utf8');
    assert(!raw.includes('sk-secret-key'));
    const cfg = (await ui('GET', '/api/config', { headers: bearer(bob) })).body.toString();
    assert(!cfg.includes('sk-secret') && !cfg.includes('fake-coder'));
  });

  await test('admins manage people; members cannot', async () => {
    assert.strictEqual((await ui('GET', '/api/users', { headers: bearer(alice) })).status, 403);
    const add = await ui('POST', '/api/users', { headers: bearer(admin), body: { name: 'carol' } });
    assert.strictEqual(add.status, 201);
    assert.match(add.json.token, /^dhs_/);
    const reset = await ui('POST', '/api/users/carol/token', { headers: bearer(admin) });
    assert.strictEqual((await ui('GET', '/api/apps', { headers: bearer(add.json.token) })).status, 401);
    assert.strictEqual((await ui('GET', '/api/apps', { headers: bearer(reset.json.token) })).status, 200);
    assert.strictEqual((await ui('DELETE', '/api/users/carol', { headers: bearer(admin) })).status, 200);
    assert.strictEqual((await ui('GET', '/api/apps', { headers: bearer(reset.json.token) })).status, 401);
    assert.strictEqual((await ui('POST', '/api/users', { headers: bearer(admin), body: { name: '../x' } })).status, 400);
  });

  await test('deleting an app removes its blobs', async () => {
    const before = fs.readdirSync(path.join(data, 'blobs')).flatMap((d) => fs.readdirSync(path.join(data, 'blobs', d))).length;
    assert.strictEqual((await ui('DELETE', '/api/apps/pkg', { headers: bearer(alice) })).status, 200);
    const after = fs.readdirSync(path.join(data, 'blobs')).flatMap((d) => fs.readdirSync(path.join(data, 'blobs', d))).length;
    assert(after < before);
    assert.strictEqual((await ui('GET', '/api/apps/pkg', { headers: bearer(admin) })).status, 404);
  });

  await test('the database survives a restart', async () => {
    const again = createShelf({ data, port: 0, contentPort: 0 });
    assert(again.store.userByToken(alice));
    assert(own(again.store.db.apps, 'budget-calc'));
    assert.strictEqual(again.store.secret.length, 32);
  });

  await test('public apps need --allow-public, then anonymous visitors see only those', async () => {
    const s3 = createShelf({ data: fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-pub-')), port: 0, contentPort: 0, allowPublic: true });
    const w = await s3.listen();
    const t = s3.store.createUser('u', 'member');
    await req(w.url, 'POST', '/api/apps?visibility=public', { headers: bearer(t), body: page('Open One') });
    await req(w.url, 'POST', '/api/apps', { headers: bearer(t), body: page('Team One') });
    const anon = (await req(w.url, 'GET', '/api/apps')).json.apps.map((a) => a.slug);
    const prev = await req(w.url, 'POST', '/api/apps/open-one/preview', { body: {} });
    await s3.close();
    assert.deepStrictEqual(anon, ['open-one']);
    assert.strictEqual(prev.status, 200);
  });

  // MCP over stdio against the live shelf.
  await test('MCP: initialize, list tools, publish privately, search, get', async () => {
    const env = { ...process.env, DESKHATCH_SHELF_URL: url, DESKHATCH_SHELF_TOKEN: alice, DESKHATCH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'dh-mcp-')) };
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'cli', 'index.js'), 'mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    const pending = new Map();
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = JSON.parse(line);
        if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      }
    });
    let id = 0;
    const rpc = (method, params) => new Promise((resolve) => { const n = ++id; pending.set(n, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
    try {
      const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      assert.strictEqual(init.result.serverInfo.name, 'deskhatch-shelf');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
      assert.deepStrictEqual(tools, ['shelf_search', 'shelf_get_app', 'shelf_publish_html', 'shelf_publish_file']);
      const pub = await rpc('tools/call', { name: 'shelf_publish_html', arguments: { html: page('Agent Tool').toString(), tags: ['agents'] } });
      assert(!pub.result.isError, pub.result.content[0].text);
      assert.match(pub.result.content[0].text, /Published Agent Tool v1 \(private/);
      const found = await rpc('tools/call', { name: 'shelf_search', arguments: { query: 'agent' } });
      assert.match(found.result.content[0].text, /agent-tool/);
      const got = await rpc('tools/call', { name: 'shelf_get_app', arguments: { slug: 'agent-tool' } });
      assert.match(got.result.content[0].text, /<title>Agent Tool<\/title>/);
      const secret = path.join(os.tmpdir(), `id_rsa_${process.pid}`);
      fs.writeFileSync(secret, 'PRIVATE KEY');
      const refused = await rpc('tools/call', { name: 'shelf_publish_file', arguments: { path: secret } });
      fs.rmSync(secret);
      assert(refused.result.isError);
      assert.match(refused.result.content[0].text, /only .html and .hatch/);
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'looks-like-')) + '.html';
      fs.mkdirSync(folder);
      const dir = await rpc('tools/call', { name: 'shelf_publish_file', arguments: { path: folder } });
      assert(dir.result.isError);
      assert.match(dir.result.content[0].text, /is a folder/);
      const bogus = await rpc('nope', {});
      assert.strictEqual(bogus.error.code, -32601);
    } finally {
      child.kill();
    }
  });

  await test('CLI publish of an app folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-folder-'));
    fs.writeFileSync(path.join(dir, 'app.json'), JSON.stringify({ id: 'folder-app', name: 'Folder App' }));
    fs.writeFileSync(path.join(dir, 'index.html'), page('Folder App'));
    fs.symlinkSync('/etc/passwd', path.join(dir, 'leak'));
    const env = { ...process.env, DESKHATCH_SHELF_TOKEN: alice, DESKHATCH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'dh-cli-')) };
    const out = await new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(__dirname, '..', 'cli', 'index.js'), 'publish', dir, '--shelf', url, '--tags', 'demo'], { env });
      let s = ''; c.stdout.on('data', (d) => { s += d; }); c.stderr.on('data', (d) => { s += d; }); c.on('exit', (code) => resolve({ code, s }));
    });
    assert.strictEqual(out.code, 0, out.s);
    assert.match(out.s, /published Folder App v1 \(team, tier web\)/);
    const link = (await ui('POST', '/api/apps/folder-app/link', { headers: bearer(alice), body: {} })).json.url;
    const files = readZip((await ui('GET', new URL(link).pathname)).body);
    assert(!files.has('leak'));
  });

  await test('CLI refuses a plain-http shelf that is not on this machine', () => {
    const { checkShelfUrl } = require('../shelf/client');
    assert.throws(() => checkShelfUrl('http://shelf.example.com'), /https/);
    assert.strictEqual(checkShelfUrl('https://shelf.example.com/x'), 'https://shelf.example.com');
    assert.strictEqual(checkShelfUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  });

  await test('a valid token signs in even after others failed on purpose (review finding 3)', async () => {
    // The failed-sign-in test above already used up this address's ten failures.
    const res = await ui('POST', '/api/login', { headers: { 'x-shelf': '1', origin: url }, body: { token: bob } });
    assert.strictEqual(res.status, 200);
  });

  await test('behind a proxy, the client cannot pick its address (review finding 3)', async () => {
    const s4 = createShelf({ data: fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-xff-')), port: 0, contentPort: 0, trustProxy: true });
    const w = await s4.listen();
    let last;
    for (let i = 0; i < 12; i++) {
      last = await req(w.url, 'POST', '/api/login', { headers: { 'x-shelf': '1', origin: w.url, 'x-forwarded-for': `10.0.0.${i}, 203.0.113.7` }, body: { token: 'dhs_x' } });
    }
    await s4.close();
    assert.strictEqual(last.status, 429);
  });

  await test('parallel remixes cannot pass the hourly limit (review finding 5)', async () => {
    const t = shelf.store.createUser('racer', 'member');
    const results = await Promise.all(Array.from({ length: 25 }, () => ui('POST', '/api/apps/budget-calc/remix', { headers: bearer(t), body: { request: 'x' } })));
    const ok = results.filter((x) => x.status === 201).length;
    assert(ok <= 20, `${ok} remixes went through`);
  });

  await test('a remix request may span lines (review finding 6)', async () => {
    const t = shelf.store.createUser('liner', 'member');
    const res = await ui('POST', '/api/apps/budget-calc/remix', { headers: bearer(t), body: { request: 'line one\nline two' } });
    assert.strictEqual(res.status, 201, res.body.toString());
    assert.strictEqual((await ui('POST', '/api/apps/budget-calc/remix', { headers: bearer(t), body: { request: 'bad\u0007bell' } })).status, 400);
  });

  await test('a removed name is never given to someone new (review finding 7)', async () => {
    shelf.store.createUser('dave', 'member');
    assert.strictEqual((await ui('DELETE', '/api/users/dave', { headers: bearer(admin) })).status, 200);
    assert.strictEqual((await ui('POST', '/api/users', { headers: bearer(admin), body: { name: 'dave' } })).status, 400);
  });

  await test('a malformed user name is a 400, not a 500 (review finding 9)', async () => {
    assert.strictEqual((await ui('DELETE', '/api/users/%E0%A4%A', { headers: bearer(admin) })).status, 400);
  });

  await test('HEAD on a download link builds nothing and counts nothing (review finding 4)', async () => {
    const before = (await ui('GET', '/api/apps/budget-calc', { headers: bearer(alice) })).json.counts.installs;
    const link = (await ui('POST', '/api/apps/budget-calc/link', { headers: bearer(alice), body: {} })).json.url;
    const h = await ui('HEAD', new URL(link).pathname);
    assert.strictEqual(h.status, 200);
    assert.strictEqual((await ui('GET', '/api/apps/budget-calc', { headers: bearer(alice) })).json.counts.installs, before);
    const a = await ui('GET', new URL(link).pathname);
    const b = await ui('GET', new URL(link).pathname);
    assert(a.body.equals(b.body), 'the package is built once and served the same');
  });

  await test('an app that is public stays editable when public apps are later turned off', async () => {
    const app = shelf.store.db.apps['budget-calc-2'];
    app.visibility = 'public';
    const res = await ui('POST', '/api/apps/budget-calc-2/settings', { headers: bearer(bob), body: { visibility: 'public', tags: 'x' } });
    assert.strictEqual(res.status, 200, res.body.toString());
  });

  await test('the preview shim takes WebRTC away, including from srcdoc frames', () => {
    const shim = fs.readFileSync(path.join(__dirname, '..', 'shelf', 'shim.js'), 'utf8');
    for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'srcdoc', 'MutationObserver', 'setAttributeNS', 'DOMParser', 'nonce', 'createPolicy', 'originalPolicy', 'XSLTProcessor']) assert(shim.includes(k), k);
  });

  await shelf.close();
  model.close();
}

const own = (o, k) => Object.hasOwn(o, k);

(async () => {
  await unitTests();
  await integration();
  console.log(results.join('\n'));
  console.log(failures ? `\n${failures} failed` : `\nall ${results.length} shelf tests passed`);
  process.exit(failures ? 1 : 0);
})();
