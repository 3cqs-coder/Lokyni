'use strict';
// A portable record of one answer: question, answer, the exact sources and revision
// metadata behind it, the model and retrieval settings, and a timestamp. It is built
// on demand and never persisted. Prompts, chain-of-thought, hidden reasoning, and
// secrets are deliberately absent.
//
// Sensitive values are redacted again here even though retrieved context is already
// redacted, so an older conversation or a source snippet cannot leak into an export.

const sensitive = require('./sensitive');

const EXPORT_VERSION = 1;

const SETTING_KEYS = Object.freeze([
  'provider', 'model', 'embeddingsProvider', 'embeddingsModel',
  'useReranker', 'useColbertRerank', 'useContextualRetrieval', 'useCrossLingual',
  'useEmbeddingBanks', 'useDocumentSummaries', 'redactSensitive',
  'useAdaptiveRetrieval', 'useRagFusion', 'passageSize', 'temperature', 'maxTokens',
]);

const safeSettings = (cfg) => {
  const out = {};
  if (!cfg || typeof cfg !== 'object') return out;
  for (const k of SETTING_KEYS) {
    const v = cfg[k];
    if (v == null || typeof v === 'function' || typeof v === 'object') continue;
    out[k] = v;
  }
  return out;
};

const cleanSource = (s) => {
  if (!s || typeof s !== 'object') return null;
  const snippet = typeof s.snippet === 'string' ? sensitive.redact(s.snippet).text : '';
  return {
    id: typeof s.id === 'string' ? s.id : null,
    source: typeof s.source === 'string' ? s.source : '',
    fileType: typeof s.fileType === 'string' ? s.fileType : '',
    contentHash: typeof s.contentHash === 'string' ? s.contentHash : (typeof s.hash === 'string' ? s.hash : null),
    docType: typeof s.docType === 'string' ? s.docType : null,
    documentDate: typeof s.documentDate === 'string' ? s.documentDate : null,
    language: typeof s.language === 'string' ? s.language : null,
    versionLabel: typeof s.versionLabel === 'string' ? s.versionLabel : '',
    superseded: s.superseded === true,
    passageStart: Number.isFinite(s.passageStart) ? s.passageStart : null,
    passageEnd: Number.isFinite(s.passageEnd) ? s.passageEnd : null,
    snippet,
  };
};

const buildAnswerRecord = ({ query, answer, sources, workspaceId, model, settings, now = Date.now() } = {}) => {
  const redacted = sensitive.redact(typeof answer === 'string' ? answer : '');
  return {
    schema: 'lokyni.answer-record',
    version: EXPORT_VERSION,
    recordedAt: new Date(now).toISOString(),
    workspace: typeof workspaceId === 'string' ? workspaceId : null,
    model: typeof model === 'string' ? model : null,
    settings: safeSettings(settings),
    question: typeof query === 'string' ? sensitive.redact(query).text : '',
    answer: redacted.text,
    redacted: redacted.findings.length > 0,
    sources: Array.isArray(sources) ? sources.slice(0, 60).map(cleanSource).filter(Boolean) : [],
  };
};

module.exports = { buildAnswerRecord, safeSettings, EXPORT_VERSION };
