(function (global) {
  'use strict';

  // Local input cards may hand these document types to their registered viewer.
  // Classify the complete filename, including the final extension.
  function isDocument(name) {
    return typeof name === 'string' &&
      /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|pages|numbers|key|txt|md|markdown|csv|tsv|json)$/i.test(name);
  }

  const api = { isDocument };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else global.SoduWorkInputAttachmentTypes = api;
})(typeof window === 'undefined' ? globalThis : window);
