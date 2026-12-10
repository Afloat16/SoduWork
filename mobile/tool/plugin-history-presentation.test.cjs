'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHarness} = require('./native-composer-harness.cjs');

const first = {pluginId:'local:builder',name:'Historical builder',version:'1.4.4',scopeLabel:'仅自己'};
const second = {pluginId:'organization:report',name:'Historical report',version:'2.1',scopeLabel:'企业共享'};
const user = (seq, text, plugins) => ({seq,kind:'user',text,plugins,round:seq,
  at:`2026-11-19T00:00:0${seq}Z`});
const plain = value => JSON.parse(JSON.stringify(value));

async function history(t, items) {
  const f = await createHarness(t, {respond(method) {
    if (method === 'ready') return {scope:'fixture:owner',identity:'fixture:owner:device',
      taskId:'plugin-history',nativeComposer:true,locale:'zh-CN',executionMode:'cloud'};
    if (method === 'workflowPoll') return {ok:true,workflow:false,taskId:'plugin-history'};
    if (method === 'poll') return {ok:true,status:'done',engine:'pi',runnerId:'fixture-pc',
      canSend:true,seq:items.length,last:items.length,items};
    if (method === 'plugins') return {items:[
      {...first,name:'Current catalog builder',version:'9.9',personal:true,installed:true},
      {...second,name:'Current catalog report',version:'9.9',installed:true},
    ]};
  }});
  await f.until(() => f.doc.querySelectorAll('.nmsg.user').length === items.length);
  return f;
}

test('cold history and reopening retain each turn plugin badge without inheriting or replacing versions', async t => {
  const items = [
    user(1, 'First plugin turn', [{...first,instructions:'MUST_NOT_PROJECT',credential:'MUST_NOT_PROJECT'}]),
    user(2, 'Another plugin turn', [second]),
    user(3, 'Ordinary turn', undefined),
  ];
  for (const opening of ['initial', 'reopened']) {
    const f = await history(t, items);
    const rows = [...f.doc.querySelectorAll('.nmsg.user')];
    assert.deepEqual(rows.map(row => [...row.querySelectorAll('.nmessage-plugin')].map(badge => badge.title)), [
      ['Historical builder · 仅自己 · v1.4.4'], ['Historical report · 企业共享 · v2.1'], [],
    ], opening);
    await f.until(() => f.calls.some(call => call.method === 'plugins'));
    const ref = f.w.NativeChat.sessionInfo().ref;
    const snapshot = (await f.w.soduWorkAPI.conversationSession.snapshot(ref)).snapshot;
    assert.deepEqual(plain(snapshot.messages.filter(row => row.role === 'user').map(row => row.plugins)), [[first], [second], []]);
    assert.doesNotMatch(JSON.stringify(snapshot), /MUST_NOT_PROJECT/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...f.doc.querySelectorAll('.nmsg.user .nmessage-plugin')].map(badge => badge.title),
      ['Historical builder · 仅自己 · v1.4.4', 'Historical report · 企业共享 · v2.1']);
    assert.doesNotMatch([...f.doc.querySelectorAll('.nmsg.user')].map(row => row.textContent).join('\n'), /Current catalog|9\.9/);
    assert.equal(f.calls.filter(call => ['send','say','workflowStart','desktopPluginSend'].includes(call.method)).length, 0);
    assert.deepEqual(f.errors, []);
    await f.close();
  }
});

test('malformed historical plugin metadata cannot crash rendering or copy non-public fields', async t => {
  const valid = {pluginId:'custom:plugin',name:'Custom scope plugin',version:'3',scopeLabel:'项目组 · 特殊共享范围'};
  const f = await history(t, [
    user(1, 'Malformed container', {pluginId:'not-an-array'}),
    user(2, 'Mixed metadata', [null,false,[],{name:'Missing identity'},{pluginId:7},{pluginId:'  '},
      {...valid,inputs:{secret:'MUST_NOT_PROJECT'},grants:['MUST_NOT_PROJECT']},
      {pluginId:'local:fallback',name:{unsafe:true},version:['invalid'],scopeLabel:null}]),
  ]);
  const ref = f.w.NativeChat.sessionInfo().ref;
  const snapshot = (await f.w.soduWorkAPI.conversationSession.snapshot(ref)).snapshot;
  assert.deepEqual(plain(snapshot.messages.map(row => row.plugins)), [[], [valid,
    {pluginId:'local:fallback',name:'',version:'',scopeLabel:''}]]);
  const rows = [...f.doc.querySelectorAll('.nmsg.user')];
  assert.equal(rows[0].querySelectorAll('.nmessage-plugin').length, 0);
  assert.deepEqual([...rows[1].querySelectorAll('.nmessage-plugin')].map(badge => badge.title),
    ['Custom scope plugin · 项目组 · 特殊共享范围 · v3', 'Plugin']);
  assert.doesNotMatch(JSON.stringify(snapshot), /MUST_NOT_PROJECT|unsafe/);
  assert.equal(f.calls.filter(call => ['send','say','workflowStart'].includes(call.method)).length, 0);
  assert.deepEqual(f.errors, []);
});
