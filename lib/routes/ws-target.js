'use strict';
// Resolve the workspace a control-plane request targets. ONE implementation shared
// by every /api route, so a query parameter, a JSON body, and a missing value always
// mean the same thing. An unknown-but-well-formed id falls back to the active
// workspace rather than creating an orphan settings directory; isValidId remains the
// path-traversal guard on the derived paths.

const cfgPaths = require('../config');
const state = require('../state');
const wsm = require('../storage/workspaces');

module.exports = (req) => {
  const w = req && ((req.query && req.query.workspace) || (req.body && req.body.workspace));
  return (w && wsm.exists(cfgPaths.DATA_DIR, w)) ? w : state.workspaceId;
};
