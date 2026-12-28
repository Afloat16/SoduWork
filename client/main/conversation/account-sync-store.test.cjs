'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('new directory stores never import retired queues or create upload tables', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-directory-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'outbox.json');
  const previous = 'opaque retained legacy data';
  fs.writeFileSync(file, previous);
  const store = require('./account-sync-store').createWorker(file);
  try {
    await store.saveDirectory('owner', [{ id: 'copy' }], 1);
    assert.equal((await store.directory('owner')).items[0].id, 'copy');
    for (const method of ['jobs', 'enqueue', 'checkpointAndEnqueue', 'clear']) assert.equal(method in store, false);
  } finally { await store.close(); }
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  const db = new (require('node:sqlite').DatabaseSync)(file + '.sqlite', { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map(row => row.name), ['cursors', 'directory', 'metadata']);
  } finally { db.close(); }
});

test('lifecycle tombstones survive reopen without advancing the directory cursor or accepting older rows', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-account-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'outbox.json');
  const store = require('./account-sync-store').create(file);
  store.saveDirectory('account-a', [{ id: 'acct-1', revision: 3, archived: false }], 3);
  store.saveDirectory('account-a', [{ id: 'acct-1', sourceSessionId: 'native-1', revision: 8,
    lifecycleRevision: 8, deleted: true }]);
  store.saveDirectory('account-a', [{ id: 'acct-1', revision: 4, deleted: false }], 4);
  store.saveDirectory('account-a', [], 2);
  const reopened = require('./account-sync-store').create(file);
  assert.equal(reopened.directory('account-a').cursor, 4);
  assert.deepEqual(reopened.directory('account-a').items, [{ id: 'acct-1', sourceSessionId: 'native-1',
    revision: 8, lifecycleRevision: 8, deleted: true }]);
  assert.deepEqual(reopened.directory('account-b').items, []);
});

test('upgrading discarded tombstones resets only directory cursors once and preserves pending work', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-account-cursor-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'outbox.json'), factory = require('./account-sync-store').create;
  const old = factory(file);
  old.saveDirectory('account-a', [{ id: 'active', revision: 8 }], 10);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file + '.sqlite');
  db.exec(`CREATE TABLE checkpoints(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE jobs(id TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO checkpoints VALUES('checkpoint', 'legacy checkpoint');
    INSERT INTO jobs VALUES('pending', 'private synthetic payload');
    DELETE FROM metadata WHERE key='lifecycle-tombstones';`);
  db.close();
  const upgraded = factory(file);
  assert.equal(upgraded.directory('account-a').cursor, 0);
  assert.equal(upgraded.directory('account-a').items[0].id, 'active');
  upgraded.saveDirectory('account-a', [{ id: 'deleted-account-row', revision: 9, deleted: true }], 10);
  const restarted = factory(file);
  assert.equal(restarted.directory('account-a').cursor, 10, 'the migration does not trigger a full scan on every startup');
  assert.equal(restarted.directory('account-a').items.find(item => item.id === 'deleted-account-row').deleted, true);
  const retained = new DatabaseSync(file + '.sqlite', { readOnly: true });
  try {
    assert.equal(retained.prepare('SELECT value FROM checkpoints').get().value, 'legacy checkpoint');
    assert.equal(retained.prepare('SELECT value FROM jobs').get().value, 'private synthetic payload');
  } finally { retained.close(); }
});

test('directory pages retain row ordering, account isolation and atomic rollback', async t => {
  for (const factory of ['create', 'createWorker']) await t.test(factory, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-directory-page-'));
    const file = path.join(root, 'outbox.json');
    const store = require('./account-sync-store')[factory](file);
    t.after(async () => { await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
    await store.saveDirectory('account-b', [{ id: 'active', revision: 99 }], 99);
    await store.saveDirectory('account-a', [
      null,
      { id: 'active', revision: 2, title: 'current' },
      { id: 'deleted', revision: 4, deleted: true },
      { id: 'active', revision: 1, title: 'stale' },
      { id: 'deleted', revision: 3, deleted: false },
      { id: 'active', revision: 5, title: 'newest' },
    ], 8);
    const expected = {
      cursor: 8,
      items: [
        { id: 'active', revision: 5, title: 'newest' },
        { id: 'deleted', revision: 4, deleted: true },
      ],
    };
    const normalized = async () => {
      const result = await store.directory('account-a');
      result.items.sort((a, b) => a.id.localeCompare(b.id));
      return result;
    };
    assert.deepEqual(await normalized(), expected);
    await assert.rejects(async () => store.saveDirectory('account-a', [
      { id: 'active', revision: 10, title: 'must roll back' },
      { id: 'cannot-serialize', revision: 10, value: 1n },
    ], 10));
    assert.deepEqual(await normalized(), expected, 'a failed page preserves both rows and cursor');
    await store.saveDirectory('account-a', [], 2);
    assert.deepEqual(await normalized(), expected);
    assert.deepEqual(await store.directory('account-b'), { cursor: 99, items: [{ id: 'active', revision: 99 }] });
  });
});
