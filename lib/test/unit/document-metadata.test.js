'use strict';
// Guards deterministic metadata suggestions across scripts and separators.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const m = require(path.join(ROOT, 'lib', 'documents', 'metadata'));

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepStrictEqual(a, b, msg); };

try {
  const invoice = m.suggestMetadata({
    source: '/docs/Northstar Invoice 2026-03-14.pdf',
    fileType: 'pdf',
    content: 'Northstar Tax\nInvoice\nDate: 2026-03-14\nTotal: €1.234,56\nFrom: Northstar Tax\n',
  });
  eq(invoice.fields.docType, 'invoice', 'a filename and body cue identify an invoice');
  eq(invoice.fields.documentDate, '2026-03-14', 'an ISO date is extracted');
  eq(invoice.fields.amount, 1234.56, 'a European-formatted amount is parsed');
  eq(invoice.fields.currency, 'EUR', 'the euro symbol maps to EUR');
  eq(invoice.fields.organization, 'Northstar Tax', 'a labelled organization line is used');
  ok(invoice.fieldMeta.docType && invoice.fieldMeta.docType.confidence > 0.5, 'provenance and confidence are recorded');

  const german = m.suggestMetadata({
    source: '/docs/Rechnung_Orchid.pdf', fileType: 'pdf',
    content: 'Rechnung\nDatum: 14.03.2026\nBetrag: 1.234,56 EUR\n',
  });
  eq(german.fields.docType, 'invoice', 'German Rechnung maps to invoice');
  eq(german.fields.documentDate, '2026-03-14', 'a day-first date with an unambiguous day is accepted');
  eq(german.fields.currency, 'EUR', 'a currency code is accepted');

  const japanese = m.suggestMetadata({ source: '/docs/請求書_2026.pdf', fileType: 'pdf', content: '請求書\n2026年3月14日\n￥12,345' });
  eq(japanese.fields.docType, 'invoice', 'a Japanese 請求書 maps to invoice');

  const arabic = m.suggestMetadata({ source: '/docs/فاتورة.pdf', fileType: 'pdf', content: 'فاتورة\nالمورد: شركة أوركيد\n' });
  eq(arabic.fields.docType, 'invoice', 'an Arabic فاتورة maps to invoice');
  eq(arabic.fields.organization, 'شركة أوركيد', 'a labelled Arabic organization is kept in its script');

  const cyrillic = m.suggestMetadata({ source: '/docs/Счёт_2026.pdf', fileType: 'pdf', content: 'Счёт\nДата: 2026-03-14\n' });
  eq(cyrillic.fields.docType, 'invoice', 'a Cyrillic счёт maps to invoice');

  const ambiguous = m.suggestMetadata({ source: '/docs/scan.pdf', fileType: 'pdf', content: 'Date 05/06/2026\n' });
  eq(ambiguous.fields.documentDate, undefined, 'an ambiguous day/month date is left unset');

  const usDate = m.suggestMetadata({ source: '/docs/scan.pdf', fileType: 'pdf', content: 'Date 12/31/2026\n' });
  eq(usDate.fields.documentDate, '2026-12-31', 'a month-first date is accepted when the day is greater than 12');

  const contract = m.suggestMetadata({ source: '/docs/Consulting Agreement.pdf', fileType: 'pdf', content: 'This agreement is made between the parties.' });
  eq(contract.fields.docType, 'contract', 'an agreement filename is a contract');

  const note = m.suggestMetadata({ source: '/docs/meeting.md', fileType: 'md', content: '# Notes\n' });
  eq(note.fields.docType, 'note', 'markdown without a stronger cue is a note');

  const image = m.suggestMetadata({ source: '/docs/receipt-2026.png', fileType: 'png', content: '' });
  eq(image.fields.docType, 'receipt', 'a file name cue beats the image extension');

  const huge = m.suggestMetadata({ source: '/docs/big.txt', fileType: 'txt', content: 'x'.repeat(5 * 1024 * 1024) + ' 2026-03-14 ' + 'y'.repeat(5 * 1024 * 1024) });
  ok(huge.fields.title, 'a huge document is sampled without throwing');

  const missing = m.suggestMetadata({});
  eq(missing.fields.docType, 'other', 'missing input still yields a safe default');
  eq(typeof missing.fieldMeta, 'object', 'field provenance is always an object');

  const merged = m.effectiveWithMeta({ fields: { docType: 'invoice', amount: 10 } }, { amount: 99 });
  eq(merged.amount, 99, 'a user override wins over a suggestion');
  eq(merged.docType, 'invoice', 'unoverridden suggestions survive');

  console.log(`\nALL DOCUMENT-METADATA UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-METADATA UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
