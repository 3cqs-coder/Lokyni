'use strict';
// Version and duplicate awareness over the indexed parent map.
//
// A "version group" is a set of documents that are revisions of one another. The
// grouping is deliberately conservative: a group needs an explicit version marker in
// the file name (v2, rev 3, copy 2, final, …) and the same normalized base name in
// the same folder. A 2024 return and a 2025 return share a name but are editions,
// not versions, so a four-digit year never creates a group. Two different formats of
// one name (PDF and DOCX) are format variants, not versions.
//
// Exact duplicates are reported separately (same content hash) and never merged
// silently. A user can merge, split, pin, or archive a document; those decisions live
// in the workspace settings, survive re-indexing, and are applied here.
//
// Everything is computed from documents already in memory, in one bounded pass. No
// file is read, moved, renamed, or deleted. The result is cached per parent map and
// index generation.

const crypto = require('crypto');
const path = require('path');

const ID_RE = /^[a-f0-9]{64}$/;
const MAX_GROUPS = 50000;

const normalizeStem = (source) => {
  const base = path.basename(String(source || ''), path.extname(String(source || '')));
  return base.normalize('NFKC').toLowerCase().replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
};

const VERSION_WORD = '(?:v|ver|version|vers|rev|revision|revisión|versione|versão|версия|вер|版本|버전|phiên bản|เวอร์ชัน)';
const COPY_WORD = '(?:copy|copia|copie|kopie|final|finale|definitivo|definitiva|окончательн\\p{L}*|نهائي|最终|最終|최종|cuối cùng|ฉบับสมบูรณ์)';
const VERSION_RE = new RegExp(`(?:^|[.\\s(])${VERSION_WORD}\\.?\\s*(\\d+(?:[.\\-_]\\d+)*)(?=$|[\\s)])`, 'iu');
const COPY_RE = new RegExp(`(?:^|[.\\s(])${COPY_WORD}\\s*(\\d+)?(?=$|[\\s)])`, 'iu');
// A short trailing parenthetical number: "Report (2)". A year (4 digits) is excluded
// because it denotes an edition, not a revision.
const PAREN_NUM_RE = /\s*\((\d{1,3})\)\s*$/;

// Returns { base, version: number[], token } or null when the name has no revision
// marker. `base` is the normalized stem with the marker removed.
const splitVersion = (source) => {
  // Keep dots inside a version token ("v1.2") until the marker is parsed; other
  // separators are normalized up front.
  const stem = path.basename(String(source || ''), path.extname(String(source || '')))
    .normalize('NFKC').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!stem) return null;
  let rest = stem;
  const nums = [];
  let token = '';
  const vm = VERSION_RE.exec(rest);
  if (vm) {
    token = `v${vm[1]}`;
    for (const n of vm[1].split(/[.\-_]/)) { const v = Number(n); if (Number.isFinite(v)) nums.push(v); }
    rest = (rest.slice(0, vm.index) + ' ' + rest.slice(vm.index + vm[0].length)).trim();
  }
  const cm = COPY_RE.exec(rest);
  if (cm) {
    if (!token) token = cm[1] ? `copy ${cm[1]}` : (cm[0].trim().toLowerCase() || 'final');
    if (cm[1]) nums.push(Number(cm[1]));
    rest = (rest.slice(0, cm.index) + ' ' + rest.slice(cm.index + cm[0].length)).trim();
  }
  const pm = PAREN_NUM_RE.exec(rest);
  if (pm) {
    if (!token) token = `copy ${pm[1]}`;
    nums.push(Number(pm[1]));
    rest = rest.slice(0, pm.index).trim();
  }
  rest = rest.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!token && nums.length === 0) return null;
  return { base: rest || stem, version: nums, token };
};

const timestampOf = (meta) => {
  const t = meta && meta.timestamp;
  const n = t instanceof Date ? t.getTime() : (typeof t === 'number' ? t : Date.parse(t));
  return Number.isFinite(n) ? n : 0;
};

const compareVersion = (a, b) => {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const av = a[i] ?? -1, bv = b[i] ?? -1;
    if (av !== bv) return av - bv;
  }
  return 0;
};

const groupHash = (ids) => 'vg:' + crypto.createHash('sha1').update(ids.slice().sort().join('\n')).digest('hex');

const emptySettings = () => ({ pins: {}, split: [], archived: [], merged: [] });

const normalizeSettings = (input) => {
  const out = emptySettings();
  if (!input || typeof input !== 'object') return out;
  if (input.pins && typeof input.pins === 'object' && !Array.isArray(input.pins)) {
    for (const [id, v] of Object.entries(input.pins)) if (ID_RE.test(id) && v === true) out.pins[id] = true;
  }
  const ids = (v) => Array.isArray(v) ? [...new Set(v.filter(x => ID_RE.test(x)))].slice(0, MAX_GROUPS) : [];
  out.split = ids(input.split);
  out.archived = ids(input.archived);
  if (Array.isArray(input.merged)) {
    out.merged = input.merged
      .filter(g => Array.isArray(g))
      .map(ids)
      .filter(g => g.length >= 2)
      .slice(0, 1000);
  }
  return out;
};

const fieldValue = (meta, field) => {
  const f = meta && meta.fields;
  return f && f[field] != null ? f[field] : null;
};

const documentDateOf = (meta) => {
  const d = fieldValue(meta, 'documentDate');
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return null;
};
// A user-corrected date wins over the inferred one for version ordering.
const dateOf = (docId, meta, overrides) => {
  const own = overrides && overrides[docId] && overrides[docId].documentDate;
  if (typeof own === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(own)) return own;
  return documentDateOf(meta);
};

// Build the full version index. `generation` should be state.lastIndexedAt (or any
// value that changes when the map changes); the cache keys on it plus the override
// signature, so a user edit is reflected immediately.
const _cache = new WeakMap();   // parentMap -> { generation, sig, result }

const buildVersionIndex = (parentMap, options = {}) => {
  const generation = options.generation || 0;
  const settings = normalizeSettings(options.settings);
  const overrides = options.fields && typeof options.fields === 'object' ? options.fields : {};
  const sig = JSON.stringify(settings) + '|' + JSON.stringify(overrides);
  const hit = _cache.get(parentMap);
  if (hit && hit.generation === generation && hit.sig === sig) return hit.result;

  const docs = new Map();   // docId -> { meta, selectedKey, version }
  const byKey = new Map();  // key -> docId[]
  const mergedKeyByDoc = new Map();
  for (const g of settings.merged) {
    const key = 'merge:' + groupHash(g);
    for (const id of g) mergedKeyByDoc.set(id, key);
  }
  for (const [docId, entry] of parentMap) {
    if (!entry || !entry.metadata) continue;
    const meta = entry.metadata;
    const split = settings.split.includes(docId);
    const explicit = mergedKeyByDoc.get(docId);
    const sv = split ? null : splitVersion(meta.source || '');
    let key = null;
    if (explicit) key = explicit;
    else if (!split) {
      // Every document gets the same base key, so a plain "Report.pdf" can join
      // "Report v2.pdf". A group is only FORMED when at least one member carries a
      // revision marker (checked below), so a PDF/DOCX pair of one name stays separate.
      const base = sv ? sv.base : normalizeStem(meta.source || '');
      if (base) key = `auto:${path.dirname(String(meta.source || ''))}\u0000${base}`;
    }
    docs.set(docId, { meta, key, version: sv ? sv.version : [], token: sv ? sv.token : '' });
    if (key) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(docId);
    }
  }

  const info = new Map();
  const groups = [];
  for (const [key, ids] of byKey) {
    if (ids.length < 2) continue;
    let members = ids.map(id => ({ id, ...docs.get(id) }));
    // An automatic group exists only when at least TWO members carry an explicit
    // revision marker. A plain same-stem file is not assumed to be a revision: it
    // could be a different document, a format variant, or the true latest. False
    // grouping is worse than no grouping, so the user can merge such a set explicitly.
    if (key.startsWith('auto:')) {
      members = members.filter(m => m.token);
      if (members.length < 2) continue;
    }
    const memberIds = members.map(m => m.id);
    // Latest: a user pin first, then the highest explicit version, then the newest
    // document date, then the newest file timestamp, then a stable id tiebreak.
    let latest = members.find(m => settings.pins[m.id]);
    if (!latest) {
      latest = members.slice().sort((a, b) => {
        const vc = compareVersion(b.version, a.version);
        if (vc) return vc;
        const ad = dateOf(a.id, a.meta, overrides) || '', bd = dateOf(b.id, b.meta, overrides) || '';
        if (ad !== bd) return bd.localeCompare(ad);
        const tc = timestampOf(b.meta) - timestampOf(a.meta);
        if (tc) return tc;
        return a.id.localeCompare(b.id);
      })[0];
    }
    const ordered = members.slice().sort((a, b) => {
      const vc = compareVersion(b.version, a.version);
      if (vc) return vc;
      const ad = dateOf(a.id, a.meta, overrides) || '', bd = dateOf(b.id, b.meta, overrides) || '';
      if (ad !== bd) return bd.localeCompare(ad);
      return timestampOf(b.meta) - timestampOf(a.meta);
    });
    const groupId = groupHash(memberIds);
    ordered.forEach((m, rank) => {
      const archived = settings.archived.includes(m.id);
      info.set(m.id, {
        groupId,
        groupType: key.startsWith('merge:') ? 'merged' : 'version',
        groupSize: memberIds.length,
        rank,
        isLatest: m.id === latest.id && !archived,
        supersededBy: m.id === latest.id ? null : latest.id,
        archived,
        versionLabel: m.token || (dateOf(m.id, m.meta, overrides) || ''),
        base: splitVersion(m.meta.source || '')?.base || '',
      });
    });
    groups.push({
      id: groupId,
      type: key.startsWith('merge:') ? 'merged' : 'version',
      base: splitVersion(latest.meta.source || '')?.base || normalizeStem(latest.meta.source || ''),
      latest: latest.id,
      docIds: ordered.map(m => m.id),
    });
  }

  // Exact duplicates by content hash. This is a finding, not a merge: both documents
  // keep their identity and both remain searchable.
  const byHash = new Map();
  for (const [docId, entry] of parentMap) {
    const hash = entry && entry.metadata && (entry.metadata.fileHash || entry.metadata.contentHash);
    if (typeof hash !== 'string' || !hash) continue;
    if (!byHash.has(hash)) byHash.set(hash, []);
    byHash.get(hash).push(docId);
  }
  const duplicates = [];
  for (const [hash, ids] of byHash) if (ids.length > 1) duplicates.push({ hash, docIds: ids.slice(0, 100) });

  const result = { info, groups, duplicates, settings, lastIndexedAt: generation || null };
  _cache.set(parentMap, { generation, sig, result });
  return result;
};

// The latest member of a document's group, or the document itself when it has none.
const latestDocIdFor = (versionIndex, docId) => {
  const info = versionIndex && versionIndex.info.get(docId);
  if (!info) return docId;
  if (info.archived) return info.supersededBy || docId;
  return info.isLatest ? docId : (info.supersededBy || docId);
};

// Remap a ranked candidate list to latest versions. Scores are aggregated by max, so
// a group enters at the position of its strongest member. Order of first appearance is
// preserved, then the list is sorted by score. Archived documents are dropped unless
// `allowAll` is set.
const resolveRanking = (ranked, versionIndex, options = {}) => {
  if (!Array.isArray(ranked) || !ranked.length || !versionIndex) return ranked || [];
  const allowAll = options.allowAll === true;
  const out = new Map();
  const order = [];
  for (const row of ranked) {
    if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
    const [id, score] = row;
    const info = versionIndex.info.get(id);
    let target = id;
    if (!allowAll && info) {
      if (info.archived) continue;
      if (!info.isLatest) target = info.supersededBy || id;
    }
    if (!out.has(target)) { out.set(target, score); order.push(target); }
    else if (score > out.get(target)) out.set(target, score);
  }
  // If every candidate was archived, an explicit focus still gets the original list
  // (the user chose it). A default query returns empty, so the normal out-of-scope path
  // answers honestly instead of citing an archived revision behind the user's back.
  if (!order.length) return allowAll ? ranked : [];
  // Preserve the incoming order. It may already reflect the reranker, which is a
  // better signal than the fused score; sorting by score would undo that reorder.
  return order.map(id => [id, out.get(id)]);
};

const versionLabelFor = (versionIndex, docId) => {
  const info = versionIndex && versionIndex.info.get(docId);
  if (!info || info.groupSize < 2) return '';
  if (info.archived) return 'archived';
  if (info.isLatest) return info.versionLabel ? `${info.versionLabel} · latest` : 'latest';
  return info.versionLabel ? `${info.versionLabel} · older` : 'older version';
};

module.exports = {
  normalizeStem, splitVersion, buildVersionIndex, latestDocIdFor, resolveRanking,
  versionLabelFor, normalizeSettings, emptySettings, documentDateOf, groupHash,
};
