'use strict';
// Guards the native IMAP client's literal framing and config validation with a fake
// socket. No network is used. Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const imap = require(path.join(ROOT, 'lib', 'connectors', 'imap'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const run = async () => {
  eq(imap.quote('a"b\\c'), '"a\\"b\\\\c"', 'quoted strings escape quotes and backslashes');
  eq(imap.validate({ host: 'imap.example.test', username: 'avery', password: 'quill' }).port, 993, 'TLS defaults to port 993');
  eq(imap.validate({ host: 'imap.example.test', username: 'avery', password: 'quill', mailboxes: 'INBOX, Archive/2026, INBOX' }).mailboxes, ['INBOX', 'Archive/2026'], 'multiple mailboxes are de-duplicated and bounded');

  let threw = false;
  try { imap.validate({ host: 'imap.example.test', username: 'avery', password: 'quill', secure: false }); } catch { threw = true; }
  ok(threw, 'plain IMAP is refused for a remote host');
  ok(imap.validate({ host: '127.0.0.1', username: 'avery', password: 'quill', secure: false }).secure === false, 'plain IMAP is allowed on loopback');

  const sock = new EventEmitter();
  sock.write = (line) => {
    const tag = line.split(' ')[0];
    setImmediate(() => {
      const head = 'Subject: X';
      const body = 'hello';
      sock.emit('data', Buffer.from(
        `* 1 FETCH (UID 7 BODY[HEADER] {${head.length}}\r\n${head} BODY[TEXT] {${body.length}}\r\n${body})\r\n${tag} OK FETCH completed\r\n`,
        'latin1',
      ));
    });
  };
  const client = new imap.ImapClient(sock);
  const msg = await client.fetch(7);
  ok(msg && msg.header && msg.header.toString('latin1') === 'Subject: X', 'a literal header is framed correctly');
  ok(msg && msg.text && msg.text.toString('latin1') === 'hello', 'a literal body is framed correctly');
  client.close();

  const sock2 = new EventEmitter();
  sock2.write = (line) => {
    const tag = line.split(' ')[0];
    setImmediate(() => sock2.emit('data', Buffer.from(`* SEARCH 8 9 12\r\n${tag} OK SEARCH completed\r\n`, 'latin1')));
  };
  const client2 = new imap.ImapClient(sock2);
  const uids = await client2.searchSince(8);
  eq(uids, [8, 9, 12], 'an incremental UID SEARCH returns the new UIDs');
  client2.close();

  const sock3 = new EventEmitter();
  sock3.write = (line) => {
    const tag = line.split(' ')[0];
    setImmediate(() => sock3.emit('data', Buffer.from(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST () "/" "Archive/2026"\r\n${tag} OK LIST completed\r\n`, 'latin1')));
  };
  const client3 = new imap.ImapClient(sock3);
  const boxes = await client3.listMailboxes();
  eq(boxes, ['Archive/2026', 'INBOX'], 'LIST returns sorted mailbox names');
  client3.close();

  const parsed = require(path.join(ROOT, 'lib', 'connectors', 'parse')).parseEmail(Buffer.concat([msg.header, Buffer.from('\r\n\r\n'), msg.text]));
  ok(parsed.subject === 'X' && parsed.text === 'hello', 'a fetched message parses into a subject and text');

  console.log(`\nALL CONNECTOR-IMAP UNIT TESTS PASSED (${checks} checks)`);
};

run().then(() => process.exit(0)).catch(e => {
  console.error('\n✗ CONNECTOR-IMAP UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
