'use strict';
// Small HTTP client for the native WebDAV and CalDAV connectors. HTTPS is required
// unless the host is loopback, credentials are never accepted in the URL, redirects
// are refused (so an authorization header cannot be forwarded to another origin), and
// every response is time- and size-capped.
//
// ETags, sync-tokens, and hrefs are opaque. Nothing here assumes a hash format.

const { fetchTextCapped } = require('../net/fetchtimeout');

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const normalizeBase = (raw, { allowHttpLoopback = true } = {}) => {
  const s = String(raw || '').trim();
  if (!s) throw new Error('Server URL is required.');
  let u;
  try { u = new URL(s); } catch { throw new Error('Server URL is not valid.'); }
  if (u.username || u.password) throw new Error('Put credentials in the username and password fields, not in the URL.');
  const loopback = LOOPBACK.has(u.hostname) || u.hostname.endsWith('.localhost');
  if (u.protocol === 'http:' && !(allowHttpLoopback && loopback)) throw new Error('Use an HTTPS URL. Plain HTTP is allowed only for a loopback test server.');
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Server URL must use HTTPS.');
  if (u.pathname.includes('..')) throw new Error('Server path must not contain "..".');
  return u;
};

const basicAuth = (user, password) => {
  if (!user) return '';
  return 'Basic ' + Buffer.from(`${user}:${password || ''}`, 'utf8').toString('base64');
};

const withAuth = (headers, config) => {
  const h = { ...(headers || {}) };
  const auth = basicAuth(config.username, config.password);
  if (auth) h.authorization = auth;
  return h;
};

// Join a base URL and a relative path without letting an absolute href escape the
// configured origin. Returns an absolute URL string.
const joinUrl = (base, rel) => {
  const b = base instanceof URL ? base : new URL(base);
  let r = String(rel == null ? '' : rel).trim();
  if (!r) return b.toString();
  if (/^https?:\/\//i.test(r)) {
    const u = new URL(r);
    if (u.origin !== b.origin) throw new Error('The server returned a link to another origin; refusing to follow it.');
    return u.toString();
  }
  r = r.replace(/^\/+/, '');
  const prefix = b.pathname.endsWith('/') ? b.pathname : b.pathname + '/';
  return new URL(prefix + r, b.origin).toString();
};

// Resolve a DAV href against the server origin. An absolute-path href ("/dav/x") is
// rooted at the origin; a relative href is joined under the collection path. The result
// must stay on the configured origin.
const resolveHref = (base, href) => {
  const b = base instanceof URL ? base : new URL(base);
  const raw = String(href || '').trim();
  if (/^https?:\/\//i.test(raw)) {
    const u = new URL(raw);
    if (u.origin !== b.origin) throw new Error('The server returned a link to another origin; refusing to follow it.');
    return u.toString();
  }
  if (raw.startsWith('/')) {
    const u = new URL(raw, b.origin);
    if (u.origin !== b.origin) throw new Error('The server returned a link to another origin; refusing to follow it.');
    return u.toString();
  }
  return joinUrl(b, raw);
};

const asCollection = (url) => { const s = String(url || ''); return s.endsWith('/') ? s : s + '/'; };

const decodeHref = (href) => {
  try { return decodeURIComponent(href); } catch { return href; }
};

const requestText = async (url, { method = 'GET', headers = {}, body = '', timeoutMs = 30000, maxBytes = 4 * 1024 * 1024, signal = null, dispatcher = null } = {}) => {
  const { res, text } = await fetchTextCapped(url, {
    method, headers, body: body || undefined, redirect: 'error', ...(dispatcher ? { dispatcher } : {}),
  }, { timeoutMs, maxBytes, extSignal: signal });
  return { status: res.status, headers: res.headers, text };
};

// Fetch a body as BYTES with one timeout spanning headers and the body read, plus a
// running size cap. Used for resources whose charset is declared inside the payload
// (email, calendar, HTML) and must not be guessed by a text decode.
const requestBuffer = async (url, { method = 'GET', headers = {}, timeoutMs = 30000, maxBytes = 4 * 1024 * 1024, signal = null, dispatcher = null } = {}) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  const onExt = () => controller.abort();
  if (signal) { if (signal.aborted) controller.abort(); else signal.addEventListener('abort', onExt, { once: true }); }
  try {
    const doFetch = dispatcher ? require('undici').fetch : fetch;
    const res = await doFetch(url, { method, headers, redirect: 'error', signal: controller.signal, ...(dispatcher ? { dispatcher } : {}) });
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? ' The server rejected the credentials.' : '';
      throw new Error(`Server returned ${res.status}.${hint}`);
    }
    const declared = Number(res.headers.get('content-length')) || 0;
    if (declared && declared > maxBytes) throw new Error('Resource exceeds the size cap.');
    const chunks = [];
    let total = 0;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { try { await reader.cancel(); } catch { /* best-effort */ } throw new Error('Resource exceeds the size cap.'); }
        chunks.push(Buffer.from(value));
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('Resource exceeds the size cap.');
      return { status: res.status, headers: res.headers, buffer: buf };
    }
    return { status: res.status, headers: res.headers, buffer: Buffer.concat(chunks, total) };
  } finally {
    clearTimeout(timer);
    if (signal) { try { signal.removeEventListener('abort', onExt); } catch { /* best-effort */ } }
  }
};

// One idempotent request with a small bounded retry for 429/5xx. Non-idempotent
// methods are not used by these connectors (they are read-only).
const requestWithRetry = async (url, opts = {}) => {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await requestText(url, opts);
      if (r.status === 429 || r.status === 503 || r.status === 502 || r.status === 504) {
        lastErr = new Error(`Server returned ${r.status}.`);
        if (attempt === 0) { await new Promise(resolve => setTimeout(resolve, 300)); continue; }
        throw lastErr;
      }
      if (r.status < 200 || r.status >= 300) {
        const hint = r.status === 401 || r.status === 403 ? ' The server rejected the credentials.' : '';
        throw new Error(`Server returned ${r.status}.${hint}`);
      }
      return r;
    } catch (e) {
      lastErr = e;
      if (attempt === 0 && /fetch|network|ECONN|ETIMEDOUT|aborted/i.test(String(e && e.message))) {
        await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error('Request failed.');
};

module.exports = { normalizeBase, basicAuth, withAuth, joinUrl, asCollection, resolveHref, decodeHref, requestText, requestBuffer, requestWithRetry, LOOPBACK };
