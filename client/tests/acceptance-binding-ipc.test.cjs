'use strict';

const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main/pi-session/ipc.js'), 'utf8');
const renderer = require('./renderer-source.cjs').readFileSync(
  path.join(__dirname, '../components/panels/chat-task-controller.js'), 'utf8');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-binding-ipc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const identity = { hub: 'http://127.0.0.1:1', clientId: 'device' };
  identity.session = Buffer.from(JSON.stringify({ typ: 'device', uid: 'fixture-user', cid: identity.clientId,
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') + '.' + 'a'.repeat(64);
  const task = { id: 'task', title: 'Review this delivery', status: 'reviewing', ownerClientId: 'device',
    workRouting: { conversationTurn: { conversationId: 'conversation' } } };
  const context = { task, canDecide: true, approvalId: 'approval', artifactVersionId: 'v1',
    requirementVersion: 1, criteria: [{ id: 'c1', label: 'Meets the requirement' }], attachmentIds: [] };
  const app = { getPath: () => root }, calls = [], prompts = [], handlers = new Map();
  const handle = { sessionId: 'conversation', ref: 'native', cwd: root, taskIds: [],
    attachedWindow: { webContents: { id: 1 } },
    async bindTask(id) { this.taskIds = [id]; calls.push('bound'); return { ok: true }; },
    async submit(text, files, options) {
      await options.beforeTurn();
      assert.equal(options.taskId, undefined, 'review must not create a requirement execution receipt');
      assert.match(text, /Review this delivery/);
      assert.doesNotMatch(text, /artifactVersionId|criterion|本次固定交付版本/);
      assert.match(options.promptText, /本次固定交付版本：v1/);
      assert.match(options.promptText, /验收分析/);
      prompts.push(options.promptText);
      calls.push('sent');
      return { accepted: true, completion: Promise.resolve({ ok: true }) };
    } };
  const modules = {
    '../access-control/preferences': { isTrusted: event => event?.sender === handle.attachedWindow.webContents },
    '../conversation/device-local-continuation.cjs': require('../main/conversation/device-local-continuation.cjs'),
    '../requirement-diagnostics.cjs': require('../main/requirement-diagnostics.cjs'),
    '../device-auth-request': require('../main/device-auth-request'),
    './skill-turn': require('../main/pi-session/skill-turn'),
    './creation-turn.cjs': require('../main/pi-session/creation-turn.cjs'),
    '../conversation/requirement-context': { ...require('../main/conversation/requirement-context'), cachedIdentity: () => identity },
    '../conversation/acceptance-session': require('../main/conversation/acceptance-session'),
    './app-mcp-grant.cjs': { nativePluginId: () => '', guardSend() {} },
    '../app-conversation-connection.cjs': { association: () => '' },
  };
  const main = vm.createContext({ require: name => { assert.ok(modules[name], name); return modules[name]; },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, app, path,
    session: { get: ref => ref === handle.ref ? handle : null },
    sendIdentityOf: async () => identity, identityOf: async () => identity, prepareRequirementPartition: async () => {},
    memories: { assertOwner() {} }, updateWorkloads: { guard: () => ({ ok: true }) },
    _cloudHandoff: { guard: () => false }, workDir: () => root, startReceipts: {},
    firstTurnTitle: { prepare: () => null, accepted() {} },
    taskInput: { request: async () => task, prepare: async (owner, id, chat, submission, text, requested, runtime) => {
      calls.push('prepared');
      return require('../main/pi-session/acceptance-turn').prepare({ identity: owner, taskId: id, turnId: submission,
        instruction: text, requested, runtime, request: async () => context });
    } },
    attachments: { stage: async () => ({ files: [], warnings: [] }) },
    pluginDebug: { guard: () => '', submitConversation: async () => null },
    BrowserWindow: {}, _publish() {}, _uiWindow: { snapshot: () => ({}) }, _contextSnapshot: () => ({}),
    _scheduleRelease() {}, console,
  });
  vm.runInContext(source.slice(source.indexOf("  ipcMain.handle('pi-session-bind-task'"),
    source.indexOf("  ipcMain.handle('pi-session-queue-cancel'")), main);
  const input = { value: '', dispatchEvent() {} };
  const window = { SoduWorkAPI: { getTask: async () => task, taskStorageKey: () => 'owner' } };
  vm.runInNewContext(renderer, { window, SoduWorkAPI: window.SoduWorkAPI, setTimeout: () => 1,
    Event: class Event { constructor(type) { this.type = type; } } });
  const ctx = { _collabTasks: new Map([[task.id, { taskId: task.id, task }]]), _collabStarts: new Set(),
    _sessionId: handle.sessionId, _ref: handle.ref, _viewEpoch: 1, _taskOpenSeq: 0, _collabPollTimer: 1,
    _collaborationTaskId: task.id, _collaborationTask: task, _boundFromServer: true,
    _snap: { status: 'idle', messages: [] }, _sessionOptions: { adapterId: 'pi' },
    _render() {}, _mount: () => ({ querySelector: () => input }),
    _api: () => ({ bindTask: (...args) => handlers.get('pi-session-bind-task')({}, ...args) }) };
  const controller = window.ChatTaskController.create(ctx);
  const send = (taskId = task.id, extra = {}) => handlers.get('pi-session-send')({ sender: handle.attachedWindow.webContents },
    handle.ref, input.value, [], {
    taskId, taskExecution: { acceptanceOnly: true, acceptanceExecutionSession: true, approvalId: 'approval', ...extra },
  });
  return { task, context, calls, prompts, input, handle, ctx, send, app, identity, handlers,
    createAcceptance: () => modules['../conversation/acceptance-session'].attach(app, handle,
      { acceptanceSession: true, taskRef: task.id, acceptanceMode: 'manual', approvalId: 'approval' }, identity),
    open: () => controller._openTask(task.id, task.title,
    { task, source: 'acceptance', acceptanceExecutionSession: true, approvalId: 'approval' }) };
}

test('bot IPC exposes only a confirmed failure of the exact latest accepted review turn', async t => {
  for (const adapterId of ['pi','codex-harness']) {
    const {task,context,handle,app,identity,handlers}=fixture(t);
    const timelineRevision='b'.repeat(64);
    Object.assign(context,{requirementTimelineRevision:timelineRevision,readiness:{canApprove:true}});
    const accessControl=require('../main/agent-runtime/runtime-catalog').runtime(adapterId).accessControl;
    handle.adapterId=adapterId;
    handle.snapshot=()=>({accessControl,accessPolicy:{mode:'full'}});
    await require('../main/conversation/acceptance-session').attach(app,handle,{
      acceptanceSession:true,taskRef:task.id,acceptanceMode:'auto',approvalId:'approval',
      acceptanceArtifactId:'v1',acceptanceRequirementVersion:1,acceptanceTimelineRevision:timelineRevision,adapterId,
    },identity);
    const event={sender:handle.attachedWindow.webContents};
    const attempt={sessionId:handle.sessionId,submissionId:'turn-one',taskId:task.id,version:1,
      timelineRevision,approvalId:'approval',artifactId:'v1'};
    const failed=(changes={},sender=event)=>handlers.get('pi-session-review-failed')(sender,{...attempt,...changes});
    const send=async(submissionId,completion)=>{
      handle.submit=async(text,files,options)=>{
        await options.beforeTurn();
        assert.equal(options.submissionId,submissionId);
        assert.equal(options.taskId, undefined);
        assert.equal(path.dirname(options.acceptanceReportPath), handle.cwd);
        assert.ok(options.promptText.includes(JSON.stringify(options.acceptanceReportPath)));
        return {accepted:true,completion};
      };
      const result=await handlers.get('pi-session-send')(event,handle.ref,'Review',[],{taskId:task.id,submissionId});
      assert.equal(result.accepted,true,result.reason);
    };
    let finish;
    await send('turn-one',new Promise(resolve=>{finish=resolve;}));
    assert.equal(failed(),false);
    finish({ok:false,reason:'private provider text'});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(failed(),true);
    assert.equal(failed({},{}),false);
    for(const mismatch of [{submissionId:'turn-two'},{artifactId:'v2'},{taskId:'other'},{approvalId:'different'},
      {version:2},{timelineRevision:'c'.repeat(64)},{sessionId:'other-session'}]) assert.equal(failed(mismatch),false);
    const original=identity.session;
    identity.session=Buffer.from(JSON.stringify({typ:'device',uid:'another',cid:identity.clientId,
      iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+1000})).toString('base64url')+'.'+'a'.repeat(64);
    assert.equal(failed(),false);
    identity.session=original;
    await send('turn-two',Promise.resolve({ok:true}));
    assert.equal(failed(),false);
    assert.equal(failed({submissionId:'turn-two'}),false);
    await send('unknown',Promise.resolve({ok:false,uncertain:true}));
    assert.equal(failed({submissionId:'unknown'}),false);
    await send('terminal',Promise.resolve({ok:true,snapshot:{status:'incomplete'}}));
    assert.equal(failed({submissionId:'terminal'}),true);
  }
});

test('reopening analysis repairs a renderer-only task association through native bind and send handlers', async t => {
  const f = fixture(t);
  const diagnosticRows=[];
  t.mock.method(require('../main/requirement-diagnostics.cjs'),'record',(event,data)=>diagnosticRows.push({event,...data}));
  f.handle.model={id:'synthetic-model',name:'Synthetic model'};
  const before = await f.send();
  assert.equal(before.ok, false);
  assert.match(before.reason, /原执行会话尚未绑定这项需求/);
  assert.deepEqual(f.calls, []);
  assert.equal(await f.open(), true, f.ctx._taskOpenError);
  const after = await f.send();
  assert.equal(after.ok, true, after.reason);
  assert.equal(after.accepted, true);
  assert.deepEqual(f.calls, ['bound', 'prepared', 'sent']);
  assert.equal(f.ctx._sessionOptions.acceptanceSession, false);
  assert.equal(diagnosticRows.find(row=>row.event==='native.send').modelKey,'synthetic-model');
});

test('dedicated acceptance IPC retains draft provenance while enforcing the saved approval mode', async t => {
  const f = fixture(t);
  await f.createAcceptance();
  f.input.value = '【验收分析】\nAn obsolete copied description.';
  const result = await f.send(f.task.id, { acceptanceMode: 'auto', approvalId: 'forged-approval',
    acceptanceDraft: f.input.value, acceptanceInstruction: 'Check the revised wording.' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /本轮验收人新增说明.*\nCheck the revised wording/);
  assert.doesNotMatch(f.prompts[0], /obsolete copied description|本轮已授权自动验收/);
  assert.equal(f.handle.acceptanceSession.approvalId, 'approval');
});

test('binding repair preserves task, execution-device, reviewer and pinned-approval send guards', async t => {
  for (const change of ['task', 'device', 'reviewer', 'approval']) {
    const f = fixture(t);
    assert.equal(await f.open(), true, f.ctx._taskOpenError);
    if (change === 'device') f.task.ownerClientId = 'other-device';
    if (change === 'reviewer') f.context.canDecide = false;
    if (change === 'approval') f.context.approvalId = 'new-approval';
    const result = await f.send(change === 'task' ? 'unrelated-task' : f.task.id);
    assert.equal(result.ok, false, change);
    assert.match(result.reason, { task: /尚未绑定/, device: /执行设备/,
      reviewer: /指定验收人/, approval: /验收单已变化/ }[change], change);
    assert.equal(f.calls[0], 'bound');
    assert.equal(f.calls.includes('sent'), false, change);
  }
});

test('native send refuses a replaced delivery before a model or attachment turn is submitted', async t => {
  const f = fixture(t);
  assert.equal(await f.open(), true);
  f.context.artifactVersionId = 'new-version';
  const response = await f.send(f.task.id, {acceptanceMode:'auto', acceptanceArtifactVersionId:'v1'});
  assert.equal(response.ok,false);
  assert.match(response.reason,/版本已变化/);
  assert.deepEqual(f.calls,['bound','prepared']);
  assert.deepEqual(f.prompts,[]);
});
