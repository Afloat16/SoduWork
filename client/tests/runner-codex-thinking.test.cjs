'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const native = require('../main/agent-runtime/native-model-catalog');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter, getRunnerSessionDetails, _uuidV5 } = require('../main/agent-runtime/runner-adapter');
const { preference } = require('../main/conversation/model-selection');
const wait = async check => { for (let n = 0; n < 300; n++) { if (check()) return; await new Promise(r => setTimeout(r, 10)); } throw Error('Fixture did not settle'); };

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-codex-thinking-'));
  const app = { getPath: () => root }, alias = 'codex-reasoning-fixture';
  const ref = _uuidV5('9af442c8-cd1d-4b91-a668-22da2b2635bf', 'chat:' + alias + ':codex');
  const rows = [
    { id: 'balanced', reasoningLevels: ['low', 'medium', 'high', 'xhigh'], defaultReasoning: 'high' },
    { id: 'limited', reasoningLevels: ['low', 'high'], defaultReasoning: 'high' },
    { id: 'single', reasoningLevels: ['low'], defaultReasoning: 'low' },
    { id: 'plain', reasoningLevels: [], defaultReasoning: '' },
  ];
  t.mock.method(native, 'list', () => ({ ok: true, models: rows }));
  const calls = [], sessions = [];
  let turn = 0, hold = false, accepted = {}, failure = null;
  const adapter = createRunnerRuntimeAdapter({ app, runtimeSpec: catalog.runtime(options.adapterId || 'codex'),
    runnerRuntime: { async rpc(op, input) {
      calls.push({ op, input });
      if (op === 'runtime.detect') return { ok: true, data: {} };
      if (op === 'job.stop') return { ok: true, data: { ok: true } };
      if (op === 'job.dispatch') {
        turn++; accepted = { agentId: 'codex', modelName: input.cfg.codex_model, reasoningEffort: input.cfg.codex_reasoning_effort || '' };
        return { ok: true, data: { ref } };
      }
      if (op === 'job.comment') {
        turn++; accepted = input.executionSelection || accepted;
        return { ok: true, data: { ok: true, acceptedSelection: accepted } };
      }
      if (op === 'job.session') return { ok: true, data: { status: hold ? 'running' : 'done', round: turn, ...failure,
        activeExecutionSelection: accepted, items: turn ? [{ seq: turn, kind: 'say', text: 'Reply ' + turn }] : [] } };
      throw Error('Unexpected fixture operation: ' + op);
    } }, modelConfig: { fetchModel: async (_identity, name) => ({ ok: true, model: { id: name } }) } });
  const open = async (resume = false, extra = {}) => {
    const session = await adapter[resume ? 'resumeSession' : 'createSession']({ native: { runner: { openOptions: {
      app, cwd: root, ref: alias, ...(resume ? { resumePath: ref } : { modelName: 'balanced' }), ...extra,
    } } } });
    sessions.push(session); return { session, handle: getRunnerSessionDetails(session).handle };
  };
  t.after(async () => { for (const session of sessions) await session.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  return { ...(await open()), app, ref, root, rows, calls, open,
    hold(value) { hold = value; }, reject(value) { failure = value; },
    requests: () => calls.filter(row => ['job.dispatch', 'job.comment'].includes(row.op)) };
}

test('Codex exposes the selected native model levels, resets to the shared default and rejects unsupported efforts', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.session.snapshot().thinking, { supported: true, enabled: true, level: 'medium',
    levels: ['low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' });
  assert.equal((await f.handle.setThinkingLevel('xhigh')).ok, true);
  for (const level of ['off', 'ultra', true, 'high\n']) assert.equal((await f.handle.setThinkingLevel(level)).ok, false);
  assert.equal(f.session.snapshot().thinking.level, 'xhigh');
  assert.equal((await f.handle.setThinkingLevel('')).thinking.level, 'medium');
  assert.equal((await f.handle.selectModel('limited')).thinking.level, 'high');
  assert.equal((await f.handle.selectModel('single')).thinking.level, 'low');
  assert.equal((await f.handle.selectModel('plain')).thinking.supported, false);
  assert.equal((await f.handle.setThinkingLevel('high')).ok, false);
});

test('Codex reasoning preferences survive model selection and reopening without changing legacy model records', async t => {
  const f = await fixture(t);
  assert.equal((await f.handle.setThinkingLevel('high')).ok, true);
  assert.equal((await f.handle.selectModel('limited')).thinking.level, 'high');
  await f.session.dispose();
  const restored = await f.open(true, { reasoningEffort: 'medium' });
  assert.equal(restored.session.snapshot().modelSelection.name, 'limited');
  assert.equal(restored.session.snapshot().thinking.level, 'high');
  const legacy = preference(f.app, 'legacy-only-name'); legacy.write('balanced');
  assert.equal(legacy.read(), 'balanced');
  assert.equal((await f.open(false, { ref: 'legacy', reasoningEffort: 'ultra' })).session.snapshot().thinking.level, 'medium');
});

test('explicitly replacing a same-name route drops the previous provider effort', async t => {
  const f = await fixture(t);
  await f.session.dispose();
  const stored = preference(f.app, f.ref);
  stored.write('balanced', 'high', 'retired-provider');
  const restored = await f.open(true, { modelName: 'balanced', modelProviderId: '' });
  assert.equal(restored.session.snapshot().thinking.level, 'medium');
  assert.deepEqual(stored.readSelection(), { name: 'balanced', reasoningEffort: 'medium' });
});

test('each Codex queue item captures its effort and a same-model change sends executionSelection', async t => {
  const f = await fixture(t);
  f.hold(true);
  const first = f.session.send({ text: 'first' });
  await wait(() => f.requests().length === 1);
  assert.equal(f.requests()[0].input.cfg.codex_reasoning_effort, 'medium');
  assert.equal((await f.handle.setThinkingLevel('high')).ok, true);
  const second = f.session.send({ text: 'second' });
  assert.equal((await f.handle.selectModel('limited')).ok, true);
  assert.equal((await f.handle.setThinkingLevel('low')).ok, true);
  const third = f.session.send({ text: 'third' });
  assert.equal(f.requests()[0].input.ctx.agentExecution.reasoningEffort, 'medium', 'active turn keeps its admitted reasoning effort');
  f.hold(false);
  assert.equal((await first.completion).ok, true);
  assert.equal((await second.completion).ok, true);
  assert.equal((await third.completion).ok, true);
  assert.deepEqual(f.requests().map(row => row.input.cfg.codex_reasoning_effort), ['medium', 'high', 'low']);
  assert.deepEqual(f.requests().map(row => row.input.cfg.codex_model), ['balanced', 'balanced', 'limited']);
  assert.deepEqual(f.requests().slice(1).map(row => row.input.executionSelection.reasoningEffort), ['high', 'low']);
  assert.equal(f.session.snapshot().thinking.level, 'low');
  assert.equal((await f.session.send({ text: 'same choice' }).completion).ok, true);
  assert.equal(f.requests().at(-1).input.executionSelection, undefined);
});

test('failed effort persistence keeps both the saved choice and current selection intact', async t => {
  const f = await fixture(t);
  assert.equal((await f.handle.setThinkingLevel('high')).ok, true);
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(Error('private profile path'), { code: 'EACCES' }); });
  const result = await f.handle.setThinkingLevel('low');
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.reason, /private profile|EACCES/);
  assert.equal(f.session.snapshot().thinking.level, 'high');
  assert.equal(preference(f.app, f.ref).readSelection().reasoningEffort, 'high');
});

test('effort updates cannot race a pending model choice or revive a disposed runtime', async t => {
  const f = await fixture(t);
  let release;
  const pendingCatalog = new Promise(resolve => { release = resolve; });
  t.mock.method(native, 'list', () => pendingCatalog);
  const changing = f.handle.selectModel('limited');
  assert.equal((await f.handle.setThinkingLevel('high')).ok, false);
  await f.session.dispose();
  release({ ok: true, models: f.rows });
  assert.equal((await changing).ok, false);
  assert.equal((await f.handle.setThinkingLevel('high')).ok, false);
  assert.equal(preference(f.app, f.ref).read(), 'balanced');
});

test('non-Codex Runner sessions do not gain a Codex effort contract', async t => {
  const f = await fixture(t, { adapterId: 'qwen' });
  assert.equal(f.session.snapshot().thinking, undefined);
  assert.equal((await f.handle.setThinkingLevel('high')).ok, false);
});

for (const legacy of [false, true]) test('a rejected Codex model is not replayed and its archive reopens: ' + (legacy ? 'legacy ACP' : 'typed'), async t => {
  const f = await fixture(t);
  const error = legacy ? JSON.stringify({ name: 'AcpBridgeError', message: JSON.stringify({ error: {
    type: 'invalid_request_error', code: 'model_not_found',
    message: "The 'balanced' model is not supported when using Codex with a ChatGPT account.",
  } }) }) : '当前 Codex 账号无法使用所选模型。';
  f.reject({ status: 'failed', error, ...(legacy ? {} : { failureKind: 'native_model_unavailable' }) });
  const turn = f.session.send({ text: 'Synthetic request' });
  await wait(() => f.session.snapshot().status === 'unreachable');
  assert.equal((await turn.completion).ok, false);
  const blocked = f.session.send({ text: 'Do not resend the rejected model' });
  assert.equal(blocked.accepted, false);
  assert.match(blocked.result.reason, /选择其他可用模型/);
  assert.equal(f.requests().length, 1, 'the rejection cannot replay the previous request or submit a new one');
  assert.equal((await f.handle.accountCatalog()).models.some(row => row.id === 'balanced'), false);
  await f.session.dispose();

  const reopened = await f.open(true);
  const selection = reopened.session.snapshot().modelSelection;
  assert.equal(selection.name, 'balanced');
  assert.equal(selection.model.missing, true);
  assert.equal(selection.model.unavailable, true);
  assert.equal(preference(f.app, f.ref).read(), 'balanced');
  assert.equal(reopened.session.send({ text: 'Blocked until replacement' }).accepted, false);
  assert.equal((await reopened.handle.selectModel('balanced')).ok, false);
  assert.equal(f.requests().length, 1, 'opening a failed archive cannot run another turn');
  assert.equal((await reopened.handle.selectModel('')).ok, true);
  await wait(() => reopened.session.snapshot().status === 'unreachable');
  f.reject(null);
  const continued = reopened.session.send({ text: 'Continue on the first available account model' });
  assert.equal((await continued.completion).ok, true);
  assert.deepEqual(f.requests().at(-1).input.executionSelection, { agentId: 'codex', modelName: 'limited', reasoningEffort: 'high' });
});

test('missing catalog evidence preserves a saved model and a verified empty catalog blocks dispatch without hiding history', async t => {
  const f = await fixture(t);
  await f.session.dispose();
  let available = false;
  t.mock.method(native, 'list', () => ({ ok: true, catalogAvailable: available, models: [] }));
  preference(f.app, f.ref).write('balanced', 'high');
  const unknown = await f.open(true, { modelName: 'balanced' });
  assert.equal(unknown.session.snapshot().modelSelection.name, 'balanced');
  assert.equal(unknown.session.snapshot().modelSelection.model.missing, undefined);
  assert.deepEqual(preference(f.app, f.ref).readSelection(), { name: 'balanced', reasoningEffort: 'high' });
  await unknown.session.dispose();
  available = true;
  const removed = await f.open(true);
  const selection = removed.session.snapshot().modelSelection;
  assert.equal(selection.name, 'balanced');
  assert.equal(selection.model.missing, true);
  assert.equal(selection.model.unavailable, true);
  assert.deepEqual(preference(f.app, f.ref).readSelection(), { name: 'balanced', reasoningEffort: 'high' });
  assert.equal(removed.session.send({ text: 'No models available' }).accepted, false);
  assert.equal(f.requests().length, 0);
});

test('an authenticated native default is rechecked at dispatch and cannot replay a rejected default', async t => {
  const f = await fixture(t);
  await f.session.dispose();
  let proof = true;
  t.mock.method(native, 'list', () => ({ ok: true, catalogAvailable: false, nativeDefaultAvailable: proof, models: [] }));
  const { session } = await f.open(false, { modelName: '' });
  assert.equal(session.snapshot().modelSelection.name, '');
  proof = false;
  const stale = session.send({ text: 'Expired account proof' });
  assert.equal((await stale.completion).ok, false);
  assert.equal(f.requests().length, 0);
  proof = true;
  await getRunnerSessionDetails(session).handle.accountCatalog();
  f.reject({ status: 'failed', failureKind: 'native_model_unavailable', error: 'Native model unavailable' });
  const first = session.send({ text: 'Use the signed-in CLI default' });
  assert.equal(first.accepted, true);
  assert.equal((await first.completion).ok, false);
  assert.equal(f.requests().length, 1);
  assert.ok(!f.requests()[0].input.cfg.codex_model);
  assert.ok(!f.requests()[0].input.cfg.codex_reasoning_effort);
  assert.equal(session.send({ text: 'Do not repeat the rejected default' }).accepted, false);
  assert.equal(f.requests().length, 1);
});

test('a recovered bound catalog resolves a pending native default to its first visible model', async t => {
  const f = await fixture(t);
  await f.session.dispose();
  let nativeCatalog = { ok: true, catalogAvailable: false, nativeDefaultAvailable: true, models: [] };
  t.mock.method(native, 'list', () => nativeCatalog);
  const { session } = await f.open(false, { modelName: '' });
  nativeCatalog = { ok: true, catalogAvailable: true, models: f.rows };
  const result = session.send({ text: 'Continue after the catalog recovered' });
  assert.equal(result.accepted, true);
  assert.equal((await result.completion).ok, true);
  assert.equal(f.requests().length, 1);
  assert.equal(f.requests()[0].input.cfg.codex_model, 'balanced');
  assert.equal(f.requests()[0].input.cfg.codex_reasoning_effort, 'medium');
  assert.equal(session.snapshot().modelSelection.name, 'balanced');
});
