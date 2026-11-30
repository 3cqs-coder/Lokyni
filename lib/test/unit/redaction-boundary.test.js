'use strict';
// Guards the single prompt-boundary redaction rule. Every grounded surface passes its
// context through buildMessages, so an attachment, web page, summary, or synthesis
// cannot bypass the guard by using a different assembly path.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const { buildMessages } = require(path.join(ROOT, 'lib', 'ai', 'llm'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };

try {
  const prompt = buildMessages(
    '[Northstar invoice]\nContact avery.quill@northstar.example or +1 (415) 555-0132. Total 1,234.56.',
    [], 'What is the total?', '',
  );
  const userTurn = [...prompt].reverse().find(m => m.role === 'user');
  ok(userTurn && userTurn.content.includes('[hidden:email]'), 'an email is redacted at the prompt boundary');
  ok(userTurn && userTurn.content.includes('[hidden:phone]'), 'a phone number is redacted at the prompt boundary');
  ok(userTurn && !userTurn.content.includes('avery.quill@'), 'no raw email reaches the prompt');
  ok(userTurn && userTurn.content.includes('1,234.56'), 'ordinary amounts are left intact');

  const web = buildMessages('[Search result]\nReach billing@northstar.example for details.', [], 'contact?', '', { isWeb: true });
  const webTurn = [...web].reverse().find(m => m.role === 'user');
  ok(webTurn && webTurn.content.includes('[hidden:email]'), 'web context is redacted by the same boundary');

  const summary = buildMessages('[Resume]\nCall +1 (415) 555-0132.', [], 'Summarize this document.', '');
  const summaryTurn = [...summary].reverse().find(m => m.role === 'user');
  ok(summaryTurn && summaryTurn.content.includes('[hidden:phone]'), 'a summary request is redacted by the same boundary');

  const historical = buildMessages(
    '[Report]\nNo contact details here.',
    [
      { role: 'user', content: 'My address is avery.quill@northstar.example' },
      { role: 'assistant', content: 'I noted avery.quill@northstar.example' },
    ],
    'And the total?',
    'The user shared avery.quill@northstar.example.',
  );
  const joined = JSON.stringify(historical);
  ok(!joined.includes('avery.quill@'), 'prior turns and the rolling summary are redacted too');
  ok((joined.match(/\[hidden:email\]/g) || []).length >= 3, 'each model-bound string uses the same neutral token');

  const searchSrc = require('fs').readFileSync(path.join(ROOT, 'lib', 'retrieval', 'search.js'), 'utf8');
  ok(!/sensitiveMod\.redact\(r\.content\)/.test(searchSrc), 'retrieval does not carry a second, divergent prompt-redaction path');

  console.log(`\nALL REDACTION-BOUNDARY UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ REDACTION-BOUNDARY UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
