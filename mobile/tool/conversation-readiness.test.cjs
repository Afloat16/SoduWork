'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '../shared-conversation/entry.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(info, catalog = Promise.resolve({runtimes: [{id: 'opencode'}]}), savedDraft = '') {
  const timers = new Set(), listeners = new Map(), calls = [], preparations = [];
  const inputListeners = new Map(), classes = new Set(), rail = {setAttribute() {}};
  const input = {value: '', setAttribute() {},
    addEventListener(type, fn) {if (!inputListeners.has(type)) inputListeners.set(type, []); inputListeners.get(type).push(fn);},
    dispatchEvent(event) {for (const fn of inputListeners.get(event.type) || []) fn(event);}, focus() {}};
  const composer = {querySelector: selector => selector === '.wc-input' ? input : rail,
    classList: {add: name => classes.add(name), toggle(name, value) {if(value) classes.add(name); else classes.delete(name);}}};
  const drafts = new Map([['new', savedDraft], ['history-1', '历史会话未发文字']]);
  const stored = new Map(), localStorage = new Map();
  let mounted = false, recovery;
  function mount(key) {
    if (mounted) return;
    mounted = true;
    window.WorkComposer.bindPlaceholder(composer);
    recovery = window.ChatDraftRecovery.create({_messageAttachments: {files: () => []}});
    // Match the failure: a mount restores text without notifying the hint.
    input.value = drafts.get(key) || '';
  }
  const boot = {removed: false, remove() {this.removed = true;}, appendChild() {}};
  const notice = {hidden: true}, pop = {hidden: true};
  const document = {
    documentElement: {dataset: {}},
    getElementById: id => ({nchatInput: input, conversationBoot: boot, conversationNotice: notice}[id]),
    querySelector: () => pop, addEventListener() {}, createElement: () => ({}),
  };
  const noop = () => {};
  const session = {open: noop, snapshot: noop, send: noop, conversationRuntimes: noop,
    selectAgent: noop, selectModel: noop, runtimes: () => catalog};
  let selectedAction = ""; const actionSelections = [];
  const window = {
    crypto,
    localStorage: {getItem: key => localStorage.get(key) ?? null,
      setItem: (key, value) => localStorage.set(key, String(value))},
    SoduWorkMobileDraftStore: {create: () => ({
      async read(scope, key) {return stored.get(JSON.stringify([scope, key])) || {revision: 0, value: null};},
      async write(scope, key, value, revision) {
        const id = JSON.stringify([scope, key]);
        assert.equal(stored.get(id)?.revision || 0, revision);
        stored.set(id, {revision: revision + 1, value}); return revision + 1;
      },
    })},
    ChatDraftRecovery: {create: () => ({
      _flushConversationDrafts() {},
      _rememberConversationDraft() {
        const key = info.taskId || 'new';
        if (input.value) drafts.set(key, input.value); else drafts.delete(key);
      },
      _withConversationDraftRestore(action) {return action();},
      _restoreConversationDraft() {}, _restoreFailedDraft() {},
      _clearConversationDraft(key) {drafts.delete(key);},
    })},
    soduWorkAPI: {conversationSession: session},
    SoduWorkMobileComposerActions: {
      async usePlugin(source) {calls.push({method:'usePlugin', source, text:input.value});},
      async improve() {calls.push({method:'improve', text:input.value});},
      selected: () => selectedAction,
      async select(id, options) {selectedAction=id;actionSelections.push(id);calls.push({method:'selectAction',id,keepDraft:options?.preserveDraft});},
    },
    SoduWorkMobileBridge: {call: async (method, args) => {
      calls.push({method, args}); return method === 'ready' ? {scope: 'readiness-account', ...info} : {};
    }, listen: () => noop},
    SoduWorkMobileSession: {setDraftTarget: value => calls.push({method:'target',value}), initialize: noop, dispose: noop, directory: () => catalog, peekDirectory: () => ({})},
    SoduWorkMobileSelection: {defaultModel: () => null},
    NativeChat: {rememberComposerDraft() {recovery?._rememberConversationDraft();},
      clearDraft: key => {calls.push({method: 'clearDraft', key}); drafts.delete(key);},
      enter: async (...args) => {calls.push({method: 'enter', args}); mount(args[1]);},
      prepare: args => {preparations.push(args); mount('new');}},
    addEventListener(type, fn) {if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn);},
    removeEventListener(type, fn) {listeners.set(type, (listeners.get(type) || []).filter(listener => listener !== fn));},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../client/components/panels/work-composer.js'), 'utf8'), {window, document});
  // Use the production draft adapter so new startup methods cannot be missed by a stale stub.
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared-conversation/draft-adapter.js'), 'utf8'), {window, document});
  vm.runInNewContext(source, {window, document, Event: class Event {constructor(type) {this.type = type;}},
    MutationObserver: class {observe() {} disconnect() {}},
    setTimeout(fn, delay) {const timer = {fn, delay}; timers.add(timer); return timer;},
    clearTimeout(timer) {timers.delete(timer);}});
  return {window, input, boot, notice, timers, preparations, calls, document, drafts, classes, actionSelections,
    clearAction() {selectedAction="";for(const fn of listeners.get("soduwork:composer-selection")||[])fn();},
    hide() {for (const fn of listeners.get('pagehide') || []) fn();}};
}
test('remounted history uses its latest host draft, including deliberate clearing', async () => {
  for (const text of ['latest unsent text', '']) {
    const f = fixture({taskId: 'history-1', initialDraft: text});
    await tick();
    assert.equal(f.input.value, text);
    assert.equal(f.calls.find(row => row.method === 'draft').args.text, text);
  }
});

test('history editor opens while runtime directory is still unresolved', async () => {
  const f = fixture({taskId: 'history-1', title: '保存的会话'}, new Promise(() => {}));
  await tick();
  assert.equal(f.calls.find(row => row.method === 'enter').args[1], 'history-1');
  assert.equal(f.boot.removed, true);
  assert.equal(f.document.documentElement.dataset.conversationReady, 'true');
});
test('editor accepts input immediately while the catalog resolves without losing a long draft', async () => {
  let resolve;
  const draft = '完整内容'.repeat(3000) + '最后一行不可丢';
  const f = fixture({initialDraft: draft}, new Promise(done => {resolve = done;}));
  await tick();
  assert.equal(f.timers.size, 0);
  await tick();
  assert.equal(f.boot.removed, true); assert.equal(f.input.value, draft);
  assert.equal(f.window.SoduWorkMobileDefaultRuntimePending, true);
  f.input.value += '后来输入';
  resolve({runtimes: [{id: 'claude'}]});
  await tick();
  assert.equal(f.preparations.at(-1).adapterId, 'claude');
  assert.equal(f.window.SoduWorkMobileDefaultRuntimePending, false);
  assert.equal(f.input.value, draft + '后来输入');
  assert.equal(f.timers.size, 0);
});
test('leaving the ready editor ignores late catalog results', async () => {
  let resolve;
  const f = fixture({}, new Promise(done => {resolve = done;}));
  await tick(); f.hide();
  resolve({runtimes: [{id: 'opencode'}]}); await tick();
  assert.equal(f.preparations.length, 1);
  assert.equal(f.boot.removed, true);
  assert.equal(f.timers.size, 0);
});
test('fast startup selects the available default before mounting and restores the full unsent draft', async () => {
  const draft = '保留'.repeat(5000);
  const f = fixture({initialDraft: draft});
  await tick();
  assert.equal(f.preparations[0].adapterId, 'opencode');
  assert.equal(f.input.value, draft);
  assert.equal(f.calls.find(row => row.method === 'draft').args.text, draft);
  assert.equal(f.timers.size, 0);
});

test('explicit new conversation clears persisted new-chat text before mounting the PC composer', async () => {
  const f = fixture({clearNewDraft: true}, undefined, '/自动化 旧草稿');
  await tick();
  assert.equal(f.input.value, '');
  assert.equal(f.drafts.has('new'), false);
  assert.equal(f.drafts.get('history-1'), '历史会话未发文字');
  assert.equal(f.classes.has('wc-has-value'), false);
  assert.equal(f.calls.find(row => row.method === 'draft').args.text, '');
});
test('ordinary page refresh retains persisted new-chat text and reconciles the PC placeholder', async () => {
  const text = '/自动化 未发送草稿';
  const f = fixture({}, undefined, text);
  await tick();
  assert.equal(f.input.value, text);
  assert.equal(f.drafts.get('new'), text);
  assert.equal(f.drafts.get('history-1'), '历史会话未发文字');
  assert.equal(f.calls.some(row => row.method === 'clearDraft'), false);
  assert.equal(f.classes.has('wc-has-value'), true);
  assert.equal(f.calls.find(row => row.method === 'draft').args.text, text);
  assert.equal(f.document.documentElement.dataset.conversationReady, 'true');
});
test('in-page host draft wins over persisted text and reconciles the real PC placeholder', async () => {
  const f = fixture({initialDraft: '/自动化 当前草稿'}, undefined, '旧草稿');
  await tick();
  assert.equal(f.input.value, '/自动化 当前草稿');
  assert.equal(f.classes.has('wc-has-value'), true);
  f.input.value = '';
  f.input.dispatchEvent({type: 'input'});
  assert.equal(f.classes.has('wc-has-value'), false);
  assert.equal(f.calls.at(-1).args.text, '');
});
test('saved conversation keeps its draft and hides placeholder after programmatic restore', async () => {
  const f = fixture({taskId: 'history-1'}, undefined, '新会话草稿');
  await tick();
  assert.equal(f.calls.some(row => row.method === 'clearDraft'), false);
  assert.equal(f.input.value, '历史会话未发文字');
  assert.equal(f.classes.has('wc-has-value'), true);
});

test('rework suggestion fills an empty history editor and preserves an existing draft', async () => {
  for (const taskId of ['empty-history', 'history-1']) {
    const f = fixture({taskId, suggestedDraft: 'Revise the retained delivery'});
    await tick();
    const expected = taskId === 'history-1' ? '历史会话未发文字' : 'Revise the retained delivery';
    assert.equal(f.input.value, expected);
    assert.equal(f.calls.find(row => row.method === 'draft').args.text, expected);
    assert.equal(f.document.documentElement.dataset.conversationReady, 'true');
    assert.equal(f.calls.some(row => row.method === 'send'), false);
  }
});

test('explicit host action selects a PC mode without embedding slash text or losing the draft',async()=>{
 const text='完整正文'.repeat(1000);const f=fixture({initialAction:'work.requirement.create',initialDraft:text});
 await tick();assert.deepEqual(f.actionSelections,['work.requirement.create']);assert.equal(f.input.value,text);
 assert.equal(f.calls.filter(row=>row.method==='draft').at(-1).args.actionId,'work.requirement.create');
 f.clearAction();assert.equal(f.calls.at(-1).args.actionId,'');assert.equal(f.calls.at(-1).args.text,text);
});
test('plugin form opens the installed builder after the final mount and keeps the authored prompt',async()=>{
  let finish;
  const catalog=new Promise(resolve=>{finish=resolve;});
  const text='制作插件：\n请结合当前会话制作摘要';
  const f=fixture({initialAction:'work.plugin.create',initialDraft:text},catalog);
  await tick();
  assert.equal(f.timers.size,0);
  await tick();
  assert.equal(f.window.SoduWorkMobileInitialPluginPending,true);
  assert.deepEqual(f.actionSelections,[]);
  finish({runtimes:[{id:'pi'}]});
  await tick();
  assert.equal(f.window.SoduWorkMobileInitialPluginPending,false);
  assert.deepEqual(f.actionSelections,['work.plugin.create']);
  assert.equal(f.calls.find(row=>row.method==='selectAction').keepDraft,true);
  assert.equal(f.input.value,text);
  assert.equal(f.calls.some(row=>row.method==='send'),false);
});
test('ordinary typed slash text never becomes a selected mode during page startup',async()=>{
 const f=fixture({initialDraft:'/需求 普通草稿'});await tick();
 assert.deepEqual(f.actionSelections,[]);assert.equal(f.input.value,'/需求 普通草稿');
 assert.equal(f.calls.at(-1).args.actionId,'');
});


test('plugin improvement opens a normal Pi draft on its source computer without sending', async () => {
  const target={runnerId:'source-pc',runnerKind:'work-computer',name:'原电脑'};
  const f=fixture({initialDraft:'改进「摘要助手」：', pluginImprovementTarget:target});
  await tick();
  assert.deepEqual(f.calls.find(r=>r.method==='target').value,target);
  assert.equal(f.preparations[0].adapterId,'pi');
  assert.equal(f.calls.find(r=>r.method==='improve').text,'改进「摘要助手」：');
  assert.equal(f.calls.some(r=>r.method==='enter'||r.method==='send'),false);
  assert.equal(f.input.value,'改进「摘要助手」：');
});

test('saved conversations never reapply an improvement entry or change their executor', async () => {
  const f=fixture({taskId:'history-1',pluginImprovementTarget:{runnerId:'another-pc'}});
  await tick();
  assert.equal(f.calls.some(r=>r.method==='improve'||r.method==='target'),false);
});


test('slow executor catalog finishes preparing before selecting the improvement helper', async () => {
  let resolve;const directory=new Promise(done=>{resolve=done;});
  const f=fixture({initialDraft:'改进「摘要助手」：',pluginImprovementTarget:{runnerId:'pc'}},directory);
  await tick();
  assert.equal(f.timers.size,0);
  await tick();
  assert.equal(f.calls.some(r=>r.method==='improve'),false);
  resolve({runtimes:[{id:'opencode'}]});await tick();
  assert.equal(f.preparations.at(-1).adapterId,'pi');
  assert.equal(f.calls.filter(r=>r.method==='improve').length,1);
  assert.equal(f.input.value,'改进「摘要助手」：');
});

test('catalog plugin entry binds source PC and selects only after the final composer mount', async()=>{
  let resolve;const directory=new Promise(r=>resolve=r);
  const source={pluginId:'desktop:pc:hash:local:one',clientId:'pc',target:{runnerId:'runner',runnerKind:'work-computer'}};
  const f=fixture({initialDraft:'插件要求',initialPlugin:source},directory);
  await tick();assert.equal(f.calls.filter(c=>c.method==='usePlugin').length,0);
  assert.equal(f.window.SoduWorkMobileInitialPluginPending,true);
  resolve({runtimes:[{id:'codex'}]});await tick();await tick();
  assert.equal(f.calls.filter(c=>c.method==='usePlugin').length,1);
  assert.equal(f.calls.find(c=>c.method==='usePlugin').text,'插件要求');
  assert.equal(f.window.SoduWorkMobileInitialPluginPending,false);
  assert.equal(f.preparations.at(-1).adapterId,'pi');
});
