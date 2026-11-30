'use strict';
// Guards the optional sync-token paths and deletion responses for WebDAV/CalDAV,
// including the full-query fallback. Synthetic content.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-synctoken-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const dav = (href, extra = '') => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${extra}</d:prop></d:propstat></d:response>`;
const deleted = (href) => `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
const multistatus = (body, token) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}${token ? `<d:sync-token>${token}</d:sync-token>` : ''}</d:multistatus>`;

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const webdav = require(path.join(ROOT, 'lib', 'connectors', 'webdav'));
  const caldav = require(path.join(ROOT, 'lib', 'connectors', 'caldav'));
  const state = require(path.join(ROOT, 'lib', 'connectors', 'state'));
  wsm.ensureWorkspace(tmp, 'default');

  let davReports = 0, davGets = 0;
  const davGetPaths = new Set();
  const davReportBodies = [];
  const davServer = http.createServer((req, res) => {
    res.shouldKeepAlive = false;   // each request gets a fresh socket: no stale pooled-socket retries
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (req.method === 'REPORT') {
        davReports++;
        davReportBodies.push(body);
        if (body.includes('>tok1<')) {
          res.writeHead(207, { 'content-type': 'application/xml' });
          res.end(multistatus(deleted('/dav/one.txt') + dav('/dav/two.txt', '<d:getetag>"e2"</d:getetag><d:getcontentlength>10</d:getcontentlength>'), 'tok2'));
        } else {
          res.writeHead(207, { 'content-type': 'application/xml' });
          res.end(multistatus(dav('/dav/one.txt', '<d:getetag>"e1"</d:getetag><d:getcontentlength>10</d:getcontentlength>'), 'tok1'));
        }
        return;
      }
      if (req.method === 'GET') { davGets++; davGetPaths.add(req.url); res.end('Orchid note'); return; }
      res.writeHead(400); res.end();
    });
  });
  davServer.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* gone */ } });
  davServer.on('connection', (s) => s.on('error', () => {}));
  await new Promise(r => davServer.listen(0, '127.0.0.1', r));
  const davPort = davServer.address().port;

  const calReports = 0;
  const calServer = http.createServer((req, res) => {
    res.shouldKeepAlive = false;   // each request gets a fresh socket: no stale pooled-socket retries
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (req.method === 'REPORT') {
        if (body.includes('>ctok1<')) {
          res.writeHead(207, { 'content-type': 'application/xml' });
          res.end(multistatus(deleted('/cal/one.ics') + dav('/cal/two.ics', '<d:getetag>"c2"</d:getetag>'), 'ctok2'));
        } else {
          res.writeHead(207, { 'content-type': 'application/xml' });
          res.end(multistatus(dav('/cal/one.ics', '<d:getetag>"c1"</d:getetag><c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Termin\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data>'), 'ctok1'));
        }
        return;
      }
      if (req.method === 'GET') { res.end('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Orchid\r\nEND:VEVENT\r\nEND:VCALENDAR'); return; }
      res.writeHead(400); res.end();
    });
  });
  calServer.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* gone */ } });
  calServer.on('connection', (s) => s.on('error', () => {}));
  await new Promise(r => calServer.listen(0, '127.0.0.1', r));
  const calPort = calServer.address().port;

  try {
    const davRec = { id: 'c_davsync', type: 'webdav', config: { url: `http://127.0.0.1:${davPort}/dav/` } };
    const d1 = await webdav.pull(davRec, { dataDir: tmp, workspaceId: 'default' });
    eq(d1.docs.length, 1, 'the first sync populates from the initial sync report');
    let dir = state.docsDir(tmp, 'default', 'c_davsync'); fs.mkdirSync(dir, { recursive: true });
    for (const d of d1.docs) fs.writeFileSync(path.join(dir, d.name + '.txt'), d.text);
    await d1.commit();
    eq((await state.loadState(tmp, 'default', 'c_davsync', 'webdav')).cursor.syncToken, 'tok1', 'the first token is stored');

    davGets = 0;
    davGetPaths.clear();
    davReportBodies.length = 0;
    const d2 = await webdav.pull(davRec, { dataDir: tmp, workspaceId: 'default' });
    eq(d2.docs.length, 1, 'the incremental sync sees the new resource');
    ok(d2.docs[0].text.includes('Orchid'), 'the changed resource is downloaded');
    await d2.commit();
    const ds = await state.loadState(tmp, 'default', 'c_davsync', 'webdav');
    ok(!ds.items['/dav/one.txt'], 'a 404 response removes the deleted resource from state');
    eq(ds.cursor.syncToken, 'tok2', 'the next sync token is stored');
    eq([...davGetPaths], ['/dav/two.txt'], 'only the changed resource is fetched');
    ok(davReportBodies.some(b => b.includes('>tok1<')), 'the incremental sync sends the stored sync token');
    ok(davReports >= 2, 'each sync issues a REPORT');

    const calRec = { id: 'c_calsync', type: 'caldav', config: { url: `http://127.0.0.1:${calPort}/cal/` } };
    const c1 = await caldav.pull(calRec, { dataDir: tmp, workspaceId: 'default' });
    eq(c1.docs.length, 1, 'the first calendar sync uses the initial sync report');
    dir = state.docsDir(tmp, 'default', 'c_calsync'); fs.mkdirSync(dir, { recursive: true });
    for (const d of c1.docs) fs.writeFileSync(path.join(dir, d.name + '.txt'), d.text);
    await c1.commit();

    const c2 = await caldav.pull(calRec, { dataDir: tmp, workspaceId: 'default' });
    eq(c2.docs.length, 1, 'the calendar incremental sync sees the new event');
    ok(c2.docs[0].text.includes('Orchid'), 'the changed event is fetched');
    await c2.commit();
    const cs = await state.loadState(tmp, 'default', 'c_calsync', 'caldav');
    ok(!cs.items['/cal/one.ics'], 'a deleted calendar resource is removed');
    eq(cs.cursor.syncToken, 'ctok2', 'the calendar token advances');

    console.log(`\nALL CONNECTOR-SYNC-TOKEN UNIT TESTS PASSED (${checks} checks)`);
  } finally {
    // Stop accepting first, then tear down idle keep-alive sockets so close() can settle.
    const shut = (srv) => new Promise((r) => {
      const t = setTimeout(r, 1000);
      srv.close(() => { clearTimeout(t); r(); });
      try { srv.closeAllConnections?.(); } catch { /* already closed */ }
    });
    await shut(davServer);
    await shut(calServer);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
};

run().then(() => process.exit(0)).catch(e => {
  console.error('\n✗ CONNECTOR-SYNC-TOKEN UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
