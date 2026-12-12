// app.json validation for the shelf. Same rules as runtime/src/manifest.rs, so a package the
// shelf accepts is one the runtime accepts, and text shown in the shelf is safe to show.
'use strict';

const { safeRelPath } = require('./zip');

const TIERS = ['web', 'desktop', 'full'];

const hasControl = (s) => /[\u0000-\u001f\u007f-\u009f]/.test(s);
const isStr = (v) => typeof v === 'string';
const len = (s) => [...s].length;

function validId(id) {
  return isStr(id) && id.length >= 1 && id.length <= 64 && /^[a-z0-9-]+$/.test(id) && !id.startsWith('-');
}

function cleanName(s) {
  let out = String(s || '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  out = [...out].slice(0, 60).join('').trim();
  if (!out) return 'App';
  if (out.toLowerCase() === 'deskhatch') return 'deskhatch app';
  return out;
}

function slugify(name) {
  let out = '';
  let dash = false;
  for (const ch of String(name || '').toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) { out += ch; dash = false; }
    else if (!dash && out) { out += '-'; dash = true; }
  }
  out = out.replace(/-+$/, '');
  return out ? out.slice(0, 64).replace(/-+$/, '') : 'app';
}

function validHostEntry(h) {
  if (!isStr(h)) return false;
  if (h === '*') return true;
  const rest = h.startsWith('https://') ? h.slice(8) : h;
  const i = rest.lastIndexOf(':');
  const host = i >= 0 ? rest.slice(0, i) : rest;
  const port = i >= 0 ? rest.slice(i + 1) : null;
  return host.length > 0 && host.length <= 253 && /^[A-Za-z0-9.-]+$/.test(host) &&
    (port === null || /^[0-9]{1,5}$/.test(port));
}

function validHotkey(acc) {
  if (!isStr(acc)) return false;
  const parts = acc.split('+').map((p) => p.trim().toLowerCase());
  const mods = ['cmdorctrl', 'commandorcontrol', 'ctrl', 'control', 'cmd', 'command', 'super', 'meta', 'alt', 'option'];
  const hasMod = parts.some((p) => mods.includes(p));
  const key = parts[parts.length - 1];
  const reserved = ['c', 'v', 'x', 'a', 'z', 'q', 'w', 'tab', 'space', 'keyc', 'keyv', 'keyx', 'keya', 'keyz', 'keyq', 'keyw'];
  return hasMod && !(parts.length === 2 && reserved.includes(key));
}

class ManifestError extends Error {}

/// Validate a parsed app.json against the files of the package. Returns a normalised copy.
function validate(raw, files) {
  const bad = (why) => { throw new ManifestError(`app.json is not allowed: ${why}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('not a JSON object');
  const m = { ...raw };
  m.schema = m.schema === undefined ? 1 : m.schema;
  m.version = m.version === undefined ? '0.1.0' : m.version;
  m.icon = m.icon === undefined ? 'icon.png' : m.icon;
  m.entry = m.entry === undefined ? 'index.html' : m.entry;
  m.permissions = m.permissions === undefined ? 'web' : m.permissions;
  if (!Number.isInteger(m.schema) || m.schema < 0 || m.schema > 4294967295) bad('schema must be a whole number');
  if (!validId(m.id)) throw new ManifestError(`app id ${JSON.stringify(m.id)} must be 1-64 characters of a-z, 0-9 and -`);
  if (!isStr(m.name)) bad('name must be text');
  const name = m.name.trim();
  if (!name || len(name) > 64 || hasControl(m.name)) bad('name must be 1-64 characters with no line breaks or control characters');
  if (name.toLowerCase() === 'deskhatch') bad('the name "deskhatch" is reserved');
  if (!TIERS.includes(m.permissions)) bad('permissions must be web, desktop or full');
  const texts = [['version', m.version], ['description', m.description], ['author', m.author], ['homepage', m.homepage],
    ['tray.tooltip', m.tray && m.tray.tooltip]];
  for (const [what, v] of texts) {
    if (v === undefined || v === null) continue;
    if (!isStr(v) || hasControl(v) || len(v) > 500) bad(`${what} has line breaks or control characters, or is too long`);
  }
  if (!isStr(m.entry) || !safeRelPath(m.entry) || !files.has(m.entry)) throw new ManifestError(`the entry page ${JSON.stringify(m.entry)} is missing`);
  if (!isStr(m.icon) || !safeRelPath(m.icon)) bad('icon must be a path inside the package');
  const hosts = m.allowedHosts === undefined ? [] : m.allowedHosts;
  if (!Array.isArray(hosts) || hosts.length > 32 || !hosts.every(validHostEntry)) {
    bad('allowedHosts entries must be host names, optionally with https:// and a port (no http://)');
  }
  const hotkeys = m.hotkeys === undefined ? {} : m.hotkeys;
  if (!hotkeys || typeof hotkeys !== 'object' || Array.isArray(hotkeys)) bad('hotkeys must be an object');
  const hk = Object.entries(hotkeys);
  if (hk.length > 5) bad('at most 5 hotkeys');
  for (const [k, v] of hk) {
    if (hasControl(k) || Buffer.byteLength(k) > 64 || !validHotkey(v)) {
      bad(`hotkey ${JSON.stringify(k)} must use Ctrl, Alt, Cmd or Super and may not take a common shortcut`);
    }
  }
  const llm = m.llm === undefined ? {} : m.llm;
  if (!llm || typeof llm !== 'object' || Array.isArray(llm)) bad('llm must be an object');
  if (llm.endpoint !== undefined && (!isStr(llm.endpoint) || /[?#]/.test(llm.endpoint) || hasControl(llm.endpoint))) {
    bad('llm.endpoint may not contain a query or fragment');
  }
  for (const v of [llm.provider, llm.model]) {
    if (v !== undefined && (!isStr(v) || hasControl(v) || Buffer.byteLength(v) > 200)) bad('llm.provider and llm.model must be short, single-line values');
  }
  if (llm.system !== undefined && !isStr(llm.system)) bad('llm.system must be text');
  for (const k of ['window', 'tray']) {
    if (m[k] !== undefined && (!m[k] || typeof m[k] !== 'object' || Array.isArray(m[k]))) bad(`${k} must be an object`);
  }
  // The same types the runtime's serde structs require.
  const types = {
    window: { width: 'number', height: 'number', minWidth: 'number', minHeight: 'number', resizable: 'boolean', alwaysOnTop: 'boolean', transparent: 'boolean', decorations: 'boolean' },
    tray: { enabled: 'boolean', hideOnClose: 'boolean', tooltip: 'string' },
  };
  for (const [k, fields] of Object.entries(types)) {
    for (const [f, t] of Object.entries(fields)) {
      const v = m[k] && m[k][f];
      if (v === undefined || (f.startsWith('min') && v === null)) continue;
      if (typeof v !== t || (t === 'number' && !Number.isFinite(v))) bad(`${k}.${f} must be a ${t}`);
    }
  }
  return m;
}

/// Manifest for a bare HTML page, as `deskhatch install page.html` makes it.
function forHtml(name) {
  const n = cleanName(name);
  return { schema: 1, id: slugify(n), name: n, version: '0.1.0', icon: 'icon.png', entry: 'index.html', permissions: 'web' };
}

function htmlTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return null;
  const t = m[1].trim();
  return t ? cleanName(t) : null;
}

module.exports = { validate, forHtml, htmlTitle, cleanName, slugify, validId, hasControl, ManifestError, TIERS };
