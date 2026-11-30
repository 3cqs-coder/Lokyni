'use strict';
// Guards HTTP authentication mode selection and Digest challenge construction.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const http = require(path.join(ROOT, 'lib', 'connectors', 'http'));
const auth = require(path.join(ROOT, 'lib', 'connectors', 'auth'));
const webdav = require(path.join(ROOT, 'lib', 'connectors', 'webdav'));
const imap = require(path.join(ROOT, 'lib', 'connectors', 'imap'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

try {
  const basic = http.withAuth({}, { authType: 'basic', username: 'avery', password: 'quill' });
  ok(basic.authorization.startsWith('Basic '), 'basic auth sets the Authorization header');
  const bearer = http.withAuth({}, { authType: 'bearer', accessToken: 'synthetic-token' });
  eq(bearer.authorization, 'Bearer synthetic-token', 'bearer auth sets the Authorization header');
  const digestFirst = http.withAuth({}, { authType: 'digest', username: 'avery', password: 'quill' });
  ok(!digestFirst.authorization, 'digest waits for the challenge before setting a header');

  const challenge = http.parseDigestChallenge('Digest realm="Northstar", nonce="abc123", qop="auth", opaque="xyz", algorithm=MD5');
  ok(challenge && challenge.realm === 'Northstar' && challenge.nonce === 'abc123', 'a Digest challenge is parsed');
  const header = http.digestAuthHeader(challenge, { username: 'avery', password: 'quill' }, 'PROPFIND', 'https://nas.example.test/dav/Notes/?x=1');
  ok(/^Digest /.test(header), 'a Digest response starts with the scheme');
  ok(header.includes('uri="/dav/Notes/?x=1"'), 'the Digest uri includes the path and query');
  ok(/qop=auth/.test(header) && /nc=00000001/.test(header), 'the Digest response includes qop and nonce count');
  ok(/response="[0-9a-f]{32}"/.test(header), 'the Digest response carries an MD5 digest');
  eq(http.parseDigestChallenge('Basic realm="x"'), null, 'a Basic challenge is not treated as Digest');

  const modes = auth.clientOptions();
  eq(modes.dav.map(m => m.id), ['basic', 'digest', 'bearer'], 'the shared list defines every DAV mode');
  eq(modes.imap.map(m => m.id), ['password', 'oauth'], 'the shared list defines every IMAP mode');
  eq(webdav.validate({ url: 'https://nas.example.test/dav', authType: 'digest', username: 'avery', password: 'quill' }).authType, 'digest', 'WebDAV accepts a shared DAV mode');
  eq(webdav.validate({ url: 'https://nas.example.test/dav', authType: 'made-up' }).authType, 'basic', 'WebDAV rejects an unknown mode');
  eq(imap.validate({ host: 'imap.example.test', username: 'avery', authType: 'oauth', accessToken: 'synthetic' }).authType, 'oauth', 'IMAP accepts the shared OAuth mode');

  console.log(`\nALL CONNECTOR-AUTH UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ CONNECTOR-AUTH UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
