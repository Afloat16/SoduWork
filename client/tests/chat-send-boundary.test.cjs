'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../components/panels/panels-chat.js'), 'utf8');
const recovery = fs.readFileSync(path.join(__dirname, '../components/panels/chat-draft-recovery.js'), 'utf8');
const section = (start, end) => {
  const method = /function (\w+)/.exec(start)?.[1];
  if (['_sendCore', '_ensureOnce'].includes(method)) return require('./renderer-source.cjs')
    .factoryFunction('chat-session-controller.js', 'ChatSessionController', method);
  if (end.includes('function _awaitBounded')) end = '  async function refreshHistory';
  const i = source.indexOf(start); return source.slice(i, source.indexOf(end, i));
};
const flush = async () => { for (let i = 0; i < 35; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };

test('first work-only send waits again for a model changed during attachment preparation', async () => {
  for (const outcome of ['saved', 'failed', 'navigated']) {
    const upload=deferred(), saved=deferred(), f=fixture({fresh:true,attachments:upload.promise});
    const opened=[], selections=[];
    f.ctx._sessionId='work-chat';f.ctx._draftKey='work-chat';f.ctx._snap.workOnly=true;
    f.ctx._sessionOptions={adapterId:'qwen',modelName:'initial'};
    f.ctx._composerControls={waitForAccess:async()=>true};
    f.ctx._workCards={capture(){},ensureDraftSelectionSaved:()=>{selections.push(f.ctx._sessionOptions.modelName);return saved.promise;}};
    f.ctx._ensureOnce=async()=>{opened.push({...f.ctx._sessionOptions});f.ctx._ref='work-ref';return true;};
    vm.runInContext(require('./renderer-source.cjs').factoryFunction('chat-session-controller.js','ChatSessionController','_ensure'),f.ctx);
    f.input.value='retain original text and attachment';const pending=f.ctx._sendCore();await flush();
    f.ctx._sessionOptions.modelName='latest';upload.resolve([{id:'attachment-a'}]);await flush();
    assert.deepEqual(selections,['latest']);assert.equal(opened.length,0);assert.equal(f.requests.length,0);
    const other=outcome==='navigated'?f.switchTo('b','other draft'):null;
    saved.resolve(outcome!=='failed');
    assert.equal(await pending,outcome==='saved');
    if (outcome==='saved') { assert.equal(opened[0].modelName,'latest');assert.equal(f.requests.length,1); }
    else {
      assert.equal(opened.length,0);assert.equal(f.requests.length,0);
      if (outcome==='failed') { assert.equal(f.input.value,'retain original text and attachment');assert.equal(f.added[0][0][0].name,'only-a.txt'); }
      else { assert.equal(f.input.value,'other draft');assert.equal(f.ctx._snap,other); }
    }
  }
});
function fixture({ fresh = false, attachments, send, files: initialFiles } = {}) {
  const requests = [], notices = [], added = [], plugins = [], timers = new Map(); let paints = 0;
  const input = { value: '', style: {}, focus() {}, dispatchEvent() {} };
  const bridge = { send: async (...args) => { requests.push(args); return send ? send(...args) : { ok: true }; } };
  const files = initialFiles || [{ name: 'only-a.txt', path: 'fixture-a.txt' }];
  const attachmentPicker = { names: () => ['only-a.txt'], files: () => files, refs: () => attachments || Promise.resolve([]),
    clear() {}, add: (...args) => added.push(args) };
  const ctx = { global: {}, Date, Promise, Event: class {}, document: { getElementById: () => input },
    _ref: fresh ? '' : 'ref-a', _sessionId: fresh ? '' : 'archive-a', _draftKey: fresh ? 'new' : 'archive-a',
    _viewEpoch: 1, _sessionOptions: { projectId: 'project-a' }, _composerControls: null, _activeCollabTaskId: '',
    _skillPicker: null, _messageAttachments: attachmentPicker, _pendingAttachmentNames: [],
    _pluginMention: { selected: () => [], clear() {}, restore: rows => plugins.push(rows) },
    _pluginResolveBusy: false, _pluginResolveSeq: 0, _submissionSeq: 0, _localQueueSeq: 0,
    _submitTail: Promise.resolve(), _localQueue: [], _pending: '', _pendingPlugins: [], _retryDraft: null,
    _snap: { status: 'idle', messages: [] }, _taskOpenPending: false, _submissionDrafts: new Map(), _taskAttachments: [],
    _conversationDrafts: new Map(), _failedConversationDrafts: new Map(), _draftScopeEpoch: 0, _draftStorageLoaded: true, _draftStorageTimer: 0,
    _mount: () => ({ querySelector: () => input }), _api: () => bridge, _runtimeBusy: () => ctx._snap?.status === 'streaming',
    _dismissProposal() {}, _render() { paints++; }, _rememberSubmission() {},
    _ensure: async () => !!ctx._ref, petSay: value => notices.push(value),
    setTimeout(fn) { const id = timers.size + 1; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); },
  };
  ctx.window = ctx.global;
  ctx.ctx = ctx;
  vm.createContext(ctx);
  vm.runInContext(recovery, ctx); Object.assign(ctx, ctx.global.ChatDraftRecovery.create(ctx));
  vm.runInContext(section('  function _rememberSubmission(', '  function _cancelScheduledRender(') +
    section('  function _fail(', '  function _awaitBounded(') +
    section('  async function _sendCore(', '  function _cancel()'), ctx);
  function switchTo(id, text = '', status = 'idle') {
    ctx._viewEpoch++; ctx._ref = 'ref-' + id; ctx._sessionId = 'archive-' + id; ctx._draftKey = 'archive-' + id;
    ctx._sessionOptions = { projectId: 'project-' + id }; ctx._localQueue = []; ctx._activeCollabTaskId = '';
    ctx._snap = { status, messages: [{ role: 'user', text: id + ' history' }] }; input.value = text;
    ctx._retryDraft = null;
    return ctx._snap;
  }
  return { ctx, input, bridge, requests, notices, added, plugins, switchTo, paints: () => paints };
}

test('sidebar activity follows the admitted conversation across navigation, never a refusal or owner change', async () => {
  for (const outcome of ['accepted', 'queued', 'refused', 'signed-out']) {
    const receipt = deferred(), recorded = [];
    const f = fixture({ send: () => receipt.promise });
    f.ctx.global.WorkspaceShell = { captureChatSend: (id, at) => (target = id) => recorded.push([target, at]) };
    f.input.value = 'Continue A';
    const pending = f.ctx._sendCore();
    await flush();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(recorded, []);
    f.switchTo('b');
    if (outcome === 'signed-out') f.ctx._draftScopeEpoch++;
    receipt.resolve({ ok: outcome !== 'refused', queued: outcome === 'queued' });
    await pending;
    assert.deepEqual(recorded, ['accepted', 'queued'].includes(outcome) ? [['archive-a', f.requests[0][3].sentAt]] : []);
  }
});

for (const updated of ['Newer draft', 'First prompt']) test('edits during preflight stay unsent: ' + updated, async () => {
  const f = fixture(), check = deferred();
  f.ctx._composerControls = { waitForAccess: () => check.promise };
  f.input.value = 'First prompt'; f.input.dataset = { editRevision: '1' };
  const pending = f.ctx._sendCore();
  f.input.value = updated; f.input.dataset.editRevision = '2';
  check.resolve(true);
  assert.equal(await pending, false);
  assert.equal(f.input.value, updated);
  assert.equal(f.requests.length, 0);
  assert.equal(f.ctx._sendPreflight, null);
});

test('automation timing uses the send click before asynchronous access checks', async () => {
  const f = fixture(), check = deferred(); let clock = Date.parse('2099-11-16T12:13:00Z'), routed;
  f.ctx.Date = class extends Date { static now() { return clock; } };
  f.ctx._composerControls = {waitForAccess: () => check.promise};
  f.ctx.global.ChatWorkActions = f.ctx.ChatWorkActions = {route: async options => {
    routed = options; return {handled:true,accepted:true};
  }};
  vm.runInContext(require('./renderer-source.cjs').factoryFunction('chat-session-controller.js','ChatSessionController','_send'), f.ctx);
  f.input.value = '修改为10分钟之后';
  const sentAt = clock, pending = f.ctx._send(); await flush();
  clock += 120000; check.resolve(true);
  assert.equal(await pending, true);
  assert.equal(routed.requestedAt, sentAt);
  assert.equal(routed.text, '修改为10分钟之后');
  assert.equal(f.requests.length, 0);
});

test('a desktop preview holds the text in one temporary bubble until a writable handle exists and sends it once', async () => {
  const attachment = { name: 'only-a.txt', sourceRef: 'new-staged-file', size: 12 };
  const f = fixture({ attachments: [attachment] }), activating = deferred(), attempts = [];
  vm.runInContext(require('./renderer-source.cjs').factoryFunction('chat-session-controller.js', 'ChatSessionController', '_send'), f.ctx);
  f.ctx.global.ChatStatus = require('../components/panels/panels-chat-status.js');
  f.input.value = 'Only this new message';
  f.ctx._snap = { ...f.ctx._snap, localReplica: true, adapterId: 'codex',
    messages: [{ role: 'user', text: 'Historical tool request' }], historyRecovery: { reasonCode: 'HISTORY_CACHED_TASK_COPY' },
    execution: { readOnly: true, canContinueOnDevice: true } };
  f.ctx._ensure = async (id, previewRef) => {
    attempts.push([id, previewRef]);
    await activating.promise;
    f.ctx._ref = 'new-runtime';
    f.ctx._snap = { status: 'idle', messages: f.ctx._snap.messages };
    return true;
  };
  const sending = f.ctx._send();
  await flush();
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.ctx._sendPreflight.historyMessage.text, 'Only this new message');
  assert.deepEqual([...f.ctx._sendPreflight.historyMessage.attachments], ['only-a.txt']);
  assert.equal(f.ctx._snap.messages.length, 1);
  assert.equal(f.input.value, '');
  assert.equal(f.requests.length, 0);
  activating.resolve();
  assert.equal(await sending, true);
  assert.deepEqual(attempts, [['archive-a', 'ref-a']]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0][0], 'new-runtime');
  assert.equal(f.requests[0][1], 'Only this new message');
  assert.deepEqual(f.requests[0][2], [attachment]);
  assert.equal(f.ctx._sendPreflight, null);
});

test('normal send from a saved task execution copy carries verified dialogue to the original harness', async () => {
  const f = fixture(), submitted = [];
  const { factoryFunction } = require('./renderer-source.cjs');
  const sessionMethod = name => factoryFunction('chat-session-controller.js', 'ChatSessionController', name);
  vm.runInContext(sessionMethod('_send') + sessionMethod('_openHistoryDraft'), f.ctx);
  f.ctx.global.ChatStatus = require('../components/panels/panels-chat-status.js');
  f.ctx.global.submitHistoryContinuation = (draft, current) => {
    assert.equal(current(), true);
    submitted.push(structuredClone(draft));
    return true;
  };
  f.ctx._sessionOptions = { adapterId: 'codex', cwd: 'old-workspace', taskRef: 'retired-task' };
  f.ctx._snap = { localReplica: true, execution: { readOnly: true },
    historyRecovery: { reasonCode: 'HISTORY_CACHED_TASK_COPY' },
    messages: [{ role: 'assistant', text: 'Saved work output' }] };
  f.bridge.newChatWorkdir = async ref => {
    assert.equal(ref, 'ref-a');
    return { ok: true, cwd: 'old-workspace', reference: { title: 'Old task' },
      continuation: { adapterId: 'codex', contextPrompt: 'Verified source dialogue' } };
  };
  f.input.value = 'New question';
  assert.equal(await f.ctx._send(), true);
  assert.deepEqual(submitted, [{ newSession: true, tab: 'chat', historyDraftText: 'New question',
    historyAdapterId: 'codex', contextPrompts: ['Verified source dialogue'] }]);
  assert.equal(f.requests.length, 0);
  assert.equal(f.ctx._snap.messages.length, 1);
});

for (const next of ['下一句', '继续']) {
  test('typing a new draft while history opens only submits the captured text: ' + next, async () => {
    const f = fixture({files: []}), checking = deferred(), reply = deferred();
    f.ctx._snap = { localReplica: true, messages: [], execution: { canContinueOnDevice: true } };
    f.ctx._ensure = async () => {
      await checking.promise;
      f.ctx._ref = 'live'; f.ctx._snap = { messages: [] }; return true;
    };
    f.bridge.send = (...args) => { f.requests.push(args); return reply.promise; };
    f.input.value = '继续'; f.input.dataset = { editRevision: '10' };
    const pending = f.ctx._sendCore(); await flush();
    assert.equal(f.input.value, '');
    assert.equal(f.ctx._sendPreflight.historyMessage.text, '继续');
    f.input.value = next; f.input.dataset.editRevision = '11'; f.ctx._rememberConversationDraft();
    assert.equal(await f.ctx._sendCore(), false);
    assert.equal(f.requests.length, 0);
    checking.resolve(); await flush();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.requests[0].slice(0, 2), ['live', '继续']);
    assert.equal(f.input.value, next);
    assert.equal(f.ctx._conversationDraftText('archive-a'), next);
    reply.resolve({ok: true});
    assert.equal(await pending, true);
    assert.equal(f.input.value, next);
  });
}

test('clearing a restored review while history opens never sends the captured review as ordinary chat', async () => {
  const f = fixture({ files: [] }), opening = deferred();
  f.ctx.global.SoduWorkAPI = { taskStorageKey: () => 'owner' };
  f.ctx._snap = { localReplica: true, messages: [], execution: { canContinueOnDevice: true } };
  f.ctx._ensure = async () => {
    await opening.promise;
    f.ctx._ref = 'live'; f.ctx._snap = { messages: [] };
    return true;
  };
  f.input.value = 'Review draft'; f.input.dataset = { editRevision: '1' };
  f.ctx._conversationDrafts.set('archive-a', { text: f.input.value,
    review: { owner: 'owner', taskId: 'task-a', approvalId: 'approval-a', version: 'v1' } });
  const pending = f.ctx._sendCore(); await flush();
  f.input.value = ''; f.input.dataset.editRevision = '2'; f.ctx._rememberConversationDraft();
  f.input.value = 'New question'; f.input.dataset.editRevision = '3'; f.ctx._rememberConversationDraft();
  opening.resolve();
  assert.equal(await pending, false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, 'New question');
  assert.equal(f.ctx._conversationDraftText('archive-a'), 'New question');
});

test('a creation request from history keeps the submitted text when the user starts the next message', async () => {
  const f = fixture({ files: [] }), resolving = deferred();
  const selected = { kind: 'plugin' };
  let used;
  f.ctx._snap = { localReplica: true, messages: [], execution: { canContinueOnDevice: true } };
  f.ctx._ensure = async () => { f.ctx._ref = 'live'; f.ctx._snap = { messages: [] }; return true; };
  f.ctx.global.SoduWorkCreation = {
    prepare: () => selected, resolve: () => resolving.promise, sent: (_, state) => { used = state; },
    current: () => null, intent: () => null, selected: () => null,
  };
  f.input.value = '帮我创建一个插件';
  const pending = f.ctx._sendCore(); await flush();
  assert.equal(f.input.value, '');
  f.input.value = '下一句';
  resolving.resolve({ pluginId: 'creator' });
  assert.equal(await pending, true);
  assert.deepEqual(f.requests[0].slice(0, 2), ['live', '帮我创建一个插件']);
  assert.equal(f.requests[0][3].plugins[0].pluginId, 'creator');
  assert.equal(used, selected);
  assert.equal(f.input.value, '下一句');
});

test('a queued follow-up cannot resubmit a creator while the first receipt is pending', async () => {
  const ack = deferred(), f = fixture({ files: [], send: () => ack.promise });
  const state = { kind: 'skill' };
  let picked = state;
  f.ctx.global.SoduWorkCreation = {
    prepare: () => picked, resolve: async () => ({ pluginId: 'local:skill-studio' }),
    sent(_, item) { if (item === state) picked = { exit: true }; },
    current: () => picked, intent: () => null, selected: () => false,
  };
  f.ctx._snap.status = 'streaming';
  f.input.value = '创建技能';
  const first = f.ctx._sendCore(); await flush();
  assert.equal(f.requests.length, 1);
  f.input.value = '普通追问';
  const second = f.ctx._sendCore(); await flush();
  ack.resolve({ ok: true, queued: true, queueId: 'queue' });
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(f.requests[0][3].plugins[0].pluginId, 'local:skill-studio');
  assert.equal(f.requests[1][3].plugins.length, 0);
  assert.equal(f.requests[1][3].clearPluginSelection, true);
});

test('a refused creator send keeps its original input and plugin options for retry', async () => {
  const f = fixture({ files: [], send: async () => ({ ok: false, notSent: true, reason: 'refused' }) });
  const pluginId = 'local:skill-studio', inputValues = { target: 'soduwork', operation: 'improve' };
  f.ctx.global.SoduWorkCreation = {
    prepare: () => ({ kind: 'skill' }), resolve: async () => ({ pluginId, inputValues }), sent() {},
    current: () => null, intent: () => null, selected: () => false,
  };
  f.input.value = '更新技能';
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.input.value, '更新技能');
  assert.equal(f.plugins[0][0].pluginId, pluginId);
  assert.deepEqual(f.plugins[0][0].inputValues, inputValues);
});

test('a plugin selected for the next draft does not travel with a pending history message', async () => {
  const f = fixture({ files: [] }), checking = deferred();
  f.ctx._snap = { localReplica: true, messages: [], execution: { canContinueOnDevice: true } };
  f.ctx._ensure = async () => { await checking.promise; f.ctx._ref = 'live'; f.ctx._snap = { messages: [] }; return true; };
  let selected = [];
  f.ctx._pluginMention.selected = () => selected;
  f.ctx._pluginMention.resolve = async () => ({ items: selected });
  f.ctx._pluginMention.consume = items => { selected = selected.filter(p => !items.includes(p)); };
  f.input.value = '继续';
  const pending = f.ctx._sendCore(); await flush();
  f.input.value = '下一句';
  selected = [{ pluginId: 'next' }];
  checking.resolve();
  assert.equal(await pending, true);
  assert.equal(f.requests[0][3].plugins.length, 0);
  assert.equal(selected[0].pluginId, 'next');
  assert.equal(f.input.value, '下一句');
});

for (const changed of ['file', 'plugin']) {
  test('changing the ' + changed + ' while a history plugin resolves keeps both drafts unsent', async () => {
    const files = [], f = fixture({ files }), resolving = deferred();
    f.ctx._snap = { localReplica: true, messages: [], execution: { canContinueOnDevice: true } };
    f.ctx._ensure = async () => { f.ctx._ref = 'live'; f.ctx._snap = { messages: [] }; return true; };
    const original = { pluginId: 'original' };
    let selected = [original];
    f.ctx._pluginMention.selected = () => selected;
    f.ctx._pluginMention.resolve = () => resolving.promise;
    f.input.value = '继续';
    const pending = f.ctx._sendCore(); await flush();
    f.input.value = '下一句';
    if (changed === 'file') files.push({ name: 'next.png' });
    else selected = [{ pluginId: 'next' }];
    resolving.resolve({ items: [original] });
    assert.equal(await pending, false);
    assert.equal(f.requests.length, 0);
    assert.equal(f.input.value, '下一句');
    assert.equal(f.ctx._retryDraft.text, '继续');
    assert.equal(f.ctx._retryDraft.plugins[0].pluginId, 'original');
    assert.equal(f.ctx._retryDraft.files.length, 0);
  });
}

for (const action of ['refused', 'navigate', 'edit', 'replace-file', 'account']) {
  test('a pending history follow-up stays out of the transcript on ' + action, async () => {
    const files = [{ name: 'original.txt' }], f = fixture({ files });
    const checking = deferred();
    f.ctx._snap = { localReplica: true, messages: [], execution: { canContinueOnDevice: true } };
    const archived = f.ctx._snap;
    f.ctx._ensure = async () => {
      if (!await checking.promise) return false;
      f.ctx._ref = 'authorized-ref'; f.ctx._snap = { messages: [] }; return true;
    };
    f.input.value = 'Retain the original draft';
    const pending = f.ctx._sendCore(); await flush();
    assert.equal(f.ctx._sendPreflight.historyMessage.text, 'Retain the original draft');
    assert.equal(f.input.value, '');
    if (action === 'navigate') f.switchTo('b', 'Other draft');
    if (action === 'account') f.ctx._draftScopeEpoch++;
    if (action === 'edit') f.input.value = 'Revised draft';
    if (action === 'replace-file') files.splice(0, 1, { name: 'original.txt' });
    checking.resolve(action === 'replace-file');
    assert.equal(await pending, false);
    assert.equal(f.ctx._sendPreflight, null);
    assert.equal(f.requests.length, 0);
    assert.equal(archived.messages.length, 0);
    assert.equal(f.input.value, action === 'navigate' ? 'Other draft' : action === 'edit' ? 'Revised draft' :
      action === 'account' ? '' : 'Retain the original draft');
    if (action === 'edit') assert.equal(f.ctx._retryDraft.text, 'Retain the original draft');
  });
}

test('model preflight shows pending state, preserves an acceptance draft on failure, and allows retry', async () => {
  const f = fixture(), check = deferred(), states = [];
  let token = 0, cleared = 0;
  f.ctx._beginSendState = () => { states.push('sending'); return ++token; };
  f.ctx._finishSendState = value => { assert.equal(value, token); states.push('idle'); };
  f.ctx._messageAttachments.clear = () => { cleared++; };
  f.ctx._composerControls = { waitForAccess: () => check.promise };
  f.ctx._activeCollabTaskId = 'review-task';
  f.ctx._collabTasks = new Map([['review-task', {task: {id:'review-task', status:'reviewing'}, nativeTurn:true}]]);
  f.ctx._sessionOptions = {acceptanceExecutionSession:true, acceptanceMode:'auto', approvalId:'review-1'};
  f.input.value = 'Review the delivered result against the frozen criteria';
  const pending = f.ctx._sendCore(); await flush();
  assert.deepEqual(states, ['sending']); assert.equal(f.requests.length, 0); assert.equal(cleared, 0);
  check.reject(Error('Model directory temporarily unavailable'));
  assert.equal(await pending, false);
  assert.deepEqual(states, ['sending', 'idle']);
  assert.match(f.ctx._snap.statusText, /Model directory temporarily unavailable/);
  assert.equal(f.input.value, 'Review the delivered result against the frozen criteria');
  assert.equal(cleared, 0); assert.equal(f.requests.length, 0);
  f.ctx._composerControls.waitForAccess = async () => true;
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests.length, 1); assert.equal(cleared, 1);
  assert.equal(f.requests[0][3].taskId, 'review-task');
  assert.equal(f.requests[0][3].taskExecution.acceptanceOnly, true);
  assert.equal(f.requests[0][3].taskExecution.acceptanceMode, 'auto');
  assert.equal(f.requests[0][3].taskExecution.approvalId, 'review-1');
  assert.equal(states.at(-1), 'idle');
});

test('review sends preserve the exact generated template and distinct reviewer instruction without promoting history to a fresh instruction',async()=>{
  const f=fixture(),draft='【验收分析】\nOriginal and historical supplement context';
  f.ctx._sessionOptions={acceptanceExecutionSession:true,acceptanceMode:'manual',approvalId:'review-1',
    acceptanceDraft:draft,acceptanceInstruction:'Fresh reviewer note'};
  f.ctx._activeCollabTaskId='review-task';f.ctx._collabTasks=new Map([['review-task',{task:{id:'review-task',status:'reviewing'},nativeTurn:true}]]);
  f.input.value=draft+'\n\nFresh composer addition';
  assert.equal(await f.ctx._sendCore(),true);
  const sent=f.requests[0][3].taskExecution;
  assert.equal(sent.acceptanceOnly,true);assert.equal(sent.acceptanceDraft,draft);assert.equal(sent.acceptanceInstruction,'Fresh reviewer note');
  assert.equal(f.requests[0][1],draft+'\n\nFresh composer addition');
});

test('a late preflight error cannot overwrite a different conversation or account', async () => {
  for (const changed of ['conversation', 'account']) {
    const f = fixture(), check = deferred(); let finished = false;
    f.ctx._composerControls = {waitForAccess: () => check.promise};
    f.ctx._beginSendState = () => 1;
    f.ctx._finishSendState = () => { finished = true; };
    f.input.value = 'Original acceptance draft';
    const pending = f.ctx._sendCore(); await flush();
    if (changed === 'conversation') f.switchTo('b', 'New conversation draft');
    else { f.ctx._draftScopeEpoch++; f.input.value = 'Other account draft'; }
    const snapshot = f.ctx._snap, draft = f.input.value;
    check.reject(Error('Late directory error'));
    assert.equal(await pending, false); assert.equal(finished, true);
    assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, draft);
    assert.equal(f.requests.length, 0);
  }
});

test('a receipt change immediately before dispatch retires only that handle and restores the edited draft and files', async () => {
  const refused = deferred(), f = fixture({ send: () => refused.promise });
  const source = fs.readFileSync(path.join(__dirname, '../components/panels/chat-session-controller.js'), 'utf8');
  vm.runInContext(source, f.ctx);
  const controller = f.ctx.window.ChatSessionController.create(f.ctx);
  const released = [];
  f.ctx._api().release = ref => { released.push(ref); };
  f.input.value = 'edited pending draft';
  const sending = controller._sendCore();
  await flush();
  assert.equal(f.requests.length, 1); assert.equal(f.input.value, '');
  refused.resolve({ ok: false, notSent: true, accepted: false, code: 'HISTORY_PENDING_USER_TAIL_CHANGED',
    reason: 'check the updated history' });
  assert.equal(await sending, false); await flush();
  assert.deepEqual(released, ['ref-a']); assert.equal(f.ctx._ref, '');
  assert.equal(f.ctx._sessionId, 'archive-a'); assert.equal(f.ctx._snap.openBlocked, true);
  assert.equal(f.ctx._snap.sessionOpenCode, 'HISTORY_PENDING_USER_TAIL_CHANGED');
  assert.equal(f.input.value, 'edited pending draft');
  assert.equal(f.added.at(-1)[0][0].name, 'only-a.txt');
  assert.equal(await controller._sendCore(), false);
  assert.equal(f.requests.length, 1);
});

test('failed preflight for a queued message does not mark the active execution as failed', async () => {
  const f = fixture(); f.ctx._snap.status = 'streaming';
  const snapshot = f.ctx._snap;
  f.ctx.global.petSay = message => f.notices.push(message);
  f.ctx._composerControls = {waitForAccess: async () => { throw Error('Model lookup failed'); }};
  f.input.value = 'Keep this follow-up';
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.ctx._snap, snapshot); assert.equal(f.ctx._snap.status, 'streaming');
  assert.deepEqual(f.notices, ['Model lookup failed']);
  assert.equal(f.input.value, 'Keep this follow-up'); assert.equal(f.requests.length, 0);
});

test('repeated Enter while running and awaiting composer preflight sends the retained draft only once', async () => {
  const f = fixture(), check = deferred(), route = deferred();
  f.ctx._snap.status = 'streaming';
  f.ctx._composerControls = {waitForAccess: () => check.promise};
  f.ctx.global.ChatWorkActions = f.ctx.ChatWorkActions = {route: () => route.promise};
  f.input.value = 'One acceptance follow-up';
  const first = f.ctx._sendCore(); await flush();
  assert.equal(await f.ctx._sendCore(), false);
  check.resolve(true); await flush();
  assert.equal(await f.ctx._sendCore(), false, 'work-action routing must retain this draft admission lock');
  route.resolve({handled:false});
  assert.equal(await first, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0][1], 'One acceptance follow-up');
  assert.equal(f.ctx._sendPreflight, null);
});

test('a consumed draft releases preflight admission before the previous send acknowledgement', async () => {
  const receipt = deferred(), f = fixture({send: () => receipt.promise});
  f.ctx._snap.status = 'streaming';
  f.ctx._composerControls = {waitForAccess: async () => true};
  f.input.value = 'First queued draft';
  const first = f.ctx._sendCore(); await flush();
  assert.equal(f.requests.length, 1); assert.equal(f.ctx._sendPreflight, null);
  f.input.value = 'Second queued draft';
  const second = f.ctx._sendCore(); await flush();
  assert.equal(f.input.value, '');
  receipt.resolve({ok:true});
  assert.equal(await first, true); assert.equal(await second, true);
  assert.deepEqual(f.requests.map(row => row[1]), ['First queued draft', 'Second queued draft']);
});

test('preflight locks preserve newer view and account admissions when an earlier check settles', async () => {
  for (const changed of ['view', 'account']) {
    const f = fixture(), oldCheck = deferred(), newCheck = deferred();
    let reads = 0;
    f.ctx._composerControls = {waitForAccess: () => (++reads === 1 ? oldCheck : newCheck).promise};
    f.input.value = 'Previous owner draft';
    const oldSend = f.ctx._sendCore(); await flush();
    if (changed === 'view') f.switchTo('b', 'Current draft');
    else { f.ctx._draftScopeEpoch++; f.input.value = 'Current draft'; }
    const newSend = f.ctx._sendCore(); await flush();
    const currentLock = f.ctx._sendPreflight;
    oldCheck.resolve(true);
    assert.equal(await oldSend, false);
    assert.equal(f.ctx._sendPreflight, currentLock);
    assert.equal(f.input.value, 'Current draft');
    assert.equal(await f.ctx._sendCore(), false);
    newCheck.resolve(true); assert.equal(await newSend, true);
    assert.equal(f.requests.length, 1); assert.equal(f.requests[0][1], 'Current draft');
  }
});

test('an explicit programmatic task send remains independent of a pending composer admission', async () => {
  const f = fixture(), check = deferred();
  f.ctx._composerControls = {waitForAccess: () => check.promise};
  f.input.value = 'Keep composer draft';
  const composer = f.ctx._sendCore(); await flush();
  const task = f.ctx._sendCore('Explicit task instruction', {taskId:'task',useComposer:false}); await flush();
  check.resolve(true);
  assert.equal(await task, true); assert.equal(await composer, true);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.some(row => row[1] === 'Explicit task instruction' && row[3].taskId === 'task'));
  assert.ok(f.requests.some(row => row[1] === 'Keep composer draft'));
});

test('requirement dispatch returns the current send refusal and leaves a later attempt independent', async () => {
  const reason = '所选模型已停用，请重新选择';
  const detail = '本次执行配置已变化，请重新打开需求';
  const publicError = Object.assign(new Error('internal dispatch failure'), {detail});
  const responses = [{ok: false, reason}, publicError, new Error('private transport details'), {ok: false}, {ok: true}];
  const {ctx, requests} = fixture({send() {
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  }});
  const task = {id: 'task-a', title: 'Generate a report', status: 'todo'};
  ctx.global.SoduWorkAPI = {getTask: async () => task};
  Object.assign(ctx, {_collabTasks: new Map(), _collabStarts: new Set(), _send: ctx._sendCore,
    sessionInfo: () => ({adapterId: 'pi'}), _workModel: () => '', refreshHistory() {}});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/panels/chat-task-start.js'), 'utf8'), ctx);
  const {enqueueTask} = ctx.global.ChatTaskStart.create(ctx, {
    _viewGuard: () => () => true, _openTask: async () => true, _persistTaskBinding: async () => true,
    _bindCollaborationTask: id => ctx._collabTasks.set(id, {}), _collabEntryStatus: () => '',
    _setCollabEntryStatus() {},
  });
  const dispatch = () => enqueueTask(task.id, {source: 'task-dispatch', agentId: 'local:pi'});
  ctx._model = {unavailable: true};
  assert.equal((await dispatch()).reason, '原本地模型已删除或不可用，请主动选择可用模型后继续发送');
  ctx._model = null;
  const rejected = await dispatch();
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, reason);
  assert.equal((await dispatch()).reason, detail);
  for (let i = 0; i < 2; i++) {
    const unconfirmed = await dispatch();
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.reason, '需求未能进入会话队列，请查看会话提示');
  }
  assert.equal((await dispatch()).ok, true);
  assert.equal(requests.length, 5);
});

for (const hook of ['capture', 'render']) {
  test(`a synchronous ${hook} failure releases its submission reservation and retains the unsent draft`, async () => {
    const f = fixture();
    let retainedFiles = [{ name: 'retained.txt', path: 'synthetic-retained.txt' }];
    f.ctx._messageAttachments = {
      names: () => retainedFiles.map(file => file.name), files: () => retainedFiles.slice(),
      refs: () => Promise.resolve(retainedFiles.map(file => ({ path: file.path, name: file.name }))),
      clear: () => { retainedFiles = []; }, add: files => { retainedFiles.push(...files); },
    };
    const original = hook === 'render' ? f.ctx._render : () => {};
    let fail = true;
    const once = (...args) => {
      if (fail) { fail = false; throw Error('Synthetic ' + hook + ' failure'); }
      return original(...args);
    };
    if (hook === 'capture') f.ctx._workCards = { capture: once };
    else f.ctx._render = once;
    f.input.value = 'Retain this instruction and its attachment';
    assert.equal(await f.ctx._sendCore(), false);
    let released = false;
    f.ctx._submitTail.then(() => { released = true; });
    await flush();
    assert.equal(released, true, 'A failed admission cannot strand later submissions');
    assert.equal(f.requests.length, 0);
    assert.equal(f.input.value, 'Retain this instruction and its attachment');
    assert.deepEqual(retainedFiles.map(file => file.name), ['retained.txt']);
    assert.equal(f.ctx._sendPreflight, null);
    assert.equal(await f.ctx._sendCore(), true);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0][1], 'Retain this instruction and its attachment');
    assert.equal(f.requests[0][2][0].name, 'retained.txt');
  });
}

for (const failure of ['capture', 'attachments']) {
  test(`a ${failure} failure releases its own reservation without letting a later send bypass an earlier admission`, async () => {
    const admission = deferred();
    const f = fixture({ files: [], send: (_ref, text) => text === 'First admission'
      ? admission.promise : { ok: true } });
    f.ctx._runtimeBusy = () => Boolean(f.ctx._pending || f.ctx._snap?.status === 'streaming');
    f.input.value = 'First admission';
    const first = f.ctx._sendCore(); await flush();
    assert.equal(f.requests.length, 1);
    if (failure === 'capture') f.ctx._workCards = { capture() { throw Error('Synthetic capture failure'); } };
    else f.ctx._messageAttachments.refs = () => Promise.reject(Error('Synthetic attachment failure'));
    f.input.value = 'Failed second draft';
    assert.equal(await f.ctx._sendCore(), false, 'A failed preparation reports immediately while the first admission is unresolved');
    delete f.ctx._workCards;
    f.ctx._messageAttachments.refs = () => Promise.resolve([]);
    f.input.value = 'Third draft';
    const third = f.ctx._sendCore(); await flush();
    assert.equal(f.requests.length, 1, 'A released failed reservation must still inherit the preceding admission');
    admission.resolve({ ok: true });
    assert.equal(await first, true);
    assert.equal(await third, true);
    assert.deepEqual(f.requests.map(row => row[1]), ['First admission', 'Third draft']);
  });
}

test('a synchronous capture failure also observes an already rejected attachment preparation', async () => {
  const f = fixture();
  f.ctx._workCards = { capture() { throw Error('Synthetic capture failure'); } };
  f.ctx._messageAttachments.refs = () => Promise.reject(Error('Synthetic attachment failure'));
  f.input.value = 'Retain the draft when both preparations fail';
  assert.equal(await f.ctx._sendCore(), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, 'Retain the draft when both preparations fail');
});

test('a deleted local model blocks sending and preserves the draft until a valid model is explicitly selected', async () => {
  const f = fixture(); f.input.value = 'Keep this original draft';
  f.ctx._snap.modelSelection = { name: 'local:deleted', model: {
    id: 'local:deleted', label: '原本地模型已删除或不可用', unavailable: true, historicalLocal: true,
  } };
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, 'Keep this original draft');
  assert.match(JSON.stringify(f.ctx._snap), /主动选择可用模型/);
  f.ctx._snap.modelSelection = { name: 'valid-model', model: { id: 'valid-model' } };
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests.length, 1);
});

test('folded original request reaches plugin inference, send and failure receipt intact', async () => {
  const original = '  #1 原始要求\r\n' + '按原文执行，不解析为另一个需求。'.repeat(130) + '\n\n';
  const suffix = '追加约束  ';
  for (const accepted of [true, false]) {
    const f = fixture({ send: async () => ({ ok: accepted, reason: 'fixture rejection' }) });
    f.input.value = suffix;
    f.ctx._messageAttachments.submissionText = text => original + text;
    let inferred;
    f.ctx._pluginMention.selected = () => [{ pluginId: 'workflow' }];
    f.ctx._pluginMention.resolve = async (_chat, _project, text, context) => {
      inferred = context.inputText;
      return { text: text + '\n\n插件参数：验证=true', items: [{ pluginId: 'workflow', inputValues: { goal: text } }] };
    };
    assert.equal(await f.ctx._sendCore(), accepted);
    assert.equal(inferred, original + suffix);
    assert.equal(f.requests[0][1], original + suffix + '\n\n插件参数：验证=true');
    assert.equal(f.requests[0][3].plugins[0].inputValues.goal, original + suffix);
    const draft = accepted ? [...f.ctx._submissionDrafts.values()][0]
      : f.ctx._failedConversationDrafts.get('archive-a').draft;
    assert.equal(draft.text, original + suffix, 'recovery retains the original request, not appended plugin parameters');
  }
});

test('an explicit plugin-only follow-up waits for answers and keeps the visible fallback out of the draft', async () => {
  const f = fixture({ files: [], send: async () => ({ ok: false, reason: 'fixture refusal' }) });
  const pending = deferred(), plans = [];
  f.ctx._messageAttachments.names = () => [];
  const plugin = { pluginId: 'plugin-a', name: 'Meeting' };
  f.ctx._pluginMention.selected = () => [plugin];
  f.ctx._pluginMention.pluginOnlyText = () => 'Use the selected plugin.';
  f.ctx._pluginMention.resolve = async (_chat, _project, text, context) => {
    plans.push({ text, inputText: context.inputText });
    return pending.promise;
  };
  const first = f.ctx._sendCore();
  await flush();
  assert.equal(f.input.value, '');
  assert.equal(await f.ctx._sendCore(), false);
  assert.deepEqual(plans, [{ text: 'Use the selected plugin.', inputText: '' }]);
  assert.equal(f.requests.length, 0);
  pending.resolve({ items: [{ ...plugin, inputValues: { room: 'Sample room' } }] });
  assert.equal(await first, false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0][1], 'Use the selected plugin.');
  assert.equal(f.requests[0][3].inputPreparation.userText, '');
  assert.equal(f.requests[0][3].plugins[0].inputValues.room, 'Sample room');
  assert.equal(f.input.value, '');
});

test('empty follow-ups cannot run an ineligible plugin, a task, a cloud chat, or a stale selection', async () => {
  const f = fixture({ files: [] });
  f.ctx._messageAttachments.names = () => [];
  let pluginId = 'plugin-a', resolutions = 0;
  f.ctx._pluginMention.selected = () => [{ pluginId }];
  f.ctx._pluginMention.resolve = () => { resolutions++; return null; };
  assert.equal(await f.ctx._sendCore(), false);
  f.ctx._pluginMention.pluginOnlyText = () => 'Use the selected plugin.';
  assert.equal(await f.ctx._sendCore('', { useComposer: true }), false);
  assert.equal(await f.ctx._sendCore(undefined, { taskId: 'task' }), false);
  f.ctx._snap.cloudHandoff = { canSend: true };
  assert.equal(await f.ctx._sendCore(), false);
  delete f.ctx._snap.cloudHandoff;
  for (const text of ['', 'existing draft']) {
    const check = deferred();
    f.input.value = text;
    f.ctx._composerControls = { waitForAccess: () => check.promise };
    const pending = f.ctx._sendCore();
    pluginId += '-replacement';
    check.resolve(true);
    assert.equal(await pending, false);
    assert.equal(f.input.value, text);
  }
  assert.equal(resolutions, 0);
  assert.equal(f.requests.length, 0);
});

test('a failed skill and plugin turn retains the blank user input for retry', async () => {
  const f = fixture({ files: [], send: async () => ({ ok: false, reason: 'fixture refusal' }) });
  f.ctx._messageAttachments.names = () => [];
  f.ctx._skillPicker = { selected: () => ['summarize'], consume() {} };
  f.ctx.global.ComposeSkills = { submission: (text, skills) => ({ text: text || '#summarize', skills }) };
  const plugin = { pluginId: 'plugin-a' };
  f.ctx._pluginMention.selected = () => [plugin];
  let plan;
  f.ctx._pluginMention.resolve = async (_chat, _project, text, context) => {
    plan = { text, inputText: context.inputText };
    return { text, items: [plugin] };
  };
  assert.equal(await f.ctx._sendCore(), false);
  assert.deepEqual(plan, { text: '#summarize', inputText: '' });
  assert.equal(f.requests[0][1], '#summarize');
  assert.equal(f.ctx._failedConversationDrafts.get('archive-a').draft.text, '');
  assert.equal(f.input.value, '');
});

test('attachment-only follow-ups use attachment context and leave the plugin inference text blank', async () => {
  const f = fixture();
  f.ctx._pluginMention.selected = () => [{ pluginId: 'plugin-a' }];
  let plan;
  f.ctx._pluginMention.resolve = async (_chat, _project, text, context) => {
    plan = { ...context };
    return null;
  };
  assert.equal(await f.ctx._sendCore(), false);
  assert.deepEqual(plan, { inputText: '', attachmentNames: ['only-a.txt'] });
  assert.equal(f.requests.length, 0);
});

test('folded composer text takes precedence over a task fallback and is not concatenated into direct initial sends', async () => {
  const f = fixture();
  const original = '原始正文'.repeat(400) + ' FINAL';
  f.ctx._messageAttachments.submissionText = text => original + text;
  assert.equal(await f.ctx._sendCore('任务兜底', { useComposer: true, taskId: 'todo' }), true);
  assert.equal(f.requests[0][1], original);
  assert.equal(await f.ctx._sendCore(original), true);
  assert.equal(f.requests[1][1], original);
});

test('annotations cannot bypass credential screening or discard an unsent composer draft', async () => {
  const sample = '连接 Demo demo://user:fixture@db.invalid';
  for (const [input, text] of [[sample, 'Adjust the page'], ['Draft', sample]]) {
    const f = fixture();
    f.ctx.global.CreationCredentials = require('../core/creation-credentials');
    f.ctx.ChatWorkbenchAnnotations = {format: notes => notes[0].text};
    f.input.value = input;
    assert.equal(await f.ctx._sendCore(undefined, {annotationBatch: {notes: [{text}]}}), false);
    assert.equal(f.input.value, input);
    assert.equal(f.requests.length, 0);
  }
});

test('annotation-only submissions retain an empty composer draft instead of the generated annotation payload', async () => {
  const f = fixture();
  f.ctx.ChatWorkbenchAnnotations = {format: () => 'Generated annotation instructions'};
  f.input.value = '';
  assert.equal(await f.ctx._sendCore(undefined, {annotationBatch: {notes: [{text: 'Adjust the page'}]}}), true);
  assert.equal(f.requests[0][1], 'Generated annotation instructions');
  assert.equal([...f.ctx._submissionDrafts.values()][0].text, '');
});

test('在含待执行需求的会话中普通讨论不触发首次执行', async () => {
  const f=fixture(); f.ctx._activeCollabTaskId='todo';
  f.ctx._collabTasks=new Map([['todo',{task:{id:'todo',status:'todo',note:'完整需求'},nativeTurn:false}]]);
  f.input.value='请开始讨论';
  assert.equal(await f.ctx._sendCore(),true);
  assert.equal(f.requests[0][3].taskId,'');
  assert.equal(f.requests[0][3].taskExecution,undefined);
});

test('从会话释放的需求不再被普通消息隐式执行', async () => {
  const f=fixture(); f.ctx._activeCollabTaskId='released';
  f.ctx._collabTasks=new Map([['released',{task:{id:'released',status:'todo',note:'旧需求'},queueRemoved:true}]]);
  f.input.value='另一件事';
  assert.equal(await f.ctx._sendCore(),true);
  assert.equal(f.requests[0][3].taskId,'');
  assert.equal(f.requests[0][3].taskExecution,undefined);
});

test('会话打开被拒绝后保留输入与附件，禁止误建新会话或向旧句柄发送', async () => {
  for (const fresh of [true, false]) {
    const f = fixture({fresh}); let opens = 0, cleared = 0;
    f.ctx._snap = {status:'unreachable', openBlocked:true, messages:[]};
    f.input.value = '只能发给原会话的修订';
    f.ctx._messageAttachments.clear = () => {cleared++;};
    f.ctx._ensure = async () => {opens++; f.ctx._ref = 'accidental-new-ref'; return true;};
    assert.equal(await f.ctx._sendCore(), false);
    assert.equal(opens, 0);
    assert.equal(f.requests.length, 0);
    assert.equal(cleared, 0);
    assert.equal(f.input.value, '只能发给原会话的修订');
    assert.equal(f.ctx._snap.openBlocked, true);
  }
});

test('首次显式执行需求失败后仍保留任务归属和完整准备语义', async () => {
  const f=fixture({send:async()=>({ok:false,reason:'隔离失败'})});
  f.ctx._activeCollabTaskId='todo';
  f.ctx._collabTasks=new Map([['todo',{task:{id:'todo',status:'todo',note:'完整需求'}}]]);
  f.input.value='请开始';
  assert.equal(await f.ctx._sendCore(undefined,{taskId:'todo'}),false);
  const draft=f.ctx._failedConversationDrafts.get('archive-a').draft;
  assert.equal(draft.requirement.taskId,'todo');
  assert.equal(draft.requirement.taskExecution.followUp,false);
});

test('从新会话切换到底座后，首条消息仍携带创建页选择的附件', async () => {
  const refs = [{ name: '人才盘点封面.png', type: 'image/png', data: new Uint8Array([1, 2, 3]) }];
  const f = fixture({ fresh: true, attachments: Promise.resolve(refs) });
  f.ctx._ensure = async () => { f.ctx._ref = 'new-runner-ref'; return true; };
  assert.equal(await f.ctx._sendCore('分析下', { useComposer: false, attachments: refs }), true);
  assert.deepEqual(f.requests[0][2], refs);
});

test('显式重试失败的需求仍准备完整需求材料', async () => {
  const f=fixture(); f.ctx._activeCollabTaskId='todo';
  f.ctx._collabTasks=new Map([['todo',{task:{id:'todo',status:'todo',note:'完整需求'},nativeTurn:true,queueState:'failed'}]]);
  f.input.value='重新开始';
  assert.equal(await f.ctx._sendCore(undefined,{taskId:'todo'}),true);
  assert.equal(f.requests[0][3].taskExecution.followUp,false);
});

test('发送需求按钮消费执行者本轮显式选择的插件和补充文字', async () => {
  const f=fixture(); f.input.value='执行者补充要求';
  f.ctx._pluginMention.selected=()=>[{pluginId:'chosen'}];
  f.ctx._pluginMention.resolve=async (_chat,_project,text)=>({items:[{pluginId:'chosen'}],text});
  assert.equal(await f.ctx._sendCore('需求原文',{taskId:'todo',useComposer:true}),true);
  assert.equal(f.requests[0][1],'执行者补充要求');
  assert.equal(f.requests[0][3].plugins[0].pluginId,'chosen');
});
for (const response of ['throw', 'rejected']) {
  test(`a late ${response} send belongs to A, preserves B, and restores A's complete draft on return`, async () => {
    const gate = deferred(), f = fixture({ send: () => gate.promise });
    f.input.value = '#skill-a original A';
    const pending = f.ctx._sendCore(null, { plugins: [{ pluginId: 'plugin-a' }] }); await flush();
    assert.equal(f.requests.length, 1);
    const snapshot = f.switchTo('b'), before = f.paints();
    if (response === 'throw') gate.reject(Error('fixture send failed'));
    else gate.resolve({ ok: false, reason: 'fixture send refused' });
    assert.equal(await pending, false);
    assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, ''); assert.equal(f.ctx._retryDraft, null);
    assert.equal(f.paints(), before); assert.equal(f.added.length, 0);
    assert.equal(f.ctx._conversationDraftText('archive-a'), '#skill-a original A');
    f.switchTo('a'); f.ctx._restoreConversationDraft(); f.ctx._restoreRetainedConversationFailure();
    assert.equal(f.input.value, '#skill-a original A'); assert.equal(f.added[0][0][0].name, 'only-a.txt');
    assert.equal(f.plugins[0][0].pluginId, 'plugin-a'); assert.equal(f.requests.length, 1, 'recovery never resends automatically');
  });
}
test('A failure cannot overwrite A newer draft, and remains explicitly recoverable after clearing it', async () => {
  const gate = deferred(), f = fixture({ send: () => gate.promise, files: [] });
  const pending = f.ctx._sendCore('old A'); await flush();
  f.ctx._rememberConversationText('archive-a', 'new A draft'); f.switchTo('b');
  gate.reject(Error('fixture failure')); await pending;
  assert.equal(f.ctx._conversationDraftText('archive-a'), 'new A draft');
  f.switchTo('a'); f.ctx._restoreConversationDraft(); f.ctx._restoreRetainedConversationFailure();
  assert.equal(f.input.value, 'new A draft'); assert.equal(f.ctx._retryDraft.text, 'old A');
  f.input.value = ''; f.ctx._restoreRetryDraft(); assert.equal(f.input.value, 'old A');
});
test('restoring an unconfirmed send does not claim an executing native session stopped', async () => {
  const f = fixture({ files: [] }); f.ctx._retainFailedConversationDraft('archive-a', { text: 'uncertain A', files: [], plugins: [] }, 'lost receipt');
  const snapshot = f.switchTo('a', '', 'streaming'); f.ctx._restoreRetainedConversationFailure();
  assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, 'uncertain A'); assert.equal(f.requests.length, 0);
  f.ctx._restoreRetryDraft(); assert.equal(f.ctx._snap, snapshot, 'manual recovery must not claim the live turn stopped');
});
test('an accepted retry clears its retained failure even if the user left before the receipt', async () => {
  const gate = deferred(), f = fixture({ send: () => gate.promise });
  f.ctx._retainFailedConversationDraft('archive-a', { text: 'retry A', files: [], plugins: [] }, 'old failure');
  const pending = f.ctx._sendCore('retry A'); await flush(); const snapshot = f.switchTo('b', 'B draft');
  gate.resolve({ ok: true, snapshot: { status: 'streaming' } }); assert.equal(await pending, true);
  assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, 'B draft'); assert.equal(f.ctx._failedConversationDrafts.size, 0);
});
test('attachments preparing before a new session opens cannot send the old draft into a later conversation', async () => {
  const upload = deferred(), f = fixture({ fresh: true, attachments: upload.promise });
  f.input.value = 'new conversation A'; const pending = f.ctx._sendCore(); await flush();
  const snapshot = f.switchTo('b', 'B draft'); upload.resolve([{ id: 'attachment-a' }]);
  assert.equal(await pending, false); assert.equal(f.requests.length, 0); assert.equal(f.ctx._snap, snapshot);
  assert.equal(f.input.value, 'B draft'); assert.equal(f.ctx._conversationDraftText('new'), 'new conversation A');
});
test('a known background session keeps its original ref and project while attachments finish', async () => {
  const upload = deferred(), f = fixture({ attachments: upload.promise });
  f.input.value = 'A with attachment'; const pending = f.ctx._sendCore(); await flush();
  const snapshot = f.switchTo('b', 'B draft'); f.ctx._retryDraft = { text: 'B retry' };
  upload.resolve([{ id: 'attachment-a' }]); assert.equal(await pending, true);
  assert.equal(f.requests[0][0], 'ref-a'); assert.equal(f.requests[0][3].projectId, 'project-a');
  assert.equal(f.ctx._snap, snapshot); assert.equal(f.ctx._retryDraft.text, 'B retry'); assert.equal(f.input.value, 'B draft');
});
test('a refused late A open cannot clear the optimistic send and attachment names in B', async () => {
  const open = deferred(), accepted = deferred(), f = fixture({ fresh: true, send: () => accepted.promise });
  f.ctx._ensure = () => open.promise;
  f.input.value = 'opening A'; const a = f.ctx._sendCore(); await flush();
  f.switchTo('b', 'sending B'); const b = f.ctx._sendCore(); await flush();
  const attachments = f.ctx._pendingAttachmentNames.slice();
  assert.equal(f.ctx._pending, 'sending B'); assert.ok(attachments.length);
  open.resolve(false); await a; await flush();
  assert.equal(f.ctx._pending, 'sending B'); assert.deepEqual(f.ctx._pendingAttachmentNames, attachments);
  assert.deepEqual(f.requests[0].slice(0, 2), ['ref-b','sending B']);
  accepted.resolve({ ok: true }); await b;
});
for (const waiting of ['attachments', 'prior-send']) {
  for (const taskId of ['', 'task-a']) {
    test(`a ${taskId ? 'task follow-up' : 'plain message'} retains its original task ownership while ${waiting} finish`, async () => {
      const gate = deferred(), f = fixture({ attachments: waiting === 'attachments' ? gate.promise : undefined });
      if (waiting === 'prior-send') f.ctx._submitTail = gate.promise;
      f.ctx._activeCollabTaskId = taskId;
      f.input.value = 'A original message'; const pending = f.ctx._sendCore(undefined, {taskId}); await flush();
      assert.equal(f.requests.length, 0);
      const snapshot = f.switchTo('b', 'B unsent message'); f.ctx._activeCollabTaskId = 'task-b';
      gate.resolve([{ id: 'attachment-a' }]);
      assert.equal(await pending, true); assert.equal(f.requests.length, 1);
      const [ref, text, , options] = f.requests[0];
      assert.equal(ref, 'ref-a'); assert.equal(text, 'A original message');
      assert.equal(options.projectId, 'project-a'); assert.equal(options.taskId, taskId);
      if (taskId) {
        assert.equal(options.taskExecution.reuseConversation, true);
        assert.equal(options.taskExecution.followUp, true);
      } else assert.equal(options.taskExecution, undefined);
      assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, 'B unsent message');
      assert.equal(f.ctx._activeCollabTaskId, 'task-b');
    });
  }
}
test('current conversation failures still show the reason and restore input', async () => {
  const f = fixture({ send: async () => { throw Error('fixture rejected'); }, files: [] });
  assert.equal(await f.ctx._sendCore('current A'), false);
  assert.equal(f.ctx._snap.status, 'unreachable'); assert.match(f.ctx._snap.statusText, /fixture rejected/);
  assert.equal(f.input.value, 'current A');
});
test('an earlier accepted send cannot erase a newer attachment failure with identical text', async () => {
  const gate = deferred(), f = fixture({ send: () => gate.promise });
  f.input.value = 'identical text'; const first = f.ctx._sendCore(); await flush();
  f.ctx._messageAttachments.refs = async () => { throw Error('second attachment failed'); };
  f.input.value = 'identical text'; assert.equal(await f.ctx._sendCore(), false);
  const retained = f.ctx._failedConversationDrafts.get('archive-a');
  assert.match(retained.reason, /second attachment/);
  gate.resolve({ ok: true }); assert.equal(await first, true);
  assert.equal(f.ctx._failedConversationDrafts.get('archive-a'), retained);
});
test('navigation during work-action routing cannot resume the old send in another conversation', async () => {
  const route = deferred(), f = fixture();
  f.ctx.global.ChatWorkActions = f.ctx.ChatWorkActions = { route: () => route.promise };
  Object.assign(f.ctx, { _openWorkAction() {}, _workModel() {}, _workConversationContext() {} });
  f.input.value = 'A routing'; const pending = f.ctx._sendCore(); await flush();
  const snapshot = f.switchTo('b', 'B draft'); route.resolve({ handled: false });
  assert.equal(await pending, false); assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, 'B draft'); assert.equal(f.ctx._snap, snapshot);
});
test('late plugin resolution errors cannot disclose the old conversation error in the new view', async () => {
  const resolve = deferred(), f = fixture();
  f.ctx._pluginMention.selected = () => [{ pluginId: 'a' }]; f.ctx._pluginMention.resolve = () => resolve.promise;
  f.input.value = 'A plugin'; const pending = f.ctx._sendCore(); await flush();
  const snapshot = f.switchTo('b', 'B draft'); resolve.reject(Error('Only A private plugin error'));
  assert.equal(await pending, false); assert.equal(f.notices.length, 0); assert.equal(f.ctx._snap, snapshot);
});
test('a cancelled queue receipt cannot mutate a new view while its native cancellation settles', async () => {
  const send = deferred(), cancel = deferred(), f = fixture({ send: () => send.promise });
  f.ctx._snap.status = 'streaming'; f.bridge.cancelQueued = () => cancel.promise;
  f.input.value = 'queued A'; const pending = f.ctx._sendCore(); await flush();
  f.ctx._localQueue[0].cancelled = true; send.resolve({ ok: true, queueId: 'queue-a' }); await flush();
  const snapshot = f.switchTo('b', 'B draft'); cancel.resolve({ ok: true });
  assert.equal(await pending, false); assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, 'B draft');
  assert.equal(f.ctx._taskAttachments.length, 0);
});
for (const result of ['throw', 'accepted']) {
  test(`identity invalidation clears only this window's draft cache and ignores a late ${result} receipt`, async () => {
    const gate = deferred(), f = fixture({ send: () => gate.promise }), stored = new Map([['unrelated', 'keep']]);
    f.ctx._draftStorageKey = 'soduwork.conversation-drafts.v1';
    f.ctx.global.sessionStorage = { removeItem: key => stored.delete(key), setItem: (key, value) => stored.set(key, value) };
    f.ctx._rememberConversationText('archive-old', 'old private draft'); f.ctx._flushConversationDrafts();
    f.input.value = 'A private send'; const pending = f.ctx._sendCore(); await flush();
    f.ctx._clearConversationDraftScope();
    assert.equal(f.ctx._conversationDrafts.size, 0); assert.equal(f.ctx._failedConversationDrafts.size, 0);
    assert.equal(f.ctx._retryDraft, null); assert.equal(f.input.value, '');
    assert.equal(stored.has('soduwork.conversation-drafts.v1'), false); assert.equal(stored.get('unrelated'), 'keep');
    const snapshot = f.switchTo('b', 'B draft');
    if (result === 'throw') gate.reject(Error('A private failure')); else gate.resolve({ ok: true });
    assert.equal(await pending, false); assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, 'B draft');
    assert.equal(f.ctx._conversationDrafts.size, 0); assert.equal(f.ctx._failedConversationDrafts.size, 0);
  });
}
test('an environment change while attachments prepare cannot send using the previous identity', async () => {
  const upload = deferred(), f = fixture({ attachments: upload.promise }); let ownerScope = 'hub-a/user-a';
  f.ctx.global.SoduWorkAPI = { taskStorageKey: () => ownerScope };
  f.input.value = 'A draft'; const pending = f.ctx._sendCore(); await flush();
  ownerScope = 'hub-b/user-a'; upload.resolve([]);
  assert.equal(await pending, false); assert.equal(f.requests.length, 0); assert.equal(f.ctx._failedConversationDrafts.size, 0);
});
test('explicitly clearing a conversation draft also dismisses its retained failure', () => {
  const f = fixture(); f.ctx._retainFailedConversationDraft('archive-a', { text: 'old', files: [], plugins: [] }, 'old failure');
  f.ctx._clearConversationDraft('archive-a'); assert.equal(f.ctx._failedConversationDrafts.size, 0);
  assert.match(source, /addEventListener\('soduwork-data-scope-changed', _clearConversationDraftScope\)/);
});

for (const timedOut of [false, true]) {
  test(`obsolete new conversation open ${timedOut ? 'timeout' : 'rejection'} cannot replace the active conversation`, async () => {
    const opened = deferred(), deadline = deferred(), released = [], failures = [];
    const ctx = { _viewEpoch: 1, _sessionOptions: {}, _api: () => ({ open: () => opened.promise, release: ref => released.push(ref) }),
      _awaitBounded: promise => timedOut ? deadline.promise : promise, OPEN_TIMEOUT_MS: 30000,
      _fail: (...args) => failures.push(args), Promise, global: {} };
    ctx.ctx = ctx;
    vm.createContext(ctx); vm.runInContext(section('  async function _ensureOnce(', '  async function _send('), ctx);
    const pending = ctx._ensureOnce(undefined, 1); await flush(); ctx._viewEpoch++;
    if (timedOut) deadline.reject(Object.assign(Error('open timed out'), { code: 'SODUWORK_OPEN_TIMEOUT' }));
    else opened.reject(Error('open failed'));
    assert.equal(await pending, false); assert.deepEqual(failures, []);
    if (timedOut) {
      opened.resolve({ ok: true, ref: 'late-ref-a' }); await flush(); assert.deepEqual(released, ['late-ref-a']);
    }
  });
}

function requirementRecovery(f, { task, snapshot } = {}) {
  const starts = [];
  f.ctx._collabTasks = new Map([['req-a', { taskId: 'req-a', nativeTurn: true, queueState: 'failed' }]]);
  f.ctx.global.SoduWorkAPI = { taskStorageKey: () => '', getTask: async () => task || { id: 'req-a', title: 'Requirement A', status: 'todo' } };
  f.bridge.snapshot = async () => ({ ok: true, snapshot: snapshot || { status: 'idle', messages: [] } });
  f.ctx._startTask = async (item, options) => { starts.push({ item, options }); return true; };
  return starts;
}
const requirementOptions = () => ({ taskId: 'req-a', taskTitle: 'Requirement A',
  taskExecution: { reuseConversation: true, agentId: 'local:pi', model: 'same-model', repo: { id: 'repo-a' } } });

function pluginRequirementOptions() {
  const plugin = { pluginId: 'local:method', name: 'Fixture method', inputValues: { region: 'east' } };
  return { taskId: 'req-a', taskTitle: 'Requirement A', plugins: [plugin],
    taskExecution: { reuseConversation: true, agentId: 'local:pi', model: 'same-model', assignmentPluginId: plugin.pluginId } };
}

for (const failure of ['rejected', 'transport']) {
  test(`a ${failure} requirement send retains its identity and never becomes ordinary composer input`, async () => {
    const f = fixture({ send: async () => {
      if (failure === 'transport') throw Error('IPC receipt lost');
      return { ok: false, reason: 'not prepared' };
    } });
    const options = requirementOptions(); f.input.value = 'my next ordinary message';
    assert.equal(await f.ctx._sendCore('requirement instruction', options), false);
    assert.equal(f.input.value, 'my next ordinary message');
    assert.equal(f.ctx._conversationDraftText('archive-a'), '');
    const draft = f.ctx._retryDraft, id = f.requests[0][3].submissionId;
    assert.equal(draft.requirement.taskId, 'req-a');
    assert.equal(draft.requirement.submissionId, id);
    assert.equal(draft.requirement.deliveryState, failure === 'transport' ? 'uncertain' : 'rejected');
    options.taskExecution.repo.id = 'changed';
    assert.equal(draft.requirement.taskExecution.repo.id, 'repo-a', 'execution settings were captured, not aliased');
    const starts = requirementRecovery(f);
    assert.equal(await f.ctx._restoreRetryDraft(), true);
    assert.equal(starts.length, 1); assert.equal(starts[0].item.id, 'req-a');
    assert.equal(starts[0].options.taskExecution.reuseConversation, true);
    assert.equal(starts[0].options.instruction, 'requirement instruction');
    assert.equal(starts[0].options.submissionId, failure === 'transport' ? id : '');
    assert.equal(starts[0].options.retry, failure !== 'transport');
    assert.equal(f.input.value, 'my next ordinary message');
    assert.equal(f.ctx._retryDraft, null); assert.equal(f.ctx._failedConversationDrafts.size, 0);
  });
}

test('a rejected image preflight restores the original attachment without overwriting a newer draft', async () => {
  const controller = fs.readFileSync(path.join(__dirname, '../components/panels/chat-session-controller.js'), 'utf8');
  const handler = controller.slice(controller.indexOf('const followUpGuard ='), controller.indexOf('ctx._off = (api.onEventBatch'));
  for (const [newer, first] of [['', false], ['My next message', false], ['', true]]) {
    const image = { name: 'paste.png', type: 'image/png', path: 'fixture-paste.png' };
    const f = fixture({ files: [image], attachments: Promise.resolve([image]) });
    f.ctx._messageAttachments.clear = () => { f.ctx._messageAttachments.files = () => []; };
    f.ctx._rememberConversationSnapshot = () => {};
    f.input.value = 'Describe this image';
    assert.equal(await f.ctx._sendCore(), true);
    const submissionId = f.requests[0][3].submissionId;
    if (first) f.ctx._submissionDrafts.get(submissionId).firstSendRetry = { intentId: 'first-image', attemptId: submissionId };
    f.input.value = newer;
    const receive = vm.runInContext(
      "const activeRef = ctx._ref, epoch = ctx._viewEpoch, firstIntentId = '', firstAttemptId = ''; " + handler + 'handleEvent', f.ctx);
    receive({ kind: 'error', ref: f.ctx._ref, submissionId,
      retrySafe: true, failureKind: 'image-input', reason: 'Image input unavailable', snapshot: f.ctx._snap }, {});
    assert.equal(f.input.value, newer || 'Describe this image');
    assert.equal(f.ctx._retryDraft.files[0], image);
    if (first) assert.equal(f.ctx._failedConversationDrafts.get('archive-a')?.draft.files[0], image);
    if (newer) assert.equal(f.added.length, 0);
    else assert.equal(f.added[0][0][0], image);
  }
});

test('accepted requirement submission metadata retains its scoped identity for later retry-safe events', async () => {
  const f = fixture();
  assert.equal(await f.ctx._sendCore('instruction', requirementOptions()), true);
  const id = f.requests[0][3].submissionId, draft = f.ctx._submissionDrafts.get(id);
  assert.equal(draft.requirement.taskId, 'req-a'); assert.equal(draft.requirement.conversationId, 'archive-a');
  assert.equal(draft.requirement.taskExecution.reuseConversation, true);
  assert.match(require('./renderer-source.cjs').readFileSync(
    path.join(__dirname, '../components/panels/panels-chat.js'), 'utf8'),
  /canRestore \|\| submittedDraft\?\.requirement/);
});

for (const failure of ['rejected', 'transport', 'queued']) {
  test(`a ${failure} requirement retries with the selected plugin and its confirmed inputs`, async () => {
    const f = fixture({ send: async () => {
      if (failure === 'transport') throw Error('IPC receipt lost');
      if (failure === 'queued') return { ok: true, queued: true, queueId: 'fixture-queue' };
      return { ok: false, reason: 'not prepared' };
    } });
    const request = pluginRequirementOptions();
    const [plugin] = request.plugins;
    assert.equal(await f.ctx._sendCore('requirement instruction', request), failure === 'queued');
    const id = f.requests[0][3].submissionId;
    if (failure === 'queued') {
      const draft = f.ctx._submissionDrafts.get(id);
      draft.requirement.deliveryState = 'failed';
      f.ctx._retryDraft = draft;
    }
    const starts = requirementRecovery(f);
    assert.equal(await f.ctx._restoreRetryDraft(), true);
    assert.equal(starts.length, 1);
    const retry = starts[0].options;
    assert.equal(retry.taskExecution.assignmentPluginId, plugin.pluginId);
    assert.equal(retry.assignmentPlugin?.pluginId, plugin.pluginId);
    assert.equal(retry.assignmentPlugin.inputValues.region, 'east');
    assert.equal(retry.submissionId, failure === 'transport' ? id : '');
    assert.equal(retry.retry, failure !== 'transport');
  });
}

test('requirement recovery refuses to replay a saved plugin without its original inputs', async () => {
  const f = fixture({ send: async () => ({ ok: false, reason: 'not prepared' }) });
  await f.ctx._sendCore('requirement instruction', pluginRequirementOptions());
  const draft = f.ctx._retryDraft;
  // Older acknowledged drafts kept only the display metadata.
  draft.plugins = [{ pluginId: 'local:method', name: 'Fixture method' }];
  const starts = requirementRecovery(f);
  assert.equal(await f.ctx._restoreRetryDraft(), false);
  assert.equal(starts.length, 0);
  assert.equal(f.ctx._retryDraft, draft);
  assert.match(f.notices.at(-1), /重新安排执行/);
});

test('returning to A restores a failed requirement as an action while preserving its unsent ordinary draft', async () => {
  const gate = deferred(), f = fixture({ send: () => gate.promise });
  const pending = f.ctx._sendCore('requirement instruction', requirementOptions()); await flush();
  f.ctx._rememberConversationText('archive-a', 'A unrelated draft');
  const snapshot = f.switchTo('b', 'B unrelated draft'); gate.reject(Error('lost receipt')); await pending;
  assert.equal(f.ctx._snap, snapshot); assert.equal(f.input.value, 'B unrelated draft');
  assert.equal(f.ctx._failedConversationDrafts.get('archive-a').draft.requirement.conversationId, 'archive-a');
  f.switchTo('a'); f.ctx._restoreConversationDraft(); f.ctx._restoreRetainedConversationFailure();
  assert.equal(f.input.value, 'A unrelated draft'); assert.equal(f.ctx._retryDraft.requirement.taskId, 'req-a');
  assert.equal(f.requests.length, 1, 'reopening never resends');
});

test('sending ordinary text identical to a failed requirement cannot discard the requirement recovery', async () => {
  let first = true;
  const f = fixture({ send: async () => { if (first) { first = false; throw Error('lost receipt'); } return { ok: true }; } });
  await f.ctx._sendCore('same words', requirementOptions());
  const retained = f.ctx._failedConversationDrafts.get('archive-a');
  f.input.value = 'same words'; assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.ctx._failedConversationDrafts.get('archive-a'), retained);
  assert.equal(f.requests[1][3].taskId, '', 'the new ordinary message remains ordinary');
});

for (const change of ['session', 'account', 'scope-reset']) {
  test(`a ${change} change during requirement recovery prevents any resend or stale UI change`, async () => {
    const f = fixture({ send: async () => { throw Error('lost receipt'); } });
    await f.ctx._sendCore('private requirement', requirementOptions());
    const starts = requirementRecovery(f), lookup = deferred();
    let owner = '';
    f.ctx.global.SoduWorkAPI.getTask = () => lookup.promise;
    f.ctx.global.SoduWorkAPI.taskStorageKey = () => owner;
    const pending = f.ctx._restoreRetryDraft(); await flush();
    if (change === 'session') f.switchTo('b', 'B draft');
    else if (change === 'account') owner = 'other-account';
    else f.ctx._clearConversationDraftScope();
    const snapshot = f.ctx._snap, before = f.paints();
    lookup.resolve({ id: 'req-a', status: 'todo' });
    assert.equal(await pending, false); assert.equal(starts.length, 0); assert.equal(f.ctx._snap, snapshot);
    assert.equal(f.paints(), before); assert.equal(f.notices.length, 0);
  });
}

test('a failed requirement from another account is neither displayed nor restored', async () => {
  const f = fixture({ send: async () => ({ ok: false }) });
  await f.ctx._sendCore('private requirement', requirementOptions());
  f.switchTo('a'); f.ctx.global.SoduWorkAPI = { taskStorageKey: () => 'other-account' };
  const snapshot = f.ctx._snap;
  f.ctx._restoreRetainedConversationFailure();
  assert.equal(f.ctx._snap, snapshot); assert.equal(f.ctx._retryDraft, null); assert.equal(f.input.value, '');
});

for (const state of ['queued', 'running', 'completed']) {
  test(`a lost requirement receipt already ${state} is reconciled without another send`, async () => {
    const f = fixture({ send: async () => { throw Error('lost receipt'); } });
    await f.ctx._sendCore('instruction', requirementOptions());
    const id = f.requests[0][3].submissionId;
    const snapshot = { status: state === 'running' ? 'streaming' : 'idle', messages: [], execution: {
      queue: state === 'queued' ? [{ taskId: 'req-a', submissionId: id }] : [],
      turnQueue: state === 'running' ? { activeTaskId: 'req-a', activeSubmissionId: id } : {},
    } };
    const starts = requirementRecovery(f, { snapshot, task: { id: 'req-a', status: 'doing',
      workRouting: { conversationTurn: { conversationId: 'archive-a', turnId: id, state } } } });
    assert.equal(await f.ctx._restoreRetryDraft(), true);
    assert.equal(starts.length, 0); assert.equal(f.ctx._snap, snapshot); assert.equal(f.ctx._retryDraft, null);
    assert.equal(f.ctx._failedConversationDrafts.size, 0);
  });
}

for (const status of ['idle', 'aborted', 'unreachable']) {
  for (const receiptState of ['queued', 'running', 'waiting']) {
    test(`a ${status} restored runtime checks the stale native ${receiptState} receipt in the main process`, async () => {
      const f = fixture({ send: async () => ({ ok: false, reason: 'duplicate active receipt' }) });
      await f.ctx._sendCore('continue the existing work', requirementOptions());
      const snapshot = { status, messages: [], execution: { turnQueue: {}, queue: [] } };
      const starts = requirementRecovery(f, { snapshot, task: { id: 'req-a', status: 'doing', workRouting: {
        conversationTurn: { executor: 'native', conversationId: 'archive-a', turnId: 'before-restart', state: receiptState },
      } } });
      assert.equal(await f.ctx._restoreRetryDraft(), true);
      assert.equal(starts.length, 1, 'the native main process must verify the prior execution instead of trusting a stale Hub state');
      assert.equal(starts[0].options.taskExecution.reuseConversation, true);
      assert.equal(starts[0].options.taskExecution.followUp, true);
      assert.equal(starts[0].options.instruction, 'continue the existing work');
      assert.equal(f.ctx._retryDraft, null);
    });
  }
}

function reworkAccount(fixture, owner, storage, getTask) {
  fixture.ctx.global.SoduWorkAPI = { taskStorageKey: () => owner, getTask };
  fixture.ctx.global.localStorage = storage;
  fixture.ctx.global.petSay = fixture.ctx.petSay;
}

test('a restored edited rework draft keeps its task and approval after reload and task selection', async () => {
  let saved;
  const storage = { getItem: () => saved, setItem: (_key, value) => { saved = value; } };
  const task = { id: 'task-rejected', canContinueExecution: true,
    workRouting: { reworkPending: { requestId: 'approval-new' } } };
  const original = fixture();
  reworkAccount(original, 'owner-a', storage);
  original.ctx._setComposerRework(task, 'approval-new');
  original.input.value = 'Make the corrected deliverable HTML';
  original.ctx._rememberConversationDraft();
  original.ctx._flushConversationDrafts();

  const unrelated = fixture();
  reworkAccount(unrelated, 'owner-b', storage);
  unrelated.ctx._draftStorageLoaded = false;
  unrelated.ctx._restoreConversationDraft();
  assert.equal(unrelated.input.value, '');
  assert.equal(unrelated.ctx._composerRework(), null);

  const reopened = fixture();
  let lookups = 0;
  reworkAccount(reopened, 'owner-a', storage, async id => {
    lookups++; assert.equal(id, task.id); return task;
  });
  reopened.ctx._draftStorageLoaded = false;
  reopened.ctx._restoreConversationDraft();
  reopened.ctx._activeCollabTaskId = 'different-task';
  assert.equal(await reopened.ctx._sendCore(), false);
  assert.equal(reopened.requests.length, 0);
  assert.equal(lookups, 0);
  assert.equal(reopened.input.value, original.input.value);

  reopened.ctx._activeCollabTaskId = '';
  assert.equal(await reopened.ctx._sendCore(), true);
  assert.equal(reopened.requests.length, 1);
  const [ref, text, , options] = reopened.requests[0];
  assert.equal(ref, 'ref-a');
  assert.equal(text, original.input.value);
  assert.equal(options.taskId, task.id);
  assert.equal(options.taskExecution.expectedReworkRequestId, 'approval-new');
  assert.equal(options.taskExecution.reworkSession, true);
  assert.equal(options.taskExecution.followUp, false);
  assert.equal(reopened.ctx._composerRework(), null);
});

test('a changed round or a composer edit during confirmation retains the scoped rework draft', async () => {
  for (const mode of ['round', 'edit']) {
    const f = fixture(), result = deferred();
    const task = { id: 'task-rejected', canContinueExecution: true,
      workRouting: { reworkPending: { requestId: mode === 'round' ? 'different-round' : 'same-round' } } };
    reworkAccount(f, 'owner-a', null, () => result.promise);
    f.ctx._activeCollabTaskId = task.id;
    f.ctx._setComposerRework(task, 'same-round');
    f.input.value = 'Rewrite as HTML'; f.input.dataset = { editRevision: '1' };
    const sent = f.ctx._sendCore();
    await flush();
    if (mode === 'edit') f.input.dataset.editRevision = '2';
    result.resolve(task);
    assert.equal(await sent, false);
    assert.equal(f.requests.length, 0);
    assert.equal(f.input.value, 'Rewrite as HTML');
    assert.equal(f.ctx._composerRework().requestId, 'same-round');
  }
});

test('an external turn leaves the rework composer and its approval untouched', async () => {
  const f = fixture();
  reworkAccount(f, 'owner-a');
  const task = { id: 'task-rejected' };
  f.ctx._activeCollabTaskId = task.id;
  f.ctx._setComposerRework(task, 'original-round');
  f.input.value = 'Keep this rework draft';
  assert.equal(await f.ctx._sendCore('Independent app turn', { taskId: task.id }), true);
  assert.equal(f.requests[0][3].taskExecution.reworkSession, undefined);
  assert.equal(f.input.value, 'Keep this rework draft');
  assert.equal(f.ctx._composerRework().requestId, 'original-round');
});

test('restored rework recovery retains rework context and uses the saved receipt selection', async () => {
  const f = fixture({ send: async () => ({ ok: false, reason: 'duplicate active receipt' }) });
  await f.ctx._sendCore('finish the playable result', { ...requirementOptions(), taskExecution: {
    reuseConversation: true, reworkSession: true, followUp: false, executionChoice: 'native', submissionMode: 'manual',
  } });
  const starts = requirementRecovery(f, { task: { id: 'req-a', status: 'doing', workRouting: {
    conversationTurn: { executor: 'native', conversationId: 'archive-a', turnId: 'rework-before-restart', state: 'running' },
  } } });
  assert.equal(await f.ctx._restoreRetryDraft(), true);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].options.taskExecution.reuseConversation, true);
  assert.equal(starts[0].options.taskExecution.reworkSession, true);
  assert.equal(starts[0].options.taskExecution.followUp, false);
  assert.equal(starts[0].options.taskExecution.submissionMode, 'manual');
  assert.equal(starts[0].options.taskExecution.executionChoice, undefined);
});

for (const activity of ['streaming', 'queued', 'execution-running', 'permission', 'pending-ui']) {
  test(`an existing ${activity} native execution is never duplicated by requirement recovery`, async () => {
    const f = fixture({ send: async () => ({ ok: false, reason: 'duplicate active receipt' }) });
    await f.ctx._sendCore('continue existing work', requirementOptions());
    const snapshot = { status: 'idle', messages: [], execution: {} };
    if (activity === 'streaming' || activity === 'queued') snapshot.status = activity;
    if (activity === 'execution-running') snapshot.execution.running = true;
    if (activity === 'permission') snapshot.pendingPermissions = [{ requestId: 'request-a' }];
    if (activity === 'pending-ui') snapshot.pendingUi = { method: 'permission' };
    const starts = requirementRecovery(f, { snapshot, task: { id: 'req-a', status: 'doing', workRouting: {
      conversationTurn: { executor: 'native', conversationId: 'archive-a', turnId: 'before-restart', state: 'running' },
    } } });
    assert.equal(await f.ctx._restoreRetryDraft(), true);
    assert.equal(starts.length, 0);
    assert.equal(f.ctx._retryDraft, null);
    assert.equal(f.ctx._failedConversationDrafts.size, 0);
  });
}

for (const outcome of ['refused', 'rpc-failed']) {
  test(`a restored native recovery ${outcome} keeps the original requirement draft`, async () => {
    const f = fixture({ send: async () => ({ ok: false, reason: 'duplicate active receipt' }) });
    await f.ctx._sendCore('continue existing work', requirementOptions());
    const starts = requirementRecovery(f, { task: { id: 'req-a', status: 'doing', workRouting: {
      conversationTurn: { executor: 'native', conversationId: 'archive-a', turnId: 'before-restart', state: 'running' },
    } } });
    const draft = f.ctx._retryDraft;
    f.ctx._startTask = async (...args) => {
      starts.push(args);
      if (outcome === 'rpc-failed') throw Error('Runner terminal confirmation unavailable');
      return false;
    };
    assert.equal(await f.ctx._restoreRetryDraft(), false);
    assert.equal(starts.length, 1);
    assert.equal(f.ctx._retryDraft, draft);
    assert.equal(f.ctx._failedConversationDrafts.get('archive-a').draft, draft);
  });
}

test('an exact failed requirement receipt permits a new attempt after an uncertain transport failure', async () => {
  const f = fixture({ send: async () => { throw Error('lost receipt'); } });
  await f.ctx._sendCore('instruction', requirementOptions());
  const starts = requirementRecovery(f, { task: { id: 'req-a', status: 'doing', workRouting: {
    conversationTurn: { conversationId: 'archive-a', turnId: f.requests[0][3].submissionId, state: 'failed' },
  } } });
  assert.equal(await f.ctx._restoreRetryDraft(), true);
  assert.equal(starts[0].options.retry, true); assert.equal(starts[0].options.submissionId, '');
});

test('unconfirmed requirement recovery retains the plugin and submission ID without duplicating the native queue item', async () => {
  const { createTurnQueue } = require('../main/pi-session/turn-queue');
  const queue = createTurnQueue(); let loseReceipt = true;
  const f = fixture({ send: async (ref, text, attachments, options) => {
    const item = queue.add({ text, attachments, options });
    if (loseReceipt) { loseReceipt = false; throw Error('IPC receipt lost after enqueue'); }
    return { ok: true, queueId: item.id };
  } });
  const request = pluginRequirementOptions();
  const [plugin] = request.plugins;
  await f.ctx._sendCore('instruction', request);
  const original = f.requests[0][3].submissionId;
  const lookup = deferred(); requirementRecovery(f);
  f.ctx.global.SoduWorkAPI.getTask = () => lookup.promise;
  f.ctx._startTask = (item, opts) => f.ctx._sendCore(opts.instruction, {
    taskId: item.id, taskExecution: opts.taskExecution, retry: opts.retry, submissionId: opts.submissionId,
    plugins: opts.assignmentPlugin ? [opts.assignmentPlugin] : [],
  });
  // Simulate a snapshot arriving before the send's queue acknowledgement.
  const pending = f.ctx._restoreRetryDraft();
  assert.equal(await f.ctx._restoreRetryDraft(), false, 'double-click cannot create a second concurrent recovery');
  lookup.resolve({ id: 'req-a', status: 'todo' });
  assert.equal(await pending, true);
  assert.equal(f.requests.length, 2); assert.equal(f.requests[1][3].submissionId, original);
  assert.equal(f.requests[1][3].retry, false); assert.equal(queue.size(), 1);
  assert.equal(f.requests[1][3].taskExecution.reuseConversation, true);
  assert.equal(f.requests[1][3].plugins[0]?.pluginId, plugin.pluginId);
  assert.equal(f.requests[1][3].plugins[0].inputValues.region, 'east');
});

for (const unavailable of ['unauthorized', 'snapshot-failed', 'other-conversation']) {
  test(`requirement recovery is fail-closed when ${unavailable}`, async () => {
    const f = fixture({ send: async () => { throw Error('lost receipt'); } });
    await f.ctx._sendCore('instruction', requirementOptions());
    const task = { id: 'req-a', status: 'todo' };
    if (unavailable === 'unauthorized') task.canViewExecution = false;
    if (unavailable === 'other-conversation') task.workRouting = { conversationTurn: {
      state: 'queued', conversationId: 'archive-b', turnId: 'other-attempt',
    } };
    const starts = requirementRecovery(f, { task });
    if (unavailable === 'snapshot-failed') f.bridge.snapshot = async () => ({ ok: false });
    const retained = f.ctx._retryDraft;
    assert.equal(await f.ctx._restoreRetryDraft(), false); assert.equal(starts.length, 0);
    assert.equal(f.ctx._retryDraft, retained); assert.equal(f.input.value, ''); assert.equal(f.notices.length, 1);
  });
}

test('sending consumes plugin chips before the receipt without clearing session capabilities or later picks', async () => {
  const gate = deferred(), f = fixture({ send: () => gate.promise });
  let picks = [{ pluginId: 'plugin-a', name: 'Meeting' }];
  f.ctx._pluginMention = {
    selected: () => picks.slice(),
    resolve: async (_ref, _project, text) => ({ text, items: picks.slice() }),
    consume: rows => { picks = picks.filter(item => !rows.some(row => row.pluginId === item.pluginId)); },
  };
  f.input.value = 'first meeting query';
  const sending = f.ctx._sendCore(); await flush();
  assert.deepEqual(picks, [], 'sent chip disappears while the native receipt is still pending');
  assert.equal(f.input.value, '');
  assert.equal(f.requests[0][3].plugins[0].pluginId, 'plugin-a');
  assert.notEqual(f.requests[0][3].clearPluginSelection, true, 'draft consumption must not revoke session plugins');
  picks = [{ pluginId: 'plugin-b' }]; gate.resolve({ ok: true });
  assert.equal(await sending, true);
  assert.equal(picks[0].pluginId, 'plugin-b', 'late receipt preserves the next draft selection');
  picks = []; f.input.value = 'another meeting query';
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests[1][3].plugins.length, 0, 'runtime inherits session plugins without composer refilling');
});

test('failed plugin sends restore the consumed plugin draft and resolved parameters for an explicit retry', async () => {
  const f = fixture({ send: async () => ({ ok: false, reason: 'fixture failure' }) });
  let picks = [{ pluginId: 'plugin-a', name: 'Meeting' }];
  let inputValues = {};
  f.ctx._pluginMention = {
    selected: () => picks.slice(),
    resolve: async (_ref, _project, text) => { inputValues = { roomId: 'room-123' }; return { text, items: picks.slice() }; },
    draft: () => picks.map(item => ({ ...item, inputValues: { ...inputValues } })),
    consume: () => { picks = []; inputValues = {}; },
    restore: rows => { picks = rows; },
  };
  f.input.value = 'meeting query';
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.input.value, 'meeting query');
  assert.equal(picks[0].pluginId, 'plugin-a');
  assert.equal(picks[0].inputValues.roomId, 'room-123', 'parameters resolved during send remain available for retry');
  assert.equal(f.requests[0][3].plugins[0].inputValues, undefined, 'private draft metadata is not part of plugin selection IPC');
});

/*
 * Task messages may be rewritten with requirement or rework context. Remove optimistic
 * bubbles once sending is accepted even when transcript text differs, preventing permanent
 * ghost turns.
 */
test('an accepted task send releases the optimistic bubble even when the echo text was rewritten', async () => {
  const gate = deferred();
  const f = fixture({ send: () => gate.promise });
  f.ctx._activeCollabTaskId = 'task-a';
  f.input.value = '调整';
  const pending = f.ctx._sendCore(null, {taskId: 'task-a'});
  await flush();
  assert.equal(f.ctx._pending, '调整', 'while the send is in flight the optimistic bubble is up');
  const options = f.requests[0][3];
  assert.equal(options.taskId, 'task-a', 'an explicitly requested follow-up binds the selected collaboration task');
  assert.equal(options.taskExecution && options.taskExecution.followUp, true);
  assert.equal(options.taskExecution && options.taskExecution.reuseConversation, true);
  gate.resolve({ ok: true });
  assert.equal(await pending, true);
  assert.equal(f.ctx._pending, '', 'accepted task send must not keep a bubble the transcript can never confirm');
  assert.equal(Array.isArray(f.ctx._pendingPlugins) && f.ctx._pendingPlugins.length, 0);
  assert.equal(f.ctx._pendingAttachmentNames.length, 0);
});

test('an ordinary send records its submission identity beside the optimistic baseline', async () => {
  const gate = deferred();
  const f = fixture({ send: () => gate.promise });
  f.input.value = 'stable echo identity';
  const pending = f.ctx._sendCore();
  await flush();
  assert.match(String(f.ctx._pendingBaseline?.submissionId || ''), /^ui-/);
  gate.resolve({ ok: true });
  assert.equal(await pending, true);
});

test('a cloud ACK retains the submitted bubble while its transcript echo is delayed', async () => {
  const gate = deferred(), f = fixture({ send: () => gate.promise });
  f.ctx._activeCollabTaskId = 'cloud-task';
  f.ctx._snap = { status: 'idle', messages: [], tools: [], cloudHandoff: { phase: 'committed' } };
  f.input.value = 'Cloud continuation awaiting echo';
  const pending = f.ctx._sendCore();
  await flush();
  assert.equal(f.requests[0][3].taskId, 'cloud-task');
  gate.resolve({ ok: true, snapshot: f.ctx._snap });
  assert.equal(await pending, true);
  assert.equal(f.ctx._pending, 'Cloud continuation awaiting echo');
  assert.ok(f.ctx._pendingBaseline.submissionId);
  assert.equal(f.input.value, '', 'the acknowledged message is not restored as an unsent draft');
});

test('an app turn forwards its explicit attachment references without consuming the native composer draft', async () => {
  const f = fixture(), refs = [{name:'app-reference.pdf',path:'fixture-app.pdf',size:12,sourceRef:'fixture-app-input'}];
  f.input.value = 'Keep native composer text';
  assert.equal(await f.ctx._sendCore('App task',{useComposer:false,attachments:refs}),true);
  assert.equal(f.requests.length,1);
  assert.equal(f.requests[0][1],'App task');
  assert.deepEqual(f.requests[0][2],refs);
  assert.equal(f.input.value,'Keep native composer text');
  assert.equal(f.added.length,0);
});

test('a rework draft in the execution chat submits one task turn even from a removed queue row', async () => {
  const receipt = deferred(), f = fixture({send: () => receipt.promise});
  const task = { id:'revision', canContinueExecution:true, status:'doing', reviewRejected:true };
  f.ctx.global.SoduWorkAPI = {taskStorageKey: () => 'owner', getTask:async () => task};
  f.ctx._collabTasks = new Map([[task.id, {task, nativeTurn:true, queueRemoved:true}]]);
  f.ctx._activeCollabTaskId = task.id;
  f.ctx._sessionOptions = { reworkSession:true, reworkTaskId:task.id };
  f.input.value = 'Revise the essay to 300 words';
  const submitted = f.ctx._sendCore(); await flush();
  f.input.value = 'Explain the metaphor';
  f.ctx._rememberConversationDraft();
  receipt.resolve({ok:true});
  assert.equal(await submitted, true);
  const options = f.requests[0][3];
  assert.equal(options.taskId, task.id);
  assert.equal(options.taskExecution.reworkSession, true);
  assert.equal(options.taskExecution.followUp, false);
  assert.equal(f.ctx._sessionOptions.reworkSession, false);
  assert.equal(f.input.value, 'Explain the metaphor');
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests[1][3].taskId, '');
});

test('restoring another active task does not silently send a saved revision as ordinary chat', async () => {
  const f = fixture();
  const task = {id:'revision', canContinueExecution:true, workRouting:{reworkPending:{requestId:'approval-a'}}};
  f.ctx.global.SoduWorkAPI = {taskStorageKey: () => 'owner', getTask: async () => task};
  f.ctx.global.petSay = message => f.notices.push(message);
  const text = 'Publish the current essay as HTML';
  f.ctx._activeCollabTaskId = task.id;
  f.ctx._sessionOptions = {reworkSession:true, reworkTaskId:task.id, reworkRequestId:'approval-a'};
  f.input.value = text;
  f.ctx._rememberConversationDraft();
  f.switchTo('b'); f.switchTo('a');
  f.ctx._restoreConversationDraft();
  f.ctx._activeCollabTaskId = 'different';
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, text);
  assert.match(f.notices[0], /草稿已保留/);
  assert.equal(f.ctx._composerRework().taskId, task.id);
  f.ctx._activeCollabTaskId = task.id;
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests[0][3].taskId, task.id);
  assert.equal(f.requests[0][3].taskExecution.expectedReworkRequestId, 'approval-a');
});

test('explicitly exiting a conflicting restored rework keeps the text for ordinary chat', async () => {
  const f = fixture();
  f.ctx._activeCollabTaskId = 'different';
  f.ctx._sessionOptions = {reworkSession:true, reworkTaskId:'revision'};
  f.input.value = 'Publish the current essay as HTML';
  f.ctx._discardComposerRework();
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests[0][1], 'Publish the current essay as HTML');
  assert.equal(f.requests[0][3].taskId, '');
  assert.equal(f.requests[0][3].taskExecution, undefined);
});

test('a fully rewritten rework draft survives switching chats and keeps its rejection on send', async () => {
  const f = fixture();
  const task = {id:'revision', canContinueExecution:true, status:'doing', workRouting:{reworkPending:{requestId:'approval-a'}}};
  f.ctx.global.SoduWorkAPI = {taskStorageKey: () => 'signed-in-owner', getTask: async () => task};
  const stored = new Map();
  f.ctx._draftStorageKey = 'conversation-drafts';
  f.ctx.global.localStorage = { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) };
  f.ctx._collabTasks = new Map([[task.id, {task, nativeTurn:true}]]);
  f.ctx._activeCollabTaskId = task.id;
  f.ctx._sessionOptions = {reworkSession:true, reworkTaskId:task.id, reworkRequestId:'approval-a'};
  f.input.value = '请继续修复需求：Example\nRevise the second paragraph';
  f.ctx._rememberConversationDraft();
  f.input.value = '';
  f.ctx._rememberConversationDraft();
  f.ctx._flushConversationDrafts();
  f.ctx._conversationDrafts.clear(); f.ctx._draftStorageLoaded = false;
  f.switchTo('b');
  f.input.value = 'Ordinary chat';
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests[0][3].taskId, '');
  f.switchTo('a');
  f.ctx._activeCollabTaskId = task.id;
  f.ctx._restoreConversationDraft();
  assert.equal(f.input.value, '');
  f.input.value = 'Completely different wording, including the first line';
  f.ctx._rememberConversationDraft();
  f.switchTo('b'); f.switchTo('a');
  f.ctx._restoreConversationDraft();
  assert.equal(f.input.value, 'Completely different wording, including the first line');
  assert.equal(await f.ctx._sendCore('Open an unrelated app', {useComposer:false}), true);
  assert.equal(f.requests[1][3].taskId, '');
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests[2][1], 'Completely different wording, including the first line');
  assert.equal(f.requests[2][3].taskId, task.id);
  assert.equal(f.requests[2][3].taskExecution.reworkSession, true);
  assert.equal(f.requests[2][3].taskExecution.expectedReworkRequestId, 'approval-a');
  f.ctx._sessionOptions = {reworkSession:true, reworkTaskId:task.id, reworkRequestId:'approval-a'};
  f.input.value = 'Explain this phrase';
  f.ctx._rememberConversationDraft();
  f.ctx._discardComposerRework();
  assert.equal(await f.ctx._sendCore(), true);
  assert.equal(f.requests[3][3].taskId, '');
});


test('a saved revision can only be sent for its original rejection', async () => {
  const f = fixture(), task = {id:'req-a', canContinueExecution:true, status:'doing', workRouting:{reworkPending:{requestId:'second'}}};
  f.ctx.global.SoduWorkAPI = {taskStorageKey: () => 'owner', getTask: async () => task};
  f.ctx._activeCollabTaskId = task.id;
  f.ctx._sessionOptions = {reworkSession:true, reworkTaskId:task.id, reworkRequestId:'first'};
  f.input.value = 'Private first-round edits'; f.ctx._rememberConversationDraft();
  f.ctx._sessionOptions = {};
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, 'Private first-round edits');
  assert.equal(f.ctx._conversationDrafts.get('archive-a').rework.requestId, 'first');
});

test('failed revision recovery can retry the matching rejection despite its old completed receipt', async () => {
  const f = fixture({send: async () => ({ok:false, reason:'not sent'})});
  const task = {id:'req-a', canContinueExecution:true, status:'doing', workRouting:{reworkPending:{requestId:'first'},
    conversationTurn:{conversationId:'archive-a', turnId:'prior', state:'completed'}}};
  f.ctx.global.SoduWorkAPI = {getTask:async () => task};
  f.ctx._activeCollabTaskId = task.id;
  f.ctx._sessionOptions = {reworkSession:true, reworkTaskId:task.id, reworkRequestId:'first'};
  f.input.value = 'Make the requested revision';
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.requests[0][3].taskExecution.expectedReworkRequestId, 'first');
  const starts = requirementRecovery(f, {task});
  task.workRouting.reworkPending.requestId = 'second';
  assert.equal(await f.ctx._restoreRetryDraft(), false);
  assert.equal(starts.length, 0);
  task.workRouting.reworkPending.requestId = 'first';
  assert.equal(await f.ctx._restoreRetryDraft(), true);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].options.taskExecution.reworkSession, true);
  assert.equal(starts[0].options.taskExecution.expectedReworkRequestId, 'first');
});

test('a local admission failure retries only its cancelled rework receipt after Hub consumed the rejection', async () => {
  const f = fixture({send: async () => ({ok:false, reason:'queue admission failed'})});
  const options = {taskId:'req-a', taskExecution:{reuseConversation:true, reworkSession:true, expectedReworkRequestId:'review-a'}};
  assert.equal(await f.ctx._sendCore('Revise', options), false);
  const submitted = f.requests[0][3].submissionId;
  const receipt = {conversationId:'archive-a', executor:'native', state:'cancelled', reworkRequestId:'another', turnId:submitted};
  const task = {id:'req-a', canContinueExecution:true, status:'doing', workRouting:{conversationTurn:receipt}};
  const starts = requirementRecovery(f, {task});
  assert.equal(await f.ctx._restoreRetryDraft(), false);
  assert.equal(starts.length, 0);
  receipt.reworkRequestId = 'review-a';
  assert.equal(await f.ctx._restoreRetryDraft(), true);
  assert.equal(starts[0].options.submissionId, '');
  assert.equal(starts[0].options.taskExecution.expectedReworkRequestId, 'review-a');
  assert.equal(starts[0].options.taskExecution.retryOfTurnId, submitted);
});

test('a creator removed while attachments are being prepared cannot reach the send bridge', async () => {
  const prepared = deferred(), f = fixture({ attachments: prepared.promise });
  let available = true;
  const selection = { kind: 'skill' };
  f.ctx.global.SoduWorkCreation = {
    current: () => selection, prepare: () => selection, guard: () => () => available, intent: () => 'skill',
    resolve: async () => ({ pluginId: 'local:skill-studio' }), selected: () => false,
  };
  f.input.value = '创建技能';
  const sending = f.ctx._sendCore();
  await flush();
  assert.equal(f.input.value, '');
  available = false;
  prepared.resolve([{ id: 'attachment' }]);
  assert.equal(await sending, false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, '创建技能');
});

test('sensitive drafts stay in memory even without a registered creator', () => {
  const f = fixture({ files: [] });
  f.ctx.global.CreationCredentials = require('../core/creation-credentials');
  for (const text of ['连接 PostgreSQL jdbc:postgresql://db.invalid/reports', '连接 Demo host=db.invalid user=reader',
    '连接 Demo demo://db.invalid/reports?%70wd=x', '连接 Demo DEMO_AUTH=synthetic-only',
    '连接 Demo\nX-MCP-Key: synthetic-only', '连接 Demo\n密码：abc']) {
    f.input.value = text;
    f.ctx._rememberConversationDraft();
    assert.equal(f.ctx._conversationDrafts.get('archive-a').memoryOnly, true);
    f.input.value = '请帮我整理周报';
    f.ctx._rememberConversationDraft();
    assert.equal(f.ctx._conversationDrafts.get('archive-a').memoryOnly, undefined);
  }
});

test('a device dialogue continues from its composer without inheriting the old runtime or repeating a tool', async () => {
  const f = fixture(), submitted = [];
  const method = name => require('./renderer-source.cjs').factoryFunction('chat-session-controller.js', 'ChatSessionController', name);
  vm.runInContext(method('_send') + method('_openHistoryDraft'), f.ctx);
  f.ctx.global.ChatStatus = require('../components/panels/panels-chat-status.js');
  f.ctx.global.submitHistoryContinuation = (draft, current) => {
    assert.equal(current(), true);
    submitted.push(structuredClone(draft));
    return true;
  };
  f.ctx._snap = { localReplica: true, execution: { readOnly: true, canForkOnDevice: true, canContinueOnDevice: false },
    historyRecovery: { reasonCode: 'HISTORY_INCOMPLETE' }, tools: [{ name: 'write', state: 'unknown' }] };
  f.ctx._sessionOptions = { adapterId: 'pi', taskRef: 'old', accessMode: 'full', cwd: '/old' };
  f.bridge.newChatWorkdir = async (ref, dialogueOnly) => {
    assert.equal(ref, 'ref-a');
    assert.equal(dialogueOnly, true);
    return { ok: true, contextPrompt: 'Visible dialogue', cwd: '/old' };
  };
  f.input.value = 'Check what happened';
  assert.equal(await f.ctx._send(), true);
  assert.deepEqual(submitted, [{ newSession: true, tab: 'chat', historyDraftText: 'Check what happened',
    contextPrompts: ['Visible dialogue'] }]);
  assert.equal(f.requests.length, 0);
  f.bridge.newChatWorkdir = async () => {
    f.input.value = 'New draft';
    return { ok: true, contextPrompt: 'Stale dialogue' };
  };
  assert.equal(await f.ctx._send(), false);
  assert.equal(submitted.length, 1);
  assert.equal(f.input.value, 'New draft');
});

for (const outcome of ['ready', 'account changed', 'denied', 'edited']) {
  test('a local text page has no send authority before explicit activation: ' + outcome, async () => {
    const f = fixture({ files: [] }), activations = [];
    f.input.value = 'Send this once';
    f.ctx._snap = { ...f.ctx._snap, devicePage: true, localReplica: true, execution: { readOnly: true, canContinueOnDevice: true } };
    f.ctx._ref = 'device-page-one';
    f.ctx._ensure = async (id, ref) => {
      activations.push([id, ref]);
      if (ref === 'device-page-one') {
        if (outcome === 'denied') return false;
        if (outcome === 'account changed') f.ctx._draftScopeEpoch++;
        if (outcome === 'edited') f.input.value = 'Changed after clicking send';
        f.ctx._snap = { ...f.ctx._snap, devicePage: false };
        f.ctx._ref = 'account-preview';
      } else {
        f.ctx._ref = 'writable';
        f.ctx._snap = { status: 'idle', messages: [] };
      }
      return true;
    };
    assert.equal(await f.ctx._sendCore(), outcome === 'ready');
    assert.deepEqual(activations[0], ['archive-a', 'device-page-one']);
    if (outcome === 'ready') {
      assert.deepEqual(activations[1], ['archive-a', 'account-preview']);
      assert.equal(f.requests.length, 1);
      assert.deepEqual(f.requests[0].slice(0, 2), ['writable', 'Send this once']);
    } else {
      assert.equal(activations.length, 1);
      assert.equal(f.requests.length, 0);
    }
  });
}

for (const change of ['file', 'plugin', 'unchanged']) test('device activation checks the original composer selection: ' + change, async () => {
  const files = [{ name: 'attached.txt' }], plugins = [], actions = [], f = fixture({ files });
  f.input.value = 'Send the original selection';
  f.ctx._pluginMention.selected = () => plugins;
  f.ctx._snap = { devicePage: true, localReplica: true, execution: { readOnly: true, canContinueOnDevice: true } };
  f.ctx._ref = 'device-page-one';
  f.ctx._composerControls = {
    async waitForSelection() { actions.push('picker'); return true; },
    async waitForAccess() { actions.push('access-' + f.ctx._ref); return true; },
  };
  f.ctx._ensure = async (id, ref) => {
    actions.push(ref);
    if (ref === 'device-page-one') {
      if (change === 'file') files[0] = { name: 'replacement.txt' };
      if (change === 'plugin') plugins.push({ pluginId: 'later' });
      f.ctx._snap = { ...f.ctx._snap, devicePage: false };
      f.ctx._ref = 'account-preview';
    } else {
      f.ctx._ref = 'writable';
      f.ctx._snap = { status: 'idle', messages: [] };
    }
    return true;
  };
  assert.equal(await f.ctx._sendCore(), change === 'unchanged');
  assert.deepEqual(actions, ['picker', 'device-page-one', ...(change === 'unchanged' ? ['access-account-preview', 'account-preview'] : [])]);
  assert.equal(f.requests.length, change === 'unchanged' ? 1 : 0);
  if (change !== 'unchanged') assert.equal(f.input.value, 'Send the original selection');
});

test('empty Enter on a device page cannot activate a task or send its saved brief', async () => {
  const f = fixture({ files: [] });
  f.input.value = '   ';
  f.ctx._snap = { devicePage: true, localReplica: true, execution: { readOnly: true, canContinueOnDevice: true } };
  f.ctx._ref = 'device-page-one';
  let opens = 0;
  f.ctx._ensure = async () => { opens++; return false; };
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(opens, 0);
  assert.equal(f.requests.length, 0);
});

test('device activation rejects a live handle whose permission is broader than selected', async () => {
  const f = fixture({ files: [] });
  f.input.value = 'Keep this draft';
  f.ctx._snap = { devicePage: true, localReplica: true, adapterId: 'pi',
    execution: { readOnly: true, canContinueOnDevice: true } };
  f.ctx._ref = 'device-page-one';
  f.ctx._sessionOptions = { adapterId: 'pi', accessMode: 'standard' };
  f.ctx._composerControls = { waitForSelection: async () => true, waitForAccess: async () => true };
  f.ctx._ensure = async () => {
    f.ctx._ref = 'live';
    f.ctx._snap = { status: 'idle', messages: [], adapterId: 'pi', accessPolicy: { mode: 'full' } };
    return true;
  };
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, 'Keep this draft');
});

test('device activation rejects the same model name from a different provider', async () => {
  const f = fixture({ files: [] });
  f.input.value = 'Keep the selected provider';
  f.ctx._snap = { devicePage: true, localReplica: true, adapterId: 'pi',
    modelSelection: { name: 'same-name', providerId: 'provider-a' },
    execution: { readOnly: true, canContinueOnDevice: true } };
  f.ctx._ref = 'device-page-one';
  f.ctx._sessionOptions = { adapterId: 'pi', modelName: 'same-name', modelProviderId: 'provider-a',
    deviceModelSelected: true };
  f.ctx._composerControls = { waitForSelection: async () => true, waitForAccess: async () => true };
  f.ctx._ensure = async () => {
    f.ctx._ref = 'live';
    f.ctx._snap = { status: 'idle', messages: [], adapterId: 'pi',
      modelSelection: { name: 'same-name', providerId: 'provider-b' } };
    return true;
  };
  assert.equal(await f.ctx._sendCore(), false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.input.value, 'Keep the selected provider');
});
