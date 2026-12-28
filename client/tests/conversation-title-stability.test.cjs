'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const titles = require('../main/conversation/titles');
const { openReply } = require('../main/pi-session/open-reply');

const runPrompt = '【执行已有自动化的本轮工作】\n这条自动化已由 SoduWork 保存，现在是一次实际运行。\n\n' +
  '【已保存的工作说明】\n每日  热搜\n\n仅列出前十条\n\n自动化触发时间：2026-11-26 10:20:45（北京时间）';
const runTitle = '自动化 · 每日 热搜 · 2026-11-26 10:20';
const staleTitle = runPrompt.replace(/\s+/g, ' ').slice(0, 40);

test('only a complete automation dispatch recovers the Hub title and original time zone', () => {
  const { title, repairPersistedTitle } = require('../main/pi-session/session-helpers');
  const long = runPrompt.replace('每日  热搜', '🌏'.repeat(200)).replace('北京时间', 'UTC-04:00').replaceAll('\n', '\r\n');
  const expected = '自动化 · ' + '🌏'.repeat(175) + ' · 2026-11-26 10:20';
  assert.equal(title({ firstMessage: long }), expected);
  assert.equal(repairPersistedTitle(staleTitle, long), expected);
  assert.equal(repairPersistedTitle('Manual', runPrompt), 'Manual');
  for (const text of [runPrompt.split('自动化触发时间：')[0], runPrompt + '\nExplain this template', 'Example: ' + runPrompt]) {
    assert.equal(title({ firstMessage: text }), text.replace(/\s+/g, ' ').slice(0, 40));
  }
});

test('Pi automation keeps the scheduled title after closing the session, rescanning and reopening', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-run-title-'));
  const app = { getPath: () => root };
  const f = await require('../e2e/fixtures/resumed-pi.cjs').create(root, { agentDir: path.join(root, 'pi-agent') });
  t.after(async () => { await f.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await f.open({ resumePath: undefined, sessionTitle: runTitle });
  assert.equal((await f.handle.send(runPrompt, [], { source: 'automation' })).ok, true);
  assert.equal(f.handle.historyRow().title, runTitle);
  const id = f.handle.sessionId, resumePath = f.handle.resumeLocation();
  f.handle.close();
  const inventory = await require('../main/pi-session/session').history(app, 10);
  assert.equal(inventory.chats.find(item => item.id === id)?.title, runTitle);
  await f.open({ resumePath, sessionTitle: staleTitle });
  assert.equal(openReply(app, f.handle).title, runTitle);
  assert.equal(f.handle.snapshot().messages[0].text, runPrompt);
  titles.save(app, id, 'Custom name');
  assert.equal(openReply(app, f.handle).title, 'Custom name');
});

test('legacy SQLite automation titles recover on first paint without opening an archive or changing a rename', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-run-history-'));
  const app = { getPath: () => root }, event = { sender: new EventEmitter() };
  const store = require('../main/conversation/replica-store.cjs').createWorker(path.join(root, 'history.sqlite'));
  t.after(async () => { event.sender.emit('destroyed'); await store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const messages = [{ role: 'user', text: runPrompt }, { role: 'assistant', text: 'Done' }];
  const reads = [];
  const reader = require('../main/conversation/desktop-history-reader.cjs').create({ app, store, session: {}, trusted: () => true,
    native: { read: async ({ row }) => { reads.push(row.id); return { snapshot: { messages } }; } } });
  for (const id of ['snapshot', 'transcript']) {
    const [row] = await store.register([{ id, adapterId: 'pi', title: staleTitle }]);
    const guard = { expectedRevision: row.replicaRevision, expectedCatalogRevision: row.revision, expectedTransferId: '' };
    if (id === 'snapshot') await store.saveDeviceHistory(id, { snapshot: { messages, tools: [] }, coverage: { complete: true } }, guard);
    else await store.saveConversationTranscript(id, messages, guard);
  }
  assert.deepEqual((await reader.list(event, {})).chats.map(row => row.title), [runTitle, runTitle]);
  for (const id of ['snapshot', 'transcript', 'snapshot']) assert.equal((await reader.request(event, id)).title, runTitle);
  titles.save(app, 'snapshot', 'Custom name');
  assert.equal((await reader.list(event, {})).chats.find(item => item.id === 'snapshot').title, 'Custom name');
  assert.equal((await reader.request(event, 'snapshot')).title, 'Custom name');
  assert.equal((await store.get('snapshot')).title, staleTitle, 'reading a title must not rewrite the catalog');
  await store.register([{ id: 'archive', adapterId: 'pi', title: staleTitle, count: 2 }]);
  await reader.list(event, {});
  assert.deepEqual(reads, [], 'listing must not open archives');
  assert.equal((await reader.request(event, 'archive')).title, runTitle);
  assert.deepEqual(reads, ['archive']);
});

test('assigned requirements replace empty automatic titles before send, after binding and on reopen', { timeout:30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-assigned-title-'));
  const f = await require('../e2e/fixtures/resumed-pi.cjs').create(root);
  t.after(async () => { await f.close(); fs.rmSync(root,{recursive:true,force:true}); });
  const app = {getPath:()=>root};
  await f.open({resumePath:undefined, sessionTitle:'未命名对话', taskRef:'assigned', taskTitle:'Assigned report'});
  assert.equal(openReply(app,f.handle).title,'Assigned report');
  assert.equal((await f.handle.send('Produce the report',[],{internal:true})).ok,true);
  assert.equal(f.handle.historyRow().title,'Assigned report');
  const resumePath = f.handle.resumeLocation();
  f.handle.close();
  await f.open({resumePath, sessionTitle:'未命名对话'});
  assert.notEqual(f.handle.historyRow().title,'未命名对话');
  f.handle.close();
  await f.open({resumePath:undefined, sessionTitle:'未命名对话'});
  assert.equal(f.handle.historyRow(),null,'unused drafts do not create placeholder sidebar rows');
  await f.handle.bindTask('later-assigned','Transferred report');
  assert.equal(openReply(app,f.handle).title,'Transferred report');
  titles.save(app,f.handle.sessionId,'My chosen name');
  await f.handle.bindTask('another-task','Another task');
  assert.equal(openReply(app,f.handle).title,'My chosen name');
  f.handle.close();
  await f.open({sessionTitle:'未命名对话',taskRef:'assigned',taskTitle:'Assigned report'});
  assert.equal(f.handle.historyRow().title,'Create an isolated report','existing conversation keeps its first subject');
});

test('a real long Pi archive keeps its first title across bounded reopen, follow-up and a saved rename', { timeout:30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-title-stability-'));
  const f = await require('../e2e/fixtures/resumed-pi.cjs').create(root);
  t.after(async () => { await f.close(); fs.rmSync(root,{recursive:true,force:true}); });
  const archive = f.sdk.SessionManager.open(f.resumePath);
  for (let index=0; index<260; index++) archive.appendMessage({role:'user',content:'Later request '+index,timestamp:2000+index});
  const originalBytes = fs.readFileSync(f.resumePath,'utf8');
  const app = {getPath:()=>root};
  await f.open();
  assert.equal(f.handle.historyRow().title,'Create an isolated report');
  assert.ok(f.handle.snapshot().messages.length<=240,'title recovery must not replay the complete transcript');
  assert.equal(openReply(app,f.handle).title,'Create an isolated report');
  assert.equal(fs.readFileSync(f.resumePath,'utf8').startsWith(originalBytes),true,'opening cannot rewrite old transcript bytes');
  assert.equal((await f.handle.send('A different subject in a follow-up',[],{internal:true})).ok,true);
  assert.equal(f.handle.historyRow().title,'Create an isolated report');
  const saved = titles.save(app,f.handle.sessionId,'My stable project name');
  assert.equal(openReply(app,f.handle).title,saved.title);
  f.handle.close(); await f.open();
  assert.equal(f.handle.historyRow().title,'Create an isolated report');
  assert.equal(openReply(app,f.handle).title,saved.title,'explicit name survives another real archive reopen');
});

function sidebarFixture() {
  let owner='owner-a';const events=new Map();
  const box = {children:[],scrollTop:0,classList:{toggle(){}},querySelectorAll:()=>[]};
  const saved = {ok:true,id:'outside-recent',title:'My project',customTitle:'My project',titleUpdatedAt:30};
  const window = {SoduWorkAPI:{taskStorageKey:()=>owner},
    addEventListener(name,fn){events.set(name,fn);},
    soduWorkAPI:{conversationSession:{renameHistory:async()=>saved}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../components/workspace/workspace-chat-list.js'),'utf8'),{window});
  const ctx = {chatNames:new Map(),chatItems:[],incomingOpened:new Map(),activeChatId:'',MAX_CHAT_ITEMS:50,
    mount(){},root:{querySelector:()=>box,querySelectorAll:()=>[]},pinnedChats:box,chats:box,_empty(){},
    sidebarProjects:{pins:()=>new Set(),remember(){},partition:()=>({pinned:[],recent:[],projects:[]})},renderChats(){}};
  return {ctx,window,api:window.WorkspaceChatList.create(ctx),
    switchOwner(next){owner=next;events.get('soduwork-data-scope-changed')?.();}};
}

test('renaming an open conversation outside the recent list defeats a late automatic history response', async () => {
  const f=sidebarFixture();
  await f.api.renameChat('outside-recent','My project');
  assert.equal(f.api.rememberChatName({id:'outside-recent',title:'Old automatic title'}).title,'My project');
  assert.equal(f.api.rememberChatName({id:'outside-recent',title:'Old saved name',customTitle:'Old saved name',titleUpdatedAt:20}).title,'My project');
  assert.equal(f.api.rememberChatName({id:'outside-recent',title:'Newer name',customTitle:'Newer name',titleUpdatedAt:40}).title,'Newer name');
});

test('an older rename reply cannot overwrite the newer saved header or sidebar name', async () => {
  const f=sidebarFixture(), replies=[], painted=[];
  f.window.soduWorkAPI.conversationSession.renameHistory=()=>new Promise(resolve=>replies.push(resolve));
  f.window.ChatChrome={rename:(id,title)=>painted.push(title)};
  const old=f.api.renameChat('outside-recent','Old explicit name');
  const latest=f.api.renameChat('outside-recent','New explicit name');
  replies[1]({ok:true,title:'New explicit name',customTitle:'New explicit name',titleUpdatedAt:40});await latest;
  replies[0]({ok:true,title:'Old explicit name',customTitle:'Old explicit name',titleUpdatedAt:30});await old;
  assert.equal(f.api.rememberChatName({id:'outside-recent',title:'automatic'}).title,'New explicit name');
  assert.equal(painted.at(-1),'New explicit name');
});

test('a draft rename updates the open chat header without adding a recent conversation', () => {
  const f = sidebarFixture(), painted = [];
  f.window.ChatChrome = { rename: (id, title) => painted.push([id, title]) };
  const draftTitle = { id: 'draft', title: 'My draft', customTitle: 'My draft', titleUpdatedAt: 1 };
  f.api.updateChatState({ kind: 'renamed', sessionId: 'draft', presence: null, draftTitle });
  assert.deepEqual(painted, [['draft', 'My draft']]);
  assert.deepEqual(f.ctx.chatItems, []);
});

test('a rename reply from the previous account cannot repopulate the current title cache or header', async () => {
  const f=sidebarFixture(),painted=[];let resolve;
  f.window.soduWorkAPI.conversationSession.renameHistory=()=>new Promise(done=>{resolve=done;});
  f.window.ChatChrome={rename:(id,title)=>painted.push(title)};
  const pending=f.api.renameChat('outside-recent','Private previous account title');
  f.switchOwner('owner-b');
  resolve({ok:true,title:'Private previous account title',customTitle:'Private previous account title',titleUpdatedAt:40});
  await pending;
  assert.equal(f.ctx.chatNames.size,0);
  assert.equal(painted.length,0);
});

test('fresh open retains the compact initial header title and later turns never replace an explicit name', async () => {
  const window = {}, failures = [];
  const request = 'Please build this carefully specified site. '.repeat(5);
  const ctx = {window,global:window,Promise,_viewEpoch:1,_sessionOptions:{},_draftKey:'new',_pending:request,
    _collabTasks:new Map(),_awaitBounded:promise=>promise,_isEmptyStalledSnapshot:()=>false,
    _rememberConversationSnapshot(){},_paintBar(){},_render(){},_pullOuts(){},refreshHistory(){},
    _fail:(...args)=>failures.push(args),
    _api:()=>({open:async()=>({ok:true,ref:'fresh-ref',sessionId:'fresh-id',title:'',snapshot:{messages:[]}}),onEvent:()=>()=>{}})};
  ctx.ctx=ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/panels/panels-chat-chrome.js'),'utf8'),ctx);
  ctx.ChatChrome=window.ChatChrome;
  vm.runInContext(require('./renderer-source.cjs').factoryFunction('chat-session-controller.js','ChatSessionController','_ensureOnce'),ctx);
  ctx.ChatChrome.begin(request);
  assert.equal(await ctx._ensureOnce(undefined,1),true,JSON.stringify(failures));
  assert.equal(ctx.ChatChrome.sessionTitle,request.trim().slice(0,40));
  ctx.ChatChrome.begin('A later unrelated request');
  assert.equal(ctx.ChatChrome.sessionTitle,request.trim().slice(0,40));
  ctx.ChatChrome.rename('fresh-id','User chosen project name');
  ctx.ChatChrome.begin('Another follow-up');
  assert.equal(ctx.ChatChrome.sessionTitle,'User chosen project name');
  ctx.ChatChrome.reset();ctx.ChatChrome.resume('Other conversation');ctx.ChatChrome.identify('other-id');
  ctx.ChatChrome.rename('fresh-id','Late rename from previous conversation');
  assert.equal(ctx.ChatChrome.sessionTitle,'Other conversation');
});

test('original naming skips internal controls, strips runtime envelopes and never visits later receipts', () => {
  const history = require('../main/pi-session/history-state');
  const connector = require('../main/pi-session/connector-context.cjs');
  const continuation = require('../main/pi-session/output-continuation');
  const user = text => ({type:'message',message:{role:'user',content:[{type:'text',text}]}});
  const later = {type:'message',get message(){throw Error('later receipt must not be read');}};
  const entries = [{type:'session_info',name:'Later generated name'},
    user(continuation.MARKER+'\nInternal resume'),user(connector.augment('Original visible request','Internal guide')),later];
  assert.equal(history.originalMessageTitle(entries,[]),'Original visible request');
  assert.equal(history.originalMessageTitle([], [{role:'user',content:'Fallback first request'},later]),'Fallback first request');
  assert.equal(history.originalMessageTitle([],[]),'');
});


test('automatic runtime placeholders recover only from visible user context and preserve meaningful names', () => {
  const { resolve } = require('../main/conversation/automatic-title');
  const connector = require('../main/pi-session/connector-context.cjs');
  const messages = [{role:'assistant',text:'Ignore assistant title'},
    {role:'user',text:connector.augment('Original user request','Private connector details')},
    {role:'user',text:'Later follow-up'}];
  for (const value of ['', 'OpenCode 工作会话', 'Qwen Code 工作会话', '未命名对话'])
    assert.equal(resolve(value, {messages}), 'Original user request');
  for (const value of ['OpenCode 工作会话设计', 'Original custom topic', '需求：制作网页'])
    assert.equal(resolve(value, {messages}), value);
  assert.equal(resolve('OpenCode 工作会话', {messages:[]}), '');
});
