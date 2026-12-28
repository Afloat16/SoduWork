'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setImmediate: nextTurn } = require('node:timers/promises');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const activity = read('components/pet/companion-activity.js');
function overlay(initial = [], readLive = async () => []) {
  const events = new Map(), timers = new Map(), changes = [], skin = [];
  let notify, reads = 0;
  const ctx = {
    tasks: initial, cfg: {}, renderPetSVG() {}, getPetShadowColor: null,
    pet: { classList: { contains() {}, toggle() {} }, querySelector() { return null; } },
    SoduWorkPetSkin: { setState(state) { skin.push(state); } },
    CompanionHost: { sync(state, fallback) { changes.push({ state, fallback }); } },
    soduWorkAPI: {
      getCompanionActivity() { reads++; return readLive(); },
      onCompanionActivity(fn) { notify = fn; return () => { notify = null; }; },
    },
    addEventListener(name, fn) { events.set(name, fn); },
    removeEventListener(name, fn) { if (events.get(name) === fn) events.delete(name); },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  const ui = read('components/pet/pet-ui.js');
  vm.runInContext(ui.slice(ui.indexOf('function updatePet()'), ui.indexOf('function _toggleTasks()')), ctx);
  vm.runInContext(activity, ctx);
  ctx.updatePet();
  function event(name, detail) { events.get(name)?.({ detail }); }
  return {
    changes, skin, timers, event, ctx,
    reads: () => reads,
    connected: () => Boolean(notify),
    state: () => changes.at(-1).state,
    send: (key, state, taskId, chatId) => notify?.({ key, state, taskId, chatId }),
    action: eventId => {
      const target = ctx.CompanionActivity.action(eventId);
      return target && { ...target };
    },
    runner: (ref, status, seq, taskId = 'task') => event('soduwork-work-execution', {
      type: 'execution.updated', taskId, session: { ref, status, seq },
    }),
    tasks(rows) { ctx.tasks = rows; ctx.updatePet(); },
    settle() {
      for (const [fn, ms] of [...timers]) {
        assert.equal(ms, 300);
        timers.delete(fn);
        fn();
      }
    },
  };
}

test('ordinary Pi work wakes the desktop with zero tasks and leaves the static orb alone', () => {
  const h = overlay();
  assert.equal(h.state(), 'resting');
  h.send('local:pi', 'working');
  assert.equal(h.state(), 'working');
  for (let i = 0; i < 100; i++) h.send('local:pi', 'working');
  assert.equal(h.changes.length, 2);
  assert.deepEqual(h.skin, ['resting']);
  assert.equal(h.reads(), 1);
  h.tasks([]);
  h.send('local:pi', 'complete');
  assert.equal(h.state(), 'working');
  h.send('local:pi', 'working');
  h.settle();
  assert.equal(h.state(), 'working', 'handoff did not flash a celebration');
  h.send('local:pi', 'complete');
  h.settle();
  assert.deepEqual(h.changes.at(-1), { state: 'complete', fallback: 'resting' });
  h.send('local:pi', 'complete');
  assert.equal(h.timers.size, 0);
});

test('a second conversation or automation keeps working when one needs consent or finishes', () => {
  const h = overlay();
  h.send('local:first', 'working');
  h.send('local:scheduled', 'working');
  h.send('local:first', 'waiting');
  assert.equal(h.state(), 'working');
  h.send('local:scheduled', 'complete');
  assert.equal(h.state(), 'waiting');
  assert.equal(h.timers.size, 0);
  h.send('cloud:other', 'working');
  assert.equal(h.state(), 'working');
  h.send('cloud:other', 'stopped');
  assert.equal(h.state(), 'waiting');
  h.send('local:first', 'working');
  h.send('local:first', 'failed');
  h.settle();
  assert.equal(h.state(), 'failed');
  h.send('local:first', 'working');
  h.send('local:first', 'stopped');
  assert.equal(h.state(), 'resting');
  assert.equal(h.timers.size, 0);
});

test('cold history and unrelated terminal events are quiet, deletion or cancel cannot celebrate', () => {
  const h = overlay([{ id: 'past', status: 'done' }, { id: 'old', status: 'cancel' }]);
  h.send('local:history', 'complete');
  h.send('local:history', 'failed');
  h.runner('old', 'done', 10);
  assert.equal(h.state(), 'resting');
  assert.equal(h.timers.size, 0);
  h.tasks([{ id: 'open', status: 'doing' }]);
  assert.equal(h.state(), 'working');
  h.tasks([{ id: 'open', status: 'cancel' }]);
  assert.equal(h.state(), 'resting');
  h.tasks([{ id: 'open', status: 'todo' }]);
  h.tasks([{ id: 'past', status: 'done' }]);
  assert.equal(h.state(), 'resting');
  assert.equal(h.timers.size, 0);
});

test('read-only task snapshots cannot keep the companion working after login or reconnect', () => {
  const shared = { id: 'shared', status: 'doing', readOnly: true, canViewExecution: false, myRoles: [] };
  const assigned = {
    ...shared, id: 'assigned', canViewExecution: true, myRoles: ['assignee'],
    workRouting: { conversationTurn: { state: 'running', updatedAt: '2020-01-01' } },
  };
  const h = overlay([shared]);
  assert.equal(h.state(), 'ready');
  assert.equal(h.skin.at(-1), 'ready');
  h.tasks([assigned]);
  assert.equal(h.state(), 'ready');
  assert.equal(h.skin.at(-1), 'ready');
  h.tasks([shared, assigned, { id: 'restricted', status: 'doing', canViewExecution: false }]);
  h.event('soduwork-task-source', { state: 'stale' });
  h.event('soduwork-task-source', { online: true });
  assert.equal(h.state(), 'ready');
  assert.equal(h.skin.at(-1), 'ready');
  h.tasks([shared, { ...assigned, readOnly: false }]);
  assert.equal(h.state(), 'working');
  assert.equal(h.skin.at(-1), 'working');
});

test('live work still wins over read-only snapshots, including a Runner awaiting permission', () => {
  const row = { id: 'bound', status: 'doing', readOnly: true, canViewExecution: true, ai: { state: 'running' } };
  const h = overlay([row]);
  for (const key of ['local:turn', 'cloud:turn']) {
    h.send(key, 'working', row.id);
    h.tasks([row]);
    assert.equal(h.state(), 'working');
    h.send(key, 'stopped', row.id);
    assert.equal(h.state(), 'ready');
  }
  h.runner('job', 'waiting-permission', 1, row.id);
  assert.equal(h.state(), 'waiting');
  assert.deepEqual(h.action(), { kind: 'task', id: row.id });
  h.runner('job', 'running', 2, row.id);
  h.tasks([row]);
  assert.equal(h.state(), 'working');
  h.tasks([{ ...row, status: 'done' }]);
  h.settle();
  assert.deepEqual(h.changes.at(-1), { state: 'complete', fallback: 'resting' });
});

test('read-only approvals and private review invitations remain actionable', () => {
  const row = { id: 'pending', status: 'doing', readOnly: true, canViewExecution: true };
  const h = overlay([{ ...row, ai: { executionState: 'waiting_human' } }]);
  assert.equal(h.state(), 'waiting');
  assert.deepEqual(h.action(), { kind: 'task', id: row.id });
  h.tasks([{ ...row, canViewExecution: false, canReview: true, requirementStage: 'reviewing' }]);
  assert.equal(h.state(), 'waiting');
  assert.deepEqual(h.action(), { kind: 'review', id: row.id });
});

test('a static or newly selected companion cannot inherit a queued reaction', () => {
  const h = overlay();
  h.ctx.CompanionHost.activeId = null;
  h.send('local:a', 'waiting');
  h.send('local:a', 'failed');
  assert.equal(h.timers.size, 0);
  h.ctx.CompanionHost.activeId = 'tianqing';
  h.tasks([]);
  assert.equal(h.state(), 'resting');
  h.send('local:b', 'working');
  h.send('local:b', 'complete');
  h.ctx.CompanionHost.activeId = 'office-hamster';
  h.settle();
  assert.equal(h.state(), 'resting');
});

test('current execution and human review override a generic doing flag and ignore old receipts', () => {
  const task = { id: 'bound', status: 'doing' };
  const h = overlay([task]);
  h.send('local:bound', 'waiting', 'bound');
  assert.equal(h.state(), 'waiting');
  h.tasks([task, { id: 'another', status: 'todo', ai: { executionState: 'streaming' } }]);
  assert.equal(h.state(), 'working');
  h.tasks([task]);
  assert.equal(h.state(), 'waiting');
  h.send('local:bound', 'working', 'bound');
  h.send('local:bound', 'complete', 'bound');
  h.tasks([task]);
  h.settle();
  assert.deepEqual(h.changes.at(-1), { state: 'complete', fallback: 'ready' });
  const turn = state => h.tasks([{ ...task, workRouting: { conversationTurn: { state } } }]);
  turn('completed');
  assert.equal(h.timers.size, 0);
  turn('running');
  assert.equal(h.state(), 'working');
  turn('waiting');
  assert.equal(h.state(), 'waiting');
  h.tasks([{ ...task, requirementStage: 'reviewing' }]);
  assert.equal(h.state(), 'waiting');
  h.tasks([{ ...task, status: 'done' }]);
  h.settle();
  assert.deepEqual(h.changes.at(-1), { state: 'complete', fallback: 'resting' });
});

test('Runner revisions do not revive stopped jobs or overwrite another active run', () => {
  const h = overlay();
  h.runner('one', 'running', 1);
  h.runner('two', 'running', 2);
  h.runner('one', 'done', 4);
  h.runner('one', 'running', 3);
  h.runner('one', 'running', 4);
  assert.equal(h.state(), 'working');
  h.runner('two', 'cancelled', 5);
  assert.equal(h.state(), 'resting');
  assert.equal(h.timers.size, 0);
  h.runner('one', 'running', 6);
  h.runner('one', 'failed', 7);
  h.settle();
  assert.equal(h.state(), 'failed');
});

test('a review target follows the visible notice and then the latest pending notice without reading either', () => {
  const review = id => ({ id, status: 'done', requirementStage: 'reviewing', canReview: true });
  const a = review('A'), b = review('B');
  const h = overlay([a, b, { id: 'running', status: 'doing' }]);
  h.ctx.Requirements = require('../core/requirements.js');
  h.ctx.notices = [
    { taskId: 'obsolete', id: 'old', read: false },
    { taskId: 'A', folder: 'sent', id: 'sent' },
    { taskId: 'B', id: 'new', read: false },
    { taskId: 'A', serverMessageId: 'visible', read: false },
  ];
  assert.equal(h.state(), 'working');
  assert.deepEqual(h.action('mate_notice_visible'), { kind: 'review', id: 'A' });
  assert.deepEqual(h.action(), { kind: 'review', id: 'B' });
  assert.equal(h.ctx.notices.some(n => n.read), false);
  h.tasks([a, { ...b, canReview: false }]);
  assert.equal(h.action('new').id, 'A');
  for (const closed of [{ reviewedAt: 'now' }, { archivedAt: 'now' }, { requirementStage: 'closed' },
    { requirementStage: 'delivered', canReview: false }, { issueDeliveryCompleted: true }, { origin: 'conversation-handoff' }]) {
    h.tasks([{ ...a, ...closed }]);
    assert.equal(h.action(), null);
  }
  h.tasks([a, b]);
  h.event('soduwork-task-source', { state: 'stale' });
  assert.equal(h.action(), null);
  h.event('soduwork-task-source', { online: true });
  assert.equal(h.action().id, 'B');
  h.event('soduwork-client-auth-required');
  assert.equal(h.action(), null);
});

test('a delivered task stays actionable for direct review until the creator accepts it', () => {
  const task = { id: 'D', status: 'done', requirementStage: 'delivered', canReview: true, reviewedAt: null };
  const h = overlay([task]);
  h.ctx.Requirements = require('../core/requirements.js');
  assert.equal(h.ctx.Requirements.stage(task), 'reviewing');
  assert.equal(h.state(), 'waiting');
  assert.deepEqual(h.action(), { kind: 'review', id: 'D', reviewRequestId: 'direct:D' });
  assert.equal(h.action('review:previous'), null);
  for (const closed of [{ reviewedAt: 1700000000000 }, { issueDeliveryCompleted: true },
    { archivedAt: 1700000000000 }, { canReview: false }, { canReview: undefined }]) {
    h.tasks([{ ...task, ...closed }]);
    assert.equal(h.action(), null);
  }
});

test('without a matching notice the latest pending task wins for Hub timestamps and legacy dates', () => {
  const first = { id: 'first', status: 'doing', canReview: true, updatedAt: 1700000000000 };
  const h = overlay();
  h.ctx.Requirements = require('../core/requirements.js');
  for (const time of [{ updatedAt: 1800000000000 }, { created: 1800000000000 },
    { createdAt: new Date(1800000000000).toISOString() }]) {
    h.tasks([first, { id: 'second', status: 'done', canReview: true, ...time }]);
    assert.equal(h.action().id, 'second');
  }
});

test('a review invitation never opens another task or a superseded review while snapshots catch up', () => {
  const first = { id: 'first', status: 'done', canReview: true };
  const second = { id: 'second', status: 'doing', requirementStage: 'reviewing', canReview: true };
  const h = overlay([first]);
  h.send('local:session', 'waiting', undefined, 'chat-id');
  h.ctx.notices = [{ id: 'review:r2', taskId: 'second' }];
  assert.equal(h.action('review:r2'), null);
  h.tasks([first, second]);
  assert.deepEqual(h.action('review:r2'), { kind: 'review', id: 'second' });
  h.tasks([first, { ...second, reviewRequestId: 'r3', reviewArtifactId: 'a3' }]);
  assert.equal(h.action('review:r2'), null);
  assert.deepEqual(h.action('review:r3'), { kind: 'review', id: 'second', reviewRequestId: 'r3', reviewArtifactId: 'a3' });
  h.tasks([first]);
  assert.equal(h.action().id, 'first');
});

test('older review snapshots require a creator role or a known direct reviewer', () => {
  const review = { id: 'old', status: 'done', requirementStage: 'reviewing' };
  const h = overlay([review]);
  h.ctx.Requirements = require('../core/requirements.js');
  assert.equal(h.action(), null);
  h.tasks([{ ...review, myRoles: ['creator'] }]);
  assert.equal(h.action().id, 'old');
  h.ctx.__teamCap = { meId: 'me' };
  h.tasks([{ ...review, createdBy: 'me' }]);
  assert.equal(h.action().id, 'old');
  h.tasks([{ ...review, createdBy: 'me', canReview: false }]);
  assert.equal(h.action(), null);
});

test('waiting actions use public chat IDs and current task bindings, never runtime keys', async () => {
  const h = overlay([], async () => [{ key: 'local:ref', state: 'waiting', chatId: 'session-1' }]);
  await nextTurn();
  assert.deepEqual(h.action(), { kind: 'chat', id: 'session-1' });
  h.send('local:ref', 'waiting', undefined, 'session-2');
  assert.equal(h.action().id, 'session-2');
  h.send('local:ref', 'working');
  assert.equal(h.action(), null);
  h.send('local:ref', 'waiting');
  assert.equal(h.action(), null);
  h.runner('job', 'waiting-permission', 1, 'req');
  assert.equal(h.action(), null);
  h.tasks([{ id: 'req', status: 'doing' }]);
  assert.deepEqual(h.action(), { kind: 'task', id: 'req' });
  h.runner('job', 'running', 2, 'req');
  assert.equal(h.action(), null);
  h.tasks([{ id: 'req', status: 'doing', ai: { executionState: 'waiting_human' } }]);
  h.runner('job', 'done', 3, 'req');
  h.tasks([]);
  assert.equal(h.action(), null);
});

test('a cloud approval opens the conversation instead of its internal execution record', () => {
  const h = overlay([{ id: 'backing', status: 'doing', origin: 'cloud-conversation' }]);
  h.ctx.Requirements = require('../core/requirements.js');
  h.send('cloud:chat', 'waiting', 'backing', 'chat');
  assert.deepEqual(h.action(), { kind: 'chat', id: 'chat' });
  h.send('cloud:chat', 'waiting', 'backing');
  assert.equal(h.action(), null);
  h.event('soduwork-task-source', { state: 'offline' });
  h.send('cloud:chat', 'waiting', 'backing', 'chat');
  assert.equal(h.action(), null);
  h.send('local:chat', 'waiting', undefined, 'available');
  assert.deepEqual(h.action(), { kind: 'chat', id: 'available' });
});

test('a review assigned to someone else does not ask the current user for a decision', () => {
  const review = { id: 'review', status: 'doing', requirementStage: 'reviewing' };
  const h = overlay([{ ...review, canReview: false }]);
  assert.equal(h.state(), 'ready');
  h.tasks([{ ...review, canReview: true }]);
  assert.equal(h.state(), 'waiting');
  h.tasks([{ ...review, canReview: false }]);
  assert.equal(h.state(), 'ready');
});

test('a lost Runner frame is reconciled by the Hub task snapshot, offline preserves local work', () => {
  const h = overlay([{ id: 'task', status: 'doing' }]);
  h.runner('one', 'running', 1);
  h.tasks([{ id: 'task', status: 'doing', ai: { state: 'failed' } }]);
  h.settle();
  assert.equal(h.state(), 'failed');
  h.runner('two', 'running', 1);
  h.send('local:chat', 'working');
  h.event('soduwork-task-source', { state: 'stale' });
  assert.equal(h.state(), 'working');
  h.send('local:chat', 'stopped');
  assert.equal(h.state(), 'resting');
  h.tasks([{ id: 'task', status: 'doing' }]);
  assert.equal(h.state(), 'resting');
  h.event('soduwork-task-source', { online: true, tasksChanged: false });
  assert.equal(h.state(), 'working');
});

test('a Runner can arrive before the task list and continue on the same ref in a later round', () => {
  const h = overlay();
  const run = (round, seq, status) => h.event('soduwork-work-execution', {
    session: { ref: 'job', taskId: 'T', round, seq, status },
  });
  run(1, 8, 'running');
  h.tasks([]);
  assert.equal(h.state(), 'working');
  run(1, 9, 'waiting-permission');
  assert.equal(h.state(), 'waiting');
  run(1, 9, 'done');
  h.settle();
  run(1, 10, 'running');
  assert.equal(h.state(), 'complete');
  run(2, 9, 'running');
  run(1, 11, 'cancelled');
  assert.equal(h.state(), 'working');
  h.tasks([{ id: 'T', status: 'done' }]);
  h.settle();
  assert.equal(h.state(), 'complete');
});

test('a reconnect removes vanished local handles but preserves fresh updates during the read', async () => {
  let resolve;
  const h = overlay([], () => new Promise(done => { resolve = done; }));
  h.send('local:old', 'working');
  h.event('soduwork-task-source', { state: 'offline' });
  assert.equal(h.state(), 'working');
  h.event('soduwork-task-source', { online: true });
  assert.equal(h.reads(), 2);
  h.send('local:fresh', 'waiting');
  resolve([]);
  await nextTurn();
  assert.equal(h.state(), 'waiting');
});

test('startup merges ongoing local turns, never replays history or revives a newer stop', async () => {
  let resolve;
  const h = overlay([], () => new Promise(done => { resolve = done; }));
  h.send('local:old', 'stopped');
  resolve([
    { key: 'local:old', state: 'working' },
    { key: 'local:live', state: 'waiting' },
    { key: 'local:past', state: 'complete' },
  ]);
  await nextTurn();
  assert.equal(h.state(), 'waiting');
  h.send('local:live', 'stopped');
  assert.equal(h.state(), 'resting');
  assert.equal(h.timers.size, 0);
});

test('sign-out and environment changes discard old work and late reads, disposal removes listeners', async () => {
  let resolve;
  const h = overlay([], () => new Promise(done => { resolve = done; }));
  h.send('local:old', 'working');
  h.event('soduwork-task-source', { environmentChanged: true });
  resolve([{ key: 'local:old', state: 'working' }]);
  await nextTurn();
  assert.equal(h.state(), 'resting');
  h.event('soduwork-device-auth', { state: 'active' });
  resolve([{ key: 'local:new', state: 'working' }]);
  await nextTurn();
  assert.equal(h.state(), 'working');
  h.event('soduwork-client-auth-required');
  h.send('local:new', 'working');
  assert.equal(h.state(), 'resting');
  h.event('soduwork-device-auth', { state: 'active' });
  h.send('local:final', 'working');
  h.send('local:final', 'complete');
  assert.equal(h.timers.size, 1);
  h.event('pagehide');
  assert.equal(h.connected(), false);
  assert.equal(h.timers.size, 0);
  const count = h.changes.length;
  resolve([{ key: 'local:new', state: 'waiting' }]);
  await nextTurn();
  h.runner('late', 'running', 5);
  assert.equal(h.changes.length, count);
});
