'use strict';
// prepare-gst-plugin.js — make the asset:// GStreamer plugin available BEFORE the Tauri bundler runs.
//
// Since tauri-bundler 2.11, every Linux .deb/.rpm/.pacman bundle includes a small GStreamer plugin so
// media can play from asset:// URLs. The bundler downloads it once, from a pinned GitHub release, and
// verifies a pinned SHA-256. It does NOT retry: a single truncated or proxied response fails the whole
// installer build with "hash mismatch of downloaded file" (seen on GitHub-hosted runners).
//
// This pre-fetches the same file into the bundler's tools cache with several retries and the same hash
// check, so the bundler finds a valid cached copy and skips its one-shot download. If the prefetch cannot
// complete (offline, or a build that produces no deb/rpm), it warns and lets the bundler try on its own;
// it never makes an unrelated build fail.
//
// The version and hashes must match tauri-bundler's gst_plugin.rs. A newer bundler with a different
// plugin version simply ignores this cache entry (it verifies the hash itself) and downloads its own.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PLUGIN_VERSION = 'gst-plugin-tauri-v0.0.2';
const PLUGIN_FILE = 'libgsttauriasset.so';
const BASE_URL = `https://github.com/tauri-apps/tauri-gstreamer-plugin/releases/download/${PLUGIN_VERSION}`;
const HASHES = Object.freeze({
  x86_64: '7e94585bd146e20022df4fee574f10967840bae9ded3b5099a13b182cdb0d2f8',
  aarch64: '7b80b57e5bcb8b806fd620ca879d52ccdd9a4d65a196918ad9b0ea8feffb8e5a',
});

// process.arch → the architecture name the bundler uses for the asset and cache subdirectory.
const archFor = (arch) => (arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : null);

// tauri-bundler calls `dirs::cache_dir()/tauri` on Linux unless bundle.useLocalToolsDir is set.
const toolsRoot = () => {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir() || '', '.cache');
  return path.join(base, 'tauri');
};

// With bundle.useLocalToolsDir the bundler uses <cargo target>/.tauri instead of the user cache.
const usesLocalToolsDir = () => {
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(__dirname, 'tauri.conf.json'), 'utf-8'));
    return conf && conf.bundle && conf.bundle.useLocalToolsDir === true;
  } catch { return false; }
};
const localToolsRoot = () =>
  path.join(process.env.CARGO_TARGET_DIR || path.join(__dirname, 'target'), '.tauri');
const defaultToolsRoot = () => (usesLocalToolsDir() ? localToolsRoot() : toolsRoot());

const cacheDirFor = (arch, root = toolsRoot()) => path.join(root, 'gstreamer-1.0', arch);
const cachedFileFor = (arch, root) => path.join(cacheDirFor(arch, root), PLUGIN_FILE);
const assetUrlFor = (arch) => `${BASE_URL}/libgsttauriasset-${arch}.so`;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const hashMatches = (buf, expected) => sha256(buf).toLowerCase() === String(expected).toLowerCase();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchBytes(url, { attempts = 4, timeoutMs = 60_000 } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'lokyni-build' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const backoff = [1000, 3000, 8000][Math.min(attempt - 1, 2)];
        console.log(`  … GStreamer plugin download failed (${error.message}); retrying in ${backoff / 1000}s`);
        await sleep(backoff);
      }
    }
  }
  throw lastError;
}

// Ensure a valid cached plugin exists. Returns 'cached', 'downloaded', or 'unavailable'.
async function prepareGstPlugin({
  platform = process.platform,
  arch = process.arch,
  root = defaultToolsRoot(),
  urlFor = assetUrlFor,
  hashes = HASHES,
  fetchImpl = fetchBytes,
} = {}) {
  if (platform !== 'linux') return 'skipped';
  const name = archFor(arch);
  if (!name) {
    console.log(`  ⚠ No prebuilt asset GStreamer plugin for ${arch}; the Linux bundle will build without it.`);
    return 'unavailable';
  }
  const expected = hashes[name];
  const dest = cachedFileFor(name, root);
  const cached = (() => { try { return fs.readFileSync(dest); } catch { return null; } })();
  if (cached && hashMatches(cached, expected)) {
    console.log('  ✓ Asset GStreamer plugin already cached and verified');
    return 'cached';
  }

  const url = urlFor(name);
  let bytes;
  try {
    bytes = await fetchImpl(url);
  } catch (error) {
    console.log(`  ⚠ Could not pre-fetch the asset GStreamer plugin: ${error && error.message || error}`);
    console.log('    The bundler will try its own single download; if it reports a hash mismatch, rerun the build.');
    return 'unavailable';
  }
  if (!hashMatches(bytes, expected)) {
    console.log('  ⚠ The downloaded asset GStreamer plugin did not match its pinned hash; leaving it for the bundler.');
    return 'unavailable';
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, dest);
  } catch (error) {
    try { fs.rmSync(`${dest}.${process.pid}.tmp`, { force: true }); } catch { /* best-effort */ }
    console.log(`  ⚠ Could not save the asset GStreamer plugin cache: ${error && error.message || error}`);
    return 'unavailable';
  }
  console.log(`  ✓ Fetched and verified the asset GStreamer plugin (${Math.round(bytes.length / 1024)} KB)`);
  return 'downloaded';
}

module.exports = { prepareGstPlugin, archFor, toolsRoot, localToolsRoot, defaultToolsRoot, cacheDirFor, cachedFileFor, assetUrlFor, sha256, hashMatches, HASHES, PLUGIN_FILE };
