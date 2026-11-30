'use strict';
// Human-in-the-loop proposals. A proposal is a prepared change that is NOT applied
// until the user approves it. The first kind is a metadata update: a scan can suggest
// fields for documents that have none, a review queue lists the suggestions, and the
// user approves or rejects each one.
//
// Proposals live in the workspace's own settings through the existing atomic
// read-modify-write helper, so backup/restore includes them and no second store can
// drift from the workspace. Approval applies the fields in the SAME write that marks
// the proposal decided, so there is no window with a half-applied change.
//
// The feature is deliberately local and deterministic. It never moves, renames, or
// deletes a file, and it never applies a change without an explicit approve call.

const path = require('path');
const crypto = require('crypto');
const cfgPaths = require('../config');
const wsm = require('../storage/workspaces');
const schema = require('../documents/schema');
const store = require('../documents/store');

const STATUSES = Object.freeze(['pending', 'approved', 'rejected']);
const KINDS = Object.freeze(['metadata_update']);
const STATUS_LABELS = Object.freeze({ pending: 'Pending', approved: 'Approved', rejected: 'Rejected' });
const KIND_LABELS = Object.freeze({ metadata_update: 'Metadata update' });
const MAX_PROPOSALS = 100;
const MAX_REASON = 500;
const ID_RE = /^pr_[a-f0-9]{12}$/;
const DOC_RE = /^[a-f0-9]{64}$/;

const collapse = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, ' ').trim();
const newId = () => 'pr_' + crypto.randomBytes(6).toString('hex');

const normalizeProposal = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : null;
  const docId = typeof raw.docId === 'string' && DOC_RE.test(raw.docId) ? raw.docId : null;
  const kind = KINDS.includes(raw.kind) ? raw.kind : null;
  const status = STATUSES.includes(raw.status) ? raw.status : 'pending';
  if (!id || !docId || !kind) return null;
  const fields = schema.normalizeFields(raw.fields);
  if (!Object.keys(fields).length) return null;
  return {
    id, kind, docId, status, fields,
    docName: collapse(raw.docName).slice(0, 240),
    reason: collapse(raw.reason).slice(0, MAX_REASON),
    source: ['manual', 'scan', 'automation'].includes(raw.source) ? raw.source : 'manual',
    created: Number.isFinite(raw.created) ? raw.created : Date.now(),
    decidedAt: Number.isFinite(raw.decidedAt) ? raw.decidedAt : null,
  };
};

const normalizeList = (raw) => {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const p = normalizeProposal(item);
    if (!p || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
    if (out.length > MAX_PROPOSALS) break;
  }
  return out;
};

const list = (workspaceId) => {
  try { return normalizeList((wsm.loadSettings(cfgPaths.DATA_DIR, workspaceId) || {}).proposals); }
  catch { return []; }
};

// Keep every pending proposal. When the list is full, drop the oldest DECIDED entry
// first so a long-running review queue never blocks new suggestions.
const trim = (list) => {
  if (list.length <= MAX_PROPOSALS) return list;
  const pending = list.filter(p => p.status === 'pending').slice(-MAX_PROPOSALS);
  const room = Math.max(0, MAX_PROPOSALS - pending.length);
  const decided = list.filter(p => p.status !== 'pending')
    .sort((a, b) => (a.decidedAt || a.created) - (b.decidedAt || b.created))
    .slice(-room);
  return [...pending, ...decided];
};

const create = (workspaceId, input = {}) => {
  const docId = typeof input.docId === 'string' ? input.docId : '';
  if (!DOC_RE.test(docId)) return { ok: false, error: 'Unknown document.' };
  const normalized = store.normalizePatch(input.fields);
  if (normalized.error) return { ok: false, error: normalized.error };
  const all = list(workspaceId);
  if (all.filter(p => p.status === 'pending').length >= MAX_PROPOSALS) {
    return { ok: false, error: 'The review queue is full. Approve or reject a pending change first.' };
  }
  const existing = all.find(p => p.docId === docId && p.status === 'pending');
  if (existing) return { ok: false, error: 'A proposal for this document is already pending.' };
  const proposal = normalizeProposal({
    id: newId(), kind: 'metadata_update', docId, status: 'pending',
    fields: normalized.patch,
    docName: path.basename(String(input.docName || '')),
    reason: input.reason || 'Review the suggested metadata before it is applied.',
    source: input.source, created: Date.now(),
  });
  if (!proposal) return { ok: false, error: 'The proposal has no usable fields.' };
  let next = null;
  wsm.updateSettings(cfgPaths.DATA_DIR, workspaceId, (s) => {
    s.proposals = trim([...normalizeList(s.proposals), proposal]);
    next = s.proposals;
  });
  try { require('../ops/audit').audit(input.actor, 'proposal.create', proposal.id, `doc=${docId} fields=${Object.keys(proposal.fields).join(',')}`); } catch { /* audit is best-effort */ }
  return { ok: true, proposal, proposals: next || list(workspaceId) };
};

// Approve or reject one proposal. Approval applies the fields and records the decision
// in one atomic workspace-settings write. A second decision on the same proposal is
// refused, so a repeated Approve click cannot overwrite a later user edit.
const decide = (workspaceId, id, action, actor) => {
  if (!ID_RE.test(String(id || ''))) return { ok: false, error: 'Unknown proposal.' };
  if (action !== 'approve' && action !== 'reject') return { ok: false, error: 'Unknown decision.' };
  let result = null;
  wsm.updateSettings(cfgPaths.DATA_DIR, workspaceId, (s) => {
    const proposals = normalizeList(s.proposals);
    const p = proposals.find(x => x.id === id);
    if (!p) { result = { ok: false, error: 'No such proposal.' }; return; }
    if (p.status !== 'pending') { result = { ok: false, error: 'This proposal was already decided.' }; return; }
    if (action === 'approve') {
      const current = schema.normalizeOverrideMap(s.documentFields);
      if (current[p.docId]) {
        result = { ok: false, error: 'The document’s metadata changed after this proposal was prepared. Reject it and prepare a new one.' };
        return;
      }
    }
    p.status = action === 'approve' ? 'approved' : 'rejected';
    p.decidedAt = Date.now();
    if (action === 'approve') {
      const all = schema.normalizeOverrideMap(s.documentFields);
      const own = { ...(all[p.docId] || {}) };
      for (const [k, v] of Object.entries(p.fields)) own[k] = v;
      all[p.docId] = own;
      s.documentFields = all;
    }
    s.proposals = trim(proposals);
    result = { ok: true, proposal: p, proposals: s.proposals };
  });
  if (result && result.ok) {
    try { require('../ops/audit').audit(actor, action === 'approve' ? 'proposal.approve' : 'proposal.reject', id, `doc=${result.proposal.docId}`); } catch { /* best-effort */ }
  }
  return result || { ok: false, error: 'Could not update the proposal.' };
};

// Prepare proposals for documents that have no user metadata yet. Bounded per pass
// and deterministic: it reads the in-memory index and the same extraction used at
// indexing time. Nothing is applied here.
const scan = (workspaceId, idx, { maxDocs = 40 } = {}) => {
  if (!idx || !(idx.parentMap instanceof Map)) return { ok: false, error: 'The workspace index is not ready.' };
  const snapshot = store.read(workspaceId);
  const existing = list(workspaceId);
  const pendingDocs = new Set(existing.filter(p => p.status === 'pending').map(p => p.docId));
  // A rejected suggestion stays rejected for 30 days; a scan must not nag the user
  // with the same proposal on every pass.
  const rejectCooldownMs = 30 * 24 * 60 * 60 * 1000;
  const rejected = new Map();
  for (const p of existing) {
    if (p.status === 'rejected' && p.decidedAt) rejected.set(p.docId, p.decidedAt);
  }
  const room = Math.max(0, MAX_PROPOSALS - existing.filter(p => p.status === 'pending').length);
  if (!room) return { ok: true, created: 0, proposals: existing, full: true };
  const proposed = [];
  let scanned = 0;
  for (const [docId, entry] of idx.parentMap) {
    if (scanned >= maxDocs) break;
    if (!entry || !entry.metadata || pendingDocs.has(docId)) continue;
    if (rejected.has(docId) && Date.now() - rejected.get(docId) < rejectCooldownMs) continue;
    if (snapshot.fields[docId]) continue;   // the user already decided this document's metadata
    scanned++;
    const fields = store.effectiveFor(entry.metadata, snapshot.fields, docId, entry.content);
    if (!Object.keys(fields).length) continue;
    const proposal = normalizeProposal({
      id: newId(), kind: 'metadata_update', docId, status: 'pending', fields,
      docName: path.basename(String(entry.metadata.source || '')),
      reason: 'Suggested from the file name and text. Approve to make these the document’s metadata.',
      source: 'scan', created: Date.now(),
    });
    if (proposal) { proposed.push(proposal); pendingDocs.add(docId); if (proposed.length >= room) break; }
  }
  if (proposed.length) {
    wsm.updateSettings(cfgPaths.DATA_DIR, workspaceId, (s) => {
      s.proposals = trim([...normalizeList(s.proposals), ...proposed]);
    });
    try { require('../ops/audit').audit(null, 'proposal.scan', workspaceId, `created=${proposed.length}`); } catch { /* best-effort */ }
  }
  return { ok: true, created: proposed.length, proposals: list(workspaceId) };
};

const clientSchema = () => Object.freeze({
  statuses: STATUSES.map(id => Object.freeze({ id, label: STATUS_LABELS[id] })),
  kinds: KINDS.map(id => Object.freeze({ id, label: KIND_LABELS[id] })),
  maxProposals: MAX_PROPOSALS,
});

module.exports = { STATUSES, KINDS, STATUS_LABELS, KIND_LABELS, MAX_PROPOSALS, normalizeProposal, normalizeList, list, create, decide, scan, clientSchema };
