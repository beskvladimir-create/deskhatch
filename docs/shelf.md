# deskhatch shelf — architecture and threat model

The shelf is a small web server a team runs on its own machine. People and agents publish
deskhatch apps to it (a `.hatch` package or a bare HTML page), others browse, preview,
install them with one click, remix them with the team's model, and roll back to any version.
It is the open, self-hosted counterpart of a vendor-run artifact gallery: any model, any
source of HTML, your server, your data.

## Components

```
cli/index.js            npx entry: shelf, publish, mcp, install <url> (no runtime needed for these)
shelf/server.js         HTTP server, two listeners: the shelf UI/API and the content origin
shelf/store.js          data folder: db.json (atomic writes), content-addressed blobs, secret
shelf/zip.js            zip reader and writer, no dependencies, hostile-input limits
shelf/manifest.js       app.json validation, the same rules as runtime/src/manifest.rs
shelf/remix.js          remix through any OpenAI-compatible endpoint (Ollama by default)
shelf/mcp.js            stdio MCP server: search, get, publish
shelf/client.js         publish and download used by the CLI and MCP
shelf/ui/               the web UI: static files, no inline script, no framework
shelf/Dockerfile        one-command deployment, non-root, one volume
```

No npm dependencies. Node 18 or newer. Nothing in the signed runtime changes: a shelf app
installs through the runtime's existing install path and its consent dialog.

### Data folder

```
<data>/
  db.json        users, sessions, apps, versions, counters (written to a temp file, then renamed)
  blobs/ab/…     file contents, named by their SHA-256; never by a user-supplied name
  secret         32 random bytes for signing preview and download links (mode 0600)
```

The server holds the database in memory and serialises writes. Designed for a team: hundreds
of apps and users, not a public app store.

## Two origins

The UI and API are served from one origin (default `http://127.0.0.1:8787`), app content from
another (default `http://127.0.0.1:8788`). In production put both behind TLS on two
host names, for example `shelf.example.com` and `shelf-content.example.com`.

App HTML is untrusted. It is never served from the UI origin.

## Roles and visibility

- **admin**: everything, including tokens, pinning and other people's apps.
- **member**: publish, remix, manage own apps, see team apps.
- **anonymous**: only `public` apps, and only if the server runs with `--allow-public`.

Each app is `private` (owner and admins), `team` (any signed-in member, the default) or
`public`. Remixes start `private`.

## Versions

Every publish to an existing app by its owner (or an admin) adds a version. Versions are never
changed or deleted while the app exists; rollback moves the app's current pointer. Deleting an
app removes its record; blobs no longer referenced are swept.

## Remix

The member writes what to change. The server sends the app's entry HTML (up to 256 KB) and the
request to the team's model (`--llm-endpoint`, `--llm-model`, key in `DESKHATCH_SHELF_LLM_KEY`),
validates the reply as a single HTML document, and saves a new private app whose other files
are copied from the parent. The parent is recorded. The model key never leaves the server.

## Threat model

Attackers considered:

1. A member who publishes hostile HTML.
2. A web page in another tab of a member's browser (CSRF, DNS rebinding).
3. A prompt-injected agent with an MCP connection.
4. Someone on the network with no token.
5. A hostile package file (zip tricks) and a hostile model reply.

| Threat | Defence |
|---|---|
| App HTML steals the session or calls the API as the viewer | Content is served only from the content origin; the response carries `Content-Security-Policy: sandbox allow-scripts allow-modals`, so even opened directly it runs in an opaque origin with no cookies or storage; the UI frames it with the same sandbox. |
| App phones home, exfiltrates what the viewer types, loads trackers | Content CSP: `default-src 'none'`, scripts, styles, images and fonts only from the content origin (plus inline and `data:`), `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `frame-ancestors` = the UI origin. Same rule as the runtime's `web` tier. |
| App leaks data over WebRTC, which no browser's CSP covers yet (Chromium 158 ignores the `webrtc` directive) | Two layers that do not depend on each other. **No child document can run code:** the only element that ever carries the response's script nonce is the preview shim, where the browser hides it; the app's scripts are started by the shim and admitted by `'strict-dynamic'`, there is no `'unsafe-inline'`, and the CSP text is hidden from violation events, so a document the page might build inside a frame has no way to run a script. **No child document gets built:** `require-trusted-types-for 'script'` makes the browser pass every string that becomes markup through the shim's policy, which refuses `srcdoc`, shadow roots and frame elements by a scanner that uses only functions captured before page code runs; the page cannot create policies of its own. The app's markup is read by the browser's parser, never by a regular expression. In the app's own window the shim removes the WebRTC constructors and `mediaDevices`. Non-HTML responses run no script at all. |
| App reads another app's content or a private app's files | Content URLs carry a capability: `/c/<version>.<expiry>.<hmac>/…`, signed with the server secret, valid one hour, issued only to someone allowed to see the app. No listing on the content origin. |
| Capability leaks through `Referer` | `Referrer-Policy: no-referrer` on both origins; the content CSP blocks third-party requests anyway. |
| UI XSS through names, descriptions, tags | The UI never uses `innerHTML` with data; all text goes through `textContent`. UI CSP: `script-src 'self'`, no inline script, `frame-ancestors 'none'`. Text fields are validated (no control characters, length limits) on the server. |
| CSRF | Session cookie is `HttpOnly`, `SameSite=Strict`, `Secure` on https. Every state-changing request with a cookie must carry `X-Shelf: 1` and an `Origin` equal to the UI origin; no CORS is ever granted. Token requests use `Authorization: Bearer`. |
| DNS rebinding against a shelf on localhost | Both listeners refuse requests whose `Host` is not the configured one. |
| Token theft from the database | Tokens and session ids are stored only as SHA-256 hashes. Tokens are 256-bit random, shown once. |
| Password guessing | No passwords; tokens are 256-bit random. After ten failed sign-ins per address in ten minutes, further failures are refused, but a valid token always signs in, so nobody can lock others out. Behind a reverse proxy start with `--trust-proxy`; the address is then the last hop the proxy added, not anything the client sends. |
| A new person inherits a removed person's apps | A removed name is retired and never issued again. |
| Zip slip, duplicate names, links, zip bombs | Own reader: refuses local headers that name a different file than the directory, entries that share or overlap data (so the work is bounded by the upload's size), `..`, `.`, absolute paths, backslashes, names that collide case-insensitively, symlink entries, encryption, zip64, more than 5,000 entries, more than 200 MB actually inflated (counted while inflating, not from headers), nesting deeper than 32. |
| Hostile `app.json` | Same validation as the runtime: id, name and text fields without control characters, hosts, hotkeys, endpoint. The shelf shows the tier the app asks for; the runtime's consent dialog asks again on install. |
| A shelf app gets more than the user agreed to | Installation goes through `deskhatch install`, which shows what a package asks for and waits for a yes. The shelf cannot install anything by itself. |
| Downloaded `.hatch` differs from what was previewed | Download and preview are built from the same version record and the same blobs. |
| Oversized requests, slow bodies | Body limit (64 MB by default), request timeout, JSON bodies limited to 1 MB. A version's package is built once and served from disk; counters are written in batches. |
| Remix used to flood the model | At most 20 remixes per person per hour, counted before the request is read. |
| Prompt-injected agent publishes secrets via MCP | MCP publishes only HTML text or `.html` / `.hatch` files under 64 MB, and every MCP publish is `private` unless the call says otherwise; the token comes from the environment, never from a tool argument. |
| Hostile model reply in a remix | Treated like any published HTML: validated, sandboxed, private by default. |
| Model key leak | The key is read from the server's environment, sent only to the configured endpoint, never stored in the database and never sent to a browser. |
| Running as root, writable image | Docker image runs as an unprivileged user with one writable volume. |

Known limits:

- In the app's own window, WebRTC is removed by the shim, in the same JavaScript realm as
  the app. The two layers above keep the app from getting a fresh window; a browser bug that
  hands it one anyway, or a way to run script in a child document without the nonce, would
  reopen that channel. Every other network path is closed by the browser. Until browsers
  enforce a `webrtc` CSP directive, treat the preview's WebRTC block as strong but not
  absolute, and do not preview apps from people you would not let run code on your machine.
- In the preview, inline `on*` handlers run as functions rather than as attribute handlers
  (so the rarely used `with (form)` scope is missing), scripts run once the page is parsed,
  and the browser console shows one CSP notice per inline handler as the shim reads the page.
  The nonce is hidden from page code, and `document.open`/`document.write`, `setHTML` and
  `parseHTML` (and their `Unsafe` forms) are not available in the preview, because the main
  parser behind them builds shadow roots no observer can see.
  The installed app runs the original HTML unchanged.
- Resource hints: the shim drops `dns-prefetch`, `preconnect`, `prefetch` and `prerender`
  links from the app's markup, refuses `<link>` in written markup, and content responses
  carry `X-DNS-Prefetch-Control: off`. A `<link>` element made with `createElement` is not a
  markup sink; whether a browser resolves its host is outside what the shelf controls.
- Preview and download links are capabilities, not bound to a person. Anyone given a link
  can use it for up to an hour, and making an app private or removing a person does not
  revoke links already issued.
- Opened as a top-level page rather than inside the shelf, a preview can navigate itself
  to another site, as any link can.
- Publishing to a slug that someone else owns says the slug is not available, which shows
  that it exists.

Out of scope: a malicious admin; compromise of the machine running the shelf; bugs in the
browser's sandbox; resource exhaustion by a signed-in member beyond the size limits; a shelf
exposed to the internet without TLS.
