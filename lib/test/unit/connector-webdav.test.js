'use strict';
// Exercises the native WebDAV connector against a loopback server: PROPFIND, Basic
// auth, byte-capped download, ETag reuse, and state persistence. Synthetic content.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-dav-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
<d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
<d:response><d:href>/dav/one.txt</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><d:getcontentlength>30</d:getcontentlength></d:prop></d:propstat></d:response>
<d:response><d:href>/dav/two.md</d:href><d:propstat><d:prop><d:getetag>"e2"</d:getetag><d:getcontentlength>20</d:getcontentlength></d:prop></d:propstat></d:response>
</d:multistatus>`;

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const webdav = require(path.join(ROOT, 'lib', 'connectors', 'webdav'));
  const state = require(path.join(ROOT, 'lib', 'connectors', 'state'));
  wsm.ensureWorkspace(tmp, 'default');

  let gets = 0, propfinds = 0;
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Basic ' + Buffer.from('avery:quill').toString('base64')) { res.writeHead(401); res.end('no'); return; }
    if (req.method === 'PROPFIND') {
      propfinds++;
      res.writeHead(207, { 'content-type': 'application/xml' });
      res.end(xml);
      return;
    }
    if (req.method === 'GET') {
      gets++;
      if (req.url === '/dav/one.txt') { res.end('Northstar invoice 2026-03-14'); return; }
      if (req.url === '/dav/two.md') { res.end('# Orchid notes'); return; }
    }
    res.writeHead(404); res.end('missing');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // A Digest-protected server: the first request gets a 401 challenge, the client must
  // answer it without resending a basic password in the clear.
  let digestSeen = false;
  const digestServer = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (!/^Digest\s/i.test(auth)) {
      res.writeHead(401, {
        'www-authenticate': 'Digest realm="Northstar", nonce="abc123", qop="auth", opaque="xyz", algorithm=MD5',
      });
      res.end('challenge');
      return;
    }
    if (!/username="avery"/.test(auth) || !/response="[0-9a-f]{32}"/.test(auth) || !/uri="/.test(auth)) {
      res.writeHead(401); res.end('bad digest'); return;
    }
    digestSeen = true;
    if (req.method === 'PROPFIND') {
      res.writeHead(207, { 'content-type': 'application/xml' });
      res.end(xml);
      return;
    }
    if (req.method === 'GET') { res.end('Northstar digest body'); return; }
    res.writeHead(404); res.end('missing');
  });
  await new Promise(resolve => digestServer.listen(0, '127.0.0.1', resolve));
  const digestPort = digestServer.address().port;
  const record = { id: 'c_test', type: 'webdav', config: { url: `http://127.0.0.1:${port}/dav/`, username: 'avery', password: 'quill' } };

  try {
    const r1 = await webdav.pull(record, { dataDir: tmp, workspaceId: 'default' });
    eq(r1.docs.length, 2, 'both text resources are pulled');
    ok(r1.docs.some(d => d.text.includes('Northstar invoice')), 'text content is decoded');
    ok(!r1.docs.some(d => d.text.includes('dav/')), 'the collection itself is excluded');
    eq(gets, 2, 'each file is downloaded once');
    // The shared sync pipeline writes the pulled documents; the test mirrors that step
    // so the next sync can find its local cache.
    const dir = state.docsDir(tmp, 'default', 'c_test');
    fs.mkdirSync(dir, { recursive: true });
    for (const d of r1.docs) fs.writeFileSync(path.join(dir, d.name + '.txt'), d.text, 'utf-8');
    await r1.commit();

    const st = await state.loadState(tmp, 'default', 'c_test', 'webdav');
    eq(Object.keys(st.items).length, 2, 'the cursor records both resources');
    eq(st.items['/dav/one.txt'].etag, '"e1"', 'the opaque ETag is stored verbatim');

    const r2 = await webdav.pull(record, { dataDir: tmp, workspaceId: 'default' });
    eq(r2.docs.length, 2, 'a second sync still returns the full set');
    eq(gets, 2, 'an unchanged ETag reuses the local copy without a GET');
    eq(propfinds, 2, 'the directory is listed on each sync');
    await r2.commit();

    const bad = { id: 'c_bad', type: 'webdav', config: { url: 'http://example.test/dav' } };
    let threw = false;
    try { webdav.validate(bad.config); } catch { threw = true; }
    ok(threw, 'plain HTTP is refused for a non-loopback host');

    let badAuth = false;
    try { webdav.validate({ url: 'https://nas.example.test/dav', authType: 'bearer' }); } catch { badAuth = true; }
    ok(badAuth, 'a bearer connection without an access token is refused');
    badAuth = false;
    try { webdav.validate({ url: 'https://nas.example.test/dav', authType: 'digest', username: 'avery' }); } catch { badAuth = true; }
    ok(badAuth, 'digest authentication requires a password');
    eq(webdav.validate({ url: 'https://nas.example.test/dav', authType: 'bearer', accessToken: 'synthetic' }).accessToken, 'synthetic', 'a bearer token is accepted');

    const authBad = { id: 'c_auth', type: 'webdav', config: { url: `http://127.0.0.1:${port}/dav/`, username: 'avery', password: 'wrong' } };
    const rb = await webdav.pull(authBad, { dataDir: tmp, workspaceId: 'default' }).catch(e => ({ error: e.message }));
    ok(rb.error && /401|credentials/.test(rb.error), 'a bad password surfaces an auth error');

    const digestRecord = {
      id: 'c_digest', type: 'webdav',
      config: { url: `http://127.0.0.1:${digestPort}/dav/`, authType: 'digest', username: 'avery', password: 'quill' },
    };
    const rd = await webdav.pull(digestRecord, { dataDir: tmp, workspaceId: 'default' });
    eq(rd.docs.length, 2, 'a Digest challenge is answered and the files are pulled');
    ok(digestSeen, 'the server received a valid Digest response');
    ok(rd.docs.every(d => d.text.includes('Northstar digest body')), 'Digest-protected downloads succeed');

    console.log(`\nALL CONNECTOR-WEBDAV UNIT TESTS PASSED (${checks} checks)`);
  } finally {
    try { server.closeAllConnections?.(); } catch { /* already closed */ }
    try { digestServer.closeAllConnections?.(); } catch { /* already closed */ }
    await new Promise(resolve => { const t = setTimeout(resolve, 1000); digestServer.close(() => { clearTimeout(t); resolve(); }); });
    await new Promise(resolve => { const t = setTimeout(resolve, 1000); server.close(() => { clearTimeout(t); resolve(); }); });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
};

run().then(() => { process.exitCode = 0; }).catch(e => {
  console.error('\n✗ CONNECTOR-WEBDAV UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
