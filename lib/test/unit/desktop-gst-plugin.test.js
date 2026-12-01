'use strict';
// The Tauri Linux bundler downloads the asset:// GStreamer plugin in one unretried request and fails
// the whole .deb/.rpm build on a hash mismatch. prepare-sidecar now prefetches the same file into the
// bundler's tools cache with retries and the same pinned SHA-256. This test drives that helper with
// fakes: a valid download, a bad download, a cache hit, and a non-Linux host. No network.
// Run: `npm run test:unit`.

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const PROJECT = path.resolve(__dirname, '..', '..', '..');
const gst = require(path.join(PROJECT, 'src-tauri', 'prepare-gst-plugin'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.strictEqual(a, b, m); };
const eqDeep = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

const roots = [];
const tmpRoot = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lok-gst-')); roots.push(d); return d; };

(async () => {
  try {
    // ── pure helpers ──
    eq(gst.archFor('x64'), 'x86_64', 'x64 maps to the bundler\'s x86_64 asset name');
    eq(gst.archFor('arm64'), 'aarch64', 'arm64 maps to the bundler\'s aarch64 asset name');
    eq(gst.archFor('ia32'), null, 'an architecture without a prebuilt plugin is not guessed');
    eq(gst.cachedFileFor('aarch64', '/cache'), path.join('/cache', 'gstreamer-1.0', 'aarch64', 'libgsttauriasset.so'),
      'the cache path matches tauri-bundler\'s tools directory layout');
    eq(gst.assetUrlFor('x86_64'), 'https://github.com/tauri-apps/tauri-gstreamer-plugin/releases/download/gst-plugin-tauri-v0.0.2/libgsttauriasset-x86_64.so',
      'the prefetch uses the bundler\'s pinned release URL');
    for (const [arch, hash] of Object.entries(gst.HASHES)) {
      ok(/^[0-9a-f]{64}$/.test(hash), `the ${arch} hash is a lowercase SHA-256`);
    }
    eq(gst.sha256(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'sha256 hashes bytes');
    ok(gst.hashMatches(Buffer.from('abc'), 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD'),
      'hash comparison is case-insensitive');
    ok(!gst.hashMatches(Buffer.from('abc'), gst.HASHES.aarch64), 'a wrong file does not pass');

    // ── valid download is written atomically and verified ──
    const root = tmpRoot();
    const good = Buffer.from('synthetic-plugin-bytes');
    const result = await gst.prepareGstPlugin({
      platform: 'linux', arch: 'arm64', root, hashes: { aarch64: gst.sha256(good) },
      fetchImpl: async () => good,
    });
    eq(result, 'downloaded', 'a valid file is fetched and cached');
    const dest = gst.cachedFileFor('aarch64', root);
    ok(fs.existsSync(dest), 'the cached plugin exists');
    ok(fs.readFileSync(dest).equals(good), 'the cached bytes are exactly the verified download');
    eqDeep(fs.readdirSync(path.dirname(dest)), [gst.PLUGIN_FILE], 'no temporary file is left behind');

    // ── a cache hit makes no request ──
    let fetched = 0;
    const again = await gst.prepareGstPlugin({
      platform: 'linux', arch: 'arm64', root, hashes: { aarch64: gst.sha256(good) },
      fetchImpl: async () => { fetched++; return good; },
    });
    eq(again, 'cached', 'a valid cached plugin is reused');
    eq(fetched, 0, 'a cache hit makes no network request');

    // ── a mismatched download is refused and never cached ──
    const badRoot = tmpRoot();
    const bad = await gst.prepareGstPlugin({
      platform: 'linux', arch: 'arm64', root: badRoot, hashes: { aarch64: gst.sha256(good) },
      fetchImpl: async () => Buffer.from('not the plugin'),
    });
    eq(bad, 'unavailable', 'a hash-mismatched download is refused');
    ok(!fs.existsSync(gst.cachedFileFor('aarch64', badRoot)), 'nothing is cached from a mismatched download');

    // ── a failed download is non-fatal; the bundler still gets its own chance ──
    const offline = await gst.prepareGstPlugin({
      platform: 'linux', arch: 'x64', root: tmpRoot(), hashes: { x86_64: gst.sha256(good) },
      fetchImpl: async () => { throw new Error('offline'); },
    });
    eq(offline, 'unavailable', 'an offline prefetch warns instead of failing the whole build');

    // ── other platforms are untouched ──
    eq(await gst.prepareGstPlugin({ platform: 'darwin', arch: 'arm64', root: tmpRoot() }), 'skipped',
      'macOS builds skip the Linux-only plugin');

    // ── wiring: the build stages it before the bundler runs ──
    const sidecar = fs.readFileSync(path.join(PROJECT, 'src-tauri', 'prepare-sidecar.js'), 'utf-8');
    ok(sidecar.includes("require('./prepare-gst-plugin')") && sidecar.includes('await prepareGstPlugin()'),
      'prepare-sidecar prefetches the plugin during the Tauri before-build step');
    const workflow = fs.readFileSync(path.join(PROJECT, '.github', 'workflows', 'desktop.yml'), 'utf-8');
    ok(/path: ~\/\.cache\/tauri/.test(workflow) && /tauri-tools-/.test(workflow),
      'the desktop workflow caches the Tauri Linux tools directory');

    console.log(`\nALL DESKTOP GST-PLUGIN UNIT TESTS PASSED (${checks} checks)`);
  } catch (e) {
    console.error('\n✗ DESKTOP GST-PLUGIN UNIT TEST FAILED:', e && e.message);
    process.exitCode = 1;
  } finally {
    for (const d of roots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
  }
})();
