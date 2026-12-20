'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { create } = require('../main/conversation/cloud-handoff');

function identity(uid = 'alice') {
  return { hub: 'http://127.0.0.1:18989', clientId: 'desktop',
    session: Buffer.from(JSON.stringify({ typ: 'device', uid, cid: 'desktop', iat: Math.floor(Date.now() / 1000) - 10, exp: 9999999999 }))
      .toString('base64url') + '.' + 'a'.repeat(64) };
}

test('desktop history keeps Hub terminal states and the selected computer through the session bridge', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-history-location-'));
  const app = { getPath: () => root };
  const states = ['cancelled', 'interrupted', 'failed', 'dispatching', 'done'];
  const controller = create({ app, identityOf: async () => identity(), remoteDirectory: true,
    request: async (_, route) => {
      if (route.startsWith('/cloud-conversations/issue-executions')) return { chats: [] };
      assert.match(route, /^\/cloud-conversations\?/);
      return { chats: states.map((state, i) => ({
        taskId: 'task-' + i, sessionId: 'session-' + i, ref: 'execution-' + i, state,
        target: { runnerKind: 'work-computer', runnerName: 'Office PC', runnerId: 'office' },
      })) };
    } });
  const bridge = require('../main/agent-runtime/pi-session-bridge').createPiSessionBridge({
    app, runnerAdapters: [], sessionModule: { history: async () => ({ ok: true, chats: [] }),
      probe: async () => ({ ok: true }), open: async () => assert.fail('browsing history must never start a session') },
  });
  bridge.setExternalHistory(controller);
  t.after(async () => { await bridge.dispose(); await controller.synchronization.close(); await fs.rm(root, { recursive: true, force: true }); });
  const directory = await controller.history();
  assert.deepEqual(directory.chats.map(row => row.state), states);
  for (const options of [50, { source: 'account' }]) {
    const rows = (await bridge.history(app, options)).chats;
    assert.equal(rows.length, states.length);
    for (const row of rows) {
      assert.equal(row.location, 'work-computer');
      assert.equal(row.workspaceLabel, 'Office PC');
      assert.equal(row.locationMode, 'remote');
      assert.equal(row.cwd, '');
      assert.equal(row.state, states[Number(row.id.split('-')[1])]);
    }
  }
});

test('desktop opens a mobile cloud conversation through the Hub directory projection', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-cloud-remote-history-'));
  let current = identity(), polls = 0;
  const requests = [];
  const request = async (_identity, route) => {
    requests.push(route);
    if (route.startsWith('/cloud-conversations')) return { ok: true, chats: [{
      id: 'cloud-mobile-1', sessionId: 'cloud-mobile-1', taskId: 'task-mobile-1', ref: 'run-mobile-1',
      title: 'Mobile request', state: 'running', remoteState: 'running', adapterId: 'pi', model: 'model-a',
      at: '2026-10-31T03:34:32Z',
      target: { runnerKind: 'work-computer', runnerName: 'Office PC', runnerId: 'runner:office' },
      canContinue: true, canSend: true, ownerClientId: 'mobile-device',
    }] };
    if (route.endsWith('/ai-say')) return { ok: true, accepted: true, delivery: 'accepted' };
    if (route.includes('/ai-session?')) {
      polls++;
      return { ok: true, ref: 'run-mobile-1', status: 'completed', last: 2, items: [
        { kind: 'user', seq: 1, text: 'Mobile prompt' },
        { kind: 'say', seq: 2, text: 'Desktop replay' },
      ] };
    }
    if (route.endsWith('/ai-status')) return { ok: true, status: 'completed' };
    if (route.endsWith('/attachments')) return [];
    assert.fail('unexpected route ' + route);
  };
  const controller = create({ app: { getPath: () => root }, identityOf: async () => current,
    request, remoteDirectory: true, interval: 60000 });
  t.after(async () => { await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  const history = await controller.history();
  assert.equal(history.chats.length, 1);
  assert.equal(history.chats[0].id, 'cloud-mobile-1');
  assert.equal(history.chats[0].location, 'work-computer');
  assert.equal(history.chats[0].readOnly, false);
  assert.equal(history.chats[0].canSend, true);
  assert.equal(history.chats[0].ownerClientId, 'mobile-device');
  assert.equal(history.chats[0].at, Date.parse('2026-10-31T03:34:32Z'));

  // Exercise the actual sidebar ownership filter, not a stubbed access layer.
  const app = { getPath: () => root };
  const access = require('../main/conversation/history-access');
  const cards = require('../main/conversation/work-conversation-cards');
  const captured = access.actor(app, current);
  assert.doesNotThrow(() => access.assertOwner(app, history.chats[0].id, captured, history.chats[0]));
  assert.equal(cards.visibleHistory(app, history.chats, current).length, 1);
  assert.equal(cards.visibleHistory(app, history.chats, identity('bob')).length, 0);
  assert.equal(cards.visibleHistory(app, history.chats, { ...current, hub: 'http://127.0.0.1:18990' }).length, 0);
  assert.equal(cards.visibleHistory(app, history.chats, { ...current, clientId: 'other-device' }).length, 0);
  for (const patch of [{ owner: captured.owner }, { ref: '' }, { taskId: '' }, { cloud: false }]) {
    assert.equal(cards.visibleHistory(app, [{ ...history.chats[0], ...patch }], current).length, 0);
  }

  const view = await controller.reopen('cloud-mobile-1', 'desktop-view');
  t.after(() => view?.close());
  for (let i = 0; i < 40 && polls === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(view.passiveCloudView, true);
  assert.equal(view.historyRow().remoteProjection, true, 'live updates retain their directory identity');
  assert.equal(view.historyRow().at, history.chats[0].at, 'opening and polling do not bump history time');
  assert.ok(view.snapshot().messages.some(row => row.text === 'Mobile prompt'));
  assert.ok(view.snapshot().messages.some(row => row.blocks?.some(block => block.text === 'Desktop replay')));
  const sent = await view.send('Continue from desktop');
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(view.historyRow().at, history.chats[0].at, 'a local ACK cannot invent a new Hub activity time');
  assert.deepEqual(await controller.forget('cloud-mobile-1'), {
    ok: false, reason: 'remote conversation must be managed by its source task',
  });
  assert.ok(requests.some(route => route.startsWith('/cloud-conversations')));
  assert.ok(requests.some(route => route.includes('/tasks/task-mobile-1/ai-session?')));
  current = identity('bob');
  assert.equal(controller.isRemote('cloud-mobile-1'), true, 'stale cache is still ownership checked on open');
  await assert.rejects(controller.reopen('cloud-mobile-1', 'wrong-account-view'));
});

test('unavailable cloud discovery leaves unknown archives to local ownership checks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-cloud-discovery-offline-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let current = identity(), requests = 0;
  const controller = create({ app: { getPath: () => root }, remoteDirectory: true,
    identityOf: async () => current,
    request: async () => { requests++; throw Error('offline fixture'); } });
  assert.equal(await controller.reopen('local-archive', 'view'), null);
  assert.equal(requests, 2);
  current = { ...current, session: '' };
  assert.equal(await controller.reopen('local-archive', 'view-expired'), null);
  assert.equal(requests, 2, 'invalid credentials never reach either directory');
});

for (const waitingForReview of [false, true]) test(
  `managed Issue history opens the owning device's exact execution (waiting for review: ${waitingForReview})`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-issue-history-'));
  let view, current = identity(), optionalMissing = false, authorized = true;
  t.after(async () => { await view?.close(); await fs.rm(root, { recursive: true, force: true }); });
  const seen = [];
  const fixture = { sessionId: 'task-execution:req', id: 'task-execution:req', taskId: 'req',
    ref: 'candidate', ownerClientId: 'desktop', workflow: true, canSend: false, canContinue: false,
    adapterId: 'codex', target: { runnerId: 'runner', runnerKind: 'work-computer' }, title: 'Fix Issue', at: 100 };
  const baseRow = { sessionId: 'actual-chat', taskId: 'req', ref: 'user-chat', title: 'User conversation' };
  const request = async (_, route, options) => {
    seen.push({route, options});
    if (route.startsWith('/cloud-conversations/issue-executions?')) {
      if (optionalMissing) throw Object.assign(Error('old Hub'), {status: 404});
      return { chats: [fixture, { ...fixture, id:'task-execution:bad', sessionId:'task-execution:bad', taskId:'bad',
        ownerClientId:'another-device' }] };
    }
    if (route.startsWith('/cloud-conversations?')) return { chats: [baseRow, {id: 'cloud-task:req', taskId:'req', ref:''}] };
    if (route === '/tasks/req') return { id:'req', kind:'requirement', title:'Fix Issue',
      workRouting:{issueDelivery:{state:'started',runId:'workflow'}} };
    if (route.includes('/ai-session?')) {
      assert.equal(new URL(route, 'https://test.invalid').searchParams.get('ref'), 'candidate');
      return {ok:true,ref:'candidate',taskId:'req',runnerId:'runner',runnerClientId:'desktop',status:'done',
        workflowRunId:'workflow',engine:'codex',canSend:false,canStartFollowup:authorized && !waitingForReview,
        canOpenHistoryCopy:authorized && waitingForReview,executionContext:{strategy:'workflow',
          location:{mode:'remote'},runner:{runnerId:'runner',clientId:'desktop'}}, last:1, persistedThrough:1,
        items:[{seq:1,kind:'say',text:optionalMissing ? 'Other account result' : 'Fixture completed'}]};
    }
    if (route.endsWith('/attachments')) return [];
    assert.fail(route);
  };
  const service = () => create({ app:{getPath:()=>root}, remoteDirectory:true, identityOf:async()=>current,
    request, interval:60000 });
  const controller = service();
  const rows = (await controller.history()).chats;
  assert.deepEqual(rows.map(row=>row.id).sort(), ['actual-chat','task-execution:req']);
  assert.equal(rows.find(row=>row.id === fixture.id).readOnly, true);
  assert.equal((await controller.historyEntry(fixture.id)).ownerClientId, 'desktop');
  view = await controller.reopen(fixture.id, 'window');
  assert.equal(view.snapshot().cloudHandoff.ref, 'candidate');
  // The second open restores forms from the already attached desktop handle.
  const app = { getPath: () => root };
  const access = require('../main/conversation/history-access');
  const cardStore = require('../main/conversation/work-conversation-cards').create({
    app, identityOf: () => current, session: { findBySessionId: id => id === fixture.id ? view : null },
  });
  const forms = await cardStore.read(fixture.id);
  assert.equal(forms.ok, true, forms.reason);
  assert.equal(view.ref, 'window');
  assert.equal(view.historyRow().ref, 'candidate');
  assert.equal(view.historyRow().ownerClientId, current.clientId);
  assert.throws(() => access.assertReadable(app, fixture.id, access.actor(app, identity('bob')), view.historyRow()));

  for (let i = 0; i < 100 && !view.snapshot().cloudHandoff.canOpenHistoryCopy; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(view.snapshot().cloudHandoff.canOpenHistoryCopy, true);
  assert.ok(view.snapshot().messages.some(row=>row.blocks?.some(block=>block.text==='Fixture completed')));
  assert.equal(view.snapshot().historyRecovery?.reasonCode, waitingForReview ? undefined : 'HISTORY_CACHED_TASK_COPY');
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => current);
  const sender = { mainFrame: {} }, event = { sender, senderFrame: sender.mainFrame };
  view.attachedWindow = { webContents: sender };
  const sharedHistory = require('../main/conversation/shared-history.cjs').create({
    app, identityOf: () => current, session: { findBySessionId: () => null },
    store: require('../main/conversation/replica-store.cjs').create(':memory:'),
  });
  t.after(() => sharedHistory.close());
  const broker = require('../main/pi-session/open-session-workdir.cjs').create({
    app, session: { get: ref => ref === view.ref ? view : null }, sharedHistory, isRemote: () => true,
    shell: { openPath: () => assert.fail('A remote view cannot authorize opening a directory') },
  });
  const draft = () => broker(event, view.ref, 'new-chat');
  const settledCopy = () => broker(event, view.ref, 'settled-history');
  const copy = await settledCopy();
  assert.equal(copy.ok, true, copy.reason);
  const copied = await sharedHistory.indexedRow(copy.chatId);
  assert.equal(copied.source.id, fixture.id);
  assert.equal(copied.ref, 'candidate');
  assert.equal(copied.capturedRunRef, 'candidate');
  const { prefix, savedCopy, savedCopyRunRef } = await sharedHistory.prepareSavedContinuation(copy.chatId);
  assert.ok(prefix.messages.some(row => row.blocks?.some(block => block.text === 'Fixture completed')));
  const segments = require('../main/conversation/runtime-segments');
  const manifest = { version: 1, id: copy.chatId, owner: segments.scope(current), savedCopy, savedCopyRunRef,
    active: { adapterId: 'codex', sessionId: 'continued-locally' }, prefix, segments: [], cwd: root, at: Date.now() };
  await segments.save(app, manifest);
  await sharedHistory.promoteSavedCopy(manifest, current);
  t.mock.method(sharedHistory, 'capture', () => assert.fail('A continued conversation cannot be replaced'));
  assert.deepEqual(await settledCopy(), copy, 'The same verified run returns to its existing continuation');
  for (const savedCopyRunRef of ['', 'other-run']) {
    await segments.save(app, { ...manifest, savedCopyRunRef });
    assert.equal((await settledCopy()).ok, false);
  }
  await segments.save(app, manifest);
  const followup = await draft();
  assert.equal(followup.ok, !waitingForReview, 'Only a finished workflow grants the separate follow-up action');
  if (!waitingForReview) {
    assert.equal(followup.cwd, undefined);
    assert.equal(followup.continuation.adapterId, 'codex');
    assert.match(followup.continuation.contextPrompt, /Fixture completed/);
  }
  assert.equal((await broker(event, view.ref)).ok, false);
  authorized = false;
  assert.equal((await settledCopy()).ok, false);
  assert.equal((await draft()).ok, false, 'refreshed Hub authorization wins over a visible composer');
  assert.equal(view.snapshot().historyRecovery, undefined);
  authorized = true;
  await controller.refreshTaskExecution(fixture.id, true);
  current = identity('bob');
  assert.equal((await settledCopy()).ok, false);
  assert.equal((await draft()).ok, false);
  current = identity();
  assert.equal((await view.send('continue')).ok,false);
  assert.equal((await view.cancel()).ok,false);
  assert.equal(seen.some(({options})=>options?.method==='POST'),false);
  assert.equal((await controller.forget(fixture.id)).ok,false);
  await view.close(); view=null;
  current=identity('bob');
  await assert.rejects(controller.reopen(fixture.id, 'other-account'));
  optionalMissing=true;
  assert.deepEqual((await service().history()).chats.map(row=>row.id), ['actual-chat','cloud-task:req']);
  // Even when two test Hubs have identical task/Runner IDs, replay journals are account-scoped.
  const second=service();
  optionalMissing=false;
  await second.history();
  optionalMissing=true;
  view=await second.reopen(fixture.id,'other-profile-window');
  for(let i=0;i<50&&!view.snapshot().messages.length;i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(view.snapshot().messages.flatMap(row=>(row.blocks||[]).map(b=>b.text)), ['Other account result']);
});

test('only a proven empty sync placeholder yields to its Issue history entry', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'soduwork-issue-shadow-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const current=identity();
  const scope=require('../main/conversation/cloud-execution-sync').scope(current);
  const owner=require('../main/platform-connections/runtime.cjs').connectionScope(current);
  const hash=value=>require('node:crypto').createHash('sha256').update(value).digest('hex');
  const receipts=path.join(root,'conversation-handoffs');
  await fs.mkdir(receipts);
  for(const [id,ref] of [['empty',''],['real','user-ref']]) {
    const transferId=hash(scope+'\0'+id), sessionId='cloud-sync-'+transferId.slice(0,40);
    await fs.writeFile(path.join(receipts,hash(sessionId)+'.json'),JSON.stringify({
      taskId:'req', ref, owner, syncOwner:scope, syncId:id, transferId, sessionId,
      phase:'committed',entryKind:'cloud',title:id,syncState:{ref,cursor:0,pages:[]}}));
  }
  const controller=create({app:{getPath:()=>root},identityOf:async()=>current,remoteDirectory:true,
    request:async(_,url)=>({chats:url.includes('/issue-executions')?[{
      id:'task-execution:req',sessionId:'task-execution:req',taskId:'req',ref:'actual',title:'Issue',
      target:{runnerId:'runner'},ownerClientId:'desktop',workflow:true,canSend:false,canContinue:false}]:[]})});
  assert.deepEqual((await controller.history()).chats.map(row=>row.title).sort(), ['Issue','real']);
  assert.equal((await fs.readdir(receipts)).length,2);
});

test('a newer Hub state updates only the matching cached execution without dismissing approvals', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-history-receipt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const actor = identity(), owner = require('../main/platform-connections/runtime.cjs').connectionScope(actor);
  const receipts = path.join(root, 'conversation-handoffs');
  await fs.mkdir(receipts);
  const chats = [];
  for (const key of ['matching', 'other-ref', 'other-runner', 'older', 'pending', 'multiple', 'fresh-page']) {
    const sessionId = 'cached-' + key, taskId = 'task-' + key;
    const file = require('node:crypto').createHash('sha256').update(sessionId).digest('hex') + '.json';
    await fs.writeFile(path.join(receipts, file), JSON.stringify({ sessionId, taskId, ref: 'run', transferId: key,
      owner, entryKind: 'cloud', phase: 'committed', at: 100, title: key, remoteState: 'running',
      target: key === 'other-runner' ? { runnerKind: 'cloud', runnerId: 'another' } : null,
      remoteStateAt: key === 'fresh-page' ? 300 : undefined,
      cloudApprovals: key === 'pending' ? [{ id: 'approval' }] : [] }));
    chats.push({ sessionId: 'remote-' + key, taskId, ref: key === 'other-ref' ? 'previous' : 'run',
      state: 'interrupted', at: key === 'older' ? 50 : 200, target: { runnerId: 'pc', runnerKind: 'work-computer' } });
    if (key === 'multiple') chats.push({ ...chats.at(-1), at: 300, state: 'failed', sessionId: 'latest' });
  }
  const controller = create({ app: { getPath: () => root }, identityOf: () => actor, remoteDirectory: true,
    request: async (_, route) => ({ chats: route.startsWith('/cloud-conversations?') ? chats : [] }) });
  const rows = (await controller.history()).chats;
  assert.equal(rows.length, 7);
  const row = key => rows.find(item => item.id === 'cached-' + key);
  assert.equal(row('matching').state, 'interrupted');
  assert.equal(row('matching').location, 'work-computer');
  assert.equal(row('other-ref').state, 'running');
  assert.equal(row('other-runner').state, 'running');
  assert.equal(row('other-runner').location, 'cloud');
  assert.equal(row('multiple').state, 'failed');
  assert.equal(row('fresh-page').state, 'running');
  assert.equal(row('older').state, 'running');
  assert.equal(row('pending').state, 'waiting');
});

test('a verified remote alias repairs the visible title of a legacy receipt for the same task', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-legacy-label-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const actor = identity(), sessionId = 'cloud-sync-old', taskId = 'task-old', ref = 'run-old';
  const receipts = path.join(root, 'conversation-handoffs');
  await fs.mkdir(receipts);
  const file = require('node:crypto').createHash('sha256').update(sessionId).digest('hex') + '.json';
  await fs.writeFile(path.join(receipts, file), JSON.stringify({ sessionId, taskId, ref, transferId: 'old',
    entryKind: 'cloud', phase: 'committed', title: '云端会话', titleFromContent: false,
    owner: require('../main/platform-connections/runtime.cjs').connectionScope(actor) }));
  const cloud = create({ app: { getPath: () => root }, identityOf: () => actor, remoteDirectory: true,
    request: async (_, route) => {
      if (route.startsWith('/cloud-conversations?')) return { chats: [{ sessionId: 'mobile-old', taskId, ref,
        title: '云端会话', titleFromContent: true, adapterId: 'pi' }] };
      if (route.includes('/ai-session?')) return { ref, status: 'running', last: 1, persistedThrough: 1,
        hasMore: false, items: [{ seq: 1, kind: 'user', text: 'Original mobile request' }] };
      assert.fail('Unexpected request ' + route);
    } });
  const before = (await cloud.history({ includeAliases: true })).chats;
  assert.deepEqual(before.map(row => row.titleFromContent), [true, true]);
  const view = await cloud.reopen('mobile-old', 'remote-alias');
  t.after(() => view.close());
  for (let i = 0; view.historyRow().titleFromContent && i < 100; ++i) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(view.historyRow().title, 'Original mobile request');
  assert.equal(view.historyRow().titleFromContent, false);
  const [receipt] = (await cloud.history()).chats;
  assert.equal(receipt.id, sessionId);
  assert.equal(receipt.title, view.historyRow().title);
  assert.equal(receipt.titleFromContent, false);
});

test('remote directory and persisted sync receipt expose one history row per task', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-cloud-history-alias-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const actor = identity(), cachedId = 'cloud-sync-cached-p3';
  const receiptRoot = path.join(root, 'conversation-handoffs');
  await fs.mkdir(receiptRoot);
  const filename = require('node:crypto').createHash('sha256').update(cachedId).digest('hex') + '.json';
  await fs.writeFile(path.join(receiptRoot, filename), JSON.stringify({
    sessionId: cachedId, taskId: 'task-p3', syncId: 'sync-p3', transferId: 'p3-transfer', entryKind: 'cloud', title: 'P3',
    owner: require('../main/platform-connections/runtime.cjs').connectionScope(actor),
    phase: 'committed', adapterId: 'pi', at: 100,
  }));
  let latest, messages = [];
  const openController = () => create({ app: { getPath: () => root }, identityOf: async () => actor,
    remoteDirectory: true, request: async (_, route) => {
      if (route.startsWith('/cloud-execution-sync/')) {
        const url = new URL(route, 'http://test.invalid');
        assert.equal(url.pathname, '/cloud-execution-sync/sync-p3');
        assert.equal(url.searchParams.has('ref'), false);
        return { ok: true, conversation: { id: 'sync-p3', receipt: { taskId: 'task-p3' } }, page: latest, messages };
      }
      return {ok: true, chats: [
      {sessionId: 'mobile-p3', taskId: 'task-p3', ref: 'run-p3', title: '自动验收 · P3 · 第2版',
        conversationReview: {mode: 'auto', taskId: 'requirement', artifactSeq: 2}, canSend: true},
      {sessionId: 'mobile-other', taskId: 'task-other', ref: 'run-other', title: 'P3', canSend: true},
      ]};
    } });
  const controller = openController();
  const result = await controller.history();
  assert.deepEqual(result.chats.map(row => row.id), [cachedId, 'mobile-other']);
  assert.deepEqual(result.chats[0].historyAliasIds, ['mobile-p3']);
  assert.equal(result.chats[0].title, '自动验收 · P3 · 第2版', 'old replay receipt must not erase the authoritative review label');
  assert.equal(result.chats[0].titleFromContent, false);
  assert.equal(result.chats[1].title, 'P3', 'namesake ordinary conversation is unchanged');

  // Work cards are restored before opening the passive execution view. A
  // previously rendered directory ID must remain resolvable after sync wins
  // sidebar deduplication, without ever starting a local model session.
  const app = { getPath: () => root };
  const bridge = require('../main/agent-runtime/pi-session-bridge').createPiSessionBridge({
    app, runnerAdapters: [], sessionModule: {
      probe: async () => ({ ok: true }),
      history: async () => ({ ok: true, chats: [] }),
      historyEntry: async () => ({ ok: false, notFound: true }),
      open: async () => assert.fail('history lookup must not start execution'),
    },
  });
  t.after(() => bridge.dispose());
  const cards = require('../main/conversation/work-conversation-cards').create({
    app, session: bridge, identityOf: async () => actor,
  });
  bridge.setExternalHistory({ history: () => controller.history() });
  assert.equal((await cards.read('mobile-p3')).ok, false, 'deduplicated inventory reproduces the opening failure');
  bridge.setExternalHistory(controller);
  const restored = await cards.read('mobile-p3');
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.presence.id, 'mobile-p3');
  assert.equal(restored.presence.taskId, 'task-p3');
  assert.deepEqual(restored.cards, []);
  assert.equal((await cards.read('unknown-same-title')).ok, false);
  const resolved = await bridge.archivedConversation(app, 'mobile-p3');
  const access = require('../main/conversation/history-access');
  assert.doesNotThrow(() => access.assertOwner(app, 'mobile-p3', access.actor(app, actor), resolved));
  assert.throws(() => access.assertOwner(app, 'mobile-p3', access.actor(app, identity('bob')), resolved));
  assert.throws(() => access.assertOwner(app, 'mobile-p3', access.actor(app,
    { ...actor, hub: 'http://127.0.0.1:18990' }), resolved));
  assert.deepEqual((await controller.history()).chats.map(row => row.id), [cachedId, 'mobile-other']);
  for (const status of ['queued', 'dispatching', 'running']) {
    latest = { ok: true, ref: 'newer-round', status, done: true };
    await assert.rejects(controller.forget(cachedId), /仍在执行/);
  }
  for (const fields of [{ status: 'unknown' }, { status: 'done', liveError: 'offline' },
    { status: 'done', taskId: 'wrong-task' }, { ok: false }]) {
    latest = { ok: true, ref: 'newer-round', ...fields };
    await assert.rejects(controller.forget(cachedId), /无法确认/);
  }
  assert.deepEqual((await controller.history()).chats.map(row => row.id), [cachedId, 'mobile-other']);
  latest = { ok: true, ref: 'newer-round', status: 'done', liveError: 'offline',
    persisted: true, taskId: 'task-p3', finishedAt: '2026-11-03T07:46:00Z' };
  messages = [{ phase: 'sending' }];
  await assert.rejects(controller.forget(cachedId), /待处理/);
  messages = [];
  assert.deepEqual(await controller.forget(cachedId), { ok: true, id: cachedId });
  assert.deepEqual((await controller.history({ includeAliases: true })).chats.map(row => row.id), ['mobile-other']);
  assert.deepEqual((await openController().history()).chats.map(row => row.id), ['mobile-other']);
});
