'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {read, save} = require('../main/conversation/requirement-delivery-index.cjs');
const attachments = require('../main/pi-session/attachment-materialize');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-requirement-output-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = { getPath: () => dir }, hub = 'https://hub.test', owner = 'scoped-owner';
  const args = [app, hub, owner, 'conversation'];
  function published(id = 'asset', category = 'primary') {
    return { id, taskId: 'task', filename: 'index.html', role: 'output', size: 36, category,
      url: 'private-ticket', uploadedBy: 'private-user', sourceRef: 'conversation:conversation',
      evidenceMeta: { conversationId: 'conversation', identifier: 'attempt', submissionId: 'submission',
        category, round: 1, verification: { notes: 'private text' } } };
  }
  return { app, dir, owner, hub, args, published };
}

test('an owner full list and concurrent/replayed uploads retain only exact published rows on the right account and Hub', t => {
  const { args, app, hub, owner, published } = fixture(t);
  save(...args, 'task', [published('older'), { ...published('other'), taskId: 'foreign' },
    published('process', 'evidence'), { ...published('x'), sourceRef: 'different' }]);
  const before = read(...args);
  assert.deepEqual(before.indexedTaskIds, []);
  assert.deepEqual(before.tasks.task.map(row => row.id), ['older']);
  save(...args, 'task', [published('late')]);
  save(...args, 'task', [published('upload')], true, before.tasks.task);
  save(...args, 'task', [published('upload')]);
  const full = read(...args);
  assert.deepEqual(full.indexedTaskIds, ['task']);
  assert.deepEqual(full.tasks.task.map(row => row.id), ['late', 'upload']);
  assert.doesNotMatch(JSON.stringify(full), /private-ticket|private-user|private text|verification/);
  for (const scope of [[app, hub, 'other', 'conversation'], [app, hub + '/another', owner, 'conversation'],
    [app, hub, owner, 'another']]) assert.deepEqual(read(...scope).tasks, {});
  save(...args, 'task', null);
  assert.deepEqual(read(...args).indexedTaskIds, []);
  assert.equal(read(...args).tasks.task.length, 2);
});

test('reopening revalidates a saved empty list after a delivery committed without its response', async t => {
  const f = fixture(t), identity = { hub: f.hub, clientId: 'device', session: 'fixture' };
  const handle = { sessionId: 'conversation', localReplica: true, readOnly: true, requirementPreview: {taskIds: ['task']},
    snapshot: () => ({historyOutputTaskIds: ['task']}) };
  let calls = 0, current = handle, rows = [];
  const service = attachments.create({ app: f.app, identityOf: async () => identity, ownerOf: () => f.owner,
    sessionOf: () => current, fetch: async () => { calls++; return Response.json(rows); } });
  const both = await Promise.all([service.requirementDeliveryReceipts('ref', 'task'), service.requirementDeliveryReceipts('ref', 'task')]);
  assert.deepEqual(both, [[], []]);
  await service.requirementDeliveryReceipts('ref', 'task');
  assert.equal(calls, 1);
  assert.deepEqual(read(...f.args).indexedTaskIds, ['task']);
  rows = [f.published()];
  current = { ...handle };
  const reopened = await service.requirementDeliveryReceipts('ref', 'task');
  assert.deepEqual(reopened.map(row => row.id), ['asset']);
  assert.deepEqual(read(...f.args).tasks.task, reopened);
  assert.deepEqual(await service.requirementDeliveryReceipts('ref', 'task'), reopened);
  assert.equal(calls, 2);
  current = { ...handle, requirementPreview: undefined };
  await assert.rejects(service.requirementDeliveryReceipts('ref','task'));
  assert.equal(calls, 2);
});

test('an offline reopen preserves the last published delivery index', async t => {
  const f = fixture(t), identity = { hub: f.hub, clientId: 'device', session: 'fixture' };
  const handle = { sessionId: 'conversation', localReplica: true, readOnly: true, requirementPreview: {taskIds: ['task']},
    snapshot: () => ({historyOutputTaskIds: ['task']}) };
  save(...f.args, 'task', [f.published()], true);
  const saved = read(...f.args);
  const service = attachments.create({ app: f.app, identityOf: async () => identity, ownerOf: () => f.owner,
    sessionOf: () => handle, fetch: async () => { throw Error('offline'); } });
  await assert.rejects(service.requirementDeliveryReceipts('ref', 'task'), /offline/);
  assert.deepEqual(read(...f.args), saved);
});

test('a delayed history refresh cannot restore a receipt removed by a newer refresh', async t => {
  const f = fixture(t), identity = { hub: f.hub, clientId: 'device', session: 'fixture' };
  const handle = { sessionId: 'conversation', localReplica: true, readOnly: true, requirementPreview: {taskIds: ['task']},
    snapshot: () => ({historyOutputTaskIds: ['task']}) };
  const handles = new Map([['older', handle], ['newer', { ...handle }]]);
  const original = f.published();
  save(...f.args, 'task', [original], true);
  let ready, release, calls = 0;
  const started = new Promise(resolve => { ready = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  const service = attachments.create({ app: f.app, identityOf: async () => identity, ownerOf: () => f.owner,
    sessionOf: ref => handles.get(ref), fetch: async () => {
      if (++calls !== 1) return Response.json([]);
      ready(); await delayed;
      return Response.json([original]);
    } });
  const older = service.requirementDeliveryReceipts('older', 'task');
  await started;
  assert.deepEqual(await service.requirementDeliveryReceipts('newer', 'task'), []);
  release();
  assert.deepEqual(await older, []);
  assert.deepEqual(read(...f.args).tasks.task, []);
  assert.equal(calls, 2);
});

test('a failed or account-switched legacy backfill never certifies an empty or stale index', async t => {
  const f = fixture(t), identity = { hub: f.hub, clientId: 'device', session: 'fixture' };
  const handle = { sessionId: 'conversation', localReplica: true, readOnly: true, requirementPreview: {taskIds: ['task']},
    snapshot: () => ({historyOutputTaskIds: ['task']}) };
  let owner = f.owner, status = 403;
  const service = attachments.create({ app: f.app, identityOf: async () => identity, ownerOf: () => owner, sessionOf: () => handle,
    fetch: async () => {
      if (status === 200) owner = 'different';
      return Response.json([f.published()], {status});
    } });
  await assert.rejects(service.requirementDeliveryReceipts('ref','task'), /403/);
  status = 200;
  await assert.rejects(service.requirementDeliveryReceipts('ref','task'), /账号/);
  assert.deepEqual(read(...f.args).tasks, {});
});

test('new native execution indexes its existing input list then appends the confirmed output without a second list request', async t => {
  const f = fixture(t), now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(JSON.stringify({typ: 'device', uid: 'owner', cid: 'device', iat: now, exp: now + 3600})).toString('base64url');
  const identity = {hub: f.hub, clientId: 'device', session: claims + '.' + 'a'.repeat(64)};
  const owner = require('../main/platform-connections/runtime.cjs').scope(identity);
  let lists = 0, deliveries = 0;
  const item = path.join(f.dir, 'index.html');
  fs.writeFileSync(item, '<!doctype html><title>Report</title>');
  t.mock.method(require('../main/conversation/artifact-runtime'), 'snapshotAsync', () => ({
    items: [{path: item, name: 'index.html', relative: 'index.html', changedInTurn: true}] }));
  t.mock.method(global, 'fetch', async (url, opts) => {
    if (String(url).endsWith('/attachments')) { lists++; return Response.json([]); }
    if (String(url).endsWith('/conversation-delivery')) {
      deliveries++;
      assert.equal(opts.body.get('includeOutputIndex'), 'true');
      return Response.json({ok: true, outputIndex: [f.published()]});
    }
    if (String(url).endsWith('/conversation-turn')) return Response.json({turn: {state: 'queued'}, task: {id:'task'}});
    return Response.json({id: 'task', title: 'Task'});
  });
  const execution = await require('../main/pi-session/task-input').prepare(identity, 'task', 'conversation', 'attempt', 'Build report',
    {}, {app: f.app, handle: {sessionId: 'conversation'}});
  assert.deepEqual(read(f.app, f.hub, owner, 'conversation'), {tasks:{task:[]}, indexedTaskIds:['task']});
  await execution.beforeTurn();
  await execution.afterTurn('completed');
  assert.equal(lists, 1);
  assert.equal(deliveries, 1);
  const saved = read(f.app, f.hub, owner, 'conversation');
  assert.deepEqual(saved.indexedTaskIds, ['task']);
  assert.equal(saved.tasks.task[0].evidenceMeta.submissionId, 'submission');
});
