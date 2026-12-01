'use strict';
// Express decodes query values once. The path helper must return that value untouched: decoding a
// second time breaks literal '%' names and can retarget a different file. Run: `npm run test:unit`.

const assert = require('assert');
const http = require('http');
const express = require('express');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const { pathParam } = require(path.join(ROOT, 'lib', 'routes', 'path-param'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

(async () => {
  const app = express();
  app.get('/probe', (req, res) => res.json({ value: pathParam(req) }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const literalPercent = '/data/docs/100% done.md';
    const r1 = await fetch(`${base}/probe?path=${encodeURIComponent(literalPercent)}`);
    eq((await r1.json()).value, literalPercent, 'a literal % survives one decoded query value');

    const literalEscape = '/data/docs/report%201.pdf';
    const r2 = await fetch(`${base}/probe?path=${encodeURIComponent(literalEscape)}`);
    eq((await r2.json()).value, literalEscape, 'a literal %xx is not decoded into a different name');

    const r3 = await fetch(`${base}/probe?path=${encodeURIComponent('Northstar notes.md')}`);
    eq((await r3.json()).value, 'Northstar notes.md', 'an ordinary path arrives unchanged');

    const r4 = await fetch(`${base}/probe?path=a&path=b`);
    eq((await r4.json()).value, '', 'a repeated path parameter is rejected rather than guessed');

    eq(pathParam({ query: {} }), '', 'a missing path is empty');
    eq(pathParam({}), '', 'a query-less request is empty');

    console.log(`\nALL PATH-PARAM UNIT TESTS PASSED (${checks} checks)`);
  } finally {
    await new Promise(r => server.close(r));
  }
})().catch((e) => {
  console.error('\n✗ PATH-PARAM UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
