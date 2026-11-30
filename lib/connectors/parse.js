'use strict';
// Parsers shared by the native connectors. Everything here is pure, bounded, and
// language-agnostic: MIME headers may be RFC 2047 encoded in any charset, HTML is
// stripped, iCalendar text is unfolded and unescaped, and WebDAV/CalDAV XML is read
// with a small tag extractor that never expands entities or external DTDs.
//
// No parser here throws on malformed input. A caller gets the fields it could read,
// or an empty result, and the connector records a read error.

const crypto = require('crypto');
const { stripElements, stripTags, decodeEntities } = require('../text/htmlstrip');
const { decodeTextBuffer } = require('../text/textdecode');

const MAX_TEXT = 120000;
const MAX_RAW = 2 * 1024 * 1024;

const collapse = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

// ── MIME ─────────────────────────────────────────────────────────────────────
const splitHeaderBody = (raw) => {
  // A Buffer is kept byte-for-byte as latin1 so an unencoded 8-bit body can still be
  // decoded by its declared charset later. A string keeps its normal UTF-8 meaning.
  const s = (Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw || '')).slice(0, MAX_RAW);
  const i = s.search(/\r?\n\r?\n/);
  if (i < 0) return { head: s, body: '' };
  const m = /\r?\n\r?\n/.exec(s.slice(i));
  const len = m ? m[0].length : 2;
  return { head: s.slice(0, i), body: s.slice(i + len) };
};

const parseHeaders = (head) => {
  const out = Object.create(null);
  const lines = String(head || '').replace(/\r\n?/g, '\n').split('\n');
  let last = '';
  for (const line of lines) {
    if (/^[ \t]/.test(line) && last) { out[last] += ' ' + line.trim(); continue; }
    const i = line.indexOf(':');
    if (i <= 0) continue;
    last = line.slice(0, i).trim().toLowerCase();
    out[last] = line.slice(i + 1).trim();
  }
  return out;
};

const decodeCharset = (buf, charset) => {
  const label = String(charset || '').trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (label) {
    try { return new TextDecoder(label).decode(buf); } catch { /* unknown label → fall through */ }
  }
  return decodeTextBuffer(buf);
};

const decodeQuotedPrintable = (text) => {
  const s = String(text || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '=' && /^[0-9a-f]{2}$/i.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(s.charCodeAt(i) & 0xFF);
  }
  return Buffer.from(bytes);
};

const decodeTransfer = (body, encoding, binary = false) => {
  const enc = String(encoding || '').toLowerCase().trim();
  if (enc === 'base64') {
    try { return Buffer.from(String(body).replace(/\s+/g, ''), 'base64'); } catch { return Buffer.from(''); }
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  return Buffer.from(String(body), binary ? 'latin1' : 'utf8');
};

const decodeRfc2047 = (value) => {
  const s = String(value || '');
  // Encoded words separated only by whitespace are joined without the whitespace.
  return s.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)(\s+(?==\?[^?]+\?[bBqQ]\?[^?]*\?=))?/g, (m, word) => {
    const mm = /^=\?([^?]+)\?([bBqQ])\?([^?]*)\?=$/.exec(word);
    if (!mm) return m;
    const [, charset, enc, payload] = mm;
    let buf;
    if (enc.toUpperCase() === 'B') {
      try { buf = Buffer.from(payload.replace(/\s+/g, ''), 'base64'); } catch { return m; }
    } else {
      const q = payload.replace(/_/g, ' ');
      const bytes = [];
      for (let i = 0; i < q.length; i++) {
        if (q[i] === '=' && /^[0-9a-f]{2}$/i.test(q.slice(i + 1, i + 3))) { bytes.push(parseInt(q.slice(i + 1, i + 3), 16)); i += 2; }
        else bytes.push(q.charCodeAt(i) & 0xFF);
      }
      buf = Buffer.from(bytes);
    }
    return decodeCharset(buf, charset);
  });
};

const contentTypeOf = (headers) => {
  const raw = String(headers['content-type'] || 'text/plain').trim();
  const semi = raw.indexOf(';');
  const type = (semi < 0 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  const params = Object.create(null);
  for (const part of (semi < 0 ? '' : raw.slice(semi + 1)).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    let v = part.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    params[part.slice(0, eq).trim().toLowerCase()] = v;
  }
  return { type, params };
};

const htmlToText = (html) => {
  let s = stripElements(String(html || ''), ['script', 'style', 'svg', 'head', 'noscript']);
  s = stripTags(s);
  s = decodeEntities(s);
  return collapse(s);
};

const decodePart = (headers, body, binary) => {
  const ct = contentTypeOf(headers);
  const buf = decodeTransfer(body, headers['content-transfer-encoding'], binary);
  let text = decodeCharset(buf, ct.params.charset);
  if (ct.type === 'text/html') text = htmlToText(text);
  return collapse(text);
};

const collectTextParts = (headers, body, depth = 0, binary = false) => {
  if (depth > 5) return '';
  const ct = contentTypeOf(headers);
  const disp = String(headers['content-disposition'] || '').toLowerCase();
  if (disp.includes('attachment')) return '';
  if (ct.type === 'multipart/*' || ct.type.startsWith('multipart/')) {
    const boundary = ct.params.boundary;
    if (!boundary || boundary.length > 200) return '';
    const chunks = String(body).split('--' + boundary);
    const texts = [];
    let html = '';
    for (let chunk of chunks) {
      chunk = chunk.replace(/^\r?\n/, '');
      if (!chunk || chunk.startsWith('--')) continue;
      const { head, body: partBody } = splitHeaderBody(chunk);
      const h = parseHeaders(head);
      const text = collectTextParts(h, partBody, depth + 1, binary);
      if (!text) continue;
      const type = contentTypeOf(h).type;
      if (type === 'text/plain') texts.push(text);
      else if (type === 'text/html' && !html) html = text;
    }
    return texts.length ? texts.join('\n\n') : html;
  }
  if (ct.type === 'text/plain' || ct.type === 'text/html') return decodePart(headers, body, binary);
  return '';
};

const parseEmail = (raw, { maxChars = MAX_TEXT } = {}) => {
  const binary = Buffer.isBuffer(raw);
  const { head, body } = splitHeaderBody(raw);
  const headers = parseHeaders(head);
  let text = collectTextParts(headers, body, 0, binary);
  if (!text) text = collapse(decodeCharset(decodeTransfer(body, headers['content-transfer-encoding'], binary), contentTypeOf(headers).params.charset));
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return {
    subject: collapse(decodeRfc2047(headers.subject || '').replace(/\s+/g, ' ')),
    from: collapse(decodeRfc2047(headers.from || '')),
    to: collapse(decodeRfc2047(headers.to || '')),
    date: collapse(headers.date || ''),
    messageId: collapse(headers['message-id'] || ''),
    text,
  };
};

const emailToDocument = (email, fallbackName = 'message') => {
  const title = email.subject || fallbackName;
  const lines = [];
  if (email.subject) lines.push(`Subject: ${email.subject}`);
  if (email.from) lines.push(`From: ${email.from}`);
  if (email.to) lines.push(`To: ${email.to}`);
  if (email.date) lines.push(`Date: ${email.date}`);
  if (email.text) lines.push('', email.text);
  return { title, text: collapse(lines.join('\n')) };
};

// ── iCalendar ────────────────────────────────────────────────────────────────
const unescapeIcs = (s) => String(s || '').replace(/\\[nN]/g, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');

const icsDate = (raw) => {
  const s = String(raw || '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}${s.endsWith('Z') ? 'Z' : ''}`;
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return s;
};

const parseIcs = (raw, { maxChars = MAX_TEXT } = {}) => {
  const text = String(raw || '').slice(0, MAX_RAW).replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '');
  const events = [];
  let cur = null;
  let depth = 0;
  for (const line of text.split('\n')) {
    if (line === 'BEGIN:VEVENT') { cur = Object.create(null); depth = 1; continue; }
    if (!cur) continue;
    if (line === 'END:VEVENT') { events.push(cur); cur = null; depth = 0; continue; }
    const m = /^([A-Za-z0-9-]+)(?:;[^:]*)?:(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toUpperCase();
    if (!(key in cur)) cur[key] = m[2];
  }
  const blocks = events.slice(0, 200).map((e) => {
    const lines = ['Calendar event'];
    const add = (label, value) => { if (value) lines.push(`${label}: ${unescapeIcs(value)}`); };
    add('Summary', e.SUMMARY);
    add('When', icsDate(e.DTSTART) + (e.DTEND ? ` – ${icsDate(e.DTEND)}` : ''));
    add('Location', e.LOCATION);
    add('Organizer', e.ORGANIZER);
    add('Attendees', e.ATTENDEE);
    add('Status', e.STATUS);
    add('Recurrence', e.RRULE);
    add('Description', e.DESCRIPTION);
    add('Link', e.URL);
    return collapse(lines.join('\n'));
  });
  return blocks.join('\n\n---\n\n').slice(0, maxChars);
};

// ── XML / WebDAV / CalDAV ────────────────────────────────────────────────────
const decodeXml = (s) => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { const n = parseInt(h, 16); return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : ''; } catch { return ''; } })
  .replace(/&#(\d+);/g, (_, d) => { try { const n = +d; return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : ''; } catch { return ''; } })
  .replace(/&amp;/g, '&');

const localName = (tag) => String(tag).replace(/^.*:/, '').toLowerCase();

const blocks = (xml, name) => {
  const re = new RegExp(`<((?:[\\w.-]+:)?${name})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi');
  const out = [];
  let m;
  const s = String(xml || '').slice(0, MAX_RAW);
  while ((m = re.exec(s)) && out.length < 5000) out.push(m[2]);
  return out;
};

const tagValue = (xml, name) => {
  const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${name}>`, 'i');
  const m = re.exec(String(xml || ''));
  return m ? decodeXml(m[1]) : '';
};

const hasTag = (xml, name) => new RegExp(`<(?:[\\w.-]+:)?${name}\\b`, 'i').test(String(xml || ''));

const parseMultistatus = (xml) => {
  const out = [];
  for (const block of blocks(xml, 'response')) {
    const href = tagValue(block, 'href').trim();
    if (!href) continue;
    out.push({
      href,
      etag: tagValue(block, 'getetag').trim(),
      lastModified: tagValue(block, 'getlastmodified').trim(),
      contentLength: Number(tagValue(block, 'getcontentlength')) || 0,
      contentType: tagValue(block, 'getcontenttype').trim(),
      status: tagValue(block, 'status').trim(),
      collection: hasTag(block, 'collection'),
      calendarData: tagValue(block, 'calendar-data'),
    });
  }
  return out;
};

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

const safeFileBase = (name) => {
  const base = String(name || '').normalize('NFKC').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\.{2,}/g, ' ').replace(/^[.\s]+/, '').replace(/\s+/g, ' ').trim();
  return (base || 'document').slice(0, 90);
};

module.exports = {
  MAX_TEXT, MAX_RAW, collapse, parseEmail, emailToDocument, parseIcs, icsDate, htmlToText,
  decodeRfc2047, decodeCharset, parseMultistatus, decodeXml, tagValue, blocks,
  hash, safeFileBase,
};
