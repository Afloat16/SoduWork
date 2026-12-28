'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main/pi-session/ipc.js'), 'utf8');
const handler = source.slice(source.indexOf('  async function openConversation('), source.indexOf("  ipcMain.handle('pi-session-open',"));

function standardPreferenceFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-saved-standard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 1, mode: 'standard', revision: 0 }));
  return fixture({ ...options, app: { getPath: () => root } });
}
function fixture(options = {}) {
  const calls = [], dialogs = [], ownerActions = [], cwd = os.tmpdir();
  let viewAttachments = 0, viewDetachments = 0, rendererGrants = 0;
  const defaultIdentity = automationIdentity();
  const cachedIdentity = options.cachedIdentity || (() => options.identity || defaultIdentity);
  const emptyStorage = path.join(cwd, 'soduwork-access-open-' + require('node:crypto').randomUUID());
  const sender = { mainFrame: {}, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.join(__dirname, '../desk.html')).href };
  const event = { sender, senderFrame: sender.mainFrame };
  const context = vm.createContext({
    URL, guestHistory: new WeakMap(), prepareRequirementPartition: async () => {},
    _accountSync: options.accountSync,
    _sharedHistory: options.sharedHistory ? { ...options.sharedHistory, deliveryWorkspaceReady: options.deliveryWorkspaceReady || (async () => {}) } : null,
    _cloudHandoff: options.cloudHandoff || { observe() {} },
    firstTurnTitle: { enroll() {} },
    skillTurn: require('../main/pi-session/skill-turn'), sendIdentityOf: null,
    taskInput: { request: async (_identity, route) => options.request(route) },
    app: options.app || { getPath: () => emptyStorage }, path,
    identityOf: options.identityOf || (async () => defaultIdentity),
    memories: options.memories || { context: async () => ({}),
      attach: options.memoryAttach || (async () => {}), assertOwner() {} },
    pluginGrant: require('../main/pi-session/plugin-grant'),
    dshPlugins: require('../main/desktop-plugins/dsh-plugins.cjs'),
    updateWorkloads: { guard: () => ({ ok: true }) },
    session: { findBySessionId: id => options.live?.sessionId === id ? options.live : null,
      get: () => options.live,
      attachView: remote => options.attachView ? options.attachView(remote) : remote,
      archivedConversation: async () => options.archive || null,
      historyEntry: async () => ({ entry: options.archive }),
      open: async value => { if (options.validateWork) await value.validateWorkConversation?.();
        calls.push(value); return options.openResult || { ok: true, session: { sessionId: 'fixture', cwd,
        close: async () => {} } }; }, ...options.session },
    capabilities: { resolve: options.resolve || (async () => ({ catalog: {}, selectedSkills: [], capabilityIds: [] })) },
    capabilityGrantsOf: null, _skillDirs: () => [], _newSessionCwd: options.newCwd || (() => cwd), _defaultCwd: () => cwd,
    workDir: options.workDir || (() => cwd), attachments: { stage: async () => ({ files: [], warnings: [] }) },
    sessionSpec: require('../main/conversation/session-spec'), _conf: () => ({}),
    BrowserWindow: { fromWebContents: () => ({ fixture: true }) },
    confirmFullAccess: async (parent, selection) => {
      dialogs.push(parent);
      if (options.confirm) return options.confirm(selection);
      if (options.delay) await new Promise(resolve => setTimeout(resolve, options.delay));
      return options.response === 1;
    },
    _entryContextPrompts: () => [], _awaitBounded: value => value, OPEN_TIMEOUT_MS: 45000,
    newChatAccess: options.newChatAccess,
    _sessionOwners: options.sessionOwners || {
      bind(handle, identity, policy) { ownerActions.push(['bind', handle, identity, policy]); },
      quarantine(handle) { ownerActions.push(['quarantine', handle]); },
      closed(handle, confirmed) { ownerActions.push(['closed', handle, confirmed]); },
    },
    _bindUsage() {}, _attach() { viewAttachments++; },
    _detach(handle) { viewDetachments++; return options.detach?.(handle); },
    _discardRenderer(handle) { viewDetachments++; return options.discard?.(handle); },
    _clearRelease() {},
    _wire(...args) { return options.wire?.(...args); },
    _openReply: (...args) => options.openReply ? options.openReply(...args) : ({ ok: true }),
    require: name => {
      if (name.startsWith('node:')) return require(name);
      if (name === './app-mcp-grant.cjs') {
        const actual = require(path.join(__dirname, '../main/pi-session', name));
        return { ...actual, bind(...args) { rendererGrants++; return actual.bind(...args); } };
      }
      if (['../jiyong-edit-source.cjs', '../work-preview', '../conversation/app-surfaces.cjs', '../conversation/app-origin.cjs', '../agent-runtime/retired-runtimes.cjs'].includes(name)) {
        return require(path.join(__dirname, '../main/pi-session', name));
      }
      if (name === '../conversation/history-access') {
        const actual = require(path.join(__dirname, '../main/pi-session', name));
        return { ...actual,
          actor(app, identity) { return actual.actor(app, identity === undefined ? cachedIdentity() : identity); },
          assertCurrent(app, captured, identity) { return actual.assertCurrent(app, captured,
            identity === undefined ? cachedIdentity() : identity); } };
      }
      if (name === '../conversation/acceptance-session' && options.acceptance) return options.acceptance;
      if (name === '../access-control/requirement-bot') return require('../main/access-control/requirement-bot');
      if (name === '../conversation/account-native-source.cjs') return require('../main/conversation/account-native-source.cjs');
      if (name === '../conversation/shared-history.cjs') return require('../main/conversation/shared-history.cjs');
      if (name === '../conversation/execution-outcome.cjs') return require('../main/conversation/execution-outcome.cjs');
      if (name === '../conversation/device-local-continuation.cjs') return require('../main/conversation/device-local-continuation.cjs');
      if (name === '../conversation/retired-tool-continuation.cjs') return require('../main/conversation/retired-tool-continuation.cjs');
      if (name === '../agent-runtime/switchable-conversation') return require('../main/agent-runtime/switchable-conversation');
      if (!['../native-locale.cjs', '../agent-runtime/runtime-catalog', '../access-control/policy', '../access-control/preferences', '../access-control/automation-access', '../platform-connections/runtime.cjs', '../conversation/history-access', '../conversation/requirement-partitions.cjs', '../conversation/requirement-history-preview.cjs', '../conversation/native-history-opening.cjs', '../conversation/requirement-context', '../conversation/acceptance-session', '../conversation/work-conversation-opening', '../conversation/delivery-workspace.cjs', '../conversation/enabled-skill-catalog.cjs', './connector-turn.cjs', './resume-cwd', './task-access'].includes(name)) throw Error('Unexpected dependency ' + name);
      return require(path.join(__dirname, '../main/pi-session', name));
    },
  });
  vm.runInContext(handler, context);
  return { calls, dialogs, ownerActions, event, viewAttachments: () => viewAttachments,
    viewDetachments: () => viewDetachments, rendererGrants: () => rendererGrants,
    open: (raw, source = event) => context.openConversation(source, raw),
    openExpected: (raw, expectedIdentity, source = null) => context.openConversation(source, raw, expectedIdentity),
    ...require('../main/access-control/automation-access').service(context.app, context.openConversation) };
}

function automationIdentity(uid = 'owner') {
  const now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(JSON.stringify({ typ: 'device', uid, cid: 'fixture', iat: now - 60, exp: now + 3600 })).toString('base64url');
  return { hub: 'http://fixture.invalid', clientId: 'fixture', session: claims + '.' + 'a'.repeat(64) };
}

test('native requirement bot consent follows the account, role, adapter and plugin across new tasks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-bot-consent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, grants = [];
  const open = async (overrides = {}, uid = 'owner', response = true, taskChanges = {}) => {
    const opts = { taskRef: 'req', taskSession: true, adapterId: 'pi', accessMode: 'full',
      requirementBotMode: 'execute', requirementBotVersion: 2, requirementBotPluginId: 'local:notes', ...overrides };
    const current = automationIdentity(uid);
    const task = { id: opts.taskRef, status: 'todo', requirementStage: 'ready', triageStage: 'ready',
      ownerClientId: current.clientId, assigneeUserId: uid, requirementVersion: 2,
      myRoles: ['executor'], canViewExecution: true, readOnly: false, ...taskChanges };
    const handle = { sessionId: require('node:crypto').randomUUID(), adapterId: opts.adapterId,
      taskRef: opts.taskRef, cwd: os.tmpdir() };
    const host = fixture({ app, identity: current, identityOf: async () => current,
      confirm: selection => { grants.push(selection); return response; },
      openResult: { ok: true, session: handle },
      request: route => route.endsWith('/acceptance-context') ? { task, canDecide: true, criteria: [{ id: 'c1' }],
        approvalId: 'review', artifactVersionId: 'fixed', requirementVersion: 2,
        requirementTimelineRevision: 'a'.repeat(64), readiness: { canApprove: true } } : task });
    const reply = await host.open(opts);
    return { ...host, reply, handle, current };
  };
  const first = await open();
  assert.equal(first.reply.ok, true, first.reply.reason);
  assert.equal(first.calls[0].accessPolicy.mode, 'full');
  assert.deepEqual(grants, [{ scope: 'requirement-bot', mode: 'execute', adapterId: 'pi', pluginId: 'local:notes' }]);
  const send = { taskId: 'req', taskExecution: { requirementBot: { requirementVersion: 2 }, agentId: 'local:pi' },
    plugins: [{ pluginId: 'local:notes' }] };
  first.handle.requirementBotStart(first.current, send);
  for (const patch of [{ taskId: '' }, { taskId: 'other' }, { plugins: [] }, { plugins: [{ pluginId: 'other' }] },
    { taskExecution: {} }, { workflowContinuation: true }])
    assert.throws(() => first.handle.requirementBotStart(first.current, { ...send, ...patch }));
  assert.equal((await open({ taskRef: 'next' })).dialogs.length, 0);
  assert.equal((await open({ adapterId: 'qwen' })).dialogs.length, 1);
  assert.equal((await open({ requirementBotPluginId: '' })).dialogs.length, 1);
  assert.equal((await open({}, 'another-user')).dialogs.length, 1);
  const review = { requirementBotMode: 'review', acceptanceSession: true, acceptanceMode: 'auto',
    approvalId: 'review', acceptanceArtifactId: 'fixed', acceptanceRequirementVersion: 2,
    acceptanceTimelineRevision: 'a'.repeat(64) };
  const opened = await open(review);
  assert.equal(opened.reply.ok, true, opened.reply.reason);
  assert.equal(opened.dialogs.length, 1);
  assert.equal((await open(review)).dialogs.length, 0);
  assert.equal((await open({ ...review, acceptanceArtifactId: 'changed' })).reply.ok, false);
  assert.equal((await open({}, 'owner', true, { assigneeUserId: 'other' })).reply.ok, false);
  assert.equal((await open({ cwd: os.tmpdir() })).reply.ok, false);
  assert.equal((await open({ taskSession: false })).reply.ok, false);
  assert.equal((await open({ accessMode: 'standard' })).calls[0].accessPolicy.mode, 'standard');
  assert.equal((await open({ requirementBotPluginId: 'another' }, 'owner', false)).reply.ok, false);
  assert.equal((await open({ requirementBotPluginId: 'another' })).dialogs.length, 1);
  assert.equal(fs.existsSync(path.join(root, 'access-preferences.json')), false);
  const ordinary = fixture({ app });
  assert.equal((await ordinary.open({ adapterId: 'pi', accessMode: 'full' })).ok, false);
  assert.equal(ordinary.dialogs.length, 1);
  fs.writeFileSync(path.join(root, 'access-preferences.json'),
    JSON.stringify({ schema: 2, mode: 'full', revision: 1, fullConsentVersion: 1 }));
  const granted = await open({ requirementBotPluginId: 'new-plugin' });
  assert.equal(granted.reply.ok, true, granted.reply.reason);
  assert.equal(granted.dialogs.length, 0);
});

test('automatic file rework binds one fixed rejection to a fresh session on the original adapter', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-bot-rework-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, identity = automationIdentity(), identityOf = async () => identity;
  const options = { taskRef: 'req', taskSession: true, adapterId: 'pi', accessMode: 'standard', projectId: 'p',
    requirementBotMode: 'execute', requirementBotVersion: 2, requirementBotReworkId: 'rejection' };
  const bot = { requirementVersion: 2, projectId: 'p', updatedAt: 37, artifactOnly: false };
  const action = { executionChoice: 'native', agentId: 'local:pi', submissionMode: 'auto', reworkSession: true,
    expectedReworkRequestId: 'rejection', requirementBot: { ...bot, reworkRequestId: 'rejection' } };
  const task = { id: 'req', title: 'Original title', note: 'Original requirement', acceptanceCriteria: ['Reports 55'],
    requirementVersion: 2, updatedAt: 37, projectId: 'p', status: 'doing', requirementStage: 'delivering',
    ownerClientId: identity.clientId, assigneeUserId: 'owner', readOnly: false,
    myRoles: ['executor', 'assignee'], canViewExecution: true, canContinueExecution: true,
    workRouting: { selectedStrategy: 'direct',
      executionContext: { strategy: 'direct', agent: { id: 'local:pi' }, runner: { mode: 'local' } },
      conversationTurn: { conversationId: 'original', turnId: 'old-turn', executor: 'native', state: 'completed',
        botAgentId: 'local:pi', requirementBot: { ...bot, allowRework: true } },
      reworkPending: { requestId: 'rejection', versionId: 'fixed', ref: 'conversation:original',
        state: 'awaiting_executor', feedback: 'Missing 55', botFileIds: ['report'] } } };
  const handle = { sessionId: 'fresh', cwd: root, adapterId: 'pi', taskRef: 'req',
    snapshot: () => ({ accessControl: { supported: true, modes: ['standard'] }, accessPolicy: { mode: 'standard' } }) };
  const host = fixture({ app, identity, identityOf, request: () => task, openResult: { ok: true, session: handle } });
  for (const patch of [{ requirementBotReworkId: 'other' }, { requirementBotReworkId: undefined },
    { projectId: 'other' }, { adapterId: 'qwen' }, { requirementBotVersion: 3 }])
    assert.equal((await host.open({ ...options, ...patch })).ok, false);
  const { conversationTurn: previous, reworkPending: pending } = task.workRouting;
  for (const [record, key, bad] of [[task, 'repoId', 'repo'], [task, 'status', 'paused'],
    [task, 'assigneeUserId', 'other'], [task, 'canContinueExecution', false], [previous.requirementBot, 'allowRework', false],
    [pending, 'feedback', ''], [pending, 'botFileIds', []], [pending, 'ref', 'conversation:other']]) {
    const saved = record[key];
    record[key] = bad;
    assert.equal((await host.open(options)).ok, false, key);
    record[key] = saved;
  }
  const opened = await host.open(options);
  assert.equal(opened.ok, true, opened.reason);
  const send = taskExecution => handle.requirementBotStart(identity, { taskId: 'req', taskExecution }, []);
  assert.throws(() => send({ ...action, requirementBot: bot }));
  assert.throws(() => send({ ...action, expectedReworkRequestId: 'other' }));
  assert.throws(() => send({ ...action, requirementBot: { ...action.requirementBot, allowRework: true } }));
  send(action);

  const received = [], downloaded = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url.endsWith('/tasks/req')) return Response.json(task);
    if (url.endsWith('/tasks/req/attachments')) return Response.json(['report', 'unselected'].map(id => ({
      id, taskId: 'req', role: 'output', filename: id + '.md', url: '/api/v1/attachments/' + id + '?ticket=test' })));
    if (url.includes('/attachments/')) { downloaded.push(url); return new Response('Original bytes'); }
    assert.ok(url.endsWith('/tasks/req/conversation-turn'));
    const body = JSON.parse(init.body);
    received.push(body);
    if (body.action === 'prepare') {
      task.workRouting.conversationTurn = { ...body, botAgentId: body.agentId, state: 'queued',
        reworkRequestId: body.expectedReworkRequestId };
      delete task.workRouting.reworkPending;
    }
    return Response.json({ turn: task.workRouting.conversationTurn, task });
  });
  const prepare = (extra = {}, turnId = 'new-turn') => require('../main/pi-session/task-input').prepare(
    identity, 'req', handle.sessionId, turnId, 'File delivery', { ...action, ...extra }, { app, identityOf, handle });
  await assert.rejects(prepare({}, 'old-turn'));
  await assert.rejects(prepare({ inputManifest: [] }));
  pending.botFileIds = ['unselected'];
  await assert.rejects(prepare());
  pending.botFileIds = ['report'];
  assert.deepEqual(received, []);
  const input = await prepare();
  assert.deepEqual(downloaded, [identity.hub + '/api/v1/attachments/report?ticket=test']);
  assert.equal(input.attachments[0].data.toString(), 'Original bytes');
  for (const section of ['Original requirement', 'Reports 55', 'Missing 55', '不代表新增授权', '完整的新交付文件'])
    assert.ok(input.text.includes(section), section);
  assert.doesNotMatch(input.text, /以本条为最高优先/);
  assert.equal(received[0].expectedReworkRequestId, 'rejection');
  assert.deepEqual(received[0].requirementBot, action.requirementBot);
  task.workRouting.conversationTurn.reworkRequestId = 'other';
  await assert.rejects(input.beforeTurn(), /返修轮次/);
  task.workRouting.conversationTurn.reworkRequestId = 'rejection';
  await input.beforeTurn();
  await assert.rejects(input.beforeRetry(), /仅限一次/);
  await assert.rejects(prepare());
  assert.deepEqual(received.map(row => row.action), ['prepare', 'start']);
});

test('opening a saved Codex task on the desktop uses the ordinary composer and an explicit new local turn', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-saved-execution-'));
  const app = { getPath: () => root }, actor = automationIdentity();
  const source = { id: 'task-execution:retired', account: 'owner', hub: actor.hub };
  const id = require('../main/conversation/history-cache-policy.cjs').capturedCopyId(source.hub, source.account, source.id);
  const history = require('../main/conversation/shared-history.cjs').create({ app, session: {}, identityOf: () => actor });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await history.register([{ id, source, adapterId: 'codex', cached: true, readOnly: true, canSend: false,
    title: 'Archived issue', historyProtection: 'account', taskId: 'retired', locationMode: 'remote', cwd: '/old-remote' }]);
  await history.store.cache(id, [{ role: 'assistant', text: 'Old completed task' }], { expectedRevision: 0 });
  const f = fixture({ app, sharedHistory: history, identity: actor, newCwd: () => root,
    openReply: handle => ({ ok: true, sessionId: handle.sessionId, snapshot: handle.uiSnapshot?.() }),
    session: { archivedConversation: () => assert.fail('Must not resume the old native task ID') } });
  const viewed = await f.open({ chatId: id, historyIntent: 'view' });
  assert.equal(viewed.ok, true, viewed.reason);
  assert.equal(viewed.snapshot.execution.canContinueOnDevice, true);
  assert.equal(viewed.snapshot.adapterId, 'codex');
  assert.equal(viewed.snapshot.messages[0].text, 'Old completed task');
  assert.equal(f.calls.length, 0);
  const activated = await f.open({ chatId: id, historyIntent: 'continue', adapterId: 'codex',
    modelName: 'current-model', accessMode: 'standard' });
  assert.equal(activated.ok, true, activated.reason);
  const opened = f.calls.at(-1);
  assert.equal(opened.adapterId, 'codex');
  assert.equal(opened.modelName, 'current-model');
  assert.equal(opened.cwd, root);
  assert.equal(opened.accessPolicy.mode, 'standard');
  assert.equal(opened.deviceHistoryRecovery.row.id, id);
  assert.deepEqual(opened.deviceHistoryRecovery.savedCopy, source);
  assert.ok(!opened.taskRef && !opened.requireTaskBinding && !opened.resumePath && !opened.runtimeConversationId);
});

test('background history reads preserve retryable storage failures without retrying denied reads', async () => {
  for (const [code, denied] of [['SQLITE_BUSY', false], ['RUNNER_HISTORY_BUSY', false],
    ['HISTORY_PREVIEW_VERSION_CHANGED', false], ['EAGAIN', true], ['EACCES', false]]) {
    const f = fixture({ sharedHistory: { resolve: async () => {
      throw Object.assign(Error('Archive unavailable'), { code, historyAccessFailure: denied });
    } } });
    const result = await f.open({ chatId: 'saved', historyIntent: 'view', previewOnly: true });
    assert.equal(result.ok, false);
    assert.equal(result.retryable === true, !denied && code !== 'EACCES', code);
    assert.equal(f.calls.length, 0);
  }
});

test('history navigation reads the authorized transcript before credentials and an explicit continuation honors a new runtime', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-device-preview-'));
  const app = { getPath: () => root }, a = automationIdentity(), b = automationIdentity('second');
  const scope = require('../main/platform-connections/runtime.cjs').scope;
  const id = 'normal-history', archive = path.join(root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl');
  const row = { id, adapterId: 'pi', path: archive, count: 2, at: 123456, cwd: root, workOwner: scope(a),
    creator: { account: 'owner', hub: a.hub } };
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, [
    { type: 'session', id },
    { type: 'message', id: 'user', message: { role: 'user', content: 'original synthetic request' } },
    { type: 'message', id: 'reply', message: { role: 'assistant', content: [
      { type: 'text', text: 'saved answer' },
      { type: 'toolCall', id: 'unconfirmed', name: 'read', arguments: {} }] } },
  ].map(item => JSON.stringify(item)).join('\n'));
  const session = { findBySessionId: () => null, historyEntry: async () => ({ ok: true, entry: row }) };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => b });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => b);
  await history.register([row]);
  let credentials = 0, preview;
  const f = fixture({ app, session, archive: row, identity: b,
    identityOf: async () => { credentials++; return b; }, sharedHistory: history,
    attachView(value) { preview = value; return value; },
    openReply: handle => ({ ok: true, sessionId: handle.sessionId, snapshot: handle.uiSnapshot?.() }) });
  const unfinished = await f.open({ chatId: id, historyIntent: 'view' });
  assert.equal(unfinished.ok, true, unfinished.reason);
  assert.equal(unfinished.snapshot.messages[0].text, 'original synthetic request');
  assert.equal(unfinished.snapshot.execution.canContinueOnDevice, false);
  assert.match(unfinished.snapshot.historyRecovery.reason, /回执/);
  assert.equal(credentials, 0);
  assert.equal(f.calls.length, 0);
  const denied = await f.open({ chatId: id, historyIntent: 'continue', adapterId: 'qwen' });
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /回执/);
  assert.equal(f.calls.length, 0);
  assert.equal(preview.snapshot().messages[1].text, 'saved answer');
  const legacy = await f.open({ chatId: id });
  assert.equal(legacy.ok, true, legacy.reason);
  assert.equal(legacy.snapshot.execution.canContinueOnDevice, false);
  assert.match(legacy.snapshot.historyRecovery.reason, /回执/);
  assert.equal(f.calls.length, 0, 'Omitting the navigation intent cannot resume unconfirmed work');
  fs.appendFileSync(archive, '\n' + JSON.stringify({ type: 'message', id: 'read-receipt',
    message: { role: 'toolResult', toolCallId: 'unconfirmed', toolName: 'read', content: [{ type: 'text', text: 'verified result' }] } }));
  const ready = await f.open({ chatId: id, historyIntent: 'view' });
  assert.equal(ready.ok, true, ready.reason);
  assert.equal(ready.snapshot.execution.canContinueOnDevice, true);
  const started = await f.open({ chatId: id, historyIntent: 'continue', adapterId: 'qwen',
    modelName: 'current-model', reasoningEffort: 'low' });
  assert.equal(started.ok, true, started.reason);
  const executed = f.calls.at(-1);
  assert.equal(executed.adapterId, 'qwen');
  assert.equal(executed.modelName, 'current-model');
  assert.equal(executed.reasoningEffort, 'low');
  assert.equal(executed.deviceHistoryRecovery.row.id, id);
  assert.equal(executed.deviceHistoryRecovery.prefix.messages[0].text, 'original synthetic request');
  assert.ok(executed.deviceHistoryRecovery.prefix.tools.some(tool => tool.state === 'done' && tool.result === 'verified result'));
  assert.equal(executed.runtimeConversationId, '');
  assert.equal(executed.resumePath, '');
  assert.equal(executed.resumeCwd, '');
  assert.equal(executed.resumeAt, row.at);
  assert.equal(executed.accessPolicy.mode, 'standard');
  assert.equal(f.calls.length, 1);
  const original = fixture({ app, identity: a, archive: row, sharedHistory: { resolve: async () => row } });
  const resumed = await original.open({ chatId: id });
  assert.equal(resumed.ok, true, resumed.reason);
  assert.equal(original.calls[0].resumeCwd, root);
  assert.equal(original.calls[0].resumePath, archive);
  assert.equal(original.calls[0].resumeAt, row.at);
});

test('a saved local requirement opens on the desktop while retired viewer links remain invalid', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'requirement-view-open-'));
  const app = { getPath: () => root }, a = automationIdentity(), b = automationIdentity('second');
  const session = { findBySessionId: () => null };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => b });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(global, 'fetch', () => { throw Error('Unexpected Hub request'); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => b);
  const [row] = await history.register([{ id: 'legacy-requirement', taskId: 'bound-task', adapterId: 'qwen',
    title: 'Star exploration', count: 1, workOwner: require('../main/platform-connections/runtime.cjs').scope(a),
    creator: { account: 'owner', hub: a.hub }, historyProtection: 'account' }]);
  await history.store.saveDeviceHistory(row.id, { coverage: { complete: true, sources: [] }, snapshot: {
    tools: [], messages: [{ role: 'assistant', text: 'Local archived answer' }] } }, { expectedRevision: row.replicaRevision });
  const page = await history.page({});
  assert.deepEqual(page.chats.map(item => item.id), [row.id]);
  assert.deepEqual(page.localCatalog.items.map(item => item.id), [row.id]);
  const f = fixture({ app, identity:b, session, sharedHistory:history,
    openReply: handle => ({ ok: true, snapshot: handle.snapshot() }) });
  const retired = 'rq-view-' + require('node:crypto').createHash('sha256').update(row.id).digest('hex');
  for (const historyIntent of ['view', 'continue'])
    assert.equal((await f.open({ chatId: retired, historyIntent })).ok, false);
  const view = await f.open({ chatId: row.id, historyIntent: 'view' });
  assert.equal(view.ok, true, view.reason);
  assert.equal(view.snapshot.messages[0].text, 'Local archived answer');
  assert.equal(global.fetch.mock.callCount(), 0);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.ownerActions.map(([action, , actor]) => [action, actor]), [['bind', b]]);
});

test('sidebar previews restore the owner’s model from the selected Pi branch across A → B → A', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-preview-model-'));
  const app = { getPath: () => root }, owner = automationIdentity();
  const localModels = require('../main/local-model-store.cjs');
  let vaultReads = 0, locked = false;
  localModels.configure({ app, safeStorage: { isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text), decryptString(buffer) {
      vaultReads++;
      if (locked) throw Error('Locked');
      return buffer.toString();
    } } });
  t.after(() => localModels.configure(null));
  const glm = localModels.save({ providers: [{ id: 'device', baseUrl: 'http://localhost/v1', authMode: 'none' }],
    models: [{ providerId: 'device', name: 'glm', label: 'GLM Local' }] }).usable[0].name;
  let viewer = owner;
  const dir = path.join(root, 'pi-agent', 'sessions', 'fixture');
  fs.mkdirSync(dir, { recursive: true });
  const rows = ['chat-a', 'chat-b'].map(id => ({ id, path: path.join(dir, id + '.jsonl'),
    adapterId: 'pi', count: 2, at: 123456, cwd: root,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(owner), creator: { account: 'owner', hub: owner.hub } }));
  for (const row of rows) {
    const entries = [{ type: 'session', id: row.id },
      { type: 'message', id: 'user', parentId: null, message: { role: 'user', content: 'hello' } }];
    if (row.id === 'chat-a') entries.push(
      { type: 'custom', customType: 'soduwork.model.selection', id: 'pick', parentId: 'user', data: { name: glm } },
      { type: 'custom', customType: 'soduwork.model.selection', id: 'abandoned', parentId: 'pick', data: { name: 'other-branch' } });
    entries.push({ type: 'message', id: 'answer', parentId: row.id === 'chat-a' ? 'pick' : 'user',
      message: { role: 'assistant', model: 'legacy-model', content: [{ type: 'text', text: 'reply' }] } });
    fs.writeFileSync(row.path, entries.map(entry => JSON.stringify(entry)).join('\n'));
  }
  let live;
  const session = { findBySessionId: id => id === live?.sessionId ? live : null,
    historyEntry: require('../main/pi-session/session').historyEntry };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => viewer });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => viewer);
  await history.register(rows);
  const f = fixture({ app, session, sharedHistory: history, cachedIdentity: () => viewer,
    identityOf: async () => assert.fail('A history click cannot require model credentials'),
    openReply: handle => ({ ok: true, snapshot: handle.uiSnapshot() }) });
  for (const [id, name, label] of [['chat-a', glm, 'GLM Local'], ['chat-b', 'legacy-model', 'legacy-model'],
    ['chat-a', glm, 'GLM Local']]) {
    const result = await f.open({ chatId: id, historyIntent: 'view' });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.snapshot.execution.canContinueOnDevice, true);
    assert.equal(result.snapshot.modelSelection.name, name);
    assert.deepEqual(result.snapshot.modelSelection.model, { id: name, label });
    assert.equal(result.snapshot.adapterId, 'pi');
  }
  const warmSelection = { name: 'warm-model', model: { label: 'Warm model' } };
  live = { sessionId: 'chat-a', adapterId: 'qwen', usageIdentity: { accountScope: rows[0].workOwner },
    snapshot: () => ({ status: 'idle', modelSelection: warmSelection }) };
  const warm = await f.open({ chatId: live.sessionId, historyIntent: 'view' });
  assert.equal(warm.ok, true, warm.reason);
  assert.equal(warm.snapshot.adapterId, 'qwen');
  assert.equal(warm.snapshot.modelSelection.model.label, 'Warm model');
  for (const status of [{ unavailable: true }, { unavailable: true, missing: true }]) {
    warmSelection.model = { label: 'Warm model', ...status };
    const preview = await f.open({ chatId: live.sessionId, historyIntent: 'view' });
    assert.equal(preview.ok, true, preview.reason);
    assert.deepEqual(preview.snapshot.modelSelection.model, { id: 'warm-model', ...warmSelection.model });
    assert.equal(preview.snapshot.execution.readOnly, true);
  }
  warmSelection.model = { label: 'Warm model' };
  Object.assign(live, { ref: 'running-ref', uiSnapshot: () => ({ status: 'idle', adapterId: 'qwen' }) });
  Object.assign(live.usageIdentity, { clientId: owner.clientId, hub: owner.hub });
  const restore = ref => f.open({ chatId: live.sessionId, historyIntent: 'view', restoreRef: ref });
  const restored = await restore(live.ref);
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.snapshot.execution?.readOnly, undefined);
  assert.equal(restored.snapshot.adapterId, 'qwen');
  assert.equal((await restore('previous-ref')).snapshot.execution.readOnly, true);
  live.workspaceBinding = require('../main/pi-session/resume-cwd').capture(root);
  live.cwd = path.join(root, 'moved-workspace');
  const moved = await restore(live.ref);
  assert.equal(moved.ok, true, moved.reason);
  assert.equal(moved.snapshot.execution.readOnly, true);
  assert.match(moved.snapshot.historyRecovery.reason, /工作目录/);
  delete live.workspaceBinding;
  live.usageIdentity.clientId = 'previous-device';
  assert.equal((await restore(live.ref)).snapshot.execution.readOnly, true);
  live = null;
  localModels.save({ models: [{ providerId: 'device', name: 'glm', label: 'GLM Renamed' }] });
  const reopened = async () => (await f.open({ chatId: 'chat-a', historyIntent: 'view' })).snapshot.modelSelection;
  assert.equal((await reopened()).model.label, 'GLM Renamed');
  localModels.save({ models: [] });
  assert.deepEqual((await reopened()).model, { id: glm, label: '原本地模型已删除或不可用', unavailable: true, missing: true });
  locked = true;
  assert.deepEqual((await reopened()).model, { id: glm, label: '本地模型配置无法读取' });
  viewer = automationIdentity('second');
  const beforeShared = vaultReads;
  const shared = await f.open({ chatId: rows[0].id, historyIntent: 'view' });
  assert.equal(shared.ok, true, shared.reason);
  assert.equal(shared.snapshot.modelSelection.name, undefined);
  assert.equal(vaultReads, beforeShared, 'A shared history preview never reads the model vault');
  assert.equal(f.calls.length, 0);
});

test('an owner reopening a native Runner chat sees the saved model route and reasoning effort', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-cold-runner-choice-'));
  const app = { getPath: () => root }, owner = automationIdentity();
  const row = { id: 'native-codex-choice', adapterId: 'codex', cwd: root, title: 'Example',
    creator: { account: 'owner', hub: owner.hub }, workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  const session = { findBySessionId: () => null, archivedConversation: async () => row,
    historyEntry: async () => ({ ok: true, entry: row }) };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => owner });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => owner);
  const policy = require('../main/access-control/policy').create('full', root);
  const folder = path.join(root, 'runner', 'data', 'local-runs', row.id);
  fs.mkdirSync(folder, { recursive: true });
  const archive = { ref: row.id, cli: row.adapterId, ws: root, taskId: 'chat-example', eventDestination: 'local',
    state: 'done', accessPolicy: policy };
  const saveArchive = () => fs.writeFileSync(path.join(folder, 'meta.json'), JSON.stringify(archive));
  saveArchive();
  let currentPolicy = policy;
  t.mock.method(require('../main/runner-runtime'), 'rpc', async (_method, { ref, since }) => ({
    ok: true, data: { ok: true, ref, cli: row.adapterId, workDir: root, accessPolicy: currentPolicy,
      deviceTransfer: { schemaVersion: 1, quiescent: true }, seq: 2, items: [
      { seq: 1, kind: 'user', text: 'Hello' },
      { seq: 2, kind: 'say', streamId: 'reply', text: 'Saved answer', done: true }].filter(item => item.seq > since) } }));
  await history.register([row]);
  await history.backfill(row.id);
  const models = require('../main/conversation/model-selection');
  models.preference(app, row.id).write('test-model', 'high', 'test-provider');
  const opened = await history.open(row.id, { historyPreview: true, allowContinuation: true });
  const snapshot = opened.uiSnapshot();
  const transcript = require('../main/conversation/conversation-transcript.cjs').conversationTranscriptMessages(snapshot.messages);
  assert.equal(transcript.at(-1).text, 'Saved answer');
  assert.equal(snapshot.modelSelection.name, 'test-model');
  assert.equal(snapshot.modelSelection.providerId, 'test-provider');
  assert.equal(snapshot.thinking.level, 'high');
  assert.equal(snapshot.execution.continuationAccess.mode, 'full');
  const reply = require('../main/pi-session/open-reply').openReply(app, opened);
  assert.equal(reply.workspaceName, path.basename(root));
  assert.equal(reply.cwd, undefined);
  assert.equal(snapshot.execution.canContinueOnDevice, true);
  const switched = models.savedRunnerChoice(app, row.id, { modelName: 'changed' });
  assert.equal(switched.providerId, undefined);
  assert.equal(switched.reasoningEffort, undefined);
  const actor = require('../main/conversation/history-access').actor(app, owner);
  const local = await history.resolve(row.id);
  const access = () => require('../main/conversation/device-local-continuation.cjs')
    .nativeAccessPolicy(app, local, actor, session, row.adapterId, root);
  assert.deepEqual(await access(), policy);
  currentPolicy = { ...policy, mode: 'standard', revision: 2 };
  assert.equal(await access(), null, 'A stale preview cannot restore a revoked privilege');
  archive.eventDestination = 'hub';
  saveArchive();
  assert.equal(await access(), null, 'A Hub task cannot supply the permissions of a local chat');
  await opened.close();
});

test('a Pi preview and its next turn retain only the original owner’s native workspace permission', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-preview-access-'));
  const app = { getPath: () => root }, owner = automationIdentity();
  let viewer = owner;
  const id = 'permission-chat', file = path.join(root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl');
  const row = { id, path: file, adapterId: 'pi', count: 2, at: 123456, cwd: root,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(owner), creator: { account: 'owner', hub: owner.hub } };
  const rules = require('../main/access-control/policy');
  const policy = (id, parentId, mode) => ({ id, parentId, type: 'custom', customType: 'soduwork.access.policy',
    data: rules.create(mode, root) });
  const entries = [{ type: 'session', id, cwd: root }, policy('grant', null, 'full'),
    { type: 'message', id: 'request', parentId: 'grant', message: { role: 'user', content: 'hello' } },
    { type: 'message', id: 'answer', parentId: 'request', message: { role: 'assistant', model: 'available', content: 'hi' } }];
  const write = () => fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n'));
  fs.mkdirSync(path.dirname(file), { recursive: true }); write();
  const session = { findBySessionId: () => null, historyEntry: require('../main/pi-session/session').historyEntry };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => viewer });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => viewer);
  await history.register([row]);
  const f = fixture({ app, session, sharedHistory: history, cachedIdentity: () => viewer, identityOf: async () => viewer,
    openReply: handle => ({ ok: true, snapshot: handle.uiSnapshot?.() }) });
  const view = async () => {
    const reply = await f.open({ chatId: id, historyIntent: 'view' });
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(reply.snapshot.execution.readOnly, true);
    return reply.snapshot.execution.continuationAccess;
  };
  const send = () => f.open({ chatId: id, historyIntent: 'continue', adapterId: 'pi', modelName: 'available', accessMode: 'full' });
  assert.deepEqual(await view(), { adapterId: 'pi', mode: 'full' });
  const start = await send();
  assert.equal(start.ok, true, start.reason);
  assert.deepEqual(f.calls.at(-1).accessPolicy, rules.create('full', root));
  viewer = automationIdentity('other');
  assert.equal(await view(), undefined);
  assert.equal((await send()).ok, false);
  viewer = owner;
  entries.push(policy('downgrade', 'answer', 'standard'), policy('side-branch', 'answer', 'full'),
    { type: 'session_info', id: 'selected', parentId: 'downgrade', name: 'current' });
  write();
  assert.equal((await view()).mode, 'standard', 'A grant on an abandoned branch cannot carry over');
  assert.equal((await send()).ok, false);
  entries.push(policy('revoked', 'selected', 'readonly'), { type: 'session_info', id: 'back', parentId: 'side-branch', name: 'returned' });
  write();
  assert.equal((await view()).mode, 'readonly', 'Returning to an older branch cannot undo a newer revocation');
  entries.push({ ...policy('relocated', 'back', 'full'), data: rules.create('full', path.join(root, 'other')) });
  write();
  assert.equal(await view(), undefined);
  assert.equal((await send()).ok, false);
  assert.equal(f.calls.length, 1);
});

test('a preview racing an account change is disposed before attachment and continuation cannot displace pending approval', async () => {
  const a = automationIdentity(), b = automationIdentity('next');
  const row = { id: 'switch-preview', adapterId: 'pi', localReplica: true,
    creator: { account: 'owner', hub: a.hub }, workOwner: require('../main/platform-connections/runtime.cjs').scope(a) };
  let current = a, disposed = 0;
  const f = fixture({ cachedIdentity: () => current, sharedHistory: { resolve: async () => row,
    open: async () => { current = b; return { close: async () => { disposed++; } }; } },
    attachView: () => assert.fail('A stale preview must never enter the runtime registry') });
  const stale = await f.open({ chatId: row.id, historyIntent: 'view' });
  assert.equal(stale.ok, false);
  assert.equal(disposed, 1);

  const live = { sessionId: row.id, snapshot: () => ({ pendingPermissions: [{ id: 'prompt' }] }),
    close: () => assert.fail('A pending approval must retain its original runtime') };
  const active = fixture({ live, identity: a, sharedHistory: { resolve: async () => row,
    prepareContinuation: async () => assert.fail('Pending approval must not start a new segment') } });
  const reply = await active.open({ chatId: row.id, historyIntent: 'continue', adapterId: 'qwen' });
  assert.equal(reply.ok, false);
  assert.match(reply.reason, /执行或等待/);
  assert.equal(active.calls.length, 0);
});

test('explicit continuation reuses the same idle runtime only after verifying its receipts and exact current selection', async () => {
  const a = automationIdentity(), owner = require('../main/platform-connections/runtime.cjs').scope(a);
  const row = { id: 'warm-selection', adapterId: 'pi', localReplica: true,
    creator: { account: 'owner', hub: a.hub }, workOwner: owner };
  let unresolved = false, checks = 0;
  const live = { sessionId: row.id, ref: 'existing', adapterId: 'qwen',
    usageIdentity: { accountScope: owner, hub: a.hub, clientId: a.clientId },
    snapshot: () => ({ modelSelection: { name: 'available', activeName: 'available' },
      thinking: { level: 'low' }, accessControl: { mode: 'readonly' } }),
    close: () => assert.fail('An exact live selection must retain its native context') };
  const history = { resolve: async () => row, async prepareContinuation(id, options) {
    assert.equal(id, row.id); assert.equal(options.refresh, true); checks++;
    assert.equal(options.allowUndispatchedTail, true);
    if (options.expectedPendingUserDigest === 'older-preview')
      throw Object.assign(Error('Reopen history'), { code: 'HISTORY_PENDING_USER_TAIL_CHANGED' });
    assert.equal(options.expectedPendingUserDigest, null);
    if (unresolved) throw Object.assign(Error('missing receipt'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
    return { row };
  } };
  const f = fixture({ identity: a, live, sharedHistory: history, openReply: handle => ({ ok: true, ref: handle.ref }) });
  const options = { chatId: row.id, historyIntent: 'continue', adapterId: 'qwen', modelName: 'available',
    accessMode: 'readonly', reasoningEffort: 'low' };
  const warm = await f.open(options);
  assert.equal(warm.ok, true, warm.reason); assert.equal(warm.ref, live.ref);
  unresolved = true;
  const denied = await f.open(options);
  assert.equal(denied.ok, false); assert.match(denied.reason, /missing receipt/);
  const stale = await f.open({ ...options, expectedPendingUserDigest: 'older-preview' });
  assert.equal(stale.ok, false); assert.equal(stale.code, 'HISTORY_PENDING_USER_TAIL_CHANGED');
  assert.equal(stale.reason, 'Reopen history');
  const changedSelection = await f.open({ ...options, modelName: 'different', expectedPendingUserDigest: 'older-preview' });
  assert.equal(changedSelection.code, 'HISTORY_PENDING_USER_TAIL_CHANGED');
  assert.equal(checks, 4); assert.equal(f.calls.length, 0);
  const switched = { ...live, nativeSessionId: 'current' };
  const generic = { id: 'old', adapterId: 'qwen', revision: '4' };
  const switchedSources = [generic, { id: 'retired-codex', adapterId: 'codex', revision: '6',
    backgroundCommands: { binding: 'a'.repeat(64), callIds: ['preview'] } }];
  let guarded;
  const rebind = fixture({ identity: a, live: switched, sharedHistory: { resolve: async () => row,
    prepareContinuation: async () => ({ row, historyRecovery: { retiredRunnerSources: [generic] } }),
    verifyRetiredToolSend: async (...args) => { guarded = args; } } });
  assert.equal((await rebind.open(options)).ok, true);
  assert.equal(switched.verifyRecoverySend.keepBackgroundProof, false);
  switched.verifyRecoverySend = null; // The first generic recovery turn was accepted.
  switched.bindSwitchedBackgroundProof({ retiredRunnerSources: [generic] });
  assert.equal(switched.verifyRecoverySend, null);
  switched.bindSwitchedBackgroundProof({ retiredRunnerSources: switchedSources });
  assert.equal(switched.verifyRecoverySend.keepBackgroundProof, true);
  await switched.verifyRecoverySend();
  assert.deepEqual(guarded, [row.id, switched.nativeSessionId, switchedSources]);
  const nextCheckpoint = [...switchedSources, { id: 'later-runner', adapterId: 'qwen', revision: '10' }];
  switched.bindSwitchedBackgroundProof({ retiredRunnerSources: nextCheckpoint });
  await switched.verifyRecoverySend();
  assert.deepEqual(guarded, [row.id, switched.nativeSessionId, nextCheckpoint]);
  let retired = 0;
  const outdated = { ...live, verifyRecoverySend() {}, close: async () => { retired++; return true; } };
  const recovered = fixture({ identity: a, live: outdated, sharedHistory: { resolve: async () => row,
    prepareContinuation: async () => ({ row, prefix: { messages: [], tools: [] } }) } });
  await recovered.open(options);
  assert.equal(retired, 1, 'a newly settled history must retire the old first-send check');
  const matches = require('../main/conversation/device-local-continuation.cjs').matchesLiveSelection;
  for (const changed of [{ modelName: '' }, { adapterId: 'pi' }, { accessMode: 'standard' }, { reasoningEffort: 'high' }])
    assert.equal(matches(live, { ...options, ...changed }, a, owner), false);
});

test('Pi continuation retires the unresolved native handle even when its public chat ID differs', async () => {
  const actor = automationIdentity(), owner = require('../main/platform-connections/runtime.cjs').scope(actor);
  const row = { id: 'pi-public', adapterId: 'pi', localReplica: true, workOwner: owner,
    creator: { account: 'owner', hub: actor.hub } };
  const sources = [{ id: 'old-pi-native', adapterId: 'pi', revision: 'a'.repeat(64) }];
  const recovery = { row, prefix: { messages: [{ role: 'user', text: 'Publish' }], tools: [] },
    historyRecovery: { retiredPiSources: sources } };
  let closed = false, valid = true;
  const original = { sessionId: row.id, nativeSessionId: sources[0].id, ref: 'old', adapterId: 'pi',
    usageIdentity: { accountScope: owner, hub: actor.hub, clientId: actor.clientId },
    snapshot: () => ({ status: 'idle', accessControl: { mode: 'readonly' },
      modelSelection: { name: 'available', activeName: 'available', model: { id: 'available' } } }),
    close: async () => { closed = true; return true; } };
  const fresh = { sessionId: row.id, nativeSessionId: 'fresh-pi-native', ref: 'fresh', close: async () => {} };
  const history = { resolve: async () => row, prepareContinuation: async () => recovery,
    async verifyRetiredToolSend(id, active, checked) {
      assert.equal(id, row.id); assert.equal(active, fresh.nativeSessionId); assert.deepEqual(checked, sources);
      if (!valid) throw Object.assign(Error('Native execution changed'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
    } };
  const f = fixture({ identity: actor, live: original, session: { findBySessionId: () => closed ? null : original,
    get: ref => ref === fresh.ref ? fresh : original },
    sharedHistory: history, openResult: { ok: true, session: fresh } });
  const opened = await f.open({ chatId: row.id, historyIntent: 'continue', adapterId: 'pi', modelName: 'available', accessMode: 'readonly' });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(closed, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].deviceHistoryRecovery, recovery);
  await fresh.verifyRecoverySend();
  valid = false;
  await assert.rejects(fresh.verifyRecoverySend(), { code: 'HISTORY_UNRESOLVED_TOOLS' });
});

test('a missing Runner directory entry needs a fresh authoritative receipt to recover through the legacy path', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-runner-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, row = { id: 'runner-recovery', adapterId: 'qwen' };
  const resolve = require('../main/conversation/native-history-opening.cjs').resolve;
  const session = { archivedConversation: async () => null };
  for (const status of ['missing', 'present', 'unavailable']) {
    const history = { async prepareContinuation(id, options) {
      assert.equal(id, row.id); assert.equal(options.refresh, true);
      if (status === 'unavailable') throw Object.assign(Error('Runner archive access failed'), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
      return { row, historyRecovery: { nativeArchiveMissing: status === 'missing' } };
    } };
    const pending = resolve({ app, session, history, row });
    if (status === 'missing') assert.equal((await pending).recovery.historyRecovery.nativeArchiveMissing, true);
    else await assert.rejects(pending, { code: 'NATIVE_HISTORY_UNAVAILABLE' });
  }
});

test('only a confirmed model or adapter failure can fall back to the owner’s protected transcript', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-owned-history-preview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, a = automationIdentity();
  const row = { id: 'owner-private', adapterId: 'pi', creator: { account: 'owner', hub: a.hub } };
  require('../main/conversation/session-memory').bind(app, row.id, a, ['private-selection'], true);
  for (const code of ['LOCAL_HISTORY_MODEL_UNAVAILABLE', 'RUNNER_MODEL_UNAVAILABLE', 'ADAPTER_NOT_FOUND', 'TASK_BINDING_MISMATCH']) {
    let reads = 0;
    const f = fixture({ app, identity: a, archive: row, openResult: { ok: false, runtimeError: code },
      sharedHistory: { resolve: async () => row, open: async (_id, options) => {
        assert.equal(options.allowContinuation, false);
        assert.match(options.previewReason, /底座或模型/);
        reads++;
        return { localReplica: true, readOnly: true, sessionId: row.id };
      } } });
    const result = await f.open({ chatId: row.id, historyIntent: 'view' });
    assert.equal(result.ok, code !== 'TASK_BINDING_MISMATCH');
    assert.equal(result.modelUnavailable === true, ['LOCAL_HISTORY_MODEL_UNAVAILABLE', 'RUNNER_MODEL_UNAVAILABLE'].includes(code));
    assert.equal(reads, result.ok ? 1 : 0);
  }
});

test('a private owner can replace an unavailable model only from the matching preview', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-private-model-pick-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, identity = automationIdentity();
  const row = { id: 'private-chat', adapterId: 'pi', cwd: root, creator: { account: 'owner', hub: identity.hub } };
  require('../main/conversation/session-memory').bind(app, row.id, identity, ['private-selection'], true);
  const picks = [];
  const live = { sessionId: row.id, ref: 'existing', adapterId: 'pi', cwd: root,
    snapshot: () => ({ status:'idle' }), selectModel: async (...args) => { picks.push(args); return { ok:true }; } };
  const preview = { sessionId: row.id, ref: 'owner-preview', localReplica: true,
    snapshot: () => ({ execution: { ownerHistoryPreview: true, canContinueOnDevice: true } }) };
  const request = { chatId:row.id, historyIntent:'view', ownerModelRef:preview.ref, modelName:'replacement', modelProviderId:'original' };
  for (const attached of [false, true]) {
    const f = fixture({ app, identity, archive: row, sharedHistory:{ resolve:async () => row },
      live: attached ? live : null, session: { get: ref => ref === preview.ref ? preview : live } });
    preview.attachedWindow = { webContents: {} };
    assert.equal((await f.open(request)).ok, false);
    preview.attachedWindow.webContents = f.event.sender;
    const result = await f.open(request);
    assert.equal(result.ok, true, result.reason);
    if (attached) assert.deepEqual(picks, [['replacement', 'original']]);
    else {
      assert.equal(f.calls[0].ownerModelReplacement, true);
      assert.equal(f.calls[0].modelName, 'replacement');
      assert.equal(f.calls[0].modelProviderId, 'original');
    }
  }
});

test('a new private app edit records its own allocation without granting scratch capture', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-edit-binding-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const app = { getPath: () => profile };
  const config = require('../main/pi-session/environment-ipc').createConfiguration(() => app);
  const bindings = require('../main/conversation/workspace-binding.cjs');
  t.mock.method(require('../main/jiyong-edit-source.cjs'), 'prepare', async () => ({ guide: 'Edit source' }));
  for (const id of ['managed', 'explicit']) {
    const source = fixture({ app, identity: automationIdentity(), newCwd: config._newSessionCwd, workDir: config.workDir,
      openResult: { ok: true, session: { sessionId: id, close: async () => true } } });
    const result = await source.open({ pluginEditId: 'local:sample', ...(id === 'explicit' ? { cwd: profile } : {}) });
    assert.equal(result.ok, true, result.reason);
    const { cwd, ref } = source.calls[0];
    const binding = bindings.read(app, id);
    assert.equal(binding.appEditRef, id === 'managed' ? ref : undefined);
    assert.equal(binding.scratchRef, undefined);
    assert.equal(bindings.ownsScratch(binding, config.workDir(app), cwd), false);
  }
});

test('only a newly allocated desktop scratch directory keeps its capture authority on reopen', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-scratch-binding-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const app = { getPath: () => profile };
  const config = require('../main/pi-session/environment-ipc').createConfiguration(() => app);
  const bindings = require('../main/conversation/workspace-binding.cjs');
  const options = { app, newCwd: config._newSessionCwd, workDir: config.workDir,
    openResult: { ok: true, session: { sessionId: 'local', close: async () => true } } };
  const fresh = fixture(options);
  const first = await fresh.open({});
  assert.equal(first.ok, true, first.reason);
  const { cwd, ref, scratchWorkRoot } = fresh.calls[0];
  assert.ok(bindings.ownsScratch(bindings.read(app, 'local'), scratchWorkRoot, cwd));
  assert.throws(() => config._newSessionCwd(app, ref, {}), { code: 'EEXIST' });

  if (process.platform === 'darwin') {
    const dir = path.join(profile, 'conversation-workspaces'), file = path.join(dir, fs.readdirSync(dir)[0]);
    const prior = bindings.read(app, 'local');
    const [dev, ino, birth] = prior.identity.split(':');
    fs.writeFileSync(file, JSON.stringify({ ...prior, identity: [BigInt(dev) + 1n, ino, birth].join(':') }));
  }
  const identity = automationIdentity();
  const row = { id: 'local', cwd, adapterId: 'pi', localReplica: true, count: 2, creator: { account: 'owner', hub: identity.hub },
    workOwner: require('../main/platform-connections/runtime.cjs').scope(identity) };
  const reopened = fixture({ ...options, identity, archive: row, sharedHistory: { resolve: async () => row } });
  const next = await reopened.open({ chatId: row.id });
  assert.equal(next.ok, true, next.reason);
  assert.notEqual(reopened.calls[0].ref, ref);
  assert.equal(reopened.calls[0].workspaceBinding.scratchRef, ref);
  assert.equal(reopened.calls[0].cwd, cwd);
  bindings.check(bindings.read(app, 'local'), cwd);

  const other = fixture({ ...options, openResult: { ok: true, session: { sessionId: 'other', close: async () => true } } });
  const selected = await other.open({ cwd, scratchWorkRoot, workspaceBinding: { scratchRef: ref } });
  assert.equal(selected.ok, true, selected.reason);
  assert.ok(other.calls[0].deliveryWorkspace);
  assert.equal(bindings.read(app, 'other').scratchRef, undefined);
  const collision = fixture({ ...options, newCwd(app, ref, request) {
    config._newSessionCwd(app, ref, request);
    return config._newSessionCwd(app, ref, request);
  } });
  assert.equal((await collision.open({})).ok, false);
  assert.equal(collision.calls.length, 0);
});

test('ordinary desktop chat saves a new session summary without reading private memory or backfilling shared history', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-desktop-private-context-'));
  const a = automationIdentity(), b = automationIdentity('second'), app = { getPath: () => root };
  const memory = require('../main/conversation/session-memory');
  const local = require('../main/conversation/local-memory');
  const access = require('../main/conversation/history-access');
  const { scope } = require('../main/platform-connections/runtime.cjs');
  const document = local.createPersonal({ app, owner: scope(a), title: 'Private', content: 'synthetic private memory' });
  let organizationReads = 0;
  t.mock.method(require('../main/conversation/organization-context'), 'context', async () => {
    organizationReads++;
    return { prompt: 'synthetic organization memory', items: [] };
  });
  const memories = memory.install({ app, ipcMain: { handle() {} }, identityOf: async () => a });
  let current = a;
  const history = require('../main/conversation/shared-history.cjs').create({
    app, session: {}, identityOf: () => current,
  });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const row = { id: 'ordinary', adapterId: 'pi', localReplica: true, count: 2, creator: { account: 'owner', hub: a.hub } };
  const messages = [];
  let receive;
  const handle = { sessionId: row.id, close: async () => true,
    subscribe(fn) { receive = fn; }, snapshot: () => ({ status: 'idle', messages }) };
  const opens = fixture({ app, memories, identity: a, archive: row, openResult: { ok: true, session: handle },
    sharedHistory: { resolve: async () => row } });
  for (const options of [{ sidebarProjectId: 'local-folder' }, { chatId: row.id }]) {
    const opened = await opens.open(options);
    assert.equal(opened.ok, true, opened.reason);
    assert.equal(organizationReads, 0);
    assert.deepEqual(handle.ui.memoryScopes.map(item => item.scope), options.chatId ? [] : ['session']);
    if (!options.chatId) {
      messages.push({ role: 'user', content: 'Check the report' }, { role: 'assistant', content: 'Report verified' });
      receive({ type: 'turn.completed' });
      await handle.ui.memorySubscription();
      const saved = local.get({ app, owner: scope(a), id: document.item.id }).item.content;
      assert.match(saved, /Report verified/);
      assert.match(saved, /synthetic private memory/);
      assert.equal(local.list({ app, owner: scope(b), scope: 'personal' }).items.length, 0);
    }
    assert.deepEqual(access.assertDeviceReadable(app, row.id, access.actor(app, b), row),
      { sharedOnDevice: true, originalOwner: scope(a) });
    assert.ok(!opens.calls.at(-1).contextPrompts.some(value => /synthetic/.test(value)));
  }
  const privateRow = { ...row, cwd: root, id: 'private' }, privateHandle = { sessionId: privateRow.id, close: handle.close };
  const privateOpens = fixture({ app, memories, identity: a, archive: privateRow, openResult: { ok: true, session: privateHandle },
    sharedHistory: { resolve: async () => privateRow } });
  for (const options of [{ memoryIds: [document.item.id] }, { chatId: privateRow.id }]) {
    const opened = await privateOpens.open({ cwd: root, ...options, deviceChatContext: true });
    assert.equal(opened.ok, true, opened.reason);
    assert.equal(privateOpens.calls.at(-1).deliveryWorkspace, null);
    assert.ok(privateOpens.calls.at(-1).contextPrompts.some(value => value.includes('synthetic private memory')));
    assert.ok(privateHandle.ui.memoryScopes.length);
    assert.equal(access.assertDeviceReadable(app, privateRow.id, access.actor(app, b), privateRow).sharedOnDevice, true);
    assert.throws(() => access.assertReadable(app, privateRow.id, access.actor(app, b), privateRow));
    assert.throws(() => memories.binding(app, privateRow.id, b));
  }
  assert.equal(organizationReads, 2);
  await history.register([row, privateRow]);
  assert.deepEqual((await history.page()).chats.map(chat => chat.id).sort(), ['ordinary', 'private']);
  current = b;
  assert.deepEqual((await history.page()).chats.map(chat => chat.id).sort(), ['ordinary', 'private']);
});

test('a downloaded transcript cannot shadow the cloud original on repeated desktop opens', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-cloud-copy-open-'));
  const app = { getPath: () => root };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(root, 'replicas.sqlite'));
  const bridge = require('../main/agent-runtime/pi-session-bridge').createPiSessionBridge({
    sessionModule: { open() { assert.fail('must not execute locally'); }, probe() {} }, runnerAdapters: [],
  });
  const original = 'cloud-sync-original', copy = 'copy-local';
  store.register([{ id: copy, cached: true, source: { id: original } }]);
  let localReads = 0, remoteReads = 0;
  const view = (id, remote) => ({ ref: 'view-' + id, sessionId: id, cwd: root,
    localReplica: !remote, passiveCloudView: remote, snapshot: () => ({ messages: [{role: 'assistant', text: 'CLOUD-OK'}] }),
    close: async () => true });
  const f = fixture({ app, session: bridge,
    sharedHistory: { store, resolve: async id => store.get(id), open: async id => { localReads++; return view(store.get(id).id, false); } },
    cloudHandoff: { isRemote: id => id === original, observe() {}, reopen: async id => { remoteReads++; return view(id, true); } },
    openReply: handle => ({ ok: true, sessionId: handle.sessionId, cloud: handle.passiveCloudView, messages: handle.snapshot().messages }),
  });
  t.after(async () => { for (const h of bridge.list()) await h.close(); store.close(); fs.rmSync(root, {recursive: true, force: true}); });
  for (let i = 0; i < 3; i++) {
    const reply = await f.open({chatId: original});
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(reply.sessionId, original);
    assert.equal(reply.cloud, true);
    assert.equal(reply.messages[0].text, 'CLOUD-OK');
  }
  assert.equal(remoteReads, 1);
  assert.equal(localReads, 0);
  assert.equal(store.get(copy).id, copy, 'the explicit local copy remains available');
});

test('local history aliases reopen their canonical registered view without identity conflicts', async t => {
  const bridge = require('../main/agent-runtime/pi-session-bridge').createPiSessionBridge({
    sessionModule: { open() { assert.fail('read-only history must not execute'); }, probe() {} }, runnerAdapters: [],
  });
  const row = {id: 'copy-local', cached: true, historyAliasIds: ['source-alias']};
  const f = fixture({ session: bridge, sharedHistory: { resolve: async () => row,
    open: async () => ({ref: 'local-copy', sessionId: row.id, localReplica: true, close: async () => true}) },
    openReply: handle => ({ok: true, sessionId: handle.sessionId}),
  });
  t.after(async () => { for (const h of bridge.list()) await h.close(); });
  for (let i = 0; i < 3; i++) assert.equal((await f.open({chatId: 'source-alias'})).sessionId, row.id);
  assert.equal(bridge.list().length, 1);
});

test('a downloaded account transcript cannot intercept authenticated original opens or bypass account login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-account-copy-open-'));
  const app = { getPath: () => root }, actor = automationIdentity();
  const store = require('../main/conversation/replica-store.cjs').create(path.join(root, 'replicas.sqlite'));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const original = 'acct-original', copy = 'copy-local';
  store.register([{ id: copy, cached: true, source: { id: original }, historyAliasIds: ['explicit-native-alias'] }]);
  let current = actor, localReads = 0, accountReads = 0;
  const f = fixture({ app, cachedIdentity: () => current, identityOf: async () => current,
    sharedHistory: { store, resolve: async id => current ? store.get(id) : null, open: async id => {
      localReads++; return { sessionId: id, localReplica: true };
    } },
    accountSync: { isAccountConversation: id => id === original,
      row: async () => ({ id: original, sourceClientId: 'other-device', sourceSessionId: 'foreign-native' }),
      openProjection: async id => { accountReads++; return { sessionId: id, adapterId: 'account-sync' }; } },
    openReply: handle => ({ ok: true, sessionId: handle.sessionId, localReplica: handle.localReplica,
      adapterId: handle.adapterId }),
  });
  assert.equal(store.get(original).id, copy, 'the passive read locator remains available');
  const reply = await f.open({ chatId: original });
  assert.equal(reply.ok, true, reply.reason); assert.equal(reply.sessionId, original);
  assert.equal(reply.adapterId, 'account-sync'); assert.equal(localReads, 0); assert.equal(accountReads, 1);
  current = null;
  assert.equal((await f.open({ chatId: original })).ok, false);
  for (const id of [copy, 'explicit-native-alias']) assert.equal((await f.open({ chatId: id })).ok, false,
    'Explicit logout cannot open a retained account-owned copy');
  current = actor;
  for (const id of [copy, 'explicit-native-alias']) {
    const local = await f.open({ chatId: id });
    assert.equal(local.ok, true, local.reason); assert.equal(local.sessionId, copy); assert.equal(local.localReplica, true);
  }
  assert.equal(accountReads, 1); assert.equal(f.calls.length, 0);
});

for (const adapterId of ['claude', 'harness2']) {
  test(`${adapterId}: retired local history opens a passive transcript without resolving credentials or starting a runtime`, async () => {
    const actor = automationIdentity();
    const local = { id: 'retired-' + adapterId, adapterId, localReplica: true, creator: { account: 'owner', hub: actor.hub },
      workOwner: require('../main/platform-connections/runtime.cjs').scope(actor) };
    const projection = { sessionId: local.id, localReplica: true, readOnly: true };
    let reads = 0;
    const f = fixture({ identityOf: async () => assert.fail('Reading retired history cannot resolve execution credentials'),
      sharedHistory: { resolve: async () => local, open: async () => { reads++; return projection; } },
      openReply: handle => ({ ok: true, readOnly: handle.readOnly, sessionId: handle.sessionId }) });
    const reply = await f.open({ chatId: local.id, adapterId: 'pi' });
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(reply.readOnly, true);
    assert.equal(reply.sessionId, local.id);
    assert.equal(reads, 1);
    assert.equal(f.calls.length, 0, 'A stale renderer selection must not replace the saved runtime');
  });
}

test('owned local history remains readable offline without starting a runtime or changing cloud access', async () => {
  for (const unavailable of [async () => null, async () => { throw Error('Hub offline'); }]) {
    const local = { id: 'offline-native', adapterId: 'codex-harness', localReplica: true,
      creator: { account: 'owner', hub: automationIdentity().hub },
      workOwner: require('../main/platform-connections/runtime.cjs').scope(automationIdentity()) };
    const projection = { sessionId: local.id, localReplica: true, readOnly: true };
    const f = fixture({ identityOf: unavailable, sharedHistory: {
      store: { get: async id => id === local.id ? local : null },
      resolve: async id => id === local.id ? local : null, open: async () => projection,
    }, openReply: handle => ({ ok: true, readOnly: handle.readOnly }) });
    assert.equal((await f.open({ chatId: local.id })).readOnly, true);
    assert.equal(f.calls.length, 0);
    assert.equal((await f.open({ chatId: 'cloud-execution:private' })).ok, false);
  }
});

test('requirement execution IPC opens and reattaches the remote view without starting a native runtime', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-task-execution-ipc-'));
  const app = { getPath: () => root }, actor = automationIdentity();
  let allowed = true, reads = 0, view;
  const context = { location: { mode: 'remote' }, runner: { runnerId: 'isolated-cloud' } };
  const cloud = require('../main/conversation/cloud-handoff').create({ app, identityOf: async () => actor,
    interval: 60000, request: async (_, route) => {
      if (route === '/tasks/req') {
        reads++;
        if (!allowed) throw Error('access revoked');
        return { id: 'req', kind: 'requirement', status: 'done', workRouting: { executionContext: context } };
      }
      if (route.includes('/ai-session?')) return { ok: true, taskId: 'req', ref: 'cloud-run',
        runnerId: 'isolated-cloud', executionContext: context, canSend: true, status: 'done', last: 0, items: [] };
      if (route.endsWith('/attachments')) return [];
      assert.fail(route);
    } });
  t.after(async () => { await view?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const first = fixture({ app, cloudHandoff: cloud, attachView: remote => (view = remote) });
  const input = { chatId: 'task-execution:req', taskRef: 'req', taskSession: true };
  assert.equal((await first.open(input)).ok, true);
  assert.equal(first.calls.length, 0);
  assert.equal(view.passiveCloudView, true);
  const again = fixture({ app, cloudHandoff: cloud, live: view });
  assert.equal((await again.open(input)).ok, true);
  assert.equal(reads, 2, 'live reuse must revalidate authoritative task access');
  assert.equal(again.calls.length, 0);
  allowed = false;
  assert.equal((await again.open(input)).ok, false);
  assert.equal(again.calls.length, 0);
  const missing = fixture({ app, cloudHandoff: cloud });
  assert.equal((await missing.open(input)).ok, false);
  assert.equal(missing.calls.length, 0, 'failed remote opens must never manufacture local conversations');
});

test('an account switch while the initial identity is resolving rejects before runtime work', async () => {
  const owner = automationIdentity(); let current = owner, releaseIdentity, identityStarted = false;
  const delayed = new Promise(resolve => { releaseIdentity = resolve; });
  const f = fixture({ cachedIdentity: () => current, identityOf: async () => {
    identityStarted = true; await delayed; return current;
  } });
  const opening = f.open({});
  while (!identityStarted) await new Promise(resolve => setImmediate(resolve));
  current = automationIdentity('other-account');
  releaseIdentity();
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号已切换/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.rendererGrants(), 0);
  assert.equal(f.viewAttachments(), 0);
});

test('direct expected identity rejects a different uid on the same Hub and client but tolerates token refresh', async () => {
  const expected = automationIdentity('expected-account');
  const other = automationIdentity('other-account');
  const blocked = fixture({ cachedIdentity: () => other, identityOf: async () => other });
  const rejected = await blocked.openExpected({}, expected);
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /连接环境已切换/);
  assert.equal(blocked.calls.length, 0, 'the mismatched account must be rejected before runtime creation');

  const refreshed = { ...expected, session: expected.session.split('.')[0] + '.' + 'b'.repeat(64) };
  const allowed = fixture({ cachedIdentity: () => refreshed, identityOf: async () => refreshed });
  const opened = await allowed.openExpected({}, expected);
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(allowed.calls.length, 1, 'a token refresh for the same account and connection stays valid');
});

test('direct expected identity rejects a same-account connection switch during preparation', async () => {
  const owner = automationIdentity(); let current = owner;
  const f = fixture({ identityOf: async () => current, resolve: async () => {
    current = { ...owner, hub: 'http://other-fixture.invalid' };
    return { catalog: {}, selectedSkills: [], capabilityIds: [] };
  } });
  const result = await f.openExpected({}, owner);
  assert.equal(result.ok, false);
  assert.match(result.reason, /连接环境已切换|账号已切换/);
  assert.equal(f.calls.length, 0, 'an expected connection remains fixed through preparation');
  assert.equal(f.rendererGrants(), 0);
});

test('direct expected identity closes a runtime if the same account changes connection during finalization', async () => {
  const owner = automationIdentity(); let current = owner, closes = 0;
  const handle = { ref: 'expected-ref', sessionId: 'expected-session', cwd: os.tmpdir(),
    close: async () => { closes++; return true; } };
  const f = fixture({ identityOf: async () => current, openResult: { ok: true, session: handle },
    memoryAttach: async () => { current = { ...owner, hub: 'http://other-fixture.invalid' }; } });
  const result = await f.openExpected({}, owner);
  assert.equal(result.ok, false);
  assert.match(result.reason, /连接环境已切换|账号已切换/);
  assert.equal(closes, 1);
  assert.equal(f.rendererGrants(), 0);
  assert.equal(f.viewAttachments(), 0);
});

test('cloud finalization failure detaches and closes the registered passive view', async () => {
  let closes = 0;
  const remote = { ref: 'cloud-ref', sessionId: 'cloud-session', close: async () => { closes++; return true; } };
  const f = fixture({
    cloudHandoff: { reopen: async () => remote, observe() {} },
    attachView: value => value,
    wire: () => { throw Error('cloud wire failed'); },
  });
  const result = await f.open({ chatId: remote.sessionId });
  assert.equal(result.ok, false);
  assert.match(result.reason, /cloud wire failed/);
  assert.equal(f.viewAttachments(), 1);
  assert.equal(f.viewDetachments(), 1);
  assert.equal(closes, 1);
});

test('opened runtime finalization failure detaches and closes an already attached handle', async () => {
  let closes = 0;
  const handle = { ref: 'opened-ref', sessionId: 'opened-session', cwd: os.tmpdir(),
    close: async () => { closes++; return true; } };
  const f = fixture({ openResult: { ok: true, session: handle },
    openReply: () => { throw Error('reply failed'); } });
  const result = await f.open({});
  assert.equal(result.ok, false);
  assert.match(result.reason, /reply failed/);
  assert.equal(f.viewAttachments(), 1);
  assert.equal(f.viewDetachments(), 1);
  assert.equal(closes, 1);
});

test('a live finalization failure discards renderer ownership without closing the existing runtime', async () => {
  let closes = 0;
  const live = { ref: 'live-ref', sessionId: 'live-session', cwd: os.tmpdir(),
    close: async () => { closes++; return true; } };
  const f = fixture({ live, openReply: () => { throw Error('live reply failed'); } });
  const result = await f.open({ chatId: live.sessionId });
  assert.equal(result.ok, false);
  assert.match(result.reason, /live reply failed/);
  assert.equal(f.viewAttachments(), 1);
  assert.equal(f.viewDetachments(), 1);
  assert.equal(closes, 0, 'failed reattachment cannot destroy a pre-existing runtime');
  assert.equal(f.ownerActions.some(action => action[0] === 'quarantine'), false);
});

test('opening a synchronized local alias reattaches the native runtime without a partial account projection', async () => {
  const identity = automationIdentity();
  let projections = 0;
  const live = { ref: 'native-ref', sessionId: 'native-session', cwd: os.tmpdir(),
    historyRow: () => ({ id: 'native-session', workOwner: require('../main/platform-connections/runtime.cjs').scope(identity),
      creator: { account: 'owner', hub: identity.hub } }) };
  const f = fixture({ live, identityOf: async () => identity, accountSync: {
    isAccountConversation: id => id === 'account-copy',
    row: async () => ({ id: 'account-copy', sourceClientId: identity.clientId, sourceSessionId: live.sessionId }),
    openProjection: async () => { projections++; return null; },
  } });
  const result = await f.open({ chatId: 'account-copy' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(f.calls.length, 0, 'no second runtime is started');
  assert.equal(f.viewAttachments(), 1);
  assert.equal(projections, 0, 'the complete native transcript remains authoritative');
});

test('an alias restored before the history cache is ready still opens the native conversation', async () => {
  const identity = automationIdentity();
  const live = { ref: 'native-ref', sessionId: 'native-session', cwd: os.tmpdir(),
    historyRow: () => ({ id: 'native-session', workOwner: require('../main/platform-connections/runtime.cjs').scope(identity),
      creator: { account: 'owner', hub: identity.hub } }) };
  const f = fixture({ live, identityOf: async () => identity, accountSync: {
    isAccountConversation: () => false,
    openProjection: async () => ({ historyRow: () => ({ id: 'account-copy',
      sourceClientId: identity.clientId, sourceSessionId: live.sessionId }) }),
  }, attachView: () => { throw Error('A local source must not become a passive account view'); } });
  const result = await f.open({ chatId: 'account-copy' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(f.calls.length, 0);
  assert.equal(f.viewAttachments(), 1);
});

test('a stale account projection never falls through to the Agent registry', async () => {
  const identity = automationIdentity();
  const f = fixture({ identityOf: async () => identity, archive: {
    id: 'stale-account-row', adapterId: 'account-sync', accountConversation: true,
    accountProjection: true, owner: require('../main/platform-connections/runtime.cjs').connectionScope(identity),
    sourceClientId: identity.clientId, sourceSessionId: 'native-source',
  }, accountSync: {
    isAccountConversation: () => false,
    openProjection: async () => null,
  } });
  const result = await f.open({ chatId: 'stale-account-row' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ACCOUNT_HISTORY_UNAVAILABLE');
  assert.notEqual(result.notFound, true);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
  assert.equal(f.calls.length, 0);
});

test('verified native archive ignores stale account flags on the sidebar row', async () => {
  const identity = automationIdentity();
  const local = {id: 'native-source', adapterId: 'pi', path: 'verified-archive',
    localReplica: true, creator: { account: 'owner', hub: identity.hub },
    workOwner: require('../main/platform-connections/runtime.cjs').scope(identity)};
  const f = fixture({archive: local, sharedHistory: {resolve: async () => local},
    accountSync: {openProjection: async () => assert.fail('native history must not read an account projection') }});
  const reply = await f.open({chatId: local.id, adapterId: 'account-sync', accountConversation: true, accountProjection: true});
  assert.equal(reply.ok, true, reply.reason);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].adapterId, 'pi');
});

test('an unconfirmed close leaves the failed open quarantined', async () => {
  let closes = 0;
  const handle = { ref: 'unclosed-ref', sessionId: 'unclosed-session', cwd: os.tmpdir(),
    close: async () => { closes++; return false; } };
  const f = fixture({ openResult: { ok: true, session: handle },
    openReply: () => { throw Error('reply failed'); } });
  const result = await f.open({});
  assert.equal(result.ok, false);
  assert.equal(closes, 1);
  assert.deepEqual(f.ownerActions.map(action => [action[0], action[2]]),
    [['quarantine', undefined], ['closed', false]]);
});

test('consent finalization and immediate rollback share one failed-open close', async () => {
  let closes = 0, tracked, finish;
  const handle = { ref: 'consent-ref', sessionId: 'consent-session', cwd: os.tmpdir(),
    close: async () => { closes++; return true; } };
  const consent = { assertValid() {}, track(promise) { tracked = promise; }, commit() {},
    finish() { finish = tracked.then(result => result.session.close()); } };
  const f = fixture({ openResult: { ok: true, session: handle },
    newChatAccess: { reserve: () => consent },
    openReply: () => { throw Error('consent reply failed'); } });
  const result = await f.open({ accessMode: 'full', accessDraftId: 'draft', accessConsentId: 'consent' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /consent reply failed/);
  await finish;
  assert.equal(closes, 1, 'the reservation must await the same cleanup as immediate rollback');
  assert.equal(f.viewDetachments(), 1);
  assert.deepEqual(f.ownerActions.map(action => [action[0], action[2]]),
    [['quarantine', undefined], ['closed', true]]);
});

test('memory finalization failure closes an opened handle before renderer attachment', async () => {
  let closes = 0;
  const handle = { ref: 'memory-ref', sessionId: 'memory-session', cwd: os.tmpdir(),
    close: async () => { closes++; return true; } };
  const f = fixture({ openResult: { ok: true, session: handle },
    memoryAttach: async () => { throw Error('memory failed'); } });
  const result = await f.open({});
  assert.equal(result.ok, false);
  assert.match(result.reason, /memory failed/);
  assert.equal(f.viewAttachments(), 0);
  assert.equal(f.viewDetachments(), 1);
  assert.equal(closes, 1);
});

test('an account switch while an archived runtime is opening closes it before any attachment', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-history-open-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = automationIdentity(), archive = { id: 'history', path: path.join(root, 'history.jsonl'),
    cwd: root, adapterId: 'pi', workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(archive.path, JSON.stringify({ type: 'session', id: archive.id }) + '\n');
  let resolveOpen, current = owner, closes = 0;
  const delayed = new Promise(resolve => { resolveOpen = resolve; });
  const handle = { sessionId: archive.id, cwd: root, close: async () => { closes++; } };
  const f = fixture({ app: { getPath: () => root }, archive, identityOf: async () => current,
    openResult: delayed });
  const opening = f.open({ chatId: archive.id });
  while (f.calls.length === 0) await new Promise(resolve => setImmediate(resolve));
  current = automationIdentity('other-account');
  resolveOpen({ ok: true, session: handle });
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号已切换/);
  assert.equal(closes, 1, 'the old-account runtime must be closed before it can be attached');
});

test('an ownerless native archive cannot be claimed by direct open', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-history-legacy-open-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archive = { id: 'legacy-open', path: path.join(root, 'legacy-open.jsonl'), cwd: root,
    adapterId: 'pi', count: 1 };
  fs.writeFileSync(archive.path, JSON.stringify({ type: 'session', id: archive.id }) + '\n');
  const original = fs.readFileSync(archive.path);
  const f = fixture({ app: { getPath: () => root }, archive });
  const result = await f.open({ chatId: archive.id });
  assert.equal(result.ok, false); assert.match(result.reason, /无法确认.*当前账号/);
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(path.join(root, 'conversation-history-owners')), false);
  assert.deepEqual(fs.readFileSync(archive.path), original, 'Direct open preserves the unowned original for explicit import');
});

test('an account switch during archived setup closes the runtime before renderer grants or attachment', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-history-setup-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = automationIdentity(), archive = { id: 'history-setup',
    path: path.join(root, 'history-setup.jsonl'), cwd: root, adapterId: 'pi',
    workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(archive.path, JSON.stringify({ type: 'session', id: archive.id }) + '\n');
  let releaseMemory, memoryStarted = false, current = owner, closes = 0;
  const memory = new Promise(resolve => { releaseMemory = resolve; });
  const handle = { sessionId: archive.id, cwd: root, close: async () => { closes++; } };
  const f = fixture({ app: { getPath: () => root }, archive, identityOf: async () => current,
    openResult: { ok: true, session: handle },
    memoryAttach: async () => { memoryStarted = true; await memory; } });
  const opening = f.open({ chatId: archive.id });
  while (!memoryStarted) await new Promise(resolve => setImmediate(resolve));
  current = automationIdentity('other-account');
  releaseMemory();
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号已切换/);
  assert.equal(closes, 1);
  assert.equal(f.rendererGrants(), 0, 'the old-account archive must not grant its renderer application');
  assert.equal(f.viewAttachments(), 0, 'the old-account archive must not reach renderer attachment');
});

test('an account switch during new-session setup closes the runtime before renderer attachment', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-new-setup-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = automationIdentity(); let current = owner, releaseMemory, memoryStarted = false, closes = 0;
  const memory = new Promise(resolve => { releaseMemory = resolve; });
  const handle = { sessionId: 'new-session', cwd: root, close: async () => { closes++; } };
  const f = fixture({ app: { getPath: () => root }, identityOf: async () => current,
    openResult: { ok: true, session: handle },
    memoryAttach: async () => { memoryStarted = true; await memory; } });
  const opening = f.open({});
  while (!memoryStarted) await new Promise(resolve => setImmediate(resolve));
  current = automationIdentity('other-account');
  releaseMemory();
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号已切换/);
  assert.equal(closes, 1);
  assert.equal(f.rendererGrants(), 0, 'the old-account runtime must not grant its renderer application');
  assert.equal(f.viewAttachments(), 0);
});

test('an account switch while a live runtime is reattaching never binds it to the new renderer', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-live-reattach-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = automationIdentity(), live = { sessionId: 'live-history', cwd: root };
  let releaseAttach, attachStarted = false, current = owner;
  const attach = new Promise(resolve => { releaseAttach = resolve; });
  const f = fixture({ app: { getPath: () => root }, live, identityOf: async () => current,
    acceptance: { attach: async () => { attachStarted = true; await attach; }, assertTask() {} } });
  const opening = f.open({ chatId: live.sessionId });
  while (!attachStarted) await new Promise(resolve => setImmediate(resolve));
  current = automationIdentity('other-account');
  releaseAttach();
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号已切换/);
  assert.equal(f.viewAttachments(), 0, 'the old-account live runtime must remain detached');
});

test('an account switch while a cloud conversation is reopening closes it before attachView', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-cloud-reopen-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = automationIdentity(); let current = owner, resolveRemote, closes = 0, attachedViews = 0;
  const delayed = new Promise(resolve => { resolveRemote = resolve; });
  const remote = { close: async () => { closes++; } };
  const f = fixture({ app: { getPath: () => root }, identityOf: async () => current,
    cloudHandoff: { reopen: async () => delayed, observe() {} },
    attachView: value => { attachedViews++; return value; } });
  const opening = f.open({ chatId: 'cloud-history' });
  await new Promise(resolve => setImmediate(resolve));
  current = automationIdentity('other-account');
  resolveRemote(remote);
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号已切换/);
  assert.equal(closes, 1);
  assert.equal(attachedViews, 0, 'the old-account cloud view must not attach');
  assert.equal(f.viewAttachments(), 0);
});

test('a same-account connection switch while cloud reopen is pending closes it before attachView', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-cloud-connection-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = automationIdentity(); let current = owner, resolveRemote, closes = 0, attachedViews = 0;
  const delayed = new Promise(resolve => { resolveRemote = resolve; });
  const remote = { close: async () => { closes++; } };
  const f = fixture({ app: { getPath: () => root }, identityOf: async () => current,
    cloudHandoff: { reopen: async () => delayed, observe() {} },
    attachView: value => { attachedViews++; return value; } });
  const opening = f.open({ chatId: 'cloud-history' });
  await new Promise(resolve => setImmediate(resolve));
  const now = Math.floor(Date.now() / 1000), clientId = 'other-device';
  const claims = Buffer.from(JSON.stringify({ typ: 'device', uid: 'owner', cid: clientId,
    iat: now - 60, exp: now + 3600 })).toString('base64url');
  current = { hub: owner.hub, clientId, session: claims + '.' + 'b'.repeat(64) };
  resolveRemote(remote);
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号或服务已切换|账号已切换/);
  assert.equal(closes, 1);
  assert.equal(attachedViews, 0, 'an old-connection cloud view must not attach');
  assert.equal(f.viewAttachments(), 0);
});

test('a live chat moved from the main window into its application resolves the current native app connection', async () => {
  const preview = require('../main/work-preview'), grants = require('../main/pi-session/plugin-grant');
  const guard = require('../main/pi-session/app-mcp-grant.cjs');
  const stored = require('../main/app-conversation-connection.cjs'), originalStoredContext = stored.context,
    originalAssociation = stored.association;
  const originalContext = preview.appContextFor, originalResolve = grants.resolve;
  const appSender = { mainFrame: {}, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.join(__dirname, '../desk.html')).href };
  const appEvent = { sender: appSender, senderFrame: appSender.mainFrame };
  const appContext = { pluginId: 'local:operations', pageUrl: 'https://app.example/',
    connection: { credentialKey: 'ukey', scope: 'account-app-origin', revision: 1 } };
  const handle = { sessionId: 'live-app-chat', cwd: os.tmpdir(), close: async () => {} };
  const options = { openResult: { ok: true, session: handle } }, f = fixture(options);
  const resolved = [];
  preview.appContextFor = sender => sender === appSender ? appContext : null;
  stored.context = (_app, id) => id === appContext.pluginId ? appContext : null;
  stored.association = (_app, ids) => ids?.length === 1 && ids[0] === appContext.pluginId ? appContext.pluginId : '';
  grants.resolve = async value => { resolved.push(value.appContext); return { items: [], grant: null }; };
  try {
    assert.equal((await f.open({})).ok, true);
    options.live = handle;
    const resolvePlugins = f.calls[0].resolvePlugins;
    await resolvePlugins([appContext.pluginId], '');
    assert.equal(resolved.at(-1), null);
    handle.snapshot = () => ({ activePlugins: [appContext.pluginId] });
    const reattached = await f.open({ chatId: handle.sessionId }, appEvent);
    assert.equal(reattached.ok, true, reattached.reason);
    assert.equal(handle.appPluginId, appContext.pluginId, 'reattachment must restore the native app binding');
    const turn = {}; guard.guardSend(handle, turn); await turn.beforeTurn();
    await resolvePlugins([appContext.pluginId], '');
    assert.equal(resolved.at(-1), appContext, 'the original resolver follows the reattached application, not its first window');
    assert.equal(handle.appPluginId, appContext.pluginId);
    assert.equal(f.calls.length, 1, 'reattachment keeps one runtime and its existing conversation');
    assert.equal((await f.open({ chatId: handle.sessionId })).ok, true);
    const mainTurn = {}; guard.guardSend(handle, mainTurn); await mainTurn.beforeTurn();
    await resolvePlugins([appContext.pluginId], '');
    assert.equal(resolved.at(-1), appContext, 'the same application conversation keeps its authorized connection in the main window');
    assert.equal(handle.appPluginId, appContext.pluginId);
  } finally { preview.appContextFor = originalContext; grants.resolve = originalResolve; stored.context = originalStoredContext; stored.association = originalAssociation; }
});

test('opening IPC preserves the runtime task binding mismatch without treating it as success', async () => {
  const f = fixture({ openResult: { ok: false, code: 'TASK_BINDING_MISMATCH',
    runtimeError: 'TASK_BINDING_MISMATCH', reason: '这条会话不是该需求的协作会话' } });
  const result = await f.open({ adapterId: 'pi', taskRef: 'new-task' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TASK_BINDING_MISMATCH');
  assert.equal(result.runtimeError, 'TASK_BINDING_MISMATCH');
  assert.equal(f.calls.length, 1);
});
test('manual worker choices compile real standard, readonly and confirmed full policies without a renderer', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-manual-open-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, identity = automationIdentity(), f = fixture({ app, identityOf: async () => identity });
  for (const mode of ['standard', 'readonly', 'full']) {
    fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 2, mode, revision: 1, fullConsentVersion: 1 }));
    const options = { adapterId: 'pi' };
    const choice = f.captureAutomationAccess(options, identity, 'run-' + mode, 'manual');
    const opened = await f.openAutomation(options, identity, choice, 'run-' + mode);
    assert.equal(opened.ok, true, opened.reason);
    assert.equal(f.calls.at(-1).accessPolicy.mode, mode);
    assert.equal(f.calls.at(-1).readOnly, mode === 'readonly');
  }
  assert.equal(f.dialogs.length, 0, 'existing confirmed default is the native consent source');
});
test('unconfirmed full, timer, legacy and renderer-supplied automation choices do not gain full access', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-automation-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, identity = automationIdentity(), f = fixture({ app, identityOf: async () => identity });
  fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 1, mode: 'full', revision: 1 }));
  assert.equal(f.captureAutomationAccess({}, identity, 'unconfirmed', 'manual').mode, 'standard');
  fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 2, mode: 'full', revision: 2, fullConsentVersion: 1 }));
  for (const trigger of ['timer', 'retry', undefined, '']) assert.equal(f.captureAutomationAccess({}, identity, 'scheduled', trigger), null);
  assert.equal((await f.open({}, null)).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy, null);
  const choice = f.captureAutomationAccess({}, identity, 'manual', 'manual');
  assert.equal((await f.open({ accessMode: 'full', automationContext: choice }, null)).ok, false);
  assert.equal(f.dialogs.length, 0);
});
test('a frozen manual choice survives later default changes and rejects wrong run, adapter, revision or account', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-automation-frozen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, identity = automationIdentity(); let current = identity;
  const f = fixture({ app, identityOf: async () => current });
  fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 2, mode: 'full', revision: 1, fullConsentVersion: 1 }));
  const choice = f.captureAutomationAccess({ adapterId: 'pi' }, identity, 'manual', 'manual');
  fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 1, mode: 'readonly', revision: 2 }));
  assert.equal((await f.openAutomation({ adapterId: 'pi' }, identity, JSON.parse(JSON.stringify(choice)), 'manual')).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy.mode, 'full');
  for (const [options, modified, run] of [[{ adapterId: 'pi' }, choice, 'wrong'], [{ adapterId: 'qwen' }, choice, 'manual'],
    [{ adapterId: 'pi' }, { ...choice, revision: -1 }, 'manual'], [{ adapterId: 'pi' }, { ...choice, mode: 'forged' }, 'manual']]) {
    assert.equal((await f.openAutomation(options, identity, modified, run)).ok, false);
  }
  current = automationIdentity('other-account');
  assert.equal((await f.openAutomation({ adapterId: 'pi' }, identity, choice, 'manual')).ok, false);
  assert.equal(f.calls.length, 1);
});
test('account changes during preparation reject the manual choice before creating a runtime', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-automation-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, identity = automationIdentity(); let current = identity;
  fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 2, mode: 'full', revision: 1, fullConsentVersion: 1 }));
  const f = fixture({ app, identityOf: async () => current, resolve: async () => {
    current = automationIdentity('other-account'); return { catalog: {}, selectedSkills: [], capabilityIds: [] };
  } });
  const choice = f.captureAutomationAccess({}, identity, 'manual', 'manual');
  assert.equal((await f.openAutomation({}, identity, choice, 'manual')).ok, false);
  assert.equal(f.calls.length, 0);
});

test('saved defaults reach real opening policy; explicit choices win and untrusted sources cannot inherit full', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-open-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, destination = path.join(root, 'access-preferences.json');
  const f = fixture({ app });
  fs.writeFileSync(destination, JSON.stringify({ schema: 1, mode: 'readonly', revision: 1 }));
  for (const adapterId of ['pi', 'opencode', 'qwen', 'codex-harness']) {
    assert.equal((await f.open({ adapterId })).ok, true);
    assert.equal(f.calls.at(-1).accessPolicy.mode, 'readonly');
    assert.equal(typeof f.calls.at(-1).resolveSkills, 'function');
    assert.equal(typeof f.calls.at(-1).resolveConnectors, 'function');
  }
  assert.equal((await f.open({ accessMode: 'standard' })).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy.mode, 'standard');
  fs.writeFileSync(destination, JSON.stringify({ schema: 2, mode: 'full', revision: 2, fullConsentVersion: 1 }));
  assert.equal((await f.open({})).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy.mode, 'full');
  assert.equal(f.dialogs.length, 0);
  const before = f.calls.length;
  assert.equal((await f.open({}, { ...f.event, senderFrame: {} })).ok, false);
  for (const url of ['https://example.invalid/desk.html', 'file:///other/desk.html']) {
    f.event.sender.getURL = () => url;
    assert.equal((await f.open({})).ok, false);
    assert.equal((await f.open({ accessMode: 'full' })).ok, false);
  }
  assert.equal(f.calls.length, before);
  assert.equal(f.dialogs.length, 0);
});

test('本机新建需求继承系统权限，显式选择优先且后台派发不能继承完全访问', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-task-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destination = path.join(root, 'access-preferences.json');
  const f = fixture({ app: { getPath: () => root } });
  const task = { taskRef: 'fixture-task', taskSession: true };
  for (const mode of ['readonly', 'standard', 'full']) {
    fs.writeFileSync(destination, JSON.stringify({ schema: 2, mode, revision: 1, fullConsentVersion: 1 }));
    for (const adapterId of ['pi', 'opencode', 'codex-harness', 'qwen']) {
      const result = await f.open({ ...task, adapterId });
      assert.equal(result.ok, true, result.reason);
      assert.equal(f.calls.at(-1).accessPolicy.mode, mode);
      assert.equal(f.calls.at(-1).readOnly, mode === 'readonly');
    }
  }
  assert.equal((await f.open({ ...task, accessMode: 'full' })).ok, true);
  assert.equal(f.dialogs.length, 0, '系统设置已确认完全访问，不重复询问同一授权');
  for (const accessMode of ['standard', 'readonly']) {
    assert.equal((await f.open({ ...task, accessMode })).ok, true);
    assert.equal(f.calls.at(-1).accessPolicy.mode, accessMode);
  }
  assert.equal((await f.open(task, null)).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy.mode, 'standard');
  assert.equal((await f.open({ ...task, accessMode: 'full' }, null)).ok, false);
  assert.equal((await f.open(task, { ...f.event, senderFrame: {} })).ok, false);
  fs.writeFileSync(destination, JSON.stringify({ schema: 1, mode: 'full', revision: 2 }));
  assert.equal((await f.open(task)).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy.mode, 'standard', '历史未确认的 full 不能提升权限');
});

test('a device readonly default cannot silently open a request-only Agent in legacy work mode', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-request-only-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, owner = automationIdentity(), file = path.join(root, 'work.jsonl');
  const archive = { id: 'work', path: file, cwd: root, adapterId: 'pi', workOnly: true,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'work' }) + '\n');
  const destination = path.join(root, 'access-preferences.json');
  fs.writeFileSync(destination, JSON.stringify({ schema: 2, mode: 'readonly', revision: 1 }));
  const f = fixture({ app, identityOf: async () => owner, archive });
  for (const input of [{}, { taskRef: 'new-task', taskSession: true }, { chatId: 'work' }]) {
    const result = await f.open({ adapterId: 'cursor', mode: 'full', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.reason, /只读/);
  }
  assert.equal(f.calls.length, 0);
  fs.writeFileSync(destination, JSON.stringify({ schema: 2, mode: 'standard', revision: 2 }));
  const allowed = await f.open({ adapterId: 'cursor', mode: 'full' });
  assert.equal(allowed.ok, true, allowed.reason);
  assert.equal(f.calls.at(-1).accessPolicy, null);
  assert.equal(f.dialogs.length, 0);
});

test('headless tasks retain a readonly request or fail before opening an incompatible Agent', async () => {
  const f = fixture(), request = { taskRef: 'new-task', taskSession: true, mode: 'readonly' };
  for (const adapterId of ['pi', 'qwen']) {
    const result = await f.open({ ...request, adapterId }, null);
    assert.equal(result.ok, true, result.reason);
    assert.equal(f.calls.at(-1).accessPolicy.mode, 'readonly');
    assert.equal(f.calls.at(-1).readOnly, true);
  }
  const rejected = await f.open({ ...request, adapterId: 'cursor' }, null);
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /只读/);
  assert.equal(f.calls.length, 2);
});

test('a fresh interactive desktop chat inherits standard access while headless calls cannot inherit it', async () => {
  const fresh = fixture();
  assert.equal((await fresh.open({ adapterId: 'pi' })).ok, true);
  assert.equal(fresh.calls[0].accessPolicy.mode, 'standard'); assert.equal(fresh.dialogs.length, 0);
  const headless = fixture();
  assert.equal((await headless.open({ adapterId: 'pi' }, null)).ok, true);
  assert.equal(headless.calls[0].accessPolicy, null, 'headless legacy calls do not inherit device preferences');
});
test('a composer task full choice uses task-scoped native confirmation and cancellation never falls back to standard', async t => {
  const options = { taskRef: 'fixture-task', taskSession: true, adapterId: 'pi', accessMode: 'full' };
  const allowed = standardPreferenceFixture(t, { response: 1 });
  assert.equal((await allowed.open(options)).ok, true);
  assert.equal(allowed.calls[0].accessPolicy.mode, 'full');
  assert.equal(allowed.dialogs.length, 1);
  const cancelled = standardPreferenceFixture(t);
  assert.equal((await cancelled.open(options)).cancelled, true);
  assert.equal(cancelled.calls.length, 0);
  assert.equal(cancelled.dialogs.length, 1);
});

test('full access requires native consent before opening with a saved standard default; cancel and noninteractive callers cannot enable it', async t => {
  const cancelled = standardPreferenceFixture(t);
  assert.equal((await cancelled.open({ accessMode: 'full' })).cancelled, true);
  assert.equal(cancelled.calls.length, 0);
  assert.equal(cancelled.dialogs[0].fixture, true);
  const headless = standardPreferenceFixture(t, { response: 1 });
  assert.equal((await headless.open({ accessMode: 'full' }, null)).ok, false);
  assert.equal(headless.calls.length, 0);
  assert.equal(headless.dialogs.length, 0);
  const allowed = standardPreferenceFixture(t, { response: 1 });
  assert.equal((await allowed.open({ accessMode: 'full' })).ok, true);
  assert.equal(allowed.calls[0].accessPolicy.mode, 'full');
  assert.equal(allowed.calls[0].accessPolicy.schema, 'soduwork.access-policy/v1');
});

test('main process compiles policy and ignores renderer-supplied full access on standard or unsupported calls', async t => {
  const forged = { schema: 'soduwork.access-policy/v1', mode: 'full', revision: 100, workspaceRoot: os.tmpdir() };
  const standard = fixture();
  const raw = { accessMode: 'standard', accessPolicy: forged };
  assert.equal((await standard.open(raw)).ok, true);
  assert.equal(standard.calls[0].accessPolicy.mode, 'standard');
  assert.equal(standard.calls[0].accessPolicy.revision, 1);
  assert.equal(raw.accessPolicy, forged);
  const legacy = fixture();
  assert.equal((await legacy.open({ adapterId: 'unknown-runtime', mode: 'full', accessPolicy: forged })).ok, true);
  assert.equal(legacy.calls[0].accessPolicy, null);
  assert.equal(legacy.calls[0].readOnly, false);
  const newChat = standardPreferenceFixture(t);
  assert.equal((await newChat.open({ mode: 'full', accessPolicy: forged })).ok, true);
  assert.equal(newChat.calls[0].accessPolicy.mode, 'standard');
});

test('async capability failure during full-access consent does not open a session', async () => {
  const failed = fixture({ response: 1, delay: 30, resolve: async () => { throw Error('capability unavailable'); } });
  const reply = await failed.open({ accessMode: 'full' });
  assert.equal(reply.ok, false);
  assert.match(reply.reason, /capability unavailable/);
  assert.equal(failed.calls.length, 0);
});

test('navigating away while a chat is preparing cannot start a session from the old page', async () => {
  const f = fixture({ resolve: async () => {
    f.event.sender.getURL = () => 'https://example.invalid/';
    return { catalog: {}, selectedSkills: [], capabilityIds: [] };
  } });
  assert.equal((await f.open({ accessMode: 'standard' })).ok, false);
  assert.equal(f.calls.length, 0);
});

test('仅表单会话首次运行继承系统权限及显式选择，真实历史保持原权限', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-work-open-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, owner = automationIdentity(), file = path.join(root, 'work.jsonl');
  const archive = { id: 'work', path: file, cwd: root, adapterId: 'pi', workOnly: true,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'work' }) + '\n');
  const f = fixture({ app, identityOf: async () => owner, archive });
  for (const mode of ['standard', 'readonly', 'full']) {
    fs.writeFileSync(path.join(root, 'access-preferences.json'), JSON.stringify({ schema: 2, mode, revision: 1, fullConsentVersion: 1 }));
    const result = await f.open({ chatId: 'work', modelName: 'selected-model' });
    assert.equal(result.ok, true, result.reason);
    assert.equal(f.calls.at(-1).accessPolicy?.mode, mode);
    assert.equal(f.calls.at(-1).modelName, 'selected-model');
  }
  assert.equal(f.dialogs.length, 0);
  assert.equal((await f.open({ chatId: 'work', accessMode: 'readonly' })).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy.mode, 'readonly');
  archive.workOnly = false;
  assert.equal((await f.open({ chatId: 'work', accessMode: 'full' })).ok, true);
  assert.equal(f.calls.at(-1).accessPolicy, null, '普通存档由底座恢复原权限，不用系统默认覆盖');
});

test('native directory picker cancellation returns to the archive before starting a runtime', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-cancel-relocation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, owner = automationIdentity();
  const archive = { id:'original', path:path.join(root, 'original.jsonl'), adapterId:'pi',
    cwd:path.join(root, 'missing-project'), workOwner:require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(archive.path, JSON.stringify({type:'session', id:archive.id}) + '\n');
  const workspace = require('../main/pi-session/resume-cwd');
  const picker = t.mock.method(workspace, 'pick', async () => false);
  const config = require('../main/pi-session/environment-ipc').createConfiguration(() => app);
  config._saveConf({ workDir: archive.cwd });
  const f = fixture({ app, archive, identityOf:async () => owner, workDir:config.workDir });
  const reply = await f.open({ chatId:archive.id });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'WORKSPACE_RELOCATION_CANCELLED', reply.reason);
  assert.equal(picker.mock.callCount(), 1);
  assert.equal(fs.existsSync(archive.cwd), false);
  assert.equal(f.calls.length, 0);
  assert.equal(workspace.read(app, archive.id), null);
});

test('仅表单会话可以主动选非 Pi 底座与模型，首次打开准备复用同一会话身份', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-work-adapter-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, owner = automationIdentity(), file = path.join(root, 'work.jsonl');
  const archive = { id: 'work', path: file, cwd: root, adapterId: 'pi', workOnly: true,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'work' }) + '\n');
  const f = fixture({ app, identityOf: async () => owner, archive });
  const result = await f.open({ chatId: 'work', adapterId: 'opencode', modelName: 'explicit', accessMode: 'readonly' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(f.calls[0].adapterId, 'opencode');
  assert.equal(f.calls[0].modelName, 'explicit');
  assert.equal(f.calls[0].workConversation?.id, 'work');
  assert.equal(f.calls[0].resumePath, '', '不能把 Pi JSONL 交给其他底座恢复');
  assert.equal(f.calls[0].accessPolicy.mode, 'readonly');
});

test('生产 IPC 只给通过回执和 Hub 校验的 Pi 首次草稿传递首次绑定选项', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-task-first-open-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, owner = automationIdentity(), file = path.join(root, 'work.jsonl');
  const archive = { id: 'work', path: file, cwd: root, adapterId: 'pi', workOnly: true,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'work' }) + '\n');
  const cardsFile = require('../main/conversation/work-conversation-cards').location(app, 'work');
  fs.mkdirSync(path.dirname(cardsFile), { recursive: true });
  fs.writeFileSync(cardsFile, JSON.stringify({ version: 1, sessionId: 'work', owner: archive.workOwner,
    cards: [{ actionId: 'work.requirement.create', state: { phase: 'succeeded', receipt: { id: 'created-task' } } }] }));
  const routes = [];
  const f = fixture({ app, archive, identityOf: async () => owner, validateWork: true,
    request: async route => { routes.push(route); return { id: 'created-task', status: 'todo', ownerClientId: owner.clientId }; } });
  const options = { chatId: 'work', taskRef: 'created-task', taskTitle: '新需求', taskSession: true,
    requireTaskBinding: true, modelName: 'chosen-model', workConversationId: 'renderer-cannot-select-lock' };
  assert.equal((await f.open(options)).ok, true);
  assert.equal(f.calls[0].requireTaskBinding, false);
  assert.equal(f.calls[0].workConversationId, 'work');
  assert.equal(f.calls[0].workConversation, null);
  assert.equal(f.calls[0].taskRef, 'created-task');
  assert.equal(f.calls[0].resumePath, file, '继续同一草稿，不另开会话');
  assert.equal(f.calls[0].modelName, 'chosen-model');
  assert.deepEqual(routes, ['/tasks/created-task']);
  const wrong = await f.open({ ...options, taskRef: 'another-task' });
  assert.equal(wrong.ok, false); assert.match(wrong.reason, /没有该需求的创建回执/);
  assert.equal(f.calls.length, 1, 'a refusal must not reach the native open boundary');
  fs.appendFileSync(file, JSON.stringify({ type: 'custom', customType: 'soduwork.access.policy', data: {} }) + '\n');
  assert.equal((await f.open(options)).ok, true);
  assert.equal(f.calls.at(-1).requireTaskBinding, true, 'initialized archives retain the original runtime authorization check');
  assert.equal(f.calls.at(-1).workConversationId, undefined);
  archive.workOnly = false;
  assert.equal((await f.open(options)).ok, true);
  assert.equal(f.calls.at(-1).requireTaskBinding, true, 'ordinary archives must retain their original binding');
  archive.workOnly = true; archive.workOwner = 'unrelated-owner';
  const before = f.calls.length;
  assert.equal((await f.open(options)).ok, false);
  assert.equal(f.calls.length, before, '其他账号的草稿仍拒绝启动');
});

async function remountedWorkForm(t, executed) {
  // macOS normally exposes the test temp directory through the /var alias.
  const tmp = fs.realpathSync.native(os.tmpdir());
  t.mock.method(os, 'tmpdir', () => tmp);
  const { fixture } = require('./fixture/conversation-send-auth.cjs');
  const f = await fixture(t, require('../main/agent-runtime/runtime-catalog').runtime('pi'));
  const workDir = path.join(f.root, 'SoduWork');
  fs.writeFileSync(path.join(f.root, 'chat-config.json'), JSON.stringify({ workDir }));
  // The real storage worker creates both the Pi archive and its work-entry marker.
  const reserved = await f.handlers.get('pi-session-reserve-work')(f.event, { title: 'Work form' })
    .finally(() => require('../main/agent-runtime/process-session').reset(f.app));
  assert.equal(reserved.ok, true, reserved.reason);
  const id = reserved.sessionId, task = 'form-task', identity = await f.identity();
  const native = require('../main/pi-session/session'), workspaces = require('../main/pi-session/resume-cwd');
  t.mock.method(f.engine, 'historyEntry', native.historyEntry);
  const { entry } = await native.historyEntry(f.app, id, { strict: true });
  const { path: file, cwd, workOwner } = entry;
  assert.equal(entry.workOnly, true);
  assert.equal(path.dirname(cwd), path.join(workDir, 'temp'));
  assert.match(path.basename(cwd), /^chat-[a-f0-9-]{36}$/);
  if (executed) {
    const sdk = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
    const manager = require('../main/pi-session/session-helpers').openArchive(sdk, file);
    manager.appendCustomEntry('soduwork.access.policy', require('../main/access-control/policy').create('readonly', cwd));
    manager.appendCustomEntry('soduwork.task.binding', { schemaVersion: 2, activeTaskId: task,
      tasks: [{ taskId: task, taskTitle: 'Work form' }], at: Date.now() });
    manager.appendMessage({ role: 'user', content: 'Prepare a draft', timestamp: Date.now() });
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Draft ready' }], timestamp: Date.now(), stopReason: 'stop' });
  } else {
    const cards = require('../main/conversation/work-conversation-cards').location(f.app, id);
    fs.mkdirSync(path.dirname(cards), { recursive: true });
    fs.writeFileSync(cards, JSON.stringify({ version: 1, sessionId: id, owner: workOwner,
      cards: [{ actionId: 'work.requirement.create', state: { phase: 'succeeded', receipt: { id: task } } }] }));
  }
  const row = (await native.historyEntry(f.app, id, { strict: true })).entry;
  if (executed) Object.assign(row, { adapterId: 'pi', creator: { account: 'fixture-account-a', hub: identity.hub } });
  await f.installed.deviceHistory.register([row]);
  const binding = workspaces.read(f.app, id), [dev, ino, birth] = binding.identity.split(':').map(BigInt);
  assert.equal(binding.scratchRef, undefined);
  const prior = { ...binding, identity: [dev + 1n, ino, birth].join(':') };
  const dir = path.join(f.root, 'conversation-workspaces');
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), JSON.stringify(prior));
  const picker = t.mock.method(workspaces, 'pick', async () => false);
  const routes = [];
  t.mock.method(require('../main/pi-session/task-input'), 'request', async (_identity, route) => {
    routes.push(route);
    return { id: task, status: 'todo', ownerClientId: identity.clientId };
  });
  const open = f.engine.open;
  t.mock.method(f.engine, 'open', async options => open({ ...options, resumePath: id }));
  const request = { chatId: id, taskRef: task, taskSession: true, requireTaskBinding: true, adapterId: 'pi' };
  return { f, id, task, file, cwd, workspaces, binding, prior, picker, routes, request };
}

test('macOS opens a remounted unstarted work form only with a verified creation receipt', { skip: process.platform !== 'darwin' }, async t => {
  const { f, id, task, file, cwd, workspaces, binding, picker, routes, request } = await remountedWorkForm(t, false);
  const reply = await f.openInstalled({ ...request, accessMode: 'readonly', modelName: 'fixture-model' });
  assert.equal(reply.ok, true, reply.reason);
  assert.equal(reply.sessionId, id);
  assert.equal(reply.cwd, cwd);
  assert.equal(picker.mock.callCount(), 0);
  assert.deepEqual(workspaces.read(f.app, id), binding);
  assert.ok(routes.length && routes.every(route => route === '/tasks/' + task));
  const options = f.engine.open.mock.calls[0].arguments[0];
  assert.equal(options.resumePath, file);
  assert.equal(options.workConversationId, id);
  assert.equal(options.requireTaskBinding, false);
  assert.equal(options.accessPolicy.mode, 'readonly');
  assert.deepEqual(f.turns, []);
  await f.bridge.get(reply.ref).close();
});

test('macOS refuses a replacement directory even with the original work form receipt', { skip: process.platform !== 'darwin' }, async t => {
  const { f, id, cwd, workspaces, prior, picker, routes, request } = await remountedWorkForm(t, false);
  fs.renameSync(cwd, path.join(f.root, 'previous'));
  fs.mkdirSync(cwd);
  const reply = await f.openInstalled(request);
  assert.equal(reply.code, 'WORKSPACE_RELOCATION_CANCELLED', reply.reason);
  assert.equal(picker.mock.callCount(), 1);
  assert.deepEqual(workspaces.read(f.app, id), prior);
  assert.deepEqual(routes, []);
  assert.equal(f.engine.open.mock.callCount(), 0);
});

test('macOS previews a remounted work form read-only then resumes its existing task binding', { skip: process.platform !== 'darwin' }, async t => {
  const { f, id, task, file, cwd, workspaces, binding, prior, picker, routes, request } = await remountedWorkForm(t, true);
  const preview = await f.handlers.get('pi-session-open')(f.event, { chatId: id, historyIntent: 'view', previewOnly: true });
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.snapshot.execution.requirementPreview, true);
  assert.equal(preview.snapshot.execution.continuationAccess?.mode, 'readonly');
  assert.equal(preview.snapshot.accessPolicy, undefined);
  assert.deepEqual(workspaces.read(f.app, id), prior);
  assert.equal(f.engine.open.mock.callCount(), 0);
  await f.handlers.get('pi-session-release')(f.event, preview.ref);
  await f.bridge.get(preview.ref)?.close();
  const reply = await f.openInstalled(request);
  assert.equal(reply.ok, true, reply.reason);
  assert.equal(reply.sessionId, id);
  assert.equal(reply.cwd, cwd);
  assert.equal(picker.mock.callCount(), 0);
  assert.deepEqual(workspaces.read(f.app, id), binding);
  const options = f.engine.open.mock.calls[0].arguments[0];
  assert.equal(options.resumePath, file);
  assert.equal(options.taskRef, task);
  assert.equal(options.requireTaskBinding, true);
  assert.equal(options.workConversationId, undefined);
  assert.deepEqual(routes, []);
  assert.deepEqual(f.turns, []);
  await f.bridge.get(reply.ref).close();
});

test('project opening persists its namespace and passes real readiness before a first history row exists', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-project-open-')));
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  const app = { getPath: () => root }, actor = automationIdentity();
  const store = require('../main/conversation/replica-store.cjs').create(path.join(root, 'history.sqlite'));
  const history = require('../main/conversation/shared-history.cjs').create({ app, store, identityOf: () => actor,
    session: { archivedConversation: async () => null } });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let opened;
  const f = fixture({ app, identity: actor, cachedIdentity: () => actor, sharedHistory: history, newCwd: () => cwd,
    deliveryWorkspaceReady: handle => history.deliveryWorkspaceReady(handle),
    wire(_windows, handle) { history.observe(handle, actor); },
    session: { open: async opts => {
      opened = { ref: opts.ref, sessionId: 'project-open', adapterId: 'pi', cwd: opts.cwd,
        deliveryWorkspace: opts.deliveryWorkspace, snapshot: () => ({ status: 'idle', messages: [], tools: [] }),
        historyRow: () => null, inFlight: () => false, close: async () => true };
      return { ok: true, session: opened };
    } } });
  const result = await f.open({ cwd, adapterId: 'pi', accessMode: 'standard' });
  assert.equal(result.ok, true, result.reason);
  const binding = require('../main/conversation/workspace-binding.cjs').read(app, opened.sessionId);
  assert.equal(binding.cwd, fs.realpathSync.native(cwd));
  assert.equal(binding.deliveryWorkspaceKey, opened.deliveryWorkspace.key);
  assert.equal(store.get(opened.sessionId), null);
  assert.deepEqual((await history.page()).chats, []);
});

test('opening a selected project waits for durable ownership and closes a failed registration', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-workspace-ready-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let release, entered, closed = 0;
  const ready = new Promise(resolve => { entered = resolve; });
  const persistence = new Promise((resolve, reject) => { release = reject; });
  const f = fixture({ sharedHistory: {}, deliveryWorkspaceReady() { entered(); return persistence; },
    session: { open: async opts => ({ ok: true, session: { cwd, sessionId: 'fixture', deliveryWorkspace: opts.deliveryWorkspace,
      close() { closed++; return { ok: true }; } } }) } });
  const opening = f.open({ cwd, accessMode: 'standard' });
  await ready;
  assert.equal(closed, 0);
  release(Error('synthetic registration failure'));
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.reason, /synthetic registration failure/);
  assert.equal(closed, 1);
});

test('owner sidebar opens the saved requirement page without Hub or Runner and reuses its bounded window', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-requirement-preview-')), app = { getPath: () => root };
  const owner = automationIdentity(), id = 'settled-work-only-legacy', privateTask = 'task-1';
  let nativeQueries = 0, credentials = 0, current = owner, live = null, previews = 0;
  const session = { findBySessionId: () => live,
    async archivedConversation() { nativeQueries++; throw Error('Runner unavailable'); },
    async historyEntry() { nativeQueries++; throw Error('Runner unavailable'); } };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => current });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => current);
  const row = { id, adapterId: 'qwen', cwd: root, workOnly: true, taskId: privateTask, taskTitle: 'Saved requirement',
    activeTaskId: privateTask, historyProtection: 'account', title: 'Requirement',
    creator: { account: 'owner', hub: owner.hub }, workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  const [saved] = await history.register([row]);
  const messages = Array.from({ length: 360 }, (_, i) => ({ role: i % 3 ? 'assistant' : 'user', text: 'History ' + i,
    ...(!(i % 3) ? { submissionId: 'turn-' + i } : {}) }));
  await require('../main/conversation/runtime-segments').save(app, { version: 1, id, cwd: root,
    owner: row.workOwner, title: row.title, originAdapter: 'pi', at: 1, prefix: { messages: [], tools: [] },
    accessPolicy: require('../main/access-control/policy').create('full', root),
    segments: [{ adapterId: 'pi', sessionId: id, path: path.join(root, 'initial.jsonl') }],
    active: { sessionId: 'runner-segment', adapterId: 'qwen', path: 'runner-segment', started: true } });
  await history.store.saveDeviceHistory(id, { snapshot: { messages, tools: [{ id: 'end-tool', after: 359 }], modelSelection: { name: 'saved-model' } },
    coverage: { complete: true, sources: [], unresolvedTools: [] }, historyProtection: 'account' }, { expectedRevision: saved.replicaRevision });
  const read = history.store.requirementHistoryWindow, windows = [];
  history.store.requirementHistoryWindow = async (...args) => {
    const page = await read(...args); windows.push(page.items.length); return page;
  };
  const f = fixture({ app, cachedIdentity: () => current, identityOf: async () => { credentials++; throw Error('Hub unavailable'); },
    session, sharedHistory: history, attachView: projection => { previews++; return projection; },
    openReply: handle => ({ ok: true, handle, ...(handle.requirementPreview || {}), snapshot: handle.uiSnapshot() }) });
  require('../main/conversation/requirement-delivery-index.cjs').save(app, owner.hub, row.workOwner, id, privateTask, [], true);
  const draft = { ...row, id: 'unstarted-form', taskId: 'separate-task', activeTaskId: 'separate-task' };
  await history.register([draft]);
  assert.equal((await f.open({ chatId: draft.id, historyIntent: 'view', previewOnly: true })).ok, false);
  assert.equal(previews, 0, 'a form without native execution or messages stays a draft');
  const start = performance.now();
  const cold = await f.open({ chatId: id, historyIntent: 'view', previewOnly: true });
  const coldMs = performance.now() - start;
  assert.equal(cold.ok, true, cold.reason);
  assert.equal(cold.snapshot.execution.requirementPreview, true);
  assert.equal(cold.snapshot.execution.canContinueOnDevice, true);
  assert.deepEqual(cold.snapshot.historyOutputTaskIds, [privateTask]);
  assert.deepEqual(cold.snapshot.requirementDeliveryReceipts, { tasks: { [privateTask]: [] }, indexedTaskIds: [] },
    'a saved list is available to paint while the newly opened preview revalidates it');
  assert.equal(cold.snapshot.modelSelection.name, 'saved-model');
  assert.equal(cold.snapshot.execution.continuationAccess.mode, 'full');
  assert.deepEqual(cold.taskBindings, [{ taskId: privateTask, title: 'Saved requirement' }]);
  assert.equal(cold.snapshot.messages.length, 100);
  assert.equal(cold.snapshot.messages[0].text, 'History 260');
  assert.equal(cold.snapshot.history.totalMessages, 360);
  assert.equal(cold.snapshot.history.leadingUserMessageIndex, 258);
  assert.equal(cold.snapshot.history.leadingUserSubmissionId, 'turn-258');
  assert.equal(cold.snapshot.tools[0].after, 99);
  const previous = await cold.handle.loadHistory({ messageLimit: 80, messageEnd: 260 });
  assert.equal(previous.messages.length, 80);
  assert.equal(previous.messages.at(-1).text, 'History 259');
  const revisit = performance.now();
  const warm = await f.open({ chatId: id, historyIntent: 'view' });
  const warmMs = performance.now() - revisit;
  assert.equal(warm.ok, true, warm.reason);
  assert.deepEqual(windows, [100, 80], 'The second opening reuses the validated SQLite page');
  assert.equal(previews, 2);
  live = { sessionId: id, adapterId: 'qwen', snapshot: () => ({ status: 'streaming' }),
    uiSnapshot: () => ({ status: 'streaming', messages: [{ text: 'Current turn' }] }) };
  assert.equal((await f.open({ chatId: id, historyIntent: 'view', previewOnly: true })).ok, false);
  const running = await f.open({ chatId: id, historyIntent: 'view' });
  assert.equal(running.ok, true, running.reason);
  assert.equal(running.handle, live);
  assert.equal(previews, 2);
  assert.equal(credentials, 0);
  assert.equal(nativeQueries, 0);
  t.diagnostic(JSON.stringify({ coldMs: Math.round(coldMs * 10) / 10, warmMs: Math.round(warmMs * 10) / 10,
    windows, credentials, nativeQueries, messages: messages.length }));
  assert.equal(f.calls.length, 0);
  live = null;
  const business = await f.open({ chatId: id, taskRef: privateTask, taskSession: true, historyIntent: 'view' });
  assert.ok(credentials > 0, 'An explicit requirement operation still enters the authenticated execution path');
  assert.equal(business.snapshot?.execution?.requirementPreview, undefined);
  current = automationIdentity('other');
  assert.throws(() => cold.handle.snapshot(), /切换/);
  assert.throws(() => warm.handle.historyRow(), /切换/);
  await cold.handle.close(); await warm.handle.close();
});

test('cold sidebar open restores a delegated requirement journal before its host has a native session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-delegated-preview-')), app = { getPath: () => root };
  const owner = automationIdentity(), taskId = 'finished-task', ref = 'chat-journal-only';
  const nativeDispatchId = 'chat:' + ref + ':codex';
  const id = require('../main/agent-runtime/runner-adapter').runnerRefForDispatch(nativeDispatchId);
  let current = owner;
  const session = { findBySessionId: () => null, archivedConversation: async () => null };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => current });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => current);
  const bindings = require('../main/conversation/task-bindings').createBindings(app, id);
  assert.equal(bindings.bind(taskId, 'Finished requirement').ok, true);
  const row = { id, ref, adapterId: 'codex', cwd: root, ...bindings.view(), nativeDispatchId,
    nativeSessionStarted: false, count: 103, state: 'idle', historyProtection: 'account',
    creator: { account: 'owner', hub: owner.hub } };
  require('../main/conversation/session-memory').bind(app, id, owner, [], true);
  await require('../main/conversation/requirement-partitions.cjs').ensure({ app, identity: owner,
    handle: { sessionId: id, historyRow: () => row }, assertCurrent() {} });
  const workspace = require('../main/conversation/workspace-binding.cjs');
  workspace.write(app, id, workspace.capture(root), null);
  const [saved] = await history.register([row]);
  const journal = await require('../main/conversation/task-output-journal').create(app, id);
  journal.append(0, { kind: 'message', role: 'user', text: 'Delegated question', taskId });
  for (let index = 1; index <= 102; index++)
    journal.append(0, { kind: 'message', role: 'assistant', text: 'Delegated answer ' + index, taskId,
      taskOutputKey: 'answer-' + index });
  journal.close();
  await history.store.saveDeviceHistory(id, { snapshot: { messages: [], tools: [] },
    coverage: { complete: false, sources: [], unresolvedTools: [] }, historyProtection: 'account',
    nativeReadError: { code: 'NATIVE_HISTORY_MISSING' } }, { expectedRevision: saved.replicaRevision });
  const f = fixture({ app, session, identity: owner, cachedIdentity: () => current, sharedHistory: history,
    attachView: projection => projection,
    openReply: handle => ({ ok: true, handle, snapshot: handle.uiSnapshot?.() }) });
  const opened = await f.open({ chatId: id, historyIntent: 'view' });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.snapshot.history.totalMessages, 103);
  assert.match(JSON.stringify(opened.snapshot.messages.at(-1)), /Delegated answer 102/);
  assert.equal(opened.snapshot.execution.canContinueOnDevice, true);
  assert.equal(f.calls.length, 0, 'opening the sidebar entry only displays its journal');
  assert.equal((await opened.handle.send('Try to replay')).accepted, false);
  const active = await f.open({ chatId: id, taskSession: true, taskRef: taskId, requireTaskBinding: true });
  assert.equal(active.ok, true, active.reason);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].resumePath, id);
  assert.equal(f.calls[0].nativeDispatchId, nativeDispatchId);
  assert.equal(f.calls[0].nativeSessionStarted, false);
  assert.equal(f.calls[0].taskRef, taskId);
  assert.equal(f.calls[0].requireTaskBinding, true);
  const page = await opened.handle.loadHistory({ messageEnd: 3 });
  assert.equal(page.messages[0].text, 'Delegated question');
  current = automationIdentity('other');
  await assert.rejects(opened.handle.loadHistory({ messageEnd: 2 }), /切换/);
  await opened.handle.close();
});

test('an older owner requirement with no SQLite snapshot materializes its local journal, then resumes with its native task binding', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-old-task-preview-')), app = { getPath: () => root };
  const owner = automationIdentity(), id = 'owner-pi', task = 'saved-task', folder = path.join(root, 'pi-agent', 'sessions', 'fixture');
  fs.mkdirSync(folder, { recursive: true });
  const archive = path.join(folder, id + '.jsonl');
  const row = { id, path: archive, cwd: root, adapterId: 'pi', acceptanceReview: { taskRef: task }, count: 2, title: 'Legacy task',
    creator: { account: 'owner', hub: owner.hub }, workOwner: require('../main/platform-connections/runtime.cjs').scope(owner) };
  fs.writeFileSync(archive, [{ type: 'session', id, cwd: root },
    { type: 'custom', customType: 'soduwork.task.binding', data: { taskId: task, taskTitle: 'Legacy task' } },
    { type: 'message', message: { role: 'user', content: 'A locally archived task question' } },
    { type: 'message', message: { role: 'assistant', content: 'Saved local result' } },
  ].map(item => JSON.stringify(item)).join('\n'));
  const session = { findBySessionId: () => null, historyEntry: async () => ({ ok: true, entry: row }) };
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, identityOf: () => owner });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => owner);
  await history.register([row]);
  let credentials = 0;
  const f = fixture({ app, session, archive: row, sharedHistory: history, identity: owner,
    identityOf: async () => { credentials++; return owner; }, openReply: handle => ({ ok: true, snapshot: handle.uiSnapshot?.() }) });
  const preview = await f.open({ chatId: id, historyIntent: 'view' });
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.snapshot.messages.at(-1).text, 'Saved local result');
  assert.equal(preview.snapshot.execution.requirementPreview, true);
  assert.deepEqual(preview.snapshot.historyOutputTaskIds, [task]);
  assert.equal(typeof await history.store.deviceHistoryVersion(id), 'string');
  assert.equal(credentials, 0);
  assert.equal(f.calls.length, 0);
  const resumed = await f.open({ chatId: id, taskRef: task, taskSession: true, requireTaskBinding: true });
  assert.equal(resumed.ok, true, resumed.reason);
  assert.ok(credentials > 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].taskRef, task);
  assert.equal(f.calls[0].resumePath, archive);
  assert.ok(!f.calls[0].startDeviceSegment && !f.calls[0].deviceContinuationGrant);
});
