'use strict';
// Date-range filtering for the composer. A filter is a calendar-day range from <input type=date>, so the
// ends are inclusive and time-of-day never decides the match. This guards two past failures: an end date
// of 2026-03-31 excluded a document timestamped 2026-03-31T18:30Z, and a start date of 2026-01-01 excluded
// a document at 2026-01-01T00:30+02:00. Undated documents stay searchable. Run: `npm run test:unit`.

const path = require('path');
const assert = require('assert');

const PROJECT = path.resolve(__dirname, '..', '..', '..');
const { checkDate } = require(path.join(PROJECT, 'lib', 'retrieval', 'keywords'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };

try {
  ok(checkDate('2026-03-31T18:30:00Z', null, '2026-03-31'), 'the end date includes the whole end day');
  ok(checkDate('2026-01-01T00:30:00+02:00', '2026-01-01', null), 'the start date includes the whole start day in the document\'s own offset');
  ok(checkDate('2019-06-01', '2019-01-01', '2019-12-31'), 'a metadata calendar date inside the range matches');
  ok(!checkDate('2019-06-01', '2024-01-01', '2024-12-31'), 'a metadata date outside the range does not match');
  ok(checkDate('2026-01-01T00:00:00Z', '2026-01-01', '2026-01-01'), 'a single-day range includes that day at both ends');
  ok(!checkDate('2026-01-02T00:00:00Z', '2026-01-01', '2026-01-01'), 'a single-day range excludes the next day');
  ok(checkDate(null, '2026-01-01', '2026-12-31'), 'an undated document is not dropped by a date filter');
  ok(checkDate(undefined, '2026-01-01', null), 'a missing date is not dropped by a date filter');
  ok(checkDate('2026-01-01', null, null), 'no range matches anything');
  ok(!checkDate('2026-05-01', '2026-06-01', '2026-01-01'), 'an inverted range matches nothing');

  console.log(`\nALL DATE-FILTER UNIT TESTS PASSED (${checks} checks)`);
} catch (e) {
  console.error('\n✗ DATE-FILTER UNIT TEST FAILED:', e.message);
  process.exitCode = 1;
}
