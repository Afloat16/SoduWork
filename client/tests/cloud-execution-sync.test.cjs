'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { create } = require('../main/conversation/cloud-handoff');
const durable = require('../main/verified-file-replace.cjs');

for (const damaged of ['cursor', 'pages', 'generation']) test('malformed checkpoint ' + damaged + ' is archived before replay from zero', async t => {
  const f = await fixture(t), cloud = f.controller();
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const id = (await cloud.history()).chats[0].id;
  const file = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(id).digest('hex') + '.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  record.syncState[damaged] = { cursor: 99999, pages: {}, generation: '../invalid' }[damaged];
  const original = structuredClone(record.syncState);
  await fs.writeFile(file, JSON.stringify(record));
  f.calls.length = 0;
  const restarted = f.controller();
  assert.equal((await restarted.synchronization.tick()).ok, true);
  const updated = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(updated.syncState.cursor, 2);
  const archive = path.join(f.root, 'cloud-execution-sync', require('../main/conversation/cloud-execution-sync').scope(identity()),
    crypto.createHash('sha256').update(f.rows[0].id + '\0' + record.ref).digest('hex'), updated.syncState.generation);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(archive, 'previous-state.json'), 'utf8')), original);
  const requests = f.calls.filter(call => call.route.startsWith('/cloud-execution-sync/'));
  assert.ok(requests.length);
  assert.ok(requests.every(call => /since=0&/.test(call.route)));
  const view = await restarted.reopen(id, 'checkpoint-recovery'); f.views.push(view);
  assert.equal(view.snapshot().messages.filter(row => row.role === 'assistant').length, 1);
  assert.equal(f.calls.some(call => /ai-dispatch|ai-say|ai-stop|submit|review/.test(call.route)), false);
});

for (const damaged of ['raw-page', 'base-view']) test('damaged ' + damaged + ' recovers without executing and retains original bytes', async t => {
  const f = await fixture(t), cloud = f.controller();
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const id = (await cloud.history()).chats[0].id;
  const receiptFile = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(id).digest('hex') + '.json');
  const original = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  const owner = require('../main/conversation/cloud-execution-sync').scope(identity());
  const pages = path.join(f.root, 'cloud-execution-sync', owner,
    crypto.createHash('sha256').update(f.rows[0].id + '\0' + original.ref).digest('hex'));
  const corrupted = damaged === 'raw-page' ? path.join(pages, original.syncState.pages[0])
    : path.join(f.root, 'conversation-handoffs', original.transferId + '.view.json');
  await fs.writeFile(corrupted, '{interrupted-original');
  const restarted = f.controller();
  if (damaged === 'raw-page') {
    f.intercept((_who, route) => {
      if (!route.startsWith('/cloud-execution-sync/')) return;
      const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
      return { conversation: f.rows[0], page: { ref: original.ref, status: 'done', last: 3, persistedThrough: 3,
        hasMore: false, items: [ { seq: 1, kind: 'user', text: 'Work while closed' },
          { seq: 2, kind: 'say', text: 'Finished remotely' }, { seq: 3, kind: 'say', text: 'Continued remotely' } ].filter(row => row.seq > since) } };
    });
    assert.equal((await restarted.synchronization.tick()).ok, true);
    assert.equal(await fs.readFile(corrupted, 'utf8'), '{interrupted-original');
  }
  const view = await restarted.reopen(id, 'recovered'); f.views.push(view);
  const record = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  assert.ok(record.syncState.generation);
  assert.ok((await fs.stat(path.join(pages, record.syncState.generation, 'previous-state.json'))).isFile());
  if (damaged === 'base-view') {
    assert.equal(await fs.readFile(path.join(pages, record.syncState.generation, 'original-view.json'), 'utf8'), '{interrupted-original');
    assert.equal(record.syncRecovery.historyGap, true);
    assert.ok(view.snapshot().cloudHandoff.historyGap);
  } else {
    assert.equal(record.syncState.cursor, 3);
    assert.equal(view.snapshot().messages.flatMap(row => row.blocks || []).filter(block => block.text === 'Finished remotely').length, 1);
  }
  assert.equal(f.calls.some(call => /ai-dispatch|ai-say|ai-stop|submit|review/.test(call.route)), false);
});
const identity = (uid = 'alice', device = 'one', hub = 'https://hub.invalid') => ({ hub, clientId: device,
  session: Buffer.from(JSON.stringify({ typ: 'device', uid, cid: device, iat: 1, exp: 9999999999 })).toString('base64url') + '.' + 'a'.repeat(64) });
function remote(index = 1) {
  const id = String(index).padStart(36, '0'), request = crypto.randomUUID();
  return { id, title: 'Cloud ' + index, createdAt: '2026-10-30T00:00:00Z', receipt: {
    transferId: request, taskId: 'task-' + index, phase: 'committed', ref: 'ref-' + index,
    source: { sessionId: 'cloud-' + request, adapterId: 'pi', entryKind: 'cloud' }, target: { runnerId: 'cloud', agentId: 'pi' } },
    execution: { ref: 'ref-' + index, status: 'done', engine: 'pi', updatedAt: '2026-10-30T01:00:00Z' } };
}
async function fixture(t, rows = [remote()]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-sync-'));
  const app = { getPath: () => root }, controllers = [], views = [], calls = [];
  let actor = identity(), intercept = null;
  const request = async (who, route, options) => {
    calls.push({ who, route });
    if (intercept) { const result = await intercept(who, route, options); if (result !== undefined) return result; }
    const url = new URL(route, 'https://fixture.invalid');
    if (url.pathname === '/cloud-execution-sync') {
      const after = url.searchParams.get('after') || '', limit = Number(url.searchParams.get('limit'));
      const all = rows.filter(row => row.id > after).sort((a, b) => a.id.localeCompare(b.id));
      const items = all.slice(0, limit), more = all.length > limit;
      return { mode: 'reconcile', items, hasMore: more, next: more ? items.at(-1).id : '' };
    }
    if (url.pathname.startsWith('/cloud-execution-sync/')) {
      const row = rows.find(row => row.id === url.pathname.split('/').at(-1)), since = Number(url.searchParams.get('since'));
      assert.ok(row);
      return { conversation: row, page: { ok: true, ref: row.execution.ref, status: 'done',
        last: 2, seq: 2, persistedThrough: 2, hasMore: false, items: [
          { seq: 1, kind: 'user', text: 'Work while closed' }, { seq: 2, kind: 'say', text: 'Finished remotely' },
        ].filter(item => item.seq > since) }, attachments: [],
        messages: row.messages || [],
        approvals: [{ id: 'approval', taskId: row.receipt.taskId, status: 'pending', action: 'review' }] };
    }
    if (route.includes('/ai-session')) return { ref: 'ref-1', status: 'done', last: 2, items: [] };
    if (route.endsWith('/ai-status')) return { status: 'done' };
    if (route.endsWith('/attachments')) return [];
    assert.fail('Unexpected mutation/request: ' + route);
  };
  function controller(options = {}) { const value = create({ ...options, app, identityOf: () => actor, request }); controllers.push(value); return value; }
  t.after(async () => {
    views.forEach(view => view.close());
    await Promise.all(controllers.map(value => value.synchronization.close()));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  return { root, app, rows, calls, views, controller, actor: value => { actor = value; },
    intercept: value => { intercept = value; } };
}

test('a synced computer run stays on that computer after receipt replay and reopening', async t => {
  const row = remote();
  row.receipt.target = { runnerKind: 'work-computer', runnerId: 'pc', runnerName: 'Office PC', agentId: 'pi' };
  const f = await fixture(t, [row]), cloud = f.controller();
  const updates = [];
  cloud.onSynchronized(update => updates.push(update));
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const restarted = f.controller();
  const [entry] = (await restarted.history()).chats;
  const view = await restarted.reopen(entry.id, 'pc-view');
  f.views.push(view);
  assert.ok(updates.length);
  for (const item of [updates.at(-1), entry, view.historyRow()]) {
    assert.equal(item.location, 'work-computer');
    assert.equal(item.locationMode, 'remote');
    assert.equal(item.workspaceLabel, 'Office PC');
    assert.equal(item.cwd, '');
  }
});

async function queueFixture(t, metadata = {}) {
  const row = remote();
  row.execution = { ...row.execution, status: 'queued', ...metadata };
  const f = await fixture(t, [row]);
  const page = () => ({ ...row.execution, ok: true, last: 0, seq: 0,
    persistedThrough: 0, hasMore: false, items: [] });
  f.intercept((_who, route) => {
    if (route.startsWith('/cloud-execution-sync/')) return { conversation: row,
      page: page(), messages: [], approvals: [], attachments: [] };
    if (route.includes('/ai-session')) return page();
  });
  const cloud = f.controller({ interval: 10 });
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const id = (await cloud.history()).chats[0].id;
  const view = await cloud.reopen(id, 'queued-cloud-view');
  f.views.push(view);
  return { ...f, row, cloud, view };
}

async function statusRenderer() {
  const module = { exports: {} };
  require('node:vm').runInNewContext(await fs.readFile(
    path.join(__dirname, '../components/panels/panels-chat-status.js'), 'utf8'),
  { module, window: {} });
  return module.exports;
}

async function observedState(view, state) {
  // The active view has its own production poll; a directory scan is not
  // an acknowledgment that this poll has received the new snapshot.
  for (let attempt = 0; attempt < 400; attempt++) {
    const snapshot = view.snapshot();
    if (snapshot.status === state) return snapshot;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('The active cloud view did not receive ' + state);
}

for (const metadata of [{}, { queued: true, queuePosition: 3, queueClass: 'task' }])
  test('queued cloud mirrors retain waiting state and optional position without claiming execution ' +
    (metadata.queuePosition ? 'with diagnostics' : 'from a legacy reply'), async t => {
    const f = await queueFixture(t, metadata), status = await statusRenderer();
    const snapshot = f.view.snapshot();
    assert.equal(snapshot.status, 'queued');
    assert.equal(snapshot.execution.running, false);
    assert.equal(snapshot.execution.queuePosition || 0, metadata.queuePosition || 0);
    assert.equal(status.runtimeBusy(snapshot), true, 'Queued work remains occupied');
    assert.equal(snapshot.deliveryPending, true);
    const label = status.work(snapshot);
    assert.equal(label, metadata.queuePosition ? '排队中 · 第 3 项' : '排队中');
    const metrics = status.createThinking(() => ({ snap: snapshot })).metricsHtml(true);
    assert.match(metrics, /data-thinking-label>排队中</);
    assert.doesNotMatch(metrics, /处理中|tokens/);
    assert.equal(f.calls.some(call => /ai-dispatch|ai-say|ai-stop/.test(call.route)), false);
  });

test('queue receipt warnings and stale timing clear when the same cloud execution starts or finishes', async t => {
  let now = Date.UTC(2026, 9, 30, 1, 2);
  t.mock.method(Date, 'now', () => now);
  const start = now - 120000;
  const f = await queueFixture(t, { queuePosition: 3, queueClass: 'task', round: 2,
    queueLeaseStatus: 'unconfirmed', queueLeaseReason: 'no_runner_ack',
    startedAt: new Date(start).toISOString(), finishedAt: new Date(start + 65000).toISOString() });
  let snapshot = f.view.snapshot();
  assert.equal(snapshot.status, 'queued');
  assert.equal(snapshot.execution.queueLeaseStatus, 'unconfirmed');
  assert.equal(snapshot.execution.queueLeaseReason, 'no_runner_ack');
  assert.match(snapshot.statusText, /排队回执尚未确认/);
  assert.equal(snapshot.execution.elapsedMs, null, 'An older start does not charge queue wait as execution');
  assert.equal(snapshot.execution.startedAt, 0);

  f.row.execution = { ...f.row.execution, status: 'running', startedAt: new Date(now - 14000).toISOString(),
    finishedAt: '', queuePosition: 0 };
  assert.equal((await f.cloud.synchronization.tick()).ok, true);
  snapshot = await observedState(f.view, 'streaming');
  assert.equal(snapshot.status, 'streaming');
  assert.equal(snapshot.execution.running, true);
  assert.equal(snapshot.execution.elapsedMs, 14000);
  assert.equal(snapshot.statusText, '', 'Stale queue metadata cannot retain its warning during execution');
  assert.equal(snapshot.execution.queueLeaseStatus, undefined);

  now += 51000;
  f.row.execution = { ...f.row.execution, status: 'done', finishedAt: new Date(now).toISOString() };
  assert.equal((await f.cloud.synchronization.tick()).ok, true);
  await observedState(f.view, 'idle');
  now += 3600000;
  snapshot = f.view.snapshot();
  assert.equal(snapshot.status, 'idle');
  assert.equal(snapshot.execution.running, false);
  assert.equal(snapshot.execution.elapsedMs, 65000);
  assert.equal(snapshot.execution.queueLeaseReason, undefined);
  assert.equal(f.calls.some(call => /ai-dispatch|ai-say|ai-stop/.test(call.route)), false);
});

test('a private title comes from the existing cloud page and survives later directory refreshes', async t => {
  const row = { ...remote(), title: '云端会话', titleFromContent: true };
  const f = await fixture(t, [row]), cloud = f.controller();
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal((await cloud.history()).chats[0].title, 'Work while closed');
  assert.equal(f.calls.filter(call => call.route.startsWith('/cloud-execution-sync/')).length, 1);
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal((await cloud.history()).chats[0].title, 'Work while closed');
  assert.ok(f.calls.every(call => call.route.startsWith('/cloud-execution-sync')));
});

for (const [label, flag] of [['云端会话', undefined], ['Cloud conversation', false]]) {
  test('cold upgrade repairs a cached ' + label + ' receipt with provenance ' + flag, async t => {
    const row = { ...remote(), title: label }, f = await fixture(t, [row]);
    const events = [{ seq: 1, kind: 'say', text: 'Ready' },
      { seq: 2, kind: 'user', text: 'Original question' }];
    f.intercept((_who, route) => {
      if (!route.startsWith('/cloud-execution-sync/')) return;
      const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
      const items = events.filter(item => item.seq > since).slice(0, 1), last = items[0]?.seq || since;
      return { conversation: row, page: { ref: row.execution.ref, status: 'done', last, persistedThrough: events.length,
        hasMore: last < events.length, items } };
    });
    const legacy = f.controller();
    assert.equal((await legacy.synchronization.tick()).ok, true);
    const [original] = (await legacy.history()).chats;
    const file = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(original.id).digest('hex') + '.json');
    const record = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(record.syncState.pages, ['0-1.json', '1-2.json']);
    record.titleFromContent = flag;
    delete record.firstUserTitleRead;
    await fs.writeFile(file, JSON.stringify(record));
    const labels = require('../main/conversation/titles');
    labels.save(f.app, original.id, '云端会话');
    Object.assign(row, { title: '云端会话', titleFromContent: true });
    events.push({ seq: 3, kind: 'user', text: 'Later question' });
    const restarted = f.controller(), pushed = [];
    restarted.onSynchronized(presence => pushed.push(presence));
    f.calls.length = 0;
    assert.equal((await restarted.synchronization.tick()).ok, true);
    const [repaired] = (await restarted.history()).chats;
    assert.equal(repaired.title, 'Original question');
    assert.equal(repaired.titleFromContent, false);
    assert.equal(pushed.at(-1).title, repaired.title);
    assert.equal(pushed.at(-1).titleFromContent, false);
    assert.equal(labels.decorate(f.app, repaired).customTitle, '云端会话');
    const detail = f.calls.filter(call => call.route.startsWith('/cloud-execution-sync/'));
    assert.equal(detail.length, 1);
    assert.match(detail[0].route, /since=2&/);
    assert.equal((await f.controller().history()).chats[0].title, repaired.title);
  });
}

test('cloud page titles follow numeric transcript order and preserve unnumbered legacy order', () => {
  const { pageTitle } = require('../main/conversation/cloud-title.cjs');
  const record = { title: '云端会话', titleFromContent: true };
  const items = [{ kind: 'user', seq: '10', text: 'Later prompt' }, { kind: 'user', seq: '2', text: 'First prompt' }];
  assert.equal(pageTitle(record, items).title, 'First prompt');
  assert.deepEqual(items.map(item => item.seq), ['10', '2']);
  const legacy = items.map(item => ({ kind: item.kind, text: item.text }));
  assert.equal(pageTitle(record, legacy).title, 'Later prompt');
});

test('a literal directory label or an attachment-only first turn never takes a later question as its title', async t => {
  for (const first of ['云端会话', '']) {
    const row = { ...remote(), title: '云端会话', titleFromContent: true };
    const f = await fixture(t, [row]);
    f.intercept((_who, route) => {
      if (!route.startsWith('/cloud-execution-sync/')) return;
      const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
      const items = [{ seq: 1, kind: 'user', text: first }, { seq: 2, kind: 'user', text: 'Later question' }]
        .filter(item => item.seq > since).slice(0, 1);
      const last = items[0]?.seq || since;
      return { conversation: row, page: { ref: row.execution.ref, status: 'done', last, persistedThrough: 2,
        hasMore: last < 2, items } };
    });
    for (const cloud of [f.controller(), f.controller()]) {
      assert.equal((await cloud.synchronization.tick()).ok, true);
      const [saved] = (await cloud.history()).chats;
      assert.equal(saved.title, '云端会话');
      assert.equal(saved.titleFromContent, !first);
    }
  }
});

test('cold start discovers, persists and reopens cloud work without opening a view or starting a local runtime', async t => {
  const f = await fixture(t), cloud = f.controller();
  assert.equal((await cloud.history()).chats.length, 0);
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const history = await cloud.history();
  assert.equal(history.chats.length, 1); assert.equal(history.chats[0].needsAttention, true);
  const restarted = f.controller(), view = await restarted.reopen(history.chats[0].id, 'reopened'); f.views.push(view);
  assert.equal(view.snapshot().messages.filter(item => item.role === 'assistant').length, 1);
  assert.equal(view.snapshot().cloudApprovals[0].id, 'approval');
  assert.equal(view.passiveCloudView, true);
  view.close();
  assert.equal(f.calls.some(item => /ai-stop|ai-dispatch|ai-say/.test(item.route)), false);
});

test('directory-first sync owns a durable receipt and never republishes a hidden cloud chat', async t => {
  const f = await fixture(t), row = f.rows[0], alias = 'mobile:replayed';
  row.receipt.source.sessionId = alias;
  f.intercept((_who, route) => {
    if (route.startsWith('/cloud-conversations?')) return { chats: [{
      sessionId: alias, title: row.title, taskId: row.receipt.taskId, ref: row.execution.ref,
    }] };
    if (route.includes('since=2147483647')) return { ok: true, conversation: row,
      page: { ok: true, ref: row.execution.ref, status: 'done' }, messages: [], approvals: [] };
  });
  const cloud = f.controller({ remoteDirectory: true }), pushed = [];
  cloud.onSynchronized(presence => pushed.push(presence.id));
  assert.equal((await cloud.history()).chats[0].id, alias);
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const [canonical] = pushed;
  assert.match(canonical, /^cloud-sync-/);
  assert.equal(await cloud.resolveDeleteAlias(alias), canonical);
  f.actor(identity('bob'));
  await assert.rejects(cloud.resolveDeleteAlias(alias), /其他账号/);
  f.actor(identity());
  const handlers = new Map();
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => identity());
  require('../main/pi-session/history-ipc').install({ app: f.app, cloudHistory: cloud,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    session: { findBySessionId: () => null, findRunnerRow: async id => (await cloud.history()).chats.find(chat => chat.id === id) } });
  const remove = handlers.get('pi-session-history-delete');
  assert.equal((await remove({}, alias)).needsConfirm, true);
  assert.equal((await remove({}, alias, { confirmed: true })).ok, true);
  for (const instance of [cloud, f.controller({ remoteDirectory: true })]) {
    assert.deepEqual((await instance.history()).chats, []);
    let count = 0;
    instance.onSynchronized(() => count++);
    assert.equal((await instance.synchronization.tick()).ok, true);
    assert.equal(count, 0);
    assert.deepEqual((await instance.history()).chats, []);
  }
});

test('account hide propagates to an existing device and a clean install without replaying hidden content', async t => {
  const row = remote(), visible = remote(2);
  const device = await fixture(t, [row, visible]), clean = await fixture(t, [row, visible]);
  const events = [], cloud = device.controller();
  cloud.onSynchronized(item => events.push(item));
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const old = (await cloud.history()).chats.find(item => item.taskId === row.receipt.taskId);
  assert.ok(old);
  row.hidden = true;
  for (const [f, instance] of [[device, cloud], [clean, clean.controller()]]) {
    f.calls.length = 0;
    const result = await instance.synchronization.tick();
    assert.equal(result.ok, true, result.reason);
    assert.equal(new URL(f.calls[0].route, 'https://fixture.invalid').searchParams.get('includeHidden'), 'true');
    assert.equal(f.calls.some(({ route }) => route.startsWith('/cloud-execution-sync/' + row.id)), false);
    assert.deepEqual((await f.controller().history()).chats.map(item => item.taskId), [visible.receipt.taskId]);
  }
  assert.deepEqual(events.filter(item => item.deleted).map(item => item.id), [old.id]);
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(events.filter(item => item.deleted).length, 1);
});

test('fresh install creates no replay cache when the account has hidden all chats', async t => {
  const f = await fixture(t, [{ ...remote(), hidden: true }]);
  const cloud = f.controller();
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.deepEqual((await cloud.history()).chats, []);
  assert.equal(f.calls.length, 1);
  // A late page from a lagging server must not undo a confirmed hide.
  f.rows[0].hidden = false;
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.deepEqual(await fs.readdir(f.root), []);
  f.actor(identity('bob'));
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal((await cloud.history()).chats.length, 1, 'hide state never crosses an account change');
});

test('detail can acknowledge a hide after discovery without publishing a stale active row', async t => {
  const f = await fixture(t), cloud = f.controller(), events = [];
  cloud.onSynchronized(item => events.push(item));
  f.intercept((_actor, route) => {
    if (route.startsWith('/cloud-execution-sync/')) return { conversation: { ...f.rows[0], hidden: true } };
  });
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.deepEqual(events.map(item => item.deleted), [true]);
  assert.deepEqual((await f.controller().history()).chats, []);
});

test('failed or unverified Hub hide never commits a successful local deletion', async t => {
  const f = await fixture(t), cloud = f.controller(), row = f.rows[0];
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const [chat] = (await cloud.history()).chats;
  let response;
  f.intercept((_actor, route, options) => {
    if (route.includes('since=2147483647')) return { ok: true, supportsHistoryHide: true,
      conversation: row, page: { ok: true, ref: row.execution.ref, status: 'done' } };
    if (route.endsWith('/hide')) {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { ref: row.execution.ref });
      if (!response) throw Error('Hub down');
      return response;
    }
  });
  for (response of [null, { ok: true, hidden: true, taskId: 'wrong' }, { ok: true, taskId: chat.taskId }]) {
    await assert.rejects(cloud.forget(chat.id, { accountWide: true }), /Hub down|隐藏未确认/);
    assert.deepEqual((await f.controller().history()).chats.map(item => item.id), [chat.id]);
  }
  response = { ok: true, hidden: true, taskId: chat.taskId };
  assert.equal((await cloud.forget(chat.id, { accountWide: true })).ok, true);
  assert.deepEqual((await f.controller().history()).chats, []);
});

test('another device discovers the same account cloud work with no local history', async t => {
  const f = await fixture(t); f.actor(identity('alice', 'new-device'));
  const cloud = f.controller(); await cloud.synchronization.tick();
  assert.equal((await cloud.history()).chats.length, 1);
  f.actor(identity('bob', 'new-device'));
  assert.equal((await cloud.history()).chats.length, 0);
  f.actor(identity('alice', 'new-device', 'https://other.invalid'));
  assert.equal((await cloud.history()).chats.length, 0);
});

test('reopened queued continuation retains a waiting status until Hub acknowledges it', async t => {
  const row = remote();
  row.messages = [{ id: 'receipt', messageId: 'original-send', phase: 'queued' }];
  const f = await fixture(t, [row]), cloud = f.controller();
  await cloud.synchronization.tick();
  const id = (await cloud.history()).chats[0].id;
  const view = await cloud.reopen(id, 'pending-view'); f.views.push(view);
  assert.match(view.snapshot().statusText, /消息已保存/);
  assert.equal(view.snapshot().cloudMessages[0].messageId, 'original-send');
  row.messages = [];
  await cloud.synchronization.tick();
  assert.equal(view.snapshot().statusText, '');
  assert.equal(f.calls.some(item => item.route.endsWith('/ai-say')), false);
});

test('a lost create response is reconciled into its original frozen session after restart without resubmission', async t => {
  const f = await fixture(t), original = f.controller(), row = f.rows[0];
  const input = { requestId: row.receipt.transferId, agentId: 'pi', text: 'Accept once, then lose the reply' };
  f.intercept(async (_actor, route) => { if (route.startsWith('/cloud-conversations/')) throw Error('reply lost after acceptance'); });
  await assert.rejects(original.start(input), /reply lost/);
  const id = 'cloud-' + input.requestId;
  assert.deepEqual((await original.history()).chats.map(item => item.id), [id]);
  await original.synchronization.close();
  const restarted = f.controller(), view = await restarted.reopen(id, 'pending-reply'); f.views.push(view);
  assert.equal(view.snapshot().cloudHandoff.phase, 'committing');
  f.intercept(null);
  assert.equal((await restarted.synchronization.tick()).ok, true);
  assert.deepEqual((await restarted.history()).chats.map(item => item.id), [id]);
  assert.equal(view.snapshot().cloudHandoff.phase, 'committed');
  assert.equal(view.snapshot().cloudHandoff.taskId, row.receipt.taskId);
  assert.equal(f.calls.filter(call => call.route.startsWith('/cloud-conversations/')).length, 1);
  const entries = await fs.readdir(path.join(f.root, 'conversation-handoffs'));
  assert.equal(entries.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).length, 1);
  assert.equal(entries.filter(name => name.endsWith('.view.json')).length, 1);
});

async function firstSendConfirmation(t, { origin = true, accepted = false, replaceConfirmation = false } = {}) {
  const row = remote(), execution = row.execution, { transferId } = row.receipt;
  const { sessionId } = row.receipt.source;
  row.receipt = { ...row.receipt, phase: 'prepared', ref: '', accepted, canAbort: !accepted,
    error: accepted ? '' : 'Confirm the new model version',
    confirmationGeneration: accepted ? undefined : 'b'.repeat(32) };
  row.execution = null;
  const f = await fixture(t, [row]), cloud = f.controller();
  if (!origin) f.actor(identity('alice', 'another-device'));
  const startRoute = '/cloud-conversations/' + transferId;
  const abortRoute = '/conversation-handoffs/' + transferId + '/abort';
  f.intercept(async (_actor, route, options) => {
    if (route === startRoute) {
      assert.equal(options.method, 'POST');
      const saved = JSON.parse(options.body.get('options'));
      assert.equal(saved.sessionId, sessionId);
      assert.equal(saved.model, 'managed-fixture');
      const [file] = options.body.getAll('files');
      assert.equal(file.name, 'draft.txt');
      assert.equal(await file.text(), 'frozen input');
      const count = f.calls.filter(call => call.route === startRoute).length;
      if (count === 1) {
        assert.equal(options.body.get('confirmation_generation'), null);
        if (accepted) return row.receipt;
        throw Object.assign(Error('Confirm the new model version'), { status: 409 });
      }
      assert.equal(options.body.get('confirmation_generation'), row.receipt.confirmationGeneration);
      if (count === 2 && replaceConfirmation) {
        row.receipt = { ...row.receipt, confirmationGeneration: 'c'.repeat(32) };
        return row.receipt;
      }
      row.execution = execution;
      row.receipt = { ...row.receipt, phase: 'committed', ref: execution.ref, accepted: true, canAbort: false,
        error: '', confirmationGeneration: undefined };
      return row.receipt;
    }
    if (route === abortRoute) {
      assert.equal(options.method, 'POST');
      row.receipt = { ...row.receipt, phase: 'aborted', canAbort: false };
      return row.receipt;
    }
    if (route.startsWith('/cloud-execution-sync/') && !row.execution) {
      return { conversation: row, page: null, messages: [], approvals: [], attachments: [] };
    }
  });
  if (origin) {
    const start = cloud.start({ requestId: transferId, agentId: 'pi', text: 'Cloud first message', model: 'managed-fixture',
      attachments: [{ name: 'draft.txt', data: Buffer.from('frozen input') }] });
    if (accepted) assert.equal((await start).handoff.accepted, true);
    else await assert.rejects(start, { status: 409 });
  }
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const id = (await cloud.history()).chats[0].id;
  if (origin) assert.equal(id, sessionId);
  else assert.notEqual(id, sessionId);
  const view = await cloud.reopen(id, 'first-send-confirmation');
  f.views.push(view);
  const state = view.snapshot().cloudHandoff;
  assert.equal(state.phase, 'prepared');
  assert.equal(state.canAbort, !accepted);
  assert.equal(state.outputPending, false);
  assert.equal(state.confirmationGeneration, origin && !accepted ? row.receipt.confirmationGeneration : undefined);
  return { cloud, view, state, requests: route => f.calls.filter(call => call.route === route).length, startRoute, abortRoute,
    publishConfirmation: async confirmationGeneration => {
      row.receipt = { ...row.receipt, confirmationGeneration };
      assert.equal((await cloud.synchronization.tick()).ok, true);
    },
  };
}

test('explicit retry after syncing a model conflict resends the frozen first message once', async t => {
  const f = await firstSendConfirmation(t);
  assert.equal(f.requests(f.startRoute), 1, 'background sync must not issue a first-send POST');
  const retry = f.cloud.recover(f.view, { confirmationGeneration: f.state.confirmationGeneration });
  await assert.rejects(f.cloud.recover(f.view, { confirmationGeneration: f.state.confirmationGeneration }), /正在处理这条会话的云端交接/);
  assert.equal((await retry).handoff.phase, 'committed');
  assert.equal((await f.cloud.recover(f.view)).handoff.phase, 'committed');
  assert.equal(f.requests(f.startRoute), 2);
});

test('a replaced model confirmation waits for another explicit click before resubmission', async t => {
  const f = await firstSendConfirmation(t, { replaceConfirmation: true });
  const pending = await f.cloud.recover(f.view, { confirmationGeneration: f.state.confirmationGeneration });
  assert.equal(pending.handoff.phase, 'prepared');
  assert.equal(pending.handoff.accepted, false);
  assert.equal(f.requests(f.startRoute), 2, 'the same click cannot submit the new generation');
  assert.notEqual(pending.handoff.confirmationGeneration, f.state.confirmationGeneration);
  assert.equal((await f.cloud.recover(f.view, { confirmationGeneration: pending.handoff.confirmationGeneration })).handoff.phase, 'committed');
  assert.equal(f.requests(f.startRoute), 3);
});

test('an open dialog can only confirm the generation it displayed before account sync', async t => {
  const f = await firstSendConfirmation(t);
  const replacement = 'c'.repeat(32);
  await f.publishConfirmation(replacement);
  const reviewed = await f.cloud.recover(f.view, { confirmationGeneration: f.state.confirmationGeneration });
  assert.equal(reviewed.handoff.confirmationGeneration, replacement);
  assert.equal((await f.cloud.recover(f.view)).handoff.phase, 'prepared');
  assert.equal(f.requests(f.startRoute), 1, 'stale or missing dialog acknowledgement must not POST');
  assert.equal((await f.cloud.recover(f.view, { confirmationGeneration: replacement })).handoff.phase, 'committed');
  assert.equal(f.requests(f.startRoute), 2);
});

test('a synced model conflict can be aborted without resending the first message', async t => {
  const f = await firstSendConfirmation(t);
  assert.equal((await f.cloud.abort(f.view)).handoff.phase, 'aborted');
  assert.equal((await f.cloud.recover(f.view)).handoff, null);
  assert.equal(f.requests(f.abortRoute), 1);
  assert.equal(f.requests(f.startRoute), 1);
});

for (const [title, state, posts] of [
  ['accepted', { accepted: true }, 1], ['without an original first message', { origin: false }, 0],
]) test('sync-only recovery leaves a prepared cloud session ' + title + ' without resubmission', async t => {
  const f = await firstSendConfirmation(t, state);
  assert.equal((await f.cloud.recover(f.view)).handoff.phase, 'prepared');
  assert.equal(f.requests(f.startRoute), posts);
});

test('an empty local taskId cannot claim a cloud row with a different request or an unbound frozen start', async t => {
  for (const mismatch of ['transferId', 'frozenStart']) await t.test(mismatch, async child => {
    const f = await fixture(child), original = f.controller(), row = f.rows[0];
    const input = { requestId: row.receipt.transferId, agentId: 'pi', text: 'Keep the pending request bound' };
    f.intercept(async (_actor, route) => { if (route.startsWith('/cloud-conversations/')) throw Error('reply lost'); });
    await assert.rejects(original.start(input), /reply lost/);
    const id = 'cloud-' + input.requestId;
    const file = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(id).digest('hex') + '.json');
    if (mismatch === 'transferId') row.receipt.transferId = crypto.randomUUID();
    else {
      const record = JSON.parse(await fs.readFile(file, 'utf8'));
      record.cloudStart.options.sessionId = 'cloud-' + crypto.randomUUID();
      await fs.writeFile(file, JSON.stringify(record));
    }
    f.intercept(null);
    assert.equal((await f.controller().synchronization.tick()).ok, true);
    const pending = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(pending.phase, 'committing'); assert.equal(pending.taskId, undefined);
  });
});

test('directory scans paginate beyond 100, revisit late commits and never infer deletion from omission', async t => {
  const f = await fixture(t, Array.from({ length: 105 }, (_, index) => remote(index + 2))), cloud = f.controller();
  let result;
  do { result = await cloud.synchronization.tick(); assert.equal(result.ok, true); } while (result.hasMore);
  assert.equal((await cloud.history()).chats.length, 105);
  f.rows.unshift(remote(1));
  await cloud.synchronization.tick();
  assert.equal((await cloud.history()).chats.length, 106);
  f.rows.splice(0);
  await cloud.synchronization.tick();
  assert.equal((await cloud.history()).chats.length, 106);
});

test('late directory replies after account or Hub change cannot write or publish the previous account', async t => {
  const f = await fixture(t), cloud = f.controller();
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.intercept(async (_actor, route) => { if (route.startsWith('/cloud-execution-sync?')) { entered(); await gate; } });
  let changes = 0; cloud.onSynchronized(() => changes++);
  const syncing = cloud.synchronization.tick(); await ready;
  f.actor(identity('bob', 'one')); release();
  assert.equal((await syncing).ok, false);
  assert.equal((await cloud.history()).chats.length, 0); assert.equal(changes, 0);
});

test('a failed local checkpoint retries the same events after restart without losing or duplicating output', async t => {
  const f = await fixture(t), cloud = f.controller();
  const original = durable.writeFile; let rejected = false;
  t.mock.method(durable, 'writeFile', async (file, bytes, options) => {
    const value = JSON.parse(bytes);
    if (!rejected && value.syncState?.cursor === 2) { rejected = true; throw Error('injected checkpoint failure'); }
    return original(file, bytes, options);
  });
  assert.equal((await cloud.synchronization.tick()).ok, false);
  const restarted = f.controller(); assert.equal((await restarted.synchronization.tick()).ok, true);
  const view = await restarted.reopen((await restarted.history()).chats[0].id, 'recovered'); f.views.push(view);
  assert.equal(view.snapshot().messages.filter(item => item.role === 'assistant').length, 1);
  assert.equal(f.calls.filter(item => /since=0/.test(item.route)).length, 2);
});

test('a server cursor above the contiguous persisted boundary is rejected', async t => {
  const f = await fixture(t), cloud = f.controller();
  f.intercept(async (_actor, route) => {
    if (route.startsWith('/cloud-execution-sync/')) return { conversation: f.rows[0],
      page: { ref: 'ref-1', last: 9, persistedThrough: 2, items: [], hasMore: false }, attachments: [], approvals: [] };
  });
  assert.equal((await cloud.synchronization.tick()).ok, false);
});

test('a history gap preserves cached output and cursor, remains actionable, and clears only when the missing history arrives', async t => {
  const f = await fixture(t), cloud = f.controller();
  await cloud.synchronization.tick();
  const id = (await cloud.history()).chats[0].id, gap = { expectedSeq: 3, nextAvailableSeq: 4, observedThrough: 4 };
  const readRecord = async () => JSON.parse(await fs.readFile(path.join(f.root, 'conversation-handoffs',
    crypto.createHash('sha256').update(id).digest('hex') + '.json'), 'utf8'));
  let missing = true;
  f.intercept(async (_actor, route) => {
    if (!route.startsWith('/cloud-execution-sync/')) return;
    const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
    return { conversation: f.rows[0], page: { ref: 'ref-1', status: 'done',
      last: missing ? 2 : 4, persistedThrough: missing ? 2 : 4, hasMore: false,
      historyGap: missing ? gap : null,
      items: missing ? [] : [{ seq: 3, kind: 'user', text: 'Continue' },
        { seq: 4, kind: 'say', text: 'Recovered history' }].filter(item => item.seq > since) },
      attachments: [], approvals: [] };
  });
  assert.equal((await cloud.synchronization.tick()).ok, false);
  assert.equal((await readRecord()).syncState.cursor, 2);
  const row = (await cloud.history()).chats[0];
  assert.equal(row.needsAttention, true); assert.equal(row.state, 'waiting'); assert.deepEqual(row.historyGap, gap);
  assert.equal(cloud.synchronization.status().error, require('../main/conversation/cloud-execution-sync').HISTORY_GAP_MESSAGE);
  const view = await cloud.reopen(id, 'gap'); f.views.push(view);
  assert.equal(view.snapshot().messages.filter(item => item.role === 'assistant').length, 1);
  assert.deepEqual(view.snapshot().cloudHandoff.historyGap, gap);
  assert.equal(view.snapshot().deliveryPending, true);
  view.close();
  missing = false;
  const restarted = f.controller();
  assert.equal((await restarted.synchronization.tick()).ok, true);
  assert.equal((await readRecord()).syncState.cursor, 4);
  assert.equal((await restarted.history()).chats[0].needsAttention, false);
  const recovered = await restarted.reopen(id, 'filled'); f.views.push(recovered);
  assert.equal(recovered.snapshot().messages.filter(item => item.role === 'assistant').length, 2);
  assert.equal(recovered.snapshot().cloudHandoff.historyGap, null);
});

test('an unchanged completed checkpoint upgrades legacy split answers from its raw events', async t => {
  const conversation = remote();
  conversation.receipt.source.adapterId = 'codex-harness';
  conversation.execution.engine = 'codex-harness';
  const f = await fixture(t, [conversation]);
  const ref = conversation.execution.ref;
  const first = '可读取，内容为矢量风格鸭子插画。\n\n- 底座';
  const second = '：**云端**';
  const legacyRows = [
    { seq: 1, kind: 'user', text: '查看作品' },
    { seq: 2, kind: 'say', text: first },
    { seq: 3, kind: 'say', text: second },
  ];
  const rawRows = [legacyRows[0], ...legacyRows.slice(1).map(item => ({
    ...item, streamId: 'answer', delta: true, done: false,
  }))];
  let rows = legacyRows;
  f.intercept((_who, route) => {
    if (!route.startsWith('/cloud-execution-sync/')) return;
    const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
    const status = rows === legacyRows ? 'running' : 'done';
    return { conversation, page: { ref, status, last: 3, persistedThrough: 3, hasMore: false,
      items: rows.filter(item => item.seq > since) }, attachments: [] };
  });
  const legacy = f.controller();
  assert.equal((await legacy.synchronization.tick()).ok, true);
  const id = (await legacy.history()).chats[0].id;
  const receiptFile = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(id).digest('hex') + '.json');
  const record = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  const owner = require('../main/conversation/cloud-execution-sync').scope(identity());
  const rawPage = path.join(f.root, 'cloud-execution-sync', owner,
    crypto.createHash('sha256').update(conversation.id + '\0' + ref).digest('hex'), record.syncState.pages[0]);
  const saved = JSON.stringify({ from: 0, through: 3, items: rawRows });
  await fs.writeFile(rawPage, saved);
  record.syncSnapshot.status = 'done';
  record.remoteState = 'done';
  delete record.syncState.outputProjectionVersion;
  await fs.writeFile(receiptFile, JSON.stringify(record));
  rows = rawRows;
  f.calls.length = 0;

  const upgraded = f.controller();
  assert.equal((await upgraded.synchronization.tick()).ok, true);
  assert.ok(f.calls.some(({ route }) => route.startsWith('/cloud-execution-sync/') && route.includes('since=3&')));
  const updated = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  assert.equal(updated.syncState.cursor, 3);
  assert.ok(updated.syncState.outputProjectionVersion);
  assert.equal(await fs.readFile(rawPage, 'utf8'), saved);
  const view = await upgraded.reopen(id, 'legacy-stream-upgrade'); f.views.push(view);
  const assistants = view.snapshot().messages.filter(row => row.role === 'assistant');
  assert.deepEqual(assistants.map(row => row.blocks.map(block => block.text)), [[first + second]]);
  assert.equal(assistants[0].done, true);
});

test('closed-view reconciliation downloads results and clears only an authoritative empty attachment index', async t => {
  const http = require('node:http'), bytes = Buffer.from('Report completed while the desktop was closed');
  let downloads = 0, clock = 1000, attachmentState = 'present';
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/api/v1/attachments/result?ticket=fixture');
    assert.match(request.headers.authorization, /^Device /); downloads++; response.end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const f = await fixture(t), discovery = pushDiscovery();
  const cloud = f.controller({ discovery, syncOptions: { now: () => clock } });
  f.actor(identity('alice', 'one', 'http://127.0.0.1:' + server.address().port));
  f.intercept(async (_actor, route) => {
    if (!route.startsWith('/cloud-execution-sync/')) return;
    const result = { conversation: f.rows[0],
      page: { ref: 'ref-1', status: 'done', last: 0, persistedThrough: 0, items: [], hasMore: false },
      approvals: [], attachments: [{ id: 'result', taskId: 'task-1', filename: 'report.txt', role: 'output',
        size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        url: '/attachments/result?ticket=fixture' }] };
    if (attachmentState === 'missing') delete result.attachments;
    if (attachmentState === 'empty') result.attachments = [];
    return result;
  });
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const row = (await cloud.history()).chats[0];
  const readReceipt = async () => JSON.parse(await fs.readFile(path.join(f.root, 'conversation-handoffs',
    crypto.createHash('sha256').update(row.id).digest('hex') + '.json'), 'utf8'));
  const outputCache = require('../main/conversation/cloud-output-cache');
  const files = outputCache.index(f.app, await readReceipt()).files;
  assert.equal(files.length, 1); assert.deepEqual(await fs.readFile(files[0].path), bytes);
  assert.equal(f.views.length, 0); assert.equal(downloads, 1);
  await cloud.synchronization.tick(); assert.equal(downloads, 1);
  attachmentState = 'missing'; discovery.wake('task-1');
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(outputCache.index(f.app, await readReceipt()).files.length, 1);
  // A dropped deletion hint is repaired by periodic detail reconciliation.
  // Missing fields never imply deletion, and clearing proof never deletes bytes.
  attachmentState = 'empty'; clock += 60001;
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const cleared = await readReceipt();
  assert.deepEqual(cleared.materializedOutputs, {});
  assert.deepEqual(outputCache.index(f.app, cleared).files, []);
  assert.deepEqual(await fs.readFile(files[0].path), bytes);
  assert.equal(downloads, 1);
});

test('an open accepted view receives persisted progress when result download fails and recovers without reopening', async t => {
  const http = require('node:http'), bytes = Buffer.from('Delayed cloud result');
  let unavailable = true, downloads = 0;
  const server = http.createServer((_request, response) => {
    downloads++;
    if (unavailable) { response.statusCode = 403; response.end('retry'); }
    else response.end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const f = await fixture(t), original = f.controller(), row = f.rows[0];
  f.actor(identity('alice', 'one', 'http://127.0.0.1:' + server.address().port));
  f.intercept(async (_actor, route) => { if (route.startsWith('/cloud-conversations/')) throw Error('accepted reply lost'); });
  await assert.rejects(original.start({ requestId: row.receipt.transferId, agentId: 'pi', text: 'Continue while closed' }), /reply lost/);
  const id = row.receipt.source.sessionId, cloud = f.controller();
  const view = await cloud.reopen(id, 'download-pending'); f.views.push(view);
  let timer, unsubscribe;
  const progress = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Error('the original view did not receive cloud progress')), 5000);
    unsubscribe = view.on((_event, snapshot) => {
      if (snapshot.messages.some(item => item.role === 'assistant')) { clearTimeout(timer); unsubscribe(); resolve(); }
    });
  });
  t.after(() => { clearTimeout(timer); unsubscribe(); });
  f.intercept(async (_actor, route) => {
    if (!route.startsWith('/cloud-execution-sync/')) return;
    const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
    return { conversation: row, page: { ref: 'ref-1', status: 'done', last: 2, persistedThrough: 2,
      items: [{ seq: 1, kind: 'user', text: 'Continue while closed' },
        { seq: 2, kind: 'say', text: 'Remote progress retained' }].filter(item => item.seq > since), hasMore: false },
      approvals: [], attachments: [{ id: 'result', taskId: 'task-1', filename: 'result.txt', role: 'output',
        size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        url: '/attachments/result?ticket=fixture' }] };
  });
  assert.equal((await cloud.synchronization.tick()).ok, false);
  await progress;
  const savedFile = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(id).digest('hex') + '.json');
  const record = JSON.parse(await fs.readFile(savedFile, 'utf8'));
  assert.equal(record.syncState.cursor, 2); assert.equal(record.syncArtifactsPending, true);
  assert.match(record.syncArtifactError, /下载失败/);
  assert.equal(view.snapshot().cloudHandoff.phase, 'committed');
  assert.match(view.snapshot().cloudHandoff.outputError, /下载失败/);
  assert.equal(view.snapshot().deliveryPending, true);
  assert.equal((await cloud.history()).chats[0].needsAttention, true);
  assert.equal((await f.controller().history()).chats[0].outputPending, true);
  unavailable = false;
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal((await cloud.history()).chats[0].needsAttention, false);
  assert.equal(view.snapshot().cloudHandoff.outputPending, false);
  assert.equal(view.snapshot().cloudHandoff.outputError, '');
  assert.equal(view.outputSnapshot().files.length, 1);
  assert.equal(view.snapshot().messages.filter(item => item.role === 'assistant').length, 1);
  assert.ok(downloads >= 2);
  assert.equal(f.calls.filter(call => call.route.startsWith('/cloud-conversations/')).length, 1);
});

test('large execution streams use bounded pages and resume from the last applied cursor on the next scan', async t => {
  const f = await fixture(t), cloud = f.controller(), cursors = [];
  f.intercept(async (_actor, route) => {
    if (!route.startsWith('/cloud-execution-sync/')) return;
    const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
    cursors.push(since); const last = Math.min(2001, since + 400);
    return { conversation: f.rows[0], page: { ref: 'ref-1', status: 'done', last, persistedThrough: 2001,
      hasMore: last < 2001, items: [{ seq: last, kind: 'say', text: 'Visible event ' + last }] }, attachments: [], approvals: [] };
  });
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.deepEqual(cursors, [0, 400, 800, 1200]);
  const restarted = f.controller();
  assert.equal((await restarted.synchronization.tick()).ok, true);
  assert.deepEqual(cursors, [0, 400, 800, 1200, 1600, 2000]);
  const view = await restarted.reopen((await restarted.history()).chats[0].id, 'paged'); f.views.push(view);
  assert.equal(view.snapshot().messages.filter(row => row.role === 'assistant').length, 6);
});

test('a late execution page after Hub switch cannot publish its progress or checkpoint into the new scope', async t => {
  const f = await fixture(t), cloud = f.controller();
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.intercept(async (_actor, route) => { if (route.startsWith('/cloud-execution-sync/')) { entered(); await gate; } });
  let published = 0; cloud.onSynchronized(() => published++);
  const pending = cloud.synchronization.tick(); await ready;
  f.actor(identity('alice', 'one', 'https://other.invalid')); release();
  assert.equal((await pending).ok, false); assert.equal(published, 0);
  assert.deepEqual((await cloud.history()).chats, []);
  f.actor(identity()); f.intercept(null);
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(f.calls.filter(call => /since=0/.test(call.route)).length, 2);
});

test('an already-open accepted pending view follows the cloud commit without creating a local runtime', async t => {
  const f = await fixture(t), cloud = f.controller();
  f.rows[0].receipt.phase = 'prepared'; f.rows[0].receipt.accepted = true; f.rows[0].receipt.ref = ''; f.rows[0].execution = null;
  f.intercept(async (_actor, route) => {
    if (route.startsWith('/cloud-execution-sync/')) return { conversation: f.rows[0], page: null, approvals: [], attachments: [] };
  });
  await cloud.synchronization.tick();
  const view = await cloud.reopen((await cloud.history()).chats[0].id, 'pending'); f.views.push(view);
  assert.equal(view.snapshot().cloudHandoff.phase, 'prepared');
  assert.equal(view.snapshot().cloudHandoff.canAbort, false);
  f.rows[0].receipt.phase = 'committed'; f.rows[0].receipt.ref = 'ref-1'; f.rows[0].execution = { ref: 'ref-1', status: 'done' };
  f.intercept(null);
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(view.snapshot().cloudHandoff.phase, 'committed');
  assert.equal(view.passiveCloudView, true);
});

function pushDiscovery() {
  const callbacks = new Set();
  let capable = true;
  return {
    register(topic, callback) { assert.equal(topic, 'cloud-execution-sync'); callbacks.add(callback); return () => callbacks.delete(callback); },
    confirmed: () => capable,
    capable(value) { capable = value; },
    wake(taskId) { for (const callback of callbacks) callback({ taskId }); },
    count: () => callbacks.size,
  };
}

test('confirmed cloud push skips unchanged detail, targets a changed task and periodically repairs lost metadata hints', async t => {
  const f = await fixture(t, [remote(1), remote(2)]), discovery = pushDiscovery();
  let clock = 1000;
  const cloud = f.controller({ discovery, syncOptions: { now: () => clock } });
  const details = () => f.calls.filter(call => call.route.startsWith('/cloud-execution-sync/'));
  await cloud.synchronization.tick(); assert.equal(details().length, 2);
  await cloud.synchronization.tick(); assert.equal(details().length, 2);
  discovery.wake('task-2'); await cloud.synchronization.tick();
  assert.equal(details().length, 3); assert.match(details().at(-1).route, /0002\?/);
  // Attachment/approval/message changes need not alter the directory's updatedAt.
  // A dropped push must still result in a full authoritative read within the bound.
  clock += 60001; await cloud.synchronization.tick(); assert.equal(details().length, 5);
  discovery.capable(false); await cloud.synchronization.tick(); assert.equal(details().length, 7);
  await cloud.synchronization.close(); assert.equal(discovery.count(), 0);
});

test('a push arriving during detail cannot be cleared by that older response', async t => {
  const f = await fixture(t), discovery = pushDiscovery(), cloud = f.controller({ discovery });
  await cloud.synchronization.tick(); discovery.wake('task-1');
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  f.intercept(async (_who, route) => { if (route.startsWith('/cloud-execution-sync/')) { entered(); await gate; } });
  const pending = cloud.synchronization.tick(); await ready;
  discovery.wake('task-1'); release(); await pending;
  f.intercept(null); await cloud.synchronization.tick();
  assert.equal(f.calls.filter(call => call.route.startsWith('/cloud-execution-sync/')).length, 3);
});

test('clearing durable cloud pages invalidates the detail cache and restarts from zero', async t => {
  const f = await fixture(t), discovery = pushDiscovery(), cloud = f.controller({ discovery });
  await cloud.synchronization.tick();
  await fs.rm(path.join(f.root, 'cloud-execution-sync'), { recursive: true, force: true });
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const calls = f.calls.filter(call => call.route.startsWith('/cloud-execution-sync/'));
  assert.equal(calls.length, 2); assert.match(calls[1].route, /since=0&/);
});

test('recovered generation pages remain stable and reusable across scans and periodic reconciliation', async t => {
  let clock = 1000;
  const f = await fixture(t), discovery = pushDiscovery();
  const cloud = f.controller({ discovery, syncOptions: { now: () => clock } });
  await cloud.synchronization.tick();
  const id = (await cloud.history()).chats[0].id;
  const receiptFile = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(id).digest('hex') + '.json');
  const readReceipt = async () => JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  const original = await readReceipt();
  const pages = path.join(f.root, 'cloud-execution-sync', require('../main/conversation/cloud-execution-sync').scope(identity()),
    crypto.createHash('sha256').update(f.rows[0].id + '\0' + original.ref).digest('hex'));
  const viewFile = path.join(f.root, 'conversation-handoffs', original.transferId + '.view.json');
  const originalView = await fs.readFile(viewFile, 'utf8');
  await fs.rm(path.join(pages, original.syncState.pages[0]));
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const recovered = await readReceipt(), generation = recovered.syncState.generation;
  assert.ok(generation); assert.equal(recovered.syncState.cursor, 2);
  assert.equal(recovered.syncRecovery.historyGap, false);
  assert.equal(recovered.syncDetailSaved, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(pages, generation, 'previous-state.json'), 'utf8')), original.syncState);
  assert.equal(await fs.readFile(viewFile, 'utf8'), originalView);
  const details = () => f.calls.filter(call => call.route.startsWith('/cloud-execution-sync/'));
  const completed = details().length;
  for (let i = 0; i < 3; i++) assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(details().length, completed);
  clock += 60001;
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(details().length, completed + 1); assert.match(details().at(-1).route, /since=2&/);
  assert.deepEqual((await readReceipt()).syncState, recovered.syncState);
  assert.deepEqual((await fs.readdir(pages)).filter(name => /^[a-f0-9-]{36}$/.test(name)), [generation]);
  const restarted = f.controller({ discovery, syncOptions: { now: () => clock } });
  await restarted.synchronization.tick(); const afterRestart = details().length;
  await restarted.synchronization.tick(); assert.equal(details().length, afterRestart);
  assert.equal((await readReceipt()).syncState.generation, generation);
});

test('missing base-view recovery keeps its history gap visible across confirmed cache scans', async t => {
  const f = await fixture(t), discovery = pushDiscovery(), cloud = f.controller({ discovery });
  f.intercept((_identity, route) => {
    if (!route.startsWith('/cloud-execution-sync/')) return;
    const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
    return { conversation: f.rows[0], page: { ref: 'ref-1', status: 'done', last: 2, persistedThrough: 2,
      hasMore: false, items: [{ seq: 1, kind: 'user', text: 'Original' },
        { seq: 2, kind: 'say', text: 'Remote reply' }].filter(item => item.seq > since) }, attachments: [], approvals: [] };
  });
  await cloud.synchronization.tick();
  const initial = (await cloud.history()).chats[0]; assert.equal(initial.needsAttention, false);
  const receiptFile = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(initial.id).digest('hex') + '.json');
  const readReceipt = async () => JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  const original = await readReceipt();
  await fs.rm(path.join(f.root, 'conversation-handoffs', original.transferId + '.view.json'));
  assert.equal((await cloud.synchronization.tick()).ok, true);
  const recovered = await readReceipt();
  assert.equal(recovered.syncRecovery.historyGap, true);
  assert.equal((await cloud.history()).chats[0].needsAttention, true);
  const calls = f.calls.length;
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(f.calls.length, calls + 2, 'a known local history gap cannot be treated as complete cached history');
  assert.equal((await readReceipt()).syncState.generation, recovered.syncState.generation);
  assert.equal((await cloud.history()).chats[0].needsAttention, true);
});

test('recovery on the final detail page stays pending and cannot cache an incomplete replay', async t => {
  const f = await fixture(t), discovery = pushDiscovery();
  const cloud = f.controller({ discovery, syncOptions: { pagesPerExecution: 1 } });
  await cloud.synchronization.tick();
  const id = (await cloud.history()).chats[0].id;
  const receiptFile = path.join(f.root, 'conversation-handoffs', crypto.createHash('sha256').update(id).digest('hex') + '.json');
  const original = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  const damaged = path.join(f.root, 'cloud-execution-sync', require('../main/conversation/cloud-execution-sync').scope(identity()),
    crypto.createHash('sha256').update(f.rows[0].id + '\0' + original.ref).digest('hex'), original.syncState.pages[0]);
  await fs.writeFile(damaged, '{interrupted-original');
  f.intercept((_identity, route) => {
    if (!route.startsWith('/cloud-execution-sync/')) return;
    const since = Number(new URL(route, 'https://fixture.invalid').searchParams.get('since'));
    return { conversation: f.rows[0], page: { ref: 'ref-1', status: 'done', last: 3, persistedThrough: 3,
      hasMore: false, items: [{ seq: 1, kind: 'user', text: 'Original' },
        { seq: 2, kind: 'say', text: 'Remote reply' }, { seq: 3, kind: 'say', text: 'Later reply' }]
        .filter(item => item.seq > since) }, attachments: [], approvals: [] };
  });
  discovery.wake('task-1');
  assert.equal((await cloud.synchronization.tick()).pending, true);
  const partial = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  assert.equal(partial.syncState.cursor, 0); assert.equal(partial.syncDetailSaved, false);
  assert.equal((await cloud.synchronization.tick()).pending, false);
  assert.equal(JSON.parse(await fs.readFile(receiptFile, 'utf8')).syncState.cursor, 3);
  assert.equal(await fs.readFile(damaged, 'utf8'), '{interrupted-original');
  const calls = f.calls.length; await cloud.synchronization.tick();
  assert.equal(f.calls.length, calls + 1, 'a complete replay becomes reusable');
});

test('failed cloud detail is retried even with unchanged directory and healthy push', async t => {
  const f = await fixture(t), discovery = pushDiscovery(), cloud = f.controller({ discovery });
  let attempts = 0;
  f.intercept(async (_who, route) => {
    if (route.startsWith('/cloud-execution-sync/') && !attempts++) throw Error('temporary failure');
  });
  assert.equal((await cloud.synchronization.tick()).ok, false);
  assert.equal((await cloud.synchronization.tick()).ok, true);
  assert.equal(attempts, 2);
});

function fakeCloudClock() {
  let time = 0, id = 0;
  const jobs = new Map();
  return { now: () => time, time: value => { time = value; },
    setTimeout(fn, delay) { const timer = { id: ++id, unref() {} }; jobs.set(timer, { fn, due: time + delay }); return timer; },
    clearTimeout: timer => jobs.delete(timer),
    due: () => Math.min(...[...jobs.values()].map(job => job.due)),
    size: () => jobs.size,
    next() {
      const [timer, job] = [...jobs.entries()].sort((a, b) => a[1].due - b[1].due)[0];
      time = job.due; jobs.delete(timer); return job.fn();
    },
  };
}

function scheduledCloud(clock, discovery, request) {
  return require('../main/conversation/cloud-execution-sync').create({ ...clock,
    app: {}, identityOf: () => identity(), discovery, request, pause: async () => {},
    open: async row => ({ ref: row.execution.ref, cursor: 0, apply: async () => {},
      reusable: async () => true, presence: () => ({}), close() {} }),
  });
}

test('continuous cloud hints cannot postpone an armed refresh and starts remain coalesced', async () => {
  const clock = fakeCloudClock(), discovery = pushDiscovery(), starts = [];
  const sync = scheduledCloud(clock, discovery, async () => {
    starts.push(clock.now()); return { mode: 'reconcile', items: [], hasMore: false };
  });
  sync.start(); await clock.next();
  for (let time = 50; time < 1000; time += 50) { clock.time(time); discovery.wake('task-1'); }
  assert.equal(clock.due(), 1000);
  await clock.next(); assert.deepEqual(starts, [0, 1000]);
  await sync.close(); assert.equal(clock.size(), 0);
});

test('slow cloud failure backs off from completion despite repeated hints', async () => {
  const clock = fakeCloudClock(), discovery = pushDiscovery();
  let reject, entered;
  const gate = new Promise((_resolve, no) => { reject = no; }), ready = new Promise(resolve => { entered = resolve; });
  const sync = scheduledCloud(clock, discovery, async () => { entered(); return gate; });
  sync.start(); const pending = clock.next(); await ready;
  clock.time(8000); discovery.wake('task-1'); reject(Error('slow failed request')); await pending;
  assert.equal(clock.due(), 23000);
  for (let time = 8100; time < 10000; time += 100) { clock.time(time); discovery.wake('task-1'); }
  assert.equal(clock.due(), 23000);
  await sync.close(); assert.equal(clock.size(), 0);
});

test('cloud pushes during directory pagination do not starve later pages', async () => {
  const clock = fakeCloudClock(), discovery = pushDiscovery(), afters = [];
  const rows = [remote(1), remote(2), remote(3)];
  const sync = scheduledCloud(clock, discovery, async (_identity, route) => {
    const url = new URL(route, 'https://fixture.invalid');
    if (url.pathname === '/cloud-execution-sync') {
      const after = url.searchParams.get('after'); afters.push(after);
      const index = after ? rows.findIndex(row => row.id === after) + 1 : 0;
      return { mode: 'reconcile', items: [rows[index]], hasMore: index < 2, next: rows[index].id };
    }
    discovery.wake('task-1');
    return { page: { hasMore: false } };
  });
  sync.start(); await clock.next(); await clock.next(); await clock.next(); await clock.next();
  assert.deepEqual(afters, ['', rows[0].id, rows[1].id, '']);
  await sync.close();
});

test('closing cloud synchronization removes its subscriber and cannot rearm after an in-flight read', async () => {
  const clock = fakeCloudClock(), discovery = pushDiscovery();
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  const sync = scheduledCloud(clock, discovery, async () => { entered(); return gate; });
  sync.start(); const pending = clock.next(); await ready;
  const closing = sync.close(); discovery.wake('task-1');
  release({ mode: 'reconcile', items: [], hasMore: false });
  await pending; await closing;
  assert.equal(clock.size(), 0); assert.equal(discovery.count(), 0);
});
