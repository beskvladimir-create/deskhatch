#!/usr/bin/env node
// deskhatch CLI: a thin npx-friendly front for the native runtime.
// It downloads the signed runtime for this OS once (into ~/.deskhatch/runtime) and forwards commands.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const pkg = require('../package.json');
// The npm package and the runtime are versioned apart: the shelf ships in npm only.
const VERSION = process.env.DESKHATCH_RUNTIME_VERSION || pkg.runtimeVersion || pkg.version;
const REPO = 'beskvladimir-create/deskhatch';
const HOME = process.env.DESKHATCH_HOME || path.join(os.homedir(), '.deskhatch');
const RUNTIME_DIR = path.join(HOME, 'runtime', VERSION);

function assetName() {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null;
  if (!arch) return null;
  if (process.platform === 'darwin') return `deskhatch-v${VERSION}-darwin-${arch}.tar.gz`;
  if (process.platform === 'linux') return `deskhatch-v${VERSION}-linux-${arch}.AppImage`;
  return null;
}

function binaryPath() {
  if (process.env.DESKHATCH_BIN) return process.env.DESKHATCH_BIN;
  if (process.platform === 'darwin') return path.join(RUNTIME_DIR, 'Deskhatch.app', 'Contents', 'MacOS', 'deskhatch');
  if (process.platform === 'linux') return path.join(RUNTIME_DIR, assetName() || 'deskhatch.AppImage');
  return null;
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('too many redirects'));
    https.get(url, { headers: { 'user-agent': `deskhatch-cli/${VERSION}` } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(download(res.headers.location, dest, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const total = Number(res.headers['content-length'] || 0);
      let got = 0, lastPct = -1;
      const out = fs.createWriteStream(dest);
      res.on('data', (c) => {
        got += c.length;
        if (total && process.stderr.isTTY) {
          const pct = Math.floor((got / total) * 100);
          if (pct !== lastPct && pct % 5 === 0) { lastPct = pct; process.stderr.write(`\r  downloading runtime… ${pct}%`); }
        }
      });
      res.pipe(out);
      out.on('finish', () => { if (process.stderr.isTTY) process.stderr.write('\r'); out.close(resolve); });
      out.on('error', reject);
    }).on('error', reject);
  });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/// The checksum the downloaded runtime must have. Preferred: the list shipped inside this npm
/// package (written at publish time from the signed release). Otherwise the release's own
/// SHA256SUMS.txt. A custom DESKHATCH_RUNTIME_URL must come with DESKHATCH_RUNTIME_SHA256.
async function expectedSum(asset) {
  if (process.env.DESKHATCH_RUNTIME_URL) {
    const s = (process.env.DESKHATCH_RUNTIME_SHA256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(s)) fail('DESKHATCH_RUNTIME_URL needs DESKHATCH_RUNTIME_SHA256 (the sha256 of that file)');
    return s;
  }
  try {
    const shipped = require('./checksums.json');
    if (shipped && shipped.version === VERSION && shipped.files && shipped.files[asset]) return shipped.files[asset];
  } catch (_) { /* not shipped: fall back to the release's list */ }
  const tmp = path.join(RUNTIME_DIR, 'SHA256SUMS.txt.part');
  await download(`https://github.com/${REPO}/releases/download/v${VERSION}/SHA256SUMS.txt`, tmp);
  const line = fs.readFileSync(tmp, 'utf8').split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === asset);
  fs.rmSync(tmp, { force: true });
  if (!line || !/^[0-9a-f]{64}$/.test(line[0])) fail(`the release has no checksum for ${asset}; not installing an unverified runtime`);
  return line[0];
}

async function ensureRuntime({ force = false } = {}) {
  const bin = binaryPath();
  if (!bin) {
    fail(`deskhatch runtime is not available for ${process.platform}/${process.arch} yet.\n` +
      `Windows is planned — subscribe to https://github.com/${REPO}/issues/1`);
  }
  if (!force && fs.existsSync(bin)) return bin;
  const asset = assetName();
  const url = process.env.DESKHATCH_RUNTIME_URL || `https://github.com/${REPO}/releases/download/v${VERSION}/${asset}`;
  // A custom URL must declare its checksum before anything is fetched, so a refusal costs
  // neither a download nor a leftover .part file.
  if (process.env.DESKHATCH_RUNTIME_URL &&
      !/^[0-9a-f]{64}$/.test((process.env.DESKHATCH_RUNTIME_SHA256 || '').trim().toLowerCase())) {
    fail('DESKHATCH_RUNTIME_URL needs DESKHATCH_RUNTIME_SHA256 (the sha256 of that file)');
  }
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = path.join(RUNTIME_DIR, asset + '.part');
  process.stderr.write(`  fetching deskhatch runtime v${VERSION} for ${process.platform}-${process.arch}\n  ${url}\n`);
  try {
    await download(url, tmp);
  } catch (e) {
    fail(`could not download the runtime: ${e.message}\n` +
      `If this version has no release yet, build it yourself: see https://github.com/${REPO}#build-from-source`);
  }
  let want;
  try {
    want = await expectedSum(asset);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    fail(`could not get the runtime checksum: ${e.message}`);
  }
  const got = sha256(tmp);
  if (got !== want) {
    fs.rmSync(tmp, { force: true });
    fail(`the downloaded runtime does not match its checksum (expected ${want}, got ${got}); not installing it`);
  }
  if (process.platform === 'darwin') {
    fs.rmSync(path.join(RUNTIME_DIR, 'Deskhatch.app'), { recursive: true, force: true });
    const r = spawnSync('tar', ['-xzf', tmp, '-C', RUNTIME_DIR], { stdio: 'inherit' });
    if (r.status !== 0) fail('could not unpack the runtime archive');
    fs.rmSync(tmp, { force: true });
  } else {
    fs.renameSync(tmp, bin);
    fs.chmodSync(bin, 0o755);
  }
  if (!fs.existsSync(bin)) fail(`runtime unpacked but ${bin} is missing`);
  process.stderr.write(`  runtime ready: ${bin}\n`);
  return bin;
}

function fail(msg) {
  process.stderr.write(`deskhatch: ${msg}\n`);
  process.exit(1);
}

function usage() {
  process.stdout.write(`deskhatch ${pkg.version} (runtime ${VERSION}) — turn HTML into real desktop apps

  npx deskhatch install <page.html | app-folder | file.hatch> [--name N] [--standalone] [--run]
  npx deskhatch new "<what the app should do>" [--name N] [--tier web|desktop|full] [--model M] [--run]
  npx deskhatch run <id>            start an installed app
  npx deskhatch dev <folder>        run an app folder with live reload
  npx deskhatch gallery             open the gallery of installed apps
  npx deskhatch list | uninstall <id> | export <id> [--out dir]
  npx deskhatch config [--provider ollama|openai|...] [--model M] [--endpoint URL]
  npx deskhatch key <provider>      store an API key in the OS keychain (read from stdin)
  npx deskhatch models | doctor
  npx deskhatch update              re-download the runtime, re-create the launchers, drop stale ones

  Team shelf (docs/shelf.md):
  npx deskhatch shelf serve [--data DIR] [--port 8787] [--url URL --content-url URL] [--allow-public] [--trust-proxy]
                            [--llm-endpoint URL --llm-model M]   (key in DESKHATCH_SHELF_LLM_KEY)
  npx deskhatch shelf login <url>   save your shelf token (read from stdin)
  npx deskhatch shelf user add <name> [--admin] | user remove <name> | user token <name>
  npx deskhatch publish <page.html | file.hatch | app-folder | installed-id>
                        [--slug S] [--name N] [--tags a,b] [--visibility private|team|public] [--notes T] [--shelf URL]
  npx deskhatch install <shelf download link>
  npx deskhatch mcp [--shelf URL]   MCP server (stdio) for agents: search and publish
`);
}

// An AppImage mounts itself through FUSE. The runtime inside ours is AppImage type2-runtime:
// static, with libfuse and squashfuse built in, so no system libfuse.so.2 is needed (that is
// what older AppImages link against). What it does need is the /dev/fuse device and a
// setuid-root fusermount on the PATH, which it looks up by the rule repeated here: a name of
// "fusermount" plus digits, owned by root, setuid. Without either piece the mount fails with
// "Cannot mount AppImage", so let it unpack itself instead: slower to start, but it starts.
function canMountFuse(io = fs, pathEnv = process.env.PATH || '') {
  if (!io.existsSync('/dev/fuse')) return false;
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    let names;
    try { names = io.readdirSync(dir); } catch (_) { continue; } // unreadable PATH entry
    for (const name of names) {
      if (!/^fusermount[0-9]*$/.test(name)) continue;
      try {
        const st = io.statSync(path.join(dir, name));
        if (st.uid === 0 && (st.mode & 0o4000) !== 0) return true;
      } catch (_) { /* a dangling link or a race: keep looking */ }
    }
  }
  return false;
}

function opt(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function readStdin() {
  if (process.stdin.isTTY) process.stderr.write('paste the token and press Enter: ');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; if (process.stdin.isTTY && data.includes('\n')) process.stdin.pause(), resolve(data); });
    process.stdin.on('end', () => resolve(data));
  });
}

async function shelfCommand(args) {
  const sub = args[1];
  if (sub === 'serve') {
    const { createShelf } = require('../shelf/server');
    const llmEndpoint = opt(args, '--llm-endpoint');
    const shelf = createShelf({
      data: opt(args, '--data') || process.env.DESKHATCH_SHELF_DATA || path.join(HOME, 'shelf'),
      host: opt(args, '--host') || '127.0.0.1',
      port: Number(opt(args, '--port') || 8787),
      contentPort: opt(args, '--content-port') ? Number(opt(args, '--content-port')) : undefined,
      url: opt(args, '--url'),
      contentUrl: opt(args, '--content-url'),
      allowPublic: args.includes('--allow-public'),
      trustProxy: args.includes('--trust-proxy'),
      maxBody: opt(args, '--max-body') ? Number(opt(args, '--max-body')) * 1024 * 1024 : undefined,
      llm: llmEndpoint ? { endpoint: llmEndpoint, model: opt(args, '--llm-model'), key: process.env.DESKHATCH_SHELF_LLM_KEY || null } : null,
    });
    if (llmEndpoint && !opt(args, '--llm-model')) fail('--llm-endpoint needs --llm-model');
    const where = await shelf.listen();
    if (Object.keys(shelf.store.db.users).length === 0) {
      const token = shelf.store.createUser('admin', 'admin');
      process.stdout.write(`\n  First start: an admin was created. Its token is shown once:\n\n    ${token}\n\n  Sign in with it at ${where.url}/#/login and add people under People.\n\n`);
    }
    process.stdout.write(`deskhatch shelf on ${where.url} (app content on ${where.contentUrl})\n`);
    if (llmEndpoint) process.stdout.write(`remix with ${opt(args, '--llm-model')} at ${llmEndpoint}\n`);
    const stop = () => shelf.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }
  const client = require('../shelf/client');
  if (sub === 'login') {
    if (!args[2]) return usage();
    const token = (await readStdin()).trim();
    const origin = client.saveLogin(args[2], token);
    const me = await client.call({ origin, token }, 'GET', '/api/config');
    if (!me.user) fail('the shelf did not accept that token');
    process.stdout.write(`signed in to ${origin} as ${me.user.name} (${me.user.role})\n`);
    return;
  }
  if (sub === 'user') {
    const t = client.target(opt(args, '--shelf'));
    const action = args[2];
    const name = args[3];
    if (!name) return usage();
    let r;
    if (action === 'add') r = await client.call(t, 'POST', '/api/users', { body: { name, role: args.includes('--admin') ? 'admin' : 'member' } });
    else if (action === 'token') r = await client.call(t, 'POST', `/api/users/${encodeURIComponent(name)}/token`);
    else if (action === 'remove') { await client.call(t, 'DELETE', `/api/users/${encodeURIComponent(name)}`); return process.stdout.write(`removed ${name}\n`); }
    else return usage();
    process.stdout.write(`token for ${r.name} (shown once):\n${r.token}\n`);
    return;
  }
  usage();
}

async function publishCommand(args) {
  const client = require('../shelf/client');
  const src = args[1];
  if (!src) return usage();
  const t = client.target(opt(args, '--shelf'));
  let buf;
  if (fs.existsSync(src)) {
    buf = client.payloadFor(src);
  } else if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(src)) {
    // An installed app: let the runtime export it.
    const bin = await ensureRuntime();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskhatch-publish-'));
    const r = spawnSync(bin, ['export', src, '--out', dir], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) fail(`could not export the installed app ${src}`);
    buf = fs.readFileSync(path.join(dir, `${src}.hatch`));
    fs.rmSync(dir, { recursive: true, force: true });
  } else {
    fail(`${src}: no such file, folder or installed app`);
  }
  const r = await client.publish(t, buf, {
    slug: opt(args, '--slug'), name: opt(args, '--name'), tags: opt(args, '--tags'),
    visibility: opt(args, '--visibility'), notes: opt(args, '--notes'), description: opt(args, '--description'),
  });
  process.stdout.write(`published ${r.app.name} v${r.version} (${r.app.visibility}, tier ${r.app.tier})\n${r.url}\n`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') return usage();
  if (cmd === '--version' || cmd === '-V') return process.stdout.write(`${pkg.version} (runtime ${VERSION})\n`);
  // The shelf commands are plain Node: no runtime download.
  if (cmd === 'shelf') return shelfCommand(args);
  if (cmd === 'publish') return publishCommand(args);
  if (cmd === 'mcp') return require('../shelf/mcp').serve({ shelf: opt(args, '--shelf') });

  if (cmd === 'update') {
    const bin = await ensureRuntime({ force: true });
    // Standalone apps hold their own copy of the runtime, so rebuild every launcher.
    const r = spawnSync(bin, ['relink'], { stdio: 'inherit' });
    process.exit(r.status ?? 0);
  }
  const bin = await ensureRuntime();

  let fwd;
  let detach = false;
  switch (cmd) {
    case 'gallery': fwd = []; detach = true; break;
    case 'run': if (!args[1]) return usage(); fwd = ['--app', args[1]]; detach = true; break;
    case 'dev': if (!args[1]) return usage(); fwd = ['--dev', path.resolve(args[1])]; break;
    case 'install': {
      if (!args[1]) return usage();
      let src = args[1];
      // A shelf link: fetch the package, check it, and hand it to the runtime, which asks
      // for consent exactly as it does for a file.
      if (/^https?:\/\//i.test(src)) {
        src = await require('../shelf/client').downloadPackage(src);
        const tmpDir = path.dirname(src);
        process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} });
      }
      fwd = ['install', path.resolve(src), ...args.slice(2)];
      break;
    }
    default: fwd = args;
  }

  const env = { ...process.env };
  if (process.platform === 'linux' && !env.APPIMAGE_EXTRACT_AND_RUN && !canMountFuse()) {
    env.APPIMAGE_EXTRACT_AND_RUN = '1'; // no FUSE here: let the AppImage self-extract instead
  }
  if (detach) {
    const child = spawn(bin, fwd, { detached: true, stdio: 'ignore', env });
    child.unref();
    return;
  }
  const child = spawn(bin, fwd, { stdio: 'inherit', env });
  child.on('exit', (code) => process.exit(code ?? 0));
}

if (require.main === module) main().catch((e) => fail(e.message));

module.exports = { canMountFuse };
