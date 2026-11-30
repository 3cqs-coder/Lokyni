'use strict';
// Background connector sync. Runs on the primary only, one sync at a time through the
// shared queue. A schedule is off by default; enabling it is an explicit per-connector
// choice. A due marker is written BEFORE the sync starts, so a crash or a slow run
// cannot make the same connector fire repeatedly on the next tick.
//
// Failures back off with a cap (see schedule.js). A sync that needs a destructive
// mass-deletion confirmation disables its own schedule and leaves the decision to the
// user. Three consecutive failures post one inbox notice.

const cfg = require('../config');
const wsm = require('../storage/workspaces');
const connectors = require('../mcp/connectors');
const schedule = require('./schedule');
const queue = require('./syncqueue');

const TICK_MS = 60 * 1000;
const MAX_PER_SWEEP = 5;
let timer = null;
let initialTimer = null;
let sweeping = false;
const running = new Set();

const patch = (wsId, id, fn) => connectors.setScheduleState(cfg.DATA_DIR, wsId, id, fn);

const notifyFailure = (wsId, rec, error) => {
  try {
    require('../notify/automations').inboxAdd(wsId, { id: 'connector-' + rec.id, name: rec.name }, {
      title: `Connector needs attention: ${rec.name}`,
      body: `${error || 'The last sync failed.'} Open Settings → Connectors to test or edit it.`,
    });
  } catch { /* inbox is best-effort */ }
};

const runOne = async (wsId, rec) => {
  const key = wsId + ':' + rec.id;
  if (running.has(key)) return;
  running.add(key);
  const now = Date.now();
  try {
    // Reserve this window before starting. A long sync that crosses the next interval
    // then waits for the following tick instead of stacking up.
    patch(wsId, rec.id, s => ({ ...s, lastAttempt: now, nextAt: now + s.intervalMinutes * 60 * 1000, lastError: '' }));
    const result = await queue.run(
      key,
      (signal) => connectors.syncConnector(cfg.DATA_DIR, wsId, rec.id, { signal }),
    );
    if (result && result.ok) {
      patch(wsId, rec.id, s => schedule.nextAfterSuccess(s, Date.now()));
    } else if (result && result.canceled) {
      // A user-requested cancel is not a failure: keep the interval and clear any error.
      patch(wsId, rec.id, s => ({ ...s, nextAt: Date.now() + s.intervalMinutes * 60 * 1000, lastError: '' }));
    } else if (result && result.massDelete) {
      patch(wsId, rec.id, s => ({ ...s, enabled: false, nextAt: 0, lastError: result.error || 'Confirmation required for a large removal.' }));
    } else {
      let failures = 0;
      const next = patch(wsId, rec.id, s => {
        const n = schedule.nextAfterFailure(s, Date.now());
        failures = n.failures;
        return { ...n, lastError: (result && result.error) || 'Sync failed.' };
      });
      if (failures === 3) notifyFailure(wsId, rec, next && next.lastError);
    }
  } catch (e) {
    if (e && e.canceled) {
      patch(wsId, rec.id, s => ({ ...s, nextAt: Date.now() + s.intervalMinutes * 60 * 1000, lastError: '' }));
    } else {
      let failures = 0;
      const next = patch(wsId, rec.id, s => {
        const n = schedule.nextAfterFailure(s, Date.now());
        failures = n.failures;
        return { ...n, lastError: e.message || 'Sync failed.' };
      });
      if (failures === 3) notifyFailure(wsId, rec, next && next.lastError);
    }
  } finally {
    running.delete(key);
  }
};

const sweep = async () => {
  if (sweeping) return;
  let replica = false;
  try { replica = require('../ops/cluster').isReplica(); } catch { /* single node */ }
  if (replica) return;
  sweeping = true;
  try {
    const now = Date.now();
    let started = 0;
    for (const ws of wsm.loadRegistry(cfg.DATA_DIR)) {
      if (started >= MAX_PER_SWEEP) break;
      for (const rec of connectors.listConnectors(cfg.DATA_DIR, ws.id)) {
        if (started >= MAX_PER_SWEEP) break;
        if (!rec.schedule || !rec.schedule.enabled) continue;
        if (!schedule.isDue(rec.schedule, now)) continue;
        if (running.has(ws.id + ':' + rec.id)) continue;
        started++;
        runOne(ws.id, rec).catch(() => {});
      }
    }
  } catch { /* one bad workspace must not stop the sweep */ } finally {
    sweeping = false;
  }
};

const start = () => {
  if (timer) return;
  // Delay the first sweep so boot and warm start finish first.
  initialTimer = setTimeout(() => { initialTimer = null; sweep(); }, 30 * 1000);
  if (initialTimer.unref) initialTimer.unref();
  timer = setInterval(() => { sweep(); }, TICK_MS);
  if (timer.unref) timer.unref();
};

const stopAll = () => {
  if (timer) { clearInterval(timer); timer = null; }
  if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
};

module.exports = { start, stopAll, sweep, __test: { runOne, MAX_PER_SWEEP } };
