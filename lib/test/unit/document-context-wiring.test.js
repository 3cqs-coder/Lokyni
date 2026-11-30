'use strict';
// Guards the wiring of the context layer: one metadata schema, one store, and the
// same scope/version/redaction contract on every surface. Run: `npm run test:unit`.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };

try {
  const search = read('lib/retrieval/search.js');
  const socket = read('lib/socket.js');
  const docsRoute = read('lib/routes/documents.js');
  const apiCore = read('lib/api/api-core.js');
  const apiv1 = read('lib/routes/apiv1.js');
  const mcp = read('lib/mcp/server.js');
  const server = read('lib/server.js');
  const view = read('lib/views/chat.ejs');
  const panel = read('lib/views/partials/doc-panel.ejs');
  const client = read('lib/public/js/chat.js');
  const settings = read('lib/settings-schema.js');
  const metadata = read('lib/documents/metadata.js');

  ok(/const docSnapshot = docStore\.read\(idx\.workspaceId\)/.test(search),
    'retrieval reads metadata overrides and version decisions once per query from the shared store');
  ok(/schemaMod\.normalizeFilters\(options\.filters \|\| \{\}\)/.test(search) && /docStore\.effectiveFor\(entry\.metadata/.test(search),
    'metadata filters are validated and applied through the shared schema');
  ok(/fusedRanking = fusedRanking\.filter\(\(\[id\]\) => docMatches\(id\)\)/.test(search) && /if \(!docMatches\(docId\)\) continue;/.test(search),
    'a scope/filter is enforced on candidates and again at assembly');
  ok(/versionsMod\.resolveRanking\(rankedDocIds, versionIndex/.test(search),
    'retrieval resolves a group to its latest revision unless history or focus opts out');
  ok(/sensitiveMod\.redact\(src\.snippet\)/.test(search) && /snippet: makeSnippet\(r\.content\)/.test(search),
    'citation snippets go through the sensitive-data guard');
  ok(/docsContext = redactText\(docsContext\)/.test(read('lib/ai/llm.js')) && /redactText\(conversationSummary\)/.test(read('lib/ai/llm.js')),
    'the prompt boundary redacts every grounded context (retrieval, attachments, web, summaries)');
  ok(/scopeDocIds, filters: scopeFilters, historyMode: parsed\.history === true/.test(socket),
    'the chat socket forwards a saved scope, its filters, and history mode');
  ok(/scopeId: typeof body\.scope === 'string'/.test(apiv1) && /historyMode: body\.history === true/.test(apiv1),
    'the HTTP API accepts a scope and history mode');
  ok(/resolveScopeOptions\(workspaceId, opts\)/.test(apiCore),
    'the shared API core resolves a scope id to document ids and filters');
  ok(/scopeId: scope, historyMode: history === true/.test(mcp),
    'MCP search accepts the same scope and history contract');

  for (const route of [
    "router.get('/schema'", "router.get('/metadata'", "router.patch('/metadata'",
    "router.post('/versions'", "router.get('/health'", "router.get('/scopes'",
    "router.post('/scopes'", "router.patch('/scopes/:id'", "router.delete('/scopes/:id'",
    "router.post('/answer-record'", "router.get('/templates'", "router.post('/templates/apply'",
  ]) ok(docsRoute.includes(route), `documents route exists: ${route}`);

  ok(/const docRead\s+= authmw\.requireCapability\('doc\.read'/.test(docsRoute) && /const docWrite = authmw\.requireCapability\('doc\.write'/.test(docsRoute),
    'the new document-control routes reuse the existing per-workspace roles');
  ok(/metadataSchema: require\('\.\/documents\/schema'\)\.clientSchema\(\)/.test(server) &&
     /meta name="lokyni-metadata"/.test(view),
    'the page receives the same metadata schema the server uses');
  ok(/documents\/templates/.test(docsRoute) && /applyTemplate/.test(docsRoute), 'workspace templates share the same store');
  ok(/documents\/schema/.test(search) && /documents\/schema/.test(docsRoute),
    'retrieval and routes both import the one schema module');
  ok(/escapeRegExp/.test(metadata) && !/replace\(\/\[\.\*\+\?/.test(metadata),
    'metadata extraction reuses the shared RegExp escape helper');

  ok(/payload\.scopeId = activeScopeId/.test(client) && /doc-scope-select/.test(panel),
    'the composer sends the active scope and the panel exposes the selector');
  ok(/function openMetadataEditor\(/.test(client) && /documents\/metadata/.test(client),
    'the document panel can review and save metadata through the shared endpoint');
  ok(/Export answer record/.test(client) && /documents\/answer-record/.test(client),
    'the answer menu exports a provenance record');
  const clientCode = client.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  ok(!/window\.confirm\(/.test(clientCode), 'destructive actions use the shared confirm dialog');

  ok(/redactSensitive:\s*\{\s*type: 'boolean', default: true/.test(settings),
    'the sensitive-data guard is a schema setting, on by default');
  ok(/redactSensitive/.test(read('lib/config.js')), 'the config reader exposes the sensitive-data setting');
  ok(/redactSensitive:\s*cfg\.redactSensitive/.test(server), 'GET /api/config returns the setting');

  // One field table: no second set of metadata field ids in the client or routes.
  ok(!/DOC_TYPES\s*=\s*\[/.test(client) && !/DOC_TYPES\s*=\s*\[/.test(docsRoute),
    'document types are not redefined outside the schema');

  console.log(`\nALL DOCUMENT-CONTEXT WIRING TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCUMENT-CONTEXT WIRING TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
