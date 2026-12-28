'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../components/panels/chat-session-controller.js'),'utf8');
const recovery=fs.readFileSync(path.join(__dirname,'../components/panels/chat-draft-recovery.js'),'utf8');
const deferred=()=>{let resolve,reject;const promise=new Promise((done,fail)=>{resolve=done;reject=fail;});return{promise,resolve,reject};};
const tick=()=>new Promise(setImmediate);
const opened=id=>({ok:true,ref:'ref-'+id,sessionId:id,adapterId:'qwen',model:{id:'review-model'},
  snapshot:{status:'idle',messages:[{role:'assistant',text:id+' saved history',done:true}],tools:[]}});
function fixture(open,options={}){
  let owner='account-a';const opens=[],sends=[],released=[],failures=[],input={value:'Retained review draft',style:{}};
  const native={open:async value=>{opens.push({...value});return open(value,opens.length);},
    release:async ref=>{released.push(ref);return{ok:true};},send:async(...args)=>{sends.push(args);return{ok:true};},
    onEvent:()=>()=>{},bindTask:async()=>({ok:true})};
  const window={SoduWorkAPI:{taskStorageKey:()=>owner}};
  const ctx={_viewEpoch:1,_draftScopeEpoch:0,_sessionId:'',_ref:'',_draftKey:'new',_sessionOptions:{},_snap:null,
    _openingTask:null,_openingEpoch:-1,_busy:false,OPEN_TIMEOUT_MS:options.timeout||1000,
    _collabTasks:new Map(),_collabStarts:new Set(),_collabPicker:{},_collabPollTimer:1,_taskOpenSeq:0,
    _activeCollabTaskId:'',_collaborationTaskId:'',_draftOwnerScope:()=>owner,_api:()=>native,
    _mount:()=>({querySelector:()=>input}),_render(){},_paintBar(){},_pullOuts(){},refreshHistory(){},
    _rememberConversationSnapshot(){},_restoreCollaboration(){},_bindCollaborationTask(){},_selectCollabTask(){},
    _isEmptyStalledSnapshot:()=>options.stalled===true,
    _fail(title,reason){failures.push({title,reason});ctx._snap={...ctx._snap,status:'unreachable',statusText:[title,reason].filter(Boolean).join(': ')};},
  };
  vm.runInNewContext(source,{window,setTimeout:options.setTimeout || setTimeout,clearTimeout});
  const controller=window.ChatSessionController.create(ctx);Object.assign(ctx,controller);
  return{ctx,controller,window,native,opens,sends,released,failures,input,owner:value=>{owner=value;}};
}

test('a failed background detail read keeps the text and draft available for an explicit continuation', async () => {
  const f = fixture((_, n) => n === 1 ? { ok: false, reason: 'unavailable' } : opened('original'));
  const { ctx, controller } = f;
  ctx._sessionId = 'original';
  ctx._ref = 'device';
  const preview = ctx._snap = { devicePage: true, localReplica: true, status: 'idle',
    execution: { readOnly: true, canContinueOnDevice: true }, messages: [{ role: 'assistant', text: 'Saved' }] };
  assert.equal(await controller._ensure('original', 'device', '', '', { previewOnly: true }), false);
  assert.deepEqual(f.failures, []);
  assert.equal(ctx._snap, preview);
  assert.equal(ctx._ref, 'device');
  assert.equal(await controller._ensure('original', 'device'), true);
  assert.deepEqual(f.opens, [
    { chatId: 'original', historyIntent: 'view', previewOnly: true },
    { chatId: 'original', historyIntent: 'view' },
  ]);
  assert.deepEqual(f.sends, []);
  assert.equal(f.input.value, 'Retained review draft');
});

test('a task bound after draft creation confirms its own requested access on first execution', async () => {
  const f = fixture(() => opened('form'));
  f.ctx._sessionId = 'form';
  f.ctx._snap = {workOnly:true, messages:[], tools:[]};
  f.ctx._sessionOptions = {taskRef:'requirement', accessMode:'full', accessDraftId:'new-chat', accessConsentId:'once'};
  await f.controller._ensure('form');
  assert.deepEqual(f.opens, [{chatId:'form', taskRef:'requirement', requireTaskBinding:true, accessMode:'full'}]);
});

test('an explicit relocation retry keeps the old preview and draft on cancel and never sends', async () => {
  const f = fixture((options, n) => n === 1 ? { ok: false, code: 'WORKSPACE_RELOCATION_CANCELLED' } : opened('original'));
  const status = f.window.ChatStatus = require('../components/panels/panels-chat-status.js');
  const preview = { localReplica: true, status: 'idle', historyRecovery: {
    reasonCode: 'WORKSPACE_RELOCATION_REQUIRED', reason: 'Folder moved' },
    execution: { readOnly: true, canContinueOnDevice: false }, messages: [{ role: 'user', text: 'Saved' }] };
  Object.assign(f.ctx, { _ref: 'preview', _sessionId: 'original', _snap: preview,
    _sessionOptions: { passiveHistory: true, taskSession: true, projectId: 'sidebar-project' } });
  const view = status.createThinking(() => ({ ref: f.ctx._ref, sessionId: f.ctx._sessionId, snap: f.ctx._snap }));
  assert.match(view.statusHtml(false), /Folder moved.*data-session-retry>重新定位工作目录/);
  assert.equal(status.canSendHistoryDraft(preview), false);
  assert.equal(await f.controller._ensure('original', 'preview'), false);
  assert.deepEqual(f.opens, []);
  assert.equal(await f.controller._retryOpenChat(), false);
  assert.deepEqual(f.opens, [{ chatId: 'original', relocateWorkspace: true }]);
  assert.equal(f.ctx._snap, preview);
  assert.equal(f.ctx._sessionOptions.relocateWorkspace, undefined);
  assert.deepEqual(f.released, []);
  assert.equal(await f.controller._retryOpenChat(), true);
  assert.equal(f.ctx._ref, 'ref-original');
  assert.deepEqual(f.released, ['preview']);
  assert.equal(f.input.value, 'Retained review draft');
  assert.deepEqual(f.sends, []);
});

test('a late folder selection cannot replace another archive or clear its pending retry', async () => {
  const pending = deferred(), f = fixture(() => pending.promise);
  f.window.ChatStatus = require('../components/panels/panels-chat-status.js');
  Object.assign(f.ctx, { _ref: 'preview', _sessionId: 'original', _snap: { localReplica: true,
    historyRecovery: { reasonCode: 'WORKSPACE_RELOCATION_REQUIRED' }, execution: { readOnly: true, canContinueOnDevice: false } } });
  const retry = f.controller._retryOpenChat();
  await tick();
  Object.assign(f.ctx, { _viewEpoch: 2, _sessionId: 'other', _ref: 'next', _sessionOptions: { relocateWorkspace: true } });
  pending.resolve(opened('original'));
  assert.equal(await retry, false);
  assert.equal(f.ctx._ref, 'next');
  assert.equal(f.ctx._sessionOptions.relocateWorkspace, true);
  assert.deepEqual(f.released, ['ref-original']);
});

test('a title-only device page may recover the original transcript only through a passive preview', async () => {
  const restored = opened('archive');
  restored.localReplica = restored.snapshot.localReplica = true;
  restored.snapshot.execution = { readOnly: true, canContinueOnDevice: false };
  const { ctx, controller, opens, sends, released } = fixture(() => restored);
  ctx._sessionId = 'archive';
  ctx._ref = 'device-page-1';
  ctx._snap = { devicePage: true, deviceLive: true, localReplica: true, historyRecovery: { bodyMissing: true },
    execution: { readOnly: true, canContinueOnDevice: false }, messages: [], tools: [] };
  const preview = ref => controller._ensure('archive', ref, '', '', { previewOnly: true });
  assert.equal(await preview('stale'), false);
  assert.equal(await controller._ensure('archive', ctx._ref), false);
  ctx._sessionOptions = { restoreRef: 'live', relocateWorkspace: true };
  assert.equal(await preview(ctx._ref), true);
  assert.deepEqual(opens, [{ chatId: 'archive', historyIntent: 'view', previewOnly: true }]);
  assert.deepEqual(released, ['device-page-1']);
  assert.equal(ctx._snap.messages[0].text, 'archive saved history');
  assert.equal(ctx._snap.execution.canContinueOnDevice, false);
  assert.equal(sends.length, 0);
});

function deviceDetails(options) {
  const request = deferred();
  const f = fixture((_, n) => n === 1 ? request.promise : opened('original'), options);
  const page = { devicePage: true, localReplica: true, messages: [{ role: 'user', text: 'Saved' }],
    execution: { readOnly: true, canContinueOnDevice: true } };
  const preview = { ...opened('original'), localReplica: true, ref: 'details',
    snapshot: { ...page, devicePage: false, tools: [{ name: 'write' }] } };
  const cards = [];
  Object.assign(f.ctx, { _sessionId: 'original', _ref: 'device-page', _snap: page,
    _workCards: { timeline: () => cards }, _sessionOptions: { restoreRef: 'live' } });
  const pending = f.controller._ensure('original', 'device-page', '', '', { previewOnly: true });
  return { ...f, request, page, preview, cards, pending };
}

test('a background preview replaces the text view with a read-only handle, without restoring the runtime', async () => {
  const f = deviceDetails();
  await tick();
  assert.equal(f.ctx._busy, false);
  assert.deepEqual(f.opens, [{ chatId: 'original', historyIntent: 'view', previewOnly: true }]);
  Object.assign(f.ctx._sessionOptions, { archivedModelName: 'saved', modelName: 'saved', modelProviderId: 'local' });
  f.request.resolve(f.preview);
  assert.equal(await f.pending, true);
  assert.equal(f.ctx._ref, 'details');
  assert.equal(f.ctx._snap.tools[0].name, 'write');
  assert.deepEqual(f.released, ['device-page']);
  assert.deepEqual(f.sends, []);
  assert.equal(f.input.value, 'Retained review draft');
});

test('private details do not grant access and reattach the original before model and permission checks', async () => {
  const f = deviceDetails();
  Object.assign(f.preview.snapshot.execution, { ownerHistoryPreview: true, continuationAccess: { adapterId: 'qwen', mode: 'readonly' } });
  f.request.resolve(f.preview);
  assert.equal(await f.pending, true);
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  const checks = [];
  f.ctx._composerControls = { waitForAccess: async () => { checks.push(f.ctx._ref); return false; } };
  f.native.open = async options => {
    f.opens.push({...options});
    const reply = opened('original');
    reply.snapshot.accessPolicy = { mode: 'readonly' };
    return reply;
  };
  assert.equal(await f.controller._send(), false);
  assert.deepEqual(f.opens[1], { chatId: 'original', historyIntent: 'view' });
  assert.deepEqual(checks, ['ref-original']);
  assert.deepEqual(f.released, ['device-page', 'details']);
  assert.equal(f.input.value, 'Retained review draft');
  assert.deepEqual(f.sends, []);
});

test('private activation stops on changed access or a relocation notice and retains the edited draft', async () => {
  for (const relocate of [true, false]) {
    const reply = opened('original');
    if (relocate) {
      reply.localReplica = reply.snapshot.localReplica = true;
      reply.snapshot.execution = { readOnly: true, canContinueOnDevice: false };
      reply.snapshot.historyRecovery = { reasonCode: 'WORKSPACE_RELOCATION_REQUIRED' };
    } else reply.snapshot.accessPolicy = { mode: 'full' };
    const f = fixture(() => reply);
    f.window.ChatStatus = require('../components/panels/panels-chat-status.js');
    Object.assign(f.ctx, { _ref: 'preview', _sessionId: 'original', _snap: { localReplica: true,
      execution: { readOnly: true, canContinueOnDevice: true, ownerHistoryPreview: true,
        continuationAccess: { adapterId: 'qwen', mode: 'readonly' } } } });
    assert.equal(await f.controller._send(), false);
    if (relocate) {
      assert.equal(f.window.ChatStatus.needsWorkspaceRelocation(f.ctx._snap), true);
      assert.equal(await f.controller._send(), false);
    }
    assert.deepEqual(f.opens, [{ chatId: 'original', historyIntent: 'view' }]);
    assert.deepEqual(f.sends, []);
    assert.equal(f.input.value, 'Retained review draft');
  }
});

test('an empty busy requirement releases its view and retries only a transient failure', async () => {
  const reasons = [];
  const f = fixture((_, n) => ({ ...opened('original'), localReplica: true, ref: 'empty-' + n,
    snapshot: { messages: [], execution: { readOnly: true, requirementPreview: true },
      historyRecovery: { incomplete: true, retryable: n === 1 } } }));
  Object.assign(f.ctx, { _sessionId: 'original', _ref: 'device', _snap: { devicePage: true,
    messages: [{ role: 'user', text: 'Original' }], execution: { canContinueOnDevice: true } } });
  for (let i = 0; i < 2; i++) {
    assert.equal(await f.controller._ensure('original', 'device', '', '', {
      previewOnly: true, onPreviewDeferred: reason => reasons.push(reason) }), false);
  }
  assert.deepEqual(reasons, ['retry']);
  assert.equal(f.ctx._ref, 'device');
  assert.deepEqual(f.released, ['empty-1', 'empty-2']);
});

test('a pending choice keeps owner details visible but cannot override the native settings on send', async () => {
  for (const change of ['access', 'model', 'runtime', 'picker']) {
    const deferredReasons = [];
    const native = opened('original');
    native.snapshot.accessPolicy = { mode: 'full' };
    native.snapshot.modelSelection = { name: 'saved', providerId: 'original' };
    native.snapshot.adapterId = 'qwen';
    const f = fixture((_, n) => {
      if (n === 1) return { ok: false, code: 'HISTORY_CONCURRENT_UPDATE' };
      if (n === 3) return native;
      return { ...opened('original'), ref: 'details', localReplica: true, snapshot: {
        ...opened('original').snapshot, localReplica: true, tools: [{ name: 'write' }],
        execution: { readOnly: true, canContinueOnDevice: true, ownerHistoryPreview: true,
          continuationAccess: { adapterId: 'qwen', mode: 'full' } } } };
    });
    Object.assign(f.ctx, { _sessionId: 'original', _ref: 'device', _snap: { devicePage: true, messages: [],
      execution: { readOnly: true, canContinueOnDevice: true } } });
    const load = () => f.controller._ensure('original', 'device', '', '', {
      previewOnly: true, onPreviewDeferred: reason => deferredReasons.push(reason) });
    assert.equal(await load(), false);
    if (change === 'access' || change === 'picker') f.ctx._sessionOptions.accessMode = 'readonly';
    if (change === 'runtime') Object.assign(f.ctx._sessionOptions, { deviceRuntimeSelected: true, adapterId: 'pi' });
    if (change === 'model') Object.assign(f.ctx._sessionOptions, {
      deviceModelSelected: true, modelName: 'saved', modelProviderId: 'chosen' });
    assert.equal(await load(), true);
    assert.deepEqual(deferredReasons, ['retry']);
    assert.equal(f.ctx._snap.tools[0].name, 'write');
    assert.equal(f.ctx._ref, 'details');
    assert.equal(f.ctx._sessionOptions.accessMode, undefined);
    if (change === 'picker') assert.equal(await f.controller._ensure('original', 'details'), true);
    const notices = [];
    f.window.petSay = text => notices.push(text);
    assert.equal(await f.controller._send(), false);
    assert.deepEqual(notices, ['会话执行选项已变化，请确认后重新发送']);
    assert.deepEqual(f.opens[2], { chatId: 'original', historyIntent: 'view' });
    assert.equal(f.ctx._sessionOptions.ownerPendingChoice, undefined);
    assert.deepEqual(f.released, ['device', 'details']);
    assert.deepEqual(f.sends, []);
    assert.equal(f.input.value, 'Retained review draft');
    assert.deepEqual(f.failures, []);
  }
});

test('a failed or timed out preview retains the page and draft during a later activation', async () => {
  for (const timeout of [false, true]) {
    let expire;
    const f = deviceDetails({ setTimeout: callback => { expire = callback; } });
    await tick();
    if (timeout) expire();
    else f.request.resolve({ ok: false, code: 'HISTORY_INCOMPLETE' });
    assert.equal(await f.pending, false);
    assert.equal(f.ctx._snap, f.page);
    assert.equal(f.ctx._ref, 'device-page');
    assert.equal(f.input.value, 'Retained review draft');
    assert.deepEqual(f.failures, []);
    assert.deepEqual(f.released, []);
    assert.equal(await f.controller._ensure('original', 'device-page'), true);
    f.request.resolve(f.preview);
    await tick();
    assert.equal(f.ctx._ref, 'ref-original');
    assert.deepEqual(f.released, timeout ? ['device-page', 'details'] : ['device-page']);
  }
});

test('a late preview cannot overwrite a different owner, an older page, a new requirement or an explicit activation', async () => {
  for (const change of ['owner', 'epoch', 'scroll', 'editor', 'card', 'task', 'model', 'empty', 'writable', 'activation']) {
    const f = deviceDetails();
    await tick();
    if (change === 'owner') f.owner('other');
    if (change === 'epoch') f.ctx._draftScopeEpoch++;
    if (change === 'scroll') f.input.__soduworkScrollFollow = { follow: false };
    if (change === 'editor') f.window.WorkEntrySheet = { active: () => true };
    if (change === 'card') f.cards.push({ id: 'new-requirement', index: 1 });
    if (change === 'task') f.ctx._taskOpenSeq++;
    if (change === 'model') f.ctx._sessionOptions.deviceModelSelected = true;
    if (change === 'empty') f.preview.snapshot.messages = [];
    if (change === 'writable') f.preview.snapshot.execution = { readOnly: false };
    if (change === 'activation') assert.equal(await f.controller._ensure('original', 'device-page'), true);
    f.request.resolve(f.preview);
    assert.equal(await f.pending, false, change);
    await tick();
    assert.equal(f.ctx._ref, change === 'activation' ? 'ref-original' : 'device-page', change);
    if (change !== 'activation') assert.equal(f.ctx._snap, f.page, change);
    assert.deepEqual(f.released, change === 'activation' ? ['device-page', 'details'] : ['details'], change);
    assert.deepEqual(f.failures, [], change);
  }
});

function attachDrafts({ ctx, window, input }) {
  ctx._conversationDrafts = new Map();
  ctx._failedConversationDrafts = new Map();
  const document = { getElementById: id => id === 'nchatInput' ? input : null };
  vm.runInNewContext(recovery, { window, document, setTimeout, clearTimeout });
  Object.assign(ctx, window.ChatDraftRecovery.create(ctx));
}

for(const code of ['ACCOUNT_HISTORY_UNAVAILABLE','SESSION_FORBIDDEN','OWNER_MISMATCH','TASK_BINDING_MISMATCH']){
  test(`archive failure ${code} retains its identity and blocks composer sends until explicit retry`,async()=>{
    const f=fixture(async()=>({ok:false,notFound:false,code,reason:'Original archive unreadable'}));
    assert.equal(await f.controller._ensure('original'),false);
    assert.equal(f.ctx._sessionId,'original');assert.equal(f.ctx._ref,'');assert.equal(f.ctx._snap.openBlocked,true);
    assert.equal(f.ctx._draftKey,'original','Edits after an unsuccessful archive open belong to that archive, not a new-chat draft');
    assert.equal(f.ctx._snap.sessionNotFound,false);assert.equal(f.ctx._snap.sessionOpenCode,code);
    assert.match(f.ctx._snap.statusText,/Original archive unreadable/);
    assert.equal(await f.controller._sendCore(),false);assert.equal(await f.controller._sendCore('Explicit draft'),false);
    assert.equal(f.opens.length,1);assert.equal(f.sends.length,0);assert.equal(f.input.value,'Retained review draft');
  });
}

test('desktop preview keeps its transcript, draft and handle across failed activation and only releases it after a writable reply', async () => {
  const preview = { ...opened('original'), ref: 'preview-original', localReplica: true,
    snapshot: { messages: [{ role: 'assistant', text: 'Retained reply' }], localReplica: true,
      modelSelection: {name: 'glm', model: {id: 'glm', label: 'GLM'}},
      execution: { readOnly: true, canContinueOnDevice: true } } };
  const f = fixture((options, index) => index === 1 ? preview : index === 2 ? { ok: false, reason: 'Model unavailable' } : opened('original'));
  assert.equal(await f.controller._ensure('original'), true);
  assert.equal(f.opens[0].historyIntent, 'view');
  f.ctx._sessionOptions.taskRef = 'old-draft-task';
  assert.equal(await f.controller._ensure('original', preview.ref), false);
  assert.equal(f.opens[1].historyIntent, 'continue');
  assert.equal(f.opens[1].adapterId, 'qwen');
  assert.equal(f.opens[1].modelName, 'glm');
  assert.equal(Object.hasOwn(f.opens[1], 'accessDraftId'), false, 'An absent consent must not reserve a new-chat grant');
  assert.equal(Object.hasOwn(f.opens[1], 'accessConsentId'), false);
  assert.equal(f.opens[1].taskRef, undefined);
  delete f.ctx._sessionOptions.taskRef;
  assert.equal(f.ctx._ref, preview.ref);
  assert.equal(f.ctx._snap.messages[0].text, 'Retained reply');
  assert.equal(f.input.value, 'Retained review draft');
  assert.deepEqual(f.released, []);
  assert.equal(await f.controller._ensure('original', preview.ref), true);
  assert.equal(f.ctx._ref, 'ref-original');
  assert.deepEqual(f.released, [preview.ref]);
  assert.equal(f.sends.length, 0);
});

test('a shared desktop task opens and continues the original transcript without reviving a previous review or task queue', async () => {
  const row = { ...opened('original'), sharedOnDevice: true,
    taskBindings: [{ taskId: 'old-task' }], activeTaskId: 'old-task',
    acceptanceSession: { approvalId: 'old-review', acceptanceMode: 'manual' } };
  const preview = { ...row, ref: 'shared-preview', localReplica: true,
    snapshot: { ...row.snapshot, localReplica: true, execution: { readOnly: true, canContinueOnDevice: true } } };
  const f = fixture((_options, n) => n === 1 ? preview : row);
  f.owner('account-b');
  f.ctx._sessionOptions = { passiveHistory: true, taskSession: true, projectId: 'sidebar-project' };
  const restored = [];
  f.ctx._bindCollaborationTask = id => restored.push(id);
  f.ctx._restoreCollaboration = id => restored.push(id);
  assert.equal(await f.controller._ensure('original'), true);
  assert.deepEqual(f.opens[0], { chatId: 'original', historyIntent: 'view' });
  assert.equal(f.ctx._snap.messages[0].text, 'original saved history');
  assert.equal(await f.controller._ensure('original', preview.ref), true);
  assert.equal(f.opens[1].historyIntent, 'continue');
  assert.equal(f.opens[1].chatId, 'original');
  assert.deepEqual(restored, []);
  for (const key of ['projectId', 'taskSession', 'taskRef', 'approvalId', 'acceptanceSession']) {
    assert.equal(f.opens[1][key], undefined, key);
    assert.equal(f.ctx._sessionOptions[key], undefined, key);
  }
  assert.equal(f.ctx._ref, row.ref);
  assert.equal(f.ctx._boundFromServer, false);
});

test('sidebar requirement browsing paints the local snapshot once and activates its authorized binding only on continuation', async () => {
  const preview = { ...opened('original'), ref: 'req-preview', localReplica: true,
    taskBindings: [{taskId:'task', title:'Saved task'}], activeTaskId:'task',
    acceptanceSession:{approvalId:'review', acceptanceMode:'manual'},
    snapshot:{localReplica:true, messages:[{role:'assistant', text:'saved'}],
      modelSelection:{name:'review-model'}, execution:{readOnly:true, canContinueOnDevice:true, requirementPreview:true}} };
  const f = fixture((_options, n) => n === 1 ? preview : { ...opened('original'), taskBindings:preview.taskBindings });
  let sidebarReads = 0, snapshotReads = 0;
  f.ctx.refreshHistory = () => sidebarReads++;
  f.native.snapshot = async () => { snapshotReads++; return {ok:false}; };
  f.ctx._sessionOptions = {passiveHistory:true, taskSession:true, projectId:'sidebar-project'};
  f.ctx._bindCollaborationTask = id => { f.ctx._sessionOptions.taskRef = id; };
  assert.equal(await f.controller._ensure('original'), true);
  assert.deepEqual(f.opens, [{chatId:'original', historyIntent:'view'}]);
  assert.equal(f.ctx._snap.messages[0].text, 'saved');
  assert.equal(sidebarReads, 0);
  assert.equal(snapshotReads, 0);
  assert.equal(await f.controller._ensure('original', 'req-preview'), true);
  assert.equal(f.opens[1].chatId, 'original');
  assert.equal(f.opens[1].taskRef, 'task');
  assert.notEqual(f.opens[1].projectId, 'sidebar-project');
  assert.equal(f.opens[1].approvalId, 'review');
  assert.equal(f.opens[1].requireTaskBinding, true);
  assert.equal(f.opens[1].historyIntent, undefined);
  assert.equal(f.opens[1].passiveHistory, undefined);
  assert.deepEqual(f.sends, []);
});

test('a Codex history continues with the provider and reasoning level shown in its composer', async () => {
  const preview = { ...opened('original'), adapterId: 'codex', ref: 'codex-preview', localReplica: true,
    snapshot: { localReplica: true, messages: [{ role: 'assistant', text: 'Earlier reply' }], tools: [],
      modelSelection: { name: 'shared-model', providerId: 'first-provider', model: { label: 'My model' } },
      thinking: { level: 'high' }, execution: { readOnly: true, canContinueOnDevice: true } } };
  const f = fixture((_opts, n) => n === 1 ? preview : n === 2 ? { ok: false, reason: 'Retry' } : opened('original'));
  assert.equal(await f.controller._ensure('original'), true);
  assert.equal(f.ctx._sessionOptions.modelProviderId, 'first-provider');
  assert.equal(f.ctx._sessionOptions.reasoningEffort, 'high');
  assert.equal(await f.controller._ensure('original', preview.ref), false);
  assert.equal(f.opens[1].modelProviderId, 'first-provider');
  assert.equal(f.opens[1].reasoningEffort, 'high');
  Object.assign(f.ctx._sessionOptions, { modelProviderId: 'second-provider', reasoningEffort: 'medium' });
  assert.equal(await f.controller._ensure('original', preview.ref), true);
  assert.equal(f.opens[2].modelName, 'shared-model');
  assert.equal(f.opens[2].modelProviderId, 'second-provider');
  assert.equal(f.opens[2].reasoningEffort, 'medium');
});

test('an account change during preview activation releases only the late writable handle', async () => {
  const pending = deferred(), f = fixture(() => pending.promise), notices = [];
  f.window.petSay = text => notices.push(text);
  f.ctx._ref = 'preview-original'; f.ctx._sessionId = 'original';
  f.ctx._snap = { localReplica: true, execution: { canContinueOnDevice: true } };
  const changing = f.controller._ensure('original', 'preview-original');
  await tick();
  f.owner('account-b'); f.ctx._viewEpoch++; f.ctx._ref = 'unrelated-live'; f.ctx._sessionId = 'other';
  f.ctx._sessionOptions.modelName = 'other-account-model';
  pending.resolve(opened('original'));
  assert.equal(await changing, false);
  assert.deepEqual(notices, []);
  assert.equal(f.ctx._ref, 'unrelated-live');
  assert.deepEqual(f.released, ['ref-original']);
  assert.equal(f.sends.length, 0);
});

test('Recent follows a verified settled Issue copy only while the original empty composer is still selected', async () => {
  for (const action of ['open', 'edit', 'switch', 'account', 'refused', 'formal', 'approval', 'restore', 'running', 'noMount', 'replacedInput']) {
    const gate = deferred(), navigations = [], checks = [];
    const remote = opened('remote-issue');
    remote.snapshot.codeDelivery = { state: 'committed', prUrl: 'https://github.com/example/docs/pull/2' };
    remote.snapshot.cloudHandoff = { workflow: true, canSend: false, canOpenHistoryCopy: action !== 'running',
      pendingApprovals: action === 'approval' ? 1 : 0 };
    const f = fixture(() => remote);
    f.window.ChatStatus = require('../components/panels/panels-chat-status.js');
    f.window.WorkspaceHost = { open(...args) { navigations.push(args); } };
    f.native.settledHistoryCopy = async ref => { checks.push(ref); return gate.promise; };
    if (action === 'noMount') delete f.ctx._mount;
    if (action === 'formal') f.ctx._mount = () => { throw Error('Formal receipt open should not inspect the composer'); };
    f.input.value = '';
    f.ctx._sessionOptions = { passiveHistory: action !== 'formal', ...(action === 'restore' ? { restoreRef: remote.ref } : {}) };
    assert.equal(await f.controller._ensure('remote-issue'), true);
    await tick();
    if (['formal', 'approval', 'restore', 'running', 'noMount'].includes(action)) {
      assert.deepEqual(checks, []);
      assert.equal(f.ctx._snap.codeDelivery.prUrl, remote.snapshot.codeDelivery.prUrl);
      continue;
    }
    assert.deepEqual(checks, [remote.ref]);
    if (action === 'edit') f.input.value = 'Draft';
    if (action === 'replacedInput') f.ctx._mount = () => ({ querySelector: () => ({ value: '' }) });
    if (action === 'switch') f.ctx._viewEpoch++;
    if (action === 'account') f.owner('account-b');
    gate.resolve(action === 'refused' ? {ok:false} : {ok:true, chatId:'verified-copy'});
    await tick();
    assert.deepEqual(navigations.map(args => [args[0], args[1].chatId]), action === 'open' ? [['create','verified-copy']] : []);
  }
});

test('continuing a recovered draft rechecks its receipt and keeps edits when the preview is stale', async () => {
  const reason = '最后一条消息的发送状态已变化，请重新打开会话后确认。';
  const f = fixture(async options => options.historyIntent === 'continue'
    ? { ok: false, code: 'HISTORY_PENDING_USER_TAIL_CHANGED', reason } : opened('original'));
  f.ctx._ref = 'preview-a'; f.ctx._sessionId = 'original';
  f.ctx._snap = { localReplica: true, messages: [], historyRecovery: { reasonCode: 'HISTORY_UNDISPATCHED_USER_TAIL',
    pendingUserDigest: 'receipt-a', pendingUserText: 'original text' }, execution: { canContinueOnDevice: true } };
  f.input.value = 'user edits';
  assert.equal(await f.controller._ensure('original', 'preview-a'), false);
  await tick();
  assert.equal(f.opens[0].expectedPendingUserDigest, 'receipt-a');
  assert.equal(f.input.value, 'user edits'); assert.equal(f.sends.length, 0);
  assert.equal(f.ctx._snap.sessionOpenCode, 'HISTORY_PENDING_USER_TAIL_CHANGED');
  assert.equal(f.ctx._snap.execution.canContinueOnDevice, false);
  assert.equal(f.ctx._snap.historyRecovery.pendingUserText, undefined);
  assert.equal(f.ctx._ref, ''); assert.deepEqual(f.released, ['preview-a']);
  assert.equal(await f.controller._retryOpenChat(), true);
  assert.equal(f.opens[1].historyIntent, 'view'); assert.equal(f.opens[1].expectedPendingUserDigest, undefined);
  assert.equal(f.input.value, 'user edits'); assert.equal(f.sends.length, 0);
});

for (const recovered of [true, false]) test('an incomplete preview keeps the unsent draft through an explicit reopen, recovered: ' + recovered, async () => {
  const activation = deferred(), messages = [{ role: 'assistant', text: 'Saved report' }];
  const preview = n => ({ ...opened('original'), ref: 'preview-' + n, localReplica: true,
    snapshot: { localReplica: true, messages, execution: { readOnly: true, canContinueOnDevice: n !== 3 || recovered },
      ...(n === 3 && !recovered ? { historyRecovery: { reasonCode: 'HISTORY_INCOMPLETE', incomplete: true } } : {}) } });
  const f = fixture((options, n) => options.historyIntent === 'continue' ? activation.promise : preview(n));
  attachDrafts(f);
  f.window.ChatStatus = require('../components/panels/panels-chat-status.js');
  f.ctx._runtimeBusy = () => false;
  const files = [{ name: 'draft.txt' }];
  f.ctx._messageAttachments = { files: () => files, names: () => files.map(file => file.name), clear: () => { files.length = 0; } };
  assert.equal(await f.controller._ensure('original'), true);
  const send = f.controller._sendCore();
  await tick();
  assert.equal(f.ctx._sendPreflight.historyMessage.text, 'Retained review draft');
  assert.equal(f.input.value, '');
  f.input.value = 'Updated while checking the archive';
  f.ctx._rememberConversationDraft();
  activation.resolve({ ok: false, code: 'HISTORY_INCOMPLETE', reason: 'History is incomplete' });
  assert.equal(await send, false);
  assert.equal(f.ctx._failedConversationDrafts.get('original').draft.text, 'Retained review draft');
  assert.equal(f.ctx._conversationDraftText('original'), 'Updated while checking the archive');
  await tick();
  assert.deepEqual(f.released, ['preview-1']);
  assert.equal(f.ctx._ref, '');
  assert.equal(f.ctx._sessionId, 'original');
  assert.equal(f.ctx._snap.sessionOpenCode, 'HISTORY_INCOMPLETE');
  assert.equal(f.ctx._snap.openBlocked, true);
  assert.equal(f.ctx._snap.execution.canContinueOnDevice, false);
  assert.equal(f.ctx._snap.messages[0].text, 'Saved report');
  assert.equal(await f.controller._sendCore(), false);
  assert.equal(await f.controller._retryOpenChat(), true);
  assert.deepEqual(f.opens.map(row => row.historyIntent), ['view', 'continue', 'view']);
  assert.deepEqual(f.opens[2], { chatId: 'original', historyIntent: 'view' });
  assert.equal(f.ctx._ref, 'preview-3');
  assert.equal(f.ctx._snap.execution.canContinueOnDevice, recovered);
  if (!recovered) {
    assert.equal(await f.controller._sendCore(), false);
    // A still-partial read-only view can be checked again, without resubmitting.
    await Promise.all([f.controller._retryOpenChat(), f.controller._retryOpenChat()]);
    assert.deepEqual(f.opens.slice(3), [{ chatId: 'original', historyIntent: 'view' }]);
    assert.deepEqual(f.released, ['preview-1', 'preview-3']);
    assert.equal(f.ctx._ref, 'preview-4');
    assert.equal(f.ctx._snap.execution.canContinueOnDevice, true);
  }
  assert.equal(f.input.value, 'Updated while checking the archive');
  assert.deepEqual(f.ctx._messageAttachments.files(), [{ name: 'draft.txt' }]);
  assert.equal(f.sends.length, 0);
});

for (const code of ['HISTORY_INCOMPLETE', 'HISTORY_CONCURRENT_UPDATE']) {
  test('a passive reopen keeps the draft model and read-only restriction after ' + code, async () => {
    const f = fixture((options, n) => {
      if (options.historyIntent === 'continue') return { ok: false, code, reason: 'Review the chat again.' };
      return { ...opened('original'), ref: 'preview-' + n, adapterId: 'pi', localReplica: true,
        snapshot: { localReplica: true, messages: [], modelSelection: { name: 'archived', providerId: 'original' },
          execution: { readOnly: true, canContinueOnDevice: n !== 3 },
          ...(n === 3 ? { historyRecovery: { reasonCode: 'HISTORY_INCOMPLETE', incomplete: true } } : {}) } };
    });
    f.window.ChatStatus = require('../components/panels/panels-chat-status.js');
    assert.ok(await f.controller._ensure('original'));
    f.ctx._snap.modelSelection = { name: 'chosen', providerId: 'second' };
    Object.assign(f.ctx._sessionOptions, { modelName: 'chosen', modelProviderId: 'second',
      accessMode: 'readonly', accessConsentId: 'old-grant' });
    assert.equal(await f.controller._ensure('original', f.ctx._ref), false);
    assert.equal(f.ctx._snap.sessionOpenCode, code);
    assert.equal(f.ctx._ref, '');
    assert.ok(await f.controller._retryOpenChat());
    assert.ok(await f.controller._retryOpenChat());
    for (const options of f.opens.slice(2)) assert.deepEqual(options, { chatId: 'original', historyIntent: 'view' });
    assert.equal(f.ctx._snap.modelSelection.name, 'chosen');
    assert.equal(f.ctx._sessionOptions.archivedModelName, 'archived');
    assert.equal(f.ctx._sessionOptions.accessConsentId, undefined);
    assert.equal(await f.controller._ensure('original', f.ctx._ref), false);
    const continuation = f.opens.at(-1);
    assert.equal(continuation.accessMode, 'readonly');
    assert.equal(continuation.modelName, 'chosen');
    assert.equal(continuation.modelProviderId, 'second');
    assert.deepEqual(f.sends, []);
  });
}

for (const change of ['account', 'adapter']) {
  test('a history recheck drops the previous model and grant on a change of ' + change, async () => {
    const f = fixture((options, n) => {
      if (options.historyIntent === 'continue') return { ok: false, code: 'HISTORY_CONCURRENT_UPDATE' };
      const adapterId = n > 1 && change === 'adapter' ? 'qwen' : 'pi';
      return { ...opened('original'), adapterId, ref: 'preview-' + n, localReplica: true,
        snapshot: { localReplica: true, messages: [], modelSelection: { name: 'current', providerId: 'current-provider' },
          execution: { readOnly: true, canContinueOnDevice: true } } };
    });
    assert.ok(await f.controller._ensure('original'));
    f.ctx._snap.modelSelection = { name: 'private', providerId: 'previous-provider' };
    Object.assign(f.ctx._sessionOptions, { modelName: 'private', modelProviderId: 'previous-provider',
      accessMode: 'full', accessConsentId: 'old-grant' });
    assert.equal(await f.controller._ensure('original', f.ctx._ref), false);
    if (change === 'account') f.owner('account-b');
    assert.ok(await f.controller._retryOpenChat());
    assert.deepEqual(f.opens.at(-1), { chatId: 'original', historyIntent: 'view' });
    assert.equal(f.ctx._snap.modelSelection.name, 'current');
    assert.equal(f.ctx._sessionOptions.modelProviderId, 'current-provider');
    assert.equal(f.ctx._sessionOptions.accessConsentId, undefined);
    assert.notEqual(f.ctx._sessionOptions.accessMode, 'full');
    assert.deepEqual(f.sends, []);
  });
}

test('reopening an incomplete preview never detaches other read-only archives', async () => {
  const f = fixture(() => { throw Error('unexpected reopen'); });
  f.window.ChatStatus = require('../components/panels/panels-chat-status.js');
  f.ctx._ref = 'preview';
  f.ctx._sessionId = 'original';
  f.ctx._snap = { localReplica: true, historyRecovery: { reasonCode: 'NATIVE_SEGMENT_UNAVAILABLE' },
    execution: { readOnly: true, canContinueOnDevice: false } };
  await f.controller._retryOpenChat();
  await tick();
  assert.equal(f.ctx._ref, 'preview');
  assert.deepEqual(f.opens, []);
  assert.deepEqual(f.released, []);
});

test('a late history recheck cannot replace a different chat or its draft', async () => {
  const recheck = deferred();
  const f = fixture(() => recheck.promise);
  f.ctx._sessionId = 'original';
  f.ctx._snap = { localReplica: true, openBlocked: true, sessionOpenCode: 'HISTORY_INCOMPLETE' };
  const retry = f.controller._retryOpenChat();
  await tick();
  f.ctx._viewEpoch++;
  f.ctx._sessionId = 'other';
  f.ctx._ref = 'other-ref';
  const current = f.ctx._snap = opened('other').snapshot;
  f.input.value = 'Other draft';
  recheck.resolve(opened('original'));
  assert.equal(await retry, false);
  await tick();
  assert.equal(f.ctx._snap, current);
  assert.equal(f.ctx._ref, 'other-ref');
  assert.equal(f.input.value, 'Other draft');
  assert.deepEqual(f.released, ['ref-original']);
  assert.equal(f.sends.length, 0);
});

test('a view-only history rejects typed and programmatic sends before composer or runtime work', async () => {
  const f = fixture(() => { throw Error('must not execute'); });
  f.ctx._ref = 'preview-original';
  f.ctx._sessionId = 'original';
  f.ctx._snap = { localReplica: true, execution: { readOnly: true, canContinueOnDevice: false },
    historyRecovery: { incomplete: true, reason: 'A tool outcome is unknown' } };
  f.ctx._mount = () => { throw Error('must not consume draft'); };
  assert.equal(await f.controller._sendCore(), false);
  assert.equal(await f.controller._sendCore('Retry tool'), false);
  assert.equal(f.input.value, 'Retained review draft');
  assert.equal(f.sends.length, 0);
});

test('a thrown native open is a blocked archive failure rather than permission to start a new chat',async()=>{
  const f=fixture(async()=>{throw Error('Synthetic IPC failure');});
  assert.equal(await f.controller._ensure('original'),false);
  assert.equal(f.ctx._sessionId,'original');assert.equal(f.ctx._snap.openBlocked,true);assert.equal(f.ctx._snap.sessionNotFound,false);
  assert.match(f.ctx._snap.statusText,/Synthetic IPC failure/);assert.equal(await f.controller._sendCore(),false);
  assert.equal(f.opens.length,1);assert.equal(f.sends.length,0);
});

// The native bridge and clock are controlled. All state transitions and button
// handlers are created by the production controller.
function slowOpen() {
  let timeout, notice;
  const requests = [];
  const f = fixture(() => {
    const request = deferred(); requests.push(request); return request.promise;
  }, {timeout:30000, setTimeout(callback, ms) {
    assert.equal(ms, 30000); timeout = callback; return 1;
  }});
  function element() {
    return {children:[], attrs:{}, setAttribute(name, value) { this.attrs[name] = value; },
      append(child) { this.children.push(child); }, remove() { if (notice === this) notice = null; },
      focus() {}, querySelector(selector) {
        return this.children.find(child => selector === '[role=status]' ? child.attrs.role === 'status'
          : Object.hasOwn(child.attrs, selector.slice(1,-1)));
      }};
  }
  const list = {ownerDocument:{createElement:element}, querySelector:()=>null, before(node) { notice = node; }};
  const originalMount = f.ctx._mount;
  f.ctx._mount = () => ({querySelector: key => key === '#nchatList' ? list : key === '.nchat-content-area' ? null : originalMount().querySelector(key)});
  return {...f, requests, slow:()=>timeout(), notice:()=>notice,
    click:action=>notice.querySelector('[data-history-open-'+action+']').onclick()};
}

test('the slow archive notice accepts the authoritative success or timeout and removes the recovery controls',async()=>{
  for (const success of [true,false]) {
    const f=slowOpen(), pending=f.controller._ensure('original');
    await tick(); f.slow();
    assert.equal(f.notice().querySelector('[role=status]').textContent,'仍在打开对话…');
    assert.deepEqual(f.failures,[]);
    f.requests[0].resolve(success ? opened('original') : {ok:false,reason:'执行底座初始化超过 45 秒没有响应，请重试'});
    assert.equal(await pending,success);assert.equal(f.notice(),null);
    if(success) assert.equal(f.ctx._snap.messages[0].text,'original saved history');
    else assert.equal(f.failures[0].reason,'执行底座初始化超过 45 秒没有响应，请重试');
  }
});

test('a slow writable activation preserves the preview and draft until native success', async () => {
  const f = slowOpen();
  const preview = { localReplica:true, messages:[{ role:'user', text:'Prior message' }],
    execution:{ readOnly:true, canContinueOnDevice:true } };
  f.ctx._sessionId = 'original';
  f.ctx._ref = 'reader';
  f.ctx._snap = preview;
  const activating = f.controller._ensure('original', 'reader');
  await tick();
  f.slow();
  await tick();
  assert.deepEqual(f.failures, [], 'Reaching the slow threshold must not fail the activation');
  assert.equal(f.ctx._snap, preview);
  assert.equal(f.ctx._ref, 'reader');
  assert.equal(f.input.value, 'Retained review draft');
  assert.deepEqual(f.opens.map(options => options.historyIntent), ['continue']);
  f.requests[0].resolve(opened('original'));
  assert.equal(await activating, true);
  assert.equal(f.ctx._ref, 'ref-original');
  assert.deepEqual(f.released, ['reader']);
  assert.deepEqual(f.sends, []);
});

test('a changed preview selection discards the original writable reply and ignores its rejection', async () => {
  for (const [field, before, after] of [['modelName', 'first-model', 'next-model'], ['accessMode', 'full', 'standard']]) {
    for (const success of [true, false]) {
      const reply = deferred(), f = fixture(() => reply.promise), notices = [];
      f.window.petSay = text => notices.push(text);
      f.ctx._sessionId = 'original';
      f.ctx._ref = 'reader';
      const preview = f.ctx._snap = { localReplica:true, messages:[], execution:{ readOnly:true, canContinueOnDevice:true } };
      f.ctx._sessionOptions[field] = before;
      const activating = f.controller._ensure('original', 'reader');
      await tick();
      assert.equal(f.opens[0][field], before);
      f.ctx._sessionOptions[field] = after;
      if (success) reply.resolve(opened('original'));
      else reply.reject(Error('Original selection became unavailable'));
      assert.equal(await activating, false);
      await tick();
      assert.equal(f.ctx._ref, 'reader');
      assert.equal(f.ctx._snap, preview);
      assert.equal(f.ctx._sessionOptions[field], after);
      assert.deepEqual(notices, ['会话设置已变化，请重新发送']);
      assert.equal(f.input.value, 'Retained review draft');
      assert.deepEqual(f.failures, []);
      assert.deepEqual(f.sends, []);
      assert.deepEqual(f.released, success ? ['ref-original'] : []);
    }
  }
});

test('retrying a preview after its settings change keeps the draft and explains how to send it', async () => {
  const f = slowOpen(), notices = [];
  f.window.SoduWorkI18n = {translateText: text => 'translated ' + text};
  f.window.petSay = text => notices.push(text);
  f.ctx._sessionId = 'original';
  f.ctx._ref = 'reader';
  f.ctx._snap = {localReplica:true, execution:{canContinueOnDevice:true}};
  f.ctx._sessionOptions.accessMode = 'full';
  const opening = f.controller._ensure('original', 'reader');
  await tick();
  f.slow();
  f.ctx._sessionOptions.accessMode = 'readonly';
  f.click('retry');
  assert.equal(await opening, false);
  f.requests[0].resolve(opened('original'));
  await tick();
  assert.deepEqual(notices, ['translated 会话设置已变化，请重新发送']);
  assert.deepEqual(f.released, ['ref-original']);
  assert.equal(f.opens.length, 1);
  assert.equal(f.ctx._ref, 'reader');
  assert.equal(f.input.value, 'Retained review draft');
  assert.deepEqual(f.sends, []);
});

test('cancelling a slow preview activation keeps the draft editable and permits another activation', async () => {
  const f = slowOpen();
  f.ctx._sessionId = 'original';
  f.ctx._ref = 'reader';
  f.ctx._snap = { localReplica:true, messages:[], execution:{ readOnly:true, canContinueOnDevice:true } };
  const activating = f.controller._ensure('original', 'reader');
  await tick();
  f.slow();
  f.click('cancel');
  assert.equal(await activating, false);
  assert.equal(f.ctx._ref, 'reader');
  assert.notEqual(f.ctx._snap.openBlocked, true);
  assert.equal(f.ctx._snap.execution.canContinueOnDevice, true);
  assert.equal(f.input.value, 'Retained review draft');
  assert.deepEqual(f.failures, []);
  const again = f.controller._ensure('original', 'reader');
  await tick();
  f.requests[0].resolve({...opened('original'), ref:'cancelled-runtime'});
  f.requests[1].resolve(opened('original'));
  assert.equal(await again, true);
  await tick();
  assert.equal(f.ctx._ref, 'ref-original');
  assert.deepEqual(f.released.sort(), ['cancelled-runtime', 'reader']);
  assert.deepEqual(f.sends, []);
});

test('cancelling workspace selection during send preserves the completed preview, draft and attachments', async () => {
  const f = fixture((_options, index) => index === 1
    ? { ok:false, code:'WORKSPACE_RELOCATION_CANCELLED', reason:'尚未选择工作目录，会话内容已保留' }
    : opened('original'));
  const preview = { status:'idle', localReplica:true, messages:[{role:'assistant', text:'Saved reply'}],
    execution:{readOnly:true, canContinueOnDevice:true} };
  const files = [{ name:'report.txt' }];
  attachDrafts(f);
  Object.assign(f.ctx, { _sessionId:'original', _draftKey:'original', _ref:'reader', _snap:preview, _runtimeBusy:() => false,
    _messageAttachments:{names:() => files.map(file => file.name), files:() => files, clear:assert.fail} });
  assert.equal(await f.controller._sendCore(), false);
  assert.equal(f.ctx._snap, preview);
  assert.equal(f.ctx._ref, 'reader');
  assert.equal(f.ctx._sendPreflight, null);
  assert.equal(f.input.value, 'Retained review draft');
  assert.equal(f.ctx._conversationDraftText('original'), f.input.value);
  assert.equal(f.ctx._messageAttachments.files(), files);
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.released, []);
  assert.deepEqual(f.sends, []);
  assert.equal(await f.controller._ensure('original', 'reader'), true);
  assert.deepEqual(f.opens.map(options => options.historyIntent), ['continue','continue']);
});

test('cancelling workspace selection with no preview offers an archive retry', async () => {
  const f = slowOpen(), opening = f.controller._ensure('original');
  await tick();
  f.requests[0].resolve({ok:false, code:'WORKSPACE_RELOCATION_CANCELLED'});
  assert.equal(await opening, false);
  assert.equal(f.notice().querySelector('[role=status]').textContent, '已取消打开对话');
  assert.equal(f.ctx._snap.openBlocked, true);
  assert.deepEqual(f.failures, []);
  assert.equal(f.input.value, 'Retained review draft');
  let target;
  f.ctx.enter = (_first, id) => { target = id; };
  f.click('retry');
  assert.equal(target, 'original');
});

test('cancel keeps the selected archive, blocks send, and discards a late handle', async()=>{
  const f=slowOpen(),pending=f.controller._ensure('original');await tick();f.slow();f.click('cancel');
  assert.equal(await pending,false);assert.equal(f.ctx._sessionId,'original');assert.equal(f.ctx._openingTask,null);
  assert.equal(f.notice().querySelector('[role=status]').textContent,'已取消打开对话');
  assert.deepEqual(f.failures,[]);assert.equal(await f.controller._sendCore(),false);
  f.requests[0].resolve(opened('original'));await tick();assert.deepEqual(f.released,['ref-original']);
  f.ctx.enter=(_first,id,options)=>{assert.equal(id,'original');assert.deepEqual({...options},{...f.ctx._sessionOptions});};
  f.click('retry');f.controller._dismissHistoryWait();assert.equal(f.notice(),null);
});

test('retry resends a silent bridge request with the same task binding, and late handles belong to the current view',async()=>{
  for (const order of ['old-first','retry-first','old-silent']) {
    for (const sameRef of [true,false]) {
      const f=slowOpen();f.ctx._sessionOptions={taskRef:'task-a',modelName:'fixture'};
      const pending=f.controller._ensure('original');await tick();f.slow();f.click('retry');await tick();
      assert.equal(f.opens.length,2);assert.deepEqual(f.opens[0],f.opens[1]);assert.equal(f.opens[1].requireTaskBinding,true);
      const old={...opened('original'),ref:sameRef?'winner':'obsolete',taskBindings:[{taskId:'task-a'}]};
      if(order==='old-first'){f.requests[0].resolve(old);await tick();assert.deepEqual(f.released,[]);}
      f.requests[1].resolve({...opened('original'),ref:'winner',taskBindings:[{taskId:'task-a'}]});
      assert.equal(await pending,true);assert.equal(f.ctx._ref,'winner');
      if(order==='retry-first'){f.requests[0].resolve(old);await tick();}
      assert.deepEqual(f.released,sameRef||order==='old-silent'?[]:['obsolete']);
    }
  }
});

test('leaving a silent open settles its caller immediately and prevents late UI or ref adoption',async()=>{
  const f=slowOpen(),pending=f.controller._ensure('original');await tick();f.slow();
  f.ctx._viewEpoch++;f.controller._dismissHistoryWait();
  assert.equal(await pending,false);assert.equal(f.notice(),null);
  f.requests[0].resolve(opened('original'));await tick();
  assert.equal(f.ctx._ref,'');assert.deepEqual(f.released,['ref-original']);assert.deepEqual(f.failures,[]);
});

test('a null native archive reply produces a retryable failure',async()=>{
  const f=fixture(async()=>null);
  assert.equal(await f.controller._ensure('original'),false);
  assert.equal(f.ctx._snap.openBlocked,true);assert.equal(f.failures.length,1);
});

test('an invalid native handle cannot make the original archive appear open',async()=>{
  const f=fixture(async()=>({...opened('original'),ref:''}));
  assert.equal(await f.controller._ensure('original'),false);assert.equal(f.ctx._sessionId,'original');
  assert.equal(f.ctx._ref,'');assert.equal(f.ctx._snap.openBlocked,true);assert.equal(f.ctx._snap.sessionOpenCode,'INVALID_SESSION_REPLY');
  assert.equal(await f.controller._sendCore(),false);assert.equal(f.opens.length,1);
});

for(const failure of ['task-binding','stalled','ui-hook']){
  test(`a ${failure} failure after native open releases its handle and retains a retryable archive`,async()=>{
    const f=fixture(async()=>opened('original'),{stalled:failure==='stalled'});
    if(failure==='task-binding')f.ctx._sessionOptions={taskRef:'task',requireTaskBinding:true};
    if(failure==='ui-hook')f.ctx._paintBar=()=>{throw Error('Synthetic UI preparation failure');};
    assert.equal(await f.controller._ensure('original'),false);await tick();
    assert.equal(f.ctx._sessionId,'original');assert.equal(f.ctx._ref,'');assert.equal(f.ctx._snap.openBlocked,true);
    assert.equal(f.ctx._snap.sessionNotFound,false);assert.deepEqual(f.released,['ref-original']);
    assert.equal(await f.controller._sendCore(),false);assert.equal(f.opens.length,1);
  });
}

test('explicit retry reopens the same archive as an ordinary conversation and clears the blocked state only on success',async()=>{
  const f=fixture(async(_value,count)=>count===1?{ok:false,code:'SESSION_FORBIDDEN',reason:'Access temporarily denied'}:opened('original'));
  f.ctx._sessionOptions={taskRef:'review-task',taskTitle:'Review task',taskSession:true,requireTaskBinding:true};
  f.ctx._activeCollabTaskId=f.ctx._collaborationTaskId='review-task';
  assert.equal(await f.controller._ensure('original'),false);assert.equal(await f.controller._sendCore(),false);
  assert.equal(await f.controller._retryOpenChat(),true);
  assert.deepEqual(f.opens.map(row=>row.chatId),['original','original']);assert.equal(f.ctx._sessionId,'original');
  assert.equal(f.ctx._ref,'ref-original');assert.notEqual(f.ctx._snap.openBlocked,true);
  assert.equal(f.opens[1].resumeAsOrdinary,true);assert.equal(f.opens[1].taskRef,undefined);
  assert.equal(f.ctx._activeCollabTaskId,'');assert.equal(f.sends.length,0);assert.equal(f.input.value,'Retained review draft');
});

for(const stale of ['owner','view'])for(const outcome of ['success','throw']){
  test(`a late ${outcome} after a ${stale} change cannot overwrite the newly active view`,async()=>{
    const reply=deferred(),f=fixture(()=>reply.promise);const pending=f.controller._ensure('original');await tick();
    if(stale==='owner')f.owner('account-b');else f.ctx._viewEpoch++;
    const snapshot={status:'idle',messages:[{role:'user',text:'New owner view'}]};
    f.ctx._sessionId='other';f.ctx._ref='other-ref';f.ctx._snap=snapshot;
    if(outcome==='success')reply.resolve(opened('original'));else reply.reject(Error('Obsolete open failure'));
    assert.equal(await pending,false);assert.equal(f.ctx._snap,snapshot);assert.equal(f.ctx._sessionId,'other');
    assert.equal(f.ctx._ref,'other-ref');assert.equal(f.failures.length,0);
    assert.deepEqual(f.released,outcome==='success'?['ref-original']:[]);
  });
}

test('two pending exact archive targets do not share an opening and a late first ACK cannot replace the second',async()=>{
  const first=deferred(),second=deferred(),f=fixture(options=>options.chatId==='first'?first.promise:second.promise);
  const a=f.controller._ensure('first');await tick();const b=f.controller._ensure('second');await tick();
  assert.deepEqual(f.opens.map(row=>row.chatId),['first','second']);assert.equal(f.ctx._sessionId,'second');
  second.resolve(opened('second'));assert.equal(await b,true);const snapshot=f.ctx._snap;
  first.resolve(opened('first'));assert.equal(await a,false);await tick();
  assert.equal(f.ctx._sessionId,'second');assert.equal(f.ctx._ref,'ref-second');assert.equal(f.ctx._snap,snapshot);
  assert.deepEqual(f.released,['ref-first']);assert.equal(f.failures.length,0);
});

test('a late same-archive ACK cannot release the public ref reattached by a newer view epoch',async()=>{
  const first=deferred(),f=fixture((_options,count)=>count===1?first.promise:opened('original'));
  const previous=f.controller._ensure('original');await tick();
  f.ctx._viewEpoch++;f.ctx._ref='';f.ctx._sessionId='';f.ctx._snap=null;
  assert.equal(await f.controller._ensure('original'),true);const snapshot=f.ctx._snap;
  first.resolve(opened('original'));assert.equal(await previous,false);await tick();
  assert.equal(f.ctx._sessionId,'original');assert.equal(f.ctx._ref,'ref-original');assert.equal(f.ctx._snap,snapshot);
  assert.deepEqual(f.released,[],'A reused public ref already owned by the active view must not be detached');
});

test('a new model or task binding gets its own open even at the same archive and view epoch', async()=>{
  for (const field of ['modelName','taskRef']) {
    const f=slowOpen();f.ctx._sessionOptions[field]='first';
    const stale=f.controller._ensure('original');await tick();
    f.ctx._sessionOptions[field]='second';
    const replacement=f.controller._ensure('original');await tick();assert.equal(await stale,false);
    assert.deepEqual(f.opens.map(options=>options[field]),['first','second']);
    f.requests[0].resolve({...opened('original'),ref:'old-handle'});await tick();
    f.requests[1].resolve({...opened('original'),taskBindings:[{taskId:'second'}]});assert.equal(await replacement,true);
    assert.deepEqual(f.released,['old-handle']);
  }
});

test('a repeated request for the same pending archive shares one native open',async()=>{
  const reply=deferred(),f=fixture(()=>reply.promise);
  const metadata = { id: 1n }; metadata.self = metadata;
  f.ctx._sessionOptions={inputPreparation:metadata};
  const first=f.controller._ensure('original'),second=f.controller._ensure('original');await tick();
  assert.equal(f.opens.length,1);reply.resolve(opened('original'));
  assert.equal(await first,true);assert.equal(await second,true);assert.equal(f.ctx._sessionId,'original');
});

for(const stale of [false,true])test(`the initial native snapshot refresh observes the active archive after its opening reservation settles (stale owner: ${stale})`,async()=>{
  const reply=deferred(),f=fixture(async()=>opened('original'));f.native.snapshot=()=>reply.promise;
  assert.equal(await f.controller._ensure('original'),true);assert.equal(f.ctx._openingTask,null);
  const initial=f.ctx._snap;if(stale)f.owner('different-owner');
  reply.resolve({ok:true,snapshot:{status:'idle',messages:[{role:'assistant',text:'Refreshed native history'}]}});await tick();
  if(stale)assert.equal(f.ctx._snap,initial);else assert.equal(f.ctx._snap.messages[0].text,'Refreshed native history');
  assert.equal(f.ctx._sessionId,'original');assert.equal(f.ctx._ref,'ref-original');
});

for(const initial of ['','new','file-input','another-view'])test(`an archive target scopes draft key ${JSON.stringify(initial)} without replacing another view's saved key`,async()=>{
  const f=fixture(async()=>({ok:false,code:'HISTORY_UNAVAILABLE',reason:'Archive unreadable'}));f.ctx._draftKey=initial;
  assert.equal(await f.controller._ensure('original'),false);
  assert.equal(f.ctx._draftKey,initial==='another-view'?initial:'original');
});

for(const workOnly of [false,true])test(`opening another exact task archive resets the retained ${workOnly?'work-only':'failed'} view before native open`,async()=>{
  const staleSnapshot={status:'unreachable',openBlocked:true,workOnly,messages:[{role:'user',text:'Archive A history'}]};
  const f=fixture(async options=>({...opened(options.chatId),taskBindings:[{taskId:'task-b'}]}));
  let resets=0,oldCardReads=0;
  Object.assign(f.ctx,{_sessionId:'archive-a',_draftKey:'archive-a',_snap:staleSnapshot,
    _sessionOptions:{adapterId:'pi'},_taskOpenSeq:0,_collabPollTimer:1,
    _workCards:{ensureDraftSelectionSaved:async()=>{oldCardReads++;return true;}},
    reset(){resets++;f.ctx._viewEpoch++;f.ctx._ref='';f.ctx._sessionId='';f.ctx._draftKey='new';
      f.ctx._snap=null;f.ctx._sessionOptions={};f.ctx._collabTasks.clear();f.ctx._workCards=null;
      f.ctx._openingTask=null;f.ctx._openingEpoch=-1;},
  });
  const task={id:'task-b',title:'Archive B task',status:'reviewing'};
  f.window.SoduWorkAPI.getTask=async()=>task;
  const taskSource=require('./renderer-source.cjs').readFileSync(path.join(__dirname,'../components/panels/chat-task-controller.js'),'utf8');
  vm.runInNewContext(taskSource,{window:f.window,SoduWorkAPI:f.window.SoduWorkAPI,document:{getElementById:()=>null},Event,setTimeout:()=>1});
  const tasks=f.window.ChatTaskController.create(f.ctx);
  assert.equal(await tasks._openTask(task.id,task.title,{task,chatId:'archive-b',navigation:true}),true);
  assert.equal(resets,1);assert.equal(oldCardReads,0);assert.equal(f.ctx._sessionId,'archive-b');
  assert.equal(f.ctx._draftKey,'archive-b');assert.equal(f.opens.length,1);assert.equal(f.opens[0].chatId,'archive-b');
  assert.notEqual(f.ctx._snap,staleSnapshot);assert.equal(f.ctx._snap.messages[0].text,'archive-b saved history');
});

test('task navigation from a pending archive A to exact archive B ignores and releases the late A handle',async()=>{
  const first=deferred(),second=deferred(),f=fixture(options=>options.chatId==='archive-a'?first.promise:second.promise);
  const tasks={a:{id:'task-a',title:'Task A',status:'reviewing'},b:{id:'task-b',title:'Task B',status:'reviewing'}};
  f.window.SoduWorkAPI.getTask=async id=>Object.values(tasks).find(task=>task.id===id);
  f.ctx.reset=()=>{f.ctx._viewEpoch++;f.ctx._ref='';f.ctx._sessionId='';f.ctx._draftKey='new';f.ctx._snap=null;
    f.ctx._sessionOptions={};f.ctx._collabTasks.clear();f.ctx._openingTask=null;f.ctx._openingEpoch=-1;};
  const taskSource=require('./renderer-source.cjs').readFileSync(path.join(__dirname,'../components/panels/chat-task-controller.js'),'utf8');
  vm.runInNewContext(taskSource,{window:f.window,SoduWorkAPI:f.window.SoduWorkAPI,document:{getElementById:()=>null},Event,setTimeout:()=>1});
  const controller=f.window.ChatTaskController.create(f.ctx);
  const a=controller._openTask(tasks.a.id,tasks.a.title,{task:tasks.a,chatId:'archive-a',navigation:true});await tick();
  const b=controller._openTask(tasks.b.id,tasks.b.title,{task:tasks.b,chatId:'archive-b',navigation:true});await tick();
  second.resolve({...opened('archive-b'),taskBindings:[{taskId:tasks.b.id}]});assert.equal(await b,true);
  const snapshot=f.ctx._snap;
  first.resolve({...opened('archive-a'),taskBindings:[{taskId:tasks.a.id}]});assert.equal(await a,false);await tick();
  assert.deepEqual(f.opens.map(row=>row.chatId),['archive-a','archive-b']);assert.equal(f.ctx._sessionId,'archive-b');
  assert.equal(f.ctx._draftKey,'archive-b');assert.equal(f.ctx._ref,'ref-archive-b');assert.equal(f.ctx._snap,snapshot);
  assert.deepEqual(f.released,['ref-archive-a']);assert.equal(f.sends.length,0);
});

test('existing archive recovery controls retain localization sources as the status changes',async()=>{
  const f=slowOpen(), pending=f.controller._ensure('original');await tick();f.slow();
  function keyed(selector,source,key=source) {
    const element=f.notice().querySelector(selector);
    assert.equal(element.attrs['data-i18n'],key);
    assert.equal(element.attrs['data-i18n-source'],source);
    return element;
  }
  const status=keyed('[role=status]','仍在打开对话…');
  keyed('[data-history-open-cancel]','取消');
  const retry=keyed('[data-history-open-retry]','重试');
  f.click('retry');await tick();
  assert.equal(keyed('[role=status]','正在打开对话…','chat.opening'),status);
  f.slow();
  assert.equal(keyed('[role=status]','仍在打开对话…'),status);
  assert.equal(keyed('[data-history-open-retry]','重试'),retry);
  f.click('cancel');assert.equal(await pending,false);
  keyed('[role=status]','已取消打开对话');keyed('[data-history-open-retry]','重试');
});

for (const switched of [false, true]) test('device continuation preserves the chosen Agent and restrictive mode: switched=' + switched, async () => {
  const preview = { ...opened('original'), ref: 'qwen-preview', localReplica: true,
    snapshot: { adapterId: 'qwen', localReplica: true, messages: [], modelSelection: { name: 'archived' },
      execution: { readOnly: true, canContinueOnDevice: true, continuationAccess: { adapterId: 'qwen', mode: switched ? 'full' : 'readonly' } } } };
  const f = fixture((options, n) => n === 1 ? preview : { ...opened('original'), adapterId: options.adapterId });
  const adapterId = switched ? 'pi' : 'qwen', modelName = switched ? 'chosen' : 'archived';
  Object.assign(f.ctx, { _sessionId: 'original', _ref: 'device-page-example',
    _sessionOptions: { adapterId, modelName, ...(switched ? { deviceRuntimeSelected: true, deviceModelSelected: true,
      accessMode: 'readonly', modelProviderId: 'chosen-provider' } : {}) },
    _snap: { devicePage: true, adapterId, localReplica: true, execution: { canContinueOnDevice: true },
      modelSelection: { name: modelName } } });
  f.native.snapshot = async () => ({ ok: true, snapshot: preview.snapshot });
  assert.equal(await f.controller._ensure('original', f.ctx._ref), true);
  await tick();
  assert.equal(f.ctx._snap.adapterId, adapterId);
  assert.equal(f.ctx._snap.modelSelection.name, modelName);
  assert.equal(await f.controller._ensure('original', f.ctx._ref), true);
  assert.deepEqual(f.opens[0], { chatId: 'original', historyIntent: 'view' });
  assert.deepEqual(f.opens[1], { chatId: 'original', historyIntent: 'continue', adapterId, modelName, accessMode: 'readonly',
    ...(switched ? { modelProviderId: 'chosen-provider' } : {}) });
});
