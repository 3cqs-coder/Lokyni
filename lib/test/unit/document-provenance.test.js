'use strict';
// Guards the answer provenance record: stable shape, redaction, and no prompts.
// Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const p = require(path.join(ROOT, 'lib', 'documents', 'provenance'));

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.deepStrictEqual(a, b, msg); };

try {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  const record = p.buildAnswerRecord({
    query: 'What is the invoice total for Northstar?',
    answer: 'The total is 1,234.56. Contact avery.quill@northstar.example for details.',
    workspaceId: 'default',
    model: 'local-model',
    settings: { provider: 'ollama', model: 'local-model', temperature: 0.35, openaiApiKey: 'sk-secret', ollamaApiKey: 'nope' },
    sources: [
      {
        id: 'a'.repeat(64), source: 'Northstar Invoice.pdf', fileType: 'PDF', contentHash: 'hash',
        docType: 'invoice', documentDate: '2026-03-14', language: 'en', versionLabel: 'v2 · latest',
        passageStart: 10, passageEnd: 200, snippet: 'Contact avery.quill@northstar.example. Total 1,234.56.',
      },
      null,
    ],
    now,
  });
  eq(record.schema, 'lokyni.answer-record', 'the record identifies its schema');
  eq(record.version, p.EXPORT_VERSION, 'the record carries its version');
  eq(record.recordedAt, '2026-11-30T12:00:00.000Z', 'the timestamp is ISO');
  eq(record.workspace, 'default', 'the workspace is recorded');
  eq(record.sources.length, 1, 'malformed sources are dropped');
  eq(record.sources[0].docType, 'invoice', 'source metadata is carried');
  eq(record.sources[0].contentHash, 'hash', 'the content hash is carried');
  ok(record.answer.includes('[hidden:email]'), 'a sensitive value in the answer is redacted');
  ok(!record.answer.includes('avery.quill@'), 'no email value survives');
  ok(!record.sources[0].snippet.includes('avery.quill@'), 'a source snippet is redacted');
  ok(record.redacted, 'the record says it was redacted');
  ok(!('openaiApiKey' in record.settings) && !('ollamaApiKey' in record.settings), 'secret keys never enter the record');
  ok(!JSON.stringify(record).includes('chain'), 'no chain-of-thought field exists');
  ok(!JSON.stringify(record).includes('prompt'), 'no raw prompt is included');

  const deterministic = p.buildAnswerRecord({ query: 'q', answer: 'a', sources: [], now });
  const again = p.buildAnswerRecord({ query: 'q', answer: 'a', sources: [], now });
  eq(deterministic, again, 'an unchanged turn yields a stable record');
  eq(deterministic.sources, [], 'no sources is a valid record');
  eq(deterministic.question, 'q', 'the question is kept');

  console.log(`\nALL DOCUMENT-PROVENANCE UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-PROVENANCE UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
