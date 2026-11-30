'use strict';
// Guards the corpus health summary and bounded sensitive scan. Synthetic names only.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const h = require(path.join(ROOT, 'lib', 'documents', 'health'));
const v = require(path.join(ROOT, 'lib', 'documents', 'versions'));
const id = (n) => n.toString(16).padStart(64, '0');

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepStrictEqual(a, b, msg); };

const run = async () => {
  const now = Date.UTC(2026, 10, 30);
  const map = new Map([
    [id(1), { content: 'Northstar invoice 2026-03-14', metadata: { source: '/w/Report v1.pdf', timestamp: now, contentHash: 'same', fields: { docType: 'invoice', documentDate: '2026-03-14', language: 'en' } } }],
    [id(2), { content: 'Northstar invoice 2026-04-14', metadata: { source: '/w/Report v2.pdf', timestamp: now, contentHash: 'same', fields: { docType: 'invoice', documentDate: '2026-04-14', language: 'fr' } } }],
    [id(3), { content: 'scan without text', metadata: { source: '/w/Scan.pdf', timestamp: now, indexedByName: true, fields: {} } }],
    [id(4), { content: 'Avery Quill avery.quill@northstar.example', metadata: { source: '/w/Contact.md', timestamp: now, contentHash: 'other' } }],
  ]);
  const vi = v.buildVersionIndex(map, { generation: now });
  const health = h.buildHealth({
    parentMap: map,
    manifest: { '/w/Scan.pdf': { embedPending: true } },
    skipReport: { tooLarge: ['Huge.pdf (900 MB)'], truncated: ['Scan.pdf (2/10 pages)'], nameOnly: ['Scan.pdf'] },
    versionIndex: { ...vi, lastIndexedAt: now - 8 * 24 * 60 * 60 * 1000 },
    now,
  });
  eq(health.total, 4, 'every indexed document is counted');
  eq(health.counts.nameOnly, 1, 'name-only documents are counted');
  eq(health.counts.superseded, 1, 'older revisions are counted');
  eq(health.counts.duplicateGroups, 1, 'duplicate groups are counted');
  eq(health.counts.versionGroups, 1, 'version groups are counted');
  eq(health.counts.retryPending, 1, 'a retry-pending manifest entry is surfaced');
  eq(health.languages[0].value, 'en', 'language coverage is summarized');
  ok(health.issues.some(i => i.id === 'name_only'), 'a name-only issue is actionable');
  ok(health.issues.some(i => i.id === 'superseded'), 'a superseded issue is actionable');
  ok(health.issues.some(i => i.id === 'duplicates'), 'a duplicate issue is actionable');
  ok(health.issues.some(i => i.id === 'stale_index'), 'an old index is surfaced');
  ok(health.issues.every(i => i.action && typeof i.action.type === 'string'), 'every issue names a safe action');
  ok(health.skips.counts.tooLarge === 1 && health.skips.samples.truncated.length === 1, 'skip counts and samples are carried');

  const sensitive = await h.scanSensitive(map, { maxDocs: 10, maxCharsPerDoc: 4000 });
  eq(sensitive.scanned, 4, 'every document is scanned');
  eq(sensitive.affectedCount, 1, 'one document carries a sensitive value');
  ok(sensitive.categories.some(c => c.value === 'email' && c.count === 1), 'the email count is reported');
  ok(!JSON.stringify(sensitive).includes('avery.quill@'), 'the scan never returns a matched value');
  ok(sensitive.complete, 'a fully scanned corpus is marked complete');

  const bounded = await h.scanSensitive(map, { maxDocs: 2, maxCharsPerDoc: 4000 });
  eq(bounded.scanned, 2, 'the scan respects its document cap');
  ok(!bounded.complete, 'a capped scan is marked incomplete');

  const empty = h.buildHealth({ parentMap: new Map(), now });
  eq(empty.total, 0, 'an empty corpus is valid');
  eq(empty.issues.length, 0, 'an empty corpus raises no alarm');

  console.log(`\nALL DOCUMENT-HEALTH UNIT TESTS PASSED (${checks} checks)`);
};

run().then(() => process.exit(0)).catch(e => {
  console.error('\n✗ DOCUMENT-HEALTH UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
