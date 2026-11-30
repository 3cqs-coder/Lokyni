'use strict';
// Local release verification for the parts that need no credentials or external service:
//   • backup -> restore carries a workspace's connector config, cursor, and review queue;
//   • workspace export/import round-trips;
//   • the real live-connector harness runs against synthetic loopback WebDAV, CalDAV, and IMAP.
// The PDF guide is reported if present, but is not required for this check.
//
// Run: `npm run test:release`.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const checks = [];

const run = (label, file) => {
  const started = Date.now();
  const r = spawnSync(process.execPath, [file], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8', timeout: 300000 });
  const ok = r.status === 0;
  checks.push({ label, ok });
  console.log(`${ok ? '✓' : '✗'} ${label} (${Date.now() - started} ms)`);
  if (!ok) {
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    if (out) console.log(out.split('\n').slice(-12).join('\n'));
  }
  return ok;
};

console.log('Release verification\n');
run('workspace backup -> restore', path.join(ROOT, 'lib', 'test', 'unit', 'workspace-context-backup.test.js'));
run('workspace backup portability', path.join(ROOT, 'lib', 'test', 'unit', 'workspace-portability.test.js'));
run('synthetic live connectors', path.join(ROOT, 'lib', 'test', 'live', 'synthetic.js'));

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
console.log(`\nVersion: ${pkg.version} (unreleased unless a tag exists)`);
const pdf = path.join(ROOT, 'docs', 'pandoc', 'README.pdf');
if (fs.existsSync(pdf)) {
  const mb = (fs.statSync(pdf).size / (1024 * 1024)).toFixed(1);
  console.log(`PDF guide: present (${mb} MB)`);
} else {
  console.log('PDF guide: not built (run docs/pandoc/pandoc.sh)');
}
console.log('\nStill manual: installers on each OS, a real credential run, and device accessibility.');

const failed = checks.filter(c => !c.ok);
if (failed.length) {
  console.error(`\n${failed.length} release check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log('\nAutomated release checks passed.');
}
