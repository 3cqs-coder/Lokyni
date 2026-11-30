'use strict';
// Guards the human-approved proposal queue: prepare, approve, reject, stale detection,
// and bounded scanning. Synthetic documents only.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-proposals-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };
const id = (n) => n.toString(16).padStart(64, '0');

try {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const proposals = require(path.join(ROOT, 'lib', 'workflows', 'proposals'));
  const store = require(path.join(ROOT, 'lib', 'documents', 'store'));
  wsm.ensureWorkspace(tmp, 'default');

  const created = proposals.create('default', {
    docId: id(1), docName: 'Northstar Invoice.pdf',
    fields: { docType: 'invoice', documentDate: '2026-03-14' },
    reason: 'Suggested from the file name.',
  });
  ok(created.ok, 'a valid proposal is created');
  eq(created.proposal.status, 'pending', 'a new proposal starts pending');
  eq(proposals.list('default').length, 1, 'the proposal is persisted');
  ok(!proposals.create('default', { docId: id(1), fields: { docType: 'invoice' } }).ok, 'a second pending proposal for one document is refused');

  const approved = proposals.decide('default', created.proposal.id, 'approve');
  ok(approved.ok, 'approval succeeds');
  eq(approved.proposal.status, 'approved', 'the proposal is marked approved');
  eq(store.read('default').fields[id(1)].docType, 'invoice', 'approval applies the metadata');
  eq(store.read('default').fields[id(1)].documentDate, '2026-03-14', 'every prepared field is applied');
  ok(!proposals.decide('default', created.proposal.id, 'approve').ok, 'a proposal cannot be decided twice');

  const stale = proposals.create('default', { docId: id(2), fields: { docType: 'report' } });
  ok(stale.ok, 'a second proposal is created');
  store.saveFields('default', id(2), { docType: 'contract' });
  ok(!proposals.decide('default', stale.proposal.id, 'approve').ok, 'approval is refused after the user edits the document');
  ok(proposals.decide('default', stale.proposal.id, 'reject').ok, 'a stale proposal can still be rejected');

  const idx = {
    parentMap: new Map([
      [id(3), { content: 'Northstar invoice 2026-04-01', metadata: { source: '/w/Invoice April.pdf', fileType: 'PDF' } }],
      [id(4), { content: 'Orchid report 2026-05-01', metadata: { source: '/w/Orchid Report.pdf', fileType: 'PDF' } }],
      [id(5), { content: 'Avery Quill resume', metadata: { source: '/w/Avery Quill Resume.pdf', fileType: 'PDF' } }],
    ]),
  };
  const scanned = proposals.scan('default', idx, { maxDocs: 10 });
  ok(scanned.ok, 'scan succeeds');
  eq(scanned.created, 3, 'one proposal is prepared per document without metadata');
  eq(scanned.proposals.filter(p => p.status === 'pending').length, 3, 'prepared proposals are pending');
  const again = proposals.scan('default', idx, { maxDocs: 10 });
  eq(again.created, 0, 'a second scan does not duplicate pending proposals');

  eq(proposals.normalizeProposal({ id: 'bad', docId: id(1), fields: {} }), null, 'a malformed proposal is dropped');
  eq(proposals.clientSchema().statuses.map(s => s.id), ['pending', 'approved', 'rejected'], 'the client schema exposes the shared status vocabulary');

  console.log(`\nALL WORKFLOW-PROPOSALS UNIT TESTS PASSED (${checks} checks)`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
} catch (e) {
  console.error('\n✗ WORKFLOW-PROPOSALS UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(1);
}
