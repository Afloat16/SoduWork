'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { LEGACY, scanText } = require('./brand-keyword-gate.cjs');

test('only complete npm SHA-512 integrity digests are treated as binary data', () => {
  const word = ['s', 'o', 'd', 'u'].join('');
  const digest = 'sha512-' + word + 'A'.repeat(82) + '==';
  assert.equal(Buffer.from(digest.slice(7), 'base64').length, 64);
  const field = '    "integrity": "' + digest + '",';
  const lock = 'mobile/package-lock.json';
  assert.equal(LEGACY.test(scanText(lock, field)), false);
  for (const text of [
    '"name": "' + digest + '"',
    field.replace('==', '='),
    field + '\n    "name": "' + word + '"',
    field + ' "description": "' + word + '"',
  ]) assert.equal(LEGACY.test(scanText(lock, text)), true);
  assert.equal(LEGACY.test(scanText('notes.md', field)), true);
});
