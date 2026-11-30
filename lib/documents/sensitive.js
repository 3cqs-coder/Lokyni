'use strict';
// Local sensitive-data detection and redaction.
//
// The rules are deterministic, bounded, and language-agnostic where that is possible:
// email addresses, international phone numbers, IBANs, payment-card numbers (Luhn),
// and common secret-token shapes. Names, addresses, and free-form identifiers need a
// model, so they are not claimed here. This is a safety layer, not a guarantee.
//
// Redaction runs BEFORE retrieved text reaches the model, so a value cannot be
// repeated in an answer by accident. The source file is never changed. Findings carry
// a category and a count — never the matched value — so nothing sensitive reaches a
// log, a trace, or a default export. A reveal request is explicit and audited by the
// caller.

const MAX_SCAN_CHARS = 2 * 1024 * 1024;
const TOKEN = (category) => `[hidden:${category}]`;

const LUHN = (digits) => {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return digits.length >= 13 && sum % 10 === 0;
};

const IBAN_VALID = (raw) => {
  const s = String(raw).replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const v = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
};

// Priority resolves an overlap deterministically. A secret token outranks a card, a
// card outranks a phone, and a longer span wins a tie at the same priority.
const RULES = Object.freeze([
  { category: 'secret_key', priority: 50, re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]{0,8000}?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { category: 'secret_key', priority: 50, re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { category: 'secret_key', priority: 50, re: /\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g },
  { category: 'secret_key', priority: 50, re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { category: 'secret_key', priority: 50, re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { category: 'iban', priority: 30, re: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{2,4}){2,8}\b/g, validate: IBAN_VALID },
  { category: 'card', priority: 20, re: /\b(?:\d[ -]?){12,18}\d\b/g, validate: (raw) => LUHN(raw.replace(/\D/g, '')) },
  // A phone number needs either an international prefix or a grouped/parenthesized
  // shape. A bare run of digits is left alone, so dates, amounts, and IDs are not
  // painted as phone numbers.
  { category: 'phone', priority: 10, re: /(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d(?:[\s.-]?\d){5,13})|(?:\(\d{2,4}\)[\s.-]?\d(?:[\s.-]?\d){5,12})/g },
]);


// Email is scanned with explicit boundaries instead of one unbounded regex. A greedy
// local-part pattern followed by "@" backtracks quadratically on a long run without
// an @ (a 2 MB plain-text document would stall the event loop). indexOf + a bounded
// backward/forward walk is linear and enforces the RFC length limits at the same time.
const EMAIL_LOCAL_CHAR = /[\p{L}\p{N}._%+'-]/u;
const EMAIL_DOMAIN_CHAR = /[\p{L}\p{N}.-]/u;
const EMAIL_FULL = /^[\p{L}\p{N}._%+'-]{1,64}@[\p{L}\p{N}.-]{1,253}\.[\p{L}]{2,}$/u;
const findEmails = (text) => {
  const out = [];
  let at = text.indexOf('@');
  while (at >= 0 && out.length < 5000) {
    let start = at - 1, n = 0;
    while (start >= 0 && at - start <= 64 && EMAIL_LOCAL_CHAR.test(text[start])) { start--; n++; }
    start++;
    let end = at + 1; n = 0;
    while (end < text.length && end - at <= 253 && EMAIL_DOMAIN_CHAR.test(text[end])) { end++; n++; }
    if (start < at && end > at + 1) {
      let value = text.slice(start, end).replace(/[.-]+$/, '');
      const spanEnd = start + value.length;
      if (EMAIL_FULL.test(value)) out.push({ category: 'email', priority: 40, start, end: spanEnd, value });
    }
    at = text.indexOf('@', at + 1);
  }
  return out;
};

const bounded = (text) => {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= MAX_SCAN_CHARS) return { text: s, truncated: false };
  const half = MAX_SCAN_CHARS / 2;
  return { text: s.slice(0, half) + '\n' + s.slice(-half), truncated: true };
};

// Find every match with a category and a character range. Values are returned for
// redaction and explicit reveal only; callers must never log this result.
const findSensitive = (input) => {
  const { text, truncated } = bounded(input);
  const out = [];
  out.push(...findEmails(text));
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text))) {
      const value = m[0];
      if (!value) { rule.re.lastIndex++; continue; }
      if (rule.validate && !rule.validate(value)) continue;
      out.push({ category: rule.category, priority: rule.priority, start: m.index, end: m.index + value.length, value });
      if (out.length > 5000) break;   // hard bound; a pathological page cannot grow this forever
    }
  }
  out.sort((a, b) => (a.start - b.start) || (b.priority - a.priority) || (b.end - b.start) - (a.end - a.start));
  const kept = [];
  let end = -1;
  for (const f of out) {
    if (f.start < end) continue;   // overlaps an already-kept, higher-priority match
    kept.push(f);
    end = f.end;
  }
  return { findings: kept, truncated };
};

// Replace every detected value with a stable neutral token. Returns counts only, so
// the result is safe to log.
const redact = (input) => {
  const { findings, truncated } = findSensitive(input);
  if (!findings.length) return { text: typeof input === 'string' ? input : '', findings: [], truncated };
  let text = '', at = 0;
  const counts = new Map();
  for (const f of findings) {
    text += input.slice(at, f.start) + TOKEN(f.category);
    at = f.end;
    counts.set(f.category, (counts.get(f.category) || 0) + 1);
  }
  text += input.slice(at);
  return {
    text,
    findings: [...counts.entries()].map(([category, count]) => ({ category, count })),
    truncated,
  };
};

const hasSensitive = (input) => findSensitive(input).findings.length > 0;

module.exports = { findSensitive, redact, hasSensitive, TOKEN, MAX_SCAN_CHARS };
