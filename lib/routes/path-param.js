'use strict';
// Express percent-decodes query values once before a handler sees them. Decoding again breaks any
// name containing a literal '%' and can silently retarget a different file (for example a literal
// "report%201.pdf" becomes "report 1.pdf"). Read the value once, and only accept a single string.

const pathParam = (req) => {
  const value = req && req.query ? req.query.path : '';
  return typeof value === 'string' ? value : '';
};

module.exports = { pathParam };
