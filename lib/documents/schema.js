'use strict';
// The document metadata schema. ONE definition feeds indexing, retrieval, filters,
// the HTTP API, MCP, and the UI (the page receives clientSchema() at render time).
// Nothing else may define a field, a type, a label, or a filter rule.
//
// The schema is deliberately small and flat. A field is optional, and a missing
// value never hides a document from content search. Values are suggestions unless
// the user edits them; user values win and are stored separately, so re-indexing
// cannot overwrite them.
//
// Language-agnostic by construction: values are normalized with Unicode NFKC, dates
// are stored as ISO calendar dates, amounts as plain numbers, currencies as ISO 4217
// letters, and language tags as lowercase primary subtags. Extraction (metadata.js)
// maps multilingual surface forms onto these canonical ids. No English-only rule is
// required to search or filter.

const SCHEMA_VERSION = 1;

const DOC_TYPES = Object.freeze([
  'contract', 'invoice', 'receipt', 'tax', 'resume', 'report', 'letter',
  'policy', 'note', 'web', 'image', 'audio', 'other',
]);
const STATUSES = Object.freeze(['draft', 'active', 'archived', 'unknown']);

// type meanings:
//   text     — free text, length-capped
//   enum     — one canonical id from `values`
//   date     — ISO calendar date (YYYY-MM-DD)
//   number   — finite number
//   currency — three uppercase ISO 4217 letters
//   tags     — array of short text values, de-duplicated
//   language — lowercase BCP 47 primary subtag (for example en, fr, zh, ar)
const FIELDS = Object.freeze([
  { id: 'title', type: 'text', label: 'Title', maxLength: 300, filterable: false },
  { id: 'docType', type: 'enum', label: 'Document type', values: DOC_TYPES, filterable: true },
  { id: 'documentDate', type: 'date', label: 'Document date', filterable: true },
  { id: 'amount', type: 'number', label: 'Amount', filterable: true },
  { id: 'currency', type: 'currency', label: 'Currency', filterable: true },
  { id: 'organization', type: 'text', label: 'Organization', maxLength: 200, filterable: true },
  { id: 'people', type: 'tags', label: 'People', maxLength: 120, maxItems: 20, filterable: true },
  { id: 'tags', type: 'tags', label: 'Tags', maxLength: 60, maxItems: 30, filterable: true },
  { id: 'language', type: 'language', label: 'Language', filterable: true },
  { id: 'status', type: 'enum', label: 'Status', values: STATUSES, filterable: true },
]);

const FIELD_IDS = Object.freeze(FIELDS.map(f => f.id));
const FIELD_BY_ID = Object.freeze(Object.fromEntries(FIELDS.map(f => [f.id, f])));
const FILTER_FIELD_IDS = Object.freeze(FIELDS.filter(f => f.filterable).map(f => f.id));

// Filter limits: a filter is a hard constraint, so it must be small, bounded, and
// fully validated before it reaches retrieval.
const MAX_FILTER_VALUES = 50;
const MAX_TAG_LENGTH = 60;

const emptyFields = () => ({});
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

const collapse = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, ' ').trim();

const normalizeText = (value, field) => {
  const text = collapse(value);
  if (!text) return null;
  const max = Number.isFinite(field.maxLength) ? field.maxLength : 300;
  return text.length > max ? text.slice(0, max).trim() : text;
};

// Accepts a Date, epoch milliseconds, an ISO calendar date, or a timestamp and
// returns YYYY-MM-DD. A local Date is converted in UTC so the same instant yields
// the same calendar day on every host. Returns null on anything ambiguous.
const normalizeDate = (value) => {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  const s = String(value).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(s);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d)
      ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }
  return null;
};

// Parse a human-formatted decimal string. The LAST group separator is treated as the
// decimal mark when both comma and dot appear; otherwise a 1-2 digit tail is decimal
// and a 3-digit tail is grouping. This is the ONE implementation used by metadata
// extraction, schema normalization, and filters.
const parseDecimalString = (raw) => {
  const source = String(raw == null ? '' : raw);
  const negative = /^\s*[-(]/.test(source);
  let s = source.replace(/[^\d.,'’\u00A0 ]/g, '').replace(/['’\u00A0 ]/g, '').trim();
  if (!s) return null;
  const hasDot = s.includes('.'), hasComma = s.includes(',');
  if (hasDot && hasComma) {
    s = s.lastIndexOf('.') > s.lastIndexOf(',')
      ? s.replace(/,/g, '')
      : s.replace(/\./g, '').replace(',', '.');
  } else if (hasComma) {
    s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (hasDot && (s.match(/\./g) || []).length > 1) {
    s = s.replace(/\./g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) ? (negative ? -n : n) : null;
};

const normalizeNumber = (value) => {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const s = String(value).trim();
  if (/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return parseDecimalString(s);
};

// One source for the client-side filter checks: the page receives these patterns in clientSchema()
// and validates with them, so the form cannot accept values the server would silently drop.
const CURRENCY_RE = /^[A-Z]{3}$/;
const LANGUAGE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

const normalizeCurrency = (value) => {
  const s = collapse(value).toUpperCase();
  return CURRENCY_RE.test(s) ? s : null;
};

const normalizeLanguage = (value) => {
  const s = collapse(value).toLowerCase().replace('_', '-');
  return LANGUAGE_RE.test(s) ? s.split('-')[0] : null;
};

const normalizeTags = (value, field) => {
  const list = Array.isArray(value) ? value : (value == null || value === '' ? [] : [value]);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const text = collapse(item);
    if (!text) continue;
    const clipped = text.length > (field.maxLength || MAX_TAG_LENGTH)
      ? text.slice(0, field.maxLength || MAX_TAG_LENGTH).trim() : text;
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clipped);
    if (out.length >= (field.maxItems || MAX_FILTER_VALUES)) break;
  }
  return out.length ? out : null;
};

// Normalize one value for one field. Unknown fields return null, so a stray key from
// a client can never enter the index or a filter.
const normalizeField = (fieldId, value) => {
  const field = FIELD_BY_ID[fieldId];
  if (!field) return null;
  switch (field.type) {
    case 'text':     return normalizeText(value, field);
    case 'enum':     { const s = collapse(value); return field.values.includes(s) ? s : null; }
    case 'date':     return normalizeDate(value);
    case 'number':   return normalizeNumber(value);
    case 'currency': return normalizeCurrency(value);
    case 'tags':     return normalizeTags(value, field);
    case 'language': return normalizeLanguage(value);
    default:         return null;
  }
};

// Normalize a whole fields object. Never throws; drops unknown keys and null values.
const normalizeFields = (input) => {
  const out = emptyFields();
  if (!isPlainObject(input)) return out;
  for (const id of FIELD_IDS) {
    const v = normalizeField(id, input[id]);
    if (v !== null) out[id] = v;
  }
  return out;
};

const normalizeOverrideMap = (input) => {
  const out = Object.create(null);
  if (!isPlainObject(input)) return out;
  for (const docId of Object.keys(input)) {
    if (!/^[a-f0-9]{64}$/.test(docId)) continue;
    const fields = normalizeFields(input[docId]);
    if (Object.keys(fields).length) out[docId] = fields;
  }
  return out;
};

// User overrides win over inferred values, field by field. An explicit null in an
// override clears the inferred value; the override map stores only real values, so
// clearing is expressed by deleting the key from the override.
const effectiveFields = (inferred, override) => {
  const base = normalizeFields(inferred);
  if (!isPlainObject(override)) return base;
  const out = emptyFields();
  for (const id of FIELD_IDS) {
    if (Object.prototype.hasOwnProperty.call(override, id)) {
      const v = normalizeField(id, override[id]);
      if (v !== null) out[id] = v;
    } else if (base[id] != null) out[id] = base[id];
  }
  return out;
};

const compareText = (a, b) => collapse(a).toLowerCase() === collapse(b).toLowerCase();

// Build a server-side predicate from a client filter object. The filter is a hard
// constraint: an unknown field is ignored, a malformed value is dropped, and an
// empty filter matches everything. Never throws.
const normalizeFilters = (input) => {
  const f = Object.create(null);
  if (!isPlainObject(input)) return f;
  const list = (v, norm) => Array.isArray(v) ? v.slice(0, MAX_FILTER_VALUES).map(norm).filter(Boolean) : [];
  if (Array.isArray(input.docTypes)) {
    const v = list(input.docTypes, x => { const s = collapse(x); return DOC_TYPES.includes(s) ? s : null; });
    if (v.length) f.docTypes = v;
  }
  if (Array.isArray(input.languages)) {
    const v = list(input.languages, normalizeLanguage);
    if (v.length) f.languages = [...new Set(v)];
  }
  if (Array.isArray(input.tags)) {
    const v = list(input.tags, x => { const s = collapse(x); return s ? s.toLowerCase() : null; });
    if (v.length) f.tags = [...new Set(v)];
  }
  if (input.organization != null && collapse(input.organization)) f.organization = collapse(input.organization).toLowerCase();
  const from = normalizeDate(input.dateFrom);
  if (from) f.dateFrom = from;
  const to = normalizeDate(input.dateTo);
  if (to) f.dateTo = to;
  const min = normalizeNumber(input.minAmount);
  if (min != null) f.minAmount = min;
  const max = normalizeNumber(input.maxAmount);
  if (max != null) f.maxAmount = max;
  if (input.currency != null) {
    const c = normalizeCurrency(input.currency);
    if (c) f.currency = c;
  }
  return f;
};

const hasFilters = (filters) => !!filters && Object.keys(filters).length > 0;

// True when a document's effective fields satisfy every supplied constraint.
const matchesFilters = (fields, filters) => {
  const f = filters || {};
  if (!hasFilters(f)) return true;
  const v = isPlainObject(fields) ? fields : {};
  if (f.docTypes && !f.docTypes.includes(v.docType)) return false;
  if (f.languages && !f.languages.includes(v.language)) return false;
  if (f.organization && !compareText(v.organization, f.organization)) return false;
  if (f.currency && !compareText(v.currency, f.currency)) return false;
  if (f.tags && f.tags.length) {
    const own = Array.isArray(v.tags) ? v.tags.map(t => collapse(t).toLowerCase()) : [];
    if (!f.tags.every(t => own.includes(t))) return false;
  }
  if (f.dateFrom || f.dateTo) {
    const d = normalizeDate(v.documentDate);
    if (!d) return false;
    if (f.dateFrom && d < f.dateFrom) return false;
    if (f.dateTo && d > f.dateTo) return false;
  }
  if (f.minAmount != null || f.maxAmount != null) {
    const n = normalizeNumber(v.amount);
    if (n == null) return false;
    if (f.minAmount != null && n < f.minAmount) return false;
    if (f.maxAmount != null && n > f.maxAmount) return false;
  }
  return true;
};

// The projection the page and the API receive. No functions, no server paths.
const clientSchema = () => Object.freeze({
  version: SCHEMA_VERSION,
  fields: FIELDS.map(f => Object.freeze({
    id: f.id,
    type: f.type,
    label: f.label,
    filterable: f.filterable === true,
    ...(f.values ? { values: f.values } : {}),
    ...(f.maxLength ? { maxLength: f.maxLength } : {}),
    ...(f.maxItems ? { maxItems: f.maxItems } : {}),
  })),
  filterRules: Object.freeze({ currency: CURRENCY_RE.source, language: LANGUAGE_RE.source }),
});

module.exports = {
  SCHEMA_VERSION, DOC_TYPES, STATUSES, FIELDS, FIELD_IDS, FIELD_BY_ID, FILTER_FIELD_IDS,
  MAX_FILTER_VALUES, emptyFields, normalizeField, normalizeFields, normalizeOverrideMap,
  effectiveFields, normalizeFilters, hasFilters, matchesFilters, clientSchema,
  normalizeDate, normalizeNumber, normalizeCurrency, normalizeLanguage, parseDecimalString,
};
