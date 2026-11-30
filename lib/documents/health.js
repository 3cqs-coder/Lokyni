'use strict';
// Corpus health. One read-only, actionable view over data that already exists in the
// index, the manifest, the skip reports, and the version index. Nothing here changes
// a document, moves a file, or calls a model.
//
// The summary is cheap enough to compute on demand on a large corpus: a bounded pass
// over in-memory metadata plus small counters. Sensitive-data scanning is the one
// expensive part, so it is a separate async pass with a hard cap; it reports exactly
// what it scanned and whether the sample was incomplete.

const sensitive = require('./sensitive');

const DAY = 24 * 60 * 60 * 1000;
const MAX_SAMPLE_IDS = 40;
const MAX_SKIP_ITEMS = 50;

const summaryFrom = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count }));

const buildHealth = ({ parentMap, manifest, skipReport, versionIndex, now = Date.now() } = {}) => {
  const map = parentMap instanceof Map ? parentMap : new Map();
  const mf = manifest && typeof manifest === 'object' ? manifest : {};
  const skips = skipReport && typeof skipReport === 'object' ? skipReport : {};
  const versions = versionIndex && versionIndex.info ? versionIndex.info : new Map();
  const total = map.size;

  let nameOnly = 0, missingMetadata = 0, unknownLanguage = 0, hasDate = 0;
  const languages = new Map();
  const types = new Map();
  const docIdsByProblem = { nameOnly: [], missingMetadata: [], unknownLanguage: [] };
  for (const [docId, entry] of map) {
    const meta = entry && entry.metadata ? entry.metadata : {};
    const fields = meta.fields || {};
    if (meta.indexedByName) { nameOnly++; if (docIdsByProblem.nameOnly.length < MAX_SAMPLE_IDS) docIdsByProblem.nameOnly.push(docId); }
    if (!fields.docType && !fields.documentDate && !fields.title) {
      missingMetadata++;
      if (docIdsByProblem.missingMetadata.length < MAX_SAMPLE_IDS) docIdsByProblem.missingMetadata.push(docId);
    }
    if (fields.documentDate) hasDate++;
    if (fields.language) languages.set(fields.language, (languages.get(fields.language) || 0) + 1);
    else {
      unknownLanguage++;
      if (docIdsByProblem.unknownLanguage.length < MAX_SAMPLE_IDS) docIdsByProblem.unknownLanguage.push(docId);
    }
    if (fields.docType) types.set(fields.docType, (types.get(fields.docType) || 0) + 1);
  }

  let superseded = 0, archived = 0;
  const supersededIds = [];
  for (const [docId, info] of versions) {
    if (info.archived) archived++;
    if (info.supersededBy) {
      superseded++;
      if (supersededIds.length < MAX_SAMPLE_IDS) supersededIds.push(docId);
    }
  }

  const duplicates = Array.isArray(versionIndex && versionIndex.duplicates) ? versionIndex.duplicates : [];
  const duplicateDocs = new Set(duplicates.flatMap(d => d.docIds));

  const skipCounts = {};
  for (const k of ['tooSmall', 'tooLarge', 'truncated', 'textTruncated', 'nameOnly']) {
    skipCounts[k] = Array.isArray(skips[k]) ? skips[k].length : 0;
  }
  const skipSamples = {};
  for (const k of Object.keys(skipCounts)) skipSamples[k] = Array.isArray(skips[k]) ? skips[k].slice(0, MAX_SKIP_ITEMS) : [];

  // A manifest entry with no fileHash is retry-pending (a parse or embedding failure),
  // not an indexed document. Surface it so a silent retry loop is visible.
  let retryPending = 0;
  for (const [k, v] of Object.entries(mf)) {
    if (k.startsWith('_') || !v || typeof v !== 'object') continue;
    if (v.embedPending || v.dimMismatch || v.skipped) retryPending++;
  }

  const issues = [];
  const add = (id, severity, count, title, detail, action) => {
    if (!count) return;
    issues.push({ id, severity, count, title, detail, action });
  };
  add('name_only', 'warning', nameOnly, 'Indexed by name only',
    'These files had no extractable text. Re-index with OCR or vision if they contain text in an image.',
    { type: 'reindex', docIds: docIdsByProblem.nameOnly });
  add('missing_metadata', 'info', missingMetadata, 'No metadata yet',
    'These documents have no inferred title, type, or date. Re-index to add suggestions, then review them.',
    { type: 'reindex', docIds: docIdsByProblem.missingMetadata });
  add('superseded', 'info', superseded, 'Older versions present',
    'Older revisions stay available for history questions but are not cited by default.',
    { type: 'review_versions', docIds: supersededIds });
  add('duplicates', 'info', duplicateDocs.size, 'Exact duplicate content',
    'These documents share content. They are reported separately and are never merged automatically.',
    { type: 'review_versions', docIds: [...duplicateDocs].slice(0, MAX_SAMPLE_IDS) });
  add('retry_pending', 'warning', retryPending, 'Waiting on extraction or embedding',
    'A parse, OCR, or embedding attempt did not finish. The next index run retries it.',
    { type: 'reindex', docIds: [] });
  add('skipped', 'info', (skipCounts.tooSmall || 0) + (skipCounts.tooLarge || 0) + (skipCounts.truncated || 0) + (skipCounts.textTruncated || 0),
    'Skipped or truncated files',
    'Some files were too small, too large, or read only in part. Open the run summary for the names.',
    { type: 'open_skips', docIds: [] });
  add('unknown_language', 'info', unknownLanguage, 'Language not detected',
    'Language is optional. Content search still works for every script.',
    { type: 'review_metadata', docIds: docIdsByProblem.unknownLanguage });

  const lastIndexedAt = typeof (versionIndex && versionIndex.lastIndexedAt) === 'number' ? versionIndex.lastIndexedAt : null;
  const ageMs = lastIndexedAt ? Math.max(0, now - lastIndexedAt) : null;
  if (ageMs != null && ageMs > 7 * DAY && total > 0) {
    issues.push({
      id: 'stale_index', severity: 'info', count: 1, title: 'Index is a week old',
      detail: 'New or changed files may not be indexed yet. Run a refresh if the corpus changed.',
      action: { type: 'reindex', docIds: [] },
    });
  }

  return {
    total,
    counts: {
      nameOnly, missingMetadata, unknownLanguage, hasDate,
      superseded, archived, duplicateGroups: duplicates.length, duplicateDocuments: duplicateDocs.size,
      retryPending, versionGroups: Array.isArray(versionIndex && versionIndex.groups) ? versionIndex.groups.length : 0,
    },
    languages: summaryFrom(languages),
    types: summaryFrom(types),
    skips: { counts: skipCounts, samples: skipSamples },
    issues,
    lastIndexedAt,
    ageMs,
    generatedAt: now,
  };
};

// Scan up to `maxDocs` documents for sensitive values. Bounded per document and
// yielded between documents so a large corpus never blocks the event loop for long.
// Returns counts only — never a matched value.
const scanSensitive = async (parentMap, { maxDocs = 500, maxCharsPerDoc = 20000 } = {}) => {
  const map = parentMap instanceof Map ? parentMap : new Map();
  const categories = new Map();
  const affected = [];
  let scanned = 0, truncated = false;
  const ids = [...map.keys()].slice(0, Math.max(0, maxDocs));
  for (let i = 0; i < ids.length; i++) {
    const entry = map.get(ids[i]);
    const content = entry && typeof entry.content === 'string' ? entry.content : '';
    if (content) {
      const sample = content.length > maxCharsPerDoc ? content.slice(0, maxCharsPerDoc) : content;
      const r = sensitive.redact(sample);
      if (r.findings.length) {
        affected.push(ids[i]);
        for (const f of r.findings) categories.set(f.category, (categories.get(f.category) || 0) + f.count);
      }
      if (r.truncated || content.length > maxCharsPerDoc) truncated = true;
    }
    scanned++;
    if (i % 25 === 24) await new Promise(resolve => setImmediate(resolve));
  }
  return {
    scanned,
    total: map.size,
    complete: scanned >= map.size && !truncated,
    truncated,
    affected: affected.slice(0, MAX_SAMPLE_IDS),
    affectedCount: affected.length,
    categories: summaryFrom(categories),
  };
};

module.exports = { buildHealth, scanSensitive };
