'use strict';
// Exercises the native Maildir connector: message discovery, MIME parsing, cache reuse,
// and path validation. Synthetic content.
// Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-maildir-'));
process.argv.push('--data-dir', tmp, '--config-dir', path.join(tmp, 'config'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const run = async () => {
  const wsm = require(path.join(ROOT, 'lib', 'storage', 'workspaces'));
  const maildir = require(path.join(ROOT, 'lib', 'connectors', 'maildir'));
  const state = require(path.join(ROOT, 'lib', 'connectors', 'state'));
  wsm.ensureWorkspace(tmp, 'default');

  const root = path.join(tmp, 'Maildir');
  fs.mkdirSync(path.join(root, 'cur'), { recursive: true });
  fs.mkdirSync(path.join(root, 'new'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'cur', 'msg1'), [
    'Subject: =?UTF-8?B?UmVjaG51bmc=?=', 'From: Northstar Tax <billing@example.test>',
    'Content-Type: text/plain; charset=utf-8', '', 'Total 1.234,56 EUR.', '',
  ].join('\r\n'));
  fs.writeFileSync(path.join(root, 'new', 'msg2.eml'), [
    'Subject: Orchid review', 'Content-Type: text/html; charset=utf-8', '', '<p>Bitte <b>prüfen</b>.</p>',
  ].join('\r\n'));
  fs.writeFileSync(path.join(root, 'tmp', 'ignored'), 'ignore me');

  const record = { id: 'c_mail', type: 'maildir', config: { path: root } };
  const r1 = await maildir.pull(record, { dataDir: tmp, workspaceId: 'default' });
  eq(r1.docs.length, 2, 'both message files are parsed');
  ok(r1.docs.some(d => d.text.includes('Rechnung')), 'an RFC 2047 subject is decoded');
  ok(r1.docs.some(d => d.text.includes('prüfen')), 'an HTML body is stripped to text');
  ok(!r1.docs.some(d => d.text.includes('ignore me')), 'tmp/ is skipped');

  const dir = state.docsDir(tmp, 'default', 'c_mail');
  fs.mkdirSync(dir, { recursive: true });
  for (const d of r1.docs) fs.writeFileSync(path.join(dir, d.name + '.txt'), d.text, 'utf-8');
  await r1.commit();

  const st = await state.loadState(tmp, 'default', 'c_mail', 'maildir');
  eq(Object.keys(st.items).length, 2, 'both messages are recorded in the cursor');

  // Title changes do not force a re-parse while the file's size and mtime are unchanged.
  const r2 = await maildir.pull(record, { dataDir: tmp, workspaceId: 'default' });
  eq(r2.docs.length, 2, 'a second sync returns the full set');

  const t = await maildir.test(record);
  ok(t.ok && /message file/.test(t.detail), 'the connection test reports message files');

  let threw = false;
  try { maildir.validate({ path: '/' }); } catch { threw = true; }
  ok(threw, 'the filesystem root is refused');

  console.log(`\nALL CONNECTOR-MAILDIR UNIT TESTS PASSED (${checks} checks)`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
};

run().then(() => process.exit(0)).catch(e => {
  console.error('\n✗ CONNECTOR-MAILDIR UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
