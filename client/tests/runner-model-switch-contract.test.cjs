'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createRunnerRuntimeAdapter, getRunnerSessionDetails, _uuidV5 } = require('../main/agent-runtime/runner-adapter');
const catalog = require('../main/agent-runtime/runtime-catalog'), native = require('../main/agent-runtime/native-model-catalog');

for (const agentId of ['qwen', 'codex']) test(agentId + ' sends provider model IDs and matching reasoning config only when changing execution', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-model-contract-'));
  const alias = 'switch-contract', ref = _uuidV5('9af442c8-cd1d-4b91-a668-22da2b2635bf', 'chat:' + alias + ':' + agentId);
  const calls = []; let turn = 0, accepted;
  const old = native.list; native.list = () => ({ models: ['a', 'b', 'c'].map(id => ({ id,
    reasoningLevels: ['low', 'medium', 'high'], defaultReasoning: 'medium' })) });
  t.after(() => { native.list = old; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime(agentId), runnerRuntime: { async rpc(op, input) {
    calls.push({ op, input });
    if (op === 'job.dispatch') { turn++; accepted = { agentId, modelName: input.cfg.llm?.model || input.cfg.codex_model }; return { ok: true, data: { ref } }; }
    if (op === 'job.comment') { turn++; accepted = input.executionSelection || accepted; return { ok: true, data: { ok: true, acceptedSelection: accepted } }; }
    if (op === 'job.session') return { ok: true, data: { status: 'done', round: turn, activeExecutionSelection: accepted,
      items: [{ seq: turn, kind: 'say', text: 'Turn ' + turn }] } };
    if (op === 'job.stop') return { ok: true, data: { ok: true } };
    throw Error(op);
  } }, modelConfig: { fetchModel: async (_identity, name) => ({ ok: true, model: { id: 'provider-' + name, name,
    key: 'test', baseUrl: 'http://example.invalid/v1' } }) } });
  const s = await adapter.createSession({ runtimeId: 'test', identity: { clientId: 'test' }, native: { runner: { openOptions:
    { ref: alias, cwd: root, modelName: 'a', reasoningEffort: 'high' } } } });
  t.after(() => s.dispose()); const h = getRunnerSessionDetails(s).handle;
  const send = async text => { const result = await s.send({ text }).completion; assert.equal(result.ok, true, JSON.stringify(result)); };
  assert.equal((await h.selectModel('b')).ok, true); await send('First'); await send('Same model');
  assert.equal(calls.find(x => x.op === 'job.comment').input.executionSelection, undefined);
  assert.equal((await h.selectModel('c')).ok, true); await send('New model');
  const changed = calls.filter(x => x.op === 'job.comment').at(-1).input;
  assert.equal(changed.ref, ref);
  assert.equal(changed.executionSelection.modelName, agentId === 'codex' ? 'c' : 'provider-c');
  if (agentId === 'codex') {
    assert.equal(changed.executionSelection.reasoningEffort, 'high'); assert.equal(changed.cfg.codex_reasoning_effort, 'high');
  } else assert.equal(changed.cfg.llm.model, changed.executionSelection.modelName);
  await send('Same new model'); assert.equal(calls.filter(x => x.op === 'job.comment').at(-1).input.executionSelection, undefined);
});

for (const page of ['pending', 'partial']) test('an older Runner archive restores the original provider when the first page is ' + page, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-old-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const row = { ref: 'legacy-chat', cli: 'qwen', model: 'wire-name', _modelMetadataPrivate: false };
  let firstPage = true;
  const adapter = createRunnerRuntimeAdapter({ app: { getPath: () => root }, runtimeSpec: catalog.runtime('qwen'),
    runnerRuntime: { async rpc(op, input) {
      if (op === 'job.session') {
        if (firstPage) {
          firstPage = false;
          if (page === 'partial') return { ok: true, data: { ...row, status: 'done', items: [] } };
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return { ok: true, data: { ...row, ref: input.ref, status: 'done', items: [],
          activeExecutionSelection: { agentId: 'qwen', modelName: 'original-model', providerId: 'original-provider' } } };
      }
      if (op === 'runtime.sessions') return { ok: true, data: { runs: [row] } };
      return { ok: true, data: {} };
    } },
    modelConfig: { fetchModel: async (_, name, _timeout, _fetch, _force, _agent, options) => {
      assert.equal(options.providerId, 'original-provider');
      return { ok: true, model: { id: 'wire-name', selectionName: name, quotaProvider: options.providerId } };
    } },
  });
  const session = await adapter.resumeSession({ runtimeId: 'test', identity: {}, native: {
    runner: { openOptions: { cwd: root, resumePath: 'legacy-chat' } },
  } });
  try {
    assert.equal(session.snapshot().modelSelection.name, 'original-model');
    assert.equal(session.snapshot().modelSelection.providerId, 'original-provider');
  }
  finally { await session.dispose(); }
});

test('an unverified Runner selection cannot be replaced or persisted as the default', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-unknown-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const app = { getPath: () => root };
  const row = { ref: 'legacy-chat', cli: 'qwen', model: 'wire-name', _modelMetadataPrivate: false };
  let page;
  const adapter = createRunnerRuntimeAdapter({ app, runtimeSpec: catalog.runtime('qwen'),
    runnerRuntime: { async rpc(op) {
      if (op === 'runtime.sessions') return { ok: true, data: { runs: [row] } };
      if (op === 'job.session') return page ? { ok: true, data: { ...row, status: 'done', items: [], ...page } } : new Promise(() => {});
      throw Error(op);
    } },
    modelConfig: { fetchModel: async () => assert.fail('An unknown selection must remain a preview') },
  });
  for (page of [null, {}, { _modelMetadataPrivate: true },
    { activeExecutionSelection: { agentId: 'dsh', modelName: 'other' } }]) {
    await assert.rejects(adapter.resumeSession({ runtimeId: 'test', identity: {}, native: {
      runner: { openOptions: { cwd: root, resumePath: row.ref } },
    } }), { code: 'RUNNER_MODEL_UNAVAILABLE' });
  }
  assert.deepEqual(require('../main/conversation/model-selection').preference(app, row.ref).readSelection(), {});
});

test('resumed Runner history without saved model selection bypasses a stale Agent preference', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-model-recovery-'));
  const fetches = [];
  const runtime = { async rpc(op, input) {
    if (op === 'job.session') return { ok: true, data: { status: 'done', round: 0, items: [] } };
    if (op === 'runtime.detect') return { ok: true, data: { accessControl: {
      schema: 'soduwork.access-policy/v1', supported: true, modes: ['standard', 'readonly', 'full'] } } };
    if (op === 'job.stop') return { ok: true, data: { ok: true } };
    throw Error(op);
  } };
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime('qwen'), runnerRuntime: runtime,
    modelConfig: { fetchModel: async (_identity, name, _timeout, _fetch, _force, agentId, options) => {
      fetches.push({ name, agentId, options: options || {} });
      if (!name && options?.ignoreAgentPreference === true) {
        return { ok: true, model: { id: 'current-model', name: 'Current model', key: 'test', baseUrl: 'http://example.invalid/v1' } };
      }
      return { ok: false, reason: '你选择的模型「dev-coding-large-agent-soduwork」现在不可用，请重新选择' };
    } },
  });
  const session = await adapter.resumeSession({ runtimeId: 'test', identity: { clientId: 'test', hub: 'http://fixture.invalid' },
    native: { runner: { openOptions: { ref: 'legacy', resumePath: 'runner-old', resumedConversation: true, cwd: root, modelName: '' } } } });
  t.after(async () => { await session.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  assert.equal(session.snapshot().modelSelection.model.id, 'current-model');
  assert.deepEqual(fetches.map(row => row.name), ['', '']);
  assert.equal(fetches.at(-1).options.ignoreAgentPreference, true);
  await session.dispose();
  await assert.rejects(
    () => adapter.createSession({ runtimeId: 'test', identity: { clientId: 'test', hub: 'http://fixture.invalid' },
      native: { runner: { openOptions: { ref: 'new-chat', cwd: root, modelName: 'stale-model' } } } }),
    /dev-coding-large-agent-soduwork/,
    'a new chat must keep an explicit unavailable model error instead of silently falling back',
  );
});
