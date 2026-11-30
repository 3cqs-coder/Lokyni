'use strict';
// Small, local workspace templates. A template is a starting point: a persona, one
// filter-based scope, and a few starter questions. Every part is optional and stays
// editable, and applying one never creates, moves, or deletes a document.
//
// The list is deliberately short. A large taxonomy causes overlapping values and
// inconsistent filing. Filters carry the structure; folders are not the primary model.

const TEMPLATE_VERSION = 1;

const TEMPLATES = Object.freeze([
  {
    id: 'tax', name: 'Tax records', version: TEMPLATE_VERSION,
    description: 'Returns, invoices, and receipts for one tax year.',
    persona: 'Answer as a careful tax assistant. Use plain language, keep dates and amounts exact, and point out anything that needs a qualified professional.',
    scopeName: 'Tax records',
    filters: { docTypes: ['tax', 'invoice', 'receipt'] },
    starters: ['What documents are missing for this tax year?', 'Summarize the amounts and dates in these records.'],
  },
  {
    id: 'contracts', name: 'Contracts', version: TEMPLATE_VERSION,
    description: 'Agreements, policies, and their revisions.',
    persona: 'Answer as a contract reviewer. Quote the clause you rely on, name the document and version, and call out ambiguity instead of guessing.',
    scopeName: 'Contracts',
    filters: { docTypes: ['contract', 'policy'] },
    starters: ['Which contracts expire this year?', 'Compare the obligations in these agreements.'],
  },
  {
    id: 'research', name: 'Research notes', version: TEMPLATE_VERSION,
    description: 'Reports, notes, and captured web pages.',
    persona: 'Answer as a research assistant. Distinguish a source’s claim from your summary, and name the document behind each point.',
    scopeName: 'Research notes',
    filters: { docTypes: ['report', 'note', 'web'] },
    starters: ['What themes recur across these sources?', 'Which claims need a primary source?'],
  },
  {
    id: 'personal', name: 'Personal records', version: TEMPLATE_VERSION,
    description: 'A private set of personal and household records.',
    persona: 'Answer as a patient, private assistant. Be concise, avoid repeating sensitive values, and state when a document does not contain the answer.',
    scopeName: 'Personal records',
    filters: { docTypes: ['resume', 'letter', 'receipt', 'policy'] },
    starters: ['What documents are in this workspace?', 'Which records are older than a year?'],
  },
]);

const byId = (id) => TEMPLATES.find(t => t.id === id) || null;

// The compact projection the page and the API receive. No functions.
const clientList = () => TEMPLATES.map(t => ({
  id: t.id, name: t.name, version: t.version, description: t.description,
  scopeName: t.scopeName, filters: require('./schema').normalizeFilters(t.filters), starters: t.starters.slice(),
}));

module.exports = { TEMPLATE_VERSION, TEMPLATES, byId, clientList };
