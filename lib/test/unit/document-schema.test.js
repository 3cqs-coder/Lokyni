'use strict';
// Guards the single metadata schema: normalization, filters, and the client
// projection. Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const s = require(path.join(ROOT, 'lib', 'documents', 'schema'));

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepStrictEqual(a, b, msg); };

try {
  eq(s.normalizeDate('2026-03-14'), '2026-03-14', 'ISO date is preserved');
  eq(s.normalizeDate(new Date(Date.UTC(2026, 2, 14, 23, 30))), '2026-03-14', 'a Date normalizes to its UTC day');
  eq(s.normalizeDate('2026-02-30'), null, 'an impossible calendar date is rejected');
  eq(s.normalizeDate('14/03/2026'), null, 'schema does not guess ambiguous day/month order');
  eq(s.normalizeNumber('1 234,56'), 1234.56, 'a number string loses grouping');
  eq(s.normalizeCurrency('eur'), 'EUR', 'currency is uppercase ISO');
  eq(s.normalizeCurrency('Euro'), null, 'a currency name is not an ISO code');
  eq(s.normalizeLanguage('PT_br'), 'pt', 'language keeps the primary subtag');

  const fields = s.normalizeFields({
    docType: 'invoice', documentDate: '2026-03-14', amount: '1234.56', currency: 'EUR',
    organization: '  Northstar   Tax ', people: ['Avery Quill', 'avery quill'], tags: ['tax', 'Tax', '2026'],
    language: 'EN-us', status: 'active', unknown: 'ignored', title: '  Invoice  ',
  });
  eq(fields.docType, 'invoice', 'known enum value is kept');
  eq(fields.organization, 'Northstar Tax', 'text is NFKC/collapsed');
  eq(fields.people, ['Avery Quill'], 'tags de-duplicate case-insensitively');
  eq(fields.tags, ['tax', '2026'], 'tags keep order and drop duplicates');
  eq(fields.language, 'en', 'language is a primary subtag');
  ok(!('unknown' in fields), 'unknown keys never enter metadata');
  eq(s.normalizeFields(null), {}, 'null input yields empty fields');

  eq(s.normalizeField('docType', 'not-a-type'), null, 'an unknown enum value is rejected');
  eq(s.normalizeField('amount', 'NaN'), null, 'a non-finite amount is rejected');
  eq(s.normalizeField('people', new Array(100).fill('Avery Quill')), ['Avery Quill'], 'tag lists are bounded and de-duplicated');

  const merged = s.effectiveFields({ docType: 'invoice', amount: 10 }, { amount: 12, organization: 'Northstar Tax' });
  eq(merged.docType, 'invoice', 'a user edit does not erase other inferred fields');
  eq(merged.amount, 12, 'a user edit wins');
  eq(merged.organization, 'Northstar Tax', 'a user can add a field');

  const filter = s.normalizeFilters({
    docTypes: ['invoice', 'bogus'], languages: ['FR', 'fr'], tags: ['Tax', '2026'], organization: 'northstar tax',
    dateFrom: '2026-01-01', dateTo: '2026-12-31', minAmount: '100', maxAmount: '2000', currency: 'eur',
    unknown: 'ignored',
  });
  eq(filter.docTypes, ['invoice'], 'unknown document types are dropped');
  eq(filter.languages, ['fr'], 'language filters are normalized and de-duplicated');
  eq(filter.currency, 'EUR', 'filter currency is normalized');

  const good = { docType: 'invoice', language: 'fr', tags: ['tax', '2026'], organization: 'Northstar Tax', currency: 'EUR', documentDate: '2026-03-14', amount: 1234.56 };
  ok(s.matchesFilters(good, filter), 'a matching document passes every hard filter');
  ok(!s.matchesFilters({ ...good, docType: 'contract' }, filter), 'a wrong type is rejected');
  ok(!s.matchesFilters({ ...good, documentDate: '2025-03-14' }, filter), 'a date outside the range is rejected');
  ok(!s.matchesFilters({ ...good, amount: 50 }, filter), 'an amount below the minimum is rejected');
  ok(!s.matchesFilters({ ...good, tags: ['tax'] }, filter), 'every requested tag must be present');
  ok(s.matchesFilters({}, {}), 'an empty filter matches everything');
  ok(s.matchesFilters(null, null), 'malformed fields never throw');

  const client = s.clientSchema();
  eq(client.version, s.SCHEMA_VERSION, 'client schema carries the version');
  ok(client.fields.every(f => typeof f.id === 'string' && typeof f.label === 'string' && typeof f.type === 'string'), 'every field has id, label, type');
  eq(client.fields.map(f => f.id), s.FIELD_IDS, 'client and server field order agree');
  ok(!JSON.stringify(client).includes('function'), 'the client projection carries no functions');
  ok(client.filterRules && typeof client.filterRules.language === 'string' && typeof client.filterRules.currency === 'string',
    'the client receives the filter patterns from the server');
  const clientLang = new RegExp(client.filterRules.language, 'i');
  const clientCur = new RegExp(client.filterRules.currency, 'i');
  ok(clientLang.test('en-US') && clientLang.test('fr') && !clientLang.test('English'), 'the shared language pattern accepts codes, not names');
  ok(clientCur.test('usd') && !clientCur.test('US'), 'the shared currency pattern requires three letters');
  eq(s.normalizeFilters({ docTypes: 'invoice' }).docTypes, undefined, 'a scalar filter is ignored, not coerced');

  console.log(`\nALL DOCUMENT-SCHEMA UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-SCHEMA UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
