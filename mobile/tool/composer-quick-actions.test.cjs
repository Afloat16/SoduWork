'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHarness, catalog} = require('./native-composer-harness.cjs');

function quick(f, group, slot) {
  const item = f.latest().quickActions.find(row => row.group === group && row.slot === slot);
  assert.ok(item && !item.disabled, group + '/' + slot);
  return f.command({action:'quick',id:item.id});
}

const panel = f => f.latest().panels.find(row => row.kind === 'catalog');
const row = (f, slot) => panel(f)?.nodes.find(node => node.slot === slot);
const click = (f, slot) => f.command({action:'click',id:row(f,slot).id});

test('work catalogs open the exact existing record or select a removable action without consuming the draft', async t => {
  const f = await createHarness(t,{respond(method,args) {
    if (method === 'composerCatalog') return {items:[{id:'record-'+args.group,title:'本轮记录',subtitle:'进行中'}]};
    if (method === 'plugins') return {ok:true,items:[{pluginId:'desktop:pc:local:plugin-builder',name:'插件开发助手',
      installed:true,personal:true,enabled:true,conversationUse:{available:true},entrypoints:{conversation:true}}]};
  }});
  const original = '留给同事的说明';
  await f.command({action:'edit',edit:1,text:original,start:original.length,end:original.length});
  await f.command({action:'files',files:[{name:'brief.txt',type:'text/plain',data:'YQ=='}]});
  const file = () => f.latest().chips.find(chip => chip.attachment && chip.title === 'brief.txt');
  await f.until(file);
  assert.deepEqual(f.latest().quickActions.map(item => [item.group,item.slot]),[
    ['project','list'],['plugin','list'],['requirement','list'],['automation','list']]);
  for (const group of ['requirement','automation']) {
    await quick(f,group,'list');
    await f.until(() => row(f,'item')?.title === '本轮记录');
    assert.equal(row(f,'item').subtitle,'进行中');
    assert.ok(row(f,'create'));
    await click(f,'item');
    await f.until(() => f.calls.some(call => call.method === 'composerCatalogOpen' && call.args.group === group && call.args.id === 'record-'+group));
    await quick(f,group,'list');
    await f.until(() => row(f,'create'));
    await click(f,'create');
    const label = group === 'requirement' ? '新建需求' : '创建自动化';
    const chip = () => f.latest().chips.find(chip => chip.title === label);
    await f.until(() => !panel(f) && chip());
    assert.equal(f.w.SoduWorkMobileComposerActions.selected(),'work.'+group+'.create');
    assert.equal(f.latest().text,original);
    assert.ok(file());
    const remove = chip().children.find(button => button.label === '退出'+label);
    assert.ok(remove);
    const choice = f.latest().quickActions.find(item => item.slot === 'picked' && item.label === label);
    assert.equal(choice.selected,true);
    assert.ok(f.latest().inputChips.some(item => item.attachment && item.title === 'brief.txt'));
    assert.ok(!f.latest().inputChips.some(item => item.title === label));
    await f.command({action:'quick',id:choice.id});
    await f.until(() => !chip());
    assert.equal(f.w.SoduWorkMobileComposerActions.selected(),'');
    assert.equal(f.latest().text,original);
    assert.ok(file());
  }
  await quick(f,'plugin','list');
  await f.until(() => row(f,'item')?.title === '插件开发助手');
  assert.equal(row(f,'create').title,'新建插件');
  assert.ok(row(f,'manage'));
  await click(f,'item');
  await f.until(() => !panel(f) && f.latest().chips.some(chip => chip.title === '插件开发助手'));
  assert.equal(f.latest().text,original);
  assert.ok(file());
  assert.ok(!f.calls.some(call => ['send','say','workAction','workForm','resource'].includes(call.method)));
  assert.deepEqual(f.errors,[]);
});

test('catalog retry and pagination retain existing entries and ignore a reply from a dismissed group', async t => {
  let fail = true, complete;
  const f = await createHarness(t,{respond(method,args) {
    if (method !== 'composerCatalog') return;
    if (args.group === 'requirement') return new Promise(resolve => {complete = resolve;});
    if (!args.after) return {items:[{id:'1',title:'第一条'}],next:'cursor-1'};
    assert.equal(args.after,'cursor-1');
    if (fail) {fail = false;throw Error('连接中断');}
    return {items:[{id:'1',title:'第一条'},{id:'2',title:'第二条'}]};
  }});
  await quick(f,'requirement','list');
  await quick(f,'automation','list');
  await f.until(() => row(f,'next'));
  complete({items:[{id:'stale',title:'旧需求'}]});
  await click(f,'next');
  await f.until(() => row(f,'retry'));
  assert.equal(row(f,'item').title,'第一条');
  assert.ok(panel(f).nodes.some(node => node.text === '连接中断'));
  await click(f,'retry');
  await f.until(() => panel(f)?.nodes.filter(node => node.slot === 'item').length === 2);
  assert.deepEqual(panel(f).nodes.filter(node => node.slot === 'item').map(node => node.title),['第一条','第二条']);
  const stale = row(f,'item').id;
  f.doc.querySelector('#nchatMore').hidden = true;
  await f.until(() => !panel(f));
  await f.command({action:'click',id:stale});
  assert.ok(!f.calls.some(call => call.method === 'composerCatalogOpen'));
});

test('work search resolves matches past the first page by note and drops stale responses', async t => {
  let delayed;
  const f = await createHarness(t,{respond(method,args) {
    if (method !== 'composerCatalog') return;
    if (args.query === 'first') return new Promise(resolve => {delayed = resolve;});
    if (args.query === 'needle') return {supportsSearch:true,items:[{id:'31',title:'Record 31'}]};
    return {supportsSearch:true,items:[{id:'1',title:'Record 1'}],next:'cursor'};
  }});
  await quick(f,'requirement','list');
  await f.until(() => row(f,'next'));
  const search = value => f.command({action:'value',id:panel(f).searchId,value});
  await search('first'); await f.until(() => delayed);
  await search('needle'); await f.until(() => row(f,'item')?.title === 'Record 31');
  delayed({supportsSearch:true,items:[{id:'old',title:'Expired search'}]});
  await search(''); await f.until(() => row(f,'next'));
  assert.equal(row(f,'item').title,'Record 1');
});

test('plugin list preserves disabled reasons, paginates installed plugins, and creates via the real plugin builder', async t => {
  const plugins = Array.from({length:31},(_,index) => ({
    pluginId:'desktop:fixture-pc:hash:local:' + (index === 0 ? 'plugin-builder' : String(index)),
    name:index === 0 ? '插件制作助手' : '插件 ' + index,personal:true,installed:true,enabled:index !== 1,
    inputs:index === 30 ? [{key:'region',label:'投放地区'}] : [],
    clientId:'source-pc',entrypoints:{conversation:true},
  }));
  const f = await createHarness(t,{respond(method) {
    if (method === 'plugins') return {items:plugins};
    if (method === 'send') return {ok:true,taskId:'fixture-builder-task'};
  }});
  await f.command({action:'edit',edit:1,text:'制作导出插件',start:6,end:6});
  await f.command({action:'files',files:[{name:'brief.txt',type:'text/plain',data:'YQ=='}]});
  await quick(f,'plugin','list');
  await f.until(() => row(f,'next'));
  const disabled = panel(f).nodes.find(item => item.title === '插件 1');
  assert.equal(disabled.disabled,true);
  assert.equal(disabled.subtitle,'已停用');
  assert.equal(panel(f).nodes.filter(item => item.slot === 'item').length,30);
  const searchId = panel(f).searchId;
  assert.ok(searchId);
  await f.command({action:'value',id:searchId,value:'投放地区'});
  await f.until(() => panel(f)?.nodes.filter(item => item.slot === 'item').length === 1);
  assert.equal(row(f,'item').title,'插件 30');
  assert.equal(f.latest().text,'制作导出插件');
  assert.ok(!row(f,'next'));
  await f.command({action:'value',id:searchId,value:''});
  await f.until(() => row(f,'next'));
  await click(f,'next');
  await f.until(() => panel(f)?.nodes.some(item => item.title === '插件 30'));
  assert.ok(!row(f,'next'));
  await click(f,'create');
  await f.until(() => !panel(f) && f.latest().chips.some(chip => chip.title === '插件制作助手'));
  assert.equal(f.latest().text,'制作导出插件');
  assert.ok(!f.calls.some(call => ['send','say','workAction','pluginDraft'].includes(call.method)));
  assert.ok(f.latest().chips.some(chip => chip.attachment && chip.title === 'brief.txt'));
  await f.command({action:'click',id:f.latest().toolbar.find(row => row.slot === 'send').id});
  await f.until(() => f.calls.some(call => call.method === 'send'));
  const sends = f.calls.filter(call => call.method === 'send');
  assert.equal(sends.length,1);
  assert.equal(sends[0].args.plugins[0].pluginId,plugins[0].pluginId);
  assert.equal(sends[0].args.text,'制作插件：制作导出插件');
  assert.equal(sends[0].args.userText,'制作导出插件');
  assert.equal(sends[0].args.files[0].data,'YQ==');
  assert.ok(!f.calls.some(call => call.method === 'pluginDraft'));
});

test('the first tap on Create still lands when the list finishes loading between display and touch', async t => {
  const builder = {pluginId:'desktop:fixture-pc:hash:local:plugin-builder',name:'插件开发助手',
    installed:true,personal:true,enabled:true,entrypoints:{conversation:true}};
  let release, hold = false;
  const f = await createHarness(t,{respond(method) {
    if (method !== 'plugins') return;
    if (hold) return new Promise(resolve => {release = resolve;});
    return {items:[builder]};
  }});
  await f.command({action:'edit',edit:1,text:'保留草稿',start:4,end:4});
  hold = true;
  await quick(f,'plugin','list');
  await f.until(() => release && row(f,'create') && panel(f).busy);
  const displayed = row(f,'create').id;
  hold = false;
  release({items:[builder]});
  await f.until(() => row(f,'item') && !panel(f).busy);
  assert.equal(row(f,'create').id,displayed);
  await f.command({action:'click',id:displayed});
  await f.until(() => !panel(f) && f.latest().chips.some(chip => chip.title === '插件开发助手'));
  assert.equal(f.latest().text,'保留草稿');
  assert.ok(!f.calls.some(call => call.method === 'send'));
});

test('closing the slash picker dismisses it without consuming the draft', async t => {
  const f = await createHarness(t);
  await f.command({action:'edit',edit:1,text:'/',start:1,end:1});
  await f.until(() => f.latest().panels.some(panel => panel.kind === 'suggestions'));
  await f.command({action:'close'});
  await f.until(() => f.latest().panels.length === 0);
  assert.equal(f.latest().text,'/');
});

test('device icons use the execution type even when a PC name contains Cloud', async t => {
  const f = await createHarness(t,{respond(method) {
    if (method === 'catalog') return {...catalog,targets:{targets:catalog.targets.targets.map(target =>
      target.runnerKind === 'work-computer' ? {...target,runnerName:'Cloud 设计电脑'} : target)}};
  }});
  const getLocation = () => f.latest().toolbar.find(row => row.slot === 'location');
  await f.until(() => getLocation()?.displayLabel.includes('Cloud 设计电脑'));
  assert.equal(getLocation().icon,'computer');
  await f.command({action:'click',id:getLocation().id});
  const flat = nodes => nodes.flatMap(row => [row,...flat(row.children || [])]);
  await f.until(() => flat(f.latest().panels[0]?.nodes || []).some(row => row.icon === 'cloud'));
  assert.ok(flat(f.latest().panels[0].nodes).some(row => row.icon === 'computer' && row.subtitle === 'Cloud 设计电脑'));
});

test('the three media actions append to the real draft and discard a late picker after permissions change', async t => {
  let pending;
  const f = await createHarness(t,{respond(method,args) {
    if (method === 'composerFiles') return new Promise(resolve => {pending = {resolve,source:args.source};});
  }});
  assert.deepEqual(f.latest().attachmentActions.map(row => row.slot),['camera','photo','file']);
  for (const [slot, source] of [['camera','camera'],['photo','gallery'],['upload','files']]) {
    pending = null;
    if (slot === 'upload') {
      await f.command({action:'quick',id:f.latest().attachmentActions.find(row => row.slot === 'file').id});
      await f.until(() => f.latest().attachmentActions.some(row => row.slot === 'upload'));
      assert.deepEqual(f.latest().attachmentActions.map(row => row.slot),['library','upload']);
      assert.equal(pending,null);
    }
    await f.command({action:'quick',id:f.latest().attachmentActions.find(row => row.slot === slot).id});
    await f.until(() => pending);
    assert.equal(pending.source,source);
    pending.resolve({files:[{name:slot+'.txt',type:'text/plain',data:'YQ=='}]});
    await f.until(() => f.latest().chips.some(chip => chip.title === slot+'.txt'));
  }
  assert.ok(!f.latest().quickActions.some(item => item.group === 'library'));
  assert.equal(f.latest().chips.filter(chip => chip.attachment).length,3);
  pending = null;
  await f.command({action:'attachment-home'});
  await f.until(() => f.latest().attachmentActions[0]?.slot === 'camera');
  const id = f.latest().attachmentActions[0].id;
  await f.command({action:'quick',id});
  await f.until(() => pending);
  f.doc.querySelector('#nchatMore').hidden = true;
  pending.resolve({files:[{name:'迟到.txt',type:'text/plain',data:'YQ=='}]});
  await f.until(() => f.latest().attachmentActions.length === 0);
  assert.equal(f.latest().quickActions.length,0);
  assert.equal(f.latest().chips.filter(chip => chip.attachment).length,3);
  assert.ok(!f.calls.some(call => ['send','say'].includes(call.method)));
});

test('web attachment tiles anchor the OS input and keep library selection independent from local upload', async t => {
  const f = await createHarness(t,{respond(method) {
    if (method === 'libraryPick') return {name:'Library.txt',contentType:'text/plain',data:'QQ=='};
  }});
  const root = f.doc.querySelector('.work-composer');
  const actions = f.w.SoduWorkComposerQuickActions.forRoot(root);
  let input;
  f.w.HTMLInputElement.prototype.click = function() {input = this;};
  Object.defineProperty(f.w.navigator,'userAgent',{value:'iPhone',configurable:true});
  const placement = {doc:f.doc,rect:{left:110,top:680,width:82,height:52}};
  const select = slot => actions.activate(actions.attachments().find(item => item.slot === slot).id,placement);
  await select('photo');
  assert.equal(input.type,'file');
  assert.equal(input.accept,'image/*');
  assert.ok(input.multiple && input.isConnected);
  assert.equal(input.style.top,'680px');
  assert.equal(input.style.left,'110px');
  input.dispatchEvent(new f.w.Event('cancel'));
  assert.equal(input.isConnected,false);
  await select('camera');
  assert.equal(input.getAttribute('capture'),'environment');
  assert.equal(input.multiple,false);
  input.dispatchEvent(new f.w.Event('cancel'));
  input = null;
  await select('file');
  assert.equal(input,null);
  assert.deepEqual(Array.from(actions.attachments(),row => row.slot),['library','upload']);
  await select('upload');
  assert.equal(input.accept,'application/octet-stream');
  assert.ok(input.multiple);
  input.dispatchEvent(new f.w.Event('cancel'));
  await select('library');
  await f.until(() => f.latest().chips.some(chip => chip.title === 'Library.txt'));
  assert.equal(f.calls.filter(call => call.method === 'libraryPick').length,1);
  assert.ok(!f.calls.some(call => call.method === 'composerFiles'));
  actions.resetAttachments();
  assert.deepEqual(Array.from(actions.attachments(),row => row.slot),['camera','photo','file']);
});
