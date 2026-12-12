// The shelf's data folder: db.json, content-addressed blobs, and the signing secret.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

class Store {
  constructor(dir) {
    this.dir = path.resolve(dir);
    fs.mkdirSync(path.join(this.dir, 'blobs'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.dir, 'packages'), { recursive: true, mode: 0o700 });
    this.dbPath = path.join(this.dir, 'db.json');
    this.secret = this._secret();
    this.db = fs.existsSync(this.dbPath)
      ? JSON.parse(fs.readFileSync(this.dbPath, 'utf8'))
      : { version: 1, users: {}, sessions: {}, apps: {} };
    for (const k of ['users', 'sessions', 'apps', 'retired']) this.db[k] = this.db[k] || {};
    this._index();
  }

  _secret() {
    const p = path.join(this.dir, 'secret');
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
    }
    const s = fs.readFileSync(p);
    if (s.length !== 32) throw new Error(`${p} is not a 32-byte secret`);
    return s;
  }

  _index() {
    this.byToken = new Map();
    for (const u of Object.values(this.db.users)) this.byToken.set(u.tokenHash, u.name);
  }

  /// Coalesce frequent small writes (view and install counters) into one write.
  saveSoon() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.save(); }, 2000);
    if (this._timer.unref) this._timer.unref();
  }

  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; this.save(); }
  }

  save() {
    const tmp = this.dbPath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.db), { mode: 0o600 });
    fs.renameSync(tmp, this.dbPath);
  }

  // --- users and tokens ------------------------------------------------------------------

  createUser(name, role) {
    if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(name)) throw new Error('user names are 1-40 characters of a-z, 0-9, . _ -');
    if (!['admin', 'member'].includes(role)) throw new Error('role must be admin or member');
    if (Object.hasOwn(this.db.users, name)) throw new Error(`user ${name} exists; use "token reset" to issue a new token`);
    // A removed person's apps stay under their name, so the name is never given out again.
    if (Object.hasOwn(this.db.retired, name)) throw new Error(`the name ${name} belonged to someone who was removed; pick another`);
    const token = 'dhs_' + crypto.randomBytes(32).toString('base64url');
    this.db.users[name] = { name, role, tokenHash: sha256(token), created: new Date().toISOString() };
    this._index();
    this.save();
    return token;
  }

  resetToken(name) {
    const u = Object.hasOwn(this.db.users, name) ? this.db.users[name] : null;
    if (!u) throw new Error(`no user ${name}`);
    const token = 'dhs_' + crypto.randomBytes(32).toString('base64url');
    u.tokenHash = sha256(token);
    this.dropSessionsOf(name);
    this._index();
    this.save();
    return token;
  }

  removeUser(name) {
    if (!Object.hasOwn(this.db.users, name)) throw new Error(`no user ${name}`);
    delete this.db.users[name];
    this.db.retired[name] = new Date().toISOString();
    this.dropSessionsOf(name);
    this._index();
    this.save();
  }

  userByToken(token) {
    if (typeof token !== 'string' || !token.startsWith('dhs_') || token.length > 100) return null;
    const name = this.byToken.get(sha256(token));
    return name && Object.hasOwn(this.db.users, name) ? this.db.users[name] : null;
  }

  // --- sessions ------------------------------------------------------------------------

  createSession(name) {
    const id = crypto.randomBytes(32).toString('base64url');
    // Drop expired sessions, and keep at most 20 per person.
    const now = Date.now();
    const mine = [];
    for (const [h, s] of Object.entries(this.db.sessions)) {
      if (s.expires < now) delete this.db.sessions[h];
      else if (s.user === name) mine.push([h, s.expires]);
    }
    mine.sort((a, b) => a[1] - b[1]);
    while (mine.length >= 20) delete this.db.sessions[mine.shift()[0]];
    this.db.sessions[sha256(id)] = { user: name, expires: Date.now() + 30 * 24 * 3600 * 1000 };
    this.save();
    return id;
  }

  userBySession(id) {
    if (typeof id !== 'string' || id.length > 100) return null;
    const h = sha256(id);
    const s = Object.hasOwn(this.db.sessions, h) ? this.db.sessions[h] : null;
    if (!s) return null;
    if (s.expires < Date.now()) { delete this.db.sessions[h]; this.save(); return null; }
    return Object.hasOwn(this.db.users, s.user) ? this.db.users[s.user] : null;
  }

  dropSession(id) {
    if (typeof id !== 'string') return;
    delete this.db.sessions[sha256(id)];
    this.save();
  }

  dropSessionsOf(name) {
    for (const [h, s] of Object.entries(this.db.sessions)) if (s.user === name) delete this.db.sessions[h];
  }

  // --- blobs ---------------------------------------------------------------------------

  blobPath(sha) {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('bad blob id');
    return path.join(this.dir, 'blobs', sha.slice(0, 2), sha);
  }

  putBlob(buf) {
    const sha = sha256(buf);
    const p = this.blobPath(sha);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
      const tmp = p + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, p);
    }
    return sha;
  }

  /// The .hatch of a version, built once and kept on disk.
  packagePath(versionId) {
    if (!/^[0-9a-f]{24}$/.test(versionId)) throw new Error('bad version id');
    return path.join(this.dir, 'packages', versionId + '.hatch');
  }

  getBlob(sha) {
    return fs.readFileSync(this.blobPath(sha));
  }

  /// Remove blobs no version refers to any more.
  sweep() {
    const live = new Set();
    for (const a of Object.values(this.db.apps)) for (const v of a.versions) for (const f of Object.values(v.files)) live.add(f.sha);
    const liveVersions = new Set();
    for (const a of Object.values(this.db.apps)) for (const v of a.versions) liveVersions.add(v.id + '.hatch');
    const pk = path.join(this.dir, 'packages');
    for (const f of fs.readdirSync(pk)) if (!liveVersions.has(f)) fs.rmSync(path.join(pk, f), { force: true });
    const root = path.join(this.dir, 'blobs');
    let removed = 0;
    for (const d of fs.readdirSync(root)) {
      const dir = path.join(root, d);
      for (const f of fs.readdirSync(dir)) {
        if (!live.has(f)) { fs.rmSync(path.join(dir, f), { force: true }); removed++; }
      }
    }
    return removed;
  }
}

module.exports = { Store, sha256 };
