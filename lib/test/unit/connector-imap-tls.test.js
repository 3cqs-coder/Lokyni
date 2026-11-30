'use strict';
// A local, TLS IMAP server exercises the real client end to end: certificate
// fingerprint pinning, LOGIN, EXAMINE, UID SEARCH, deletion flags, FETCH literals, and
// multiple mailboxes. The certificate is a synthetic test fixture.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const net = require('net');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-imap-tls-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const certPem = fs.readFileSync(path.join(ROOT, 'lib', 'test', 'fixtures', 'tls', 'imap-cert.pem'));
const keyPem = fs.readFileSync(path.join(ROOT, 'lib', 'test', 'fixtures', 'tls', 'imap-key.pem'));
const fingerprint = crypto.createHash('sha256').update(new crypto.X509Certificate(certPem).raw).digest('hex');

const message = (uid, subject, body) => {
  const header = `Message-ID: <${uid}@example.test>\r\nSubject: ${subject}\r\nFrom: Northstar Tax <billing@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n`;
  return { uid, header, body };
};
const inbox = new Map([
  [1, message(1, 'Rechnung', 'Hello Orion. Total 1.234,56 EUR.')],
  [2, message(2, 'Deleted', 'This one is flagged deleted.')],
  [3, message(3, 'Orchid', 'Orchid review notes.')],
]);
const archive = new Map([[10, message(10, 'Archive note', 'Archived content.')]]);

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const imap = require(path.join(ROOT, 'lib', 'connectors', 'imap'));
  const state = require(path.join(ROOT, 'lib', 'connectors', 'state'));
  wsm.ensureWorkspace(tmp, 'default');

  // The protocol handler is shared by the implicit-TLS and STARTTLS servers.
  const attachImap = (socket) => {
    socket.on('error', () => {});
    socket.setEncoding('latin1');
    let buffer = '';
    let selected = 'INBOX';
    socket.write('* OK [CAPABILITY IMAP4rev1] synthetic ready\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const i = buffer.indexOf('\r\n');
        if (i < 0) break;
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const sp = line.indexOf(' ');
        const tag = line.slice(0, sp);
        const cmd = line.slice(sp + 1);
        const upper = cmd.toUpperCase();
        if (upper.startsWith('LOGIN ')) { socket.write(`${tag} OK LOGIN completed\r\n`); continue; }
        if (upper.startsWith('EXAMINE ')) {
          const box = /"(.*)"/.exec(cmd)?.[1] || 'INBOX';
          selected = box;
          const uv = box === 'INBOX' ? 77 : 88;
          socket.write(`* FLAGS (\\Deleted \\Seen)\r\n* 3 EXISTS\r\n* OK [UIDVALIDITY ${uv}] UIDs valid\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
          continue;
        }
        if (upper === 'UID SEARCH ALL') {
          const uids = [...(selected === 'INBOX' ? inbox : archive).keys()];
          socket.write(`* SEARCH ${uids.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
          continue;
        }
        if (upper === 'UID SEARCH DELETED') {
          socket.write(`* SEARCH ${selected === 'INBOX' ? '2' : ''}\r\n${tag} OK SEARCH completed\r\n`);
          continue;
        }
        if (upper.startsWith('UID SEARCH UID ')) {
          socket.write(`* SEARCH 4\r\n${tag} OK SEARCH completed\r\n`);
          continue;
        }
        if (upper.startsWith('UID FETCH ')) {
          const uid = Number(/\d+/.exec(cmd)?.[0]);
          const msg = inbox.get(uid) || archive.get(uid);
          if (!msg) { socket.write(`${tag} NO not found\r\n`); continue; }
          const h = Buffer.from(msg.header, 'latin1');
          const b = Buffer.from(msg.body, 'latin1');
          socket.write(`* 1 FETCH (UID ${uid} BODY[HEADER] {${h.length}}\r\n`);
          socket.write(h);
          socket.write(` BODY[TEXT] {${b.length}}\r\n`);
          socket.write(b);
          socket.write(`)\r\n${tag} OK FETCH completed\r\n`);
          continue;
        }
        if (upper === 'LOGOUT') { socket.write(`* BYE\r\n${tag} OK LOGOUT completed\r\n`); socket.end(); continue; }
        socket.write(`${tag} BAD unsupported\r\n`);
      }
    });
  };

  const server = tls.createServer({ key: keyPem, cert: certPem }, attachImap);

  // A plain server that offers STARTTLS and upgrades the same socket in place.
  const starttlsServer = net.createServer((plain) => {
    plain.on('error', () => {});
    plain.setEncoding('latin1');
    plain.write('* OK [CAPABILITY IMAP4rev1 STARTTLS] synthetic ready\r\n');
    plain.once('data', (chunk) => {
      if (!/\bSTARTTLS\b/i.test(String(chunk))) { plain.destroy(); return; }
      plain.write('A0 OK begin TLS\r\n');
      const secure = new tls.TLSSocket(plain, { isServer: true, key: keyPem, cert: certPem });
      attachImap(secure);
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  await new Promise(r => starttlsServer.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const starttlsPort = starttlsServer.address().port;

  try {
    const base = { host: '127.0.0.1', port, username: 'avery', password: 'quill', secure: true, mailboxes: ['INBOX', 'Archive'], maxMessages: 10, tlsFingerprint: fingerprint };
    const rec = { id: 'c_imaptls', type: 'imap', config: base };
    const r = await imap.pull(rec, { dataDir: tmp, workspaceId: 'default' });
    eq(r.docs.length, 3, 'the deleted INBOX message is omitted and both mailboxes are represented');
    ok(r.docs.some(d => d.text.includes('Hello Orion')), 'the first message is decoded');
    ok(r.docs.some(d => d.text.includes('Orchid review')), 'the third message is decoded');
    ok(!r.docs.some(d => d.text.includes('flagged deleted')), 'a deletion-flagged message is excluded');
    const st = await state.loadState(tmp, 'default', 'c_imaptls', 'imap');
    ok(st.cursor.boxes.INBOX && st.cursor.boxes.Archive, 'each mailbox has its own cursor');
    eq(st.cursor.boxes.INBOX.uidValidity, '77', 'UIDVALIDITY is stored as an opaque value');

    const wrong = { ...base, tlsFingerprint: '0'.repeat(64) };
    let failed = false;
    try { await imap.pull({ id: 'c_badtls', type: 'imap', config: wrong }, { dataDir: tmp, workspaceId: 'default' }); }
    catch (e) { failed = /fingerprint|certificate/i.test(e.message); }
    ok(failed, 'a mismatched certificate fingerprint fails closed');

    // STARTTLS: plain greeting, in-place TLS upgrade, then the same IMAP conversation.
    const stRec = {
      id: 'c_imapstarttls', type: 'imap',
      config: { host: '127.0.0.1', port: starttlsPort, username: 'avery', password: 'quill',
        secure: false, starttls: true, mailboxes: ['INBOX'], maxMessages: 10, tlsFingerprint: fingerprint },
    };
    const stPull = await imap.pull(stRec, { dataDir: tmp, workspaceId: 'default' });
    eq(stPull.docs.length, 2, 'STARTTLS pulls the same non-deleted messages');
    ok(stPull.docs.some(d => d.text.includes('Hello Orion')), 'a STARTTLS message is decoded');

    console.log(`\nALL CONNECTOR-IMAP-TLS UNIT TESTS PASSED (${checks} checks)`);
  } finally {
    try { starttlsServer.closeAllConnections?.(); } catch { /* already closed */ }
    try { server.closeAllConnections?.(); } catch { /* already closed */ }
    await new Promise(r => { const t = setTimeout(r, 1000); starttlsServer.close(() => { clearTimeout(t); r(); }); });
    await new Promise(r => { const t = setTimeout(r, 1000); server.close(() => { clearTimeout(t); r(); }); });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
};

run().then(() => { process.exitCode = 0; }).catch(e => {
  console.error('\n✗ CONNECTOR-IMAP-TLS UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
