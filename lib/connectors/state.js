'use strict';
// Per-connector sync state and local-copy cache.
//
// State lives OUTSIDE the ingested documents (workspaces/<id>/connectors/<id>.json),
// so a connector's cursor is never indexed as content. It stores only opaque remote
// version tokens, sizes, and local file names — never credentials or document text.
// Reads are capped and fail open to an empty state; writes are atomic and fsynced.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const wsm = require('../storage/workspaces');
const parse = require('./parse');

const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_DOC_BYTES = 4 * 1024 * 1024;

const connectorsDir = (dataDir, workspaceId) => path.join(wsm.workspaceDir(dataDir, workspaceId), 'connectors');
const statePath = (dataDir, workspaceId, connectorId) => path.join(connectorsDir(dataDir, workspaceId), `${connectorId}.json`);
const docsDir = (dataDir, workspaceId, connectorId) => path.join(wsm.docsDirFor(dataDir, workspaceId), '_connectors', connectorId);

const emptyState = (type) => ({ version: 1, type: type || '', cursor: {}, items: {}, updated: 0 });

const normalizeState = (raw, type) => {
  const out = emptyState(type);
  if (!raw || typeof raw !== 'object') return out;
  if (raw.cursor && typeof raw.cursor === 'object' && !Array.isArray(raw.cursor)) out.cursor = raw.cursor;
  if (raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
    for (const [key, v] of Object.entries(raw.items)) {
      if (!v || typeof v !== 'object') continue;
      const file = typeof v.file === 'string' && /^[^\\/]+$/.test(v.file) ? v.file : '';
      if (!file) continue;
      out.items[key] = {
        file,
        etag: typeof v.etag === 'string' ? v.etag : '',
        mtime: typeof v.mtime === 'string' ? v.mtime : '',
        size: Number.isFinite(v.size) ? v.size : 0,
        hash: typeof v.hash === 'string' ? v.hash : '',
      };
      if (Object.keys(out.items).length >= 5000) break;
    }
  }
  out.updated = Number.isFinite(raw.updated) ? raw.updated : 0;
  return out;
};

const loadState = async (dataDir, workspaceId, connectorId, type = '') => {
  const file = statePath(dataDir, workspaceId, connectorId);
  try {
    const st = await fsp.stat(file);
    if (st.size > MAX_STATE_BYTES) return emptyState(type);
    const raw = JSON.parse(await fsp.readFile(file, 'utf-8'));
    return normalizeState(raw, type);
  } catch { return emptyState(type); }
};

const saveState = async (dataDir, workspaceId, connectorId, state) => {
  const file = statePath(dataDir, workspaceId, connectorId);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const normalized = normalizeState({ ...state, updated: Date.now() }, state.type);
  await require('../storage/disk').writeJsonAtomic(file, normalized);
  return normalized;
};

const docNameFor = (key, title) => {
  const base = parse.safeFileBase(title || path.basename(String(key || ''), path.extname(String(key || ''))));
  return `${base}-${parse.hash(key).slice(0, 8)}`;
};

const readCachedDoc = async (dataDir, workspaceId, connectorId, fileName) => {
  if (!fileName || /[\\/]/.test(fileName)) return '';
  const file = path.join(docsDir(dataDir, workspaceId, connectorId), fileName);
  try {
    const st = await fsp.stat(file);
    if (st.size > MAX_CACHED_DOC_BYTES) return '';
    const text = await fsp.readFile(file, 'utf-8');
    return text.slice(0, parse.MAX_TEXT);
  } catch { return ''; }
};

const isFresh = (item, etag, mtime, size) => {
  if (!item) return false;
  if (etag && item.etag) return etag === item.etag;
  if (mtime && item.mtime) return mtime === item.mtime && (!size || !item.size || size === item.size);
  return false;
};

module.exports = { connectorsDir, statePath, docsDir, emptyState, normalizeState, loadState, saveState, docNameFor, readCachedDoc, isFresh, MAX_STATE_BYTES };
