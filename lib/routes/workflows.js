'use strict';
// Human-approved workflow control plane. A proposal is prepared, reviewed, and only
// then applied. The routes are UI control-plane routes (same-origin session auth),
// not the API-key data plane.

const { Router } = require('express');
const authmw = require('../auth/authmiddleware');
const resolveWsId = require('./ws-target');
const indexFor = require('./index-target');
const proposals = require('../workflows/proposals');

const router = Router();
const docRead = authmw.requireCapability('doc.read', { workspace: resolveWsId });
const docWrite = authmw.requireCapability('doc.write', { workspace: resolveWsId });

router.get('/schema', docRead, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, schema: proposals.clientSchema() });
});

router.get('/proposals', docRead, (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const all = proposals.list(resolveWsId(req));
    res.json({ ok: true, proposals: status ? all.filter(p => p.status === status) : all });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/proposals', docWrite, async (req, res) => {
  try {
    const wsId = resolveWsId(req);
    const body = req.body || {};
    if (typeof body.docId === 'string' && /^[a-f0-9]{64}$/.test(body.docId)) {
      const loaded = await indexFor(wsId);
      if (loaded.status === 'warming') return res.status(202).json({ ok: false, error: 'This workspace is still being prepared. Retry shortly.' });
      const entry = loaded.idx.parentMap.get(body.docId);
      if (!entry) return res.status(404).json({ ok: false, error: 'No such indexed document.' });
      body.docName = body.docName || require('path').basename(String(entry.metadata?.source || ''));
    }
    const r = proposals.create(wsId, { ...body, actor: req });
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    res.json({ ok: true, proposal: r.proposal, proposals: r.proposals });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Prepare suggestions for documents that have no user metadata. This never applies
// anything; it only fills the review queue.
router.post('/proposals/scan', docWrite, async (req, res) => {
  try {
    const wsId = resolveWsId(req);
    const loaded = await indexFor(wsId);
    if (loaded.status === 'warming') return res.status(202).json({ ok: false, error: 'This workspace is still being prepared. Retry shortly.' });
    const r = proposals.scan(wsId, loaded.idx, { maxDocs: 40 });
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    res.json(r);
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/proposals/:id/approve', docWrite, (req, res) => {
  try {
    const r = proposals.decide(resolveWsId(req), req.params.id, 'approve', req);
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    res.json({ ok: true, proposal: r.proposal, proposals: r.proposals });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/proposals/:id/reject', docWrite, (req, res) => {
  try {
    const r = proposals.decide(resolveWsId(req), req.params.id, 'reject', req);
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    res.json({ ok: true, proposal: r.proposal, proposals: r.proposals });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

module.exports = router;
