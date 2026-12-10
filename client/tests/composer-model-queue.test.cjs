const test = require('node:test');
const assert = require('node:assert/strict');
const { create, publicModel, preference } = require('../main/conversation/model-selection');
const { createTurnQueue } = require('../main/pi-session/turn-queue');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const model = name => ({ id: name, label: name, key: 'never-render-this-key', baseUrl: 'private', contextWindow: 128000, contextWindowKnown: true });

test('Runner model switching keeps one native session and sends the selected config on the next turn', async () => {
  const { createRunnerRuntimeAdapter, getRunnerSessionDetails, _uuidV5 } = require('../main/agent-runtime/runner-adapter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-runner-model-'));
  const alias = 'model-switch-test', ref = _uuidV5('9af442c8-cd1d-4b91-a668-22da2b2635bf', 'chat:' + alias + ':codex-harness');
  const calls = []; const seen = []; let round = 0, session;
  const runtime = { async rpc(op, payload) {
    calls.push({ op, payload });
    if (op === 'job.dispatch') { round++; return { ok: true, data: { ref } }; }
    if (op === 'job.comment') { round++; return { ok: true, data: { ok: true, state: 'running', acceptedSelection: payload.executionSelection } }; }
    if (op === 'job.session') return { ok: true, data: { ok: true, status: 'done', round,
      items: [{ seq: round, kind: 'say', text: 'round ' + round }] } };
    if (op === 'job.stop') return { ok: true, data: { ok: true } };
    throw Error('Unexpected RPC ' + op);
  } };
  const adapter = createRunnerRuntimeAdapter({ runnerRuntime: runtime,
    modelConfig: { fetchModel: async (_, name, __, ___, ____, _____, options) => {
      seen.push(options?.providerId);
      return { ok: true, model: { ...model(name === 'catalog-alias' ? 'b' : name), quotaProvider: options?.providerId,
        ...(name === 'catalog-alias' ? { selectionName: name } : {}), baseUrl: 'http://model.invalid' } };
    } } });
  try {
    session = await adapter.createSession({ runtimeId: 'test', identity: { clientId: 'test' },
      native: { runner: { openOptions: { ref: alias, cwd: root, modelName: 'a', modelProviderId: 'p9' } } } });
    const handle = getRunnerSessionDetails(session).handle;
    const first = session.send({ text: 'first' }); assert.equal((await first.completion).ok, true);
    assert.equal((await handle.selectModel('b')).ok, true);
    const second = session.send({ text: 'second' }); assert.equal((await second.completion).ok, true);
    assert.equal(calls.filter(row => row.op === 'job.dispatch').length, 1);
    const next = calls.find(row => row.op === 'job.comment').payload;
    assert.equal(next.ref, ref); assert.equal(next.cfg.llm.model, 'b');
    assert.equal(seen[0], 'p9', 'the runner send chain carries the turn provider id to the hub resolution');
    assert.equal(session.snapshot().modelSelection.activeModel.id, 'b');
    for (const choice of ['b', 'catalog-alias']) {
      assert.equal((await handle.selectModel(choice, 'other-provider')).ok, true);
      const turn = session.send({ text: choice });
      assert.equal((await turn.completion).ok, true);
      const { cfg, executionSelection } = calls.filter(row => row.op === 'job.comment').at(-1).payload;
      assert.equal(cfg.llm.model, 'b');
      assert.equal(cfg.llm.quotaProvider, 'other-provider');
      assert.equal(cfg.llm.selectionName || cfg.llm.model, choice);
      assert.equal(executionSelection.modelName, choice);
      assert.equal(executionSelection.providerId, 'other-provider');
    }
    assert.ok(session.snapshot().messages.filter(row => row.role === 'user').length >= 2);
    assert.doesNotMatch(JSON.stringify(session.snapshot()), /never-render-this-key/);
  } finally { if (session) await session.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
});
test('real Pi SDK registration produces a complete model, not a models.json partial record', async () => {
  const { ModelRuntime } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js');
  const { piProvider } = require('../main/conversation/model-selection');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-sdk-model-'));
  try {
    const runtime = await ModelRuntime.create({ modelsPath: null, authPath: path.join(root, 'auth.json'), modelsStorePath: path.join(root, 'models.db') });
    runtime.registerProvider('soduwork', piProvider({ ...model('switch-test'), baseUrl: 'http://127.0.0.1:1/v1' }));
    const target = runtime.getModel('soduwork', 'switch-test');
    assert.equal(target.input.includes('text'), true);
    assert.equal(target.cost.input, 0);
    assert.equal(target.reasoning, false);
    assert.equal(target.compat.supportsDeveloperRole, false);
    assert.equal(target.contextWindow, 128000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
function harness(extra = {}) {
  const applied = [], saved = [];
  const selection = create({ name: 'a', model: model('a'),
    resolve: async name => ({ ok: true, model: model(name) }),
    apply: async (m, name) => applied.push(name), persist: name => saved.push(name), ...extra });
  return { selection, applied, saved };
}
test('model selection is safe metadata and does not mutate a streaming turn', async () => {
  const { selection, applied, saved } = harness();
  assert.equal((await selection.select('b')).ok, true);
  assert.equal(selection.capture(), 'b');
  assert.deepEqual(applied, []);
  assert.deepEqual(saved, ['b']);
  assert.equal(selection.view().activeModel.id, 'a');
  assert.equal(selection.view().pending, true);
  assert.doesNotMatch(JSON.stringify(selection.view()), /never-render|private|baseUrl|key/);
});
test('queued turns capture their model independently of later choices and reorder', async () => {
  const { selection, applied } = harness(), queue = createTurnQueue();
  const first = queue.add({ text: 'first', options: { modelName: selection.capture() } });
  await selection.select('b');
  const second = queue.add({ text: 'second', options: { modelName: selection.capture() } });
  await selection.select('c');
  queue.moveBefore(second.id, first.id);
  const sent = [];
  while (queue.size()) {
    const item = queue.take();
    await queue.run(item, async () => { await selection.applyForTurn(item.options.modelName); sent.push([item.text, selection.view().activeModel.id]); return { ok: true }; });
  }
  assert.deepEqual(sent, [['second', 'b'], ['first', 'a']]);
  assert.equal(selection.capture(), 'c');
  assert.deepEqual(applied, ['b', 'a']);
});
test('invalid, unauthorized and unpersisted choices leave the old model selected', async () => {
  const invalid = harness({ resolve: async () => ({ ok: false, reason: 'secret' }) }).selection;
  assert.equal((await invalid.select('x')).ok, false);
  assert.equal((await invalid.select({ id: 'x' })).ok, false);
  assert.equal((await invalid.select('x\n')).ok, false);
  assert.equal(invalid.capture(), 'a');
  const storage = harness({ persist: () => { throw Error('private disk path'); } }).selection;
  const result = await storage.select('b');
  assert.equal(result.ok, false); assert.doesNotMatch(result.reason, /private/);
  assert.equal(storage.capture(), 'a');
});
test('an apply failure pauses execution and retains pending material', async () => {
  const { selection } = harness({ apply: () => { throw Error('key'); } });
  const queue = createTurnQueue(); await selection.select('b');
  queue.add({ text: 'task', attachments: [{ name: 'brief.pdf' }], options: { modelName: selection.capture() } });
  const waiting = queue.add({ text: 'next', attachments: [{ name: 'design.png' }] });
  const item = queue.take();
  const result = await queue.run(item, () => selection.applyForTurn(item.options.modelName));
  assert.equal(result.ok, false); assert.doesNotMatch(result.reason, /key/);
  assert.equal(queue.state().paused, true);
  assert.equal(queue.view()[0].id, waiting.id);
  assert.deepEqual(queue.view()[0].attachments, ['design.png']);
  assert.equal(selection.view().activeModel.id, 'a');
});
test('simultaneous selection cannot allow a slower response to overwrite the accepted choice', async () => {
  let done;
  const { selection } = harness({ resolve: name => new Promise(resolve => { done = () => resolve({ ok: true, model: model(name) }); }) });
  const first = selection.select('b');
  assert.equal((await selection.select('c')).ok, false);
  done(); await first; assert.equal(selection.capture(), 'b');
});
test('model preference restores only a catalog name, never a credential', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-model-pref-'));
  try {
    const app = { getPath: () => root }, store = preference(app, 'session-a');
    assert.equal(store.read(), undefined); store.write('b');
    assert.equal(preference(app, 'session-a').read(), 'b');
    assert.equal(preference(app, 'session-b').read(), undefined);
    assert.deepEqual(Object.keys(publicModel(model('b'))).sort(), [
      'contextWindow', 'contextWindowEstimated', 'contextWindowKnown',
      'contextWindowSource', 'id', 'label',
    ]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('atomic drag ordering preserves task metadata, attachments and new arrivals', () => {
  const queue = createTurnQueue();
  const a = queue.add({ text: 'a', options: { taskId: 'task-a' }, attachments: [{ name: 'a.png' }] });
  const b = queue.add({ text: 'b' }), c = queue.add({ text: 'c' });
  assert.equal(queue.moveBefore(c.id, a.id), true);
  const d = queue.add({ text: 'arrived during drag' });
  assert.equal(queue.moveBefore(a.id, ''), true);
  assert.deepEqual(queue.view().map(row => row.id), [c.id, b.id, d.id, a.id]);
  assert.deepEqual(queue.view().at(-1).attachments, ['a.png']);
  assert.equal(queue.view().at(-1).taskId, 'task-a');
  assert.equal(queue.moveBefore(a.id, a.id), true);
  assert.equal(queue.moveBefore(a.id, 'stale'), false);
});
test('a turn that started during dragging cannot be reordered or resurrected', async () => {
  const queue = createTurnQueue(), a = queue.add({ text: 'a' }), b = queue.add({ text: 'b' });
  const active = queue.take();
  let finish; const done = queue.run(active, () => new Promise(resolve => { finish = resolve; }));
  assert.equal(queue.moveBefore(a.id, b.id), false);
  assert.equal(queue.moveBefore(b.id, a.id), false);
  assert.deepEqual(queue.view().map(row => row.id), [b.id]);
  finish({ ok: true }); await done;
});


test('model resolution preserves quota metadata without exposing arbitrary provider errors', async () => {
  const quota={enabled:true,exceeded:true,reason:'model_not_allowed'};
  const denied=harness({resolve:async()=>({ok:false,code:'TOKEN_QUOTA_EXCEEDED',quota,reason:'private provider body'})}).selection;
  const result=await denied.select('b');assert.equal(result.code,'TOKEN_QUOTA_EXCEEDED');assert.equal(result.quota,quota);
  assert.doesNotMatch(result.reason,/private provider/);
  await assert.rejects(denied.applyForTurn('b'),error=>error.code==='TOKEN_QUOTA_EXCEEDED' && error.quota===quota);
  const failed=harness({resolve:async()=>({ok:false,reason:'secret provider address'})}).selection;
  assert.doesNotMatch((await failed.select('b')).reason,/secret provider/);
});

test('a queued same-named model retains its provider during admission and execution', async () => {
  for (const [first, next] of [['org', 'personal'], ['personal', 'org']]) {
    const selectedModel = provider => ({ ...model('shared'), label: provider, quotaProvider: provider });
    const selection = create({ name: 'shared', providerId: first, model: selectedModel(first),
      resolve: async (_, provider) => ({ ok: true, model: selectedModel(provider) }), apply: () => {} });
    const queue = createTurnQueue(), admitted = [];
    queue.add({ text: 'queued', options: { ...selection.captureTurn(),
      beforeTurn: choice => admitted.push(choice.modelProviderId) } });
    await selection.select('shared', next);
    await selection.applyForTurn(); // A different route is already active when the queue drains.
    const item = queue.take();
    const result = await queue.run(item, async () => {
      await selection.applyForTurn(item.options.modelName, item.options.modelProviderId);
      return { ok: true };
    });
    assert.equal(result.ok, true);
    assert.deepEqual(admitted, [first]);
    assert.equal(selection.view().activeModel.label, first);
    assert.equal(selection.view().model.label, next);
    assert.equal(selection.needsApply(), true);
  }
});

test('a default Hub choice captures the resolved row without storing a picker preference', () => {
  const row = { ...model('wire-name'), quotaVersion: 2, quotaProvider: 'personal', selectionName: 'catalog-alias' };
  const selection = create({ model: row });
  assert.equal(selection.capture(), '');
  assert.equal(selection.view().providerId, '');
  assert.equal(selection.view().model.providerId, 'personal');
  assert.equal(selection.view().model.selectionName, 'catalog-alias');
  assert.deepEqual(selection.captureTurn(), { modelName: 'catalog-alias', modelProviderId: 'personal' });
  assert.equal(selection.needsApply('catalog-alias', 'personal'), false);
  assert.deepEqual(selection.captureTurn({ taskId: 'task', modelName: 'another' }),
    { modelName: 'another', modelProviderId: '' });
  const legacy = create({ model: { ...model('old-default'), quotaProvider: 'display-only' } });
  assert.deepEqual(legacy.captureTurn(), { modelName: '', modelProviderId: '' });
  assert.equal(legacy.needsApply(), false);
});

test('switching between same-named rows with different providers still applies', async () => {
  const seen = [];
  const { selection, applied } = harness({
    providerId: 'p1',
    resolve: async (name, providerId) => { seen.push(providerId); return { ok: true, model: model(name) }; },
  });
  assert.equal(selection.needsApply(), false, 'the opening provider must not reapply');
  assert.equal((await selection.select('a', 'p2')).ok, true, 'a same-named row with another provider is accepted');
  assert.equal(selection.needsApply(), true, 'same name with a different provider must update the next turn');
  await selection.applyForTurn('a');
  assert.deepEqual(applied, ['a']);
  assert.deepEqual(seen, ['p2', 'p2'], 'both the pick and the turn resolve with the picked provider id');
  assert.equal(selection.needsApply(), false, 'the applied provider must settle the pending state');
});
test('picking a model without a provider id keeps the stored provider choice', async () => {
  const seen = [], saved = [];
  const { selection, applied } = harness({ providerId: 'p1',
    resolve: async (name, providerId) => { seen.push(providerId); return { ok: true, model: model(name) }; },
    persist: (name, providerId) => saved.push(providerId) });
  assert.equal((await selection.select('b')).ok, true, 'an omitted provider id keeps the stored choice');
  assert.deepEqual(seen, ['p1'], 'the stored provider id resolves the pick');
  assert.deepEqual(saved, ['p1']);
  assert.equal(selection.view().providerId, 'p1');
  await selection.applyForTurn('b');
  assert.deepEqual(applied, ['b']);
  assert.deepEqual(seen, ['p1', 'p1'], 'the turn also resolves with the stored provider id');
  assert.equal(selection.needsApply(), false, 'the applied provider settles the pending state');
});
test('runner selectModel carries the picked provider id to the session resolution', async () => {
  const { createRunnerRuntimeAdapter, getRunnerSessionDetails, _uuidV5 } = require('../main/agent-runtime/runner-adapter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-runner-pick-'));
  const alias = 'pick-provider-test', ref = _uuidV5('9af442c8-cd1d-4b91-a668-22da2b2635bf', 'chat:' + alias + ':codex-harness');
  const seen = []; let session;
  const runtime = { async rpc(op, payload) {
    if (op === 'job.dispatch') return { ok: true, data: { ref } };
    if (op === 'job.comment') return { ok: true, data: { ok: true, state: 'running' } };
    if (op === 'job.session') return { ok: true, data: { ok: true, status: 'done', items: [] } };
    throw Error('Unexpected RPC ' + op);
  } };
  const adapter = createRunnerRuntimeAdapter({ runnerRuntime: runtime,
    modelConfig: { fetchModel: async (_, name, __, ___, ____, _____, options) => {
      seen.push(options?.providerId); return { ok: true, model: { ...model(name), baseUrl: 'http://model.invalid' } }; } } });
  try {
    session = await adapter.createSession({ runtimeId: 'test', identity: { clientId: 'test' },
      native: { runner: { openOptions: { ref: alias, cwd: root, modelName: 'a', modelProviderId: 'p1' } } } });
    const handle = getRunnerSessionDetails(session).handle;
    assert.equal((await handle.selectModel('b', 'p2')).ok, true);
    assert.equal(seen.at(-1), 'p2', 'the picker carries the picked provider id to the session resolution');
    assert.equal(session.snapshot().modelSelection.providerId, 'p2');
  } finally { if (session) await session.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
});
