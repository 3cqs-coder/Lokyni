'use strict';
// ONE definition of connector authentication modes. The validators, the connector API,
// and the Settings form all read this list, so a mode cannot exist in one place and be
// missing in another. Adding a mode means adding it here and teaching the transport.
//
// There is deliberately no "insecure" or "skip verification" mode: a connection either
// authenticates or it does not.

const DAV_MODES = Object.freeze([
  Object.freeze({ id: 'basic', label: 'Basic' }),
  Object.freeze({ id: 'digest', label: 'Digest' }),
  Object.freeze({ id: 'bearer', label: 'Bearer token' }),
]);

const IMAP_MODES = Object.freeze([
  Object.freeze({ id: 'password', label: 'Password / app password' }),
  Object.freeze({ id: 'oauth', label: 'OAuth access token' }),
]);

const DAV_IDS = DAV_MODES.map(m => m.id);
const IMAP_IDS = IMAP_MODES.map(m => m.id);

// Unknown or missing values fall back to the historical default for that transport.
const davMode = (value) => (DAV_IDS.includes(value) ? value : 'basic');
const imapMode = (value) => (IMAP_IDS.includes(value) ? value : 'password');

// A detached copy for JSON responses; the page renders exactly these options.
const clientOptions = () => ({
  dav: DAV_MODES.map(m => ({ ...m })),
  imap: IMAP_MODES.map(m => ({ ...m })),
});

module.exports = { DAV_MODES, IMAP_MODES, davMode, imapMode, clientOptions };
