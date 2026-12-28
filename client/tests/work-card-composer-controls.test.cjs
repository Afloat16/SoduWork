'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));
test('draft picker keeps the original probe age and retries temporary Runner failures', async () => {
  const f = fixture();
  const checkedAt = Date.now() - 20000;
  f.api.runtimes = async () => ({ ok:true, availableRuntimes:[], checkedAt, retryable:true });
  const result = await f.controls.runtimes();
  assert.equal(result.checkedAt, checkedAt);
  assert.equal(result.retryable, true);
  f.api.runtimes = async () => ({ ok:true, availableRuntimes:[{ id:'pi' }] });
  assert.equal((await f.controls.runtimes()).retryable, undefined);
});
test('ordinary send waits for work selection persistence and rejects failed or stale saves', async()=>{
  const f=fixture(); let done;
  f.ctx._workCards={ensureDraftSelectionSaved:()=>new Promise(resolve=>{done=resolve;})};
  let finished=false;const pending=f.controls.ready().then(value=>{finished=true;return value;});
  await tick();assert.equal(finished,false);done(false);assert.equal(await pending,false);
  const stale=f.controls.ready();await tick();f.ctx._viewEpoch++;f.ctx._sessionId='other';done(true);
  assert.equal(await stale,false);
});
function fixture() {
  const calls = [], support = {schema:'soduwork.access-policy/v1', supported:true, modes:['standard','readonly','full']};let changed;
  const ctx = {_ref:'', _sessionId:'work-a', _viewEpoch:1, _snap:{workOnly:true}, _sessionOptions:{}, _paintBar(){}, _render(){}};
  const api = {runtimes:async()=>({ok:true,runtimes:[{id:'pi',displayName:'Pi',accessControl:support}, {id:'qwen',displayName:'Qwen',accessControl:support}]}),
    confirmNewChatAccess:async input=>{calls.push(['consent',input]);return {ok:true,consentId:'confirmed'};},
    revokeNewChatAccess:async input=>{calls.push(['revoke',input]);return {ok:true};}};
  ctx._api = () => api;
  const g = {window:null, crypto:require('node:crypto').webcrypto, console, setTimeout, clearTimeout,
    soduWorkAPI:{conversationSession:api,accessPreferences:{get:async()=>({ok:true,mode:'readonly'}),onChange:fn=>{changed=fn;return ()=>{};}}}, petSay:x=>calls.push(['say',x])};
  g.window=g;vm.createContext(g);
  for(const name of ['compose-surface','chat-composer-bindings']) vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/panels/'+name+'.js'),'utf8'),g);
  return {ctx,api,calls,g,support,change:value=>changed(value),controls:g.ChatComposerBindings.createDraftControls(ctx)};
}
test('a newly reserved draft shares its own runtime read without waiting for the blank composer', async () => {
  const f = fixture(), reads = [], probes = [];
  f.api.runtimes = () => new Promise(resolve => reads.push(resolve));
  f.api.probe = async id => {
    probes.push(id);
    return {ok:true, accessControl:f.support};
  };
  f.ctx._sessionId = ''; f.ctx._snap = null;
  f.controls.state();
  const blank = f.controls.runtimes();
  assert.equal(reads.length, 1);
  f.ctx._sessionId = 'draft-1'; f.ctx._snap = {workOnly:true};
  assert.equal(f.controls.state().draftId, 'draft-1');
  const current = Promise.all([f.controls.runtimes(), f.controls.runtimes()]);
  await tick();
  assert.equal(reads.length, 2, 'one discovery per draft even with concurrent callers');
  const available = [{id:'pi'}, {id:'qwen'}];
  reads[1]({ok:true, runtimes:available, availableRuntimes:available});
  const results = await Promise.race([current, tick().then(() => null)]);
  assert.ok(results, 'current callers must finish while the previous discovery is pending');
  for (const result of results) {
    assert.equal(result.ok, true);
    assert.deepEqual(result.availableRuntimes, available);
  }
  reads[0]({ok:true, runtimes:[{id:'pi'}]});
  const stale = await blank;
  assert.equal(stale.ok, false);
  assert.equal(stale.availableRuntimes, undefined);
  assert.equal((await f.controls.selectRuntime('qwen')).ok, true);
  assert.deepEqual(probes, ['qwen']);
  assert.equal(reads.length, 2);
  f.controls.destroy();
});
test('a passive ordinary chat chooses available local execution options without saving private work defaults', async () => {
  const f = fixture();
  await f.controls.runtimes();
  f.ctx._ref = 'preview-ref';
  f.ctx._sessionOptions = { adapterId: 'removed-runner' };
  f.ctx._snap = { messages: [{ role: 'assistant', text: 'Saved reply' }], localReplica: true,
    modelSelection: {}, execution: { readOnly: true, canContinueOnDevice: true } };
  f.ctx._workCards = { ensureDraftSelectionSaved() { throw Error('No write access to another account’s work draft'); } };
  assert.equal(f.controls.state().adapterId, 'pi');
  assert.equal(f.controls.state().devicePreview, true);
  assert.equal(f.controls.state().accessControl.modes.includes('full'), false);
  assert.equal(await f.controls.chooseAccess('full', 'pi', {}), false);
  assert.equal((await f.controls.selectRuntime('pi')).snapshot.messages[0].text, 'Saved reply');
  const next = f.controls.selectModel('local:replacement', 'Replacement');
  f.ctx._sessionOptions.modelName = next.selection.name;
  assert.equal(f.controls.state().selection.name, 'local:replacement', 'Passive snapshots have no runtime model selection');
  assert.equal(await f.controls.ready(), true);
  assert.equal(f.ctx._sessionOptions.accessMode, 'readonly', 'A restrictive current-account default must be retained');
  f.ctx._snap.execution.canContinueOnDevice = false;
  assert.equal(f.controls.active(), false);
  assert.equal(f.controls.selectModel('local:replacement').ok, false);
});
test('an owner preview shows the saved permission and changes it through the authorized session', async () => {
  const f = fixture();
  await f.controls.runtimes();
  f.ctx._ref = 'preview';
  const access = { adapterId: 'pi', mode: 'full' };
  f.ctx._snap = { adapterId: 'pi', localReplica: true, execution: { canContinueOnDevice: true, continuationAccess: access } };
  assert.equal(f.controls.state().accessPolicy.mode, 'full');
  assert.ok(f.controls.state().accessControl.modes.includes('full'));
  assert.equal(await f.controls.ready(), true);
  assert.equal(f.ctx._sessionOptions.accessMode, 'full');
  access.mode = 'standard'; f.ctx._sessionOptions = {};
  f.ctx._ensure = async (id, ref) => {
    assert.equal(id, 'work-a'); assert.equal(ref, 'preview');
    assert.equal(f.ctx._sessionOptions.accessMode, 'standard');
    f.ctx._ref = 'native'; f.ctx._snap = { accessPolicy: { mode: 'standard', revision: 7 } };
    return true;
  };
  const anchor = { left: 20 };
  f.api.setAccessMode = async (ref, mode, revision, options) => {
    assert.equal(ref, 'native'); assert.equal(mode, 'full'); assert.equal(revision, 7); assert.equal(options.anchor, anchor);
    return { ok: true, snapshot: { accessPolicy: { mode: 'full', revision: 8 } } };
  };
  assert.ok(await f.controls.chooseAccess('full', 'pi', anchor));
  assert.equal(f.ctx._snap.accessPolicy.revision, 8);
  assert.equal(f.calls.length, 0, 'Existing sessions use session-bound consent');
});
test('a verified Pi mode does not wait for new-chat defaults and cannot authorize an obsolete or passive handle', async () => {
  for (const scenario of ['rejected', 'readonly', 'wrong agent', 'account changed', 'late reply']) {
    const f = fixture(), original = { adapterId: 'pi', mode: 'standard' };
    f.ctx._ref = 'preview';
    f.ctx._sessionOptions = { adapterId: 'pi' };
    f.ctx._snap = { adapterId: 'pi', localReplica: true, execution: { canContinueOnDevice: true, continuationAccess: original } };
    f.g.soduWorkAPI.accessPreferences.get = () => assert.fail('verified modes must not depend on new-chat settings');
    assert.equal(f.controls.state().previewAccessMode, original.mode);
    await tick();
    assert.equal(f.controls.state().accessControl.modes.includes('full'), true);
    assert.equal(f.ctx._sessionOptions.accessMode, undefined);
    f.ctx._ensure = async () => {
      assert.equal(f.ctx._sessionOptions.accessMode, original.mode);
      if (scenario === 'rejected') return false;
      f.ctx._ref = 'verified';
      f.ctx._snap = { adapterId: scenario === 'wrong agent' ? 'qwen' : 'pi',
        execution: { readOnly: scenario === 'readonly' }, accessPolicy: { mode: 'standard', revision: 6 } };
      if (scenario === 'account changed') f.ctx._draftScopeEpoch = 2;
      return true;
    };
    const calls = [];
    f.api.setAccessMode = async (ref, mode, revision) => {
      calls.push([ref, mode, revision]);
      f.ctx._ref = 'different';
      f.ctx._snap = { adapterId: 'pi', accessPolicy: { mode: 'readonly' } };
      return { ok: true, snapshot: { accessPolicy: { mode: 'full', revision: 7 } } };
    };
    assert.equal(await f.controls.chooseAccess('full', 'pi', {}), false);
    assert.deepEqual(calls, scenario === 'late reply' ? [['verified', 'full', 6]] : []);
    if (scenario === 'late reply') assert.equal(f.ctx._snap.accessPolicy.mode, 'readonly');
    if (scenario === 'rejected') assert.equal(f.ctx._sessionOptions.accessMode, undefined);
    f.controls.destroy();
  }
});
test('an unsent restriction stays in force through native confirmation and caches only the resulting mode', async () => {
  const f = fixture(), cached = [];
  f.ctx._rememberConversationSnapshot = (id, value) => cached.push([id, value.accessPolicy.mode, value.messages]);
  f.ctx._ref = 'preview';
  f.ctx._sessionOptions = { adapterId: 'pi', accessMode: 'readonly' };
  f.ctx._snap = { adapterId: 'pi', localReplica: true, execution: { canContinueOnDevice: true,
    continuationAccess: { adapterId: 'pi', mode: 'full' } } };
  f.ctx._ensure = async () => {
    assert.equal(f.ctx._sessionOptions.accessMode, 'readonly');
    f.ctx._ref = 'native';
    f.ctx._snap = { adapterId: 'pi', messages: ['latest'], accessPolicy: { mode: 'readonly', revision: 2 } };
    return true;
  };
  f.api.setAccessMode = async (ref, mode, revision) => {
    assert.deepEqual([ref, mode, revision], ['native', 'full', 2]);
    return { ok: true, snapshot: { accessPolicy: { mode: 'full', revision: 3 }, messages: ['old'] } };
  };
  assert.equal(await f.controls.chooseAccess('full', 'pi', {}), true);
  assert.deepEqual(cached, [['work-a', 'full', ['latest']]]);
  f.controls.destroy();
});
test('opening Pi history reads its resident permissions without probing unrelated Runners until the picker opens', async () => {
  const f = fixture(), requests = [];
  f.ctx._ref = 'preview';
  f.ctx._snap = { adapterId: 'pi', localReplica: true, execution: { canContinueOnDevice: true } };
  const pi = { id: 'pi', accessControl: f.support };
  f.api.runtimes = async options => {
    requests.push(options?.catalogOnly === true ? 'catalog' : 'discovery');
    return options?.catalogOnly ? { ok: true, runtimes: [pi, { id: 'qwen' }] }
      : { ok: true, availableRuntimes: [pi, { id: 'qwen' }] };
  };
  f.controls.state();
  await tick();
  assert.deepEqual(requests, ['catalog']);
  assert.equal(f.controls.state().accessPolicy.mode, 'readonly');
  assert.equal(f.controls.state().accessControl.modes.includes('full'), false);
  assert.equal((await f.controls.selectRuntime('qwen')).ok, false);
  assert.equal((await f.controls.runtimes()).availableRuntimes.length, 2);
  assert.deepEqual(requests, ['catalog', 'discovery']);
  f.controls.destroy();
});
test('a Pi history continuation respects the current permission while unrelated Runner discovery is pending', async () => {
  const f = fixture();
  f.ctx._ref = 'preview';
  f.ctx._snap = { adapterId: 'pi', execution: { canContinueOnDevice: true } };
  let finishDiscovery, finishPreference, preferenceReads = 0;
  f.api.runtimes = () => new Promise(resolve => { finishDiscovery = resolve; });
  f.g.soduWorkAPI.accessPreferences.get = () => {
    preferenceReads++;
    return new Promise(resolve => { finishPreference = resolve; });
  };
  f.controls.state();
  const ready = f.controls.ready();
  await tick();
  void f.controls.runtimes(true);
  assert.equal(await Promise.race([ready, tick().then(() => 'waiting')]), 'waiting');
  finishPreference({ ok: true, mode: 'readonly' });
  assert.equal(await Promise.race([ready, tick().then(() => 'waiting')]), true);
  assert.equal(preferenceReads, 1);
  assert.equal(f.ctx._sessionOptions.accessMode, 'readonly');
  finishDiscovery({ ok: true, runtimes: [{ id: 'pi' }] });
  await tick();
  f.controls.destroy();
});
test('switching away from Pi during its permission read preserves the newly selected runtime', async () => {
  const f = fixture();
  f.ctx._ref = 'preview';
  f.ctx._snap = { adapterId: 'pi', execution: { canContinueOnDevice: true } };
  let releasePreference, releaseDiscovery;
  f.g.soduWorkAPI.accessPreferences.get = () => new Promise(resolve => { releasePreference = resolve; });
  f.api.runtimes = () => new Promise(resolve => { releaseDiscovery = resolve; });
  const ready = f.controls.ready();
  await tick();
  f.ctx._snap.adapterId = 'qwen';
  f.change({ mode: 'readonly' });
  releasePreference({ ok: true, mode: 'standard' });
  assert.equal(await ready, false);
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  const runnerReady = f.controls.ready();
  await tick();
  assert.equal(await Promise.race([runnerReady, tick().then(() => 'waiting')]), 'waiting');
  releaseDiscovery({ ok: true, runtimes: [{ id: 'qwen' }], availableRuntimes: [{ id: 'qwen' }] });
  assert.equal(await runnerReady, true);
  assert.equal(f.ctx._sessionOptions.accessMode, 'readonly');
  f.controls.destroy();
});
test('a reopened form keeps its selected mode through discovery and saves later changes without consent IDs', async () => {
  const f = fixture(), selections = [];
  f.ctx._snap.devicePage = true;
  f.ctx._sessionOptions = { adapterId: 'pi', accessMode: 'standard', modelName: 'account-model', modelProviderId: 'provider' };
  f.ctx._workCards = { saveDraftSelection: () => selections.push(f.ctx._sessionOptions.accessMode) };
  const original = f.api.runtimes;
  const reads = [];
  f.api.runtimes = async query => { reads.push(query); return original(); };
  assert.equal(f.controls.state().previewAccessMode, 'standard');
  assert.equal(f.controls.state().accessPolicy, null);
  await tick();
  assert.equal(f.controls.state().accessPolicy.mode, 'standard');
  assert.equal(f.controls.state().selection.providerId, 'provider');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].catalogOnly, true);
  assert.equal(await f.controls.chooseAccess('readonly', 'pi', {}), true);
  assert.deepEqual(selections, ['readonly']);
  assert.equal(f.controls.state().accessPolicy.mode, 'readonly');
  f.controls.destroy();
});

test('opening a saved Runner form keeps its request visible without probing or granting access', async () => {
  const f = fixture();
  f.ctx._snap = {adapterId:'qwen', workOnly:true, devicePage:true};
  f.ctx._sessionOptions = {adapterId:'qwen', accessMode:'readonly'};
  let discoveries = 0;
  f.api.runtimes = async () => { discoveries++; return {ok:true, availableRuntimes:[]}; };
  assert.equal(f.controls.state().previewAccessMode, 'readonly');
  assert.equal(discoveries, 0);
  f.controls.prepareAccess();
  await tick();
  assert.equal(discoveries, 1);
  assert.equal(f.controls.state().accessPolicy, null);
  assert.equal(f.controls.state().accessControl, null);
  assert.equal(f.controls.state().previewAccessMode, 'readonly');
  f.controls.destroy();
});

test('a saved Runner draft previews supported device defaults without probing or enabling access changes', async () => {
  const f = fixture(), reads = [];
  f.ctx._snap = {adapterId:'qwen', workOnly:true, devicePage:true};
  f.ctx._sessionOptions = {adapterId:'qwen'};
  const original = f.api.runtimes;
  f.api.runtimes = async query => { reads.push(query); return original(); };
  f.controls.state();
  await tick();
  assert.equal(f.controls.state().previewAccessMode, 'readonly');
  assert.equal(f.controls.state().accessPolicy, null);
  assert.equal(f.controls.state().accessControl, null);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].catalogOnly, true);
  f.change({mode:'standard'});
  assert.equal(f.controls.state().previewAccessMode, 'standard');
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  f.controls.prepareAccess();
  await tick();
  assert.equal(reads.length, 2);
  assert.equal(reads[1]?.catalogOnly, undefined);
  f.controls.destroy();
});

test('unsupported Runners do not inherit a misleading access label from the catalog', async () => {
  const f = fixture();
  f.ctx._snap = {adapterId:'custom', workOnly:true, devicePage:true};
  f.ctx._sessionOptions = {adapterId:'custom'};
  f.api.runtimes = async () => ({ok:true, runtimes:[{id:'custom', accessControl:{...f.support, modes:['full']}}]});
  f.controls.state();
  await tick();
  assert.equal(f.controls.state().previewAccessMode, undefined);
  assert.equal(f.controls.state().accessPolicy, null);
  f.controls.destroy();
});

test('a local Pi form still has its built-in permission contract while the optional probe warms up', async () => {
  const f = fixture();
  f.api.runtimes = async () => ({ok:true, availableRuntimes:[{id:'pi', availability:{ok:true}, accessControl:f.support}]});
  f.controls.state(); await tick();
  assert.equal(f.controls.state().accessPolicy.mode, 'readonly');
  f.controls.destroy();
});

test('legacy device forms without a saved permission follow the current device preference', async () => {
  const f = fixture();
  f.ctx._snap.devicePage = true;
  f.ctx._sessionOptions = { adapterId: 'pi' };
  f.controls.state(); await tick();
  assert.equal(f.controls.state().accessPolicy.mode, 'readonly');
  f.change({ mode: 'standard' });
  assert.equal(f.controls.state().accessPolicy.mode, 'standard');
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  f.controls.destroy();
});

test('仅表单会话的控件继承系统权限，无需打开执行底座', async()=>{
  const f=fixture();assert.equal(f.controls.state().draftOnly,true);await tick();
  assert.equal(f.controls.state().accessPolicy.mode,'readonly');
  assert.equal(f.controls.state().accessControl.supported,true);
  assert.equal(f.controls.state().draftId,'work-a');
  assert.equal(f.calls.length,0);
});
test('草稿 Agent/模型选择只返回同一会话的选项，完全访问沿用一次性确认', async()=>{
  const f=fixture();await f.controls.runtimes();f.controls.state();await tick();
  const agent=await f.controls.selectRuntime('pi');assert.equal(agent.ok,true);assert.equal(agent.snapshot.workOnly,true);
  assert.equal(agent.adapterId,'pi');assert.equal(f.ctx._sessionId,'work-a');
  const model=f.controls.selectModel('chosen','所选模型','provider-b');assert.equal(model.selection.name,'chosen');
  assert.equal(model.selection.providerId,'provider-b');
  assert.equal(await f.controls.chooseAccess('full','pi',{}),true);
  assert.equal(f.ctx._sessionOptions.accessMode,'full');assert.equal(f.ctx._sessionOptions.accessConsentId,'confirmed');
  assert.equal(f.calls.filter(x=>x[0]==='consent').length,1);
  await f.controls.chooseAccess('standard','pi',{});await tick();
  assert.equal(f.ctx._sessionOptions.accessMode,'standard');assert.equal(f.ctx._sessionOptions.accessConsentId,undefined);
});
test('已运行会话不提供草稿选择，切走时迟到确认不能改新页面', async()=>{
  const f=fixture();f.controls.state();await tick();let done;
  f.api.confirmNewChatAccess=()=>new Promise(resolve=>{done=resolve;});
  const choice=f.controls.chooseAccess('full','pi',{});await tick();
  f.ctx._viewEpoch++;f.controls.destroy();f.ctx._sessionOptions={};
  done({ok:true,consentId:'stale'});assert.equal(await choice,false);
  assert.deepEqual(f.ctx._sessionOptions,{});
  f.ctx._ref='running';assert.equal(f.controls.active(),false);assert.deepEqual({...f.controls.state()},{});
});

test('空白页已绑定控件后进入表单历史，复用 DOM 仍能选择执行选项', async()=>{
  const f=fixture();f.ctx._sessionId='';f.ctx._snap=null;
  assert.equal(f.controls.active(),true);
  const initialDraftId = f.controls.state().draftId;
  await f.controls.runtimes(); await tick();
  assert.equal(f.controls.selectModel('preselected','预选模型').selection.name,'preselected');
  f.ctx._viewEpoch++;
  assert.notEqual(f.controls.state().draftId,initialDraftId,'new blank views cannot reuse an old picker identity');
  f.ctx._viewEpoch++;f.ctx._sessionId='history-work';f.ctx._snap={workOnly:true};
  assert.equal(f.controls.state().draftOnly,true);await tick();
  assert.equal((await f.controls.selectRuntime('pi')).ok,true);
  assert.equal(f.controls.state().accessPolicy.mode,'readonly');
});

test('已有存档但尚未恢复运行状态时不能当作空白草稿接管选择',()=>{
  const f=fixture();f.ctx._snap=null;
  assert.equal(f.controls.active(),false);
  assert.equal(f.controls.selectModel('wrong','错误选择').ok,false);
  f.ctx._snap={workOnly:false};assert.equal(f.controls.active(),false);
  f.ctx._snap={workOnly:true};assert.equal(f.controls.active(),true);
  f.ctx._ref='live';assert.equal(f.controls.active(),false);
});

test('复用控件切到另一表单时，旧权限确认不能污染新表单或阻塞发送', async()=>{
  const f=fixture();f.controls.state();await tick();let done;
  f.api.confirmNewChatAccess=()=>new Promise(resolve=>{done=resolve;});
  const choice=f.controls.chooseAccess('full','pi',{});await tick();
  f.ctx._viewEpoch++;f.ctx._sessionId='work-b';f.ctx._sessionOptions={};f.controls.state();
  assert.equal(await Promise.race([f.controls.ready(),tick().then(()=>false)]),true);
  done({ok:true,consentId:'stale'});assert.equal(await choice,false);
  assert.deepEqual(f.ctx._sessionOptions,{});
});

test('系统默认权限超出 Agent 能力时不显示未实际生效的权限', async()=>{
  const f=fixture();f.support.modes=['standard'];f.controls.state();await tick();
  assert.equal(f.controls.state().accessPolicy,null);
});

test('迟到偏好读取不能覆盖更新，显式权限始终优先', async()=>{
  const f=fixture();let done;f.g.soduWorkAPI.accessPreferences.get=()=>new Promise(resolve=>{done=resolve;});
  f.controls.state();await tick();f.change({mode:'full'});done({ok:true,mode:'readonly'});await tick();
  assert.equal(f.controls.state().accessPolicy.mode,'full');
  await f.controls.chooseAccess('standard','pi',{});f.change({mode:'readonly'});
  assert.equal(f.controls.state().accessPolicy.mode,'standard');
});

test('a passive device page displays its badge without fetching or granting saved access', async () => {
  const f = fixture(), calls = [];
  const runtimes = f.api.runtimes;
  f.api.runtimes = async query => { calls.push(query); return runtimes(); };
  f.ctx._ref = 'device-page-example';
  f.ctx._snap = { adapterId: 'pi', devicePage: true, previewAccessMode: 'full', execution: { canContinueOnDevice: true } };
  const state = f.controls.state();
  assert.equal(state.previewAccessMode, 'full');
  assert.equal(state.accessPolicy, null);
  assert.equal(calls.length, 0);
  f.controls.prepareAccess();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].catalogOnly, true);
  assert.ok(!f.controls.state().accessControl.modes.includes('full'));
  assert.equal(await f.controls.ready(), true);
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  f.controls.destroy();
});
