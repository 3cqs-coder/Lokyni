'use strict';
// One process-wide queue for connector syncs, plus the active AbortControllers. Manual
// Sync and the background scheduler share this queue, so a large WebDAV/IMAP pull
// never overlaps another one. Cancelling a queued sync removes it; cancelling a running
// sync aborts the native network/read loop and leaves the previous copies intact.

const queue = require('../util/queue').create({ concurrency: 1 });
const active = new Map();   // key -> AbortController

const run = (key, fn) => {
  const ac = new AbortController();
  active.set(key, ac);
  return queue.enqueue(() => fn(ac.signal), key).finally(() => {
    if (active.get(key) === ac) active.delete(key);
  });
};

const cancel = (key) => {
  const ac = active.get(key);
  if (ac) ac.abort();
  queue.cancel(key);
  return !!ac;
};

const isActive = (key) => active.has(key);

module.exports = { run, cancel, isActive, pending: queue.pending, queued: queue.queued, running: queue.running };
