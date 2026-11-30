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

const DEFAULTS = Object.freeze({ maxEvents: 500, maxTotalBytes: 15 * 1024 * 1024 });

const normalizeCalendarPath = (raw) => {
  const s = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s.split('/').some(p => p === '..')) throw new Error('Calendar path must not contain "..".');
  return s;
};

const validate = (config = {}) => {
  const base = http.normalizeBase(config.url);
  return {
    url: base.toString(),
    calendarPath: normalizeCalendarPath(config.calendarPath),
    username: String(config.username || ''),
    password: String(config.password || ''),
    maxEvents: Math.max(1, Math.min(2000, Number(config.maxEvents) || DEFAULTS.maxEvents)),
    maxTotalBytes: Math.max(1024 * 1024, Math.min(50 * 1024 * 1024, Number(config.maxTotalBytes) || DEFAULTS.maxTotalBytes)),
  };
};

const queryBody = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter>
</c:calendar-query>`;

const pull = async (record, ctx = {}) => {
  const cfg = validate(record.config || {});
  const collection = http.asCollection(http.joinUrl(new URL(cfg.url), cfg.calendarPath));
  const headers = http.withAuth({ depth: '1', 'content-type': 'application/xml; charset=utf-8', accept: 'application/xml, text/xml' }, cfg);
  const res = await http.requestWithRetry(collection, { method: 'REPORT', headers, body: queryBody, timeoutMs: 30000, maxBytes: 20 * 1024 * 1024, signal: ctx.signal });
  const entries = parse.parseMultistatus(res.text).filter(e => !e.collection);
  entries.sort((a, b) => a.href.localeCompare(b.href));
  const capped = entries.slice(0, cfg.maxEvents);

  const st = ctx.state || await state.loadState(ctx.dataDir, ctx.workspaceId, record.id, 'caldav');
  const docs = [];
  const items = {};
  let total = 0, readErrors = 0;

  for (let i = 0; i < capped.length; i++) {
    const e = capped[i];
    if (ctx.signal && ctx.signal.aborted) break;
    const key = e.href;
    const cached = st.items[key];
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
          const dl = await http.requestBuffer(fileUrl, { method: 'GET', headers: http.withAuth({ accept: 'text/calendar' }, cfg), timeoutMs: 30000, maxBytes: 4 * 1024 * 1024, signal: ctx.signal });
          data = dl.buffer.toString('utf8');
        }
        text = parse.parseIcs(data);
        const title = path.basename(http.decodeHref(e.href), path.extname(e.href)) || 'event';
        fileName = state.docNameFor(key, title) + '.txt';
      } catch (err) {
        readErrors++;
        continue;
      }
    }
    if (!text || !text.trim()) continue;
    if (total + text.length > cfg.maxTotalBytes) break;
    total += text.length;
    items[key] = { file: fileName, etag: e.etag || '', mtime: e.lastModified || '', size: 0, hash: parse.hash(text) };
    docs.push({ name: fileName.replace(/\.txt$/, ''), text: text.slice(0, parse.MAX_TEXT) });
    if (ctx.onProgress && (i % 5 === 0 || i === capped.length - 1)) ctx.onProgress({ phase: 'pull', done: i + 1, total: capped.length });
  }

  const nextState = { version: 1, type: 'caldav', items, cursor: { collection, at: Date.now() }, updated: Date.now() };
  return { docs, readErrors, capped: entries.length > capped.length, commit: () => state.saveState(ctx.dataDir, ctx.workspaceId, record.id, nextState) };
};

const test = async (record) => {
  try {
    const cfg = validate(record.config || {});
    const collection = http.asCollection(http.joinUrl(new URL(cfg.url), cfg.calendarPath));
    await http.requestText(collection, {
      method: 'PROPFIND',
      headers: http.withAuth({ depth: '0', 'content-type': 'application/xml; charset=utf-8' }, cfg),
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
      timeoutMs: 15000, maxBytes: 1024 * 1024,
    });
    return { ok: true, detail: 'Connected to the calendar collection.' };
  } catch (e) { return { ok: false, error: e.message }; }
};

module.exports = { validate, pull, test, queryBody, normalizeCalendarPath, DEFAULTS };
