'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const TaskSync = require('../core/task-sync.js');

const root = path.resolve(__dirname, '..');
const cfgKey = 'soduwork_work_cfg_v5';
const sources = ['core/store-lifecycle.js', 'core/store.js', 'core/skin-registry.js',
  'components/skin-manager/skin-model.js'].map(file => fs.readFileSync(path.join(root, file), 'utf8'));

function fixture(saved, api = {}) {
  const values = new Map(saved ? [[cfgKey, JSON.stringify(saved)]] : []);
  const attributes = {}, styles = new Map(), events = [], syncs = [];
  let broadcasts = 0;
  const context = {
    TaskSync, SoduWorkAPI: { ...api, syncConfig: async cfg => { syncs.push(cfg); return true; } },
    console, localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    },
    document: { getElementById: () => null, querySelectorAll: () => [],
      documentElement: { setAttribute: (key, value) => { attributes[key] = value; },
        style: { setProperty: (key, value) => styles.set(key, value), removeProperty: key => styles.delete(key) } } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    WinSync: { pushCfg() { broadcasts++; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    dispatchEvent: event => events.push(event),
  };
  context.window = context;
  vm.createContext(context);
  sources.forEach(source => vm.runInContext(source, context));
  const run = source => vm.runInContext(source, context);
  return { run, values, attributes, styles, events, syncs,
    Store: run('Store'), apply: () => run('applyTheme()'),
    select: id => run('applySkin(' + JSON.stringify(id) + ')'),
    saved: () => JSON.parse(values.get(cfgKey)), broadcasts: () => broadcasts };
}

function companionFixture(saved, api) {
  const f = fixture(saved, api);
  f.run(fs.readFileSync(path.join(root, 'components/pet/companion-registry.js'), 'utf8'));
  f.run(fs.readFileSync(path.join(root, 'components/pet/companion-behavior.js'), 'utf8'));
  f.run(`
    window.effects = [];
    window.updatePet = () => effects.push('update');
    window.applyPetVisible = () => effects.push('visibility');
    window.CompanionHost = {sync: () => effects.push('host')};
    window.refreshCompanionSettings = () => effects.push('settings');
  `);
  return { ...f, pet: () => f.run('CompanionRegistry.current(cfg).id'),
    preferences: () => ({ ...f.run('CompanionBehavior.preferences(cfg)') }),
    configure: patch => f.run('applyCompanionBehavior(' + JSON.stringify(patch) + ')'),
    choose: id => f.run('applyPetStyle(' + JSON.stringify(id) + ')') };
}

const behaviorDefaults = { enabled: true, follow: 'gaze', click: true, idle: true, idleMinutes: 5 };
const adjustedBehavior = { enabled: true, follow: 'fixed', click: false, idle: true, idleMinutes: 10 };

function attachWindowBridge(f) {
  f.run(`
    window.addEventListener = (name, fn) => { if (name === 'storage') window.storageChanged = fn; };
    window.soduWorkAPI = {onBroadcast(fn) {window.receive = fn;}};
  `);
  f.run(fs.readFileSync(path.join(root, 'core/win-bridge.js'), 'utf8'));
}

test('the visible pet follows the latest local choice if IPC arrives early, fails or is missed', () => {
  const f = companionFixture({ petVisible: true, petStyleId: 'box-biz' });
  attachWindowBridge(f);
  f.run(`
    const overlay = { dataset: {}, classList: { add() {}, remove() {} } };
    document.getElementById = id => id === 'pet' ? overlay : null;
    CompanionHost.sync = () => {
      const item = CompanionRegistry.current(cfg);
      overlay.dataset.companionId = item.id;
      CompanionHost.activeId = item.renderer === 'static' ? null : item.id;
      effects.push('host');
    };
    receive('cfg');
    effects.length = 0;
  `);
  const notify = () => f.run(`window.storageChanged?.({ key: '${cfgKey}', storageArea: localStorage,
    newValue: '{"petStyleId":"red-panda"}' })`);
  for (const id of ['office-hamster', 'box-biz']) {
    f.values.set(cfgKey, JSON.stringify({ petStyleId: id, petVisible: false, remind: 'off' }));
    notify();
    assert.equal(f.pet(), id);
    assert.equal(f.run('overlay.dataset.companionId'), id);
    assert.equal(f.Store._cfg.petVisible, true);
    assert.equal(f.Store._cfg.remind, 'light');
    assert.deepEqual(Array.from(f.run('effects.splice(0)')), ['visibility', 'update', 'host', 'settings']);
    notify();
    assert.equal(f.run('effects.length'), 0);
  }
  f.values.set(cfgKey, JSON.stringify({ ...f.Store._cfg, petStyleId: 'office-hamster' }));
  f.run("window.SoduWorkI18n = { setLocale() { throw Error('interrupted'); } }");
  assert.throws(() => f.run("receive('cfg')"), /interrupted/);
  assert.equal(f.pet(), 'office-hamster');
  assert.equal(f.run('overlay.dataset.companionId'), 'box-biz');
  notify();
  assert.equal(f.run('CompanionHost.activeId'), 'office-hamster');
  assert.equal(f.Store._cfgRevision, 0);
  assert.equal(f.values.has(cfgKey + '_sync_pending'), false);
  assert.equal(f.syncs.length, 0);
});

test('companion defaults remain implicit and only the five behavior preferences survive a restart', () => {
  const f = companionFixture();
  assert.deepEqual(f.preferences(), behaviorDefaults);
  f.configure({ enabled: true });
  assert.equal(f.broadcasts(), 0);
  assert.equal(f.values.has(cfgKey), false);
  f.run('effects.length = 0');
  f.configure({ follow: 'fixed', click: false, idleMinutes: 10, sleeping: true, x: 34 });
  assert.deepEqual(f.saved().petBehavior, adjustedBehavior);
  assert.deepEqual(Array.from(f.run('effects')), ['host', 'settings']);
  assert.equal(f.broadcasts(), 1);
  f.configure({ idleMinutes: 10 });
  assert.equal(f.broadcasts(), 1, 'reselecting the same duration does not queue a write');
  f.configure({ enabled: false });
  const restart = companionFixture(f.saved());
  restart.apply();
  assert.deepEqual(restart.preferences(), { ...adjustedBehavior, enabled: false });
  assert.equal(restart.broadcasts(), 0);
  restart.configure({ enabled: true });
  assert.deepEqual(restart.saved().petBehavior, adjustedBehavior);
});

test('theme, companion and behavior edits preserve one another and the desktop visibility setting', () => {
  const f = companionFixture({ petVisible: false, petStyleId: 'office-hamster', hubX: 450, hubY: 680 });
  f.configure(adjustedBehavior);
  f.select('jade-orb');
  f.choose('tianqing');
  assert.deepEqual(f.saved().petBehavior, adjustedBehavior);
  assert.equal(f.run('currentSkinId()'), 'jade-orb');
  assert.equal(f.pet(), 'tianqing');
  assert.equal(f.saved().petVisible, false);
  const before = f.saved();
  f.configure({ idle: false });
  assert.deepEqual(f.saved(), { ...before, petBehavior: { ...adjustedBehavior, idle: false } });
  f.choose('box-biz');
  f.select('bear-ruby');
  const restart = companionFixture(f.saved());
  restart.apply();
  assert.equal(restart.pet(), 'box-biz');
  assert.equal(restart.run('currentSkinId()'), 'bear-ruby');
  assert.deepEqual(restart.preferences(), { ...adjustedBehavior, idle: false });
  assert.equal(restart.broadcasts(), 0);
});

test('Hub restore and a live behavior-only patch refresh the preview and desktop without queuing a write', async () => {
  const f = companionFixture({ petStyleId: 'red-panda' }, {
    getConfig: async () => ({ petBehavior: adjustedBehavior })
  });
  f.Store._loadConfig(0);
  await f.Store._configPromise;
  assert.deepEqual(f.preferences(), adjustedBehavior);
  assert.ok(f.events.some(event => event.type === 'soduwork-config-hydrated' && event.detail.configChanged));
  assert.equal(f.broadcasts(), 0);
  const next = { ...adjustedBehavior, idleMinutes: 30 };
  f.Store.applyServerEvent({ type: 'config.patch', patch: { petBehavior: next } });
  assert.deepEqual(f.preferences(), next);
  assert.deepEqual(f.saved().petBehavior, next);
  assert.equal(f.pet(), 'red-panda');
  assert.deepEqual(new Set(f.run('effects')), new Set(['settings', 'host', 'update', 'visibility']));
  assert.equal(f.values.has(cfgKey + '_sync_pending'), false);
  assert.equal(f.syncs.length, 0);
});

test('a slow Hub GET cannot roll back a local interaction edit or sync the old preferences', async () => {
  let respond;
  const response = new Promise(resolve => { respond = resolve; });
  const f = companionFixture({ petStyleId: 'tianqing', petBehavior: behaviorDefaults }, {
    getConfig: () => response, taskStorageKey: () => 'test-device'
  });
  f.Store._loadConfig(0);
  const pending = f.Store._configPromise;
  await Promise.resolve();
  f.configure(adjustedBehavior);
  respond({ petBehavior: behaviorDefaults });
  await pending;
  assert.deepEqual(f.preferences(), adjustedBehavior);
  assert.deepEqual(f.saved().petBehavior, adjustedBehavior);
  assert.equal(f.syncs.length, 1);
  assert.deepEqual({ ...f.syncs[0].petBehavior }, adjustedBehavior);
  assert.equal(f.syncs[0].petStyleId, 'tianqing');
});

test('a second window keeps newer behavior through a delayed Hub GET, with or without WinSync delivery', async () => {
  for (const notified of [true, false]) {
    const f = companionFixture({ petStyleId: 'office-hamster', petBehavior: behaviorDefaults }, {
      getConfig: async () => ({ petBehavior: behaviorDefaults, fontScale: 'large' })
    });
    attachWindowBridge(f);
    f.Store._loadConfig(0);
    f.values.set(cfgKey, JSON.stringify({ ...f.saved(), petBehavior: adjustedBehavior }));
    if (notified) {
      f.run("receive('cfg')");
      assert.deepEqual(f.preferences(), adjustedBehavior);
      assert.deepEqual(new Set(f.run('effects')), new Set(['settings', 'host', 'update', 'visibility']));
    }
    await f.Store._configPromise;
    assert.deepEqual(f.preferences(), adjustedBehavior);
    assert.deepEqual(f.saved().petBehavior, adjustedBehavior);
    assert.equal(f.saved().fontScale, 'large');
    assert.equal(f.pet(), 'office-hamster');
    assert.equal(f.syncs.length, 0);
  }
});

test('before WinSync arrives each picker preserves newer choices made on the other surfaces', () => {
  for (const edit of [f => f.select('diamond-ice'), f => f.choose('tianqing')]) {
    const f = companionFixture({ petStyleId: 'office-hamster', petBehavior: behaviorDefaults });
    f.values.set(cfgKey, JSON.stringify({ ...f.saved(), petBehavior: adjustedBehavior }));
    edit(f);
    assert.deepEqual(f.saved().petBehavior, adjustedBehavior);
    assert.deepEqual(f.preferences(), adjustedBehavior);
  }
  const f = companionFixture({ petStyleId: 'red-panda', petVisible: false });
  const latest = { ...f.Store.cfg, petStyleId: 'silver-boy', petVisible: true,
    _lastSkinId: 'jade-orb', character: 'flatball', theme: 'jade' };
  f.values.set(cfgKey, JSON.stringify(latest));
  f.configure(adjustedBehavior);
  assert.deepEqual(f.saved(), { ...latest, petBehavior: adjustedBehavior });
});

test('a pending WinSync delivery cannot erase independent interactions when only the nap switch changes', () => {
  const f = companionFixture({ petStyleId: 'office-hamster' });
  f.values.set(cfgKey, JSON.stringify({ ...f.saved(), petBehavior: adjustedBehavior }));
  f.configure({ idle: false });
  assert.deepEqual(f.saved().petBehavior, { ...adjustedBehavior, idle: false });
  assert.deepEqual(f.preferences(), { ...adjustedBehavior, idle: false });
});

test('choosing an already saved option in a stale window refreshes its behavior without another write', () => {
  const f = companionFixture({ petStyleId: 'office-hamster', petBehavior: behaviorDefaults });
  const newer = { ...f.saved(), petBehavior: adjustedBehavior };
  f.values.set(cfgKey, JSON.stringify(newer));
  f.configure({ follow: 'fixed' });
  assert.deepEqual(f.preferences(), adjustedBehavior);
  assert.deepEqual(f.saved(), newer);
  assert.equal(f.broadcasts(), 0);
  assert.equal(f.Store._cfgRevision, 0);
  assert.deepEqual(Array.from(f.run('effects')), ['host', 'settings']);
});

test('merging personal theme conflicts preserves newer companion choices still awaiting WinSync', () => {
  const f = companionFixture({ petStyleId: 'office-hamster', petBehavior: behaviorDefaults });
  f.values.set(cfgKey, JSON.stringify({ ...f.saved(), petStyleId: 'red-panda', petBehavior: adjustedBehavior }));
  f.Store._mergeConfigPatch({ _lastSkinId: 'box-biz', character: 'box', theme: 'vivid' });
  assert.equal(f.run('currentSkinId()'), 'box-biz');
  assert.deepEqual(new Set(f.run('effects')), new Set(['settings', 'host', 'update', 'visibility']));
  assert.equal(f.saved().petStyleId, 'red-panda');
  assert.equal(f.pet(), 'red-panda');
  assert.deepEqual(f.saved().petBehavior, adjustedBehavior);
  assert.deepEqual(f.preferences(), adjustedBehavior);
});

test('a live interaction patch wins for its own field while keeping newer theme, visibility and companion', () => {
  const f = companionFixture({ petStyleId: 'office-hamster', petVisible: false, petBehavior: behaviorDefaults });
  const newer = { ...f.Store.cfg, _lastSkinId: 'jade-orb', character: 'flatball', theme: 'jade',
    petStyleId: 'silver-boy', petVisible: true, petBehavior: adjustedBehavior };
  f.values.set(cfgKey, JSON.stringify(newer));
  const remote = { ...adjustedBehavior, idleMinutes: 30 };
  f.Store.applyServerEvent({ type: 'config.patch', patch: { petBehavior: remote } });
  assert.equal(f.run('currentSkinId()'), 'jade-orb');
  assert.equal(f.attributes['data-theme'], 'jade');
  assert.deepEqual(new Set(f.run('effects')), new Set(['settings', 'host', 'update', 'visibility']));
  assert.equal(f.pet(), 'silver-boy');
  assert.deepEqual(f.preferences(), remote);
  assert.deepEqual(f.saved(), { ...newer, petBehavior: remote });
});

test('themes keep their original palette and only eligible companions migrate from old themes', () => {
  for (const skin of fixture().run('SkinRegistry.getSelectableSkins()')) {
    const expected = ['box-biz', 'soduwork-signature'].includes(skin.id) ? skin.id : 'soduwork-logo';
    const f = companionFixture({_lastSkinId: skin.id, theme: skin.palette, character: skin.character,
      petVisible: false, hubX: 230, hubY: 506});
    f.apply();
    assert.equal(f.run('currentSkinId()'), skin.id);
    assert.equal(f.pet(), expected);
    assert.equal(f.broadcasts(), 0);
    const theme = skin.id === 'jade-orb' ? 'box-biz' : 'jade-orb';
    f.select(theme);
    assert.equal(f.saved().petStyleId, expected);
    assert.equal(f.saved()._lastSkinId, theme);
    const untouched = {...f.saved(), petStyleId: 'red-panda'};
    assert.equal(f.choose('removed-companion'), false);
    assert.equal(f.pet(), expected);
    assert.equal(f.choose('red-panda'), true);
    assert.deepEqual(f.saved(), untouched);
    assert.equal(f.broadcasts(), 2);
    const restart = companionFixture(f.saved());
    restart.apply();
    assert.equal(restart.pet(), 'red-panda');
    assert.equal(restart.run('currentSkinId()'), theme);
    assert.equal(restart.broadcasts(), 0);
  }
});

test('the new boxes share the same transparent art on the desktop and in the picker, independently of theme', () => {
  for (const id of ['mint-mailbox', 'moonlight-box']) {
    const f = companionFixture({ _lastSkinId: 'bear-ruby', petVisible: true, petBehavior: adjustedBehavior });
    assert.equal(f.choose(id), true);
    const item = f.run('CompanionRegistry.current(cfg)');
    assert.equal(item.id, id);
    assert.equal(item.renderer, 'static');
    assert.equal(item.capabilities.gaze, 'none');
    assert.equal(item.capabilities.speech, false);
    assert.equal(item.portrait, 'assets/pet-skins/companions/' + id + '.png');
    const png = fs.readFileSync(path.join(root, item.portrait));
    assert.equal(png[25], 6, 'RGBA cutout');
    assert.ok(png.readUInt32BE(16) >= 216, 'at least 3x at desktop size');
    f.run(fs.readFileSync(path.join(root, 'components/pet/characters.js'), 'utf8'));
    f.run("const svg = {}; document.getElementById = id => id === 'petSvg' ? svg : null; renderPetSVG()");
    assert.ok(f.run('svg.innerHTML').includes('href="' + item.portrait + '"'));
    assert.equal(f.run('currentSkinId()'), 'bear-ruby');
    f.select('diamond-ice');
    const restored = companionFixture(f.saved());
    restored.apply();
    assert.equal(restored.pet(), id);
    assert.equal(restored.run('currentSkinId()'), 'diamond-ice');
    assert.deepEqual(restored.preferences(), adjustedBehavior);
  }
});

test('the overlay keeps the selected portrait while an animated companion is suspended', () => {
  const f = companionFixture({ petVisible: true, petStyleId: 'soduwork-logo' });
  f.run(fs.readFileSync(path.join(root, 'components/pet/characters.js'), 'utf8'));
  f.run("const svg = {}; document.getElementById = id => id === 'petSvg' ? svg : null");
  for (const item of f.run('CompanionRegistry.list()').filter(item => item.renderer !== 'static')) {
    assert.equal(f.choose(item.id), true);
    f.run('renderPetSVG()');
    const html = f.run('svg.innerHTML');
    assert.ok(html.includes('href="' + item.portrait + '"'), item.id);
    assert.doesNotMatch(html, /soduwork-shell|icon\.png/);
  }
  f.choose('soduwork-logo');
  f.run('renderPetSVG()');
  assert.match(f.run('svg.innerHTML'), /soduwork-logo-art/);
});

test('all twelve animated companions can be chosen and restored independently of the theme', () => {
  const catalog = companionFixture().run('CompanionRegistry.list()');
  const animals = ['soduwork-signature', 'red-panda', 'basketball-chick', 'office-hamster'];
  const assistants = ['tianqing', 'yaochuan', 'silver-boy', 'silver-girl'];
  const pixels = ['pixel-courier', 'pixel-coder', 'pixel-bot', 'pixel-fox'];
  const ids = group => Array.from(catalog.filter(item => item.group === group), item => item.id);
  assert.deepEqual(ids('still'), ['soduwork-logo', 'box-biz', 'mint-mailbox', 'moonlight-box']);
  assert.deepEqual(ids('animal'), animals);
  assert.deepEqual(ids('assistant'), assistants);
  assert.deepEqual(ids('pixel'), pixels);
  assert.equal(catalog.length, 16);
  for (const id of [...animals, ...assistants, ...pixels]) {
    const choice = catalog.find(item => item.id === id);
    assert.equal(choice.renderer, pixels.includes(id) ? 'pixel' : 'three');
    assert.equal(choice.capabilities.gaze, 'eyes');
    assert.equal(choice.capabilities.speech, true);
    const f = companionFixture({ petStyleId: 'soduwork-logo', petVisible: true, petBehavior: adjustedBehavior });
    f.select('jade-orb');
    const before = f.saved();
    assert.equal(f.choose(id), true);
    assert.deepEqual(f.saved(), { ...before, petStyleId: id });
    f.select('bear-ruby');
    const restart = companionFixture(f.saved());
    restart.apply();
    assert.equal(restart.pet(), id);
    assert.equal(restart.run('currentSkinId()'), 'bear-ruby');
    assert.deepEqual(restart.preferences(), adjustedBehavior);
    assert.equal(restart.broadcasts(), 0);
  }
});

test('retired companion IDs resolve for display without rewriting saved preferences or allowing reselection', () => {
  const retired = {
    'bear-vivid': 'soduwork-logo', 'diamond-ice': 'soduwork-logo',
    'bear-ruby': 'soduwork-logo', 'jade-orb': 'soduwork-logo',
    penguin: 'soduwork-signature', 'floating-boy': 'yaochuan', 'floating-girl': 'tianqing',
    fairy: 'tianqing', robot: 'yaochuan', headset: 'tianqing', 'space-bot': 'yaochuan'
  };
  for (const [id, replacement] of Object.entries(retired)) {
    const f = companionFixture({ petStyleId: id, petVisible: false, petBehavior: adjustedBehavior });
    f.apply();
    const registry = f.run('CompanionRegistry');
    assert.equal(f.pet(), replacement);
    assert.equal(f.saved().petStyleId, id);
    assert.equal(registry.get(id), null);
    assert.equal(registry.list().some(item => item.id === id), false);
    assert.equal(f.choose(id), false);
    assert.equal(f.broadcasts(), 0);
    assert.equal(f.syncs.length, 0);
    assert.equal(f.values.has(cfgKey + '_sync_pending'), false);
    f.select('jade-orb');
    assert.equal(f.saved().petStyleId, id, 'an unrelated edit preserves the original ID');
    assert.equal(f.choose(replacement), true);
    assert.equal(f.saved().petStyleId, replacement, 'explicitly picking the replacement updates the preference');
    assert.equal(f.choose(id), false);
    assert.equal(f.saved().petStyleId, replacement);
  }
});

test('a remote skin cannot restore a retired ID to the companion picker', async () => {
  const f = companionFixture({ petStyleId: 'silver-girl' });
  const result = await f.run(`window.fetch = async () => ({ok:true,json:async () => ({skins:[
    {id:'penguin',name:'Retired',character:'penguin'},
    {id:'custom-fox',name:'Fox',character:'fox'}
  ]})}); SkinRegistry.loadRemote('fixture')`);
  const registry = f.run('CompanionRegistry');
  assert.equal(result.ok, true);
  assert.equal(registry.get('penguin'), null, 'remote entries cannot reintroduce retired options');
  assert.equal(f.choose('penguin'), false);
  assert.equal(f.choose('custom-fox'), true, 'an unrelated remote companion remains available');
  assert.equal(f.pet(), 'custom-fox');
  f.Store.applyServerEvent({ type: 'config.patch', patch: { petStyleId: 'floating-girl' } });
  assert.equal(f.saved().petStyleId, 'floating-girl');
  assert.equal(f.pet(), 'tianqing');
});

test('new full-body choices persist by ID across restarts, live updates and theme changes', () => {
  const f = companionFixture({ petStyleId: 'silver-boy', petBehavior: adjustedBehavior, petVisible: true });
  f.select('jade-orb');
  const initial = f.saved();
  assert.equal(f.choose('basketball-chick'), true);
  assert.deepEqual(f.saved(), { ...initial, petStyleId: 'basketball-chick' });
  const restored = companionFixture(f.saved());
  restored.apply();
  assert.equal(restored.pet(), 'basketball-chick');
  assert.equal(restored.broadcasts(), 0, 'restart must not announce an edit');
  restored.Store.applyServerEvent({ type: 'config.patch', patch: { petStyleId: 'yaochuan' } });
  assert.equal(restored.pet(), 'yaochuan');
  assert.equal(restored.broadcasts(), 1, 'notify sibling windows once for the new selection');
  assert.equal(restored.syncs.length, 0, 'a Hub update is not uploaded back to the Hub');
  assert.equal(restored.values.has(cfgKey + '_sync_pending'), false);
  restored.select('box-biz');
  const next = companionFixture(restored.saved());
  next.apply();
  assert.equal(next.pet(), 'yaochuan');
  assert.equal(next.run('currentSkinId()'), 'box-biz');
  assert.equal(next.saved().petVisible, true);
  assert.deepEqual(next.preferences(), adjustedBehavior);
});

test('a legacy Hub theme without a companion pins the logo locally without overwriting the palette', async () => {
  const f = companionFixture(null, {getConfig: async () => ({character: 'bear', theme: 'ruby'})});
  f.apply();
  assert.equal(f.pet(), 'soduwork-logo');
  assert.equal(f.broadcasts(), 0);
  f.Store._loadConfig(0);
  await f.Store._configPromise;
  assert.equal(f.saved().petStyleId, 'soduwork-logo');
  assert.equal(f.run('currentSkinId()'), 'bear-ruby');
  assert.equal(f.broadcasts(), 0);
  f.select('box-biz');
  assert.equal(f.pet(), 'soduwork-logo');
  f.Store._applyConfigPatch({petStyleId: 'office-hamster', petVisible: true});
  assert.equal(f.pet(), 'office-hamster');
  assert.equal(f.saved()._lastSkinId, 'box-biz');
  assert.equal(f.saved().petVisible, true);
  assert.deepEqual(new Set(f.run('effects')), new Set(['settings', 'host', 'update', 'visibility']));
});

test('a legacy live theme patch cannot override the local choice before the first Hub restore', () => {
  const f = companionFixture({_lastSkinId: 'soduwork-signature'});
  f.Store._applyConfigPatch({_lastSkinId: 'box-biz'});
  assert.deepEqual(f.saved(), {_lastSkinId: 'soduwork-signature'});
  assert.equal(f.run('currentSkinId()'), 'soduwork-signature');
  assert.equal(f.broadcasts(), 0);
});

test('a delayed config response cannot undo a new companion selection in the same window', async () => {
  const f = companionFixture(null, {getConfig: async () => ({petStyleId: 'office-hamster'})});
  f.Store._loadConfig(0);
  f.choose('red-panda');
  await f.Store._configPromise;
  assert.equal(f.saved().petStyleId, 'red-panda');
  assert.equal(f.pet(), 'red-panda');
});

test('a delayed config response or unrelated save in a second window keeps a newer companion', async () => {
  const f = companionFixture({petStyleId: 'office-hamster'}, {
    getConfig: async () => ({petStyleId: 'office-hamster', fontScale: 'large'})
  });
  attachWindowBridge(f);
  f.Store._loadConfig(0);
  f.values.set(cfgKey, JSON.stringify({petStyleId: 'red-panda'}));
  f.run("receive('cfg')");
  assert.equal(f.pet(), 'red-panda');
  assert.deepEqual(new Set(f.run('effects')), new Set(['settings', 'host', 'update', 'visibility']));
  await f.Store._configPromise;
  assert.equal(f.saved().petStyleId, 'red-panda');
  assert.equal(f.saved().fontScale, 'large');
  f.values.set(cfgKey, JSON.stringify({...f.saved(), petStyleId: 'office-hamster'}));
  f.select('diamond-ice');
  assert.equal(f.saved().petStyleId, 'office-hamster');
  assert.equal(f.saved()._lastSkinId, 'diamond-ice');
  const latest = {...f.saved(), _lastSkinId: 'jade-orb', character: 'flatball', theme: 'jade', petVisible: true};
  f.values.set(cfgKey, JSON.stringify(latest));
  f.choose('tianqing');
  assert.deepEqual(f.saved(), {...latest, petStyleId: 'tianqing'});
});

test('fresh installs show the new default without queuing a config write', () => {
  const f = fixture();
  f.apply(); f.apply();
  assert.equal(f.Store.cfg.character, 'soduwork');
  assert.equal(f.run('currentSkinId()'), 'soduwork-logo');
  assert.equal(f.attributes['data-character'], 'soduwork');
  assert.equal(f.attributes['data-skin'], 'box');
  assert.equal(f.values.has(cfgKey), false);
  assert.equal(f.Store._cfgRevision, 0);
  assert.equal(f.broadcasts(), 0);
});

test('only a personal skin choice clears the previous CSS and survives reopening', () => {
  const f = fixture();
  f.select('soduwork-signature');
  assert.ok(f.styles.has('--soduwork-pet-blue'));
  const before = f.saved(), broadcasts = f.broadcasts();
  f.Store.applyServerEvent({type:'command', action:'set-skin', payload:{skinId:'box-biz'}});
  f.Store.applyServerEvent({type:'config.patch', patch:{character:'box', theme:'vivid',
    tube:'glass', _lastSkinId:'box-biz', _defaultLogoVersion:1, remind:'strong'}});
  assert.deepEqual(f.saved(), before);
  assert.equal(f.broadcasts(), broadcasts);
  assert.equal(f.run('currentSkinId()'), 'soduwork-signature');
  assert.ok(f.styles.has('--soduwork-pet-blue'));
  f.select('box-biz');
  assert.equal(f.run('currentSkinId()'), 'box-biz');
  assert.equal(f.attributes['data-character'], 'box');
  assert.equal(f.styles.has('--soduwork-pet-blue'), false);
  const reopened = fixture(f.saved()); reopened.apply();
  assert.equal(reopened.run('currentSkinId()'), 'box-biz');
});

for (const [name, saved] of [
  ['retired red box', {character:'box',theme:'ruby',_lastSkinId:'box-ruby'}],
  ['retired blue orb', {character:'flatball',theme:'azure',_lastSkinId:'flat-azure'}],
  ['retired glass', {character:'bear',theme:'azure',_lastSkinId:'flat-azure-glass'}],
  ['retired bunny', {character:'bunny',_lastSkinId:'bunny-cream'}],
  ['unknown id despite a valid palette', {character:'box',theme:'vivid',_lastSkinId:'removed',_defaultLogoVersion:1}],
  ['unknown character without ID', {character:'flatcube'}],
]) {
  test(name + ' upgrades once and preserves unrelated preferences and tasks', () => {
    const f = fixture({ ...saved, hubX:123, hubY:456, locale:'en-US', petVisible:false, fontScale:1.2 });
    const cfg = f.Store.cfg, tasks = f.Store.tasks;
    tasks.push({ id:'existing-task', title:'Preserved' });
    f.apply();
    assert.equal(f.Store.cfg, cfg);
    assert.equal(f.Store.tasks, tasks);
    assert.equal(tasks[0].title, 'Preserved');
    assert.equal(cfg._lastSkinId, 'soduwork-logo');
    assert.equal(f.run('currentSkinId()'), 'soduwork-logo');
    assert.equal(cfg.hubX, 123);
    assert.equal(cfg.hubY, 456);
    assert.equal(cfg.locale, 'en-US');
    assert.equal(cfg.petVisible, false);
    assert.equal(cfg.fontScale, 1.2);
    assert.equal(f.saved()._lastSkinId, 'soduwork-logo');
    assert.equal(f.broadcasts(), 1);
    f.apply();
    assert.equal(f.broadcasts(), 1);
    const restart = fixture(f.saved());
    restart.apply();
    assert.equal(restart.Store.cfg._lastSkinId, 'soduwork-logo');
    assert.equal(restart.broadcasts(), 0);
  });
}

for (const saved of [
  { character:'bear', theme:'vivid', _lastSkinId:'bear-vivid' },
  { character:'box', theme:'vivid', _lastSkinId:'box-biz' },
  { character:'soduwork', theme:'signature', _lastSkinId:'soduwork-signature' },
  { character:'box', theme:'vivid', tube:'neon', _lastSkinId:'box-biz' },
]) {
  test('preserves selected skin ' + saved._lastSkinId + '/' + (saved.tube || 'glass'), () => {
    const f = fixture(saved);
    f.apply();
    assert.equal(f.Store.cfg._lastSkinId, saved._lastSkinId);
    assert.equal(f.Store.cfg.character, saved.character);
    assert.equal(f.Store.cfg.theme, saved.theme);
    assert.equal(f.broadcasts(), 0);
    assert.equal(f.Store._cfgRevision, 0);
  });
}

test('explicitly selecting a former default persists across restarts', () => {
  for (const id of ['box-biz', 'soduwork-signature']) {
    const f = fixture();
    f.select(id);
    assert.equal(f.Store.cfg._lastSkinId, id);
    assert.equal(f.broadcasts(), 1);
    const restart = fixture(f.saved());
    restart.apply();
    assert.equal(restart.Store.cfg._lastSkinId, id);
    assert.equal(restart.broadcasts(), 0);
    restart.select('soduwork-logo');
    assert.equal(restart.run('currentSkinId()'), 'soduwork-logo');
  }
});

test('a late server default cannot undo an already persisted upgrade', async () => {
  let resolve;
  const response = new Promise(done => { resolve = done; });
  const f = fixture({ character:'box', theme:'ruby', _lastSkinId:'box-ruby' }, { getConfig: () => response });
  f.Store._loadConfig(f.Store._cfgRevision);
  const pending = f.Store._configPromise;
  f.apply();
  resolve({ character:'box', _lastSkinId:'box-ruby' });
  await pending;
  assert.equal(f.Store.cfg._lastSkinId, 'soduwork-logo');
  assert.equal(f.syncs.at(-1)._lastSkinId, 'soduwork-logo');
});

test('a fresh default accepts a delayed Hub selection and repairs retired IDs only', async () => {
  for (const [saved, id, writes] of [
    [{character:'box',theme:'vivid',_lastSkinId:'box-biz'}, 'box-biz', 0],
    [{character:'bear',theme:'ruby'}, 'bear-ruby', 1],
    [{character:'bear',theme:'azure',_lastSkinId:'flat-azure-glass'}, 'soduwork-logo', 1],
  ]) {
    const f = fixture(null, { getConfig: async () => saved });
    f.apply();
    f.Store._loadConfig(f.Store._cfgRevision);
    await f.Store._configPromise;
    f.apply();
    assert.equal(f.run('currentSkinId()'), id);
    assert.equal(f.saved()._lastSkinId, id);
    assert.equal(f.broadcasts(), writes);
  }
});

test('restore a pre-ID choice or repair stale colors from an explicit ID', () => {
  for (const [saved, id] of [
    [{character:'box'}, 'box-biz'],
    [{character:'soduwork',theme:'signature'}, 'soduwork-signature'],
    [{_lastSkinId:'jade-orb'}, 'jade-orb'],
    [{_lastSkinId:'diamond-ice', character:'bear',theme:'ruby'}, 'diamond-ice'],
    [{_lastSkinId:'soduwork-logo', character:'bear',theme:'ruby'}, 'soduwork-logo'],
  ]) {
    const f = fixture(saved);
    f.apply(); f.apply();
    const skin = f.run('SkinRegistry.getSkin(' + JSON.stringify(id) + ')');
    assert.equal(f.saved()._lastSkinId, id);
    assert.equal(f.attributes['data-character'], skin.character);
    assert.equal(f.attributes['data-theme'], skin.palette);
    assert.equal(f.attributes['data-skin'], skin.material);
    assert.equal(f.broadcasts(), 1);
  }
});

test('a pre-ID choice preserves its separate tube preference', () => {
  const f = fixture({character:'box',theme:'vivid',tube:'neon'});
  f.apply();
  assert.equal(f.saved()._lastSkinId, 'box-biz');
  assert.equal(f.saved().tube, 'neon');
});

test('switches silently and resolves loaded extensions through the same picker catalog', async () => {
  const f = fixture({ character:'fox', theme:'night', _lastSkinId:'custom-fox' });
  await f.run(`window.fetch = async () => ({ok:true,json:async () => ({skins:[
    {id:'custom-fox',name:'Fox',character:'fox',palette:'night',tube:'glass'}
  ]})}); SkinRegistry.loadRemote('fixture')`);
  f.apply();
  assert.equal(f.run('currentSkinId()'), 'custom-fox');
  assert.equal(f.broadcasts(), 0);
  f.run('window.notices=[];window.petSay=value=>notices.push(value)');
  f.select('bear-ruby');
  assert.equal(f.run('notices.length'), 0);
  assert.equal(f.saved()._lastSkinId, 'bear-ruby');
  f.run("Store.applyServerEvent({type:'config.patch',patch:{_lastSkinId:'retired'}})");
  assert.equal(f.saved()._lastSkinId, 'bear-ruby');
  f.select('custom-fox');
  assert.equal(f.saved()._lastSkinId, 'custom-fox');
});

test('the theme picker restores all seven skins without changing scale', () => {
  const f = fixture({fontScale:'small', uiScale:'large'});
  const ids = ['soduwork-logo','bear-vivid','box-biz','diamond-ice','bear-ruby','jade-orb','soduwork-signature'];
  assert.deepEqual(Array.from(f.run('SkinRegistry.getSelectableSkins()'), s => s.id), ids);
  for (const id of ids) {
    f.select(id);
    const restart = fixture(f.saved());
    restart.apply();
    assert.equal(restart.run('currentSkinId()'), id);
    assert.equal(restart.Store.cfg.fontScale, 'small');
    assert.equal(restart.Store.cfg.uiScale, 'large');
    assert.equal(restart.broadcasts(), 0);
  }
});

test('retired enlarged choice migrates once, preserving explicit text and window scale', () => {
  for (const id of [undefined,'soduwork-logo']) {
    const old = fixture({character:'soduwork',theme:'enlarged',_lastSkinId:id});
    old.apply();
    assert.equal(old.saved().fontScale, 'large');
    assert.equal(old.saved()._lastSkinId, 'soduwork-logo');
  }
  for (const fontScale of [undefined, 'small', 'medium', 'large']) {
    const f = fixture({character:'soduwork', theme:'enlarged', _lastSkinId:'soduwork-enlarged', fontScale, uiScale:'small'});
    f.apply(); f.apply();
    assert.equal(f.saved()._lastSkinId, 'soduwork-logo');
    assert.equal(f.saved().fontScale, fontScale || 'large');
    assert.equal(f.saved().uiScale, 'small');
    assert.equal(f.broadcasts(), 1);
    f.select('jade-orb');
    assert.equal(f.saved().fontScale, fontScale || 'large');
  }
});

test('each featured skin has separate banner and thumbnail art, with transparent cutouts for static pets', () => {
  const f = fixture();
  f.run(fs.readFileSync(path.join(root, 'components/skin-manager/skin-art.js'), 'utf8'));
  const source = f.run('SkinArt.source');
  for (const {id} of f.run('SkinRegistry.getSelectableSkins()')) {
    for (const kind of ['hero', 'card', 'pet']) {
      const file = source(id, kind);
      if (kind === 'pet' && ['soduwork-logo', 'soduwork-signature'].includes(id)) {
        assert.equal(file, '');
        continue;
      }
      const suffix = '-' + kind;
      assert.equal(file, 'components/skin-manager/previews/featured/' + id + suffix + '.png');
      const png = fs.readFileSync(path.join(root, file));
      assert.equal(png.toString('ascii', 1, 4), 'PNG', file);
      if (kind === 'pet') assert.equal(png[25], 6, file + ' needs RGBA');
      if (kind === 'hero') assert.ok(png.readUInt32BE(16) >= 1280, file);
    }
  }
  assert.equal(source('../remote', 'card'), '');
  assert.equal(source('diamond-ice', '../other'), '');
  assert.equal(source('box-ruby', 'pet'), '');
});
