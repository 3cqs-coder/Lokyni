'use strict';
// Guards connector lifecycle: edit/rename, password retention, explicit clearing, and
// validation before save. Synthetic config only.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-connector-life-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const connectors = require(path.join(ROOT, 'lib', 'mcp', 'connectors'));
  wsm.ensureWorkspace(tmp, 'default');

  const rec = connectors.addConnector(tmp, 'default', {
    type: 'webdav', name: 'Northstar share',
    config: { url: 'https://nas.example.test/dav', username: 'avery', password: 'quill-one' },
  });
  const stored = connectors.listConnectors(tmp, 'default').find(c => c.id === rec.id);
  ok(stored.config.password && stored.config.password !== 'quill-one', 'the password is sealed at rest');
  eq(connectors._openConfig(stored.config).password, 'quill-one', 'the sealed password opens for use');

  const renamed = await connectors.updateConnector(tmp, 'default', rec.id, { name: 'Orchid share' });
  ok(renamed.ok, 'a connector can be renamed');
  eq(connectors.listConnectors(tmp, 'default')[0].name, 'Orchid share', 'the new name is stored');

  const kept = await connectors.updateConnector(tmp, 'default', rec.id, {
    config: { url: 'https://nas.example.test/dav2', username: 'avery', password: '' },
  });
  ok(kept.ok, 'a blank password edit is accepted');
  const afterKeep = connectors.listConnectors(tmp, 'default')[0];
  eq(connectors._openConfig(afterKeep.config).password, 'quill-one', 'a blank password keeps the stored one');
  eq(afterKeep.config.url, 'https://nas.example.test/dav2', 'non-secret fields update');

  const changed = await connectors.updateConnector(tmp, 'default', rec.id, { config: { password: 'quill-two' } });
  ok(changed.ok, 'a new password is accepted');
  eq(connectors._openConfig(connectors.listConnectors(tmp, 'default')[0].config).password, 'quill-two', 'the new password replaces the old one');

  const cleared = await connectors.updateConnector(tmp, 'default', rec.id, { clearPassword: true, config: { password: '' } });
  ok(cleared.ok, 'an explicit clear is accepted');
  ok(!connectors._openConfig(connectors.listConnectors(tmp, 'default')[0].config).password, 'the password can be cleared');

  const scheduled = await connectors.updateConnector(tmp, 'default', rec.id, { schedule: { enabled: true, intervalMinutes: 5 } });
  ok(scheduled.ok, 'a schedule can be saved');
  const sched = connectors.listConnectors(tmp, 'default')[0].schedule;
  eq(sched.enabled, true, 'automatic sync is enabled');
  eq(sched.intervalMinutes, 15, 'the schedule interval is clamped to the shared minimum');

  let rejected = false;
  try { await connectors.updateConnector(tmp, 'default', rec.id, { config: { url: 'http://remote.example.test/dav' } }); }
  catch { rejected = true; }
  ok(rejected, 'an invalid edited config is rejected before save');

  console.log(`\nALL CONNECTOR-LIFECYCLE UNIT TESTS PASSED (${checks} checks)`);
};

run().then(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(0);
}).catch(e => {
  console.error('\n✗ CONNECTOR-LIFECYCLE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  process.exit(1);
});
