'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const choice = require('../core/model-choice');
const native = require('../main/agent-runtime/native-model-catalog');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter, getRunnerSessionDetails, _uuidV5 } = require('../main/agent-runtime/runner-adapter');
const { beforeTurn } = require('../main/conversation/quota-admission.cjs');

test('new ACP conversations require the matching Runner permission handshake before model selection', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-permission-handshake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const agent of ['copilot', 'omp', 'codebuddy', 'cursor']) {
    const spec = catalog.runtime(agent), calls = [];
    const adapter = createRunnerRuntimeAdapter({ app: { getPath: () => dir }, runtimeSpec: spec,
      runnerRuntime: { async rpc(op, arg) {
        calls.push(op);
        assert.equal(arg.key, agent);
        assert.equal(arg.accessControlOnly, true);
        return { ok: true, data: { accessControl: { ...spec.accessControl,
          approval: spec.accessControl.supported ? 'native-acp' : 'unsupported' } } };
      } } });
    await assert.rejects(adapter.createSession({ native: { runner: { openOptions: {
      cwd: dir, ref: 'verify-' + agent,
    } } } }), { code: 'ACCESS_POLICY_UNSUPPORTED' });
    assert.deepEqual(calls, ['runtime.detect']);
  }
});

test('a managed runtime limits effort to the verified wire model and model-specific levels', () => {
  const spec = catalog.runtime('copilot');
  const levels = model => choice.managedEfforts(model, spec.managedReasoning, spec.managedReasoningModels);
  assert.deepEqual(levels({ id: 'enterprise-alias', reasoning: true }), []);
  assert.deepEqual(levels({ id: 'selected-row', wireModelId: 'gpt-5.4', reasoning: true,
    reasoningLevels: ['low', 'high', 'max'] }), ['low', 'high']);
});

test('device model effort choices match the Runner after resolving an opaque local reference', () => {
  const reference = 'local:model-' + 'b'.repeat(32);
  for (const id of ['codebuddy', 'mcode']) {
    const spec = catalog.runtime(id);
    const levels = row => choice.managedEfforts(row, spec.managedReasoning, spec.managedReasoningModels);
    const config = { thinkingMode:'always', thinkingLevels:['low', 'medium', 'high', 'max'] };
    const selected = { id:reference, name:reference, modelName:'glm-5.3', localOnly:true, config };
    const runtime = { ...config, id:reference, wireModelId:'glm-5.3' };
    assert.deepEqual(levels(runtime), ['low', 'high', 'max']);
    assert.deepEqual(levels(selected), levels(runtime), id);
  }
});

test('account discovery uses only an explicit ACP catalog and never treats a legacy empty reply as a model', async () => {
  const args = [];
  const list = data => native.list('codebuddy', { async rpc(op, params) {
    args.push([op, params]); return { ok: true, data: { ok: true, ...data } };
  } }, 'private-ref', false, 'provider/model');
  assert.equal((await list({ models: [] })).ok, false);
  const result = await list({ vendorModels: true, catalogAvailable: true, models: [
    { id: 'provider/model', reasoningLevels: ['low', 'high', ' invalid '] }, { id: 'hidden', hidden: true }, { id: 'bad\nid' },
  ] });
  assert.equal(result.nativeDefaultAvailable, false);
  assert.deepEqual(result.models, [{ id: 'provider/model', label: 'provider/model', reasoningLevels: ['low', 'high'], defaultReasoning: '' }]);
  assert.deepEqual(args[0], ['runtime.models', { key: 'codebuddy', ref: 'private-ref', model: 'provider/model' }]);
});

test('vendor and enterprise choices with the same model ID reach different execution configurations across turns', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-model-sources-'));
  const app = { getPath: () => dir }, alias = 'model-source-fixture', agent = 'codebuddy';
  const ref = _uuidV5('9af442c8-cd1d-4b91-a668-22da2b2635bf', 'chat:' + alias + ':' + agent);
  const id = 'provider/model', vendor = choice.vendorModelRef(agent, id), sent = [], fetches = [];
  let accountAvailable = true, acceptance, permissionAvailable = true;
  const sessions = [];
  t.after(async () => { for (const s of sessions) await s.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const adapter = createRunnerRuntimeAdapter({ app, runtimeSpec: catalog.runtime(agent), runnerRuntime: {
    async rpc(op, arg) {
      if (op === 'runtime.detect') return { ok: true, data: { accessControl:
        permissionAvailable ? catalog.runtime(agent).accessControl : null } };
      if (op === 'runtime.models') return { ok: true, data: { ok: accountAvailable,
        vendorModels: true, catalogAvailable: true, models: [{ id, label: 'Vendor model',
          reasoningLevels: ['off', 'low', 'high'], defaultReasoning: 'high' }] } };
      if (op === 'job.stop') return { ok: true, data: { ok: true } };
      if (op === 'job.dispatch' || op === 'job.comment') {
        sent.push(arg);
        acceptance = arg.executionSelection || { agentId: agent, agentModelSource: 'vendor', modelName: id, reasoningEffort: 'high' };
        return { ok: true, data: { ok: true, ref, acceptedSelection: acceptance } };
      }
      if (op === 'job.session') return { ok: true, data: { ref, cli: agent, status: 'done', round: sent.length,
        activeExecutionSelection: acceptance, items: [{ seq: sent.length, kind: 'say', text: 'Fixture reply' }] } };
      throw Error(op);
    }
  }, modelConfig: { async fetchModel(_identity, name, _ms, _fetch, _force, _agent, options) {
    fetches.push([name, options.providerId]);
    return { ok: true, model: { id, baseUrl: 'https://model.invalid', key: 'synthetic-rpc-value',
      quotaProvider: 'org', reasoning: true, reasoningLevels: ['low', 'medium'], supportsReasoningEffort: true } };
  } } });
  async function open(resume) {
    const session = await adapter[resume ? 'resumeSession' : 'createSession']({ native: { runner: { openOptions: {
      app, ref: alias, cwd: dir, ...(resume ? { resumePath: ref } : { modelName: vendor, reasoningEffort: 'high' }),
    } } } });
    sessions.push(session); return { session, handle: getRunnerSessionDetails(session).handle };
  }
  const { session, handle } = await open(false);
  assert.deepEqual(session.snapshot().thinking.levels, ['off', 'low', 'high']);
  assert.equal((await handle.setThinkingLevel('off')).thinking.enabled, false);
  assert.equal((await handle.setThinkingLevel('high')).thinking.enabled, true);
  assert.equal((await session.send({ text: 'Use vendor' }).completion).ok, true);
  assert.deepEqual(fetches, []);
  assert.deepEqual(sent[0].cfg.agentExecution, { model: id, reasoningEffort: 'high' });
  assert.equal(sent[0].cfg.agentModelSource, 'vendor');
  assert.equal(sent[0].cfg.llm, undefined);
  assert.equal((await handle.selectModel(vendor, 'org')).ok, false);
  assert.equal((await handle.selectModel(choice.vendorModelRef('copilot', id))).ok, false);
  assert.equal((await handle.selectModel(id, 'org')).ok, true);
  assert.equal((await handle.setThinkingLevel('low')).ok, true);
  assert.equal((await session.send({ text: 'Use enterprise' }).completion).ok, true);
  assert.deepEqual(sent[1].executionSelection, { agentId: agent, agentModelSource: 'managed', modelName: id, providerId: 'org', reasoningEffort: 'low' });
  assert.equal(sent[1].cfg.llm.thinkingLevel, 'low');
  assert.equal(sent[1].cfg.llm.key, 'synthetic-rpc-value');
  assert.equal((await handle.selectModel(vendor)).ok, true);
  assert.equal((await session.send({ text: 'Return to vendor' }).completion).ok, true);
  assert.equal(sent[2].executionSelection.agentModelSource, 'vendor');
  assert.equal(JSON.stringify(sent[2]).includes('synthetic-rpc-value'), false);
  assert.equal(sent[2].cfg.llm, undefined);
  assert.ok(fetches.every(([name, provider]) => name === id && provider === 'org'));
  await session.dispose();
  accountAvailable = false;
  const archived = await open(true);
  assert.equal(archived.session.snapshot().modelSelection.model.unavailable, true);
  assert.equal(archived.session.snapshot().modelSelection.model.missing, undefined, 'an offline account does not prove deletion');
  assert.equal(archived.session.send({ text: 'No silent fallback' }).accepted, false);
  accountAvailable = true;
  assert.equal((await archived.handle.selectModel(vendor)).ok, true);
  permissionAvailable = false;
  const blocked = await archived.session.send({ text: 'No old Runner fallback' }).completion;
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /按次确认/);
  assert.equal(sent.length, 3);
});

test('an account-only archive resolves its original bare model or CLI default only against that account', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-account-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agent = 'claude-acp', requested = [];
  let enterpriseReads = 0;
  const adapter = createRunnerRuntimeAdapter({ app: { getPath: () => dir }, runtimeSpec: catalog.runtime(agent),
    modelConfig: { async fetchModel() { enterpriseReads++; throw Error('Unexpected enterprise lookup'); } },
    runnerRuntime: { async rpc(op, params) {
      if (op === 'runtime.models') {
        requested.push(params.model || '');
        return { ok: true, data: { ok: true, vendorModels: true, catalogAvailable: true,
          nativeDefaultAvailable: true, models: [{ id: 'native-model', label: 'My model' },
            { id: 'plain', label: 'No configurable effort', reasoningLevels: [] }] } };
      }
      return { ok: true, data: { ref: params.ref, cli: agent, status: 'done', items: [] } };
    } } });
  for (const modelName of ['', 'native-model', 'retired']) {
    const session = await adapter.resumeSession({ native: { runner: { openOptions: {
      ref: 'old-chat', cwd: dir, resumePath: 'archived-' + (modelName || 'default'), modelName,
    } } } });
    try {
      const selection = session.snapshot().modelSelection;
      assert.equal(selection.name, modelName ? choice.vendorModelRef(agent, modelName) : '');
      if (!modelName) {
        assert.deepEqual(requested, [], 'Reopening an unselected account never invents a named model');
        const handle = getRunnerSessionDetails(session).handle;
        assert.equal((await handle.selectModel(choice.vendorModelRef(agent, ''))).ok, true);
      }
      assert.equal(requested.at(-1), modelName);
      assert.equal(Boolean(selection.model.unavailable), modelName === 'retired');
      assert.equal(Boolean(selection.model.missing), modelName === 'retired');
      if (modelName === 'retired') assert.equal(session.send({ text: 'Keep original choice' }).accepted, false);
      if (modelName === 'native-model') {
        const handle = getRunnerSessionDetails(session).handle;
        const plain = await handle.selectModel(choice.vendorModelRef(agent, 'plain'));
        assert.deepEqual(plain.thinking, { supported: false, enabled: false, level: '', defaultLevel: '', levels: [] });
        const legacy = await handle.selectModel(choice.vendorModelRef(agent, modelName));
        assert.equal(legacy.thinking.supported, false);
        assert.equal(legacy.thinking.levelsKnown, false, 'an older catalog without an effort field can still be probed');
      }
    } finally { await session.dispose(); }
  }
  assert.equal(enterpriseReads, 0);
});

test('quota admission keeps account references out of enterprise lookup, including account-only agents', async () => {
  const calls = [], auth = async (...args) => calls.push(args);
  const now = Math.floor(Date.now() / 1000);
  const identity = { hub: 'https://fixture.invalid', clientId: 'desktop', session: Buffer.from(JSON.stringify({
    typ: 'device', uid: 'test-user', cid: 'desktop', iat: now, exp: now + 300,
  })).toString('base64url') + '.' + 'a'.repeat(64) };
  for (const agent of ['codebuddy', 'cursor']) {
    const admit = beforeTurn(auth, identity, undefined, { agent, modelMode: catalog.runtime(agent).modelMode });
    await admit({ modelName: choice.vendorModelRef(agent, 'test') });
    assert.equal(calls.at(-1)[2], undefined);
    for (const modelName of ['vendor::malformed', choice.vendorModelRef('copilot', 'test')])
      await assert.rejects(admit({ modelName }), /不属于/);
  }
});
