'use strict';
// Guards the native connector + approval wiring across the backend, UI, and docs.
// Run: `npm run test:unit`.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };

try {
  const connectors = read('lib/mcp/connectors.js');
  const route = read('lib/routes/connectors.js');
  const webdav = read('lib/connectors/webdav.js');
  const caldav = read('lib/connectors/caldav.js');
  const imap = read('lib/connectors/imap.js');
  const maildir = read('lib/connectors/maildir.js');
  const view = read('lib/views/chat.ejs');
  const client = read('lib/public/js/chat.js');
  const proposals = read('lib/workflows/proposals.js');
  const workflowRoute = read('lib/routes/workflows.js');
  const server = read('lib/server.js');
  const docs = read('docs/README.md');

  ok(/nativeConnectors\.isNative\(def\.type\)/.test(connectors), 'the existing connector registry accepts native types');
  ok(/nativeConnectors\.validate\(def\.type/.test(connectors), 'native configs are validated at add time');
  ok(/nativeConnectors\.pull\(/.test(connectors), 'native pulls reuse the connector sync pipeline');
  ok(/commit = pulled\.commit/.test(connectors) && /await commit\(\)/.test(connectors), 'native state commits only after the atomic document replacement');
  ok(!/method:\s*['"](?:PUT|MOVE|DELETE)['"]/i.test(webdav), 'the WebDAV connector never sends a write method');
  ok(!/STORE |EXPUNGE|COPY |MOVE /.test(imap), 'the IMAP connector never changes message flags or moves messages');
  ok(!/method:\s*['"](?:PUT|DELETE|MOVE)['"]/i.test(caldav), 'the CalDAV connector never sends a write method');
  ok(/EXAMINE/.test(imap), 'IMAP opens the mailbox read-only with EXAMINE');
  ok(/UIDVALIDITY/.test(imap) && /UID SEARCH/.test(imap) && /UID FETCH/.test(imap), 'IMAP uses UIDVALIDITY and UID commands');
  ok(/maxMessages/.test(maildir) && /symlink/i.test(maildir), 'Maildir is bounded and skips symlinks');

  const connectorModule = require(path.join(ROOT, 'lib', 'mcp', 'connectors'));
  ok(connectorModule._isMassDelete(100, 49) === true, 'a sync that would remove most of a large set is refused');
  ok(connectorModule._isMassDelete(100, 50) === false, 'an even split is not treated as a mass deletion');
  ok(connectorModule._isMassDelete(9, 1) === false, 'a tiny first set never needs the mass-deletion gate');
  ok(/allowMassDelete/.test(route) && /allowMassDelete/.test(client), 'the user can explicitly confirm a large removal');

  ok(/router\.patch\('\/:id'/.test(route) && /const updateConnector = async/.test(connectors), 'a saved connector can be edited');
  ok(/\/mailboxes/.test(route) && /listMailboxes/.test(imap), 'IMAP mailboxes can be listed before saving');
  ok(/beginConnectorEdit/.test(client) && /connector-edit-cancel/.test(view), 'the connector form supports edit and cancel');
  ok(/sync-collection/.test(webdav) && /syncToken/.test(webdav), 'WebDAV uses an incremental sync token when available');
  ok(/sync-collection/.test(caldav) && /syncToken/.test(caldav), 'CalDAV uses an incremental sync token when available');
  ok(/searchSince/.test(imap) && /lastUid/.test(imap), 'IMAP resumes from the last successful UID');
  ok(/connectorSchedule/.test(connectors) && /scheduler.*start/s.test(read('lokyni.js')), 'connector schedules are wired into boot');
  ok(/clientOptions\(\)/.test(route) && /connector-schedule/.test(client), 'the schedule vocabulary is sent to the page and rendered per connector');
  ok(/tlsTrust\.normalize/.test(webdav) && /tlsTrust\.normalize/.test(caldav) && /tlsTrust\.normalize/.test(imap), 'native connectors accept a pinned certificate');
  ok(/tlsTrust\.dispatcherFor/.test(webdav) && /tlsTrust\.dispatcherFor/.test(caldav) && /imapTlsOptions/.test(imap), 'native connectors apply the configured trust to their transport');
  ok(/connector-dav-tls/.test(view) && /connector-cal-tls/.test(view) && /connector-imap-tls/.test(view), 'the page exposes TLS trust fields');
  ok(/doc-filter-type/.test(read('lib/views/partials/doc-panel.ejs')) && /activeMetadataFilters/.test(client), 'the document panel has a metadata filter builder');
  ok(/turnFilters/.test(read('lib/socket.js')), 'the chat turn forwards active metadata filters');
  ok(/searchSince/.test(imap) && /searchDeleted/.test(imap) && /mailboxes/.test(imap), 'IMAP resumes, reconciles deletions, and supports multiple mailboxes');
  ok(/lastSuccess/.test(connectors) && /lastSuccess/.test(client), 'the connector row shows the last success after a later failure');

  ok(/password/.test(connectors.slice(connectors.indexOf('const sealTokens'), connectors.indexOf('const openConfig'))) &&
     /password/.test(connectors.slice(connectors.indexOf('const openConfig'), connectors.indexOf('const saveConnectors'))),
    'the connector layer seals and opens passwords as well as tokens');
  ok(/hasPassword/.test(route) && !/password:/.test(route), 'the connector list never returns a password');
  ok(/typeList/.test(connectors) && /types: connectors\.typeList\(\)/.test(route), 'the type list is single-sourced from the connector registry');
  ok(/TYPE_PRESETS/.test(connectors) && !/<option value="obsidian">/.test(view), 'UI presets come from the server catalog, not a hardcoded option');
  ok(/typeLabel/.test(route) && /typeLabel/.test(client), 'saved connector rows show the friendly type label');
  ok(/authOptions: nativeConnectors\.authOptions/.test(connectors) && /auth: connectors\.authOptions\(\)/.test(route),
    'the authentication modes are single-sourced from the connector registry');
  ok(/applyConnectorAuthOptions/.test(client) && /connector-dav-auth/.test(view) && /connector-imap-auth/.test(view),
    'the form fills its authentication choices from the API');
  ok(/XOAUTH2/.test(imap) && /STARTTLS/.test(imap), 'IMAP supports OAuth and STARTTLS');
  ok(/'\/:id\/cancel'/.test(route) && /connector-cancel/.test(client) && /connectors\/syncqueue/.test(route),
    'a running sync can be canceled through the shared queue');

  for (const id of ['connector-config-webdav', 'connector-config-caldav', 'connector-config-imap', 'connector-config-maildir',
    'connector-dav-url', 'connector-cal-url', 'connector-imap-host', 'connector-maildir-path']) {
    ok(view.includes(id), `the connector form includes ${id}`);
  }
  ok(/CONNECTOR_FIELDS_BY_TYPE/.test(client) && /updateConnectorTypeFields/.test(client), 'the form adapts to every connector type');
  ok(/webdav.*caldav.*imap.*maildir/s.test(client), 'the client submits native config shapes');

  ok(/proposals/.test(workflowRoute) && /approve/.test(workflowRoute) && /reject/.test(workflowRoute), 'the proposal routes expose list, approve, and reject');
  ok(/requireCapability\('doc\.write'/.test(workflowRoute), 'proposal mutations require the document write role');
  ok(/normalizeOverrideMap/.test(proposals) && /status !== 'pending'/.test(proposals), 'proposal approval is bounded to pending items');
  ok(/changed after this proposal/.test(proposals), 'approval detects a document edited after the proposal');
  ok(/doc-proposals/.test(read('lib/views/partials/doc-panel.ejs')), 'the document panel has a pending-change review queue');
  ok(/workflowSchema/.test(server) && /lokyni-workflows/.test(view), 'the page receives the shared workflow schema');

  for (const [name, src] of [['connectors', webdav + caldav + imap + maildir], ['proposals', proposals + workflowRoute]]) {
    ok(!/Vaultonaut|VoxiVeri|Arkyni|Strevodo|Agentry|M-Files/i.test(src), `${name} contains no reference-project names`);
  }

  ok(/WebDAV folder/.test(docs) && /CalDAV calendar/.test(docs) && /IMAP mailbox/.test(docs) && /Maildir/.test(docs), 'the user guide documents the native connectors');
  ok(/Pending changes/.test(docs), 'the user guide documents the approval queue');

  console.log(`\nALL CONNECTOR-NATIVE WIRING TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ CONNECTOR-NATIVE WIRING TEST FAILED:', e && e.message);
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
}
