'use strict';
// Verifies a workspace backup carries the new context state: connector config,
// per-connector sync cursor, and the prepared-change queue. Uses a throwaway data
// directory and a synthetic Maildir path.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-backup-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };
const id = (n) => n.toString(16).padStart(64, '0');

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const backup = require(path.join(ROOT, 'lib', 'export', 'backup'));
  const connectors = require(path.join(ROOT, 'lib', 'mcp', 'connectors'));
  const proposals = require(path.join(ROOT, 'lib', 'workflows', 'proposals'));
  const state = require(path.join(ROOT, 'lib', 'connectors', 'state'));
  wsm.ensureWorkspace(tmp, 'default');

  const mail = path.join(tmp, 'Maildir');
  fs.mkdirSync(path.join(mail, 'cur'), { recursive: true });
  const conn = connectors.addConnector(tmp, 'default', {
    type: 'maildir', name: 'Synthetic mail', config: { path: mail },
  });
  await state.saveState(tmp, 'default', conn.id, {
    version: 1, type: 'maildir', items: { 'cur/one': { file: 'one.txt', mtime: '1', size: 1 } }, cursor: { root: mail },
  });
  proposals.create('default', { docId: id(1), docName: 'Northstar.txt', fields: { docType: 'invoice' } });

  const file = path.join(tmp, 'workspace.lokb');
  await backup.writeBackup(tmp, 'default', fs.createWriteStream(file));
  ok(fs.statSync(file).size > 20, 'a backup file is written');

  const restored = await backup.restoreBackup(tmp, file, { targetId: 'restored' });
  ok(restored && restored.workspaceId === 'restored', 'the backup restores into a new workspace');
  const settings = wsm.loadSettings(tmp, 'restored');
  eq(settings.connectors.length, 1, 'the connector config survives restore');
  eq(settings.connectors[0].name, 'Synthetic mail', 'the connector name survives restore');
  eq(settings.proposals.length, 1, 'the prepared-change queue survives restore');
  eq(settings.proposals[0].fields.docType, 'invoice', 'the proposal fields survive restore');
  const stateFile = state.statePath(tmp, 'restored', conn.id);
  ok(fs.existsSync(stateFile), 'the connector sync cursor survives restore');
  const st = await state.loadState(tmp, 'restored', conn.id, 'maildir');
  eq(st.items['cur/one'].file, 'one.txt', 'the cursor content is readable after restore');

  console.log(`\nALL WORKSPACE-CONTEXT-BACKUP UNIT TESTS PASSED (${checks} checks)`);
};

run().then(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(0);
}).catch(e => {
  console.error('\n✗ WORKSPACE-CONTEXT-BACKUP UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(1);
});
