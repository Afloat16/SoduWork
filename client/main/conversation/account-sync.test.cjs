'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('desktop history performs no automatic activity on install, local actions or close', async () => {
  const touched = [];
  const unexpected = name => () => { touched.push(name); throw Error('Unexpected ' + name); };
  const store = new Proxy({}, { get: (_target, name) => unexpected('store.' + String(name)) });
  const sync = require('./account-sync').create({ legacyOnly: true, app: {}, store,
    identityOf: unexpected('identity'), localIdentityOf: unexpected('local identity'),
    resolveNativeSource: unexpected('native history'), resolveDisplayLinks: unexpected('display links'),
    fetch: unexpected('network') });
  for (const method of ['bind', 'flush', 'jobs']) assert.equal(method in sync, false);
  assert.equal(sync.sourceProjection('native-private', { clientId: 'desktop' }), null);
  assert.equal(sync.isAccountConversation('acct-legacy'), false);
  assert.equal(sync.isRemote('acct-legacy'), false);
  const local = await sync.resolveLifecycle('native-private', { prepare: true });
  assert.equal(local.ok, true); assert.equal(local.found, false); assert.equal(local.localOnly, true);
  assert.equal((await sync.setLifecycle('native-private', 'archive')).localOnly, true);
  assert.equal((await sync.setLifecycle('native-private', 'unsupported')).ok, false);
  assert.equal((await sync.resolveLifecycle('acct-legacy')).ok, false);
  assert.equal((await sync.setLifecycle('acct-legacy', 'delete')).ok, false);
  const first = sync.close();
  assert.equal(sync.close(), first);
  await first;
  assert.deepEqual(touched, []);
});

test('desktop history reads only the source device legacy copy and never posts a local transcript', async t => {
  const actor = require('../../tests/helpers/platform-session-fixture.cjs').identity();
  const row = { id: 'acct-legacy', title: 'Legacy', sourceClientId: actor.clientId, sourceSessionId: 'native' };
  const requests = [];
  const sync = require('./account-sync').create({ legacyOnly: true, app: {}, identityOf: () => actor,
    fetch: async (_identity, url, options) => {
      requests.push([options.method, new URL(url).pathname]);
      if (url.includes('/acct-legacy/')) return response({ conversation: row, items: [
        { id: 'msg', position: 0, role: 'user', text: 'Retained transcript', done: true },
      ], cursor: 1, hasMore: false });
      return response({ items: [row, { ...row, id: 'foreign', sourceClientId: 'other' },
        { ...row, id: 'endpoint', storageMode: 'endpoint' }], cursor: 3, hasMore: false });
    } });
  t.after(() => sync.close());
  assert.deepEqual((await sync.history()).chats.map(chat => chat.id), [row.id]);
  assert.equal(await sync.openProjection('foreign'), null);
  assert.equal(await sync.openProjection('endpoint'), null);
  const projection = await sync.openProjection('acct-legacy');
  assert.equal(projection.snapshot().messages[0].text, 'Retained transcript');
  assert.equal((await projection.send('ignored')).accepted, false);
  assert.ok(requests.every(([method, path]) => method === 'GET' && !path.includes('foreign') && !path.includes('endpoint')));
});

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status,
    async json() { return body; } };
}

test('legacy idle zero-message account rows carry a reversible visibility hint', async t => {
  const actor = require('../../tests/helpers/platform-session-fixture.cjs').identity();
  const sync = require('./account-sync').create({ app: {},
    identityOf: async () => actor, resolveNativeSource: async () => null,
    fetch: async () => response({ items: [
      { id: 'empty', sourceSessionId: 'native-empty', messageCount: 0, state: 'idle' },
      { id: 'unknown', state: 'idle' },
      { id: 'sent', messageCount: 2, state: 'idle' },
      { id: 'task', messageCount: 0, state: 'idle', taskProjectionId: 'task' },
    ], cursor: 4, hasMore: false }) });
  t.after(() => sync.close());
  const page = await sync.history();
  assert.deepEqual(page.chats.map(row => row.emptyPlaceholder), [true, false, false, false]);
  assert.equal(page.chats[0].deleted, false);
});

function fixture() {
  let version = 1;
  const calls = [];
  const fetch = async (_identity, url) => {
    calls.push(String(url));
    const conversation = {
      id: 'acct-1', sourceClientId: 'desktop', sourceSessionId: 'native-1',
      title: version === 1 ? '第一版' : '已更新', state: 'idle',
      updatedAt: `2026-10-31T00:0${version}:00Z`, canSend: false,
    };
    const messages = version === 1
      ? [{ id: 'm1', position: 0, role: 'user', text: '第一条', createdAt: conversation.updatedAt, done: true }]
      : [{ id: 'm1', position: 0, role: 'user', text: '第一条', createdAt: conversation.updatedAt, done: true },
        { id: 'm2', position: 1, role: 'assistant', text: '第二条', createdAt: conversation.updatedAt, done: true }];
    if (String(url).includes('/source')) return response({ conversation });
    return response({ conversation, items: messages, cursor: messages.length,
      hasMore: false });
  };
  const sync = require('./account-sync').create({ app: {},
    identityOf: async () => require('../../tests/helpers/platform-session-fixture.cjs').identity(),
    localIdentityOf: async () => require('../../tests/helpers/platform-session-fixture.cjs').identity(),
    fetch, realtime: false,
  });
  return { sync, calls, advance() { version = 2; } };
}

test('an open account projection refreshes its transcript after a realtime invalidation', async () => {
  const f = fixture();
  const view = await f.sync.openProjection('acct-1');
  assert.deepEqual(view.snapshot().messages.map(item => item.id), ['m1']);
  f.advance();
  await view.refresh();
  assert.deepEqual(view.snapshot().messages.map(item => item.id), ['m1', 'm2']);
  assert.equal(view.snapshot().messages[1].blocks[0].kind, 'text');
  assert.equal(view.snapshot().messages[1].blocks[0].text, '第二条');
  assert.equal(view.snapshot().messages[1].blocks[0].done, true);
  assert.equal(view.historyRow().title, '已更新');
});

test('a cache miss can resolve a directory row without downloading its transcript', async () => {
  const f = fixture();
  const row = await f.sync.row('acct-1');
  assert.equal(row.id, 'acct-1');
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /\/source$/);
});

test('fresh and cached account history retain authenticated ownership through account changes', async t => {
  const { identity } = require('../../tests/helpers/platform-session-fixture.cjs');
  const { connectionScope } = require('../platform-connections/runtime.cjs');
  let current = identity(), requests = 0;
  const sync = require('./account-sync').create({ app: {}, identityOf: async () => current,
    fetch: async () => { requests++; return response({ items: [{ id: 'acct-1', sourceSessionId: 'native-1',
      sourceClientId: 'other-device', title: 'Review' }], hasMore: false }); } });
  t.after(() => sync.close());
  for (let i = 0; i < 2; i++) {
    const row = (await sync.history()).chats[0];
    assert.equal(row.accountProjection, true);
    assert.equal(row.owner, connectionScope(current));
  }
  assert.equal(requests, 1);
  current = identity('two');
  assert.equal((await sync.history()).chats[0].owner, connectionScope(current));
  assert.equal(requests, 2);
});

test('account-only history preserves the original identity while default history retains native projection', async t => {
  const actor = require('../../tests/helpers/platform-session-fixture.cjs').identity();
  let scans = 0, requests = 0;
  const sync = require('./account-sync').create({ app: {}, identityOf: () => actor,
    resolveNativeSource: async () => { scans++; return { id: 'native-1', adapterId: 'pi', count: 2 }; },
    fetch: async () => { requests++; return response({ items: [{ id: 'acct-1', sourceSessionId: 'native-1',
      sourceClientId: actor.clientId, title: 'Original', canSend: true, messageCount: 2 }], hasMore: false }); } });
  t.after(() => sync.close());
  const account = (await sync.history({ source: 'account' })).chats[0];
  assert.equal(account.id, 'acct-1'); assert.equal(account.accountProjection, true);
  assert.equal(scans, 0);
  const legacy = (await sync.history()).chats[0];
  assert.equal(legacy.id, 'native-1'); assert.equal(scans, 1);
  assert.equal(requests, 1);
});
for (const location of ['hub', 'source', 'replica', 'unknown']) {
  test(`account directory preserves ${location} content location before native projection`, async t => {
    const actor = require('../../tests/helpers/platform-session-fixture.cjs').identity();
    let scans = 0;
    const sync = require('./account-sync').create({ app: {}, identityOf: () => actor,
      resolveNativeSource: async () => { scans++; return { id: 'native-1', adapterId: 'pi', count: 2 }; },
      fetch: async () => response({ items: [{ id: 'acct-1', sourceSessionId: 'native-1', sourceClientId: actor.clientId,
        storageMode: 'endpoint', contentLocation: location, taskProjectionId: 'task-1', title: 'Original', messageCount: 2 }], hasMore: false }) });
    t.after(() => sync.close());
    const account = (await sync.history({ source: 'account' })).chats[0];
    assert.equal(account.contentLocation, location);
    assert.equal(account.storageMode, 'endpoint');
    assert.equal(account.taskProjectionId, 'task-1');
    const projected = (await sync.history()).chats[0];
    assert.equal(projected.id, location === 'source' ? 'native-1' : 'acct-1');
    assert.equal(scans, location === 'source' ? 1 : 0);
  });
}

test('account-only forced refresh publishes current directory rows without native discovery', async t => {
  const actor = require('../../tests/helpers/platform-session-fixture.cjs').identity();
  let scans = 0, revision = 1;
  const changes = [];
  const sync = require('./account-sync').create({ app: {}, identityOf: () => actor,
    realtime: false,
    resolveNativeSource: async () => { scans++; return { id: 'native-1', adapterId: 'pi', count: 2 }; },
    fetch: async () => response({ items: [{ id: 'acct-1', sourceSessionId: 'native-1',
      sourceClientId: actor.clientId, title: 'Revision ' + revision, revision,
      messageCount: 2, canSend: true }], hasMore: false }) });
  t.after(() => sync.close());
  sync.onChange((id, row, presence) => changes.push({ id, row, presence }));
  await sync.history({ source: 'account' });
  revision++;
  const result = await sync.history({ source: 'account', force: true });
  assert.equal(result.chats[0].revision, 2); assert.equal(scans, 0);
  assert.equal(changes.length, 1); assert.equal(changes[0].id, 'acct-1');
  assert.equal(changes[0].presence.accountProjection, true);
  assert.equal(changes[0].presence.owner, require('../platform-connections/runtime.cjs').connectionScope(actor));
  assert.equal((await sync.history()).chats[0].id, 'native-1');
  assert.equal(scans, 1, 'the legacy view still resolves its native identity');
});

test('coalesced account-only and legacy directory callers keep their respective identities in either order', async t => {
  const actor = require('../../tests/helpers/platform-session-fixture.cjs').identity();
  for (const firstSource of ['account', undefined]) {
    let revision = 1, scans = 0, requests = 0, release, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const sync = require('./account-sync').create({ app: {}, identityOf: () => actor,
      realtime: false,
      resolveNativeSource: async () => { scans++; return { id: 'native-1', adapterId: 'pi', count: 2 }; },
      fetch: async () => {
        requests++;
        if (revision === 2) { entered(); await gate; }
        return response({ items: [{ id: 'acct-1', sourceSessionId: 'native-1', sourceClientId: actor.clientId,
          title: 'Revision ' + revision, revision, messageCount: 2 }], hasMore: false });
      } });
    t.after(() => sync.close());
    await sync.history({ source: 'account' }); revision = 2;
    const first = sync.history({ source: firstSource, force: true });
    await waiting;
    const second = sync.history({ source: firstSource === 'account' ? undefined : 'account', force: true });
    await new Promise(resolve => setImmediate(resolve)); release();
    const results = await Promise.all([first, second]);
    const account = results[firstSource === 'account' ? 0 : 1];
    const legacy = results[firstSource === 'account' ? 1 : 0];
    assert.equal(account.chats[0].id, 'acct-1'); assert.equal(account.chats[0].accountProjection, true);
    assert.equal(legacy.chats[0].id, 'native-1'); assert.equal(legacy.chats[0].accountProjection, undefined);
    assert.equal(requests, 2, 'different views still coalesce the same authorized refresh');
    assert.ok(scans > 0, 'the legacy caller retains its native projection');
    await sync.close();
  }
});

test('archived account rows stay out of fresh and cached history and retain live archive state', async t => {
  const { identity } = require('../../tests/helpers/platform-session-fixture.cjs');
  const previous = global.WebSocket, sockets = [], events = [];
  global.WebSocket = class { constructor() { sockets.push(this); } close() {} };
  t.after(() => { global.WebSocket = previous; });
  let archived = true, requests = 0, nativeLookups = 0;
  const sync = require('./account-sync').create({ app: {}, realtime: true,
    identityOf: async () => identity(),
    resolveNativeSource: async () => { nativeLookups++; return null; },
    fetch: async () => {
      requests++;
      return response({ items: [{ id: 'acct-archived', title: 'Archived fixture', archived,
        sourceSessionId: 'fixture', sourceClientId: 'other-device' }], hasMore: false });
    } });
  t.after(() => sync.close());
  sync.onChange((id, row, projection) => events.push({ id, row, projection }));
  assert.deepEqual((await sync.history()).chats, []);
  assert.deepEqual((await sync.history()).chats, []);
  assert.equal(requests, 1);
  sockets[0].onmessage({ data: JSON.stringify({ type: 'account-conversation', conversationId: 'acct-archived' }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);
  assert.equal(events[0].projection.archived, true);
  assert.equal(nativeLookups, 0, 'archived projections cannot be replaced by live native aliases');
  archived = false;
  const restored = await sync.history({ force: true });
  assert.equal(restored.chats[0].id, 'acct-archived');
  assert.equal(restored.chats[0].archived, false);
  assert.equal(nativeLookups, 0, 'a different source device never probes this device\'s archives');
});

test('failed directory refresh hides archived rows loaded from disk', async t => {
  const { identity } = require('../../tests/helpers/platform-session-fixture.cjs');
  const sync = require('./account-sync').create({ app: {}, realtime: false,
    identityOf: async () => identity(),
    store: { directory: async () => ({ cursor: 4, items: [
      { id: 'acct-archived', title: 'Archived fixture', archived: true },
      { id: 'acct-visible', title: 'Visible conversation', archived: false },
    ] }) },
    fetch: async () => { throw new Error('Offline'); },
  });
  t.after(() => sync.close());
  const result = await sync.history();
  assert.equal(result.stale, true);
  assert.deepEqual(result.chats.map(item => item.id), ['acct-visible']);
});

test('late socket refreshes cannot publish another account or survive shutdown', async t => {
  const { identity } = require('../../tests/helpers/platform-session-fixture.cjs');
  const previous = global.WebSocket, sockets = [], events = [];
  global.WebSocket = class { constructor() { sockets.push(this); } close() {} };
  t.after(() => { global.WebSocket = previous; });
  let current = identity(), release;
  const sync = require('./account-sync').create({ app: {}, realtime: true,
    identityOf: async () => current, fetch: async () => {
      if (release === null) await new Promise(resolve => { release = resolve; });
      return response({ items: [{ id: 'acct-1', sourceSessionId: 'native-1', sourceClientId: 'other' }], hasMore: false });
    } });
  t.after(() => sync.close());
  sync.onChange((id, row, projection) => events.push({ id, row, projection }));
  await sync.history();
  release = null;
  sockets[0].onmessage({ data: JSON.stringify({ type: 'account-conversation', conversationId: 'acct-1' }) });
  await new Promise(resolve => setImmediate(resolve));
  current = identity('two');
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 0);
  await sync.history({ force: true });
  release = null;
  sockets.at(-1).onmessage({ data: JSON.stringify({ type: 'account-conversation', conversationId: 'acct-1' }) });
  await new Promise(resolve => setImmediate(resolve));
  await sync.close(); release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 0);
});

test('native discovery reuses authenticated account socket without reloading history', async t => {
  const { identity } = require('../../tests/helpers/platform-session-fixture.cjs');
  const previous = global.WebSocket, sockets = [];
  global.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() { this.readyState = 3; }
  };
  t.after(() => { global.WebSocket = previous; });
  const discovery = require('../native-discovery.cjs').create();
  let current = identity(), requests = 0, wakes = 0;
  const remove = discovery.register('remote-screen', () => wakes++);
  t.after(remove);
  const sync = require('./account-sync').create({ app: {}, realtime: true, discovery,
    identityOf: async () => current, fetch: async () => { requests++; return response({ items: [], hasMore: false }); } });
  t.after(() => sync.close());
  await sync.history();
  const socket = sockets[0]; socket.onopen();
  assert.equal(socket.sent[0].t, 'auth');
  socket.onmessage({ data: JSON.stringify({ type: 'ready' }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(socket.sent[1].t, 'native-discovery');
  // Authentication now closes the HTTP-to-socket delivery gap with one
  // incremental reconcile. Native discovery hints must not add directory I/O.
  assert.equal(requests, 2);
  const reconciled = requests;
  socket.onmessage({ data: JSON.stringify({ type: 'native-discovery', topic: 'remote-screen' }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 1); assert.equal(requests, reconciled); assert.equal(sockets.length, 1);
  current = { ...current, hub: 'http://other-hub.test' };
  await sync.history({ force: true });
  assert.equal(sockets.length, 2); assert.equal(socket.readyState, 3);
});

test('history refreshes cannot bypass a failed socket reconnect backoff', async t => {
  const { identity } = require('../../tests/helpers/platform-session-fixture.cjs');
  const previous = global.WebSocket, sockets = [];
  global.WebSocket = class {
    constructor() { this.readyState = 1; sockets.push(this); }
    close() { this.readyState = 3; }
    send() {}
  };
  t.after(() => { global.WebSocket = previous; });
  const sync = require('./account-sync').create({ app: {}, realtime: true,
    identityOf: async () => identity(), fetch: async () => response({ items: [], hasMore: false }) });
  t.after(() => sync.close());
  await sync.history();
  sockets[0].onopen(); sockets[0].onclose();
  for (let i = 0; i < 10; i++) await sync.history({ force: true });
  assert.equal(sockets.length, 1);
});
