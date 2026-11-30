'use strict';
// Native IMAP connector. A small, bounded IMAP client over TLS (or plain loopback)
// that reads a mailbox with UID commands, parses MIME locally, and keeps a local copy
// keyed by UIDVALIDITY + UID. It never marks, moves, deletes, or sends messages.
//
// The implementation intentionally supports only what ingestion needs: LOGIN, SELECT,
// UID SEARCH, UID FETCH, and LOGOUT. Credentials are never placed on a command line
// or in a log line; they are sent only inside the IMAP LOGIN command over the socket.

const tls = require('tls');
const net = require('net');
const { once } = require('events');
const parse = require('./parse');
const state = require('./state');

const DEFAULTS = Object.freeze({ maxMessages: 200, maxTotalBytes: 12 * 1024 * 1024 });
const CRLF = Buffer.from('\r\n');
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

const validate = (config = {}) => {
  const host = String(config.host || '').trim();
  if (!host || /[\s/]/.test(host) || /^[a-z]+:\/\//i.test(host)) throw new Error('IMAP host must be a plain host name.');
  const port = Math.max(1, Math.min(65535, Number(config.port) || 993));
  const secure = config.secure !== false;
  const loopback = LOOPBACK.has(host);
  if (!secure && !loopback) throw new Error('Use TLS for a remote IMAP server. Plain IMAP is allowed only for a loopback test server.');
  const user = String(config.username || '');
  const password = String(config.password || '');
  if (!user) throw new Error('IMAP username is required.');
  if (!password) throw new Error('IMAP password or app password is required.');
  const mailbox = String(config.mailbox || 'INBOX').trim();
  if (!mailbox || /[\r\n]/.test(mailbox)) throw new Error('Mailbox name is not valid.');
  return {
    host, port, secure, user, password, mailbox,
    maxMessages: Math.max(1, Math.min(1000, Number(config.maxMessages) || DEFAULTS.maxMessages)),
    maxTotalBytes: Math.max(1024 * 1024, Math.min(50 * 1024 * 1024, Number(config.maxTotalBytes) || DEFAULTS.maxTotalBytes)),
  };
};

const quote = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ') + '"';

class ImapClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.reader = null;
    this.closed = false;
    this._tag = 0;
    socket.on('data', (d) => {
      if (this.closed) return;
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      this._pump();
    });
    socket.on('error', (e) => this._fail(e));
    socket.on('close', () => { this.closed = true; this._fail(new Error('The IMAP connection closed.')); });
  }

  _fail(err) {
    if (!this.reader) return;
    const r = this.reader;
    this.reader = null;
    try { clearTimeout(r.timer); } catch { /* best-effort */ }
    try { r.reject(err); } catch { /* already settled */ }
  }

  _pump() {
    const r = this.reader;
    if (!r || this.closed) return;
    for (;;) {
      const idx = this.buf.indexOf(CRLF);
      if (idx < 0) return;
      const line = this.buf.subarray(0, idx).toString('latin1');
      const lit = /\{(\d+)\}$/.exec(line);
      if (lit) {
        const n = Number(lit[1]);
        if (!Number.isFinite(n) || n < 0 || n > 4 * 1024 * 1024) { this._fail(new Error('IMAP literal is too large.')); return; }
        if (this.buf.length < idx + 2 + n) return;
        r.parts.push({ line });
        r.parts.push({ literal: this.buf.subarray(idx + 2, idx + 2 + n) });
        this.buf = this.buf.subarray(idx + 2 + n);
        continue;
      }
      this.buf = this.buf.subarray(idx + 2);
      r.parts.push({ line });
      if (line.startsWith(r.tag + ' ')) {
        this.reader = null;
        clearTimeout(r.timer);
        r.resolve(r.parts);
        return;
      }
    }
  }

  readUntil(tag, timeoutMs = 20000) {
    if (this.reader) return Promise.reject(new Error('An IMAP command is already running.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this._fail(new Error('The IMAP server did not respond in time.')); }, timeoutMs);
      if (timer.unref) timer.unref();
      this.reader = { tag, parts: [], resolve, reject, timer };
      this._pump();
    });
  }

  async command(tag, text, timeoutMs = 20000) {
    if (this.closed) throw new Error('The IMAP connection is closed.');
    this.buf = this.buf.subarray(0);   // unsolicited data cannot satisfy this command
    this.socket.write(`${tag} ${text}\r\n`);
    const parts = await this.readUntil(tag, timeoutMs);
    const tagged = parts.find(p => p.line && p.line.startsWith(tag + ' '));
    if (!tagged || !/^\S+ OK\b/i.test(tagged.line)) {
      const msg = tagged ? tagged.line.replace(/\s+/g, ' ').slice(0, 200) : 'No response';
      throw new Error(`IMAP rejected the command: ${msg}`);
    }
    return parts;
  }

  nextTag() { this._tag += 1; return 'A' + this._tag; }

  async login(cfg) {
    await this.command(this.nextTag(), `LOGIN ${quote(cfg.user)} ${quote(cfg.password)}`);
  }

  async select(cfg) {
    const parts = await this.command(this.nextTag(), `EXAMINE ${quote(cfg.mailbox)}`);
    const text = parts.filter(p => p.line).map(p => p.line).join('\n');
    const uv = /\[UIDVALIDITY\s+(\d+)\]/i.exec(text);
    return { uidValidity: uv ? uv[1] : null };
  }

  async searchAll() {
    const parts = await this.command(this.nextTag(), 'UID SEARCH ALL');
    const line = parts.map(p => p.line || '').find(l => /^\* SEARCH\b/i.test(l));
    if (!line) return [];
    return line.replace(/^\* SEARCH\b/i, '').trim().split(/\s+/).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  }

  async fetch(uid) {
    const parts = await this.command(this.nextTag(), `UID FETCH ${uid} (UID BODY.PEEK[HEADER] BODY.PEEK[TEXT])`, 30000);
    let header = null, text = null;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p.line) continue;
      if (/BODY(?:\.PEEK)?\[HEADER\]/i.test(p.line) && parts[i + 1] && parts[i + 1].literal) {
        header = parts[i + 1].literal;
        i++;
      } else if (/BODY(?:\.PEEK)?\[TEXT\]/i.test(p.line) && parts[i + 1] && parts[i + 1].literal) {
        text = parts[i + 1].literal;
        i++;
      }
    }
    if (!header && !text) return null;
    return { header: header || Buffer.alloc(0), text: text || Buffer.alloc(0) };
  }

  async logout() {
    try { await this.command(this.nextTag(), 'LOGOUT', 5000); } catch { /* server may close first */ }
  }

  close() {
    this.closed = true;
    try { this.socket.destroy(); } catch { /* best-effort */ }
  }
}

const connect = async (cfg) => {
  const socket = cfg.secure
    ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host, rejectUnauthorized: true })
    : net.connect({ host: cfg.host, port: cfg.port });
  socket.setNoDelay(true);
  await once(socket, cfg.secure ? 'secureConnect' : 'connect');
  return new ImapClient(socket);
};

const pull = async (record, ctx = {}) => {
  const cfg = validate(record.config || {});
  let client;
  try {
    client = await connect(cfg);
    await client.login(cfg);
    const { uidValidity } = await client.select(cfg);
    const uids = (await client.searchAll()).sort((a, b) => a - b).slice(-cfg.maxMessages);
    const st = ctx.state || await state.loadState(ctx.dataDir, ctx.workspaceId, record.id, 'imap');
    const docs = [];
    const items = {};
    let total = 0, readErrors = 0;
    for (let i = 0; i < uids.length; i++) {
      const uid = uids[i];
      if (ctx.signal && ctx.signal.aborted) break;
      const key = `${uidValidity || 'uv'}:${uid}`;
      const cached = st.items[key];
      let text = '', fileName = '';
      if (cached && cached.file) {
        text = await state.readCachedDoc(ctx.dataDir, ctx.workspaceId, record.id, cached.file);
        fileName = cached.file;
      }
      if (!text) {
        try {
          const msg = await client.fetch(uid);
          if (!msg) { readErrors++; continue; }
          const raw = Buffer.concat([msg.header, CRLF, msg.text]);
          const email = parse.parseEmail(raw);
          const doc = parse.emailToDocument(email, `message-${uid}`);
          text = doc.text;
          fileName = state.docNameFor(key, doc.title) + '.txt';
        } catch { readErrors++; continue; }
      }
      if (!text || !text.trim()) continue;
      if (total + text.length > cfg.maxTotalBytes) break;
      total += text.length;
      items[key] = { file: fileName, etag: '', mtime: '', size: 0, hash: parse.hash(text) };
      docs.push({ name: fileName.replace(/\.txt$/, ''), text: text.slice(0, parse.MAX_TEXT) });
      if (ctx.onProgress && (i % 5 === 0 || i === uids.length - 1)) ctx.onProgress({ phase: 'pull', done: i + 1, total: uids.length });
    }
    const nextState = {
      version: 1, type: 'imap', items,
      cursor: { uidValidity, mailbox: cfg.mailbox, at: Date.now() }, updated: Date.now(),
    };
    await client.logout();
    return { docs, readErrors, capped: uids.length >= cfg.maxMessages, commit: () => state.saveState(ctx.dataDir, ctx.workspaceId, record.id, nextState) };
  } finally {
    if (client) client.close();
  }
};

const test = async (record) => {
  const cfg = validate(record.config || {});
  let client;
  try {
    client = await connect(cfg);
    await client.login(cfg);
    const { uidValidity } = await client.select(cfg);
    await client.logout();
    return { ok: true, detail: `Connected to ${cfg.mailbox}${uidValidity ? ` (UIDVALIDITY ${uidValidity})` : ''}.` };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 200) };
  } finally {
    if (client) client.close();
  }
};

module.exports = { validate, pull, test, connect, quote, ImapClient, DEFAULTS };
