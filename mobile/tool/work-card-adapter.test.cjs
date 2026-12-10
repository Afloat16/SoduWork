'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '..'), client = path.resolve(root, '../client');
const source = fs.readFileSync(path.join(root, 'shared-conversation/work-card-adapter.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const byClass = (node, name) => node.className === name ? node : node.children.map(child => byClass(child, name)).find(Boolean);
function fixture({storage = new Map(), durable = new Map(), info = {}, call, draftFailure} = {}) {
  class Element {
    constructor() {this.children = []; this.dataset = {}; this.isConnected = true;}
    append(...nodes) {this.children.push(...nodes);}
    appendChild(node) {this.append(node);}
    prepend(node) {this.children.unshift(node);}
    replaceChildren(...nodes) {this.children = nodes;}
    setAttribute() {}
    querySelectorAll() {return [];}
    insertBefore(node, before) {this.children.splice(this.children.indexOf(before), 0, node);}
    scrollIntoView() {}
  }
  const scroll = new Element(); scroll.id = 'nchatScroll';
  const find = (node, id) => node.id === id ? node : node.children.map(row => find(row, id)).find(Boolean);
  const document = {documentElement: {dataset: {}}, getElementById: id => find(scroll, id),
    createElement: () => new Element(), addEventListener() {}};
  const calls = [], notices = [], listeners = new Map(), observers = [], opened = [];
  let currentSeed, snapshot, closed = false;
  const controller = {
    async open(seed) {
      currentSeed = seed; opened.push(seed); closed = false;
      if (seed.cardState) {snapshot = seed.cardState; seed.onCardState(snapshot); return true;}
      snapshot = {phase: 'loading', files: seed.bridge?.atts?.() || []};
      seed.onCardState(snapshot);
      const parsed = await window.soduWorkAPI.parseTaskText(seed.parseText, seed.model(), [], {instruction: seed.instruction});
      snapshot = {phase: 'draft', draft: parsed, proposal: parsed, files: snapshot.files};
      seed.onCardState(snapshot); return true;
    },
    capture: () => snapshot,
    active: () => closed ? null : {actionId: 'work.requirement.create'},
    close() {closed = true;},
    async refine(text, options) {
      const parsed = await window.soduWorkAPI.parseTaskText(text, options.model, [], {instruction: options.instruction});
      snapshot = {...snapshot, draft: parsed}; currentSeed.onCardState(snapshot); return true;
    },
  };
  controller.openTask = controller.open;
  const window = {
    document, crypto, Uint8Array, btoa, console, Date, Promise,
    localStorage: {getItem: key => durable.get(key) || null, setItem: (key, value) => durable.set(key, value), removeItem: key => durable.delete(key)},
    sessionStorage: {getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key)},
    MutationObserver: class {constructor(fn) {this.fn = fn; observers.push(this);} observe() {} disconnect() {}},
    addEventListener(type, fn) {listeners.set(type, fn);},
    petSay: message => notices.push(message),
    NativeChat: {sessionInfo: () => ({model: 'chosen-model'})},
    WorkEntrySheet: controller, WorkAutomationSheet: controller,
    soduWorkAPI: {taskStorageKey: () => 'owner'},
    SoduWorkMobileBridge: {async call(method, args) {
      calls.push({method, args});
      if (method === 'ready') return {identity: 'alice', scope: 'alice', taskId: '', ...info};
      if (method === 'workCardHistory') return {ok: true};
      if (method === 'workCardDraft') {if (draftFailure) throw draftFailure; return {ok: true};}
      if (call) return call(method, args);
      if (args.operation.startsWith('parse')) return {title: '模型整理标题', note: args.text};
      if (args.operation === 'createRequirement') return {id: args.body.id || args.body.taskId, title: args.body.title};
      if (args.operation === 'createAutomation') return {id: 'schedule-receipt', ...args.body};
      return {ok: true};
    }},
  };
  window.window = window; window.SoduWorkAPI = window.soduWorkAPI;
  vm.createContext(window);
  vm.runInContext(fs.readFileSync(path.join(client, 'components/panels/schedule-timing.js'), 'utf8'), window);
  vm.runInContext(source, window);
  return {window, calls, storage, durable, opened, notices,
    initialize: () => window.SoduWorkMobileBridge.call('ready'),
    seed: () => currentSeed,
    setSnapshot(value) {snapshot = value; currentSeed.onCardState(value);},
    mutate() {observers.forEach(observer => observer.fn());},
    restore() {document.documentElement.dataset.conversationReady = 'true'; observers.forEach(observer => observer.fn());},
    hide() {listeners.get('pagehide')?.();}};
}
test('accepted work input clears its chip before parsing settles and preserves later selections', async () => {
  let finish;
  const f = fixture({call: (_, args) => args.operation === 'parseRequirement'
    ? new Promise(resolve => {finish = resolve;}) : {ok: true}});
  await f.initialize();
  let selected = 'work.requirement.create';
  f.window.SoduWorkMobileComposerActions = {clear(id) {
    if (selected === id) selected = '';
  }};
  const pending = f.window.SoduWorkMobileWorkCards.open({id: selected, text: 'Keep this request'});
  await tick();
  assert.equal(selected, '');
  assert.equal(f.seed().text, 'Keep this request');
  selected = 'work.automation.create';
  finish({_parseError: 'Temporarily unavailable'});
  await pending;
  assert.equal(selected, 'work.automation.create');
  assert.equal(f.seed().text, 'Keep this request');
});

test('mobile timing adapter separates weekday from adjacent clock without rewriting work text', async () => {
  const f = fixture(); await f.initialize();
  for (const text of ['每周一09:00整理技术周报', '每周一9点整理技术周报', '每周一 09:00整理技术周报']) {
    const timing = f.window.ScheduleTiming.infer(text, {timeZone:'Asia/Shanghai'});
    assert.equal(timing.every, 'weekly'); assert.equal(timing.weekday, 1);
    assert.equal(timing.atHour, 9); assert.equal(timing.atMinute, 0);
    assert.equal(timing.timeZone, 'Asia/Shanghai');
  }
  const text = '每周一09:00整理技术周报；正文包含编号A109、09项记录、周一09号材料，原样保留。';
  await f.window.SoduWorkMobileWorkCards.open({id:'work.automation.create',text});
  assert.equal(f.calls.find(row=>row.args?.operation==='parseAutomation').args.text,text);
  assert.equal(JSON.parse([...f.storage.values()][0])[0].text,text);
  const unchanged = f.window.ScheduleTiming.infer('整理编号A109和09项记录、周一09号材料', {atHour:15,atMinute:42});
  assert.equal(unchanged.atHour,15); assert.equal(unchanged.atMinute,42);
});
test('inline requirement calls real parser, retains instruction, refines and never writes before confirmation', async () => {
  const f = fixture(); await f.initialize();
  const result = await f.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create',
    text: '建立招聘日报', parseText: '建立招聘日报\n参考材料完整保留'}, {model: 'selected-model'});
  assert.equal(result.draft, true);
  const parsed = f.calls.find(row => row.args?.operation === 'parseRequirement');
  assert.equal(parsed.args.text, '建立招聘日报\n参考材料完整保留');
  assert.equal(parsed.args.instruction, '建立招聘日报');
  assert.ok(parsed.args.cardId);
  assert.equal(f.calls.some(row => row.args?.operation === 'createRequirement'), false);
  await f.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '再补充来源'});
  assert.equal(f.opened.length, 1);
  assert.equal(f.calls.filter(row => row.args?.operation === 'parseRequirement').length, 2);
  assert.equal(typeof f.window.soduWorkAPI.saveWorkCard, 'undefined');
  assert.equal(typeof f.window.soduWorkAPI.reserveWorkConversation, 'undefined');
});
test('PC requirement submission uses Hub confirmed stable id and produces a real receipt', async () => {
  const f = fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '创建需求'});
  vm.runInContext(fs.readFileSync(path.join(client, 'core/requirements.js'), 'utf8'), f.window);
  vm.runInContext(fs.readFileSync(path.join(client, 'components/panels/panels-compose-submit.js'), 'utf8'), f.window);
  const id = crypto.randomUUID(), state = {id}, options = f.seed();
  const record = f.window.ComposeDraftSubmit.card({...options, atts: () => []});
  let receipt;
  await f.window.ComposeDraftSubmit.createRequirement({
    draft: {title: '已确认标题', check: ['验收标准'], who: {kind: 'me'}},
    options, state, card: record, btn: {}, box: {querySelectorAll: () => [], querySelector: () => null},
    current: () => true, done: (...args) => {receipt = args;}, note: '完整要求',
  });
  const write = f.calls.find(row => row.args?.operation === 'createRequirement');
  assert.equal(write.args.body.id, id); assert.equal(write.args.body.title, '已确认标题');
  assert.equal(receipt[0], id);
  assert.equal(record.phase, 'succeeded'); assert.equal(record.receipt.id, id);
  const saved = JSON.parse([...f.storage.values()][0]);
  assert.equal(saved[0].snapshot.receipt.id, id);
});
test('mismatched or failed receipt cannot become local success', async () => {
  const f = fixture({call: async (_method, args) => args.operation === 'createRequirement'
    ? {id: 'wrong-id'} : {title: '要求'}});
  await f.initialize(); await f.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '目标'});
  f.window.tasks.push({id: 'expected', title: '目标'});
  await assert.rejects(f.window.Store.persistTask('expected'), /回执编号不一致/);
  assert.notEqual(f.seed().cardState?.phase, 'succeeded');
});
test('automation uses separate parse/preflight/create operations and requires an actual id', async () => {
  const f = fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id: 'work.automation.create', text: '每周一上午9点汇总'});
  assert.ok(f.calls.some(row => row.args?.operation === 'parseAutomation'));
  await f.window.soduWorkAPI.preflightSchedule({title: '计划'});
  const receipt = await f.window.soduWorkAPI.createSchedule({title: '计划', enabled: false});
  assert.equal(receipt.id, 'schedule-receipt');
  assert.deepEqual(f.calls.filter(row => row.args?.operation?.endsWith('Automation')).map(row => row.args.operation),
    ['parseAutomation', 'preflightAutomation', 'createAutomation']);
});
test('restoration is scoped by ready identity/task and never invokes the parser again', async () => {
  const store = new Map(), first = fixture({storage: store, info: {taskId: 'task-a'}});
  await first.initialize(); await first.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '账号A草稿'});
  first.hide();
  const same = fixture({storage: store, info: {taskId: 'task-a'}});
  await same.initialize(); same.restore(); await tick();
  assert.equal(same.opened.length, 1);
  assert.equal(same.calls.some(row => row.args?.operation?.startsWith('parse')), false);
  const other = fixture({storage: store, info: {identity: 'bob', taskId: 'task-a'}});
  await other.initialize(); other.restore(); await tick();
  assert.equal(other.opened.length, 0);
  const task = fixture({storage: store, info: {taskId: 'task-b'}});
  await task.initialize(); task.restore(); await tick();
  assert.equal(task.opened.length, 0);
});
test('new draft key stays locked to its view and explicit clearNewDraft clears only that draft', async () => {
  const store = new Map(), f = fixture({storage: store});
  await f.initialize(); await f.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '新会话草稿'});
  const key = [...store.keys()][0];
  f.window.NativeChat.sessionInfo = () => ({ref: 'new-live-ref', sessionId: 'remote-task', model: ''});
  f.window.SoduWorkMobileWorkCards.capture();
  assert.equal([...store.keys()][0], key);
  store.set('unrelated-account', 'keep');
  const fresh = fixture({storage: store, info: {clearNewDraft: true}});
  await fresh.initialize(); fresh.restore(); await tick();
  assert.equal(fresh.opened.length, 0); assert.equal(store.has(key), false);
  assert.equal(store.get('unrelated-account'), 'keep');
});
test('restored attachments require a real resume receipt and byte upload', async () => {
  const f = fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '材料需求'});
  await f.window.soduWorkAPI.uploadAttachment('existing-task', {name: '材料.txt', data: new Uint8Array([65,66])});
  const requests = f.calls.filter(row => row.method === 'workForm').map(row => row.args);
  assert.equal(requests.at(-2).operation, 'resumeRequirement');
  assert.equal(requests.at(-1).operation, 'uploadRequirementAttachment');
  assert.equal(requests.at(-1).file.data, 'QUI=');
  await assert.rejects(f.window.soduWorkAPI.uploadAttachment('existing-task', {name: '缺少原件'}), /原件不可用/);
});
test('storage failure prevents confirmation writes and leaves the form visible', async () => {
  const f = fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '草稿'});
  f.window.sessionStorage.setItem = () => {throw Error('quota');};
  await assert.rejects(f.seed().onBeforeSubmit({phase: 'submitting', files: []}), /本机草稿无法保存/);
  assert.equal(f.calls.some(row => row.args?.operation === 'createRequirement'), false);
});
test('desktop form script dependencies evaluate in production order without missing globals', () => {
  const context = {document: {addEventListener() {}}, addEventListener() {}, console, Intl, Date, setTimeout, clearTimeout};
  context.window = context;
  context.PluginUIHost = {registerAction() {}};
  vm.createContext(context);
  for (const file of require('./build-shared-conversation.cjs').formScripts) {
    vm.runInContext(fs.readFileSync(path.join(client, file), 'utf8'), context, {filename: file});
  }
  assert.equal(typeof context.ComposeDraft.open, 'function');
  assert.equal(typeof context.WorkEntrySheet.openTask, 'function');
  assert.equal(typeof context.WorkAutomationSheet.open, 'function');
  assert.equal(typeof context.ChatWorkActions.route, 'function');
});
test('mobile LAN bridge provides cryptographic UUID before PC form controllers load', () => {
  const context = {crypto: {getRandomValues: bytes => crypto.webcrypto.getRandomValues(bytes)}, Uint8Array,
    URLSearchParams, location: {hash: '#channel=fixture', origin: 'http://192.168.1.2'}, addEventListener() {},
    parent: {}, setTimeout, clearTimeout};
  context.window = context;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'shared-conversation/bridge.js'), 'utf8'), context);
  const id = context.crypto.randomUUID();
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(id, context.crypto.randomUUID());
});

test('missing attachment metadata survives draft restore and blocks incomplete confirmation', async () => {
  const storage = new Map(), durable = new Map(), original = fixture({storage, durable});
  await original.initialize();
  await original.window.SoduWorkMobileWorkCards.open({id: 'work.requirement.create', text: '带附件'},
    {files: [{name: '完整材料.txt', size: 2, data: new Uint8Array([65,66])}]});
  original.hide();
  const restored = fixture({storage}); await restored.initialize(); restored.restore(); await tick();
  await assert.rejects(restored.seed().onBeforeSubmit({phase: 'submitting', files: []}), /重新添加原件/);
  const stored = JSON.parse([...storage.values()][0]);
  assert.equal(stored[0].missingFiles[0].name, '完整材料.txt');
  assert.equal(restored.calls.some(row => row.args?.operation === 'createRequirement'), false);
});

test('registered mobile form actions use the PC router in an existing task and never open native workAction modal', async () => {
  const f = fixture({info:{taskId:'existing-task'}}); await f.initialize();
  const actions = new Map();
  f.window.PluginUIHost = {
    registerAction(row) {actions.set(row.id,row); return () => actions.delete(row.id);},
    commandFromSelection(selected, text) {return {...selected,text};},
    captureBindingContext: value => value || {},
  };
  vm.runInContext(fs.readFileSync(path.join(client, 'components/panels/panels-chat-work-actions.js'),'utf8'), f.window);
  vm.runInContext(fs.readFileSync(path.join(root, 'shared-conversation/work-actions-adapter.js'),'utf8'), f.window);
  const selected = {id:'work.requirement.create'}, input = {value:'新需求',style:{},dispatchEvent(){},addEventListener(){},focus(){},isConnected:true};
  f.window.Event = class Event {};
  const result = await f.window.ChatWorkActions.route({
    text:'新需求',input,mention:{action:()=>selected,clearAction(){}},
  }, {model:()=> 'test-model'});
  assert.equal(result.accepted,true);
  assert.equal(f.calls.some(row=>['workAction','handoff'].includes(row.method)),false);
  assert.ok(f.calls.some(row=>row.args?.operation==='parseRequirement'));
  assert.equal(actions.has('work.plugin.debug'),false);
  assert.equal(actions.get('work.plugin.create').description,'对话生成插件草稿，检查内容后确认安装');
});

test('automation preserves the PC enable checkbox and creation action', async () => {
  const f = fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id: 'work.automation.create', text: '每天执行'});
  const enabled = {checked: true, disabled: false}, save = {textContent: '创建自动化'};
  f.seed().host.querySelectorAll = selector => selector === 'input[name="enabled"]' ? [enabled] : [save];
  f.mutate();
  assert.equal(enabled.checked, true); assert.equal(enabled.disabled, false);
  assert.equal(save.textContent, '创建自动化');
  f.seed().onCreated();
  const host = f.window.document.getElementById('mobileWorkCards').children[0];
  assert.match(host.children[0].textContent, /自动化已创建/);
});

test('a saved chat automation edits and pauses only its confirmed schedule', async () => {
  let receiptId = 'plan-a';
  const f = fixture({call: async (_method, args) => args.operation === 'updateAutomation'
    ? {id:receiptId, ...args.changes} : {ok:true}});
  await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.automation.create', text:'Daily summary'});
  const api = f.window.soduWorkAPI;
  await assert.rejects(api.updateSchedule('plan-a', {enabled:false}), /原自动化/);
  f.setSnapshot({phase:'succeeded', createdId:'plan-a', receipt:{id:'plan-a', enabled:true}});
  await assert.rejects(api.updateSchedule('plan-b', {enabled:false}), /原自动化/);
  assert.equal((await api.updateSchedule('plan-a', {title:'Daily digest'})).title, 'Daily digest');
  assert.equal((await api.updateSchedule('plan-a', {enabled:false})).enabled, false);
  const writes = f.calls.filter(row => row.args?.operation === 'updateAutomation');
  assert.deepEqual(writes.map(row => [row.args.id, row.args.changes]), [
    ['plan-a', {title:'Daily digest'}], ['plan-a', {enabled:false}],
  ]);
  assert.equal(f.calls.some(row => row.args?.operation === 'createAutomation'), false);
  receiptId = 'plan-b';
  await assert.rejects(api.updateSchedule('plan-a', {enabled:false}), /回执编号/);
});

test('native navigation receives only dirty/busy state for editable, submitting and saved cards', async () => {
  const f = fixture(); await f.initialize(); await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.find(row => row.method === 'workCardDraft').args)),
    {dirty:false,busy:false});
  await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'不能泄露的草稿正文'});
  await tick();
  const states = () => f.calls.filter(row=>row.method==='workCardDraft').map(row=>JSON.parse(JSON.stringify(row.args)));
  assert.deepEqual(states().at(-1),{dirty:true,busy:false});
  f.setSnapshot({phase:'submitting',files:[]}); await tick();
  assert.deepEqual(states().at(-1),{dirty:true,busy:true});
  f.setSnapshot({phase:'succeeded',receipt:{id:'real-receipt'},files:[]}); await tick();
  assert.deepEqual(states().at(-1),{dirty:false,busy:false});
  assert.ok(states().every(value=>Object.keys(value).sort().join(',')==='busy,dirty'));
  assert.equal(JSON.stringify(states()).includes('草稿正文'),false);
});

test('closing or restoring an unsaved inline card keeps native discard protection active', async () => {
  const storage = new Map(), f = fixture({storage});
  await f.initialize(); await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'未保存'});
  f.seed().onCardClose(); await tick();
  assert.equal(f.calls.filter(row=>row.method==='workCardDraft').at(-1).args.dirty,true);
  f.hide();
  const restored = fixture({storage}); await restored.initialize(); restored.restore(); await tick();
  assert.equal(restored.calls.filter(row=>row.method==='workCardDraft').at(-1).args.dirty,true);
});

test('navigation state bridge failure is reported without pretending the card was saved', async () => {
  const f = fixture({draftFailure:Error('offline')}); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'保留草稿'});
  await tick();
  assert.ok(f.notices.some(text=>text.includes('草稿保护状态') && text.includes('offline')));
  assert.equal(f.calls.some(row=>row.args?.operation==='createRequirement'),false);
  assert.equal(JSON.parse([...f.storage.values()][0])[0].snapshot.phase,'draft');
});

function actionAdapter(f, selected, desktopRoute) {
  let selection = selected, cleared = 0;
  f.window.Event = class Event {};
  f.window.dispatchEvent = () => {};
  f.window.PluginUIHost = {
    registerAction() {return () => {};},
    commandFromSelection: (value, text) => ({...value, id: value.actionId || value.id, text}),
  };
  f.window.ChatWorkActions = {route: desktopRoute || (() => {throw Error('ordinary text reached the form router');})};
  f.window.ChatPluginMention = {create: () => ({
    action: () => selection,
    clearAction() {cleared++; selection = null;},
    select(id) {selection = {actionId: id};},
  })};
  vm.runInContext(fs.readFileSync(path.join(root, 'shared-conversation/work-actions-adapter.js'), 'utf8'), f.window);
  const mention = f.window.ChatPluginMention.create({});
  return {mention, cleared: () => cleared, selection: () => selection};
}

test('ordinary text and attachments remain untouched while a requirement draft is open', async () => {
  const f = fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'未完成的需求'});
  const actions = actionAdapter(f, null), input = {value:'你好，解释一下当前结果'};
  const before = f.calls.length;
  const result = await f.window.ChatWorkActions.route({text:input.value,input,mention:actions.mention,
    attachments:{files(){throw Error('ordinary attachments must not be consumed by the form');}}}, {});
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {handled:false,accepted:false});
  assert.equal(input.value, '你好，解释一下当前结果');
  assert.equal(f.calls.length, before);
  assert.equal(f.opened.length, 1);
});

test('cancelling a requirement clears only its action and retains an explicitly resumable draft', async () => {
  const storage = new Map(), f = fixture({storage}); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'待确认需求'});
  const actions = actionAdapter(f, {actionId:'work.requirement.create'});
  f.seed().onCardClose({phase:'draft',draft:{title:'保留手改标题'},files:[]});
  assert.equal(actions.selection(), null); assert.equal(actions.cleared(), 1);
  const stored = JSON.parse([...storage.values()][0]);
  assert.equal(stored[0].closed, true);
  assert.equal(stored[0].snapshot.draft.title, '保留手改标题');
  assert.equal(f.calls.some(row=>row.args?.operation==='createRequirement'), false);
  f.hide();
  const restored = fixture({storage}); await restored.initialize(); restored.restore(); await tick();
  assert.equal(restored.opened.length, 0, 'cancelled cards must not reopen automatically');
  const card = restored.window.document.getElementById('mobileWorkCards').children[0];
  assert.equal(byClass(card, 'mobile-work-primary').textContent, '继续编辑本机草稿');
  byClass(card, 'mobile-work-primary').onclick(); await tick();
  assert.equal(restored.opened.length, 1);
  assert.equal(restored.seed().cardState.draft.title, '保留手改标题');
});

test('closing an old form preserves a newer different composer action and ignores late close callbacks', async () => {
  const f = fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'旧需求'});
  const oldSeed = f.seed(), actions = actionAdapter(f, {actionId:'work.automation.create'});
  oldSeed.onCardClose();
  assert.equal(actions.selection().actionId, 'work.automation.create');
  assert.equal(actions.cleared(), 0);
  await f.window.SoduWorkMobileWorkCards.open({id:'work.automation.create',text:'每天执行'});
  // Explicit submission consumes the selection before the form finishes parsing.
  assert.equal(actions.selection(), null);
  assert.equal(actions.cleared(), 1);
  oldSeed.onCardClose();
  assert.equal(actions.selection(), null);
  assert.equal(actions.cleared(), 1);
  f.seed().onCardClose();
  assert.equal(actions.selection(), null); assert.equal(actions.cleared(), 1);
});


test('saved work cards survive a new view and a closed page without another create or parse', async () => {
  const durable = new Map(), storage = new Map();
  const f = fixture({durable, storage}); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'Original request'});
  const id = f.seed().cardId;
  f.setSnapshot({phase:'succeeded', receipt:{id:'requirement-1',title:'Confirmed title'}, files:[]});
  f.hide();
  const fresh = fixture({durable, storage, info:{clearNewDraft:true}}); await fresh.initialize(); fresh.restore();
  assert.equal(fresh.opened.length,0);
  const entries = fresh.calls.filter(row=>row.method==='workCardHistory').at(-1).args.entries;
  assert.equal(entries[0].id,id); assert.equal(entries[0].saved,true);
  const reopened = fixture({durable, info:{workCardHistoryId:id}}); await reopened.initialize(); reopened.restore();
  assert.equal(reopened.calls.some(row=>row.args?.operation?.startsWith('parse')),false);
  assert.equal(reopened.calls.some(row=>row.args?.operation?.startsWith('create')),false);
  const cards = reopened.window.document.getElementById('mobileWorkCards');
  assert.equal(byClass(cards, 'mobile-work-prompt').textContent,'Original request');
  byClass(cards, 'mobile-work-primary').onclick(); await tick();
  assert.equal(reopened.calls.find(row=>row.args?.operation==='openRequirement').args.id,'requirement-1');
});

test('durable work history is isolated by account identity and preserves editable drafts', async () => {
  const durable = new Map();
  const f=fixture({durable}); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.automation.create',text:'Weekly report'});
  const id=f.seed().cardId; f.hide();
  const other=fixture({durable,info:{identity:'bob',workCardHistoryId:id}}); await other.initialize(); other.restore();
  assert.equal(other.opened.length,0);
  assert.equal(other.calls.find(row=>row.method==='workCardHistory').args.entries.length,0);
  const resumed=fixture({durable,info:{workCardHistoryId:id}}); await resumed.initialize(); resumed.restore(); await tick();
  assert.equal(resumed.seed().text,'Weekly report');
  assert.equal(resumed.calls.some(row=>row.args?.operation?.startsWith('parse')),false);
  assert.equal(resumed.seed().cardState.phase,'draft');
});

test('existing session-only receipts are migrated before new draft clearing', async () => {
  const storage=new Map(), durable=new Map();
  storage.set('soduwork-mobile-work-cards:'+JSON.stringify(['alice','new']),JSON.stringify([
    {id:'old-card',actionId:'work.requirement.create',text:'Legacy instruction',snapshot:{phase:'succeeded',receipt:{id:'old-task'}}}
  ]));
  const f=fixture({storage,durable,info:{clearNewDraft:true}});await f.initialize();
  assert.equal(f.calls.find(row=>row.method==='workCardHistory').args.entries[0].id,'old-card');
  assert.equal(storage.size,0);
});

test('persistent storage failure blocks confirmation and does not report a saved receipt', async () => {
  const f=fixture(); await f.initialize();
  await f.window.SoduWorkMobileWorkCards.open({id:'work.requirement.create',text:'Unconfirmed request'});
  f.window.localStorage.setItem=()=>{throw Error('quota');};
  await assert.rejects(f.seed().onBeforeSubmit({phase:'draft',files:[]}),/存储/);
  assert.equal(f.calls.some(row=>row.args?.operation==='createRequirement'),false);
});


test('saved receipt shows the canonical title and collapses source text without reparsing; failed navigation can retry', async () => {
  const storage = new Map(), durable = new Map(), original = fixture({storage, durable}); await original.initialize();
  const text = '<script>untrusted</script>' + 'Long request '.repeat(100).trim();
  await original.window.SoduWorkMobileWorkCards.open({id: 'work.automation.create', text});
  original.setSnapshot({phase: 'succeeded', receipt: {id: 'automation-1', title: 'Reviewed plan', every: 'hourly', atHour: 9, atMinute: 5, enabled: false}});
  original.hide();
  let attempts = 0;
  const restored = fixture({storage, durable, info: {workCardHistoryId: original.seed().cardId}, call: async (_, args) => {
    if (args.operation === 'openAutomation' && ++attempts === 1) throw Error('暂时无法打开，请重试');
    return {ok: true};
  }});
  await restored.initialize(); restored.restore(); await tick();
  const cards = restored.window.document.getElementById('mobileWorkCards');
  assert.equal(byClass(cards, 'mobile-work-title').textContent, 'Reviewed plan');
  assert.equal(byClass(cards, 'mobile-work-status').textContent, '已创建');
  assert.deepEqual(byClass(cards, 'mobile-work-facts').children.map(row => row.textContent), ['每小时第 5 分钟', '创建时已暂停']);
  assert.notEqual(byClass(cards, 'mobile-work-original').open, true);
  assert.equal(byClass(cards, 'mobile-work-prompt').textContent, text);
  const button = byClass(cards, 'mobile-work-primary');
  await button.onclick();
  assert.equal(byClass(cards, 'mobile-work-feedback').hidden, false);
  assert.match(byClass(cards, 'mobile-work-feedback').textContent, /重试/);
  assert.equal(button.disabled, false);
  await button.onclick();
  assert.equal(byClass(cards, 'mobile-work-feedback').hidden, true);
  assert.equal(attempts, 2);
  assert.equal(restored.calls.some(row => /^(create|parse)/.test(row.args?.operation || '')), false);
});


test('refreshing home leaves completed receipts in history and restores only unfinished drafts', async () => {
  const storage = new Map(), durable = new Map();
  storage.set('soduwork-mobile-work-cards:'+JSON.stringify(['alice','new']), JSON.stringify([
    {id:'done',actionId:'work.requirement.create',text:'Saved requirement',updatedAt:123,
      snapshot:{phase:'succeeded',receipt:{id:'requirement-1'}}},
    {id:'draft',actionId:'work.automation.create',text:'Unfinished plan',updatedAt:124,
      snapshot:{phase:'draft',draft:{title:'Keep me'}}}
  ]));
  const f = fixture({storage, durable}); await f.initialize(); f.restore(); await tick();
  assert.equal(f.seed().text, 'Unfinished plan');
  const entries = f.calls.find(row => row.method === 'workCardHistory').args.entries;
  assert.equal(entries.find(row => row.id === 'done').updatedAt, 123);
  assert.equal(entries.find(row => row.id === 'done').saved, true);
  const cards = f.window.document.getElementById('mobileWorkCards');
  assert.equal(JSON.stringify(cards).includes('Saved requirement'), false);
});
