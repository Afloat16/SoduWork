'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./renderer-source.cjs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(status = 'todo') {
  const storage = new Map(), reads = [], opened = [], sent = [];
  let owner = 'alice';
  const global = { document: { getElementById: () => null }, setTimeout: () => 1,
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    SoduWorkAPI: { taskStorageKey: () => owner,
      getTask: id => new Promise((resolve, reject) => reads.push({ id, resolve, reject })) } };
  global.window = global;
  vm.createContext(global);
  for (const name of ['chat-collaboration-store.js', 'chat-task-controller.js', 'chat-task-session.js',
    'chat-collaboration.js', 'chat-acceptance-results.js', 'chat-send-queue.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/panels', name), 'utf8'), global);
  }
  global.ChatCollaborationStore.upsertTask('draft', {
    taskId: 'requirement', title: 'Saved requirement', status, adapterId: 'pi',
  });
  const ctx = { _sessionId: 'draft', _ref: '', _viewEpoch: 1,
    _sessionOptions: { adapterId: 'pi', modelName: 'chosen-model', reasoningEffort: 'high' },
    _snap: { status: 'idle', workOnly: true }, _collabTasks: new Map(), _collabStarts: new Set(),
    _collabPollTimer: 1, _render() {}, refreshHistory() {},
    _api: () => ({ bindTask: async () => ({ ok: true }) }),
    _ensure: async () => { opened.push({ ...ctx._sessionOptions }); ctx._ref = 'runtime'; return true; },
    _workModel: () => ctx._sessionOptions.modelName,
    _send: async (text, options) => { sent.push({ text, options }); return true; } };
  const controller = global.ChatTaskController.create(ctx);
  controller._restoreCollaboration('draft');
  return { ctx, controller, reads, opened, sent, global, owner: value => { owner = value; },
    start: options => controller._startTask(ctx._collabTasks.get('requirement').task, options) };
}

const task = extra => ({ id: 'requirement', title: 'Saved requirement', note: 'Full requirement details',
  status: 'todo', triageStage: 'ready', workRouting: {}, ...extra });

function history(status = 'completed') {
  const f = fixture(status), {ctx, global, controller} = f;
  const host = { querySelectorAll: () => [], querySelector: () => null };
  const queue = { dataset: {}, classList: { add() {}, toggle() {} } };
  Object.assign(ctx, controller, global.ChatSendQueue.create(ctx), {
    _snap: { localReplica: true, execution: { requirementPreview: true }, messages: [{role:'user'}] },
    _localQueue: [], _queueHistoryOpen: true, esc: String,
    _collabView: global.ChatCollaboration.create({ host }),
    _render() {
      ctx._collabView.render(ctx._collabState());
      ctx._renderQueue({querySelector: () => queue});
    },
  });
  global.TaskTraceApproval = { html: () => assert.fail('a completed approval cannot become actionable') };
  const helper = global.ChatAcceptanceResults.create(ctx, { invalidate: ctx._render });
  const entry = ctx._collabTasks.get('requirement');
  const open = () => ctx._collabAction('open-task', {taskId: entry.taskId});
  const restore = () => helper.timeline([entry], ctx._snap.messages);
  return {...f, host, queue, entry, open, restore};
}

const reviewed = task({status:'done', requirementStage:'delivered', reviewedAt:100, updatedAt:110,
  acceptanceCriteria:['Check the saved file'], actualStart:1000, actualEnd:65000});

test('returning to a completed conversation restores the receipt and dossier without starting a task', async () => {
  const f = history();
  let traces = 0;
  f.global.SoduWorkAPI.taskTrace = async () => {
    traces++;
    return {trace:{task:{...reviewed, actualStart:null, actualEnd:null}, approvals:[],
      execution:{sessions:[{startedAt:1000,finishedAt:65000}]}}};
  };
  f.restore(); f.restore();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(traces,1);
  assert.equal(f.reads.length,0);
  assert.match(f.queue.innerHTML,/已验收 · 已办结/);
  const opening = f.open();
  assert.match(f.host.innerHTML,/Full requirement details/);
  assert.match(f.host.innerHTML,/Check the saved file/);
  assert.match(f.host.innerHTML,/1 分 4 秒/);
  f.reads[0].resolve(reviewed);
  await opening;
  assert.equal(f.entry.task.workRouting,undefined,'viewing a receipt cannot grant execution authority');
  assert.equal(f.entry.trace,null,'no approval controls in a completed receipt');
  assert.deepEqual([f.sent.length,f.opened.length],[0,0]);
});

test('opening a restored detail rechecks Hub once, tolerates offline, and retries on the next click', async () => {
  const f = history();
  f.ctx._snap = {execution:{}};
  const first = f.open();
  f.open();
  assert.equal(f.reads.length,1);
  f.reads[0].reject(Error('offline'));
  await first;
  const next = f.open();
  f.reads[1].resolve(reviewed);
  await next;
  assert.match(f.host.innerHTML,/Full requirement details/);
  assert.match(f.host.innerHTML,/Check the saved file/);
  assert.match(f.host.innerHTML,/1 分 4 秒/);
  assert.match(f.queue.innerHTML,/已验收 · 已办结/);
  assert.equal(f.reads.length,2);
});

test('a late preview trace cannot undo the current detail or expose stale review controls', async () => {
  const f = history();
  let finish;
  f.global.SoduWorkAPI.taskTrace = () => new Promise(resolve => { finish = resolve; });
  f.restore();
  await Promise.resolve();
  const opening = f.open();
  f.reads[0].resolve(reviewed);
  await opening;
  finish({task:task({note:'Older brief',updatedAt:20}), approvals:[{action:'review',status:'pending',id:'old'}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.host.innerHTML,/Full requirement details/);
  assert.match(f.queue.innerHTML,/已验收 · 已办结/);
  assert.equal(f.entry.trace,null);
});

test('a sparse binding recovers its completion status after access is restored', async () => {
  const f = history('');
  const first = f.open();
  f.reads[0].reject(Object.assign(Error('denied'),{status:403}));
  await first;
  const retry = f.open();
  f.reads[1].resolve(reviewed);
  await retry;
  assert.match(f.queue.innerHTML,/已验收 · 已办结/);
  assert.match(f.host.innerHTML,/Full requirement details/);
  assert.match(f.host.innerHTML,/ncollab-dossier-status is-completed/);
  assert.doesNotMatch(f.host.innerHTML,/待开始|data-collab-action="start"/);
});

test('a completed or restricted detail retires a pending preview that arrived first', async () => {
  for (const outcome of ['accepted', 'denied', 'restricted', 'review-revoked']) {
    const f = history();
    f.global.SoduWorkAPI.taskTrace = async () => ({
      task:task({status:'doing',note:'Earlier brief',updatedAt:1,requirementStage:'reviewing'}),
      approvals:[{action:'review',status:'pending',id:'previous'}],
    });
    f.restore();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.entry.verifiedPreviewReview,true);
    const opening = f.open();
    if (outcome === 'denied') f.reads[0].reject(Object.assign(Error('denied'),{status:403}));
    else if (outcome === 'restricted') f.reads[0].resolve({id:'requirement',canViewExecution:false});
    else if (outcome === 'review-revoked') f.reads[0].resolve(task({canReview:false}));
    else f.reads[0].resolve(reviewed);
    await opening;
    assert.equal(f.restore().length,0,outcome);
    assert.doesNotMatch(f.host.innerHTML,/Earlier brief/,outcome);
    if (outcome === 'accepted') assert.match(f.queue.innerHTML,/已验收 · 已办结/);
  }
});

test('a cached trace cannot grant review or execution rights missing on the confirmed board', async () => {
  const f = history();
  const brief = task({status:'doing', requirementStage:'reviewing', updatedAt:15});
  f.global.Store = { confirmedTask: () => ({...brief,readOnly:true,canReview:false}) };
  f.global.SoduWorkAPI.taskTrace = async () => ({
    task:brief, approvals:[{action:'review',status:'pending',id:'previous'}],
  });
  f.restore();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.restore().length,0);
  assert.equal(f.entry.trace,null);
});

test('history detail reads stay with the original account, view, binding and task', async () => {
  for (const change of ['account', 'view', 'binding', 'task', 'reload']) {
    const f = history(), opening = f.open();
    assert.equal(f.reads.length,1);
    if (change === 'account') f.owner('bob');
    if (change === 'view') f.ctx._viewEpoch++;
    if (change === 'binding') f.ctx._collabTasks.set('requirement',{...f.entry});
    if (change === 'reload') f.entry.loadSeq = 5;
    f.reads[0].resolve(change === 'task' ? {...reviewed,id:'other'} : reviewed);
    await opening;
    f.ctx._render();
    assert.doesNotMatch(f.host.innerHTML,/Full requirement details/,change);
    assert.doesNotMatch(f.queue.innerHTML,/已验收/,change);
  }
  for (const flags of [{sharedOnDevice:true}, {localReplica:true}]) {
    const f = history();
    f.ctx._snap = flags;
    await f.open();
    assert.equal(f.reads.length,0);
  }
});

test('a restored index waits for full task data and preserves the draft model instead of its normalized empty model', async () => {
  const f = fixture();
  assert.equal(f.ctx._collabTasks.get('requirement').task.model, '', 'real index normalizes missing model');
  assert.equal(f.reads.length, 0, 'ordinary history restores only local task labels');
  const first = f.start();
  assert.equal(f.opened.length, 0, 'index metadata must not initialize a runtime');
  assert.equal(await f.start(), false, 'the pending authority check also deduplicates clicks');
  assert.equal(f.reads.length, 1, 'only the explicit execution reads the requirement');
  f.reads[0].resolve(task());
  assert.equal(await first, true);
  assert.equal(f.opened.length, 1);
  assert.equal(f.opened[0].modelName, 'chosen-model');
  assert.equal(f.opened[0].reasoningEffort, 'high');
  assert.equal(f.sent[0].text, 'Full requirement details');
});

for (const [label, saved, options, expected] of [
  ['top-level normalized default', { model: '', reasoningEffort: '' }, {}, 'chosen-model'],
  ['saved explicit model', { model: 'saved-model' }, {}, 'saved-model'],
  ['saved execution default', { executionContext: { model: '' } }, {}, ''],
  ['saved execution model', { executionContext: { model: 'context-model' } }, {}, 'context-model'],
  ['requested default', { model: 'saved-model' }, { taskExecution: { model: '' } }, ''],
]) test(label + ' retains its intended precedence after index recovery', async () => {
  const f = fixture(), pending = f.start(options);
  assert.equal(f.opened.length, 0);
  f.reads[0].resolve(task(saved));
  assert.equal(await pending, true);
  assert.equal(f.opened[0].modelName, expected);
});

test('a failed index refresh preserves the draft and releases the start lock for retry', async () => {
  const f = fixture(), pending = f.start();
  assert.equal(f.reads.length, 1);
  f.reads[0].reject(Error('offline'));
  assert.equal(await pending, false);
  assert.equal(f.opened.length, 0);
  assert.equal(f.ctx._sessionOptions.modelName, 'chosen-model');
  assert.equal(f.ctx._collabStarts.size, 0);
  assert.match(f.ctx._taskOpenError, /offline/);
  const retry = f.start();
  f.reads[1].resolve(task());
  assert.equal(await retry, true);
  assert.equal(f.opened[0].modelName, 'chosen-model');
});

test('removing an indexed requirement while its start is waiting cancels that start', async () => {
  const f = fixture(), pending = f.start();
  f.ctx._collabTasks.get('requirement').queueRemoved = true;
  f.reads[0].resolve(task());
  assert.equal(await pending, false);
  assert.equal(f.opened.length, 0);
  assert.equal(f.ctx._collabStarts.size, 0);
  assert.equal(f.ctx._collabTasks.get('requirement').queueRemoved, true);
});

test('a delayed index read cannot follow a changed session id before view teardown', async () => {
  const f = fixture(), pending = f.start();
  f.ctx._sessionId = 'another-draft';
  f.reads[0].resolve(task());
  assert.equal(await pending, false);
  assert.equal(f.opened.length, 0);
});

for (const change of ['session', 'account']) test('late index authority response cannot affect another ' + change, async () => {
  const f = fixture(), pending = f.start(), priorStarts = f.ctx._collabStarts;
  assert.equal(f.reads.length, 1);
  if (change === 'session') { f.ctx._viewEpoch++; f.ctx._sessionId = 'new-draft'; }
  else f.owner('bob');
  f.ctx._sessionOptions = { adapterId: 'qwen', modelName: 'new-model' };
  f.ctx._collabStarts = new Set(['requirement']);
  f.reads[0].resolve(task({ model: 'old-saved-model' }));
  assert.equal(await pending, false);
  assert.equal(f.opened.length, 0);
  assert.equal(f.ctx._sessionOptions.modelName, 'new-model');
  assert.equal(priorStarts.size, 0);
  assert.equal(f.ctx._collabStarts.has('requirement'), true, 'old cleanup must not unlock the new view');
});

for (const result of [null, task({ id: 'wrong-task' }), task({ readOnly: true }), task({ canViewExecution: false })]) {
  test('an unavailable or mismatched task cannot start from the restored index: ' + JSON.stringify(result), async () => {
    const f = fixture(), pending = f.start();
    assert.equal(f.reads.length, 1);
    f.reads[0].resolve(result);
    assert.equal(await pending, false);
    assert.equal(f.opened.length, 0);
    assert.equal(f.ctx._sessionOptions.modelName, 'chosen-model');
  });
}

test('a full Hub task with no explicit model preserves the draft without an extra execution read', async () => {
  const f = fixture();
  const accepted = await f.controller._startTask(task({ model: '' }));
  assert.equal(accepted, true);
  assert.equal(f.opened[0].modelName, 'chosen-model');
  assert.equal(f.reads.length, 1, 'only the final binding refresh reads the task');
});
