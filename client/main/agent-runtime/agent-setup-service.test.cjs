'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { create, valid } = require('./agent-setup-service.cjs');
const { definitions, name, prepare, currentTurn } = require('../pi-session/agent-setup-tool.cjs');
const policies = require('../access-control/policy');
const progress = require('../pi-session/tool-progress');

const identity = { hub: 'https://hub.example', clientId: 'device', session: 'fixture-session' };
const target = { runnerId: 'office-1', agentKey: 'copilot' };
test('only a guided broken account Codex install requests component repair', async () => {
  for (const state of ['broken', 'missing']) {
    const f = fixture({ agent: { key: 'codex', setupState: state } });
    const result = await f.run('install', { agentKey: 'codex' });
    assert.equal(result.state, 'running');
    assert.deepEqual(f.calls.at(-1).body, { runnerId: target.runnerId, key: 'codex',
      ...(state === 'broken' ? { action: 'update', repair: true } : { action: 'install' }) });
  }
});

function fixture(options = {}) {
  const agent = { key: target.agentKey, setupState: 'missing', installed: false, installer: 'npm',
    dependencyEnvironment: { scope: 'agent', runtime: 'node', version: '22.23.3', supported: true }, ...options.agent };
  const machine = { runnerId: target.runnerId, label: 'Office fixture', scope: 'current-instance', execution: 'runner',
    env: { ok: false }, agents: [agent], ...options.machine };
  const job = { id: 'run1', action: 'install', key: agent.key, state: 'running', lines: ['private vendor output'],
    detail: 'do not expose diagnostic or code', ...options.job };
  const cloud = { id: target.runnerId, online: true, canManage: true, ...options.cloud };
  let owner = identity, submitted = 0;
  const calls = [];
  const service = create({ identity, current: () => owner, pollWindowMs: 0, app: options.app, sessionId: options.sessionId,
    privateSelection: options.useLocalStore ? undefined : options.privateSelection || (() => null),
    privateProbe: options.privateProbe,
    async request(user, url, init) {
      assert.equal(user, identity);
      assert.equal(init.redirect, 'error');
      const path = new URL(url).pathname.replace('/api/v1/', '');
      calls.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
      if (options.onRequest) {
        const override = await options.onRequest({ path, init });
        if (override) return override;
      }
      if (path === 'cloud-environments') return Response.json({ environments: [cloud] });
      if (path === 'agent-setup') return Response.json({ machines: [machine], agents: [agent] });
      if (path.startsWith('agent-setup/job/')) return Response.json(job);
      submitted++;
      return Response.json({ jobId: options.jobId || 'runner|' + target.runnerId + '|run1' });
    } });
  return { run: (action, extra = {}) => service.run(action === 'list' ? { action } : { ...target, action, ...extra }),
    machine, agent, job, cloud, calls, service, get submitted() { return submitted; },
    replaceOwner() { owner = { ...identity, session: 'different-account' }; } };
}

test('normal SDK tool is available to writing Pi sessions and validated by the existing approval policy', async () => {
  const f = fixture(), policy = policies.create('standard', process.cwd());
  const [tool] = definitions({ identity, policy, invoke: args => f.service.run(args) });
  assert.deepEqual(definitions({ identity, policy: { mode: 'readonly' } }), []);
  assert.deepEqual(definitions({ identity, policy: null }), []);
  for (const action of ['list', 'inspect', 'status', 'install', 'update', 'configure', 'probe']) {
    const args = action === 'list' ? { action } : { ...target, action };
    const verdict = policies.operation(policy, name, args);
    assert.equal(verdict.verdict, ['install', 'update', 'configure', 'probe'].includes(action) ? 'ask' : 'allow');
    assert.equal(policies.operation({ ...policy, mode: 'full' }, name, args).verdict, 'allow');
    assert.equal(policies.operation({ ...policy, mode: 'readonly' }, name, args).verdict, 'deny');
  }
  const result = await tool.execute('call', { action: 'list' });
  assert.equal(result.details.machines[0].runnerId, target.runnerId);
  assert.equal(result.details.machines[0].label, 'Office fixture');
  assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  for (const args of [{ action: 'install' }, { ...target, action: 'remove' }, { ...target, action: 'probe', command: 'no' },
    { ...target, action: 'status', jobId: 'run2' }, { ...target, action: 'install', runnerId: '../' }, { ...target, action: 'list' }]) {
    assert.equal(valid(args), false);
    await assert.rejects(tool.execute('call', args));
  }
  assert.equal(f.submitted, 0);
});

test('exact Runner binding, private dependency plan and independent install/probe receipts', async () => {
  const f = fixture();
  assert.equal((await f.run('inspect')).dependencyEnvironment.version, '22.23.3');
  assert.equal((await f.run('install')).state, 'running');
  const pending = await f.run('status');
  assert.equal(pending.progressLines, 1);
  assert.doesNotMatch(JSON.stringify(pending), /private vendor|diagnostic/);
  const received = f.calls.filter(c => c.body).map(c => c.body);
  assert.deepEqual(received, [{ key: 'copilot', runnerId: 'office-1', action: 'install' }]);
  assert.equal(f.calls.filter(c => c.path === 'agent-setup').length, 2, 'polling must not reprobe every runtime');
  Object.assign(f.job, { state: 'done', ok: true });
  const pendingCheck = await f.run('status');
  assert.equal(pendingCheck.state, 'unverified');
  assert.equal(pendingCheck.ok, false);
  Object.assign(f.agent, { installed: true, setupState: 'ready' });
  const done = await f.run('status');
  assert.equal(done.ok, true); assert.equal(done.operation, 'install'); assert.equal(done.probeKind, undefined);
  assert.equal((await f.run('install')).state, 'guidance');
  assert.equal((await f.run('probe')).operation, 'probe');
  f.job.action = 'probe';
  const checked = await f.run('status');
  assert.equal(checked.probeKind, 'agent-execution'); assert.equal(checked.ok, true);
  assert.ok(f.calls.some(c => c.path === 'agent-setup/job/runner%7Coffice-1%7Crun1'));
});

test('progress uses runner time across log rotation and exposes only approved fields', async () => {
  const f = fixture({ job: { phase: 'supplement', lines: Array(400).fill('secret'),
    elapsedSeconds: 120, idleSeconds: 90, detail: 'secret' } });
  await f.run('install');
  const first = await f.run('status');
  assert.equal(first.phase, 'supplement');
  assert.match(first.message, /补齐.*120.*90.*等待/);
  f.job.idleSeconds = 0;
  assert.match((await f.run('status')).message, /刚有新进展/);
  Object.assign(f.job, { phase: 'secret', idleSeconds: 'secret', elapsedSeconds: 'secret' });
  const unknown = await f.run('status');
  assert.equal(unknown.progressLines, 400);
  Object.assign(f.job, { state: 'done', ok: false, code: 17, failureKind: 'network', phase: 'install' });
  const failure = await f.run('status');
  assert.match(failure.message, /退出码 17.*网络/);
  assert.doesNotMatch(JSON.stringify([first, unknown, failure]), /secret|run1/);
  assert.equal(f.submitted, 1);
});

test('repaired status requires the same Runner, current inventory and no automatic reinstallation', async () => {
  const f = fixture({ agent: { setupState: 'broken' }, job: { action: 'update' } });
  const install = () => f.service.run({ ...target, action: 'install' }, undefined, undefined, 'turn');
  await install();
  Object.assign(f.job, { state: 'done', ok: true });
  assert.equal((await f.run('status')).state, 'unverified');
  for (const setupState of ['broken', 'unknown', 'unauthed', 'nollm', 'ready', 'broken']) {
    Object.assign(f.agent, { setupState, installed: setupState !== 'broken' });
    await f.run('inspect');
    const result = await install();
    assert.equal(result.ok, ['unauthed', 'nollm', 'ready'].includes(setupState));
    if (setupState === 'unauthed') assert.match(result.message, /授权/);
    if (setupState === 'nollm') assert.match(result.message, /模型/);
  }
  f.machine.scope = 'bound-runner';
  assert.equal((await f.run('status')).state, 'unavailable');
  assert.equal(f.submitted, 1);
});

test('only completion retries a stale inventory once and checks ownership after the read', async () => {
  let reads = 0;
  const f = fixture({ onRequest: ({ path }) => {
    if (path !== 'agent-setup') return;
    if (++reads === 3) Object.assign(f.agent, { setupState: 'ready', installed: true });
    if (reads === 4) f.replaceOwner();
  } });
  await f.run('install');
  await f.run('status');
  assert.equal(reads, 1);
  Object.assign(f.job, { state: 'done', ok: true });
  assert.equal((await f.run('status')).ok, true);
  assert.equal(reads, 3);
  assert.notEqual((await f.run('status')).ok, true);
  assert.equal(f.submitted, 1);
});

for (const action of ['install', 'update']) {
  test(action + ' can wait through repeated status results without disabling loop protection', async t => {
    const f = fixture({ agent: action === 'update' ? { installed: true, setupState: 'ready', canUpdate: true,
      version: '1.0.0', catalogVersion: '1.0.1' } : {}, job: { action } });
    const state = progress.create();
    let count = 0;
    async function call(action) {
      const args = { ...target, action }, toolCallId = String(++count);
      const event = { toolCallId, toolName: name, args };
      progress.observe(state, { ...event, type: 'tool_execution_start' });
      // Check one poll at a time without the tool's automatic follow loop.
      const details = await f.service.run(args);
      const result = { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      progress.observe(state, { ...event, type: 'tool_execution_end', result, isError: false });
      return result.details;
    }
    const start = Date.now();
    t.mock.method(Date, 'now', () => start);
    assert.equal((await call(action)).operation, action);
    for (let i = 0; i < 80; i++) {
      assert.equal((await call('status')).state, 'running');
      assert.equal(progress.blocked(state), false);
    }
    Date.now.mock.mockImplementation(() => start + 30 * 60 * 1000);
    for (let i = 0; i <= progress.MAX_NO_PROGRESS; i++) {
      assert.equal((await call('status')).state, 'wait-timeout');
    }
    assert.ok(progress.blocked(state));
    Object.assign(f.job, { state: 'done', ok: true });
    Object.assign(f.agent, { installed: true, setupState: 'ready', version: '1.0.1', canUpdate: false });
    assert.equal((await f.run('status')).ok, true, 'a later check still sees completion');
    assert.equal(f.submitted, 1);
  });
}

test('update targets the owned installation and is idempotent for an ordinary turn', async () => {
  const f = fixture({ agent: { installed: true, setupState: 'ready', canUpdate: true, version: '1.0.0', catalogVersion: '1.0.1' },
    job: { action: 'update' } });
  const run = () => f.service.run({ ...target, action: 'update' }, undefined, undefined, 'same-turn');
  assert.equal((await f.run('inspect')).canUpdate, true);
  assert.equal((await run()).operation, 'update');
  assert.deepEqual(f.calls.find(call => call.body), { path: 'agent-setup/install', method: 'POST', body: { runnerId: target.runnerId, key: target.agentKey, action: 'update' } });
  f.job.state = 'done'; f.job.ok = true;
  const result = await f.run('status');
  assert.equal(result.operation, 'update'); assert.match(result.message, /版本/);
  assert.equal(result.state, 'unverified');
  assert.deepEqual(await run(), result); assert.equal(f.submitted, 1);
  f.agent.version = '1.0.1';
  assert.equal((await f.run('update')).version, '1.0.1');
  assert.equal(f.submitted, 1);
});

test('a current CLI still updates its pinned interpreter independently', async () => {
  for (const runtime of ['node', 'python']) {
    const dependency = { scope: 'agent', runtime, installedVersion: '4.1.0', version: '4.1.1' };
    const agent = { installed: true, setupState: 'ready', canUpdate: true, version: '1.0.1',
      catalogVersion: '1.0.1', dependencyEnvironment: dependency };
    const f = fixture({ agent });
    assert.equal((await f.run('update')).state, 'running');
    assert.equal(f.calls.find(call => call.body)?.body.action, 'update');
    assert.deepEqual((await f.run('inspect')).dependencyEnvironment, dependency);
    const current = fixture({ agent: { ...agent, dependencyEnvironment: { ...dependency, installedVersion: '4.1.1' } } });
    assert.equal((await current.run('update')).state, 'done');
    assert.equal(current.submitted, 0);
  }
});

test('update repairs a damaged managed copy even when its version matches the catalog', async () => {
  const f = fixture({ agent: { installed: true, setupState: 'broken', canUpdate: true, version: '1.0.1', catalogVersion: '1.0.1' } });
  assert.equal((await f.run('update')).state, 'running');
  assert.equal(f.calls.find(call => call.body)?.body.action, 'update');
});

test('update gives guidance for external, bundled, absent and unsupported installations', async () => {
  for (const row of [{ bundled: true }, { installSupported: false }, { canUpdate: false }, { installer: 'manual' }, { installed: false }]) {
    const f = fixture({ agent: { installed: true, setupState: 'ready', canUninstall: true, ...row } });
    assert.equal((await f.run('update')).state, 'guidance');
    assert.equal(f.submitted, 0);
  }
});

test('configuration retries reuse the latest acknowledged choice in the same turn without creating a Runner job', async t => {
  const f = fixture({ agent: { installed: true, setupState: 'ready', modelPick: true } });
  const choices = [];
  t.mock.method(require('./agent-setup-configuration.cjs'), 'run', async ({ input }) => {
    choices.push(input.modelName || 'open');
    return { state: input.modelName ? 'configured' : 'awaiting-user' };
  });
  const configure = (turn, modelName) => f.service.run({ ...target, action: 'configure', modelSource: 'enterprise',
    ...(modelName ? { modelName } : {}) }, undefined, undefined, turn);
  assert.equal((await configure('first')).state, 'awaiting-user');
  await configure('first');
  for (const model of ['A', 'A', 'B', 'A']) assert.equal((await configure('first', model)).state, 'configured');
  await configure('next', 'A');
  assert.deepEqual(choices, ['open', 'A', 'B', 'A', 'A']);
  assert.equal((await f.run('status')).state, 'no-job');
  assert.equal(f.submitted, 0);
});

test('a concurrent configuration conflict is reported and invalidates previous choices for the same target', async t => {
  const f = fixture({ agent: { installed: true, setupState: 'ready', modelPick: true } });
  const results = ['configured', 'conflict', 'configured', 'conflict', 'configured'];
  t.mock.method(require('./agent-setup-configuration.cjs'), 'run', async () => ({ state: results.shift() }));
  const configure = modelName => f.service.run({ ...target, action: 'configure', modelSource: 'enterprise', modelName },
    undefined, undefined, 'same-turn');
  assert.equal((await configure('A')).state, 'configured');
  assert.equal((await configure('B')).state, 'conflict');
  assert.equal((await configure('A')).state, 'configured');
  assert.equal((await configure('B')).state, 'conflict');
  assert.equal((await configure('B')).state, 'configured');
  assert.deepEqual(results, []);
  assert.equal((await f.run('status')).state, 'no-job');
});

test('controlled work, isolated review and automation cannot reuse the preceding ordinary turn capability', () => {
  const [definition] = definitions({ identity, policy: { mode: 'full' }, invoke: () => assert.fail() });
  let names = ['read'];
  const session = { getToolDefinition: () => definition, getActiveToolNames: () => names, setActiveToolsByName: next => { names = next; } };
  assert.equal(definition.defaultActive, false);
  const release = prepare(session, true);
  assert.ok(names.includes(name)); assert.ok(currentTurn(session));
  release(); assert.equal(currentTurn(session), undefined);
  prepare(session, false);
  assert.deepEqual(names, ['read']); assert.equal(currentTurn(session), undefined);
  const clean = prepare(session, true);
  const later = currentTurn(session);
  release();
  assert.equal(currentTurn(session), later);
  clean();
});

test('remote management is gated and rechecked for a running job; no fallback to top-level inventory', async () => {
  for (const machine of [{ execution: 'backend' }, { scope: 'other-device' }, { online: false },
    { runnerId: 'other-runner' }, { deploymentRestricted: true }]) {
    const f = fixture({ machine });
    assert.equal((await f.run('install')).state, 'unavailable'); assert.equal(f.submitted, 0);
  }
  const f = fixture({ machine: { scope: 'personal-cloud' }, cloud: { canManage: false } });
  assert.equal((await f.run('list')).machines.length, 0);
  assert.equal((await f.run('install')).state, 'unavailable'); assert.equal(f.submitted, 0);
  f.cloud.canManage = true;
  assert.equal((await f.run('install')).state, 'running');
  f.cloud.eligible = false;
  assert.equal((await f.run('status')).state, 'denied');
  assert.equal(f.calls.some(c => c.path.includes('/job/')), false);
});

test('manual install, unsupported platform, remote service and missing login each supply guidance', async () => {
  for (const [agent, action, message] of [
    [{ installer: 'manual' }, 'install', /厂商/], [{ installSupported: false }, 'install', /平台/],
    [{ key: 'museapp' }, 'install', /receptionist/], [{ setupState: 'unauthed', installed: true }, 'probe', /授权/],
    [{ setupState: 'nollm', installed: true }, 'probe', /模型/],
  ]) {
    const f = fixture({ agent });
    const result = await f.run(action, { agentKey: f.agent.key });
    assert.equal(result.state, 'guidance'); assert.match(result.message, message); assert.equal(f.submitted, 0);
  }
});

test('duplicate and unconfirmed submissions cannot create another job', async () => {
  let announce, release;
  const entered = new Promise(resolve => { announce = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ onRequest: async ({ init }) => { if (init.method === 'POST') { announce(); await gate; } } });
  const first = f.run('install'); await entered;
  assert.equal((await f.run('install')).state, 'running'); release(); await first;
  assert.equal((await f.run('install')).state, 'running'); assert.equal(f.submitted, 1);
  const lost = fixture({ jobId: 'runner|unrelated|run1' });
  assert.equal((await lost.run('install')).state, 'uncertain');
  assert.equal((await lost.run('install')).state, 'uncertain');
  assert.equal(lost.submitted, 1); assert.equal(lost.calls.some(c => c.path.includes('/job/')), false);
});

test('signed-in owner and policy must still match after an awaited inventory', async () => {
  const f = fixture({ onRequest: ({ path }) => { if (path === 'agent-setup') f.replaceOwner(); } });
  assert.notEqual((await f.run('install')).state, 'running'); assert.equal(f.submitted, 0);
  let current = true;
  const g = fixture({ onRequest: () => { current = false; } });
  const result = await g.service.run({ ...target, action: 'install' }, null, () => { if (!current) throw Error('changed'); });
  assert.notEqual(result.state, 'running'); assert.equal(g.submitted, 0);
});

test('lost, unrelated and expired jobs have distinct terminal states', async () => {
  const f = fixture({ job: { key: 'other' } });
  assert.equal((await f.run('status')).state, 'no-job');
  await f.run('install');
  assert.equal((await f.run('status')).state, 'lost'); assert.equal(f.submitted, 1);
  const g = fixture({ onRequest: ({ path }) => path.includes('/job/') ? new Response(null, { status: 410 }) : null });
  await g.run('install');
  assert.equal((await g.run('status')).state, 'lost');
  let offline = true;
  const h = fixture({ onRequest: ({ path }) => path.includes('/job/') && offline ? new Response(null, { status: 404 }) : null });
  await h.run('install');
  assert.equal((await h.run('status')).state, 'unavailable');
  offline = false;
  assert.equal((await h.run('status')).state, 'running');
  assert.equal(h.submitted, 1);
});

test('a successful probe does not carry over to a different same-name provider in the same turn', async () => {
  const f = fixture({ agent: { installed: true, modelPick: true, setupState: 'ready', model: 'same', modelProviderId: 'a' },
    job: { action: 'probe', state: 'done', ok: true } });
  const probe = () => f.service.run({ ...target, action: 'probe' }, undefined, undefined, 'turn');
  await probe();
  assert.equal((await f.run('status')).ok, true);
  f.agent.modelProviderId = 'b';
  f.job.ok = false;
  assert.equal((await probe()).state, 'running');
  assert.equal((await f.run('status')).ok, false);
  assert.equal(f.submitted, 2);
});

test('a completed probe rechecks the provider on direct status requests, without repeated detection while polling', async () => {
  const f = fixture({ agent: { installed: true, modelPick: true, setupState: 'ready', model: 'same', modelProviderId: 'a' },
    job: { action: 'probe', state: 'running' } });
  await f.run('probe');
  assert.equal((await f.run('status')).state, 'running');
  assert.equal(f.calls.filter(c => c.path === 'agent-setup').length, 1);
  f.agent.modelProviderId = 'b';
  Object.assign(f.job, { state: 'done', ok: true });
  assert.equal((await f.run('status')).state, 'stale');
  assert.equal((await f.run('status')).state, 'stale');
  assert.equal(f.submitted, 1);
});

test('an in-flight probe cannot be reported as the current selection after a fresh inspection', async () => {
  const f = fixture({ agent: { installed: true, modelPick: true, setupState: 'ready', model: 'same', modelProviderId: 'a' },
    job: { action: 'probe', state: 'running' } });
  await f.run('probe');
  f.agent.modelProviderId = 'b';
  await f.run('inspect');
  assert.equal((await f.run('status')).state, 'running');
  Object.assign(f.job, { state: 'done', ok: true });
  assert.equal((await f.run('status')).state, 'stale');
  assert.equal(f.submitted, 1);
});

test('a removed selection on a provider-specific runtime must not silently probe the first local model', async t => {
  const saved = require('../local-agent-model-store.cjs');
  const catalog = require('../local-model-store.cjs');
  t.mock.method(saved, 'configured', () => true);
  t.mock.method(saved, 'fromIdentity', () => ({ configured: false, revision: 1 }));
  t.mock.method(catalog, 'get', () => ({ usable: [{ name: 'private-first' }] }));
  t.mock.method(catalog, 'resolve', () => ({ modelRef: 'private-first', localOnly: true, modality: 'chat' }));
  const f = fixture({ agent: { installed: true, modelPick: true, managedProvider: 'copilot-openai-completions',
    setupState: 'nollm', model: 'missing', modelGone: true }, useLocalStore: true,
    privateProbe: async () => assert.fail('unexpected private probe') });
  assert.equal((await f.run('inspect')).next, 'none');
  assert.equal((await f.run('probe')).state, 'guidance');
});

test('a guided model change retires the previous probe receipt even in one turn', async t => {
  let selected = 'first';
  const f = fixture({ agent: { installed: true, modelPick: true, setupState: 'ready' },
    privateSelection: () => ({ revision: 1, model: { modelRef: selected } }),
    privateProbe: async ({ model }) => ({ ok: model.modelRef === 'first' }) });
  t.mock.method(require('./agent-setup-configuration.cjs'), 'run', async () => {
    selected = 'second';
    return { state: 'configured' };
  });
  const run = input => f.service.run({ ...target, ...input }, undefined, undefined, 'turn');
  assert.equal((await run({ action: 'probe' })).ok, true);
  assert.equal((await run({ action: 'configure', modelSource: 'local', modelName: 'second' })).state, 'configured');
  assert.equal((await run({ action: 'status' })).state, 'no-job');
  assert.equal((await run({ action: 'probe' })).ok, false);
});

test('a changed local model definition invalidates an in-flight test even when its reference is stable', async () => {
  let revision = 4;
  const f = fixture({ agent: { installed: true, modelPick: true, setupState: 'ready' },
    privateSelection: () => ({ revision: 1, model: { modelRef: 'same', catalogRevision: revision } }),
    privateProbe: async () => { revision++; return { ok: true }; } });
  assert.equal((await f.run('probe')).state, 'stale');
  assert.equal((await f.run('status')).state, 'stale');
});

test('the first private probe receipt checks the current installation even without an intervening inspect', async () => {
  for (const change of [
    f => { f.agent.version = '2.0.0'; },
    f => { f.agent.dependencyEnvironment.installedVersion = '22.23.3'; },
    f => { f.agent.installed = false; },
    f => { f.machine.agents = []; },
    f => { f.machine.scope = 'bound-runner'; },
  ]) {
    const f = fixture({ agent: { installed: true, modelPick: true, setupState: 'ready', version: '1.0.0' },
      privateSelection: () => ({ revision: 1, model: { modelRef: 'same' } }),
      privateProbe: async () => { change(f); return { ok: true }; } });
    f.agent.dependencyEnvironment.installedVersion = '22.23.2';
    const receipt = await f.run('probe');
    assert.equal(receipt.state, 'stale');
    assert.deepEqual(await f.run('status'), receipt);
    assert.equal(f.submitted, 0);
  }
});

test('a duplicate SDK probe after completion reuses this user turn receipt; the next user turn can test again', async () => {
  const f = fixture({ agent: { installed: true, setupState: 'ready' }, job: { action: 'probe', state: 'done', ok: true } });
  const probe = id => f.service.run({ ...target, action: 'probe' }, undefined, undefined, id);
  assert.equal((await probe('turn-1')).state, 'running');
  assert.equal((await f.run('status')).ok, true);
  assert.equal((await probe('turn-1')).ok, true);
  assert.equal(f.submitted, 1);
  assert.equal((await probe('turn-2')).state, 'running');
  assert.equal(f.submitted, 2);
});

test('local model probe stays on the private Runner channel, excludes credentials and never forwards a reference to Hub', async () => {
  const selection = { model: { key: 'sensitive-test-value', modelRef: 'private-test-reference', baseUrl: 'http://private.invalid' }, revision: 4 };
  let checks = 0;
  const f = fixture({ agent: { modelPick: true, installed: true, setupState: 'nollm' },
    privateSelection: () => selection,
    privateProbe: async ({ model, agentId, assertCurrent }) => {
      assert.equal(model, selection.model); assert.equal(agentId, target.agentKey);
      assertCurrent(); checks++; return { ok: true, sensitive: model.key };
    } });
  const result = await f.run('probe'); assert.equal(checks, 1); assert.equal(result.probeKind, 'agent-execution');
  assert.doesNotMatch(JSON.stringify([f.calls, result]), /sensitive-test-value|private-test-reference|private\.invalid/);
  assert.equal(f.submitted, 0);
  const g = fixture({ machine: { scope: 'bound-runner' }, agent: { modelPick: true, installed: true, setupState: 'ready' },
    privateSelection: () => { throw Error('remote test accessed local store'); } });
  assert.equal((await g.run('probe')).state, 'running'); assert.equal(g.submitted, 1);
});


test('one tool call streams progress without exposing logs or posting again', async () => {
  const f = fixture({ job: { phase: 'install', elapsedSeconds: 8, idleSeconds: 3 } });
  const updates = [];
  const [tool] = definitions({ identity, policy: { mode: 'standard' },
    invoke: args => f.service.run(args), wait: async () => {
      if (updates.length === 2) f.job.phase = 'verify';
      if (updates.length === 3) {
        Object.assign(f.agent, { installed: true, setupState: 'nollm' });
        Object.assign(f.job, { state: 'done', ok: true });
      }
    } });
  const { details } = await tool.execute('call', { ...target, action: 'install' }, null, row => updates.push(row.details));
  assert.deepEqual(updates.map(row => row.phase), [undefined, 'install', 'verify']);
  assert.doesNotMatch(JSON.stringify(updates), /run1|vendor output|status/);
  assert.equal(details.ok, true);
  assert.equal(details.runtimeState, 'nollm');
  assert.notEqual(details.next, 'probe');
  assert.equal(f.submitted, 1);
});

test('an interrupted tool can reconnect after restart only within the authorized conversation', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agent-setup-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { app: { getPath: () => root }, sessionId: 'conversation-1' };
  const initial = fixture(options), abort = new AbortController();
  const [tool] = definitions({ identity, policy: { mode: 'standard' },
    invoke: (input, signal) => initial.service.run(input, signal), wait: async () => abort.abort() });
  await assert.rejects(tool.execute('start', { ...target, action: 'install' }, abort.signal), /abort/i);
  assert.equal(initial.submitted, 1);
  const files = fs.readdirSync(path.join(root, 'agent-setup-jobs'));
  assert.equal(files.length, 1);
  const data = fs.readFileSync(path.join(root, 'agent-setup-jobs', files[0]), 'utf8');
  assert.doesNotMatch(data, /fixture-session|office-1|conversation-1|vendor output/);
  const other = fixture({ ...options, sessionId: 'conversation-2' });
  assert.equal((await other.run('status')).state, 'no-job');
  const denied = fixture({ ...options, machine: { canManage: false } });
  assert.equal((await denied.run('status')).state, 'denied');
  assert.equal(denied.calls.some(c => c.path.includes('/job/')), false);
  const restored = fixture(options);
  assert.equal((await restored.run('install')).state, 'running');
  assert.equal(restored.submitted, 0);
  Object.assign(restored.job, { state: 'done', ok: false, failureKind: 'disk' });
  assert.match((await restored.run('status')).message, /磁盘/);
  assert.equal((await fixture(options).run('status')).state, 'no-job');
});

test('temporary progress loss retries only reads and eventually pauses', async () => {
  const f = fixture({ onRequest: ({ path }) => path.includes('/job/') ? new Response(null, { status: 404 }) : null });
  const updates = [];
  const [tool] = definitions({ identity, policy: { mode: 'standard' }, invoke: args => f.service.run(args), wait: async () => {} });
  const result = await tool.execute('start', { ...target, action: 'install' }, null, part => updates.push(part.details));
  assert.equal(result.details.state, 'unavailable');
  assert.equal(updates.length, 4);
  assert.match(updates[1].message, /重连/);
  assert.match(result.details.message, /未确认/);
  assert.equal(f.submitted, 1);
});

test('two concurrent guides for one conversation cannot race to submit a second install', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agent-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { app: { getPath: () => root }, sessionId: 'one-chat' };
  const first = fixture(options), second = fixture(options);
  await Promise.all([first.run('install'), second.run('install')]);
  assert.equal(first.submitted + second.submitted, 1);
  assert.equal((await second.run('install')).state, 'running');
  assert.equal(first.submitted + second.submitted, 1);
});
