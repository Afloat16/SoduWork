'use strict';

function decodePrefix(bytes, partial = false) {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  // A bounded prefix may end within a code unit or surrogate pair. Retain only
  // complete characters instead of injecting a replacement into the prompt.
  return new TextDecoder(encoding).decode(bytes, { stream: partial });
}

function truncateText(text, limit) {
  let end = Math.min(text.length, Math.max(0, Math.floor(limit)));
  // Character budgets count UTF-16 code units, but must not split a pair.
  const before = text.charCodeAt(end - 1), after = text.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
  return text.slice(0, end);
}

module.exports = { decodePrefix, truncateText };
