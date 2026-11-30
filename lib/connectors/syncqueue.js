'use strict';
// One process-wide queue for connector syncs. Manual Sync from the UI and the
// background scheduler share it, so a large WebDAV/IMAP pull never overlaps another
// one and cannot saturate the machine or race two atomic folder swaps.

module.exports = require('../util/queue').create({ concurrency: 1 });
