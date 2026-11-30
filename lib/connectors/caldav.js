'use strict';
// Native CalDAV connector. Uses a calendar-query REPORT with Depth: 1, keeps each
// resource's opaque ETag, and reuses the local copy when the ETag is unchanged.
// Calendar data is parsed locally; events become readable text documents.
//
// Read-only: no PUT/DELETE and no scheduling replies are sent to the server.

const path = require('path');
const http = require('./http');
const parse = require('./parse');
const state = require('./state');
const tlsTrust = require('./tls');
const auth = require('./auth');

const DEFAULTS = Object.freeze({ maxEvents: 500, maxTotalBytes: 15 * 1024 * 1024 });

const normalizeCalendarPath = (raw) => {
  const s = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s.split('/').some(p => p === '..')) throw new Error('Calendar path must not contain "..".');
  return s;
};

const validate = (config = {}) => {
  const base = http.normalizeBase(config.url);
  const out = {
    url: base.toString(),
    calendarPath: normalizeCalendarPath(config.calendarPath),
    authType: auth.davMode(config.authType),
    username: String(config.username || ''),
    password: String(config.password || ''),
    accessToken: String(config.accessToken || ''),
    maxEvents: Math.max(1, Math.min(2000, Number(config.maxEvents) || DEFAULTS.maxEvents)),
    maxTotalBytes: Math.max(1024 * 1024, Math.min(50 * 1024 * 1024, Number(config.maxTotalBytes) || DEFAULTS.maxTotalBytes)),
    ...tlsTrust.normalize(config),
  };
  if (out.authType === 'bearer' && !out.accessToken) throw new Error('A bearer-token connection needs an access token.');
  if (out.authType === 'digest' && (!out.username || !out.password)) throw new Error('Digest authentication needs a username and password.');
  return out;
};

const queryBody = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter>
</c:calendar-query>`;

const escapeXml = (v) => String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const syncBody = (token) => `<?xml version="1.0" encoding="utf-8"?>
<d:sync-collection xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:sync-token>${token ? escapeXml(token) : ''}</d:sync-token>
  <d:sync-level>1</d:sync-level>
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
</d:sync-collection>`;

const pull = async (record, ctx = {}) => {
  const cfg = validate(record.config || {});
  const collection = http.asCollection(http.joinUrl(new URL(cfg.url), cfg.calendarPath));
  const st = ctx.state || await state.loadState(ctx.dataDir, ctx.workspaceId, record.id, 'caldav');
  const headers = http.withAuth({ depth: '1', 'content-type': 'application/xml; charset=utf-8', accept: 'application/xml, text/xml' }, cfg);

  let entries = null, token = '', syncUsed = false;
  const retryAt = Number(st.cursor.syncRetryAt) || 0;
  if (Date.now() >= retryAt) {
    try {
      const sr = await http.requestWithRetry(collection, {
        method: 'REPORT', headers: { ...headers, depth: 'infinity' }, body: syncBody(st.cursor.syncToken || ''),
        timeoutMs: 30000, maxBytes: 20 * 1024 * 1024, signal: ctx.signal, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg,
      });
      const nextToken = parse.tagValue(sr.text, 'sync-token').trim();
      if (nextToken) { entries = parse.parseMultistatus(sr.text); token = nextToken; syncUsed = true; }
    } catch { /* unsupported sync-collection — full query below */ }
  }
  if (!entries) {
    const res = await http.requestWithRetry(collection, { method: 'REPORT', headers, body: queryBody, timeoutMs: 30000, maxBytes: 20 * 1024 * 1024, signal: ctx.signal, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg });
    entries = parse.parseMultistatus(res.text);
  }

  const nextItems = syncUsed ? { ...st.items } : {};
  const textByHref = new Map();
  let readErrors = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (ctx.signal && ctx.signal.aborted) break;
    if (/\b404\b/.test(e.status || '')) { delete nextItems[e.href]; continue; }
    if (e.collection) continue;
    const href = http.decodeHref(e.href);
    const cached = nextItems[e.href] || st.items[e.href];
    let text = '', fileName = '';
    if (cached && state.isFresh(cached, e.etag, e.lastModified, 0)) {
      text = await state.readCachedDoc(ctx.dataDir, ctx.workspaceId, record.id, cached.file);
      fileName = cached.file;
    }
    if (!text) {
      let data = e.calendarData;
      try {
        if (!data) {
          const fileUrl = http.resolveHref(new URL(collection), e.href);
          const dl = await http.requestBuffer(fileUrl, { method: 'GET', headers: http.withAuth({ accept: 'text/calendar' }, cfg), timeoutMs: 30000, maxBytes: 4 * 1024 * 1024, signal: ctx.signal, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg });
          data = dl.buffer.toString('utf8');
        }
        text = parse.parseIcs(data);
        const title = path.basename(href, path.extname(href)) || 'event';
        fileName = state.docNameFor(e.href, title) + '.txt';
      } catch {
        readErrors++;
        continue;
      }
    }
    if (!text || !text.trim()) continue;
    nextItems[e.href] = { file: fileName, etag: e.etag || '', mtime: e.lastModified || '', size: 0, hash: parse.hash(text) };
    textByHref.set(e.href, text);
    if (ctx.onProgress && (i % 5 === 0 || i === entries.length - 1)) ctx.onProgress({ phase: 'pull', done: i + 1, total: entries.length });
  }

  const hrefs = Object.keys(nextItems).sort().slice(0, cfg.maxEvents);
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
  return { docs, readErrors, capped: Object.keys(nextItems).length > cfg.maxEvents, commit: () => state.saveState(ctx.dataDir, ctx.workspaceId, record.id, { version: 1, type: 'caldav', items: trimmed, cursor }) };
};

const test = async (record) => {
  try {
    const cfg = validate(record.config || {});
    const collection = http.asCollection(http.joinUrl(new URL(cfg.url), cfg.calendarPath));
    await http.requestText(collection, {
      method: 'PROPFIND',
      headers: http.withAuth({ depth: '0', 'content-type': 'application/xml; charset=utf-8' }, cfg),
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
      timeoutMs: 15000, maxBytes: 1024 * 1024, dispatcher: tlsTrust.dispatcherFor(cfg), auth: cfg,
    });
    return { ok: true, detail: 'Connected to the calendar collection.' };
  } catch (e) { return { ok: false, error: e.message }; }
};

module.exports = { validate, pull, test, queryBody, syncBody, normalizeCalendarPath, DEFAULTS };
