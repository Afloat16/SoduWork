'use strict';

// Use the real IPC, native missing-history probe, cloud replay and SQLite
// cache. Only the Hub and the empty Pi archive are fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const { createPiSessionBridge } = require('../main/agent-runtime/pi-session-bridge');
const locale = require('../main/native-locale.cjs');

async function fixture(t, { sync = true, modern = true, cachedTaskId = 'cloud-task', rejectHide = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-delete-'));
  const app = { getPath: () => root }, frame = {};
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false,
    getURL: () => pathToFileURL(path.resolve(__dirname, '../index.html')).href } };
  const previous = locale.getLocale();
  locale.setLocale('zh-CN');
  let actor = identity(), hidden = false, running = false, requestCount = 0;
  const identityOf = () => actor;
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', identityOf);
  const source = { sessionId: 'mobile:cloud-original', adapterId: 'pi', entryKind: 'cloud' };
  const row = { id: '00000000-0000-0000-0000-000000000001', title: 'Synced chat',
    createdAt: '2026-10-30T00:00:00Z',
    receipt: { source, transferId: '00000000-0000-0000-0000-000000000002', taskId: 'cloud-task',
      phase: 'committed', ref: 'cloud-run', target: { runnerId: 'runner', agentId: 'pi' } },
    execution: { ref: 'cloud-run', status: 'done', engine: 'pi', updatedAt: '2026-10-30T01:00:00Z' } };
  const request = async (who, route, options) => {
    const url = new URL(route, 'https://fixture.invalid');
    const capabilities = modern ? { supportsHistoryHide: true } : {};
    if (url.pathname === '/cloud-conversations') {
      return { ...capabilities, ok: true, chats: hidden ? [] : [{ ...source, title: row.title,
        ...(modern ? { handoffId: row.id } : {}),
        ownerClientId: 'other-device', taskId: row.receipt.taskId, ref: row.execution.ref,
        state: 'done', workflow: false, phase: 'committed' }] };
    }
    if (url.pathname === '/cloud-conversations/issue-executions') return { ok: true, chats: [] };
    if (url.pathname === '/cloud-execution-sync') {
      return { mode: 'reconcile', items: [{ ...row, hidden }], hasMore: false };
    }
    if (url.pathname === '/cloud-execution-sync/' + row.id || url.pathname === '/tasks/cloud-task/ai-session') {
      if (modern && !sync) assert.equal(url.pathname, '/cloud-execution-sync/' + row.id);
      const page = { ok: true, ref: row.execution.ref, taskId: row.receipt.taskId, status: running ? 'running' : 'done',
        last: 2, seq: 2, persistedThrough: 2, hasMore: false, items: [
          { seq: 1, kind: 'user', text: 'Synthetic question' }, { seq: 2, kind: 'say', text: 'Synthetic reply' },
        ].filter(item => item.seq > Number(url.searchParams.get('since'))) };
      return url.pathname.endsWith('/ai-session') ? page :
        { ...capabilities, ok: true, conversation: row, page, messages: [], approvals: [], attachments: [] };
    }
    assert.equal(url.pathname, '/cloud-conversations/cloud-task/hide');
    assert.equal(options?.method, 'POST');
    assert.equal(JSON.parse(options.body).ref, row.execution.ref);
    assert.equal(modern, true);
    requestCount++;
    if (rejectHide) return { ok: true, hidden: true, taskId: 'different-task' };
    hidden = true;
    return { ok: true, taskId: row.receipt.taskId, hidden };
  };
  const session = createPiSessionBridge({ app, runnerAdapters: [], sessionModule: {
    historyEntry: async () => ({ ok: false, notFound: true }),
    history: async () => ({ ok: true, chats: [] }),
    probe: async () => ({ ok: true }), open: async () => assert.fail('Must not start a runtime'),
    archiveRoot: () => path.join(root, 'pi-agent'), archiveState: require('../main/pi-session/archive-state'),
  } });
  const accountHistory = require('../main/conversation/account-sync').create({ app, identityOf, legacyOnly: true });
  let cloud, sharedHistory;
  async function start() {
    cloud = require('../main/conversation/cloud-handoff').create({ app, request, identityOf, remoteDirectory: true });
    session.setExternalHistory(cloud);
    sharedHistory = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf });
    session.setReplicaHistory(sharedHistory);
  }
  async function close() {
    await cloud.synchronization.close();
    await sharedHistory.close();
  }
  await start();
  t.after(async () => {
    locale.setLocale(previous);
    await session.dispose();
    await close();
    await accountHistory.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6 });
  });
  if (sync) assert.equal((await cloud.synchronization.tick()).ok, true);
  const [original] = (await cloud.history()).chats;
  if (sync) assert.match(original.id, /^cloud-sync-/);
  else assert.equal(original.id, source.sessionId);
  await sharedHistory.capture({ historyRow: () => ({ ...original, taskId: cachedTaskId }), snapshot: () => ({
    messages: [{ role: 'assistant', text: 'Synthetic reply' }],
  }) }, actor);
  const [copy] = (await sharedHistory.page()).chats;
  assert.equal(copy.displayCloudSourceId, original.id);
  const handlers = new Map(), events = [];
  require('../main/pi-session/history-ipc').install({ app, session, sharedHistory, cloudHistory: cloud, accountHistory,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false,
      webContents: { send: (_, value) => events.push(value) } }] } });
  return {
    original, copy, events, session, alias: source.sessionId,
    remove: (id, options) => handlers.get('pi-session-history-delete')(event, id, options),
    async open() { return session.attachView(await cloud.reopen(original.id, 'cloud-view')); },
    async restart() {
      await close();
      await start();
      return [...(await cloud.history()).chats, ...(await sharedHistory.page()).chats];
    },
    get requestCount() { return requestCount; },
    get cache() { return sharedHistory.store.get(copy.id); },
    set running(value) { running = value; },
    switchUser() { actor = identity('two'); },
  };
}

for (const mode of ['unopened', 'open', 'closed', 'alias', 'legacy', 'directory']) {
  test('cloud deletion survives a restart with its automatic SQLite cache: ' + mode, async t => {
    const f = await fixture(t, { sync: mode !== 'directory', modern: mode !== 'legacy' });
    if (mode === 'open' || mode === 'closed') {
      const view = await f.open();
      assert.equal(view.snapshot().messages.length, 2);
      if (mode === 'closed') await view.close();
    }
    const id = mode === 'alias' ? f.alias : f.original.id;
    const confirm = await f.remove(id);
    assert.equal(confirm.needsConfirm, true, confirm.reason);
    assert.equal(confirm.missingContent, false);
    assert.match(confirm.confirm.detail, /当前账号.*旧版服务仅在本机隐藏/);
    assert.equal(f.requestCount, 0);
    assert.equal((await f.cache).deleted, false);
    const result = await f.remove(id, { confirmed: true });
    assert.equal(result.ok, true, result.reason);
    assert.equal(f.requestCount, mode === 'legacy' ? 0 : 1);
    assert.ok(result.aliasIds.includes(f.copy.id));
    assert.equal(f.events.at(-1).presence.deleted, true);
    assert.equal((await f.cache).deleted, true);
    assert.deepEqual(await f.restart(), []);
  });
}

test('deleting only an offline copy leaves the original cloud conversation visible', async t => {
  const f = await fixture(t);
  const confirm = await f.remove(f.copy.id);
  assert.match(confirm.confirm.detail, /不删除云端原会话/);
  const result = await f.remove(f.copy.id, { confirmed: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(f.requestCount, 0);
  assert.deepEqual((await f.restart()).map(row => row.id), [f.original.id]);
});

test('deleting a cloud chat does not remove a copy with a different task ID', async t => {
  const f = await fixture(t, { cachedTaskId: 'unrelated' });
  assert.equal((await f.remove(f.original.id)).needsConfirm, true);
  const result = await f.remove(f.original.id, { confirmed: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.aliasIds.includes(f.copy.id), false);
  assert.equal((await f.cache).deleted, false);
});

test('an unrelated Hub acknowledgement keeps the cache and the original available for retry', async t => {
  const f = await fixture(t, { rejectHide: true });
  assert.equal((await f.remove(f.original.id)).needsConfirm, true);
  const result = await f.remove(f.original.id, { confirmed: true });
  assert.equal(result.ok, false);
  assert.equal(f.requestCount, 1);
  assert.equal(f.events.length, 0);
  assert.equal((await f.cache).deleted, false);
  assert.deepEqual((await f.restart()).map(row => row.id), [f.original.id, f.copy.id]);
});

test('a stale missing-content confirmation or a running cloud turn cannot delete the chat', async t => {
  const f = await fixture(t);
  assert.equal((await f.remove(f.original.id, { confirmed: true, missingOnly: true })).ok, false);
  assert.equal((await f.remove(f.original.id)).needsConfirm, true);
  f.running = true;
  assert.equal((await f.remove(f.original.id, { confirmed: true })).ok, false);
  assert.equal((await f.cache).deleted, false);
  assert.equal(f.requestCount, 0);
  assert.equal(f.events.length, 0);
});

test('a different account cannot delete an earlier cloud receipt', async t => {
  const f = await fixture(t);
  assert.equal((await f.remove(f.original.id)).needsConfirm, true);
  f.switchUser();
  assert.equal((await f.remove(f.original.id, { confirmed: true })).ok, false);
  assert.equal((await f.cache).deleted, false);
  assert.equal(f.requestCount, 0);
});

test('a directory-only cloud row cannot be deleted through a cache fallback on an old Hub', async t => {
  const f = await fixture(t, { sync: false, modern: false });
  assert.equal((await f.remove(f.original.id)).ok, false);
  assert.equal((await f.remove(f.original.id, { confirmed: true })).ok, false);
  assert.equal((await f.cache).deleted, false);
  assert.equal(f.events.length, 0);
});
