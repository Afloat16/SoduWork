'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {JSDOM} = require('jsdom');

class Element {
  constructor(tag) { this.tagName=tag; this.children=[]; this.dataset={}; this.isConnected=true; }
  append(...items) { for(const item of items){ item.parent=this; this.children.push(item); } }
  get parentElement() { return this.parent; }
  after(item) { item.parent=this.parent; this.parent.children.splice(this.parent.children.indexOf(this)+1,0,item); }
  setAttribute(name,value) { this[name]=value; }
  removeAttribute(name) { delete this[name]; }
  closest(selector) {
    const matches = selector.split(',').some(value => value === '.nmsg.ai' ? this.className === 'nmsg ai'
      : Object.hasOwn(this.dataset, value.slice(6,-1).replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase())));
    return matches ? this : this.parent?.closest(selector);
  }
  remove() { this.parent.children=this.parent.children.filter(item=>item!==this); this.isConnected=false; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const matches=node=>selector==='.nmsg.ai' ? node.className==='nmsg ai'
      : Object.hasOwn(node.dataset, selector.slice(6,-1).replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase()));
    return this.children.flatMap(node=>[...(matches(node)?[node]:[]),...node.querySelectorAll(selector)]);
  }
}
function fixture() {
  const root=new Element('main'), message=new Element('div');
  message.className='nmsg ai'; message.dataset={outputTask:'task',deliveryCurrent:'true'}; root.append(message);
  let state=null, active='view', calls=0, click;
  const window={NativeChat:{sessionInfo:()=>({ref:active})},ChatDeliveries:{decorate(){calls++;},isSettled:()=>true,outputRound:()=>1},
    ChatOutputLinks:{load:async()=>[]},soduWorkAPI:{conversationSession:{deliveryState:()=>state}}};
  const document={createElement:tag=>new Element(tag),getElementById:()=>root,addEventListener(type, handler){if(type==='click')click=handler;}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../../client/components/panels/chat-output-links.js'),'utf8'),{window,document});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../shared-conversation/output-adapter.js'),'utf8'),{window,document});
  const render=(files=[])=>window.ChatOutputLinks.decorate('<div class="nmsg ai">result</div>',files,'view',{cloudHandoff:{taskId:'task'}});
  const update=value=>{state=value && {round:1,executionRef:'run',...value};window.SoduWorkMobileOutputs.deliveryChanged('view');};
  return {window,root,message,render,update,setActive:value=>{active=value;},calls:()=>calls,
    click:button=>click({target:{closest:()=>button},preventDefault(){},stopImmediatePropagation(){}})};
}

test('attachment review follows the current authorized draft without bypassing known validation', async t => {
  const dom = new JSDOM('<main id="nchatList"><div class="nplugin-draft" data-plugin-draft-identity="id"><div class="nplugin-draft-copy"><span></span></div></div></main>', {runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, calls = [], notes = [];
  w.NativeChat = {sessionInfo: () => ({ref:'view'})};
  w.ChatOutputLinks = {decorate: html => html};
  w.soduWorkAPI = {conversationSession:{
    deliveryState: () => null,
    pluginDraft: async (...args) => {calls.push(args); throw Error('草稿已更新');},
  }};
  w.petSay = note => notes.push(note);
  w.eval(fs.readFileSync(path.join(__dirname, '../shared-conversation/output-adapter.js'), 'utf8'));
  const file = {pluginIdentity:'id',artifactId:'id',mobileAttachmentId:'original',pluginDraft:true};
  const render = async files => {
    w.ChatOutputLinks.decorate('', files, 'view');
    await Promise.resolve();
    return w.document.querySelector('[data-mobile-review-plugin-draft]');
  };
  for (const state of ['pending','invalid','repairing']) {
    assert.equal(await render([{...file,pluginValidation:{state}}]),null);
  }
  assert.equal(await render([{...file,pluginInstallable:false}]),null);
  assert.equal(await render([{...file,mobileAttachmentId:''}]),null);
  const button = await render([file]);
  assert.equal(button.textContent,'检查插件草稿');
  assert.equal(await render([file]),button);
  button.click(); await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[['view','id']]);
  assert.deepEqual(notes,['草稿已更新']);
  assert.equal(button.disabled,false);
  assert.equal(await render([]),null);
});
test('inline image clicks open the authorized attachment in the mobile viewer', async t => {
  const dom = new JSDOM('<main id="nchatList"><div data-output-image="image-id"><img></div></main>', {runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, calls = [];
  w.NativeChat = {sessionInfo: () => ({ref:'view'})};
  w.soduWorkAPI = {conversationSession: {
    deliveryState: () => null,
    artifactAction: async (...args) => {calls.push(args); return {ok:true};},
  }};
  w.ChatOutputLinks = {};
  w.eval(fs.readFileSync(path.join(__dirname, '../shared-conversation/output-adapter.js'), 'utf8'));
  const img = w.document.querySelector('img');
  img.dispatchEvent(new w.MouseEvent('click', {bubbles:true}));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['view', 'image-id', 'open']]);
  assert.equal(img.parentElement.disabled, false);
});

test('an empty unchanged file index still shows pending recovery and a later complete delivery',()=>{
  const f=fixture(); f.render(); assert.equal(f.calls(),0);
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'),null);
  f.update({state:'pending',retryable:true});
  const pending = f.root.querySelector('[data-mobile-delivery-status]').children[1].textContent;
  assert.match(pending, /服务端尚未确认成果已收集完成/);
  assert.doesNotMatch(pending, /正在整理|完成后可直接/);
  let buttons=f.root.querySelectorAll('[data-mobile-delivery-action]');
  assert.deepEqual(buttons.map(button=>button.dataset.mobileDeliveryAction),['sync']);
  f.update({state:'synced',delivery:{id:'bundle',entryPath:'index.html',filename:'website.zip'}});
  buttons=f.root.querySelectorAll('[data-mobile-delivery-action]');
  assert.deepEqual(buttons.map(button=>button.dataset.mobileDeliveryAction),['preview','download','saveLibrary']);
  assert.equal(f.root.querySelectorAll('[data-mobile-delivery-status]').length,1);
  assert.equal(f.calls(),0,'the real PC decorator skips an empty index; mobile status still updates');
});

test('failed collection offers retry but incomplete and removed output never invent download actions',()=>{
  const f=fixture();f.render();
  f.update({state:'failed',retryable:true,error:'文件尚未收齐'});
  assert.equal(f.root.querySelector('[data-mobile-delivery-action]').textContent,'重新收集成果');
  for(const state of ['incomplete','removed']){
    f.update({state,retryable:false,error:'不能下载'});
    assert.equal(f.root.querySelectorAll('[data-mobile-delivery-action]').length,0);
  }
});

test('unchanged delivery refresh retains the card and its expanded error state', () => {
  const f = fixture(); f.render();
  const receipt = {state:'failed',retryable:true,error:'Try again'};
  f.update(receipt);
  const card = f.root.querySelector('[data-mobile-delivery-status]');
  const details = card.querySelector('[data-mobile-delivery-error]');
  details.open = true;
  for (let i = 0; i < 4; i++) f.update({...receipt});
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), card);
  assert.equal(details.open, true);
  f.update({state:'synced',delivery:{id:'next',filename:'result.txt'}});
  assert.notEqual(f.root.querySelector('[data-mobile-delivery-status]'), card);
  assert.equal(f.root.querySelectorAll('[data-mobile-delivery-status]').length, 1);
});

test('receipt cards show file metadata instead of a multiline task prompt', () => {
  const f = fixture(); f.render();
  const delivery = {id: 'bundle', title: '双端云成果验收\n只在测试目录生成文件', filename: 'result.zip'};
  f.update({state: 'synced', delivery});
  const card = f.root.querySelector('[data-mobile-delivery-status]');
  assert.equal(card.children[1].textContent, '成果已收集，可查看或下载。');
  const file = card.querySelector('[data-mobile-delivery-file]');
  assert.equal(file.textContent, 'result.zip');
  assert.equal(file.translate, 'no');
  assert.equal(delivery.title, '双端云成果验收\n只在测试目录生成文件');
  f.update({state: 'synced', delivery: {id: 'bundle', title: delivery.title}});
  assert.equal(f.root.querySelector('[data-mobile-delivery-file]'), null);
  assert.deepEqual(f.root.querySelectorAll('[data-mobile-delivery-action]').map(b=>b.dataset.mobileDeliveryAction), ['preview','download','saveLibrary']);
});

test('collection failures preserve diagnostics in closed details without claiming success', () => {
  const f = fixture(); f.render();
  f.update({state: 'failed', retryable: true, error: '成果字段不正确：title'});
  const card = f.root.querySelector('[data-mobile-delivery-status]');
  assert.equal(card.children[1].textContent, '成果尚未收集完成，请查看错误详情。');
  const details = card.querySelector('[data-mobile-delivery-error]');
  assert.equal(details.tagName, 'details');
  assert.notEqual(details.open, true);
  assert.equal(details.children[1].textContent, '成果字段不正确：title');
  assert.equal(details.children[1].translate, 'no');
  assert.deepEqual(card.querySelectorAll('[data-mobile-delivery-action]').map(node => node.dataset.mobileDeliveryAction), ['sync']);
});

test('late delivery state cannot cross a closed view, another task or a historical message',()=>{
  for(const block of ['closed','different-view','different-task','historical']){
    const f=fixture(); f.render();
    if(block==='closed')f.root.isConnected=false;
    if(block==='different-view')f.setActive('another');
    if(block==='different-task')f.message.dataset.outputTask='another';
    if(block==='historical')f.message.dataset.deliveryCurrent='false';
    f.update({state:'synced',delivery:{id:'bundle',entryPath:'index.html'}});
    assert.equal(f.root.querySelector('[data-mobile-delivery-status]'),null,block);
  }
});


test('a settled receipt adds preview to an existing current card exactly once', () => {
  const f=fixture(), card=new Element('section');card.dataset.delivery='owned';f.message.append(card);
  f.render();
  f.window.ChatDeliveries.decorate(f.root,[], 'view', {cloudHandoff:{taskId:'task'}});
  assert.deepEqual(card.querySelectorAll('[data-mobile-delivery-action]').map(node=>node.dataset.mobileDeliveryAction),['download','saveLibrary']);
  f.update({state:'synced',delivery:{id:'bundle',entryPath:'index.html'}});
  f.update({state:'synced',delivery:{id:'bundle',entryPath:'index.html'}});
  assert.deepEqual(card.querySelectorAll('[data-mobile-delivery-action]').map(node=>node.dataset.mobileDeliveryAction),['download','saveLibrary','preview']);
});

test('historical and another task cards never receive current delivery actions', () => {
  for (const mismatch of ['historical','other-task']) {
    const f=fixture(), card=new Element('section');card.dataset.delivery='old';f.message.append(card);
    if(mismatch==='historical')f.message.dataset.deliveryCurrent='false';
    else f.message.dataset.outputTask='other-task';
    f.window.ChatDeliveries.decorate(f.root,[], 'view', {cloudHandoff:{taskId:'task'}});
    assert.equal(card.querySelectorAll('[data-mobile-delivery-action]').length,0);
  }
});

test('plugin draft actions distinguish the original PC from enterprise cloud review', () => {
  const f = fixture();
  const button = new Element('button'); button.dataset.installPluginDraft = 'draft';
  button.textContent = '检查并安装'; f.root.append(button);
  f.render(); f.window.SoduWorkMobileOutputs.deliveryChanged('view');
  assert.equal(button.textContent, '检查插件草稿');
  f.window.SoduWorkMobileSession = {executionTarget: () => ({runnerKind: 'work-computer'})};
  f.window.SoduWorkMobileOutputs.deliveryChanged('view');
  assert.equal(button.textContent, '检查并安装');
  f.window.SoduWorkMobileSession.executionTarget = () => ({runnerKind: 'cloud'});
  f.window.SoduWorkMobileOutputs.deliveryChanged('view');
  assert.equal(button.textContent, '检查并提交审核');
});

test('a unique plugin draft in a settled delivery exposes the review action', () => {
  const f = fixture(); f.render();
  f.update({state:'synced', delivery:{id:'bundle', files:[{path:'soduwork-plugin-draft.json',size:10}]}});
  assert.deepEqual(f.root.querySelectorAll('[data-mobile-delivery-action]').map(b=>b.dataset.mobileDeliveryAction), ['draft','download']);
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]').children[0].textContent, '插件草稿');
  f.update({state:'synced', delivery:{id:'bundle', files:[{path:'soduwork-plugin-draft.json'},{path:'other/soduwork-plugin-draft.json'}]}});
  assert.deepEqual(f.root.querySelectorAll('[data-mobile-delivery-action]').map(b=>b.dataset.mobileDeliveryAction), ['preview','download','saveLibrary']);
});

test('a plugin-only bundle does not duplicate its installation card or expose internal support files', () => {
  const f = fixture(), card = new Element('section'), install = new Element('button');
  card.dataset.delivery = 'bundle'; install.dataset.installPluginDraft = 'draft';
  f.message.append(install, card); f.render();
  f.update({state:'synced', delivery:{id:'bundle', files:[
    {path:'soduwork-plugin-draft.json'}, {path:'.soduwork/delivery.json'},
    {path:'.soduwork/plugins/plugin-builder/checksum/references/plugin-locales.md'},
  ]}});
  assert.equal(f.message.querySelector('[data-delivery]'), null);
  assert.equal(f.message.querySelectorAll('[data-install-plugin-draft]').length, 1);
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), null);
});

test('plugin drafts alongside real user files keep download and preview access', () => {
  const f = fixture(); f.render();
  f.update({state:'synced', delivery:{id:'bundle', files:[
    {path:'soduwork-plugin-draft.json'}, {path:'report.html'},
  ]}});
  assert.deepEqual(f.root.querySelectorAll('[data-mobile-delivery-action]').map(b=>b.dataset.mobileDeliveryAction), ['preview','download','saveLibrary','draft']);
});

test('saving a delivery uses the current session and blocks duplicate clicks until confirmed', async () => {
  const f=fixture(), requests=[]; let finish;
  f.window.soduWorkAPI.conversationSession.deliveryAction=(ref, action)=>{
    requests.push({ref,action}); return new Promise(resolve=>{finish=resolve;});
  };
  f.render(); f.update({state:'synced',delivery:{id:'bundle',filename:'result.zip'}});
  const button=f.root.querySelectorAll('[data-mobile-delivery-action]').find(node=>node.dataset.mobileDeliveryAction==='saveLibrary');
  assert.equal(button.textContent,'保存到资料库');
  const pending=f.click(button);
  assert.equal(button.disabled,true); assert.equal(button['aria-busy'],'true');
  await f.click(button);
  assert.deepEqual(requests,[{ref:'view',action:'saveLibrary'}]);
  finish({ok:true}); await pending;
  assert.equal(button.disabled,false); assert.equal(button['aria-busy'],undefined);
});

test('a failed library save reports the failure and leaves the action available for retry', async () => {
  const f=fixture(), notices=[];
  f.window.petSay=message=>notices.push(message);
  f.window.soduWorkAPI.conversationSession.deliveryAction=async()=>({ok:false,reason:'保存失败，请重试'});
  f.render(); f.update({state:'synced',delivery:{id:'bundle'}});
  const button=f.root.querySelectorAll('[data-mobile-delivery-action]').find(node=>node.dataset.mobileDeliveryAction==='saveLibrary');
  await f.click(button);
  assert.deepEqual(notices,['保存失败，请重试']);
  assert.equal(button.disabled,false); assert.equal(button['aria-busy'],undefined);
});

test('library receipt redraws the saved check without saving again, and deletion clears it', () => {
  const f=fixture();let saved={saved:true,location:'电脑资料库'};
  f.window.soduWorkAPI.conversationSession.libraryState=()=>saved;
  f.render();f.update({state:'synced',delivery:{id:'bundle',revision:'v1'}});
  let button=f.root.querySelectorAll('[data-mobile-delivery-action]').find(node=>node.dataset.mobileDeliveryAction==='saveLibrary');
  assert.equal(button.textContent,'✓ 已保存到电脑资料库');assert.equal(button.disabled,true);assert.equal(button.title,'电脑资料库');
  saved={saved:true,location:'服务器资料库'};f.window.SoduWorkMobileOutputs.deliveryChanged('view');
  button=f.root.querySelectorAll('[data-mobile-delivery-action]').find(node=>node.dataset.mobileDeliveryAction==='saveLibrary');
  assert.equal(button.textContent,'✓ 已保存到服务器资料库');
  saved={saved:false,verified:true};f.window.SoduWorkMobileOutputs.deliveryChanged('view');
  button=f.root.querySelectorAll('[data-mobile-delivery-action]').find(node=>node.dataset.mobileDeliveryAction==='saveLibrary');
  assert.equal(button.textContent,'保存到资料库');assert.equal(button.disabled,false);
});

test('re-collected unchanged bytes retain the original attachment identity across rounds', async () => {
  const f=fixture(), hash='a'.repeat(64);
  const row=(id,round,extra={})=>({id,filename:'result.txt',size:5,role:'output',sourceRef:'run',
    evidenceMeta:{round,sha256:hash},...extra});
  const originals=[row('second',2),row('first',1)];
  const normalize=rows=>f.window.SoduWorkMobileOutputs.normalize('task',rows);
  assert.equal((await normalize(originals))[0].mobileAttachmentId,'first');
  for (const replacement of [row('changed',3,{evidenceMeta:{round:3,sha256:'b'.repeat(64)}}),
    row('another-run',3,{sourceRef:'other'}),row('unknown',3,{evidenceMeta:{round:3}})]) {
    assert.equal((await normalize([...originals,replacement]))[0].mobileAttachmentId,replacement.id);
  }
  assert.equal((await normalize([...originals,row('another-path',2,{filename:'another.txt'})])).length,2);
  assert.equal((await normalize([row('first',1),row('changed',2,{evidenceMeta:{round:2,sha256:'b'.repeat(64)}}),
    row('restored',3)]))[0].mobileAttachmentId,'restored','A to B to A is a new version');
  assert.equal((await normalize([row('first',1),row('unknown',2,{evidenceMeta:{round:2}}),
    row('verified-again',3)]))[0].mobileAttachmentId,'verified-again','unknown bytes break an unchanged run');
});

test('a text continuation does not revive a delivery already shown in an earlier reply', () => {
  const f=fixture(), old=new Element('div'), card=new Element('section'), link=new Element('button');
  old.className='nmsg ai';old.dataset={outputTask:'task',deliveryCurrent:'false',deliveryFinal:'true'};
  card.dataset.delivery='old';link.dataset.openApp='original-file';card.append(link);old.append(card);
  f.root.children.unshift(old);old.parent=f.root;
  f.update({state:'synced',delivery:{id:'unchanged',filename:'result.txt'}});
  f.window.ChatDeliveries.decorate(f.root,[{artifactId:'original-file',role:'output',primary:true}],
    'view',{cloudHandoff:{taskId:'task'}});
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'),null);
  assert.equal(old.querySelector('[data-delivery]'),card);
  // A genuinely different output must still have a visible card.
  f.update({state:'synced',delivery:{id:'new-version',filename:'result.txt'}});
  f.window.ChatDeliveries.decorate(f.root,[{artifactId:'changed-file',role:'output',primary:true}],
    'view',{cloudHandoff:{taskId:'task'}});
  assert.notEqual(f.root.querySelector('[data-mobile-delivery-status]'),null);
});

test('inline file mentions stay preview links while delivery rows retain individual saves', async t => {
  const dom = new JSDOM('<main id="nchatList"></main>', {runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.getElementById('nchatList');
  w.NativeChat = {sessionInfo:() => ({ref:'view'})};
  w.soduWorkAPI = {conversationSession:{deliveryState:() => null}};
  for (const file of ['../../client/components/panels/chat-output-links.js', '../../client/components/panels/chat-deliveries.js', '../shared-conversation/output-adapter.js']) {
    w.eval(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  }
  const link = '<a data-open-app="report">requirement-main-1106.txt</a>';
  root.innerHTML = `<div class="nmsg ai" data-output-task="task" data-delivery-final="true" data-delivery-current="true">
    <div class="nmd"><p>${link}<button data-mobile-save-artifact="report">保存</button></p>
    <p><code>9147 ${link}</code></p><table><tbody><tr><td>${link}</td><td>满足</td></tr></tbody></table></div></div>`;
  const files = await w.SoduWorkMobileOutputs.normalize('task', [{id:'report', filename:'requirement-main-1106.txt', size:9147, role:'output', sourceRef:'run'}]);
  for (let pass = 0; pass < 2; pass++) {
    w.ChatDeliveries.decorate(root, files, 'view', {status:'idle', cloudHandoff:{taskId:'task'}});
    assert.equal(root.querySelectorAll('.nmd [data-mobile-save-artifact]').length, 0);
    assert.equal(root.querySelectorAll('.nmd [data-open-app="report"]').length, 3, 'preview links remain usable');
    const rows = root.querySelector('[data-delivery] .ndelivery-files');
    assert.ok(rows, 'the real renderer creates a delivery file list');
    assert.equal(rows.querySelectorAll('[data-mobile-save-artifact]').length, rows.querySelectorAll('[data-open-app]').length);
    assert.ok(rows.querySelector('[data-mobile-save-artifact]'), 'individual file saving is preserved');
    assert.equal(root.querySelectorAll('[data-mobile-delivery-action="saveLibrary"]').length, 1);
  }
});

test('real desktop delivery renderer keeps one mobile card after unchanged continuation and reopen', async t => {
  const dom=new JSDOM('<main id="nchatList"></main>',{runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.getElementById('nchatList');
  w.NativeChat={sessionInfo:()=>({ref:'view'})};
  w.soduWorkAPI={conversationSession:{deliveryState:()=>({state:'synced',delivery:{id:'receipt',filename:'result.txt'}})}};
  for (const file of ['../../client/components/panels/chat-output-links.js','../../client/components/panels/chat-deliveries.js','../shared-conversation/output-adapter.js']) {
    w.eval(fs.readFileSync(path.join(__dirname,file),'utf8'));
  }
  const message=current=>`<div class="nmsg ai" data-output-task="task" data-delivery-final="true" data-delivery-current="${current}"><p>result</p></div>`;
  const row=(id,round,hash='a')=>({id,filename:'result.txt',size:5,role:'output',sourceRef:'run',
    createdAt:`2026-11-06T05:4${round}:00Z`,evidenceMeta:{round,sha256:hash.repeat(64)}});
  const snapshot={status:'idle',cloudHandoff:{taskId:'task'}};
  root.innerHTML=message(true);
  const original=await w.SoduWorkMobileOutputs.normalize('task',[row('first',1)]);
  w.ChatDeliveries.decorate(root,original,'view',snapshot);
  assert.equal(root.querySelectorAll('.ndelivery').length,1);
  root.firstElementChild.dataset.deliveryCurrent='false';
  root.insertAdjacentHTML('beforeend',message(true));
  const repeated=await w.SoduWorkMobileOutputs.normalize('task',[row('second',2),row('first',1)]);
  w.ChatDeliveries.decorate(root,repeated,'view',snapshot);
  assert.equal(root.querySelectorAll('.ndelivery').length,1);
  assert.equal(root.lastElementChild.querySelector('.ndelivery'),null,'text reply has no repeated card');
  root.innerHTML=message(false)+message(true);
  w.ChatDeliveries.decorate(root,repeated,'reopened',snapshot);
  assert.equal(root.querySelectorAll('.ndelivery').length,1,'reopen has one deliverable');
  root.lastElementChild.dataset.deliveryCurrent='false';root.insertAdjacentHTML('beforeend',message(true));
  const changed=await w.SoduWorkMobileOutputs.normalize('task',[row('first',1),row('second',2),row('third',3,'b')]);
  w.ChatDeliveries.decorate(root,changed,'reopened',snapshot);
  assert.equal(root.querySelectorAll('.ndelivery').length,2,'changed bytes still create a new result');
});

test('cold reconnect anchors unchanged collected files to their original round', async t => {
  const dom = new JSDOM('<main id="nchatList"></main>', {runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.getElementById('nchatList');
  let receipt = {state:'pending', retryable:true};
  w.NativeChat = {sessionInfo:() => ({ref:'view'})};
  w.soduWorkAPI = {conversationSession:{deliveryState:() => receipt}};
  for (const file of ['../../client/components/panels/chat-output-links.js', '../../client/components/panels/chat-deliveries.js', '../shared-conversation/output-adapter.js']) {
    w.eval(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  }
  const row = (id, round, hash='a') => ({id,filename:'result.zip',size:492,role:'output',sourceRef:'run',
    evidenceMeta:{round,sha256:hash.repeat(64)}});
  const files = await w.SoduWorkMobileOutputs.normalize('task', [row('old',6),row('recollected',7)]);
  const snapshot = {status:'idle',cloudHandoff:{taskId:'task'},messages:[{role:'assistant',round:6},{role:'assistant',round:7}]};
  const html = '<div class="nmsg ai" data-chat-node="message:0" data-output-task="task" data-delivery-final="true" data-delivery-current="false">Files ready</div>' +
    '<div class="nmsg ai" data-chat-node="message:1" data-output-task="task" data-delivery-final="true" data-delivery-current="true">RECONNECT-1109-OK</div>';
  for (const state of ['pending','synced']) {
    receipt = {state,retryable:state==='pending',delivery:state==='synced'?{id:'bundle',filename:'result.zip'}:null};
    root.innerHTML = html;
    w.ChatDeliveries.decorate(root, files, 'view', snapshot);
    assert.ok(root.firstElementChild.querySelector('[data-delivery]'), 'original round retains its downloadable files');
    assert.equal(root.lastElementChild.querySelector('.ndelivery'), null, 'text-only round has no bundle or fallback');
    assert.equal(root.querySelectorAll('.ndelivery').length, 1);
  }
  root.innerHTML = html;
  const changed = await w.SoduWorkMobileOutputs.normalize('task', [row('old',6),row('changed',7,'b')]);
  w.ChatDeliveries.decorate(root, changed, 'changed-view', snapshot);
  assert.ok(root.lastElementChild.querySelector('[data-delivery]'), 'a genuinely changed file remains visible');
});

test('retained cards bind package clicks and saved labels to their original attachment turn', async t => {
  const dom = new JSDOM('<main id="nchatList"></main>', {runScripts: 'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.getElementById('nchatList'), calls = [];
  let state = {state: 'synced', round: 1, executionRef: 'run', delivery: {id: 'old', revision: 'v1'}};
  w.NativeChat = {sessionInfo: () => ({ref: 'view'})};
  w.soduWorkAPI = {conversationSession: {deliveryState: () => state, libraryState: () => ({saved: true}),
    deliveryAction: async (ref, action, selected) => {calls.push({ref, action, selected: {...selected}}); return {ok: true};}}};
  for (const file of ['../../client/components/panels/chat-output-links.js', '../../client/components/panels/chat-deliveries.js', '../shared-conversation/output-adapter.js']) {
    w.eval(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  }
  const message = '<div class="nmsg ai" data-output-task="task" data-delivery-final="true" data-delivery-current="true">Ready</div>';
  const snapshot = {status: 'idle', cloudHandoff: {taskId: 'task'}};
  const rows = [{id: 'old-file', filename: 'old.txt', role: 'output', sourceRef: 'run', evidenceMeta: {round: 1}}];
  root.innerHTML = message;
  w.ChatDeliveries.decorate(root, await w.SoduWorkMobileOutputs.normalize('task', rows), 'view', snapshot);
  const old = root.querySelector('[data-delivery]');
  root.firstElementChild.dataset.deliveryCurrent = 'false'; root.insertAdjacentHTML('beforeend', message);
  rows.push({id: 'new-file', filename: 'new.txt', role: 'output', sourceRef: 'run', evidenceMeta: {round: 2}});
  state = {state: 'synced', round: 2, executionRef: 'run', delivery: {id: 'new', revision: 'v2'}};
  w.ChatDeliveries.decorate(root, await w.SoduWorkMobileOutputs.normalize('task', rows), 'view', snapshot);
  const save = old.querySelector('[data-mobile-delivery-action="saveLibrary"]');
  assert.equal(save.disabled, false, 'the current receipt cannot mark the old package as saved');
  old.querySelector('[data-mobile-delivery-action="download"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ref: 'view', action: 'download', selected: {round: 1, executionRef: 'run'}}]);
});

function fallbackFixture(t) {
  const dom = new JSDOM('<main id="nchatList"><article class="nmsg ai" data-chat-node="message:0" data-output-task="task" data-delivery-final="true" data-delivery-current="true">Ready</article></main>', {runScripts: 'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.getElementById('nchatList'), calls = [];
  let receipt;
  w.NativeChat = {sessionInfo: () => ({ref: 'view'})};
  w.soduWorkAPI = {conversationSession: {deliveryState: () => receipt,
    deliveryAction: async (ref, action, selected) => {calls.push({ref, action, selected: {...selected}}); return {ok: true};}}};
  for (const file of ['../../client/components/panels/chat-output-links.js', '../../client/components/panels/chat-deliveries.js', '../shared-conversation/output-adapter.js']) {
    w.eval(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  }
  const render = (round, state, user, canSend) => {
    receipt = state;
    const messages = [...(user ? [user] : []), {role: 'assistant', ...(round ? {round} : {})}];
    root.querySelector('.nmsg.ai').dataset.chatNode = 'message:' + (messages.length - 1);
    const snapshot = {status: 'idle', cloudHandoff: {taskId: 'task'}, mobileAccess: {canSend}, messages};
    // Set the real adapter's remembered snapshot, then deliver the receipt
    // without rebuilding the transcript, as an asynchronous poll would do.
    w.ChatOutputLinks.decorate(root.innerHTML, [], 'view', snapshot);
    w.SoduWorkMobileOutputs.deliveryChanged('view');
    return snapshot;
  };
  return {w, root, calls, render};
}
const fallbackReceipt = round => ({state: 'synced', round, executionRef: 'run',
  delivery: {id: 'package-' + round, revision: 'v' + round, filename: 'round-' + round + '.zip'}});

test('retained fallback keeps its selected version and is discarded on a mismatched poll', async t => {
  const f = fallbackFixture(t), receipt = fallbackReceipt(1);
  f.render(1, receipt);
  const first = f.root.querySelector('[data-mobile-delivery-status]');
  const download = first.querySelector('[data-mobile-delivery-action="download"]');
  download.focus();
  for (let i = 0; i < 3; i++) f.render(1, {...receipt, delivery: {...receipt.delivery}});
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), first);
  assert.equal(f.w.document.activeElement, download);
  download.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls[0].selected.revision, 'v1');
  f.render(1, fallbackReceipt(2));
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), null);
  assert.equal(first.isConnected, false);
  f.render(2, fallbackReceipt(2));
  const second = f.root.querySelector('[data-mobile-delivery-status]');
  assert.notEqual(second, first);
  second.querySelector('[data-mobile-delivery-action="download"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls[1].selected.revision, 'v2');
  f.render(2, {...fallbackReceipt(2), round: undefined});
  const passive = f.root.querySelector('[data-mobile-delivery-status]');
  assert.notEqual(passive, second);
  assert.equal(passive.querySelector('[data-mobile-delivery-action]'), null);
  assert.deepEqual(JSON.parse(passive.dataset.mobileDeliverySelection), {});
});

test('only the matching builder turn offers to continue after an empty receipt, with no install action', async t => {
  const f = fallbackFixture(t), empty = {state: 'empty', round: 1, executionRef: 'run'};
  const builder = {role: 'user', round: 1, plugins: [{pluginId: 'local:plugin-builder'}]};
  let picked = 0;
  f.w.SoduWorkMobileComposerActions = {async continuePlugin(allowed) {assert.equal(allowed(), true); picked++;}};
  f.render(1, empty, builder, true);
  assert.match(f.root.textContent, /本轮未生成草稿文件/);
  f.render(1, empty, {role:'user', round:1, plugins:[], mobileRequestedPluginDraft:true}, true);
  assert.match(f.root.textContent, /本轮未生成草稿文件/);
  assert.equal(f.root.querySelector('[data-mobile-plugin-draft],[data-install-plugin-draft]'), null);
  f.root.querySelector('[data-mobile-continue-plugin]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(picked, 1);
  assert.equal(f.calls.length, 0);
  let finish;
  f.w.SoduWorkMobileComposerActions.continuePlugin = async allowed => {
    await new Promise(resolve => {finish = resolve;});
    if (allowed()) picked++;
  };
  f.root.querySelector('[data-mobile-continue-plugin]').click();
  f.root.querySelector('[data-mobile-delivery-status]').remove();
  f.render(1, empty, builder, true);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(picked, 2, 'a redraw of the same available receipt keeps the pending selection');
  f.root.querySelector('[data-mobile-continue-plugin]').click();
  f.render(2, {...empty, round: 2}, {...builder, round: 2}, true);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(picked, 2, 'a late catalog cannot select a helper for a different turn');
  f.render(1, empty, builder, false);
  assert.equal(f.root.querySelector('[data-mobile-continue-plugin]'), null);
  for (const [round, receipt, user] of [[2, empty, builder], [1, {...empty, round: 2}, builder],
    [1, empty, {role: 'user', round: 1, plugins: []}]]) {
    f.render(round, receipt, user, true);
    assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), null);
  }
  f.render(1, {...empty, state: 'synced', delivery: {id:'draft', revision:'v1', files:[{path:'soduwork-plugin-draft.json'}]}}, builder, true);
  f.root.querySelector('[data-mobile-plugin-draft]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, [{ref: 'view', action: 'draft', selected: {
    round: 1, executionRef: 'run', deliveryId: 'draft', revision: 'v1'}}]);
  assert.equal(f.root.querySelector('[data-mobile-continue-plugin]'), null);
});

test('empty-index fallback rejects both newer receipts and late receipts from a previous reply', async t => {
  const f = fallbackFixture(t);
  for (const [messageRound, receiptRound] of [[1, 2], [2, 1]]) {
    f.render(messageRound, fallbackReceipt(receiptRound));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), null);
    assert.equal(f.root.querySelector('[data-mobile-delivery-action]'), null);
  }
  assert.equal(f.calls.length, 0);
});

test('matching reply arrival restores fallback actions and pins the displayed receipt', async t => {
  const f = fallbackFixture(t);
  f.render(1, fallbackReceipt(2));
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), null);
  f.render(2, fallbackReceipt(2));
  const card = f.root.querySelector('[data-mobile-delivery-status]');
  assert.ok(card);
  card.querySelector('[data-mobile-delivery-action="download"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, [{ref: 'view', action: 'download', selected: {
    round: 2, executionRef: 'run', deliveryId: 'package-2', revision: 'v2'}}]);
});

test('missing message or receipt identity keeps legacy fallback passive until matching evidence arrives', async t => {
  const f = fallbackFixture(t);
  for (const [messageRound, state] of [[0, fallbackReceipt(2)], [2, {...fallbackReceipt(2), round: undefined}],
    [2, {state: 'pending', retryable: true}], [0, {state: 'pending', retryable: true}]]) {
    f.render(messageRound, state);
    const card = f.root.querySelector('[data-mobile-delivery-status]');
    assert.ok(card);
    assert.match(card.textContent, /服务端尚未确认成果已收集完成/);
    assert.equal(card.querySelector('[data-mobile-delivery-action]'), null);
    assert.equal(card.querySelector('[data-mobile-delivery-file]'), null);
    assert.deepEqual(JSON.parse(card.dataset.mobileDeliverySelection), {});
  }
  f.render(2, {state: 'pending', round: 2, executionRef: 'run', retryable: true});
  assert.equal(f.root.querySelector('[data-mobile-delivery-action]').dataset.mobileDeliveryAction, 'sync');
  f.render(2, fallbackReceipt(2));
  assert.equal(f.root.querySelectorAll('[data-mobile-delivery-action]').length, 3);
});

test('a mismatched plugin receipt cannot remove an existing attachment card', async t => {
  const f = fallbackFixture(t), files = await f.w.SoduWorkMobileOutputs.normalize('task', [
    {id: 'original', filename: 'report.txt', size: 3, role: 'output', sourceRef: 'run', evidenceMeta: {round: 1}},
  ]);
  const snapshot = f.render(1, null);
  f.w.ChatDeliveries.decorate(f.root, files, 'view', snapshot);
  const original = f.root.querySelector('[data-delivery]');
  assert.ok(original?.querySelector('[data-open-app]'), f.root.innerHTML);
  f.render(1, {...fallbackReceipt(2), delivery: {id: 'new-plugin', revision: 'plugin-v2', files: [{path: 'soduwork-plugin-draft.json'}]}});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.root.querySelector('[data-delivery]'), original);
  assert.ok(original.querySelector('[data-open-app]'));
  assert.equal(f.root.querySelector('[data-mobile-delivery-status]'), null);
});
