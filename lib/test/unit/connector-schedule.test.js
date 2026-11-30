'use strict';
// Guards connector schedule normalization, due checks, and bounded retry/backoff.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const s = require(path.join(ROOT, 'lib', 'connectors', 'schedule'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

try {
  const off = s.normalize(null);
  eq(off.enabled, false, 'a connector starts with automatic sync off');
  eq(off.intervalMinutes, s.DEFAULT_MINUTES, 'the default interval is shared');
  ok(!s.isDue(off, 1e12), 'an off schedule is never due');

  eq(s.normalize({ enabled: true, intervalMinutes: 1 }).intervalMinutes, s.MIN_MINUTES, 'the minimum interval is enforced');
  eq(s.normalize({ enabled: true, intervalMinutes: 999999 }).intervalMinutes, s.MAX_MINUTES, 'the maximum interval is enforced');
  ok(s.isDue({ enabled: true, intervalMinutes: 60, nextAt: 1000 }, 2000), 'an elapsed nextAt is due');
  ok(!s.isDue({ enabled: true, intervalMinutes: 60, nextAt: 5000 }, 2000), 'a future nextAt is not due');

  const now = 1_000_000;
  const failed = s.nextAfterFailure({ enabled: true, intervalMinutes: 60, failures: 0, nextAt: 0 }, now);
  eq(failed.failures, 1, 'a failure increments the counter');
  ok(failed.nextAt > now, 'a failure schedules a retry');
  const many = s.nextAfterFailure({ enabled: true, intervalMinutes: 60, failures: 99, nextAt: 0 }, now);
  ok(many.failures <= 8, 'the failure counter is bounded');
  ok(many.nextAt - now <= 6 * 60 * 60 * 1000, 'retry backoff is capped at six hours');

  const okRun = s.nextAfterSuccess({ enabled: true, intervalMinutes: 15, failures: 4, lastError: 'x' }, now);
  eq(okRun.failures, 0, 'success clears failures');
  eq(okRun.lastError, '', 'success clears the last error');
  eq(okRun.nextAt, now + 15 * 60 * 1000, 'success schedules the next interval');

  const client = s.clientOptions();
  ok(client.options.length >= 5 && client.options.every(o => o.minutes >= s.MIN_MINUTES && o.minutes <= s.MAX_MINUTES), 'the client receives bounded interval options');
  ok(client.options.every(o => typeof o.label === 'string' && o.label), 'every interval has a label');

  console.log(`\nALL CONNECTOR-SCHEDULE UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ CONNECTOR-SCHEDULE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
