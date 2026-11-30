'use strict';
// Deterministic, local metadata suggestions. No model, no network, no locale tables.
//
// Every value is a SUGGESTION with provenance and confidence. The original file and
// its extracted text remain the source of truth. A user edit is stored separately and
// wins; see schema.effectiveFields.
//
// The scanner is bounded (a prefix plus a suffix of the text), so a huge document can
// never make indexing allocate another full copy. Patterns are Unicode-aware and
// deliberately conservative: a wrong date is worse than no date, and a wrong document
// type must never hide a document from content search.

const path = require('path');
const schema = require('./schema');
const { detectLanguage } = require('../text/langdetect');
const { escapeRegExp } = require('../retrieval/keywords');

const SAMPLE_CHARS = 24000;          // total budget for both ends of a document
const HALF = SAMPLE_CHARS / 2;

// Slice without leaving an unpaired surrogate at either cut. A lone surrogate would
// make a regex test misbehave and could corrupt a displayed suggestion.
const trimEdge = (s, fromEnd) => {
  if (!s) return '';
  const first = s.charCodeAt(0), last = s.charCodeAt(s.length - 1);
  let out = s;
  if (fromEnd && last >= 0xD800 && last <= 0xDBFF) out = out.slice(0, -1);
  if (!fromEnd && first >= 0xDC00 && first <= 0xDFFF) out = out.slice(1);
  return out;
};

const sampleText = (content) => {
  const s = typeof content === 'string' ? content : '';
  if (s.length <= SAMPLE_CHARS) return s;
  return trimEdge(s.slice(0, HALF), false) + '\n' + trimEdge(s.slice(-HALF), true);
};

// ── Document type ────────────────────────────────────────────────────────────
// Cues are multilingual. They are matched as whole words where the script has word
// boundaries, and as substrings for scripts that do not (CJK). A hit in the file name
// counts double, because a file named "invoice-2026.pdf" is strong evidence.
const TYPE_CUES = Object.freeze({
  contract: ['contract', 'agreement', 'contrat', 'contrato', 'contratto', 'vertrag', 'договор', 'контракт', 'عقد', 'قرارداد', '契約', '계약', 'hợp đồng', 'สัญญา'],
  invoice:  ['invoice', 'facture', 'factura', 'rechnung', 'fattura', 'faktura', 'счёт', 'счет', 'фактура', 'فاتورة', '請求書', '청구서', 'hoá đơn', 'ใบแจ้งหนี้'],
  receipt:  ['receipt', 'reçu', 'recibo', 'quittung', 'ricevuta', 'чек', 'квитанция', 'إيصال', '領収書', '영수증', 'biên lai', 'ใบเสร็จ'],
  tax:      ['tax return', 'tax', 'impôt', 'impuesto', 'steuer', 'imposta', 'налог', 'декларация', 'ضريبة', 'إقرار', '確定申告', '세금', 'thuế', 'ภาษี'],
  resume:   ['resume', 'curriculum vitae', 'cv', 'lebenslauf', 'currículum', 'резюме', 'سيرة ذاتية', '履歴書', '이력서', 'sơ yếu lý lịch', 'เรซูเม่'],
  report:   ['report', 'rapport', 'informe', 'bericht', 'rapporto', 'relatório', 'отчёт', 'отчет', 'تقرير', '報告書', '보고서', 'báo cáo', 'รายงาน'],
  letter:   ['letter', 'lettre', 'carta', 'brief', 'lettera', 'письмо', 'رسالة', '手紙', '편지', 'thư', 'จดหมาย'],
  policy:   ['policy', 'police', 'póliza', 'polizza', 'police', 'полис', 'بوليصة', '保険証券', '보험', 'hợp đồng bảo hiểm', 'กรมธรรม์'],
  note:     ['note', 'notes', 'nota', 'notiz', 'заметка', 'ملاحظة', 'メモ', '노트', 'ghi chú', 'บันทึก'],
});

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const cueHit = (haystack, cue) => {
  if (!haystack) return false;
  if (CJK.test(cue)) return haystack.includes(cue);
  // Word-boundary match that also works for accented Latin and Cyrillic. Escaping is
  // unnecessary for the fixed cue list, but keep it safe if a cue ever changes.
  const escaped = escapeRegExp(cue);
  try { return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(haystack); }
  catch { return haystack.toLowerCase().includes(cue.toLowerCase()); }
};

const typeFromExtension = (ext) => {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'avif'].includes(e)) return 'image';
  if (['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma', 'mp4', 'mov', 'mkv', 'webm'].includes(e)) return 'audio';
  if (e === 'md' || e === 'txt' || e === 'log') return 'note';
  if (e === 'html' || e === 'htm') return 'web';
  return null;
};

const inferDocType = (name, sample, ext) => {
  const filename = path.basename(String(name || ''), path.extname(String(name || '')));
  const filenameLower = filename.toLowerCase();
  const bodyLower = sample.toLowerCase();
  let best = '', bestScore = 0;
  for (const [type, cues] of Object.entries(TYPE_CUES)) {
    let score = 0;
    for (const cue of cues) {
      if (cueHit(filenameLower, cue)) score += 2;
      else if (cueHit(bodyLower, cue)) score += 1;
    }
    if (score > bestScore) { bestScore = score; best = type; }
  }
  // A single body hit is weak; still useful for a plain-text document with no name cue,
  // but require two points so an incidental "tax" in prose does not retype a report.
  if (bestScore >= 2) return { value: best, confidence: Math.min(0.95, 0.55 + bestScore * 0.1), source: 'rule' };
  const byExt = typeFromExtension(ext);
  if (byExt) return { value: byExt, confidence: 0.8, source: 'extension' };
  return { value: 'other', confidence: 0.2, source: 'extension' };
};

// ── Dates ────────────────────────────────────────────────────────────────────
// ISO (year first) is unambiguous. A year-last date is accepted only when the day or
// the month is greater than 12, which resolves the order. An ambiguous 05/06/2025 is
// left unset rather than guessed.
const ISO_DATE_RE = /(?:^|[^\d])((?:19|20)\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])(?![\d])/g;
const YEAR_LAST_RE = /(?:^|[^\d])(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|[12]\d|3[01])[-/.](?:19|20)\d{2}(?![\d])/g;

const validYmd = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const pad = (n) => String(n).padStart(2, '0');

const findDate = (text) => {
  if (!text) return null;
  let m;
  ISO_DATE_RE.lastIndex = 0;
  while ((m = ISO_DATE_RE.exec(text))) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (y >= 1900 && y <= 2100 && validYmd(y, mo, d)) return { value: `${y}-${pad(mo)}-${pad(d)}`, confidence: 0.7 };
  }
  YEAR_LAST_RE.lastIndex = 0;
  while ((m = YEAR_LAST_RE.exec(text))) {
    const a = +m[1], b = +m[2];
    const y = +(/(?:19|20)\d{2}/.exec(m[0]) || [''])[0];
    if (!y) continue;
    let d, mo;
    if (a > 12 && b <= 12) { d = a; mo = b; }
    else if (b > 12 && a <= 12) { mo = a; d = b; }
    else continue;   // ambiguous order
    if (validYmd(y, mo, d)) return { value: `${y}-${pad(mo)}-${pad(d)}`, confidence: 0.55 };
  }
  return null;
};

// ── Amounts and currency ─────────────────────────────────────────────────────
const CURRENCY_CODES = Object.freeze([
  'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'INR', 'CAD', 'AUD', 'CHF', 'SEK', 'NOK', 'DKK',
  'PLN', 'BRL', 'MXN', 'ZAR', 'RUB', 'TRY', 'KRW', 'SGD', 'HKD', 'NZD', 'ILS', 'AED', 'SAR',
]);
const SYMBOLS = Object.freeze({ '$': 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY', '₹': 'INR', '₽': 'RUB', '₩': 'KRW', '₺': 'TRY', '₪': 'ILS' });
const CURRENCY_TOKEN = `(?:${CURRENCY_CODES.join('|')}|[$€£¥₹₽₩₺₪])`;

const parseAmount = (raw) => schema.parseDecimalString(raw);

const findAmount = (text) => {
  if (!text) return null;
  const re = new RegExp(`(${CURRENCY_TOKEN})\\s*([0-9][0-9.,'’\\u00A0 ]{0,20}[0-9])|([0-9][0-9.,'’\\u00A0 ]{0,20}[0-9])\\s*(${CURRENCY_TOKEN})`, 'gu');
  let best = null, m;
  while ((m = re.exec(text))) {
    const token = m[1] || m[4];
    const raw = m[2] || m[3];
    const n = parseAmount(raw);
    if (n == null) continue;
    const currency = /^[A-Z]{3}$/.test(token) ? token : (SYMBOLS[token] || null);
    if (!currency) continue;
    if (!best || n > best.amount) best = { amount: n, currency, confidence: 0.45 };
  }
  return best;
};

// ── Organization ─────────────────────────────────────────────────────────────
// A labelled line only. This is intentionally narrow: a random capitalized word is not
// an organization, and an unlabelled guess would be worse than leaving the field empty.
const ORG_LABELS = ['from', 'vendor', 'supplier', 'seller', 'fournisseur', 'proveedor', 'lieferant', 'fornecedor', 'поставщик', 'продавец', 'المورد', '発行元', '공급자', 'nhà cung cấp', 'ผู้ขาย'];
const orgRe = new RegExp(`(?:^|\\n)\\s*(?:${ORG_LABELS.map(escapeRegExp).join('|')})\\s*[:\\-]\\s*([^\\n\\r]{2,100})`, 'iu');

const findOrganization = (text) => {
  if (!text) return null;
  const m = orgRe.exec(text);
  if (!m) return null;
  let v = m[1].replace(/[|;].*$/, '').replace(/\s{2,}/g, ' ').trim();
  // Drop a trailing contact fragment ("Northstar Tax <billing@...>" / "Northstar Tax, +1 ...").
  v = v.replace(/[<,(].*$/, '').trim();
  if (v.length < 2) return null;
  return { value: v, confidence: 0.55 };
};

// ── Public entry point ───────────────────────────────────────────────────────
// Returns { fields, fieldMeta }. `fields` is already normalized by schema.js; both
// objects are plain and JSON-safe. Never throws.
const suggestMetadata = ({ source, fileType, content } = {}) => {
  const fields = schema.emptyFields();
  const meta = Object.create(null);
  const set = (id, value, confidence, from) => {
    const v = schema.normalizeField(id, value);
    if (v == null) return;
    fields[id] = v;
    meta[id] = { source: from, confidence: Math.round(confidence * 100) / 100 };
  };
  try {
    const name = path.basename(String(source || ''));
    const ext = String(fileType || path.extname(name)).replace(/^\./, '').toLowerCase();
    const sample = sampleText(content);
    const title = path.basename(name, path.extname(name)).replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (title) set('title', title, 0.9, 'filename');

    const type = inferDocType(name, sample, ext);
    set('docType', type.value, type.confidence, type.source);

    // Prefer a date in the file name, then the first plausible date in the sample.
    const date = findDate(path.basename(name, path.extname(name))) || findDate(sample);
    if (date) set('documentDate', date.value, date.confidence, 'rule');

    const amount = findAmount(sample);
    if (amount) {
      set('amount', amount.amount, amount.confidence, 'rule');
      set('currency', amount.currency, 0.8, 'rule');
    }

    const org = findOrganization(sample);
    if (org) set('organization', org.value, org.confidence, 'rule');

    const language = detectLanguage(sample.slice(0, 4000));
    if (language) set('language', language, 0.5, 'rule');
  } catch { /* suggestions are best-effort; a failure leaves content search untouched */ }
  return { fields, fieldMeta: meta };
};

// Merge user overrides for one document and return the effective fields plus their
// provenance. Used by the document list, filters, version grouping, and sources.
const effectiveWithMeta = (metadata, override) => {
  const inferred = metadata && metadata.fields;
  const fields = schema.effectiveFields(inferred, override);
  return fields;
};

// Derive suggestions for documents indexed before the metadata layer existed. Bounded
// per document and per pass, and yielded between documents so it never blocks the
// event loop. It only writes to the in-memory metadata; the next index write persists
// it, and a document that already has fields is skipped.
const backfillMetadata = async (parentMap, { maxDocs = 2000 } = {}) => {
  if (!(parentMap instanceof Map)) return 0;
  let done = 0, seen = 0;
  for (const entry of parentMap.values()) {
    if (seen++ >= maxDocs) break;
    const meta = entry && entry.metadata;
    if (!meta || meta.fields) continue;
    const content = typeof entry.content === 'string' ? entry.content : '';
    if (!content) continue;
    try {
      const suggested = suggestMetadata({ source: meta.source, fileType: meta.fileType, content });
      if (suggested && Object.keys(suggested.fields).length) {
        meta.fields = suggested.fields;
        meta.fieldMeta = suggested.fieldMeta;
        done++;
      }
    } catch { /* advisory */ }
    if (seen % 25 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  return done;
};

module.exports = { suggestMetadata, effectiveWithMeta, backfillMetadata, sampleText, findDate, findAmount, inferDocType };
