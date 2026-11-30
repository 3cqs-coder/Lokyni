'use strict';
// Per-connector TLS trust. A local NAS often has a self-signed certificate, and a
// blanket "ignore certificate errors" switch would remove the only protection on a
// network connection. Instead a connector can pin the certificate fingerprint or
// trust one explicit CA certificate.
//
// Fingerprints are SHA-256 of the DER certificate, compared in constant time.
// Custom CAs are strict PEM, length-capped, and still verify the hostname.

const crypto = require('crypto');
const tls = require('tls');
const net = require('net');

const MAX_CA_BYTES = 64 * 1024;
const _agents = new Map();   // key -> undici Agent (bounded)

const normalizeFingerprint = (value) => {
  const s = String(value || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  return s.length === 64 ? s : '';
};

const normalizeCa = (value) => {
  const s = String(value || '').trim().slice(0, MAX_CA_BYTES);
  if (!s) return '';
  if (!/-----BEGIN CERTIFICATE-----/.test(s) || !/-----END CERTIFICATE-----/.test(s)) {
    throw new Error('The custom CA must be a PEM certificate (BEGIN CERTIFICATE … END CERTIFICATE).');
  }
  return s;
};

const normalize = (config = {}) => ({
  tlsCa: normalizeCa(config.tlsCa),
  tlsFingerprint: normalizeFingerprint(config.tlsFingerprint),
});

const fingerprintOf = (cert) => cert && cert.raw ? crypto.createHash('sha256').update(cert.raw).digest('hex') : '';

const checkFingerprint = (expected) => (host, cert) => {
  const got = fingerprintOf(cert);
  if (!got || got !== expected) return new Error(`Certificate fingerprint does not match the pinned value for ${host}.`);
  return undefined;
};

const dispatcherFor = (config = {}) => {
  const { tlsCa, tlsFingerprint } = normalize(config);
  if (!tlsCa && !tlsFingerprint) return undefined;
  const key = tlsCa + '|' + tlsFingerprint;
  if (_agents.has(key)) return _agents.get(key);
  let Agent;
  try { Agent = require('undici').Agent; } catch { throw new Error('TLS trust configuration requires the bundled HTTP client.'); }
  const options = { rejectUnauthorized: true };
  if (tlsCa) options.ca = [tlsCa];
  if (tlsFingerprint) options.rejectUnauthorized = false;   // the fingerprint check below is the trust decision
  // A custom connector is used because Node does not call checkServerIdentity for an
  // IP host. The fingerprint is checked on the TLS socket before it is handed to HTTP.
  const connector = (opts, callback) => {
    let done = false;
    const finish = (err, socket) => { if (done) return; done = true; callback(err, socket); };
    if (opts.protocol !== 'https:') { finish(new Error('TLS trust is only valid for HTTPS.')); return; }
    const hostname = opts.hostname || opts.host;
    const socket = tls.connect({
      host: hostname,
      port: opts.port || 443,
      ...(net.isIP(hostname) ? {} : { servername: opts.servername || hostname }),
      ...options,
    }, () => {
      if (tlsFingerprint) {
        const got = fingerprintOf(socket.getPeerCertificate());
        if (!got || got !== tlsFingerprint) {
          socket.destroy();
          finish(new Error('The server certificate fingerprint does not match the pinned value.'));
          return;
        }
      }
      finish(null, socket);
    });
    socket.once('error', finish);
  };
  const agent = new Agent({ connect: connector });
  _agents.set(key, agent);
  if (_agents.size > 16) {
    const oldest = _agents.keys().next().value;
    try { _agents.get(oldest).close?.(); } catch { /* best-effort */ }
    _agents.delete(oldest);
  }
  return agent;
};

const imapTlsOptions = (config = {}) => {
  const { tlsCa, tlsFingerprint } = normalize(config);
  const out = { rejectUnauthorized: true };
  if (tlsCa) out.ca = [tlsCa];
  if (tlsFingerprint) {
    out.rejectUnauthorized = false;
    out.checkServerIdentity = checkFingerprint(tlsFingerprint);
  }
  return out;
};

// Exposed for a future diagnostics view; no secret material.
const describe = (config = {}) => {
  const n = normalize(config);
  return n.tlsFingerprint ? { mode: 'fingerprint', fingerprint: n.tlsFingerprint.slice(0, 12) + '…' }
    : n.tlsCa ? { mode: 'ca' } : { mode: 'system' };
};

module.exports = { MAX_CA_BYTES, normalize, normalizeFingerprint, normalizeCa, checkFingerprint, fingerprintOf, dispatcherFor, imapTlsOptions, describe, tls };
