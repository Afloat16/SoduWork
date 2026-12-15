'use strict';

// Keep the desktop picker and the Hub package parser on the same boundary.
// This is the ordinary compressed-content budget. Apps that declare shared
// media use the separate file-backed package limit in plugin-shared-media.cjs.
const MAX_PACKAGE_BYTES = 10 * 1024 * 1024;

module.exports = {
  MAX_PACKAGE_BYTES,
  MAX_PACKAGE_LABEL: '10MB',
};
