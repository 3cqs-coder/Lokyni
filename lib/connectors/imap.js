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
const tlsTrust = require('./tls');
const auth = require('./auth');

const DEFAULTS = Object.freeze({ maxMessages: 200, maxTotalBytes: 12 * 1024 * 1024 });
const CRLF = Buffer.from('\r\n');
const MAX_IMAP_BUFFER = 8 * 1024 * 1024;   // a server cannot make us buffer more than this before a line
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

const validate = (config = {}) => {
  const host = String(config.host || '').trim();
  if (!host || /[\s/]/.test(host) || /^[a-z]+:\/\//i.test(host)) throw new Error('IMAP host must be a plain host name.');
  const secure = config.secure !== false;
  const starttls = !secure && config.starttls === true;
  const port = Math.max(1, Math.min(65535, Number(config.port) || (secure ? 993 : 143)));
  const loopback = LOOPBACK.has(host);
  if (!secure && !starttls && !loopback) throw new Error('Use TLS or STARTTLS for a remote IMAP server. Plain IMAP is allowed only for a loopback test server.');
  const user = String(config.username || '');
  const password = String(config.password || '');
  const authType = auth.imapMode(config.authType);
  const accessToken = String(config.accessToken || '');
  if (!user) throw new Error('IMAP username is required.');
  if (authType === 'oauth' && !accessToken) throw new Error('An OAuth connection needs an access token.');
  if (authType === 'password' && !password) throw new Error('IMAP password or app password is required.');
  const rawBoxes = Array.isArray(config.mailboxes) ? config.mailboxes
    : (typeof config.mailboxes === 'string' && config.mailboxes.trim() ? config.mailboxes.split(',') : [config.mailbox || 'INBOX']);
  const mailboxes = [...new Set(rawBoxes.map(v => String(v || '').trim()).filter(v => v && !/[\r\n]/.test(v)))].slice(0, 10);
  if (!mailboxes.length) throw new Error('At least one mailbox name is required.');
  return {
    host, port, secure, starttls, user, password, authType, accessToken, mailbox: mailboxes[0], mailboxes,
    maxMessages: Math.max(1, Math.min(1000, Number(config.maxMessages) || DEFAULTS.maxMessages)),
    maxTotalBytes: Math.max(1024 * 1024, Math.min(50 * 1024 * 1024, Number(config.maxTotalBytes) || DEFAULTS.maxTotalBytes)),
    ...tlsTrust.normalize(config),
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
      if (this.buf.length + d.length > MAX_IMAP_BUFFER) {
        this._fail(new Error('IMAP response is too large.'));
        this.close();
        return;
      }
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
      if (line.startsWith('+') && typeof r.onContinuation === 'function') {
        try { r.onContinuation(line); } catch { /* the caller decides */ }
        continue;
      }
      if (line.startsWith(r.tag + ' ')) {
        this.reader = null;
        clearTimeout(r.timer);
        r.resolve(r.parts);
        return;
      }
    }
  }

  readUntil(tag, timeoutMs = 20000, onContinuation = null) {
    if (this.reader) return Promise.reject(new Error('An IMAP command is already running.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this._fail(new Error('The IMAP server did not respond in time.')); }, timeoutMs);
      if (timer.unref) timer.unref();
      this.reader = { tag, parts: [], resolve, reject, timer, onContinuation };
      this._pump();
    });
  }

  async command(tag, text, timeoutMs = 20000, onContinuation = null) {
    if (this.closed) throw new Error('The IMAP connection is closed.');
    this.buf = this.buf.subarray(0);   // unsolicited data cannot satisfy this command
    this.socket.write(`${tag} ${text}\r\n`);
    const parts = await this.readUntil(tag, timeoutMs, onContinuation);
    const tagged = parts.find(p => p.line && p.line.startsWith(tag + ' '));
    if (!tagged || !/^\S+ OK\b/i.test(tagged.line)) {
      const msg = tagged ? tagged.line.replace(/\s+/g, ' ').slice(0, 200) : 'No response';
      throw new Error(`IMAP rejected the command: ${msg}`);
    }
    return parts;
  }

  nextTag() { this._tag += 1; return 'A' + this._tag; }

  async login(cfg) {
    if (cfg.authType === 'oauth') {
      const token = Buffer.from(`user=${cfg.user}\x01auth=Bearer ${cfg.accessToken}\x01\x01`, 'utf8').toString('base64');
      await this.command(this.nextTag(), `AUTHENTICATE XOAUTH2 ${token}`, 20000, () => { try { this.socket.write('\r\n'); } catch { /* server may close */ } });
      return;
    }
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

  async searchSince(uid) {
    const parts = await this.command(this.nextTag(), `UID SEARCH UID ${Math.max(1, uid)}:*`);
    const line = parts.map(p => p.line || '').find(l => /^\* SEARCH\b/i.test(l));
    if (!line) return [];
    return line.replace(/^\* SEARCH\b/i, '').trim().split(/\s+/).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  }

  async listMailboxes() {
    const parts = await this.command(this.nextTag(), 'LIST "" "*"');
    const out = [];
    const seen = new Set();
    for (const p of parts) {
      if (!p.line || !/^\* LIST\b/i.test(p.line)) continue;
      const m = /^\* LIST \(([^)]*)\) (?:NIL|"(?:\\.|[^"])*") (.+)$/i.exec(p.line);
      if (!m) continue;
      if (/\\Noselect/i.test(m[1])) continue;
      let name = m[2].trim();
      if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, '$1');
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      if (out.length >= 500) break;
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  async searchDeleted() {
    const parts = await this.command(this.nextTag(), 'UID SEARCH DELETED');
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

const readPlainLine = (socket, timeoutMs = 15000) => new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => finish(new Error('The IMAP server did not send a greeting in time.')), timeoutMs);
  if (timer.unref) timer.unref();
  const onData = (d) => {
    buf += d.toString('latin1');
    if (buf.length > MAX_IMAP_BUFFER) { finish(new Error('IMAP greeting is too large.')); return; }
    const i = buf.indexOf('\r\n');
    if (i >= 0) finish(null, buf.slice(0, i));
  };
  const onErr = (e) => finish(e);
  const onClose = () => finish(new Error('The IMAP server closed the connection.'));
  function finish(err, line) {
    clearTimeout(timer);
    socket.off('data', onData); socket.off('error', onErr); socket.off('close', onClose);
    if (err) reject(err); else resolve(line);
  }
  socket.on('data', onData);
  socket.once('error', onErr);
  socket.once('close', onClose);
});

const upgradeTls = async (socket, cfg) => {
  const secure = tls.connect({ socket, ...(net.isIP(cfg.host) ? {} : { servername: cfg.host }), ...tlsTrust.imapTlsOptions(cfg) });
  await once(secure, 'secureConnect');
  if (cfg.tlsFingerprint) {
    const got = tlsTrust.fingerprintOf(secure.getPeerCertificate());
    if (!got || got !== cfg.tlsFingerprint) {
      try { secure.destroy(); } catch { /* already gone */ }
      throw new Error('The IMAP certificate fingerprint does not match the pinned value.');
    }
  }
  return secure;
};

const connect = async (cfg) => {
  let socket;
  if (cfg.secure) {
    socket = tls.connect({ host: cfg.host, port: cfg.port, ...(net.isIP(cfg.host) ? {} : { servername: cfg.host }), ...tlsTrust.imapTlsOptions(cfg) });
    socket.setNoDelay(true);
    await once(socket, 'secureConnect');
    if (cfg.tlsFingerprint) {
      const got = tlsTrust.fingerprintOf(socket.getPeerCertificate());
      if (!got || got !== cfg.tlsFingerprint) {
        try { socket.destroy(); } catch { /* already gone */ }
        throw new Error('The IMAP certificate fingerprint does not match the pinned value.');
      }
    }
    return new ImapClient(socket);
  }

  socket = net.connect({ host: cfg.host, port: cfg.port });
  socket.setNoDelay(true);
  await once(socket, 'connect');
  // A loopback test server may speak plain IMAP; only a configured STARTTLS connection upgrades.
  if (!cfg.starttls) return new ImapClient(socket);
  await readPlainLine(socket);   // greeting
  socket.write('A0 STARTTLS\r\n');
  const reply = await readPlainLine(socket);
  if (!/^A0 OK\b/i.test(reply)) {
    try { socket.destroy(); } catch { /* already gone */ }
    throw new Error('The IMAP server rejected STARTTLS.');
  }
  const upgraded = await upgradeTls(socket, cfg);
  upgraded.setNoDelay(true);
  return new ImapClient(upgraded);
};

const pull = async (record, ctx = {}) => {
  const cfg = validate(record.config || {});
  const boxes = cfg.mailboxes || [cfg.mailbox];
  const maxDocs = Math.min(2000, cfg.maxMessages * boxes.length);
  let client;
  try {
    client = await connect(cfg);
    await client.login(cfg);
    const st = ctx.state || await state.loadState(ctx.dataDir, ctx.workspaceId, record.id, 'imap');
    const oldCursor = st.cursor || {};
    const oldBoxes = oldCursor.boxes && typeof oldCursor.boxes === 'object' ? oldCursor.boxes : {};

    const nextItems = {};
    for (const [key, item] of Object.entries(st.items || {})) {
      if (boxes.some(b => key.startsWith(b + '\u0000'))) nextItems[key] = item;
    }
    const textByKey = new Map();
    const cursorBoxes = {};
    let total = 0, readErrors = 0, capped = false, budgetHit = false;

    for (const mailbox of boxes) {
      if (budgetHit || (ctx.signal && ctx.signal.aborted)) break;
      const { uidValidity } = await client.select({ ...cfg, mailbox });
      const prev = oldBoxes[mailbox] || (oldCursor.mailbox === mailbox ? oldCursor : {});
      const sameMailbox = prev.uidValidity && uidValidity && prev.uidValidity === uidValidity;
      const lastUid = sameMailbox && Number.isFinite(prev.lastUid) ? prev.lastUid : 0;
      const lastFullAt = Number(prev.lastFullAt) || 0;
      const needFull = !sameMailbox || !lastUid || Date.now() - lastFullAt > 7 * 24 * 60 * 60 * 1000;
      let uids = needFull
        ? (await client.searchAll()).sort((a, b) => a - b).slice(-cfg.maxMessages)
        : (await client.searchSince(lastUid + 1)).sort((a, b) => a - b).slice(-cfg.maxMessages);
      if (uids.length >= cfg.maxMessages) capped = true;
      const deleted = new Set(await client.searchDeleted().catch(() => []));

      if (needFull) {
        const prefix = mailbox + '\u0000';
        for (const key of Object.keys(nextItems)) if (key.startsWith(prefix)) delete nextItems[key];
      }

      let minFailed = null, newLastUid = lastUid;
      for (let i = 0; i < uids.length; i++) {
        if (ctx.signal && ctx.signal.aborted) break;
        const uid = uids[i];
        const key = `${mailbox}\u0000${uidValidity || 'uv'}:${uid}`;
        if (deleted.has(uid)) { delete nextItems[key]; continue; }
        const cached = needFull ? null : (nextItems[key] || st.items[key]);
        let text = '', fileName = '';
        if (cached && cached.file) {
          text = await state.readCachedDoc(ctx.dataDir, ctx.workspaceId, record.id, cached.file);
          fileName = cached.file;
        }
        if (!text) {
          try {
            const msg = await client.fetch(uid);
            if (!msg) throw new Error('Message body was not returned.');
            const raw = Buffer.concat([msg.header, CRLF, msg.text]);
            const email = parse.parseEmail(raw);
            const doc = parse.emailToDocument(email, `message-${uid}`);
            text = doc.text;
            fileName = state.docNameFor(key, doc.title) + '.txt';
          } catch {
            readErrors++;
            if (minFailed == null) minFailed = uid;
            continue;
          }
        }
        if (!text || !text.trim()) continue;
        if (total + text.length > cfg.maxTotalBytes) { budgetHit = true; break; }
        total += text.length;
        nextItems[key] = { file: fileName, etag: '', mtime: '', size: 0, hash: parse.hash(text) };
        textByKey.set(key, text);
        if (uid > newLastUid) newLastUid = uid;
        if (ctx.onProgress && (i % 5 === 0 || i === uids.length - 1)) ctx.onProgress({ phase: 'pull', done: i + 1, total: uids.length });
      }
      if (minFailed != null) newLastUid = needFull ? Math.max(0, minFailed - 1) : Math.min(newLastUid, minFailed - 1);
      cursorBoxes[mailbox] = {
        uidValidity: uidValidity || '',
        lastUid: newLastUid,
        lastFullAt: minFailed == null ? Date.now() : lastFullAt,
      };
    }

    // Keep each mailbox to its own newest maxMessages, then serve the newest maxDocs.
    const keyUid = (k) => Number(String(k).split(':').pop()) || 0;
    const keyBox = (k) => String(k).split('\u0000')[0];
    const byBox = new Map();
    for (const key of Object.keys(nextItems)) {
      const b = keyBox(key);
      if (!byBox.has(b)) byBox.set(b, []);
      byBox.get(b).push(key);
    }
    const kept = new Set();
    for (const list of byBox.values()) {
      list.sort((a, b) => keyUid(a) - keyUid(b));
      for (const key of list.slice(-cfg.maxMessages)) kept.add(key);
    }
    const ordered = [...kept].sort((a, b) => keyBox(a).localeCompare(keyBox(b)) || keyUid(a) - keyUid(b)).slice(-maxDocs);
    const trimmed = {};
    const docs = [];
    for (const key of ordered) {
      trimmed[key] = nextItems[key];
      let text = textByKey.get(key);
      if (text == null) text = await state.readCachedDoc(ctx.dataDir, ctx.workspaceId, record.id, nextItems[key].file);
      if (!text) continue;
      docs.push({ name: nextItems[key].file.replace(/\.txt$/, ''), text: text.slice(0, parse.MAX_TEXT) });
    }

    const cursor = { boxes: cursorBoxes, at: Date.now() };
    await state.saveState(ctx.dataDir, ctx.workspaceId, record.id, { version: 1, type: 'imap', items: trimmed, cursor });
    await client.logout();
    return { docs, readErrors, capped };
  } finally {
    if (client) client.close();
  }
};

const mailboxes = async (record) => {
  const cfg = validate(record.config || {});
  let client;
  try {
    client = await connect(cfg);
    await client.login(cfg);
    const list = await client.listMailboxes();
    await client.logout();
    return { ok: true, mailboxes: list };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 200) };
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

module.exports = { validate, pull, test, mailboxes, connect, quote, ImapClient, DEFAULTS };
