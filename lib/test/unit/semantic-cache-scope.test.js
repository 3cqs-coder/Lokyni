'use strict';
// A cached answer may be replayed only when nothing per-turn changes which documents answer the
// question. Saved scopes, metadata filters, history mode, and outcome down-weighting are hard
// constraints that the cache signature cannot represent, so such turns must bypass the cache.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const { cacheableTurn } = require(path.join(ROOT, 'lib', 'cache', 'semanticcache'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

try {
  eq(cacheableTurn({}), true, 'a plain document question is cacheable');
  eq(cacheableTurn({ scopeDocIds: [], filters: {}, downweight: new Map() }), true, 'empty constraints are not constraints');
  eq(cacheableTurn({ web: true }), false, 'a web answer is never cached');
  eq(cacheableTurn({ deep: true }), false, 'deep research is never cached');
  eq(cacheableTurn({ selectedDocIds: ['a'] }), false, 'a focused selection bypasses the cache');
  eq(cacheableTurn({ fullContextDocIds: ['a'] }), false, 'full-context turns bypass the cache');
  eq(cacheableTurn({ attachments: ['a'] }), false, 'attachments bypass the cache');
  eq(cacheableTurn({ startDate: '2026-01-01' }), false, 'a date filter bypasses the cache');
  eq(cacheableTurn({ scopeDocIds: ['a', 'b'] }), false, 'a saved document scope bypasses the cache');
  eq(cacheableTurn({ filters: { docTypes: ['invoice'] } }), false, 'metadata filters bypass the cache');
  eq(cacheableTurn({ history: true }), false, 'an explicit history turn bypasses the cache');
  eq(cacheableTurn({ downweight: new Map([['doc-a', 0.5]]) }), false, 'outcome down-weighting bypasses the cache');

  console.log(`\nALL SEMANTIC-CACHE-SCOPE UNIT TESTS PASSED (${checks} checks)`);
} catch (e) {
  console.error('\n✗ SEMANTIC-CACHE-SCOPE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
