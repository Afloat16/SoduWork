'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { create, createWorker } = require('../main/conversation/replica-store.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-replica-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'history.sqlite');
}

test('incomplete import quota rejects new bytes while allowing exact durable retries', t => {
  const file = fixture(t), body = Buffer.from(JSON.stringify([{ role: 'user', text: 'preserved' }]));
  const pointer = { sha256: require('node:crypto').createHash('sha256').update(body).digest('hex'), size: body.length };
  const store = create(file, { maxImportBytes: body.length });
  try {
    store.importChunk('first', pointer, 0, body.toString('base64'));
    assert.equal(store.importChunk('first', pointer, 0, body.toString('base64')).ok, true);
    assert.throws(() => store.importChunk('second', pointer, 0, body.toString('base64')), /storage budget/);
    store.sealImport('first', pointer, { title: 'one' });
    assert.equal(store.messages('first').items[0].text, 'preserved');
    assert.equal(store.importChunk('second', pointer, 0, body.toString('base64')).ok, true);
  } finally { store.close(); }
});
test('device lifecycle survives account changes, stale snapshots and restart', t => {
  const file = fixture(t);
  let store = create(file);
  const workspace = store.workspace();
  store.register([{ id: 'local-1', title: 'original', creator: { account: 'alice' }, historyAliasIds: ['native-1'], at: 1 }]);
  store.cache('local-1', [{ role: 'assistant', text: 'retained history' }], { expectedRevision: 0 });
  const archived = store.lifecycle('native-1', 'archive', { account: 'bob', secret: 'must-not-persist' });
  assert.equal(archived.conversation.archived, true);
  assert.equal(store.list({ archived: true }).items[0].creator.account, 'alice');
  store.lifecycle('local-1', 'delete', { account: 'bob' });
  const revision = store.get('local-1').replicaRevision;
  assert.equal(store.lifecycle('native-1', 'delete', { account: 'alice' }).unchanged, true);
  store.close();
  store = create(file);
  try {
    assert.equal(store.workspace(), workspace);
    store.register([{ id: 'native-1', creator: { account: 'bob' }, archived: false, at: 9 }]);
    assert.equal(store.get('native-1').creator.account, 'alice');
    assert.equal(store.get('native-1').replicaRevision, revision);
    assert.equal(store.list().items.length, 0);
    assert.equal(store.list({ archived: true }).items.length, 0);
    assert.equal(store.messages('local-1').items.length, 0);
    assert.equal(store.cache('local-1', [{ role: 'user', text: 'late response' }], { expectedRevision: 0 }).stale, true);
    assert.throws(() => store.lifecycle('native-1', 'restore'), /explicit restoration/);
    assert.equal(store.changes().find(row => row.action === 'archive').actor.account, 'bob');
    assert.equal(JSON.stringify(store.changes()).includes('must-not-persist'), false);
  } finally { store.close(); }
});
test('replaying a projected history row preserves its catalog revision until metadata changes', t => {
  const store = create(fixture(t));
  try {
    const [row] = store.register([{ id: 'local', title: 'First', historyAliasIds: ['native'], at: 1 }]);
    store.saveDeviceHistory(row.id, { snapshot: { messages: [], tools: [] } }, { expectedRevision: row.replicaRevision });
    const generation = store.previewGeneration(row.id);
    const replay = current => store.register([current], { expectedRevision: current.revision })[0];
    assert.deepEqual(replay(replay(row)), row);
    assert.deepEqual(store.previewGeneration(row.id), generation);
    assert.deepEqual(store.changes(row.revision), []);

    const changed = replay({ ...row, title: 'Second' });
    assert.ok(changed.revision > row.revision);
    assert.equal(store.get('native').title, 'Second');
    assert.equal(store.previewGeneration(row.id).catalog, changed.revision);
    assert.deepEqual(replay(changed), changed);
    assert.deepEqual(replay(row), changed, 'a stale replay cannot overwrite the newer title');
    assert.equal(store.changes(row.revision).length, 1);
  } finally { store.close(); }
});

test('nested metadata order does not enqueue catalog revisions, but aliases and ordered arrays do', t => {
  const store = create(fixture(t));
  try {
    const row = { id: 'stable', at: 42, modelSelection: { name: 'local', providerId: 'test' }, taskIds: ['a', 'b'] };
    const [first] = store.register([row]);
    const reordered = { ...row, modelSelection: { providerId: 'test', name: 'local' } };
    assert.deepEqual(store.register([reordered])[0], first);
    assert.equal(store.changes(first.revision).length, 0);
    const [added] = store.register([{ ...reordered, historyAliasIds: ['new'] }]);
    assert.equal(store.get('new').id, first.id);
    assert.ok(added.revision > first.revision);
    const [changed] = store.register([{ ...reordered, taskIds: ['b', 'a'] }]);
    assert.ok(changed.revision > added.revision);
    assert.equal(store.changes(first.revision).length, 2);
  } finally { store.close(); }
});

test('keyset pages retain equal timestamps without duplicates and ignore another replica lifecycle', t => {
  const store = create(fixture(t));
  try {
    store.register(Array.from({ length: 250 }, (_, i) => ({ id: 'session-' + String(i).padStart(3, '0'), at: 10 })));
    store.lifecycle('session-200', 'archive');
    store.lifecycle('session-201', 'delete');
    const found = []; let after;
    do { const page = store.list({ limit: 31, after }); found.push(...page.items.map(row => row.id)); after = page.next; } while (after);
    assert.equal(found.length, 248);
    assert.equal(new Set(found).size, 248);
    assert.equal(store.list({ archived: true }).items[0].id, 'session-200');
    assert.equal(store.get('session-202').deleted, false);
  } finally { store.close(); }
});

test('native display lookup retains opted-in tombstones across restart without claiming downloaded origins', t => {
  const file = fixture(t);
  let store = create(file);
  store.register([{ id: 'native', historyAliasIds: ['native-segment'] },
    { id: 'copy', cached: true, source: { id: 'cloud-original' }, sourceSessionId: 'copy-source' }]);
  store.lifecycle('native', 'delete');
  store.lifecycle('copy', 'delete');
  store.close();
  store = create(file);
  try {
    const ids = ['native', 'native-segment', 'copy', 'cloud-original', 'copy-source'];
    assert.deepEqual(store.nativeRows(ids), [], 'Import lookups must continue to exclude deleted archives');
    const rows = store.nativeRows(ids, { includeDeleted: true });
    assert.deepEqual(rows.map(row => row.id), ['native']);
    assert.equal(rows[0].deleted, true);
    assert.deepEqual(rows[0].historyAliasIds, ['native-segment']);
    assert.deepEqual(store.nativeRows(ids, { includeDeleted: 'true' }), [], 'Only an explicit opt-in includes tombstones');
    assert.equal(store.get('native').deleted, true);
    assert.equal(store.list().items.length, 0);
  } finally { store.close(); }
});

test('remote lifecycle lookup returns only explicit account-owned matching copies and survives reopening', t => {
  const file = fixture(t);
  let store = create(file);
  const copy = (id, extra = {}) => ({ id, title: 'Private title must not cross this metadata query',
    cached: true, taskId: 'task-' + id, source: { id: 'source-' + id, account: 'alice', hub: 'https://hub.test' }, ...extra });
  store.register([copy('old', { at: 1 }), copy('new', { at: 2 }), copy('untouched'),
    copy('foreign', { source: { id: 'source-foreign', account: 'bob', hub: 'https://hub.test' } }),
    copy('native', { cached: false }), copy('deleted'), copy('unlinked', { taskId: '' })]);
  for (const id of ['old', 'new', 'foreign', 'native', 'deleted', 'unlinked']) store.lifecycle(id, 'archive');
  store.lifecycle('new', 'restore');
  store.lifecycle('deleted', 'delete');
  store.register(Array.from({ length: 300 }, (_, index) => ({ id: 'irrelevant-' + index, at: 1000 + index })));
  store.close();
  // Simulate an existing version-1 database that predates the lookup indexes.
  const existing = new (require('node:sqlite').DatabaseSync)(file);
  existing.exec('DROP INDEX replica_remote_lifecycle_source; DROP INDEX replica_remote_lifecycle_task;');
  existing.close();
  store = create(file);
  try {
    const rows = store.remoteLifecycleRows({ account: 'alice', sourceIds: ['source-old'],
      taskIds: ['task-old', 'task-new', 'task-untouched', 'task-foreign', 'task-native', 'task-deleted'] });
    assert.deepEqual(rows.map(row => row.id).sort(), ['new', 'old']);
    assert.equal(rows.find(row => row.id === 'old').archived, true);
    assert.equal(rows.find(row => row.id === 'new').archived, false);
    assert.ok(rows.every(row => row.replicaRevision > 0));
    assert.ok(rows.every(row => !Object.hasOwn(row, 'title') && !Object.hasOwn(row, 'historyAliasIds')));
    assert.deepEqual(store.remoteLifecycleRows({ account: 'alice' }), []);
    assert.throws(() => store.remoteLifecycleRows({ account: 'alice', sourceIds: Array(201).fill('id') }), /batch/);
    assert.throws(() => store.remoteLifecycleRows({ account: 'alice', taskIds: ['bad\nidentity'] }), /identity/);
  } finally { store.close(); }
});

test('worker exposes relevant lifecycle metadata without loading transcript bodies', async t => {
  const store = createWorker(fixture(t));
  try {
    await store.register([{ id: 'copy', cached: true, taskId: 'task',
      source: { id: 'remote', account: 'alice', hub: 'https://hub.test' } }]);
    await store.cache('copy', [{ role: 'assistant', text: 'Private transcript' }], { expectedRevision: 0 });
    await store.lifecycle('copy', 'archive');
    const rows = await store.remoteLifecycleRows({ account: 'alice', sourceIds: ['remote'] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'copy');
    assert.equal(rows[0].archived, true);
    assert.equal(JSON.stringify(rows).includes('Private transcript'), false);
  } finally { await store.close(); }
});
test('alias collisions roll back the whole batch and preserve provenance', t => {
  const store = create(fixture(t));
  try {
    store.register([{ id: 'one' }, { id: 'two' }]);
    assert.throws(() => store.register([{ id: 'new' }, { id: 'one', historyAliasIds: ['two'] }]), /Conflicting/);
    assert.equal(store.get('new'), null);
    assert.equal(store.get('two').id, 'two');
    assert.throws(() => store.lifecycle('missing', 'delete'), /does not exist/);
  } finally { store.close(); }
});
test('authenticated source IDs resolve the local replay copy without title matching', t => {
  const store = create(fixture(t));
  try {
    store.register([{ id: 'copy-1', title: 'Same title', cached: true,
      source: { id: 'acct-1', conversationId: 'cloud-1' }, sourceSessionId: 'native-1' }]);
    assert.equal(store.get('acct-1').id, 'copy-1');
    assert.equal(store.get('cloud-1').id, 'copy-1');
    assert.equal(store.get('native-1').id, 'copy-1');
    assert.equal(store.get('other-title-without-origin'), null);
  } finally { store.close(); }
});
test('worker commits cache and lifecycle in order and closes cleanly', async t => {
  const store = createWorker(fixture(t));
  try {
    await store.register([{ id: 'cloud-copy', source: { conversation: 'cloud-original', hub: 'https://example.test' } }]);
    await store.cache('cloud-copy', [{ role: 'user', text: 'cached locally' }], { expectedRevision: 0, complete: true });
    assert.equal((await store.messages('cloud-copy')).items[0].text, 'cached locally');
    const deletion = store.lifecycle('cloud-copy', 'delete', { account: 'different-user' });
    const late = store.cache('cloud-copy', [{ role: 'assistant', text: 'late' }], { expectedRevision: 0 });
    assert.equal((await deletion).ok, true);
    assert.equal((await late).stale, true);
    assert.equal((await store.list()).items.length, 0);
  } finally { await store.close(); }
});

test('large tool images are replica-local, lazy, checksummed and retired with their snapshot', t => {
  t.after(() => { db.close(); store.close(); });
  const file = fixture(t), store = create(file), db = new (require('node:sqlite').DatabaseSync)(file);
  const id = 'image-chat', options = { expectedRevision: 0 };
  store.register([{ id }, { id: 'other' }]);
  const make = byte => ({ data: Buffer.alloc(32768, byte).toString('base64'), mimeType: 'image/png' });
  const tool = (id, byte) => ({ id, after: 0, name: 'read', readImages: [make(byte)] });
  const body = { snapshot: { messages: [{ role: 'assistant', text: 'done' }],
    tools: [tool('a', 1), tool('b', 2), tool('c', 1)] }, coverage: { complete: true, sources: [{ id, adapterId: 'pi' }] } };
  const original = JSON.stringify(body);
  const { digest } = store.saveDeviceHistory(id, body, options);
  assert.equal(digest, require('node:crypto').createHash('sha256').update(original).digest('hex'));
  assert.equal(JSON.stringify(body), original);
  assert.ok(store.previewGeneration(id).bytes < 2048);
  const count = key => db.prepare('SELECT count(*) AS n FROM history_image WHERE replica=?').get(key).n;
  assert.equal(count(id), 2);
  store.saveDeviceHistory('other', body, options);
  const preview = store.deviceHistory(id, { preview: true });
  assert.equal(preview.snapshot.tools[0].readImageCount, 1);
  assert.equal(preview.snapshot.tools[0].readImages, undefined);
  assert.throws(() => store.saveDeviceHistory(id, preview, options), /Invalid device/);
  assert.deepEqual(store.deviceHistory(id).snapshot, body.snapshot);
  assert.equal(store.saveDeviceHistory(id, { snapshot: { messages: [], tools: [] } },
    { ...options, expectedHistoryDigest: 'stale' }).stale, true);
  assert.equal(count(id), 2);
  const second = require('node:crypto').createHash('sha256').update(Buffer.alloc(32768, 2)).digest('hex');
  db.prepare('UPDATE history_image SET bytes=? WHERE replica=? AND sha=?').run(Buffer.alloc(3), id, second);
  assert.equal(store.requirementHistoryWindow(id, 10).items[0].historyTools[1].readImageCount, 1);
  assert.deepEqual(store.requirementToolDetail(id, 'a').tool, body.snapshot.tools[0]);
  assert.throws(() => store.requirementToolDetail(id, 'b'), /checksum/);
  assert.throws(() => store.deviceHistory(id), /checksum/);
  assert.deepEqual(store.deviceHistory('other').snapshot, body.snapshot);
  store.saveDeviceHistory(id, { ...body, changed: true }, options);
  assert.deepEqual(store.deviceHistory(id).snapshot, body.snapshot);
  store.saveDeviceHistory(id, { snapshot: { messages: [], tools: [tool('a', 1)] } }, options);
  assert.equal(count(id), 1);
  db.prepare("UPDATE device_history SET data=data||' ' WHERE replica=?").run(id);
  assert.throws(() => store.requirementHistoryWindow(id, 10), /checksum/);
  store.lifecycle(id, 'delete');
  assert.equal(count(id), 0);
  assert.equal(count('other'), 2);
});

test('legacy inline images stay readable and migrate only on a changed, authorized write', async t => {
  t.after(() => store.close());
  const file = fixture(t), store = createWorker(file);
  const id = 'old-snapshot', data = Buffer.alloc(16384, 7).toString('base64');
  const snapshot = { messages: [], tools: [{ id: 'one', readImages: [{ data }, { data: 'x'.repeat(4095) + '!' }] }] };
  const json = JSON.stringify({ snapshot });
  const digest = require('node:crypto').createHash('sha256').update(json).digest('hex');
  await store.register([{ id }]);
  const db = new (require('node:sqlite').DatabaseSync)(file);
  try { db.prepare('INSERT INTO device_history VALUES(?,?,?,?)').run(id, json, digest, 1); } finally { db.close(); }
  assert.deepEqual((await store.deviceHistory(id)).snapshot, snapshot);
  assert.equal((await store.previewGeneration(id)).bytes, Buffer.byteLength(json));
  await store.saveDeviceHistory(id, { snapshot, updated: true }, { expectedRevision: 0, expectedHistoryDigest: digest });
  assert.ok((await store.previewGeneration(id)).bytes < Buffer.byteLength(json) / 2);
  assert.deepEqual((await store.deviceHistory(id)).snapshot, snapshot);
});

test('history version lookups upgrade an existing body and follow external writes', t => {
  const file = fixture(t);
  const { DatabaseSync } = require('node:sqlite');
  const id = 'large-chat', alias = 'native-chat';
  const body = { snapshot: { messages: [{ role: 'user', text: '文'.repeat(65536) }], tools: [] } };
  const seed = create(file);
  let digest;
  try {
    seed.register([{ id, historyAliasIds: [alias] }]);
    ({ digest } = seed.saveDeviceHistory(id, body, { expectedRevision: 0 }));
  } finally { seed.close(); }
  const db = new DatabaseSync(file);
  try {
    // Simulate a pre-index database that already contains an overflow payload.
    db.exec('DROP INDEX IF EXISTS device_history_version');
    const store = create(file);
    try {
      const version = store.previewGeneration(id);
      assert.equal(version.digest, digest);
      assert.equal(version.bytes, Buffer.byteLength(JSON.stringify(body)));
      assert.equal(store.deviceHistoryVersion(alias), digest);
      const next = JSON.stringify({ snapshot: { messages: [], tools: [] } });
      const updated = require('node:crypto').createHash('sha256').update(next).digest('hex');
      db.prepare('UPDATE device_history SET data=?, digest=? WHERE replica=?').run(next, updated, id);
      const after = store.previewGeneration(id);
      assert.notEqual(after.external, version.external);
      assert.equal(after.digest, updated);
      assert.equal(after.bytes, Buffer.byteLength(next));
      assert.equal(store.deviceHistoryVersion(alias), updated);
      assert.equal(store.saveDeviceHistory(id, body, { expectedRevision: 0, expectedHistoryDigest: digest }).stale, true);
      assert.equal(store.deviceHistory(id).digest, updated);
    } finally { store.close(); }
  } finally { db.close(); }
});

test('a copied replica database rechecks old reviews in bounded catalog pages', t => {
  const source = fixture(t), copy = fixture(t);
  let store = create(source);
  try {
    const rows = store.register(Array.from({ length: 19 }, (_, index) => ({ id: 'chat-' + String(index).padStart(2, '0') })));
    for (const row of rows) {
      store.saveDeviceHistory(row.id, { snapshot: { messages: [], tools: [] } }, { expectedRevision: row.replicaRevision });
    }
    assert.deepEqual(store.archiveUpgradePage(), []);
  } finally { store.close(); }
  fs.copyFileSync(source, copy);
  store = create(copy);
  try {
    const first = store.archiveUpgradePage(), second = store.archiveUpgradePage(first.at(-1).id);
    assert.equal(first.length, 16);
    assert.equal(second.length, 3);
    assert.equal(new Set([...first, ...second].map(row => row.id)).size, 19);
    for (const row of first) {
      store.markArchiveReviewed(row.id, store.deviceHistoryVersion(row.id));
    }
  } finally { store.close(); }
  store = create(copy);
  try { assert.equal(store.archiveUpgradePage().length, 3); }
  finally { store.close(); }
});

test('scoped inventory deltas replace both sides of joins and fall back across writers and workspaces', async t => {
  const file = fixture(t), store = createWorker(file);
  try {
    await store.register([{ id: 'a', title: 'private content' }, { id: 'b', historyAliasIds: ['old'] }, { id: 'stable' }]);
    const first = await store.catalog(undefined, true, {});
    assert.equal(JSON.stringify(first).includes('private content'), false);
    const base = { workspace: first.workspace, dataVersion: first.dataVersion };
    assert.deepEqual(await store.catalog(first.revision, true, base), { ...base, revision: first.revision });
    await store.join('a', ['b']);
    const next = await store.catalog(first.revision, true, base);
    assert.equal(next.items, undefined);
    assert.deepEqual(next.changes.map(item => [item.id, item.historyAliasIds, item.deleted]),
      [['a', ['b', 'old'], false], ['b', [], true]]);
    const full = await store.catalog(undefined, true, {});
    assert.deepEqual(next.changes, full.items.filter(item => item.id !== 'stable'));
    assert.deepEqual((await store.catalog(next.revision, true, { ...base, workspace: 'another' })).items, full.items);
    assert.deepEqual((await store.catalog(next.revision + 1, true, base)).items, full.items);

    // A legacy writer may update a row without recording an operation.
    const db = new (require('node:sqlite').DatabaseSync)(file);
    try { db.exec("UPDATE replicas SET archived=1 WHERE id='stable'"); } finally { db.close(); }
    const external = await store.catalog(next.revision, true, base);
    assert.equal(external.revision, next.revision);
    assert.notEqual(external.dataVersion, base.dataVersion);
    assert.equal(external.items.find(item => item.id === 'stable').archived, true);
    await store.register(Array.from({ length: 500 }, (_, i) => ({ id: 'bulk-' + i })));
    await store.register([{ id: 'last' }]);
    const bulk = await store.catalog(external.revision, true, { ...base, dataVersion: external.dataVersion });
    assert.equal(bulk.items.length, 504);
    assert.equal(bulk.changes, undefined);
  } finally { await store.close(); }
});

test('first open retries a transient WAL promotion lock before initializing history', t => {
  const file = fixture(t);
  const { DatabaseSync } = require('node:sqlite');
  const exec = DatabaseSync.prototype.exec;
  let attempts = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('journal_mode=WAL') && ++attempts === 1)
      throw Object.assign(Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    return exec.call(this, sql);
  });
  const store = create(file);
  try {
    assert.equal(attempts, 2);
    assert.ok(store.workspace());
    assert.equal(store.catalog().revision, 0);
  } finally { store.close(); }
});

test('concurrent storage workers share one new workspace and its committed history', async t => {
  const file = fixture(t);
  const workers = Array.from({ length: 4 }, () => createWorker(file));
  try {
    const ids = await Promise.all(workers.map(worker => worker.workspace()));
    assert.equal(new Set(ids).size, 1);
    await Promise.all(workers.map((worker, i) => worker.register([{ id: 'local-' + i }])));
    const catalogs = await Promise.all(workers.map(worker => worker.catalog()));
    for (const { items, revision } of catalogs) {
      assert.deepEqual(items.map(row => row.id), ['local-0', 'local-1', 'local-2', 'local-3']);
      assert.equal(revision, 4);
    }
  } finally { await Promise.allSettled(workers.map(worker => worker.close())); }
});

test('a worker exit does not replace the underlying startup error', async t => {
  const threads = require('node:worker_threads');
  const worker = new (require('node:events').EventEmitter)();
  worker.unref = worker.ref = worker.postMessage = () => {};
  t.mock.method(threads, 'Worker', function () { return worker; });
  const store = createWorker(fixture(t));
  const opening = store.workspace();
  worker.emit('error', Error('Unsupported local replica store version'));
  worker.emit('exit', 1);
  await assert.rejects(opening, /Unsupported local replica store version/);
  await assert.rejects(store.workspace(), /Unsupported local replica store version/);
});

test('WAL startup retries are bounded and never retry other database failures', t => {
  const file = fixture(t);
  const { DatabaseSync } = require('node:sqlite');
  const exec = DatabaseSync.prototype.exec;
  let attempts = 0, errcode = 5, elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Atomics, 'wait', (buffer, index, expected, delay) => {
    assert.ok(delay > 0 && attempts < 100);
    elapsed += delay;
    return 'timed-out';
  });
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('journal_mode=WAL')) {
      attempts++;
      throw Object.assign(Error('Cannot enable WAL'), { code: 'ERR_SQLITE_ERROR', errcode });
    }
    return exec.call(this, sql);
  });
  assert.throws(() => create(file), { errcode });
  assert.ok(attempts > 1);
  assert.equal(elapsed, 5000);
  attempts = 0;
  errcode = 11;
  assert.throws(() => create(file), { errcode });
  assert.equal(attempts, 1);
});

test('a writer holding the old journal mode briefly cannot prevent an upgrade', async t => {
  const file = fixture(t);
  const seed = create(file);
  const workspace = seed.workspace();
  try { seed.register([{ id: 'prior', title: 'Preserved' }]); }
  finally { seed.close(); }
  const db = new (require('node:sqlite').DatabaseSync)(file);
  db.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE;');
  const worker = createWorker(file);
  const release = setTimeout(() => db.exec('ROLLBACK'), 175);
  try {
    assert.equal(await worker.workspace(), workspace);
    assert.equal((await worker.get('prior')).title, 'Preserved');
    assert.equal((await worker.catalog()).revision, 1);
  } finally {
    clearTimeout(release);
    db.close();
    await worker.close().catch(() => {});
  }
});
