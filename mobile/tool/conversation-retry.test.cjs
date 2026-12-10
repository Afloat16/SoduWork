'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const source = path.resolve(__dirname, '../shared-conversation');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {let resolve; const promise = new Promise(done => {resolve = done;}); return {promise, resolve};};
function sessionFixture(call) {
  const calls = [], timers = new Set(), events = [];
  const window = {
    SoduWorkMobileBridge: {call(method, args) {
      calls.push({method, args});
      return method === 'workflowPoll' ? Promise.resolve({ok:true,workflow:false,taskId:args.taskId}) : call(method,args);
    }},
    SoduWorkRunnerMessages: require('../../client/main/agent-runtime/runner-messages'),
  };
  const sandbox = {window, document:{addEventListener(){}}, crypto, Uint8Array, btoa, Map, Set, Date,
    setTimeout(fn, delay) {const timer = {fn,delay}; timers.add(timer); return timer;},
    clearTimeout(timer) {timers.delete(timer);}};
  vm.createContext(sandbox);
  for (const name of ['snapshot.js','selection-adapter.js','workflow-adapter.js','session-adapter.js']) {
    vm.runInContext(fs.readFileSync(path.join(source,name),'utf8'),sandbox,{filename:name});
  }
  const api = window.soduWorkAPI.conversationSession;
  api.onEvent(event => events.push(event));
  return {window,api,calls,timers,events};
}
const page = {ok:true,ref:'original-runtime',engine:'pi',runnerId:'original-runner',status:'completed',last:2,
  items:[{seq:1,kind:'user',text:'原始问题'},{seq:2,kind:'text',text:'已有回复'}]};

test('offline history reconnect reads the same task and view without sending or creating work', async () => {
  let offline = true;
  const f = sessionFixture(async method => {assert.equal(method,'poll'); if(offline)throw Error('offline'); return page;});
  const opened = await f.api.open({chatId:'existing-task'});
  assert.equal(opened.ok,true); assert.equal(opened.snapshot.status,'unreachable');
  offline = false;
  const result = await f.api.reconnect(opened.ref);
  assert.equal(result.ok,true); assert.equal(result.snapshot.status,'idle');
  assert.equal(f.window.SoduWorkMobileSession.taskId(opened.ref),'existing-task');
  assert.equal(result.snapshot.messages[0].text,'原始问题');
  assert.ok(result.snapshot.messages.some(message=>message.blocks?.some(block=>block.kind==='text'&&block.text==='已有回复')));
  assert.ok(f.events.every(event=>event.ref===opened.ref));
  assert.ok(f.calls.every(row=>['workflowPoll','poll'].includes(row.method)));
  assert.ok(f.calls.every(row=>row.args.taskId==='existing-task'));
  f.window.SoduWorkMobileSession.dispose();
});

test('concurrent reconnect clicks and a pending timer share the in-flight read', async () => {
  const pending = deferred(); let count = 0;
  const f = sessionFixture(async method => {assert.equal(method,'poll'); if(++count===1)throw Error('offline'); return pending.promise;});
  const opened = await f.api.open({chatId:'existing-task'});
  const timer = [...f.timers].find(row=>row.delay===5000);
  const first = f.api.reconnect(opened.ref);
  const duplicate = await f.api.reconnect(opened.ref);
  timer.fn(); await tick();
  assert.equal(duplicate.ok,false); assert.match(duplicate.reason,/正在读取/);
  assert.equal(count,2,'only the first failed read and one retry may reach the host');
  pending.resolve(page); assert.equal((await first).ok,true);
  assert.equal([...f.timers].filter(row=>row.delay===10000).length,1);
  f.window.SoduWorkMobileSession.dispose();
});

test('releasing a view during reconnect discards the late response and cannot replay it', async () => {
  const pending = deferred(); let count = 0;
  const f = sessionFixture(async()=>{if(++count===1)throw Error('offline'); return pending.promise;});
  const opened = await f.api.open({chatId:'existing-task'}), retry = f.api.reconnect(opened.ref);
  f.api.release(opened.ref); const emitted = f.events.length;
  pending.resolve(page); assert.equal((await retry).ok,false);
  assert.equal(f.events.length,emitted);
  await assert.rejects(f.api.reconnect(opened.ref),/已关闭/);
  assert.equal(count,2); assert.equal(f.timers.size,0);
});

function retryUi() {
  const pending = deferred(), listeners = new Map(), calls = [], notices = [];
  let subscriber, ref = 'view-a', unsubscribed = false, disconnected = false;
  const host = {children:[], querySelector:()=>null, append(node){this.children.push(node);node.parent=this;}};
  const root = {querySelector(selector){return selector==='[data-chat-node="runtime-error"]' ? host : host.children.find(node=>node.dataset.mobileReconnect==='');}};
  const document = {getElementById:()=>root,createElement(){return {dataset:{},textContent:'',disabled:false,
    addEventListener(_type,fn){this.click=fn;}, remove(){this.parent.children=this.parent.children.filter(node=>node!==this);}};}};
  const window = {document,NativeChat:{sessionInfo:()=>({ref})},
    soduWorkAPI:{conversationSession:{onEvent(fn){subscriber=fn;return()=>{unsubscribed=true;};},reconnect(value){calls.push(value);return pending.promise;}}},
    addEventListener(name,fn){listeners.set(name,fn);},petSay:value=>notices.push(value)};
  const MutationObserver = class {observe(){} disconnect(){disconnected=true;}};
  vm.runInNewContext(fs.readFileSync(path.join(source,'retry-adapter.js'),'utf8'),{window,document,MutationObserver});
  return {calls,pending,notices,host,changeRef(value){ref=value;},
    event(status,value=ref){subscriber({ref:value,snapshot:{status}});},
    hide(){listeners.get('pagehide')();},closed:()=>unsubscribed&&disconnected};
}

test('retry button is clickable, disables while reading and disappears after reconnection', async () => {
  const f=retryUi(); f.event('unreachable'); await tick();
  const button=f.host.children[0]; assert.equal(button.textContent,'重新连接');assert.equal(button.disabled,false);
  const first=button.click(); const duplicate=button.click();
  assert.equal(button.disabled,true);assert.equal(button.textContent,'正在连接…');assert.deepEqual(f.calls,['view-a']);
  f.event('idle');await tick();assert.equal(f.host.children.length,0);
  f.pending.resolve({ok:true});await first;await duplicate;
  assert.equal(f.host.children.length,0);assert.deepEqual(f.notices,[]);
  f.hide();assert.equal(f.closed(),true);
});

test('retry UI reports read errors and cannot invoke an old view after navigation', async () => {
  const f=retryUi();f.event('unreachable');await tick();
  const button=f.host.children[0];const clicked=button.click();f.pending.resolve({ok:false,reason:'连接仍不可用'});await clicked;
  assert.equal(button.disabled,false);assert.equal(button.textContent,'重新连接');assert.deepEqual(f.notices,['连接仍不可用']);
  f.changeRef('view-b');await button.click();assert.deepEqual(f.calls,['view-a']);
  f.event('idle');await tick();assert.equal(f.host.children.length,0);f.hide();
});
