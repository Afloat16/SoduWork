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

test('remote skin configuration refreshes this window, clears old CSS and survives reopening', () => {
  const f = fixture();
  f.select('soduwork-signature');
  assert.ok(f.styles.has('--soduwork-pet-blue'));
  f.run("Store.applyServerEvent({type:'config.patch',patch:{character:'box',theme:'vivid',tube:'glass',_lastSkinId:'box-biz',_defaultLogoVersion:1}})");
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
  assert.equal(f.saved()._lastSkinId, 'soduwork-logo');
});

test('appearance and pet pickers share seven skins and restore every choice without changing scale', () => {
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
      assert.equal(file, 'components/skin-manager/previews/featured/' + id + '-' + kind + '.png');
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
