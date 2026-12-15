'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../components/workspace/global-search-core');

test('keep frequently reused metadata in the bounded cache', async () => {
  const c = core.createCache({ scope: () => 1, maxEntries: 2 });
  await c.load('list', () => 1);
  await c.load('old', () => 2);
  c.peek('list');
  await c.load('new', () => 3);
  assert.equal(c.peek('list'), 1);
  assert.equal(c.peek('old'), undefined);
});
