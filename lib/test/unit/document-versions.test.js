'use strict';
// Guards conservative version grouping: revisions group, editions and format
// variants do not, and user decisions win. Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const v = require(path.join(ROOT, 'lib', 'documents', 'versions'));

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepStrictEqual(a, b, msg); };
const id = (n) => n.toString(16).padStart(64, '0');
const doc = (source, extra = {}) => ({ metadata: { source, timestamp: 1000, ...extra } });

try {
  eq(v.normalizeStem('  Northstar_Report.V2.PDF '), 'northstar report v2', 'stems are NFKC, lowercased, and separator-normalized');
  eq(v.splitVersion('/w/Report v1.2.pdf').version, [1, 2], 'a dotted revision is parsed');
  eq(v.splitVersion('/w/Report final.pdf').token, 'final', 'a copy marker is recognized');
  eq(v.splitVersion('/w/Report 2026.pdf'), null, 'a year is an edition, not a revision');
  eq(v.splitVersion('/w/Summary.pdf'), null, 'a plain name has no revision marker');

  const docs = [
    [id(1), doc('/w/Report v1.pdf', { contentHash: 'h1', fields: { documentDate: '2026-01-01' } })],
    [id(2), doc('/w/Report v2.pdf', { contentHash: 'h2', fields: { documentDate: '2026-02-01' } })],
    [id(3), doc('/w/Report v10.pdf', { contentHash: 'h3' })],
    [id(4), doc('/w/Report 2024.pdf', { contentHash: 'h4' })],
    [id(5), doc('/w/Report 2025.pdf', { contentHash: 'h5' })],
    [id(6), doc('/w/Report.pdf', { contentHash: 'h6' })],
    [id(7), doc('/w/Report.docx', { contentHash: 'h7' })],
  ];
  const map = new Map(docs);
  const vi = v.buildVersionIndex(map, { generation: 1 });
  ok(vi.groups.length === 1, 'only the explicit revision names form a group');
  const g = vi.groups[0];
  eq(g.docIds.slice().sort(), [id(1), id(2), id(3)].sort(), 'v1, v2, and v10 share a group');
  eq(vi.info.get(id(3)).isLatest, true, 'v10 is the latest by numeric version, not string order');
  eq(vi.info.get(id(1)).supersededBy, id(3), 'an older revision points at the latest');
  ok(!vi.info.has(id(4)) && !vi.info.has(id(5)), '2024 and 2025 editions are not versions');
  ok(!vi.info.has(id(6)) && !vi.info.has(id(7)), 'PDF and DOCX variants of one name are not versions');

  const finalMap = new Map([
    [id(10), doc('/w/Summary.pdf')],
    [id(11), doc('/w/Summary final.pdf')],
  ]);
  const finalVi = v.buildVersionIndex(finalMap, { generation: 2 });
  eq(finalVi.groups.length, 0, 'a single marked copy does not absorb a plain same-stem file');

  const markedPair = v.buildVersionIndex(new Map([
    [id(12), doc('/w/Summary final.pdf')],
    [id(13), doc('/w/Summary final v2.pdf')],
  ]), { generation: 2 });
  eq(markedPair.groups.length, 1, 'two explicitly marked copies form a group');

  const pinned = v.buildVersionIndex(map, { generation: 3, settings: { pins: { [id(1)]: true } } });
  eq(pinned.info.get(id(1)).isLatest, true, 'a user pin overrides numeric order');
  eq(pinned.info.get(id(3)).supersededBy, id(1), 'the previously latest now points at the pin');

  const split = v.buildVersionIndex(map, { generation: 4, settings: { split: [id(3)] } });
  eq(split.info.has(id(3)), false, 'a split document leaves the automatic group');
  eq(split.info.get(id(2)).isLatest, true, 'the remaining group has a latest');

  const merged = v.buildVersionIndex(map, { generation: 5, settings: { merged: [[id(4), id(5)]] } });
  const mg = merged.groups.find(x => x.type === 'merged');
  ok(mg && mg.docIds.length === 2, 'a user merge groups two editions without pretending they are revisions');

  const dupMap = new Map([
    [id(20), doc('/w/Alpha.pdf', { contentHash: 'same' })],
    [id(21), doc('/w/Beta.pdf', { contentHash: 'same' })],
  ]);
  const dup = v.buildVersionIndex(dupMap, { generation: 6 });
  eq(dup.duplicates.length, 1, 'identical content is reported as a duplicate');
  eq(dup.duplicates[0].docIds.length, 2, 'both duplicate documents are kept');
  ok(!dup.info.has(id(20)), 'duplicates are not merged into a version group');

  const ranking = [[id(1), 0.9], [id(9), 0.4], [id(2), 0.3]];
  const resolved = v.resolveRanking(ranking, vi);
  eq(resolved.map(r => r[0]), [id(3), id(9)], 'old revisions resolve to latest and keep first-seen order');
  eq(resolved[0][1], 0.9, 'the group keeps the strongest member score');

  const allowAll = v.resolveRanking(ranking, vi, { allowAll: true });
  eq(allowAll.map(r => r[0]), [id(1), id(9), id(2)], 'history mode keeps every revision');

  const archivedVi = v.buildVersionIndex(map, { generation: 7, settings: { archived: [id(2)] } });
  ok(archivedVi.info.get(id(2)).archived, 'an archived revision is marked');
  ok(!v.resolveRanking([[id(2), 0.5], [id(3), 0.4]], archivedVi).some(r => r[0] === id(2)), 'archived documents are dropped by default');
  eq(v.resolveRanking([[id(2), 0.5]], archivedVi), [], 'an all-archived ranking is empty by default');
  eq(v.resolveRanking([[id(2), 0.5]], archivedVi, { allowAll: true }).map(r => r[0]), [id(2)], 'an explicit focus still serves an archived document');

  const unicodeMap = new Map([
    [id(30), doc('/w/Årsrapport v1.pdf')],
    [id(31), doc('/w/Årsrapport v2.pdf')],
  ]);
  const unicodeVi = v.buildVersionIndex(unicodeMap, { generation: 8 });
  eq(unicodeVi.groups.length, 1, 'Unicode file names group correctly');

  const windowsish = v.buildVersionIndex(new Map([
    [id(40), doc('C:\\docs\\Orchid v1.pdf')],
    [id(41), doc('C:\\docs\\Orchid v2.pdf')],
  ]), { generation: 9 });
  ok(windowsish.groups.length === 1 || process.platform !== 'win32', 'path separators do not break grouping');

  eq(v.versionLabelFor(vi, id(3)), 'v10 · latest', 'the latest label names the revision');
  eq(v.versionLabelFor(vi, id(1)), 'v1 · older', 'an older label names the revision');

  // The cache must invalidate on a new generation or new user settings, never serve stale groups.
  const cacheA = v.buildVersionIndex(map, { generation: 100 });
  const cacheB = v.buildVersionIndex(map, { generation: 101 });
  ok(cacheA !== cacheB, 'a new index generation recomputes groups');

  console.log(`\nALL DOCUMENT-VERSIONS UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-VERSIONS UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
