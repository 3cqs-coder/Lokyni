'use strict';
// Optional live connector check. It reads credentials from the environment, pulls
// into a throwaway data directory, and prints only counts and errors. It never writes
// to the remote source and never prints a password or token.
//
// Run manually:
//   LOKYNI_WEBDAV_URL=... LOKYNI_WEBDAV_USER=... LOKYNI_WEBDAV_PASS=... \
//   npm run test:connectors:live
//
// Every connector is optional; only configured ones run. Exit code is 1 if any
// configured connector fails.

const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-live-connectors-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

const env = process.env;
const has = (name) => !!String(env[name] || '').trim();
const val = (name) => String(env[name] || '').trim();

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const state = require(path.join(ROOT, 'lib', 'connectors', 'state'));
  const webdav = require(path.join(ROOT, 'lib', 'connectors', 'webdav'));
  const caldav = require(path.join(ROOT, 'lib', 'connectors', 'caldav'));
  const imap = require(path.join(ROOT, 'lib', 'connectors', 'imap'));
  const maildir = require(path.join(ROOT, 'lib', 'connectors', 'maildir'));
  wsm.ensureWorkspace(tmp, 'default');

  const cases = [];
  if (has('LOKYNI_WEBDAV_URL')) cases.push({
    type: 'webdav', mod: webdav, id: 'live_webdav',
    config: {
      url: val('LOKYNI_WEBDAV_URL'), remotePath: val('LOKYNI_WEBDAV_PATH'),
      authType: val('LOKYNI_WEBDAV_AUTH') || 'basic',
      username: val('LOKYNI_WEBDAV_USER'), password: val('LOKYNI_WEBDAV_PASS'),
      accessToken: val('LOKYNI_WEBDAV_TOKEN'),
      tlsFingerprint: val('LOKYNI_WEBDAV_TLS_FP'), tlsCa: val('LOKYNI_WEBDAV_TLS_CA'),
    },
  });
  if (has('LOKYNI_CALDAV_URL')) cases.push({
    type: 'caldav', mod: caldav, id: 'live_caldav',
    config: {
      url: val('LOKYNI_CALDAV_URL'), calendarPath: val('LOKYNI_CALDAV_PATH'),
      authType: val('LOKYNI_CALDAV_AUTH') || 'basic',
      username: val('LOKYNI_CALDAV_USER'), password: val('LOKYNI_CALDAV_PASS'),
      accessToken: val('LOKYNI_CALDAV_TOKEN'),
      tlsFingerprint: val('LOKYNI_CALDAV_TLS_FP'), tlsCa: val('LOKYNI_CALDAV_TLS_CA'),
    },
  });
  if (has('LOKYNI_IMAP_HOST')) cases.push({
    type: 'imap', mod: imap, id: 'live_imap',
    config: {
      host: val('LOKYNI_IMAP_HOST'), port: Number(val('LOKYNI_IMAP_PORT')) || 993,
      username: val('LOKYNI_IMAP_USER'), password: val('LOKYNI_IMAP_PASS'),
      authType: val('LOKYNI_IMAP_AUTH') || 'password', accessToken: val('LOKYNI_IMAP_TOKEN'),
      mailboxes: val('LOKYNI_IMAP_MAILBOXES') || 'INBOX',
      secure: val('LOKYNI_IMAP_SECURE') !== 'false', starttls: val('LOKYNI_IMAP_STARTTLS') === 'true',
      maxMessages: Number(val('LOKYNI_IMAP_MAX')) || 20,
      tlsFingerprint: val('LOKYNI_IMAP_TLS_FP'), tlsCa: val('LOKYNI_IMAP_TLS_CA'),
    },
  });
  if (has('LOKYNI_MAILDIR_PATH')) cases.push({
    type: 'maildir', mod: maildir, id: 'live_maildir', config: { path: val('LOKYNI_MAILDIR_PATH') },
  });

  if (!cases.length) {
    console.log('No live connector configured. Set LOKYNI_WEBDAV_*, LOKYNI_CALDAV_*, LOKYNI_IMAP_*, or LOKYNI_MAILDIR_PATH.');
    return 0;
  }

  let failures = 0;
  for (const c of cases) {
    const started = Date.now();
    try {
      const picked = await c.mod.pull({ id: c.id, type: c.type, config: c.config }, {
        dataDir: tmp, workspaceId: 'default',
        onProgress: () => {},
      });
      if (picked.commit) await picked.commit();
      const st = await state.loadState(tmp, 'default', c.id, c.type);
      // A second pull exercises the incremental path: unchanged items should be reused
      // rather than re-read. Nothing is written to the remote source.
      const second = await c.mod.pull({ id: c.id, type: c.type, config: c.config }, {
        dataDir: tmp, workspaceId: 'default',
        onProgress: () => {},
      });
      if (second.commit) await second.commit();
      const secondBytes = second.docs.reduce((n, d) => n + String(d.text || '').length, 0);
      console.log(`✓ ${c.type}: ${picked.docs.length} document(s), ${picked.readErrors || 0} read error(s), ${Object.keys(st.items).length} cached, ${Date.now() - started} ms; second pass ${second.docs.length} doc(s) (${secondBytes} chars)`);
    } catch (e) {
      failures++;
      console.error(`✗ ${c.type}: ${String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  }
  return failures ? 1 : 0;
};

run().then((code) => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(code);
}).catch((e) => {
  console.error('Live connector check failed:', e && e.message ? e.message : e);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(1);
});
