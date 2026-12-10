'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');
const {createHarness} = require('./native-composer-harness.cjs');

const plugins = ['a','b','c','d'].map(id => ({
  pluginId:'desktop:fixture-pc:hash:local:' + id, clientId:'source-pc',
  name:'Tool ' + id, personal:true, installed:true, enabled:true, entrypoints:{conversation:true},
}));
function respond(method) {
  if (method === 'plugins') return {items:plugins};
  if (method === 'send') return {ok:true,taskId:'fixture-selected-abilities'};
}
async function select(f, group, id, before) {
  const root = f.doc.querySelector('.nbox');
  const catalog = f.w.SoduWorkComposerCatalog.mount(root,group,() => true,() => {});
  const selector = '[data-catalog-id="' + id + '"]';
  await f.until(() => root.querySelector(selector));
  const button = root.querySelector(selector);
  assert.equal(button.getAttribute('aria-pressed'),String(before));
  assert.equal(button.disabled,false);
  button.click();
  await f.until(() => !catalog.valid());
}

test('global skills have no chat controls, while selected plugins survive old drafts and reach the turn', async t => {
  const f = await createHarness(t,{respond});
  assert.equal(f.w.ComposeSkills,undefined);
  assert.equal(f.w.SoduWorkComposerCatalog.mount(f.doc.querySelector('.nbox'),'skill',() => true,() => {}),null);
  assert.equal(f.calls.some(call => call.method === 'skills'),false);
  await select(f,'plugin',plugins[0].pluginId,false);
  await select(f,'plugin',plugins[1].pluginId,false);
  await select(f,'plugin',plugins[0].pluginId,true);
  await f.w.SoduWorkMobileDrafts.flush();
  const store = f.w.SoduWorkMobileDraftStore.create(), owner = 'fixture:owner:device';
  const saved = await store.read(owner,'new');
  assert.equal('skills' in saved.value,false);
  await store.write(owner,'new',{...saved.value,skills:['reporting']},saved.revision);
  const storage = f.storage();
  await f.close();
  const next = await createHarness(t,{respond,indexedDB:f.indexedDB,storage});
  const actions = next.w.SoduWorkMobileComposerActions;
  await next.until(() => actions.chosenPlugins().length === 1);
  assert.equal(next.doc.querySelector('.cp-skill-tag'),null);
  assert.equal(actions.toggleSkill,undefined);
  assert.equal(actions.chosenPlugins()[0].pluginId,plugins[1].pluginId);
  await select(next,'plugin',plugins[0].pluginId,false);
  await next.command({action:'edit',edit:1,text:'$reporting Run report',start:10,end:10});
  await next.command({action:'click',id:next.latest().toolbar.find(item => item.slot === 'send').id});
  await next.until(() => next.calls.some(call => call.method === 'send'));
  const turns = next.calls.filter(call => call.method === 'send');
  assert.equal(turns.length,1);
  assert.equal('skills' in turns[0].args,false);
  assert.deepEqual(turns[0].args.plugins.map(item => item.pluginId).sort(),plugins.slice(0,2).map(item => item.pluginId));
  assert.equal(turns[0].args.text,'$reporting Run report');
});

test('additions beyond the PC plugin limit stay disabled, and selected rows can be removed', async t => {
  const f = await createHarness(t,{respond});
  for (const item of plugins.slice(0,3)) await select(f,'plugin',item.pluginId,false);
  const root = f.doc.querySelector('.nbox');
  const panel = f.w.SoduWorkComposerCatalog.mount(root,'plugin',() => true,() => {});
  await f.until(() => root.querySelector('[data-catalog-id="' + plugins[3].pluginId + '"]')?.disabled);
  assert.equal(root.querySelector('[data-catalog-id="' + plugins[1].pluginId + '"]').disabled,false);
  panel.close();
});

function mockPluginAPI(w,items) {
  w.soduWorkAPI = {pluginCatalog:async () => ({items:await items()})};
  w.ChatPluginMention = {normalizeCatalog:value => value.items,availability:() => ({available:true})};
  w.ChatPluginMentionModel = {displayText:(row,key) => row[key]};
}
test('plugin search finds unloaded pages by label or ID and uses a local fallback for unsupported artwork', async t => {
  const dom = new JSDOM('<main></main>',{runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.querySelector('main');
  w.SoduWorkPluginIcon = require('../assets/shared-conversation/pc/core/plugin-icon.js');
  w.SoduWorkMobileComposerActions = {chosenPlugins:() => [],selectionConflict:() => ''};
  mockPluginAPI(w,() => Array.from({length:32},(_,n) =>
    ({pluginId:'plugin-'+n,name:'工作方法 '+n,installed:true,icon:'invalid-icon'})));
  w.eval(fs.readFileSync(path.join(__dirname,'../shared-conversation/composer-catalog.js'),'utf8'));
  const panel = w.SoduWorkComposerCatalog.mount(root,'plugin',() => true,() => {});
  await new Promise(resolve => setImmediate(resolve));
  const items = () => root.querySelectorAll('[data-catalog-id]');
  assert.equal(items().length,30);
  const search = root.querySelector('input');
  for (const query of ['plugin-31','工作方法 31']) {
    search.value = query;
    search.dispatchEvent(new w.Event('input'));
    assert.equal(items().length,1);
    assert.equal(items()[0].dataset.catalogId,'plugin-31');
    assert.equal(items()[0].querySelector('img'),null);
  }
  panel.close();
});

test('reopening reuses visible rows, rechecks selection before acting, and isolates the next target', async t => {
  const dom = new JSDOM('<main></main>',{runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.querySelector('main');
  let selected = [], toggled = [], pending;
  const available = ['design','write'].map(name => ({name,pluginId:name,installed:true}));
  mockPluginAPI(w,() => new Promise(resolve => { pending = resolve; }));
  w.SoduWorkMobileComposerActions = {
    chosenPlugins:() => selected.map(pluginId => ({pluginId})),selectionConflict:() => '',
    togglePlugin:async name => { toggled.push(name); return true; },
  };
  w.eval(fs.readFileSync(path.join(__dirname,'../shared-conversation/composer-catalog.js'),'utf8'));
  const open = (scope = 'pc-A') => w.SoduWorkComposerCatalog.mount(root,'plugin',() => true,() => {},scope);
  const rows = () => root.querySelectorAll('[data-catalog-id]');
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const first = open(); pending(available); await tick(); first.close();
  selected = ['design'];
  const second = open();
  assert.equal(rows().length,2);
  assert.equal(rows()[0].getAttribute('aria-pressed'),'true');
  const unchanged = rows()[0];
  rows()[1].click();
  assert.deepEqual(toggled,[]);
  pending([available[0]]); await tick();
  assert.equal(rows().length,1);
  assert.equal(rows()[0],unchanged);
  assert.deepEqual(toggled,[]);
  assert.equal(second.valid(),true);
  second.close();
  const other = open('pc-B');
  assert.equal(rows().length,0);
  pending(available); await tick(); other.close();
  w.dispatchEvent(new w.Event('soduwork-plugin-policy'));
  const revoked = open('pc-B');
  assert.equal(rows().length,0);
  pending([]); await tick(); revoked.close();
});

test('restored work rows keep their identity and a removed requirement cannot open from a stale list', async t => {
  const dom = new JSDOM('<main></main>',{runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.querySelector('main');
  let reply;
  const navigated = [];
  w.SoduWorkMobileBridge = {call(method,args) {
    if (method === 'composerCatalog') return new Promise(resolve => {reply=resolve;});
    if (method === 'composerCatalogOpen') navigated.push(args.id);
  }};
  w.eval(fs.readFileSync(path.join(__dirname,'../shared-conversation/composer-catalog.js'),'utf8'));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const open = (scope = 'account-a') => w.SoduWorkComposerCatalog.mount(root,'requirement',() => true,() => {},scope);
  const both = [{id:'one',title:'One'},{id:'two',title:'Two'}];
  const first = open(); reply({items:both}); await tick(); first.close();
  const second = open(), kept = root.querySelector('[data-catalog-id=one]');
  root.querySelector('[data-catalog-id=two]').click();
  reply({items:both.slice(0,1)}); await tick();
  assert.equal(kept,root.querySelector('[data-catalog-id=one]'));
  assert.equal(root.querySelector('[data-catalog-id=two]'),null);
  assert.deepEqual(navigated,[]);
  second.close();
  const other = open('account-b');
  assert.equal(root.querySelector('[data-catalog-id]'),null);
  reply({items:[]}); await tick(); other.close();
});
