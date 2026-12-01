'use strict';
// One process-wide queue for connector syncs, plus the active AbortControllers. Manual
// Sync and the background scheduler share this queue, so a large WebDAV/IMAP pull
// never overlaps another one. Cancelling a queued sync removes it; cancelling a running
// sync aborts the native network/read loop and leaves the previous copies intact.

const queue = require('../util/queue').create({ concurrency: 1 });
const active = new Map();   // key -> AbortController

const run = (key, fn) => {
  const ac = new AbortController();
  return queue.enqueue(() => {
    // Only the task that actually starts owns the key's abort controller. A second, queued sync
    // for the same connector must not overwrite the running one or Cancel would miss it.
    active.set(key, ac);
    return Promise.resolve().then(() => fn(ac.signal)).finally(() => {
      if (active.get(key) === ac) active.delete(key);
    });
  }, key);
};

const cancel = (key) => {
  let cancelled = false;
  const ac = active.get(key);
  if (ac) { ac.abort(); cancelled = true; }
  // Remove every waiting task for this key, not just the first.
  while (queue.cancel(key)) cancelled = true;
  return cancelled;
};

const isActive = (key) => active.has(key);

module.exports = { run, cancel, isActive, pending: queue.pending, queued: queue.queued, running: queue.running };
