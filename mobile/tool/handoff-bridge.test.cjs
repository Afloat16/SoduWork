'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const bridgePath = require('node:path').join(__dirname, '../shared-conversation/bridge.js');

test('human handoff does not time out while HTTP operations remain bounded and pagehide releases it', async () => {
  const listeners = new Map(), timers = new Map(), sent = [];
  let timerId = 0;
  const parent = {postMessage: value => sent.push(value)};
  const global = {parent, addEventListener: (key, handler) => listeners.set(key, handler)};
  const context = vm.createContext({window: global,
    location: {hash: '#channel=test', origin: 'http://local.test'}, URLSearchParams,
    setTimeout: (fn, ms) => {const id=++timerId; timers.set(id,{fn,ms}); return id;},
    clearTimeout: id => timers.delete(id),
  });
  vm.runInContext(fs.readFileSync(bridgePath,'utf8'),context);
  const form = global.SoduWorkMobileBridge.call('handoff', {taskId:'owned'});
  const formResult = assert.rejects(form, /对话已经关闭/);
  assert.equal(timers.size,0);
  const request = global.SoduWorkMobileBridge.call('catalog');
  const timeoutResult = assert.rejects(request,/请求回执超时/);
  assert.equal(timers.size,1);
  const timer = [...timers.values()][0];
  assert.equal(timer.ms,60000);
  timer.fn();
  await timeoutResult;
  assert.equal(sent.length,2);
  listeners.get('pagehide')();
  await formResult;
  await assert.rejects(global.SoduWorkMobileBridge.call('handoff'),/对话已经关闭/);
});

test('handoff accepts only matching parent reply and resolves cancellation explicitly', async () => {
  const handlers = {}, parent = {postMessage() {}};
  const global = {parent, addEventListener: (key, handler) => handlers[key] = handler};
  vm.runInNewContext(fs.readFileSync(bridgePath,'utf8'), {
    window:global, location:{hash:'#channel=safe',origin:'http://local.test'},URLSearchParams,
    setTimeout() {throw Error('handoff must not expire');},clearTimeout() {},
  });
  const pending = global.SoduWorkMobileBridge.call('handoff');
  const message = {origin:'http://local.test',source:parent,
    data:{channel:'safe',type:'soduwork-conversation-host',id:'1',result:{cancelled:true}}};
  handlers.message({...message,origin:'http://foreign.test'});
  handlers.message({...message,source:{}});
  handlers.message(message);
  assert.deepEqual(await pending,{cancelled:true});
});

test('inline work forms survive long parsing and user navigation until the host replies', async () => {
  const handlers = {}, sent = [], parent = {postMessage(value) {sent.push(value);}};
  const global = {parent, addEventListener: (key, handler) => handlers[key] = handler};
  vm.runInNewContext(fs.readFileSync(bridgePath, 'utf8'), {
    window: global, location: {hash: '#channel=form', origin: 'http://local.test'}, URLSearchParams,
    setTimeout() {throw Error('work form operations use host request timeouts');}, clearTimeout() {},
  });
  for (const operation of ['parseRequirement', 'parseAutomation', 'openRequirement', 'openAutomation']) {
    const pending = global.SoduWorkMobileBridge.call('workForm', {cardId: 'form-card', operation});
    const request = sent.at(-1);
    handlers.message({origin: 'http://local.test', source: parent, data: {
      channel: 'form', type: 'soduwork-conversation-host', id: request.id, result: {ok: true},
    }});
    assert.deepEqual(await pending, {ok: true});
  }
  const pending = global.SoduWorkMobileBridge.call('workForm', {operation: 'parseRequirement'});
  const closed = assert.rejects(pending, /对话已经关闭/);
  handlers.pagehide();
  await closed;
});
