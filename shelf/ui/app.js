// deskhatch shelf UI. No framework, no innerHTML: every piece of data goes in as text.
'use strict';

let CFG = { user: null, allowPublic: false, remix: false };

function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'text') n.textContent = v;
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
}

function toast(msg, err) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = err ? 'toast err' : 'toast';
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, err ? 6000 : 3000);
}

async function api(path, opts = {}) {
  const headers = { 'X-Shelf': '1', ...(opts.headers || {}) };
  let body = opts.body;
  if (body && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(path, { method: opts.method || 'GET', headers, body, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const when = (iso) => { try { return new Date(iso).toLocaleString(); } catch (_) { return iso; } };
const main = () => document.getElementById('main');
const show = (...nodes) => main().replaceChildren(...nodes);

// --- header ---------------------------------------------------------------------------------

function renderNav() {
  const nav = document.getElementById('nav');
  const u = CFG.user;
  nav.replaceChildren(
    u ? el('a', { href: '#/publish', class: 'button primary', text: 'Publish' }) : null,
    u ? el('a', { href: `#/author/${encodeURIComponent(u.name)}`, class: 'button', text: u.name }) : null,
    u && u.role === 'admin' ? el('a', { href: '#/admin', class: 'button', text: 'People' }) : null,
    u ? el('button', { onclick: logout, text: 'Sign out' }) : el('a', { href: '#/login', class: 'button primary', text: 'Sign in' }),
  );
}

async function logout() {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  CFG.user = null;
  renderNav();
  location.hash = '#/';
}

// --- list -------------------------------------------------------------------------------------

function card(a) {
  return el('a', { class: 'card', href: `#/app/${a.slug}` },
    el('div', { class: 'name' }, a.name,
      a.pinned ? el('span', { class: 'badge pin', text: 'pinned' }) : null,
      el('span', { class: `badge ${a.tier}`, text: a.tier }),
      a.visibility !== 'team' ? el('span', { class: 'badge', text: a.visibility }) : null),
    el('div', { class: 'meta', text: `${a.owner} · v${a.version} · ${a.counts.views} views · ${a.counts.installs} installs · ${a.counts.remixes} remixes` }),
    a.description ? el('div', { class: 'desc', text: a.description }) : null,
    a.tags.length ? el('div', { class: 'tags' }, a.tags.map((t) => el('span', { class: 'tag', text: t }))) : null);
}

async function renderList({ q = '', tag = '', owner = '' } = {}) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (tag) params.set('tag', tag);
  if (owner) params.set('owner', owner);
  const { apps } = await api('/api/apps?' + params);
  const title = owner ? `Apps by ${owner}` : tag ? `Tagged ${tag}` : q ? `Search: ${q}` : 'Apps';
  const tags = [...new Set(apps.flatMap((a) => a.tags))].sort();
  show(
    el('h2', { text: title }),
    !owner && !tag && tags.length ? el('div', { class: 'tags top' },
      tags.map((t) => el('a', { class: 'tag', href: `#/tag/${encodeURIComponent(t)}`, text: t }))) : null,
    apps.length ? el('div', { class: 'grid' }, apps.map(card)) : el('div', { class: 'empty' },
      el('p', { text: CFG.user ? 'Nothing here yet.' : 'Sign in to see your team\'s apps.' }),
      CFG.user ? el('p', {}, 'Publish an HTML page or a .hatch package, or from a terminal: ', el('code', { text: 'npx deskhatch publish page.html' })) : null),
  );
}

// --- app page ---------------------------------------------------------------------------------

async function renderApp(slug) {
  const a = await api(`/api/apps/${encodeURIComponent(slug)}`);
  const frame = el('iframe', { class: 'frame', sandbox: 'allow-scripts allow-modals', referrerpolicy: 'no-referrer', title: `Preview of ${a.name}` });
  const installBox = el('div', { class: 'panel', hidden: true });
  const side = el('div', { class: 'side' });

  const loadPreview = async (version) => {
    const { url } = await api(`/api/apps/${encodeURIComponent(slug)}/preview`, { method: 'POST', body: { version } });
    frame.src = url;
  };

  const install = async () => {
    const { url, command } = await api(`/api/apps/${encodeURIComponent(slug)}/link`, { method: 'POST', body: {} });
    installBox.hidden = false;
    installBox.replaceChildren(
      el('strong', { text: 'Install on this computer' }),
      el('a', { class: 'button primary', href: url, download: `${slug}.hatch`, text: 'Download .hatch' }),
      el('div', { class: 'hint', text: 'Double-click the file. deskhatch shows what the app asks for and waits for your yes.' }),
      el('div', { class: 'hint', text: 'Or in a terminal:' }),
      el('div', { class: 'code', text: command }),
      el('button', { onclick: () => navigator.clipboard.writeText(command).then(() => toast('Copied')), text: 'Copy command' }),
      el('div', { class: 'hint', text: 'The link works for one hour.' }),
    );
  };

  side.append(
    el('div', { class: 'panel' },
      el('h2', {}, a.name, el('span', { class: `badge ${a.tier}`, text: a.tier })),
      a.description ? el('div', { class: 'desc', text: a.description }) : null,
      el('div', { class: 'meta' }, 'by ', el('a', { href: `#/author/${encodeURIComponent(a.owner)}`, text: a.owner }),
        ` · v${a.version} · ${a.visibility} · updated ${when(a.updated)}`),
      a.parent ? el('div', { class: 'meta' }, 'remix of ', el('a', { href: `#/app/${a.parent.slug}`, text: `${a.parent.slug} v${a.parent.version}` })) : null,
      el('div', { class: 'meta', text: `${a.counts.views} views · ${a.counts.installs} installs · ${a.counts.remixes} remixes` }),
      a.asks.length ? el('div', { class: 'warn' }, 'Installing asks for: ', a.asks.join('; ')) : el('div', { class: 'hint', text: 'Installs at the web tier: no network, no files.' }),
      a.tags.length ? el('div', { class: 'tags' }, a.tags.map((t) => el('a', { class: 'tag', href: `#/tag/${encodeURIComponent(t)}`, text: t }))) : null,
      el('div', { class: 'actions' }, el('button', { class: 'primary', onclick: () => install().catch((e) => toast(e.message, true)), text: 'Install' }))),
    installBox,
  );

  if (CFG.user && CFG.remix) {
    const req = el('textarea', { placeholder: 'What should be different? e.g. "dark theme, and add a CSV export button"', maxlength: 4000 });
    const go = el('button', { class: 'primary', text: 'Remix' });
    go.addEventListener('click', async () => {
      go.disabled = true; go.textContent = 'The model is working…';
      try {
        const r = await api(`/api/apps/${encodeURIComponent(slug)}/remix`, { method: 'POST', body: { request: req.value } });
        toast('Remix saved as a private app');
        location.hash = `#/app/${r.app.slug}`;
      } catch (e) { toast(e.message, true); }
      go.disabled = false; go.textContent = 'Remix';
    });
    side.append(el('div', { class: 'panel' }, el('strong', { text: 'Remix' }),
      el('div', { class: 'hint', text: 'Makes your own copy, changed by the team\'s model. It starts private.' }), req, go));
  }

  const rows = a.history.map((v) => el('tr', {},
    el('td', { text: `v${v.n}${v.current ? ' (current)' : ''}` }),
    el('td', { text: `${when(v.at)} · ${v.by}` }),
    el('td', { text: v.notes }),
    el('td', {},
      el('button', { onclick: () => loadPreview(v.n).catch((e) => toast(e.message, true)), text: 'View' }),
      a.canEdit && !v.current ? el('button', {
        onclick: async () => {
          try { await api(`/api/apps/${encodeURIComponent(slug)}/current`, { method: 'POST', body: { version: v.n } }); toast(`v${v.n} is current again`); route(); } catch (e) { toast(e.message, true); }
        }, text: 'Make current',
      }) : null)));
  side.append(el('div', { class: 'panel' }, el('strong', { text: 'Versions' }), el('table', {}, el('tbody', {}, rows))));

  if (a.canEdit) {
    const vis = el('select', {}, ['private', 'team', ...(CFG.allowPublic || a.visibility === 'public' ? ['public'] : [])]
      .map((v) => el('option', { value: v, selected: v === a.visibility, text: v })));
    const tags = el('input', { value: a.tags.join(', ') });
    const desc = el('input', { value: a.description, maxlength: 500 });
    const save = async () => {
      try { await api(`/api/apps/${encodeURIComponent(slug)}/settings`, { method: 'POST', body: { visibility: vis.value, tags: tags.value, description: desc.value } }); toast('Saved'); route(); } catch (e) { toast(e.message, true); }
    };
    const del = async () => {
      if (!confirm(`Delete "${a.name}" and all its versions?`)) return;
      try { await api(`/api/apps/${encodeURIComponent(slug)}`, { method: 'DELETE' }); toast('Deleted'); location.hash = '#/'; } catch (e) { toast(e.message, true); }
    };
    side.append(el('div', { class: 'panel' }, el('strong', { text: 'Settings' }),
      el('label', {}, 'Who can see it', vis), el('label', {}, 'Tags, comma separated', tags), el('label', {}, 'Description', desc),
      el('div', { class: 'actions' }, el('button', { class: 'primary', onclick: save, text: 'Save' }),
        CFG.user.role === 'admin' ? el('button', {
          onclick: async () => { try { await api(`/api/apps/${encodeURIComponent(slug)}/settings`, { method: 'POST', body: { pinned: !a.pinned } }); route(); } catch (e) { toast(e.message, true); } },
          text: a.pinned ? 'Unpin' : 'Pin to top',
        }) : null,
        el('button', { class: 'danger', onclick: del, text: 'Delete' })),
      el('div', { class: 'hint' }, 'Publish a new version: ', el('code', { text: `npx deskhatch publish <file> --slug ${slug}` }))));
  }

  show(el('div', { class: 'layout' }, el('div', {}, frame,
    el('div', { class: 'hint', text: 'Preview without network, files or a model. Install the app to use them.' })), side));
  loadPreview().catch((e) => toast(e.message, true));
}

// --- publish ----------------------------------------------------------------------------------

function renderPublish() {
  if (!CFG.user) { location.hash = '#/login'; return; }
  const file = el('input', { type: 'file', accept: '.html,.htm,.hatch', required: true });
  const name = el('input', { maxlength: 64, placeholder: 'from the page title if empty' });
  const slug = el('input', { maxlength: 64, pattern: '[a-z0-9][a-z0-9-]*', placeholder: 'to publish a new version of an existing app' });
  const tags = el('input', { placeholder: 'finance, internal-tools' });
  const vis = el('select', {}, ['team', 'private', ...(CFG.allowPublic ? ['public'] : [])].map((v) => el('option', { value: v, text: v })));
  const notes = el('input', { maxlength: 500, placeholder: 'what changed' });
  const go = el('button', { class: 'primary', type: 'submit', text: 'Publish' });
  const form = el('form', { class: 'stack' },
    el('h2', { text: 'Publish an app' }),
    el('label', {}, 'HTML page or .hatch package', file),
    el('label', {}, 'Name', name), el('label', {}, 'Slug (optional)', slug), el('label', {}, 'Tags', tags),
    el('label', {}, 'Who can see it', vis), el('label', {}, 'Notes', notes), go,
    el('div', { class: 'hint' }, 'From a terminal: ', el('code', { text: 'npx deskhatch publish page.html --shelf <url>' })));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = file.files[0];
    if (!f) return;
    if (f.size > CFG.maxBody) { toast('The file is larger than this shelf accepts', true); return; }
    const q = new URLSearchParams();
    for (const [k, v] of [['name', name.value], ['slug', slug.value], ['tags', tags.value], ['visibility', vis.value], ['notes', notes.value]]) if (v.trim()) q.set(k, v.trim());
    go.disabled = true;
    try {
      const r = await api('/api/apps?' + q, { method: 'POST', body: f, headers: { 'Content-Type': 'application/octet-stream' } });
      toast(`Published v${r.version}`);
      location.hash = `#/app/${r.app.slug}`;
    } catch (e) { toast(e.message, true); }
    go.disabled = false;
  });
  show(form);
}

// --- sign in ----------------------------------------------------------------------------------

function renderLogin() {
  const token = el('input', { type: 'password', autocomplete: 'off', placeholder: 'dhs_…', required: true });
  const form = el('form', { class: 'stack' }, el('h2', { text: 'Sign in' }),
    el('label', {}, 'Your shelf token', token),
    el('div', { class: 'hint', text: 'An admin gives you a token. It stays in this browser as a session cookie, not in the page.' }),
    el('button', { class: 'primary', type: 'submit', text: 'Sign in' }));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      CFG.user = await api('/api/login', { method: 'POST', body: { token: token.value } });
      renderNav();
      location.hash = '#/';
    } catch (e) { toast(e.message, true); }
  });
  show(form);
}

// --- people (admin) ---------------------------------------------------------------------------

async function renderAdmin() {
  const { users } = await api('/api/users');
  const name = el('input', { placeholder: 'alice', pattern: '[a-z0-9][a-z0-9._-]*', required: true });
  const role = el('select', {}, el('option', { value: 'member', text: 'member' }), el('option', { value: 'admin', text: 'admin' }));
  const out = el('div', { class: 'panel', hidden: true });
  const showToken = (who, token) => {
    out.hidden = false;
    out.replaceChildren(el('strong', { text: `Token for ${who}. It is shown once.` }), el('div', { class: 'code', text: token }),
      el('button', { onclick: () => navigator.clipboard.writeText(token).then(() => toast('Copied')), text: 'Copy' }));
  };
  const form = el('form', { class: 'actions' }, name, role, el('button', { class: 'primary', type: 'submit', text: 'Add person' }));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try { const r = await api('/api/users', { method: 'POST', body: { name: name.value, role: role.value } }); await renderAdmin(); document.querySelector('main').append(out); showToken(r.name, r.token); } catch (e) { toast(e.message, true); }
  });
  const rows = users.map((u) => el('tr', {}, el('td', { text: u.name }), el('td', { text: u.role }), el('td', { text: when(u.created) }),
    el('td', {},
      el('button', { onclick: async () => { try { const r = await api(`/api/users/${encodeURIComponent(u.name)}/token`, { method: 'POST' }); showToken(u.name, r.token); } catch (e) { toast(e.message, true); } }, text: 'New token' }),
      u.name !== CFG.user.name ? el('button', { class: 'danger', onclick: async () => { if (!confirm(`Remove ${u.name}?`)) return; try { await api(`/api/users/${encodeURIComponent(u.name)}`, { method: 'DELETE' }); renderAdmin(); } catch (e) { toast(e.message, true); } }, text: 'Remove' }) : null)));
  show(el('h2', { text: 'People' }), form, el('table', {}, el('thead', {}, el('tr', {}, el('th', { text: 'name' }), el('th', { text: 'role' }), el('th', { text: 'added' }), el('th', {}))), el('tbody', {}, rows)), out);
}

// --- routing ----------------------------------------------------------------------------------

async function route() {
  const h = location.hash.replace(/^#\/?/, '');
  const [page, arg] = h.split('/');
  const value = arg ? decodeURIComponent(arg) : '';
  try {
    if (page === 'app' && value) await renderApp(value);
    else if (page === 'publish') renderPublish();
    else if (page === 'login') renderLogin();
    else if (page === 'admin') await renderAdmin();
    else if (page === 'author' && value) await renderList({ owner: value });
    else if (page === 'tag' && value) await renderList({ tag: value });
    else if (page === 'search') await renderList({ q: value });
    else await renderList();
  } catch (e) {
    show(el('div', { class: 'empty', text: e.message }));
  }
}

window.addEventListener('hashchange', route);
document.addEventListener('DOMContentLoaded', async () => {
  try { CFG = await api('/api/config'); } catch (_) {}
  renderNav();
  const s = document.getElementById('search');
  let t;
  s.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { location.hash = s.value.trim() ? `#/search/${encodeURIComponent(s.value.trim())}` : '#/'; }, 250); });
  route();
});
