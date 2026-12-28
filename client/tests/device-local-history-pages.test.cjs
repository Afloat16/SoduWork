'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createWorker } = require('../main/conversation/replica-store.cjs');
const { create } = require('../main/conversation/shared-history.cjs');
const { createPiSessionBridge } = require('../main/agent-runtime/pi-session-bridge');
const { identity } = require('./helpers/platform-session-fixture.cjs');

function desktopEvent() {
  const sender = { mainFrame: {}, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html')).href };
  return { sender, senderFrame: sender.mainFrame };
}

async function fixture(t, count = 123) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-local-pages-'));
  const app = { getPath: () => root };
  const counters = { native: 0, external: 0 };
  let account = 'a', workspace;
  const actor = () => account && identity(account === 'a' ? 'one' : 'two');
  let discover = async () => ({ ok: true, chats: [] }), discoverArchived = discover;
  const bridge = createPiSessionBridge({ app, runnerAdapters: [], sessionModule: {
    open: async () => assert.fail('Listing local history cannot start a runtime'),
    probe: async () => ({ ok: true }),
    history: async (...args) => { counters.native++; return discover(...args); },
    archivedHistory: (...args) => discoverArchived(...args),
  } });
  bridge.setExternalHistory({ history: async () => {
    counters.external++;
    return { ok: true, chats: Array.from({ length: 160 }, (_, i) => ({ id: 'remote-' + account + '-' + i,
      title: 'Account-only metadata', accountProjection: true, at: 100000 + i })) };
  } });
  const file = path.join(root, 'history.sqlite');
  let store = createWorker(file), shared = create({ app, session: bridge, store, identityOf: actor });
  bridge.setReplicaHistory(shared);
  for (let start = 0; start < count; start += 200) await shared.register(Array.from({ length: Math.min(200, count - start) }, (_, i) => ({
    id: 'local-' + String(start + i).padStart(5, '0'), historyAliasIds: ['native-' + (start + i)],
    adapterId: 'pi', title: 'Stored local conversation ' + (start + i), at: Math.floor((start + i) / 3), count: 2,
    creator: { account: 'one', hub: identity().hub },
  })));
  t.after(async () => { await shared.close(); await bridge.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  return { app, bridge, counters, get store() { return store; },
    capture: (handle, identity) => shared.capture(handle, identity),
    read: async (options = {}) => {
      const reply = await bridge.history(app, { source: 'local', ...(options.catalogRevision !== undefined ? { workspace } : {}), ...options });
      workspace = reply.localCatalog?.workspace; return reply;
    },
    discover(active, archived = async () => ({ ok: true, chats: [] })) { discover = active; discoverArchived = archived; },
    switch(value) { account = value; workspace = undefined; },
    async restart() {
      await shared.close();
      store = createWorker(file); shared = create({ app, session: bridge, store, identityOf: actor }); bridge.setReplicaHistory(shared);
    } };
}

test('one unreadable binding only excludes its conversation until the binding recovers', async t => {
  const f = await fixture(t, 12);
  const alias = 'native-0', hidden = 'local-00000';
  const digest = require('node:crypto').createHash('sha256').update(alias).digest('hex');
  const file = path.join(f.app.getPath('userData'), 'session-memory-bindings', digest + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const first = await f.read();
  assert.equal(first.chats.length, 12);
  // Simulate a damaged sidecar at an existing native alias, including on Windows.
  fs.mkdirSync(file);
  const damaged = await f.read({ catalogRevision: first.localCatalog.revision });
  assert.equal(damaged.ok, true, damaged.reason);
  assert.equal(damaged.chats.length, 11);
  assert.ok(damaged.chats.every(row => row.id !== hidden));
  assert.equal(damaged.localCatalog.items.length, 11);
  assert.ok(damaged.localCatalog.items.every(row => row.id !== hidden && !row.historyAliasIds.includes(alias)));
  fs.rmdirSync(file);
  fs.writeFileSync(file, JSON.stringify({ ids: [], owner: require('../main/platform-connections/runtime.cjs').scope(identity()),
    hub: identity().hub }));
  const recovered = await f.read({ catalogRevision: damaged.localCatalog.revision });
  assert.equal(recovered.chats.length, 12);
  assert.equal(recovered.localCatalog.items.length, 12);
});

test('managed work and memory transcripts remain visible across accounts after refresh and restart', async t => {
  const f = await fixture(t, 3), privateId = 'local-00000', cardId = 'local-00001', ordinaryId = 'local-00002';
  const { scope } = require('../main/platform-connections/runtime.cjs');
  const access = require('../main/conversation/history-access');
  const row = await f.store.get(privateId);
  const name = require('node:crypto').createHash('sha256').update(privateId).digest('hex') + '.json';
  const file = path.join(f.app.getPath('userData'), 'session-memory-bindings', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const binding = JSON.stringify({ historyProtection: 'account', ids: [], owner: scope(identity()), hub: identity().hub });
  // The logical JSON fits the existing limit; the managed filesystem adds an envelope to path stats.
  fs.writeFileSync(file, binding.padEnd(2 * 1024 * 1024));
  const cards = require('../main/conversation/work-conversation-cards'), cardFile = cards.location(f.app, cardId);
  fs.mkdirSync(path.dirname(cardFile), { recursive: true });
  const card = { version: 1, owner: scope(identity()), sessionId: cardId, cards: [{ actionId: 'work.requirement.create' }] };
  fs.writeFileSync(cardFile, JSON.stringify(card).padEnd(2 * 1024 * 1024));
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const stat = lstat(target, options);
    if (target === file || target === cardFile) stat.size += options?.bigint ? 4096n : 4096;
    return stat;
  });
  async function check(account, refresh) {
    f.switch(account);
    const viewer = identity(account === 'a' ? 'one' : 'two');
    const expected = [privateId, cardId, ordinaryId];
    const reply = await f.read({ refresh });
    assert.equal(reply.ok, true, reply.reason);
    assert.deepEqual(reply.chats.map(chat => chat.id).sort(), expected);
    assert.deepEqual(reply.localCatalog.items.map(item => item.id).sort(), expected);
    const direct = () => access.assertDeviceReadable(f.app, privateId, access.actor(f.app, viewer), row);
    if (account === 'a') assert.doesNotThrow(direct);
    else assert.equal(direct().sharedOnDevice, true);
  }
  await check('a', false);
  assert.equal(cards.protection(f.app, cardId).hasRequirement, true);
  await check('a', true);
  await f.restart();
  await check('b', false);
  await check('a', false);
});

test('the catalog keeps verified ownerless native history and excludes bare inventory rows', async t => {
  const f = await fixture(t, 0);
  await f.store.register([{ id: 'legacy-native', nativeHistory: true, adapterId: 'pi' }, { id: 'unknown' }]);
  const scope = require('../main/conversation/history-scope.cjs').create({ app: f.app, store: f.store, identityOf: () => null });
  assert.equal(scope.readable(await f.store.get('legacy-native'), scope.actor()), true);
  const page = await scope.page();
  assert.deepEqual(page.localCatalog.items.map(item => item.id), ['legacy-native']);
  assert.deepEqual(page.chats.map(chat => chat.id), ['legacy-native']);
});

test('history pages and direct reads retain the Hub from the native segment manifest', async t => {
  const f = await fixture(t, 0), segments = require('../main/conversation/runtime-segments');
  const actor = identity(), owner = segments.scope(actor);
  const id = 'native-manifest', alias = 'native-child';
  await f.store.register([{ id, historyAliasIds: [alias], adapterId: 'pi' }]);
  const manifest = { version: 1, id, owner, hub: actor.hub, segments: [], active: { adapterId: 'pi', sessionId: alias } };
  await segments.save(f.app, manifest);
  const row = await f.store.get(id);
  const access = require('../main/conversation/history-access');
  const authorized = () => access.assertDeviceReadable(f.app, id, access.actor(f.app, actor), row);
  assert.doesNotThrow(authorized);
  const other = access.actor(f.app, identity('two'));
  assert.equal(access.assertDeviceReadable(f.app, id, other, row)?.sharedOnDevice, true);
  assert.throws(() => access.assertReadable(f.app, id, other, row));
  assert.throws(() => access.assertOwner(f.app, id, other, row));
  assert.equal(access.assertDeviceReadable(f.app, id, access.actor(f.app, null), row).sharedOnDevice, true);
  const page = await f.read();
  assert.deepEqual(page.localCatalog.items.map(item => item.id), [id]);
  assert.deepEqual(page.chats.map(chat => chat.id), [id]);
  await segments.save(f.app, { ...manifest, hub: 'https://another.invalid' });
  assert.equal(authorized().sharedOnDevice, true);
  assert.throws(() => access.assertReadable(f.app, id, access.actor(f.app, actor), row));
  const changed = await f.read({ catalogRevision: page.localCatalog.revision });
  assert.deepEqual(changed.localCatalog.items.map(row => row.id), [id]);
  assert.deepEqual(changed.chats.map(row => row.id), [id]);
});

test('managed requirement partitions enforce their logical byte limit in the catalog and on direct reads', async t => {
  const f = await fixture(t, 1), partitions = require('../main/conversation/requirement-partitions.cjs');
  const id = 'local-00000', key = require('node:crypto').createHash('sha256').update(id).digest('hex');
  const root = f.app.getPath('userData'), file = path.join(root, 'requirement-chat-partitions', key + '.json');
  const actor = identity(), owner = require('../main/platform-connections/runtime.cjs').scope(actor);
  const part = { version: 1, logicalId: id, ordinaryId: 'rq-ordinary-' + key, owner, hub: actor.hub };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(part).padEnd(4096));
  for (const method of ['statSync', 'lstatSync']) {
    const stat = fs[method];
    t.mock.method(fs, method, (target, options) => {
      const result = stat(target, options);
      if (target === file) result.size += options?.bigint ? 4096n : 4096;
      return result;
    });
  }
  async function page(expected) {
    const reply = await f.read({ refresh: true });
    assert.equal(reply.ok, true, reply.reason);
    assert.deepEqual(reply.chats.map(row => row.id), expected);
    assert.deepEqual(reply.localCatalog.items.map(row => row.id), expected);
  }
  assert.deepEqual(partitions.read(f.app, id), part);
  await page([id]);
  f.switch('b');
  await page([id]);
  f.switch('a');
  fs.appendFileSync(file, ' ');
  assert.throws(() => partitions.read(f.app, id));
  await page([]);
});

test('unreadable metadata directories and unknown native segment relationships fail the page closed', async t => {
  const f = await fixture(t, 2);
  const root = f.app.getPath('userData');
  const folder = path.join(root, 'session-memory-bindings');
  fs.writeFileSync(folder, '');
  await assert.rejects(f.read(), { code: 'ENOTDIR' });
  fs.unlinkSync(folder);
  const manifests = path.join(root, 'conversation-runtime-segments');
  fs.mkdirSync(manifests);
  fs.writeFileSync(path.join(manifests, 'a'.repeat(64) + '.json'), '{');
  await assert.rejects(f.read(), /Agent/);
});

test('removing a retired enrollment cannot hide local data or roll back the published revision', async t => {
  const f = await fixture(t, 0), account = identity(), runtime = require('../main/platform-connections/runtime.cjs');
  const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  const root = f.app.getPath('userData'), dir = path.join(root, 'session-memory-bindings');
  const backup = path.join(root, 'device-auth.json.bak');
  const profile = { hub: account.hub, clientId: 'retired' };
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, hash('old') + '.json'),
    JSON.stringify({ owner: runtime.legacyScope(profile.hub, profile.clientId, account), ids: [] }));
  fs.writeFileSync(backup, JSON.stringify({ v: 1, profiles: { [hash(account.hub).slice(0, 24)]: profile } }));
  t.mock.method(require('../main/device-auth'), 'profiles', () => []);
  await f.store.register([{ id: 'old', creator: { account: 'one', hub: account.hub } }]);
  const scope = require('../main/conversation/history-scope.cjs').create({ app: f.app, store: f.store, identityOf: () => account });
  const first = await scope.page();
  assert.equal(first.chats.length, 1);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), list = f.store.list;
  t.mock.method(f.store, 'list', async (...args) => {
    entered.resolve(); await release.promise; return list(...args);
  }, { times: 1 });
  const pending = scope.page();
  await entered.promise;
  fs.unlinkSync(backup);
  let revoked;
  try { revoked = await scope.page({ refresh: true }); } finally { release.resolve(); }
  assert.deepEqual(revoked.chats.map(row => row.id), ['old']);
  assert.ok(revoked.localCatalog.revision > first.localCatalog.revision);
  assert.deepEqual((await pending).chats.map(row => row.id), ['old']);
  const next = await scope.page();
  assert.deepEqual(next.chats.map(row => row.id), ['old']);
  assert.equal(next.localCatalog.revision, revoked.localCatalog.revision);
});

test('concurrent catalog refreshes cannot publish older membership after a newer SQLite revision', async t => {
  const f = await fixture(t, 1);
  const scope = require('../main/conversation/history-scope.cjs').create({ app: f.app, store: f.store, identityOf: () => identity() });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), catalog = f.store.catalog;
  t.mock.method(f.store, 'catalog', async (...args) => {
    const snapshot = await catalog(...args);
    entered.resolve(); await release.promise; return snapshot;
  }, { times: 1 });
  const pending = scope.page({ refresh: true });
  await entered.promise;
  await f.store.register([{ id: 'new', creator: { account: 'one', hub: identity().hub } }]);
  let fresh;
  try { fresh = await scope.page({ refresh: true }); } finally { release.resolve(); }
  assert.equal(fresh.chats.length, 2);
  const older = await pending;
  assert.equal(older.chats.length, 2);
  assert.ok(older.localCatalog.revision >= fresh.localCatalog.revision);
});

test('ordinary device metadata pages survive A to B to A and cold store reopen without account discovery', async t => {
  const f = await fixture(t);
  let workspace;
  for (const account of ['a', 'b', 'a']) {
    f.switch(account);
    const rows = []; let after, catalog;
    do {
      const reply = await f.read({ limit: 17, after, catalogRevision: catalog?.revision });
      assert.equal(reply.ok, true);
      assert.ok(reply.chats.length <= 17);
      if (!after) { catalog = reply.localCatalog; assert.equal(catalog.items.length, 123); }
      else assert.equal(Object.hasOwn(reply.localCatalog, 'items'), false);
      workspace ||= reply.localCatalog.workspace;
      if (account === 'a') assert.equal(reply.localCatalog.workspace, workspace);
      else assert.notEqual(reply.localCatalog.workspace, workspace);
      rows.push(...reply.chats); after = reply.next;
    } while (after);
    assert.equal(rows.length, 123);
    assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
    assert.ok(rows.every(row => row.localReplica === true && row.id.startsWith('local-')));
    assert.ok(catalog.items.every(row => !Object.hasOwn(row, 'title') && !Object.hasOwn(row, 'creator')));
    await f.restart();
  }
  assert.deepEqual(f.counters, { native: 0, external: 0 }, 'cached local pages cannot wait for auth, Hub or runtime discovery');
});

test('native refresh discovers more than fifty real Pi archives and retains the cached page on inventory failure', async t => {
  const f = await fixture(t, 0);
  const sessions = require('../main/pi-session/session');
  const archiveState = require('../main/pi-session/archive-state');
  const folder = path.join(f.app.getPath('userData'), 'pi-agent', 'sessions', 'fixture');
  fs.mkdirSync(folder, { recursive: true });
  for (let i = 0; i < 83; i++) fs.writeFileSync(path.join(folder, 'saved-' + i + '.jsonl'), [
    { type: 'session', id: 'saved-' + i, cwd: folder, timestamp: new Date(10000 + i).toISOString() },
    { type: 'message', message: { role: 'user', content: 'Synthetic native question ' + i, timestamp: 10000 + i } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  archiveState.setArchived(path.join(f.app.getPath('userData'), 'pi-agent'), 'saved-1', true);
  const segments = require('../main/conversation/runtime-segments');
  const owner = require('./helpers/platform-session-fixture.cjs').identity();
  await f.store.register(Array.from({ length: 83 }, (_, i) => ({ id: 'saved-' + i,
    archived: i === 1, creator: { account: 'one', hub: owner.hub }, workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) })));
  await segments.save(f.app, { version: 1, id: 'saved-0', owner: segments.scope(owner), title: 'Canonical original title',
    cwd: folder, at: 10000, prefix: { messages: [], tools: [] },
    active: { sessionId: 'runner-canonical', adapterId: 'harness2', path: 'runner-canonical' },
    segments: [{ sessionId: 'saved-0', adapterId: 'pi', path: path.join(folder, 'saved-0.jsonl') }] });
  f.discover(sessions.history, sessions.archivedHistory);
  const refreshed = await f.read({ refresh: true, limit: 50 });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.refreshError, undefined);
  assert.equal(refreshed.localCatalog.items.length, 83);
  assert.equal(refreshed.localCatalog.items.find(row => row.id === 'saved-1').archived, true);
  assert.equal(refreshed.chats.length, 50);
  const tail = await f.read({ after: refreshed.next, limit: 50 });
  assert.equal(tail.chats.length, 32);
  assert.equal(new Set([...refreshed.chats, ...tail.chats].map(row => row.id)).size, 82);
  const canonical = [...refreshed.chats, ...tail.chats].find(row => row.id === 'saved-0');
  assert.equal(canonical.title, 'Canonical original title');
  assert.equal(canonical.adapterId, 'harness2');
  assert.ok(canonical.historyAliasIds.includes('runner-canonical'));
  const access = require('../main/conversation/history-access');
  access.assertOwner(f.app, canonical.id, access.actor(f.app, owner), canonical);
  assert.throws(() => access.assertOwner(f.app, canonical.id,
    access.actor(f.app, require('./helpers/platform-session-fixture.cjs').identity('two')), canonical), /账号/);
  assert.equal(f.counters.external, 0);
  assert.equal(f.counters.native, 1, 'paging does not rescan any native transcript');
  const other = await fixture(t, 3);
  other.discover(async () => { throw Error('Native engine unavailable'); });
  const retained = await other.read({ refresh: true });
  assert.equal(retained.ok, true);
  assert.equal(retained.chats.length, 3);
  assert.match(retained.refreshError, /Native engine unavailable/);
});

test('desktop history IPC includes ordinary chats across accounts in local, merged and archived views', async t => {
  const f = await fixture(t, 2), handlers = new Map(), event = desktopEvent();
  const auth = require('../main/device-auth'), { scope } = require('../main/platform-connections/runtime.cjs');
  let current = identity();
  t.mock.method(auth, 'identity', () => current);
  t.mock.method(auth, 'session', () => current.session);
  t.mock.method(auth, 'profiles', () => []);
  t.mock.method(auth, 'localOwner', () => scope(current));
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  require('../main/pi-session/environment-ipc').install({ app: f.app, session: f.bridge, ipcMain });
  require('../main/pi-session/history-ipc').install({ app: f.app, session: f.bridge, ipcMain, BrowserWindow: {} });
  f.bridge.setExternalHistory({ history: async () => ({ ok: true, chats: [] }) });
  await f.store.register([{ id: 'private-task', creator: { account: 'one', hub: current.hub },
    historyProtection: 'account', workOwner: scope(current), adapterId: 'pi', at: 8, count: 1 }]);
  await f.store.lifecycle('local-00001', 'archive');
  const read = (opts, caller = event) => handlers.get('pi-session-history')(caller, opts);
  const archived = (caller = event) => handlers.get('pi-session-history-archived')(caller);
  const ids = result => { assert.equal(result.ok, true, result.reason); return result.chats.map(row => row.id).sort(); };
  for (const account of ['b', 'a']) {
    f.switch(account);
    current = account === 'a' ? identity() : identity('two');
    const active = ['local-00000', 'private-task'];
    const local = await read({ source: 'local' });
    assert.ok(local.localCatalog.items.some(row => row.id === 'local-00000'));
    assert.deepEqual(ids(local), active);
    const merged = await read();
    assert.deepEqual(ids(merged), active);
    assert.ok(merged.chats.every(row => !Object.hasOwn(row, 'workOwner')));
    assert.ok(merged.lifecycle.some(row => row.id === 'local-00001'));
    assert.deepEqual(ids(await read({ source: 'account' })), []);
    assert.deepEqual(ids(await read({ source: 'local', archived: true })), ['local-00001']);
    assert.deepEqual(ids(await archived()), ['local-00001']);
    if (account === 'b') {
      const childFrame = { ...event, senderFrame: {} };
      const child = await read({ source: 'local' }, childFrame);
      assert.equal(child.ok, false);
      assert.equal(child.localCatalog, undefined);
      const childMerged = await read(undefined, childFrame);
      assert.deepEqual(ids(childMerged), []);
      assert.ok(childMerged.lifecycle.every(row => !row.localReplica));
      assert.deepEqual(ids(await archived(childFrame)), []);
    }
  }
});

test('trusted signed-out desktop can browse native rows and stale discovery cannot repaint another account', async t => {
  const f = await fixture(t, 42), handlers = new Map();
  const auth = require('../main/device-auth');
  const previous = Object.fromEntries(['identity', 'session', 'profiles', 'localOwner'].map(key => [key, auth[key]]));
  auth.identity = () => null; auth.session = () => ''; auth.profiles = () => []; auth.localOwner = () => '';
  t.after(() => Object.assign(auth, previous));
  require('../main/pi-session/environment-ipc').install({ app: f.app, session: f.bridge,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) } });
  const read = options => handlers.get('pi-session-history')(desktopEvent(), options);
  f.switch(null);
  const anonymous = await read({ source: 'local' });
  assert.equal(anonymous.ok, true);
  assert.equal(anonymous.chats.length, 42);
  assert.equal((await read()).ok, false, 'remote/default requests still require an authenticated actor');
  let release;
  const initial = identity();
  auth.identity = () => initial; auth.session = () => initial.session;
  auth.localOwner = () => require('../main/platform-connections/runtime.cjs').scope(initial);
  f.switch('a');
  const viewer = { hub: initial.hub, user: 'one' };
  const expired = await read({ source: 'local', viewer, workspace: anonymous.localCatalog.workspace,
    catalogRevision: anonymous.localCatalog.revision, refresh: true });
  assert.equal(expired.ok, false); assert.equal(expired.code, 'LOCAL_HISTORY_WORKSPACE_CHANGED');
  assert.deepEqual(expired.chats, []); assert.equal(expired.localCatalog, undefined);
  const restored = await read({ source: 'local', viewer });
  assert.equal(restored.ok, true, restored.reason);
  assert.notEqual(restored.localCatalog.workspace, anonymous.localCatalog.workspace);
  assert.equal(restored.chats.length, 42);
  for (const mismatch of [{ ...viewer, user: 'two' }, { ...viewer, hub: 'https://other.invalid' }]) {
    for (const source of ['local', 'account']) {
      const denied = await read({ source, viewer: mismatch });
      assert.equal(denied.ok, false); assert.equal(denied.code, undefined);
      assert.deepEqual(denied.chats, []); assert.equal(denied.localCatalog, undefined);
    }
  }
  await f.store.register([{ id: 'account-private', historyAliasIds: ['private-alias'], historyProtection: 'account',
    workOwner: auth.localOwner(), adapterId: 'pi', creator: { hub: viewer.hub, account: viewer.user }, at: 100 }]);
  assert.ok((await read({ source: 'local', viewer })).localCatalog.items.some(item => item.id === 'account-private'));
  for (const retainedOffline of [false, true]) {
    if (retainedOffline) {
      auth.identity = () => ({ hub: initial.hub, clientId: initial.clientId }); auth.session = () => ''; f.switch(null);
      assert.equal(require('../main/conversation/history-access').actor(f.app).authenticated, false);
      assert.ok(require('../main/conversation/history-access').actor(f.app).readScope);
    }
    const guest = { hub: viewer.hub, user: '' };
    const page = await read({ source: 'local', viewer: guest, limit: 2 });
    assert.equal(page.ok, true, page.reason);
    assert.equal(page.localCatalog.workspace, anonymous.localCatalog.workspace);
    assert.equal(page.localCatalog.items.length, 43);
    assert.ok(page.localCatalog.items.some(item => item.id === 'account-private' && item.historyAliasIds.includes('private-alias')));
    assert.equal(page.chats.length, 2); assert.ok(page.chats.every(item => item.id.startsWith('local-') || item.id === 'account-private'));
    const more = await read({ source: 'local', viewer: guest, after: page.next, limit: 2,
      workspace: page.localCatalog.workspace, catalogRevision: page.localCatalog.revision });
    assert.ok(more.ok && more.chats.every(item => item.id.startsWith('local-')));
    assert.equal(more.localCatalog.items, undefined);
    assert.equal((await read({ source: 'account', viewer: guest })).ok, false);
  }
  auth.identity = () => initial; auth.session = () => initial.session; f.switch('a');
  f.discover(() => new Promise(resolve => { release = resolve; }));
  const pending = read({ source: 'local', refresh: true });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  const nextIdentity = identity('two');
  auth.identity = () => nextIdentity; auth.session = () => nextIdentity.session;
  auth.localOwner = () => require('../main/platform-connections/runtime.cjs').scope(nextIdentity);
  f.switch('b');
  release({ ok: true, chats: [] });
  assert.equal((await pending).ok, false, 'a late reply cannot return the previous account catalog');
  const wrong = await read({ source: 'local', workspace: 'another-device-workspace' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.chats.length, 0);
});

test('concurrent refreshes share native discovery while cached pages never wait for it', async t => {
  const f = await fixture(t, 12);
  let release;
  f.discover(() => new Promise(resolve => { release = resolve; }));
  const pending = Array.from({ length: 32 }, () => f.read({ refresh: true }));
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.read()).chats.length, 12);
  assert.equal(f.counters.native, 1);
  release({ ok: true, chats: [] });
  const rows = await Promise.all(pending);
  assert.ok(rows.every(row => row.ok && row.chats.length === 12));
  assert.deepEqual(f.counters, { native: 1, external: 0 });
});

test('invalid local page options cannot trigger native discovery or change profile membership', async t => {
  const f = await fixture(t, 3);
  for (const options of [{ limit: 201 }, { after: { at: 1, id: '../bad\nidentity' } },
    { after: { at: 'not-a-timestamp', id: 'valid' } }, { workspace: 'wrong-profile' }, { catalogRevision: -1 }])
    await assert.rejects(f.read({ ...options, refresh: true }), /Invalid|workspace changed/);
  assert.deepEqual(f.counters, { native: 0, external: 0 });
  assert.equal((await f.read({ limit: 200 })).chats.length, 3);
});

test('Runner metadata inventory avoids transcript journals and keeps the existing detailed history contract', async t => {
  const f = await fixture(t, 0);
  const journal = require('../main/conversation/task-output-journal');
  const previous = journal.usedHarnesses;
  let journals = 0;
  journal.usedHarnesses = async () => { journals++; return ['pi']; };
  t.after(() => { journal.usedHarnesses = previous; });
  const adapter = require('../main/agent-runtime/runner-adapter').createRunnerRuntimeAdapter({ app: f.app,
    runnerRuntime: { rpc: async method => {
      assert.equal(method, 'runtime.sessions');
      return { ok: true, data: { runs: Array.from({ length: 123 }, (_, i) => ({
        ref: 'runner-' + i, cli: 'qwen', taskId: 'chat-' + i, state: 'done', seq: 2,
      })) } };
    } }, runtimeSpec: require('../main/agent-runtime/runtime-catalog').runtime('qwen') });
  const inventory = await adapter.history(Number.MAX_SAFE_INTEGER, { metadataOnly: true });
  assert.equal(inventory.chats.length, 123);
  assert.equal(journals, 0);
  const detailed = await adapter.history(17);
  assert.equal(detailed.chats.length, 17);
  assert.equal(journals, 17);
  assert.deepEqual(detailed.chats[0].usedHarnesses, ['qwen', 'pi']);
});

test('local catalog retains aliases and lifecycle tombstones and advances for alias-only changes', async t => {
  const f = await fixture(t, 5);
  const initial = (await f.read()).localCatalog;
  await f.store.register([{ id: 'local-00000', title: 'Stored local conversation 0', adapterId: 'pi', at: 0, count: 2,
    historyAliasIds: ['native-0', 'later-native'] }]);
  const renamed = (await f.read({ catalogRevision: initial.revision })).localCatalog;
  assert.ok(renamed.revision > initial.revision);
  assert.ok(renamed.items.find(row => row.id === 'local-00000').historyAliasIds.includes('later-native'));
  await f.store.lifecycle('native-1', 'archive');
  await f.store.lifecycle('native-2', 'delete');
  const next = await f.read({ catalogRevision: renamed.revision });
  assert.equal(next.chats.length, 3);
  assert.equal(next.localCatalog.items.length, 5);
  assert.equal(next.localCatalog.items.find(row => row.id === 'local-00001').archived, true);
  assert.equal(next.localCatalog.items.find(row => row.id === 'local-00002').deleted, true);
  assert.deepEqual((await f.read({ archived: true })).chats.map(row => row.id), ['local-00001']);
  await f.restart();
  assert.deepEqual((await f.read()).localCatalog, next.localCatalog);
});

test('downloaded cloud source locators retain resolver precedence without becoming native lifecycle aliases', async t => {
  const f = await fixture(t, 0);
  const { identity } = require('./helpers/platform-session-fixture.cjs');
  await f.store.register([{ id: 'native-direct', at: 1, historyAliasIds: ['explicit-source'], creator: { account: 'one', hub: identity().hub } }]);
  const capture = (actor, at, sourceSessionId) => f.capture({
    snapshot: () => ({ messages: [{ role: 'user', text: 'Synthetic downloaded history' }] }),
    historyRow: () => ({ id: 'account-original', title: 'Same title is not an alias', at,
      adapterId: 'pi', cloud: true, locationMode: 'remote', sourceSessionId }),
  }, actor);
  await capture(identity(), 10, 'explicit-source');
  await capture(identity('two'), 20, 'source-native');
  const first = await f.read();
  const canonical = alias => first.localCatalog.items.find(row => row.historyAliasIds.includes(alias))?.id;
  const origin = alias => first.localCatalog.items.find(row => row.originIds.includes(alias))?.id;
  const newer = first.chats.find(row => row.cached);
  assert.equal(origin('account-original'), newer.id);
  assert.equal(origin('source-native'), undefined, 'foreign account origin locators stay private');
  assert.equal(canonical('account-original'), undefined, 'an active local copy cannot shadow its executable account original');
  assert.equal(canonical('source-native'), undefined);
  assert.equal(canonical('explicit-source'), 'native-direct');
  assert.equal((await f.store.get('explicit-source')).id, 'native-direct');
  assert.equal((await f.store.messages(newer.id)).items[0].text, 'Synthetic downloaded history');
  assert.equal(canonical('Same title is not an alias'), undefined);
  await f.store.lifecycle(newer.id, 'delete');
  const deleted = await f.read({ catalogRevision: first.localCatalog.revision });
  const owner = deleted.localCatalog.items.find(row => row.originIds.includes('account-original'));
  assert.equal(owner.id, newer.id);
  assert.equal(owner.deleted, true, 'deleted source aliases obey the same resolver instead of reviving an older copy');
  assert.ok(deleted.localCatalog.items.every(row => !row.historyAliasIds.includes('account-original')),
    'deleting a local copy cannot hide or mutate its separately authorized account original');
  assert.equal(JSON.stringify(deleted.localCatalog).includes('Synthetic downloaded history'), false);
  assert.equal(JSON.stringify(deleted.localCatalog).includes('Same title'), false);
});

test('legacy account directory and explicitly imported replica remain separate through bridge, IPC and local deletion', async t => {
  const f = await fixture(t, 0), handlers = new Map();
  const actor = require('./helpers/platform-session-fixture.cjs').identity();
  const auth = require('../main/device-auth');
  const previous = Object.fromEntries(['identity', 'session', 'profiles', 'localOwner'].map(key => [key, auth[key]]));
  let current = actor, requests = 0, nativeLookups = 0;
  auth.identity = () => current; auth.session = () => current?.session || ''; auth.profiles = () => [];
  auth.localOwner = () => current ? require('../main/platform-connections/runtime.cjs').scope(current) : '';
  t.after(() => Object.assign(auth, previous));
  const sync = require('../main/conversation/account-sync').create({ app: f.app,
    identityOf: () => current, localIdentityOf: () => current,
    resolveNativeSource: async () => { nativeLookups++; return null; },
    fetch: async () => {
      requests++;
      return new Response(JSON.stringify({ items: Array.from({ length: 124 }, (_, i) => ({
        id: i === 0 ? 'acct-original' : 'acct-' + String(i).padStart(3, '0'),
        title: 'Original account conversation ' + i, sourceClientId: actor.clientId,
        sourceSessionId: 'original-' + i, canSend: true, archived: i === 123,
        messageCount: 2, updatedAt: new Date(Date.UTC(2026, 10, 10) - Math.floor(i / 2) * 1000).toISOString(), state: 'idle',
      })), cursor: 124, hasMore: false }));
    } });
  t.after(() => sync.close());
  f.bridge.setExternalHistory({ history: options => sync.history(options) });
  require('../main/pi-session/environment-ipc').install({ app: f.app, session: f.bridge,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) } });
  const read = options => handlers.get('pi-session-history')(null, options);
  const first = await read({ source: 'account', limit: 17 });
  assert.equal(first.ok, true);
  const original = first.chats.find(row => row.id === 'acct-original');
  assert.ok(original?.accountProjection);
  assert.equal(original.accountCanSend, true);
  await f.store.register([{ id: 'explicitly-imported-copy', cached: true, importedHistory: true,
    source: { id: original.id, hub: actor.hub, account: 'one' }, title: original.title }]);
  await f.store.cache('explicitly-imported-copy', [{ role: 'user', text: 'Downloaded synthetic transcript' }],
    { expectedRevision: 0, complete: true });
  const copy = (await f.read()).chats[0];
  assert.ok(copy.cached && copy.id !== original.id);
  const all = [...first.chats]; let after = first.next;
  while (after) {
    const page = await read({ source: 'account', limit: 17, after });
    assert.equal(page.ok, true); all.push(...page.chats); after = page.next;
  }
  assert.equal(all.length, 123); assert.equal(new Set(all.map(row => row.id)).size, 123);
  assert.deepEqual(all.map(row => row.id), Array.from({ length: 123 }, (_, i) =>
    i === 0 ? 'acct-original' : 'acct-' + String(i).padStart(3, '0')).sort((left, right) => {
      const index = id => id === 'acct-original' ? 0 : Number(id.slice(5));
      return Math.floor(index(left) / 2) - Math.floor(index(right) / 2) || (left < right ? 1 : -1);
    }), 'ISO timestamps and equal-time IDs keep stable chronological keyset pages');
  assert.ok(all.every(row => row.accountProjection && !row.localReplica && row.id !== copy.id));
  assert.equal(nativeLookups, 0, 'account-only directory pages never probe a native source');
  assert.equal(requests, 1, 'existing authorized directory cache serves every metadata page');
  assert.equal(f.counters.native, 0);
  const archived = await read({ source: 'account', archived: true, limit: 200 });
  assert.deepEqual(archived.chats.map(row => row.id), ['acct-123']);
  await f.store.lifecycle(copy.id, 'delete');
  const retained = await read({ source: 'account', limit: 200 });
  assert.equal(retained.chats.find(row => row.id === original.id)?.accountCanSend, true);
  assert.equal((await f.read()).chats.length, 0);
  current = null;
  assert.equal((await read({ source: 'account' })).ok, false);
  assert.equal(requests, 1, 'anonymous account reads fail before consulting the provider');
  assert.equal((await read({ source: 'local' })).ok, false);
});

test('ten thousand local rows support bounded pages and concurrent metadata reads without transcript access', async t => {
  const f = await fixture(t, 10020);
  const initial = await f.read({ limit: 50 });
  assert.equal(initial.localCatalog.items.length, 10020);
  assert.equal(initial.chats.length, 50);
  const start = performance.now();
  let heartbeat = 0;
  const timer = setInterval(() => heartbeat++, 1);
  const pages = await Promise.all(Array.from({ length: 64 }, () => f.read({ limit: 50,
    after: initial.next, catalogRevision: initial.localCatalog.revision })));
  clearInterval(timer);
  for (const page of pages) {
    assert.equal(page.chats.length, 50);
    assert.equal(Object.hasOwn(page.localCatalog, 'items'), false);
    assert.equal(page.chats.some(row => initial.chats.some(first => first.id === row.id)), false);
  }
  assert.ok(heartbeat > 0, 'SQLite metadata reads stay in the worker instead of blocking the main event loop');
  assert.deepEqual(f.counters, { native: 0, external: 0 });
  t.diagnostic(JSON.stringify({ catalogRows: 10020, concurrentPages: 64, pageSize: 50,
    elapsedMs: Math.round(performance.now() - start), heartbeat }));
});

test('desktop history IPC does not require a retired registration for local chats', async t => {
  const f = await fixture(t, 0), root = f.app.getPath('userData'), handlers = new Map();
  const auth = require('../main/device-auth'), runtime = require('../main/platform-connections/runtime.cjs');
  const crypto = require('node:crypto'), account = identity(), otherHub = 'https://other.invalid';
  let current = account;
  t.mock.method(auth, 'identity', () => current);
  t.mock.method(auth, 'session', () => current.session);
  t.mock.method(auth, 'profiles', () => [{ hub: account.hub, clientId: 'still-enrolled' }]);
  const hub = account.hub, backup = 'backup-client', origin = 'source-client', viewer = 'viewer-client';
  const scope = (hub, uid, clientId) => JSON.stringify([hub, 'account:' + uid, clientId]);
  const directoryFile = path.join(root, 'account-conversations-sync', 'outbox.json');
  const directory = require('../main/conversation/account-sync-store').create(directoryFile);
  directory.saveDirectory(scope(hub, 'one', viewer), [{ id: 'account-row', sourceClientId: origin }], 1);
  directory.saveDirectory(scope(otherHub, 'one', 'other-hub-client'), [{ id: 'other-hub' }], 1);
  directory.saveDirectory(scope(hub, 'two', 'other-account-client'), [{ id: 'other-account' }], 1);
  directory.close();
  // Seed the pre-upgrade checkpoint directly. Current clients never write it.
  const previous = new (require('node:sqlite').DatabaseSync)(directoryFile + '.sqlite');
  try {
    previous.exec('CREATE TABLE checkpoints(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    previous.prepare('INSERT INTO checkpoints VALUES (?, ?)').run(
      JSON.stringify([hub, 'account:one', 'checkpoint-client', 'old-chat']), '{}');
  } finally { previous.close(); }
  fs.writeFileSync(path.join(root, 'device-auth.json.bak'), JSON.stringify({ v: 1, profiles: {
    [crypto.createHash('sha256').update(hub).digest('hex').slice(0, 24)]: { hub, clientId: backup } } }));
  const dir = path.join(root, 'session-memory-bindings');
  fs.mkdirSync(dir);
  const values = [
    ['backup', backup], ['viewer', viewer], ['source', origin], ['checkpoint', 'checkpoint-client'],
    ['mixed', origin, { workOwner: runtime.legacyScope(hub, 'still-enrolled', account) }],
    ['unknown', 'unknown-device'], ['wrong-route-hub', 'other-hub-client'], ['wrong-route-account', 'other-account-client'],
    ['private-memory', origin, {}, ['private']], ['restricted', origin, { historyProtection: 'account' }],
    ['imported', origin, { importedHistory: true }], ['draft', origin, { workOnly: true }],
    ['wrong-creator', origin, { creator: { account: 'two', hub } }],
  ];
  for (const [id, client, extra, ids = []] of values) {
    const hash = crypto.createHash('sha256').update(id).digest('hex');
    fs.writeFileSync(path.join(dir, hash + '.json'), JSON.stringify({ owner: runtime.legacyScope(hub, client, account), ids }));
    await f.store.register([{ id, at: 100, creator: { account: 'one', hub }, adapterId: 'pi', ...extra }]);
  }
  require('../main/pi-session/environment-ipc').install({ app: f.app, session: f.bridge,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) } });
  const read = options => handlers.get('pi-session-history')(desktopEvent(), { source: 'local', ...options });
  const own = await read(), expected = values.map(([id]) => id).filter(id => id !== 'imported').sort();
  assert.equal(own.ok, true, own.reason);
  assert.deepEqual(own.localCatalog.items.map(row => row.id).sort(), expected);
  assert.deepEqual(own.chats.map(row => row.id).sort(), expected);
  const access = require('../main/conversation/history-access');
  const row = await f.store.get('source'), actor = access.actor(f.app, account);
  assert.equal(access.assertDeviceReadable(f.app, row.id, actor, row).sharedOnDevice, true);
  const forged = await read({ viewer: { hub, user: 'two' } });
  assert.equal(forged.ok, false);
  assert.deepEqual(forged.chats, []);
  const stale = await read({ workspace: 'stale-signed-in-workspace' });
  assert.equal(stale.code, 'LOCAL_HISTORY_WORKSPACE_CHANGED');
  assert.throws(() => access.assertReadable(f.app, row.id, actor, row));
  assert.throws(() => access.assertOwner(f.app, row.id, actor, row));
  f.switch('b'); current = identity('two');
  assert.deepEqual((await read()).chats.map(row => row.id).sort(), expected);
  f.switch('a'); current = account;
  assert.deepEqual((await read()).chats.map(row => row.id).sort(), expected);

  const file = path.join(root, 'device-auth.json.bak'), bytes = fs.readFileSync(file);
  fs.unlinkSync(file);
  const afterRemoval = await read({ refresh: true, catalogRevision: own.localCatalog.revision });
  assert.ok(afterRemoval.chats.some(row => row.id === 'backup'));
  assert.ok(afterRemoval.localCatalog.items.some(row => row.id === 'backup'));
  fs.writeFileSync(file, bytes);
  const restored = await read({ refresh: true, catalogRevision: afterRemoval.localCatalog.revision });
  assert.deepEqual(restored.chats.map(row => row.id).sort(), expected);
  assert.deepEqual(restored.localCatalog.items.map(row => row.id).sort(), expected);
});

function batchListReplies(t, store, count) {
  const list = store.list;
  let replies = 0, release;
  const together = new Promise(resolve => { release = resolve; });
  t.mock.method(store, 'list', async (...args) => {
    const result = await list(...args);
    if (++replies === count) release();
    await together;
    return result;
  });
}

test('a page shares alias scans in small synchronous groups and yields after a slow scan', async t => {
  const f = await fixture(t, 20), first = await f.read({ limit: 2 });
  const segments = require('../main/conversation/runtime-segments'), identities = segments.identities;
  let now = performance.now() + 100, scanning = false, overlaps = 0;
  t.mock.method(performance, 'now', () => now);
  const scans = t.mock.method(segments, 'identities', app => {
    if (scanning) overlaps++;
    scanning = true;
    setImmediate(() => { scanning = false; });
    now += 9;
    return identities(app);
  });
  const next = await f.read({ limit: 11, after: first.next, catalogRevision: first.localCatalog.revision });
  assert.equal(next.chats.length, 11);
  assert.ok(next.next, 'the lookahead still determines the next cursor');
  assert.equal(scans.mock.callCount(), 3, 'the 12 live checks need one scan per four rows');
  assert.equal(overlaps, 0, 'a second scan cannot start in the same turn after a slow scan');
});

test('a page rechecks alias permissions after yielding even on same-size timestamp collisions', async t => {
  const f = await fixture(t, 14), first = await f.read({ limit: 10 });
  const target = first.chats[7], alias = target.historyAliasIds[0];
  const file = path.join(f.app.getPath('userData'), 'session-memory-bindings',
    require('node:crypto').createHash('sha256').update(alias).digest('hex') + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"ids":[]}');
  const baseline = await f.read({ limit: 10, refresh: true });
  const lstat = fs.lstatSync, before = lstat(file, { bigint: true });
  t.mock.method(fs, 'lstatSync', (name, options) =>
    name === file && options?.bigint ? before : lstat(name, options));
  let now = performance.now() + 100;
  t.mock.method(performance, 'now', () => now);
  const access = require('../main/conversation/history-access'), authorize = access.authorizedRows;
  let changed = false, checked = false;
  t.mock.method(access, 'authorizedRows', (...args) => {
    const visible = authorize(...args);
    if (!changed) {
      now += 9;
      setImmediate(() => {
        fs.writeFileSync(file, '{"ids":{}}');
        changed = true;
      });
    }
    if (args[1].some(row => row.id === target.id)) {
      assert.ok(changed);
      assert.ok(!visible.some(row => row.id === target.id));
      checked = true;
    }
    return visible;
  });
  const result = await f.read({ limit: 10, catalogRevision: baseline.localCatalog.revision });
  assert.ok(checked, 'the next group checked the affected row before final catalog confirmation');
  assert.ok(result.ok, result.reason);
  assert.ok(!result.chats.some(row => row.id === target.id));
  assert.ok(!result.localCatalog.items.some(row => row.id === target.id));
});

function observePageChecks(t) {
  const access = require('../main/conversation/history-access');
  const authorize = access.assertDeviceReadable, batch = access.authorizedRows;
  const counts = { checked: 0 };
  function add(count) {
    if (!counts.checked && count) setImmediate(() => { counts.beforeNextTurn = counts.checked; });
    counts.checked += count;
  }
  t.mock.method(access, 'assertDeviceReadable', (...args) => {
    add(1);
    return authorize(...args);
  });
  t.mock.method(access, 'authorizedRows', (...args) => {
    assert.equal(args[3], true, 'use the desktop viewer for the page');
    add(args[1].length);
    return batch(...args);
  });
  return counts;
}

test('simultaneous small pages yield while checking current ownership of their rows', async t => {
  const count = 24, f = await fixture(t, count + 10), first = await f.read({ limit: count });
  batchListReplies(t, f.store, count);
  const counts = observePageChecks(t);
  const pages = await Promise.all(first.chats.map(row => f.read({
    limit: 5, after: { at: row.replicaUpdatedAt, id: row.id }, catalogRevision: first.localCatalog.revision,
  })));
  const { checked, beforeNextTurn } = counts;
  assert.ok(pages.every(page => page.chats.length === 5));
  assert.equal(checked, count * 6, 'Every returned row, including the lookahead, receives a live check');
  assert.ok(beforeNextTurn > 0 && beforeNextTurn < checked, 'Concurrent replies must leave room for another event-loop turn');
});

test('anonymous and authenticated windows share one per-turn budget for live history checks', async t => {
  const f = await fixture(t, 50), guest = { user: '' };
  // Keep the time limit from masking a second window's independent row allowance.
  t.mock.method(performance, 'now', () => 100);
  const accountPage = await f.read({ limit: 1 }), guestPage = await f.read({ viewer: guest, limit: 1 });
  assert.notEqual(accountPage.localCatalog.workspace, guestPage.localCatalog.workspace);
  batchListReplies(t, f.store, 2);
  const counts = observePageChecks(t);
  const more = (page, viewer) => f.read({ viewer, limit: 40, after: page.next,
    workspace: page.localCatalog.workspace, catalogRevision: page.localCatalog.revision });
  const [accountRows, guestRows] = await Promise.all([more(accountPage), more(guestPage, guest)]);
  const { checked, beforeNextTurn } = counts;
  assert.equal(accountRows.localCatalog.workspace, accountPage.localCatalog.workspace);
  assert.equal(guestRows.localCatalog.workspace, guestPage.localCatalog.workspace);
  assert.equal(accountRows.chats.length, 40);
  assert.equal(guestRows.chats.length, 40);
  assert.equal(checked, 82);
  assert.ok(beforeNextTurn > 0 && beforeNextTurn <= 32, 'Both windows together can check at most 32 rows per turn');
});

test('a delayed first page cannot return deleted chats after a newer refresh', async t => {
  const f = await fixture(t, 1);
  const scope = require('../main/conversation/history-scope.cjs').create({
    app: f.app, store: f.store, identityOf: () => identity(),
  });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), list = f.store.list;
  t.mock.method(f.store, 'list', async (...args) => {
    const batch = await list(...args);
    entered.resolve();
    await release.promise;
    return batch;
  }, { times: 1 });
  const pending = scope.page();
  await entered.promise;
  let fresh;
  try {
    await f.store.lifecycle('local-00000', 'delete');
    fresh = await scope.page({ refresh: true });
  } finally { release.resolve(); }
  assert.deepEqual(fresh.chats, []);
  assert.deepEqual(await pending, fresh);
});

test('a second writer invalidates aliases even with incremental indexing disabled', async t => {
  const f = await fixture(t, 1);
  const scope = require('../main/conversation/history-scope.cjs').create({
    app: f.app, store: f.store, identityOf: () => identity(),
  });
  const first = await scope.page();
  assert.deepEqual(first.localCatalog.items[0].historyAliasIds, ['native-0']);
  const db = new (require('node:sqlite').DatabaseSync)(path.join(f.app.getPath('userData'), 'history.sqlite'));
  try { db.exec("DELETE FROM aliases WHERE alias='native-0'"); } finally { db.close(); }
  const next = await scope.page();
  assert.deepEqual(next.localCatalog.items[0].historyAliasIds, []);
  assert.ok(next.localCatalog.revision > first.localCatalog.revision);
});

test('incremental device membership matches full reloads across joins, origin claims and account switches', async t => {
  const f = await fixture(t, 4);
  const scope = require('../main/conversation/history-scope.cjs');
  let current = identity();
  const history = scope.create({ app: f.app, store: f.store, identityOf: () => current });
  const read = async options => (await history.page(options)).localCatalog;
  const capture = (actor, id) => f.capture({
    historyRow: () => ({ id, cloud: true, locationMode: 'remote' }),
    snapshot: () => ({ messages: [{ role: 'assistant', text: 'Private reply' }] }),
  }, actor);
  await capture(current, 'cloud-original');
  await capture(identity('two'), 'second-original');
  const original = await read(), retained = structuredClone(original);
  const hasOrigin = (view, id) => view.items.some(row => row.originIds.includes(id));
  assert.ok(hasOrigin(original, 'cloud-original'));
  assert.ok(!hasOrigin(original, 'second-original'));
  const calls = [], catalog = f.store.catalog;
  t.mock.method(f.store, 'catalog', async (...args) => {
    const result = await catalog(...args);
    calls.push(result.items ? 'full' : result.changes ? 'delta' : 'unchanged');
    return result;
  });
  await f.store.join('local-00000', ['local-00001']);
  const creator = { account: 'one', hub: current.hub };
  await f.store.register([{ id: 'local-00002', creator, historyAliasIds: ['cloud-original'] },
    { id: '新对话', creator }, { id: '📚', creator }, { id: '\ue000', creator }]);
  await f.store.lifecycle('native-3', 'archive');
  const next = await read();
  assert.deepEqual(original, retained);
  assert.ok(!hasOrigin(next, 'cloud-original'));
  assert.equal(next.items.find(row => row.id === 'local-00001').deleted, true);
  assert.ok(next.items.find(row => row.id === 'local-00000').historyAliasIds.includes('native-1'));
  assert.equal(next.items.find(row => row.id === 'local-00003').archived, true);
  current = identity('two');
  const other = await read();
  assert.ok(hasOrigin(other, 'second-original'));
  assert.ok(!hasOrigin(other, 'cloud-original'));
  current = identity();
  assert.deepEqual((await read()).items, next.items);
  const disabled = process.env.SODUWORK_DISABLE_HISTORY_CATALOG_INDEX === '1';
  assert.deepEqual(calls, disabled ? ['full', 'full', 'full'] : ['delta', 'unchanged', 'unchanged']);
  assert.deepEqual((await read({ refresh: true })).items, next.items);
  assert.equal(calls.at(-1), 'full');
});

test('a continuation page discards its lookahead when an alias becomes unreadable during the read', async t => {
  const f = await fixture(t, 9);
  const first = await f.read({ limit: 2 });
  const target = first.chats[1].id, alias = first.chats[1].historyAliasIds[0];
  const key = require('node:crypto').createHash('sha256').update(alias).digest('hex');
  const file = path.join(f.app.getPath('userData'), 'session-memory-bindings', key + '.json');
  const list = f.store.list;
  t.mock.method(f.store, 'list', async (...args) => {
    const batch = await list(...args);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{');
    return batch;
  }, { times: 1 });
  const reply = await f.read({ limit: 2, catalogRevision: first.localCatalog.revision });
  assert.ok(reply.ok, reply.reason);
  assert.ok(reply.localCatalog.revision > first.localCatalog.revision);
  assert.equal(reply.localCatalog.items.some(row => row.id === target), false);
  assert.equal(reply.chats.some(row => row.id === target), false);
  fs.unlinkSync(file);
  const recovered = await f.read({ limit: 2, catalogRevision: reply.localCatalog.revision });
  assert.ok(recovered.chats.some(row => row.id === target));
});

test('a delayed refresh cannot overwrite a newer external writer snapshot at the same revision', async t => {
  const f = await fixture(t, 2);
  const history = require('../main/conversation/history-scope.cjs').create({
    app: f.app, store: f.store, identityOf: () => identity(),
  });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), catalog = f.store.catalog;
  t.mock.method(f.store, 'catalog', async (...args) => {
    const result = await catalog(...args);
    entered.resolve(); await release.promise;
    return result;
  }, { times: 1 });
  const delayed = history.page({ refresh: true });
  await entered.promise;
  let fresh;
  try {
    const file = path.join(f.app.getPath('userData'), 'history.sqlite');
    const db = new (require('node:sqlite').DatabaseSync)(file);
    try { db.exec("DELETE FROM aliases WHERE alias='native-0'"); } finally { db.close(); }
    fresh = await history.page({ refresh: true });
  } finally { release.resolve(); }
  assert.deepEqual(fresh.localCatalog.items[0].historyAliasIds, []);
  const later = await delayed;
  assert.deepEqual(later.localCatalog.items, fresh.localCatalog.items);
  assert.deepEqual((await history.page()).localCatalog.items, fresh.localCatalog.items);
});

test('a metadata rebuild takes its place in SQLite snapshot order when a refresh overlaps it', async t => {
  const f = await fixture(t, 1), owner = identity();
  const history = require('../main/conversation/history-scope.cjs').create({
    app: f.app, store: f.store, identityOf: () => owner,
  });
  await history.page();
  require('../main/conversation/session-memory').bind(f.app, 'local-00000', owner, ['private']);
  const pauses = [0, 1].map(() => ({ ready: Promise.withResolvers(), resume: Promise.withResolvers() }));
  const catalog = f.store.catalog;
  let calls = 0;
  t.mock.method(f.store, 'catalog', async (...args) => {
    const pause = pauses[calls++], result = await catalog(...args);
    if (pause) { pause.ready.resolve(); await pause.resume.promise; }
    return result;
  });
  const rebuilding = history.page();
  await pauses[0].ready.promise;
  const refreshing = history.page({ refresh: true });
  let rebuilt;
  try {
    await pauses[1].ready.promise;
    await f.store.register([{ id: 'new', creator: { account: 'one', hub: owner.hub } }]);
    pauses[0].resume.resolve();
    rebuilt = await rebuilding;
  } finally {
    for (const pause of pauses) pause.resume.resolve();
  }
  const completed = await refreshing;
  assert.equal(rebuilt.localCatalog.items.length, 2);
  assert.deepEqual(completed.localCatalog.items, rebuilt.localCatalog.items);
  assert.deepEqual((await history.page()).localCatalog.items, rebuilt.localCatalog.items);
});

for (const method of ['list', 'directory', 'lifecycleRows']) {
  for (const refresh of [false, true]) {
    test(`a delayed ${method} read observes an archive ${refresh ? 'with' : 'without'} a concurrent refresh`, async t => {
      const f = await fixture(t, 1);
      const scope = require('../main/conversation/history-scope.cjs').create({
        app: f.app, store: f.store, identityOf: () => identity(),
      });
      const read = () => method === 'list' ? scope.page() : method === 'directory' ? scope.directory(0, 10) : scope.lifecycleRows();
      const original = f.store[method];
      t.mock.method(f.store, method, async (...args) => {
        const stale = await original(...args);
        await f.store.lifecycle('local-00000', 'archive');
        if (refresh) await scope.page({ refresh: true });
        return stale;
      }, { times: 1 });
      const result = await read();
      assert.deepEqual(result, await read());
    });
  }
}

test('repeated writes during a page read stop after one retry and allow a later clean read', async t => {
  const f = await fixture(t, 1);
  const scope = require('../main/conversation/history-scope.cjs').create({
    app: f.app, store: f.store, identityOf: () => identity(),
  });
  const list = f.store.list;
  const actions = ['archive', 'restore'];
  const reads = t.mock.method(f.store, 'list', async (...args) => {
    const stale = await list(...args);
    await f.store.lifecycle('local-00000', actions.shift());
    return stale;
  }, { times: 2 });
  await assert.rejects(scope.page(), /会话归属正在变化/);
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual((await scope.page()).chats.map(row => row.id), ['local-00000']);
});

test('an external alias change during a page read is detected without a concurrent refresh', async t => {
  const f = await fixture(t, 1);
  const scope = require('../main/conversation/history-scope.cjs').create({
    app: f.app, store: f.store, identityOf: () => identity(),
  });
  const list = f.store.list;
  t.mock.method(f.store, 'list', async (...args) => {
    const stale = await list(...args);
    const db = new (require('node:sqlite').DatabaseSync)(path.join(f.app.getPath('userData'), 'history.sqlite'));
    try { db.exec("DELETE FROM aliases WHERE alias='native-0'"); } finally { db.close(); }
    return stale;
  }, { times: 1 });
  const page = await scope.page();
  assert.deepEqual(page.localCatalog.items[0].historyAliasIds, []);
  assert.deepEqual(page.chats[0].historyAliasIds, []);
});

test('a binding damaged while waiting for SQLite confirmation cannot expose the old page', async t => {
  const f = await fixture(t, 1);
  const scope = require('../main/conversation/history-scope.cjs').create({
    app: f.app, store: f.store, identityOf: () => identity(),
  });
  const version = f.store.catalogVersion;
  t.mock.method(f.store, 'catalogVersion', async () => {
    const result = await version();
    const digest = require('node:crypto').createHash('sha256').update('native-0').digest('hex');
    const dir = path.join(f.app.getPath('userData'), 'session-memory-bindings');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, digest + '.json'), '{');
    return result;
  }, { times: 1 });
  await assert.rejects(scope.page(), /会话归属已变化/);
  const next = await scope.page();
  assert.deepEqual(next.chats, []);
  assert.deepEqual(next.localCatalog.items, []);
});
