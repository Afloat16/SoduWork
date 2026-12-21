'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const { scope } = require('../main/platform-connections/runtime.cjs');
const cardsModule = require('../main/conversation/work-conversation-cards');
const { createWorker } = require('../main/conversation/replica-store.cjs');

test('a Pi archive with only indexed creator evidence opens without claiming work cards', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-indexed-creator-')), app = { getPath: () => root };
  const store = createWorker(path.join(root, 'history.sqlite')), id = 'ordinary', user = identity();
  t.after(async () => { await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => user);
  const access = require('../main/conversation/history-access');
  const original = { id, adapterId: 'pi', count: 2 };
  let native = original;
  await store.register([{ ...original, creator: { account: 'one', hub: user.hub } }]);
  const cards = cardsModule.create({ app, session: { archivedConversation: async () => native },
    sharedHistory: { store }, identityOf: () => user });
  const read = () => cards.read(id, access.actor(app));
  assert.deepEqual(await read(), { ok: true, sessionId: id, cards: [], workOnly: false,
    draftSelection: null, draftSelectionRevision: 0 });
  assert.equal((await cards.read(id)).ok, false);
  const form = { id: 'task', actionId: 'work.requirement.create', prompt: 'Private form' };
  assert.equal((await cards.save(id, form)).ok, false);
  assert.equal(fs.existsSync(cardsModule.location(app, id)), false);
  for (const extra of [{ taskId: 'task' }, { workOwner: scope(identity('two')) }, { workOnly: true }]) {
    native = { ...original, ...extra };
    const result = await read();
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(result.cards, []);
    assert.equal(result.draftSelection, null);
    assert.equal((await cards.save(id, form)).ok, false);
  }
  native = original;
  const file = cardsModule.location(app, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId: id, owner: scope(identity('two')), cards: [form] }));
  const historical = await read();
  assert.equal(historical.sharedOnDevice, true);
  assert.equal(historical.sameHub, false, 'An unrelated form cannot supply an actionable receipt');
  assert.equal(historical.cards[0].prompt, 'Private form');
  assert.equal((await cards.save(id, form)).ok, false);
});

test('opening a started local requirement reads its saved form without authenticating with Hub or opening a runner', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-local-requirement-form-')), app = { getPath: () => root };
  const store = createWorker(path.join(root, 'history.sqlite')), id = 'local-task-chat', a = identity();
  t.after(async () => { await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let current = a;
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => current);
  const access = require('../main/conversation/history-access');
  const row = { id, taskId: 'task', workOnly: true, nativeSessionStarted: true, workOwner: scope(a),
    creator: { account: 'one', hub: a.hub }, adapterId: 'qwen', historyAliasIds: ['older-segment'] };
  await store.register([row]);
  const file = cardsModule.location(app, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const card = { id: 'form', actionId: 'work.requirement.create', state: { phase: 'succeeded', receipt: { id: 'task' } } };
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId: id, owner: scope(a), cards: [card] }));
  const cards = cardsModule.create({ app, sharedHistory: { store },
    identityOf: () => assert.fail('display cannot depend on token renewal'),
    session: { archivedConversation: () => assert.fail('display cannot depend on runner startup') } });
  const result = await cards.read('older-segment', access.actor(app));
  assert.equal(result.ok, true, result.reason); assert.equal(result.workOnly, false);
  assert.deepEqual(result.cards, [card]);
  const originalGet = store.get.bind(store);
  t.mock.method(store, 'get', async key => { const found = await originalGet(key); current = identity('two'); return found; });
  const stale = await cards.read(id, access.actor(app));
  assert.equal(stale.ok, false); assert.equal(stale.cards, undefined);
});

test('the signed-in owner can open an unexecuted requirement draft using its local Hub binding', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-local-form-only-')), app = { getPath: () => root };
  const store = createWorker(path.join(root, 'history.sqlite')), id = 'draft', a = identity();
  t.after(async () => { await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => a);
  await store.register([{ id, workOnly: true, workOwner: scope(a), count: 0 }]);
  require('../main/conversation/session-memory').bind(app, id, a, [], true);
  const file = cardsModule.location(app, id), card = { id: 'form', actionId: 'work.requirement.create', prompt: 'Saved draft' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId: id, owner: scope(a), cards: [card] }));
  const cards = cardsModule.create({ app, sharedHistory: { store },
    identityOf: () => assert.fail('reading a saved form cannot renew credentials'),
    session: { archivedConversation: () => assert.fail('reading a saved form cannot start a runner') } });
  const result = await cards.read(id, require('../main/conversation/history-access').actor(app));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.workOnly, true); assert.deepEqual(result.cards, [card]);
});

test('a stopped retired Claude inventory does not block a verified local transcript or grant card and execution access', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-retired-cards-')), app = { getPath: () => root };
  const a = identity(), b = identity('two');
  const store = createWorker(path.join(root, 'fixture.sqlite'));
  const legacy = require('../main/agent-runtime/runner-history.cjs').createRunnerHistoryProvider({ app, adapterId: 'claude' });
  const missing = { ok: false, notFound: true };
  let strictPi = missing;
  const noRuntime = { historyEntry: async (_app, _id, options) => options?.strict ? strictPi : missing, probe: async () => ({ available: false }),
    open() { throw Error('Must not start an Agent'); } };
  const bridge = require('../main/agent-runtime/pi-session-bridge').createPiSessionBridge({ app, sessionModule: noRuntime,
    runnerAdapters: [], historyAdapters: [legacy] });
  let current = b;
  const history = require('../main/conversation/shared-history.cjs').create({ app, store, session: bridge, identityOf: () => current });
  t.after(async () => { await history.close(); await bridge.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const [row] = await store.register([{ id: 'retired', adapterId: 'claude', deviceHistory: true, historyContentState: 'available',
    historyAliasIds: ['old-native'], creator: { account: 'one', hub: a.hub }, workOwner: scope(a), count: 1 }]);
  const saved = await store.saveDeviceHistory(row.id, { snapshot: { messages: [{ role: 'user', text: 'Synthetic retained text' }], tools: [] },
    coverage: { complete: true, sources: [{ id: row.id, adapterId: 'claude', revision: '1' }] } }, { expectedRevision: row.replicaRevision });
  assert.equal(saved.ok, true);
  await assert.rejects(bridge.archivedConversation(app, row.id), { code: 'RUNNER_HISTORY_UNAVAILABLE' });
  let remoteReads = 0;
  bridge.setExternalHistory({ historyEntry() { remoteReads++; return null; } });
  const cards = cardsModule.create({ app, sharedHistory: history, session: bridge, identityOf: () => current });
  const empty = { ok: true, sessionId: row.id, cards: [], workOnly: false, draftSelection: null, draftSelectionRevision: 0 };
  assert.deepEqual(await cards.read('old-native'), empty);
  assert.equal(remoteReads, 0);
  const view = await history.open(row.id, { historyPreview: true, allowContinuation: true });
  assert.equal(view.snapshot().messages[0].text, 'Synthetic retained text');
  assert.equal(view.snapshot().execution.canContinueOnDevice, false);
  assert.equal((await view.send('Do not replay')).accepted, false);
  await view.close();
  const [piRow] = await store.register([{ id: 'cleaned-pi', adapterId: 'pi', deviceHistory: true, historyContentState: 'available',
    creator: row.creator, workOwner: row.workOwner, count: 1 }]);
  assert.equal((await store.saveDeviceHistory(piRow.id, { snapshot: { messages: [{ role: 'user', text: 'Independent Pi text' }], tools: [] },
    coverage: { complete: true, sources: [{ id: piRow.id, adapterId: 'pi', revision: 'sha' }] } },
    { expectedRevision: piRow.replicaRevision })).ok, true);
  assert.deepEqual(await cards.read(piRow.id), { ...empty, sessionId: piRow.id });
  const piView = await history.open(piRow.id, { historyPreview: true, allowContinuation: true });
  assert.equal(piView.snapshot().messages[0].text, 'Independent Pi text');
  await piView.close();
  assert.equal((await cards.saveDraftSelection(row.id, { selection: {}, revision: 0 })).ok, false);
  current = { ...b, hub: 'https://other.invalid' };
  assert.deepEqual(await cards.read('old-native'), empty);
  current = b;
  for (const failed of [{ ok: false, reason: 'Index unreadable' }, { ok: true, entry: { id: 'mismatched' } },
    { ok: true, entry: { id: row.id, taskId: 'native-task' } }]) {
    strictPi = failed;
    assert.equal((await cards.read('old-native')).ok, false);
    assert.equal((await cards.read(piRow.id)).ok, false);
  }
  strictPi = missing;
  await store.register([{ ...row, historyProtection: 'account' }]);
  assert.equal((await cards.read('old-native')).ok, false);
});

test('ordinary device history prepares an empty work-card view for another account without granting private reads or writes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-device-work-cards-'));
  const app = { getPath: () => root }, a = identity();
  const b = identity('two'), row = { id: 'ordinary', title: 'Native chat', adapterId: 'pi', count: 1,
    creator: { account: 'one', hub: a.hub }, workOwner: scope(a), localReplica: true };
  const store = createWorker(path.join(root, 'fixture.sqlite'));
  t.after(async () => { await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let native = row, current = b;
  const session = { findBySessionId: () => null, archivedConversation: async () => native };
  const cards = cardsModule.create({ app, session, sharedHistory: { store }, identityOf: () => current });
  const empty = { ok: true, sessionId: row.id, cards: [], workOnly: false, draftSelection: null, draftSelectionRevision: 0 };
  assert.deepEqual(await cards.read(row.id), empty, 'The cold native path must allow the chat opener to proceed');
  await store.register([{ ...row, deviceHistory: true, historyAliasIds: ['native-segment'] }]);
  native = { ...row, taskId: 'task-on-native' };
  assert.equal((await cards.read('native-segment')).ok, false, 'A new native task restriction overrides the retained ordinary row');
  native = null;
  assert.deepEqual(await cards.read('native-segment'), empty, 'Use the verified canonical ID when opening a retained alias');
  native = row;
  current = { ...b, hub: 'https://other.invalid' };
  assert.deepEqual(await cards.read(row.id), empty);
  current = b;
  assert.equal((await cards.saveDraftSelection(row.id, { selection: {}, revision: 0 })).ok, false);
  const card = { id: 'task-card', actionId: 'work.requirement.create', prompt: 'Private form', seed: {}, state: {}, files: [] };
  assert.equal((await cards.save(row.id, card)).ok, false);
  current = a;
  const saved = await cards.save(row.id, card);
  assert.equal(saved.ok, true, saved.reason);
  assert.equal((await cards.read('native-segment')).cards.length, 1);
  current = b;
  const denied = await cards.read('native-segment');
  assert.equal(denied.ok, false);
  assert.equal(denied.cards, undefined);
  assert.equal(denied.draftSelection, undefined);
  await store.lifecycle(row.id, 'delete');
  native = null;
  assert.equal((await cards.read(row.id)).ok, false);
});

test('shared desktop cards display local text without restoring creator permissions or remote drafts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-shared-card-')), app = { getPath: () => root };
  const store = createWorker(path.join(root, 'history.sqlite')), id = 'saved-work', owner = identity(), viewer = identity('two');
  t.after(async () => { await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let current = viewer;
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => current);
  const access = require('../main/conversation/history-access');
  const row = { id, adapterId: 'pi', workOnly: true, creator: { account: 'one', hub: owner.hub },
    workOwner: scope(owner), historyAliasIds: ['older'], taskId: 'task' };
  await store.register([row]);
  const file = cardsModule.location(app, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const card = { id: 'receipt', actionId: 'work.requirement.create', prompt: 'Describe the change',
    seed: { transcriptAnchor: { after: 3, messageKey: 'key' }, private: 'omit' },
    state: { phase: 'succeeded', ownerScope: 'omit', submission: { key: 'omit' },
      draft: { title: 'Review', note: 'Describe the change' }, receipt: { id: 'task', title: 'Ticket' } },
    files: [{ name: 'file', data: 'omit' }] };
  const body = JSON.stringify({ version: 1, sessionId: id, owner: scope(owner),
    draftSelection: { adapterId: 'omit' }, draftSelectionRevision: 1, cards: [card] });
  fs.writeFileSync(file, body);
  const cards = cardsModule.create({ app, sharedHistory: { store }, session: { archivedConversation: async () => row },
    identityOf: () => current });
  for (const actor of [viewer, { ...viewer, hub: 'https://other.invalid' }, null]) {
    current = actor;
    const reply = await cards.read('older', access.actor(app));
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(reply.sharedOnDevice, true);
    assert.equal(reply.workOnly, false);
    assert.equal(reply.sameHub, actor === viewer);
    assert.equal(reply.cards[0].state.receipt.id, actor === viewer ? 'task' : undefined);
    assert.equal(reply.cards[0].state.receipt.title, 'Ticket');
    assert.equal(reply.cards[0].seed.transcriptAnchor.after, 3);
    assert.equal(JSON.stringify(reply).includes('omit'), false);
    assert.equal((await cards.save(id, { id: 'new', actionId: card.actionId, prompt: 'Overwrite' })).ok, false);
    assert.equal((await cards.saveDraftSelection(id, { selection: {}, revision: 1 })).ok, false);
  }
  await assert.rejects(cardsModule.assertCreatedTask(app, id, 'task', viewer));
  assert.equal(fs.readFileSync(file, 'utf8'), body);
  current = owner;
  assert.deepEqual((await cards.read(id, access.actor(app))).cards, [card]);
});
