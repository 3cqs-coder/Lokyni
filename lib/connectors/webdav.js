'use strict';
// Native WebDAV connector. Reads a collection with PROPFIND Depth: 1, downloads only
// changed text resources, and reuses the local copy when the server's opaque ETag or
// modification time is unchanged. Read-only: Lokyni never PUTs, MOVEs, or DELETEs on
// the remote server.

const path = require('path');
const http = require('./http');
const parse = require('./parse');
const state = require('./state');
const tlsTrust = require('./tls');
const auth = require('./auth');
const { decodeTextBuffer } = require('../text/textdecode');

const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.rst', '.log', '.csv', '.tsv', '.json', '.html', '.htm', '.xml', '.yaml', '.yml', '.eml', '.ics', '.vcf']);
const DEFAULTS = Object.freeze({ maxFiles: 200, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 });

const normalizeRemotePath = (raw) => {
  const s = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!s) return '';
  if (s.split('/').some(p => p === '..')) throw new Error('Remote path must not contain "..".');
  return s;
};

const validate = (config = {}) => {
  const base = http.normalizeBase(config.url);
  const out = {
    url: base.toString(),
    remotePath: normalizeRemotePath(config.remotePath),
    authType: auth.davMode(config.authType),
    username: String(config.username || ''),
    password: String(config.password || ''),
    accessToken: String(config.accessToken || ''),
    maxFiles: Math.max(1, Math.min(1000, Number(config.maxFiles) || DEFAULTS.maxFiles)),
    maxFileBytes: Math.max(64 * 1024, Math.min(8 * 1024 * 1024, Number(config.maxFileBytes) || DEFAULTS.maxFileBytes)),
    maxTotalBytes: Math.max(1024 * 1024, Math.min(50 * 1024 * 1024, Number(config.maxTotalBytes) || DEFAULTS.maxTotalBytes)),
    ...tlsTrust.normalize(config),
  };
  if (out.authType === 'bearer' && !out.accessToken) throw new Error('A bearer-token connection needs an access token.');
  if (out.authType === 'digest' && (!out.username || !out.password)) throw new Error('Digest authentication needs a username and password.');
  return out;
};

const propfindBody = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop>
<d:resourcetype/><d:getetag/><d:getlastmodified/><d:getcontentlength/><d:getcontenttype/>
</d:prop></d:propfind>`;

const isText = (href) => TEXT_EXTS.has(path.extname(String(href || '').split('?')[0]).toLowerCase());

const toText = (href, buffer) => {
  const ext = path.extname(String(href || '').split('?')[0]).toLowerCase();
  if (ext === '.html' || ext === '.htm') return parse.htmlToText(decodeTextBuffer(buffer));
  if (ext === '.eml') {
    const email = parse.parseEmail(buffer);
    return parse.emailToDocument(email, path.basename(href)).text;
  }
  if (ext === '.ics') return parse.parseIcs(decodeTextBuffer(buffer));
  return decodeTextBuffer(buffer);
};

const escapeXml = (v) => String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const syncBody = (token) => `<?xml version="1.0" encoding="utf-8"?>
<d:sync-collection xmlns:d="DAV:">
  <d:sync-token>${token ? escapeXml(token) : ''}</d:sync-token>
  <d:sync-level>1</d:sync-level>
  <d:prop><d:resourcetype/><d:getetag/><d:getlastmodified/><d:getcontentlength/><d:getcontenttype/></d:prop>
</d:sync-collection>`;

const pull = async (record, ctx = {}) => {
  const cfg = validate(record.config || {});
  const base = new URL(cfg.url);
  const collection = http.asCollection(http.joinUrl(base, cfg.remotePath));
  const st = ctx.state || await state.loadState(ctx.dataDir, ctx.workspaceId, record.id, 'webdav');
  const headers = http.withAuth({ depth: '1', 'content-type': 'application/xml; charset=utf-8', accept: 'application/xml, text/xml' }, cfg);
  const syncHeaders = { ...headers, depth: 'infinity' };

  let entries = null, token = '', syncUsed = false;
  const retryAt = Number(st.cursor.syncRetryAt) || 0;
  if (Date.now() >= retryAt) {
    try {
      const sr = await http.requestWithRetry(collection, {
        method: 'REPORT', headers: syncHeaders, body: syncBody(st.cursor.syncToken || ''),
        timeoutMs: 30000, maxBytes: 8 * 1024 * 1024, signal: ctx.signal, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg,
      });
      const nextToken = parse.tagValue(sr.text, 'sync-token').trim();
      if (nextToken) { entries = parse.parseMultistatus(sr.text); token = nextToken; syncUsed = true; }
    } catch { /* server does not support sync-collection — fall back below */ }
  }
  if (!entries) {
    const res = await http.requestWithRetry(collection, { method: 'PROPFIND', headers, body: propfindBody, timeoutMs: 30000, maxBytes: 8 * 1024 * 1024, signal: ctx.signal, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg });
    entries = parse.parseMultistatus(res.text);
  }

  const nextItems = syncUsed ? { ...st.items } : {};
  const textByHref = new Map();
  let total = 0, readErrors = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (ctx.signal && ctx.signal.aborted) break;
    if (/\b404\b/.test(e.status || '')) { delete nextItems[e.href]; continue; }
    if (e.collection) continue;
    if (!isText(e.href) && !nextItems[e.href]) continue;
    if (e.contentLength && e.contentLength > cfg.maxFileBytes) continue;
    const href = http.decodeHref(e.href);
    const cached = nextItems[e.href] || st.items[e.href];
    let text = '', fileName = '';
    if (cached && state.isFresh(cached, e.etag, e.lastModified, e.contentLength)) {
      text = await state.readCachedDoc(ctx.dataDir, ctx.workspaceId, record.id, cached.file);
      fileName = cached.file;
    }
    if (!text) {
      try {
        const fileUrl = http.resolveHref(new URL(collection), e.href);
        const dl = await http.requestBuffer(fileUrl, { method: 'GET', headers: http.withAuth({ accept: 'text/plain, text/markdown, text/html, application/xml, text/calendar, message/rfc822, */*' }, cfg), timeoutMs: 30000, maxBytes: cfg.maxFileBytes, signal: ctx.signal, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg });
        text = toText(href, dl.buffer);
        const title = path.basename(href, path.extname(href)) || 'document';
        fileName = state.docNameFor(e.href, title) + '.txt';
      } catch {
        readErrors++;
        continue;
      }
    }
    if (!text || !text.trim()) continue;
    if (total + text.length > cfg.maxTotalBytes) break;
    total += text.length;
    nextItems[e.href] = { file: fileName, etag: e.etag || '', mtime: e.lastModified || '', size: e.contentLength || 0, hash: parse.hash(text) };
    textByHref.set(e.href, text);
    if (ctx.onProgress && (i % 5 === 0 || i === entries.length - 1)) ctx.onProgress({ phase: 'pull', done: i + 1, total: entries.length });
  }

  const hrefs = Object.keys(nextItems).sort().slice(0, cfg.maxFiles);
  const docs = [];
  const trimmed = {};
  let served = 0;
  for (const key of hrefs) {
    let text = textByHref.get(key);
    if (text == null) text = await state.readCachedDoc(ctx.dataDir, ctx.workspaceId, record.id, nextItems[key].file);
    if (!text || !text.trim()) continue;
    if (served + text.length > cfg.maxTotalBytes) break;
    served += text.length;
    trimmed[key] = nextItems[key];
    docs.push({ name: nextItems[key].file.replace(/\.txt$/, ''), text: text.slice(0, parse.MAX_TEXT) });
  }

  const nextToken = syncUsed ? token : '';
  const cursor = {
    collection,
    syncToken: nextToken,
    syncRetryAt: nextToken ? 0 : Date.now() + 24 * 60 * 60 * 1000,
    at: Date.now(),
  };
  return { docs, readErrors, capped: Object.keys(nextItems).length > cfg.maxFiles, commit: () => state.saveState(ctx.dataDir, ctx.workspaceId, record.id, { version: 1, type: 'webdav', items: trimmed, cursor }) };
};

const test = async (record) => {
  try {
    const cfg = validate(record.config || {});
    const collection = http.asCollection(http.joinUrl(new URL(cfg.url), cfg.remotePath));
    const res = await http.requestText(collection, {
      method: 'PROPFIND',
      headers: http.withAuth({ depth: '0', 'content-type': 'application/xml; charset=utf-8' }, cfg),
      body: propfindBody, timeoutMs: 15000, maxBytes: 1024 * 1024, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg,
    });
    const entries = parse.parseMultistatus(res.text);
    const files = entries.filter(e => !e.collection && isText(e.href)).length;
    return { ok: true, detail: `Connected — ${files} text file${files === 1 ? '' : 's'} visible.` };
  } catch (e) { return { ok: false, error: e.message }; }
};

module.exports = { validate, pull, test, normalizeRemotePath, syncBody, DEFAULTS };
