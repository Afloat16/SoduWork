'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { create, createWorker } = require('../main/conversation/replica-store.cjs');
const { isLocalHistoryRow, pageOf } = require('../main/conversation/local-history-store.cjs');

function fixture(t, open = create) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-local-pages-'));
  const file = path.join(root, 'history.sqlite');
  const store = open(file);
  t.after(async () => {
    try { await store.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return { store, query(sql, ...args) {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare(sql).all(...args); }
    finally { db.close(); }
  }, update(sql, ...args) {
    const db = new DatabaseSync(file);
    try { return db.prepare(sql).run(...args); }
    finally { db.close(); }
  } };
}
const user = text => ({ role: 'user', text });
const reply = text => ({ role: 'assistant', text });
const textOf = page => page.items.map(({ role, text }) => ({ role, text }));
const guard = row => ({ expectedRevision: row.replicaRevision, expectedTransferId: '',
  expectedCatalogRevision: row.revision });
const archive = (messages, complete = true) => ({ snapshot: { messages, tools: [] }, coverage: { complete } });

test('local keyset pages include private, task and card rows, exclude copies and preserve alias lifecycle', t => {
  const { store } = fixture(t);
  const protectedRows = [
    { id: 'task', taskId: 'work', taskBindings: [{ id: 'work' }] },
    { id: 'review', acceptanceReview: { id: 'ticket' } },
    { id: 'private', historyProtection: 'account', historyAliasIds: ['segment'], creator: { account: 'author' } },
    { id: 'form', workOnly: true, workOwner: 'author' },
  ];
  const copies = [
    { id: 'download', cached: true, source: { id: 'origin' } },
    { id: 'import', importedHistory: { transfer: 'legacy' } },
    { id: 'transferred', deviceTransferId: 'device' }, { id: 'source', sourceLocalId: 'legacy' },
    { id: 'cloud', cloud: true }, { id: 'account', adapterId: 'account-sync' },
    { id: 'projection', accountProjection: true }, { id: 'remote', locationMode: 'remote' },
  ];
  const locals = [...protectedRows, ...Array.from({ length: 60 }, (_, i) => ({ id: 'local-' + i }))];
  store.register([...locals, ...copies].map(row => ({ ...row, title: 'private title', at: 77 })));
  store.lifecycle('local-0', 'archive');
  store.lifecycle('local-1', 'delete');
  store.lifecycle('remote', 'delete');
  const first = store.localHistoryPage(), { items, workspace, revision } = first.localCatalog;
  assert.equal(first.chats.length, 50);
  assert.equal(workspace, store.workspace());
  assert.equal(items.length, locals.length);
  assert.equal(items.find(item => item.id === 'local-1').deleted, true);
  assert.deepEqual(items.find(item => item.id === 'private'), {
    id: 'private', historyAliasIds: ['segment'], originIds: [], archived: false, deleted: false,
  });
  assert.equal(JSON.stringify(items).includes('private title'), false);
  const second = store.localHistoryPage({ after: first.next, workspace, catalogRevision: revision });
  assert.equal(second.localCatalog.items, undefined);
  assert.equal(second.next, null);
  assert.deepEqual([...first.chats, ...second.chats].map(row => row.id),
    locals.map(row => row.id).filter(id => !['local-0', 'local-1'].includes(id)).sort().reverse());
  assert.deepEqual(store.localHistoryPage({ archived: true }).chats.map(row => row.id), ['local-0']);
  assert.deepEqual(first.accountRows.map(row => row.id).sort(), copies.map(row => row.id).sort());
  assert.deepEqual(first.accountRows, second.accountRows);
  assert.equal(first.accountRows.find(row => row.id === 'remote').deleted, true);
  for (const row of first.accountRows) {
    assert.equal(isLocalHistoryRow(row), false);
    assert.equal(store.localHistoryWindow(row.id), null);
  }
  assert.equal(store.localHistoryWindow('origin'), null);
  assert.equal(store.localHistoryWindow('form').source, 'missing');
  assert.equal(store.localHistoryWindow('local-1'), null);
  assert.throws(() => store.localHistoryPage({ workspace: 'different' }), { code: 'LOCAL_HISTORY_WORKSPACE_CHANGED' });
  store.lifecycle('segment', 'delete');
  assert.equal(store.localHistoryWindow('segment'), null);
  const next = store.localHistoryPage({ workspace, catalogRevision: revision });
  assert.ok(next.localCatalog.revision > revision);
  assert.equal(next.localCatalog.items.find(item => item.id === 'private').deleted, true);
});

test('SQLite worker pages display text in sequence by alias and invalidates cached generations', async t => {
  const { store } = fixture(t, createWorker);
  const [row] = await store.register([{ id: 'chat', historyAliasIds: ['old'] }]);
  const messages = Array.from({ length: 97 }, (_, i) => (i % 2 ? reply : user)('message ' + i));
  await store.saveConversationTranscript(row.id, messages, guard(row));
  const first = await store.localHistoryWindow('old');
  assert.equal(first.row.id, 'chat');
  assert.equal(first.source, 'transcript');
  assert.deepEqual([first.start, first.end, first.next, first.total], [57, 97, 57, 97]);
  assert.equal(first.userIndex, 56);
  assert.equal((await store.localHistoryWindow('old', { before: 94 })).nextIsUser, true);
  const middle = await store.localHistoryWindow(row.id, { before: first.next });
  const oldest = await store.localHistoryWindow(row.id, { before: middle.next });
  assert.equal(oldest.next, null);
  assert.deepEqual([oldest, middle, first].flatMap(textOf), messages);
  assert.equal(first.pageRevision, oldest.pageRevision);
  const ifRevision = first.pageRevision;
  assert.equal((await store.localHistoryWindow(row.id, { ifRevision })).unchanged, true);
  await store.saveConversationTranscript(row.id, [...messages, reply('last')], guard(row));
  const appended = await store.localHistoryWindow('old', { ifRevision });
  assert.notEqual(appended.pageRevision, ifRevision);
  assert.equal(appended.items.at(-1).text, 'last');
  await store.register([{ id: row.id, title: 'renamed' }]);
  const renamed = await store.localHistoryWindow(row.id, { ifRevision: appended.pageRevision });
  assert.equal(renamed.row.title, 'renamed');
  assert.notEqual(renamed.pageRevision, appended.pageRevision);
  const archived = await store.lifecycle('old', 'archive');
  const read = await store.localHistoryWindow('old', { ifRevision: renamed.pageRevision });
  assert.equal(read.row.archived, archived.conversation.archived);
  assert.notEqual(read.pageRevision, renamed.pageRevision);
  assert.equal((await store.localHistoryPage({ archived: true })).chats[0].id, row.id);
  await store.lifecycle('old', 'delete');
  assert.equal(await store.localHistoryWindow('old', { ifRevision: read.pageRevision }), null);
});

test('snapshot-only and reclassified conversations show public prose without tool parameters or capabilities', t => {
  const { store } = fixture(t);
  const [plain, task] = store.register([{ id: 'plain' }, { id: 'task', historyProtection: 'account' }]);
  const source = [
    { ...user('question'), plugins: [{ token: 'secret' }], attachments: [{ path: 'secret' }] },
    { role: 'assistant', text: 'secret', blocks: [{ kind: 'thinking', text: 'secret' }] },
    { role: 'assistant', blocks: [{ kind: 'text', text: 'answer' }, { kind: 'toolcall', text: 'secret' }] },
    { role: 'user', text: 'secret', runnerPreparing: true },
  ];
  store.saveConversationTranscript(plain.id, [source[0]], guard(plain));
  const [promoted] = store.register([{ id: plain.id, taskId: 'ticket' }]);
  for (const row of [promoted, task]) {
    store.saveDeviceHistory(row.id, archive(source), guard(row));
    const page = store.localHistoryWindow(row.id);
    assert.equal(page.source, 'snapshot');
    assert.equal(page.indexed, true);
    assert.equal(page.partial, false);
    assert.deepEqual(textOf(page), [user('question'), reply('answer')]);
    assert.equal(page.items[1].blocks[0].text, 'answer');
    assert.equal(JSON.stringify(page.items).includes('secret'), false);
    const updated = [...source, user('next')];
    store.saveDeviceHistory(row.id, archive(updated, false), guard(row));
    const latest = store.localHistoryWindow(row.id, { ifRevision: page.pageRevision });
    assert.equal(latest.items.at(-1).text, 'next');
    assert.equal(latest.partial, true);
    assert.notEqual(latest.pageRevision, page.pageRevision);
  }
});

test('legacy snapshots and missing display pages use only the selected verified snapshot without repairing on read', t => {
  const { store, query, update } = fixture(t);
  const [row] = store.register([{ id: 'legacy', taskId: 'work', historyNativeOwners: 'old-format' }]);
  const messages = [user('question'), reply('first answer'), reply('second answer'), user('next question')];
  const body = archive(messages);
  body.snapshot.accessPolicy = { mode: 'readonly', grants: ['private-value'] };
  body.snapshot.modelSelection = { name: 'local-model', providerId: 'provider', token: 'private-value',
    model: { label: 'Saved model', extra: 'private-value' } };
  const saved = store.saveDeviceHistory(row.id, body, guard(row));
  const dbRows = () => query('SELECT * FROM local_history_text WHERE replica=?', row.id);
  const read = () => store.localHistoryWindow(row.id, { before: 3, limit: 2 });
  const original = read();
  assert.equal(original.indexed, true);
  assert.equal(original.modelLabel, 'Saved model');
  assert.equal(original.previewAccessMode, 'readonly');
  assert.equal(original.modelProviderId, 'provider');
  assert.equal(original.modelName, 'local-model');
  assert.equal(original.nextIsUser, true);
  assert.equal(original.userIndex, 0);
  assert.equal(JSON.stringify(original).includes('private-value'), false);
  assert.equal(JSON.stringify(dbRows()).includes('private-value'), false);
  update('DELETE FROM local_history_text WHERE replica=? AND position=1', row.id);
  const repaired = read();
  assert.equal(repaired.indexed, undefined);
  assert.deepEqual(repaired.items, original.items);
  assert.equal(dbRows().length, 3);
  update('DELETE FROM local_history_version WHERE replica=?', row.id);
  const legacy = read();
  assert.deepEqual(legacy.items, original.items);
  assert.equal(legacy.modelName, 'local-model');
  assert.equal(legacy.nextIsUser, true);
  assert.equal(legacy.userIndex, 0);
  assert.equal(dbRows().length, 0);
  assert.equal(store.deviceHistoryVersion(row.id), saved.digest);
  store.saveDeviceHistory(row.id, body, guard(row));
  assert.equal(read().indexed, true);
});

test('display index follows replacements, retires with joins and tombstones, and never authorizes text capture', t => {
  const { store, query, update } = fixture(t);
  const [chat, segment, other] = store.register(['chat', 'segment', 'other'].map(id => ({ id, historyProtection: 'account' })));
  const rows = id => query('SELECT position FROM local_history_text WHERE replica=?', id).length;
  const messages = [user('first'), reply('second'), user('third')];
  for (const row of [chat, segment, other]) {
    store.saveDeviceHistory(row.id, archive(messages), guard(row));
    assert.equal(rows(row.id), 3);
    assert.deepEqual(store.conversationTranscript(row.id), []);
    assert.equal(store.saveConversationTranscript(row.id, messages, guard(row)).ok, false);
  }
  update("CREATE TRIGGER forbid_rewrite BEFORE UPDATE ON local_history_text WHEN OLD.position=0 BEGIN SELECT RAISE(ABORT, 'unchanged prefix rewritten'); END");
  store.saveDeviceHistory(chat.id, archive(messages), guard(chat));
  store.saveDeviceHistory(chat.id, archive([messages[0], reply('new')]), guard(chat));
  assert.equal(rows(chat.id), 2);
  assert.equal(store.localHistoryWindow(chat.id).items.at(-1).text, 'new');
  store.join(chat.id, [segment.id]);
  assert.equal(rows(segment.id), 0);
  assert.equal(store.localHistoryWindow(segment.id).row.id, chat.id);
  store.lifecycle(segment.id, 'delete');
  assert.equal(rows(chat.id), 0);
  assert.equal(store.localHistoryWindow(chat.id), null);
  store.register([{ id: other.id, cached: true }]);
  assert.equal(rows(other.id), 0);
  assert.equal(store.localHistoryWindow(other.id), null);
  assert.equal(query('SELECT * FROM local_history_version').length, 0);
});

test('later dialogue wins over earlier display indexes while verified native extensions remain readable', t => {
  const { store, query } = fixture(t);
  const [row] = store.register([{ id: 'live' }]);
  const turn = [user('first'), reply('answer')];
  const old = archive(turn);
  old.snapshot.modelSelection = { name: 'provider/model' };
  store.saveDeviceHistory(row.id, old, guard(row));
  const newer = [...turn, user('follow up')];
  store.saveConversationTranscript(row.id, newer, guard(row));
  assert.deepEqual(textOf(store.localHistoryWindow(row.id)), newer);
  store.saveDeviceHistory(row.id, old, guard(row));
  const independent = store.localHistoryWindow(row.id);
  assert.equal(independent.modelName, 'provider/model');
  assert.equal(independent.source, 'transcript');
  assert.equal(query('SELECT * FROM local_history_text').length, 0);
  const complete = [...newer, reply('terminal')];
  store.saveDeviceHistory(row.id, archive(complete), guard(row));
  assert.deepEqual(textOf(store.localHistoryWindow(row.id)), complete);
  const split = [turn[0], reply('an'), reply('swer'), newer[2]];
  store.saveDeviceHistory(row.id, archive(split), guard(row));
  assert.deepEqual(textOf(store.localHistoryWindow(row.id)), newer);
});

test('damaged text falls back only for the requested window and does not reuse the previous cached generation', t => {
  const { store, update } = fixture(t);
  const [row] = store.register([{ id: 'chat' }]);
  const messages = [user('old'), reply('old answer'), user('new'), reply('new answer')];
  store.saveConversationTranscript(row.id, messages, guard(row));
  store.saveDeviceHistory(row.id, archive(messages), guard(row));
  const page = store.localHistoryWindow(row.id);
  assert.equal(page.source, 'transcript');
  update('UPDATE conversation_transcript SET data=? WHERE replica=? AND position=0', JSON.stringify(user('corrupt')), row.id);
  assert.equal(store.localHistoryWindow(row.id, { limit: 2 }).source, 'transcript');
  const restored = store.localHistoryWindow(row.id, { ifRevision: page.pageRevision });
  assert.equal(restored.source, 'snapshot');
  assert.deepEqual(textOf(restored), messages);
  update('DELETE FROM conversation_transcript WHERE replica=? AND position=2', row.id);
  assert.equal(store.localHistoryWindow(row.id).source, 'snapshot');
  update('UPDATE device_history SET data=? WHERE replica=?', '{}', row.id);
  const broken = store.localHistoryWindow(row.id);
  assert.equal(broken.source, 'missing');
  assert.deepEqual(broken.items, []);
  assert.equal(broken.damaged, true);
});

test('large messages are bounded at UTF-8 boundaries without losing earlier positions or rewriting storage', t => {
  const { store } = fixture(t);
  const [row] = store.register([{ id: 'long' }]);
  const messages = [user('earliest'), reply('🪶'.repeat(125000)), user('中'.repeat(80000))];
  store.saveConversationTranscript(row.id, messages, guard(row));
  const page = store.localHistoryWindow(row.id);
  assert.ok(page.bytes <= 256 * 1024);
  assert.equal(page.bytes, Buffer.byteLength(JSON.stringify(page.items)));
  const items = [...page.items];
  let cursor = page.next;
  while (cursor) {
    const prior = store.localHistoryWindow(row.id, { before: cursor });
    assert.ok(prior.bytes <= 256 * 1024);
    assert.ok(prior.start < cursor);
    items.unshift(...prior.items);
    cursor = prior.next;
  }
  assert.deepEqual(items.map(row => row.position), [0, 1, 2]);
  assert.equal(items[1].historyDisplayTruncated, true);
  assert.equal(items[1].text.includes('�'), false);
  const expanded = store.localHistoryWindow(row.id, { expand: true, before: 2, ifRevision: page.pageRevision });
  assert.deepEqual(textOf(expanded), [messages[1]]);
  assert.equal(expanded.pageRevision, page.pageRevision);
  assert.equal(expanded.start, 1);
  assert.equal(expanded.end, 2);
  assert.equal(store.localHistoryWindow(row.id, { expand: true, before: 4 }), null);
  assert.deepEqual(store.conversationTranscript(row.id), messages);
  assert.throws(() => store.localHistoryWindow(row.id, { before: -1 }));
  assert.throws(() => store.localHistoryWindow(row.id, { limit: 2001 }));
});

test('expansion returns exactly one public text, omitting a redundant large assistant block when needed', t => {
  const { store, update } = fixture(t);
  const [row] = store.register([{ id: 'task', taskId: 'work' }]);
  const messages = [user('start'), { ...reply('中'.repeat(450000)), toolCall: 'private-argument' }, user('x'.repeat(2200000))];
  store.saveDeviceHistory(row.id, archive(messages), guard(row));
  const read = () => store.localHistoryWindow(row.id, { expand: true, before: 2 });
  const indexed = read();
  assert.equal(indexed.indexed, true);
  assert.equal(indexed.bytes, Buffer.byteLength(JSON.stringify(indexed.items)));
  assert.ok(indexed.bytes <= 2 * 1024 * 1024);
  assert.equal(indexed.items.length, 1);
  assert.equal(indexed.items[0].text, messages[1].text);
  assert.equal(indexed.items[0].blocks, undefined);
  assert.equal(indexed.items[0].toolCall, undefined);
  assert.deepEqual(pageOf(row.id, 3, 2, [messages[1], messages[0]], true).items, indexed.items);
  assert.equal(store.localHistoryWindow(row.id, { expand: true, before: 3 }).items[0].historyDisplayTruncated, true);
  update('DELETE FROM local_history_version WHERE replica=?', row.id);
  assert.deepEqual(read().items, indexed.items);
});
