'use strict';
// Connectors control plane — UI-only (not reachable with an API key, like the other
// control routes). Manage MCP ingestion connectors for the active workspace and
// trigger syncs.

const express = require('express');
const router = express.Router();
const cfg = require('../config');
const state = require('../state');
const connectors = require('../mcp/connectors');

// Serialize syncs: each spawns an MCP server and indexes, so running several at
// once would hammer the machine. concurrency 1 runs them one at a time; the HTTP
// call still returns when its own sync finishes.
const syncQueue = require('../connectors/syncqueue');

// Never send a stored secret (e.g. a GitHub token) back to the browser — replace it
// with a boolean flag, exactly as the settings panel does for provider API keys. The
// token stays on disk in the workspace settings; the UI only needs to know it's set.
const redactConnector = (c) => {
  if (!c.config) return c;
  const { token, password, accessToken, ...rest } = c.config;
  if (token === undefined && password === undefined && accessToken === undefined) return c;
  return { ...c, config: { ...rest, ...(token !== undefined ? { hasToken: !!token } : {}), ...(password !== undefined ? { hasPassword: !!password } : {}), ...(accessToken !== undefined ? { hasAccessToken: !!accessToken } : {}) } };
};

// List connectors for the active workspace.
router.get('/', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const list = connectors.listConnectors(cfg.DATA_DIR, state.workspaceId)
      .map(c => ({ ...c, typeLabel: connectors.TYPE_LABELS[c.type] || c.type }))
      .map(redactConnector);
    res.json({ connectors: list, types: connectors.typeList(), schedule: connectors.connectorSchedule.clientOptions(), auth: connectors.authOptions() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// List mailboxes for an IMAP config before it is saved. The password is used only
// for this request and is never echoed back.
router.post('/mailboxes', async (req, res) => {
  try {
    const cfg = (req.body && req.body.config) || {};
    const r = await require('../connectors/imap').mailboxes({ type: 'imap', config: cfg });
    res.status(r.ok ? 200 : 502).json(r);
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

// Add a connector: { type, name, config }.
router.post('/', (req, res) => {
  try {
    const { type, name, config } = req.body || {};
    const record = connectors.addConnector(cfg.DATA_DIR, state.workspaceId, { type, name, config });
    require('../ops/audit').audit(req, 'connector.add', state.workspaceId, `type=${type} name="${name || ''}"`);
    // Redact the token on the way back too (the UI only needs to know it's set), matching the GET list —
    // so the secret is never echoed into a response or any response logging.
    res.json(redactConnector(record));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Update a connector's name and/or config. A blank password keeps the stored one.
router.patch('/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await connectors.updateConnector(cfg.DATA_DIR, state.workspaceId, req.params.id, body);
    if (!result.ok) return res.status(400).json({ error: result.error });
    require('../ops/audit').audit(req, 'connector.update', req.params.id, `name="${(body.name || '').slice(0, 80)}"`);
    res.json(redactConnector(result.record));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Remove a connector. ?deleteDocs=true also removes the ingested copies (never the
// source folder).
router.delete('/:id', async (req, res) => {
  try {
    const deleteDocs = req.query.deleteDocs === 'true';
    const ok = await connectors.removeConnector(cfg.DATA_DIR, state.workspaceId, req.params.id, deleteDocs);
    require('../ops/audit').audit(req, 'connector.remove', req.params.id, `deleteDocs=${deleteDocs}`);
    res.json({ ok });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Sync a connector now (spawns its MCP server, pulls docs, indexes). Can be slow.
router.post('/:id/sync', async (req, res) => {
  try {
    const allowMassDelete = (req.body && req.body.allowMassDelete === true) || req.query.allowMassDelete === 'true';
    const result = await syncQueue.run(
      `${state.workspaceId}:${req.params.id}`,
      (signal) => connectors.syncConnector(cfg.DATA_DIR, state.workspaceId, req.params.id, { allowMassDelete, signal }),
    );
    require('../ops/audit').audit(req, 'connector.sync', req.params.id, result && result.ok ? `synced ${result.count ?? '?'} docs` : `failed: ${(result && result.error) || 'unknown'}`);
    res.status(result.ok ? 200 : 502).json(result);
  } catch (e) {
    if (e && e.canceled) return res.json({ ok: false, canceled: true, error: 'Sync canceled — the previous documents were kept.' });
    res.status(500).json({ error: e.message });
  }
});

// Cancel a queued or running manual/scheduled sync. A running native sync aborts its
// network/read loop before the atomic document replacement.
router.post('/:id/cancel', (req, res) => {
  const cancelled = syncQueue.cancel(`${state.workspaceId}:${req.params.id}`);
  res.json({ ok: true, cancelled });
});

// Test a connector (connect + list tools, no sync). Verifies it works.
router.post('/:id/test', async (req, res) => {
  try {
    const result = await connectors.testConnector(cfg.DATA_DIR, state.workspaceId, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
