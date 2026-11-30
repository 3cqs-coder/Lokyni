'use strict';
// Native Maildir connector. Reads .eml files from a local Maildir (cur/ and new/,
// including nested folders) without touching tmp/ or following symlinks. Messages are
// parsed locally; attachments are skipped and HTML bodies become readable text.
//
// Read-only: no file in the Maildir is changed, moved, or deleted.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const parse = require('./parse');
const state = require('./state');

const DEFAULTS = Object.freeze({ maxMessages: 500, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 });

const validate = (config = {}) => {
  const p = String(config.path || '').trim();
  if (!p) throw new Error('Maildir path is required.');
  if (!path.isAbsolute(p)) throw new Error('Maildir path must be absolute.');
  const norm = p.replace(/[/\\]+$/, '');
  if (!norm || norm === '/' || /^[a-zA-Z]:$/.test(norm)) throw new Error('Refusing to scan a whole drive or filesystem root.');
  return {
    path: norm,
    maxMessages: Math.max(1, Math.min(2000, Number(config.maxMessages) || DEFAULTS.maxMessages)),
    maxFileBytes: Math.max(64 * 1024, Math.min(8 * 1024 * 1024, Number(config.maxFileBytes) || DEFAULTS.maxFileBytes)),
    maxTotalBytes: Math.max(1024 * 1024, Math.min(50 * 1024 * 1024, Number(config.maxTotalBytes) || DEFAULTS.maxTotalBytes)),
  };
};

const listFiles = async (root, max, signal) => {
  const out = [];
  const walk = async (dir, depth) => {
    if (out.length >= max || (signal && signal.aborted) || depth > 12) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= max) break;
      if (e.name === 'tmp' || e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!e.isFile()) continue;
      if (!/\.(eml|txt)$/i.test(e.name) && !/[\\/](cur|new)[\\/]/.test(full)) continue;
      out.push(full);
    }
  };
  await walk(root, 0);
  return out;
};

const pull = async (record, ctx = {}) => {
  const cfg = validate(record.config || {});
  const files = await listFiles(cfg.path, cfg.maxMessages, ctx.signal);
  files.sort();
  const st = ctx.state || await state.loadState(ctx.dataDir, ctx.workspaceId, record.id, 'maildir');
  const docs = [];
  const items = {};
  let total = 0, readErrors = 0;

  for (let i = 0; i < files.length; i++) {
    if (ctx.signal && ctx.signal.aborted) break;
    const full = files[i];
    const rel = path.relative(cfg.path, full).split(path.sep).join('/');
    let stat;
    try { stat = await fsp.stat(full); } catch { readErrors++; continue; }
    if (stat.size > cfg.maxFileBytes) continue;
    const cached = st.items[rel];
    let text = '', fileName = '';
    if (cached && state.isFresh(cached, '', String(stat.mtimeMs), stat.size)) {
      text = await state.readCachedDoc(ctx.dataDir, ctx.workspaceId, record.id, cached.file);
      fileName = cached.file;
    }
    if (!text) {
      try {
        const buf = await fsp.readFile(full);
        const email = parse.parseEmail(buf);
        const doc = parse.emailToDocument(email, path.basename(full));
        text = doc.text;
        fileName = state.docNameFor(rel, doc.title) + '.txt';
      } catch { readErrors++; continue; }
    }
    if (!text || !text.trim()) continue;
    if (total + text.length > cfg.maxTotalBytes) break;
    total += text.length;
    items[rel] = { file: fileName, etag: '', mtime: String(stat.mtimeMs), size: stat.size, hash: parse.hash(text) };
    docs.push({ name: fileName.replace(/\.txt$/, ''), text: text.slice(0, parse.MAX_TEXT) });
    if (ctx.onProgress && (i % 10 === 0 || i === files.length - 1)) ctx.onProgress({ phase: 'pull', done: i + 1, total: files.length });
  }

  const nextState = { version: 1, type: 'maildir', items, cursor: { root: cfg.path, at: Date.now() }, updated: Date.now() };
  return { docs, readErrors, capped: files.length >= cfg.maxMessages, commit: () => state.saveState(ctx.dataDir, ctx.workspaceId, record.id, nextState) };
};

const test = async (record) => {
  try {
    const cfg = validate(record.config || {});
    const st = await fsp.stat(cfg.path);
    if (!st.isDirectory()) return { ok: false, error: 'That path is not a folder.' };
    const files = await listFiles(cfg.path, 10, null);
    return { ok: true, detail: `Connected — ${files.length >= 10 ? '10+' : files.length} message file${files.length === 1 ? '' : 's'} visible.` };
  } catch (e) { return { ok: false, error: e.message }; }
};

module.exports = { validate, pull, test, listFiles, DEFAULTS };
