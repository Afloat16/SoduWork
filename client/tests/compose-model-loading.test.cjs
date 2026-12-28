'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/panels/panels-compose-model-picker.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  let owner = 'hub-a/device/user-a', agent = 'pi', location = 'local';
  const requests = [], listeners = new Map(), notices = [];
  const timeouts = new Set();
  const element = () => ({ style: {}, dataset: {}, innerHTML: '', textContent: '',
    classList: { add() {}, remove() {}, contains: () => false },
    setAttribute() {}, addEventListener(name, listener) { this[name] = listener; } });
  const nodes = { cpModelBtn: element(), cpModelPop: element(), cpModelName: element(), wrap: element() };
  function request(kind, options) {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    requests.push({ kind, owner, agent, location, options, resolve, reject }); return promise;
  }
  const bridge = { runtimeModels: (agent, ref, compatible, model) => request('native', { model }), onModelsChanged: fn => { listeners.set('models-changed', fn); return () => listeners.delete('models-changed'); } };
  const context = vm.createContext({
    document: { getElementById: id => nodes[id] || null, querySelector: () => nodes.wrap },
    SoduWorkAPI: { taskStorageKey: () => owner, myModels: options => request('managed', options) },
    SoduWorkModelChoice: require('../core/model-choice'),
    ComposeRuntime: { value: () => agent, location: () => location, catalog: () => [
      { id: 'pi', modelMode: 'managed' }, { id: 'qwen', modelMode: 'managed' },
      { id: 'codex', modelMode: 'account' },
      { id: 'hybrid', displayName: 'Hybrid CLI', modelMode: 'managed', vendorModels: true, managedReasoning: ['low', 'medium', 'high'] },
      { id: 'vendor', displayName: 'Vendor CLI', modelMode: 'account', vendorModels: true },
    ] },
    SoduWorkI18n: {
      translateText(value) {
        return {
          'OpenAI 兼容（通用）': 'OpenAI compatible (general)',
          'OpenAI 兼容（个人）': 'OpenAI compatible (personal)',
          '自己的额度': 'Personal quota',
        }[value] || value;
      },
      translateNode() {},
    },
    setTimeout: callback => { timeouts.add(callback); return callback; },
    clearTimeout: callback => timeouts.delete(callback),
    setInterval: callback => listeners.set('interval', callback),
    addEventListener: (name, listener) => listeners.set(name, listener),
  });
  context.window = context;
  vm.runInContext(source, context);
  const picker = context.ComposeModelPicker;
  return { picker, requests, nodes, notices, changed: () => listeners.get('models-changed')?.(),
    expireReads() { for (const callback of [...timeouts]) if (timeouts.delete(callback)) callback(); },
    refreshVisible(event) {
      nodes.cpModelBtn.isConnected = true;
      nodes.cpModelBtn.getClientRects = () => nodes.wrap.style.display === 'none' ? [] : [{}];
      listeners.get(event)?.();
    },
    retry() { return nodes.cpModelPop.click({ stopPropagation() {}, target: {
      closest: selector => selector === '[data-model-retry]',
    } }); },
    runtimeReset(handler) { context.ComposeRuntime.resetNewDraft = handler; },
    directoryPreferences(workspace = { direct: true, dir: '/isolated-project' }) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/panels/compose-directory-preferences.js'), 'utf8'), context);
      context.ComposeDirectoryPreferences.bind({ workspace: () => workspace });
      return context.ComposeDirectoryPreferences;
    },
    start() { picker.bind({ api: () => bridge, onChange: value => notices.push(value) }); },
    startComposer(probe) {
      context.document.addEventListener = () => {};
      context.WorkComposer = { bindMoreKeyboard() {}, bindScreenshot() {} };
      vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/panels/compose-surface.js'), 'utf8'), context);
      context.ComposeSurface.create({
        _setupApi: () => bridge, _pickedModel: '',
        _capabilityKey() { return [agent, this._pickedModel, location].join('\0'); },
        _loadCapabilities(force) { probe(this._pickedModel, force); },
        _bindSetup() {}, _loadSetup() {}, _loadMorePlugins() {},
      })._bind({ querySelector: selector => selector === '.cp-mid' ? null : element() });
    },
    remount() { for (const id of Object.keys(nodes)) nodes[id] = element(); },
    agent(value) { agent = value; }, location(value) { location = value; },
    owner(value, event = 'soduwork-data-scope-changed') { owner = value; if (event) listeners.get(event)?.(); },
    reply(index, name) {
      const row = requests[index];
      row.resolve(row.kind === 'native' ? { ok: true, models: [{ id: name, label: name }] }
        : { usable: [{ name, label: name }], defaultModels: { [row.agent]: name } });
    },
    choose(name, native = false, provider = '') {
      const selector = native ? '[data-native-model]' : '[data-model]';
      nodes.cpModelPop.click({ stopPropagation() {}, target: {
        closest: value => value === selector ? { getAttribute: attr => attr === 'data-model-provider' ? provider : name } : null,
      } });
    },
    effort(index) {
      nodes.cpModelPop.input({ target: { value: String(index), matches: selector => selector === '[data-effort-slider]' } });
    },
  };
}

test('a new Pi draft probes the confirmed default once without first probing a temporary empty model', async () => {
  const f = fixture(), probes = [];
  f.startComposer((model, force) => probes.push([model, force]));
  f.reply(0, 'first'); await f.picker.ready();
  assert.deepEqual(probes, [['', undefined], ['first', true]]);
  for (const name of ['first', 'second']) {
    probes.length = 0;
    const pending = f.picker.resetNewDraft();
    assert.deepEqual(probes, []);
    f.reply(f.requests.length - 1, name);
    await pending;
    assert.deepEqual(probes, [[name, true]]);
  }
  f.agent('codex');
  probes.length = 0;
  const native = f.picker.resetNewDraft();
  assert.deepEqual(probes, [['', true]], 'native default may legitimately have no model name');
  f.requests.at(-1).resolve({ ok: true, nativeDefaultAvailable: true, models: [] });
  await native;
});

test('dual-source picker separates identically named enterprise and vendor models and intersects their effort levels', async () => {
  const f = fixture(); f.agent('hybrid'); f.start(); await tick();
  f.requests.find(request => request.kind === 'managed').resolve({ usable: [
    { name: 'shared', label: 'Enterprise', providerId: 'org', reasoning: true, thinkingLevels: ['low', 'high', 'ultra'] },
    { name: 'plain', label: 'Plain', reasoning: false },
  ] });
  f.requests.find(request => request.kind === 'native').resolve({ ok: true, nativeDefaultAvailable: true, models: [
    { id: 'shared', label: 'My account', reasoningLevels: ['medium', 'max'] },
  ] });
  assert.equal(await f.picker.ready(), true);
  f.choose('shared', false, 'org'); f.effort(1);
  assert.deepEqual({ ...f.picker.value() }, { modelName: 'shared', providerId: 'org', reasoningEffort: '', thinkingLevel: 'high' });
  f.choose('vendor::hybrid::shared'); f.effort(1);
  assert.equal(f.picker.label(), 'My account');
  assert.deepEqual({ ...f.picker.value() }, { modelName: 'vendor::hybrid::shared', providerId: '', reasoningEffort: 'max', thinkingLevel: '' });
  f.choose('vendor::hybrid::'); assert.equal(f.picker.value().reasoningEffort, '');
  f.choose('plain'); assert.equal(f.picker.value().thinkingLevel, '');
});

test('model-specific account discovery uses the selected id and missing vendor access never reroutes its saved choice', async () => {
  const f = fixture(); f.agent('hybrid'); f.start(); await tick();
  const hub = { usable: [{ name: 'v', label: 'Hub', providerId: 'org' }] };
  const first = f.requests.find(request => request.kind === 'native');
  first.resolve({ ok: true, models: [{ id: 'v', label: 'Vendor v' }] });
  f.requests.find(request => request.kind === 'managed').resolve(hub);
  await f.picker.ready(); f.choose('vendor::hybrid::v'); await tick();
  f.requests.at(-2).resolve(hub);
  const specific = f.requests.at(-1); assert.equal(specific.options.model, 'v');
  specific.resolve({ ok: true, models: [{ id: 'v', label: 'Vendor v', reasoningLevels: ['low', 'high'] }] });
  assert.equal(await f.picker.ready(), true); f.effort(1);
  assert.equal(f.picker.value().reasoningEffort, 'high');
  const refresh = f.picker.refresh(true); await tick(); f.requests.at(-2).resolve(hub);
  f.requests.at(-1).resolve({ ok: false, models: [] }); await refresh;
  assert.equal(await f.picker.ready(), false);
  assert.equal(f.picker.value().modelName, 'vendor::hybrid::v');
});

test('an account-only CLI offers only confirmed vendor models and never opens the enterprise directory', async () => {
  const f = fixture(); f.agent('vendor'); f.start(); await tick();
  assert.deepEqual(f.requests.map(item => item.kind), ['native']);
  f.requests[0].resolve({ ok: true, catalogAvailable: false, nativeDefaultAvailable: true, models: [],
    defaultModel: { reasoningLevels: ['auto', 'deep'], defaultReasoning: 'auto' } });
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().reasoningEffort, 'auto'); f.effort(1);
  assert.equal(f.picker.value().reasoningEffort, 'deep');
  assert.equal(f.picker.value().modelName, 'vendor::vendor::');
  assert.equal(f.picker.label(), '使用底座账号默认模型');
});

test('enterprise catalog failure still allows a verified vendor account and cloud never requests a local account', async () => {
  const f = fixture(); f.agent('hybrid'); f.start(); await tick();
  f.requests[0].reject(Object.assign(Error('denied'), { status: 403 }));
  f.requests[1].resolve({ ok: true, models: [{ id: 'v', label: 'Vendor' }] });
  assert.equal(await f.picker.ready(), true); assert.equal(f.picker.value().modelName, 'vendor::hybrid::v');
  f.location('cloud'); const pending = f.picker.refresh(true); await tick();
  assert.equal(f.requests.length, 3); assert.equal(f.requests[2].kind, 'managed');
  f.requests[2].resolve({ usable: [{ name: 'v', providerId: 'org' }] }); await pending;
  assert.equal(f.picker.value().modelName, 'v'); assert.equal(f.picker.value().providerId, 'org');
});

test('a successful CLI account lookup cannot clear the need to recheck denied enterprise access', async () => {
  const f = fixture();
  f.agent('hybrid'); f.start(); await tick();
  f.requests[0].reject(Object.assign(Error('denied'), { status: 403 }));
  f.requests[1].resolve({ ok: true, models: [{ id: 'personal' }] });
  assert.equal(await f.picker.ready(), true);
  f.agent('vendor');
  const personal = f.picker.refresh(true); await tick();
  f.requests.at(-1).resolve({ ok: true, models: [{ id: 'personal' }] }); await personal;
  assert.equal(await f.picker.ready(), true);
  f.agent('pi');
  const managed = f.picker.refresh(true);
  assert.equal(f.requests.at(-1).options.refreshManaged, true);
  f.requests.at(-1).resolve({ usable: [{ name: 'local:cached', localOnly: true }], managedCatalogUnavailable: true });
  await managed;
  assert.equal(await f.picker.ready(), false);
  const recovered = f.picker.refresh(true); f.reply(f.requests.length - 1, 'org');
  await recovered; assert.equal(await f.picker.ready(), true);
});

test('same-named provider rows with identical provider labels select and restore the exact account', async () => {
  const f = fixture();
  f.start();
  f.requests[0].resolve({ usable: ['a', 'b'].map(providerId => ({ name: 'shared',
    providerId, providerName: 'Gateway', label: 'Account ' + providerId })) });
  assert.equal(await f.picker.ready(), true);
  f.choose('shared', false, 'b');
  assert.equal(f.picker.value().providerId, 'b');
  assert.equal(f.picker.label(), 'Account b');
  assert.equal((f.nodes.cpModelPop.innerHTML.match(/aria-pressed="true" data-model="shared"/g) || []).length, 1);
  const restored = f.picker.restoreSelection({adapterId: 'pi', modelName: 'shared', providerId: 'a'});
  await tick(); f.requests.at(-1).resolve({usable: ['a', 'b'].map(providerId => ({name: 'shared', providerId,
    providerName: 'Renamed Gateway', label: 'Account ' + providerId}))});
  assert.equal(await restored, true);
  assert.equal(f.picker.value().providerId, 'a');
  assert.equal(f.picker.label(), 'Account a');
});

test('first chat distinguishes an empty catalog, unknown Hub state and a working local or native choice', async () => {
  const f = fixture();
  f.start();
  assert.equal(f.picker.modelReadiness(), 'checking');
  f.requests[0].resolve({ usable: [] });
  await f.picker.ready();
  assert.equal(f.picker.modelReadiness(), 'empty');
  assert.equal(f.picker.label(), '暂无可用模型');
  const offline = f.picker.refresh(true);
  f.requests[1].resolve({ usable: [], managedCatalogUnavailable: true });
  await offline;
  assert.equal(f.picker.modelReadiness(), 'unknown');
  const local = f.picker.refresh(true);
  f.requests[2].resolve({ usable: [{ name: 'local:example', localOnly: true }], managedCatalogUnavailable: true });
  await local;
  assert.equal(f.picker.modelReadiness(), 'ready');
  f.agent('codex');
  const native = f.picker.refresh();
  f.requests[3].resolve({ ok: true, models: [] });
  await native;
  assert.equal(f.picker.modelReadiness(), 'native');
});
test('manual runtime switches carry the exact chosen model across managed Agents and revalidate its provider', async () => {
  const f = fixture(), catalog = { usable: [
    { name: 'local:mine', label: 'test', localOnly: true },
    { name: 'org-model', label: 'test', providerId: 'org' },
  ] };
  f.start(); f.requests[0].resolve(catalog); await f.picker.ready();
  f.choose('org-model');
  for (const id of ['dsh', 'kimi', 'opencode', 'qwen', 'codex-harness', 'pi']) {
    const pending = f.picker.prepareRuntimeSwitch({ id, modelMode: 'managed' }, () => true);
    f.requests.at(-1).resolve(catalog);
    const model = await pending; assert.equal(model.preservesModel, true);
    model.apply(); f.agent(id); await f.picker.refresh();
    assert.equal(await f.picker.ready(), true);
    assert.equal(f.picker.value().modelName, 'org-model', id);
  }
  const changed = f.picker.refresh(true);
  f.requests.at(-1).resolve({ usable: [{ name: 'org-model', providerId: 'another-org' }] });
  await changed;
  assert.equal(await f.picker.ready(), false, 'a name-only route must not use a different provider');
});

test('switching back to a runtime with a different provider of the same model resets the old effort', async () => {
  const f = fixture();
  const catalog = { usable: ['left', 'right'].map(providerId => ({
    name: 'shared', providerId, label: 'Same model', reasoning: true, thinkingLevels: ['off', 'low', 'high'],
  })) };
  f.start(); f.requests[0].resolve(catalog); await f.picker.ready();
  f.choose('shared', false, 'left'); f.effort(2);
  assert.equal(f.picker.value().thinkingLevel, 'high');
  const switchTo = async id => {
    const pending = f.picker.prepareRuntimeSwitch({ id, modelMode: 'managed' }, () => true);
    f.requests.at(-1).resolve(catalog);
    const result = await pending;
    assert.equal(result.preservesModel, true);
    result.apply(); f.agent(id); await f.picker.refresh();
  };
  await switchTo('qwen');
  f.choose('shared', false, 'right');
  await switchTo('pi');
  assert.equal(f.picker.value().providerId, 'right');
  assert.equal(f.picker.value().thinkingLevel, 'off');
});

test('switching to local Codex uses the account default for an incompatible model', async () => {
  const f = fixture();
  f.start(); f.reply(0, 'model'); await f.picker.ready(); f.choose('model');
  const pending = f.picker.prepareRuntimeSwitch({ id: 'codex', modelMode: 'account' }, () => true);
  f.requests.at(-1).resolve({ ok: true, models: [{ id: 'model' }] });
  const model = await pending;
  assert.equal(model.preservesModel, false);
  f.agent('codex'); model.apply(); await f.picker.refresh();
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, '');
  assert.equal(f.picker.label(), 'Codex 默认');
});

for (const [label, usable, expected] of [
  ['uses a compatible local default', [{ name: 'hub' }, { name: 'local:mine', localOnly: true }], 'local:mine'],
  ['leaves an empty catalog unusable', [], ''],
  ['leaves incompatible and ambiguous models unselected', [
    { name: 'unsupported', providerKind: 'anthropic' }, { name: 'duplicate' }, { name: 'duplicate' },
  ], ''],
]) test('leaving a manually selected Codex model ' + label, async () => {
  const f = fixture();
  f.agent('codex'); f.start(); f.reply(0, 'native'); await f.picker.ready(); f.choose('native', true);
  const pending = f.picker.prepareRuntimeSwitch({ id: 'qwen', modelMode: 'managed' }, () => true);
  f.requests.at(-1).resolve({ usable });
  const model = await pending;
  assert.equal(model.preservesModel, false);
  f.agent('qwen'); model.apply(); await f.picker.refresh();
  assert.equal(f.picker.value().modelName, expected);
  assert.equal(await f.picker.ready(), Boolean(expected));
  assert.equal(f.picker.hasManualChoice(), false);
  const refreshed = f.picker.refresh(true);
  f.requests.at(-1).resolve({ usable: [{ name: 'new' }] }); await refreshed;
  assert.equal(f.picker.value().modelName, 'new');
  assert.equal(await f.picker.ready(), true);
});

test('a failed catalog lookup, ambiguous provider, and stale switch preserve the original pair', async () => {
  const f = fixture(), row = { name: 'model' };
  f.start(); f.requests[0].resolve({ usable: [row] }); await f.picker.ready(); f.choose('model');
  for (const [target, reply, valid] of [
    [{ id: 'codex', modelMode: 'account' }, { ok: false }, true],
    [{ id: 'qwen', modelMode: 'managed' }, { usable: [{ ...row, providerId: 'org' }, { ...row, providerId: 'other' }] }, true],
    [{ id: 'qwen', modelMode: 'managed' }, { usable: [row] }, false],
  ]) {
    const pending = f.picker.prepareRuntimeSwitch(target, () => valid);
    f.requests.at(-1).resolve(reply);
    assert.equal(await pending, false);
    assert.equal(f.picker.value().modelName, 'model');
  }
});

for (const alias of [false, true]) test('switching Agents preserves the provider of a shared wire model ' +
    (alias ? 'with distinct selection aliases' : 'with distinct provider IDs'), async () => {
  const f = fixture(), catalog = { usable: ['first', 'second'].map(providerId => ({
    name: 'wire-model', providerId, ...(alias ? { selectionName: 'choice-' + providerId } : {}),
  })) };
  const name = alias ? 'choice-second' : 'wire-model';
  f.start(); f.requests[0].resolve(catalog); await f.picker.ready();
  f.choose(name, false, 'second');
  const pending = f.picker.prepareRuntimeSwitch({ id: 'qwen', modelMode: 'managed' }, () => true);
  f.requests.at(-1).resolve(catalog);
  const switchModel = await pending; assert.equal(switchModel.preservesModel, true);
  switchModel.apply(); f.agent('qwen'); await f.picker.refresh();
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, name);
  assert.equal(f.picker.value().providerId, 'second');
});

test('only explicit model choices transfer, with local and image references fenced by location and target mode', async () => {
  const f = fixture(), local = { name: 'local:mine', label: 'alias', localOnly: true };
  const catalog = { usable: [local, { name: 'hub', label: 'alias' }],
    mediaUsable: { image: [{ providerId: 'image', name: 'model' }] } };
  f.start(); f.requests[0].resolve(catalog); await f.picker.ready();
  const target = { id: 'new-agent', modelMode: 'managed' };
  assert.equal(await f.picker.prepareRuntimeSwitch(target, () => true), undefined);
  assert.equal(f.requests.length, 1, 'automatic defaults do not request a switch catalog');
  f.choose('image::image::model');
  let pending = f.picker.prepareRuntimeSwitch(target, () => true); f.requests.at(-1).resolve(catalog);
  assert.equal(await pending, false);
  f.choose(local.name);
  pending = f.picker.prepareRuntimeSwitch(target, () => true); f.requests.at(-1).resolve(catalog);
  (await pending).apply(); f.agent(target.id); await f.picker.refresh();
  assert.equal(f.picker.value().modelName, local.name);
  f.choose('hub');
  pending = f.picker.prepareRuntimeSwitch({ id: 'pi', modelMode: 'managed' }, () => true);
  f.requests.at(-1).resolve({ usable: [local], managedCatalogUnavailable: true });
  assert.equal(await pending, false);
  assert.equal(f.picker.value().modelName, 'hub');
  pending = f.picker.prepareRuntimeSwitch({ id: 'pi', modelMode: 'managed' }, () => true);
  f.location('cloud'); f.requests.at(-1).resolve(catalog);
  assert.equal(await pending, false);
});

test('compatibility follows the actual model route and only rejects known incompatible capabilities', async () => {
  for (const [location, target, detail, expected] of [
    ['local', 'kimi', { providerKind: 'anthropic' }, false],
    ['cloud', 'kimi', { providerKind: 'anthropic' }, true],
    ['cloud', 'codex-harness', { providerKind: 'anthropic' }, false],
    ['local', 'pi', { capabilityProfile: { streaming: { state: 'unsupported' } } }, false],
    ['local', 'pi', { capabilityProfile: { streaming: { state: 'unknown' } } }, true],
  ]) {
    const f = fixture(), catalog = { usable: [{ name: 'org-model', ...detail }] };
    f.agent('opencode'); f.location(location); f.start(); f.requests[0].resolve(catalog);
    await f.picker.ready(); f.choose('org-model');
    const pending = f.picker.prepareRuntimeSwitch({ id: target, modelMode: 'managed' }, () => true);
    f.requests.at(-1).resolve(catalog);
    assert.equal((await pending)?.preservesModel === true, expected, location + '/' + target);
  }
});

test('cold composer redraws share the first delayed request and ready waits for that response', async () => {
  const f = fixture(); f.start();
  const original = f.picker.refresh();
  let ready = false;
  const sendReady = f.picker.ready().then(value => { ready = true; return value; });
  for (let i = 0; i < 20; i++) assert.equal(f.picker.refresh(), original);
  await tick(); assert.equal(ready, false); assert.equal(f.requests.length, 1);
  f.reply(0, 'first-default'); assert.equal(await sendReady, true);
  assert.equal(f.picker.value().modelName, 'first-default');
  for (let i = 0; i < 5; i++) await f.picker.refresh();
  assert.equal(f.requests.length, 1, 'completed directory remains cached');
});

test('managed picker shows protocol and warns on an incompatible selected default without silently replacing it', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({ usable: [
    { name: 'anthropic-fixture', providerKind: 'anthropic' },
    { name: 'openai-fixture', providerKind: 'openai-compat' },
  ], defaultModels: { pi: 'anthropic-fixture' } });
  await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'anthropic-fixture');
  assert.match(f.nodes.cpModelPop.innerHTML, /Anthropic/);
  assert.match(f.nodes.cpModelPop.innerHTML, /role="note">企业模型对话通道只支持 OpenAI/);
  f.choose('openai-fixture');
  assert.equal(f.picker.value().modelName, 'openai-fixture');
  assert.match(f.nodes.cpModelPop.innerHTML, /role="note">企业模型/);
});

test('unknown alias thinking is service-controlled while explicit and canonical fixed-thinking models select legal low', async () => {
  const map = { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' };
  for (const [model, expected] of [
    [{ name: 'gateway-model', label: 'GLM 5.3', config: { thinkingMode: 'auto' } }, ''],
    [{ name: 'local:model-' + 'b'.repeat(32), modelName: 'gateway-model', label: 'GLM 5.3', config: { thinkingMode: 'auto' } }, ''],
    [{ name: 'gateway-model', config: { thinkingMode: 'always', thinkingFormat: 'zai', thinkingLevelMap: map } }, 'low'],
    [{ name: 'local:model-' + 'a'.repeat(32), modelName: 'glm_5.3_flash', config: { thinkingMode: 'auto' } }, 'low'],
    [{ name: 'glm-5.3', config: { thinkingMode: 'auto' } }, 'low'],
    [{ name: 'ordinary-model', config: { thinkingMode: 'none' } }, ''],
  ]) {
    const f = fixture(); f.start();
    f.requests[0].resolve({ usable: [model], defaultModels: { pi: model.name } });
    await f.picker.ready(); f.choose(model.name);
    assert.equal(f.picker.value().thinkingLevel, expected, model.name);
    if (expected === 'low') {
      assert.match(f.nodes.cpModelPop.innerHTML, /data-effort-slider/);
      f.effort(1); assert.equal(f.picker.value().thinkingLevel, 'high');
      f.effort(2); assert.equal(f.picker.value().thinkingLevel, 'max');
    } else if (model.config.thinkingMode === 'auto') {
      assert.match(f.nodes.cpModelPop.innerHTML, /由服务决定 · 未确认/);
      assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /不支持|已关闭|data-thinking-toggle/);
    } else assert.match(f.nodes.cpModelPop.innerHTML, /不支持/);
  }
});

test('Pi MiniMax wire identities start and reset at low, and restore only legal efforts', async () => {
  for (const model of [
    { name: 'MiniMax-M4', providerKind: 'openai-compat', thinkingMode: 'auto' },
    { name: 'gateway/minimax-m4-highspeed', thinkingFormat: 'openrouter' },
    { name: 'local:model-' + 'a'.repeat(32), modelName: 'MiniMax-M3.1-Flash', config: { thinkingFormat: 'openai' } },
    { name: 'alias', wireModelId: 'MiniMax-M4', thinkingMode: 'always' },
  ]) {
    const f = fixture(); f.start();
    f.requests[0].resolve({ usable: [model] });
    await f.picker.ready();
    assert.equal(f.picker.value().thinkingLevel, 'low', model.name);
    assert.match(f.nodes.cpModelPop.innerHTML, /max="4" step="1" value="0" data-effort-slider/);
    const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
    for (const [index, level] of levels.entries()) {
      f.effort(index);
      assert.equal(f.picker.value().thinkingLevel, level);
    }
    f.nodes.cpModelPop.click({ stopPropagation() {}, target: { closest: selector => selector === '[data-effort-reset]' } });
    assert.equal(f.picker.value().thinkingLevel, 'low');
    for (const level of ['off', 'minimal', 'high', 'max']) {
      assert.equal(await f.picker.restoreSelection({ adapterId: 'pi', modelName: model.name, thinkingLevel: level }), true);
      assert.equal(f.picker.value().thinkingLevel, levels.includes(level) ? level : 'low');
    }
  }
});

test('Pi MiniMax honors restricted levels, aliases and explicit protocol or effort policies', async () => {
  const f = fixture(); f.start();
  const restricted = { name: 'MiniMax-M4', thinkingMode: 'controllable',
    thinkingLevels: ['off', 'minimal', 'low', 'high', 'max'], thinkingLevelMap: { off: 'none', minimal: 'low', low: null } };
  f.requests[0].resolve({ usable: [restricted, { name: 'other' }] });
  await f.picker.ready();
  assert.equal(f.picker.value().thinkingLevel, 'high');
  f.effort(1); assert.equal(f.picker.value().thinkingLevel, 'max');
  f.choose('other'); assert.equal(f.picker.value().thinkingLevel, '');
  f.choose(restricted.name); assert.equal(f.picker.value().thinkingLevel, 'high');
  for (const override of [
    { name: 'gateway', label: 'MiniMax-M4' }, { wireModelId: 'gateway' }, { name: 'minimax-m4-preview' },
    { thinkingMode: 'none' }, { reasoning: false }, { config: { supportsReasoningEffort: false } },
    { providerKind: 'anthropic' }, { thinkingFormat: 'qwen' }, { thinkingLevels: ['off', 'minimal'] },
  ]) {
    const g = fixture(); g.start();
    g.requests[0].resolve({ usable: [{ name: 'MiniMax-M4', ...override }] });
    await g.picker.ready();
    assert.equal(g.picker.value().thinkingLevel, '', JSON.stringify(override));
    assert.doesNotMatch(g.nodes.cpModelPop.innerHTML, /data-effort-slider/);
  }
});

test('declared alias protocols expose thinking controls while explicit off policies remain authoritative', async () => {
  for (const [config, supported] of [
    [{ thinkingMode: 'auto', thinkingFormat: 'zai' }, true],
    [{ thinkingMode: 'none', thinkingFormat: 'zai' }, false],
    [{ thinkingMode: 'auto', thinkingFormat: 'zai', reasoning: false }, false],
  ]) {
    const f = fixture(); f.start();
    f.requests[0].resolve({ usable: [{ name: 'local:model-' + 'b'.repeat(32), modelName: 'gateway-model', config }] }); await f.picker.ready();
    assert.equal(f.nodes.cpModelPop.innerHTML.includes('data-thinking-toggle'), supported);
    assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /由服务决定 · 未确认/);
  }
});

test('a Runner or cloud model without an effort adapter cannot publish a local thinking toggle or dispatch saved effort', async () => {
  for (const [id, location] of [['qwen', 'local'], ['pi', 'cloud']]) {
    const f = fixture(); f.agent(id); f.location(location); f.start();
    const catalog = { usable: [
      { name: 'gpt-5.4', providerId: 'org', reasoning: true, thinkingLevels: ['off', 'high'] },
      { name: 'glm-5.3', providerId: 'org', thinkingMode: 'always' },
    ] };
    f.requests[0].resolve(catalog); await f.picker.ready();
    for (const model of catalog.usable) {
      f.choose(model.name, false, 'org');
      assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-thinking-toggle|data-effort-slider/, id);
      assert.match(f.nodes.cpModelPop.innerHTML, /由底座自身管理/);
      assert.equal(f.picker.value().thinkingLevel, '');
    }
    if (id === 'qwen') {
      const restored = f.picker.restoreSelection({ adapterId: id, modelName: 'gpt-5.4', providerId: 'org', thinkingLevel: 'high' });
      await tick(); f.requests.at(-1).resolve(catalog); await restored;
      assert.equal(f.picker.value().thinkingLevel, '');
    }
  }
});

test('Pi binary thinking shows the actual mode and resets on a same-name provider change', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({ usable: ['a', 'b'].map(providerId => ({
    name: 'binary', providerId, reasoning: true, supportsReasoningEffort: false, thinkingLevels: ['off', 'high'],
  })) });
  await f.picker.ready(); f.choose('binary', false, 'a');
  f.nodes.cpModelPop.click({ stopPropagation() {}, target: { closest: s => s === '[data-thinking-toggle]' } });
  assert.equal(f.picker.value().thinkingLevel, 'high');
  assert.match(f.nodes.cpModelPop.innerHTML, /<i>已开启<\/i>/);
  f.choose('binary', false, 'b');
  assert.equal(f.picker.value().thinkingLevel, '');
  assert.match(f.nodes.cpModelPop.innerHTML, /aria-checked="false"/);
});

test('a Pi model with no enabled thinking levels does not offer a switch that cannot turn on', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({ usable: [{ name: 'gpt-5.4', reasoning: true, thinkingLevels: ['off'] }] });
  await f.picker.ready(); f.choose('gpt-5.4');
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-thinking-toggle|data-effort-slider/);
  assert.equal(f.picker.value().thinkingLevel, '');
});

test('a capability refresh or directory restore cannot dispatch effort after thinking is disabled', async () => {
  const f = fixture(), model = { name: 'sample', providerId: 'team' };
  f.start();
  f.requests[0].resolve({ usable: [{ ...model, thinkingMode: 'controllable', thinkingLevels: ['off', 'low', 'high'] }] });
  await f.picker.ready(); f.choose(model.name, false, model.providerId); f.effort(2);
  const saved = { adapterId: 'pi', ...f.picker.value() };
  assert.equal(saved.thinkingLevel, 'high');
  const changed = f.picker.refresh(true);
  f.requests.at(-1).resolve({ usable: [{ ...model, thinkingMode: 'none' }] });
  await changed;
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-effort-slider|data-thinking-toggle/);
  assert.equal(f.picker.value().thinkingLevel, '');
  assert.equal(await f.picker.restoreSelection(saved), true);
  assert.equal(f.picker.value().thinkingLevel, '');
  assert.equal(f.picker.value().providerId, model.providerId);
});

test('restored fixed-thinking selections retain valid high and max rather than resetting to low', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({ usable: [{ name: 'glm-5.3', config: { thinkingMode: 'auto' } }] });
  await f.picker.ready();
  for (const level of ['high', 'max', 'low', 'off', 'medium', '']) {
    assert.equal(await f.picker.restoreSelection({ adapterId: 'pi', modelName: 'glm-5.3', thinkingLevel: level }), true);
    const expected = ['high', 'max', 'low'].includes(level) ? level : 'low';
    assert.equal(f.picker.value().thinkingLevel, expected);
    f.choose('glm-5.3');
    assert.equal(f.picker.value().thinkingLevel, expected);
  }
});

test('device-local models stay available to every local managed runtime and never enter cloud routes', async () => {
  const catalog = { usable: [{ name: 'managed-model' }, { name: 'local:private:model', localOnly: true }],
    defaultModels: { pi: 'managed-model', qwen: 'managed-model' },
    mediaUsable: { image: [{ providerId: 'private', name: 'local:private:image', localOnly: true }] } };
  const f = fixture(); f.start(); f.requests[0].resolve(catalog); await f.picker.ready();
  assert.match(f.nodes.cpModelPop.innerHTML, /local:private:model/);
  assert.match(f.nodes.cpModelPop.innerHTML, /local:private:image/);
  f.choose('local:private:model'); assert.equal(f.picker.value().modelName, 'local:private:model');
  f.location('cloud'); const cloud = f.picker.refresh(); f.requests[1].resolve(catalog); await cloud;
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /local:private:/);
  assert.equal(f.picker.value().modelName, 'managed-model');
  f.location('local'); f.agent('qwen'); const other = f.picker.refresh(); f.requests[2].resolve(catalog); await other;
  assert.match(f.nodes.cpModelPop.innerHTML, /local:private:model/);
  assert.equal(f.picker.value().modelName, 'local:private:model');
});

test('a new local-only composer selects its sole model when the default is unavailable', async () => {
  const catalog = { usable: [{ name: 'local:private:model', localOnly: true, label: 'Private model' }],
    defaultModels: {}, defaultModelErrors: { qwen: 'Hub default unavailable' } };
  const f = fixture(); f.agent('qwen'); f.start();
  const pending = f.picker.refresh();
  f.requests[0].resolve(catalog); await pending;
  assert.match(f.nodes.cpModelPop.innerHTML, /local:private:model/);
  assert.equal(f.picker.value().modelName, 'local:private:model');
  assert.equal(await f.picker.ready(), true);
});

test('missing draft choices select the first local model regardless of Agent defaults and preserve valid manual choices', async () => {
  const f = fixture(); f.start();
  const usable = [{ name: 'hub-first' }, { name: 'local:first', localOnly: true }, { name: 'local:second', localOnly: true }];
  f.requests[0].resolve({ usable, defaultModels: { pi: 'gone' }, defaultModelErrors: { pi: 'Gone' } });
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, 'local:first');
  f.choose('hub-first');
  const kept = f.picker.refresh(true); f.requests[1].resolve({ usable }); await kept;
  assert.equal(f.picker.value().modelName, 'hub-first');
  const failed = f.picker.refresh(true); f.requests[2].reject(Error('Secure storage unavailable')); await failed;
  assert.equal(f.picker.value().modelName, 'hub-first');
  const removed = f.picker.refresh(true); f.requests[3].resolve({ usable: usable.slice(1) }); await removed;
  assert.equal(f.picker.value().modelName, 'local:first');
  const reset = f.picker.resetNewDraft();
  f.requests[4].resolve({ usable, defaultModels: { pi: 'local:second' } }); await reset;
  assert.equal(f.picker.value().modelName, 'local:first');
});

test('deleting a local Agent default selects an available replacement while cloud choices stay independent', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({ usable: [{ name: 'local:default', localOnly: true }, { name: 'local:other', localOnly: true }],
    defaultModels: { pi: 'local:default' } });
  await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'local:default');
  f.choose('local:default');
  assert.equal(await f.picker.ready(), true);
  const refresh = f.picker.refresh(true);
  f.requests[1].resolve({ usable: [{ name: 'local:other', localOnly: true }], defaultModels: { pi: 'local:default' },
    defaultModelErrors: { pi: '原本地默认模型已删除或不可用' } }); await refresh;
  assert.equal(f.picker.value().modelName, 'local:other'); assert.equal(await f.picker.ready(), true);
  f.location('cloud'); const cloud = f.picker.refresh();
  assert.equal(f.requests[2].options.localDefaults, false);
  f.requests[2].resolve({ usable: [{ name: 'hub-model' }], defaultModels: { pi: 'hub-model' } }); await cloud;
  assert.equal(f.picker.value().modelName, 'hub-model'); assert.equal(await f.picker.ready(), true);
  f.location('local'); const local = f.picker.refresh();
  f.requests[3].resolve({ usable: [{ name: 'local:other', localOnly: true }], defaultModels: { pi: 'local:default' },
    defaultModelErrors: { pi: '原本地默认模型已删除或不可用' } }); await local;
  assert.equal(await f.picker.ready(), true);
  f.choose('local:other'); assert.equal(await f.picker.ready(), true);
});

test('a partial or rejected directory cannot replace a selected Hub model but permits explicit local choices', async () => {
  const f = fixture(); f.start(); f.reply(0, 'hub-selected'); await f.picker.ready();
  const partial = { usable: [{ name: 'local:first', localOnly: true }], managedCatalogUnavailable: true };
  let refresh = f.picker.refresh(true); f.requests[1].resolve(partial); await refresh;
  assert.equal(f.picker.value().modelName, 'hub-selected');
  assert.equal(await f.picker.ready(), false);
  assert.equal(f.nodes.cpModelName.textContent, 'hub-selected');
  refresh = f.picker.refresh(true); f.requests[2].resolve({ ok: false, usable: partial.usable }); await refresh;
  assert.equal(f.picker.value().modelName, 'hub-selected');
  assert.equal(await f.picker.ready(), false);
  f.choose('local:first'); assert.equal(await f.picker.ready(), true);
  refresh = f.picker.resetNewDraft(); f.requests[3].resolve(partial); await refresh;
  assert.equal(f.picker.value().modelName, 'local:first'); assert.equal(await f.picker.ready(), true);
});

test('a first managed directory failure cannot release Send with an empty implicit model', async () => {
  for (const malformed of [false, true]) {
    const f = fixture(); f.start(); const ready = f.picker.ready();
    if (malformed) f.requests[0].resolve({ ok: false, usable: [{ name: 'untrusted' }] });
    else f.requests[0].reject(Error('Secure storage unavailable'));
    assert.equal(await ready, false);
    assert.equal(f.picker.value().modelName, '');
  }
});

test('the managed model control stays visible during loading, failure and a direct retry', async () => {
  const f = fixture(); f.start();
  assert.equal(f.nodes.wrap.style.display, '');
  assert.equal(f.nodes.cpModelName.textContent, '正在加载模型…');
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-model-retry/);
  assert.equal(f.requests[0].options.forSelection, true);
  assert.equal(f.requests[0].options.refreshManaged, undefined);
  f.expireReads();
  assert.equal(await f.picker.ready(), false);
  assert.equal(f.nodes.wrap.style.display, '');
  assert.match(f.nodes.cpModelPop.innerHTML, /模型目录暂时不可用/);
  assert.match(f.nodes.cpModelPop.innerHTML, /data-model-retry/);
  const retry = f.retry();
  assert.equal(f.requests[1].options.refreshManaged, true);
  assert.equal(f.requests[1].options.recoverManagedFailure, true);
  assert.match(f.nodes.cpModelPop.innerHTML, /正在加载模型/);
  f.reply(1, 'working'); await retry;
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.nodes.cpModelName.textContent, 'working');
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-model-retry/);
  f.reply(0, 'late'); await tick();
  assert.equal(f.picker.value().modelName, 'working');
});

test('an empty confirmed directory describes the lack of models and offers a reload', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({ usable: [] });
  assert.equal(await f.picker.ready(), false);
  assert.equal(f.nodes.wrap.style.display, '');
  assert.equal(f.nodes.cpModelName.textContent, '暂无可用模型');
  assert.match(f.nodes.cpModelPop.innerHTML, /暂无可用模型.*data-model-retry/);
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /模型目录暂时不可用|没有匹配的可用模型/);
});

test('a visible failed directory remains eligible for focus and periodic refresh', async () => {
  const f = fixture(); f.start();
  f.requests[0].reject(Error('temporary catalog error'));
  assert.equal(await f.picker.ready(), false);
  for (const event of ['focus', 'interval']) {
    f.refreshVisible(event);
    const request = f.requests.at(-1);
    assert.equal(request.options.forSelection, true);
    assert.equal(request.options.refreshManaged, undefined);
    request.reject(Error('temporary catalog error'));
    assert.equal(await f.picker.ready(), false);
  }
  assert.equal(f.requests.length, 3);
});

test('a transient refresh failure retains a confirmed choice and reports that it could not refresh', async () => {
  const f = fixture(); f.start(); f.reply(0, 'chosen');
  assert.equal(await f.picker.ready(), true);
  f.choose('chosen');
  const refresh = f.picker.refresh(true);
  f.requests[1].reject(Error('temporary catalog error')); await refresh;
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, 'chosen');
  assert.equal(f.nodes.cpModelName.textContent, 'chosen');
  assert.match(f.nodes.cpModelPop.innerHTML, /模型目录暂时不可用.*data-model-retry/);
  const retry = f.retry(); f.reply(2, 'chosen'); await retry;
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, 'chosen');
});

test('a transient refresh failure does not admit a missing saved model', async () => {
  const f = fixture(); f.start(); f.reply(0, 'available');
  assert.equal(await f.picker.ready(), true);
  assert.equal(await f.picker.restoreSelection({ adapterId: 'pi', modelName: 'saved-but-missing' }), false);
  const refresh = f.picker.refresh(true);
  f.requests[1].reject(Error('temporary catalog error')); await refresh;
  assert.equal(f.picker.value().modelName, 'saved-but-missing');
  assert.equal(await f.picker.ready(), false);
});

for (const status of [401, 403]) test('an HTTP ' + status + ' refresh blocks the cached choice until Hub confirmation', async () => {
  const f = fixture(); f.start(); f.reply(0, 'chosen');
  assert.equal(await f.picker.ready(), true);
  let refresh = f.picker.refresh(true);
  f.requests[1].reject(Object.assign(Error('permission boundary'), { status })); await refresh;
  assert.equal(await f.picker.ready(), false);
  assert.equal(f.picker.value().modelName, 'chosen');
  assert.match(f.nodes.cpModelPop.innerHTML, new RegExp('HTTP ' + status));

  refresh = f.picker.refresh(true);
  assert.equal(f.requests[2].options.refreshManaged, true);
  assert.equal(f.requests[2].options.recoverManagedFailure, undefined);
  f.requests[2].resolve({ usable: [{ name: 'local:first', localOnly: true }], managedCatalogUnavailable: true }); await refresh;
  f.choose('local:first');
  assert.equal(await f.picker.ready(), false);

  const retry = f.retry(); f.reply(3, 'chosen'); await retry;
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, 'chosen');
});

test('an unreadable local catalog preserves explicit and saved local choices while Hub models stay selectable', async () => {
  const partial = { usable: [{ name: 'hub' }], localCatalogUnavailable: true };
  for (const saved of [false, true]) {
    const f = fixture(); f.start();
    f.requests[0].resolve(saved ? partial : { usable: [{ name: 'local:mine', localOnly: true }, { name: 'hub' }] });
    assert.equal(await f.picker.ready(), true);
    if (saved) {
      assert.equal(await f.picker.restoreSelection({ adapterId: 'pi', modelName: 'local:mine' }), false);
    } else {
      f.choose('local:mine');
      const refresh = f.picker.refresh(true);
      f.requests[1].resolve(partial); await refresh;
    }
    assert.equal(f.picker.value().modelName, 'local:mine');
    assert.equal(await f.picker.ready(), false);
    assert.equal(f.nodes.wrap.style.display, '');
    assert.match(f.nodes.cpModelPop.innerHTML, /本地模型目录暂时不可用/);
    assert.match(f.nodes.cpModelPop.innerHTML, /data-model="hub"/);
    f.choose('hub');
    assert.equal(await f.picker.ready(), true);
    assert.equal(f.picker.value().modelName, 'hub');
    assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /本地模型目录暂时不可用/);
  }
});

for (const source of ['local', 'Hub']) test('a fresh composer chooses its sole ' + source + ' model instead of an inherited deleted default', async () => {
  const f = fixture(), name = source === 'local' ? 'local:only-model' : 'only-hub-model'; f.start();
  f.requests[0].resolve({ usable: [{ name, label: 'Sole available model', localOnly: source === 'local' }],
    defaultModels: { pi: 'local:deleted-default' }, defaultModelErrors: { pi: 'Deleted local default' } });
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, name);
  assert.equal(f.picker.label(), 'Sole available model');
  f.choose(name);
  const refresh = f.picker.refresh(true);
  f.requests[1].resolve({ usable: [{ name: 'replacement', label: 'Replacement model' }], defaultModels: { pi: 'replacement' } }); await refresh;
  assert.equal(f.picker.value().modelName, 'replacement', 'a deleted explicit choice selects an available replacement');
  assert.equal(await f.picker.ready(), true);
});

test('an inherited default can recover to a sole model after a failed initial catalog without replacing a manual draft choice', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({ usable: [], defaultModels: { pi: 'local:deleted-default' }, defaultModelErrors: { pi: 'Deleted default' } });
  assert.equal(await f.picker.ready(), false);
  const refresh = f.picker.refresh(true);
  f.requests[1].resolve({ usable: [{ name: 'only-hub', label: 'Only Hub' }], defaultModels: { pi: 'local:deleted-default' },
    defaultModelErrors: { pi: 'Deleted default' } }); await refresh;
  assert.equal(await f.picker.ready(), true); assert.equal(f.picker.value().modelName, 'only-hub');
});

test('ordinary refresh replaces a deleted draft choice and a new conversation resets draft state', async () => {
  const f = fixture(); f.start(); f.reply(0, 'local:old'); await f.picker.ready(); f.choose('local:old');
  const removed = f.picker.refresh(true);
  f.requests[1].resolve({ usable: [{ name: 'sole-new', label: 'Sole new model' }] }); await removed;
  assert.equal(await f.picker.ready(), true); assert.equal(f.picker.value().modelName, 'sole-new');
  await f.picker.refresh();
  assert.equal(await f.picker.ready(), true); assert.equal(f.picker.value().modelName, 'sole-new');
  const created = f.picker.resetNewDraft(); f.reply(2, 'sole-new'); await created;
  assert.equal(await f.picker.ready(), true); assert.equal(f.picker.value().modelName, 'sole-new');
});

test('a prior draft catalog response cannot overwrite the new conversation sole selection', async () => {
  const f = fixture(); f.start();
  const created = f.picker.resetNewDraft();
  f.reply(1, 'new-conversation-model'); await created;
  f.reply(0, 'previous-draft-model'); await tick();
  assert.equal(f.picker.value().modelName, 'new-conversation-model');
  assert.equal(await f.picker.ready(), true);
});

test('binding after preference paint reuses the pending directory and a new draft refreshes completed data', async () => {
  const f = fixture();
  const painted = f.picker.refresh();
  f.start();
  const ready = f.picker.ready();
  assert.equal(f.picker.refresh(), painted);
  assert.equal(f.requests.length, 1, 'mount must not restart the first request');
  f.reply(0, 'first-default'); await ready;
  assert.equal(f.picker.value().modelName, 'first-default');
  f.remount(); f.start();
  assert.equal(f.requests.length, 2, 'a later draft sees updated model settings');
  f.reply(1, 'updated-default'); await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'updated-default');
});

test('force refresh supersedes a pending request and existing ready follows only the new generation', async () => {
  const f = fixture(); f.start();
  let ready = false;
  const sendReady = f.picker.ready().then(() => { ready = true; });
  const forced = f.picker.refresh(true);
  assert.equal(f.picker.refresh(), forced); assert.equal(f.requests.length, 2);
  f.reply(0, 'stale-default'); await tick();
  assert.equal(ready, false); assert.equal(f.picker.value().modelName, '');
  f.reply(1, 'fresh-default'); await sendReady;
  assert.equal(f.picker.value().modelName, 'fresh-default');
});

test('first native Codex binding starts discovery even if preference paint ran before the bridge existed', async () => {
  const f = fixture(); f.agent('codex');
  const painted = f.picker.refresh();
  assert.equal(f.requests.length, 0);
  f.start();
  assert.equal(f.requests.length, 1);
  f.reply(0, 'native-after-bind'); await painted; await f.picker.ready();
  assert.match(f.nodes.cpModelPop.innerHTML, /data-native-list/);
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-native-model=/);
  f.choose('native-after-bind', true);
  assert.equal(f.nodes.cpModelName.textContent, 'native-after-bind');
});

test('a late pre-force response cannot overwrite the displayed refreshed directory', async () => {
  const f = fixture(); f.start(); const forced = f.picker.refresh(true);
  f.reply(1, 'fresh-default'); await forced;
  f.reply(0, 'stale-default'); await tick();
  assert.equal(f.picker.value().modelName, 'fresh-default');
  assert.equal(f.nodes.cpModelName.textContent, 'fresh-default');
});

test('switching Agent isolates pending requests and ready follows the selected runtime', async () => {
  const f = fixture(); f.start(); const ready = f.picker.ready();
  f.agent('qwen'); f.picker.refresh();
  assert.deepEqual(f.requests.map(row => row.agent), ['pi', 'qwen']);
  f.reply(1, 'qwen-default'); await ready;
  f.reply(0, 'pi-old'); await tick();
  assert.equal(f.picker.value().modelName, 'qwen-default');
  f.agent('pi'); const back = f.picker.refresh();
  assert.equal(f.requests.length, 3);
  f.reply(2, 'pi-current'); await back;
  assert.equal(f.picker.value().modelName, 'pi-current');
});

test('account or Hub changes discard prior selections and reject old responses', async () => {
  const f = fixture(); f.start(); f.reply(0, 'account-a-model'); await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'account-a-model');
  const oldRefresh = f.picker.refresh(true);
  f.owner('hub-a/device/user-b', 'soduwork-device-auth');
  assert.equal(f.requests.length, 3); assert.equal(f.picker.value().modelName, '');
  f.reply(1, 'account-a-late'); await oldRefresh;
  assert.equal(f.picker.value().modelName, '');
  f.reply(2, 'account-b-model'); await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'account-b-model');
  f.owner('hub-b/device/user-b'); f.reply(3, 'hub-b-model'); await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'hub-b-model');
});

test('ready detects an identity switch even when its notification has not arrived', async () => {
  const f = fixture(); f.start(); f.reply(0, 'previous-account'); await f.picker.ready();
  f.owner('hub-a/device/new-account', null);
  const ready = f.picker.ready(); assert.equal(f.requests.length, 2);
  f.reply(1, 'new-account'); await ready;
  assert.equal(f.picker.value().modelName, 'new-account');
});

test('local/cloud changes isolate in-flight directories and cloud account runtimes do not query local models', async () => {
  const f = fixture(); f.start(); f.location('cloud'); const cloud = f.picker.refresh();
  assert.deepEqual(f.requests.map(row => row.location), ['local', 'cloud']);
  f.reply(1, 'cloud-model'); await cloud; f.reply(0, 'local-old'); await tick();
  assert.equal(f.picker.value().modelName, 'cloud-model');
  f.agent('codex'); await f.picker.refresh(); assert.equal(f.requests.length, 2);
  assert.equal(f.nodes.cpModelBtn.disabled, true);
  f.location('local'); const native = f.picker.refresh(); assert.equal(f.requests[2].kind, 'native');
  f.reply(2, 'native-model'); await native;
  assert.equal(f.nodes.cpModelBtn.disabled, false);
});

test('failed or malformed managed lookups can retry and a failed refresh preserves a valid selection', async () => {
  const f = fixture(); f.start(); const first = f.picker.refresh();
  f.requests[0].reject(Error('isolated unavailable')); await first;
  const malformed = f.picker.refresh(); assert.equal(f.requests.length, 2);
  f.requests[1].resolve(null); await malformed;
  const retry = f.picker.refresh(); assert.equal(f.requests.length, 3);
  f.reply(2, 'retained-model'); await retry;
  const failedRefresh = f.picker.refresh(true);
  f.requests[3].reject(Error('isolated unavailable')); await failedRefresh;
  assert.equal(f.picker.value().modelName, 'retained-model');
});

test('a pending Codex directory has a loading label until an authoritative empty directory blocks Send', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  assert.equal(f.nodes.cpModelName.textContent, '正在加载模型…');
  assert.match(f.nodes.cpModelPop.innerHTML, /正在加载模型…/);
  f.requests[0].resolve({ ok: true, catalogAvailable: true, models: [] });
  assert.equal(await f.picker.ready(), false);
  assert.equal(f.nodes.cpModelName.textContent, '暂无可用模型');
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /正在加载模型/);
});

test('native Codex discovery also coalesces, retries failures and keeps native selection', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  const original = f.picker.refresh();
  for (let i = 0; i < 10; i++) assert.equal(f.picker.refresh(), original);
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve({ ok: false, reason: 'isolated unavailable' }); await original;
  const retried = f.picker.refresh(); assert.equal(f.requests.length, 2);
  f.reply(1, 'native-selection'); await retried; f.choose('native-selection', true);
  assert.equal(f.picker.value().modelName, 'native-selection');
  await f.picker.refresh(); assert.equal(f.requests.length, 2);
});

test('Codex slider defaults to medium, preserves supported choices and never borrows another model capabilities', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  const models = [
    { id: 'full', label: 'Full', reasoningLevels: ['ultra', 'low', 'medium', 'high'], defaultReasoning: 'low' },
    { id: 'limited', label: 'Limited', reasoningLevels: ['medium', 'high'], defaultReasoning: 'high' },
    { id: 'no-medium', label: 'No medium', reasoningLevels: ['low', 'xhigh'], defaultReasoning: 'xhigh' },
    { id: 'single', label: 'Single', reasoningLevels: ['low'], defaultReasoning: 'unknown' },
    { id: 'empty', label: 'Empty', reasoningLevels: [], defaultReasoning: 'high' },
  ];
  f.requests[0].resolve({ ok: true, models }); await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'full', 'new drafts use the first visible account model');
  assert.equal(f.picker.value().reasoningEffort, 'medium', 'the initial effort belongs to the selected model');
  f.choose('full', true);
  assert.equal(f.picker.value().reasoningEffort, 'medium', 'explicit medium overrides model low default');
  f.effort(2); assert.equal(f.picker.value().reasoningEffort, 'high');
  f.choose('limited', true); assert.equal(f.picker.value().reasoningEffort, 'high');
  f.choose('full', true); f.effort(3);
  assert.equal(f.picker.value().reasoningEffort, 'ultra');
  f.choose('limited', true); assert.equal(f.picker.value().reasoningEffort, 'medium');
  f.choose('no-medium', true); assert.equal(f.picker.value().reasoningEffort, 'xhigh');
  f.choose('single', true); assert.equal(f.picker.value().reasoningEffort, 'low');
  f.choose('empty', true); assert.equal(f.picker.value().reasoningEffort, '');
  f.effort(0); assert.equal(f.picker.value().reasoningEffort, '', 'unsupported model cannot inherit union of levels');
  f.choose('full', true); f.effort(99); f.effort('invalid');
  assert.equal(f.picker.value().reasoningEffort, 'medium', 'invalid slider indices are ignored');
});

test('Codex refresh reconciles changed capabilities but a failed refresh preserves the user choice', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  f.requests[0].resolve({ ok: true, models: [{ id: 'full', label: 'Full', reasoningLevels: ['medium', 'ultra'] }] });
  await f.picker.ready(); f.choose('full', true); f.effort(1);
  const failed = f.picker.refresh(true); f.requests[1].reject(Error('offline')); await failed;
  assert.equal(f.picker.value().reasoningEffort, 'ultra');
  const updated = f.picker.refresh(true);
  f.requests[2].resolve({ ok: true, models: [{ id: 'full', label: 'Full', reasoningLevels: ['low', 'medium'] }] });
  await updated; assert.equal(f.picker.value().reasoningEffort, 'medium');
  f.owner('hub-b/device/user-b');
  assert.equal(f.picker.value().reasoningEffort, '', 'account changes discard previous effort');
});

test('Codex selects the first account model and requires an explicit replacement for a missing choice', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  const models = [
    {id:'first',label:'First',reasoningLevels:['medium','high']},
    {id:'preferred',label:'Preferred',reasoningLevels:['medium','high']},
  ];
  f.requests[0].resolve({ok:true,models,defaultModel:'preferred'}); await f.picker.ready();
  assert.equal(f.picker.value().modelName,'first');
  assert.equal(f.picker.value().reasoningEffort,'medium');
  f.choose('first',true); f.effort(1);
  const refreshed=f.picker.refresh(true);
  f.requests[1].resolve({ok:true,models,defaultModel:'preferred'}); await refreshed;
  assert.equal(f.picker.value().modelName,'first');
  assert.equal(f.picker.value().reasoningEffort,'high');
  const removed=f.picker.refresh(true);
  f.requests[2].resolve({ok:true,models:[models[1]],defaultModel:'missing'}); await removed;
  assert.equal(f.picker.value().modelName,'first');
  assert.equal(await f.picker.ready(),false, 'a missing manual choice cannot silently use another model');
  f.choose('preferred',true);
  assert.equal(await f.picker.ready(),true);
  assert.equal(f.picker.value().modelName,'preferred');
  assert.equal(f.picker.value().reasoningEffort,'medium');
});

test('managed model picker translates built-in provider and quota labels', async () => {
  const f = fixture(); f.start();
  f.requests[0].resolve({
    usable: [{ name: 'soduwork-prd-large', label: 'soduwork-prd-large',
      providerName: 'OpenAI 兼容（通用）', keyFrom: 'mine' }],
    defaultModels: { pi: 'soduwork-prd-large' },
  });
  await f.picker.ready();
  assert.match(f.nodes.cpModelPop.innerHTML, /OpenAI compatible \(general\) · Personal quota/);
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /OpenAI 兼容（通用）/);
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /自己的额度/);
});


test('model changes refresh an already-mounted composer, preserve its explicit choice and reject older replies', async () => {
  const f = fixture(); f.start(); f.reply(0, 'chosen'); await f.picker.ready(); f.choose('chosen');
  f.changed(); assert.equal(f.requests.length, 2);
  f.changed(); assert.equal(f.requests.length, 3);
  f.requests[2].resolve({ usable: [{name:'chosen',label:'Renamed choice'},{name:'new',label:'New model'}],defaultModels:{pi:'new'} });
  await f.picker.ready();
  assert.equal(f.picker.value().modelName, 'chosen'); assert.equal(f.picker.label(), 'Renamed choice');
  assert.match(f.nodes.cpModelPop.innerHTML, /New model/);
  f.reply(1, 'obsolete'); await tick();
  assert.equal(f.picker.value().modelName, 'chosen'); assert.equal(f.picker.label(), 'Renamed choice');
});

test('restored directory models stay visibly unavailable through refresh until explicitly replaced', async () => {
  const f = fixture(); f.start(); f.reply(0, 'fallback'); await f.picker.ready();
  assert.equal(await f.picker.restoreSelection({ adapterId: 'pi', modelName: 'saved-model' }), false);
  assert.equal(f.picker.value().modelName, 'saved-model'); assert.equal(await f.picker.ready(), false);
  assert.match(f.picker.label(), /不可用/);
  const refreshed = f.picker.refresh(true); f.reply(1, 'fallback'); await refreshed;
  assert.equal(f.picker.value().modelName, 'saved-model'); assert.equal(await f.picker.ready(), false);
  f.choose('fallback'); assert.equal(f.picker.value().modelName, 'fallback');
  assert.equal(await f.picker.ready(), true);
});

test('restoring a managed directory model refuses local-only names in a cloud scope', async () => {
  const f = fixture(); f.location('cloud'); f.start();
  f.requests[0].resolve({ usable: [{ name: 'hub-model' }, { name: 'local:private:model', localOnly: true }] });
  await f.picker.ready();
  assert.equal(await f.picker.restoreSelection({ adapterId: 'pi', modelName: 'local:private:model' }), false);
  assert.equal(await f.picker.ready(), false);
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-model="local:private:model"/);
});

test('a stale directory model restore cannot overwrite a new account or explicit selection', async () => {
  const f = fixture(); f.start(); let current = true;
  const restoring = f.picker.restoreSelection({ adapterId: 'pi', modelName: 'old-directory' }, () => current);
  f.owner('hub-b/device/user-b'); current = false;
  f.reply(1, 'new-account'); await f.picker.ready(); f.choose('new-account');
  f.reply(0, 'old-directory'); assert.equal(await restoring, false);
  assert.equal(f.picker.value().modelName, 'new-account');
});

test('a legacy empty Codex preference resolves when its first account model becomes available', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  f.requests[0].resolve({ ok: true, models: [] });
  assert.equal(await f.picker.ready(), false);
  assert.equal(await f.picker.restoreSelection({ adapterId: 'codex', modelName: '' }), true);
  const refresh = f.picker.refresh(true); f.reply(1, 'native-model'); await refresh;
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, 'native-model');
  assert.ok(f.requests.every(row => row.kind === 'native'));
});

test('Codex directory preferences restore model effort and retain a missing model through refresh', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  f.requests[0].resolve({ ok: true, models: [{ id: 'first', label: 'First', reasoningLevels: ['medium', 'high'] },
    { id: 'saved', label: 'Saved', reasoningLevels: ['medium', 'high'] }] });
  await f.picker.ready();
  assert.equal(await f.picker.restoreSelection({ adapterId: 'codex', modelName: 'saved', reasoningEffort: 'high' }), true);
  assert.equal(f.picker.value().modelName, 'saved'); assert.equal(f.picker.value().reasoningEffort, 'high');
  const removed = f.picker.refresh(true); f.reply(1, 'first'); await removed;
  assert.equal(f.picker.value().modelName, 'saved'); assert.equal(await f.picker.ready(), false);
  f.choose('first', true); assert.equal(await f.picker.ready(), true);
});

test('directory restoration preserves the cloud model on a local round trip but a new conversation clears it', async () => {
  const f = fixture(), preferences = f.directoryPreferences();
  const cloudCatalog = { usable: [{ name: 'cloud-default' }, { name: 'cloud-picked' }] };
  const localCatalog = { usable: [{ name: 'local:private:first', localOnly: true }, { name: 'local:private:picked', localOnly: true }] };
  f.location('cloud'); f.start(); f.requests[0].resolve(cloudCatalog); await f.picker.ready();
  f.choose('cloud-picked'); await preferences.begin();
  assert.equal(f.picker.value().modelName, 'cloud-picked');

  f.location('local'); const local = preferences.begin(); await tick();
  f.requests[1].resolve(localCatalog); await local; f.choose('local:private:picked');
  assert.equal(f.picker.value().modelName, 'local:private:picked');
  f.location('cloud'); await preferences.sync();
  const returned = f.picker.refresh(); f.requests[2].resolve(cloudCatalog); await returned;
  assert.equal(f.picker.value().modelName, 'cloud-picked', 'a local directory refresh does not delete the cloud draft model');
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /local:private/);

  f.location('local'); const newSession = preferences.begin({ newSession: true }); await tick();
  f.requests[3].resolve(localCatalog); await newSession;
  assert.equal(f.picker.value().modelName, 'local:private:first', 'a new conversation resets the local draft choice');
  f.location('cloud'); await preferences.sync();
  const freshCloud = f.picker.refresh(); f.requests[4].resolve(cloudCatalog); await freshCloud;
  assert.equal(f.picker.value().modelName, 'cloud-default', 'a new conversation also resets the old cloud draft choice');
  f.choose('cloud-picked');
  const cloudNewSession = preferences.begin({ newSession: true }); await tick();
  f.requests[5].resolve(cloudCatalog); await cloudNewSession;
  assert.equal(f.picker.value().modelName, 'cloud-default', 'an explicitly new cloud conversation also resets its model');
});

test('a new conversation clears the old cloud model before a delayed local Agent probe can be cancelled', async () => {
  const f = fixture(), preferences = f.directoryPreferences();
  const catalog = { usable: [{ name: 'default' }, { name: 'previous-cloud-choice' }] };
  f.location('cloud'); f.start(); f.requests[0].resolve(catalog); await f.picker.ready();
  f.choose('previous-cloud-choice'); await preferences.begin();
  let release; f.runtimeReset(() => new Promise(resolve => { release = resolve; }));
  f.location('local'); const opening = preferences.begin({ newSession: true }); await tick();
  assert.equal(typeof release, 'function', 'local Agent probe is still in progress');
  f.location('cloud'); await preferences.sync();
  const currentModels = f.picker.refresh();
  f.requests.slice(1).forEach(row => row.resolve(catalog)); await currentModels;
  assert.equal(f.picker.value().modelName, 'default', 'the new conversation cannot inherit an old cloud selection while local probing waits');
  release(true); await opening;
  assert.equal(f.picker.value().modelName, 'default', 'the cancelled probe cannot restore the previous selection later');
});

test('a missing native catalog preserves an explicit directory preference and its label', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  f.requests[0].resolve({ ok: true, catalogAvailable: false, models: [] });
  await f.picker.ready();
  assert.equal(await f.picker.restoreSelection({ adapterId: 'codex', modelName: 'saved', reasoningEffort: 'high' }), true);
  assert.equal(f.picker.value().modelName, 'saved');
  assert.equal(f.picker.value().reasoningEffort, 'high');
  assert.match(f.nodes.cpModelName.textContent, /saved/);
  f.choose('', true);
  assert.equal(f.picker.value().modelName, '');
  assert.equal(f.picker.value().reasoningEffort, '');
});

test('a cold Codex picker retries on entering the model list and selects the first discovered model', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  f.requests[0].resolve({ ok: true, catalogAvailable: false, retryable: true, models: [] });
  await f.picker.ready();
  assert.match(f.nodes.cpModelPop.innerHTML, /cp-native-note is-warning/);
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-native-refresh/);
  f.nodes.cpModelPop.click({ stopPropagation() {}, target: { closest: selector => selector === '[data-native-list]' } });
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({ ok: false, models: [] }); await f.picker.ready();
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-native-model=/);
  f.changed();
  f.reply(2, 'discovered-model'); await f.picker.ready();
  assert.match(f.nodes.cpModelPop.innerHTML, /data-native-model="discovered-model"/);
  assert.doesNotMatch(f.nodes.cpModelPop.innerHTML, /data-native-refresh/);
  assert.equal(f.picker.value().modelName, 'discovered-model');
});

test('a submitted local Codex draft rechecks only an unresolved transient catalog and shares the lookup', async () => {
  const f = fixture(); f.agent('codex'); f.start();
  const missing = { ok: true, catalogAvailable: false, retryable: true, models: [] };
  f.picker.retryUnavailableNativeCatalog();
  assert.equal(f.requests.length, 1, 'a cold lookup is already running');
  f.requests[0].resolve(missing);
  assert.equal(await f.picker.ready(), false);
  assert.equal(f.requests.length, 1, 'a passive readiness check keeps the settled result');
  f.picker.retryUnavailableNativeCatalog();
  f.picker.retryUnavailableNativeCatalog();
  assert.equal(f.requests.length, 2);
  f.reply(1, 'restored');
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.value().modelName, 'restored');
  f.picker.retryUnavailableNativeCatalog();
  assert.equal(f.requests.length, 2, 'a usable model needs no submission-time lookup');

  const empty = fixture(); empty.agent('codex'); empty.start();
  empty.requests[0].resolve({ ok: true, catalogAvailable: true, retryable: true, models: [] });
  assert.equal(await empty.picker.ready(), false);
  empty.picker.retryUnavailableNativeCatalog();
  assert.equal(empty.requests.length, 1, 'an authoritative empty account catalog still blocks Send');

  const pinned = fixture(); pinned.agent('codex'); pinned.start();
  pinned.reply(0, 'original-model'); await pinned.picker.ready(); pinned.choose('original-model', true);
  const changed = pinned.picker.refresh(true); pinned.reply(1, 'other-model'); await changed;
  assert.equal(await pinned.picker.ready(), false);
  pinned.picker.retryUnavailableNativeCatalog();
  assert.equal(pinned.requests.length, 2, 'a completed directory rejection requires another model choice');
  assert.equal(pinned.picker.value().modelName, 'original-model');
});

test('a switched Codex draft rechecks its account default and a reopened directory resolves the saved selection', async () => {
  const f = fixture();
  f.start(); f.reply(0, 'hub-model'); await f.picker.ready(); f.choose('hub-model');
  const switched = f.picker.prepareRuntimeSwitch({ id: 'codex', modelMode: 'account' }, () => true);
  const verified = { ok: true, catalogAvailable: false, models: [], nativeDefaultAvailable: true };
  f.requests.at(-1).resolve(verified);
  const selection = await switched;
  assert.equal(selection.preservesModel, false);
  f.agent('codex'); selection.apply(); await f.picker.refresh();
  assert.equal(await f.picker.ready(), true);
  assert.equal(f.picker.label(), 'Codex 默认');

  for (const status of [{ catalogAvailable: true }, { upgradeState: 'updating' }, { nativeDefaultAvailable: false }]) {
    const refresh = f.picker.refresh(true);
    f.requests.at(-1).resolve({ ...verified, ...status }); await refresh;
    assert.equal(await f.picker.ready(), false);
    assert.equal(f.picker.value().modelName, '');
  }

  const reopened = fixture();
  reopened.agent('codex'); reopened.start(); reopened.reply(0, 'first');
  await reopened.picker.restoreSelection({ adapterId: 'codex', ...f.picker.value() });
  assert.equal(reopened.picker.value().modelName, 'first');
  reopened.choose('first', true);
  const removed = reopened.picker.refresh(true); reopened.reply(1, 'other'); await removed;
  const retry = reopened.picker.refresh(true);
  reopened.requests.at(-1).resolve(verified); await retry;
  assert.equal(reopened.picker.value().modelName, 'first');
  assert.equal(await reopened.picker.ready(), false, 'a missing explicit selection cannot turn into a native default');
});
