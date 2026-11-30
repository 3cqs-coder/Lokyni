'use strict';
// Exercises the native CalDAV connector: REPORT response parsing, calendar-data,
// GET fallback, ETag state, and validation. Synthetic content.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-cal-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const ics1 = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Steuertermin\r\nDTSTART:20260314T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR';
const ics2 = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Orchid review\r\nDTSTART:20260401\r\nEND:VEVENT\r\nEND:VCALENDAR';
const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
<d:response><d:href>/cal/one.ics</d:href><d:propstat><d:prop><d:getetag>"c1"</d:getetag><c:calendar-data><![CDATA[${ics1}]]></c:calendar-data></d:prop></d:propstat></d:response>
<d:response><d:href>/cal/two.ics</d:href><d:propstat><d:prop><d:getetag>"c2"</d:getetag></d:prop></d:propstat></d:response>
</d:multistatus>`;

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const caldav = require(path.join(ROOT, 'lib', 'connectors', 'caldav'));
  const state = require(path.join(ROOT, 'lib', 'connectors', 'state'));
  wsm.ensureWorkspace(tmp, 'default');

  let reports = 0, gets = 0;
  const getPaths = new Set();
  const server = http.createServer((req, res) => {
    res.shouldKeepAlive = false;   // each request gets a fresh socket: no stale pooled-socket retries
    if (req.method === 'REPORT') { reports++; res.writeHead(207, { 'content-type': 'application/xml' }); res.end(xml); return; }
    if (req.method === 'GET' && req.url === '/cal/two.ics') { gets++; getPaths.add(req.url); res.end(ics2); return; }
    if (req.method === 'PROPFIND') { res.writeHead(207, { 'content-type': 'application/xml' }); res.end('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/cal/</d:href></d:response></d:multistatus>'); return; }
    res.writeHead(404); res.end();
  });
  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* gone */ } });
  server.on('connection', (s) => s.on('error', () => {}));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const record = { id: 'c_cal', type: 'caldav', config: { url: `http://127.0.0.1:${port}/cal/` } };

  let snapshot = {};
  try {
    const r1 = await caldav.pull(record, { dataDir: tmp, workspaceId: 'default' });
    eq(r1.docs.length, 2, 'both events are pulled');
    ok(r1.docs.some(d => d.text.includes('Steuertermin')), 'calendar-data is parsed');
    ok(r1.docs.some(d => d.text.includes('Orchid review')), 'a missing calendar-data falls back to GET');
    snapshot.docs1 = r1.docs.length; snapshot.reports = reports; snapshot.gets = gets;
    eq([...getPaths], ['/cal/two.ics'], 'only the resource without calendar-data is downloaded');
    const getsAfterFirst = gets;
    const dir = state.docsDir(tmp, 'default', 'c_cal');
    fs.mkdirSync(dir, { recursive: true });
    for (const d of r1.docs) fs.writeFileSync(path.join(dir, d.name + '.txt'), d.text, 'utf-8');
    await r1.commit();

    const st = await state.loadState(tmp, 'default', 'c_cal', 'caldav');
    eq(st.items['/cal/one.ics'].etag, '"c1"', 'the ETag is stored verbatim');

    const r2 = await caldav.pull(record, { dataDir: tmp, workspaceId: 'default' });
    snapshot.docs2 = r2.docs.length; snapshot.reportsAfter = reports; snapshot.getsAfter = gets;
    eq(r2.docs.length, 2, 'a second sync returns the full set');
    ok(reports >= 2, 'each sync attempts an incremental REPORT or falls back to a calendar query');
    eq(gets, getsAfterFirst, 'an unchanged resource is not downloaded again');

    const t = await caldav.test({ ...record, config: { url: `http://127.0.0.1:${port}/cal/` } });
    ok(t.ok, 'the connection test succeeds');

    let threw = false;
    try { caldav.validate({ url: 'http://example.test/cal/' }); } catch { threw = true; }
    ok(threw, 'plain HTTP is refused for a non-loopback host');

    console.log(`\nALL CONNECTOR-CALDAV UNIT TESTS PASSED (${checks} checks)`);
  } finally {
    // Responses force Connection: close, so close() settles without destroying live sockets.
    // Destroying sockets and calling process.exit() races libuv's async handle on Windows.
    await new Promise((resolve) => server.close(() => resolve()));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
};

run().then(() => { process.exitCode = 0; }).catch(e => {
  console.error('\n✗ CONNECTOR-CALDAV UNIT TEST FAILED:', e && e.message);
  console.error('caldav snapshot:', JSON.stringify(snapshot));
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
