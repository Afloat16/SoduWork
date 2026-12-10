'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../shared-conversation/selection-adapter.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const selection = (agentId = 'pi', modelName = 'first') => ({agentId, modelName, reasoningEffort: ''});
function fixture() {
  const target = (agentId, runnerId = 'runner-a', modelMode = 'managed') =>
    ({agentId, runnerId, modelMode, name: agentId, online: true, remote: true, type: 'agent'});
  const data = {targets: {targets: [target('pi'), target('opencode'), target('codex', 'runner-a', 'account'),
    target('elsewhere', 'runner-b'), {...target('offline'), online: false}]},
    models: {usable: [{name: 'first', label: 'First'}, {name: 'second', label: 'Second'}]}};
  const handle = {ref: 'view', taskId: 'task', runnerId: 'runner-a', status: 'completed',
    adapterId: 'pi', model: {name: 'first'}, activeExecutionSelection: selection()};
  const events = [], window = {AgentBrand: {LABELS: {pi: 'Pi'}}, SoduWorkMobileSnapshot: {
    project: h => ({messages: [{text: 'existing message'}], adapterId: h.adapterId,
      modelSelection: {name: h.model.name, model: h.model}})}};
  vm.runInNewContext(source, {window});
  let resourceLoader = async () => data;
  const api = window.SoduWorkMobileSelection.create({bridge: {call() {throw Error('Unexpected effect');}},
    handleOf: ref => {if (ref !== 'view' || handle.closed) throw Error('closed'); return handle;},
    resources: () => resourceLoader(), emit: (...args) => events.push(args),
    terminal: status => ['completed', 'failed', 'stopped'].includes(status)});
  return {handle, data, events, api, defaultModel: window.SoduWorkMobileSelection.defaultModel, loader: fn => {resourceLoader = fn;}};
}

test('a draft pins an explicitly chosen personal PC and cannot change location after dispatch', async () => {
  const f = fixture(); f.handle.taskId = ''; f.handle.runnerId = '';
  f.data.targets.targets.push({...f.data.targets.targets[0], runnerId: 'my-pc', runnerKind: 'work-computer', runnerName: 'My PC'});
  assert.equal((await f.api.selectTarget('view', 'my-pc', 'work-computer')).ok, true);
  assert.deepEqual(plain(f.api.sendArgs(f.handle)), {targetRunnerId:'my-pc', targetRunnerKind:'work-computer'});
  assert.deepEqual(plain((await f.api.conversationRuntimes('view')).runtimes).map(row => row.id), ['pi']);
  f.handle.taskId = 'created'; f.handle.runnerId = 'my-pc';
  assert.equal((await f.api.selectTarget('view', 'runner-a', 'cloud')).ok, false);
  assert.equal(f.handle.targetRunnerId, 'my-pc');
});

test('an unavailable or wrong-kind target never replaces an existing draft choice', async () => {
  const f = fixture(); f.handle.taskId = ''; f.handle.runnerId = '';
  f.data.targets.targets[0].runnerKind = 'cloud';
  assert.equal((await f.api.selectTarget('view', 'runner-a', 'cloud')).ok, true);
  assert.equal((await f.api.selectTarget('view', 'runner-a', 'work-computer')).ok, false);
  f.data.targets.targets[0].online = false;
  assert.equal((await f.api.selectTarget('view', 'runner-a', 'cloud')).ok, false);
  assert.equal(f.handle.targetRunnerKind, 'cloud');
});

test('runtime choices remain on the current online Runner', async () => {
  const f = fixture();
  const rows = await f.api.conversationRuntimes('view');
  assert.deepEqual(plain(rows.runtimes).map(row => row.id), ['pi', 'opencode', 'codex']);
  f.handle.runnerId = '';
  assert.equal((await f.api.conversationRuntimes('view')).ok, false);
});

test('model picker stages next turn and returns desktop model/snapshot contract', async () => {
  const f = fixture();
  const result = await f.api.selectModel('view', 'second');
  assert.equal(result.ok, true); assert.equal(result.effective, 'next-turn');
  assert.equal(result.selection.name, 'second'); assert.equal(result.selection.model.label, 'Second');
  assert.equal(result.snapshot.messages[0].text, 'existing message');
  assert.deepEqual(plain(f.handle.activeExecutionSelection), selection());
  assert.deepEqual(plain(f.api.sendArgs(f.handle)), {executionSelection: selection('pi', 'second')});
  assert.equal(f.events.length, 1);
});

test('polling active execution cannot overwrite staged choice', async () => {
  const f = fixture(); await f.api.selectModel('view', 'second');
  f.api.poll(f.handle, {runnerId: 'runner-a', activeExecutionSelection: selection()});
  assert.equal(f.handle.model.name, 'second');
  assert.equal(f.handle.activeExecutionSelection.modelName, 'first');
  assert.throws(() => f.api.poll(f.handle, {runnerId: 'runner-b'}), /执行环境发生变化/);
});

test('switching account-backed runtime clears incompatible managed model', async () => {
  const f = fixture(); const result = await f.api.selectAgent('view', 'codex');
  assert.equal(result.ok, true); assert.equal(result.adapterId, 'codex');
  assert.equal(result.selection.name, '');
  assert.deepEqual(plain(f.api.sendArgs(f.handle)), {executionSelection: selection('codex', '')});
});

test('runtime on another machine, offline target and revoked model are refused', async () => {
  const f = fixture();
  assert.equal((await f.api.selectAgent('view', 'elsewhere')).ok, false);
  assert.equal((await f.api.selectAgent('view', 'offline')).ok, false);
  assert.equal((await f.api.selectModel('view', 'removed')).ok, false);
  assert.equal(f.handle.model.name, 'first'); assert.deepEqual(plain(f.api.sendArgs(f.handle)), {});
});

test('busy and unconfirmed sends prevent staging', async () => {
  const f = fixture(); f.handle.status = 'running';
  assert.equal((await f.api.selectModel('view', 'second')).ok, false);
  f.handle.status = 'completed'; f.handle.pending = {messageId: 'uncertain'};
  assert.equal((await f.api.selectAgent('view', 'opencode')).ok, false);
});

test('catalog fetch cannot mutate a view closed or started while awaiting', async () => {
  for (const mutate of [h => {h.closed = true;}, h => {h.status = 'running';}, h => {h.pending = {}; }]) {
    const f = fixture(); let release;
    f.loader(() => new Promise(resolve => {release = resolve;}));
    const request = f.api.selectModel('view', 'second'); mutate(f.handle); release(f.data);
    assert.equal((await request).ok, false); assert.equal(f.handle.model.name, 'first');
  }
});

test('a later picker request wins when catalog responses arrive out of order', async () => {
  const f = fixture(), requests = []; f.loader(() => new Promise(resolve => requests.push(resolve)));
  const first = f.api.selectModel('view', 'second'), second = f.api.selectAgent('view', 'codex');
  requests[1](f.data); assert.equal((await second).ok, true);
  requests[0](f.data); assert.equal((await first).ok, false);
  assert.equal(f.handle.adapterId, 'codex');
});

test('only matching accepted receipt commits staged execution', async () => {
  const f = fixture(); await f.api.selectModel('view', 'second');
  for (const result of [{ok: false, acceptedSelection: selection('pi', 'second')},
    {ok: true}, {acceptedSelection: selection('pi', 'second')}, {ok: true, acceptedSelection: selection()}]) {
    assert.equal(f.api.accepted(f.handle, result), false); assert.ok(f.handle.pendingExecutionSelection);
  }
  assert.equal(f.api.accepted(f.handle, {ok: true, acceptedSelection: selection('pi', 'second')}), true);
  assert.equal(f.handle.pendingExecutionSelection, null);
  assert.deepEqual(plain(f.api.sendArgs(f.handle)), {});
});

test('old poll after acknowledgement cannot roll selection back', async () => {
  const f = fixture(); await f.api.selectModel('view', 'second');
  f.api.accepted(f.handle, {ok: true, acceptedSelection: selection('pi', 'second')});
  f.api.poll(f.handle, {activeExecutionSelection: selection()});
  assert.equal(f.handle.model.name, 'second');
  f.api.poll(f.handle, {activeExecutionSelection: selection('pi', 'second')});
  assert.equal(f.handle.selectionAwaitingObservation, null);
});

test('send arguments are immutable and cannot drift after a new selection', async () => {
  const f = fixture(); await f.api.selectModel('view', 'second');
  const args = f.api.sendArgs(f.handle);
  assert.throws(() => {args.executionSelection.modelName = 'modified';}, TypeError);
  await f.api.selectModel('view', 'first');
  assert.equal(args.executionSelection.modelName, 'second');
});

test('draft switching affects initial execution without a continuation packet', async () => {
  const f = fixture(); f.handle.taskId = ''; f.handle.runnerId = ''; f.handle.status = 'idle';
  assert.equal((await f.api.selectModel('view', 'second')).ok, true);
  assert.equal(f.handle.model.name, 'second'); assert.deepEqual(plain(f.api.sendArgs(f.handle)), {});
});


test('new draft resolves the authorized per-runtime default, never the first row',()=>{
 const f=fixture();f.data.models.defaultModel='first';f.data.models.defaultModels={pi:'second',opencode:''};
 assert.deepEqual(plain(f.defaultModel(f.data,'pi')),{name:'second',label:'Second'});
 assert.equal(f.defaultModel(f.data,'opencode'),null);
 assert.equal(f.defaultModel(f.data,'codex'),null);
 f.data.models.defaultModels={};assert.equal(f.defaultModel(f.data,'pi').name,'first');
 f.data.models.defaultModel='removed';assert.equal(f.defaultModel(f.data,'pi'),null);
 delete f.data.models.defaultModel;assert.equal(f.defaultModel(f.data,'pi'),null);
});
test('catalog hydration changes only the label, keeping staged selection through later polls',async()=>{
 const f=fixture(); f.api.refreshCatalog(f.handle,f.data);
 f.api.poll(f.handle,{engine:'pi',model:'first'});assert.equal(f.handle.model.label,'First');
 await f.api.selectModel('view','second');
 f.data.models.usable[1].label='Renamed second'; f.api.refreshCatalog(f.handle,f.data);
 f.api.poll(f.handle,{engine:'pi',model:'first'});
 assert.equal(f.handle.model.name,'second');assert.equal(f.handle.model.label,'Renamed second');
 assert.equal(f.handle.pendingExecutionSelection.modelName,'second');
 f.api.refreshCatalog(f.handle,{models:{error:'offline',usable:[]}});
 f.api.poll(f.handle,{engine:'pi',model:'first'});assert.equal(f.handle.model.label,'Renamed second');
});
test('unknown history IDs never borrow the label of a default or another model',()=>{
 const f=fixture();f.api.refreshCatalog(f.handle,f.data);
 f.api.poll(f.handle,{engine:'pi',model:'archived-model'});
 assert.equal(f.handle.model.name,'archived-model');assert.equal(f.handle.model.label,'archived-model');
});
