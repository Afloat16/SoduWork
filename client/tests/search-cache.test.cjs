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

test('give refreshed entries a new eviction position', async () => {
  let now = 0;
  const c = core.createCache({ scope: () => 1, maxEntries: 2, clock: () => now, ttl: 2 });
  await c.load('a', () => 1);
  now++;
  await c.load('b', () => 2);
  now++;
  await c.load('a', () => 3);
  await c.load('c', () => 4);
  assert.equal(c.peek('a'), 3);
});

test('retain shared in-flight reads under cache pressure', async () => {
  const c = core.createCache({ scope: () => 1, maxEntries: 2 });
  let resolve;
  const first = c.load('a', () => new Promise(done => { resolve = done; }));
  await c.load('b', () => 1);
  await c.load('c', () => 2);
  const second = c.load('a', () => 3);
  resolve(4);
  assert.equal(await first, await second);
});

test('skip queued reads invalidated before dispatch', async () => {
  let calls = 0;
  const c = core.createCache({ scope: () => 1 });
  const pending = c.load('a', () => ++calls);
  c.clear();
  await assert.rejects(pending, /STALE_SEARCH_SCOPE/);
  assert.equal(calls, 0);
});
