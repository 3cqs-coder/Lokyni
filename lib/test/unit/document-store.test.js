'use strict';
// Guards the workspace-scoped storage adapter: user metadata overrides, version
// decisions, saved scopes, and starter templates all round-trip through one atomic
// settings file. Uses a throwaway data dir; synthetic ids only.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-docstore-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };
const id = (n) => n.toString(16).padStart(64, '0');

try {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const store = require(path.join(ROOT, 'lib', 'documents', 'store'));
  wsm.ensureWorkspace(tmp, 'default');

  const saved = store.saveFields('default', id(1), {
    docType: 'invoice', documentDate: '2026-03-14', amount: '1234.56', currency: 'EUR',
    tags: ['tax', '2026'], organization: 'Northstar Tax',
  });
  ok(saved.ok, 'a valid metadata correction is saved');
  const read = store.read('default');
  eq(read.fields[id(1)].docType, 'invoice', 'the override is readable');
  eq(read.fields[id(1)].amount, 1234.56, 'the amount is normalized');
  eq(read.fields[id(1)].tags, ['tax', '2026'], 'tag overrides round-trip');

  const cleared = store.saveFields('default', id(1), { tags: null });
  ok(cleared.ok && !store.read('default').fields[id(1)].tags, 'a null clears a user override');

  ok(!store.saveFields('default', id(1), { notAField: 'x' }).ok, 'an unknown field is rejected');
  ok(!store.saveFields('default', 'bad-id', { docType: 'invoice' }).ok, 'an invalid document id is rejected');

  ok(store.applyVersionAction('default', 'archive', id(1)).ok, 'archive is stored');
  ok(store.read('default').versions.archived.includes(id(1)), 'the archive decision is readable');
  ok(store.applyVersionAction('default', 'unarchive', id(1)).ok, 'unarchive is stored');
  ok(store.applyVersionAction('default', 'split', id(1)).ok, 'split is stored');
  ok(store.applyVersionAction('default', 'merge', null, [id(1), id(2)]).ok, 'merge is stored');
  eq(store.read('default').versions.merged[0], [id(1), id(2)], 'the merged set is readable');
  ok(!store.applyVersionAction('default', 'not-an-action', id(1)).ok, 'an unknown version action is refused');

  const createdScope = require(path.join(ROOT, 'lib', 'documents', 'scopes')).createScope([], {
    name: 'Northstar 2026', docIds: [id(1)], filters: { docTypes: ['invoice'] },
  });
  ok(createdScope.ok, 'a scope with documents is created');
  store.saveScopes('default', createdScope.scopes);
  eq(store.read('default').scopes.length, 1, 'the scope is persisted');
  eq(store.read('default').scopes[0].filters.docTypes, ['invoice'], 'scope filters persist');

  const applied = store.applyTemplate('default', 'tax');
  ok(applied.ok, 'a starter template applies');
  ok(applied.persona && applied.scope, 'the template seeds a persona and a scope');
  const after = store.read('default');
  ok(after.scopes.some(s => s.name === 'Tax records'), 'the filter-based template scope exists');
  eq(after.scopes.find(s => s.name === 'Tax records').docIds, [], 'the template scope is filter-based');
  eq(wsm.loadSettings(tmp, 'default').template.id, 'tax', 'the applied template is recorded with its version');

  const beforePersona = wsm.loadSettings(tmp, 'default').persona;
  store.applyTemplate('default', 'contracts');
  eq(wsm.loadSettings(tmp, 'default').persona, beforePersona, 'a second template keeps the existing persona');

  console.log(`\nALL DOCUMENT-STORE UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-STORE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
}
