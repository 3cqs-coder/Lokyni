'use strict';
// Guards local sensitive-data detection and redaction. Synthetic values only.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const s = require(path.join(ROOT, 'lib', 'documents', 'sensitive'));

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepStrictEqual(a, b, msg); };

try {
  const text = 'Contact Avery Quill at avery.quill@northstar.example or +1 (415) 555-0132. ' +
    'IBAN DE89 3704 0044 0532 0130 00. Card 4111 1111 1111 1111. Key sk-proj-abcdefghijklmnop1234.';
  const hit = s.findSensitive(text);
  const cats = new Set(hit.findings.map(f => f.category));
  ok(cats.has('email'), 'an email is detected');
  ok(cats.has('phone'), 'an international phone is detected');
  ok(cats.has('iban'), 'a valid IBAN is detected');
  ok(cats.has('card'), 'a Luhn-valid card is detected');
  ok(cats.has('secret_key'), 'a secret-token shape is detected');

  const red = s.redact(text);
  ok(!red.text.includes('avery.quill@northstar.example'), 'the email value is removed');
  ok(!red.text.includes('4111 1111 1111 1111'), 'the card value is removed');
  ok(red.text.includes('[hidden:email]'), 'a neutral email token is used');
  ok(red.text.includes('[hidden:card]'), 'a neutral card token is used');
  ok(red.findings.every(f => typeof f.category === 'string' && typeof f.count === 'number' && !('value' in f)), 'redaction summaries carry no values');
  ok(!JSON.stringify(red.findings).includes('Avery'), 'no matched value appears in the summary');

  const unicode = s.redact('Schreiben an avery.quill@northstar.example — danke.');
  ok(unicode.text.includes('[hidden:email]'), 'a Unicode sentence is redacted without corruption');

  eq(s.findSensitive('Date 2026-03-14, amount 1.234,56, reference 1234567890').findings.length, 0, 'dates, amounts, and bare numbers are not sensitive');

  const badCard = s.findSensitive('Card 1234 5678 9012 3456');
  ok(!badCard.findings.some(f => f.category === 'card'), 'a card number failing Luhn is not flagged');

  const badIban = s.findSensitive('IBAN DE89 3704 0044 0532 0130 01');
  ok(!badIban.findings.some(f => f.category === 'iban'), 'an IBAN failing mod-97 is not flagged');

  const noPhone = s.findSensitive('Order 4111 1111 1111 1111 shipped');
  ok(noPhone.findings.some(f => f.category === 'card'), 'a bare card is still caught');

  const digits = s.findSensitive('Version 202603141234567890');
  eq(digits.findings.length, 0, 'a long identifier without card/phone shape is left alone');

  const huge = s.redact('x'.repeat(s.MAX_SCAN_CHARS + 100) + ' avery@northstar.example');
  ok(huge.truncated, 'an oversized input reports that only a bounded sample was scanned');
  ok(huge.text.includes('[hidden:email]'), 'the scanned suffix is still redacted');

  eq(s.redact('').text, '', 'empty input is safe');
  eq(s.redact(null).text, '', 'null input is safe');

  console.log(`\nALL DOCUMENT-SENSITIVE UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-SENSITIVE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
