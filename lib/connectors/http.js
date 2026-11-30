'use strict';
// Small HTTP client for the native WebDAV and CalDAV connectors. HTTPS is required
// unless the host is loopback, credentials are never accepted in the URL, redirects
// are refused (so an authorization header cannot be forwarded to another origin), and
// every response is time- and size-capped.
//
// ETags, sync-tokens, and hrefs are opaque. Nothing here assumes a hash format.

const crypto = require('crypto');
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

const withAuth = (headers, config = {}) => {
  const h = { ...(headers || {}) };
  if (config.authType === 'bearer') {
    if (config.accessToken) h.authorization = `Bearer ${config.accessToken}`;
    return h;
  }
  if (config.authType === 'digest') return h;   // added after the 401 challenge
  const auth = basicAuth(config.username, config.password);
  if (auth) h.authorization = auth;
  return h;
};

const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');

const parseDigestChallenge = (value) => {
  const s = String(value || '');
  if (!/^digest\s/i.test(s)) return null;
  const out = Object.create(null);
  const re = /(\w+)=("(?:\\.|[^"])*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2].trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    out[m[1].toLowerCase()] = v;
  }
  return out.realm && out.nonce ? out : null;
};

const digestAuthHeader = (challenge, config, method, url) => {
  const u = new URL(url);
  const uri = u.pathname + u.search;
  const algorithm = String(challenge.algorithm || 'MD5').toUpperCase();
  let ha1 = md5(`${config.username}:${challenge.realm}:${config.password}`);
  const cnonce = crypto.randomBytes(8).toString('hex');
  if (algorithm === 'MD5-SESS') ha1 = md5(`${ha1}:${challenge.nonce}:${cnonce}`);
  const ha2 = md5(`${method}:${uri}`);
  const nc = '00000001';
  const qop = String(challenge.qop || '').split(',').map(x => x.trim()).find(x => x === 'auth') || '';
  const response = qop
    ? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5(`${ha1}:${challenge.nonce}:${ha2}`);
  const parts = [
    `username="${String(config.username).replace(/"/g, '\\"')}"`,
    `realm="${challenge.realm}"`, `nonce="${challenge.nonce}"`, `uri="${uri}"`,
    `response="${response}"`, `algorithm=${algorithm}`,
  ];
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`);
  return 'Digest ' + parts.join(', ');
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

const requestText = async (url, { method = 'GET', headers = {}, body = '', timeoutMs = 30000, maxBytes = 4 * 1024 * 1024, signal = null, dispatcher = null, auth = null } = {}) => {
  const { res, text } = await fetchTextCapped(url, {
    method, headers, body: body || undefined, redirect: 'error', ...(dispatcher ? { dispatcher } : {}),
  }, { timeoutMs, maxBytes, extSignal: signal });
  if (res.status === 401 && auth && auth.authType === 'digest') {
    const challengeRaw = res.headers.get('www-authenticate');
    const challenge = parseDigestChallenge(challengeRaw);
    if (challenge && auth.username) {
      const retry = await fetchTextCapped(url, {
        method,
        headers: { ...headers, authorization: digestAuthHeader(challenge, auth, method, url) },
        body: body || undefined, redirect: 'error', ...(dispatcher ? { dispatcher } : {}),
      }, { timeoutMs, maxBytes, extSignal: signal });
      return { status: retry.res.status, headers: retry.res.headers, text: retry.text };
    }
  }
  return { status: res.status, headers: res.headers, text };
};

// Fetch a body as BYTES with one timeout spanning headers and the body read, plus a
// running size cap. Used for resources whose charset is declared inside the payload
// (email, calendar, HTML) and must not be guessed by a text decode.
const requestBuffer = async (url, { method = 'GET', headers = {}, timeoutMs = 30000, maxBytes = 4 * 1024 * 1024, signal = null, dispatcher = null, auth = null } = {}) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  const onExt = () => controller.abort();
  if (signal) { if (signal.aborted) controller.abort(); else signal.addEventListener('abort', onExt, { once: true }); }
  try {
    const doFetch = dispatcher ? require('undici').fetch : fetch;
    let res = await doFetch(url, { method, headers, redirect: 'error', signal: controller.signal, ...(dispatcher ? { dispatcher } : {}) });
    if (res.status === 401 && auth && auth.authType === 'digest') {
      const challenge = parseDigestChallenge(res.headers.get('www-authenticate'));
      if (challenge && auth.username) {
        res = await doFetch(url, {
          method, headers: { ...headers, authorization: digestAuthHeader(challenge, auth, method, url) },
          redirect: 'error', signal: controller.signal, ...(dispatcher ? { dispatcher } : {}),
        });
      }
    }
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

module.exports = { normalizeBase, basicAuth, withAuth, digestAuthHeader, parseDigestChallenge, joinUrl, asCollection, resolveHref, decodeHref, requestText, requestBuffer, requestWithRetry, LOOPBACK };
