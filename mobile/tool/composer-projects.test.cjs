'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');
const source = fs.readFileSync(path.join(__dirname,'../shared-conversation/composer-projects.js'),'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const rows = [{id:'first',title:'First project'},{id:'second',title:'Second project'}];

function harness(t, call) {
  const dom = new JSDOM('<main></main>',{runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const win = dom.window;
  const calls = [];
  win.SoduWorkMobileBridge = {call:async (method,args) => {calls.push({method,args}); return call(method,args);}};
  win.eval(source);
  return {api:win.SoduWorkComposerProjects,calls,win,root:win.document.querySelector('main')};
}

test('opening a project picker while restoring a draft keeps its choice and paints all projects',async t => {
  let resolve;
  const {api,root} = harness(t,() => new Promise(done => {resolve = done;}));
  api.initialize({});
  api.mount(root,'project',() => true,() => {});
  api.restore(rows[1]);
  resolve({items:rows,current:null}); await tick();
  assert.equal(root.querySelectorAll('[data-catalog-slot=item]').length,2);
  assert.equal(root.querySelector('[aria-pressed=true] strong').textContent,rows[1].title);
  assert.equal(root.querySelectorAll('[aria-busy=true]').length,0);
});

test('project form cancellation, creation, clearing and management share one host scope',async t => {
  let name = null;
  const {api,root,calls} = harness(t,(_,args) => {
    if (args.operation === 'list') return {items:rows,current:null};
    if (args.operation === 'name') return {name};
    if (args.operation === 'create') return {selected:rows[1]};
    if (args.operation === 'select') return {selected:null};
  });
  api.initialize({});
  const open = async () => {api.mount(root,'project',() => true,() => {}); await tick();};
  const click = async slot => {root.querySelector('[data-catalog-slot='+slot+']').click(); await tick();};
  await open(); await click('create');
  assert(!calls.some(r => r.args.operation==='create'));
  name='Second project'; await open(); await click('create');
  assert.equal(api.selected().id,'second');
  await open(); await click('clear'); assert.equal(api.selected(),null);
  await open(); await click('manage');
  assert(calls.some(r => r.args.operation==='manage'));
});

test('late previous-conversation membership cannot override a new draft',async t => {
  let resolve;
  const {api} = harness(t,()=>new Promise(done => {resolve=done;}));
  api.initialize({taskId:'old'}); api.initialize({}); api.restore(rows[0]);
  resolve({items:rows,current:'second'}); await tick();
  assert.equal(api.selected().id,'first');
});

test('an accepted send uses its captured sidebar project and preserves accepted work on a grouping warning',async t => {
  const {api,win,calls} = harness(t,()=>({projectWarning:'grouping failed'}));
  let notice; win.petSay=value=>{notice=value;};
  api.initialize({}); api.restore(rows[0]); const captured=api.selected().id;
  api.restore(rows[1]); await api.created('task-one',captured);
  assert.equal(calls.length,1); assert.equal(calls[0].method,'created');
  assert.equal(calls[0].args.taskId,'task-one'); assert.equal(calls[0].args.sidebarProjectId,'first');
  assert.equal(api.draft(),null); assert.equal(api.selected(),null); assert.equal(notice,'grouping failed');
});

test('reopening projects retains the same row through refresh and forgets the old account on scope change',async t => {
  let respond;
  const {api,root,win,calls} = harness(t,(_,args) => args.operation === 'list'
    ? new Promise(resolve => {respond = resolve;})
    : {selected:rows[0]});
  const open = () => api.mount(root,'project',() => true,() => {});
  const firstRow = () => root.querySelector('[data-catalog-slot=item]');
  api.initialize({});
  const first = open();
  respond({items:rows}); await tick(); first.close();
  const second = open();
  const before = firstRow();
  assert.ok(before);
  before.click();
  assert.equal(calls.filter(x => x.args.operation === 'select').length,0);
  respond({items:rows}); await tick();
  assert.equal(calls.filter(x => x.args.operation === 'select').length,1);
  second.close();
  const third = open();
  assert.ok(firstRow());
  const retained = firstRow();
  respond({items:rows}); await tick();
  assert.equal(retained, firstRow());
  win.dispatchEvent(new win.Event('soduwork-data-scope-changed'));
  assert.equal(third.valid(), false);
  const next = open();
  assert.equal(firstRow(),null);
  respond({items:[]}); await tick(); next.close();
});
