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

test('skip body normalization for recent items', () => {
  const body = { toString() { throw Error('body read'); } };
  assert.equal(core.rank([{ title: 'A', text: body }], ' ')[0].score, 0);
});

test('defer body matching until a title misses a term', () => {
  const text = { toString() { throw Error('body read'); } };
  assert.equal(core.match({ title: 'Alpha Beta', text }, 'beta alpha'), 60);
  assert.equal(core.match({ title: 'Alpha', source: 'Beta' }, 'alpha beta'), 81);
});

test('avoid copying rejected result payloads', () => {
  const miss = { title: 'unrelated', get payload() { throw Error('copied'); } };
  assert.deepEqual(core.rank([miss], 'alpha'), []);
});

test('reuse parsed timestamps during tie breaking', () => {
  let calls = 0;
  const at = { toString() { calls++; return '2026-01-01'; } };
  const rows = core.rank(Array(100).fill({ title: 'same', at }), '');
  assert.equal(rows.length, 100);
  assert.equal(calls, 1);
});
