'use strict';
// Saved scopes: a named, persistent document set plus optional metadata filters.
//
// Scopes live in the workspace's own settings (workspace.json), not in browser
// storage, so they survive a restart and are identical for the UI, the HTTP API, and
// MCP. Membership is explicit: a scope never grows because a file happens to match a
// name or a folder. A missing document is skipped at query time, not removed from the
// scope, so a temporarily unavailable file does not silently rewrite the user's set.

const schema = require('./schema');
const crypto = require('crypto');

const MAX_SCOPES = 50;
const MAX_DOCS_PER_SCOPE = 5000;
const MAX_NAME = 80;
const ID_RE = /^sc_[a-f0-9]{12}$/;
const DOC_RE = /^[a-f0-9]{64}$/;

const newId = () => 'sc_' + crypto.randomBytes(6).toString('hex');

const cleanName = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);

const normalizeScope = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : null;
  const name = cleanName(raw.name);
  if (!id || !name) return null;
  const docIds = Array.isArray(raw.docIds)
    ? [...new Set(raw.docIds.filter(x => DOC_RE.test(x)))].slice(0, MAX_DOCS_PER_SCOPE)
    : [];
  const filters = schema.normalizeFilters(raw.filters);
  return {
    id, name, docIds, filters,
    created: Number.isFinite(raw.created) ? raw.created : Date.now(),
    updated: Number.isFinite(raw.updated) ? raw.updated : Date.now(),
  };
};

const normalizeScopes = (raw) => {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const s = normalizeScope(item);
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
    if (out.length >= MAX_SCOPES) break;
  }
  return out;
};

const findScope = (scopes, id) => normalizeScopes(scopes).find(s => s.id === id) || null;

const createScope = (scopes, input = {}) => {
  const list = normalizeScopes(scopes);
  if (list.length >= MAX_SCOPES) return { ok: false, error: `A workspace can have at most ${MAX_SCOPES} scopes.` };
  const name = cleanName(input.name);
  if (!name) return { ok: false, error: 'A scope needs a name.' };
  if (list.some(s => s.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, error: 'A scope with that name already exists.' };
  }
  const requestedDocs = Array.isArray(input.docIds) ? input.docIds.filter(x => DOC_RE.test(x)) : [];
  const requestedFilters = schema.normalizeFilters(input.filters);
  if (!requestedDocs.length && !schema.hasFilters(requestedFilters)) {
    return { ok: false, error: 'Select at least one document or add a filter.' };
  }
  const now = Date.now();
  const scope = normalizeScope({
    id: newId(), name,
    docIds: Array.isArray(input.docIds) ? input.docIds : [],
    filters: input.filters,
    created: now, updated: now,
  });
  return { ok: true, scopes: [...list, scope], scope };
};

const updateScope = (scopes, id, patch = {}) => {
  const list = normalizeScopes(scopes);
  const i = list.findIndex(s => s.id === id);
  if (i < 0) return { ok: false, error: 'No such scope.' };
  const next = { ...list[i] };
  if (patch.name != null) {
    const name = cleanName(patch.name);
    if (!name) return { ok: false, error: 'A scope needs a name.' };
    if (list.some(s => s.id !== id && s.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: 'A scope with that name already exists.' };
    }
    next.name = name;
  }
  if (patch.docIds != null) {
    if (!Array.isArray(patch.docIds)) return { ok: false, error: 'docIds must be an array.' };
    next.docIds = [...new Set(patch.docIds.filter(x => DOC_RE.test(x)))].slice(0, MAX_DOCS_PER_SCOPE);
  }
  if (patch.filters != null) next.filters = schema.normalizeFilters(patch.filters);
  if (!next.docIds.length && !schema.hasFilters(next.filters)) {
    return { ok: false, error: 'Select at least one document or add a filter.' };
  }
  next.updated = Date.now();
  list[i] = next;
  return { ok: true, scopes: list, scope: next };
};

const deleteScope = (scopes, id) => {
  const list = normalizeScopes(scopes);
  const next = list.filter(s => s.id !== id);
  if (next.length === list.length) return { ok: false, error: 'No such scope.' };
  return { ok: true, scopes: next };
};

// Resolve a scope id to the contract retrieval understands. Returns null when the
// id is unknown, so a stale client falls back to the whole workspace rather than
// failing the turn.
const scopeForQuery = (scopes, id) => {
  if (!id) return null;
  const s = findScope(scopes, id);
  if (!s) return null;
  return { id: s.id, name: s.name, docIds: s.docIds.slice(), filters: { ...s.filters } };
};

module.exports = {
  MAX_SCOPES, MAX_DOCS_PER_SCOPE, normalizeScopes, normalizeScope, findScope,
  createScope, updateScope, deleteScope, scopeForQuery, ID_RE, DOC_RE,
};
