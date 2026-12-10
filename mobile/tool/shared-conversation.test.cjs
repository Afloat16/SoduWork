'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const http = require('node:http');
const source = path.resolve(__dirname, '../shared-conversation');

function fixture(call = async () => ({}), workflows = false, Clock = Date) {
  const listeners = new Set(), events = new Map(), visibility = new Map();
  const timers = new Set(), window = {
    SoduWorkMobileBridge: {
      call: (method, args) => method === 'workflowPoll' && !workflows ? Promise.resolve({ok: true, workflow: false, taskId: args.taskId}) : call(method, args),
      listen(fn) {listeners.add(fn); return () => listeners.delete(fn);},
    },
    addEventListener: (name, fn) => events.set(name, fn),
    removeEventListener: name => events.delete(name),
    SoduWorkRunnerMessages: require('../../client/main/agent-runtime/runner-messages'),
  };
  const document = {querySelector: () => null, visibilityState: 'visible', addEventListener: (name, fn) => visibility.set(name, fn), removeEventListener: name => visibility.delete(name)};
  window.document = document;
  const sandbox = {document, window, crypto, Uint8Array, btoa, Map, Set, Date: Clock,
    setTimeout(fn, delay) {const timer = {fn, delay}; timers.add(timer); return timer;},
    clearTimeout(timer) {timers.delete(timer);}};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(source, '../../client/components/panels/panels-plugin-builder-entry.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(source, '../../client/components/panels/chat-output-links.js'), 'utf8'), sandbox);
  for (const file of ['snapshot.js', 'selection-adapter.js', 'workflow-adapter.js', 'session-adapter.js', 'output-adapter.js']) vm.runInContext(fs.readFileSync(path.join(source, file), 'utf8'), sandbox);
  return {window, timers, api: window.soduWorkAPI.conversationSession,
    hostEvent: (event, data = {}) => {for (const fn of listeners) fn({event, ...data});},
    visibility: value => {document.visibilityState = value; visibility.get('visibilitychange')?.();},
    online: () => events.get('online')?.()};
}
const catalog = {targets: {targets: [{type: 'agent', remote: true, online: true, agentId: 'opencode', name: 'OpenCode', modelPick: true}]}, models: {usable: [{name: 'test-model', label: '测试模型'}]}};

test('pending catalog plugin selection blocks premature new session creation', async () => {
  const calls = [];
  const f = fixture(async method => { calls.push(method); return catalog; });
  f.window.SoduWorkMobileInitialPluginPending = true;
  const result = await f.api.open({adapterId:'opencode'});
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
});

test('unchanged idle polls keep the rendered snapshot while real history and access changes publish', async () => {
  let text = 'Existing reply', allowed = true;
  const f = fixture(async method => method === 'catalog' ? catalog :
    {ok:true, status:'completed', last:1, canSend:allowed, items:[{seq:1,kind:'user',text}]});
  const seen = [];
  f.api.onEvent(event => seen.push(event));
  await f.api.open({chatId:'stable-view'});
  const count = seen.length;
  const tick = async () => {
    [...f.timers][0].fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  await tick(); await tick();
  assert.equal(seen.length, count, 'unchanged polls must not repaint settled content');
  text = 'Updated reply'; await tick();
  assert.equal(seen.length, count + 1);
  assert.equal(seen.at(-1).snapshot.messages[0].text, text);
  allowed = false; await tick();
  assert.equal(seen.length, count + 2);
  assert.equal(seen.at(-1).snapshot.mobileAccess.canSend, false);
  f.window.SoduWorkMobileSession.dispose();
});

test('mobile checks Runner capabilities and ignores obsolete manual skill selections on creation and continuation', async () => {
  const calls = [], data = {targets:{targets:[{type:'agent',remote:true,online:true,agentId:'pi',runnerId:'pc',runnerKind:'work-computer'}]},models:{usable:[]}};
  const skills = ['browser-use','computer-use','office','missing'].map(name=>({name,runtimeAvailable:true,downloadable:true,enabled:false}));
  const f = fixture(async(method,args)=>{
    calls.push({method,args});
    if(method==='catalog') return data;
    if(method==='skills') return {skills,runners:[{runnerId:'pc',online:true,skillsKnown:true,skills:['browser-use','computer-use','office'],available:['browser','office']}]};
    if(method==='send') return {ok:true,taskId:'skill-task'};
    if(method==='poll') return {ok:true,status:'completed',engine:'pi',runnerId:'pc',last:0,items:[]};
    return {ok:true};
  });
  const result = await f.api.capabilities({adapterId:'pi'});
  assert.deepEqual(Array.from(result.skills,item=>[item.name,item.selectable]),[
    ['browser-use',true],['computer-use',false],['office',true],['missing',false]]);
  // Older callers may still pass the retired per-turn field.
  const opened=await f.api.open({adapterId:'pi'});
  assert.equal((await f.api.send(opened.ref,'skill check',[],{skills:['browser-use']})).ok,true);
  const sent=calls.find(row=>row.method==='send').args;
  assert.equal(sent.targetRunnerId,'pc');
  assert.equal('skills' in sent,false);
  f.window.NativeChat={sessionInfo:()=>({ref:opened.ref})};
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await f.api.capabilities()).skills.find(item=>item.name==='office').selectable,true);
  assert.equal((await f.api.send(opened.ref,'write a document',[],{skills:['office']})).ok,true);
  const continued=calls.find(row=>row.method==='say').args;
  assert.equal(continued.taskId,'skill-task');
  assert.equal('skills' in continued,false);
  assert.equal(calls.filter(row=>row.method==='send').length,1);
  f.window.SoduWorkMobileSession.dispose();
});

test('Hub availability never enables skills on an offline, unknown or different Runner', async () => {
  let runner={runnerId:'cloud',online:true,skillsKnown:true,skills:['browser-use'],available:['browser']};
  const f=fixture(async method=>method==='catalog'?catalog:{skills:[{name:'browser-use',runtimeAvailable:true,downloadable:true}],runners:[runner]});
  f.window.SoduWorkMobileSession.setDraftTarget({runnerId:'pc',runnerKind:'work-computer'});
  assert.equal((await f.api.capabilities()).skills[0].selectable,false);
  runner={...runner,runnerId:'pc',online:false};
  assert.equal((await f.api.capabilities()).skills[0].selectable,false);
  runner={...runner,online:true,skillsKnown:false};
  assert.equal((await f.api.capabilities()).skills[0].selectable,false);
  runner={...runner,skillsKnown:true,available:[]};
  assert.equal((await f.api.capabilities()).skills[0].selectable,false);
  f.window.SoduWorkMobileSession.dispose();
});

test('a late skill catalog cannot enable the previous execution location', async () => {
  let finish;
  const f=fixture(async method=>method==='catalog'?catalog:new Promise(resolve=>{finish=resolve;}));
  f.window.SoduWorkMobileSession.setDraftTarget({runnerId:'pc',runnerKind:'work-computer'});
  const pending=f.api.capabilities();
  await new Promise(resolve=>setImmediate(resolve));
  f.window.SoduWorkMobileSession.setDraftTarget({runnerId:'cloud',runnerKind:'cloud'});
  finish({skills:[],runners:[]});
  assert.equal((await pending).ok,false);
  f.window.SoduWorkMobileSession.dispose();
});

test('historical PC conversation retains its plugin catalog and sends plugins to the same task', async () => {
  const calls=[], plugin={pluginId:'desktop:pc:checksum:local:plugin-builder',personal:true,installed:true};
  const f=fixture(async(method,args)=>{
    calls.push({method,args});
    if(method==='catalog') return {targets:{targets:[{type:'agent',remote:true,online:true,agentId:'pi',runnerId:'pc',runnerKind:'work-computer'}]},models:{usable:[]}};
    if(method==='poll') return {ok:true,engine:'pi',runnerId:'pc',status:'completed',last:1,items:[{seq:1,kind:'user',text:'原会话'}]};
    if(method==='plugins') return {items:[plugin]};
    if(method==='say') return {ok:true,messageId:args.messageId,delivery:'accepted'};
    return {ok:true};
  });
  const opened=await f.api.open({chatId:'existing-task'});
  f.window.NativeChat={sessionInfo:()=>({ref:opened.ref})};
  assert.equal((await f.window.SoduWorkAPI.pluginCatalog()).items[0].pluginId,plugin.pluginId);
  assert.equal(calls.find(row=>row.method==='plugins').args.targetRunnerId,'pc');
  assert.equal((await f.api.send(opened.ref,'制作插件：按上述方法',[],{plugins:[plugin]})).ok,true);
  const sent=calls.find(row=>row.method==='say');
  assert.equal(sent.args.taskId,'existing-task');assert.equal(sent.args.plugins[0].pluginId,plugin.pluginId);
  assert.ok(!calls.some(row=>['send','desktopPluginSend','desktopPluginCreated','workflowStart'].includes(row.method)));
  f.window.SoduWorkMobileSession.dispose();
});

test('native background cancels polling; event storms wait for foreground and do not submit work', async () => {
  let reads = 0, finish;
  const f = fixture(async method => {
    assert.equal(method, 'poll'); reads++;
    if (reads === 2) return new Promise(resolve => {finish = resolve;});
    return {ok: true, status: 'running', last: 0, items: []};
  });
  const opened = await f.api.open({chatId: 'existing'});
  [...f.timers][0].fn();
  f.hostEvent('visibility', {visible: false});
  for (let i = 0; i < 1000; i++) f.hostEvent('refresh-history');
  finish({ok: true, status: 'running', last: 1, items: [{seq: 1, kind: 'say', text: 'background result'}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2); assert.equal(f.timers.size, 0);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages[0].blocks[0].text, 'background result');
  f.hostEvent('visibility', {visible: true});
  assert.equal(f.timers.size, 1); assert.equal([...f.timers][0].delay, 100);
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 3);
  f.window.SoduWorkMobileSession.dispose();
});

test('history invalidations coalesce and a notification during a slow read is not lost', async () => {
  const cursors = []; let finishOld;
  const f = fixture(async (method, args) => {
    assert.equal(method, 'poll');
    cursors.push(args.since);
    if (cursors.length === 2) return new Promise(resolve => {finishOld = resolve;});
    const seq = cursors.length === 1 ? 1 : 2;
    return {ok: true, status: 'completed', last: seq, items: [{seq, kind: 'user', text: seq === 1 ? 'old' : 'latest'}]};
  });
  const opened = await f.api.open({chatId: 'existing'});
  assert.equal([...f.timers][0].delay, 10000);
  for (let i = 0; i < 100; i++) f.hostEvent('refresh-history');
  assert.equal(cursors.length, 1); assert.equal(f.timers.size, 1);
  assert.equal([...f.timers][0].delay, 100);
  [...f.timers][0].fn();
  for (let i = 0; i < 100; i++) f.hostEvent('refresh-history');
  assert.equal(cursors.length, 2); assert.equal(f.timers.size, 0);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages[0].text, 'old');
  finishOld({ok: true, status: 'completed', last: 1, items: []});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.timers.size, 1); assert.equal([...f.timers][0].delay, 100);
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cursors, [0, 1, 1]);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages.at(-1).text, 'latest');
  assert.equal(f.timers.size, 1); assert.equal([...f.timers][0].delay, 10000);
  f.window.SoduWorkMobileSession.dispose();
  f.hostEvent('refresh-history'); f.online(); f.visibility('visible');
  assert.equal(f.timers.size, 0);
});

test('completed PC history keeps identical follow-up turns after a failed read and recovery', async () => {
  let reads = 0;
  const cursors = [];
  const items = [
    {seq: 1, kind: 'user', text: 'Remember PC-1109'},
    {seq: 2, kind: 'say', text: 'PC-OK'},
    {seq: 3, kind: 'user', text: 'What was the identifier?'},
    {seq: 4, kind: 'say', text: 'PC-1109'},
    {seq: 5, kind: 'user', text: 'What was the identifier?'},
    {seq: 6, kind: 'say', text: 'PC-1109'},
  ];
  const f = fixture(async (method, args) => {
    assert.equal(method, 'poll'); cursors.push(args.since);
    if (++reads === 2) throw Error('History temporarily unavailable');
    const last = reads === 1 ? 4 : 6;
    return {ok: true, status: 'done', last, seq: last,
      items: items.filter(item => item.seq > args.since && item.seq <= last)};
  });
  const opened = await f.api.open({chatId: 'existing-pc', adapterId: 'pi'});
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.equal([...f.timers][0].delay, 5000);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages.length, 4);
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  const snapshot = (await f.api.snapshot(opened.ref)).snapshot;
  assert.equal(snapshot.messages.length, 6);
  assert.equal(snapshot.messages.filter(row => row.role === 'assistant' && row.blocks[0].text === 'PC-1109').length, 2);
  assert.equal(new Set(snapshot.messages.filter(row => row.role === 'user').map(row => row.taskOutputKey)).size, 3);
  assert.deepEqual(cursors, [0, 4, 4]);
  assert.equal([...f.timers][0].delay, 10000);
  f.window.SoduWorkMobileSession.dispose();
});

test('a send accepted during an older history request schedules a fresh read without resending', async () => {
  let reads = 0, sends = 0, finishOld;
  const f = fixture(async method => {
    if (method === 'say') {sends++; return {ok: true};}
    assert.equal(method, 'poll');
    reads++;
    if (reads === 2) return new Promise(resolve => {finishOld = resolve;});
    return {ok: true, status: 'completed', last: reads === 1 ? 0 : 1,
      items: reads === 1 ? [] : [{seq: 1, kind: 'user', text: 'follow-up'}]};
  });
  const opened = await f.api.open({chatId: 'existing'});
  const events = []; f.api.onEvent(event => events.push(event));
  [...f.timers][0].fn();
  assert.equal((await f.api.send(opened.ref, 'follow-up', [])).ok, true);
  finishOld({ok: true, status: 'completed', last: 0, items: []});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal([...f.timers][0].delay, 100);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.status, 'streaming');
  assert.equal(events.some(event => event.kind === 'settled'), false);
  assert.equal((await f.api.send(opened.ref, 'second turn too soon', [])).ok, false);
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 3); assert.equal(sends, 1);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages[0].text, 'follow-up');
  f.window.SoduWorkMobileSession.dispose();
});

test('foreground and network recovery refresh retained history, and closing drops queued updates', async () => {
  let finishRead, reads = 0;
  const f = fixture(async () => {
    if (++reads > 1) return new Promise(resolve => {finishRead = resolve;});
    return {ok: true, status: 'completed', last: 1, items: [{seq: 1, kind: 'user', text: 'saved'}]};
  });
  const opened = await f.api.open({chatId: 'existing'});
  // Background views now suspend reads rather than retaining the idle timer.
  f.visibility('hidden'); assert.equal(f.timers.size, 0);
  f.visibility('visible'); f.online();
  assert.equal(f.timers.size, 1); assert.equal([...f.timers][0].delay, 100);
  [...f.timers][0].fn(); f.hostEvent('refresh-history');
  f.api.release(opened.ref);
  finishRead({ok: true, status: 'completed', last: 2, items: [{seq: 2, kind: 'user', text: 'late'}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.timers.size, 0); assert.equal(reads, 2);
  f.window.SoduWorkMobileSession.dispose();
});

test('a late-filled history gap is repaired without dropping the suffix or reopening', async () => {
  const cursors = [];
  const f = fixture(async (_method, args) => {
    cursors.push(args.since);
    return cursors.length === 1 ? {ok: true, status: 'completed', seq: 3, last: 3, persistedThrough: 1,
      historyGap: {expectedSeq: 2, nextAvailableSeq: 3, observedThrough: 3},
      items: [1, 3].map(seq => ({seq, kind: 'user', text: 'message ' + seq}))} :
      {ok: true, status: 'completed', seq: 3, last: 3, persistedThrough: 3, historyGap: null,
        items: [2, 3].map(seq => ({seq, kind: 'user', text: 'message ' + seq}))};
  });
  const opened = await f.api.open({chatId: 'gap'});
  assert.equal(opened.snapshot.messages.length, 2);
  assert.equal([...f.timers][0].delay, 25);
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cursors, [0, 1]);
  assert.deepEqual(Array.from((await f.api.snapshot(opened.ref)).snapshot.messages, row => row.text), ['message 1', 'message 2', 'message 3']);
  assert.equal([...f.timers][0].delay, 10000);
  f.window.SoduWorkMobileSession.dispose();
});

test('permanent gaps retain the suffix and retry slowly instead of looping over old pages', async () => {
  const cursors = [];
  const f = fixture(async (_method, args) => {
    cursors.push(args.since);
    return {ok: true, status: 'completed', seq: 1000, last: args.since >= 400 ? 1000 : 400,
      hasMore: args.since < 400, persistedThrough: 1,
      historyGap: {expectedSeq: 2, nextAvailableSeq: 400, observedThrough: 1000},
      items: args.since >= 1000 ? [] : [{seq: args.since >= 400 ? 1000 : 400, kind: 'user', text: 'suffix'}]};
  });
  const opened = await f.api.open({chatId: 'permanent-gap'});
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cursors, [0, 400, 1]);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages.length, 2);
  assert.equal([...f.timers][0].delay, 100);
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(cursors.at(-1), 1000, 'tail polling remains available while repair is pending');
  assert.ok([...f.timers][0].delay > 4500);
  f.window.SoduWorkMobileSession.dispose();
});

test('gap repair drains all newly persisted missing pages before returning to the newest cursor', async () => {
  const cursors = [];
  let now = Date.now(); class Clock extends Date {static now() {return now;}}
  const f = fixture(async (_method, args) => {
    cursors.push(args.since);
    if (cursors.length === 1) return {ok: true, status: 'completed', seq: 900, last: 900, persistedThrough: 1,
      historyGap: {expectedSeq: 2}, items: [{seq: 900, kind: 'user', text: 'newest'}]};
    const last = Math.min(900, args.since + 400);
    return {ok: true, status: 'completed', seq: 900, last, persistedThrough: 900, hasMore: last < 900,
      items: args.since >= 900 ? [] : [{seq: last, kind: 'user', text: last === 900 ? 'newest' : 'repaired ' + last}]};
  }, false, Clock);
  const opened = await f.api.open({chatId: 'long-gap'});
  for (let i = 0; i < 5; i++) {const timer = [...f.timers][0]; now += timer.delay; timer.fn(); await new Promise(resolve => setImmediate(resolve));}
  assert.deepEqual(cursors, [0, 1, 900, 401, 900, 801]);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages.length, 3);
  assert.equal([...f.timers][0].delay, 10000);
  f.window.SoduWorkMobileSession.dispose();
});

test('a permanent first hole cannot starve tail updates or repair of a later hole beyond one page', async () => {
  let now = Date.now(), repaired = false, newest = 901;
  class Clock extends Date {static now() {return now;}}
  const cursors = [];
  const f = fixture(async (_method, args) => {
    cursors.push(args.since);
    const rows = Array.from({length: newest}, (_, index) => index + 1)
      .filter(seq => seq > args.since && seq !== 2 && (seq !== 600 || repaired)).slice(0, 400);
    const last = rows.at(-1) ?? args.since;
    return {ok: true, status: 'completed', seq: newest, last, hasMore: last < newest, persistedThrough: 1,
      historyGap: {expectedSeq: 2, nextAvailableSeq: 3, observedThrough: newest},
      items: rows.map(seq => ({seq, kind: 'user', text: String(seq)}))};
  }, false, Clock);
  const opened = await f.api.open({chatId: 'multiple-gaps'});
  const tick = async () => {const timer = [...f.timers][0]; now += timer.delay; timer.fn(); await new Promise(resolve => setImmediate(resolve));};
  for (let i = 0; i < 3; i++) await tick();
  assert.deepEqual(cursors, [0, 401, 802, 1]);
  repaired = true; newest = 902;
  await tick();
  assert.equal(cursors.at(-1), 901);
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages.at(-1).text, '902');
  await tick();
  assert.equal(cursors.at(-1), 402);
  const messages = (await f.api.snapshot(opened.ref)).snapshot.messages;
  assert.ok(messages.some(row => row.text === '600'));
  assert.equal(messages.at(-1).text, '902');
  assert.equal(messages.length, 901);
  for (let i = 0; i < 8; i++) await tick();
  assert.ok(cursors.filter(value => value === 902).length >= 4);
  f.window.SoduWorkMobileSession.dispose();
});

test('completed history pages hydrate once instead of replaying terminal prefixes', async () => {
  let page=0;
  const f=fixture(async()=>({ok:true,status:'completed',last:++page,seq:3,hasMore:page<3,
    items:[{seq:page,kind:'user',text:'history '+page}]}));
  const events=[]; f.api.onEvent(e=>events.push(e));
  const opened=await f.api.open({chatId:'paged-history'});
  assert.equal(opened.snapshot.status,'loading');
  assert.equal(opened.snapshot.messages.length,0);
  assert.equal((await f.api.send(opened.ref,'do not send',[],{})).ok,false);
  for(let i=0;i<2;i++){[...f.timers][0].fn();await new Promise(resolve=>setImmediate(resolve));}
  const restored=(await f.api.snapshot(opened.ref)).snapshot;
  assert.equal(restored.status,'idle');
  assert.deepEqual(Array.from(restored.messages,m=>m.text),['history 1','history 2','history 3']);
  assert.equal(events.filter(e=>e.kind==='settled').length,1);
  assert.ok(events.every(e=>e.snapshot.messages.length===0 || e.snapshot.messages.length===3));
  f.window.SoduWorkMobileSession.dispose();
});

test('running conversations keep streaming while history pages arrive', async () => {
  const f=fixture(async()=>({ok:true,status:'running',last:1,seq:3,hasMore:true,
    items:[{seq:1,kind:'user',text:'live'}]}));
  const opened=await f.api.open({chatId:'running-history'});
  assert.equal(opened.snapshot.status,'streaming');
  assert.equal(opened.snapshot.messages[0].text,'live');
  f.window.SoduWorkMobileSession.dispose();
});

test('personal history drains remaining pages without waiting for the idle poll', async () => {
  let reads = 0;
  const f = fixture(async () => ({ok: true, status: 'idle', resetItems: true,
    last: ++reads, hasMore: reads === 1,
    items: [{seq: reads, kind: 'user', text: reads === 1 ? 'partial' : 'latest'}]}));
  f.window.SoduWorkMobilePersonalConversation = true;
  const opened = await f.api.open({chatId: 'personal'});
  assert.equal([...f.timers][0].delay, 25);
  [...f.timers][0].fn(); await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.api.snapshot(opened.ref)).snapshot.messages[0].text, 'latest');
  assert.equal([...f.timers][0].delay, 1200);
  f.window.SoduWorkMobileSession.dispose();
});

test('cold history preserves authoritative reply rounds for delivery ownership', () => {
  const {window} = fixture();
  const events = [
    {seq:824,kind:'user',round:5,text:'Create files'},
    {seq:870,kind:'thinking',round:6,streamId:'old-thought',text:'Preparing',done:true},
    {seq:871,kind:'say',round:6,text:'Files ready'},
    {seq:874,kind:'user',round:6,text:'Only reply RECONNECT-1109-OK'},
    {seq:883,kind:'thinking',round:7,streamId:'new-thought',text:'Replying',done:true},
    {seq:884,kind:'say',round:7,text:'RECONNECT-1109-OK'},
  ];
  const snapshot = window.SoduWorkMobileSnapshot.project({taskId:'task',adapterId:'pi',status:'done',
    events:new Map(events.map(row => [row.seq,row]))});
  assert.deepEqual(Array.from(snapshot.messages.filter(row => row.role==='assistant'), row => row.round), [6,6,7,7]);
});

test('unchanged long history reuses projection while corrections, status and permissions invalidate it', () => {
  const {window} = fixture();
  const project = window.SoduWorkMobileSnapshot.project;
  const handle = {events: new Map(), eventsRevision: 0, localTimes: new Map(),
    taskId: 'long', adapterId: 'pi', status: 'done'};
  for (let i = 1; i <= 2000; i++) handle.events.set(i, {seq: i, kind: 'user', text: 'message ' + i});
  const first = project(handle);
  // Count actual history iterations instead of asserting a machine-dependent duration.
  let traversals = 0;
  const values = handle.events.values.bind(handle.events);
  handle.events.values = () => { traversals++; return values(); };
  for (let i = 0; i < 100; i++) assert.equal(project(handle).messages, first.messages);
  assert.equal(traversals, 0);
  handle.events.set(2000, {seq: 2000, kind: 'user', text: 'corrected'}); handle.eventsRevision++;
  assert.equal(project(handle).messages.at(-1).text, 'corrected');
  handle.canSend = false; handle.readOnlyReason = 'revoked';
  assert.equal(project(handle).mobileAccess.canSend, false);
  handle.status = 'failed'; handle.runtimeError = 'failed execution';
  assert.equal(project(handle).statusText, 'failed execution');
  assert.equal(traversals, 3);
});

test('new PC plugin chat retains the normal task, toolbar and retry receipt', async () => {
  const calls = []; let accepted = false;
  const plugin = {pluginId:'desktop:pc-runner:v1:local:one',personal:true,installed:true};
  const data = {targets: {targets: [{type:'agent', remote:true, online:true, agentId:'pi', runnerId:'pc-runner', runnerKind:'work-computer'}]}, models:{usable:[]}};
  const f = fixture(async (method,args) => {
    calls.push({method,args});
    if(method === 'catalog') return data;
    if(method === 'plugins') return {items:[plugin]};
    if(method === 'send') {if(!accepted) throw Object.assign(Error('receipt pending'),{status:503}); return {ok:true,taskId:'normal-task'};}
    if(method === 'poll') return {ok:true,status:'completed',engine:'pi',runnerId:'pc-runner',last:0,items:[]};
    return {ok:true};
  });
  const plugins = await f.window.SoduWorkAPI.pluginCatalog();
  assert.equal(plugins.items[0].personal,true);
  assert.equal(calls.find(c=>c.method==='plugins').args.targetRunnerId,'pc-runner');
  const opened = await f.api.open({adapterId:'pi',modelName:'selected'});
  const opts = {plugins:[plugin]};
  const files = [{name:'note.txt',data:new Uint8Array([65]),mimeType:'text/plain'}];
  assert.equal((await f.api.send(opened.ref,'work',files,opts)).ok,false);
  assert.equal((await f.api.send(opened.ref,'changed',files,opts)).ok,false);
  accepted = true;
  assert.equal((await f.api.send(opened.ref,'work',files,opts)).ok,true);
  const sends = calls.filter(c=>c.method==='send');
  assert.equal(sends.length,2);
  assert.equal(sends[0].args.messageId,sends[1].args.messageId);
  assert.equal(sends[1].args.model,'selected');
  assert.equal(sends[1].args.targetRunnerId,'pc-runner');
  assert.equal(sends[1].args.plugins[0].pluginId,plugin.pluginId);
  assert.equal(sends[1].args.files[0].data,'QQ==');
  assert.equal(calls.find(c=>c.method==='created').args.taskId,'normal-task');
  assert.ok(!calls.some(c=>['workflowStart','desktopPluginSend','desktopPluginCreated'].includes(c.method)));
  const snapshot=(await f.api.snapshot(opened.ref)).snapshot;
  assert.ok(!snapshot.mobileAccess?.personal);
  assert.equal(f.window.SoduWorkMobileSession.executionTarget(opened.ref).runnerId,'pc-runner');
  assert.notEqual((await f.api.conversationRuntimes(opened.ref)).ok,false);
  assert.equal((await f.api.send(opened.ref,'follow up',files,opts)).ok,true);
  const follow=calls.find(c=>c.method==='say');
  assert.equal(follow.args.taskId,'normal-task');
  assert.equal(follow.args.plugins[0].pluginId,plugin.pluginId);
  f.window.SoduWorkMobileSession.dispose();
});

test('personal conversation uses the shared composer and only sends to its bound original chat', async () => {
  const calls = [];
  const f = fixture(async (method, args) => {
    calls.push({method, args});
    if (method === 'poll') return {ok: true, personal: true, canSend: true, resetItems: true,
      status: 'idle', last: 2, items: [{seq: 1, kind: 'user', text: 'question'}, {seq: 2, kind: 'say', text: 'reply'}]};
    return {ok: true};
  }, true);
  f.window.SoduWorkMobilePersonalConversation = true;
  const opened = await f.api.open({chatId: 'account-p1'});
  assert.equal(opened.ok, true);
  assert.equal(opened.snapshot.messages.length, 2);
  assert.equal(opened.snapshot.mobileAccess.personal, true);
  assert.equal(calls.some(row => row.method === 'workflowPoll'), false);
  assert.equal((await f.api.selectAgent(opened.ref, 'other')).ok, false);
  assert.equal((await f.api.send(opened.ref, 'work', [{name: 'file'}])).ok, false);
  assert.equal((await f.api.send(opened.ref, 'work', [], {submissionId: 'one'})).ok, true);
  assert.equal(calls.filter(row => row.method === 'say').length, 1);
  assert.equal(calls.find(row => row.method === 'say').args.taskId, 'account-p1');
  assert.equal(calls.some(row => ['created', 'send', 'workflowStart'].includes(row.method)), false);
  await f.api.outputs(opened.ref);
  assert.equal(calls.some(row => ['delivery', 'artifacts'].includes(row.method)), false);
  f.window.SoduWorkMobileSession.dispose();
});

test('personal projection replacements remove deleted messages and keep offline history visible', async () => {
  let offline = false;
  const f = fixture(async method => method === 'poll' ? {
    ok: true, status: 'idle', personal: true, resetItems: true, last: 2,
    canSend: !offline, readOnlyReason: offline ? '电脑离线' : '',
    items: offline ? [{seq: 1, kind: 'user', text: 'question'}] :
      [{seq: 1, kind: 'user', text: 'question'}, {seq: 2, kind: 'say', text: 'reply'}],
  } : {}, true);
  f.window.SoduWorkMobilePersonalConversation = true;
  const opened = await f.api.open({chatId: 'account-p1'});
  offline = true;
  await f.api.reconnect(opened.ref);
  const page = await f.api.snapshot(opened.ref);
  assert.equal(page.snapshot.messages.length, 1);
  assert.equal(page.snapshot.mobileAccess.reason, '电脑离线');
  assert.equal((await f.api.send(opened.ref, 'no', [])).ok, false);
  f.window.SoduWorkMobileSession.dispose();
});

test('a selected personal machine cannot be silently replaced by a plugin workflow binding', async () => {
  const calls = [];
  const {api, window} = fixture(async method => {calls.push(method); return catalog;});
  window.SoduWorkMobileSession.setDraftTarget({runnerId: 'own-pc', runnerKind: 'work-computer', name: 'My PC'});
  const opened = await api.open({adapterId: 'opencode'});
  const result = await api.send(opened.ref, 'work', [], {plugins: [{pluginId: 'bound-flow'}]});
  assert.equal(result.ok, false);
  assert.match(result.reason, /工作流绑定/);
  assert.equal(calls.includes('workflowStart'), false);
  window.SoduWorkMobileSession.dispose();
});

test('follow-up file bytes and type survive and uncertain retry fences equal-size changed bytes', async () => {
  const sent = []; let lost = true;
  const {api, window} = fixture(async (method, args) => {
    if (method === 'catalog') return catalog;
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    if (method === 'say') {sent.push(args); if (lost) throw Error('lost receipt'); return {ok: true};}
    return {ok: true};
  });
  const opened = await api.open({chatId: 'existing', adapterId: 'opencode'});
  const file = {name: 'proof.txt', size: 3, mimeType: 'text/plain', data: new Uint8Array([65, 66, 67])};
  assert.equal((await api.send(opened.ref, 'read', [file], {submissionId: 'original'})).ok, false);
  const changed = {...file, data: new Uint8Array([68, 69, 70])};
  assert.equal((await api.send(opened.ref, 'read', [changed], {submissionId: 'different'})).ok, false);
  assert.equal(sent.length, 1);
  lost = false;
  assert.equal((await api.send(opened.ref, 'read', [file], {submissionId: 'retry'})).ok, true);
  assert.equal(sent[1].messageId, 'original');
  assert.equal(sent[1].taskId, 'existing');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[1].files)), [{name: 'proof.txt', data: 'QUJD', contentType: 'text/plain'}]);
  window.SoduWorkMobileSession.dispose();
});

test('history runtime picker calls the public PC interface and includes an authorized Pi', async () => {
  const data = structuredClone(catalog);
  data.targets.targets[0].runnerId = 'cloud-a';
  data.targets.targets.push({...data.targets.targets[0], agentId: 'pi', name: 'Pi', modelMode: 'managed'});
  const {api} = fixture(async method => {
    if (method === 'catalog') return data;
    if (method === 'poll') return {ok: true, engine: 'opencode', runnerId: 'cloud-a', status: 'completed', last: 0, items: []};
    return {ok: true};
  });
  const opened = await api.open({chatId: 'history-task'});
  assert.equal(typeof api.conversationRuntimes, 'function');
  const rows = await api.conversationRuntimes(opened.ref);
  assert.equal(rows.ok, true);
  assert.deepEqual(Array.from(rows.runtimes, row => row.id), ['opencode', 'pi']);
  assert.equal((await api.selectAgent(opened.ref, 'pi')).ok, true);
  assert.equal((await api.snapshot(opened.ref)).snapshot.adapterId, 'pi');
});

test('draft and history pickers expose all usable runtimes and send with the selection', async () => {
  const ids = ['pi', 'opencode', 'codex', 'harness2'];
  const targets = ids.map(agentId => ({agentId, type: 'agent', remote: true, online: true,
    runnerId: 'my-pc', runnerKind: 'work-computer', modelMode: agentId === 'codex' ? 'account' : 'managed'}));
  targets.push({...targets[0], agentId: 'offline', online: false}, {...targets[0], agentId: 'unavailable', remote: false});
  const calls = [];
  const {api, window} = fixture(async (method, args) => {
    if (method === 'catalog') return {targets: {targets}, models: {usable: []}};
    if (method === 'poll') return {ok: true, engine: 'pi', runnerId: 'my-pc', status: 'completed', last: 0, items: []};
    if (method === 'send' || method === 'say') calls.push({method, args});
    return {ok: true, taskId: 'test-task', acceptedSelection: args?.executionSelection};
  });
  assert.deepEqual(Array.from((await api.runtimes()).availableRuntimes, row => row.id), ids);
  const draft = await api.open({adapterId: 'pi'});
  assert.equal((await api.selectAgent(draft.ref, 'opencode')).ok, true);
  assert.equal((await api.send(draft.ref, 'first', [])).ok, true);
  assert.equal(calls[0].method, 'send');
  assert.equal(calls[0].args.agentId, 'opencode');
  assert.equal(calls[0].args.targetRunnerId, 'my-pc');
  targets.push({...targets[0], agentId: 'other-agent', runnerId: 'other-pc'});
  const history = await api.open({chatId: 'history-task'});
  assert.deepEqual(Array.from((await api.conversationRuntimes(history.ref)).availableRuntimes, row => row.id), ids);
  assert.equal((await api.selectAgent(history.ref, 'other-agent')).ok, false);
  assert.equal((await api.selectAgent(history.ref, 'codex')).ok, true);
  assert.equal((await api.send(history.ref, 'next', [])).ok, true);
  assert.equal(calls[1].method, 'say');
  assert.equal(calls[1].args.taskId, 'history-task');
  assert.equal(calls[1].args.executionSelection.agentId, 'codex');
  window.SoduWorkMobileSession.dispose();
});

test('the model menu stays read-only until the saved runner itself reconnects', async () => {
  const original = {type:'agent', agentId:'pi', runnerId:'saved', online:false, remote:true};
  const other = {...original, runnerId:'other', online:true};
  const {api, window} = fixture(async method => method === 'catalog'
    ? {targets:{targets:[other, original]}, models:{usable:[]}}
    : {ok:true, engine:'pi', runnerId:'saved', status:'completed', items:[]});
  const {ref} = await api.open({chatId:'saved-history'});
  const menu = window.SoduWorkMobileSession;
  await menu.directory();
  assert.equal(menu.availableRuntimes().length, 1);
  assert.equal(menu.availableRuntimes(ref).length, 0);
  original.online = true;
  await menu.directory();
  assert.deepEqual(Array.from(menu.availableRuntimes(ref), row => row.id), ['pi']);
  menu.dispose();
});

test('direct cloud history skips workflow restore and reads the conversation stream', async () => {
  const calls = [];
  const {api} = fixture(async (method) => {
    calls.push(method);
    if (method === 'poll') return {ok: true, ref: 'cloud-ref', status: 'completed', last: 1,
      items: [{seq: 1, kind: 'say', text: 'cloud reply'}]};
    return {ok: true};
  });
  const opened = await api.open({chatId: 'cloud-task', cloud: true,
    workflowKnown: true, workflow: false});
  assert.equal(opened.ok, true);
  assert.equal(calls.includes('workflowPoll'), false);
  const snapshot = (await api.snapshot(opened.ref)).snapshot;
  assert.match(JSON.stringify(snapshot), /cloud reply/);
});

test('workflow send keeps its view, settles desktop pending UI and renders node blocks', async () => {
  const calls = [], events = [];
  const run = {id: 'run-1', taskId: 'task-1', state: 'succeeded', name: '报告流程',
    nodes: [{id: 'script-1', name: '准备材料', state: 'succeeded', output: {summary: '材料已准备'}}]};
  const {api, window} = fixture(async (method, args) => {
    calls.push(method);
    if (method === 'catalog') return {...catalog, targets:{targets:[{...catalog.targets.targets[0], runnerId:'own-pc', runnerKind:'work-computer'}]}};
    if (method === 'workflowStart') return {ok: true, workflow: true, phase: 'started', requestId: args.requestId, taskId: 'task-1', runId: run.id, run};
    if (method === 'workflowPoll') return {ok: true, workflow: true, taskId: 'task-1', runId: run.id, run, sessions: []};
    return {ok: true};
  }, true);
  api.onEvent(event => events.push(event));
  const opened = await api.open({adapterId: 'opencode'});
  const result = await api.send(opened.ref, '生成报告', [], {submissionId: 'ui-test-1', plugins: [{pluginId: 'report', name: '报告流程', version: '1'}]});
  assert.equal(result.ok, true);
  assert.equal(window.SoduWorkMobileSession.executionTarget(opened.ref),null);
  assert.equal(result.workflowRun.id, 'run-1');
  assert.equal(result.snapshot.status, 'idle');
  assert.equal(result.snapshot.workflowTaskId, 'task-1');
  assert.equal(result.snapshot.cloudHandoff, undefined);
  assert.ok(result.snapshot.messages.some(message => message.blocks?.some(block => block.text.includes('材料已准备'))));
  assert.ok(events.some(event => event.ref === opened.ref && event.kind === 'settled'));
  assert.equal(calls.includes('send'), false);
  assert.equal(calls.includes('poll'), false);
});

test('mobile keeps the governed plugin authoring action in shared normalization', () => {
  const model = require('../../client/components/panels/chat-plugin-mention-model');
  const window = {ChatPluginMentionModel: {...model}};
  vm.runInNewContext(fs.readFileSync(path.join(source, 'plugin-policy.js'), 'utf8'), {window});
  assert.equal(window.ChatPluginMentionModel.normalizeActions([model.pluginBuilderAction()]).length, 1);
  assert.equal(model.normalizeActions([model.pluginBuilderAction()]).length, 1);
});

test('native Runner text/thinking streams are projected by the desktop parser, in sequence', () => {
  const {window} = fixture();
  const events = new Map([[3, {seq: 3, kind: 'text', streamId: 'a', text: '结果', done: true}],
    [1, {seq: 1, kind: 'user', text: '需求', at: '2026-10-26T01:00:00Z'}],
    [2, {seq: 2, kind: 'thinking', streamId: 't', text: '分析', done: true}]]);
  const snap = window.SoduWorkMobileSnapshot.project({events, adapterId: 'opencode', status: 'completed'});
  assert.equal(snap.messages[0].text, '需求');
  assert.equal(snap.messages[1].blocks[0].kind, 'thinking');
  assert.equal(snap.messages[2].blocks[0].text, '结果');
  assert.equal(snap.messages[2].sourceAgent.agentId, 'opencode');
  assert.equal(snap.execution.running, false);
});

test('only an online remote execution target is offered', async () => {
  const data = structuredClone(catalog);
  data.targets.targets.push({...data.targets.targets[0]}, {...data.targets.targets[0], agentId: 'offline', online: false}, {...data.targets.targets[0], agentId: 'local', remote: false});
  const {api} = fixture(async method => {assert.equal(method, 'catalog'); return data;});
  assert.deepEqual(JSON.parse(JSON.stringify((await api.runtimes()).runtimes)).map(row => row.id), ['opencode']);
});

test('opening a draft never dispatches; missing execution target is a real failure', async () => {
  const calls = [];
  const {api, window} = fixture(async method => {calls.push(method); return catalog;});
  // This existing scenario explicitly selects cloud execution.
  window.SoduWorkMobileSession.setDraftTarget({runnerId: 'cloud-test', runnerKind: 'cloud', name: 'Cloud'});
  const opened = await api.open({adapterId: 'opencode'});
  assert.equal(opened.ok, true); assert.deepEqual(calls, ['catalog']);
  const missing = fixture(async () => ({targets: {targets: []}}));
  assert.equal((await missing.api.open({adapterId: 'opencode'})).ok, false);
});

test('uncertain follow-up retry retains its submission id and blocks changed content', async () => {
  const ids = []; let fail = true;
  const {api, window} = fixture(async (method, args) => {
    if (method === 'catalog') return catalog;
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    if (method === 'say') {ids.push(args.messageId); if (fail) throw Error('lost receipt'); return {ok: true};}
    return {};
  });
  const opened = await api.open({chatId: 'task-a', adapterId: 'opencode'});
  assert.equal((await api.send(opened.ref, '继续', [], {submissionId: 'first'})).ok, false);
  assert.equal((await api.send(opened.ref, '别的内容', [], {submissionId: 'other'})).ok, false);
  fail = false;
  assert.equal((await api.send(opened.ref, '继续', [], {submissionId: 'new-ui-id'})).ok, true);
  assert.deepEqual(ids, ['first', 'first']); window.SoduWorkMobileSession.dispose();
});

test('first send carries original file bytes and requires a server task receipt', async () => {
  let sent;
  const {api, window} = fixture(async (method, args) => {
    if (method === 'catalog') return catalog;
    if (method === 'send') {sent = args; return {taskId: 'owned-task'};}
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    return {};
  });
  // This existing scenario explicitly selects cloud execution.
  window.SoduWorkMobileSession.setDraftTarget({runnerId: 'cloud-test', runnerKind: 'cloud', name: 'Cloud'});
  const opened = await api.open({adapterId: 'opencode', modelName: 'test-model'});
  const data = new Uint8Array([1, 2, 3]);
  assert.equal((await api.send(opened.ref, '读附件', [{name: 'a.txt', data, size: 3}], {submissionId: 's'})).ok, true);
  assert.equal(sent.files[0].data, 'AQID'); assert.equal(sent.model, 'test-model');
  window.SoduWorkMobileSession.dispose();
});

test('release and account teardown cancel every polling timer', async () => {
  const {api, window, timers} = fixture(async method => method === 'catalog' ? catalog : {ok: true, status: 'running', items: [], last: 0});
  const opened = await api.open({chatId: 'task-a', adapterId: 'opencode'});
  assert.equal(timers.size, 1); api.release(opened.ref); assert.equal(timers.size, 0);
  window.SoduWorkMobileSession.dispose();
  await assert.rejects(api.snapshot(opened.ref), /对话已关闭/);
});

test('desktop message, session and composer implementation are source dependencies', () => {
  const manifest = require('../shared-conversation/manifest.cjs');
  for (const name of ['chat-message-renderer.js', 'chat-composer-bindings.js', 'chat-session-controller.js', 'panels-chat.js']) {
    assert.ok(manifest.scripts.some(file => file.endsWith('/' + name)));
  }
  assert.ok(!manifest.scripts.includes('preload.js'));
  assert.ok(!manifest.scripts.includes('desk-boot.js'));
});

test('reopening a server session reads history even when every executor is offline', async () => {
  const calls = [];
  const {api, window} = fixture(async method => {
    calls.push(method);
    if (method === 'poll') return {ok: true, status: 'completed', engine: 'opencode', model: 'server-model',
      items: [{seq: 1, kind: 'say', text: '服务端保留的结果'}], last: 1};
    throw Error('catalog should not be required for history');
  });
  const opened = await api.open({chatId: 'task-a'});
  assert.equal(opened.ok, true);
  assert.equal(opened.snapshot.adapterId, 'opencode');
  assert.equal(opened.snapshot.modelSelection.name, 'server-model');
  assert.deepEqual(calls, ['poll']);
  window.SoduWorkMobileSession.dispose();
});

test('explicit unavailable Pi does not silently select another foundation', async () => {
  const {api} = fixture(async () => catalog);
  const opened = await api.open({adapterId: 'pi'});
  assert.equal(opened.ok, false);
});

test('server clock skew cannot leave an accepted user message in the pending state', async () => {
  const {api, window} = fixture(async method => {
    if (method === 'catalog') return catalog;
    if (method === 'send') return {taskId: 'owned-task'};
    if (method === 'poll') return {ok: true, status: 'completed', last: 1,
      items: [{seq: 1, kind: 'user', text: '执行', at: '2020-01-01T00:00:00Z'}]};
    return {};
  });
  // This existing scenario explicitly selects cloud execution.
  window.SoduWorkMobileSession.setDraftTarget({runnerId: 'cloud-test', runnerKind: 'cloud', name: 'Cloud'});
  const opened = await api.open({adapterId: 'opencode'});
  const sentAt = Date.now();
  await api.send(opened.ref, '执行', [], {submissionId: 'test', sentAt});
  await Promise.resolve();
  const result = await api.snapshot(opened.ref);
  assert.equal(result.snapshot.messages[0].sentAt, sentAt);
  assert.equal(result.snapshot.status, 'idle');
  assert.equal(result.snapshot.messages.length, 1);
  window.SoduWorkMobileSession.dispose();
});

test('browser message bridge rejects another origin, frame, or channel', async () => {
  let handler, outbound;
  const parent = {postMessage(message) {outbound = message;}};
  const window = {parent, addEventListener(type, fn) {if (type === 'message') handler = fn;}};
  const context = {window, location: {origin: 'http://127.0.0.1:18896', hash: '#channel=test'}, URLSearchParams,
    setTimeout: () => 1, clearTimeout() {}};
  vm.runInNewContext(fs.readFileSync(path.join(source, 'bridge.js'), 'utf8'), context);
  let resolved = false;
  const request = window.SoduWorkMobileBridge.call('ready').then(result => {resolved = true; return result;});
  const reply = {channel: 'test', type: 'soduwork-conversation-host', id: outbound.id, result: {safe: true}};
  handler({origin: 'http://other.test', source: parent, data: reply});
  handler({origin: context.location.origin, source: {}, data: reply});
  handler({origin: context.location.origin, source: parent, data: {...reply, channel: 'wrong'}});
  await Promise.resolve(); assert.equal(resolved, false);
  handler({origin: context.location.origin, source: parent, data: reply});
  assert.equal((await request).safe, true);
});

test('iOS and Android bridge waits for the main-document nonce and rejects frame messages', async () => {
  let outbound;
  const native = {postMessage(value) {outbound = JSON.parse(value);}};
  const window = {
    parent: null,
    SoduWorkNativeBridge: native,
    addEventListener(type, fn) {if (type === 'message') this.message = fn;},
  };
  window.parent = window;
  const context = {window, location: {origin: 'file://', hash: ''}, URLSearchParams,
    setTimeout, clearTimeout, Map, Set};
  vm.runInNewContext(fs.readFileSync(path.join(source, 'bridge.js'), 'utf8'), context);
  const request = window.SoduWorkMobileBridge.call('ready');
  assert.equal(outbound, undefined, 'Do not send privileged requests before main-page activation');
  const channel = 'one-use-main-document-123456';
  window.soduWorkNativeActivate(channel);
  assert.equal(outbound.channel, channel);
  assert.equal(outbound.method, 'ready');
  let settled = false; request.then(() => { settled = true; });
  const message = {channel, type: 'soduwork-conversation-host', id: outbound.id, result: {safe: true}};
  window.message({data: message});
  window.soduWorkNativeReceive({...message, channel: 'old-document'});
  await Promise.resolve(); assert.equal(settled, false);
  window.soduWorkNativeActivate('cannot-replace-an-active-channel');
  window.soduWorkNativeReceive(JSON.stringify(message));
  assert.equal((await request).safe, true);
});

test('generated desktop scripts preserve canonical source bytes and their recorded hash', async () => {
  const {buildSharedConversation} = require('./build-shared-conversation.cjs');
  const target = path.resolve(__dirname, '../build/shared-conversation-contract');
  const result = await buildSharedConversation(target);
  const records = JSON.parse(fs.readFileSync(path.join(target, 'sources.json'), 'utf8'));
  assert.equal(result.sourceHash, records.sourceHash);
  for (const relative of require('../shared-conversation/manifest.cjs').scripts) {
    const bytes = fs.readFileSync(path.join(target, 'pc', relative));
    const canonical = fs.readFileSync(path.resolve(__dirname, '../../client', relative), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(bytes.equals(Buffer.from(canonical)), relative);
    assert.equal(records.files.find(row => row.path === relative).sha256,
      crypto.createHash('sha256').update(bytes).digest('hex'));
  }
  assert.ok(records.runtimeCatalogSha256);
  assert.ok(!fs.readFileSync(path.join(target, 'runner-events.js'), 'utf8').includes('require("node:fs")'));
});

test('conversation bundle bytes do not depend on the packaging working directory', () => {
  const {execFileSync} = require('node:child_process');
  const mobile = path.resolve(__dirname, '..'), root = path.resolve(mobile, '..');
  const builder = path.join(__dirname, 'build-shared-conversation.cjs');
  const targets = ['root', 'mobile'].map(name => path.join(mobile, 'build/security-bundle-' + name));
  for (let i = 0; i < targets.length; i++) {
    execFileSync(process.execPath, ['-e', 'require(process.argv[1]).buildSharedConversation(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1})', builder, targets[i]],
      {cwd: i === 0 ? root : mobile, stdio: 'pipe', timeout: 20000, windowsHide: true});
  }
  for (const name of ['runner-events.js', 'sources.json', 'index.html']) {
    assert.ok(fs.readFileSync(path.join(targets[0], name)).equals(fs.readFileSync(path.join(targets[1], name))), name);
  }
});

test('LF and CRLF checkouts produce identical native assets and pass a fresh Git checkout check', async t => {
  const {execFileSync} = require('node:child_process');
  const {buildSharedConversation} = require('./build-shared-conversation.cjs');
  const root = path.resolve(__dirname, '../..');
  const fixtureRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-native-eol-'));
  t.after(() => fs.rmSync(fixtureRoot, {recursive: true, force: true}));
  const baseline = path.join(root, 'mobile/build/eol-test-source');
  await buildSharedConversation(baseline);
  const records = JSON.parse(fs.readFileSync(path.join(baseline, 'sources.json'), 'utf8'));
  const dependencies = new Set(records.files.map(row => 'client/' + row.path));
  for (const file of ['mobile/tool/build-shared-conversation.cjs', 'mobile/tool/build-native-conversation.cjs',
    'client/core/locales/manifest.json', 'client/main/agent-runtime/runtime-catalog.js', 'client/main/agent-runtime/contract.js',
    'client/main/plugin-locale-authoring.cjs', 'hub-backend/app/agent_catalog.json']) dependencies.add(file);
  for (const file of fs.readdirSync(source)) dependencies.add('mobile/shared-conversation/' + file);
  const binary = Buffer.from([0, 255, 13, 10, 128, 13, 10, 0]);
  const assets = {};
  const run = (command, args, cwd) => execFileSync(command, args,
    {cwd, stdio: 'pipe', timeout: 30000, windowsHide: true});
  for (const ending of ['lf', 'crlf']) {
    const checkout = path.join(fixtureRoot, ending);
    for (const file of dependencies) {
      const original = path.join(root, file);
      if (!fs.statSync(original).isFile()) continue;
      let bytes = fs.readFileSync(original);
      if (/\.(?:js|cjs|css|json|svg|md|txt|html)$/i.test(file) || path.basename(file).startsWith('LICENSE.')) {
        const text = bytes.toString('utf8').replace(/\r\n/g, '\n');
        bytes = Buffer.from(ending === 'crlf' ? text.replace(/\n/g, '\r\n') : text);
      }
      const destination = path.join(checkout, file);
      fs.mkdirSync(path.dirname(destination), {recursive: true}); fs.writeFileSync(destination, bytes);
    }
    fs.symlinkSync(path.join(root, 'mobile/node_modules'), path.join(checkout, 'mobile/node_modules'), 'junction');
    fs.writeFileSync(path.join(checkout, 'client/assets/agent-brands/eol-binary.png'), binary);
    run(process.execPath, [path.join(checkout, 'mobile/tool/build-native-conversation.cjs')], checkout);
    assets[ending] = path.join(checkout, 'mobile/assets/shared-conversation');
  }
  const files = directory => fs.readdirSync(directory, {recursive: true})
    .filter(name => fs.statSync(path.join(directory, name)).isFile()).sort();
  const names = files(assets.lf);
  assert.deepEqual(files(assets.crlf), names);
  for (const name of names) assert.ok(fs.readFileSync(path.join(assets.lf, name))
    .equals(fs.readFileSync(path.join(assets.crlf, name))), name);
  for (const directory of Object.values(assets)) {
    for (const prefix of ['pc/', '']) assert.ok(fs.readFileSync(path.join(directory, prefix + 'assets/agent-brands/eol-binary.png')).equals(binary));
  }
  // Exercise Git's actual checkout filters, not a source-string approximation.
  const lf = path.join(fixtureRoot, 'lf'), exported = path.join(fixtureRoot, 'exported');
  fs.copyFileSync(path.join(root, '.gitattributes'), path.join(lf, '.gitattributes'));
  fs.copyFileSync(path.join(root, 'mobile/.gitattributes'), path.join(lf, 'mobile/.gitattributes'));
  run('git', ['init', '--quiet'], lf);
  run('git', ['config', 'core.autocrlf', 'true'], lf);
  run('git', ['add', '--', '.gitattributes', 'mobile/.gitattributes', 'mobile/assets/shared-conversation'], lf);
  fs.mkdirSync(exported);
  run('git', ['checkout-index', '--all', '--prefix=' + exported.replace(/\\/g, '/') + '/'], lf);
  for (const name of names) {
    const bytes = fs.readFileSync(path.join(exported, 'mobile/assets/shared-conversation', name));
    assert.ok(bytes.equals(fs.readFileSync(path.join(assets.lf, name))), 'Git checkout: ' + name);
    fs.writeFileSync(path.join(assets.crlf, name), bytes);
  }
  const crlf = path.join(fixtureRoot, 'crlf');
  run(process.execPath, [path.join(crlf, 'mobile/tool/build-native-conversation.cjs'), '--check'], crlf);
  fs.appendFileSync(path.join(assets.crlf, 'entry.js'), '\nwindow.fixtureStale = true;\n');
  assert.throws(() => run(process.execPath,
    [path.join(crlf, 'mobile/tool/build-native-conversation.cjs'), '--check'], crlf), /stale/i);
});

test('Hub timestamps without a timezone follow its UTC database convention', () => {
  const {window} = fixture();
  const events = new Map([[1, {seq: 1, kind: 'say', text: '结果', at: '2026-10-26T02:00:00'}]]);
  const result = window.SoduWorkMobileSnapshot.project({events, status: 'done'});
  assert.equal(result.messages[0].completedAt, Date.UTC(2026, 9, 26, 2));
});

test('static host serves shared CSS as CSS while retaining nosniff', async t => {
  const {createStaticHandler} = require('./web-static.cjs');
  const root = path.resolve(__dirname, '../build/shared-static-contract');
  fs.mkdirSync(path.join(root, 'mobile-preview'), {recursive: true});
  fs.writeFileSync(path.join(root, 'mobile-preview/shared.css'), '.nchat{display:flex}');
  const server = http.createServer(createStaticHandler(root));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {server.closeAllConnections(); server.close();});
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/mobile-preview/shared.css');
  assert.match(response.headers.get('content-type'), /^text\/css/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await response.text(), '.nchat{display:flex}');
});


test('remote outputs reuse PC classification and never promote inputs or evidence to deliverables', async () => {
  const {api, window} = fixture(async method => {
    if (method === 'poll') return {ok: true, status: 'done', items: []};
    if (method === 'artifacts') return [
      {id: 'input', filename: 'input.txt', role: 'input'},
      {id: 'output', filename: 'report.txt', role: 'output', createdAt: 10},
      {id: 'proof', filename: 'proof.png', role: 'evidence'},
    ];
  });
  const opened = await api.open({chatId: 'owned'});
  const result = await api.outputs(opened.ref);
  assert.equal(result.files.length, 2);
  const output = result.files.find(row => row.mobileAttachmentId === 'output');
  assert.equal(output.primary, true);
  assert.equal(output.taskId, 'owned');
  assert.equal(output.attachmentId, undefined);
  assert.equal(result.files.find(row => row.mobileAttachmentId === 'proof').primary, false);
  assert.equal(opened.snapshot.cloudHandoff.taskId, 'owned');
  window.SoduWorkMobileSession.dispose();
});

test('output request failure is an error, not a successful empty index', async () => {
  const {api, window} = fixture(async method => {
    if (method === 'poll') return {ok: true, status: 'done', items: []};
    throw Error('network unavailable');
  });
  const opened = await api.open({chatId: 'owned'});
  await assert.rejects(api.outputs(opened.ref), /network unavailable/);
  window.SoduWorkMobileSession.dispose();
});

test('file actions carry only the indexed attachment identity and current task', async () => {
  let action;
  const {api, window} = fixture(async (method, args) => {
    if (method === 'poll') return {ok: true, status: 'done', items: []};
    if (method === 'artifacts') return [{id: 'result', filename: 'a.txt', role: 'output'}];
    if (method === 'artifactAction') {action = args; return {ok: true};}
  });
  const opened = await api.open({chatId: 'owned'});
  assert.equal((await api.artifactAction(opened.ref, 'fake', 'open')).ok, false);
  const files = (await api.outputs(opened.ref)).files;
  assert.equal((await api.artifactAction(opened.ref, files[0].artifactId, 'open')).ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(action)), {taskId: 'owned', attachmentId: 'result', action: 'open'});
  window.SoduWorkMobileSession.dispose();
});

test('model directory remains available without executable runtimes and no task opens', async () => {
  const data = {targets: {targets: [], error: '执行目录暂不可用'}, models: {usable: [{name: 'authorized', label: '已授权模型'}]}};
  const {api, window} = fixture(async method => method === 'models' ? data.models : data);
  assert.equal((await api.runtimes()).ok, false);
  assert.equal((await window.soduWorkAPI.myModels()).usable[0].name, 'authorized');
  assert.equal((await api.open({adapterId: 'pi'})).ok, false);
});


test('LAN mobile bridge supplies secure v4 IDs without replacing native crypto', () => {
  function bridge(crypto) {
    const window = {crypto, addEventListener() {}};
    const context = {window, location: {hash: '#channel=test', origin: 'http://10.1.2.3:18893'},
      URLSearchParams, Uint8Array, Map, Set, setTimeout, clearTimeout};
    vm.runInNewContext(fs.readFileSync(path.join(source, 'bridge.js'), 'utf8'), context);
    return window.crypto;
  }
  let calls = 0;
  const fallback = bridge({getRandomValues(bytes) {calls++;return crypto.webcrypto.getRandomValues(bytes);}});
  const ids = new Set(Array.from({length:100}, () => fallback.randomUUID()));
  assert.equal(ids.size, 100);
  assert.equal(calls, 100);
  for (const id of ids) assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const native = () => 'native';
  assert.equal(bridge({randomUUID:native}).randomUUID, native);
  assert.equal(bridge({}).randomUUID, undefined);
});

test('completed history repairs pending delivery once across concurrent output loads', async () => {
  let syncs = 0, reads = 0;
  const {api} = fixture(async method => {
    if (method === 'poll') return {ok: true, status: 'completed', round: 1, items: [], last: 0};
    if (method === 'delivery') return {state: 'pending', retryable: true};
    if (method === 'syncDelivery') { syncs++; return {state: 'synced', delivery: {id: 'bundle'}}; }
    if (method === 'artifacts') { reads++; return []; }
    return {};
  });
  const opened = await api.open({chatId: 'task'});
  await Promise.all([api.outputs(opened.ref), api.outputs(opened.ref)]);
  await api.outputs(opened.ref);
  assert.equal(syncs, 1); assert.equal(reads, 3);
});
test('running, failed and no-file turns do not dispatch a delivery recovery', async () => {
  for (const status of ['running', 'failed', 'completed']) {
    let syncs = 0;
    const {api} = fixture(async method => {
      if (method === 'poll') return {ok: true, status, items: [], last: 0};
      if (method === 'delivery') return {state: 'empty', retryable: false};
      if (method === 'syncDelivery') syncs++;
      if (method === 'artifacts') return [];
      return {};
    });
    const opened = await api.open({chatId: 'task'});
    await api.outputs(opened.ref); assert.equal(syncs, 0);
  }
});
test('a released view discards delivery recovery before requesting files', async () => {
  let resolve, reads = 0;
  const {api} = fixture(async method => {
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    if (method === 'delivery') return new Promise(done => {resolve = done;});
    if (method === 'artifacts') { reads++; return []; }
    return {};
  });
  const opened = await api.open({chatId: 'task'});
  const pending = api.outputs(opened.ref); api.release(opened.ref);
  resolve({state: 'pending', retryable: true});
  await assert.rejects(pending, /对话已关闭/); assert.equal(reads, 0);
});
test('ordinary document deliveries preview the bound version without starting a download', async () => {
  const calls = [];
  const {api} = fixture(async (method, args) => {
    if (method === 'poll') return {ok:true,status:'completed',items:[],last:0};
    if (method === 'delivery') return {state:'synced',delivery:{id:'bundle-doc',entryPath:'report.docx'}};
    if (method === 'previewDeliveryFile' || method === 'openDelivery') {
      calls.push([method, args.taskId, args.deliveryId]);
    }
    return {ok:true};
  });
  const opened = await api.open({chatId:'task'});
  await api.deliveryAction(opened.ref, 'preview');
  assert.deepEqual(calls,[['previewDeliveryFile','task','bundle-doc']]);
  await api.deliveryAction(opened.ref,'download');
  assert.deepEqual(calls[1],['openDelivery','task','bundle-doc']);
  api.release(opened.ref);
});
test('HTML opens its authorized bundle and download remains an explicit action', async () => {
  const calls = []; let preview;
  const {api, window} = fixture(async (method, args) => {
    calls.push(method);
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    if (method === 'delivery') return {state: 'synced', delivery: {id: 'bundle', entryPath: 'index.html'}};
    if (method === 'previewDelivery') { assert.equal(args.taskId, 'task'); assert.equal(args.deliveryId, 'bundle'); return {entryPath: 'index.html', files: []}; }
    return {ok: true};
  });
  window.SoduWorkMobileDeliveryPreview = {open: value => {preview = value;}};
  const opened = await api.open({chatId: 'task'});
  await api.deliveryAction(opened.ref, 'preview');
  assert.equal(preview.entryPath, 'index.html'); assert.equal(calls.includes('openDelivery'), false);
  await preview.onDownload(); assert.equal(calls.at(-1), 'openDelivery');
});

test('historical package actions reject another round before sync or native file operations', async () => {
  const calls = [];
  const {api} = fixture(async (method, args) => {
    calls.push({method, args});
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    if (method === 'delivery') return {state: 'synced', round: 2, executionRef: 'run',
      delivery: {id: 'new-package', revision: 'v2', entryPath: 'index.html'}};
    return {ok: true};
  });
  const opened = await api.open({chatId: 'task'});
  for (const selected of [{round: 1, executionRef: 'run'}, {}, {deliveryId: 'old-package', revision: 'v1'}]) {
    for (const action of ['preview', 'download', 'saveLibrary', 'sync']) {
      await assert.rejects(api.deliveryAction(opened.ref, action, selected), /成果已变化/);
    }
  }
  assert.equal(calls.some(row => /^(syncDelivery|previewDelivery|openDelivery|saveDelivery)$/.test(row.method)), false);
  await api.deliveryAction(opened.ref, 'download', {round: 2, executionRef: 'run'});
  assert.equal(calls.at(-1).method, 'openDelivery');
  assert.equal(calls.at(-1).args.deliveryId, 'new-package');
  api.release(opened.ref);
});

test('collection cannot replace the selected package with a concurrently completed later turn', async () => {
  const calls = [];
  const {api} = fixture(async method => {
    calls.push(method);
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    if (method === 'delivery') return {state: 'pending', retryable: true, round: 1, executionRef: 'run'};
    if (method === 'syncDelivery') return {state: 'synced', round: 2, executionRef: 'run', delivery: {id: 'new', revision: 'v2'}};
    return {ok: true};
  });
  const opened = await api.open({chatId: 'task'});
  await assert.rejects(api.deliveryAction(opened.ref, 'saveLibrary', {round: 1, executionRef: 'run'}), /成果已变化/);
  assert.equal(calls.includes('saveDelivery'), false);
  api.release(opened.ref);
});

test('accepted follow-up recovers its files even if the server omits a round number', async () => {
  let syncs = 0;
  const {api} = fixture(async method => {
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    if (method === 'delivery') return {state: 'pending', retryable: true};
    if (method === 'syncDelivery') {syncs++; return {state: 'synced', delivery: {id: 'bundle'}};}
    if (method === 'artifacts') return [];
    return {ok: true};
  });
  const opened = await api.open({chatId: 'task'});
  await api.outputs(opened.ref);
  await api.send(opened.ref, '调整网站', [], {submissionId: 'followup'});
  await Promise.resolve();
  await api.outputs(opened.ref);
  assert.equal(syncs, 2);
});

test('failed remote execution keeps history and exposes its real reason to PC renderer', async () => {
  const {api} = fixture(async method => method === 'poll' ? {ok: true, status: 'failed', error: '模型未授权',
    startedAt: '2026-10-26T01:00:00', finishedAt: '2026-10-26T01:00:05',
    items: [{seq: 1, kind: 'user', text: '任务', at: '2026-10-26T01:00:00'}], last: 1} : {});
  const opened = await api.open({chatId: 'failed-task'});
  assert.equal(opened.ok, true);
  assert.equal(opened.snapshot.status, 'no-output');
  assert.equal(opened.snapshot.execution.reason, '模型未授权');
  assert.equal(opened.snapshot.execution.stopped, true);
  assert.equal(opened.snapshot.execution.elapsedMs, 5000);
  assert.equal(opened.snapshot.messages[0].text, '任务');
});
test('stopped turns explain their state even without a server error', () => {
  const {window} = fixture();
  const snap = window.SoduWorkMobileSnapshot.project({events: new Map(), status: 'cancelled'});
  assert.equal(snap.execution.stopped, true);
  assert.match(snap.execution.reason, /已停止/);
  assert.equal(snap.execution.running, false);
});
test('completed turn duration is stable across reopening and belongs to the latest server turn', () => {
  const {window} = fixture();
  const handle = {status: 'completed', startedAt: '2026-10-26T00:00:00', finishedAt: '2026-10-26T02:00:10', events: new Map([
    [1, {seq: 1, kind: 'user', text: '第一轮', at: '2026-10-26T00:00:00'}],
    [2, {seq: 2, kind: 'say', text: '答复', at: '2026-10-26T00:00:05'}],
    [3, {seq: 3, kind: 'user', text: '第二轮', at: '2026-10-26T02:00:00'}],
    [4, {seq: 4, kind: 'text', streamId: 'x', text: '第二答复', at: '2026-10-26T02:00:08'}],
  ])};
  const a = window.SoduWorkMobileSnapshot.project(handle), b = window.SoduWorkMobileSnapshot.project(handle);
  assert.equal(a.execution.elapsedMs, 10000); assert.equal(b.execution.elapsedMs, 10000);
  assert.equal(a.messages.at(-1).completedAt, Date.parse('2026-10-26T02:00:10Z'));
});
test('native archive timing survives the real mobile session projection without replacing unknown completion', async t => {
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mobile-native-clock-'));
  t.after(() => fs.rmSync(folder, {recursive: true, force: true}));
  const start = Date.parse('2026-11-09T01:00:00Z'), file = path.join(folder, 'history.jsonl');
  const records = [
    {type: 'message', id: 'q', message: {role: 'user', content: 'request', timestamp: start + 1000, sentAt: start}},
    {type: 'message', id: 'a', message: {role: 'assistant', content: 'reply', timestamp: start + 1000, completedAt: start + 31000}},
    {type: 'message', id: 'q2', message: {role: 'user', content: 'old request', timestamp: start + 60000}},
    {type: 'message', id: 'a2', message: {role: 'assistant', content: 'old reply', timestamp: start + 61000}},
  ];
  fs.writeFileSync(file, records.map(row => JSON.stringify(row)).join('\n'));
  const page = await require('../../client/main/conversation/native-transcript-pages.cjs').create()(file, {});
  const items = page.items.map((row, index) => ({seq: index + 1,
    kind: row.role === 'user' ? 'user' : 'say', text: row.text, at: row.timestamp}));
  const {api} = fixture(async method => method === 'poll'
    ? {ok: true, status: 'idle', personal: true, items, last: items.length} : {});
  const summary = require('../../client/components/panels/chat-turn-summary');
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = await api.open({chatId: 'native-clock'});
    const turns = summary.project(opened.snapshot, new Set([1, 3]));
    assert.deepEqual(turns.map(turn => turn.elapsedMs), [31000, null]);
    assert.match(summary.create({esc: String}).html(turns[1]), /未记录/);
    api.release(opened.ref);
  }
});

test('cached running history is offline rather than pretending to be executing live', async () => {
  let writes = 0;
  const {api} = fixture(async method => {
    if (method === 'poll') return {ok: true, status: 'running', liveError: 'Runner unavailable', canStop: false,
      items: [{seq: 1, kind: 'say', text: '已完成部分', at: '2026-10-26T01:00:00'}], last: 1};
    if (['say', 'stop'].includes(method)) writes++;
    return {};
  });
  const opened = await api.open({chatId: 'offline'});
  assert.equal(opened.ok, true); assert.equal(opened.snapshot.status, 'unreachable');
  assert.equal(opened.snapshot.execution.running, false);
  assert.equal(opened.snapshot.messages[0].blocks[0].text, '已完成部分');
  assert.equal((await api.send(opened.ref, '继续', [], {submissionId: 'x'})).ok, false);
  await api.cancel(opened.ref); assert.equal(writes, 0);
});
test('temporary initial poll failure retains its view and automatically recovers', async () => {
  let failed = true;
  const {api, timers} = fixture(async method => {
    if (method === 'poll') { if (failed) throw Error('network down'); return {ok: true, status: 'completed', items: [], last: 0}; }
    return {};
  });
  const opened = await api.open({chatId: 'history'});
  assert.equal(opened.ok, true); assert.equal(opened.snapshot.status, 'unreachable');
  assert.equal(timers.size, 1); failed = false;
  [...timers][0].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await api.snapshot(opened.ref)).snapshot.status, 'idle');
});
test('finished cached history remains complete when the executor is now offline', async () => {
  const {api} = fixture(async method => method === 'poll' ? {ok: true, status: 'completed', liveError: 'offline',
    canStop: false, items: [{seq: 1, kind: 'say', text: '成果已完成', at: '2026-10-26T01:00:00'}], last: 1} : {});
  const opened = await api.open({chatId: 'finished'});
  assert.equal(opened.snapshot.status, 'idle'); assert.equal(opened.snapshot.execution.stopped, false);
  assert.equal(opened.snapshot.messages[0].blocks[0].text, '成果已完成');
});

test('long finished history drains server pages promptly and stops when the cursor catches up', async () => {
  const cursors = [];
  const {api, timers} = fixture(async (method, args) => {
    if (method === 'poll') {
      assert.equal(args.limit, 1000, 'initial history requests the bounded larger page');
      cursors.push(args.since);
      return {ok: true, status: 'completed', seq: 800, last: args.since ? 800 : 400,
        items: [{seq: args.since ? 800 : 400, kind: 'say', text: args.since ? '最后结果' : '历史片段'}]};
    }
    return {};
  });
  const opened = await api.open({chatId: 'long'});
  assert.equal([...timers].at(-1).delay, 25);
  [...timers].at(-1).fn(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cursors, [0, 400]);
  assert.equal([...timers].at(-1).delay, 10000);
  assert.equal((await api.snapshot(opened.ref)).snapshot.messages.at(-1).blocks[0].text, '最后结果');
});

test('library save requires confirmation and late lookup cannot clear a newer successful save', async () => {
  let saved=false, lookup;
  const delivery={id:'d',revision:'v1',filename:'index.html'};
  const f=fixture(async(method)=>{
    if(method==='poll') return {ok:true,status:'done',last:1,items:[{seq:1,kind:'say',text:'done'}]};
    if(method==='delivery') return {ok:true,state:'synced',delivery};
    if(method==='artifacts') return [];
    if(method==='deliveryLibraryStatus') return new Promise(resolve=>{lookup=resolve;});
    if(method==='saveDelivery') return {ok:true,saved};
    return {};
  });
  const opened=await f.api.open({chatId:'task'});
  await f.api.outputs(opened.ref);
  await f.api.deliveryAction(opened.ref,'saveLibrary');
  assert.notEqual(f.api.libraryState(opened.ref)?.saved,true,'cancel is not success');
  saved=true;await f.api.deliveryAction(opened.ref,'saveLibrary');
  assert.equal(f.api.libraryState(opened.ref).saved,true);
  lookup({ok:true,saved:false,verified:true});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.api.libraryState(opened.ref).saved,true);
  delivery.revision='v2';assert.equal(f.api.libraryState(opened.ref),null,'new bytes need a new receipt');
  f.api.release(opened.ref);
});


test('Runner tool receipts stay with their call and never become assistant prose', () => {
  const {window} = fixture();
  const events = [
    {seq:1,kind:'user',text:'制作网站'},
    {seq:2,kind:'do',callId:'read-1',tool:'read',text:'shot.png',arguments:{path:'shot.png'}},
    {seq:3,kind:'do',callId:'write-2',tool:'write',text:'index.html',arguments:{path:'index.html'}},
  ];
  const handle={adapterId:'pi',status:'running',events:new Map(events.map(e=>[e.seq,e]))};
  const live=window.SoduWorkMobileSnapshot.project(handle);
  assert.equal(live.tools[0].state,'running'); assert.equal(live.tools[0].result,'');
  const extra=[{seq:4,kind:'out',callId:'write-2',text:'Successfully wrote 42 bytes'},
    {seq:5,kind:'out',callId:'read-1',text:'Read image file [image/png]'},
    {seq:6,kind:'say',text:'网站已完成'}];
  extra.forEach(e=>handle.events.set(e.seq,e)); handle.status='done';
  const done=window.SoduWorkMobileSnapshot.project(handle);
  assert.equal(done.tools[0].result,'Read image file [image/png]');
  assert.equal(done.tools[1].result,'Successfully wrote 42 bytes');
  assert.equal(done.tools[0].id,live.tools[0].id);
  assert.equal(done.tools.every(t=>t.state==='done'),true);
  assert.equal(done.messages.length,2); assert.equal(done.messages[1].blocks[0].text,'网站已完成');
});
test('Runner compatibility receipts, orphan output and cancellation keep PC semantics', () => {
  const {window}=fixture(); const items=[
    {seq:1,kind:'do',tool:'bash',text:'echo ok'},
    {seq:2,kind:'out',text:'ok'},
    {seq:3,kind:'out',tool:'stderr',text:'orphan error'},
    {seq:4,kind:'do',callId:'cancel',tool:'write',arguments:{path:'a'}},
    {seq:5,kind:'out',callId:'cancel',state:'cancelled',cancelReason:'access-change',isError:false,text:'授权改变'},
    {seq:6,kind:'do',callId:'error',tool:'read',arguments:{path:'b'}},
    {seq:7,kind:'out',callId:'error',isError:true,text:'读取失败'},
  ];
  const snap=window.SoduWorkMobileSnapshot.project({status:'done',events:new Map(items.map(e=>[e.seq,e]))});
  assert.equal(snap.messages.length,0); assert.equal(snap.tools.length,4);
  assert.equal(snap.tools[0].args.command,'echo ok'); assert.equal(snap.tools[0].result,'ok');
  assert.equal(snap.tools[1].state,'error'); assert.equal(snap.tools[1].result,'orphan error');
  assert.equal(snap.tools[2].state,'cancelled'); assert.equal(snap.tools[2].isError,false);
  assert.equal(snap.tools[3].state,'error'); assert.equal(snap.tools[3].isError,true);
});
test('replayed history pairs reused call IDs with the latest running operation', () => {
  const {window}=fixture(); const items=[
    {seq:1,kind:'do',callId:'same',tool:'read',arguments:{path:'first.txt'}},
    {seq:2,kind:'out',callId:'same',text:'first'},
    {seq:3,kind:'user',text:'继续'},
    {seq:4,kind:'do',callId:'same',tool:'read',arguments:{path:'second.txt'}},
    {seq:5,kind:'out',callId:'same',text:'second'},
  ];
  const handle={status:'done',events:new Map(items.reverse().map(e=>[e.seq,e]))};
  const snap=window.SoduWorkMobileSnapshot.project(handle);
  assert.deepEqual(Array.from(snap.tools,t=>t.result),['first','second']);
  assert.notEqual(snap.tools[0].id,snap.tools[1].id);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)),JSON.parse(JSON.stringify(window.SoduWorkMobileSnapshot.project(handle))));
});
test('process evidence uses authorized file IDs without forcing delivery settlement', async () => {
  const calls=[];
  const {api}=fixture(async (method,args)=>{
    calls.push({method,args});
    if(method==='poll')return {ok:true,status:'running',items:[],last:0};
    if(method==='artifacts')return [{id:'proof-id',filename:'shot.png',role:'evidence',contentType:'image/png'}];
    if(method==='artifactAction')return {ok:true,mimeType:'image/png',data:'YWJj'};
    if(method==='delivery'||method==='syncDelivery')throw Error('must not settle');
    return {};
  });
  const opened=await api.open({chatId:'owned-task'}); const files=await api.processFiles(opened.ref);
  assert.equal(files.length,1);assert.equal(files[0].processEvidence,true);
  await api.artifactAction(opened.ref,files[0].artifactId,'preview');
  const action=calls.find(row=>row.method==='artifactAction');
  assert.equal(action.args.taskId,'owned-task');assert.equal(action.args.attachmentId,'proof-id');
  assert.equal((await api.artifactAction(opened.ref,'not-authorized','preview')).ok,false);
  assert.equal(calls.filter(row=>row.method==='artifactAction').length,1);
});
test('closing a conversation drops late process files and closes its detail panel', async () => {
  let resolve,closes=0;const {api,window}=fixture(async method=>{
    if(method==='poll')return {ok:true,status:'running',items:[],last:0};
    if(method==='artifacts')return new Promise(done=>{resolve=done;});return {};
  });
  window.SoduWorkMobileToolViewer={close(){closes++;}};
  const opened=await api.open({chatId:'task'});const pending=api.processFiles(opened.ref);
  api.release(opened.ref);resolve([]);await assert.rejects(pending,/对话已关闭/);assert.equal(closes,1);
});

test('terminal histories stop tool activity without inventing a missing receipt',()=>{
 const {window}=fixture();const snap=window.SoduWorkMobileSnapshot.project({status:'done',events:new Map([[1,{seq:1,kind:'do',tool:'read',arguments:{path:'a.txt'}}]])});
 assert.equal(snap.tools[0].state,'done');assert.equal(snap.tools[0].result,'');
});


test('history opened after catalog hydration keeps display names through every poll',async()=>{
 const {api,timers}=fixture(async method=>{
  if(method==='catalog')return {targets:catalog.targets,models:{usable:[{name:'internal-id',label:'Display model'}]}};
  if(method==='poll')return {ok:true,engine:'opencode',model:'internal-id',status:'done',items:[],last:0};
  return {};
 });
 await api.runtimes();const opened=await api.open({chatId:'history'});
 assert.equal(opened.snapshot.model.label,'Display model');
 [...timers].at(-1).fn();await new Promise(resolve=>setImmediate(resolve));
 assert.equal((await api.snapshot(opened.ref)).snapshot.model.label,'Display model');
});
test('loading model directory after opening history refreshes only its display name',async()=>{
 const {api}=fixture(async method=>{
  if(method==='catalog')return {targets:catalog.targets,models:{usable:[{name:'internal-id',label:'Display model'}]}};
  if(method==='poll')return {ok:true,engine:'opencode',model:'internal-id',status:'done',items:[],last:0};
  return {};
 });
 const opened=await api.open({chatId:'history'});assert.equal(opened.snapshot.model.label,'internal-id');
 await api.runtimes();const snap=(await api.snapshot(opened.ref)).snapshot;
 assert.equal(snap.model.label,'Display model');assert.equal(snap.model.name,'internal-id');
});


test('mobile share uses the complete authorized delivery and retains PC version stamps', async () => {
  const calls = [];
  const {api} = fixture(async (method, args) => {
    calls.push({method, args});
    if (method === 'poll') return {ok:true, ref:'turn-1', status:'completed', last:0, items:[]};
    if (method === 'delivery') return {state:'synced', round:1, executionRef:'turn-1', delivery:{id:'zip-1', kind:'bundle', entryPath:'site/index.html'}};
    if (method === 'artifacts') return [{id:'html', filename:'index.html', role:'output', sourceRef:'turn-1', evidenceMeta:{round:1}, size:42, createdAt:'2026-10-27T01:00:00Z'}];
    if (method === 'shareDelivery') return {ok:true,name:'site.zip',size:3,at:100,data:'YWJj'};
    if (method === 'artifactAction') return {ok:true,name:'index.html',size:42,at:Date.parse('2026-10-27T01:00:00Z'),data:'YWJj'};
    return {};
  });
  const opened = await api.open({chatId:'owned'});
  const index = await api.outputs(opened.ref);
  assert.equal(index.artifacts.length, 1);
  assert.equal(index.artifacts[0].at, Date.parse('2026-10-27T01:00:00Z'));
  const file = index.artifacts[0];
  assert.equal((await api.artifactAction(opened.ref,file.artifactId,'share-related')).name, 'site.zip');
  assert.equal((await api.artifactAction(opened.ref,file.artifactId,'share')).at, file.at);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(row=>row.method==='shareDelivery').args)),{taskId:'owned',deliveryId:'zip-1'});
  assert.equal(calls.filter(row=>row.method==='shareDelivery').length,1);
  api.release(opened.ref);
  await assert.rejects(api.artifactAction(opened.ref,file.artifactId,'share-related'),/关闭/);
});

test('mobile never replaces an older HTML attachment with a different turn delivery', async () => {
  let shares = 0;
  const {api} = fixture(async method => {
    if(method==='poll') return {ok:true,ref:'current-turn',status:'completed',last:0,items:[]};
    if(method==='delivery') return {state:'synced',delivery:{id:'zip',kind:'bundle',entryPath:'index.html'}};
    if(method==='artifacts') return [{id:'html',filename:'index.html',role:'output',sourceRef:'old-turn'}];
    if(method==='shareDelivery') shares++;
    return {};
  });
  const opened=await api.open({chatId:'owned'}), index=await api.outputs(opened.ref);
  assert.equal((await api.artifactAction(opened.ref,index.artifacts[0].artifactId,'share-related')).ok,false);
  assert.equal(shares,0);
});

test('PC share card gets one copy of current task outputs, retaining other authorized task indexes', () => {
  let options;
  const window={ChatMateMention:{create: value => {options=value;return value;}},
    SoduWorkMobileSession:{taskId:ref=>ref==='view'?'owned':''},
    ChatOutputLinks:{load:async()=>[]}};
  vm.runInNewContext(fs.readFileSync(path.join(source,'output-adapter.js'),'utf8'),{window,document:{addEventListener(){}}});
  window.ChatMateMention.create({context:()=>({ref:'view',taskIds:['owned','linked'],api:{}})});
  assert.deepEqual(Array.from(options.context().taskIds),['linked']);
});


test('complete delivery replaces exact manifest members once, retaining evidence and other turns', () => {
  const {window} = fixture();
  const files = [
    {artifactId:'entry',relative:'index.html',name:'index.html',size:10,sourceRef:'turn',round:2},
    {artifactId:'css',relative:'style.css',name:'style.css',size:20,sourceRef:'turn',round:2},
    {artifactId:'proof',relative:'proof.png',name:'proof.png',size:30,sourceRef:'turn'},
    {artifactId:'old',relative:'old.html',name:'old.html',size:10,sourceRef:'old'},
  ];
  const result={state:'synced',round:2,executionRef:'turn',delivery:{id:'bundle',kind:'bundle',entryPath:'index.html',filename:'site.zip',size:100,
    files:[{path:'index.html',size:10},{path:'style.css',size:20}]}};
  const index=window.SoduWorkMobileOutputs.shareIndex(files,result,'turn');
  assert.deepEqual(Array.from(index,row=>row.artifactId),['mobile-delivery:bundle','proof','old']);
  assert.equal(index[0].name,'site.zip');
  assert.equal(window.SoduWorkMobileOutputs.shareIndex(files,{state:'pending'},'turn'),files);
  assert.equal(window.SoduWorkMobileOutputs.shareIndex(files,{...result,round:3},'turn'),files);
});


test('plugin draft card reads the current authorized attachment and rejects another artifact', async () => {
  const calls = [];
  const {api} = fixture(async (method, args) => {
    calls.push([method, args]);
    if (method === 'poll') return {ok: true, status: 'failed', items: [], last: 0};
    if (method === 'artifacts') return [{id: 'draft-1', filename: 'soduwork-plugin-draft.json', role: 'output', contentType: 'application/json', size: 100}];
    if (method === 'pluginDraft') return {cancelled: true};
    return {ok: true};
  });
  const opened = await api.open({chatId: 'task-1'});
  const files = (await api.outputs(opened.ref)).files;
  assert.equal(files.length, 1);
  assert.equal(files[0].pluginDraft, true);
  assert.equal(files[0].taskId, undefined);
  assert.equal(files[0].mobileTaskId, 'task-1');
  assert.equal((await api.pluginDraft(opened.ref, files[0].artifactId)).cancelled, true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(row => row[0] === 'pluginDraft')[1])), {taskId: 'task-1', attachmentId: 'draft-1'});
  assert.equal((await api.pluginDraft(opened.ref, 'foreign')).ok, false);
  assert.equal(calls.filter(row => row[0] === 'pluginDraft').length, 1);
});

test('plugin authoring uses the shared PC contract only on its initial send', async () => {
  const sent = [];
  const {api, window} = fixture(async (method, args) => {
    if (method === 'catalog') return catalog;
    if (method === 'send' || method === 'say') {sent.push(args); return {ok: true, taskId: 'task-1'};}
    if (method === 'poll') return {ok: true, status: 'completed', items: [], last: 0};
    return {ok: true};
  });
  window.SoduWorkMobilePluginAuthoring = true;
  window.SoduWorkPluginAuthoringContract = 'PC authoring contract';
  // This existing scenario explicitly selects cloud execution.
  window.SoduWorkMobileSession.setDraftTarget({runnerId: 'cloud-test', runnerKind: 'cloud', name: 'Cloud'});
  const opened = await api.open({});
  await api.send(opened.ref, 'make report', [], {submissionId: 'first'});
  await new Promise(resolve => setImmediate(resolve));
  await api.send(opened.ref, 'improve report', [], {submissionId: 'second'});
  assert.deepEqual(sent.map(args => args.text), ['PC authoring contract\n\nmake report', 'improve report']);
  assert.equal(sent[0].userText, 'make report');
  assert.equal(sent[1].userText, undefined);
});

test('the selected PC builder keeps a bare capability description in authoring mode across turns', async () => {
  const calls = [];
  const plugin = {pluginId: 'desktop:pc:checksum:local:plugin-builder'};
  const {api, window} = fixture(async (method, args) => {
    if (method === 'catalog') return {targets: {targets: [
      {type: 'agent', remote: true, online: true, agentId: 'pi', runnerId: 'pc', runnerKind: 'work-computer'},
    ]}, models: {usable: []}};
    if (method === 'send' || method === 'say') {calls.push(args); return {ok: true, taskId: 'weather'};}
    if (method === 'poll') return {ok: true, status: 'completed', runnerId: 'pc', items: [], last: 0};
    return {ok: true};
  });
  window.SoduWorkMobileSession.setDraftTarget({runnerId: 'pc', runnerKind: 'work-computer'});
  const {ref} = await api.open({});
  for (const [text, plugins] of [['获取天气预报', [plugin]], ['增加城市参数', [plugin]],
    ['制作插件：保留原文', [plugin]], ['普通问题', []]]) {
    assert.equal((await api.send(ref, text, [], {plugins})).ok, true);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(calls.map(row => row.text), ['制作插件：获取天气预报', '制作插件：增加城市参数', '制作插件：保留原文', '普通问题']);
  assert.equal(calls[0].userText, '获取天气预报');
  assert.equal(calls[1].userText, undefined);
  assert.equal(calls[1].plugins[0].pluginId, plugin.pluginId);
  api.release(ref);
});

test('reopened builder turns recover their accepted intent when Runner history omits badges', async () => {
  const storage = new Map(), plugin = {pluginId: 'desktop:pc:v1:local:plugin-builder'};
  const items = ['dispatch:exec', 'comment:follow', 'comment:ordinary', 'comment:conflict']
    .map((admissionKey, i) => ({seq: i + 1, kind: 'user', text: 'identical', round: i + 1, admissionKey,
      ...(i === 3 ? {plugins: []} : {})}));
  const receiptKeys = ['comment:follow', 'comment:ordinary', 'comment:conflict'];
  const f = fixture(async method => {
    if (method === 'catalog') return {targets: {targets: [
      {type:'agent', remote:true, online:true, agentId:'pi', runnerId:'pc', runnerKind:'work-computer'},
    ]}, models:{usable:[]}};
    if (method === 'send') return {ok:true, taskId:'task', ref:'exec'};
    if (method === 'say') return {ok:true, admissionKey:receiptKeys.shift()};
    if (method === 'poll') return {ok:true, status:'done', runnerId:'pc', items, last:4};
    return {ok:true};
  });
  f.window.sessionStorage = {setItem: (k,v) => storage.set(k,v), getItem: k => storage.get(k)};
  const mobile = f.window.SoduWorkMobileSession;
  mobile.initialize('owner-a');
  mobile.setDraftTarget({runnerId:'pc',runnerKind:'work-computer'});
  const {ref} = await f.api.open({});
  for (const plugins of [[plugin], [plugin], [], [plugin]]) {
    assert.equal((await f.api.send(ref, 'identical', [], {plugins})).ok, true);
    await new Promise(resolve => setImmediate(resolve));
  }
  f.api.release(ref);
  for (const [owner, chatId, expected] of [
    ['owner-a','task',[true,true,false,false]], ['owner-a','other',[false,false,false,false]],
    ['owner-b','task',[false,false,false,false]],
  ]) {
    mobile.initialize(owner);
    const opened = await f.api.open({chatId});
    const rows = opened.snapshot.messages.filter(m => m.role === 'user');
    assert.deepEqual(Array.from(rows, m => Boolean(m.mobileRequestedPluginDraft)), expected);
    assert.ok(rows.every(m => m.plugins.length === 0));
    f.api.release(opened.ref);
  }
});

test('parallel catalog readers share a request and a failed request can be retried', async () => {
  let resolveCatalog, calls = 0;
  const {api, window} = fixture(method => {
    assert.equal(method, 'catalog'); calls++;
    return new Promise(resolve => {resolveCatalog = resolve;});
  });
  const first = api.runtimes(), second = api.runtimes();
  assert.equal(calls, 1);
  resolveCatalog(catalog);
  await Promise.all([first, second]);
  const third = api.runtimes();
  assert.equal(calls, 2); resolveCatalog(catalog); await third;
  let failures = 0;
  const retry = fixture(async () => {if (++failures === 1) throw Error('temporary'); return catalog;});
  await assert.rejects(retry.api.runtimes(), /temporary/);
  assert.equal((await retry.api.runtimes()).runtimes[0].id, 'opencode');
});

test('slow history restores in the background without pretending AI is running or dispatching', async () => {
  let restore; const calls = [];
  const {api, timers} = fixture((method, args) => {
    calls.push(method);
    if (method === 'workflowPoll') return new Promise(resolve => {restore = resolve;});
    if (method === 'poll') return Promise.resolve({ok: true, status: 'completed', engine: 'opencode',
      last: 1, items: [{seq: 1, kind: 'user', text: '保存的历史'}]});
    return Promise.resolve({ok: true});
  }, true);
  const opening = api.open({chatId: 'saved-history'});
  const budget = [...timers].find(timer => timer.delay === 1200);
  assert.ok(budget); budget.fn();
  const opened = await opening;
  assert.equal(opened.ok, true);
  assert.equal(opened.snapshot.status, 'loading');
  assert.equal(opened.snapshot.execution.running, false);
  assert.equal(opened.snapshot.restoring, true);
  assert.equal((await api.send(opened.ref, '追问', [])).ok, false);
  await api.cancel(opened.ref);
  assert.equal(calls.includes('say'), false); assert.equal(calls.includes('stop'), false);
  restore({ok: true, workflow: false, taskId: 'saved-history'});
  await new Promise(resolve => setImmediate(resolve));
  const restored = (await api.snapshot(opened.ref)).snapshot;
  assert.equal(restored.restoring, false); assert.equal(restored.status, 'idle');
  assert.equal(restored.messages[0].text, '保存的历史');
  api.release(opened.ref); assert.equal(timers.size, 0);
});

test('workflow restore failure keeps the view and retries before allowing a follow-up', async () => {
  let attempt = 0;
  const {api, timers} = fixture(async (method, args) => {
    if (method === 'workflowPoll') {
      if (++attempt === 1) throw Error('temporary workflow outage');
      return {ok: true, workflow: false, taskId: args.taskId};
    }
    if (method === 'poll') return {ok: true, status: 'completed', last: 0, items: []};
    return {ok: true};
  }, true);
  const opened = await api.open({chatId: 'retained-history'});
  assert.equal(opened.ok, true); assert.equal(opened.snapshot.status, 'unreachable');
  assert.equal((await api.send(opened.ref, 'retry later', [])).ok, false);
  const retry = [...timers].find(timer => timer.delay === 5000);
  assert.ok(retry); timers.delete(retry); retry.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempt, 2); assert.equal((await api.snapshot(opened.ref)).snapshot.restoring, false);
  api.release(opened.ref);
});

test('closing a slow history view ignores late restore and creates no polling timer', async () => {
  let restore;
  const {api, timers} = fixture((method) => {
    assert.equal(method, 'workflowPoll');
    return new Promise(resolve => {restore = resolve;});
  }, true);
  const opening = api.open({chatId: 'close-during-restore'});
  [...timers].find(timer => timer.delay === 1200).fn();
  const opened = await opening; api.release(opened.ref);
  restore({ok: true, workflow: false, taskId: 'close-during-restore'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 0);
});

test('temporary default runtime never dispatches Pi while the real catalog is pending', async () => {
  const {api, window} = fixture(async () => {throw Error('must not request or dispatch');});
  window.SoduWorkMobileDefaultRuntimePending = true;
  const opened = await api.open({adapterId: 'pi'});
  assert.equal(opened.ok, false); assert.match(opened.reason, /正在读取执行底座/);
});

for (const agentId of ['pi', 'opencode', 'claude', 'codex']) {
  test('authorized ' + agentId + ' dispatch, stop, follow-up and result retain the real runtime', async () => {
    let status = 'running'; const calls = [];
    const data = structuredClone(catalog); data.targets.targets[0].agentId = agentId;
    const {api, window} = fixture(async (method, args) => {
      calls.push({method, args});
      if (method === 'catalog') return data;
      if (method === 'send') return {ok: true, taskId: 'task-' + agentId};
      if (method === 'stop') {status = 'stopped'; return {ok: true};}
      if (method === 'say') {status = 'completed'; return {ok: true};}
      if (method === 'poll') return {ok: true, engine: agentId, status, last: 1,
        items: [{seq: 1, kind: 'text', text: '结果来自 ' + agentId, done: true}]};
      return {ok: true};
    });
    window.SoduWorkMobileSession.setDraftTarget({runnerId: 'cloud-test', runnerKind: 'cloud', name: 'Cloud'});
    const opened = await api.open({adapterId: agentId});
    assert.equal((await api.send(opened.ref, '执行', [], {submissionId: 'first'})).ok, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await api.send(opened.ref, '尚未停止', [])).ok, false);
    await api.cancel(opened.ref);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await api.snapshot(opened.ref)).snapshot.execution.stopped, true);
    assert.equal((await api.send(opened.ref, '继续', [], {submissionId: 'second'})).ok, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.find(row => row.method === 'send').args.agentId, agentId);
    assert.equal(calls.find(row => row.method === 'say').args.taskId, 'task-' + agentId);
    const snap = (await api.snapshot(opened.ref)).snapshot;
    assert.equal(snap.adapterId, agentId);
    assert.equal(snap.messages[0].blocks[0].text, '结果来自 ' + agentId);
    api.release(opened.ref);
  });
}

// Model availability is independent from the device Runner preparation gate.
test('model menu resolves while execution catalog is pending and failed model requests can retry', async () => {
  let resolveCatalog, resolveModels, catalogCalls = 0, modelCalls = 0;
  const {api, window} = fixture(method => {
    if (method === 'catalog') { catalogCalls++; return new Promise(resolve => {resolveCatalog = resolve;}); }
    assert.equal(method, 'models'); modelCalls++;
    return new Promise(resolve => {resolveModels = resolve;});
  });
  let directoryDone = false;
  const directory = api.runtimes().then(value => {directoryDone = true; return value;});
  const first = window.soduWorkAPI.myModels(), second = window.soduWorkAPI.myModels();
  assert.equal(modelCalls, 1); assert.equal(catalogCalls, 1);
  resolveModels(catalog.models);
  assert.equal((await first).usable[0].name, 'test-model'); await second;
  assert.equal(directoryDone, false);
  resolveCatalog(catalog); await directory;
  let attempts = 0;
  const retry = fixture(async method => {
    assert.equal(method, 'models'); if (++attempts === 1) throw Error('model temporary');
    return catalog.models;
  });
  await assert.rejects(retry.window.soduWorkAPI.myModels(), /model temporary/);
  assert.equal((await retry.window.soduWorkAPI.myModels()).usable[0].name, 'test-model');
  assert.equal(attempts, 2);
});


test('late delivery receipt refreshes the same completed view without dispatching work again', async () => {
  let reads = 0, syncs = 0;
  const events = [];
  const {api, timers} = fixture(async method => {
    if (method === 'poll') return {ok: true, ref: 'turn-1', status: 'completed', round: 1, last: 0, items: []};
    if (method === 'delivery') return ++reads === 1 ? {state: 'pending', retryable: true}
      : {state: 'synced', delivery: {id: 'late-bundle', entryPath: 'index.html'}};
    if (method === 'syncDelivery') {syncs++; return {state: 'pending', retryable: true};}
    if (method === 'artifacts') return [];
    assert.notEqual(method, 'send'); assert.notEqual(method, 'say');
    return {};
  });
  const opened = await api.open({chatId: 'task'});
  api.onEvent(event => events.push(event));
  await api.outputs(opened.ref);
  assert.equal(api.deliveryState(opened.ref).state, 'pending');
  await [...timers].find(timer => timer.delay === 1000).fn();
  assert.equal(api.deliveryState(opened.ref).delivery.id, 'late-bundle');
  assert.ok(events.some(event => event.kind === 'delivery-sync' && event.ref === opened.ref));
  assert.equal(syncs, 1, 'the delayed check only reads the receipt');
  await api.outputs(opened.ref);
  assert.equal(reads, 2, 'a complete receipt remains cached');
});

test('receipt retries are bounded and stop immediately after the view is released', async () => {
  for (const release of [false, true]) {
    let reads = 0;
    const {api, timers} = fixture(async method => {
      if (method === 'poll') return {ok: true, ref: 'turn', status: 'completed', last: 0, items: []};
      if (method === 'delivery') {reads++; return {state: 'pending', retryable: true};}
      if (method === 'syncDelivery') return {state: 'pending', retryable: true};
      if (method === 'artifacts') return [];
      return {};
    });
    const opened = await api.open({chatId: 'task'});
    await api.outputs(opened.ref);
    const first = [...timers].find(timer => timer.delay === 1000);
    if (release) api.release(opened.ref);
    await first.fn();
    if (!release) {
      const second = [...timers].find(timer => timer.delay === 3000);
      await second.fn();
      assert.equal([...timers].filter(timer => [1000, 3000].includes(timer.delay)).length, 0);
    }
    assert.equal(reads, release ? 1 : 3);
  }
});

test('opening historical HTML preserves its attachment instead of previewing the latest website', async () => {
  const calls = [];
  const {api} = fixture(async (method, args) => {
    calls.push({method, args});
    if (method === 'poll') return {ok: true, ref: 'new-turn', status: 'completed', last: 0, items: []};
    if (method === 'delivery') return {state: 'synced', delivery: {id: 'new-website', entryPath: 'index.html'}};
    if (method === 'artifacts') return [{id: 'old-html', filename: 'index.html', role: 'output', sourceRef: 'old-turn'}];
    return {ok: true};
  });
  const opened = await api.open({chatId: 'task'});
  const index = await api.outputs(opened.ref);
  await api.artifactAction(opened.ref, index.artifacts[0].artifactId, 'open');
  assert.equal(calls.some(row => row.method === 'previewDelivery'), false);
  const original = calls.find(row => row.method === 'artifactAction');
  assert.equal(original.args.attachmentId, 'old-html');
  assert.equal(original.args.taskId, 'task');
});

test('reused execution refs do not turn a previous-round HTML attachment into the latest package', async () => {
  const calls = [];
  const {api} = fixture(async (method, args) => {
    calls.push({method, args});
    if (method === 'poll') return {ok: true, ref: 'same-run', round: 2, status: 'completed', last: 0, items: []};
    if (method === 'delivery') return {state: 'synced', round: 2, executionRef: 'same-run',
      delivery: {id: 'new-website', revision: 'v2', kind: 'bundle', entryPath: 'index.html'}};
    if (method === 'artifacts') return [{id: 'old-html', filename: 'index.html', role: 'output',
      sourceRef: 'same-run', evidenceMeta: {round: 1}}];
    return {ok: true};
  });
  const opened = await api.open({chatId: 'task'});
  const index = await api.outputs(opened.ref);
  await api.artifactAction(opened.ref, index.artifacts[0].artifactId, 'open');
  const shared = await api.artifactAction(opened.ref, index.artifacts[0].artifactId, 'share-related');
  assert.equal(shared.ok, false);
  assert.equal(calls.some(row => ['previewDelivery', 'shareDelivery'].includes(row.method)), false);
  assert.equal(calls.find(row => row.method === 'artifactAction').args.attachmentId, 'old-html');
  api.release(opened.ref);
});

test('a numbered HTML original remains available before a delivery receipt exists', async () => {
  const calls = [];
  const {api} = fixture(async (method, args) => {
    calls.push({method, args});
    if (method === 'poll') return {ok: true, ref: 'run', status: 'completed', items: [], last: 0};
    if (method === 'delivery') return null;
    if (method === 'artifacts') return [{id: 'html', filename: 'index.html', role: 'output',
      sourceRef: 'run', evidenceMeta: {round: 1}}];
    return {ok: true};
  });
  const opened = await api.open({chatId: 'task'});
  const index = await api.outputs(opened.ref);
  await api.artifactAction(opened.ref, index.artifacts[0].artifactId, 'open');
  assert.equal(calls.at(-1).method, 'artifactAction');
  assert.equal(calls.at(-1).args.attachmentId, 'html');
  api.release(opened.ref);
});


test('read-only cloud snapshots preserve history and block every send path until explicitly authorized', async () => {
  let canSend = false, say = 0;
  const {api, window} = fixture(async method => {
    if (method === 'poll') return {ok:true,status:'completed',canSend,canStop:false,last:1,items:[{seq:1,kind:'user',text:'history'}]};
    if (method === 'say') {say++; return {ok:true};}
    return {};
  });
  const opened = await api.open({chatId:'cloud'});
  assert.equal(opened.snapshot.mobileAccess.canSend,false);
  assert.equal(opened.snapshot.messages[0].text,'history');
  assert.equal((await api.send(opened.ref,'keep draft',[],{submissionId:'one'})).ok,false);
  assert.equal((await api.send(opened.ref,'keep draft',[],{plugins:[{pluginId:'other'}]})).ok,false);
  assert.equal(say,0);
  canSend=true; await api.reconnect(opened.ref);
  assert.equal((await api.send(opened.ref,'keep draft',[],{submissionId:'one'})).ok,true);
  assert.equal(say,1); window.SoduWorkMobileSession.dispose();
});

test('legacy cross-device refusal persists through capability-free polls but not an explicit grant', async () => {
  let grant, say=0;
  const {api,window} = fixture(async method => {
    if(method==='poll') return {ok:true,status:'completed',...(grant===undefined?{}:{canSend:grant}),items:[],last:0};
    if(method==='say') {say++;if(say===1)throw Object.assign(Error('请先确认会话已由当前账号的云端接管'),{status:409});return {ok:true};}
    return {};
  });
  const opened=await api.open({chatId:'cloud'});
  const rejected=await api.send(opened.ref,'draft',[],{submissionId:'one'});
  assert.match(rejected.reason,/当前设备仅可查看/);
  await api.reconnect(opened.ref);
  assert.equal((await api.send(opened.ref,'draft',[],{submissionId:'two'})).ok,false);
  assert.equal(say,1);
  grant=true;await api.reconnect(opened.ref);
  assert.equal((await api.send(opened.ref,'draft',[],{submissionId:'two'})).ok,true);
  assert.equal(say,2);window.SoduWorkMobileSession.dispose();
});

test('ordinary conflicts never become cross-device permission denials', async () => {
  let say=0;
  const {api,window}=fixture(async method=>{
    if(method==='poll')return {ok:true,status:'completed',items:[],last:0};
    if(method==='say'){say++;throw Object.assign(Error('执行机暂时离线'),{status:409});}
    return {};
  });
  const opened=await api.open({chatId:'cloud'});
  await api.send(opened.ref,'draft',[],{submissionId:'one'});
  await api.send(opened.ref,'draft',[],{submissionId:'two'});
  assert.equal(say,2);assert.notEqual((await api.snapshot(opened.ref)).snapshot.mobileAccess.canSend,false);
  window.SoduWorkMobileSession.dispose();
});


test('authoring user echo precedes tools and settles without a second pending message', async () => {
  const sentAt = Date.parse('2026-10-30T09:12:37.400Z');
  let submitted;
  const {api, window} = fixture(async (method, args) => {
    if (method === 'catalog') return catalog;
    if (method === 'send') { submitted = args; return {ok: true, taskId: 'authoring-task'}; }
    if (method === 'poll') return {ok: true, status: 'done', last: 3, round: 1,
      finishedAt: '2026-10-30T09:17:58Z', items: [
        {seq: 1, kind: 'user', text: submitted.userText, at: '2026-10-30T09:12:37'},
        {seq: 2, kind: 'do', text: 'check draft', at: '2026-10-30T09:12:40'},
        {seq: 3, kind: 'say', text: 'Draft generated', at: '2026-10-30T09:17:58'},
      ]};
    return {ok: true};
  });
  window.SoduWorkMobilePluginAuthoring = true;
  window.SoduWorkPluginAuthoringContract = 'Internal instructions '.repeat(300);
  // This existing scenario explicitly selects cloud execution.
  window.SoduWorkMobileSession.setDraftTarget({runnerId: 'cloud-test', runnerKind: 'cloud', name: 'Cloud'});
  const opened = await api.open({});
  await api.send(opened.ref, 'Make a plugin', [], {submissionId: 'authoring-ui', sentAt});
  await new Promise(resolve => setImmediate(resolve));
  const snap = (await api.snapshot(opened.ref)).snapshot;
  assert.ok(submitted.text.length > 4000);
  assert.equal(snap.messages.filter(row => row.role === 'user').length, 1);
  assert.equal(snap.messages[0].text, 'Make a plugin');
  assert.equal(snap.messages[0].sentAt, sentAt);
  assert.equal(snap.tools[0].after, 0);
  assert.equal(snap.status, 'idle');
  assert.equal(snap.execution.running, false);
  assert.ok(snap.execution.terminalAt > sentAt);
  api.release(opened.ref);
});

test('missing account runtime models is explicit rather than an empty success', async () => {
  const {api} = fixture();
  await assert.rejects(api.runtimeModels('codex'), /账号模型目录/);
});


test('new conversations default to an online personal machine and send its exact target', async () => {
  const calls = [];
  const rows = [
    {type:'agent', agentId:'opencode', runnerKind:'cloud', runnerId:'cloud', online:true, remote:true},
    {type:'agent', agentId:'pi', runnerKind:'work-computer', runnerId:'pc-b', online:true, remote:true},
    {type:'agent', agentId:'pi', runnerKind:'work-computer', runnerId:'pc-a', online:true, remote:true},
    {type:'agent', agentId:'pi', runnerKind:'work-computer', runnerId:'offline', online:false, remote:true},
  ];
  const {api, window} = fixture(async (method,args) => {
    calls.push({method,args});
    if(method==='catalog') return {targets:{targets:rows},models:{usable:[]}};
    if(method==='send') return {ok:true,taskId:'personal-new'};
    if(method==='poll') return {ok:true,status:'done',last:0,items:[]};
    return {ok:true};
  });
  const runtimes = await api.runtimes();
  assert.equal(runtimes.runtimes[0].id,'pi');
  const opened = await api.open({});
  assert.equal(opened.ok,true);
  assert.equal(window.SoduWorkMobileSession.executionTarget(opened.ref).runnerId,'pc-a');
  assert.equal(calls.some(row=>row.method==='send'),false);
  assert.equal((await api.send(opened.ref,'one',[],{submissionId:'default-pc'})).ok,true);
  const sent = calls.find(row=>row.method==='send').args;
  assert.equal(sent.targetRunnerId,'pc-a');
  assert.equal(sent.targetRunnerKind,'work-computer');
  rows.reverse(); await window.SoduWorkMobileSession.directory();
  assert.equal(window.SoduWorkMobileSession.executionTarget(opened.ref).runnerId,'pc-a');
  window.SoduWorkMobileSession.setDraftTarget({runnerId:'cloud',runnerKind:'cloud',name:'Cloud'});
  const explicit=await api.open({adapterId:'opencode'});
  assert.equal(window.SoduWorkMobileSession.executionTarget(explicit.ref).runnerId,'cloud');
  window.SoduWorkMobileSession.initialize('different-account');
  assert.equal(window.SoduWorkMobileSession.draftTarget(),null);
  window.SoduWorkMobileSession.dispose();
});

test('without an online personal PC a new chat requires an explicit cloud choice', async () => {
  const calls=[];
  const {api,window}=fixture(async(method,args)=>{
    calls.push({method,args});
    if(method==='catalog') return {targets:{targets:[
      {type:'agent',agentId:'pi',runnerKind:'cloud',runnerId:'cloud',online:true,remote:true},
      {type:'agent',agentId:'pi',runnerKind:'work-computer',runnerId:'offline',online:false,remote:true}
    ]}};
    if(method==='send') return {ok:true,taskId:'explicit-cloud'};
    if(method==='poll') return {ok:true,status:'done',last:0,items:[]};
    return {ok:true};
  });
  const draft=await api.open({adapterId:'pi'});
  assert.equal(draft.ok,true);
  const blocked=await api.send(draft.ref,'no fallback',[],{submissionId:'blocked'});
  assert.equal(blocked.ok,false);assert.match(blocked.reason,/我的电脑暂不可用/);
  assert.equal(calls.some(row=>row.method==='send'),false);
  window.SoduWorkMobileSession.setDraftTarget({runnerId:'cloud',runnerKind:'cloud',name:'Cloud'});
  const opened=await api.open({adapterId:'pi'});
  assert.equal(opened.ok,true);
  assert.equal((await api.send(opened.ref,'explicit',[],{submissionId:'cloud'})).ok,true);
  assert.equal(calls.find(row=>row.method==='send').args.targetRunnerId,'cloud');
  window.SoduWorkMobileSession.dispose();
});
