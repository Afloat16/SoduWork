'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/panels/panels-agents.js'), 'utf8');
function fixture() {
  const listeners = {}, body = { innerHTML: '', querySelectorAll: () => [] };
  const context = { console, setTimeout, clearTimeout, setInterval, clearInterval,
    esc: value => String(value || ''), addEventListener: (name, fn) => { listeners[name] = fn; },
    document: { getElementById: id => id === 'agBody' ? body : null },
    SoduWorkAPI: {}, petSay() {} };
  context.window = context;
  vm.createContext(context); vm.runInContext(source, context);
  return { context, listeners, body, run: code => vm.runInContext(code, context) };
}
const machine = agents => ({ runnerId: 'computer', scope: 'current-instance', label: 'Fixture', env: {}, agents });
const base = { key: 'opencode', name: 'OpenCode', installed: true, present: true,
  state: 'ready', version: '1.18.18', bin: 'opencode.exe', model: 'selected-model' };

test('workspace idle discovery feeds the first open without mounting UI or crossing owners', async () => {
  for (const outcome of ['warm', 'joined', 'changed', 'offline', 'failed']) {
    const f = fixture();
    let finish, calls = 0, paints = 0, owner = 'first';
    f.context.requestIdleCallback = fn => fn();
    f.context.SoduWorkAPI.taskStorageKey = () => owner;
    f.context.SoduWorkAPI.localAgentSetup = () => {
      calls++;
      return new Promise((resolve, reject) => { finish = outcome === 'failed' ? reject : resolve; });
    };
    f.context._agRender = () => { paints++; };
    f.listeners['soduwork-workspace-ready']();
    await Promise.resolve();
    const joined = outcome === 'joined' && f.context._agLoad();
    if (outcome === 'changed') owner = 'second';
    finish(outcome === 'offline' ? { machines:[], agents:[] } : { machines:[machine([base])], agents:[base] });
    await new Promise(resolve => setImmediate(resolve));
    await joined;
    assert.equal(calls, 1);
    assert.equal(paints, joined ? 1 : 0);
    assert.equal(f.run('_agLoaded.agents'), ['warm', 'joined'].includes(outcome));
    assert.equal(f.run('_agFlights.agents'), null);
    if (outcome === 'warm') {
      const refresh = f.context._agLoad();
      assert.equal(paints, 1);
      finish(null);
      await refresh;
    }
  }
});

test('local, account-added and enterprise model sources remain distinguishable in management', () => {
  const f = fixture();
  f.run("_agData={models:[{name:'local:opaque',label:'Personal'},{name:'hub-private',label:'Personal',own:true},{name:'shared',label:'Personal'}]}");
  const html = f.context._agModelHtml({modelPick:true,key:'pi'});
  for (const kind of ['本机模型','账号添加的模型','企业模型']) assert.ok(html.includes('Personal · ' + kind));
});

test('an unpinned duplicate name stays unresolved until the user chooses its provider', () => {
  const f = fixture();
  f.run("_agData={models:[{name:'shared',providerId:'a'},{name:'shared',providerId:'b'}]}");
  const pair = { modelPick:true, key:'pi', model:'shared' };
  assert.match(f.context._agModelHtml(pair), /selected disabled>shared · 请选择模型服务商/);
  assert.doesNotMatch(f.context._agModelHtml({ ...pair, modelProviderId:'b' }), /请选择模型服务商/);
  assert.match(f.context._agModelHtml({ ...pair, modelProviderId:'missing' }), /selected disabled>shared（已不可用）/);
});

test('managed Agent defaults disclose Anthropic incompatibility while account-based Agents remain unchanged', () => {
  const f = fixture();
  f.run("_agData={models:[{name:'anthropic-model',providerKind:'anthropic'},{name:'openai-model',providerKind:'openai-compat'}]}");
  for (const model of ['anthropic-model', '']) {
    const html = f.context._agModelHtml({ modelPick: true, key: 'pi', model, modelEffective: 'anthropic-model' });
    assert.match(html, /OpenAI 兼容协议/);
    assert.match(html, /Anthropic 模型需使用支持其协议的 Agent/);
  }
  assert.match(f.context._agModelHtml({ modelPick: true, key: 'pi', model: 'openai-model' }), /role="note"/);
  f.run("_agData={models:[{name:'openai-model',providerKind:'openai-compat'}]}");
  assert.doesNotMatch(f.context._agModelHtml({ modelPick: true, key: 'pi', model: 'openai-model' }), /ag-model-warn/);
  assert.doesNotMatch(f.context._agModelHtml({ modelPick: false, key: 'codex', model: 'anthropic-model' }), /OpenAI 兼容/);
});

test('enterprise ACP model menus offer only compatible services and preserve an unavailable choice', () => {
  const f = fixture();
  f.run("_agData={models:[{name:'native',providerKind:'anthropic'},{name:'compatible'}],completionsModels:[{name:'compatible'}]}");
  const agent = { modelPick: true, key: 'copilot', managedProvider: 'copilot-openai-completions' };
  const html = f.context._agModelHtml(agent);
  assert.match(html, /value="compatible"/);
  assert.doesNotMatch(html, /value="native"/);
  assert.match(f.context._agModelHtml({ ...agent, model: 'native', modelGone: true }), /native（已不可用）/);
  f.run('_agData.completionsModels=[]');
  assert.match(f.context._agModelHtml(agent), /OpenAI Chat Completions/);
});

test('Agent management renders only this client even when cloud and other instances share its label', () => {
  const f = fixture();
  f.context.machines = [machine([base]),
    { ...machine([base]), runnerId: 'cloud', scope: 'personal-cloud', isCurrentDevice: true },
    { ...machine([base]), runnerId: 'other', scope: 'bound-runner' },
    { ...machine([base]), runnerId: 'unknown', scope: undefined }].map(m => ({...m,label:'我的电脑'}));
  f.run('_agData={machines,modelCount:1}');
  f.context._agRender();
  assert.equal(f.run('_agMachines().length'), 1);
  assert.match(f.body.innerHTML, /本机 AI 助手/);
  assert.match(f.body.innerHTML, /data-ak="computer~opencode"/);
  assert.doesNotMatch(f.body.innerHTML, /data-ak="(?:cloud|other|unknown)~/);
});

test('empty Hub catalog warns only on a machine with blocked Agents and no testable Agent', () => {
  const f = fixture();
  const pi = { key: 'pi', name: 'Pi', installed: true, state: 'nollm' };
  const codex = { key: 'codex', name: 'Codex', installed: true, state: 'ready' };
  function render(machines, modelCount = 0) {
    f.context.inventory = { machines, modelCount };
    f.run('_agData = inventory');
    f.context._agRender();
    return f.body.innerHTML;
  }
  assert.match(render([machine([pi])]), /class="ag-warn"/);
  const mixed = render([machine([pi, codex])]);
  assert.doesNotMatch(mixed, /class="ag-warn"/);
  assert.match(mixed, /data-agstate="nollm" data-ak="computer~pi"/);
  assert.match(mixed, /data-agstate="ready" data-ak="computer~codex"/);
  assert.doesNotMatch(render([machine([pi])], 1), /class="ag-warn"/);
  assert.doesNotMatch(render([machine([])]), /class="ag-warn"/);
  const cloud = { ...machine([codex]), runnerId: 'cloud', scope: 'personal-cloud' };
  assert.match(render([machine([pi]), cloud]), /class="ag-warn"/);
});

test('cloud-only and legacy backend inventories cannot become a local fallback', () => {
  const f = fixture(); f.context.agent = base;
  for (const payload of [
    "{machines:[{runnerId:'cloud',scope:'personal-cloud',agents:[agent]}],agents:[agent],modelCount:0}",
    "{machines:[],agents:[agent],execution:'backend',modelCount:0}",
    "{agents:[agent],env:{host:'My computer'},modelCount:0}",
  ]) {
    f.run('_agData=' + payload);
    f.context._agRender();
    assert.equal(f.run('_agMachines().length'), 0);
    assert.match(f.body.innerHTML, /本机引擎暂不可用/);
    assert.match(f.body.innerHTML, /请在「云端环境」中管理远程执行机/);
    assert.doesNotMatch(f.body.innerHTML, /data-ak=|一个模型都用不了/);
  }
});

test('local discovery uses its dedicated API and preserves the actual Runner diagnostic', async () => {
  const f = fixture();
  f.context.SoduWorkAPI.agentSetup = () => { throw Error('Unscoped discovery is forbidden'); };
  f.context.SoduWorkAPI.localAgentSetup = async () => ({machines:[],env:{why:'Local Runner reconnecting'},modelCount:null});
  await f.context._agLoad(true);
  assert.match(f.body.innerHTML, /Local Runner reconnecting/);
});

test('Agent probes resolve current defaults instead of pinning a stale displayed model', async () => {
  for (const automatic of [false, true]) {
    const f = fixture(), calls = [];
    f.context._agRender = () => {};
    f.context.local = machine([{ ...base, modelPick: true, localModelDefault: true,
      modelAutomatic: automatic, model: 'deleted-model', modelEffective: 'deleted-model' }]);
    f.run('_agData={machines:[local]}');
    f.context.SoduWorkAPI.agentProbe = async (...args) => {
      calls.push(args);
      return { ok: true, localOnly: true, probeKind: 'agent-execution' };
    };
    await f.context._agRun('computer~opencode', 'probe');
    assert.deepEqual(calls, [['opencode', '', 'computer']]);
  }
});

test('a changed probe selection refreshes the catalog and never certifies another current model', async () => {
  for (const next of ['tested-model', 'newer-model']) {
    const f = fixture();
    f.context._agRender = () => {};
    const before = { ...base, modelEffective: 'deleted-model' };
    const tested = { ...base, modelEffective: 'tested-model', configRevision: 'local:2' };
    f.context.local = machine([before]);
    f.run('_agData={machines:[local]}');
    f.context.SoduWorkAPI.agentProbe = async () => ({ ok: true, localOnly: true,
      probeKind: 'agent-execution', probeAgent: tested, modelName: 'tested-model' });
    let refreshes = 0;
    f.context.SoduWorkAPI.localAgentSetup = async () => {
      refreshes++;
      f.context.current = { ...tested, modelEffective: next };
      return { machines: [machine([f.context.current])] };
    };
    await f.context._agRun('computer~opencode', 'probe');
    assert.equal(refreshes, 1);
    assert.equal(f.context._agState(f.context.current, 'computer~opencode'), next === 'tested-model' ? 'ok' : 'ready');
    assert.equal(f.context._agState(before, 'computer~opencode'), 'ready');
  }
});

test('private execution rechecks the installation before display and binds the result to the interpreter', async () => {
  for (const change of ['none', 'interpreter', 'path', 'offline', 'removed', 'disabled', 'absent']) {
    const f = fixture(), ak = 'computer~opencode';
    const agent = { ...base, dependencyEnvironment: { runtime: 'node', installedVersion: '22.23.2' } };
    f.context._agRender = () => {};
    let reads = 0;
    f.context.SoduWorkAPI.localAgentSetup = async () => {
      if (++reads > 1 && change === 'offline') throw Error('offline');
      if (reads > 1 && change === 'absent') return { machines: [] };
      return { machines: [machine([structuredClone(agent)])] };
    };
    await f.context._agLoad(true);
    f.context.SoduWorkAPI.agentProbe = async () => {
      const probeAgent = structuredClone(agent);
      if (change === 'interpreter') agent.dependencyEnvironment.installedVersion = '22.23.3';
      if (change === 'path') agent.bin = 'new/opencode.exe';
      if (change === 'removed') agent.installed = false;
      if (change === 'disabled') agent.modelPick = false;
      return { localOnly: true, probeKind: 'agent-execution', ok: true, probeAgent };
    };
    await f.context._agRun(ak, 'probe');
    assert.equal(reads, 2);
    const current = () => f.run('_agData.machines[0].agents[0]');
    if (change !== 'none') {
      assert.equal(f.run('_agJobs["computer~opencode"].state'), 'lost');
      assert.equal(f.run('_agProbeResults.size'), 0);
      assert.equal(f.context._agState({ ...base, dependencyEnvironment: { installedVersion: '22.23.2' } }, ak), 'ready');
    }
    if (change === 'none') {
      assert.equal(f.context._agState(current(), ak), 'ok');
      agent.dependencyEnvironment.installedVersion = '22.23.3';
      await f.context._agLoad(true);
      assert.equal(f.context._agState(current(), ak), 'ready');
      agent.dependencyEnvironment.installedVersion = '22.23.2';
      await f.context._agLoad(true);
      assert.equal(f.context._agState(current(), ak), 'ready');
    }
  }
});

async function privateProbes() {
  const f = fixture(), c = f.context;
  const agents = [{ ...base }, { ...base, key: 'another' }];
  c._agRender = () => {};
  c.SoduWorkAPI.localAgentSetup = async () => ({ machines: [machine(structuredClone(agents))] });
  c.SoduWorkAPI.runners = async () => ({ runners: [] });
  c.SoduWorkAPI.agentProbe = async key => ({ localOnly: true, probeKind: 'agent-execution', ok: true,
    probeAgent: structuredClone(agents.find(a => a.key === key)) });
  await c._agLoad(true);
  return { ...f, agents };
}

test('simultaneous private probes validate both receipts independently', async () => {
  const { context, agents } = await privateProbes();
  await Promise.all(agents.map(a => context._agRun('computer~' + a.key, 'probe')));
  for (const agent of agents) assert.equal(context._agState(agent, 'computer~' + agent.key), 'ok');
});

test('switching to Runner nodes does not invalidate a private receipt or replace its inventory check', async () => {
  const { context, run } = await privateProbes();
  const pending = context._agRun('computer~opencode', 'probe');
  run("_agView='runners'");
  await pending;
  assert.equal(context._agState(base, 'computer~opencode'), 'ok');
  assert.equal(run('_agView'), 'runners');
});

test('a delayed older inventory cannot undo a newer refresh and revive a stale success', async () => {
  const { context, run, agents } = await privateProbes();
  let release;
  context.SoduWorkAPI.localAgentSetup = () => new Promise(resolve => { release = resolve; });
  const pending = context._agRun('computer~opencode', 'probe');
  await new Promise(resolve => setImmediate(resolve));
  const updated = { ...base, bin: 'updated/opencode.exe' };
  context.SoduWorkAPI.localAgentSetup = async () => ({ machines: [machine([updated])] });
  await context._agLoad(true);
  release({ machines: [machine(agents)] });
  await pending;
  assert.equal(run('_agData.machines[0].agents[0].bin'), updated.bin);
  assert.equal(run('_agJobs["computer~opencode"].state'), 'lost');
  assert.equal(run('_agProbeResults.size'), 0);
});

test('a broken desktop Pi offers a bundled check without standalone repair', () => {
  const f = fixture();
  const pi = { ...base, key: 'pi', name: 'Pi', bundled: true, installed: false,
    setupState: 'broken', runtimeIssue: 'Bundle failed to start', warn: 'Bundle failed to start' };
  f.run("_agJobs['computer~pi']={ action:'check', state:'done', ok:false, detail:'Bundle failed to start' }");
  const detail = f.context._agBodyHtml(pi, 'broken', 'computer~pi');
  const card = f.context._agRowHtml(pi, { runnerId: 'computer' });
  for (const html of [detail, card]) {
    assert.match(html, /data-acheck="computer~pi"/);
    assert.doesNotMatch(html, /data-ainstall=|data-aupdate=|data-aunin=|data-aprobe=/);
  }
  assert.equal(detail.split('Bundle failed to start').length, 2);
});

test('Pi cannot be uninstalled when old runners omit bundled metadata or its payload is broken', async () => {
  const f = fixture(); let calls = 0;
  f.context.SoduWorkAPI.agentInstall = async () => { calls++; return { jobId: 'unexpected' }; };
  for (const state of ['ready', 'broken', 'missing']) {
    const pi = { ...base, key: 'pi', name: 'Pi', bundled: false, state, setupState: state,
      installed: state === 'ready', canUninstall: true };
    f.context.pi = pi;
    f.run("_agData={machines:[{runnerId:'computer',scope:'current-instance',agents:[pi]}]};_agConfirm='computer~pi'");
    const html = f.context._agBodyHtml(pi, state, 'computer~pi');
    assert.doesNotMatch(html, /data-aunin=|data-adoun=/);
    await f.context._agRun('computer~pi', 'uninstall');
  }
  assert.equal(calls, 0);
});

test('local details and authorization retain host facts without repeating them in the section title', () => {
  const f = fixture();
  const m = { runnerId: 'cloud', label: '我的电脑', host: 'linux-cloud', os: 'linux', agents: [base] };
  assert.equal(f.context._agMachineIdentity(m), '远程执行环境 · 我的电脑 · linux-cloud · linux');
  assert.equal(f.context._agMachineIdentity({...m,isCurrentDevice:false,scope:'personal-cloud'}), '个人云端 · 我的电脑 · linux-cloud · linux');
  assert.equal(f.context._agMachineIdentity({...m,isCurrentDevice:true}), '当前客户端 · 我的电脑 · linux-cloud · linux');
  assert.match(f.context._agMachineHtml(m), /本机 AI 助手/);
  f.context.machine = {...m,scope:'current-instance'};
  f.run("_agData={machines:[machine]};_agOpen='cloud~opencode'");
  assert.match(f.context._agDrawer(), /装在.*linux-cloud · linux/);
});

test('unknown Codex login keeps installation facts but offers connection instead of dispatch', () => {
  const f = fixture();
  const a = { ...base, key:'codex', auth:'unauthed', authStatus:'unknown', setupState:'unknown', loginAvailable:true };
  const status = f.context._agPresentation(a);
  assert.equal(status.installed, true);
  assert.equal(status.canProbe, false);
  assert.equal(status.primaryAction, 'configure');
  assert.equal(status.configMode, 'account');
  assert.equal(status.state, 'unknown');
});

test('agent list and details display the probe warning and distinguish busy jobs', () => {
  const f = fixture(), agent = { ...base };
  const card = () => f.context._agRowHtml(agent, machine([agent]));
  const detail = () => f.context._agBodyHtml(agent, 'ready', 'computer~opencode');
  const probe = render => render().match(/<button [^>]*data-aprobe="computer~opencode"[^>]*>.*?<\/button>/)?.[0] || '';
  assert.match(card(), /data-atoggle="computer~opencode" aria-haspopup="dialog">详情<svg aria-hidden="true"/);
  for (const render of [card, detail]) {
    const html = probe(render);
    assert.match(html, /title="测试会发起真实请求，可能产生用量。"/);
    assert.match(html, /<svg aria-hidden="true".*<\/svg>测试<\/button>/);
    assert.doesNotMatch(html, /disabled|aria-busy/);
  }
  f.run("_agJobs['computer~opencode'] = { state:'running', action:'probe', startedAt:Date.now(), lines:[] }");
  for (const render of [card, detail]) assert.match(probe(render), /disabled aria-busy="true".*测试中…/);
  f.run("_agJobs['computer~opencode'].action = 'update'");
  for (const render of [card, detail]) {
    assert.match(probe(render), /disabled/);
    assert.doesNotMatch(probe(render), /aria-busy|测试中/);
  }
});

test('unknown Codex installation offers refresh in the card and details', () => {
  const f = fixture(), agent = { ...base, key: 'codex', installed: false, setupState: 'unknown' };
  const card = f.context._agRowHtml(agent, machine([agent]));
  const details = f.context._agBodyHtml(agent, 'unknown', 'computer~codex');
  for (const html of [card, details]) {
    assert.match(html, /data-arefresh[^>]*>重新探测/);
    assert.doesNotMatch(html, /data-ainstall/);
  }
});

test('native login requires advertised support and remains scoped to its machine', async () => {
  const f = fixture(), calls = [];
  const codex = {...base,key:'codex',name:'Codex',loginAvailable:true};
  f.context.codex = codex; f.context._agRender = () => {}; f.context._agPoll = () => {};
  f.run(`_agData={machines:[{runnerId:'native',scope:'current-instance',agents:[codex]},{runnerId:'old',scope:'current-instance',agents:[{...codex,loginAvailable:false}]}]}`);
  f.context.SoduWorkAPI.agentInstall = async () => {throw Error('Opening a dialog must not start authorization')};
  f.context.CodexAuthDialog = {open: async options => calls.push(options.runnerId)};
  assert.match(f.context._agBodyHtml(codex,'ready','native~codex'),/data-alogin="native~codex"/);
  assert.doesNotMatch(f.context._agBodyHtml({...codex,loginAvailable:false},'ready','old~codex'),/data-alogin/);
  assert.doesNotMatch(f.context._agBodyHtml({...codex,key:'codex-harness'},'ready','native~codex-harness'),/data-alogin/);
  await f.context._agRun('old~codex','login');
  await f.context._agRun('native~codex-harness','login');
  await f.context._agRun('native~codex','login');
  await f.context._agRun('native~codex','login');
  assert.deepEqual(calls,['native','native']);
  assert.doesNotMatch(f.context._agJobHtml({action:'login',lines:['secret-token']}),/secret-token/);
});

test('authorization completion tests only the original machine after a fresh detector read', async () => {
  const f = fixture(), calls = [];
  f.context._agRender = () => {}; f.context._agPoll = () => {};
  f.context.codex = {...base,key:'codex',name:'Codex',auth:'unauthed',state:'unauthed',loginAvailable:true};
  f.run(`_agData={machines:[{runnerId:'native',scope:'current-instance',agents:[codex]}]}`);
  let options;
  f.context.CodexAuthDialog = {open: async value => {options=value}};
  f.context.SoduWorkAPI.localAgentSetup = async () => {calls.push('detect');return{machines:[{runnerId:'native',scope:'current-instance',agents:[{...f.context.codex,auth:'authed',state:'ready'}]}]}};
  f.context.SoduWorkAPI.agentProbe = async (key,model,runnerId) => {calls.push({key,runnerId});return{jobId:'probe'}};
  await f.context._agRun('native~codex','probe');
  assert.deepEqual(calls,[]);
  await options.onProbe();
  assert.deepEqual(calls,['detect',{key:'codex',runnerId:'native'}]);
  f.listeners['soduwork-data-scope-changed']();
  await options.onProbe();
  assert.equal(calls.length,2);
});

test('authorization does not interrupt another operation on the same machine', async () => {
  const f = fixture();let opened=0;
  f.context.codex = {...base,key:'codex',loginAvailable:true};
  f.run(`_agData={machines:[{runnerId:'native',scope:'current-instance',agents:[codex]}]};_agJobs['native~codex']={state:'running',action:'install'}`);
  f.context.CodexAuthDialog = {open: async () => {opened++}};
  await f.context._agRun('native~codex','login');
  assert.equal(opened,0);
});

for (const [state, installed, label, action] of [
  ['missing', false, '没装', 'install'], ['setup', false, '待准备组件', 'install'],
  ['disabled', false, '已停用', 'install'], ['broken', false, '需要修复', 'install'],
  ['nollm', true, '还差模型', 'details'], ['unauthed', true, '还没登录', 'details'],
  ['ready', true, '可以派活', 'probe'], ['probeFailed', true, '测了没通', 'probe'],
]) test(`one presentation controls the ${state} card, detail and action`, () => {
  const f = fixture(), a = { ...base, state, installed, why: 'Specific current reason',
    warnNow: state === 'broken' ? 'Native dependency failed' : '',
    probe: { ok: true, at: 100, detail: 'Earlier success', historical: true } };
  const p = f.context._agPresentation(a);
  assert.equal(p.label, label); assert.equal(p.primaryAction, action);
  const card = f.context._agRowHtml(a, machine([a]));
  const detail = f.context._agBodyHtml(a, f.context._agState(a), 'computer~opencode');
  assert.match(card, new RegExp(label)); assert.match(detail, new RegExp(label));
  assert.doesNotMatch(card, /装得不干净/);
  assert.equal(card.includes('data-aprobe='), action === 'probe');
  assert.equal(card.includes('data-ainstall='), action === 'install');
  assert.equal(p.installed, installed);
  if (state === 'broken') assert.match(detail, /Native dependency failed/);
  if (!installed) assert.doesNotMatch(detail, /ag-probe is-ok/);
});

test('legacy partial installs and bundled setup do not produce contradictory badges', () => {
  const f = fixture();
  const broken = { ...base, present: undefined, state: 'missing', installed: false, warnNow: '启动自检失败' };
  assert.equal(f.context._agPresentation(broken).state, 'broken');
  assert.equal(f.context._agPresentation({ key: 'opencode', state: 'missing', installed: false,
    warnNow: '需要准备依赖' }).state, 'missing');
});

test('old ready probes remain compatible; current lifecycle gates dominate earlier results', () => {
  const f = fixture();
  for (const ok of [true, false]) {
    assert.equal(f.context._agState({ ...base, probe: { ok, at: 100 } }), ok ? 'ok' : 'bad');
    for (const state of ['missing', 'setup', 'disabled', 'broken', 'nollm', 'unauthed']) {
      assert.equal(f.context._agState({ ...base, state, probe: { ok, at: 100 } }), state);
    }
  }
  assert.equal(f.context._agState({ ...base, probe: { ok: true, at: 100, historical: true } }), 'ready');
  assert.equal(f.context._agState({ ...base, state: 'missing', setupState: 'broken', installed: false }), 'broken');
});

test('a completed probe belongs to its runner, version and model until those change', () => {
  const f = fixture(); f.context.agent = base;
  f.run(`_agJobs['computer~opencode'] = { action:'probe',state:'done',ok:true,
    context:_agProbeContext(agent), finishedAt:Date.now(), detail:'This test passed' };`);
  const a = { ...base, probe: { ok: false, at: 100, historical: true, detail: 'Old failure' } };
  assert.equal(f.context._agState(a, 'computer~opencode'), 'ok');
  assert.equal(f.context._agState(a, 'another~opencode'), 'ready');
  assert.equal(f.context._agState({ ...a, model: 'different' }, 'computer~opencode'), 'ready');
  assert.equal(f.context._agState({ ...a, version: 'next' }, 'computer~opencode'), 'ready');
  assert.equal(f.context._agState({ ...a, state: 'broken', installed: false }, 'computer~opencode'), 'broken');
});

test('legacy saved probes do not follow an observed model or version change', () => {
  const f = fixture(), a = { ...base, probe: { ok: true, at: 100, detail: 'Passed earlier' } };
  assert.equal(f.context._agState(a, 'computer~opencode'), 'ok');
  assert.equal(f.context._agState({ ...a, model: 'next-model' }, 'computer~opencode'), 'ready');
  assert.equal(f.context._agState({ ...a, version: 'next-version' }, 'computer~opencode'), 'ready');
  assert.equal(f.context._agState({ ...a, model: 'next-model', probe: { ...a.probe, at: 200 } }, 'computer~opencode'), 'ok');
});

test('unknown states are renderable and overview counts only complete installations', () => {
  const f = fixture(), agents = [base, { ...base, key: 'qwen', state: 'setup', installed: false },
    { ...base, key: 'broken', state: 'broken', installed: false },
    { ...base, key: 'unknown', state: 'future-state', installed: false }];
  assert.equal(f.context._agPresentation(agents[3]).state, 'unknown');
  const html = f.context._agMachineHtml(machine(agents));
  assert.match(html, /<b>1<\/b> 已装/); assert.match(html, /<b>0<\/b> 测通/);
  assert.match(html, /待重新探测/);
});

test('reopening a view paints its own snapshot immediately, coalesces requests and only publishes changes', async () => {
  const f = fixture(), requests = [], broadcasts = [];
  const make = version => {
    const agents = [{ ...base, version }];
    return { machines: [machine(agents)], agents };
  };
  const panel = { classList: { add() {}, remove() {}, contains: () => true } };
  f.context.document.getElementById = id => id === 'agBody' ? f.body : id === 'agPanel' ? panel : null;
  f.context._agSyncHeader = () => {};
  f.context._agDrawerSync = () => {};
  f.context._agRender = () => { f.body.innerHTML = f.run('_agView === "runners" ? "Runner" : _agData.agents[0].version'); };
  f.context.soduWorkAPI = { broadcast: name => broadcasts.push(name) };
  f.context.SoduWorkAPI.localAgentSetup = () => new Promise(resolve => requests.push(resolve));
  const first = f.context._agLoad();
  requests[0](make('1.0'));
  await first;
  assert.deepEqual(broadcasts, []);
  f.context.SoduWorkAPI.runners = async () => ({ runners: [] });
  f.run('_agView="runners"');
  await f.context._agLoad();
  assert.equal(f.body.innerHTML, 'Runner');
  f.context.closeAgentsPanel();
  f.context.openAgentsPanel();
  assert.equal(f.body.innerHTML, '1.0');
  f.context.openAgentsPanel();
  assert.equal(requests.length, 2);
  requests[1](make('2.0'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.body.innerHTML, '2.0');
  assert.deepEqual(broadcasts, ['agent-runtimes-changed']);
  const retry = f.context._agLoad();
  requests[2](null);
  await retry;
  assert.equal(f.body.innerHTML, '2.0');
});

test('reopening Agents cannot give an old shared request priority over a newer probe', async () => {
  const f = fixture();
  const inventory = version => {
    const agents = [{ ...base, version }];
    return { agents, machines: [machine(agents)] };
  };
  let resolveOld, calls = 0;
  f.context._agRender = () => {};
  f.context.SoduWorkAPI.localAgentSetup = async () => inventory('initial');
  await f.context._agLoad();
  f.context.SoduWorkAPI.localAgentSetup = () => new Promise(resolve => { calls++; resolveOld = resolve; });
  const first = f.context._agLoad();
  f.context._agApplyInventory(inventory('probe'), f.run('++_agInventorySeq'));
  const joined = f.context._agLoad();
  resolveOld(inventory('stale'));
  await Promise.all([first, joined]);
  assert.equal(calls, 1);
  assert.equal(f.run('_agData.agents[0].version'), 'probe');
});

test('switching back to a cached tab fences a pending request from the other tab', async () => {
  const f = fixture(); let finish;
  f.context._agRender = () => { f.body.innerHTML = f.run('_agView'); };
  f.context._agDrawerSync = () => {};
  f.context.SoduWorkAPI.localAgentSetup = async () => ({ agents: [base] });
  f.context.SoduWorkAPI.runners = () => new Promise(resolve => { finish = resolve; });
  await f.context._agLoad();
  f.run('_agView="runners"');
  const old = f.context._agLoad();
  f.run('_agView="agents"');
  await f.context._agLoad();
  finish({ runners: [{ runnerId: 'stale' }] });
  await old;
  assert.equal(f.body.innerHTML, 'agents');
  assert.equal(f.run('_agLoaded.runners'), false);
  assert.equal(f.run('_agData.runners.length'), 0);
});

test('a pending Runner event cannot start a detector after switching to Agents', () => {
  const f = fixture(); let tick, loads = 0;
  f.context.document.getElementById = () => ({ classList: { contains: () => true } });
  f.context.setTimeout = fn => { tick = fn; return 1; };
  f.context._agLoad = () => { loads++; };
  f.run('_agView="runners"');
  f.context._agOnExecution();
  f.run('_agView="agents"');
  tick();
  assert.equal(loads, 0);
});

test('an older successful response cannot replace a newer detector result', async () => {
  const f = fixture(); let resolveOld;
  f.context.SoduWorkAPI.localAgentSetup = () => new Promise(resolve => { resolveOld = resolve; });
  const old = f.context._agLoad(true);
  f.context.SoduWorkAPI.localAgentSetup = async () => ({ agents: [{ ...base, state: 'broken' }], marker: 'new' });
  f.context._agRender = () => {};
  await f.context._agLoad(true); resolveOld({ agents: [base], marker: 'old' }); await old;
  assert.equal(f.run('_agData.marker'), 'new');
});

test('scope changes clear cached agents and jobs and reject late reads and job receipts', async () => {
  const f = fixture(); let resolveRead, resolveJob;
  f.context._agRender = () => {};
  f.context.local = machine([base]);
  f.run(`_agData={machines:[local]};_agLoaded.agents=true;_agJobs.old={state:'done'};`);
  f.context.SoduWorkAPI.localAgentSetup = () => new Promise(resolve => { resolveRead = resolve; });
  const read = f.context._agLoad(true);
  f.context.SoduWorkAPI.agentInstall = () => new Promise(resolve => { resolveJob = resolve; });
  const job = f.context._agRun('computer~opencode', 'check');
  f.listeners['soduwork-data-scope-changed']();
  resolveRead({ agents: [base] }); resolveJob({ jobId: 'old-account' }); await Promise.all([read, job]);
  assert.equal(f.run('_agData'), null); assert.equal(f.run('_agLoaded.agents'), false);
  assert.equal(f.run('Object.keys(_agJobs).length'), 0); assert.equal(f.run('_agTimer'), null);
});

for (const change of ['scope', 'replacement']) test(`poll results cannot escape their ${change} boundary`, async () => {
  const f = fixture(); let poll, resolve;
  f.context.setInterval = callback => { poll = callback; return 1; };
  f.context.clearInterval = () => {};
  f.context.SoduWorkAPI.agentJob = () => new Promise(done => { resolve = done; });
  let loads = 0, renders = 0;
  f.context._agLoad = async () => { loads++; }; f.context._agRender = () => { renders++; };
  f.run(`_agJobs['computer~opencode']={key:'computer~opencode',jobId:'old',state:'running',lines:[]};_agPoll()`);
  const pending = poll();
  if (change === 'scope') f.listeners['soduwork-data-scope-changed']();
  else f.run(`_agJobs['computer~opencode']={key:'computer~opencode',jobId:'new',state:'running',lines:[]}`);
  resolve({ state: 'done', ok: true, lines: ['Old job'] }); await pending;
  assert.equal(loads, 0); assert.equal(renders, 0);
  assert.equal(f.run(`_agJobs['computer~opencode']?.state`), change === 'scope' ? undefined : 'running');
});

test('stale cloud actions cannot start jobs from the local Agent surface', async () => {
  const f = fixture(), calls = [];
  f.context.local = machine([base]);
  f.context.remote = {...machine([base]),runnerId:'cloud',scope:'personal-cloud'};
  f.run("_agData={machines:[local,remote]};_agJobs['cloud~opencode']={state:'done',jobId:'previous-cloud-job'}");
  f.context._agRender = () => {}; f.context._agPoll = () => {};
  f.context.SoduWorkAPI.agentProbe = async (key, model, runner) => { calls.push([key, model, runner]); return { jobId: runner }; };
  f.context.SoduWorkAPI.agentInstall = async () => { throw Error('Hidden targets cannot be mutated'); };
  for (const action of ['probe','install','update','check','uninstall','login']) await f.context._agRun('cloud~opencode', action);
  await f.context._agRun('unknown~opencode','probe');
  await f.context._agRun('computer~opencode','probe');
  assert.deepEqual(calls, [['opencode', '', 'computer']]);
  assert.equal(f.run(`_agJobs['computer~opencode'].jobId`), 'computer');
  assert.equal(f.run(`_agJobs['cloud~opencode'].jobId`), 'previous-cloud-job');
});

test('management confirms the visible model and provider after saving the exact selection', async () => {
  const f = fixture();
  const selected = { name: 'private-alias', label: 'Shared model', providerId: 'provider-id', provider: 'Team' };
  const value = JSON.stringify([selected.providerId, selected.name]);
  let onChange, notice;
  f.context.selected = selected;
  f.run('_agData={agents:[],models:[selected]}');
  f.context._agLoad = async () => {};
  f.context.petSay = text => { notice = text; };
  f.context.SoduWorkAPI.setAgentModel = async (...args) => assert.deepEqual(args, ['pi', selected.name, selected.providerId]);
  const select = { value, getAttribute: () => 'pi', addEventListener: (_, fn) => { onChange = fn; } };
  f.context._agBind({querySelectorAll: selector => selector === '[data-amodel]' ? [select] : []});
  await onChange();
  assert.match(notice, /Shared model · Team/);
  assert.doesNotMatch(notice, /provider-id|private-alias/);
});

test('changing a model invalidates completed probe evidence while preserving every running job', async () => {
  const f = fixture(); let onChange;
  const select = { value: 'next-model', getAttribute: () => 'opencode', addEventListener: (_name, callback) => { onChange = callback; } };
  f.context.SoduWorkAPI.setAgentModel = async () => ({}); f.context._agLoad = async () => {};
  f.run(`_agData={agents:[]};_agJobs={
    'first~opencode':{action:'install',state:'running',jobId:'install'},
    'second~opencode':{action:'probe',state:'running',jobId:'probe',context:'old'},
    'third~opencode':{action:'probe',state:'done',context:'old'},
    'fourth~opencode':{action:'uninstall',state:'done',context:'retained'}}`);
  f.context._agBind({ querySelectorAll: selector => selector === '[data-amodel]' ? [select] : [] });
  await onChange();
  assert.equal(f.run(`Object.keys(_agJobs).length`), 4);
  assert.equal(f.run(`_agJobs['first~opencode'].jobId`), 'install');
  assert.equal(f.run(`_agJobs['second~opencode'].context`), 'old');
  assert.equal(f.run(`_agJobs['third~opencode'].context`), '');
  assert.equal(f.run(`_agJobs['fourth~opencode'].context`), 'retained');
});

test('installation completes and notifies conversations after leaving Agent management', async () => {
  const f = fixture(), timers = new Map(); let id = 0, refreshes = 0;
  const classes = new Set(['show']);
  const panel = { classList: { contains: key => classes.has(key), add: key => classes.add(key), remove: key => classes.delete(key) },
    querySelector: () => null, querySelectorAll: () => [] };
  f.context.document.getElementById = key => key === 'agPanel' ? panel : key === 'agBody' ? f.body : null;
  f.context.setInterval = fn => { timers.set(++id, fn); return id; };
  f.context.clearInterval = key => timers.delete(key);
  f.context.SoduWorkAPI.localAgentSetup = async () => { refreshes++; return { agents: [base], machines: [machine([base])] }; };
  f.run('_agLoaded.agents = true');
  f.run(`_agJobs['computer~opencode']={key:'computer~opencode',jobId:'live',action:'install',state:'running',lines:[]};_agPoll()`);
  assert.equal(timers.size, 1);
  const events = []; f.context.soduWorkAPI = { broadcast: kind => events.push(kind) };
  f.context.closeAgentsPanel(); assert.equal(timers.size, 1);
  f.context._agPoll(); assert.equal(timers.size, 1, 'closing does not duplicate the completion observer');
  f.context.SoduWorkAPI.agentJob = async () => ({state:'done',ok:true,lines:[]});
  await [...timers.values()][0]();
  assert.equal(f.run(`_agJobs['computer~opencode'].state`), 'done');
  assert.deepEqual(events, ['agent-runtimes-changed']);
  assert.equal(refreshes, 0, 'do not render a hidden panel');
  await [...timers.values()][0](); assert.equal(timers.size, 0, 'stop once jobs finish');
  f.context.openAgentsPanel(); f.context.openAgentsPanel(); assert.equal(timers.size, 0);
  assert.equal(refreshes, 1, 'repeated opens share the same post-installation probe');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.run('_agLoaded.agents'), true);
  assert.deepEqual(events, ['agent-runtimes-changed']);
});

test('dismissing completed probe logs does not discard its verified result', async () => {
  const f = fixture(); let poll, dismiss;
  f.context.agent = base; f.context._agLoad = async () => {}; f.context._agRender = () => {};
  f.context.setInterval = fn => { poll = fn; return 1; }; f.context.clearInterval = () => {};
  f.context.SoduWorkAPI.agentJob = async () => ({state:'done',ok:true,detail:'Passed',lines:[]});
  f.run(`_agJobs['computer~opencode']={key:'computer~opencode',jobId:'p',action:'probe',state:'running',lines:[],context:_agProbeContext(agent)};_agPoll()`);
  await poll();
  f.context._agBind({querySelectorAll: selector => selector === '[data-aclose]' ? [{
    getAttribute: () => 'computer~opencode', addEventListener: (_name, callback) => { dismiss = callback; }}] : []});
  dismiss();
  assert.equal(f.context._agState({...base,probe:{ok:true,at:100,historical:true}}, 'computer~opencode'), 'ok');
});

test('version checks preserve probe evidence but newer Runner records supersede it', () => {
  const f = fixture(), now = Date.now(); f.context.agent = base;
  f.run(`_agProbeResults.set('computer~opencode',{action:'probe',state:'done',ok:true,context:_agProbeContext(agent),finishedAt:${now-120000},detail:'Older success'});
    _agJobs['computer~opencode']={action:'check',state:'done',ok:true}`);
  assert.equal(f.context._agState(base,'computer~opencode'),'ok');
  const p = f.context._agPresentation({...base,probe:{ok:false,at:(now-60000)/1000,detail:'Newer failure',historical:true}},'computer~opencode');
  assert.equal(p.state,'ready'); assert.equal(p.probe.detail,'Newer failure');
  const saved = {...base,probe:{ok:true,at:100,detail:'Older success',historical:true}};
  assert.equal(f.context._agState(saved,'computer~opencode'),'ok');
  const changed = f.context._agPresentation({...saved,probe:{...saved.probe,at:101,ok:false,detail:'Changed on Runner'}},'computer~opencode');
  assert.equal(changed.state,'ready'); assert.equal(changed.probe.detail,'Changed on Runner');
});

test('an expired Runner-bound account probe stays historical after the drawer observed its failure', () => {
  const f = fixture(), now = Date.now();
  const agent = { ...base, key: 'codex', runtimeRevision: 'opaque-account' };
  const probe = { ok: false, detail: 'Execution failed', at: now / 1000, runtimeRevision: agent.runtimeRevision };
  f.context.agent = agent;
  f.run(`_agJobs['computer~codex']={action:'probe',state:'done',startedAt:${now-10},finishedAt:${now},ok:false,detail:'Execution failed',context:_agProbeContext(agent)}`);
  const item = historical => ({ ...agent, probe: { ...probe, historical } });
  assert.equal(f.context._agState(item(false), 'computer~codex'), 'bad');
  assert.equal(f.context._agState(item(true), 'computer~codex'), 'ready');
});

test('probe records use the Runner clock and bind only records from their own job', async () => {
  const f = fixture(); let poll;
  const clientNow = Date.now(), runnerNow = clientNow - 600000;
  f.context.agent = base; f.context._agLoad = async () => {}; f.context._agRender = () => {};
  f.context.setInterval = fn => { poll = fn; return 1; }; f.context.clearInterval = () => {};
  f.context.SoduWorkAPI.agentJob = async () => ({state:'done',ok:true,detail:'Passed',lines:[],
    startedAt:(runnerNow-10000)/1000, endedAt:runnerNow/1000});
  f.run(`_agJobs['computer~opencode']={key:'computer~opencode',jobId:'p',action:'probe',state:'running',lines:[],startedAt:${clientNow-10000},context:_agProbeContext(agent)};_agPoll()`);
  await poll();
  const record = at => ({...base,probe:{ok:true,at:at/1000,detail:'Passed',historical:true,
    steps:[{name:'Reply',ok:true}]}});
  assert.equal(f.context._agState(record(runnerNow-30000),'computer~opencode'),'ok');
  assert.equal(f.run(`_agJobs['computer~opencode'].recordSignature`), undefined);
  const current = f.context._agPresentation(record(runnerNow-100),'computer~opencode');
  assert.equal(current.state,'ok'); assert.equal(current.probe.steps.length,1);
  const later = f.context._agPresentation({...base,probe:{ok:false,at:(runnerNow+2000)/1000,
    detail:'Newer failure',historical:true}},'computer~opencode');
  assert.equal(later.state,'ready'); assert.equal(later.probe.detail,'Newer failure');
  f.run(`delete _agJobs['computer~opencode']`);
  assert.equal(f.context._agState({...base,probe:{ok:false,at:(runnerNow+2000)/1000,
    detail:'Newer failure',historical:true}},'computer~opencode'),'ready');
});
