'use strict';

function decodePrefix(bytes, partial = false) {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  // A bounded prefix may end within a code unit or surrogate pair. Retain only
  // complete characters instead of injecting a replacement into the prompt.
  return new TextDecoder(encoding).decode(bytes, { stream: partial });
}

module.exports = { decodePrefix };
