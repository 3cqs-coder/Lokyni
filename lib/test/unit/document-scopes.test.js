'use strict';
// Guards saved-scope CRUD and normalization. Synthetic names only.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const sc = require(path.join(ROOT, 'lib', 'documents', 'scopes'));
const id = (n) => n.toString(16).padStart(64, '0');

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepStrictEqual(a, b, msg); };

try {
  const created = sc.createScope([], { name: '  Northstar 2026 ', docIds: [id(1), id(2), id(1)], filters: { docTypes: ['invoice'], tags: ['tax'] } });
  ok(created.ok, 'a valid scope is created');
  eq(created.scope.name, 'Northstar 2026', 'the name is collapsed');
  eq(created.scope.docIds, [id(1), id(2)], 'document ids are de-duplicated');
  eq(created.scope.filters.docTypes, ['invoice'], 'filters are normalized through the shared schema');
  ok(sc.ID_RE.test(created.scope.id), 'the id is stable-format');

  const empty = sc.createScope([], { name: 'Empty' });
  ok(!empty.ok, 'a scope with no documents and no filters is refused');

  const duplicate = sc.createScope(created.scopes, { name: 'northstar 2026', docIds: [id(1)] });
  ok(!duplicate.ok, 'a duplicate name is refused case-insensitively');

  const noName = sc.createScope([], { docIds: [id(1)] });
  ok(!noName.ok, 'a scope needs a name');

  const updated = sc.updateScope(created.scopes, created.scope.id, { docIds: [id(3), 'not-an-id'], filters: { languages: ['fr'] } });
  ok(updated.ok, 'a scope can be updated');
  eq(updated.scope.docIds, [id(3)], 'invalid document ids are dropped');
  eq(updated.scope.filters.languages, ['fr'], 'filters are replaced');
  eq(updated.scope.created, created.scope.created, 'creation time is preserved');
  ok(updated.scope.updated >= created.scope.updated, 'update time advances');

  const renamed = sc.updateScope(updated.scopes, created.scope.id, { name: 'Orchid matters' });
  ok(renamed.ok, 'a scope can be renamed');

  const resolved = sc.scopeForQuery(renamed.scopes, created.scope.id);
  ok(resolved && resolved.name === 'Orchid matters', 'a scope resolves to the query contract');
  eq(sc.scopeForQuery(renamed.scopes, 'sc_ffffffffffff'), null, 'an unknown scope returns null');
  eq(sc.scopeForQuery(renamed.scopes, null), null, 'no scope returns null');

  const removed = sc.deleteScope(renamed.scopes, created.scope.id);
  ok(removed.ok && removed.scopes.length === 0, 'a scope can be deleted');
  ok(!sc.deleteScope([], created.scope.id).ok, 'deleting an unknown scope reports an error');

  const malformed = sc.normalizeScopes([null, {}, { id: 'bad', name: 'x' }, { id: 'sc_aaaaaaaaaaaa', name: '  ' }]);
  eq(malformed, [], 'malformed scopes are discarded');

  const bounded = sc.normalizeScopes(Array.from({ length: 100 }, (_, i) => ({
    id: 'sc_' + i.toString(16).padStart(12, '0'), name: 'Scope ' + i, docIds: [],
  })));
  eq(bounded.length, sc.MAX_SCOPES, 'the scope list is bounded');

  const manyDocs = sc.createScope([], { name: 'Large', docIds: Array.from({ length: 6000 }, (_, i) => id(i)) });
  ok(manyDocs.ok && manyDocs.scope.docIds.length === sc.MAX_DOCS_PER_SCOPE, 'scope membership is bounded');

  console.log(`\nALL DOCUMENT-SCOPES UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-SCOPES UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
