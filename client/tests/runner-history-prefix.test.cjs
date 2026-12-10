'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { create } = require('../main/conversation/device-history.cjs');
const segments = require('../main/conversation/runtime-segments');
const replicas = require('../main/conversation/replica-store.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-transcript-'));
  const app = { getPath: () => root };
  const id = 'first-run', logs = new Map([[id, [
    { seq: 1, kind: 'user', text: 'Keep my request' },
    { seq: 2, kind: 'say', text: 'Original', streamId: 'output', done: false },
    { seq: 3, kind: 'do', tool: 'write', callId: 'one', arguments: { body: 'old' } },
  ]]]);
  const runtime = { async rpc(method, { ref, since }) {
    assert.equal(method, 'job.session');
    const items = logs.get(ref);
    if (!items) return { ok: true, data: { ref, ok: false, code: 'NATIVE_HISTORY_MISSING', items: [] } };
    return { ok: true, data: { ref, seq: items.length, items: items.filter(event => event.seq > since).slice(0, 2) } };
  } };
  let store, history;
  function open() {
    store = replicas.create(path.join(root, 'history.sqlite'));
    history = create({ app, runtime, store, session: {}, resolve: key => store.get(key),
      register: rows => store.register(rows), guard: () => () => {}, authorize() {}, identityOf: () => ({}) });
  }
  open();
  store.register([{ id, adapterId: 'opencode', title: 'Fixture' }]);
  t.after(async () => { await history.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { app, id, logs, runtime, get store() { return store; }, get history() { return history; },
    async restart() { await history.close(); store.close(); open(); } };
}
test('ordinary Runner history replays per-turn badges from a pre-upgrade native checkpoint', async t => {
  const f = fixture(t), events = f.logs.get(f.id);
  events[0].plugins = [{ pluginId: 'demo', name: 'Demo', context: 'private' }];
  events.push({ seq: 4, kind: 'user', text: 'Clear plugins', plugins: [] });
  const before = await f.history.refresh(f.id);
  delete before.coverage.sources[0].journalDigest;
  delete before.coverage.sources[0].userBadgesVersion;
  delete before.snapshot.messages[0].plugins;
  assert.ok(f.store.saveDeviceHistory(f.id, { snapshot: before.snapshot, coverage: before.coverage },
    { expectedRevision: f.store.get(f.id).replicaRevision }).ok);
  await f.restart();
  const updated = await f.history.saved(f.id, { preferRecorded: true });
  assert.deepEqual(updated.snapshot.messages[0].plugins, [{ pluginId: 'demo', name: 'Demo', scopeLabel: '', version: '' }]);
  assert.equal(updated.snapshot.messages.at(-1).plugins?.length || 0, 0);
  assert.equal(updated.coverage.sources[0].userBadgesVersion, 1);
});
for (const legacy of [false, true]) test('Runner history preserves durable evidence on ' +
  (legacy ? 'upgrade from a cursor-only snapshot' : 'subsequent reads'), async t => {
  for (const change of ['truncation', 'replacement', 'longer rewrite', 'tool rewrite']) await t.test(change, async t => {
    const f = fixture(t), original = f.logs.get(f.id);
    const { snapshot, coverage } = await f.history.refresh(f.id);
    if (legacy) {
      const sources = coverage.sources.map(({ id, adapterId, revision }) => ({ id, adapterId, revision }));
      assert.ok(f.store.saveDeviceHistory(f.id, { snapshot, coverage: { ...coverage, sources } },
        { expectedRevision: f.store.get(f.id).replicaRevision }).ok);
    }
    await f.restart();
    const rewritten = structuredClone(original);
    if (change === 'truncation') rewritten.pop();
    else if (change === 'tool rewrite') rewritten[2].arguments.body = 'replacement';
    else {
      rewritten[0].text = 'Different request';
      if (change === 'longer rewrite') rewritten.push({ seq: 4, kind: 'say', text: 'Later answer' });
    }
    f.logs.set(f.id, rewritten);
    await assert.rejects(f.history.refresh(f.id), { code: 'NATIVE_HISTORY_DIVERGED' });
    f.logs.delete(f.id);
    await f.restart();
    const saved = await f.history.saved(f.id, { refresh: true });
    assert.equal(saved.nativeReadError.code, 'NATIVE_HISTORY_DIVERGED');
    assert.deepEqual(saved.snapshot, JSON.parse(JSON.stringify(snapshot)));
    await assert.rejects(f.history.prepareContinuation(f.id, { refresh: true }), { code: 'NATIVE_HISTORY_DIVERGED' });
    f.logs.set(f.id, [...original, { seq: 4, kind: 'say', streamId: 'output', text: ' ending', delta: true },
      { seq: 5, kind: 'out', callId: 'one', text: 'Verified output' }]);
    const continued = await f.history.prepareContinuation(f.id, { refresh: true });
    assert.equal(continued.prefix.messages[1].text, 'Original ending');
    assert.equal(continued.prefix.tools[0].result, 'Verified output');
    assert.match(f.store.deviceHistory(f.id).coverage.sources[0].journalDigest, /^[a-f0-9]{64}$/);
  });
});
test('Runner replay and recovery retain the original runtime for each turn', async t => {
  const f = fixture(t);
  const parts = [{ sessionId: f.id, adapterId: 'opencode' }, { sessionId: 'second', adapterId: 'codex-harness' }];
  for (const part of parts) f.logs.set(part.sessionId, [
    { seq: 1, kind: 'user', text: 'Request' }, { seq: 2, kind: 'say', text: 'Reply' },
    { seq: 3, kind: 'do', tool: 'read', callId: 'one' }, { seq: 4, kind: 'out', callId: 'one', text: 'Result' },
  ]);
  await segments.save(f.app, { id: f.id, version: 1, segments: [parts[0]], active: parts[1] });
  const saved = await f.history.refresh(f.id);
  function check(snapshot) {
    assert.deepEqual(snapshot.messages.map(row => row.sourceAgent?.agentId),
      [undefined, 'opencode', undefined, 'codex-harness']);
    assert.deepEqual(snapshot.tools.map(row => row.sourceAgent?.agentId), ['opencode', 'codex-harness']);
  }
  check(saved.snapshot);
  assert.deepEqual(f.store.get(f.id).usedHarnesses, ['opencode', 'codex-harness']);
  // Simulate an older saved copy after its native journals are gone.
  for (const item of [...saved.snapshot.messages, ...saved.snapshot.tools]) delete item.sourceAgent;
  f.store.saveDeviceHistory(f.id, { snapshot: saved.snapshot, coverage: saved.coverage },
    { expectedRevision: f.store.get(f.id).replicaRevision });
  f.logs.clear(); await f.restart();
  check((await f.history.prepareContinuation(f.id, { refresh: true })).prefix);
  const prefix = saved.snapshot;
  prefix.messages.push({ role: 'assistant', text: 'Unknown author' });
  await segments.save(f.app, { id: f.id, version: 1, originAdapter: 'opencode', prefix,
    segments: parts, active: { sessionId: 'unused', adapterId: 'kimi' } });
  const record = segments.read(f.app, f.id);
  assert.deepEqual(segments.row(record).usedHarnesses, ['opencode', 'codex-harness']);
  assert.equal(record.prefix.messages.at(-1).sourceAgent, undefined);
});

test('loss of a runtime-switch manifest preserves all previously verified Runner segments', async t => {
  const f = fixture(t);
  f.logs.set('next-run', [{ seq: 1, kind: 'user', text: 'Second segment' }]);
  const manifest = { id: f.id, version: 1, segments: [{ sessionId: f.id, adapterId: 'opencode' }],
    active: { sessionId: 'next-run', adapterId: 'kimi' } };
  await segments.save(f.app, manifest);
  const before = await f.history.refresh(f.id);
  await segments.remove(f.app, f.id);
  await assert.rejects(f.history.refresh(f.id), { code: 'NATIVE_HISTORY_DIVERGED' });
  assert.deepEqual(f.store.deviceHistory(f.id).snapshot, JSON.parse(JSON.stringify(before.snapshot)));
  await segments.save(f.app, manifest);
  assert.equal((await f.history.refresh(f.id)).snapshot.messages.at(-1).text, 'Second segment');
});
test('a changing page boundary, queue placeholder or unrelated ref cannot replace a stable Runner transcript', async t => {
  const f = fixture(t), original = f.logs.get(f.id);
  const before = await f.history.refresh(f.id), rpc = f.runtime.rpc;
  f.logs.set(f.id, [{ ...original[0], text: 'Inconsistent page' }, ...original.slice(1),
    ...[4, 5, 6].map(seq => ({ seq, kind: 'say', text: 'Append' }))]);
  f.runtime.rpc = async (method, args) => {
    const result = await rpc(method, args);
    if (args.since === 4) result.data.seq++;
    return result;
  };
  await assert.rejects(f.history.refresh(f.id), { code: 'NATIVE_HISTORY_CHANGED' });
  for (const data of [{ ref: f.id, seq: 0, items: [], admissionKey: 'waiting' },
    { ref: 'other', seq: 3, items: original }]) {
    f.runtime.rpc = async () => ({ ok: true, data });
    await assert.rejects(f.history.refresh(f.id), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
  }
  assert.equal(f.store.deviceHistory(f.id).digest, before.digest);
  f.runtime.rpc = rpc;
  f.logs.set(f.id, original.map(event => Object.fromEntries(Object.entries(event).reverse())));
  assert.equal((await f.history.refresh(f.id)).coverage.sources[0].journalDigest, before.coverage.sources[0].journalDigest);
});

test('a busy Runner remains readable across restart and can continue only after its terminal receipt', async t => {
  const f = fixture(t), rpc = f.runtime.rpc;
  f.logs.set(f.id, [{ seq: 1, kind: 'user', text: 'Already admitted' },
    { seq: 2, kind: 'say', text: 'Work in progress', done: false }]);
  let state = { status: 'running', canStop: true, eventDestination: 'local', deviceTransfer: { quiescent: false } };
  f.runtime.rpc = async (...args) => {
    const result = await rpc(...args);
    if (result.data.ok !== false) Object.assign(result.data, state);
    return result;
  };
  const prepare = () => f.history.prepareContinuation(f.id, { refresh: true });
  const preview = () => f.history.saved(f.id, { continuationPreview: true, preferRecorded: true });
  await assert.rejects(prepare(), { code: 'RUNNER_HISTORY_BUSY' });
  assert.equal((await preview()).snapshot.messages[1].blocks[0].text, 'Work in progress');
  await assert.rejects(f.history.exportPortable(f.id), /无法核验/);
  await f.restart();
  const original = f.logs.get(f.id);
  f.logs.delete(f.id);
  await assert.rejects(prepare(), { code: 'RUNNER_HISTORY_BUSY' });
  f.logs.set(f.id, original);
  state = { status: 'unknown' };
  await assert.rejects(prepare(), { code: 'RUNNER_HISTORY_BUSY' });
  state = { status: 'done', eventDestination: 'local', deviceTransfer: { quiescent: false } };
  await assert.rejects(prepare(), { code: 'RUNNER_HISTORY_BUSY' });
  state.deviceTransfer.quiescent = true;
  original.push({ seq: 3, kind: 'say', text: 'Work complete', done: true });
  assert.equal((await preview()).nativeReadError, undefined);
  assert.equal((await prepare()).prefix.messages.at(-1).text, 'Work complete');
  assert.equal((await f.history.exportPortable(f.id)).coverage.complete, true);
  assert.equal(f.store.deviceHistory(f.id).localBusyRunnerIds, undefined);
});

test('a newly queued follow-up keeps the settled checkpoint fenced if the native archive then disappears', async t => {
  const f = fixture(t), rpc = f.runtime.rpc;
  f.logs.get(f.id).push({ seq: 4, kind: 'out', callId: 'one', text: 'Verified output' });
  const old = await f.history.refresh(f.id);
  f.runtime.rpc = async () => ({ ok: true, data: { ok: true, status: 'queued', items: [],
    admissionKey: 'comment:next', seq: 0, canStop: true } });
  const prepare = () => f.history.prepareContinuation(f.id, { refresh: true });
  await assert.rejects(prepare(), { code: 'RUNNER_HISTORY_BUSY' });
  await f.restart(); f.logs.clear(); f.runtime.rpc = rpc;
  await assert.rejects(prepare(), { code: 'RUNNER_HISTORY_BUSY' });
  assert.deepEqual(f.store.deviceHistory(f.id).snapshot, JSON.parse(JSON.stringify(old.snapshot)));
});
