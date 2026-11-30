'use strict';
// Workspace-scoped metadata, version, and scope storage. One adapter used by the
// retrieval path, the routes, and the API, so a decision cannot mean different things
// on different surfaces.
//
// Everything lives in the workspace's own workspace.json through the existing atomic
// read-modify-write helper. A missing or corrupt settings file degrades to safe
// defaults; it never blocks a query.

const cfgPaths = require('../config');
const wsm = require('../storage/workspaces');
const schema = require('./schema');
const versions = require('./versions');
const scopes = require('./scopes');

const validWorkspace = (id) => wsm.isValidId(id) ? id : wsm.DEFAULT_ID;

const readRaw = (workspaceId) => {
  try { return wsm.loadSettings(cfgPaths.DATA_DIR, validWorkspace(workspaceId)) || {}; }
  catch { return {}; }
};

const read = (workspaceId) => {
  const raw = readRaw(workspaceId);
  return {
    fields: schema.normalizeOverrideMap(raw.documentFields),
    versions: versions.normalizeSettings(raw.versions),
    scopes: scopes.normalizeScopes(raw.scopes),
  };
};

const effectiveFor = (metadata, fields, docId, content) => {
  const override = fields && docId ? fields[docId] : null;
  let inferred = metadata && metadata.fields;
  // Existing indexes predate the metadata layer. Derive suggestions on demand for the
  // few documents a query actually serves, instead of waiting for a full re-index.
  if (!inferred && content) {
    try {
      const suggested = require('./metadata').suggestMetadata({
        source: metadata && metadata.source, fileType: metadata && metadata.fileType, content,
      });
      inferred = suggested.fields;
      // Cache on the in-memory record so a filtered query does not re-scan the same
      // document for every candidate on every turn. The next index write persists it.
      if (metadata && typeof metadata === 'object') {
        metadata.fields = suggested.fields;
        metadata.fieldMeta = suggested.fieldMeta;
      }
    } catch { /* advisory */ }
  }
  return schema.effectiveFields(inferred, override);
};

const versionIndexFor = (idx, snapshot) => versions.buildVersionIndex(idx.parentMap, {
  generation: idx.lastIndexedAt || 0,
  settings: snapshot ? snapshot.versions : versions.emptySettings(),
  fields: snapshot ? snapshot.fields : null,
});

// Validate one document's editable fields. Only schema fields are accepted, and a
// null clears a field. Returns the normalized patch, or an error string.
const normalizePatch = (patch) => {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'Expected a metadata object.' };
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!schema.FIELD_BY_ID[k]) return { error: `Unknown field: ${k}` };
    if (v === null || v === '' || (Array.isArray(v) && v.length === 0)) { out[k] = null; continue; }
    const n = schema.normalizeField(k, v);
    if (n === null) return { error: `Invalid value for ${k}.` };
    out[k] = n;
  }
  if (!Object.keys(out).length) return { error: 'No fields supplied.' };
  return { patch: out };
};

// Merge a validated patch into the user override map. A null deletes the key so the
// inferred suggestion (if any) becomes visible again.
const saveFields = (workspaceId, docId, patch) => {
  if (!/^[a-f0-9]{64}$/.test(String(docId || ''))) return { ok: false, error: 'Unknown document.' };
  const v = normalizePatch(patch);
  if (v.error) return { ok: false, error: v.error };
  let saved = null;
  wsm.updateSettings(cfgPaths.DATA_DIR, validWorkspace(workspaceId), (s) => {
    const all = schema.normalizeOverrideMap(s.documentFields);
    const own = { ...(all[docId] || {}) };
    for (const [k, val] of Object.entries(v.patch)) {
      if (val === null) delete own[k];
      else own[k] = val;
    }
    all[docId] = own;
    if (!Object.keys(own).length) delete all[docId];
    s.documentFields = all;
    saved = own;
  });
  return { ok: true, fields: saved || {} };
};

const VERSION_ACTIONS = new Set(['pin', 'archive', 'unarchive', 'split', 'unsplit', 'merge', 'unmerge']);

// Apply a user version decision. `docIds` is used by merge/unmerge. Invalid actions
// or ids are refused rather than silently ignored.
const applyVersionAction = (workspaceId, action, docId, docIds) => {
  if (!VERSION_ACTIONS.has(action)) return { ok: false, error: 'Unknown version action.' };
  if (docId != null && !/^[a-f0-9]{64}$/.test(docId)) return { ok: false, error: 'Unknown document.' };
  let next = null;
  wsm.updateSettings(cfgPaths.DATA_DIR, validWorkspace(workspaceId), (s) => {
    const v = versions.normalizeSettings(s.versions);
    const drop = (arr, id) => arr.filter(x => x !== id);
    if (action === 'pin') { v.pins[docId] = true; }
    else if (action === 'archive') { if (!v.archived.includes(docId)) v.archived.push(docId); }
    else if (action === 'unarchive') { v.archived = drop(v.archived, docId); }
    else if (action === 'split') { if (!v.split.includes(docId)) v.split.push(docId); }
    else if (action === 'unsplit') { v.split = drop(v.split, docId); }
    else if (action === 'merge') {
      const list = Array.isArray(docIds) ? [...new Set(docIds.filter(id => /^[a-f0-9]{64}$/.test(id)))] : [];
      if (list.length < 2) return;
      v.merged = v.merged.filter(g => !g.some(id => list.includes(id)));
      v.merged.push(list);
    } else if (action === 'unmerge') {
      v.merged = v.merged.filter(g => docId ? !g.includes(docId) : true);
    }
    s.versions = v;
    next = v;
  });
  if (action === 'merge' && (!next || !next.merged.length)) return { ok: false, error: 'A merge needs at least two documents.' };
  return { ok: true, versions: next };
};

// Apply a starter template to the current workspace. It only seeds a persona (when
// one is not already set) and one filter-based scope. Existing values win, and no
// document is created, moved, or deleted.
const applyTemplate = (workspaceId, templateId) => {
  const templates = require('./templates');
  const template = templates.byId(templateId);
  if (!template) return { ok: false, error: 'Unknown template.' };
  let result = null;
  wsm.updateSettings(cfgPaths.DATA_DIR, validWorkspace(workspaceId), (s) => {
    const currentPersona = typeof s.persona === 'string' ? s.persona.trim() : '';
    if (!currentPersona) s.persona = template.persona;
    const list = scopes.normalizeScopes(s.scopes);
    let scope = list.find(x => x.name.toLowerCase() === template.scopeName.toLowerCase());
    if (!scope) {
      const made = scopes.createScope(list, { name: template.scopeName, docIds: [], filters: template.filters });
      if (made.ok) { s.scopes = made.scopes; scope = made.scope; }
    }
    s.template = { id: template.id, version: template.version };
    result = { template: s.template, persona: s.persona, scope: scope || null };
  });
  return { ok: true, ...result };
};

const saveScopes = (workspaceId, list) => {
  wsm.updateSettings(cfgPaths.DATA_DIR, validWorkspace(workspaceId), (s) => { s.scopes = scopes.normalizeScopes(list); });
  return read(workspaceId).scopes;
};

module.exports = {
  read, effectiveFor, versionIndexFor, saveFields, applyVersionAction, applyTemplate, saveScopes, normalizePatch,
};
