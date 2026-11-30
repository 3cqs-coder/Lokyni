'use strict';
// Fully local release check for the live connector path. It starts synthetic loopback
// WebDAV, CalDAV, and IMAP servers, then runs the real live harness (the same code a real
// credential run uses) against them. No external service, credential, or network is used.
//
// Run: `npm run test:connectors:synthetic`.

const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const HARNESS = path.join(__dirname, 'connectors.js');

const davXml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
<d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
<d:response><d:href>/dav/one.txt</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><d:getcontentlength>15</d:getcontentlength></d:prop></d:propstat></d:response>
</d:multistatus>`;

const calXml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
<d:response><d:href>/cal/one.ics</d:href><d:propstat><d:prop><d:getetag>"c1"</d:getetag><c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Orchid review\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data></d:prop></d:propstat></d:response>
</d:multistatus>`;

const message = 'Subject: Synthetic note\r\nFrom: Northstar Tax <billing@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nLive body.\r\n';

const certPem = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'tls', 'imap-cert.pem'));
const keyPem = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'tls', 'imap-key.pem'));
const fingerprint = crypto.createHash('sha256').update(new crypto.X509Certificate(certPem).raw).digest('hex');
const basic = 'Basic ' + Buffer.from('avery:quill').toString('base64');

const startHttp = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* gone */ } });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const startHttps = (handler) => new Promise((resolve) => {
  const server = https.createServer({ key: keyPem, cert: certPem }, handler);
  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* gone */ } });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const startImap = () => new Promise((resolve) => {
  const server = net.createServer((socket) => {
    socket.setEncoding('latin1');
    socket.on('error', () => {});
    let buffer = '';
    socket.write('* OK synthetic ready\r\n');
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
        if (upper.startsWith('EXAMINE ') || upper.startsWith('SELECT ')) {
          socket.write(`* FLAGS (\\Deleted \\Seen)\r\n* 1 EXISTS\r\n* OK [UIDVALIDITY 77] UIDs valid\r\n${tag} OK [READ-ONLY] selected\r\n`);
          continue;
        }
        if (upper === 'UID SEARCH ALL' || upper.startsWith('UID SEARCH UID ')) {
          socket.write(`* SEARCH 1\r\n${tag} OK SEARCH completed\r\n`);
          continue;
        }
        if (upper === 'UID SEARCH DELETED') {
          socket.write(`* SEARCH\r\n${tag} OK SEARCH completed\r\n`);
          continue;
        }
        if (upper.startsWith('UID FETCH ')) {
          const h = Buffer.from(message.split('\r\n\r\n')[0] + '\r\n\r\n', 'latin1');
          const b = Buffer.from(message.split('\r\n\r\n').slice(1).join('\r\n\r\n'), 'latin1');
          socket.write(`* 1 FETCH (UID 1 BODY[HEADER] {${h.length}}\r\n`);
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
  });
  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* gone */ } });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const run = () => new Promise((resolve) => {
  const child = spawn(process.execPath, [HARNESS], {
    cwd: ROOT,
    env: { ...process.env, ...process.envForSynthetic || {} },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 120000);
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
});

(async () => {
  let dav, cal, imap;
  try {
    dav = await startHttps((req, res) => {
      if (req.headers.authorization !== basic) { res.writeHead(401, { 'www-authenticate': 'Basic realm="Northstar"' }); res.end(); return; }
      if (req.method === 'PROPFIND') { res.writeHead(207, { 'content-type': 'application/xml' }); res.end(davXml); return; }
      if (req.method === 'GET' && req.url === '/dav/one.txt') { res.end('Northstar note'); return; }
      res.writeHead(404); res.end();
    });
    cal = await startHttp((req, res) => {
      if (req.method === 'REPORT') { res.writeHead(207, { 'content-type': 'application/xml' }); res.end(calXml); return; }
      res.writeHead(404); res.end();
    });
    imap = await startImap();
    process.envForSynthetic = {
      LOKYNI_WEBDAV_URL: `https://127.0.0.1:${dav.address().port}/dav/`,
      LOKYNI_WEBDAV_USER: 'avery',
      LOKYNI_WEBDAV_PASS: 'quill',
      LOKYNI_WEBDAV_TLS_FP: fingerprint,
      LOKYNI_CALDAV_URL: `http://127.0.0.1:${cal.address().port}/cal/`,
      LOKYNI_IMAP_HOST: '127.0.0.1',
      LOKYNI_IMAP_PORT: String(imap.address().port),
      LOKYNI_IMAP_USER: 'avery',
      LOKYNI_IMAP_PASS: 'quill',
      LOKYNI_IMAP_SECURE: 'false',
      LOKYNI_IMAP_MAX: '5',
    };
    const { code, out } = await run();
    process.stdout.write(out);
    if (code !== 0) throw new Error(`live harness exited ${code}`);
    for (const type of ['webdav', 'caldav', 'imap']) {
      if (!new RegExp(`✓ ${type}:`).test(out)) throw new Error(`missing ${type} result`);
    }
    console.log('\nSynthetic live connector pass complete.');
  } catch (e) {
    console.error('\n✗ SYNTHETIC LIVE CONNECTOR CHECK FAILED:', e.message);
    process.exitCode = 1;
  } finally {
    for (const s of [dav, cal, imap]) { try { s.close(); } catch { /* gone */ } }
  }
})();
