'use strict';
// Guards per-connector TLS trust: fingerprint normalization, strict PEM CA validation,
// and constant-time certificate matching. Synthetic certificate bytes only.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const t = require(path.join(ROOT, 'lib', 'connectors', 'tls'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

try {
  const raw = Buffer.from('synthetic certificate bytes', 'utf8');
  const fp = crypto.createHash('sha256').update(raw).digest('hex');
  eq(t.normalizeFingerprint(fp.toUpperCase().replace(/(.{2})(?=.)/g, '$1:')), fp, 'a colon-separated uppercase fingerprint normalizes');
  eq(t.normalizeFingerprint('not-a-fingerprint'), '', 'a malformed fingerprint is refused');

  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
  eq(t.normalizeCa(pem), pem, 'a PEM CA is accepted');
  let threw = false;
  try { t.normalizeCa('not a certificate'); } catch { threw = true; }
  ok(threw, 'a non-PEM CA is refused');

  const check = t.checkFingerprint(fp);
  eq(check('nas.example.test', { raw }), undefined, 'the pinned certificate is accepted');
  const bad = check('nas.example.test', { raw: Buffer.from('other') });
  ok(bad instanceof Error && /fingerprint/i.test(bad.message), 'a mismatched certificate is refused');

  eq(t.describe({ tlsFingerprint: fp }).mode, 'fingerprint', 'the description names fingerprint mode');
  eq(t.describe({ tlsCa: pem }).mode, 'ca', 'the description names CA mode');
  eq(t.describe({}).mode, 'system', 'no trust override means system trust');
  ok(!JSON.stringify(t.describe({ tlsFingerprint: fp })).includes(fp), 'the description does not expose the full fingerprint');

  console.log(`\nALL CONNECTOR-TLS UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ CONNECTOR-TLS UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
