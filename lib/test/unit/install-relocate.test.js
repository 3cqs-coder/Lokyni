'use strict';
// Moving a configured checkout into the canonical install directory must carry the live
// config.json, not just the documents. The app stage creates <install>/config for the shipped
// template before the data stage runs, so a plain "destination exists" check used to strand the
// user's provider/key settings in the source folder. Run: `npm run test:unit`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-relocate-home-'));
const source = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-relocate-src-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'lokyni', files: ['lokyni.js', 'config/config.json.default'] }));
fs.writeFileSync(path.join(source, 'lokyni.js'), '// synthetic entry\n');
fs.mkdirSync(path.join(source, 'node_modules'), { recursive: true });
fs.writeFileSync(path.join(source, 'node_modules', '.keep'), '');
fs.mkdirSync(path.join(source, 'config'), { recursive: true });
fs.writeFileSync(path.join(source, 'config', 'config.json.default'), '{}\n');
fs.writeFileSync(path.join(source, 'config', 'config.json'), '{"provider":"ollama","model":"synthetic-model"}\n');
fs.mkdirSync(path.join(source, 'data', 'documents'), { recursive: true });
fs.writeFileSync(path.join(source, 'data', 'documents', 'note.txt'), 'Northstar note\n');

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

try {
  const svc = require(path.resolve(__dirname, '..', '..', '..', 'lib', 'service'));
  const target = svc.relocateToInstallDir(source, { assumeYes: true });
  eq(target, path.join(home, '.lokyni'), 'the install target is the canonical state directory');
  ok(fs.existsSync(path.join(target, 'config', 'config.json')), 'the live config.json is installed');
  eq(fs.readFileSync(path.join(target, 'config', 'config.json'), 'utf-8'), '{"provider":"ollama","model":"synthetic-model"}\n',
    'the installed config is byte-identical');
  ok(!fs.existsSync(path.join(source, 'config', 'config.json')), 'the source config is moved, not duplicated');
  ok(fs.existsSync(path.join(target, 'data', 'documents', 'note.txt')), 'the documents move with it');

  console.log(`\nALL INSTALL-RELOCATE UNIT TESTS PASSED (${checks} checks)`);
} catch (e) {
  console.error('\n✗ INSTALL-RELOCATE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(source, { recursive: true, force: true }); } catch { /* best-effort */ }
}
