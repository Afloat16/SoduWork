'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, valid, capabilities } = require('./agent-setup-configuration.cjs');

function fixture(agentOverride = {}, scope = 'current-instance') {
  const agent = { key: 'copilot', modelPick: true, vendorModels: true, installed: true, managedProvider: 'fixture', ...agentOverride };
  const machine = { scope }, identity = {}, opened = [], writes = [], hub = [];
  const privateRows = [{ name: 'local:model-' + 'a'.repeat(32), modelName: 'shared', label: 'Shared', providerId: 'device-a', providerName: 'Private', localOnly: true }];
  let changed = 0;
  const deps = { localModels: { get: () => ({ usable: privateRows }) }, localDefaults: {
    configured: () => true, scopeFromIdentity: () => ({ hub: 'local-test' }),
    get: () => ({revision: 4, configured:true, agentId:agent.key}),
    set: input => writes.push(input), remove: input => writes.push(input) },
    open: input => opened.push(input), changed: () => changed++ };
  async function configure(fields, override) {
    const input = { action:'configure', runnerId:'runner-1', agentKey:agent.key, ...fields };
    assert.ok(valid(input));
    return run({ input, identity, agent, machine, check() {}, currentIdentity: async () => identity,
      models: [{ name:'alias-a', modelName:'shared', label:'Shared', providerId:'cloud-a', providerKind:'openai-compat', own:false },
        { name:'alias-b', modelName:'shared', label:'Shared', providerId:'cloud-b', providerKind:'openai-compat', own:false },
        { name:'user-alias', modelName:'shared', label:'Shared', providerId:'mine', providerKind:'openai-compat', own:true },
        { name:'messages', providerKind:'anthropic', own:false }],
      json: async (path, body, method) => { hub.push({ path, body, method }); return { ok:true, key:agent.key, model:body.model }; },
      ...override }, deps);
  }
  return { configure, agent, machine, deps, opened, writes, hub, privateRows, changed: () => changed };
}

test('an exact personal name is resolved on this device without exposing its reference to the Hub or the conversation', async () => {
  const f = fixture();
  const result = await f.configure({ modelSource:'local', modelName:'shared', provider:'Private' });
  assert.equal(result.state,'configured'); assert.deepEqual(f.hub,[]);
  assert.equal(f.writes[0].modelName, f.privateRows[0].name);
  assert.equal(f.writes[0].expectedRevision,4);
  assert.equal(f.changed(),1);
  assert.doesNotMatch(JSON.stringify(result), /Private|local:model|shared/);
});

test('a managed model must uniquely match the selected source, protocol and provider before saving its stable choice', async () => {
  const f = fixture();
  assert.equal((await f.configure({ modelSource:'enterprise', modelName:'Shared' })).state,'guidance');
  assert.equal((await f.configure({ modelSource:'enterprise', modelName:'messages' })).state,'guidance');
  assert.deepEqual(f.hub,[]);
  assert.equal((await f.configure({ modelSource:'enterprise', modelName:'Shared', provider:'cloud-b' })).state,'configured');
  assert.deepEqual(f.hub,[{ path:'agent-setup/model', method:'PUT', body:{key:'copilot', model:'alias-b', providerId:'cloud-b'} }]);
  assert.equal(f.writes[0].expectedRevision,4);
});

test('a personal Hub model and a device-only model may share the same wire name without sharing a route', async () => {
  const f = fixture();
  assert.equal((await f.configure({ modelSource:'personal', modelName:'shared' })).state,'configured');
  assert.equal(f.hub[0].body.model, 'user-alias');
  assert.equal(f.hub[0].body.providerId, 'mine');
  assert.equal((await f.configure({ modelSource:'local', modelName:'shared' })).state,'configured');
  assert.equal(f.writes.at(-1).modelName, f.privateRows[0].name);
  assert.equal(f.hub.length,1);
});

test('a Hub receipt cannot override a local choice added, removed or changed during the request', async () => {
  for (const [before, after] of [['', 'new-local'], ['old-local', ''], ['old-local', 'new-local']]) {
    const f = fixture();
    const pair = { hub: 'local-test', agentId: f.agent.key };
    let selection = before, revision = 4;
    f.deps.localDefaults.get = input => {
      assert.deepEqual(input, pair);
      return { revision, configured: Boolean(selection), modelName: selection };
    };
    let received = 0;
    const result = await f.configure({ modelSource:'enterprise', modelName:'alias-a' }, {
      json: async (_path, body, method) => {
        assert.equal(method, 'PUT');
        selection = after; revision++; received++;
        return { ok:true, key:body.key, model:body.model };
      },
    });
    assert.equal(received, 1); assert.equal(result.state, 'conflict');
    assert.deepEqual(f.writes, []); assert.equal(selection, after);
    assert.equal(f.changed(), 1);
    assert.doesNotMatch(JSON.stringify(result), /old-local|new-local/);
  }
});

test('concurrent storage revisions return a conflict for both local and Hub choices', async () => {
  for (const source of ['enterprise','local']) {
    const f = fixture();
    const stale = () => { throw Object.assign(Error('stale revision'), { code:'LOCAL_AGENT_MODEL_CONFLICT' }); };
    f.deps.localDefaults.remove = stale; f.deps.localDefaults.set = stale;
    const result = await f.configure({ modelSource:source, modelName:source === 'local' ? 'shared' : 'alias-a' });
    assert.equal(result.state,'conflict');
    assert.equal(f.hub.length,source === 'local' ? 0 : 1);
  }
});

test('configuration without a named model targets the correct control and never selects a default automatically', async () => {
  const f = fixture(), account = fixture({key:'codex',modelPick:false,vendorModels:false});
  assert.equal((await f.configure({})).state,'awaiting-user');
  assert.equal((await f.configure({modelSource:'vendor'})).mode,'account');
  assert.deepEqual(f.opened.map(row => [row.runnerId,row.agentKey,row.mode]), [['runner-1','copilot','model'],['runner-1','copilot','account']]);
  assert.deepEqual(f.writes,[]); assert.deepEqual(f.hub,[]);
  assert.deepEqual(capabilities(account.machine,account.agent).modelSources,['vendor']);
  assert.equal((await account.configure({modelSource:'enterprise', modelName:'shared'})).state,'guidance');
  assert.equal((await account.configure({})).mode,'account');
  assert.equal((await fixture({key:'droid',cliModelConfig:true,modelPick:false}).configure({})).mode,'cli');
  assert.equal((await fixture({key:'droid',cliModelConfig:true,modelPick:false,setupState:'unauthed'}).configure({})).mode,'account');
  assert.equal((await fixture({installed:false}).configure({})).state,'guidance');
});

test('explicit vendor sign-in focuses the account control while provider-only wizards keep CLI focus', async () => {
  const choose = { modelSource:'vendor' };
  for (const guide of [{ accountSetup:{ command:'fixture login' } }, { accountGuide:'https://example.test/official' }]) {
    const claude = fixture({ key:'claude-acp', modelPick:false, cliModelConfig:true, ...guide });
    assert.equal((await claude.configure(choose)).mode, 'account');
    assert.equal((await claude.configure({})).mode, 'cli');
    assert.deepEqual(claude.writes, []);
  }
  for (const key of ['openclaw','reasonix']) {
    for (const setupCommandKind of ['cli', undefined]) {
      const agent = fixture({ key, modelPick:false, cliModelConfig:true, setupCommandKind,
        setupState:'unauthed', accountSetup:{ command:'fixture setup' } });
      assert.equal((await agent.configure(choose)).mode, 'cli');
    }
  }
});

test('remote execution machines cannot inspect device profiles or receive a local model', async () => {
  const f = fixture({},'bound-runner');
  f.deps.localModels.get = () => assert.fail('read local models for remote');
  f.deps.localDefaults.get = () => assert.fail('read local defaults for remote');
  assert.equal((await f.configure({ modelSource:'local',modelName:'shared' })).state,'guidance');
  assert.equal((await f.configure({ modelSource:'enterprise',modelName:'alias-a' })).state,'guidance');
  assert.deepEqual(f.writes,[]); assert.deepEqual(f.hub,[]);
});

test('only explicit source/model input is admitted and a mismatched save receipt preserves the local override', async () => {
  const f = fixture();
  for (const extra of [{password:'x'}, {modelName:'a'}, {modelSource:'local',modelName:'a\nb'},
    {modelSource:'vendor',modelName:'a'}, {provider:'p'}, {modelSource:'unknown'}])
    assert.equal(valid({action:'configure', runnerId:'test', agentKey:'pi', ...extra}),false);
  const result = await f.configure({ modelSource:'enterprise',modelName:'alias-a' }, {json: async () => ({ok:true,model:'other',key:'copilot'})});
  assert.equal(result.state,'guidance'); assert.deepEqual(f.writes,[]); assert.equal(f.changed(),0);
});
