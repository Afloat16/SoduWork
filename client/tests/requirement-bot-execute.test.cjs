const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { prepare } = require('../main/pi-session/task-input');
const source = fs.readFileSync(require.resolve('../components/requirements/requirement-bot-execute.js'), 'utf8');

function fixture() {
  const task = { id: 't', ownerClientId: 'device', assigneeUserId: 'user', createdBy: 'requester', origin: 'local',
    title: 'Example', triageStage: 'ready', status: 'todo', requirementStage: 'ready', requirementVersion: 3,
    updatedAt: 101, readOnly: false, canViewExecution: true, myRoles: ['executor', 'assignee'] };
  const auth = { online: true, requestsAllowed: true, clientId: 'device', user: { id: 'user' } };
  const calls = [], preference = { ok: true, mode: 'full' };
  const sessions = {
    probe: async id => ({ ok: id === 'pi' }),
    open: async options => {
      calls.push(['open', options]);
      return { ok: true, ref: 'hidden', sessionId: 'new-session', adapterId: 'pi', accessControl: { supported: true },
        snapshot: { accessPolicy: { mode: options.accessMode } }, taskIds: [task.id] };
    },
    bindTask: async (...args) => { calls.push(['bind', ...args]); return { ok: true }; },
    send: async (...args) => { calls.push(['send', ...args]); return { ok: true, accepted: true }; },
    release: async ref => { calls.push(['release', ref]); },
  };
  const api = { clientAuthSnapshot: () => auth, taskStorageKey: () => 'account', getTask: async () => ({ ...task }) };
  const window = { crypto: require('node:crypto'), SoduWorkAPI: api,
    soduWorkAPI: { conversationSession: sessions, accessPreferences: { get: async () => preference } },
    NativeChat: { sessionInfo: () => ({ ref: 'visible' }) } };
  vm.runInNewContext(source, { window });
  return { bot: window.RequirementBotExecute, task, auth, api, sessions, preference, calls };
}
const isCurrent = () => true;

test('artifact jobs are restricted to the assignee unless explicitly confirmed for a self-created task', () => {
  const { bot, task } = fixture();
  assert.equal(bot.eligible(task), true);
  const explicit = { artifactOnly: true };
  for (const changes of [{ origin: 'github_issue' }, { origin: 'gitlab_issue' }, { repositoryIssue: {} },
    { kind: 'bug' }, { assigneeUserId: null, createdBy: 'user', myRoles: ['creator', 'executor'] }]) {
    assert.equal(bot.eligible({ ...task, ...changes }), false);
    assert.equal(bot.eligible({ ...task, ...changes }, explicit), true);
  }
  for (const changes of [{ ownerClientId: null }, { myRoles: ['executor'] }, { readOnly: true }, { canViewExecution: false },
    { requirementStage: 'reviewing' }, { archivedAt: 5 }, { automationScheduleId: 's' }, { repoId: 'r' },
    { ai: { state: 'running' } }, { workRouting: { conversationTurn: { state: 'failed' } } },
    { workRouting: { issueDelivery: { runId: 'run' } } }, { workRouting: { reworkPending: {} } },
    { workRouting: { selectedStrategy: 'workflow' } }, { workRouting: { outputContract: { kind: 'repository-change' } } },
    { workRouting: { executionContext: { runner: { mode: 'remote' } } } }, { executionContext: { repo: { id: 'r' } } }])
    assert.equal(bot.eligible({ ...task, ...changes }, explicit), false, JSON.stringify(changes));
});

test('the isolated dispatch caps access, never navigates and reports admission only', async () => {
  const { bot, task, calls } = fixture();
  task.projectId = 'p';
  const run = bot.run(task, { isCurrent });
  assert.equal((await bot.run(task, { isCurrent })).ok, false);
  assert.deepEqual({ ...await run }, { ok: true, queued: true, conversationId: 'new-session' });
  assert.deepEqual(calls.map(row => row[0]), ['open', 'bind', 'send', 'release']);
  assert.equal(calls[0][1].accessMode, 'standard');
  assert.equal(calls[0][1].cwd, undefined);
  assert.equal(calls[0][1].chatId, undefined);
  assert.deepEqual(calls[1], ['bind', 'hidden', 't', 'Example']);
  assert.deepEqual(calls[3], ['release', 'hidden']);
  const options = calls[2][4];
  assert.equal(options.taskId, task.id);
  assert.deepEqual(structuredClone(options.taskExecution), { executionChoice: 'native', agentId: 'local:pi',
    submissionMode: 'auto', requirementBot: { projectId: 'p', requirementVersion: 3, updatedAt: 101, artifactOnly: false } });
});

test('stale reads, ownership changes, lost consent and unsafe permissions abort before any send', async () => {
  for (const change of [
    f => { f.api.getTask = async () => ({ ...f.task, requirementVersion: 4 }); },
    f => { f.api.getTask = async () => ({ ...f.task, updatedAt: 102 }); },
    f => { f.api.getTask = async () => ({ ...f.task, repoId: 'r' }); },
    f => { f.auth.user.id = 'other'; },
    f => { f.auth.clientId = 'other'; },
    f => { f.preference.ok = false; },
    f => { f.preference.mode = 'readonly'; },
    f => { f.sessions.bindTask = async () => { f.auth.online = false; return { ok: true }; }; },
    f => { f.sessions.bindTask = async () => ({ ok: false }); },
    f => { f.sessions.open = async () => ({ ok: true, ref: 'hidden', sessionId: 's', adapterId: 'pi',
      accessControl: { supported: true }, snapshot: { accessPolicy: { mode: 'full' } } }); },
    f => { f.sessions.bindTask = async () => { f.stale = true; return { ok: true }; }; },
  ]) {
    const f = fixture();
    change(f);
    const result = await f.bot.run(f.task, { isCurrent: () => !f.stale });
    assert.equal(result.ok, false, String(change));
    assert.equal(f.calls.some(row => row[0] === 'send'), false);
    if (f.calls.some(row => row[0] === 'open')) assert.equal(f.calls.at(-1)[0], 'release');
  }
});

test('the native bridge forwards the scoped guard and cancels when Hub cannot acknowledge it', async t => {
  const { bot, task, calls } = fixture();
  await bot.run(task, { isCurrent });
  const { taskExecution, submissionId } = calls[2][4];
  const context = require('../main/conversation/requirement-context');
  t.mock.method(context, 'assertOwner', () => {});
  t.mock.method(context, 'validate', async () => {});
  const sent = [];
  let acknowledge = false;
  t.mock.method(global, 'fetch', async (url, opts) => {
    if (url.endsWith('/tasks/t')) return Response.json(task);
    if (url.endsWith('/attachments')) return Response.json([]);
    const body = JSON.parse(opts.body);
    sent.push(body);
    if (acknowledge) task.workRouting = { selectedStrategy: 'direct', executionContext: {
      strategy: 'direct', agent: { id: 'local:pi' }, runner: { mode: 'local' }, model: '' } };
    return Response.json({ task, turn: { state: 'queued', ...(acknowledge ? { requirementBot: body.requirementBot } : {}) } });
  });
  const submit = () => prepare({ hub: 'http://fixture' }, task.id, 'new-session', submissionId, calls[2][2], taskExecution,
    { handle: { sessionId: 'new-session', adapterId: 'pi' } });
  await assert.rejects(submit(), /服务端未确认自动处理/);
  assert.deepEqual(sent.map(row => row.action), ['prepare', 'cancel']);
  acknowledge = true;
  const input = await submit();
  await input.beforeTurn();
  assert.deepEqual(sent.map(row => row.action), ['prepare', 'cancel', 'prepare', 'start']);
  for (const row of [sent[0], ...sent.slice(2)]) assert.deepEqual(row.requirementBot, { ...taskExecution.requirementBot });
  task.updatedAt++;
  await assert.rejects(submit(), /自动处理范围已变化/);
  assert.equal(sent.length, 4);
});
