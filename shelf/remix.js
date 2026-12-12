// Remix: change an app's entry page with the team's model through any OpenAI-compatible endpoint.
// The key is read from the server's environment and is sent only to the configured endpoint.
'use strict';

const MAX_INPUT = 256 * 1024;
const MAX_REPLY = 1024 * 1024;

const HATCH_API_DOC = `
The page runs inside deskhatch, a desktop runtime. A global \`hatch\` object is available:
  await hatch.llm.chat("prompt") -> string reply from the user's configured model
  await hatch.store.get("key") / await hatch.store.set("key", value) -> persistent per-app JSON store (use instead of localStorage)
  await hatch.notify("Title", "Body")   (permissions: desktop or full)
  await hatch.fs.pickFolder() / list(path) / readText(path) / writeText(path, text)   (desktop/full)
  await hatch.openUrl("https://...")    (desktop/full)
  hatch.on("hotkey", (name) => ...)
Rules: ONE complete HTML file with inline <style> and <script>; no external CDNs, fonts or network calls;
plain modern JS, no frameworks; keep a meaningful <title>; persist data with hatch.store;
wrap hatch calls in try/catch. Return only the HTML, no markdown fences or commentary.`;

function extractHtml(text) {
  if (typeof text !== 'string') return null;
  let t = text.trim();
  const fence = /```(?:html)?\s*\n([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  const lower = t.toLowerCase();
  const start = lower.indexOf('<!doctype html') >= 0 ? lower.indexOf('<!doctype html') : lower.indexOf('<html');
  const end = lower.lastIndexOf('</html>');
  if (start < 0 || end < start) return null;
  return t.slice(start, end + 7);
}

async function remix({ html, request, tier, endpoint, model, key, timeoutMs = 300000, fetchImpl = fetch }) {
  if (typeof request !== 'string' || !request.trim()) throw new Error('say what to change');
  if (request.length > 4000) throw new Error('the request is longer than 4000 characters');
  if (Buffer.byteLength(html) > MAX_INPUT) throw new Error('this app\'s page is larger than 256 KB; remix it locally');
  const url = endpoint.replace(/\/+$/, '') + '/chat/completions';
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const body = {
    model,
    temperature: 0.3,
    max_tokens: 16000,
    messages: [
      { role: 'system', content: `You are a senior front-end engineer. You modify an existing single-file HTML app as the user asks and return the complete new file.\n${HATCH_API_DOC}\nPermission tier of this app: ${tier}. Only use APIs allowed for that tier. Keep everything the user did not ask to change.` },
      { role: 'user', content: `Here is the current app:\n\n${html}\n\nChange it like this:\n${request}\n\nReturn only the complete HTML file.` },
    ],
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let raw;
  try {
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal, redirect: 'error' });
    if (!res.ok) throw new Error(`the model endpoint answered ${res.status}`);
    // Read the body under the same timeout, and stop at a size cap.
    const chunks = [];
    let got = 0;
    for await (const c of res.body) {
      got += c.length;
      if (got > MAX_REPLY * 4) { ac.abort(); throw new Error('the model reply is too large'); }
      chunks.push(Buffer.from(c));
    }
    raw = Buffer.concat(chunks).toString('utf8');
  } catch (e) {
    throw new Error(/answered|too large/.test(e.message) ? e.message : 'the model endpoint did not answer');
  } finally {
    clearTimeout(timer);
  }
  let text;
  try { text = JSON.parse(raw).choices[0].message.content; } catch (_) { throw new Error('the model endpoint returned something that is not a chat completion'); }
  const out = extractHtml(text);
  if (!out) throw new Error('the model did not return an HTML document');
  if (Buffer.byteLength(out) > MAX_REPLY) throw new Error('the model reply is too large');
  return out;
}

module.exports = { remix, extractHtml };
