'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createWorker } = require('../main/conversation/replica-store.cjs');
const { create } = require('../main/conversation/desktop-history-reader.cjs');

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-reader-'));
  const store = createWorker(path.join(root, 'history.sqlite'));
  const app = { getPath: () => root };
  const event = { sender: new EventEmitter(), trusted: true };
  t.after(async () => {
    event.sender.emit('destroyed');
    await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let replays = 0;
  const reader = create({ app, store, session: {}, trusted: e => e.trusted, native: {
    read: async () => { replays++; throw Error('Unexpected native read'); },
  }, ...options });
  return { app, store, event, reader, replays: () => replays };
}
const messages = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'line ' + i }));
const guard = row => ({ expectedRevision: row.replicaRevision, expectedCatalogRevision: row.revision, expectedTransferId: '' });

test('desktop only pages device history without identity, private runtime state or an executable reference', async t => {
  const f = fixture(t);
  const { reader, store, event } = f;
  const [row] = await store.register([{ id: 'device', historyAliasIds: ['alias'], workOwner: 'private',
    historyProtection: 'account', creator: { account: 'private' }, taskId: 'private', title: 'Saved task', at: 15 }]);
  await store.saveDeviceHistory(row.id, { snapshot: { messages: messages(98), tools: [{ args: 'private' }] },
    coverage: { complete: true } }, guard(row));
  await store.register([{ id: 'copy', cached: true, source: { id: 'remote' }, title: 'private' }]);
  const catalog = await reader.list(event, { viewer: { user: '' } });
  assert.deepEqual(catalog.chats.map(item => item.id), ['device']);
  assert.equal(catalog.chats[0].deviceHistory, true);
  assert.doesNotMatch(JSON.stringify(catalog), /private|accountRows/);
  const first = await reader.request(event, 'alias');
  assert.equal(first.ok, true);
  assert.equal(first.sessionId, 'device');
  assert.match(first.ref, /^device-page-/);
  assert.equal(first.snapshot.execution.readOnly, true);
  assert.equal(first.snapshot.hasDeviceDetails, true);
  assert.equal(first.snapshot.messages.length, 40);
  assert.equal(first.snapshot.history.messageStart, 58);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  const other = { sender: new EventEmitter(), trusted: true };
  assert.equal((await reader.request(other, first.ref, { messageEnd: 58 })).ok, false);
  const earlier = await reader.request(event, first.ref, { messageEnd: 58, messageLimit: 40 });
  assert.deepEqual(earlier.snapshot.messages.map(row => row.text), messages(98).slice(18, 58).map(row => row.text));
  const next = await reader.request(other, 'device');
  assert.equal(next.timing.source, 'cache');
  assert.notEqual(next.ref, first.ref);
  assert.deepEqual(next.snapshot, first.snapshot);
  assert.equal((await reader.request(event, 'copy')).ok, false);
  assert.equal((await reader.request({ ...event, trusted: false }, 'device')).ok, false);
  await reader.request(other, next.ref, { release: true });
  assert.equal((await reader.request(other, next.ref, {})).ok, false);
  await store.lifecycle('device', 'delete');
  assert.equal((await reader.request(event, 'device')).ok, false);
  assert.equal((await reader.request(event, first.ref, { messageEnd: 58 })).ok, false);
  assert.equal((await reader.request(event, first.ref, { messageLimit: 40 })).ok, false);
  assert.equal(f.replays(), 0);
});

test('desktop replay keeps the preceding turn anchor without reopening the runtime or leaking receipts between pages', async t => {
  const { reader, store, event, replays } = fixture(t);
  const [row] = await store.register([{ id: 'timed' }]);
  const saved = messages(42);
  saved[2].sentAt = 2000;
  saved[3].completedAt = 7000;
  saved[41].stopReason = 'toolUse';
  saved.push({ role: 'assistant', text: 'Still writing', done: false });
  await store.saveDeviceHistory(row.id, { snapshot: { messages: saved, tools: [],
    turnMetrics: [{ fromMessage: 40, toMessage: 42, outcome: 'interrupted', elapsedMs: 15000 }] },
    coverage: { complete: true } }, guard(row));
  const { ref, snapshot } = await reader.request(event, row.id);
  assert.equal(snapshot.history.messageStart, 3);
  assert.equal(snapshot.hasDeviceDetails, undefined);
  assert.equal(snapshot.history.leadingUserSentAt, 2000);
  assert.equal(snapshot.messages[0].completedAt, 7000);
  assert.equal(snapshot.messages.at(-2).stopReason, 'toolUse');
  assert.equal(snapshot.messages.at(-1).done, false);
  assert.equal(snapshot.turnMetrics[0].outcome, 'interrupted');
  const older = await reader.request(event, ref, { messageEnd: 3, messageLimit: 40 });
  assert.equal(older.snapshot.turnMetrics, undefined);
  assert.equal(older.snapshot.history.nextIsUser, undefined);
  assert.equal(replays(), 0);
});

test('authorized downloads keep legacy sidebar origins without claiming native aliases or foreign copies', async t => {
  const { app, reader, store, event } = fixture(t);
  const access = require('../main/conversation/history-access');
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const actor = access.actor(app, identity);
  t.mock.method(access, 'actor', () => actor);
  const source = { id: 'original', account: 'one', hub: identity.hub };
  await store.register([
    { id: 'native', at: 40, historyAliasIds: ['segment'] },
    { id: 'older', at: 10, cached: true, source },
    { id: 'newer', at: 20, cached: true, source: { ...source, conversationId: 'legacy' }, sourceSessionId: 'segment' },
    { id: 'foreign', at: 30, cached: true, source: { ...source, account: 'two' }, sourceSessionId: 'private' },
  ]);
  const read = () => reader.list(event, { viewer: { user: 'one', hub: identity.hub }, limit: 1 });
  const page = await read();
  assert.deepEqual(page.chats.map(row => row.id), ['native']);
  const byId = new Map(page.localCatalog.items.map(item => [item.id, item]));
  assert.deepEqual(byId.get('newer').originIds, ['original', 'legacy']);
  assert.deepEqual(byId.get('newer').historyAliasIds, []);
  assert.deepEqual(byId.get('older').originIds, []);
  assert.equal(byId.has('foreign'), false);
  assert.doesNotMatch(JSON.stringify(page.localCatalog), /private|fixture.invalid/);
  await store.lifecycle('newer', 'delete');
  const deleted = (await read()).localCatalog.items.filter(item => item.originIds.includes('original'));
  assert.deepEqual(deleted.map(item => [item.id, item.deleted]), [['newer', true]]);
});

test('version check drops edited pages and a stale revision cannot expand another text', async t => {
  const { reader, store, event } = fixture(t);
  const [row] = await store.register([{ id: 'big', title: 'Original' }]);
  const text = '中文'.repeat(65000);
  const values = [...messages(3), { role: 'assistant', text }];
  await store.saveConversationTranscript(row.id, values, guard(row));
  const first = await reader.request(event, 'big');
  const end = first.snapshot.messages.at(-1);
  assert.ok(end.historyDisplayTruncated);
  assert.equal(end.position, 3);
  assert.equal((await reader.request(event, first.ref, { expandMessage: 3 })).message.text, text);
  const updated = [...values, { role: 'user', text: 'next' }];
  await store.saveConversationTranscript(row.id, updated, guard(row));
  assert.equal((await reader.request(event, first.ref, { expandMessage: 3 })).ok, false);
  const fresh = await reader.request(event, 'big');
  assert.notEqual(fresh.timing.source, 'cache');
  assert.equal(fresh.snapshot.messages.at(-1).text, 'next');
  event.sender.emit('did-start-loading');
  assert.equal((await reader.request(event, fresh.ref, {})).ok, false);
});

test('a work-only view and idle prefetch never recover the native session, and an old title recovers just itself', async t => {
  const reads = [], cards = [];
  const { reader, store, event } = fixture(t, {
    native: { read: async ({ row }) => { reads.push(row.id); return { snapshot: { messages: messages(8) } }; } },
    cards: async (_, row) => { cards.push(row.id); return { sessionId: row.id, workOnly: !!row.workOnly, cards: [] }; },
  });
  await store.register([{ id: 'form', workOnly: true }, { id: 'old' }, { id: 'other' }]);
  reader.prefetch(event, ['old', 'other', 'form']);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(reads, []);
  assert.deepEqual(cards, []);
  const form = await reader.request(event, 'form');
  assert.equal(form.snapshot.workOnly, true);
  assert.equal(form.ref, '');
  const old = await reader.request(event, 'old');
  assert.equal(old.snapshot.messages.at(-1).text, 'line 7');
  assert.deepEqual(reads, ['old']);
  assert.deepEqual(cards, ['form', 'old']);
});

test('a slow Pi label read follows the already visible text and stays bound to its original view and revision', async t => {
  const { reader, store, event, app } = fixture(t);
  const cwd = app.getPath('userData'), directory = path.join(cwd, 'pi-agent', 'sessions');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'pending.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'pending' }));
  const [row] = await store.register([{ id: 'pending', path: file, cwd, adapterId: 'pi' }]);
  await store.saveConversationTranscript(row.id, messages(2), guard(row));
  let finish;
  const slow = new Promise(resolve => { finish = resolve; });
  const reads = t.mock.method(require('../main/pi-session/archive-history'), 'readSummary', () => slow);
  const first = await reader.request(event, row.id);
  assert.equal(first.snapshot.messages[1].text, 'line 1');
  assert.equal(first.snapshot.previewAccessMode, undefined);
  assert.equal(first.labelsPending, true);
  const query = { readLabels: true };
  assert.equal((await reader.request({ ...event, sender: new EventEmitter() }, first.ref, query)).ok, false);
  const labels = reader.request(event, first.ref, query);
  const closed = await reader.request(event, row.id);
  const stale = reader.request(event, closed.ref, query);
  await reader.request(event, closed.ref, { release: true });
  const policy = require('../main/access-control/policy').create('full', cwd);
  finish({ id: row.id, accessPolicy: policy, lastAccessPolicy: policy, modelName: 'saved' });
  assert.deepEqual(await labels, { ok: true, labels: { previewAccessMode: 'full',
    modelSelection: { name: 'saved', model: { id: 'saved', label: 'saved' } } } });
  assert.equal((await stale).ok, false);
  assert.equal(reads.mock.callCount(), 1);
  await store.saveConversationTranscript(row.id, messages(4), guard(row));
  assert.equal((await reader.request(event, first.ref, query)).ok, false);
});

test('a page opened before a profile change cannot be returned afterwards', async t => {
  const { reader, store, event, app } = fixture(t, {
    cards: async () => { app.getPath = () => 'different device data'; return { cards: [] }; },
  });
  await store.register([{ id: 'existing' }]);
  assert.equal((await reader.request(event, 'existing')).ok, false);
  await assert.rejects(reader.list(event, {}));
});

test('a deleted form cannot be returned after waiting for the card file', async t => {
  const { reader, store, event } = fixture(t, {
    cards: async () => {
      await store.lifecycle('form', 'delete');
      return { workOnly: true, cards: [{ title: 'stale' }] };
    },
  });
  await store.register([{ id: 'form', workOnly: true }]);
  assert.deepEqual(await reader.request(event, 'form'), { ok: false, notFound: true });
});

test('legacy desktop text is read in process without an Agent or Runner', async t => {
  const bridge = require('../main/agent-runtime/pi-session-bridge');
  const agent = t.mock.method(bridge, 'historyEntry', async () => { throw Error('unexpected agent'); });
  const rpc = t.mock.method(require('../main/runner-runtime'), 'rpc', async () => { throw Error('unexpected runner'); });
  const { app, reader, store, event } = fixture(t, { session: bridge, native: undefined });
  const directory = path.join(require('../main/pi-session/model-config').agentDir(app), 'sessions', 'fixture');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'legacy.jsonl'), [
    { type: 'session', id: 'legacy', timestamp: new Date().toISOString(), cwd: app.getPath('userData') },
    { type: 'message', id: 'one', message: { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: Date.now() } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  await store.register([{ id: 'legacy', title: 'Old chat' }, { id: 'runner', adapterId: 'opencode', title: 'Runner' }]);
  assert.equal((await reader.request(event, 'legacy')).snapshot.messages.at(-1).text, 'hello');
  const missing = await reader.request(event, 'runner');
  assert.equal(missing.snapshot.historyRecovery.bodyMissing, true);
  assert.equal(agent.mock.callCount(), 0);
  assert.equal(rpc.mock.callCount(), 0);
});

test('an indexed chat deleted while reading the sidecar cannot return stale text', async t => {
  const { reader, store, event } = fixture(t, {
    cards: async () => {
      await store.lifecycle('plain', 'delete');
      return { cards: [] };
    },
  });
  const [row] = await store.register([{ id: 'plain' }]);
  await store.saveConversationTranscript(row.id, messages(2), guard(row));
  assert.deepEqual(await reader.request(event, row.id), { ok: false, notFound: true });
});

test('a title-only preview never combines recovered data with a newer transcript', async t => {
  const { reader, store, event } = fixture(t, {
    native: { read: async ({ row }) => {
      await store.saveConversationTranscript(row.id, messages(4), guard(row));
      return { snapshot: { messages: messages(2) } };
    } },
  });
  const [row] = await store.register([{ id: 'upgraded', adapterId: 'pi' }]);
  assert.deepEqual(await reader.request(event, row.id), { ok: false, notFound: true });
  const fresh = await reader.request(event, row.id);
  assert.equal(fresh.snapshot.messages.length, 4);
});

test('the catalog routes older pins and the sidebar distinguishes draft badges from runtime provenance', async t => {
  const { reader, store, event, app } = fixture(t);
  await store.register([
    { id: 'ordinary', adapterId: 'qwen', usedHarnesses: ['pi', 'qwen', 'unknown-runtime'] },
    { id: 'draft', workOnly: true, usedHarnesses: [], draftAdapterId: 'kimi' },
    { id: 'sidecar', workOnly: true, usedHarnesses: [] },
    { id: 'application' },
  ]);
  const file = require('../main/conversation/work-conversation-cards').location(app, 'sidecar');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId: 'sidecar', owner: 'not-shared',
    draftSelectionRevision: 1, draftSelection: { adapterId: 'codex', modelName: 'not-shared' }, cards: [] }));
  const dir = path.join(app.getPath('userData'), 'conversation-app-origins');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, require('node:crypto').createHash('sha256').update('application').digest('hex') + '.json'), '{}');
  const first = await reader.list(event, { limit: 1 });
  assert.equal(first.chats.length, 1);
  assert.equal(first.localCatalog.items.find(item => item.id === 'application').deviceHistory, false);
  assert.equal(first.localCatalog.items.find(item => item.id === 'ordinary').deviceHistory, true);
  const page = await reader.list(event, {});
  const rows = Object.fromEntries(page.chats.map(item => [item.id, item]));
  assert.deepEqual(rows.ordinary.usedHarnesses, ['pi', 'qwen']);
  assert.deepEqual(rows.draft.usedHarnesses, []);
  assert.equal(rows.draft.draftAdapterId, 'kimi');
  assert.equal(rows.sidecar.draftAdapterId, 'codex');
  assert.doesNotMatch(JSON.stringify(page), /not-shared/);
  assert.equal(rows.application.deviceHistory, false);
});
