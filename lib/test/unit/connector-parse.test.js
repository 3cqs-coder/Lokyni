'use strict';
// Guards the native-connector parsers: MIME, RFC 2047, HTML, iCalendar, and DAV XML.
// Synthetic content only. Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const p = require(path.join(ROOT, 'lib', 'connectors', 'parse'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

try {
  eq(p.decodeRfc2047('=?UTF-8?B?UmVjaG51bmc=?='), 'Rechnung', 'base64 RFC 2047 decodes');
  eq(p.decodeRfc2047('=?iso-8859-1?Q?Rechnung_f=FCr_Northstar?='), 'Rechnung für Northstar', 'Q RFC 2047 decodes an 8-bit word');
  eq(p.decodeRfc2047('=?UTF-8?B?5Yqg5YWl?= =?UTF-8?B?5piO57Sw?='), '加入明細', 'adjacent encoded words join');

  const plain = p.parseEmail('Subject: =?UTF-8?B?SW52b2ljZQ==?=\r\nFrom: Avery Quill <avery@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nTotal 1,234.56.\r\n');
  eq(plain.subject, 'Invoice', 'subject is decoded');
  eq(plain.from, 'Avery Quill <avery@example.test>', 'from is kept');
  ok(plain.text.includes('Total 1,234.56.'), 'plain body is kept');

  const multi = p.parseEmail([
    'Subject: Rechnung', 'Content-Type: multipart/alternative; boundary="b1"', '',
    '--b1', 'Content-Type: text/plain; charset=utf-8', '', 'Nur Text', '--b1',
    'Content-Type: text/html; charset=utf-8', '', '<p>Nur <b>Text</b></p>', '--b1--', '',
  ].join('\r\n'));
  eq(multi.text, 'Nur Text', 'multipart prefers text/plain');

  const htmlOnly = p.parseEmail('Subject: Notiz\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Gr&uuml;&szlig;e</p>');
  ok(htmlOnly.text.includes('Grüße'), 'HTML entities are decoded');

  const qp = p.parseEmail('Subject: Test\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nGr=C3=BC=C3=9Fe');
  ok(qp.text.includes('Grüße'), 'quoted-printable UTF-8 decodes');

  const binary = p.parseEmail(Buffer.from('Subject: Latin\r\nContent-Type: text/plain; charset=iso-8859-1\r\n\r\nGr\xFC\xDFe', 'latin1'));
  ok(binary.text.includes('Grüße'), 'a Buffer body preserves its declared single-byte charset');

  const ics = p.parseIcs([
    'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'SUMMARY:Steuertermin', 'DTSTART:20260314T090000Z',
    'DTEND:20260314T100000Z', 'LOCATION:Berlin', 'DESCRIPTION:Unterlagen\\, Ordner', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n'));
  ok(ics.includes('Steuertermin') && ics.includes('2026-03-14 09:00:00Z') && ics.includes('Berlin'), 'ICS event fields are formatted');
  ok(ics.includes('Unterlagen, Ordner'), 'ICS text escapes are undone');

  const folded = p.parseIcs('BEGIN:VEVENT\r\nSUMMARY:Langer \r\n Titel\r\nDTSTART:20260101\r\nEND:VEVENT');
  ok(folded.includes('Langer Titel'), 'folded ICS lines are unfolded');

  const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Notes/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response><d:response><d:href>/dav/Notes/Rechnung%202026.txt</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><d:getcontentlength>42</d:getcontentlength></d:prop></d:propstat></d:response></d:multistatus>`;
  const ms = p.parseMultistatus(xml);
  eq(ms.length, 2, 'both DAV responses parse');
  eq(ms[0].collection, true, 'a collection is recognized');
  eq(ms[1].etag, '"e1"', 'an opaque ETag is kept verbatim');
  eq(ms[1].contentLength, 42, 'content length parses');

  const cal = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/cal/1.ics</d:href><d:propstat><d:prop><d:getetag>"c1"</d:getetag><c:calendar-data>BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Termin\nEND:VEVENT\nEND:VCALENDAR</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`;
  const cm = p.parseMultistatus(cal);
  ok(cm[0].calendarData.includes('SUMMARY:Termin'), 'calendar-data is extracted');

  eq(p.safeFileBase('../../Rechnung: 2026?.txt'), 'Rechnung 2026 .txt', 'a stored name cannot traverse paths');
  eq(p.collapse('  a\r\n\r\n\r\nb  '), 'a\n\nb', 'text is collapsed');

  console.log(`\nALL CONNECTOR-PARSE UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ CONNECTOR-PARSE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
