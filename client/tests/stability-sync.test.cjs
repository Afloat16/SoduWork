'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createWorker } = require('../main/conversation/account-sync-store');
const { create: synchronize } = require('../main/conversation/account-sync');
const { identity } = require('./helpers/platform-session-fixture.cjs');
function root(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-stability-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'outbox.json');
}
const reply = body => new Response(JSON.stringify(body));
test('concurrent directory refreshes share the load after asynchronous identity lookup', async t => {
  const store = createWorker(root(t)), actor = identity();
  let calls = 0, release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  const sync = synchronize({ app: {}, store, identityOf: async () => actor, fetch: async () => {
    calls++; entered(); await response;
    return reply({ items: [{ id: 'shared', title: 'Latest directory row', revision: 2 }], cursor: 2, hasMore: false });
  } });
  try {
    const first = sync.history({ force: true }), second = sync.history({ force: true });
    await started; release();
    const results = await Promise.all([first, second]);
    assert.equal(calls, 1, 'Concurrent refreshes must not race cache or cursor commits');
    assert.ok(results.every(result => result.ok && result.cursor === 2));
    assert.deepEqual(results[0].chats, results[1].chats);
  } finally { release(); await sync.close(); }
});

test('10000 directory rows advance across batches and restart; tombstones and scope remain isolated', async t => {
  const file = root(t), actor = identity(); let current = actor, deleted = false, offline = false;
  let clock = 100000;
  const calls = [];
  const transport = async (_i, route) => {
    if (offline) throw Error('isolated directory outage');
    const after = Number(new URL(route).searchParams.get('after')); calls.push(after);
    const items = after < 10000 ? Array.from({ length: Math.min(100, 10000 - after) }, (_, i) =>
      ({ id: 'chat-' + (after + i + 1), revision: after + i + 1 }))
      : deleted && after === 10000 ? [{ id: 'chat-1', revision: 10001, deleted: true }] : [];
    const cursor = items.at(-1)?.revision || after;
    return reply({ items, cursor, hasMore: cursor < 10000 });
  };
  let sync = synchronize({ app: {}, store: createWorker(file), identityOf: () => current, fetch: transport, now: () => clock });
  try {
    let result;
    do { result = await sync.history({ force: true }); } while (result.partial);
    assert.equal(result.chats.length, 10000); assert.equal(calls.filter(v => v === 0).length, 1);
  } finally { await sync.close(); }
  calls.length = 0;
  sync = synchronize({ app: {}, store: createWorker(file), identityOf: () => current, fetch: transport, now: () => clock });
  try {
    assert.equal((await sync.history()).chats.length, 10000); assert.deepEqual(calls, [10000]);
    offline = true;
    const stale = await sync.history({ force: true });
    assert.equal(stale.ok, false); assert.equal(stale.stale, true); assert.equal(stale.chats.length, 10000);
    offline = false;
    deleted = true;
    // Forced reads share the outage backoff; retrying UI calls cannot flood Hub.
    const backingOff = await sync.history({ force: true });
    assert.equal(backingOff.ok, false); assert.equal(backingOff.chats.length, 10000);
    clock += 5000;
    const result = await sync.history({ force: true }); assert.equal(result.chats.length, 9999);
    assert.equal(result.chats.some(row => row.id === 'chat-1'), false);
    current = { ...identity('otherDevice'), clientId: 'device-two' }; calls.length = 0;
    await sync.history(); assert.equal(calls[0], 0, 'device-specific directory permissions require a fresh cursor');
    current = identity('two'); calls.length = 0;
    await sync.history(); assert.equal(calls[0], 0);
  } finally { await sync.close(); }
});
