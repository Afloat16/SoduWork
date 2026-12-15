'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../components/workspace/global-search-core');

test('tokenize once per ranked result set', () => {
  let calls = 0;
  const query = { toString() { calls++; return 'hello'; } };
  assert.equal(core.rank(Array(100).fill({ title: 'Hello' }), query).length, 100);
  assert.equal(calls, 1);
});
