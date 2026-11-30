'use strict';
// Native connector registry. These connectors talk directly to a protocol (WebDAV,
// CalDAV, IMAP) or a local Maildir. They reuse the existing connector registry,
// atomic replacement, indexing, progress, and UI; only the pull step differs.

const webdav = require('./webdav');
const caldav = require('./caldav');
const imap = require('./imap');
const maildir = require('./maildir');
const auth = require('./auth');

const TYPES = Object.freeze({
  webdav: { label: 'WebDAV folder', module: webdav, needsNetwork: true },
  caldav: { label: 'CalDAV calendar', module: caldav, needsNetwork: true },
  imap: { label: 'IMAP mailbox', module: imap, needsNetwork: true },
  maildir: { label: 'Local Maildir', module: maildir, needsNetwork: false },
});

const isNative = (type) => Object.prototype.hasOwnProperty.call(TYPES, type);

const validate = (type, config) => {
  const def = TYPES[type];
  if (!def) throw new Error(`Unknown native connector type: ${type}`);
  return def.module.validate(config || {});
};

const pull = async (record, ctx) => {
  const def = TYPES[record.type];
  if (!def) throw new Error(`Unknown native connector type: ${record.type}`);
  return def.module.pull(record, ctx);
};

const test = async (record) => {
  const def = TYPES[record.type];
  if (!def) return { ok: false, error: `Unknown native connector type: ${record.type}` };
  return def.module.test(record);
};

const summary = (record) => {
  const c = record.config || {};
  if (record.type === 'webdav' || record.type === 'caldav') {
    try { return `${new URL(c.url).host}${c.remotePath || c.calendarPath ? '/' + (c.remotePath || c.calendarPath) : ''}`; }
    catch { return c.url || ''; }
  }
  if (record.type === 'imap') return `${c.username || ''}@${c.host || ''}${c.mailbox ? '/' + c.mailbox : ''}`;
  if (record.type === 'maildir') return c.path || '';
  return record.type;
};

const clientTypes = () => Object.entries(TYPES).map(([id, t]) => ({ id, label: t.label, needsNetwork: t.needsNetwork }));

module.exports = { TYPES, isNative, validate, pull, test, summary, clientTypes, auth, authOptions: auth.clientOptions };
