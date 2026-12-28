'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/panels/chat-composer-controls.js'), 'utf8');
const deferred = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function clock() {
  let next = 0;
  const timers = new Map();
  return { setTimeout: callback => { const id = ++next; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
    expire() { for (const [id, callback] of [...timers]) if (timers.delete(id)) callback(); } };
}
function timeline() {
  let now = 0, next = 0;
  const timers = new Map();
  class FakeDate extends Date { static now() { return now; } }
  return {
    Date: FakeDate,
    setTimeout(callback, delay) { const id = ++next; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimeout: id => timers.delete(id),
    pending: () => timers.size,
    async advance(milliseconds) {
      const end = now + milliseconds;
      for (;;) {
        const first = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!first) break;
        const [id, timer] = first; timers.delete(id); now = timer.at; timer.callback(); await tick();
      }
      now = end; await tick();
    },
  };
}
function fixture(settings = {}) {
  let owner = 'hub/device/alice', changed;
  const node = () => ({ hidden: true, dataset: {}, style: {}, handlers: new Map(), innerHTML: '', textContent: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener(type, callback) { this.handlers.set(type, callback); },
    setAttribute() {}, removeAttribute() {}, focus() {}, contains: () => false, querySelector: () => null,
    getBoundingClientRect: () => ({ left: 200, right: 300, top: 500 }) });
  const queue = node(), pop = node(), button = node(), label = node(), wrap = node(), el = node(), field = node(), search = node();
  search.value = ''; search.closest = () => null;
  let markup = '';
  Object.defineProperty(pop, 'innerHTML', { get: () => markup, set(value) {
    markup = value;
    field.innerHTML = value.match(/<div class="nmodel-options"[^>]*>([\s\S]*?)<\/div>/)?.[1] || '';
  } });
  pop.querySelector = selector => selector === '.nmodel-options' ? field :
    ['input', '[data-model-search]'].includes(selector) ? search : null;
  pop.querySelectorAll = () => [];
  button.querySelector = () => label;
  wrap.contains = target => target === search;
  wrap.querySelector = selector => selector === 'button' ? button : selector === '.nmodel-pop' ? pop : null;
  el.querySelector = selector => selector === '#nchatQueue' ? queue : selector === '#nchatModel' ? wrap : null;
  const state = { ref: 'chat', adapterId: 'qwen', model: { id: 'selected', label: 'Selected' } };
  const requests = [], calls = [], selections = [], runtimeCalls = [], statuses = [], choices = [];
  const window = { ...node(), innerWidth: 1000, innerHeight: 800, SoduWorkModelChoice: require('../core/model-choice'),
    setTimeout: settings.clock?.setTimeout || setTimeout, clearTimeout: settings.clock?.clearTimeout || clearTimeout,
    SoduWorkAPI: { taskStorageKey: () => owner, myModels: options => {
      const item = { ...deferred(), options }; requests.push(item); return item.promise;
    } },
    soduWorkAPI: { conversationSession: {
      runtimes: async options => { runtimeCalls.push(options); return settings.runtimes ? settings.runtimes(options) : ({ ok: true, runtimes: [{ id: 'pi', modelMode: 'managed' }, { id: 'qwen', modelMode: 'managed' }, { id: 'codex', modelMode: 'account' }] }); },
      runtimeModels: async (id, ref) => { calls.push(id); return settings.runtimeModels ? settings.runtimeModels(id, ref) : { models: [{ id: 'account-choice' }] }; },
      selectModel: async (ref, name) => { selections.push({ ref, name });
        if (settings.selectModel) return settings.selectModel(ref, name);
        return { ok: true, selection: { name, model: { id: name, label: name } } }; },
      onModelsChanged: fn => { changed = fn; return () => {}; },
    } } };
  if (settings.nativeEffort) window.ComposeModelPicker = { nativeEffort: { paint() {}, levels: () => [],
    html: () => '<div class="cp-effort-card"></div>' } };
  if (settings.runtimeWait) window.ChatRuntimePicker = { create: () => ({
    render() {}, wait: settings.runtimeWait, reset() {}, destroy() {},
  }) };
  const context = { window, SoduWorkModelChoice: window.SoduWorkModelChoice, document: node(), AbortController, Date: settings.clock?.Date || Date };
  if (settings.sharedPicker) vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/panels-compose-model-picker.js'), 'utf8'), context);
  vm.runInNewContext(source, context);
  const controls = window.ChatComposerControls.create(el, { state: () => state, say() {},
    catalogChanged: status => statuses.push(status),
    draft: { ready: () => true, destroy() {}, selectModel: (name, label) => ({ ok: true, selection: { name, model: { id: name, label } } }) },
    modelSelected: (selection, explicit) => { choices.push([selection.name, explicit]); state.selection = selection; },
    modelAvailabilityChanged: selection => { state.selection = selection; } }); controls.render();
  return { state, requests, calls, choices, selections, field, label, controls, pop, search, runtimeCalls, statuses, button, changed: () => changed(),
    owner: value => { owner = value; controls.render(); },
    open: () => button.handlers.get('click')(),
    escape: () => el.handlers.get('keydown')({ key: 'Escape', target: search, preventDefault() {}, stopPropagation() {} }),
    retry: () => pop.handlers.get('click')({ target: {
      closest: selector => selector === '[data-model-retry]' ? node() : null,
    }, preventDefault() {}, stopPropagation() {} }),
  };
}
const catalog = { usable: [{ name: 'managed', label: 'Managed choice' }, { name: 'local:private', localOnly: true, label: 'Private choice' }] };

function preview(f, name, model = {}) {
  Object.assign(f.state, { devicePreview: true, draftOnly: true, archivedModelName: name,
    selection: { name, model: { id: name, label: name, ...model } } });
  f.controls.render();
}

test('a matching cached label is display-only and yields to the settled directory or unavailability', async () => {
  const f = fixture();
  Object.assign(f.state, { historyModelPending: true, historyModelLabel: 'Cached', model: null, devicePage: true });
  f.controls.render();
  assert.equal(f.label.textContent, 'Cached');
  delete f.state.historyModelLabel;
  f.changed(); f.controls.render(); await tick();
  assert.equal(f.label.textContent, '正在加载…');
  assert.deepEqual([f.requests.length, f.choices.length, f.state.selection], [0, 0, undefined]);
  Object.assign(f.state, { historyModelPending: false, historyModelLabel: 'Cached', devicePage: false });
  preview(f, 'managed'); await tick();
  assert.equal(f.label.textContent, 'Cached');
  f.requests[0].resolve(catalog); await tick();
  assert.equal(f.label.textContent, 'Managed choice');
  f.state.selection.model.unavailable = true;
  f.state.selection.model.label = 'Offline';
  f.controls.render();
  assert.match(f.label.textContent, /^Offline/);
  assert.deepEqual(f.choices, []);
  f.controls.destroy();
});

test('a cold history shows progress instead of a bare id only until its lookup settles', async () => {
  for (const failure of [false, true]) {
    const f = fixture(); f.state.deferHistoryModelName = true;
    preview(f, 'managed'); await tick();
    assert.equal(f.label.textContent, '正在加载…');
    if (failure) f.requests[0].reject(Error('offline'));
    else f.requests[0].resolve(catalog);
    await tick();
    assert.equal(f.label.textContent, failure ? 'managed' : 'Managed choice');
    assert.equal(f.requests.length, 1); assert.deepEqual(f.choices, []);
    f.controls.destroy();
  }
});

test('a saved manual preview binding never falls back to a same-name model on another provider', async () => {
  const f = fixture();
  Object.assign(f.state, { devicePreview: true, draftOnly: true, deviceModelSelected: true,
    selection: { name: 'managed', providerId: 'original', model: { id: 'managed', label: 'Original' } } });
  f.controls.render(); await tick();
  const other = { usable: [{ name: 'managed', providerId: 'other', label: 'Other' }] };
  f.requests[0].resolve({ ...other, managedCatalogStale: true }); await tick();
  assert.equal(f.label.textContent, 'Original');
  assert.equal(f.state.selection.model.unavailable, undefined);
  const open = f.open(); await tick(); f.requests[1].resolve(other); await open;
  assert.equal(f.state.selection.providerId, 'original');
  assert.equal(f.label.textContent, '模型不存在');
  assert.equal(f.controls.modelCatalogState().missing, true);
  assert.match(f.field.innerHTML, /aria-selected="false" data-model-name="managed" data-model-provider="other"/);
  await assert.rejects(f.controls.waitForSelection(), { code: 'MODEL_UNAVAILABLE' });
  assert.deepEqual(f.choices, []); assert.deepEqual(f.selections, []); f.controls.destroy();
});

test('configured models hidden by missing credentials remain recoverable without a manual replacement', async () => {
  for (const [name, source] of [
    ['managed', { providers: [{ id: 'provider', keySet: false, modelDefs: [{ name: 'managed' }] }] }],
    ['local:private', { myModels: [{ id: 'local:private', name: 'private', localOnly: true, providerId: 'device:provider' }] }],
    ['local:provider:legacy', { myModels: [{ id: 'local:opaque', name: 'legacy', localOnly: true, providerId: 'device:provider' }] }],
    ['managed', { usable: [{ name: 'managed', providerId: 'provider', available: false }] }],
  ]) {
    const f = fixture();
    f.state.selection = { name, providerId: 'provider', model: { id: name, label: 'Original' } };
    const denied = f.controls.waitForAccess(); await tick();
    f.requests[0].resolve({ usable: [], ...source });
    await assert.rejects(denied, { code: 'MODEL_UNAVAILABLE' });
    assert.equal(f.state.selection.model.missing, undefined);
    assert.equal(f.label.textContent, 'Original');
    const restored = f.controls.waitForAccess(); await tick();
    f.requests[1].resolve({ usable: [{ name, providerId: 'provider', label: 'Restored' }] });
    assert.equal(await restored, true);
    assert.equal(f.label.textContent, 'Restored');
    assert.deepEqual(f.choices, []); assert.deepEqual(f.selections, []); f.controls.destroy();
  }
});

test('a bound Codex model is preserved across retryable, cold and incomplete account reads', async () => {
  for (const response of [{ ok: true, models: [], catalogAvailable: true, retryable: true },
    { ok: true, models: [], catalogAvailable: false, nativeDefaultAvailable: true },
    { ok: true, models: [{ id: 'other' }] }, { ok: false, models: [], catalogAvailable: true }]) {
    const f = fixture({ nativeEffort: true, runtimeModels: () => response });
    f.state.adapterId = 'codex'; f.controls.render(); await f.open();
    assert.equal(f.label.textContent, 'Selected');
    assert.equal(f.controls.modelCatalogState().blocked, false);
    assert.deepEqual(f.choices, []); assert.deepEqual(f.selections, []); f.controls.destroy();
  }
});

test('only a complete vendor account catalog can establish a missing vendor binding', async () => {
  let retryable = true;
  const f = fixture({ sharedPicker: true,
    runtimes: () => ({ ok: true, runtimes: [{ id: 'qwen', modelMode: 'managed', vendorModels: true }] }),
    runtimeModels: () => ({ ok: true, catalogAvailable: true, models: [{ id: 'other' }], retryable }) });
  const name = 'vendor::qwen::saved';
  f.state.selection = { name, model: { id: name, label: 'Saved' } };
  const first = f.controls.waitForAccess(); await tick();
  f.requests[0].resolve(catalog);
  await assert.rejects(first, { code: 'MODEL_CATALOG_UNAVAILABLE' });
  assert.equal(f.label.textContent, 'Saved');
  retryable = false;
  const second = f.controls.waitForAccess(); await tick();
  f.requests[1].resolve({ usable: [], managedCatalogUnavailable: true });
  await assert.rejects(second, { code: 'MODEL_UNAVAILABLE' });
  assert.equal(f.label.textContent, '模型不存在');
  assert.deepEqual(f.selections, []); f.controls.destroy();
});

test('opening an authorized history shows the saved choice immediately and refreshes its exact Hub label', async () => {
  const f = fixture(); preview(f, 'managed');
  assert.equal(f.label.textContent, 'managed'); await tick();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].options.refreshManaged, true); assert.equal(f.requests[0].options.localDefaults, false);
  f.requests[0].resolve(catalog); await tick();
  assert.equal(f.label.textContent, 'Managed choice'); assert.equal(f.state.selection.name, 'managed');
  assert.deepEqual(f.selections, []); f.controls.destroy();
});

test('an authoritative deletion blocks preview continuation until the user explicitly picks a model', async () => {
  const f = fixture(); preview(f, 'deleted-hub', { label: 'Old choice' }); await tick();
  f.requests[0].resolve(catalog); await tick();
  assert.equal(f.label.textContent, '模型不存在'); assert.equal(f.state.selection.model.missing, true);
  await assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_UNAVAILABLE' });
  await assert.rejects(f.controls.waitForSelection(), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(f.state.selection.name, 'deleted-hub');
  const open = f.open(); await tick(); f.requests[1].resolve(catalog); await open;
  assert.match(f.field.innerHTML, /Managed choice/);
  await f.pop.handlers.get('click')({ stopPropagation() {}, target: {
    closest: selector => selector === '[data-model-name]' ? { dataset: { modelName: 'managed' } } : null } });
  assert.equal(f.state.selection.name, 'managed'); assert.deepEqual(f.selections, [], 'preview choices must not mutate a live handle');
  assert.deepEqual(f.choices, [['managed', true]]);
  const ready = f.controls.waitForAccess(); await tick(); f.requests.at(-1).resolve(catalog);
  assert.equal(await ready, true); f.controls.destroy();
});

test('partial catalogs keep the saved Hub choice and a late reply cannot repaint the next account or conversation', async () => {
  const f = fixture(); preview(f, 'managed', { label: 'Original' }); await tick();
  f.state.ref = 'other-chat'; f.owner('other-hub/device/bob'); await tick();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({ usable: [], managedCatalogUnavailable: true }); await tick();
  f.requests[0].resolve({ usable: [{ name: 'managed', label: 'Alice private label' }] }); await tick();
  assert.equal(f.label.textContent, 'Original'); assert.equal(f.state.selection.model.unavailable, undefined);
  assert.deepEqual(f.selections, []); f.controls.destroy();
});

test('opening an archived local choice uses its supplied label without consulting the Hub', async () => {
  for (const unavailable of [false, true]) {
    const f = fixture(); preview(f, 'local:model-id', { label: unavailable ? '原本地模型已删除或不可用' : 'Local GLM', unavailable });
    await tick(); assert.equal(f.requests.length, 0); assert.equal(f.calls.length, 0);
    assert.equal(f.label.textContent, f.state.selection.model.label); assert.deepEqual(f.selections, []);
    f.controls.destroy();
  }
});

test('a model change refreshes a visible local history label and marks deletion without replacing its saved id', async () => {
  const f = fixture(); preview(f, 'local:private', { label: 'Original local name' }); await tick();
  assert.equal(f.requests.length, 0);
  f.changed(); await tick(); assert.equal(f.requests.length, 1);
  f.requests[0].resolve(catalog); await tick(); assert.equal(f.label.textContent, 'Private choice');
  f.changed(); await tick(); f.requests[1].resolve({ usable: [{ name: 'replacement', label: 'Alternative' }] }); await tick();
  assert.equal(f.label.textContent, '模型不存在'); assert.equal(f.state.selection.name, 'local:private');
  assert.equal(f.state.selection.model.unavailable, true); assert.deepEqual(f.selections, []); f.controls.destroy();
});

test('historical local aliases match only an authoritative catalog choice and keep the original archive selection', async () => {
  const opaque = 'local:model-0123456789abcdef0123456789abcdef';
  for (const image of [false, true]) {
    const f = fixture();
    const oldName = image ? 'image::demo::local:demo:glm' : 'local:demo:glm';
    const catalogName = image ? 'image::device:demo::' + opaque : opaque;
    const row = { providerId: 'device:demo', name: opaque, label: 'Current local label', localOnly: true };
    const data = image ? { usable: [], mediaUsable: { image: [row] } } : { usable: [row] };
    f.state.adapterId = 'pi'; preview(f, oldName);
    const open = f.open(); await tick();
    assert.equal(f.requests[0].options.historyChoice, oldName);
    f.requests[0].resolve({ ...data, historyChoiceName: catalogName }); await open;
    assert.match(f.label.textContent, /Current local label/);
    assert.match(f.field.innerHTML, /aria-selected="true"/);
    const ready = f.controls.waitForAccess(); await tick();
    f.requests[1].resolve({ ...data, historyChoiceName: catalogName }); assert.equal(await ready, true);
    assert.equal(f.state.selection.name, oldName); assert.deepEqual(f.selections, []);
    if (image) preview(f, 'image::different-provider::' + opaque);
    const blocked = f.controls.waitForAccess(); await tick();
    f.requests[2].resolve({ ...data, historyChoiceName: '' });
    await assert.rejects(blocked, { code: 'MODEL_UNAVAILABLE' });
    assert.equal(f.state.selection.model.unavailable, true); assert.deepEqual(f.selections, []);
    f.controls.destroy();
  }
});

test('existing local managed conversations show both model sources while committed cloud conversations exclude device models', async () => {
  for (const cloud of [false, true]) {
    const f = fixture(); if (cloud) f.state.cloudHandoff = { phase: 'committed' };
    f.controls.render();
    const pending = f.open(); await tick(); f.requests[0].resolve(catalog); await pending;
    assert.match(f.field.innerHTML, /Managed choice/);
    assert.equal(f.field.innerHTML.includes('Private choice'), !cloud);
  }
});

for (const id of ['codex']) test('existing ' + id + ' conversations query only the account catalog', async () => {
  const f = fixture(); f.state.adapterId = id;
  f.controls.render();
  await f.open(); assert.deepEqual(f.calls, [id]); assert.equal(f.requests.length, 0);
  assert.match(f.field.innerHTML, /account-choice/);
  assert.doesNotMatch(f.field.innerHTML, /Private choice|Managed choice/);
});

test('a custom account-mode agent with an unreadable catalog keeps Send available', async () => {
  // Custom ACP agents registered through 接入新底座 are modelMode: 'account', but
  // nativeModelCatalog.list() only reads Codex's cache, so their directory is
  // permanently empty. The agent still answers with its own default model, so an
  // empty account catalog must not block the composer the way a managed one does.
  const f = fixture({
    runtimes: () => ({ ok: true, runtimes: [{ id: 'custom-cursor', modelMode: 'account' }] }),
    runtimeModels: () => ({ ok: true, adapterId: 'custom-cursor', source: '', models: [] }),
  });
  f.state.adapterId = 'custom-cursor'; f.state.model = null; f.state.selection = { name: '' };
  f.controls.render(); await tick();
  assert.equal(f.controls.modelCatalogState().status, 'empty');
  assert.equal(f.controls.modelCatalogState().blocked, false, 'an unreadable account catalog is not a missing model');
  assert.equal(await f.controls.waitForAccess(), true);
});

test('a custom account-mode agent still releases Send after a cancelled turn resets the choice', async () => {
  // The reported flow: send a task, cancel it while queued, then the runtime
  // clears the model selection. With no selectable model and an empty catalog,
  // the composer must not enter a state where the next message cannot be sent.
  const f = fixture({
    runtimes: () => ({ ok: true, runtimes: [{ id: 'custom-cursor', modelMode: 'account' }] }),
    runtimeModels: () => ({ ok: true, adapterId: 'custom-cursor', source: '', models: [] }),
  });
  f.state.adapterId = 'custom-cursor';
  f.state.selection = { name: 'agy-legacy-default', model: { id: 'agy-legacy-default' } };
  const opened = f.open(); await tick(); await opened;
  assert.equal(f.controls.modelCatalogState().blocked, false);
  f.state.selection = { name: '' }; f.state.model = null; f.controls.render(); await tick();
  f.changed(); await tick(); // the runtime pushes a model-change after the cancelled turn
  assert.equal(f.controls.modelCatalogState().status, 'empty');
  assert.equal(f.controls.modelCatalogState().blocked, false);
  assert.equal(await f.controls.waitForAccess(), true);
});

test('late existing-chat model catalogs cannot overwrite a newer directory or another account', async () => {
  const f = fixture(); f.state.model = null; const first = f.open(); await tick(); f.changed(); await tick();
  f.requests[1].resolve({ usable: [{ name: 'fresh', label: 'Fresh' }] }); await tick();
  f.requests[0].resolve({ usable: [{ name: 'old', label: 'Old' }] }); await first;
  assert.match(f.field.innerHTML, /Fresh/); assert.doesNotMatch(f.field.innerHTML, />Old</);
  f.changed(); await tick(); f.owner('hub/device/bob');
  f.requests[2].resolve({ usable: [{ name: 'alice-private', label: 'Alice private' }] }); await tick();
  assert.doesNotMatch(f.field.innerHTML, /Alice private/);
  assert.equal(f.label.textContent, 'fresh');
});

test('chat button label and popup checkmark pick the same same-named row by provider', async () => {
  const f = fixture();
  f.state.selection = { name: 'managed', providerId: 'prov-2', model: { id: 'managed', label: 'Second choice' } };
  f.controls.render();
  const pending = f.open(); await tick();
  f.requests[0].resolve({ usable: [
    { name: 'managed', providerId: 'prov-1', label: 'First choice' },
    { name: 'managed', providerId: 'prov-2', label: 'Second choice' }] });
  await pending;
  // 仅按 name 匹配会把第一条同名行的 label 盖在会话实际选中的模型上。
  assert.equal(f.label.textContent, 'Second choice');
  assert.match(f.field.innerHTML, /aria-selected="true" data-model-name="managed" data-model-provider="prov-2"/);
});

test('without a saved provider the button label falls back to the selection label, not the first name match', async () => {
  const f = fixture();
  f.state.selection = { name: 'managed', model: { id: 'managed', label: 'Second choice' } };
  f.controls.render();
  const pending = f.open(); await tick();
  f.requests[0].resolve({ usable: [
    { name: 'managed', providerId: 'prov-1', label: 'First choice' },
    { name: 'managed', providerId: 'prov-2', label: 'Second choice' }] });
  await pending;
  assert.equal(f.label.textContent, 'Second choice');
  assert.match(f.field.innerHTML, /aria-selected="true" data-model-name="managed" data-model-provider="prov-2"/);
});

test('legacy aliases use the resolved account and withhold a check if both label and provider are ambiguous', async () => {
  for (const [selection, expectChecked] of [
    [{ name: 'managed', model: { id: 'managed', providerId: 'p', label: 'B' } }, 'alias-b'],
    [{ name: 'managed', model: { id: 'managed', providerId: 'p', label: 'managed' } }, null],
  ]) {
    const f = fixture(); f.state.selection = selection;
    f.controls.render();
    const pending = f.open(); await tick();
    f.requests[0].resolve({ usable: ['a', 'b'].map(key => ({ name: 'managed', selectionName: 'alias-' + key,
      providerId: 'p', label: key.toUpperCase() })) });
    await pending;
    const checked = f.field.innerHTML.match(/aria-selected="true" data-model-name="([^"]+)"/g) || [];
    assert.equal(checked.length, expectChecked ? 1 : 0);
    if (expectChecked) assert.ok(checked[0].includes(expectChecked));
  }
});

test('a confirmed local model deletion clears the active choice, while storage failure preserves it', async () => {
  const f = fixture(); f.state.selection = { name: 'local:private', model: { id: 'local:private', label: 'Private model', localOnly: true } };
  const opened = f.open(); await tick(); f.requests[0].resolve(catalog); await opened;
  assert.equal(f.state.selection.model.unavailable, undefined);
  f.changed(); await tick(); f.requests[1].reject(Error('Secure storage unavailable')); await tick();
  assert.equal(f.state.selection.model.unavailable, undefined, 'a failed lookup is not a deletion');
  f.changed(); await tick(); f.requests[2].resolve({ usable: [{ name: 'managed', label: 'Hub default' }] }); await tick();
  assert.equal(f.state.selection.name, 'local:private');
  assert.equal(f.state.selection.model.missing, true);
  assert.deepEqual(f.selections, []);
  assert.equal(f.label.textContent, '模型不存在');
  assert.equal(f.controls.modelCatalogState().blocked, true);
  assert.doesNotMatch(f.field.innerHTML, /aria-selected="true"/);
});

test('a catalog requested before an explicit model change cannot invalidate the new selection', async () => {
  const f = fixture(); f.state.selection = { name: 'local:old', model: { id: 'local:old', label: 'Old model' } };
  const opened = f.open(); await tick();
  f.state.selection = { name: 'local:new', model: { id: 'local:new', label: 'New model' } };
  f.requests[0].resolve({ usable: [{ name: 'managed', label: 'Hub model' }] }); await opened;
  assert.equal(f.state.selection.name, 'local:new');
  assert.equal(f.state.selection.model.unavailable, undefined);
  assert.equal(f.label.textContent, 'New model');
});

test('Pi image selections match only the provider embedded in the image key', async () => {
  const f = fixture({ sharedPicker: true });
  const original = { providerId: 'service-a', name: 'image-v1', label: 'Original image' };
  const other = { ...original, providerId: 'service-b', label: 'Other image' };
  const name = require('../core/model-choice').imageKey(original);
  f.state.adapterId = 'pi';
  f.state.selection = { name, model: { id: original.name, providerId: original.providerId, modality: 'image' } };
  f.controls.render();
  const opened = f.open(); await tick();
  f.requests[0].resolve({ usable: [], mediaUsable: { image: [other, original] } }); await opened;
  assert.match(f.field.innerHTML, /aria-selected="true" data-model-name="image::service-a::image-v1"/);
  assert.match(f.field.innerHTML, /aria-selected="false" data-model-name="image::service-b::image-v1"/);
  const ready = f.controls.waitForAccess(); await tick();
  f.requests[1].resolve({ usable: [], mediaUsable: { image: [other, original] } });
  assert.equal(await ready, true);
  const denied = f.controls.waitForAccess(); await tick();
  f.requests[2].resolve({ usable: [], mediaUsable: { image: [other] } });
  await assert.rejects(denied, { code: 'MODEL_UNAVAILABLE' });
  assert.equal(f.state.selection.name, name);
  assert.equal(f.state.selection.model.missing, true);
  assert.doesNotMatch(f.field.innerHTML, /aria-selected="true"/);
  assert.deepEqual(f.selections, []);
  f.controls.destroy();
});

test('removing an active local image model cannot silently switch to a chat model', async () => {
  const f = fixture(), reference = 'local:model-0123456789abcdef0123456789abcdef';
  const choice = 'image::private::' + reference;
  f.state.adapterId = 'pi';
  f.state.selection = { name: choice, model: { id: reference, label: 'Private image', modality: 'image', localOnly: true } };
  const opened = f.open(); await tick();
  f.requests[0].resolve({ usable: [], mediaUsable: { image: [{ providerId: 'device:private', name: reference, label: 'Private image', localOnly: true }] } });
  await opened;
  assert.equal(f.state.selection.model.unavailable, undefined);
  f.changed(); await tick(); f.requests[1].resolve({ usable: [{ name: 'managed', label: 'Hub model' }], mediaUsable: { image: [] } }); await tick();
  assert.equal(f.state.selection.name, choice);
  assert.equal(f.state.selection.model.id, reference);
  assert.equal(f.state.selection.model.missing, true);
  assert.equal(f.label.textContent, '模型不存在');
  assert.deepEqual(f.selections, []);
});

test('sending refreshes the directory and refuses to replace a removed choice with a local model', async () => {
  const f = fixture();
  f.state.selection = { name: 'managed', model: { id: 'managed', label: 'Managed' } };
  const opened = f.open(); await tick(); f.requests[0].resolve(catalog); await opened;
  assert.deepEqual(f.selections, [], 'A valid current choice stays selected');
  const ready = f.controls.waitForAccess(); await tick();
  f.requests[1].resolve({ usable: [{ name: 'hub-other' }, { name: 'local:first', localOnly: true },
    { name: 'local:second', localOnly: true }] });
  await assert.rejects(ready, { code: 'MODEL_UNAVAILABLE', message: '模型不存在' });
  assert.deepEqual(f.selections, []);
  assert.equal(f.state.selection.name, 'managed');
});

test('an existing conversation without a selected model chooses the first local row instead of a Hub default', async () => {
  const f = fixture(); f.state.model = null; f.state.selection = { name: '' };
  const pending = f.controls.waitForAccess(); await tick();
  f.requests[0].resolve({ usable: [{ name: 'hub' }, { name: 'local:first', localOnly: true },
    { name: 'local:second', localOnly: true }], defaultModels: { qwen: 'hub' } });
  assert.equal(await pending, true);
  assert.equal(f.state.selection.name, 'local:first');
  assert.deepEqual(f.choices, [['local:first', undefined]]);
  assert.deepEqual(f.selections, [{ ref: 'chat', name: 'local:first' }]);
});

test('rendering a restored conversation without a model displays its first available model before Send', async () => {
  const f = fixture(); f.state.model = null; f.state.selection = { name: '' }; f.controls.render(); await tick();
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve(catalog); await tick();
  assert.equal(f.state.selection.name, 'local:private');
  assert.equal(f.label.textContent, 'Private choice');
});

test('partial and rejected catalogs preserve an absent Hub choice while local offline choices remain available', async () => {
  const f = fixture(); f.state.selection = { name: 'hub', model: { id: 'hub', label: 'Hub' } };
  const partial = { usable: [{ name: 'local:first', localOnly: true }], managedCatalogUnavailable: true };
  let pending = f.controls.waitForAccess(); await tick(); f.requests[0].resolve(partial);
  await assert.rejects(pending, { code: 'MODEL_CATALOG_UNAVAILABLE' }); assert.equal(f.state.selection.name, 'hub'); assert.deepEqual(f.selections, []);
  pending = f.controls.waitForAccess(); await tick(); f.requests[1].resolve({ ok: false, usable: partial.usable });
  await assert.rejects(pending, { code: 'MODEL_CATALOG_UNAVAILABLE' }); assert.equal(f.state.selection.name, 'hub'); assert.deepEqual(f.selections, []);
  f.state.selection = { name: 'local:first', model: { id: 'local:first' } };
  pending = f.controls.waitForAccess(); await tick(); f.requests[2].resolve(partial);
  assert.equal(await pending, true); assert.deepEqual(f.selections, []);
  f.state.selection = { name: '' }; f.state.model = null;
  pending = f.controls.waitForAccess(); await tick(); f.requests[3].resolve(partial);
  assert.equal(await pending, true); assert.equal(f.state.selection.name, 'local:first');
});

test('a partial Hub catalog preserves a local choice and allows an explicitly selected Hub model to send', async () => {
  const partial = { usable: [{ name: 'managed', label: 'Hub model' }], localCatalogUnavailable: true };
  for (const saved of ['local:private', 'image::device:private::local:private']) {
    const f = fixture();
    f.state.adapterId = 'pi'; f.state.selection = { name: saved, model: { id: saved, localOnly: true } };
    const blocked = f.controls.waitForAccess(); await tick();
    assert.equal(f.requests[0].options.forSelection, true);
    f.requests[0].resolve(partial);
    await assert.rejects(blocked, { code: 'MODEL_CATALOG_UNAVAILABLE' });
    assert.equal(f.state.selection.name, saved); assert.deepEqual(f.selections, []);
    const open = f.open(); await tick(); f.requests[1].resolve(partial); await open;
    assert.match(f.field.innerHTML, /Hub model/);
    await f.pop.handlers.get('click')({ stopPropagation() {}, target: {
      closest: selector => selector === '[data-model-name]' ? { dataset: { modelName: 'managed' } } : null } });
    assert.equal(f.state.selection.name, 'managed');
    const ready = f.controls.waitForAccess(); await tick(); f.requests.at(-1).resolve(partial);
    assert.equal(await ready, true); assert.deepEqual(f.selections, [{ref: 'chat', name: 'managed'}]); f.controls.destroy();
  }
});

test('a same-scope directory refresh preserves the pending IPC acknowledgement and revalidates before send readiness', async () => {
  const request = deferred(), f = fixture({ selectModel: () => request.promise });
  f.state.model = null;
  const pending = f.controls.waitForAccess(); await tick(); f.requests[0].resolve(catalog); await tick();
  f.changed(); await tick(); f.requests[1].resolve(catalog); await tick();
  request.resolve({ ok: true, selection: { name: 'local:private', model: { id: 'local:private' } } });
  await tick();
  assert.equal(f.requests.length, 3);
  f.requests[2].resolve(catalog);
  assert.equal(await pending, true);
  assert.equal(f.state.selection.name, 'local:private');
  assert.equal(f.selections.length, 1);
});

test('a delayed automatic choice cannot overwrite a newer explicit choice or a different owner', async () => {
  for (const changeOwner of [false, true]) {
    const request = deferred(), f = fixture({ selectModel: () => request.promise });
    f.state.model = null;
    const pending = f.controls.waitForAccess(); await tick(); f.requests[0].resolve(catalog); await tick();
    f.state.selection = { name: 'new-choice', model: { id: 'new-choice' } };
    if (changeOwner) f.owner('hub/device/bob');
    request.resolve({ ok: true, selection: { name: 'local:private', model: { id: 'local:private' } } });
    if (changeOwner) assert.equal(await pending, false);
    else await assert.rejects(pending, { code: 'MODEL_SELECTION_FAILED' });
    assert.equal(f.state.selection.name, 'new-choice');
  }
});

test('sending fails closed on a storage error and an empty confirmed catalog without changing the saved choice', async () => {
  const f = fixture();
  f.state.selection = { name: 'local:private', model: { id: 'local:private', label: 'Private' } };
  const failed = f.controls.waitForAccess(); await tick(); f.requests[0].reject(Error('Secure storage unavailable'));
  await assert.rejects(failed, { code: 'MODEL_CATALOG_UNAVAILABLE' }); assert.deepEqual(f.selections, []);
  assert.equal(f.state.selection.name, 'local:private');
  const empty = f.controls.waitForAccess(); await tick(); f.requests[1].resolve({ usable: [] });
  await assert.rejects(empty, { code: 'MODEL_UNAVAILABLE' }); assert.deepEqual(f.selections, []);
  assert.equal(f.state.selection.model.unavailable, true);
  const restored = f.open(); await tick();
  f.requests[2].resolve({ usable: [{ name: 'local:first' }, { name: 'local:private', localOnly: true }] });
  await restored;
  await assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(f.label.textContent, '模型不存在');
  assert.doesNotMatch(f.field.innerHTML, /aria-selected="true"/);
  assert.deepEqual(f.selections, []);
  await f.pop.handlers.get('click')({ stopPropagation() {}, target: {
    closest: selector => selector === '[data-model-name]' ? { dataset: { modelName: 'local:private' } } : null } });
  assert.equal(f.state.selection.name, 'local:private');
  assert.equal(f.controls.modelCatalogState().blocked, false);
  assert.equal(f.state.selection.model.unavailable, undefined);
  assert.deepEqual(f.selections, [{ ref: 'chat', name: 'local:private' }]);
});

test('consecutive sends reuse a confirmed model until a directory change', async () => {
  const f = fixture();
  const ready = f.controls.waitForAccess(); await tick();
  assert.equal(f.requests[0].options.retryManagedRead, true);
  f.requests[0].resolve({ usable: [{ name: 'selected' }], revision: 'catalog-v1' });
  assert.equal(await ready, true);
  for (let i = 0; i < 10; i++) assert.equal(await f.controls.waitForAccess(), true);
  assert.equal(f.requests.length, 1);
  f.changed(); await tick();
  const changed = f.controls.waitForAccess(); await tick();
  f.requests[1].resolve({ usable: [{ name: 'replacement' }], revision: 'catalog-v2' });
  await assert.rejects(changed, { code: 'MODEL_UNAVAILABLE' });
  assert.equal(f.state.selection.name, 'selected');
  assert.equal(f.controls.modelCatalogState().missing, true);
  assert.deepEqual(f.selections, []);
});
test('local text and image sends reuse a verified device revision while Hub is offline', async () => {
  for (const image of [false, true]) {
    const row = { name: 'local:device-model', providerId: 'device-provider', localOnly: true };
    const name = image ? require('../core/model-choice').imageKey(row) : row.name;
    const f = fixture();
    f.state.adapterId = 'pi';
    f.state.selection = { name, model: { id: name } };
    const catalog = { usable: image ? [] : [row], mediaUsable: { image: image ? [row] : [] },
      localRevision: 7, managedCatalogUnavailable: true };
    const first = f.controls.waitForAccess(); await tick();
    assert.equal(f.requests[0].options.localDefaults, false);
    f.requests[0].resolve(catalog);
    assert.equal(await first, true);
    const second = f.controls.waitForAccess(); await tick();
    assert.equal(f.requests.length, 1);
    assert.equal(await second, true);
    f.changed(); await tick();
    const removed = f.controls.waitForAccess(); await tick();
    assert.equal(f.requests.length, 2);
    f.requests[1].resolve({ ...catalog, localRevision: 8, usable: [], mediaUsable: { image: [] } });
    await assert.rejects(removed, { code: 'MODEL_UNAVAILABLE' });
    f.controls.destroy();
  }
});
test('opening the picker retries the missing catalog while consecutive sends reuse the verified choice', async () => {
  for (const missing of ['managed', 'local']) {
    const f = fixture(), local = { name: 'local:private', label: 'Device choice', localOnly: true };
    const managed = { name: 'managed', label: 'Hub choice' };
    const choice = missing === 'managed' ? local : managed;
    f.state.selection = { name: choice.name, model: { id: choice.name } };
    const ready = f.controls.waitForAccess(); await tick();
    f.requests[0].resolve({ usable: [choice], localRevision: 1, revision: 'current',
      managedCatalogUnavailable: missing === 'managed', localCatalogUnavailable: missing === 'local' });
    assert.equal(await ready, true);
    assert.equal(await f.controls.waitForAccess(), true);
    assert.equal(f.requests.length, 1);
    const opened = f.open(); await tick();
    assert.equal(f.requests.length, 2);
    assert.equal(Boolean(f.requests[1].options.refreshManaged), missing === 'managed');
    f.requests[1].resolve({ usable: [local, managed], localRevision: 1, revision: 'current' });
    await opened;
    assert.match(f.field.innerHTML, /Device choice/);
    assert.match(f.field.innerHTML, /Hub choice/);
    f.controls.destroy();
  }
});
test('disabling the model cache revalidates each send while coalescing simultaneous reads', async t => {
  const prior = process.env.SODUWORK_DISABLE_MODEL_CATALOG_CACHE;
  process.env.SODUWORK_DISABLE_MODEL_CATALOG_CACHE = '1';
  t.after(() => { if (prior === undefined) delete process.env.SODUWORK_DISABLE_MODEL_CATALOG_CACHE;
    else process.env.SODUWORK_DISABLE_MODEL_CATALOG_CACHE = prior; });
  const handlers = new Map();
  require('../main/pi-session/environment-ipc').install({ app: {}, ipcMain: { handle: (id, fn) => handlers.set(id, fn) },
    session: { runtimes: () => [{ id: 'qwen', modelMode: 'managed' }],
      availableRuntimes() { assert.fail('catalog-only requests must not probe native runtimes'); } } });
  const runtimes = options => handlers.get('pi-session-runtimes')({}, options);
  const f = fixture({ runtimes });
  for (let i = 0; i < 2; i++) {
    const admitted = Promise.all([f.controls.waitForAccess(), f.controls.waitForAccess()]);
    await tick(); assert.equal(f.requests.length, i + 1);
    f.requests[i].resolve({ usable: [{ name: 'selected' }], revision: 'confirmed' });
    assert.deepEqual(await admitted, [true, true]);
  }
  const beforeSwitch = f.controls.waitForAccess(); await tick();
  f.owner('other-hub/device/bob');
  f.requests[2].resolve({ usable: [{ name: 'old-account-choice' }], revision: 'old' });
  assert.equal(await beforeSwitch, false); assert.deepEqual(f.selections, []);
  f.controls.destroy();
});
test('concurrent send checks and an opened picker share one live catalog read', async () => {
  const f = fixture();
  const opened = f.open(), first = f.controls.waitForAccess(), second = f.controls.waitForAccess();
  await tick();
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve({ usable: [{ name: 'selected' }] });
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  await opened;
  assert.deepEqual(f.selections, []);
});

test('a model-change push wakes send admission and only the newer catalog can select a replacement', async () => {
  const f = fixture();
  const pending = f.controls.waitForAccess(); await tick();
  f.changed(); await tick();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({ usable: [{ name: 'selected', label: 'Latest choice' }] });
  assert.equal(await pending, true, 'The superseded response need not settle before the current catalog admits Send');
  f.requests[0].resolve({ usable: [{ name: 'local:obsolete', localOnly: true }] }); await tick();
  assert.deepEqual(f.selections, []);
  assert.equal(f.label.textContent, 'Latest choice');
});

test('closing a picker does not invalidate a same-conversation send catalog read', async () => {
  const f = fixture();
  const opened = f.open(); await tick();
  await f.open();
  const pending = f.controls.waitForAccess(); await tick();
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve({ usable: [{ name: 'selected' }] });
  assert.equal(await pending, true); await opened;
  assert.deepEqual(f.selections, []);
});

test('exhausted runtime discovery ignores late responses and a later send can retry', async () => {
  const time = timeline(), runtime = deferred();
  const f = fixture({ clock: time, runtimes: () => runtime.promise });
  const pending = f.controls.waitForAccess();
  const rejected = assert.rejects(pending, { code: 'MODEL_CATALOG_TIMEOUT', message: /读取模型列表超时/ });
  await tick(); await time.advance(24000); await rejected;
  assert.equal(f.requests.length, 0);
  runtime.resolve({ ok: true, runtimes: [{ id: 'qwen', modelMode: 'managed' }] }); await tick();
  assert.equal(f.requests.length, 0); assert.deepEqual(f.selections, []);
  const retry = f.controls.waitForAccess(); await tick();
  f.requests[0].resolve({ usable: [{ name: 'selected' }] });
  assert.equal(await retry, true);
});

test('timed-out model discovery cannot apply a late replacement and a later send can retry', async () => {
  const time = clock(), f = fixture({ clock: time });
  const pending = f.controls.waitForAccess();
  const rejected = assert.rejects(pending, { code: 'MODEL_CATALOG_TIMEOUT', message: /输入已保留/ });
  await tick(); time.expire(); await rejected;
  assert.deepEqual(f.selections, []);
  f.requests[0].resolve({ usable: [{ name: 'local:late', localOnly: true }] }); await tick();
  assert.deepEqual(f.selections, []); assert.equal(f.state.model.id, 'selected');
  const retry = f.controls.waitForAccess(); await tick();
  f.requests[1].resolve({ usable: [{ name: 'selected' }] });
  assert.equal(await retry, true);
});

test('a confirmed managed selection can send when catalog discovery times out', async () => {
  const time = clock(), f = fixture({ clock: time });
  f.state.selection = { name: 'selected', model: { id: 'selected', label: 'Selected' } };
  const pending = f.controls.waitForAccess(); await tick();
  time.expire();
  assert.equal(await pending, true);
  assert.equal(f.state.selection.name, 'selected');
  assert.deepEqual(f.selections, []);
  f.controls.destroy();
});

test('only an unchanged live managed selection can outlast a directory timeout', async () => {
  for (const [label, patch, runtime = { modelMode: 'managed' }] of [
    ['draft', { ref: '', draftOnly: true }],
    ['preview without a saved model', { draftOnly: true, devicePreview: true }],
    ['device page', { devicePage: true }],
    ['restoring history', { restoringHistory: true }],
    ['unknown model mode', {}, {}],
    ['account runtime', {}, { modelMode: 'account' }],
    ['pending selection', { selection: { name: 'selected', pending: true, model: { id: 'selected' } } }],
    ['unavailable model', { selection: { name: 'selected', model: { id: 'selected', unavailable: true } } }],
    ['vendor model', { selection: { name: 'selected', model: { id: 'selected', modelSource: 'vendor' } } }],
    ['local model', { selection: { name: 'local:private', model: { id: 'private', localOnly: true } } }],
    ['placeholder', { selection: { name: 'selected', model: { id: '' } } }],
  ]) {
    const time = timeline(), f = fixture({ clock: time, runtimeModels: () => new Promise(() => {}),
      runtimes: () => ({ ok: true, runtimes: [{ id: 'qwen', ...runtime }] }) });
    Object.assign(f.state, { selection: { name: 'selected', model: f.state.model } }, patch);
    const result = f.controls.waitForAccess().catch(error => error.code);
    await tick(); await time.advance(12000);
    assert.equal(await result, 'MODEL_CATALOG_TIMEOUT', label);
    assert.deepEqual(f.selections, []);
    f.controls.destroy();
  }
});

test('a slow Hub cannot block a confirmed local model or admit a missing device choice', async () => {
  for (const image of [false, true]) for (const status of ['present', 'missing', 'unreadable', 'different provider', 'different model']) {
    const time = timeline(), f = fixture({ clock: time });
    const row = { name: 'local:model-' + 'b'.repeat(32), providerId: 'device:one', localOnly: true };
    const name = image ? require('../core/model-choice').imageKey(row) : row.name;
    f.state.adapterId = 'pi';
    f.state.selection = { name, providerId: row.providerId, model: {
      id: status === 'different model' ? 'local:other' : row.name, localOnly: true,
    } };
    const send = f.controls.waitForAccess().catch(error => error.code);
    await tick();
    const rows = status === 'missing' ? [] : [{ ...row, providerId: status === 'different provider' ? 'device:two' : row.providerId }];
    f.requests[0].options.onLocalCatalog?.(status === 'unreadable' ? null :
      { usable: image ? [] : rows, mediaUsable: { image: image ? rows : [] } });
    await time.advance(12000);
    assert.equal(await send, status === 'present' ? true : 'MODEL_CATALOG_TIMEOUT', status);
    assert.deepEqual(f.selections, []);
    f.controls.destroy();
  }
});

test('a late first local read cannot undo the retry that found the selected model missing', async () => {
  const time = timeline(), f = fixture({ clock: time });
  const row = { name: 'local:model-' + 'b'.repeat(32), providerId: 'device:one', localOnly: true };
  f.state.selection = { name: row.name, model: { id: row.name, localOnly: true } };
  f.changed(); await tick(); await time.advance(13000);
  const send = f.controls.waitForAccess().catch(error => error.code);
  await tick();
  f.requests[1].options.onLocalCatalog({ usable: [] });
  f.requests[0].options.onLocalCatalog({ usable: [row] });
  await time.advance(11000);
  assert.equal(await send, 'MODEL_CATALOG_TIMEOUT');
  f.controls.destroy();
});

test('a failed picker change during preflight cannot fall back to sending on the previous model', async () => {
  const time = timeline(), f = fixture({ clock: time, selectModel: () => ({ ok: false }) });
  f.state.selection = { name: 'selected', model: f.state.model };
  const send = f.controls.waitForAccess().catch(error => error.code);
  await tick();
  await f.pop.handlers.get('click')({ target: { closest: selector => selector === '[data-model-name]'
    ? { dataset: { modelName: 'next' } } : null }, preventDefault() {}, stopPropagation() {} });
  assert.equal(f.selections.length, 1);
  await time.advance(12000);
  assert.equal(await send, 'MODEL_CATALOG_TIMEOUT');
  f.controls.destroy();
});

test('a providerless selection does not inherit the previous active model provider while reading the catalog', async () => {
  const f = fixture({ clock: timeline() });
  f.state.model = { id: 'previous', providerId: 'old-provider' };
  f.state.selection = { name: 'local:private', model: { id: 'local:private', localOnly: true } };
  const send = f.controls.waitForAccess(); await tick();
  f.requests[0].resolve(catalog); await tick();
  assert.equal(f.requests.length, 1);
  assert.equal(await send, true);
  assert.deepEqual(f.selections, []);
  f.controls.destroy();
});

test('an earlier runtime lookup cannot authorize a new timed-out lookup', async () => {
  let first = true;
  const time = timeline(), f = fixture({ clock: time, runtimes: () => first
    ? { ok: true, runtimes: [{ id: 'qwen', modelMode: 'managed' }] } : new Promise(() => {}) });
  f.state.selection = { name: 'selected', model: f.state.model };
  const initial = f.controls.waitForAccess(); await tick();
  f.requests[0].resolve({ usable: [{ name: 'selected' }] });
  assert.equal(await initial, true);
  first = false;
  const refused = assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_CATALOG_TIMEOUT' });
  await tick(); await time.advance(12000); await refused;
  f.controls.destroy();
});

test('a late directory retry cannot change the model after a send was admitted on timeout', async () => {
  const time = timeline(), f = fixture({ clock: time });
  f.state.selection = { name: 'selected', model: f.state.model };
  const send = f.controls.waitForAccess(); await tick(); await time.advance(12000);
  assert.equal(await send, true);
  f.requests[1].resolve({ usable: [{ name: 'replacement' }] }); await tick();
  assert.deepEqual(f.selections, []);
  assert.equal(f.state.selection.name, 'selected');
  assert.equal(f.state.selection.model.unavailable, true);
  f.controls.destroy();
});

test('a late catalog can refresh an admitted provider selection without switching it', async () => {
  const time = timeline(), f = fixture({ clock: time });
  f.state.selection = { name: 'selected', providerId: 'b', model: f.state.model };
  const send = f.controls.waitForAccess(); await tick(); await time.advance(12000);
  assert.equal(await send, true);
  f.requests[1].resolve({ usable: [
    { name: 'selected', providerId: 'a', label: 'Other account' },
    { name: 'selected', providerId: 'b', label: 'Current account' },
  ] });
  await tick();
  assert.deepEqual(f.selections, []);
  assert.equal(f.state.selection.model.label, 'Current account');
  assert.equal(f.state.selection.providerId, 'b');
  f.controls.destroy();
});

test('a stale snapshot cannot resurrect a confirmed deletion on the next timeout', async () => {
  const time = timeline(), f = fixture({ clock: time, selectModel: () => ({ ok: false }) });
  f.state.selection = { name: 'selected', model: f.state.model };
  const failed = assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_UNAVAILABLE' });
  await tick(); f.requests[0].resolve({ usable: [{ name: 'replacement' }] }); await failed;
  assert.equal(f.state.selection.model.unavailable, true);
  f.state.selection = { name: 'selected', model: f.state.model };
  f.changed(); await tick(); await time.advance(24000);
  f.controls.render();
  await assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(f.label.textContent, '模型不存在');
  assert.equal(f.selections.length, 0);
  f.controls.destroy();
});

test('a provider change or an unacknowledged picker click blocks the shared retry timeout', async () => {
  for (const click of [false, true]) {
    const time = timeline(), selected = deferred(), f = fixture({ clock: time, selectModel: () => selected.promise });
    f.state.selection = { name: 'selected', providerId: 'a', model: f.state.model };
    f.changed(); await tick(); await time.advance(13000);
    const result = f.controls.waitForAccess().catch(error => error.code);
    await tick();
    if (click) {
      void f.pop.handlers.get('click')({ target: { closest: selector => selector === '[data-model-name]'
        ? { dataset: { modelName: 'next' } } : null }, preventDefault() {}, stopPropagation() {} });
      await tick();
      assert.equal(f.selections.length, 1);
    } else f.state.selection.providerId = 'b';
    await time.advance(11000);
    assert.equal(await result, 'MODEL_CATALOG_TIMEOUT');
    selected.resolve({ ok: false }); await tick();
    f.controls.destroy();
  }
});

test('selection timeout retains the in-flight mutation and requires its acknowledgement before retry admission', async () => {
  const time = clock(), selection = deferred(), f = fixture({ clock: time, selectModel: () => selection.promise });
  f.state.model = null;
  const pending = f.controls.waitForAccess();
  const rejected = assert.rejects(pending, { code: 'MODEL_SELECTION_UNCONFIRMED', message: /仍在确认中/ });
  await tick(); f.requests[0].resolve({ usable: [{ name: 'local:replacement', localOnly: true }] }); await tick();
  assert.equal(f.selections.length, 1);
  time.expire(); await rejected;
  assert.equal(f.state.model, null); assert.equal(f.state.selection, undefined);
  let ready = false;
  const retry = f.controls.waitForAccess().then(value => { ready = value; return value; }); await tick();
  assert.equal(ready, false); assert.equal(f.requests.length, 1); assert.equal(f.selections.length, 1);
  selection.resolve({ ok: true, selection: { name: 'local:replacement', model: { id: 'local:replacement' } } }); await tick();
  assert.equal(f.state.selection.name, 'local:replacement', 'An authoritative late ACK still describes the committed selection');
  assert.equal(f.requests.length, 2); assert.equal(ready, false);
  f.requests[1].resolve({ usable: [{ name: 'local:replacement', localOnly: true }] });
  assert.equal(await retry, true); assert.equal(f.selections.length, 1);
});

test('catalog failures are actionable when the picker is closed without exposing provider diagnostics', async () => {
  const f = fixture();
  const pending = f.controls.waitForAccess();
  const rejected = assert.rejects(pending, error => {
    assert.equal(error.code, 'MODEL_CATALOG_UNAVAILABLE');
    assert.match(error.message, /检查连接或模型配置/);
    assert.doesNotMatch(error.message, /private-endpoint|synthetic-provider-key/);
    return true;
  });
  await tick();
  f.requests[0].reject(Object.assign(Error('private-endpoint synthetic-provider-key'), { code: 'MODEL_INTERNAL' }));
  await rejected;
  assert.deepEqual(f.selections, []); assert.equal(f.state.model.id, 'selected');
});

test('sending during a background automatic selection surfaces its failure instead of silently returning false', async () => {
  for (const superseded of [false, true]) {
    const selection = deferred(), f = fixture({ selectModel: () => selection.promise });
    f.state.model = null;
    f.changed(); await tick(); f.requests[0].resolve({ usable: [{ name: 'local:replacement', localOnly: true }] }); await tick();
    const pending = f.controls.waitForAccess();
    const rejected = assert.rejects(pending, { code: 'MODEL_SELECTION_FAILED', message: /模型切换未能确认/ });
    await tick();
    if (superseded) {
      f.changed(); await tick(); f.requests[1].resolve({ usable: [{ name: 'selected' }] }); await tick();
    }
    selection.resolve({ ok: false, reason: 'private provider diagnostic' }); await rejected;
    assert.equal(f.state.selection, undefined); assert.equal(f.selections.length, 1);
  }
});

test('a failed automatic initial selection keeps the remaining models listed for manual choice', async () => {
  for (const thrown of [false, true]) {
    const selection = deferred(), f = fixture({ selectModel: () => selection.promise });
    f.state.model = null;
    const opened = f.open(); await tick();
    f.requests[0].resolve({ usable: [{ name: 'local:replacement', localOnly: true, label: 'Replacement' }] }); await tick();
    // The directory is already painted while the automatic replacement waits.
    assert.match(f.field.innerHTML, /Replacement/);
    assert.equal(f.controls.modelCatalogState().status, 'ready');
    if (thrown) selection.reject(Error('offline')); else selection.resolve({ ok: false, reason: 'offline' });
    await opened; await tick();
    // The failure must not blank the picker: the remaining models stay selectable.
    assert.match(f.field.innerHTML, /Replacement/);
    assert.doesNotMatch(f.field.innerHTML, /data-model-retry/);
    assert.equal(f.controls.modelCatalogState().status, 'ready');
    assert.equal(f.selections.length, 1);
  }
});

test('a destroyed composer cannot release send admission after a delayed execution-option acknowledgement', async () => {
  for (const adapterId of ['qwen', 'codex']) {
    const runtime = deferred(), f = fixture({ runtimeWait: () => runtime.promise });
    f.state.adapterId = adapterId;
    const pending = f.controls.waitForAccess(); await tick();
    f.controls.destroy(); runtime.resolve(true);
    assert.equal(await pending, false); assert.equal(f.requests.length, 0);
  }
});

test('a cancelled execution-option choice remains a refusal without starting model discovery', async () => {
  const f = fixture({ runtimeWait: async () => false });
  assert.equal(await f.controls.waitForAccess(), false);
  assert.equal(f.requests.length, 0); assert.deepEqual(f.selections, []);
});


test('send timeout leaves a later valid directory response able to finish the open picker', async () => {
  const time = timeline(), runtime = deferred();
  const f = fixture({ clock: time, runtimeWait: () => runtime.promise });
  const send = f.controls.waitForAccess();
  const refused = assert.rejects(send, { code: 'MODEL_CATALOG_TIMEOUT' });
  await tick(); await time.advance(1000); runtime.resolve(true); await tick();
  assert.equal(f.requests.length, 1);
  const opened = f.open(); await tick();
  assert.match(f.field.innerHTML, /\u6b63\u5728\u52a0\u8f7d/);
  await time.advance(11000); await refused;
  await time.advance(500);
  f.requests[0].resolve({ usable: [{ name: 'selected', label: 'Recovered choice' }] });
  await opened;
  assert.match(f.field.innerHTML, /Recovered choice/);
  assert.doesNotMatch(f.field.innerHTML, /\u6b63\u5728\u52a0\u8f7d/);
  assert.equal(f.requests.length, 1, 'finishing the shared read does not start another request');
  assert.deepEqual(f.selections, [], 'a late catalog must not repeat or replace a confirmed selection');
  assert.equal(time.pending(), 0);
});

test('a confirmed empty directory ends loading and keeps the saved model identity', async () => {
  const f = fixture();
  const opened = f.open(); await tick(); f.requests[0].resolve({ usable: [] }); await opened;
  assert.doesNotMatch(f.field.innerHTML, /\u6b63\u5728\u52a0\u8f7d/);
  assert.match(f.field.innerHTML, /\u6682\u65e0\u53ef\u7528\u6a21\u578b/);
  assert.equal(f.state.selection.name, 'selected');
  assert.equal(f.state.selection.model.unavailable, true);
  assert.equal(f.controls.modelCatalogState().blocked, true);
  assert.equal(f.statuses.at(-1).status, 'empty');
  assert.deepEqual(f.selections, []);
});

test('model directory discovery reads runtime metadata without probing unrelated Agents', async () => {
  const f = fixture();
  const opened = f.open(); await tick(); f.requests[0].resolve({ usable: [{ name: 'selected' }] }); await opened;
  assert.equal(f.runtimeCalls.length, 1);
  assert.equal(f.runtimeCalls[0]?.catalogOnly, true);
});


test('a timed-out directory retries once and ignores the obsolete response after recovery', async () => {
  const time = timeline(), f = fixture({ clock: time });
  const opened = f.open(); await tick();
  await time.advance(12000);
  assert.equal(f.requests.length, 2, 'one automatic retry follows the first read timeout');
  f.requests[1].resolve({ usable: [{ name: 'selected', label: 'Fresh catalog' }] }); await opened;
  assert.match(f.field.innerHTML, /Fresh catalog/);
  f.requests[0].resolve({ usable: [{ name: 'local:obsolete', label: 'Obsolete' }] }); await tick();
  assert.doesNotMatch(f.field.innerHTML, /Obsolete/);
  assert.deepEqual(f.selections, []);
  assert.equal(f.controls.modelCatalogState().status, 'ready');
  await time.advance(24000); assert.equal(f.requests.length, 2);
  assert.equal(time.pending(), 0);
});

test('repeated directory timeouts end loading and a visible retry recovers without changing the valid choice', async () => {
  const time = timeline(), f = fixture({ clock: time });
  const opened = f.open(); await tick(); await time.advance(24000); await opened;
  assert.equal(f.requests.length, 2, 'automatic retries are bounded');
  assert.match(f.field.innerHTML, /data-model-retry/);
  assert.doesNotMatch(f.field.innerHTML, /\u6b63\u5728\u52a0\u8f7d/);
  assert.equal(f.controls.modelCatalogState().status, 'error');
  assert.equal(time.pending(), 0);
  const retried = f.retry(); await tick();
  assert.equal(f.requests.length, 3);
  f.requests[2].resolve({ usable: [{ name: 'selected', label: 'Manual recovery' }] }); await retried; await tick();
  assert.match(f.field.innerHTML, /Manual recovery/);
  assert.equal(f.controls.modelCatalogState().status, 'ready');
  assert.deepEqual(f.selections, []);
});

test('storage and authentication failures stay visible without automatic retry or model deletion', async () => {
  for (const code of ['LOCAL_STORAGE_UNAVAILABLE', 'AUTH_REQUIRED', 'UNSUPPORTED_FORMAT']) {
    const time = timeline(), f = fixture({ clock: time });
    const opened = f.open(); await tick();
    f.requests[0].reject(Object.assign(Error('private diagnostic'), { code })); await opened;
    assert.equal(f.requests.length, 1);
    assert.equal(f.controls.modelCatalogState().status, 'error');
    assert.match(f.field.innerHTML, /data-model-retry/);
    assert.doesNotMatch(f.field.innerHTML, /private diagnostic/);
    assert.equal(f.state.model.id, 'selected'); assert.deepEqual(f.selections, []);
    const failureMarkup = f.field.innerHTML;
    f.pop.handlers.get('input')({ target: { value: 'query', matches: selector => selector === 'input[type=search]' } });
    assert.equal(f.field.innerHTML, failureMarkup, 'search cannot replace a failed load with a misleading empty result');
    await time.advance(24000); assert.equal(f.requests.length, 1);
  }
});

test('closing and reopening during the automatic retry shares the current directory request', async () => {
  const time = timeline(), f = fixture({ clock: time });
  const first = f.open(); await tick(); await time.advance(12000);
  await f.open(); assert.equal(f.pop.hidden, true);
  const reopened = f.open(); await tick();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({ usable: [{ name: 'selected', label: 'Current choice' }] });
  await Promise.all([first, reopened]);
  assert.equal(f.pop.hidden, false);
  assert.match(f.field.innerHTML, /Current choice/);
  assert.deepEqual(f.selections, []);
});

test('an account change during automatic retry prevents old models from entering the new picker', async () => {
  const time = timeline(), f = fixture({ clock: time });
  const old = f.open(); await tick(); await time.advance(12000);
  f.owner('hub/device/bob');
  const current = f.open(); await tick(); assert.equal(f.requests.length, 3);
  f.requests[2].resolve({ usable: [{ name: 'selected', label: 'Bob choice' }] }); await current;
  f.requests[1].resolve({ usable: [{ name: 'local:alice', label: 'Alice private' }] });
  f.requests[0].resolve({ usable: [{ name: 'local:alice-old', label: 'Alice previous' }] }); await old;
  assert.match(f.field.innerHTML, /Bob choice/);
  assert.doesNotMatch(f.field.innerHTML, /Alice/);
  assert.deepEqual(f.selections, []);
  assert.equal(f.controls.modelCatalogState().status, 'ready');
});


test('a pending model selection shows the loaded directory without replaying the mutation', async () => {
  const time = timeline(), selection = deferred();
  const f = fixture({ clock: time, selectModel: () => selection.promise });
  f.state.model = null;
  const opened = f.open(); await tick();
  f.requests[0].resolve({ usable: [{ name: 'local:replacement', label: 'Replacement' }] }); await tick();
  assert.match(f.field.innerHTML, /Replacement/);
  assert.equal(f.controls.modelCatalogState().status, 'ready');
  const refused = assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_SELECTION_UNCONFIRMED' });
  await tick(); await time.advance(24000); await refused;
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.selections, [{ ref: 'chat', name: 'local:replacement' }]);
  selection.resolve({ ok: true, selection: { name: 'local:replacement', model: { id: 'local:replacement', label: 'Replacement' } } });
  await opened;
  assert.equal(f.state.selection.name, 'local:replacement');
  assert.equal(f.selections.length, 1);
});

test('destroying a picker during retry prevents late selections and additional requests', async () => {
  const time = timeline(), f = fixture({ clock: time });
  const opened = f.open(); await tick(); await time.advance(12000);
  assert.equal(f.requests.length, 2);
  f.controls.destroy(); await opened;
  f.requests[1].resolve({ usable: [{ name: 'local:late', label: 'Late choice' }] }); await tick();
  await time.advance(24000);
  assert.deepEqual(f.selections, []);
  assert.equal(f.requests.length, 2);
  assert.equal(f.state.model.id, 'selected');
  assert.equal(time.pending(), 0);
});


test('catalog state blocks an unconfigured draft until a usable model is selected', async () => {
  const f = fixture(); f.state.model = null; f.state.selection = { name: '' }; f.controls.render(); await tick();
  assert.equal(f.controls.modelCatalogState().status, 'loading');
  assert.equal(f.controls.modelCatalogState().blocked, true);
  const opened = f.open(); f.requests[0].resolve({ usable: [] }); await opened;
  assert.equal(f.controls.modelCatalogState().blocked, true);
  const retried = f.retry(); await tick();
  f.requests[1].resolve({ usable: [{ name: 'available', label: 'Available' }] }); await retried;
  assert.equal(f.controls.modelCatalogState().status, 'ready');
  assert.equal(f.controls.modelCatalogState().blocked, false);
  assert.equal(f.state.selection.name, 'available');
});

test('ordinary renders cannot restart failed catalog reads for an unconfigured draft', async () => {
  const time = timeline(), f = fixture({ clock: time });
  f.state.model = null; f.state.selection = { name: '' }; f.controls.render(); await tick();
  const opened = f.open(); await time.advance(24000); await opened;
  assert.equal(f.requests.length, 2);
  for (let i = 0; i < 5; i++) { f.controls.render(); await tick(); }
  assert.equal(f.requests.length, 2);
  assert.equal(f.controls.modelCatalogState().status, 'error');
  assert.equal(f.controls.modelCatalogState().blocked, true);
  assert.match(f.field.innerHTML, /data-model-retry/);
});
test('an open Codex chat distinguishes a cold Runner from an empty list and recovers the same chat catalog', async () => {
  const results = [{ ok: false, models: [] }, { ok: true, models: [], catalogAvailable: true },
    { ok: true, models: [{ id: 'found', label: 'Found model' }], catalogAvailable: true }];
  const refs = [];
  const f = fixture({ nativeEffort: true, runtimeModels: (adapter, ref) => { refs.push(ref); return results.shift(); } });
  f.state.adapterId = 'codex'; f.state.selection = { name: 'saved', model: { id: 'saved', label: 'Saved model' } };
  f.controls.render(); await f.open();
  assert.match(f.button.title, /暂时无法读取/);
  assert.doesNotMatch(f.pop.innerHTML, /data-native-refresh|data-native-catalog-note/);
  const click = key => f.pop.handlers.get('click')({ stopPropagation() {}, target: { closest: selector => selector === key } });
  await click('[data-native-list]'); await tick();
  assert.equal(f.button.title, '模型不存在');
  assert.doesNotMatch(f.field.innerHTML, /data-model-name=/);
  assert.equal(f.state.selection.name, 'saved');
  f.changed(); await tick();
  assert.match(f.field.innerHTML, /Found model/);
  assert.equal(f.label.textContent, '模型不存在');
  await assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_UNAVAILABLE' });
  assert.deepEqual(refs, ['chat', 'chat', 'chat']);
  assert.deepEqual(f.selections, []);
});

test('Escape closes a missing-model picker and returns focus instead of opening absent effort settings', async () => {
  const f = fixture({ nativeEffort: true, runtimeModels: () => ({
    ok: true, catalogAvailable: true, models: [{ id: 'other' }],
  }) });
  const focus = [];
  f.button.focus = () => focus.push('button');
  f.search.focus = () => focus.push(f.pop.dataset.modelView);
  f.state.adapterId = 'codex'; f.controls.render(); await f.open();
  assert.equal(f.pop.hidden, false);
  assert.equal(f.pop.dataset.modelView, 'models');
  assert.doesNotMatch(f.pop.innerHTML, /data-native-back/);
  f.escape();
  assert.equal(f.pop.hidden, true);
  assert.deepEqual(focus.slice(-2), ['models', 'button']);
  f.controls.destroy();
});

test('an open Codex chat admits an empty selection only with current account default evidence', async () => {
  const verified = { ok: true, models: [], catalogAvailable: false, nativeDefaultAvailable: true };
  let response = verified;
  const f = fixture({ nativeEffort: true, runtimeModels: () => response });
  f.state.adapterId = 'codex'; f.state.model = { id: '' };
  f.controls.render(); await tick();
  assert.equal(await f.controls.waitForAccess(), true);
  assert.equal(f.label.textContent, 'Codex 默认');
  assert.deepEqual(f.selections, []);
  for (const status of [{ catalogAvailable: true }, { ok: false }, { upgradeState: 'updating' }, { nativeDefaultAvailable: false }]) {
    response = { ...verified, ...status };
    await assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_UNAVAILABLE' });
    assert.equal(f.label.textContent, '选择模型');
  }
  response = verified;
  f.state.selection = { name: 'denied', model: { id: 'denied', unavailable: true } };
  await assert.rejects(f.controls.waitForAccess(), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(f.state.selection.name, 'denied');
  f.controls.destroy();
});

test('a device text page waits for explicit interaction before loading model choices', async () => {
  const f = fixture();
  Object.assign(f.state, { devicePage: true, devicePreview: true, draftOnly: true, model: null });
  f.controls.render();
  f.changed();
  await tick();
  assert.equal(f.requests.length, 0);
  assert.equal(f.runtimeCalls.length, 0);
  const opened = f.open();
  await tick();
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve(catalog);
  await opened;
  f.controls.destroy();
});

for (const ownerHistory of [false, true]) test('a settings change can clear a bound model without choosing another' +
    (ownerHistory ? ' on a protected preview' : ' on a device page'), async () => {
  const f = fixture();
  f.state.devicePage = true;
  preview(f, 'deleted');
  if (ownerHistory) Object.assign(f.state, { ownerHistory: true, devicePreview: false, draftOnly: false });
  await tick();
  assert.equal(f.requests.length, 0);
  f.changed(); await tick();
  f.requests[0].resolve({ usable: [], managedCatalogUnavailable: true }); await tick();
  assert.equal(f.label.textContent, 'deleted');
  f.changed(); await tick();
  f.requests[1].resolve(catalog); await tick();
  assert.equal(f.label.textContent, '模型不存在');
  assert.equal(f.controls.modelCatalogState().blocked, true);
  assert.deepEqual(f.choices, []);
  f.controls.destroy();
});

test('settling a device picker before activation waits for the click without an extra catalog read', async () => {
  const choice = deferred(), f = fixture({ runtimeWait: () => choice.promise });
  Object.assign(f.state, { devicePage: true, devicePreview: true, draftOnly: true });
  f.controls.render();
  let settled = false;
  const waiting = f.controls.waitForSelection().then(ok => { settled = true; return ok; });
  await tick();
  assert.equal(settled, false);
  choice.resolve(true);
  assert.equal(await waiting, true);
  assert.equal(f.requests.length, 0);
  assert.equal(f.runtimeCalls.length, 0);
  f.controls.destroy();
});
