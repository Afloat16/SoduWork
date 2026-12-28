'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const auth = require('../main/device-auth');
const access = require('../main/conversation/history-access');
const memories = require('../main/conversation/session-memory');
const { identity, sessions } = require('./helpers/platform-session-fixture.cjs');
const { scope, connectionScope } = require('../main/platform-connections/runtime.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-history-account-'));
  const app = { getPath: () => root }, saved = {};
  let current = identity(), trustedOwner = scope(current);
  for (const key of ['identity', 'session', 'profiles', 'localOwner']) saved[key] = auth[key];
  auth.identity = () => current;
  auth.session = () => current?.session || '';
  auth.profiles = () => [];
  auth.localOwner = () => trustedOwner;
  t.after(() => { Object.assign(auth, saved); fs.rmSync(root, { recursive: true, force: true }); });
  for (const [id, actor] of [['alice', identity()], ['bob', identity('two')]]) memories.bind(app, id, actor, [], true);
  return { app, root, switch(actor) { current = actor; trustedOwner = actor ? scope(actor) : ''; },
    expire() { current = { ...identity(), session: sessions().expired }; },
    write(directory, id, value) {
      const file = path.join(root, directory, crypto.createHash('sha256').update(id).digest('hex') + '.json');
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); return file;
    } };
}
test('an owned live draft can be renamed before it has a history row', async t => {
  const f = fixture(t), handlers = new Map(), events = [];
  const live = { ref: 'chat-draft', sessionId: 'alice', historyRow: () => null };
  require('../main/pi-session/history-ipc').install({ app: f.app,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false,
      webContents: { send: (_channel, event) => events.push(event) } }] },
    session: { findBySessionId: id => id === live.sessionId ? live : null, archivedConversation: async () => null } });
  const rename = title => handlers.get('pi-session-history-rename')({}, live.sessionId, title);
  const saved = await rename('My draft');
  assert.equal(saved.ok, true, saved.reason);
  assert.equal(require('../main/conversation/titles').read(f.app, live.sessionId).title, 'My draft');
  assert.equal(events.length, 1);
  assert.equal(events[0].presence, null);
  assert.equal(events[0].draftTitle.customTitle, 'My draft');
  f.switch(identity('two'));
  assert.equal((await rename('Other account')).ok, false);
  assert.equal(events.length, 1);
});
test('local history follows the current account and rejects conflicting ownership', t => {
  const f = fixture(t), id = 'pre-rename';
  const previous = crypto.createHash('sha256').update('soduwork-account\0one').digest('hex').slice(0, 32);
  f.write('session-memory-bindings', id, { owner: previous, ids: [] });
  const rows = [{ id, workOwner: previous, creator: { account: 'one', hub: identity().hub } }];
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), [id]);
  assert.doesNotThrow(() => access.assertOwner(f.app, id, access.actor(f.app), rows[0]));
  f.switch(identity('two'));
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), []);
  assert.throws(() => access.assertOwner(f.app, id, access.actor(f.app), rows[0]), /当前账号/);
  f.switch(identity());
  f.write('requirement-session-context', id, { version: 1, owner: scope(identity('two')) });
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), []);
  assert.throws(() => access.assertOwner(f.app, id, access.actor(f.app), rows[0]), /当前账号/);
});
test('only the desktop can read a different account’s verified native chat on the same PC', t => {
  const f = fixture(t), original = identity(), next = identity('two');
  const row = { id: 'alice', localReplica: true, adapterId: 'pi', workOwner: scope(original),
    creator: { account: 'one', hub: original.hub } };
  f.switch(next);
  const actor = access.actor(f.app);
  const read = (entry = row) => access.assertDeviceReadable(f.app, entry.id, actor, entry);
  assert.deepEqual(read(), { sharedOnDevice: true, originalOwner: scope(original) });
  assert.throws(() => access.assertReadable(f.app, row.id, actor, row));
  assert.doesNotThrow(() => access.assertLocalMutation(f.app, row.id, actor, row));
  assert.throws(() => access.assertOwner(f.app, row.id, actor, row));
  for (const accountOnly of [{ cloud: true }, { cached: true }, { importDigest: 'digest' }, { sourceSessionId: 'remote' },
    { locationMode: 'remote' }, { remoteProjection: true }, { accountProjection: true }])
    assert.throws(() => read({ ...row, ...accountOnly }));
  for (const local of [{ taskId: 'a-task' }, { acceptanceReview: true }, { deviceTransferId: 'receipt' },
    { historyProtection: 'account' }, { creator: { account: 'one', hub: 'https://other.test' } }, { workOwner: scope(next) }])
    assert.equal(read({ ...row, ...local }).sharedOnDevice, true);
  assert.throws(() => read({ id: 'unknown', localReplica: true }));
  assert.deepEqual(read({ ...row, creator: undefined }), { sharedOnDevice: true, originalOwner: scope(original) },
    'An existing empty memory binding preserves the original Hub without changing the creator');
  f.write('session-memory-bindings', 'alias', { owner: scope(original), hub: original.hub, ids: ['private-memory'] });
  assert.equal(read({ ...row, historyAliasIds: ['alias'] }).sharedOnDevice, true);
  memories.bind(f.app, 'formerly-ordinary', original, ['selected-memory']);
  assert.equal(read({ ...row, id: 'formerly-ordinary' }).sharedOnDevice, true);
  f.write('session-memory-bindings', 'auto-memory', { owner: scope(original), hub: original.hub,
    ids: [], historyProtection: 'account' });
  assert.equal(read({ ...row, id: 'auto-memory' }).sharedOnDevice, true);
  f.switch(null);
  assert.deepEqual(access.assertDeviceReadable(f.app, row.id, access.actor(f.app), row),
    { sharedOnDevice: true, originalOwner: scope(original) });
  assert.throws(() => access.assertReadable(f.app, row.id, access.actor(f.app), row));
});

test('owned history survives expiry but stays isolated across accounts and signout', t => {
  const f = fixture(t), rows = ['alice', 'bob', 'unbound'].map(id => ({ id, count: 1,
    ...(id === 'unbound' ? {} : { creator: { account: id === 'alice' ? 'one' : 'two', hub: identity().hub } }) }));
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), ['alice']);
  f.switch(identity('two'));
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), ['bob']);
  assert.throws(() => access.assertOwner(f.app, 'alice'), /当前账号/);
  f.switch(identity());
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), ['alice']);
  f.expire();
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), ['alice']);
  f.switch(null);
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), []);
  assert.throws(() => access.assertOwner(f.app, 'alice'), /请先登录/);
});
test('local read does not claim execution ownership and cloud flag alone is not authority', t => {
  const f = fixture(t);
  f.write('requirement-session-context', 'alice', { version: 1, owner: scope(identity('two')) });
  assert.deepEqual(access.visible(f.app, [{ id: 'alice' }, { id: 'unknown', cloud: true }]).map(row => row.id), []);
  assert.throws(() => access.assertOwner(f.app, 'alice'), /当前账号/);
  f.write('conversation-handoffs', 'remote', { sessionId: 'remote', owner: connectionScope(identity()), entryKind: 'cloud' });
  assert.equal(access.visible(f.app, [{ id: 'remote', cloud: true }]).length, 1);
  f.switch(identity('two'));
  assert.deepEqual(access.visible(f.app, [{ id: 'remote', cloud: true }]), []);
});

test('account projections require the exact authenticated connection and source identity', t => {
  const f = fixture(t);
  const row = { id: 'acct-review', accountProjection: true, accountConversation: true,
    adapterId: 'account-sync', sourceSessionId: 'native-review', sourceClientId: 'other-device',
    owner: connectionScope(identity()) };
  assert.equal(access.visible(f.app, [row]).length, 1);
  for (const patch of [{ owner: '' }, { accountProjection: false }, { sourceSessionId: '' },
    { sourceClientId: '' }, { adapterId: 'pi' }, { accountConversation: false }]) {
    assert.equal(access.visible(f.app, [{ ...row, ...patch }]).length, 0);
  }
  f.switch(identity('two'));
  assert.equal(access.visible(f.app, [row]).length, 0);
  f.switch({ ...identity(), hub: 'https://different.test' });
  assert.equal(access.visible(f.app, [row]).length, 0);
  f.switch(identity());
  assert.equal(access.visible(f.app, [row]).length, 1);
});
test('opening an unknown legacy archive never claims its ownership', t => {
  const f = fixture(t), captured = access.actor(f.app);
  const archive = path.join(f.root, 'pi-agent', 'sessions', 'project', 'legacy.jsonl');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, '{"type":"session","id":"legacy"}\n{"type":"message"}\n');
  assert.throws(() => access.assertOwner(f.app, 'legacy', captured,
    { id: 'legacy', path: archive, count: 1 }, { allowLegacy: true }), /当前账号/);
  assert.throws(() => {
    f.switch(identity('two'));
    access.assertOwner(f.app, 'legacy', access.actor(f.app), { id: 'legacy' });
  }, /当前账号/);
  f.switch(identity());
  assert.throws(() => access.assertOwner(f.app, 'legacy', access.actor(f.app), { id: 'legacy' }), /当前账号/);
  assert.equal(fs.existsSync(path.join(f.root, 'conversation-history-owners')), false);
});
test('legacy migration never claims an ownerless runner row', t => {
  const f = fixture(t);
  assert.throws(() => access.assertOwner(f.app, 'runner-only', access.actor(f.app),
    { id: 'runner-only', adapterId: 'runner' }, { allowLegacy: true }), /当前账号/);
  assert.equal(fs.existsSync(path.join(f.root, 'conversation-history-owners')), false);
});
test('listing an ownerless archive never assigns it to the current account', t => {
  const f = fixture(t), archive = path.join(f.root, 'pi-agent', 'sessions', 'project', 'legacy.jsonl');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, '{"type":"session","id":"legacy-list"}\n');
  const rows = [{ id: 'legacy-list', path: archive, count: 1, cwd: f.root }];
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), []);
  assert.throws(() => access.assertOwner(f.app, 'legacy-list', access.actor(f.app), rows[0]), /当前账号/);
  assert.equal(fs.existsSync(path.join(f.root, 'conversation-history-owners')), false);
  f.switch(identity('two'));
  assert.deepEqual(access.visible(f.app, rows).map(row => row.id), []);
});
test('a legacy owner sidecar never follows a symbolic link', t => {
  const f = fixture(t), directory = path.join(f.root, 'conversation-history-owners');
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, 'target.json');
  fs.writeFileSync(target, JSON.stringify({ version: 1, sessionId: 'linked', owner: scope(identity()) }));
  const link = path.join(directory, crypto.createHash('sha256').update('linked').digest('hex') + '.json');
  try { fs.symlinkSync(target, link, 'file'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) return t.skip('symbolic links are unavailable in this environment');
    throw error;
  }
  assert.throws(() => access.assertOwner(f.app, 'linked', access.actor(f.app)), /无法读取会话归属记录/);
});
test('legacy account lifecycle IPC stays strict when no device replica service is installed', async t => {
  const f = fixture(t), handlers = new Map(), calls = [];
  require('../main/pi-session/history-ipc').install({ app: f.app,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, BrowserWindow: { getAllWindows: () => [] },
    session: { findBySessionId: () => null, archivedConversation: async () => ({ id: 'alice' }),
      archiveHistory: async () => { calls.push('archive'); return { ok: true }; },
      restoreHistory: async () => { calls.push('restore'); return { ok: true }; },
      permanentlyDeleteHistory: async () => { calls.push('delete'); return { ok: true }; },
      archivedHistory: async () => ({ ok: true, chats: [
        { id: 'alice', creator: { account: 'one', hub: identity().hub } },
        { id: 'bob', creator: { account: 'two', hub: identity().hub } }] }) } });
  f.switch(identity('two'));
  for (const name of ['rename', 'archive', 'restore', 'delete', 'permanent-delete']) {
    const result = await handlers.get('pi-session-history-' + name)({}, 'alice', 'stolen');
    assert.equal(result.ok, false, name); assert.match(result.reason, /当前账号/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual((await handlers.get('pi-session-history-archived')()).chats.map(row => row.id), ['bob']);
  f.switch(identity());
  assert.equal((await handlers.get('pi-session-history-archive')({}, 'alice')).ok, true);
  assert.deepEqual(calls, ['archive']);
});
test('an in-flight history read cannot return the previous account after login changes', async t => {
  const f = fixture(t), handlers = new Map();
  let resolve;
  require('../main/pi-session/environment-ipc').install({ app: f.app,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    session: { history: () => new Promise(done => { resolve = done; }) } });
  const pending = handlers.get('pi-session-history')();
  f.switch(identity('two')); resolve({ ok: true, chats: [{ id: 'alice' }] });
  const result = await pending;
  assert.equal(result.ok, false); assert.deepEqual(result.chats, []); assert.match(result.reason, /账号已切换/);
});
