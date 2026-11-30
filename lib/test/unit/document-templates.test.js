'use strict';
// Guards the small workspace template set: valid ids, schema-valid filters, and a
// projection that carries no functions. Run: `npm run test:unit`.

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const t = require(path.join(ROOT, 'lib', 'documents', 'templates'));
const schema = require(path.join(ROOT, 'lib', 'documents', 'schema'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const eq = (a, b, m) => { checks++; assert.deepStrictEqual(a, b, m); };

try {
  ok(t.TEMPLATES.length >= 4 && t.TEMPLATES.length <= 8, 'the template list stays small');
  const ids = t.TEMPLATES.map(x => x.id);
  eq(new Set(ids).size, ids.length, 'template ids are unique');
  for (const x of t.TEMPLATES) {
    ok(/^[a-z][a-z0-9-]*$/.test(x.id), `template id is a safe slug: ${x.id}`);
    ok(x.version === t.TEMPLATE_VERSION, `template ${x.id} carries the schema version`);
    ok(x.name && x.description && x.persona && x.scopeName, `template ${x.id} has a name, description, persona, and scope name`);
    ok(Array.isArray(x.starters) && x.starters.length >= 1, `template ${x.id} has at least one starter question`);
    const f = schema.normalizeFilters(x.filters);
    ok(f.docTypes && f.docTypes.every(v => schema.DOC_TYPES.includes(v)), `template ${x.id} filters use schema document types`);
    ok(!JSON.stringify(x).match(/John|Saya|H&R|M-Files|Open WebUI|AnythingLLM/), `template ${x.id} contains no real or competing name`);
  }
  eq(t.byId('tax').id, 'tax', 'a known template resolves');
  eq(t.byId('not-a-template'), null, 'an unknown template returns null');

  const client = t.clientList();
  eq(client.length, t.TEMPLATES.length, 'the client list covers every template');
  ok(!JSON.stringify(client).includes('function'), 'the client projection has no functions');
  ok(client.every(x => !('persona' in x)), 'the client projection does not need the prompt text');
  client[0].filters.docTypes.push('other');
  ok(!t.TEMPLATES[0].filters.docTypes.includes('other'), 'the client projection is a copy, not a shared mutable reference');

  console.log(`\nALL DOCUMENT-TEMPLATES UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-TEMPLATES UNIT TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
