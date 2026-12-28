'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const { create: createStore } = require('../main/conversation/replica-store.cjs');
const { create } = require('../main/conversation/shared-history.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-history-'));
  const app = { getPath: () => root }, file = path.join(root, 'pi-agent', 'sessions', 'one.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let current = identity(), denied = false, history, store;
  const row = { id: 'one', adapterId: 'pi', path: file, cwd: root, title: 'Synthetic history', count: 300,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(current),
    taskId: '', creator: { account: 'one', hub: current.hub } };
  const session = {
    historyEntry: async (_app, id, options) => {
      assert.equal(options?.strict, true);
      if (denied) return { ok: false, reason: 'EACCES: synthetic access denied' };
      return id === row.id && fs.existsSync(file) ? { ok: true, entry: row } : { ok: false, notFound: true };
    },
    archivedConversation: async () => null, findBySessionId: () => null,
  };
  function open() { store = createStore(path.join(root, 'history.sqlite')); history = create({ app, session, store, identityOf: () => current }); }
  open();
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function write(count = 300) {
    const entries = [{ type: 'session', id: 'one' }];
    for (let i = 0; i < count; i++) entries.push({ type: 'message', id: 'entry-' + i,
      message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: 'Message ' + i }] } });
    entries.push({ type: 'message', id: 'tool-call', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'tool-one', name: 'read', arguments: { path: 'synthetic.txt' } }] } },
    { type: 'message', id: 'tool-result', message: { role: 'toolResult', toolCallId: 'tool-one', toolName: 'read', content: [{ type: 'text', text: 'Full synthetic receipt' }] } });
    fs.writeFileSync(file, entries.map(value => JSON.stringify(value)).join('\n') + '\n');
  }
  return { root, app, row, file, session, write, get history() { return history; }, get store() { return store; },
    identity: () => current, setIdentity: value => { current = value; }, deny: () => { denied = true; },
    async restart() { await history.close(); open(); } };
}
test('Pi retries a torn final record from a fresh verified snapshot only', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  const original = fs.readFileSync(f.file, 'utf8');
  const read = (guard = () => {}, options) =>
    readPiArchive(f.app, f.session, 'one', guard, undefined, undefined, options);
  const lookup = f.session.historyEntry;
  let calls = 0;
  t.mock.method(f.session, 'historyEntry', async (...args) => {
    if (++calls === 2) fs.writeFileSync(f.file, original);
    return lookup(...args);
  });
  fs.writeFileSync(f.file, original.slice(0, -5));
  const complete = await read(undefined, { retryDelays: [1, 1, 1, 1] });
  assert.equal(calls, 2);
  assert.equal(complete.entries.at(-1).message.role, 'toolResult');
  fs.writeFileSync(f.file, original + '{"type":');
  await assert.rejects(() => read(undefined, { retryDelays: [1, 1, 1, 1] }),
    { code: 'NATIVE_HISTORY_UNAVAILABLE', incompletePiTail: true });
  assert.equal(calls, 5, 'an unchanged torn tail stops after the stable-read limit');
  fs.writeFileSync(f.file, original + '{"type":\n{}\n');
  await assert.rejects(() => read(undefined, { retryDelays: [1, 1, 1, 1] }), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
  assert.equal(calls, 6, 'Malformed interior records are never retried');
});

test('Pi aborts a torn-tail retry when the identity guard changes during backoff', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  const original = fs.readFileSync(f.file, 'utf8');
  fs.writeFileSync(f.file, original.slice(0, -5));
  let lookups = 0, guards = 0;
  const lookup = f.session.historyEntry;
  t.mock.method(f.session, 'historyEntry', async (...args) => {
    lookups++;
    return lookup(...args);
  });
  const guard = () => {
    guards++;
    if (guards === 3) throw Object.assign(Error('identity changed'), { code: 'NATIVE_HISTORY_CHANGED' });
  };
  await assert.rejects(
    readPiArchive(f.app, f.session, 'one', guard, undefined, undefined, { retryDelays: [1, 1, 1] }),
    { code: 'NATIVE_HISTORY_CHANGED' });
  assert.equal(lookups, 1, 'the archive is not reread after authorization changes');
  assert.equal(guards, 3, 'the guard runs again after the retry delay');
});

test('Pi stops retrying an unchanged torn tail after the stable-read limit', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  fs.appendFileSync(f.file, '{"type":');
  let lookups = 0;
  const lookup = f.session.historyEntry;
  t.mock.method(f.session, 'historyEntry', async (...args) => {
    lookups++;
    return lookup(...args);
  });
  await assert.rejects(
    readPiArchive(f.app, f.session, 'one', () => {}, undefined, undefined, { retryDelays: [1, 1, 1, 1] }),
    { code: 'NATIVE_HISTORY_UNAVAILABLE', incompletePiTail: true });
  assert.equal(lookups, 3, 'unchanged torn tails do not consume the full retry budget');
});

test('Pi rechecks a stable-looking tail if the writer finished after the third read', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  const original = fs.readFileSync(f.file);
  fs.truncateSync(f.file, original.length - 5);
  const lookup = t.mock.method(f.session, 'historyEntry');
  let completed = false;
  const guard = entry => {
    if (!entry && !completed && lookup.mock.callCount() === 3) {
      fs.appendFileSync(f.file, original.subarray(-5));
      completed = true;
    }
  };
  const result = await readPiArchive(f.app, f.session, 'one', guard, undefined, undefined, { retryDelays: [0, 0, 0, 0] });
  assert.equal(lookup.mock.callCount(), 4);
  assert.equal(result.entries.at(-1).message.role, 'toolResult');
  assert.deepEqual(fs.readFileSync(f.file), original);
});

test('a Pi tail removed during validation is resolved by a fresh authorized lookup', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  fs.appendFileSync(f.file, '{"type":');
  const lookup = t.mock.method(f.session, 'historyEntry');
  const guard = entry => { if (!entry && fs.existsSync(f.file)) fs.unlinkSync(f.file); };
  await assert.rejects(readPiArchive(f.app, f.session, 'one', guard, undefined, undefined,
    { retryDelays: [0, 0] }), { code: 'NATIVE_HISTORY_MISSING' });
  assert.equal(lookup.mock.callCount(), 2);
});

test('Pi bounds retries even when every snapshot changes and extra delays are supplied', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  fs.appendFileSync(f.file, '{"type":"');
  const lookup = f.session.historyEntry;
  const attempts = t.mock.method(f.session, 'historyEntry', (...args) => {
    fs.appendFileSync(f.file, 'a');
    return lookup(...args);
  });
  await assert.rejects(readPiArchive(f.app, f.session, 'one', () => {}, undefined, undefined,
    { retryDelays: Array(10).fill(0) }), { code: 'NATIVE_HISTORY_UNAVAILABLE', incompletePiTail: true });
  assert.equal(attempts.mock.callCount(), 5);
});

test('valid Pi records can finish mid-string, escape, keyword, number or nested value', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  const prefix = fs.readFileSync(f.file, 'utf8');
  const record = '{"type":"custom","data":["中文","\\u4e2d",true,null,1e+2,{}]}';
  for (const part of ['中', '\\u4e', 'tru', 'nu', '1e+', '{}']) {
    const offset = record.indexOf(part) + part.length;
    fs.writeFileSync(f.file, prefix + record.slice(0, offset));
    let appended = false;
    const guard = entry => {
      if (!entry && !appended) {
        fs.appendFileSync(f.file, record.slice(offset));
        appended = true;
      }
    };
    const archive = await readPiArchive(f.app, f.session, 'one', guard, undefined, undefined, { retryDelays: [0] });
    assert.deepEqual(archive.entries.at(-1), JSON.parse(record), part);
  }
});

test('a malformed final Pi record offers recovery without retrying a syntax error', async t => {
  const f = fixture(t);
  f.write(2);
  const { readPiArchive } = require('../main/conversation/device-history-native.cjs');
  fs.appendFileSync(f.file, '{"type":}');
  const lookup = t.mock.method(f.session, 'historyEntry');
  await assert.rejects(readPiArchive(f.app, f.session, 'one', () => {}, undefined, undefined,
    { retryDelays: [0, 0, 0] }), { code: 'NATIVE_HISTORY_UNAVAILABLE', incompletePiTail: true });
  assert.equal(lookup.mock.callCount(), 1);
});

test('a torn Pi archive without a backup offers a separate device chat without replaying a prefix', async t => {
  const f = fixture(t);
  f.write(2);
  await f.history.register([f.row]);
  fs.appendFileSync(f.file, '{"type":');
  const bytes = fs.readFileSync(f.file);
  const view = await f.history.open('one', { historyPreview: true, allowContinuation: true });
  const snapshot = view.snapshot();
  assert.equal(snapshot.execution.canForkOnDevice, true);
  assert.equal(snapshot.execution.canContinueOnDevice, false);
  assert.equal(snapshot.messages.length, 0);
  await view.close();
  assert.deepEqual(fs.readFileSync(f.file), bytes);
});

test('a verified Pi backup stays visible until the native writer finishes and the same chat can reopen', async t => {
  const f = fixture(t);
  f.write(2);
  await f.history.register([f.row]);
  await f.history.backfill('one');
  const complete = fs.readFileSync(f.file);
  fs.appendFileSync(f.file, '{"type":');
  const open = () => f.history.open('one', { historyPreview: true, allowContinuation: true });
  const preview = await open();
  assert.equal(preview.snapshot().messages[0].text, 'Message 0');
  assert.equal(preview.snapshot().execution.canContinueOnDevice, false);
  assert.equal(preview.snapshot().execution.canForkOnDevice, true);
  assert.equal(preview.snapshot().historyRecovery.reasonCode, 'HISTORY_INCOMPLETE');
  await preview.close();
  fs.writeFileSync(f.file, complete);
  const reopened = await open();
  assert.equal(reopened.sessionId, 'one');
  assert.equal(reopened.snapshot().execution.canContinueOnDevice, true);
  await reopened.close();
});

test('local requirements remain visible across accounts alongside independently continued chat branches', async t => {
  const f = fixture(t), partitions = require('../main/conversation/requirement-partitions.cjs');
  const access = require('../main/conversation/history-access');
  f.write(2);
  await f.history.projectRows([f.row]);
  const owner = f.identity(), handle = { sessionId: f.row.id, historyRow: () => f.row };
  await partitions.ensure({ app:f.app, identity:owner, handle, assertCurrent() {} });
  const part = partitions.read(f.app, f.row.id);
  assert.equal(f.store.get(part.ordinaryId), null);
  f.row.taskId = 'restricted';
  await f.history.projectRows([f.row]);
  await f.history.register([{ ...f.row, id:part.ordinaryId, taskId:'', title:'Old ordinary copy', path:undefined }]);
  const pageIds = async () => (await f.history.page({})).chats.map(row => row.id);
  assert.deepEqual(await pageIds(), [f.row.id]);
  f.setIdentity(identity('two'));
  assert.deepEqual(await pageIds(), [part.logicalId]);
  const other = access.actor(f.app, f.identity());
  partitions.assertVisible(f.app, part.logicalId, other);
  assert.throws(() => partitions.assertVisible(f.app, part.ordinaryId, other));
  // Older releases marked the ordinary branch active only after accepting a new message.
  const key = require('node:crypto').createHash('sha256').update(f.row.id).digest('hex');
  fs.writeFileSync(path.join(f.root, 'requirement-chat-partitions', key + '.json'), JSON.stringify({ ...part, ordinaryActive:true }));
  assert.deepEqual(new Set(await pageIds()), new Set([part.ordinaryId, part.logicalId]));
  partitions.assertVisible(f.app, part.ordinaryId, other);
  partitions.assertVisible(f.app, part.logicalId, other);
  f.setIdentity(owner);
  assert.deepEqual(new Set(await pageIds()), new Set([part.ordinaryId, part.logicalId]));
});

test('pure requirements never create empty sidebar conversations and old empty seeds do not occupy local history pages', async t => {
  const f = fixture(t), partitions = require('../main/conversation/requirement-partitions.cjs');
  const owner = f.identity();
  f.row.taskId = 'requirement';
  await f.history.register([f.row]);
  await partitions.ensure({ app: f.app, identity: owner, handle: { sessionId: f.row.id, historyRow: () => f.row,
    snapshot: () => ({ messages: [{ role: 'user', text: 'Requirement instructions' }] }) },
    store: f.store, workRoot: () => f.root, assertCurrent() {} });
  const part = partitions.read(f.app, f.row.id);
  assert.equal(f.store.get(part.ordinaryId), null);
  assert.equal(fs.existsSync(path.join(f.root, 'temp', part.ordinaryId)), false);
  // Emulate an existing v1 profile with a pure requirement plus an independent
  // ordinary chat. Verify both the first visible page and its membership index.
  const base = { creator: f.row.creator, workOwner: f.row.workOwner, adapterId: 'pi', location: 'local' };
  await f.history.register([{ ...base, id: part.ordinaryId, count: 0, title: '本地对话', at: 30 },
    { ...base, id: 'normal', count: 1, title: 'Normal', at: 10 }]);
  f.setIdentity(identity('two'));
  const result = await f.history.page({ limit: 1 });
  const expected = [f.row.id, 'normal'].sort();
  assert.deepEqual(result.localCatalog.items.map(row => row.id).sort(), expected);
  const second = await f.history.page({ limit: 1, after: result.next });
  assert.deepEqual([...result.chats, ...second.chats].map(row => row.id).sort(), expected);
  assert.equal(second.next, null);
  const actor = require('../main/conversation/history-access').actor(f.app, f.identity());
  assert.deepEqual(partitions.visibleRows(f.app, [{ id: part.ordinaryId, messageCount: 0 }], actor), []);
  f.setIdentity(owner);
  const own = await f.history.page({ limit: 3 });
  assert.ok(partitions.visibleRows(f.app, own.chats, require('../main/conversation/history-access').actor(f.app, owner))
    .some(row => row.id === f.row.id && row.taskId === 'requirement'));
});

test('desktop history fills pages past retired requirement branches and exposes only independent branches', async t => {
  const f = fixture(t), { app, store } = f;
  const partitions = require('../main/conversation/requirement-partitions.cjs');
  await partitions.ensure({ app, identity: f.identity(), handle: { sessionId: f.row.id, historyRow: () => f.row }, assertCurrent() {} });
  const part = partitions.read(app, f.row.id), branch = part.ordinaryId;
  const retired = 'rq-view-' + 'a'.repeat(64);
  const [seed] = store.register([
    { id: branch, historyAliasIds: ['branch-alias'], title: 'Chat branch', at: 50 },
    { id: retired, title: 'Chat projection', at: 40 },
    { id: f.row.id, taskId: 'requirement', title: 'Chat requirement', at: 30 },
    { id: 'next', title: 'Chat next', at: 20 },
    { id: 'last', title: 'Chat last', at: 10 },
  ]);
  assert.ok(store.saveConversationTranscript(branch, [{ role: 'user', text: 'Earlier message' }], {
    expectedRevision: seed.replicaRevision, expectedCatalogRevision: seed.revision, expectedTransferId: '',
  }).ok);
  const reader = require('../main/conversation/desktop-history-reader.cjs').create({ app, store, session: {}, trusted: () => true });
  const handlers = {}, event = { sender: { id: 312, once() {} } };
  t.mock.method(require('../main/app-menu-info.cjs'), 'createTrustedWindow', () => () => true);
  t.mock.method(require('../main/agent-runtime/pi-session-bridge'), 'desktopHistoryStore', () => store);
  t.mock.method(require('../main/conversation/history-access'), 'actor', () => ({ readScope: '' }));
  require('../main/conversation/search.cjs').install({ app, ipcMain: { handle(name, fn) { handlers[name] = fn; }, on() {} } });
  const ids = rows => rows.map(row => row.id);
  const list = options => reader.list(event, { viewer: { user: '' }, limit: 2, ...options });
  const results = async () => ids((await handlers['conversation-search'](event, 'Chat')).chats);
  const first = await list();
  assert.deepEqual(ids(first.chats), [f.row.id, 'next']);
  assert.deepEqual(ids(first.localCatalog.items).sort(), ['last', 'next', f.row.id]);
  const second = await list({ after: first.next, catalogRevision: first.localCatalog.revision, workspace: first.localCatalog.workspace });
  assert.deepEqual(ids(second.chats), ['last']);
  assert.equal(second.next, null);
  assert.deepEqual(await results(), [f.row.id, 'next', 'last']);
  assert.deepEqual(ids((await handlers['conversation-search-history'](event)).items), [f.row.id, 'next', 'last']);
  for (const id of [branch, 'branch-alias', retired]) assert.equal((await reader.request(event, id)).notFound, true);
  // Legacy clients set this flag after a separate first turn without changing the SQLite catalog.
  const key = require('node:crypto').createHash('sha256').update(f.row.id).digest('hex');
  fs.writeFileSync(path.join(f.root, 'requirement-chat-partitions', key + '.json'), JSON.stringify({ ...part, ordinaryActive: true }));
  const fresh = await list({ refresh: true, catalogRevision: first.localCatalog.revision });
  assert.deepEqual(ids(fresh.chats), [branch, f.row.id]);
  assert.ok(ids(fresh.localCatalog.items).includes(branch));
  assert.deepEqual(await results(), [branch, f.row.id, 'next', 'last']);
  const opened = await reader.request(event, 'branch-alias');
  assert.equal(opened.snapshot.messages[0].text, 'Earlier message');
  await reader.request(event, opened.ref, { release: true });
});

test('native backfill retains the full transcript and tools independently of native archives', async t => {
  const f = fixture(t); f.write(); await f.history.projectRows([f.row]);
  await f.history.backfill('one');
  const bundle = await f.history.exportPortable('one');
  assert.equal(bundle.coverage.complete, true);
  assert.equal(bundle.snapshot.messages[0].text, 'Message 0');
  assert.ok(bundle.snapshot.messages.length >= 300);
  assert.equal(bundle.snapshot.tools[0].result, 'Full synthetic receipt');
  fs.unlinkSync(f.file); await f.restart();
  const page = await f.history.read('one', { limit: 200 });
  assert.equal(page.items[0].text, 'Message 0');
  assert.equal(page.nextCursor, 200);
  const view = await f.history.open('one');
  assert.ok(view.snapshot().tools.some(tool => tool.result === 'Full synthetic receipt'));
  const continuation = await require('../main/conversation/native-history-opening.cjs').resolve({ ...f, history: f.history });
  assert.equal(continuation.resume.id, 'one');
  assert.equal(continuation.recovery.prefix.messages[0].text, 'Message 0');
  assert.equal(continuation.recovery.historyRecovery.nativeArchiveMissing, true);
});
function piArchive(texts, ending = '\n') {
  return [{ type: 'session', id: 'one' }, ...texts.map((text, index) => ({
    type: 'message', id: 'entry-' + index, message: { role: index % 2 ? 'assistant' : 'user', content: text },
  }))].map(row => JSON.stringify(row)).join('\n') + ending;
}

test('a verified unstarted Runner segment preserves the Pi body; uncertain or admitted segments stay read-only', async t => {
  const f = fixture(t), segments = require('../main/conversation/runtime-segments');
  const runnerRef = require('../main/agent-runtime/runner-adapter').runnerRefForDispatch;
  const dormant = name => ({ adapterId: 'codex', started: false, sessionId: runnerRef(name), nativeDispatchId: name });
  const middle = dormant('dormant-middle'), tail = dormant('dormant-tail');
  let cold = false, offline = false, admitted = false, busy = false;
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (op, p) => {
    if (op === 'job.session') {
      if (p.ref === tail.sessionId && busy) return { ok: false, code: 'RUNNER_RPC_BUSY', retryable: true, uncertain: false };
      if (p.ref === tail.sessionId && offline) throw Error('offline');
      if (p.ref === tail.sessionId && admitted)
        return { ok: true, data: { ref: p.ref, seq: 1, items: [{ seq: 1, kind: 'say', text: 'New turn' }] } };
      return { ok: true, data: { ok: false, ref: p.ref, code: 'NATIVE_HISTORY_MISSING', items: [] } };
    }
    assert.equal(op, 'job.has');
    assert.equal(p.checkPendingWork, true);
    const persisted = cold && p.ref === tail.sessionId && p.admissionKey === 'dispatch:' + tail.sessionId;
    return { ok: true, data: { has: persisted, inflight: false, persisted, admissionDurable: true, localWorkPending: false,
      bootId: 'boot', admissionKey: p.admissionKey || '' } };
  });
  f.write(3);
  await segments.save(f.app, { version: 1, id: f.row.id, owner: f.row.workOwner, cwd: f.row.cwd,
    originAdapter: 'pi', segments: [{ sessionId: f.row.id, adapterId: 'pi' }, middle], active: tail });
  await f.history.projectRows([f.row]);
  const saved = await f.history.backfill(f.row.id);
  assert.equal(saved.coverage.complete, true);
  assert.deepEqual(saved.coverage.sources.filter(s => s.dormant).map(s => s.id), [middle.sessionId, tail.sessionId]);
  assert.equal(saved.snapshot.messages[0].text, 'Message 0');
  assert.equal((await f.history.exportPortable(f.row.id)).coverage.complete, true);

  cold = true;
  const view = await f.history.open(f.row.id, { historyPreview: true, allowContinuation: true });
  assert.equal(view.snapshot().messages[0].text, 'Message 0');
  assert.equal(view.snapshot().historyRecovery.incomplete, true);
  assert.match(view.snapshot().historyRecovery.reason, /codex/);
  assert.equal(view.snapshot().execution.canContinueOnDevice, false);
  await assert.rejects(f.history.prepareContinuation(f.row.id, { refresh: true }), /不完整/);
  await assert.rejects(f.history.prepareContinuation(f.row.id), /不完整/);
  await assert.rejects(f.history.exportPortable(f.row.id), /完整/);
  assert.equal((await f.store.deviceHistory(f.row.id)).digest, saved.digest);

  cold = false;
  const local = await require('../main/conversation/task-output-journal').create(f.app, tail.sessionId);
  local.append(0, { kind: 'message', role: 'assistant', text: 'Controlled task output before dispatch' });
  local.close();
  await assert.rejects(f.history.prepareContinuation(f.row.id, { refresh: true }), /不完整/);
  offline = true;
  assert.equal((await f.history.open(f.row.id)).snapshot().historyRecovery.incomplete, true);
  offline = false; admitted = true;
  const next = await f.history.backfill(f.row.id);
  assert.equal(next.coverage.sources.at(-1).revision, '1');
  assert.equal(next.coverage.sources.at(-1).dormant, undefined);
  const replica = f.store.deviceHistory(f.row.id);
  const { digest, savedAt, ...body } = replica;
  const legacy = await f.store.saveDeviceHistory(f.row.id, { ...body,
    localArtifactHistory: { root: fs.realpathSync(f.row.cwd), items: [{ relative: 'report.txt' }] },
  }, { expectedRevision: f.store.get(f.row.id).replicaRevision, expectedHistoryDigest: digest });
  assert.equal(legacy.ok, true);
  const backup = t.mock.method(require('../main/conversation/device-artifact-archive.cjs'), 'preserve',
    async (_profile, _id, prior) => prior);
  busy = true;
  await assert.rejects(f.history.prepareContinuation(f.row.id, { refresh: true }), { code: 'RUNNER_HISTORY_BUSY' });
  assert.equal(backup.mock.callCount(), 0);
  assert.equal(f.store.deviceHistory(f.row.id).digest, legacy.digest);
  assert.equal(f.store.deviceHistory(f.row.id).coverage.complete, true);
});

test('a partial native read retains the verified tools and artifact binding at a matching turn', async t => {
  const f = fixture(t), messages = [{ role: 'user', text: 'Draw' }];
  const saved = { digest: 'stored', snapshot: { messages, tools: [{ id: 'tool', state: 'done' }] },
    coverage: { complete: true, sources: [] }, localArtifactHistory: { items: [{ relative: 'drawing.png' }] } };
  const history = require('../main/conversation/device-history.cjs').create({ app: f.app, session: f.session,
    store: { deviceHistory: () => saved }, resolve: async () => f.row, guard: () => () => {}, authorize() {} });
  let prefix = messages;
  t.mock.method(require('../main/conversation/device-history-native.cjs'), 'read', async () => {
    throw Object.assign(Error('busy'), { code: 'RUNNER_HISTORY_BUSY', history: {
      snapshot: { messages: prefix, tools: [] }, coverage: { complete: false, sources: [] } } });
  });
  const read = () => history.saved(f.row.id, { refresh: true });
  const equal = await read();
  assert.equal(equal.coverage.complete, false);
  assert.deepEqual(equal.snapshot.tools, saved.snapshot.tools);
  assert.equal(equal.localArtifactHistory, saved.localArtifactHistory);
  prefix = [...messages, { role: 'assistant', blocks: [] }];
  const longer = await read();
  assert.equal(longer.snapshot.messages.length, 2);
  assert.equal(longer.digest, saved.digest);
  assert.equal(longer.localArtifactHistory, saved.localArtifactHistory);
  prefix = [{ role: 'user', text: 'Different work' }, prefix[1]];
  assert.equal((await read()).localArtifactHistory, undefined);
});

for (const { id: adapterId } of require('../main/agent-runtime/runtime-catalog').runnerRuntimes())
  test('v1.13.13 unused ' + adapterId + ' segment can continue after its original dispatch alias is verified', async t => {
    const f = fixture(t), segments = require('../main/conversation/runtime-segments');
    const ref = 'chat-' + require('node:crypto').randomUUID();
    const sessionId = require('../main/agent-runtime/runner-adapter').runnerRefForDispatch('chat:' + ref + ':' + adapterId);
    const active = { adapterId, ref, sessionId, path: sessionId, started: false, usedHarnesses: [] };
    const record = { version: 1, id: f.row.id, owner: f.row.workOwner, cwd: f.row.cwd,
      originAdapter: 'pi', segments: [{ sessionId: f.row.id, adapterId: 'pi' }], active };
    let mode = 'absent';
    t.mock.method(require('../main/runner-runtime'), 'rpc', async (op, p) => {
      if (op === 'job.session') {
        if (mode === 'queued') return { ok: true, data: { ok: true, ref: p.ref,
          items: [], seq: 0, status: 'queued', admissionKey: 'dispatch:' + p.ref } };
        return { ok: true, data: { ok: false, ref: p.ref, items: [], code: 'NATIVE_HISTORY_MISSING' } };
      }
      assert.equal(op, 'job.has');
      return { ok: true, data: { has: mode === 'admitted', persisted: mode === 'admitted',
        inflight: false, localWorkPending: false, admissionDurable: true, bootId: 'boot', admissionKey: p.admissionKey || '' } };
    });
    f.write(3); await f.history.projectRows([f.row]);
    const save = part => segments.save(f.app, { ...record, active: part });
    const open = () => f.history.prepareContinuation(f.row.id, { refresh: true });
    const refuse = () => assert.rejects(open(), { code: 'HISTORY_INCOMPLETE' });
    await save(active);
    mode = 'admitted'; await refuse();
    mode = 'absent'; await save({ ...active, ref: 'unrelated-alias' }); await refuse();
    await save({ ...active, nativeDispatchId: 'unrelated-explicit-id' }); await refuse();
    await save({ ...active, usedHarnesses: [adapterId] }); await refuse();
    await save({ ...active, started: true }); await refuse();
    await save(active);
    const recovered = await open();
    assert.equal(recovered.row.id, f.row.id);
    assert.equal(recovered.prefix.messages[0].text, 'Message 0');
    assert.equal(recovered.prefix.tools[0].result, 'Full synthetic receipt');
    assert.deepEqual((await f.store.deviceHistory(f.row.id)).coverage.sources.filter(s => s.dormant)
      .map(s => [s.id, s.adapterId]), [[sessionId, adapterId]]);
    mode = 'queued'; await assert.rejects(open(), { code: 'RUNNER_HISTORY_BUSY' });
    mode = 'absent'; await assert.rejects(open(), { code: 'RUNNER_HISTORY_BUSY' });
  });

for (const initialManifest of [false, true])
  test('continuation and export recheck an admitted Runner after a background read ' +
    (initialManifest ? 'observed an unused segment' : 'predating the first switch'), async t => {
    const f = fixture(t), segments = require('../main/conversation/runtime-segments');
    f.write(3); await f.history.register([f.row]);
    const ref = 'chat-' + require('node:crypto').randomUUID(), adapterId = 'qwen';
    const sessionId = require('../main/agent-runtime/runner-adapter').runnerRefForDispatch('chat:' + ref + ':' + adapterId);
    const save = () => segments.save(f.app, { version: 1, id: f.row.id, owner: f.row.workOwner, cwd: f.row.cwd,
      originAdapter: 'pi', segments: [{ sessionId: f.row.id, adapterId: 'pi' }],
      active: { adapterId, ref, sessionId, path: sessionId, started: false, usedHarnesses: [] } });
    if (initialManifest) await save();
    let admitted = false, admissionChecks = 0;
    t.mock.method(require('../main/runner-runtime'), 'rpc', async (op, p) => {
      assert.equal(p.ref, sessionId);
      if (op === 'job.session') return { ok: true, data: { ok: false, ref: sessionId, items: [], code: 'NATIVE_HISTORY_MISSING' } };
      assert.equal(op, 'job.has');
      if (admitted) admissionChecks++;
      return { ok: true, data: { has: admitted, persisted: admitted, inflight: false, localWorkPending: false,
        admissionDurable: true, bootId: 'boot', admissionKey: p.admissionKey || '' } };
    });
    const native = require('../main/conversation/device-history-native.cjs'), read = native.read;
    const sampled = Promise.withResolvers(), release = Promise.withResolvers();
    t.mock.method(native, 'read', async args => {
      const body = await read(args);
      sampled.resolve(); await release.promise;
      return body;
    });
    const background = f.history.backfill(f.row.id);
    await sampled.promise;
    if (!initialManifest) await save();
    admitted = true;
    const stored = f.store.deviceHistory;
    t.mock.method(f.store, 'deviceHistory', (...args) => {
      setImmediate(release.resolve);
      return stored(...args);
    });
    try {
      await Promise.all([
        assert.rejects(f.history.prepareContinuation(f.row.id, { refresh: true }), { code: 'HISTORY_INCOMPLETE' }),
        assert.rejects(f.history.exportPortable(f.row.id), /完整/),
      ]);
      assert.equal(admissionChecks, 2);
    } finally { release.resolve(); await background; }
  });

test('retired Runner descriptors without a started flag need both dispatch absence and the full frozen prefix', async t => {
  const f = fixture(t), segments = require('../main/conversation/runtime-segments');
  const ref = 'chat-' + require('node:crypto').randomUUID(), dispatchId = 'chat:' + ref + ':codex';
  const sessionId = require('../main/agent-runtime/runner-adapter').runnerRefForDispatch(dispatchId);
  const legacy = { sessionId, adapterId: 'codex', path: sessionId, ref, usedHarnesses: [] };
  const old = { ...legacy, nativeDispatchId: dispatchId };
  const user = { role: 'user', text: 'Original', sentAt: 1700000000000,
    plugins: [{ pluginId: 'local:skill-studio', name: 'Skill Studio', icon: '🔧' }] };
  const prefix = { messages: [user], tools: [] };
  const used = { sessionId: 'used', adapterId: 'qwen' }, active = { sessionId: 'current', adapterId: 'dsh' };
  let pending = false, receipt = false, permitted = true;
  const busy = new Map([['job.session', 1], ['keyed', 1], ['live', 1]]);
  const runtime = { async rpc(op, p) {
    const key = op === 'job.has' ? p.admissionKey ? 'keyed' : 'live' : op;
    if (p.ref === sessionId && busy.get(key) > 0) {
      busy.set(key, busy.get(key) - 1);
      return { ok: false, code: 'RUNNER_RPC_BUSY', retryable: true, uncertain: false };
    }
    if (op === 'job.session') {
      if (p.ref === sessionId) return { ok: true, data: { ok: false, ref: p.ref, code: 'NATIVE_HISTORY_MISSING', items: [] } };
      const event = { seq: 1, kind: 'user', text: p.ref === 'used' ? user.text : 'Later', sentAt: user.sentAt,
        plugins: p.ref === 'used' ? [{ pluginId: 'local:skill-studio', name: 'Skill Studio' }] : [] };
      return { ok: true, data: { ref: p.ref, seq: 1, items: [event] } };
    }
    assert.equal(op, 'job.has');
    return { ok: true, data: { has: receipt, persisted: receipt, inflight: false, localWorkPending: pending,
      admissionDurable: true, bootId: 'boot', admissionKey: p.admissionKey || '' } };
  } };
  const manifest = { version: 1, id: 'used', segments: [used, old], active, prefix };
  const save = overrides => segments.save(f.app, { ...manifest, ...overrides });
  const read = extra => require('../main/conversation/device-history-native.cjs').read({ app: f.app, row: { id: 'used' },
    session: f.session, runtime, guard() {}, mayVerifyLegacyRetired: () => permitted, ...extra });
  const blocked = async () => assert.rejects(read(), { code: 'NATIVE_SEGMENT_UNAVAILABLE' });
  await save({});
  const saved = await read();
  assert.equal(saved.coverage.complete, true);
  assert.deepEqual([...busy.values()], [0, 0, 0]);
  assert.equal(saved.coverage.sources[1].dormant, true);
  assert.deepEqual(saved.snapshot.messages.map(m => m.text), ['Original', 'Later']);
  assert.equal(saved.snapshot.messages[0].plugins[0].pluginId, user.plugins[0].pluginId);
  const { plugins, ...unmarked } = user;
  await save({ prefix: { ...prefix, messages: [unmarked] } });
  assert.deepEqual((await read()).coverage, saved.coverage);
  await save({ segments: [used, legacy] });
  assert.deepEqual((await read()).coverage, saved.coverage);
  await save({});
  busy.set('live', Infinity);
  await assert.rejects(read(), error => error.code === 'RUNNER_HISTORY_BUSY' &&
    error.history.coverage.complete === false && /暂忙/.test(error.message));
  busy.set('live', 1); pending = true; await blocked(); pending = false;
  busy.set('keyed', 1); receipt = true; await blocked(); receipt = false;
  permitted = false; await blocked(); permitted = true;
  await assert.rejects(read({ previousSources: [saved.coverage.sources[0],
    { id: sessionId, adapterId: 'codex', revision: '2' }] }), { code: 'NATIVE_SEGMENT_UNAVAILABLE' });
  for (const change of [
    { prefix: { ...prefix, messages: [user, { ...user, text: 'Lost dispatch' }] } },
    { prefix: { ...prefix, messages: [{ ...user, sentAt: user.sentAt + 1 }] } },
    { prefix: { ...prefix, messages: [{ ...user, plugins: [{ pluginId: 'other-app' }] }] } },
    { prefix: { ...prefix, messages: [{ ...user, plugins: [] }] } },
    { prefix: { ...prefix, tools: [{ id: sessionId + ':tool', callId: 'unrecorded' }] } },
    { deviceShared: true }, { deviceTransferId: 'other-device' },
    { segments: [used, { ...old, usedHarnesses: ['codex'] }] },
    { segments: [used, { ...old, started: true }] }, { segments: [used], active: old },
  ]) { await save(change); await blocked(); }
});

test('opening a truncated or rewritten Pi archive preserves the full replica and blocks execution and transfer', async t => {
  const original = ['first', 'reply', 'second', 'final'];
  const variants = {
    truncated: original.slice(0, 2),
    rewritten: ['other', ...original.slice(1)],
    extendedRewrite: [...original.slice(0, 3), 'different reply', 'new request'],
  };
  for (const [name, rewritten] of Object.entries(variants)) await t.test(name, async t => {
    const f = fixture(t);
    fs.writeFileSync(f.file, piArchive(original));
    await f.history.register([f.row]);
    await f.history.backfill(f.row.id);
    const saved = f.store.deviceHistory(f.row.id);
    await f.restart();
    fs.writeFileSync(f.file, piArchive(rewritten));
    const view = await f.history.open(f.row.id, { historyPreview: true, allowContinuation: true });
    assert.equal(view.snapshot().messages.length, original.length);
    assert.equal(view.snapshot().execution.canContinueOnDevice, false);
    assert.deepEqual(f.store.deviceHistory(f.row.id).snapshot, saved.snapshot);
    await assert.rejects(f.history.prepareContinuation(f.row.id));
    await assert.rejects(f.history.prepareContinuation(f.row.id, { refresh: true }));
    await assert.rejects(f.history.exportPortable(f.row.id));
    await view.close();

    fs.writeFileSync(f.file, piArchive([...original, 'next request']));
    const recovery = await f.history.prepareContinuation(f.row.id, { refresh: true });
    assert.equal(recovery.prefix.messages.length, original.length + 1);
    assert.equal(recovery.prefix.messages.at(-1).text, 'next request');
  });
});

test('a legacy Pi digest accepts genuine appends with or without a final line ending', async t => {
  for (const ending of ['\n', '']) await t.test(ending ? 'with newline' : 'without newline', async t => {
    const f = fixture(t);
    const original = ['问题', '回答'];
    const bytes = piArchive(original, ending);
    fs.writeFileSync(f.file, bytes);
    await f.history.register([f.row]);
    const { snapshot } = await f.history.backfill(f.row.id);
    const revision = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    const coverage = { complete: true, sources: [{ id: f.row.id, adapterId: 'pi', revision }], unresolvedTools: [] };
    assert.equal(f.store.saveDeviceHistory(f.row.id, { snapshot, coverage }, {
      expectedRevision: f.store.get(f.row.id).replicaRevision }).ok, true);
    await f.restart();
    fs.writeFileSync(f.file, piArchive(['他人', '替换', 'new']));
    await f.history.open(f.row.id, { historyPreview: true, allowContinuation: true }).then(view => view.close());
    assert.deepEqual(f.store.deviceHistory(f.row.id).snapshot, snapshot);
    fs.writeFileSync(f.file, piArchive([...original, '新消息']));
    assert.equal((await f.history.prepareContinuation(f.row.id, { refresh: true })).prefix.messages.at(-1).text, '新消息');
  });
});

test('Pi history conflicts retain a local copy without granting cross-account export after the archive disappears', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, piArchive(['first', 'reply', 'second', 'final']));
  await f.history.register([f.row]);
  const before = await f.history.backfill(f.row.id);
  const binding = { type: 'custom', customType: 'soduwork.task.binding', data: { taskId: 'private-task', taskTitle: 'Private task' } };
  fs.writeFileSync(f.file, piArchive(['first', 'reply']) + JSON.stringify(binding) + '\n');
  const view = await f.history.open(f.row.id, { historyPreview: true, allowContinuation: true });
  assert.equal(view.snapshot().messages.length, before.snapshot.messages.length);
  await view.close();
  fs.unlinkSync(f.file);
  await f.restart();
  f.setIdentity(identity('two'));
  const shared = await f.history.open(f.row.id, { historyPreview: true });
  assert.equal(shared.snapshot().messages.length, before.snapshot.messages.length);
  await shared.close();
  await assert.rejects(f.history.exportPortable(f.row.id));
});

test('a slower Pi reader cannot replace a newer complete snapshot committed by another writer', async t => {
  const f = fixture(t);
  const messages = ['initial', 'reply', 'follow-up', 'latest'];
  fs.writeFileSync(f.file, piArchive(messages.slice(0, 2)));
  await f.history.register([f.row]);
  await f.history.backfill(f.row.id);
  const other = create({ app: f.app, session: f.session, identityOf: f.identity,
    store: createStore(path.join(f.root, 'history.sqlite')) });
  const pending = Promise.withResolvers(), resume = Promise.withResolvers();
  const save = f.store.saveDeviceHistory.bind(f.store);
  t.mock.method(f.store, 'saveDeviceHistory', async (...args) => {
    pending.resolve();
    await resume.promise;
    return save(...args);
  });
  fs.writeFileSync(f.file, piArchive(messages.slice(0, 3)));
  const slower = f.history.backfill(f.row.id);
  try {
    await pending.promise;
    fs.writeFileSync(f.file, piArchive(messages));
    await other.backfill(f.row.id);
  } finally {
    resume.resolve();
    await Promise.allSettled([slower]);
    await other.close();
  }
  assert.equal(f.store.deviceHistory(f.row.id).snapshot.messages.at(-1).blocks[0].text, 'latest');
});

test('permission failure cannot authorize a replacement native session even with complete local history', async t => {
  const f = fixture(t); f.write(4); await f.history.projectRows([f.row]); await f.history.backfill('one'); f.deny();
  await assert.rejects(require('../main/conversation/native-history-opening.cjs').resolve({ ...f, history: f.history }), /EACCES/);
  assert.equal((await f.history.read('one')).items[0].text, 'Message 0');
});
test('ordinary device history stays readable across accounts while transfer and deletion retain ownership checks', async t => {
  const f = fixture(t); f.write(4); await f.history.projectRows([f.row]); await f.history.backfill('one');
  f.setIdentity(identity('two'));
  assert.equal((await f.history.read('one')).items[0].text, 'Message 0');
  await assert.rejects(f.history.exportPortable('one'), /账号/);
  f.setIdentity(identity()); await f.history.lifecycle('one', 'delete');
  assert.equal(await f.store.deviceHistory('one'), null);
  await f.history.projectRows([f.row]);
  await assert.rejects(f.history.read('one'), /不存在/);
  assert.equal(f.store.get('one').deleted, true);
});
test('portable history import preserves logical identity, is idempotent, and rejects altered or conflicting transfers', async t => {
  const source = fixture(t); source.write(4); source.row.taskId = 'task-one';
  await source.history.projectRows([source.row]);
  const bundle = await source.history.exportPortable('one');
  const target = fixture(t), options = { identity: target.identity(), cwd: target.root, transferId: 'transfer-one' };
  const first = await target.history.importPortable(bundle, options);
  assert.equal(first.id, 'one');
  assert.equal(target.store.get('one').taskId, 'task-one');
  assert.equal((await target.history.importPortable(bundle, options)).ok, true);
  const changed = structuredClone(bundle); changed.snapshot.messages[0].text = 'tampered';
  await assert.rejects(target.history.importPortable(changed, options), /校验/);
  await assert.rejects(target.history.importPortable(bundle, { ...options, transferId: 'unrelated' }), /不能覆盖/);
  assert.equal((await target.history.read('one')).items[0].text, 'Message 0');
});
test('an independently created target history wins a race with a previously empty transfer destination', async t => {
  const source = fixture(t), target = fixture(t);
  source.write(4); await source.history.projectRows([source.row]);
  const bundle = await source.history.exportPortable('one');
  const register = target.store.register.bind(target.store);
  target.store.register = (rows, options) => {
    if (options?.expectedAbsent) register([{ ...target.row, title: 'Created on the receiver' }]);
    return register(rows, options);
  };
  await assert.rejects(target.history.importPortable(bundle, {
    identity: target.identity(), cwd: target.root, transferId: 'late-incoming'
  }), /接收期间已创建/);
  assert.equal(target.store.get('one').title, 'Created on the receiver');
  assert.equal(target.store.deviceHistory('one'), null);
});
test('imported attachments only receive paths from verified files in the new workspace', async t => {
  const source = fixture(t); source.write(4); await source.history.projectRows([source.row]);
  const original = await source.history.exportPortable('one'), target = fixture(t), crypto = require('node:crypto');
  const { sha256: ignored, ...bundle } = original;
  bundle.snapshot.messages[0].attachments = [
    { name: 'selected', path: '/old-device/selected.txt', previewRef: 'file:///etc/passwd' },
    { name: 'missing', path: '/private/unselected.txt', previewRef: 'file:///private/unselected.txt' } ];
  bundle.attachments = [{ path: '/old-device/selected.txt', relativePath: 'selected.txt' }];
  bundle.snapshot.tools[0].args = { path: '/old-device/selected.txt' };
  bundle.sha256 = crypto.createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  fs.writeFileSync(path.join(target.root, 'selected.txt'), 'reviewed-file');
  await target.history.importPortable(bundle, { identity: target.identity(), cwd: target.root, transferId: 'files',
    files: [{ path: 'selected.txt', size: 13, sha256: crypto.createHash('sha256').update('reviewed-file').digest('hex') }] });
  const saved = await target.store.deviceHistory('one'), files = saved.snapshot.messages[0].attachments;
  assert.equal(files[0].path, path.join(target.root, 'selected.txt'));
  assert.equal(files[0].previewRef, undefined);
  assert.equal(files[1].path, undefined); assert.equal(files[1].availability, 'missing');
  assert.equal(saved.snapshot.tools[0].args.path, '/old-device/selected.txt', 'Historical arguments are evidence, never a path grant');
});
test('Runner backfill assembles all pages and untruncated stream/tool receipts without starting execution', async t => {
  const f = fixture(t), long = 'synthetic '.repeat(10000), calls = [];
  const events = [ { seq: 1, kind: 'user', text: 'request' }, { seq: 2, kind: 'text', streamId: 'answer', text: long, delta: true },
    { seq: 3, kind: 'text', streamId: 'answer', text: ' tail', delta: true, done: true },
    { seq: 4, kind: 'do', callId: 'call', tool: 'read', arguments: { path: 'file' } },
    { seq: 5, kind: 'out', callId: 'call', text: long, isError: false } ];
  const runtime = { rpc: async (method, args) => { calls.push(method); return { ok: true, data: {
    ok: true, seq: 5, items: events.filter(event => event.seq > args.since).slice(0, 2) } }; } };
  const data = await require('../main/conversation/device-history-native.cjs').read({ app: f.app, session: f.session,
    row: { id: 'runner-one', adapterId: 'qwen' }, runtime, guard() {} });
  assert.equal(data.snapshot.messages[1].blocks[0].text, long + ' tail');
  assert.equal(data.snapshot.tools[0].result, long);
  assert.equal(data.coverage.complete, true);
  assert.deepEqual(calls, ['job.session', 'job.session', 'job.session']);
});
test('Runner backfill rejects nonadvancing or invalid cursors instead of retrying indefinitely', async t => {
  const f = fixture(t);
  for (const second of [[{ seq: 1, kind: 'user' }], [{ seq: '2', kind: 'user' }],
    [{ seq: 3, kind: 'user' }], [null], []]) {
    let calls = 0;
    const runtime = { rpc: async () => {
      if (++calls > 2) throw Error('Unexpected retry after a broken history cursor');
      return { ok: true, data: { ok: true, seq: 2,
        items: calls === 1 ? [{ seq: 1, kind: 'user', text: 'retained request' }] : second } };
    } };
    await assert.rejects(require('../main/conversation/device-history-native.cjs').read({ app: f.app,
      session: f.session, row: { id: 'runner-one', adapterId: 'qwen' }, runtime, guard() {} }),
    { code: 'NATIVE_HISTORY_UNAVAILABLE' });
    assert.equal(calls, 2);
  }
});
test('a remaining title without any transcript opens an explicit missing-content view and cannot continue', async t => {
  const f = fixture(t); await f.history.register([f.row]);
  const view = await f.history.open('one');
  assert.equal(view.historyRow().title, 'Synthetic history');
  assert.deepEqual(view.snapshot().messages, []);
  assert.equal(view.snapshot().historyRecovery.bodyMissing, true);
  assert.match(view.snapshot().historyRecovery.reason, /仅剩会话标题/);
  assert.equal((await f.history.page()).chats[0].historyContentState, 'missing');
  assert.equal(f.store.get('one').deleted, false);
  assert.equal((await require('../main/conversation/native-history-opening.cjs').resolve({ ...f, history: f.history })).readOnly, true);
  assert.equal((await view.send('must not run')).accepted, false);
  f.deny();
  await assert.rejects(f.history.open('one'), /EACCES/);
});
test('replaying an acknowledged import never overwrites later local history', async t => {
  const source = fixture(t); source.write(2); await source.history.projectRows([source.row]);
  const bundle = await source.history.exportPortable('one'), target = fixture(t);
  const options = { identity: target.identity(), cwd: target.root, transferId: 'once' };
  await target.history.importPortable(bundle, options);
  const saved = await target.store.deviceHistory('one'); saved.snapshot.messages.push({ role: 'user', text: 'Later local message' });
  await target.store.saveDeviceHistory('one', saved, { expectedRevision: target.store.get('one').replicaRevision });
  const repeated = await target.history.importPortable(bundle, options);
  assert.equal(repeated.unchanged, true);
  assert.equal((await target.store.deviceHistory('one')).snapshot.messages.at(-1).text, 'Later local message');
});
test('account switching while a transferred file is read prevents any target history registration', async t => {
  const source = fixture(t); source.write(2); await source.history.projectRows([source.row]);
  const bundle = await source.history.exportPortable('one'), target = fixture(t), crypto = require('node:crypto');
  const filename = path.join(target.root, 'selected.txt'); fs.writeFileSync(filename, 'approved');
  const read = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async function (file, ...args) {
    const value = await read.call(this, file, ...args);
    if (file === filename) target.setIdentity(identity('two'));
    return value;
  });
  await assert.rejects(target.history.importPortable(bundle, { identity: target.identity(), cwd: target.root, transferId: 'changed-account',
    files: [{ path: 'selected.txt', size: 8, sha256: crypto.createHash('sha256').update('approved').digest('hex') }] }), /切换|账号/);
  assert.equal(target.store.get('one'), null);
});
test('returned history ignores the old native archive, catalog refresh, and delayed native capture', async t => {
  const target = fixture(t); target.write(2); await target.history.projectRows([target.row]); await target.history.backfill('one');
  const old = target.store.get('one'), original = target.store.deviceHistory('one');
  const predecessor = require('../main/conversation/device-transfer-receipt.cjs').historyStamp(old, original, 'outgoing');
  const source = fixture(t); source.write(4); source.row.title = 'Returned with new messages'; await source.history.projectRows([source.row]);
  const bundle = await source.history.exportPortable('one');
  const cwd = path.join(target.root, 'returned'); fs.mkdirSync(cwd);
  await target.history.importPortable(bundle, { identity: target.identity(), cwd, transferId: 'returned', predecessor });
  await target.history.projectRows([target.row]);
  await target.history.capture({ snapshot: () => original.snapshot, historyRow: () => target.row }, target.identity());
  await target.history.backfill('one');
  const row = target.store.get('one');
  assert.equal(row.title, bundle.conversation.title); assert.equal(row.cwd, cwd);
  assert.deepEqual((await target.history.exportPortable('one')).snapshot.messages, bundle.snapshot.messages);
  const opening = await require('../main/conversation/native-history-opening.cjs').resolve({ ...target, row, history: target.history });
  assert.equal(opening.resume.path, '');
  assert.equal(opening.recovery.prefix.messages.length, bundle.snapshot.messages.length);
  assert.equal(target.store.saveDeviceHistory('one', original, { expectedRevision: row.replicaRevision, expectedTransferId: '' }).stale, true);
  assert.deepEqual((await target.history.prepareContinuation('one')).prefix.messages, bundle.snapshot.messages);
  assert.equal(fs.existsSync(target.file), true, 'The superseded native archive is retained');
});
test('a partially committed import cannot expose an earlier generation as the accepted transcript', async t => {
  const source = fixture(t); source.write(2); await source.history.projectRows([source.row]);
  const bundle = await source.history.exportPortable('one'), target = fixture(t);
  await target.history.importPortable(bundle, { identity: target.identity(), cwd: target.root, transferId: 'first' });
  await target.history.register([{ ...target.store.get('one'), deviceTransferId: 'incomplete-return' }]);
  await assert.rejects(target.history.prepareContinuation('one'), { code: 'HISTORY_IMPORT_PENDING' });
  assert.equal(target.store.deviceHistory('one').imported.transferId, 'first');
});
test('native tool receipts export deterministically using recorded times instead of the replay clock', async t => {
  const f = fixture(t); f.write(2);
  const entries = fs.readFileSync(f.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const startedAt = 1710000000000, endedAt = startedAt + 3000;
  entries.find(entry => entry.id === 'tool-call').timestamp = new Date(startedAt).toISOString();
  entries.find(entry => entry.id === 'tool-result').timestamp = new Date(endedAt).toISOString();
  fs.writeFileSync(f.file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  await f.history.projectRows([f.row]);
  const first = await f.history.exportPortable('one');
  await new Promise(resolve => setTimeout(resolve, 25));
  const second = await f.history.exportPortable('one');
  assert.equal(first.sha256, second.sha256);
  assert.equal(second.snapshot.tools[0].startedAt, startedAt);
  assert.equal(second.snapshot.tools[0].endedAt, endedAt);
  assert.deepEqual(second.coverage.unresolvedTools, []);
});
test('an unpaired native tool call remains readable but blocks recovery and migration', async t => {
  const f = fixture(t); f.write(2);
  fs.appendFileSync(f.file, JSON.stringify({ type: 'message', id: 'orphan-call', message: {
    role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'unconfirmed', name: 'write', arguments: { path: 'result.txt' } }] } }) + '\n');
  await f.history.projectRows([f.row]); await f.history.backfill('one');
  const saved = f.store.deviceHistory('one');
  assert.equal(saved.coverage.complete, true);
  assert.equal(saved.coverage.unresolvedTools.length, 1);
  assert.equal(saved.snapshot.tools.at(-1).state, 'unknown');
  assert.equal((await f.history.read('one')).items[0].text, 'Message 0');
  await assert.rejects(f.history.exportPortable('one'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  await assert.rejects(f.history.prepareContinuation('one'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  const preview = await f.history.open('one', { historyPreview: true, allowContinuation: true });
  try {
    assert.equal(preview.snapshot().execution.canContinueOnDevice, false);
    assert.equal(preview.snapshot().historyRecovery.reasonCode, 'HISTORY_UNRESOLVED_TOOLS');
    assert.deepEqual(await preview.verifyHistoryDraft(() => {}), { messageCount: saved.snapshot.messages.length, unknownTools: 1 });
  } finally { await preview.close(); }
  fs.unlinkSync(f.file);
  assert.equal((await require('../main/conversation/native-history-opening.cjs').resolve({ ...f, history: f.history })).readOnly, true);
  assert.match((await f.history.open('one')).snapshot().historyRecovery.reason, /缺少终结回执/);
});
test('reopening a large Pi turn keeps the full native answer for continuation after a restart', async t => {
  const f = fixture(t), text = 'Result ' + '画'.repeat(800000);
  f.write(2);
  fs.appendFileSync(f.file, JSON.stringify({ type: 'message', id: 'large-answer', message: {
    role: 'assistant', content: [{ type: 'text', text }] } }) + '\n');
  await f.history.register([f.row]);
  await f.history.backfill(f.row.id);
  await f.restart();
  const view = await f.history.open(f.row.id, { historyPreview: true, allowContinuation: true });
  t.after(() => view.close());
  assert.equal(view.snapshot().execution.canContinueOnDevice, true);
  assert.ok(view.snapshot().messages.some(row => row.historyDisplayTruncated));
  assert.ok(view.snapshot().history.pageBytes < 100000);
  const { prefix } = await f.history.prepareContinuation(f.row.id);
  assert.equal(prefix.messages.at(-1).text, text);
  assert.equal(prefix.tools[0].result, 'Full synthetic receipt');
});

test('a visible preview receives a late native tool receipt without reopening the chat', async t => {
  const f = fixture(t); f.write(2);
  const lines = fs.readFileSync(f.file, 'utf8').trimEnd().split('\n');
  const receipt = lines.pop();
  fs.writeFileSync(f.file, lines.join('\n') + '\n');
  await f.history.register([f.row]);
  const preview = await f.history.open('one', { historyPreview: true, allowContinuation: true });
  t.after(() => preview.close());
  assert.equal(preview.snapshot().execution.canContinueOnDevice, false);
  const arrived = Promise.withResolvers();
  const timer = setTimeout(() => arrived.reject(Error('Late receipt was not delivered')), 5000);
  t.after(() => clearTimeout(timer));
  preview.on((_event, snapshot) => { if (snapshot.execution.canContinueOnDevice) arrived.resolve(snapshot); });
  await new Promise(resolve => setTimeout(resolve, 180));
  fs.appendFileSync(f.file, receipt + '\n');
  const fresh = await arrived.promise;
  assert.equal(fresh.tools.at(-1).state, 'done');
  assert.equal(preview.snapshot().execution.canContinueOnDevice, true);
});
test('an ordinary Pi preview loads a recorded image on demand and refuses stale detail requests', async t => {
  const f = fixture(t);
  f.write(4);
  const data = Buffer.alloc(8192, 77).toString('base64');
  const journal = fs.readFileSync(f.file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  journal.at(-1).message.content.push({ type: 'image', mimeType: 'image/png', data });
  fs.writeFileSync(f.file, journal.map(event => JSON.stringify(event)).join('\n') + '\n');
  await f.history.register([f.row]);
  await f.history.backfill(f.row.id);
  const row = f.store.get(f.row.id);
  const saved = f.store.deviceHistory(row.id);
  assert.equal(saved.snapshot.tools[0].readImages[0].data, data);
  assert.equal(f.store.saveConversationTranscript(row.id, saved.snapshot.messages, {
    expectedRevision: row.replicaRevision, expectedCatalogRevision: row.revision, expectedTransferId: '',
  }).ok, true);
  const view = await f.history.open(row.id, { historyPreview: true });
  try {
    const [tool] = view.snapshot().tools;
    assert.equal(tool.readImages, undefined);
    assert.equal(tool.readImageCount, 1);
    assert.equal((await view.toolDetail(tool.id)).readImages[0].data, data);
    await view.loadHistory({ messageLimit: 200 });
    assert.equal(view.snapshot().tools[0].readImages, undefined);
    assert.equal((await view.toolDetail(tool.id)).readImages[0].data, data);
    assert.equal(f.store.deviceHistory(row.id).snapshot.tools[0].readImages[0].data, data);
    f.store.lifecycle(row.id, 'delete');
    await assert.rejects(view.toolDetail(tool.id));
  } finally { await view.close(); }
});
test('a materialized 10000-message native chat opens and pages by turn position', async t => {
  const f = fixture(t); f.write(10000);
  await f.history.register([f.row]); await f.history.backfill(f.row.id);
  const anchor = t.mock.method(f.store, 'deviceHistoryAnchor');
  const view = await f.history.open(f.row.id, { historyPreview: true });
  const snapshot = view.snapshot();
  assert.equal(snapshot.messages.length, 100);
  assert.ok(snapshot.history.totalMessages >= 10000);
  assert.equal(snapshot.messages.at(-2).text, 'Message 9999');
  const older = await view.loadHistory({ messageEnd: 200, messageLimit: 100 });
  assert.equal(older.messages[0].text, 'Message 100');
  assert.equal(older.messages.at(-1).text, 'Message 199');
  assert.equal(anchor.mock.callCount(), 2);
  await view.close();
});
test('private preview inputs stay within the memory and idle budget for one account generation', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const cache = require('../main/conversation/history-preview-cache.cjs').create();
  const body = { snapshot: { messages: [] } }, mb = 1024 * 1024;
  t.after(() => cache.clear());
  cache.select(1);
  const put = (id, bytes) => cache.set(id, 1, 'version', bytes, 'stamp', body);
  const get = id => cache.get(id, 1, 'version')?.body;
  for (let i = 0; i < 6; i++) put(i, mb);
  assert.equal(get(0), body);
  put(6, mb);
  assert.equal(get(1), undefined);
  put(7, 24 * mb);
  assert.equal(get(0), undefined);
  assert.equal(get(7), body);
  t.mock.timers.tick(5 * 60 * 1000);
  assert.equal(get(7), undefined);
  put(8, mb); cache.select(2);
  assert.equal(cache.get(8, 2, 'version'), undefined);
  put(9, mb);
  assert.equal(cache.get(9, 2, 'version'), undefined, 'late writes from the old account cannot populate this cache');
});

test('returning to a settled local Pi preview reuses verified pages and observes disk changes', async t => {
  const f = fixture(t), options = { historyPreview: true, allowContinuation: true };
  f.write(440); await f.history.register([f.row]); await f.history.backfill(f.row.id);
  const hydrate = t.mock.method(f.store, 'deviceHistory'), ledger = t.mock.method(f.store, 'conversationTranscript');
  const file = await fs.promises.realpath(f.file), open = fs.promises.open, readFile = fs.promises.readFile;
  let archiveBytes = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] !== file) return handle;
    const readAll = handle.readFile.bind(handle);
    handle.readFile = async (...params) => { const bytes = await readAll(...params); archiveBytes += bytes.length; return bytes; };
    const read = handle.read.bind(handle);
    handle.read = async (...params) => { const got = await read(...params); archiveBytes += got.bytesRead; return got; };
    return handle;
  });
  t.mock.method(fs.promises, 'readFile', async (...args) => {
    const bytes = await readFile(...args); if (args[0] === file) archiveBytes += bytes.length;
    return bytes;
  });
  const original = await f.history.open(f.row.id, options);
  const revision = original.snapshot().history.pageRevision;
  assert.match(revision, /^[a-f0-9]{64}$/);
  await original.close();
  const base = [hydrate.mock.callCount(), ledger.mock.callCount(), archiveBytes];
  assert.ok(base[0] > 0 && base[2] >= fs.statSync(file).size);
  const hot = await f.history.open(f.row.id, options);
  assert.equal(hot.snapshot().execution.canContinueOnDevice, true);
  assert.equal(hot.snapshot().history.pageRevision, revision);
  const page = await hot.loadHistory({ messageEnd: 160, messageLimit: 80 });
  assert.equal(page.history.pageRevision, revision);
  assert.ok(page.history.pageBytes > 0);
  const current = [hydrate.mock.callCount(), ledger.mock.callCount(), archiveBytes];
  assert.deepEqual(current.slice(0, 2), base.slice(0, 2));
  const physical = fs.statSync(file, { bigint: true });
  if (process.platform !== 'win32' && physical.ino && physical.ctimeNs % 1000000n && physical.nlink === 1n)
    assert.equal(current[2], base[2]);
  t.diagnostic(JSON.stringify({ cold: { fullBody: base[0], fullTranscript: base[1], nativeBytes: base[2] },
    hot: { fullBody: current[0] - base[0], fullTranscript: current[1] - base[1], nativeBytes: current[2] - base[2] } }));
  page.messages[0].text = 'caller-local mutation';
  await hot.close();
  const reopened = await f.history.open(f.row.id, options);
  assert.equal((await reopened.loadHistory({ messageEnd: 160, messageLimit: 80 })).messages[0].text, 'Message 80');
  await reopened.close();
  fs.appendFileSync(f.file, JSON.stringify({ type: 'message', id: 'later', message: { role: 'assistant', content: 'new output' } }) + '\n');
  const changed = await f.history.open(f.row.id, options);
  assert.equal(changed.snapshot().messages.at(-1).text, 'new output');
  assert.notEqual(changed.snapshot().history.pageRevision, revision);
  await changed.close();
  // Changing data via an independent writer while retaining its digest cannot hit a warm cache.
  const other = new (require('node:sqlite').DatabaseSync)(path.join(f.root, 'history.sqlite'));
  try { other.prepare("UPDATE device_history SET data=replace(data,'Message 0','Tampered!') WHERE replica=?").run(f.row.id); }
  finally { other.close(); }
  await assert.rejects(f.history.open(f.row.id, options), /checksum mismatch/);
});
test('tail-index rollback reads existing history without maintaining or querying its index', async t => {
  const f = fixture(t), options = { historyPreview: true };
  f.write(320); await f.history.register([f.row]); await f.history.backfill(f.row.id);
  const indexVersion = () => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(f.root, 'history.sqlite'), {readOnly: true});
    try { return db.prepare('SELECT digest FROM history_turn_version WHERE replica=?').get(f.row.id)?.digest; }
    finally { db.close(); }
  };
  const original = indexVersion();
  const recentAndPrevious = async () => {
    const view = await f.history.open(f.row.id, options);
    try {
      const recent = view.snapshot(), previous = await view.loadHistory({messageEnd: 152, messageLimit: 80});
      return [recent, previous].map(page => {
        // The rollback reader has no verified page revision to share across opens.
        const { pageRevision, ...history } = page.history;
        return { messages: page.messages, tools: page.tools, history };
      });
    } finally { await view.close(); }
  };
  const indexed = await recentAndPrevious();
  const prior = process.env.SODUWORK_DISABLE_HISTORY_TAIL_INDEX;
  const restore = () => { if (prior === undefined) delete process.env.SODUWORK_DISABLE_HISTORY_TAIL_INDEX;
    else process.env.SODUWORK_DISABLE_HISTORY_TAIL_INDEX = prior; };
  t.after(restore);
  process.env.SODUWORK_DISABLE_HISTORY_TAIL_INDEX = '1'; await f.restart();
  const anchor = t.mock.method(f.store, 'deviceHistoryAnchor');
  assert.deepEqual(await recentAndPrevious(), indexed);
  // Add a real user turn after the previous tool result.
  fs.appendFileSync(f.file, JSON.stringify({type:'message', id:'extra', message:{role:'user', content:'extra turn'}}) + '\n');
  await f.history.backfill(f.row.id);
  const changed = await recentAndPrevious();
  assert.equal(changed[0].messages.at(-1).text, 'extra turn');
  assert.equal(anchor.mock.callCount(), 0);
  assert.equal(indexVersion(), original);
  restore(); await f.restart();
  assert.deepEqual(await recentAndPrevious(), changed);
  assert.notEqual(indexVersion(), original);
});
test('a continuation preview rechecks an unresolved replica after the terminal receipt arrives', async t => {
  const f = fixture(t);
  f.write(2);
  const entries = fs.readFileSync(f.file, 'utf8').trimEnd().split('\n');
  const result = entries.pop();
  fs.writeFileSync(f.file, entries.join('\n') + '\n');
  await f.history.projectRows([f.row]);
  await f.history.backfill(f.row.id);
  const row = f.store.get(f.row.id);
  const saved = f.store.deviceHistory(row.id);
  assert.equal(saved.coverage.complete, true);
  assert.equal(saved.coverage.unresolvedTools.length, 1);
  assert.equal((await f.store.saveConversationTranscript(row.id, saved.snapshot.messages, {
    expectedRevision: row.replicaRevision, expectedCatalogRevision: row.revision, expectedTransferId: '',
  })).ok, true);
  await f.restart();
  // Hold a background read taken just before the receipt arrived. Let it finish
  // once the foreground preview has inspected the saved display transcript.
  const native = require('../main/conversation/device-history-native.cjs'), read = native.read;
  const sampled = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(native, 'read', async args => {
    const data = await read(args);
    sampled.resolve();
    await release.promise;
    return data;
  });
  const background = f.history.backfill(row.id);
  await sampled.promise;
  fs.appendFileSync(f.file, result + '\n');
  const transcript = f.store.conversationTranscript;
  t.mock.method(f.store, 'conversationTranscript', (...args) => {
    setImmediate(release.resolve);
    return transcript(...args);
  });
  const view = await f.history.open(row.id, { historyPreview: true, allowContinuation: true });
  await background;
  try {
    assert.equal(view.snapshot().execution.canContinueOnDevice, true);
    assert.deepEqual(f.store.deviceHistory(row.id).coverage.unresolvedTools, []);
    const prefix = (await f.history.prepareContinuation(row.id, { refresh: true })).prefix;
    assert.equal(prefix.tools.length, 1);
    assert.equal(prefix.tools[0].result, 'Full synthetic receipt');
    const bundle = await f.history.exportPortable(row.id);
    assert.deepEqual(bundle.snapshot.tools, prefix.tools);
  } finally { await view.close(); }
});
test('a retired unknown Runner result can start a new local turn only after all executions and admissions are idle', async t => {
  const f = fixture(t), segments = require('../main/conversation/runtime-segments');
  const retired = { sessionId: 'old-runner', adapterId: 'opencode', started: true };
  const active = { sessionId: 'latest-runner', adapterId: 'kimi', started: true };
  const record = { version: 1, id: f.row.id, owner: f.row.workOwner, cwd: f.root, originAdapter: 'pi',
    segments: [{ sessionId: f.row.id, adapterId: 'pi' }, retired], active };
  let queued = false, quiescent = true, piBusy = false, busyQueries = 0, pendingRef = '';
  f.session.historyExecutionsIdle = ids => ids.includes(f.row.id) && !piBusy;
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (op, p) => {
    const old = p.ref === retired.sessionId, part = old ? retired : active;
    if (op === 'job.has' && old && busyQueries > 0) {
      busyQueries--;
      return { ok: false, code: 'RUNNER_RPC_BUSY', retryable: true, uncertain: false };
    }
    if (op === 'job.has') return { ok: true, data: { bootId: 'runner', inflight: false,
      localWorkPending: false, admissionDurable: true, localAdmissionsPending: queued && old || p.ref === pendingRef } };
    if (op !== 'job.session') return { ok: false };
    const items = old ? [{ seq: 1, kind: 'user', text: 'Old question' },
      { seq: 2, kind: 'do', tool: 'bash', callId: 'missing-result', text: 'Old command' }] :
      [{ seq: 1, kind: 'user', text: 'Next question' }, { seq: 2, kind: 'say', text: 'Next answer' }];
    return { ok: true, data: { ok: true, ref: p.ref, cli: part.adapterId, workDir: f.root,
      deviceTransfer: { schemaVersion: 1, quiescent }, status: 'done', ended: 10,
      seq: items.length, items: items.filter(e => e.seq > p.since) } };
  });
  f.write(2);
  await segments.save(f.app, record);
  await f.history.projectRows([f.row]); await f.history.backfill(f.row.id);
  const preview = async () => (await f.history.open(f.row.id, { historyPreview: true, allowContinuation: true })).snapshot();
  assert.equal((await preview()).execution.canContinueOnDevice, true);
  const options = { refresh: true, allowRetiredTools: true };
  const recovery = await f.history.prepareContinuation(f.row.id, options);
  assert.equal(recovery.prefix.tools.find(tool => tool.callId === 'missing-result').state, 'running');
  const sources = recovery.historyRecovery.retiredRunnerSources;
  await f.history.verifyRetiredToolSend(f.row.id, active.sessionId, sources);
  busyQueries = 1;
  assert.equal((await preview()).execution.canContinueOnDevice, true);
  assert.equal(busyQueries, 0);
  busyQueries = Infinity;
  const busy = await preview();
  assert.equal(busy.execution.canContinueOnDevice, false);
  assert.match(busy.historyRecovery.reason, /暂忙/);
  assert.notEqual(busy.historyRecovery.reasonCode, 'HISTORY_UNRESOLVED_TOOLS');
  assert.ok(busy.messages.length > 0);
  await assert.rejects(f.history.verifyRetiredToolSend(f.row.id, active.sessionId, sources), { code: 'RUNNER_HISTORY_BUSY' });
  busyQueries = 0;
  await assert.rejects(f.history.exportPortable(f.row.id), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  await assert.rejects(f.history.prepareContinuation(f.row.id), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  queued = true;
  await assert.rejects(f.history.verifyRetiredToolSend(f.row.id, active.sessionId, sources), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  const waiting = await preview();
  assert.equal(waiting.execution.canContinueOnDevice, false);
  assert.notEqual(waiting.historyRecovery.reasonCode, 'HISTORY_UNRESOLVED_TOOLS');
  queued = false; quiescent = false;
  await assert.rejects(f.history.prepareContinuation(f.row.id, options), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  quiescent = true; piBusy = true;
  assert.equal((await preview()).execution.canContinueOnDevice, false);
  piBusy = false;
  const middle = { sessionId: 'recovered-runner', adapterId: 'kimi', started: true };
  const recovered = { ...record, deviceHistoryComplete: true, prefix: recovery.prefix,
    segments: [...record.segments, active], active: middle, historyRecovery: recovery.historyRecovery };
  await segments.save(f.app, recovered);
  await assert.rejects(f.history.checkpointRetiringRunner(f.row.id, retired.sessionId));
  const extended = await f.history.checkpointRetiringRunner(f.row.id, middle.sessionId);
  assert.deepEqual(extended, [...sources, { id: middle.sessionId, adapterId: 'kimi', revision: '2' }]);
  const replay = await f.store.deviceHistory(f.row.id);
  const last = { sessionId: 'next-runner', adapterId: 'kimi', started: true };
  await segments.save(f.app, { ...recovered, segments: [...recovered.segments, middle], active: last,
    prefix: replay.snapshot, historyRecovery: { ...recovery.historyRecovery, retiredRunnerSources: extended } });
  await f.restart();
  assert.equal((await preview()).execution.canContinueOnDevice, true);
  pendingRef = middle.sessionId;
  await assert.rejects(f.history.verifyRetiredToolSend(f.row.id, last.sessionId, sources), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  assert.equal((await preview()).execution.canContinueOnDevice, false);
  pendingRef = '';
  f.setIdentity(identity('two'));
  const other = await f.history.open(f.row.id, { historyPreview: true, allowContinuation: true });
  assert.notEqual(other?.snapshot().execution.canContinueOnDevice, true);
});
for (const adapter of ['codex-harness', 'codex']) test(adapter + ' can start a fresh local turn after a verified background command without inventing an exit', async t => {
  const f = fixture(t), id = 'legacy-background', segments = require('../main/conversation/runtime-segments');
  const row = { ...f.row, id, adapterId: adapter, workOwner: '', path: '', count: 5 };
  const bindings = path.join(f.root, 'session-memory-bindings');
  fs.mkdirSync(bindings, { recursive: true });
  const ownerFile = require('node:crypto').createHash('sha256').update(id).digest('hex') + '.json';
  fs.writeFileSync(path.join(bindings, ownerFile), JSON.stringify({ owner: f.row.workOwner, hub: row.creator.hub, ids: [] }));
  const calls = [{ seq: 1, kind: 'user', text: 'Make a help site' },
    { seq: 2, kind: 'do', toolKind: 'execute', callId: 'server', tool: 'Shell', arguments: { command: 'run-local-site' } },
    { seq: 3, kind: 'do', toolKind: 'read', callId: 'inspect', tool: 'Read', arguments: { path: 'index.html' } },
    { seq: 4, kind: 'out', callId: 'inspect', text: 'File exists' },
    { seq: 5, kind: 'say', done: true, text: 'The help site is available.' }];
  const followUp = [{ seq: 1, kind: 'user', text: 'Follow-up' },
    { seq: 2, kind: 'say', done: true, text: 'Follow-up delivered.' }];
  let binding = 'a'.repeat(64), receipt = true, pending = false, quiescent = true, activeStatus = 'done';
  const queried = [];
  f.session.archivedConversation = async (_app, request) => request === id ? row : null;
  f.session.historyExecutionsIdle = () => true;
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (op, p) => {
    if (op === 'job.has') return { ok: true, data: { bootId: 'one-runner', inflight: false,
      localWorkPending: false, localAdmissionsPending: pending, admissionDurable: true } };
    if (op === 'runtime.history.codexBackgroundCommands') {
      queried.push(p);
      return { ok: true, data: { ref: p.ref, revision: p.ref === id ? calls.length : followUp.length,
        binding: p.ref === id ? binding : 'c'.repeat(64), callIds: receipt ? [p.ref === id ? 'server' : 'build'] : [] } };
    }
    if (op !== 'job.session') return { ok: false };
    const items = p.ref === id ? calls : followUp;
    return { ok: true, data: { ok: true, ref: p.ref, cli: adapter, workDir: f.root,
      status: activeStatus, ended: 10, deviceTransfer: { schemaVersion: 1, quiescent },
      seq: items.length, items: items.filter(x => x.seq > p.since) } };
  });
  await f.history.projectRows([row]);
  const preview = async () => {
    const view = await f.history.open(id, { historyPreview: true, allowContinuation: true });
    try { return view.snapshot(); } finally { await view.close(); }
  };
  const options = { refresh: true, allowRetiredTools: true };
  assert.equal(segments.read(f.app, id), null);
  assert.equal((await preview()).execution.canContinueOnDevice, true);
  assert.deepEqual(queried.at(-1), { ref: id, adapterId: adapter, revision: 5, callIds: ['server'] });
  const recovery = await f.history.prepareContinuation(id, options);
  assert.equal(recovery.prefix.tools.find(tool => tool.callId === 'server').state, 'running');
  const sources = recovery.historyRecovery.retiredRunnerSources;
  assert.deepEqual(sources[0].backgroundCommands, { binding, callIds: ['server'] });
  await assert.rejects(f.history.exportPortable(id), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  await assert.rejects(f.history.prepareContinuation(id), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  for (const condition of ['no-proof', 'busy', 'queued', 'failed']) {
    receipt = condition !== 'no-proof'; quiescent = condition !== 'busy'; pending = condition === 'queued';
    activeStatus = condition === 'failed' ? 'failed' : 'done';
    assert.equal((await preview()).execution.canContinueOnDevice, false, condition);
  }
  receipt = true; quiescent = true; pending = false; activeStatus = 'done';
  const old = { sessionId: id, adapterId: adapter, started: true }, next = { sessionId: 'fresh-runner', adapterId: adapter, started: false };
  await segments.save(f.app, { version: 1, id, owner: f.row.workOwner, cwd: f.root, segments: [], active: old });
  await assert.rejects(f.history.verifyRetiredToolSend(id, id, sources), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  assert.equal((await preview()).execution.canContinueOnDevice, true);
  await segments.save(f.app, { version: 1, id, owner: f.row.workOwner, cwd: f.root, originAdapter: adapter,
    segments: [old], active: next, prefix: recovery.prefix, deviceHistoryComplete: true, historyRecovery: recovery.historyRecovery });
  await f.history.verifyRetiredToolSend(id, next.sessionId, sources);
  await f.restart();
  const resumed = await f.history.prepareContinuation(id, options);
  assert.deepEqual(resumed.historyRecovery.retiredRunnerSources[0], sources[0]);
  assert.equal(resumed.prefix.tools.find(tool => tool.callId === 'server').state, 'running');
  followUp.push({ seq: 3, kind: 'user', text: 'Build the docs' },
    { seq: 4, kind: 'do', toolKind: 'execute', tool: 'Shell', callId: 'build', arguments: { command: 'build-docs' } },
    { seq: 5, kind: 'say', done: true, text: 'The build was started.' });
  await assert.rejects(f.history.checkpointRetiringRunner(id, next.sessionId, () => false));
  const checkpoint = await f.history.checkpointRetiringRunner(id, next.sessionId, () => true);
  assert.deepEqual(checkpoint.map(source => source.backgroundCommands), [sources[0].backgroundCommands,
    { binding: 'c'.repeat(64), callIds: ['build'] }]);
  binding = 'b'.repeat(64);
  assert.equal((await preview()).execution.canContinueOnDevice, false);
  await assert.rejects(f.history.verifyRetiredToolSend(id, next.sessionId, sources), { code: 'HISTORY_UNRESOLVED_TOOLS' });
});
test('nonexecuted tool drafts and a recorded cancellation do not block history continuation', async t => {
  const f = fixture(t); f.write(2);
  const additions = ['error', 'aborted', 'length'].map(stopReason => ({ type: 'message', message: {
    role: 'assistant', stopReason, content: [{ type: 'toolCall', id: 'draft-' + stopReason, name: 'write', arguments: {} }] } }));
  additions.push({ type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'cancelled', name: 'write', arguments: { path: 'cancelled.txt' } }] } },
  { type: 'message', message: { role: 'toolResult', toolCallId: 'cancelled', toolName: 'write', content: [],
    details: { soduWorkAccessChange: { state: 'cancelled', cancelReason: 'access-change' } } } });
  fs.appendFileSync(f.file, additions.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  await f.history.projectRows([f.row]);
  const bundle = await f.history.exportPortable('one');
  assert.deepEqual(bundle.coverage.unresolvedTools, []);
  assert.equal(bundle.snapshot.tools.at(-1).state, 'cancelled');
  assert.equal((await f.history.prepareContinuation('one')).prefix.tools.length, 2);
});
test('an earlier Pi receipt cannot finish a new tool with a reused native call ID', async t => {
  const f = fixture(t); f.write(2);
  const additions = [
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'New turn' }] } },
    { type: 'message', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'tool-one', name: 'write', arguments: { path: 'different.txt' } }] } },
  ];
  fs.appendFileSync(f.file, additions.map(row => JSON.stringify(row)).join('\n') + '\n');
  await f.history.projectRows([f.row]); await f.history.backfill('one');
  const saved = f.store.deviceHistory('one');
  assert.deepEqual(saved.coverage.unresolvedTools.map(tool => tool.callId), ['tool-one']);
  assert.equal(saved.snapshot.tools[0].result, 'Full synthetic receipt');
  await assert.rejects(f.history.prepareContinuation('one'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
});
test('an unexecuted Runner preview stays cancelled after native replay and does not resolve another call', async t => {
  const f = fixture(t);
  const items = [
    { seq: 1, kind: 'do', callId: 'preview', tool: 'Write file' },
    { seq: 2, kind: 'out', callId: 'preview', tool: 'Write file', state: 'cancelled',
      cancelReason: 'model-error', isError: false },
    { seq: 3, kind: 'do', callId: 'still-unconfirmed', tool: 'bash' },
    { seq: 4, kind: 'out', tool: 'stderr', text: 'The model connection failed', isError: true },
  ];
  const runtime = { rpc: async () => ({ ok: true, data: { ok: true, seq: items.length, items } }) };
  const saved = await require('../main/conversation/device-history-native.cjs').read({ app: f.app,
    session: f.session, row: { id: 'runner-one', adapterId: 'dsh' }, runtime, guard() {} });
  assert.equal(saved.snapshot.tools[0].state, 'cancelled');
  assert.equal(saved.snapshot.tools[0].cancelReason, 'model-error');
  assert.equal(saved.snapshot.tools[0].isError, false);
  assert.deepEqual(saved.coverage.unresolvedTools.map(tool => tool.callId), ['still-unconfirmed']);
});

test('Runner started tools without terminal receipts retain explicit unresolved coverage', async t => {
  const f = fixture(t);
  const runtime = { rpc: async () => ({ ok: true, data: { ok: true, seq: 1,
    items: [{ seq: 1, kind: 'do', callId: 'unfinished', tool: 'write', arguments: { path: 'result.txt' } }] } }) };
  const saved = await require('../main/conversation/device-history-native.cjs').read({ app: f.app,
    session: f.session, row: { id: 'runner-one', adapterId: 'qwen' }, runtime, guard() {} });
  assert.equal(saved.coverage.unresolvedTools[0].callId, 'unfinished');
});
test('Runner diagnostics and receipts from another segment cannot settle an earlier tool', async t => {
  const f = fixture(t);
  const items = [
    { seq: 1, seg: 1, kind: 'do', callId: 'item_0', tool: 'write' },
    { seq: 2, seg: 1, kind: 'out', tool: 'stderr', text: 'Connection notice' },
    { seq: 3, seg: 2, kind: 'out', callId: 'item_0', tool: 'write', text: 'Another segment' },
  ];
  const runtime = { rpc: async () => ({ ok: true, data: { ok: true, seq: items.length, items } }) };
  const saved = await require('../main/conversation/device-history-native.cjs').read({ app: f.app,
    session: f.session, row: { id: 'runner-one', adapterId: 'codex' }, runtime, guard() {} });
  assert.deepEqual(saved.coverage.unresolvedTools.map(t => t.callId), ['item_0']);
  assert.deepEqual(saved.snapshot.tools.map(t => t.result), ['', 'Connection notice', 'Another segment']);
});
test('a cold Runner journal keeps reading past the page cursor to find the actual terminal receipt', async t => {
  const f = fixture(t);
  const items = Array.from({ length: 199 }, (_, i) => ({ seq: i + 1, kind: 'say', text: 'Historical message ' + i }));
  items.push({ seq: 200, kind: 'do', tool: 'write', callId: 'spans-pages' },
    { seq: 201, kind: 'out', tool: 'write', callId: 'spans-pages', text: 'Recorded execution result' },
    { seq: 202, kind: 'say', text: 'Final answer' });
  const pages = [];
  const runtime = { rpc: async (_op, { since, limit }) => {
    pages.push(since);
    const page = items.filter(i => i.seq > since).slice(0, limit);
    return { ok: true, data: { ok: true, items: page, last: page.at(-1)?.seq || since, status: 'unknown' } };
  } };
  const saved = await require('../main/conversation/device-history-native.cjs').read({ app: f.app,
    session: f.session, row: { id: 'runner-one', adapterId: 'qwen' }, runtime, guard() {} });
  assert.equal(saved.snapshot.messages.at(-1).blocks[0].text, 'Final answer');
  assert.deepEqual(saved.coverage.unresolvedTools, []);
  assert.equal(saved.snapshot.tools[0].result, 'Recorded execution result');
  assert.equal(saved.coverage.sources[0].revision, '202');
  assert.ok(pages.includes(200));
});
test('only a unique unfinished native image read accepts a correlated local receipt', async t => {
  const f = fixture(t);
  const open = (seq, callId, toolKind = 'read') => ({ seq, kind: 'do', callId, toolKind,
    arguments: { path: '/fixture.png' }, _sourceId: 'tool_use:' + callId + ':0' });
  const items = [open(1, 'image'), open(2, 'unclear'), open(3, 'shell', 'execute'), open(4, 'repeat'),
    { seq: 5, kind: 'out', callId: 'repeat' }, open(6, 'repeat'), { seq: 7, kind: 'say', text: 'Completed' }];
  const requests = [];
  const read = async (receipt) => require('../main/conversation/device-history-native.cjs').read({
    app: f.app, session: f.session, row: { id: 'runner-one', adapterId: 'codex-harness' }, guard() {},
    runtime: { rpc: async (op, args) => {
      if (op === 'job.session') return { ok: true, data: { ok: true, seq: items.length, items } };
      assert.equal(op, 'runtime.history.imageReceipts');
      requests.push(args);
      return { ok: true, data: receipt };
    } } });
  const receipt = { ref: 'runner-one', revision: 7, callIds: ['image', 'repeat', 'shell'] };
  const result = await read(receipt);
  assert.deepEqual(result.coverage.unresolvedTools.map(tool => tool.callId), ['unclear', 'shell', 'repeat']);
  assert.deepEqual(result.snapshot.tools.find(tool => tool.callId === 'image').state, 'done');
  assert.deepEqual(requests[0].calls, ['image', 'unclear'].map(callId => ({ callId, path: '/fixture.png' })));
  for (const invalid of [{ ...receipt, ref: 'other' }, { ...receipt, revision: 6 }, {}])
    assert.equal((await read(invalid)).coverage.unresolvedTools.length, 4);
});
test('a Qwen write cancelled before execution never succeeds or blocks a settled continuation', async t => {
  const f = fixture(t), id = 'interrupted-write', binding = 'd'.repeat(64);
  const [row] = await f.store.register([{ ...f.row, id, adapterId: 'qwen' }]);
  const events = [{ seq: 1, kind: 'user', text: 'Create a small example' },
    { seq: 2, kind: 'do', tool: 'WriteFile', toolKind: 'edit', callId: 'x', _sourceId: 'tool_use:x:0', arguments: {} },
    { seq: 3, kind: 'turn-end', state: 'interrupted' }];
  let response = { ref: id, binding, revision: 3, callIds: ['x'] };
  const history = require('../main/conversation/device-history.cjs').create({ app: f.app, session: f.session,
    store: f.store, resolve: key => f.store.get(key), register() {}, guard: () => () => {}, authorize() {}, identityOf: f.identity,
    runtime: { rpc: async (op, request) => {
      if (op === 'job.session') return { ok: true, data: { ref: id, seq: 3, items: events } };
      assert.equal(op, 'runtime.history.qwenCancelledWrites');
      assert.deepEqual(request.calls, ['x']);
      return { ok: true, data: response };
    } },
  });
  async function verify() {
    const { prefix } = await history.prepareContinuation(row.id, { refresh: true });
    assert.equal(prefix.tools.length, 1);
    assert.equal(prefix.tools[0].state, 'cancelled');
    assert.equal(prefix.tools[0].cancelReason, 'access-change');
    assert.equal(prefix.tools[0].isError, false);
  }
  await verify();
  response = { ...response, callIds: [], archiveMissing: true };
  await verify();
  events[0].text = 'Replaced history';
  await assert.rejects(history.prepareContinuation(row.id, { refresh: true }), { code: 'NATIVE_HISTORY_DIVERGED' });
  assert.equal(f.store.deviceHistory(id).snapshot.messages[0].text, 'Create a small example');
  events[0].text = 'Create a small example';
  for (const invalid of [{ ref: 'other', revision: 3, binding }, { ref: id, revision: 2, binding }, { ref: id, revision: 3 }]) {
    response = { ...invalid, callIds: ['x'] };
    await assert.rejects(history.prepareContinuation(row.id, { refresh: true }), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  }
});

test('a locally verified image read survives loss of its rollout only for the same complete Runner journal', async t => {
  const f = fixture(t);
  const id = 'legacy-image', binding = 'a'.repeat(64);
  const [row] = await f.store.register([{ ...f.row, id, adapterId: 'codex-harness', count: 1 }]);
  const items = [{ seq: 1, kind: 'user', text: 'Inspect the image' }, { seq: 2, round: 1, seg: 1,
    kind: 'do', toolKind: 'read', callId: 'once', arguments: { path: '/sample.png' }, _sourceId: 'tool_use:once:0' }];
  const confirmed = { ref: id, revision: 2, binding, callIds: ['once'] };
  const missing = { ...confirmed, archiveMissing: true, callIds: [] };
  let receipt = confirmed;
  const runtime = { rpc: async op => ({ ok: true, data: op === 'job.session'
    ? { ok: true, ref: id, seq: 2, items } : receipt }) };
  const history = require('../main/conversation/device-history.cjs').create({
    app: f.app, session: f.session, store: f.store, resolve: key => f.store.get(key), register: () => {},
    guard: () => () => {}, authorize() {}, identityOf: f.identity, runtime,
  });
  const unresolved = async () => (await history.refresh(row.id)).coverage.unresolvedTools.length;
  assert.equal(await unresolved(), 0);
  const bundle = await history.exportPortable(row.id);
  assert.equal(bundle.localToolReceipts, undefined);
  const [proof] = (await f.store.deviceHistory(id)).localToolReceipts;
  assert.match(proof, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(bundle).includes(proof));
  async function rejectRewrittenJournal() {
    const native = await require('../main/conversation/device-history-native.cjs').read({
      app: f.app, session: f.session, row, runtime, guard() {}, previousToolReceipts: [proof] });
    assert.equal(native.coverage.unresolvedTools.length, 1, 'a changed journal cannot inherit a previous receipt');
    await assert.rejects(history.refresh(id), { code: 'NATIVE_HISTORY_DIVERGED' });
  }
  receipt = missing;
  assert.equal(await unresolved(), 0, 'an exact previously verified receipt survives native archive cleanup');
  for (const invalid of [{ ...missing, binding: 'b'.repeat(64) }, { ...missing, archiveMissing: false },
    { ...missing, ref: 'other' }, { ...missing, revision: 1 }, { ...missing, callIds: ['once'] }, {}]) {
    receipt = confirmed; assert.equal(await unresolved(), 0);
    receipt = invalid; assert.equal(await unresolved(), 1);
  }
  for (const field of ['round', 'seg', 'arguments']) {
    receipt = confirmed; assert.equal(await unresolved(), 0);
    const previous = items[1][field];
    items[1][field] = field === 'arguments' ? { path: '/other.png' } : 2;
    receipt = missing; await rejectRewrittenJournal();
    items[1][field] = previous;
  }
  receipt = confirmed; await unresolved();
  receipt = missing; items[0].text = 'Different journal, same cursor and call ID';
  await rejectRewrittenJournal();
  items[0].text = 'Inspect the image';
  receipt = confirmed; await unresolved();
  const saved = await f.store.deviceHistory(id);
  receipt = missing;
  await f.store.saveDeviceHistory(id, { ...saved, imported: { transferId: 'another-device' } },
    { expectedRevision: row.replicaRevision });
  assert.equal(await unresolved(), 1, 'an imported body cannot certify the local native source');
  delete saved.localToolReceipts;
  await f.store.saveDeviceHistory(id, saved, { expectedRevision: row.replicaRevision });
  assert.equal(await unresolved(), 1, 'a legacy done state alone cannot establish native completion');
});
test('archived Codex plan metadata is not mistaken for an unverified tool with a similar name', async t => {
  const f = fixture(t);
  const items = [
    { seq: 1, kind: 'do', tool: 'todo_list', callId: 'plan', _sourceId: 'item.completed:plan:0' },
    { seq: 2, kind: 'step', tool: 'Plan', text: 'Check the output' },
    { seq: 3, kind: 'do', tool: 'todo_list', callId: 'real-call' },
  ];
  const runtime = { rpc: async () => ({ ok: true, data: { ok: true, seq: 3, items } }) };
  const saved = await require('../main/conversation/device-history-native.cjs').read({ app: f.app,
    session: f.session, row: { id: 'runner-one', adapterId: 'codex' }, runtime, guard() {} });
  assert.deepEqual(saved.coverage.unresolvedTools.map(t => t.callId), ['real-call']);
  assert.equal(saved.snapshot.messages[0].blocks[0].text, 'Check the output');
});

for (const cursorOnly of [false, true]) test('a reopened DSH chat verifies Plan progress against its ' +
  (cursorOnly ? 'cursor-only snapshot' : 'original journal digest'), async t => {
  const f = fixture(t), row = { ...f.row, adapterId: 'dsh', path: '' };
  f.session.archivedConversation = async () => row;
  const events = [], dialogue = [];
  const append = event => events.push({ seq: events.length + 1, ...event });
  const progress = 'Review the outline';
  for (let turn = 1; turn <= 5; turn++) {
    const user = 'Request ' + turn, answer = turn === 3 ? progress : 'Answer ' + turn;
    append({ kind: 'user', text: user, round: turn });
    for (let step = 0; step < (turn <= 3 ? 2 : 1); step++) {
      const key = turn + '-' + step;
      append({ kind: 'thinking', streamId: key, text: 'Considering ' + key, round: turn });
      append({ kind: 'do', tool: 'Read', callId: key, round: turn });
      append({ kind: 'out', callId: key, text: 'Checked', round: turn });
    }
    if (turn <= 3) append({ kind: 'step', tool: 'Plan', text: progress, round: turn });
    append({ kind: 'say', text: answer, round: turn, done: true });
    dialogue.push({ role: 'user', text: user }, { role: 'assistant', text: answer });
  }
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (_method, { ref, since }) => ({
    ok: true, data: { ok: true, ref, seq: events.length, items: events.slice(since, since + 5) },
  }));
  await f.history.register([row]);
  await f.history.backfill(row.id);
  const body = f.store.deviceHistory(row.id), before = f.store.get(row.id);
  const source = body.coverage.sources[0], digest = source.journalDigest;
  delete source.planStatusVersion;
  if (cursorOnly) delete source.journalDigest;
  for (const message of body.snapshot.messages.filter(m => m.nativeStatusOnly)) {
    delete message.nativeStatusOnly;
    message.blocks[0].kind = 'text';
  }
  assert.equal(body.snapshot.messages.length, 21);
  assert.equal(body.snapshot.tools.length, 8);
  const { conversationTranscriptMessages } = require('../main/conversation/conversation-transcript.cjs');
  assert.equal(conversationTranscriptMessages(body.snapshot.messages).length, 13);
  assert.equal(f.store.saveDeviceHistory(row.id, { snapshot: body.snapshot, coverage: body.coverage },
    { expectedRevision: before.replicaRevision }).ok, true);
  assert.equal(f.store.saveConversationTranscript(row.id, dialogue, { expectedRevision: before.replicaRevision,
    expectedCatalogRevision: before.revision, expectedTransferId: '' }).ok, true);
  await f.restart();
  const plan = events.find(event => event.kind === 'step');
  plan.text = 'Changed since the original checkpoint';
  await assert.rejects(f.history.prepareContinuation(row.id, { refresh: true }), { code: 'HISTORY_INCOMPLETE' });
  assert.equal(f.store.deviceHistory(row.id).nativeConflict.code, 'NATIVE_HISTORY_DIVERGED');
  plan.text = progress;
  const view = await f.history.open(row.id, { historyPreview: true, allowContinuation: true });
  try {
    const snapshot = view.snapshot();
    assert.equal(snapshot.execution.canContinueOnDevice, true);
    assert.deepEqual(conversationTranscriptMessages(snapshot.messages), dialogue);
    assert.deepEqual(snapshot.messages.filter(m => m.nativeStatusOnly).map(m => m.blocks[0].kind), Array(3).fill('status'));
    assert.equal(snapshot.messages.filter(m => m.historyTranscriptBoundary).length, 0);
  } finally { await view.close(); }
  const restored = await f.history.prepareContinuation(row.id, { refresh: true });
  assert.deepEqual(conversationTranscriptMessages(restored.prefix.messages), dialogue);
  const updated = f.store.deviceHistory(row.id);
  assert.equal(updated.coverage.sources[0].journalDigest, digest);
  assert.equal(updated.coverage.sources[0].planStatusVersion, 1);
  assert.deepEqual(updated.coverage.unresolvedTools, []);
  assert.deepEqual(require('../main/conversation/conversation-body.cjs').withTranscript(updated,
    dialogue.map((entry, i) => i === 3 ? { ...entry, text: 'Different confirmed answer' } : entry)).coverage.complete, false);
  append({ kind: 'do', tool: 'Plan', callId: 'still-open', text: progress });
  await assert.rejects(f.history.prepareContinuation(row.id, { refresh: true }), { code: 'HISTORY_UNRESOLVED_TOOLS' });
});
test('explicit continuation rechecks native evidence and can still use a complete copy after removal', async t => {
  const f = fixture(t); f.write(2);
  await f.history.projectRows([f.row]); await f.history.backfill('one');
  assert.equal((await f.history.prepareContinuation('one', { refresh: true })).historyRecovery.nativeArchiveMissing, false);
  const bundle = await f.history.exportPortable('one'), target = fixture(t);
  await target.history.importPortable(bundle, { identity: target.identity(), cwd: target.root, transferId: 'only-imported' });
  assert.equal((await target.history.prepareContinuation('one', { refresh: true })).historyRecovery.nativeArchiveMissing, true);
  f.deny();
  await assert.rejects(f.history.prepareContinuation('one', { refresh: true }), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
  const clean = fixture(t); clean.write(2);
  await clean.history.projectRows([clean.row]); await clean.history.backfill('one');
  fs.unlinkSync(clean.file);
  const recovered = await clean.history.prepareContinuation('one', { refresh: true });
  assert.equal(recovered.prefix.tools.length, 1);
  assert.equal(recovered.historyRecovery.nativeArchiveMissing, true);
});
test('only a confirmed first-page Runner archive absence can continue a preserved independent transcript', async t => {
  const f = fixture(t), row = { ...f.row, adapterId: 'qwen', path: '' };
  const event = { seq: 1, kind: 'user', text: 'Retain this request' };
  const answer = { seq: 2, kind: 'say', text: 'Retain this answer' };
  const present = { ok: true, data: { ok: true, seq: 2, items: [event, answer] } };
  const missing = { ok: true, data: { ok: false, ref: row.id, code: 'NATIVE_HISTORY_MISSING', items: [] } };
  let reply = () => present;
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (_op, args) => reply(args));
  await f.history.register([row]); await f.history.backfill(row.id);
  reply = () => missing;
  const recovery = await f.history.prepareContinuation(row.id, { refresh: true });
  assert.equal(recovery.historyRecovery.nativeArchiveMissing, true);
  assert.equal(recovery.prefix.messages[0].text, event.text);
  for (const [unexpected, code] of [
    [{ ok: false, data: missing.data }, 'NATIVE_HISTORY_UNAVAILABLE'],
    [{ ok: true, data: { ...missing.data, ref: 'other' } }, 'NATIVE_HISTORY_UNAVAILABLE'],
    [{ ok: true, data: { ok: false, error: '本地会话不在了', items: [] } }, 'NATIVE_HISTORY_UNAVAILABLE'],
    [{ ok: true, data: { ok: true, seq: 0, items: [] } }, 'NATIVE_HISTORY_DIVERGED'],
    [{ ok: true, data: { ok: true, seq: 1, items: [event] } }, 'NATIVE_HISTORY_DIVERGED'],
  ]) {
    reply = () => unexpected;
    await assert.rejects(f.history.prepareContinuation(row.id, { refresh: true }), { code });
    assert.equal(f.store.deviceHistory(row.id).snapshot.messages[0].text, event.text);
    assert.equal(f.store.deviceHistory(row.id).snapshot.messages.length, 2);
  }
  reply = () => present;
  await f.history.backfill(row.id);
  reply = ({ since }) => since ? missing : { ok: true, data: { ok: true, seq: 2, items: [event] } };
  await assert.rejects(f.history.prepareContinuation(row.id, { refresh: true }), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
});

test('legacy Runner boundary whitespace matches only the user at the same native position', () => {
  const { withTranscript } = require('../main/conversation/conversation-body.cjs');
  const messages = [
    { role: 'user', text: 'first', id: 'segment:a:1' },
    { role: 'assistant', blocks: [{ kind: 'text', text: 'one' }] },
    { role: 'user', text: 'first', id: 'segment-b:1' },
    { role: 'assistant', text: 'two' },
  ];
  const data = { snapshot: { messages }, coverage: { complete: true,
    sources: [{ id: 'segment:a', adapterId: 'codex' }, { id: 'segment-b', adapterId: 'qwen' }] } };
  const dialogue = messages.map((m, i) => ({ role: m.role, text: i % 2 ? (m.text || 'one') : 'first  ' }));
  const recovered = new Map();
  assert.equal(withTranscript(data, dialogue, recovered), data);
  assert.deepEqual([...recovered], [[0, 'first  '], [2, 'first  ']]);
  for (const recorded of [' first', 'first\n', 'first\r\n', '\tfirst\t ', '\u3000first\u00a0 ', '\x1cfirst\x85', '\u001d\r\nfirst\u0085\u3000']) {
    assert.equal(withTranscript(data, [{ role: 'user', text: recorded }, ...dialogue.slice(1)]), data);
  }
  for (const changed of ['\uFEFFfirst', 'fi\nrst', 'fir st', 'first\nother', 'first\ufeff', 'first\u200b ', 'other']) {
    const result = withTranscript(data, [{ role: 'user', text: changed }, ...dialogue.slice(1)]);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.snapshot.messages[messages.length].historyTranscriptBoundary, true);
  }
  const differentReply = withTranscript(data, [...dialogue.slice(0, 3), { role: 'assistant', text: 'two ' }]);
  assert.equal(differentReply.coverage.complete, false);
  const pi = { ...data, coverage: { complete: true, sources: [{ id: 'segment:a', adapterId: 'pi' }] } };
  assert.equal(withTranscript(pi, dialogue).coverage.complete, false);
  const current = { ...data, snapshot: { messages: [{ ...messages[0], userTextUntrimmed: true }, ...messages.slice(1)] } };
  assert.equal(withTranscript(current, dialogue).coverage.complete, false);
  assert.equal(withTranscript(current, [{ role: 'user', text: 'first' }, ...dialogue.slice(1)]), current);
});

test('a reopened Kimi plugin turn aligns the legacy stripped journal without inventing tool receipts', async t => {
  const f = fixture(t), row = { ...f.row, path: '', adapterId: 'kimi' };
  f.session.archivedConversation = async () => row;
  const input = '请使用「诗集助手」完成下面的工作：\n为山间的早班车写两行诗\n';
  const poem = '山川与灯火，同在一首诗里。';
  const events = [
    { kind: 'user', text: input.trim(), round: 1, submissionId: 'first-poem',
      plugins: [{ pluginId: 'poet', name: '诗集助手' }] },
    { kind: 'thinking', text: 'Choose a form' },
    { kind: 'do', tool: 'Read', callId: 'references' },
    { kind: 'out', callId: 'references', text: 'Read complete' },
    { kind: 'say', text: poem, done: true }, { kind: 'turn-end', turnState: 'done', round: 1 },
  ];
  const followup = [], next = 'continued-kimi';
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (_method, { ref, since }) => {
    const items = ref === next ? followup : events;
    return { ok: true, data: { ok: true, ref, status: 'done', seq: items.length,
      items: items.map((event, i) => ({ seq: i + 1, ...event })).slice(since) } };
  });
  await f.history.register([row]);
  await f.history.backfill(row.id);
  const stored = f.store.get(row.id);
  const dialogue = [{ role: 'user', text: input }, { role: 'assistant', text: poem }];
  assert.equal(f.store.saveConversationTranscript(row.id, dialogue, { expectedRevision: stored.replicaRevision,
    expectedCatalogRevision: stored.revision, expectedTransferId: '' }).ok, true);
  await f.restart();
  const view = await f.history.open(row.id, { historyPreview: true, allowContinuation: true });
  try {
    const snapshot = view.snapshot();
    assert.equal(snapshot.execution.canContinueOnDevice, true);
    assert.equal(snapshot.messages.filter(message => message.role === 'user').length, 1);
    assert.equal(snapshot.messages.some(message => message.historyTranscriptBoundary), false);
  } finally { await view.close(); }
  const recovery = await f.history.prepareContinuation(row.id, { refresh: true });
  const users = recovery.prefix.messages.filter(message => message.role === 'user');
  assert.deepEqual(users.map(user => user.submissionId), ['first-poem']);
  assert.equal(users[0].plugins[0].pluginId, 'poet');
  assert.deepEqual(f.store.conversationTranscript(row.id), dialogue);
  assert.equal(f.store.deviceHistory(row.id).snapshot.messages[0].text, input.trim());
  await require('../main/conversation/runtime-segments').save(f.app, {
    version: 1, id: row.id, owner: row.workOwner, cwd: f.root, originAdapter: 'kimi',
    segments: [{ sessionId: row.id, adapterId: 'kimi', started: true }],
    active: { sessionId: next, adapterId: 'kimi', started: true }, prefix: recovery.prefix,
    deviceHistoryComplete: true, historyRecovery: recovery.historyRecovery,
  });
  const second = [{ role: 'user', text: '再写一句\n' }, { role: 'assistant', text: '江河漫长。' }];
  followup.push({ kind: 'user', text: second[0].text, submissionId: 'second-poem', userTextUntrimmed: true },
    { kind: 'say', text: second[1].text, done: true }, { kind: 'turn-end', turnState: 'done' });
  await f.history.capture({ snapshot: () => ({ status: 'idle', messages: [...recovery.prefix.messages, ...second],
    tools: recovery.prefix.tools }), historyRow: () => row }, f.identity());
  assert.deepEqual(f.store.conversationTranscript(row.id), [...dialogue, ...second]);
  await f.restart();
  const reopened = await f.history.prepareContinuation(row.id, { refresh: true });
  assert.deepEqual(reopened.prefix.messages.filter(message => message.role === 'user').map(message => message.text),
    [input, second[0].text]);
  assert.equal(reopened.prefix.messages.some(message => message.historyTranscriptBoundary), false);
  followup.push({ kind: 'do', tool: 'Run', callId: 'unconfirmed' });
  await assert.rejects(f.history.prepareContinuation(row.id, { refresh: true }), { code: 'HISTORY_UNRESOLVED_TOOLS' });
});

test('reopening a continued Runner chat keeps the original input after its source is frozen', async t => {
  const f = fixture(t), row = { ...f.row, path: '', adapterId: 'dsh' };
  const segments = require('../main/conversation/runtime-segments');
  const dialogue = [{ role: 'user', text: 'Create a harp\n' }, { role: 'assistant', text: 'Created' }];
  const followUp = [{ role: 'user', text: 'Change the color' }, { role: 'assistant', text: 'Updated' }];
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (method, { ref, since }) => {
    assert.equal(method, 'job.session');
    const events = (ref === row.id ? dialogue : followUp).map(({ role, text }, i) => ({
      seq: i + 1, kind: role === 'user' ? 'user' : 'say', text: text.trim(), done: true,
    }));
    return { ok: true, data: { ok: true, ref, seq: events.length, items: events.slice(since) } };
  });
  const [registered] = await f.history.register([row]);
  const checkpoint = (entry, messages) => f.store.saveConversationTranscript(row.id, messages, {
    expectedRevision: entry.replicaRevision, expectedCatalogRevision: entry.revision, expectedTransferId: '' });
  assert.equal(checkpoint(registered, dialogue).ok, true);
  const first = await f.history.prepareContinuation(row.id, { refresh: true });
  await segments.save(f.app, { version: 1, id: row.id, owner: segments.scope(f.identity()), cwd: row.cwd,
    originAdapter: 'dsh', prefix: first.prefix, historyRecovery: first.historyRecovery, deviceHistoryComplete: true,
    segments: [], active: { sessionId: 'next-segment', adapterId: 'dsh', started: true } });
  const second = await f.history.prepareContinuation(row.id, { refresh: true });
  assert.deepEqual(require('../main/conversation/conversation-transcript.cjs').conversationTranscriptMessages(second.prefix.messages),
    [...dialogue, ...followUp]);
  const current = f.store.get(row.id);
  assert.equal(checkpoint(current, second.prefix.messages).ok, true);
  assert.deepEqual(f.store.conversationTranscript(row.id), [...dialogue, ...followUp]);
});

test('assistant blocks joined in the displayed conversation match split native messages', () => {
  const { withTranscript } = require('../main/conversation/conversation-body.cjs');
  const snapshot = { messages: ['first', 'second', 'third'].map(text => ({ role: 'assistant', text })) };
  const data = { snapshot, coverage: { complete: true } };
  const dialogue = text => [{ role: 'assistant', text }, { role: 'assistant', text: 'third' }];
  assert.equal(withTranscript(data, dialogue('first\nsecond')), data);
  for (const changed of ['first\n\nsecond', 'fir\nstsecond', 'first second']) {
    assert.equal(withTranscript(data, dialogue(changed)).coverage.complete, false);
  }
});
