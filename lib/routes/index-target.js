'use strict';
// Resolve a query-ready index for a workspace. The active workspace is the live
// `state`; another workspace is loaded into its own bundle. Returns
// { status:'warming' } instead of blocking a request on a cold workspace that still
// needs OCR. ONE implementation for every control-plane route.

const state = require('../state');

module.exports = async (workspaceId) => {
  if (workspaceId === state.workspaceId) return { status: 'ok', idx: state };
  const acq = await require('../indexing/bundle').getBundleNonBlocking(workspaceId);
  return acq.status === 'warming' ? { status: 'warming' } : { status: 'ok', idx: acq.bundle };
};
