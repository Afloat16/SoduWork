'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { create: createHandle } = require('../main/pi-session/session-handle');
const { create: createHistory } = require('../main/conversation/shared-history.cjs');
const switchable = require('../main/agent-runtime/switchable-conversation');
const workspaces = require('../main/conversation/workspace-binding.cjs');
const deliveries = require('../main/conversation/delivery-workspace.cjs');
const historyState = require('../main/pi-session/history-state');
const { create: createStore } = require('../main/conversation/replica-store.cjs');
const { identity } = require('./helpers/platform-session-fixture.cjs');

function fixture(t, { bind = true, ephemeral = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-first-send-')));
  const cwd = path.join(root, 'project'), app = { getPath: () => root };
  fs.mkdirSync(cwd);
  let actor = identity();
  const deliveryWorkspace = deliveries.allocate(cwd);
  const ctx = { ref: 'chat-project', opts: { ephemeral, deliveryWorkspace },
    taskBinding: { taskIds: [], taskBindings: [] }, goal: {},
    shared: { _messageTitle: historyState.messageTitle, _presenceState: historyState.presenceState },
    piSession: { sessionId: 'project-session', sessionManager: { getSessionFile: () => '' } },
    prep: { model: {} }, acc: { state: { messages: [], tools: [] } },
    updatedAt: 100, turnQueue: { size: () => 0, active: () => null }, effectiveCwd: cwd, listeners: new Set(),
    _snapshot: () => ({ status: 'idle', messages: ctx.acc.state.messages, tools: [] }),
  };
  ctx.handle = createHandle(ctx);
  const handle = switchable.create({ raw: ctx.handle, options: { app, identity: actor, ref: ctx.ref } });
  const store = createStore(path.join(root, 'history.sqlite'));
  const session = { historyEntry: async () => ({ ok: false, notFound: true }),
    archivedConversation: async () => null, findBySessionId: () => null };
  const history = createHistory({ app, session, store, identityOf: () => actor });
  let binding = workspaces.capture(cwd);
  workspaces.write(app, handle.sessionId, binding, null);
  if (bind) binding = workspaces.bindDelivery(app, handle.sessionId, binding, deliveryWorkspace);
  handle.workspaceBinding = binding;
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, cwd, app, ctx, handle, store, history, deliveryWorkspace,
    switchActor(value) { actor = value; }, observe() { history.observe(handle, actor); } };
}

test('an unused project Pi has a durable delivery binding without a blank history entry', async t => {
  const f = fixture(t);
  assert.equal(f.handle.historyRow(), null);
  f.observe();
  await f.history.deliveryWorkspaceReady(f.handle);
  assert.equal(f.handle.historyRow(), null);
  assert.equal(f.store.get(f.handle.sessionId), null);
  assert.deepEqual((await f.history.page()).chats, []);
  const restored = await workspaces.resolve(f.app, f.handle.sessionId, f.cwd);
  assert.equal(restored.deliveryWorkspaceKey, f.deliveryWorkspace.key);
  assert.equal(deliveries.allocate(f.cwd, restored.deliveryWorkspaceKey).draftRoot, f.deliveryWorkspace.draftRoot);

  f.ctx.acc.state.messages.push({ role: 'user', text: 'First project request' });
  await f.history.capture(f.handle, identity());
  const row = f.store.get(f.handle.sessionId);
  assert.equal(row.id, f.handle.sessionId);
  assert.equal(row.cwd, f.cwd);
  assert.equal(row.title, 'First project request');
  assert.equal(row.deliveryWorkspaceKey, f.deliveryWorkspace.key);
});

test('an ephemeral project child still cannot become a history row after directory preparation', async t => {
  const f = fixture(t, { ephemeral: true });
  f.observe();
  await f.history.deliveryWorkspaceReady(f.handle);
  f.ctx.acc.state.messages.push({ role: 'user', text: 'Internal child input' });
  await f.history.capture(f.handle, identity());
  assert.equal(f.handle.historyRow(), null);
  assert.equal(f.store.get(f.handle.sessionId), null);
});

for (const mode of ['missing binding', 'different key', 'replaced directory']) {
  test('project preparation rejects ' + mode + ' before any history or dispatch', async t => {
    const f = fixture(t, { bind: mode !== 'missing binding' });
    if (mode === 'different key') f.handle.deliveryWorkspace = deliveries.allocate(f.cwd);
    if (mode === 'replaced directory') {
      fs.renameSync(f.cwd, f.cwd + '-old');
      fs.mkdirSync(f.cwd);
    }
    f.observe();
    await assert.rejects(f.history.deliveryWorkspaceReady(f.handle), /目录/);
    assert.equal(f.store.get(f.handle.sessionId), null);
    assert.deepEqual(f.ctx.acc.state.messages, []);
  });
}

for (const previous of [{ deleted: true }, { cached: true }, { historyProtection: 'account' },
  { deviceTransferId: 'previous-transfer' }, { deliveryWorkspaceKey: 'different-key' }]) {
  test('project preparation cannot replace a retained conversation: ' + JSON.stringify(previous), async t => {
    const f = fixture(t);
    f.store.register([{ id: f.handle.sessionId, cwd: f.cwd, adapterId: 'pi',
      creator: { account: 'one', hub: identity().hub },
      deliveryWorkspaceKey: f.deliveryWorkspace.key, ...previous }]);
    if (previous.deleted) f.store.lifecycle(f.handle.sessionId, 'delete', {});
    const before = f.store.get(f.handle.sessionId);
    f.observe();
    await assert.rejects(f.history.deliveryWorkspaceReady(f.handle), /目录/);
    assert.deepEqual(f.store.get(f.handle.sessionId), before);
  });
}

for (const change of ['account', 'Hub', 'binding', 'directory', 'namespace', 'close']) {
  test('project readiness discards a pending confirmation after a concurrent ' + change + ' change', async t => {
    const f = fixture(t), get = f.store.get;
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    let entered;
    const entering = new Promise(resolve => { entered = resolve; });
    t.mock.method(f.store, 'get', async (...args) => { entered(); await paused; return get(...args); });
    f.observe();
    await entering;
    if (change === 'account') f.switchActor(identity('two'));
    if (change === 'Hub') f.switchActor({ ...identity(), hub: 'https://other-fixture.invalid' });
    if (change === 'binding') {
      const binding = workspaces.read(f.app, f.handle.sessionId);
      workspaces.write(f.app, f.handle.sessionId, { ...binding, deliveryWorkspaceKey: deliveries.allocate(f.cwd).key }, binding);
    }
    if (change === 'directory') { fs.renameSync(f.cwd, f.cwd + '-old'); fs.mkdirSync(f.cwd); }
    if (change === 'namespace') {
      const sibling = path.join(f.root, 'sibling'); fs.mkdirSync(sibling);
      fs.symlinkSync(sibling, path.join(f.cwd, '.soduwork-drafts'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const closing = change === 'close' ? f.history.close() : null;
    release();
    await assert.rejects(f.history.deliveryWorkspaceReady(f.handle), /变化|切换|目录|链接|关闭/);
    if (closing) {
      await closing;
      const reopened = createStore(path.join(f.root, 'history.sqlite'));
      try { assert.equal(reopened.get(f.handle.sessionId), null); }
      finally { reopened.close(); }
    } else assert.equal(get(f.handle.sessionId), null);
  });
}

test('a real Pi first turn uses the prepared project namespace and creates history only after sending', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-first-send-sdk-')));
  const runtimeCleanups = [];
  let history;
  t.after(async () => {
    const errors = [];
    // Close SQLite, the SDK and its server before removing files locked on Windows.
    for (const cleanup of [() => history?.close(), ...[...runtimeCleanups].reverse(),
      () => fs.rmSync(root, { recursive: true, force: true })]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Project first-send fixture cleanup failed');
  });
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  const app = { getPath: () => root }, actor = identity(), deliveryWorkspace = deliveries.allocate(cwd);
  let binding = workspaces.capture(cwd);
  const { open } = require('./fixture/pi-skill-model.cjs');
  const { session: native, received } = await open({ after: cleanup => runtimeCleanups.push(cleanup) }, root,
    { cwd, ephemeral: false, identity: actor,
      deliveryWorkspace, workspaceBinding: binding, skillDirs: [] });
  workspaces.write(app, native.sessionId, binding, null);
  binding = workspaces.bindDelivery(app, native.sessionId, binding, deliveryWorkspace);
  const handle = switchable.create({ raw: native, options: { app, identity: actor, ref: native.ref } });
  handle.workspaceBinding = binding;
  const store = createStore(path.join(root, 'history.sqlite'));
  history = createHistory({ app, store, identityOf: () => actor,
    session: { archivedConversation: async () => null, historyEntry: async () => ({ ok: false, notFound: true }) } });
  assert.equal(handle.historyRow(), null);
  history.observe(handle, actor);
  await history.deliveryWorkspaceReady(handle);
  assert.equal(store.get(handle.sessionId), null);
  assert.equal(received.length, 0);
  const submitted = handle.submit('Hello project');
  assert.equal(submitted.accepted, true);
  const result = await submitted.completion;
  assert.equal(result.ok, true, result.reason);
  await history.capture(handle, actor);
  assert.equal(received.length, 1);
  const row = store.get(handle.sessionId);
  assert.equal(row.cwd, cwd);
  assert.equal(row.deliveryWorkspaceKey, deliveryWorkspace.key);
  assert.equal(row.title, 'Hello project');
});
