'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const plain = value => JSON.parse(JSON.stringify(value));
const messageText = message => message.text || (message.blocks || []).filter(block => block.kind === 'text').map(block => block.text || '').join('');
function fixture() {
  const handle = {ref: 'view', taskId: '', status: 'idle'}, calls = [];
  const run = {id: 'run', taskId: 'task', state: 'running', nodes: []};
  const window = {SoduWorkRunnerMessages: require('../../client/main/agent-runtime/runner-messages')};
  const sandbox = vm.createContext({window, Map, Set, Date});
  for (const file of ['snapshot.js', 'workflow-adapter.js']) vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../shared-conversation', file), 'utf8'), sandbox);
  const receipt = () => ({ok: true, workflow: true, requestId: 'request', taskId: 'task', runId: 'run', phase: 'started', run});
  let respond = async () => receipt();
  const api = window.SoduWorkMobileWorkflow.create({
    bridge: {async call(method, args) {calls.push({method, args}); return respond(method, args);}},
    handleOf(ref) {if (ref !== 'view' || handle.closed) throw Error('closed'); return handle;},
  });
  const plugins = [{pluginId: 'plugin', version: '1', name: '流程', inputValues: {count: 2}}];
  return {handle, run, calls, api, plugins, receipt, response: fn => {respond = fn;},
    start: (options = {}) => api.start(handle, '原始需求', plugins, {submissionId: 'request', ...options})};
}
const node = (id, ref, state = 'running') => ({id, name: id, type: 'ai', state, executor: {ref}});
const log = (id, ref, text) => ({key: id + ':' + ref, nodeId: id, ref, page: {
  ok: true, ref, last: 1, engine: 'pi', model: 'test-model', status: 'completed', items: [{seq: 1, kind: 'say', text}],
}});

test('catalog exposes only unambiguous runnable workflow, preserving original inputs', () => {
  const f = fixture();
  const row = {pluginId: 'plugin', bindingId: 'binding', version: '1', name: '流程', runnable: true,
    capabilities: {hasWorkflow: true}, inputs: [{key: 'count', type: 'number', required: true}]};
  assert.deepEqual(plain(f.api.catalog({items:[{...row,entrypoints:{conversation:false}}]}).items),[]);
  const result = f.api.catalog({items: [row, {...row,entrypoints:{conversation:false}}, {...row, pluginId: 'blocked', runnable: false},
    {...row, pluginId: 'direct', capabilities: {hasWorkflow: false}}]});
  assert.equal(result.items[0].conversationUse.available, true);
  assert.deepEqual(plain(result.items[0].inputs), row.inputs);
  assert.equal(result.items[1].installed, false); assert.equal(result.items[2].installed, false);
  assert.ok(f.api.catalog({items: [row, {...row, bindingId: 'second'}]}).items.every(item => !item.conversationUse.available));
});

test('first workflow stays in current handle and preserves structured inputs', async () => {
  const f = fixture(); assert.equal((await f.start()).ok, true);
  assert.equal(f.handle.taskId, 'task'); assert.equal(f.handle.workflow.runId, 'run');
  assert.equal(f.calls[0].method, 'workflowStart');
  assert.deepEqual(plain(f.calls[0].args.plugins[0].inputValues), {count: 2});
  assert.equal(f.handle.workflow.instruction, '原始需求'); assert.equal(f.handle.pending, null);
});

test('attachments, skills, multiple plugins and existing task never dispatch', async () => {
  const f = fixture();
  assert.equal((await f.start({files: [{name: 'file'}]})).ok, false);
  assert.equal((await f.start({skills: ['skill']})).ok, false);
  assert.equal((await f.api.start(f.handle, 'text', [...f.plugins, ...f.plugins], {submissionId: 'id'})).ok, false);
  f.handle.taskId = 'existing'; assert.equal((await f.start()).ok, false); assert.equal(f.calls.length, 0);
});

test('uncertain send retains original request and blocks changed contents', async () => {
  const f = fixture(); f.response(async () => {throw Error('lost receipt');});
  assert.equal((await f.start()).ok, false);
  assert.equal((await f.api.start(f.handle, 'other', f.plugins, {submissionId: 'other'})).ok, false);
  assert.equal(f.calls.length, 1);
  f.response(async () => f.receipt()); assert.equal((await f.start({submissionId: 'new-ui-id'})).ok, true);
  assert.equal(f.calls[1].args.requestId, 'request');
});

test('host may confirm original persisted request after a page reload', async () => {
  const f = fixture(); f.response(async () => ({...f.receipt(), requestId: 'persisted-old'}));
  assert.equal((await f.start()).ok, true); assert.equal(f.handle.workflow.requestId, 'persisted-old');
});

test('pending receipt shows registration and never invents an AI transcript', async () => {
  const f = fixture(); f.response(async () => ({...f.receipt(), phase: 'pending', runId: '', run: null}));
  assert.equal((await f.start()).ok, true);
  const snapshot = f.api.project(f.handle);
  assert.equal(snapshot.workflowState, 'pending'); assert.equal(snapshot.execution.running, true);
  assert.equal(snapshot.messages.length, 2); assert.match(snapshot.messages[1].text, /等待登记/);
  await assert.rejects(f.api.cancel(f.handle), /回执尚未确认/);
});

test('run state remains authority even when all observed AI logs are completed', async () => {
  const f = fixture(); f.run.nodes = [node('a', 'ref-a'), node('b', 'ref-b')]; await f.start();
  f.response(async () => ({...f.receipt(), sessions: [log('a', 'ref-a', 'A结果'), log('b', 'ref-b', 'B结果')]}));
  await f.api.poll(f.handle);
  const snapshot = f.api.project(f.handle);
  assert.equal(snapshot.execution.running, true);
  assert.ok(snapshot.messages.some(m => messageText(m) === 'A结果')); assert.ok(snapshot.messages.some(m => messageText(m) === 'B结果'));
  assert.equal(f.handle.workflow.sessions.size, 2);
  await f.api.poll(f.handle);
  assert.deepEqual(plain(f.calls.at(-1).args.since), {'a:ref-a': 1, 'b:ref-b': 1});
});

test('new node after initial poll does not get lost behind first node ref', async () => {
  const f = fixture(); f.run.nodes = [node('a', 'ref-a')]; await f.start();
  f.response(async () => ({...f.receipt(), sessions: [log('a', 'ref-a', 'first')]})); await f.api.poll(f.handle);
  f.run.nodes.push(node('b', 'ref-b'));
  f.response(async () => ({...f.receipt(), sessions: [log('b', 'ref-b', 'second')]})); await f.api.poll(f.handle);
  const messages = f.api.project(f.handle).messages;
  assert.ok(messages.some(m => messageText(m) === 'first')); assert.ok(messages.some(m => messageText(m) === 'second'));
});

test('pure script output and failure are genuine workflow records with stopped state', async () => {
  const f = fixture(); f.run.state = 'failed'; f.run.error = '执行失败原因';
  f.run.nodes = [{id: 'script', type: 'script', name: '检查', state: 'failed', output: {text: '真实检查输出'}, error: '脚本错误'}];
  await f.start(); const snapshot = f.api.project(f.handle);
  assert.equal(snapshot.execution.running, false); assert.equal(snapshot.execution.stopped, true);
  assert.ok(snapshot.messages.some(m => m.text.includes('真实检查输出')));
  assert.ok(snapshot.messages.some(m => m.text.includes('执行失败原因')));
});

test('restore distinguishes plain conversations and resumes workflow with independent cursors', async () => {
  const f = fixture(); f.handle.taskId = 'task';
  f.response(async () => ({ok: true, workflow: false, taskId: 'task'}));
  assert.equal(await f.api.restore(f.handle), false); assert.equal(f.handle.workflow, undefined);
  f.run.nodes = [node('n', 'restored-ref')];
  f.response(async () => ({...f.receipt(), sessions: [log('n', 'restored-ref', '恢复的真实记录')]}));
  assert.equal(await f.api.restore(f.handle), true);
  assert.ok(f.api.project(f.handle).messages.some(m => messageText(m) === '恢复的真实记录'));
});

test('foreign task or node logs fail rather than being merged into current conversation', async () => {
  const f = fixture(); await f.start();
  f.response(async () => ({...f.receipt(), taskId: 'foreign'}));
  await assert.rejects(f.api.poll(f.handle), /回执与当前对话不一致/);
  f.response(async () => ({...f.receipt(), sessions: [log('foreign', 'foreign-ref', 'hidden')]}));
  await assert.rejects(f.api.poll(f.handle), /节点日志与工作流不一致/);
  assert.equal(f.handle.workflow.sessions.size, 0);
});

test('cancel targets run and uses returned cancellation state', async () => {
  const f = fixture(); await f.start(); f.run.state = 'cancelled';
  await f.api.cancel(f.handle);
  assert.equal(f.calls.at(-1).method, 'workflowCancel'); assert.equal(f.calls.at(-1).args.runId, 'run');
  assert.equal(f.api.project(f.handle).execution.stopped, true);
});

test('late response after closed view cannot install workflow state', async () => {
  const f = fixture(); let finish; f.response(() => new Promise(resolve => {finish = resolve;}));
  const started = f.start(); f.handle.closed = true; finish(f.receipt());
  assert.equal((await started).ok, false); assert.equal(f.handle.taskId, '');
});
