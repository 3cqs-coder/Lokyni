'use strict';
// Exercises HTTPS WebDAV with a pinned certificate fingerprint and a custom CA. The
// server uses a synthetic test certificate. Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-dav-tls-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const cert = fs.readFileSync(path.join(ROOT, 'lib', 'test', 'fixtures', 'tls', 'imap-cert.pem'));
const key = fs.readFileSync(path.join(ROOT, 'lib', 'test', 'fixtures', 'tls', 'imap-key.pem'));
const fp = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('hex');

const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
<d:response><d:href>/dav/one.txt</d:href><d:propstat><d:prop><d:getetag>"x1"</d:getetag><d:getcontentlength>12</d:getcontentlength></d:prop></d:propstat></d:response>
</d:multistatus>`;

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const webdav = require(path.join(ROOT, 'lib', 'connectors', 'webdav'));
  wsm.ensureWorkspace(tmp, 'default');

  const server = https.createServer({ cert, key }, (req, res) => {
    if (req.method === 'PROPFIND') { res.writeHead(207, { 'content-type': 'application/xml' }); res.end(xml); return; }
    if (req.method === 'GET') { res.end('Orchid note'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const url = `https://127.0.0.1:${port}/dav/`;

  try {
    const pinned = await webdav.pull({ id: 'c_dav_tls', type: 'webdav', config: { url, tlsFingerprint: fp } }, { dataDir: tmp, workspaceId: 'default' });
    eq(pinned.docs.length, 1, 'a pinned certificate accepts the HTTPS server');
    ok(pinned.docs[0].text.includes('Orchid'), 'the HTTPS resource is read');

    const ca = await webdav.pull({ id: 'c_dav_ca', type: 'webdav', config: { url, tlsCa: cert.toString('utf8') } }, { dataDir: tmp, workspaceId: 'default' });
    eq(ca.docs.length, 1, 'a custom CA accepts the self-signed server');

    let failed = false;
    try { await webdav.pull({ id: 'c_dav_bad', type: 'webdav', config: { url, tlsFingerprint: '0'.repeat(64) } }, { dataDir: tmp, workspaceId: 'default' }); }
    catch { failed = true; }
    ok(failed, 'a mismatched fingerprint fails closed');

    console.log(`\nALL CONNECTOR-WEBDAV-TLS UNIT TESTS PASSED (${checks} checks)`);
  } finally {
    await new Promise(r => server.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
};

run().then(() => process.exit(0)).catch(e => {
  console.error('\n✗ CONNECTOR-WEBDAV-TLS UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
