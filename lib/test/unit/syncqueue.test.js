'use strict';
// Guards the shared connector-sync queue: one sync at a time, a waiting sync can be
// canceled, and a running sync receives an abort signal. Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const queue = require(path.join(ROOT, 'lib', 'connectors', 'syncqueue'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };
const tick = () => new Promise(r => setImmediate(r));

(async () => {
  try {
    let releaseFirst;
    let secondRan = false;
    let firstSignal = null;

    const first = queue.run('ws:one', async (signal) => {
      firstSignal = signal;
      await new Promise(resolve => { releaseFirst = resolve; });
      return 'first';
    });

    const second = queue.run('ws:two', async () => {
      secondRan = true;
      return 'second';
    });

    await tick();
    eq(secondRan, false, 'a second sync waits while the first one runs');
    eq(queue.running(), 1, 'exactly one sync runs at a time');
    eq(queue.queued(), 1, 'the second sync is queued');

    eq(queue.cancel('ws:two'), true, 'a queued sync can be canceled');
    let canceled = false;
    try { await second; } catch (e) { canceled = e && e.canceled === true; }
    eq(canceled, true, 'a canceled sync rejects with a cancellation error');
    eq(secondRan, false, 'a canceled sync never starts');

    ok(firstSignal instanceof AbortSignal, 'a running sync receives an abort signal');
    eq(queue.isActive('ws:one'), true, 'a running sync is marked active');

    releaseFirst();
    eq(await first, 'first', 'the running sync finishes normally');
    await tick();
    eq(queue.isActive('ws:one'), false, 'the sync is no longer active after it finishes');
    eq(queue.pending(), 0, 'the queue drains');

    let abortSeen = false;
    const third = queue.run('ws:three', async (signal) => {
      await new Promise((resolve) => {
        signal.addEventListener('abort', () => { abortSeen = true; resolve(); }, { once: true });
      });
      return 'aborted';
    });
    await tick();
    eq(queue.cancel('ws:three'), true, 'a running sync can be asked to abort');
    eq(await third, 'aborted', 'the running sync observes the abort and stops');
    eq(abortSeen, true, 'the abort event reached the running sync');

    // A second sync queued for the same connector must not steal the running task's controller.
    let sameAborted = false;
    const sameRunning = queue.run('ws:same', (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { sameAborted = true; resolve('running'); }, { once: true });
    }));
    const sameQueued = queue.run('ws:same', async () => { throw new Error('queued task should not start'); });
    await tick();
    eq(queue.cancel('ws:same'), true, 'cancel reaches the running sync when another is queued for the same key');
    eq(await sameRunning, 'running', 'the running sync observes the abort');
    eq(sameAborted, true, 'the running controller was aborted, not the queued one');
    let sameQueuedCanceled = false;
    try { await sameQueued; } catch (e) { sameQueuedCanceled = e && e.canceled === true; }
    eq(sameQueuedCanceled, true, 'the queued duplicate is also removed');

    console.log(`\nALL SYNCQUEUE UNIT TESTS PASSED (${checks} checks)`);
    process.exit(0);
  } catch (e) {
    console.error('\n✗ SYNCQUEUE UNIT TEST FAILED:', e && e.message);
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
  }
})();
