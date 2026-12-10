'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));
class Element {
  constructor(tag = 'div') { this.tag = tag; this.children = []; this.events = new Map(); this.attributes = {}; this.dataset = {}; this.style = {}; this.value = ''; }
  append(...nodes) { for (const node of nodes) {if (node.parent) node.remove(); node.parent = this; this.children.push(node);} }
  before(node) {node.parent=this.parent;this.parent.children.splice(this.parent.children.indexOf(this),0,node);}
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(type, fn) { if (!this.events.has(type)) this.events.set(type, []); this.events.get(type).push(fn); }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  matches(selector) { return selector.split(',').some(item => item.startsWith('#') ? this.id === item.slice(1) : item.startsWith('.') ? (this.className || '').split(' ').includes(item.slice(1)) : this.tag === item); }
  closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); }
  getBoundingClientRect() { return {top:700, right:320}; }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
}
function fixture(load, executionMode = 'cloud', personal = false) {
  const root = new Element(), wrap = new Element(), button = new Element('button'), runtime = new Element('button');
  wrap.id = 'nchatModel'; runtime.id = 'nchatRuntime'; wrap.append(button); root.append(wrap, runtime);
  const composer = new Element(); composer.className = 'work-composer'; root.append(composer);
  const tools = new Element(); tools.className = 'wc-tools'; composer.append(tools);
  const input = new Element('input'); input.id = 'nchatFile'; root.append(input);
  const calls = []; let catalog, draftTarget, callbacks;
  const state = {draftOnly:true, draftId:'new-chat', adapterId:'pi'}, selections = [];
  let directoryReads = 0;
  const noop = () => {};
  const window = {SoduWorkMobileExecutionMode:executionMode, SoduWorkMobilePersonalConversation: personal,
    SoduWorkMobileBridge:{call:async (...args)=>{calls.push(args);return {ok:true};}},
    innerWidth:393, innerHeight:852, addEventListener:noop,
    ChatComposerControls:{create:(_root, bindings)=>{callbacks=bindings;return {render:noop, destroy:noop};}},
    SoduWorkMobileHandoff:{mount:()=>({render:noop,destroy:noop})},
    SoduWorkMobileSession:{peekDirectory:()=>catalog,availableRuntimes:()=>catalog?.runtimes || [],
      executionTarget:()=>state.executionTarget,
      ensureDraftTarget:agent=>draftTarget ||= window.SoduWorkMobileSelection.defaultPersonalTarget(catalog,agent),
      draftTarget:()=>draftTarget, setDraftTarget:value=>{draftTarget=value;},
      taskId:()=>state.draftOnly ? '' : 'task',
      directory:async()=>{directoryReads++; if (catalog instanceof Error) throw catalog; return catalog || {targets:{targets:[]}};}},
    soduWorkAPI:{myModels:load}};
  const options = {state:()=>state, say:message=>{throw Error(message);}, modelSelected:selection=>{selections.push(selection);state.selection=selection;},
    runtimeSelected:({adapterId,snapshot})=>Object.assign(state,{adapterId,snapshot,selection:snapshot?.modelSelection || null}),
    draft:{selectModel:(name,label)=>({ok:true,selection:{name,label}})}};
  const document = new Element('document');
  document.createElement=tag=>new Element(tag);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../shared-conversation/library-picker.js'),'utf8'), {window,document});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../shared-conversation/selection-adapter.js'),'utf8'), {window});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../shared-conversation/composer-size.js'),'utf8'), {window});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../shared-conversation/composer-adapter.js'),'utf8'),
    {window,document,AbortController,MutationObserver:class {observe(){} disconnect(){}}});
  const control = window.ChatComposerControls.create(root, options);
  const click = () => {
    for (const fn of root.events.get('click')) fn({target:button,preventDefault:noop,stopImmediatePropagation:noop});
  };
  return {click, control, selections, state, root, calls, document, callbacks, setCatalog:value=>{catalog=value;}, fallback:wrap.children.at(-1), directoryReads:()=>directoryReads};
}

test('empty drafts keep their welcome and the authorized model across compatible runtimes', () => {
  const f = fixture(async () => ({usable:[]}));
  const chosen = {name:'glm', label:'GLM Flash'};
  const catalog = {models:{usable:[{name:'default'}, chosen]}, runtimes:[
    {id:'pi',modelMode:'company'}, {id:'harness',modelMode:'managed'}, {id:'account',modelMode:'account'},
  ]};
  f.setCatalog(catalog);
  const change = adapterId => f.callbacks.runtimeSelected({adapterId,snapshot:{adapterId,modelSelection:null}});
  f.state.selection = chosen;
  change('harness');
  assert.equal(f.state.snapshot,null);
  assert.equal(f.state.selection,chosen);
  change('account');
  assert.equal(f.state.selection,null);
  change('pi');
  assert.equal(f.state.selection,chosen);
  catalog.models.usable = [];
  change('harness');
  assert.equal(f.state.selection,null);
  f.control.destroy();
});

test('runtime choices preserve real session snapshots and stay scoped to a single draft', () => {
  const f = fixture(async () => ({usable:[]}));
  const chosen = {name:'glm'};
  f.setCatalog({models:{usable:[chosen]},runtimes:[{id:'pi',modelMode:'managed'}]});
  f.state.selection = chosen;
  const change = (adapterId,snapshot) => f.callbacks.runtimeSelected({adapterId,snapshot});
  change('pi',{workOnly:true});
  assert.equal(f.state.snapshot.workOnly,true);
  assert.equal(f.state.snapshot.modelSelection,chosen);
  change('account',{});
  f.state.draftId = 'another-draft';
  change('pi',{});
  assert.equal(f.state.selection,null);
  f.state.draftOnly = false;
  const history = {messages:[{text:'hello'}],modelSelection:chosen};
  change('pi',history);
  assert.equal(f.state.snapshot,history);
  f.control.destroy();
});

test('actual mobile fallback model menu renders and selects while the runtime catalog is unresolved', async () => {
  let finish;
  const f = fixture(()=>new Promise(resolve=>{finish=resolve;}));
  f.click();
  const list = f.fallback.querySelector('.nmodel-options');
  assert.equal(list.children[0].textContent,'正在加载…');
  finish({usable:[{name:'authorized',label:'已授权模型'}]}); await tick();
  assert.equal(f.directoryReads(),0);
  const choice = list.children[0];
  assert.equal(choice.textContent,'已授权模型'); assert.equal(choice.disabled,false);
  choice.onclick({stopPropagation(){}});
  assert.equal(f.selections[0].name,'authorized');
  assert.equal(f.fallback.hidden,true);
  assert.equal(f.state.draftId,'new-chat');
  f.control.destroy();
});

test('the offline picker projects one header and shows the recorded model as read-only', async () => {
  const f = fixture(async () => ({usable:[{name:'other', label:'Other model'}]}));
  Object.assign(f.state, {draftOnly:false, ref:'saved-session', model:{id:'saved', label:'Saved model'}});
  f.click(); await tick();
  const header = f.fallback.querySelector('.nmodel-header');
  assert.equal(header.querySelector('.nmodel-heading').querySelector('b').textContent, '选择模型');
  assert.equal(header.querySelector('button').attributes['data-model-close'], '');
  const list = f.fallback.querySelector('.nmodel-options');
  assert.equal(list.children[0].textContent, 'Saved model');
  assert.equal(list.children[0].attributes['aria-selected'], 'true');
  assert.ok(list.children.every(row => row.disabled));
  const search = f.fallback.querySelector('input');
  search.value = 'other'; search.oninput();
  assert.deepEqual(list.children.map(row => row.textContent), ['Other model']);
  f.control.destroy();
});

test('execution location is in the composer tools and library navigation stays in the sidebar', () => {
  const f = fixture(async()=>({usable:[]}));
  assert.ok(f.root.querySelector('.wc-tools').querySelector('.mobile-execution-location-button'));
  assert.equal(f.root.querySelectorAll('.mobile-library-button').length, 0);
  f.control.destroy();
  assert.equal(f.root.querySelectorAll('.mobile-library-button').length, 0);
  const personal = fixture(async()=>({usable:[]}), 'personal', true);
  assert.equal(personal.root.querySelectorAll('.mobile-library-button').length, 0);
  personal.control.destroy();
});

test('fallback model failure has a working retry and closing ignores late results', async () => {
  let calls=0, finish;
  const f = fixture(async()=>{if(++calls===1)throw Error('模型请求超时');return new Promise(resolve=>{finish=resolve;});});
  f.click(); await tick();
  const list = f.fallback.querySelector('.nmodel-options');
  assert.equal(list.children[0].textContent,'模型请求超时');
  assert.equal(list.children[1].textContent,'重新加载');
  list.children[1].onclick(); await tick();
  assert.equal(calls,2);
  f.click(); assert.equal(f.fallback.hidden,true);
  finish({usable:[{name:'late',label:'迟到模型'}]}); await tick();
  assert.equal(f.fallback.hidden,true); assert.equal(f.selections.length,0);
  f.control.destroy();
});


function actionFixture(catalog = async () => ({items:[]}), delayedActions = false) {
  class Node extends Element {
    constructor(tag) {
      super(tag); this.isConnected = true; this.hidden = false;
      this.classList = {
        add: name => {this.className = [this.className || '', name].join(' ').trim();},
        contains: name => (this.className || '').split(' ').includes(name),
        toggle: (name, enabled) => {const names = new Set((this.className || '').split(' ').filter(Boolean)); enabled ? names.add(name) : names.delete(name); this.className = [...names].join(' ');},
      };
    }
    appendChild(node) {this.append(node);return node;}
    insertBefore(node, before) {node.parent=this;this.children.splice(this.children.indexOf(before),0,node);}
    removeAttribute(key) {delete this.attributes[key];}
    focus() {}
    dispatchEvent(event) {for(const listener of this.events.get(event.type)||[])listener(event);}
    removeEventListener(type, listener) {this.events.set(type,(this.events.get(type)||[]).filter(fn=>fn!==listener));}
  }
  const listeners=new Map(), actions=[], calls=[];
  const window={
    soduWorkAPI:{pluginCatalog:catalog}, NativeChat:{sessionInfo:()=>({ref:'existing'})},
    ChatPluginMentionModel:require('../../client/components/panels/chat-plugin-mention-model.js'),
    ComposeCandidateNavigation:require('../../client/components/panels/compose-candidate-navigation.js'),
    SoduWorkMobileBridge:{call:async(...args)=>{calls.push(args);return {ok:true};}},
    PluginUIHost:{registerAction:row=>{actions.push(row);return ()=>{};}},
    addEventListener(type,fn){if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).push(fn);},
    removeEventListener(type,fn){listeners.set(type,(listeners.get(type)||[]).filter(row=>row!==fn));},
    dispatchEvent(event){for(const fn of listeners.get(event.type)||[])fn(event);},
  };
  const document={createElement:tag=>new Node(tag),defaultView:window,addEventListener(){},removeEventListener(){}};
  const context={window,document,Event:class {constructor(type){this.type=type;}}};
  for(const file of ['../../client/components/panels/chat-plugin-mention.js','../../client/components/panels/panels-plugin-builder-entry.js','../shared-conversation/work-actions-adapter.js'])
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,file),'utf8'),context);
  const host=new Node('div'), input=new Node('textarea');input.ownerDocument=document;host.append(input);
  let changes=0;window.addEventListener('soduwork:composer-selection',()=>changes++);
  const picker=window.ChatPluginMention.create({input,host,actions:()=>delayedActions ? Promise.resolve(actions) : actions,catalog});
  return {window,host,input,picker,calls,changes:()=>changes};
}

test('explicit work entries select the actual PC removable chip and keep the full draft',async()=>{
  for(const [id,label] of [['work.requirement.create','新建需求'],['work.automation.create','创建自动化']]){
    const f=actionFixture();const text='保留工作目标'.repeat(1500)+'最后一行';f.input.value=text;
    await f.window.SoduWorkMobileComposerActions.select(id);
    const strip=f.host.querySelector('.nplugin-strip'), chip=strip.children[0];
    assert.equal(strip.hidden,false);assert.equal(chip.className,'nplugin-chip is-action');
    assert.equal(chip.children[1].textContent,label);assert.equal(f.picker.action().actionId,id);
    assert.equal(f.input.value,text);assert.equal(f.calls.length,0);
    chip.children.at(-1).dispatchEvent({type:'click',stopPropagation(){}});
    assert.equal(f.window.SoduWorkMobileComposerActions.selected(),'');assert.equal(strip.hidden,true);
    assert.equal(f.input.value,text);assert.ok(f.changes()>=2);
    f.picker.destroy();assert.equal(f.window.SoduWorkMobileComposerActions.selected(),'');
  }
});

test('typing slash text does not select a mode until the real PC option is clicked',async()=>{
  const f=actionFixture();f.input.value='/需求';f.input.selectionStart=f.input.value.length;
  f.input.dispatchEvent({type:'input'});await tick();await tick();
  assert.equal(f.picker.action(),null);
  const option=f.host.querySelector('.nplugin-menu').children.find(row=>row.className?.includes('is-action'));
  assert.ok(option,'PC menu exposes a selectable action');
  option.dispatchEvent({type:'click',preventDefault(){},stopPropagation(){}});await tick();
  assert.equal(f.picker.action().actionId,'work.requirement.create');
  assert.equal(f.input.value,'');assert.equal(f.host.querySelector('.nplugin-strip').hidden,false);
  assert.equal(f.calls.length,0,'selecting a mode alone never creates a requirement');
  f.picker.destroy();
});

test('making a plugin in history selects the desktop helper without opening a different conversation',async()=>{
  const plugin={pluginId:'desktop:pc:checksum:local:plugin-builder',name:'插件开发助手',personal:true,installed:true,
    conversationUse:{available:true},entrypoints:{conversation:true}};
  const f=actionFixture(async()=>({items:[plugin]})); f.input.value='根据这段聊天整理方法';
  await f.window.SoduWorkMobileComposerActions.select('work.plugin.create');
  assert.equal(f.picker.selected()[0].pluginId,plugin.pluginId);
  assert.equal(f.picker.action(),null);
  assert.equal(f.input.value,'制作插件：根据这段聊天整理方法');
  assert.equal(f.calls.length,0,'selection must not open another chat or send');
  f.picker.destroy();
});

test('creating a plugin from the shortcut preserves typed text and respects a changed destination',async()=>{
  const plugin={pluginId:'desktop:pc:checksum:local:plugin-builder',name:'插件开发助手',personal:true,installed:true,
    conversationUse:{available:true},entrypoints:{conversation:true}};
  let allowed=true;
  const f=actionFixture(async()=>({items:[plugin]}));
  f.input.value='保留当前光标前的全文';
  const options={preserveDraft:true,allowed:()=>allowed};
  await f.window.SoduWorkMobileComposerActions.select('work.plugin.create',options);
  assert.equal(f.picker.selected()[0].pluginId,plugin.pluginId);
  assert.equal(f.input.value,'保留当前光标前的全文');
  allowed=false;
  assert.equal(await f.window.SoduWorkMobileComposerActions.select('work.plugin.create',options),null);
  assert.equal(f.calls.length,0);
  f.picker.destroy();
});

test('late authoring catalog cannot overwrite an edited draft',async()=>{
  let finish; const f=actionFixture(()=>new Promise(resolve=>{finish=resolve;}));
  f.input.value='原文字';const pending=f.window.SoduWorkMobileComposerActions.select('work.plugin.create');
  f.input.value='新的草稿';finish({items:[{pluginId:'desktop:pc:c:local:plugin-builder'}]});
  assert.equal(await pending,null);assert.equal(f.input.value,'新的草稿');assert.equal(f.calls.length,0);
  f.picker.destroy();
});

test('a deliberate plugin shortcut keeps typing during the catalog lookup', async () => {
  const builder = {pluginId:'desktop:pc:c:local:plugin-builder', name:'插件开发助手',
    personal:true, installed:true, conversationUse:{available:true}, entrypoints:{conversation:true}};
  let release;
  const catalog = {items:[builder]};
  const f = actionFixture(() => release ? Promise.resolve(catalog) : new Promise(resolve => {release = resolve;}));
  const selecting = f.window.SoduWorkMobileComposerActions.select('work.plugin.create', {preserveDraft:true});
  f.input.value = 'New instructions typed while waiting';
  release(catalog);
  assert.ok(await selecting);
  assert.equal(f.picker.selected()[0].pluginId, builder.pluginId);
  assert.equal(f.input.value, 'New instructions typed while waiting');
  assert.equal(f.calls.length, 0);
  f.picker.destroy();
});

test('continuing an empty plugin delivery prepares an editable request without sending or losing typed text',async()=>{
  const plugin={pluginId:'desktop:pc:checksum:local:plugin-builder',name:'插件开发助手',personal:true,installed:true,
    conversationUse:{available:true},entrypoints:{conversation:true}};
  const f=actionFixture(async()=>({items:[plugin]}));
  await f.window.SoduWorkMobileComposerActions.continuePlugin(()=>true);
  assert.equal(f.picker.selected()[0].pluginId,plugin.pluginId);
  assert.match(f.input.value,/继续制作.*草稿文件/);
  f.input.value='我想增加城市选择';
  await f.window.SoduWorkMobileComposerActions.continuePlugin(()=>true);
  assert.equal(f.input.value,'我想增加城市选择');
  assert.equal(f.calls.length,0);
  f.picker.destroy();
});

test('a module entry cannot apply a late action to a destroyed input',async()=>{
  let release;const f=actionFixture(()=>new Promise(resolve=>{release=resolve;}),true);
  const selection=f.window.SoduWorkMobileComposerActions.select('work.automation.create');
  await tick();f.picker.destroy();release({items:[]});
  assert.equal(await selection,null);assert.equal(f.window.SoduWorkMobileComposerActions.selected(),'');
});

test('execution icon exposes an anchored picker and keeps active execution pinned', async () => {
  const f = fixture(async()=>({usable:[]}));
  f.control.render();
  const location = f.root.querySelector('.mobile-execution-location');
  const button = location.querySelector('button');
  assert.equal(button.querySelector('.mobile-location-label').textContent, '选择执行位置');
  assert.match(f.root.querySelector('.mobile-execution-status').textContent, /本人在线电脑/);
  f.setCatalog({targets:{targets:[]}}); f.control.render();
  assert.match(f.root.querySelector('.mobile-execution-status').textContent, /请连接本人电脑/);
  await button.onclick();
  assert.equal(location.querySelector('.mobile-target-options').hidden, false);
  assert.equal(f.calls.length, 0);
  f.state.draftOnly = false; f.state.ref = 'existing';
  await button.onclick();
  assert.equal(f.calls.length, 0, 'opening execution details never navigates away');
  assert.ok(location.querySelector('.mobile-location-icon'));
  assert.match(button.attributes['aria-label'], /执行环境/);
  f.setCatalog({targets:{error:'unavailable'}}); f.control.render();
  assert.match(f.root.querySelector('.mobile-execution-status').textContent, /不会切换到本地执行/);
  f.control.destroy(); assert.equal(f.root.querySelector('.mobile-execution-location'), null);
});

test('an explicitly local test host must never be presented as formal cloud execution', () => {
  const f = fixture(async()=>({usable:[]}), 'local-test'); f.control.render();
  const location = f.root.querySelector('.mobile-execution-location');
  assert.equal(location.querySelector('.mobile-location-label').textContent, '选择执行位置');
  assert.match(f.root.querySelector('.mobile-execution-status').textContent, /本地联调环境/);
  f.control.destroy();
});

test('an open saved location reflects its recorded target without substituting a computer', async () => {
  const f = fixture(async () => ({usable:[]}));
  Object.assign(f.state, {draftOnly:false, ref:'saved-session'});
  const picker = f.root.querySelector('.mobile-execution-location');
  await picker.querySelector('button').onclick();
  const title = () => picker.querySelector('.mobile-target-copy').querySelector('strong').textContent;
  assert.equal(title(), '暂时无法确认原执行位置');
  f.state.executionTarget = {runnerKind:'cloud', runnerId:'cloud-1', name:'QA Cloud'};
  f.control.render();
  assert.equal(title(), '云端');
  assert.equal(picker.querySelector('.mobile-target-copy').querySelector('small').textContent, 'QA Cloud');
  assert.equal(picker.querySelector('.mobile-target-choice').disabled, true);
  f.state.ref = 'another-session';
  f.control.render();
  assert.equal(picker.querySelector('.mobile-target-options').hidden, true);
  assert.equal(f.directoryReads(), 0);
  f.control.destroy();
});

test('same Agent on cloud and personal PC remains two explicit choices', async () => {
  const f=fixture(async()=>({usable:[]}));
  f.setCatalog({targets:{targets:['cloud','work-computer'].map((runnerKind,i)=>({
    type:'agent', agentId:'pi', runnerId:'host-'+i, runnerKind, runnerName:'Host '+i, online:true, remote:true}))}});
  f.control.render(); const location=f.root.querySelector('.mobile-execution-location');
  await location.querySelector('button').onclick();
  const rows=location.querySelector('.mobile-target-options').querySelectorAll('.mobile-target-choice');
  assert.equal(rows.length,2); assert.equal(rows[1].querySelector('strong').textContent,'我的电脑');
  await rows[1].onclick();
  assert.equal(location.querySelector('.mobile-location-label').textContent,'我的电脑 · Host 1');
  assert.equal(location.querySelector('.mobile-target-options').hidden, true);
  assert.equal(f.root.querySelector('.mobile-execution-status').hidden, true, 'the normal selection stays in one compact row');
  await location.querySelector('button').onclick();
  assert.equal(location.querySelectorAll('.mobile-target-choice')[1].attributes['aria-checked'], 'true');
  f.control.destroy();
});

test('closing the machine picker never reopens it when its directory arrives late', async () => {
  const f=fixture(async()=>({usable:[]})); f.control.render();
  const location=f.root.querySelector('.mobile-execution-location');
  const opened=location.querySelector('button').onclick();
  for(const listener of f.document.events.get('click')) listener({target:f.root});
  await opened;
  assert.equal(location.querySelector('.mobile-target-options').hidden,true);
  assert.equal(location.querySelector('button').attributes['aria-expanded'],'false');
  f.control.destroy();
});

test('the location picker shows one truthful notice and can recover on reopen', async () => {
  const f = fixture(async () => ({usable: []}));
  const location = f.root.querySelector('.mobile-execution-location');
  const trigger = location.querySelector('button');
  const pc = {agentId: 'pi', runnerKind: 'work-computer', runnerId: 'test-pc', online: true, remote: true};
  const cloud = {...pc, runnerKind: 'cloud', runnerId: 'test-cloud'};
  for (const [catalog, count, message] of [
    [{}, 0, /暂无可用执行位置/],
    [{targets: {targets: [{...pc, online: false}, {...cloud, agentId: 'other'}]}}, 0, /暂无可用执行位置/],
    [{targets: {error: 'Directory temporarily unavailable'}}, 0, /^Directory temporarily unavailable$/],
    [new Error('Connection interrupted'), 0, /^Connection interrupted$/],
    [{targets: {targets: [cloud], error: 'Partial directory'}}, 1, /^Partial directory$/],
    [{targets: {targets: [pc, cloud]}}, 2, null],
  ]) {
    f.setCatalog(catalog);
    await trigger.onclick();
    assert.equal(location.querySelectorAll('.mobile-target-choice').length, count);
    const notes = location.querySelectorAll('p');
    assert.equal(notes.length, message ? 1 : 0);
    if (message) assert.match(notes[0].textContent, message);
    await trigger.onclick();
  }
  assert.equal(f.calls.length, 0);
  f.control.destroy();
});

test('an unavailable personal computer is explained without offering a fake target', async () => {
  const f=fixture(async()=>({usable:[]}));
  f.setCatalog({targets:{targets:[{agentId:'pi',runnerId:'cloud',runnerKind:'cloud',online:true,remote:true}]}});
  f.control.render(); const location=f.root.querySelector('.mobile-execution-location');
  assert.equal(location.querySelector('.mobile-target-options').hidden,true);
  await location.querySelector('button').onclick();
  assert.equal(location.querySelectorAll('.mobile-target-choice').length,1);
  assert.ok(location.querySelectorAll('p').some(row=>/我的电脑暂不可用/.test(row.textContent)));
  const oldChoice=location.querySelector('.mobile-target-choice');
  f.state.adapterId='codex'; await oldChoice.onclick();
  assert.equal(location.querySelector('.mobile-location-label').textContent,'我的电脑暂不可用');
  f.control.destroy();
});


test('personal main composer identifies the computer and hides unsupported target choices', () => {
  const f = fixture(async () => ({usable: []}), 'cloud', true);
  f.state.draftOnly = false;
  f.control.render();
  const location = f.root.querySelector('.mobile-execution-location-button');
  assert.equal(location.querySelector('.mobile-location-label').textContent, '由你的电脑执行');
  assert.equal(location.disabled, false);
  assert.equal(location.attributes['aria-label'], '我的电脑，查看执行位置');
  assert.equal(f.root.querySelector('#nchatRuntime').hidden, true);
  assert.equal(f.root.querySelector('#nchatModel').children[0].hidden, true);
  assert.equal(f.calls.length, 0);
});


test('personal default is visible without opening the picker and manual cloud choice survives repaint',async()=>{
  const f=fixture(async()=>({usable:[]}));
  f.setCatalog({targets:{targets:['cloud','work-computer'].map((runnerKind,i)=>({
    type:'agent',agentId:'pi',runnerId:'host-'+i,runnerKind,runnerName:'Host '+i,online:true,remote:true
  }))}});
  f.control.render();
  const location=f.root.querySelector('.mobile-execution-location');
  const button=location.querySelector('button');
  assert.equal(button.querySelector('.mobile-location-label').textContent,'我的电脑 · Host 1');
  assert.equal(f.directoryReads(),0);
  await button.onclick();
  await location.querySelectorAll('.mobile-target-choice')[0].onclick();
  f.control.render();
  assert.equal(button.querySelector('.mobile-location-label').textContent,'云端 · Host 0');
  f.state.draftId='next-new-chat';f.control.render();
  assert.equal(button.querySelector('.mobile-location-label').textContent,'我的电脑 · Host 1');
  f.state.draftOnly=false;f.state.ref='existing';f.control.render();
  assert.equal(button.querySelector('.mobile-location-label').textContent,'选择执行位置');
  f.control.destroy();
});


test('improvement selects the real desktop builder and preserves only the user change in the editor',async()=>{
  const plugin={pluginId:'desktop:original:checksum:local:plugin-builder',name:'插件开发助手',personal:true,installed:true,
    conversationUse:{available:true},entrypoints:{conversation:true}};
  const f=actionFixture(async()=>({items:[plugin]}));
  f.input.value='改进「摘要助手1106」：改为两个要点';
  await f.window.SoduWorkMobileComposerActions.improve();
  assert.equal(f.picker.selected()[0].pluginId,plugin.pluginId);
  assert.equal(f.input.value,'改进「摘要助手1106」：改为两个要点');
  assert.equal(f.picker.action(),null);
  assert.equal(f.calls.length,0);
  f.picker.destroy();
});

test('missing source builder does not silently start a different workflow',async()=>{
  const f=actionFixture(async()=>({items:[]}));f.input.value='改进「摘要助手」：';
  await assert.rejects(f.window.SoduWorkMobileComposerActions.improve(),/插件开发助手暂不可用/);
  assert.equal(f.input.value,'改进「摘要助手」：');assert.equal(f.calls.length,0);
  f.picker.destroy();
});

function useFixture(catalog) {
  const f=actionFixture(catalog);
  const source={pluginId:'desktop:pc:hash:local:skill-builder',clientId:'client-pc',target:{runnerId:'pc',runnerKind:'work-computer'}};
  f.window.SoduWorkMobileSession={draftTarget:()=>source.target};
  f.input.value='请使用「Skill 创建与优化」完成下面的工作：\n\n';
  return {...f,source};
}
const useRow={pluginId:'desktop:pc:hash:local:skill-builder',clientId:'client-pc',name:'Skill 创建与优化',personal:true,installed:true,conversationUse:{available:true},entrypoints:{conversation:true}};
test('catalog use selects a removable plugin without changing the prompt or sending',async()=>{
  const f=useFixture(async()=>({items:[useRow]})),text=f.input.value;
  await f.window.SoduWorkMobileComposerActions.usePlugin(f.source);
  assert.equal(f.picker.selected()[0].pluginId,useRow.pluginId);
  assert.equal(f.input.value,text);assert.equal(f.calls.length,0);
  f.picker.destroy();
});
test('catalog use rejects changed version and reconnected client without execution',async()=>{
  for(const row of [{...useRow,pluginId:'desktop:pc:new:local:skill-builder'},{...useRow,clientId:'another'}]) {
    const f=useFixture(async()=>({items:[row]}));
    await assert.rejects(f.window.SoduWorkMobileComposerActions.usePlugin(f.source),/插件版本已变化/);
    assert.equal(f.picker.selected().length,0);assert.equal(f.calls.length,0);f.picker.destroy();
  }
});
test('late catalog use cannot overwrite edited draft or select into a different computer',async()=>{
  for(const change of ['text','target','dispose']) {
    let resolve;const f=useFixture(()=>new Promise(r=>resolve=r));
    const pending=f.window.SoduWorkMobileComposerActions.usePlugin(f.source);
    if(change==='text')f.input.value='new draft';
    if(change==='target')f.window.SoduWorkMobileSession.draftTarget=()=>({runnerId:'other',runnerKind:'work-computer'});
    if(change==='dispose')f.picker.destroy();
    resolve({items:[useRow]});assert.equal(await pending,null);assert.equal(f.calls.length,0);
    if(change!=='dispose'){assert.equal(f.picker.selected().length,0);f.picker.destroy();}
  }
});
