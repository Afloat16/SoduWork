'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {IDBFactory} = require('fake-indexeddb');
const {createHarness} = require('./native-composer-harness.cjs');
const target = {runnerId:'fixture-pc',runnerKind:'work-computer',name:'Test computer'};
const plugin = {pluginId:'desktop:fixture-pc:fixture-checksum:local:plugin-builder',clientId:'fixture-client',
  name:'Fixture plugin builder',version:'1',personal:true,installed:true,enabled:true,
  conversationUse:{available:true},entrypoints:{conversation:true},instructions:'Never persist runtime instructions'};
const seed = {pluginId:plugin.pluginId,clientId:plugin.clientId,target};
const ready = extra => ({scope:'fixture:owner',identity:'fixture:owner:device',taskId:'',nativeComposer:true,locale:'zh-CN',executionMode:'cloud',...extra});
const file = {name:'material.txt',type:'text/plain',data:Buffer.from('Original fixture bytes').toString('base64')};
async function boot(t,{info={},catalog=[plugin],respond,...options}={}) {
  return createHarness(t,{...options,respond(method,args,w) {
    const result=respond?.(method,args,w);
    if(result!==undefined)return result;
    if(method==='ready')return ready(info);
    if(method==='plugins')return {ok:true,items:catalog};
  }});
}
const edit = (f,text) => f.command({action:'edit',edit:1,text,start:text.length,end:text.length});
const send = f => f.command({action:'click',id:f.latest().toolbar.find(row=>row.slot==='send').id});
const pluginChip = f => f.latest().chips.find(row=>JSON.stringify(row).includes(plugin.name));
test('typing during creation keeps the edit and a restored creation still carries its builder intent', async t => {
  const db = new IDBFactory();
  let release, loading = true;
  const first = await boot(t, {indexedDB:db, respond(method) {
    if (method === 'plugins' && loading) return new Promise(resolve => {release = resolve;});
  }});
  assert.equal(first.calls.filter(row => row.method === 'plugins').length, 0,
    'opening an empty composer does not fetch the paired computer plugin catalog');
  first.w.SoduWorkMobileSession.setDraftTarget(target);
  const selecting = first.w.SoduWorkMobileComposerActions.select('work.plugin.create', {preserveDraft:true});
  await first.until(() => Boolean(release));
  await edit(first, 'Return the input word');
  await send(first);
  assert.equal(first.calls.filter(row => row.method === 'send').length, 0);
  loading = false;
  release({items:[plugin]});
  assert.ok(await selecting);
  await first.until(() => pluginChip(first));
  assert.equal(first.latest().text, 'Return the input word');
  await first.w.SoduWorkMobileDrafts.flush();
  const storage = first.storage();
  await first.close();
  const reopened = await boot(t, {indexedDB:db, storage, respond(method) {
    if (method === 'send') return {ok:true, taskId:'restored-creation', ref:'first'};
  }});
  await reopened.until(() => pluginChip(reopened));
  await send(reopened);
  await reopened.until(() => reopened.calls.some(row => row.method === 'send'));
  const sent = reopened.calls.find(row => row.method === 'send').args;
  assert.equal(sent.text, '制作插件：Return the input word');
  assert.equal(sent.userText, 'Return the input word');
  assert.equal(sent.plugins[0].pluginId, plugin.pluginId);
  assert.equal(sent.plugins[0].mobileBuilderAction, undefined);
});

async function stored(t) {
  const db=new IDBFactory(),first=await boot(t,{indexedDB:db,info:{initialPlugin:seed}});
  await first.until(()=>pluginChip(first));
  await edit(first,'Keep the selected plugin');
  await first.command({action:'files',files:[file]});
  await first.w.SoduWorkMobileDrafts.flush();
  const storage=first.storage(); await first.close();
  return {indexedDB:db,storage};
}

test('refresh restores the selected plugin identity and sends it with the original text, target and bytes',async t=>{
  const db=new IDBFactory(), catalogReplies=[]; let pendingCatalog=true;
  const first=await boot(t,{indexedDB:db,info:{initialPlugin:seed,initialDraft:'Keep the selected plugin'},respond(method){
    if(method==='plugins'&&pendingCatalog)return new Promise(resolve=>{catalogReplies.push(resolve);});
  }});
  await first.until(()=>catalogReplies.length>0);
  assert.equal(first.w.SoduWorkMobileInitialPluginPending,true);
  const opened=await first.w.soduWorkAPI.conversationSession.open({adapterId:'pi'});
  assert.equal(opened.ok,false); assert.match(opened.reason,/正在准备所选插件/);
  assert.equal(first.calls.filter(row=>row.method==='send').length,0);
  pendingCatalog=false; for(const resolve of catalogReplies.splice(0))resolve({items:[plugin]});
  await first.until(()=>pluginChip(first)&&!first.w.SoduWorkMobileInitialPluginPending);
  await first.command({action:'files',files:[file]}); await first.w.SoduWorkMobileDrafts.flush();
  const storage=first.storage(); await first.close();
  const f=await boot(t,{indexedDB:db,storage,respond(method){if(method==='send')return {ok:true,taskId:'plugin-task'};}});
  assert.ok(pluginChip(f),'the selected plugin chip must survive a full page reload');
  assert.equal(f.latest().text,'Keep the selected plugin');
  const row=await f.w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','new');
  assert.equal(row.value.plugins[0].pluginId,plugin.pluginId);
  assert.equal(row.value.plugins[0].clientId,plugin.clientId);
  assert.equal(row.value.plugins[0].instructions,undefined);
  await send(f); await f.until(()=>f.calls.some(row=>row.method==='send'));
  const sent=f.calls.find(row=>row.method==='send').args;
  assert.equal(sent.plugins[0].pluginId,plugin.pluginId);
  assert.equal(sent.targetRunnerId,'fixture-pc');
  assert.equal(sent.text,'Keep the selected plugin');
  assert.equal(sent.files[0].data,file.data);
  assert.deepEqual(f.errors,[]);
});

test('a restored plugin cannot silently become ordinary chat when its immutable version is missing',async t=>{
  const options=await stored(t),f=await boot(t,{...options,catalog:[{...plugin,pluginId:plugin.pluginId.replace('fixture-checksum','new-checksum')}]});
  await send(f);
  assert.equal(f.calls.filter(row=>row.method==='send').length,0);
  assert.ok(pluginChip(f)); assert.equal(f.latest().text,'Keep the selected plugin');
  assert.ok(f.latest().chips.some(row=>row.title===file.name));
  assert.match(f.doc.querySelector('#conversationNotice').textContent,/插件.*(变化|不可用|核对)/);
});

test('a plugin-only draft survives reload and removing it persists an empty tombstone',async t=>{
  const db=new IDBFactory(),first=await boot(t,{indexedDB:db,info:{initialPlugin:seed}});
  await first.until(()=>pluginChip(first)); await first.w.SoduWorkMobileDrafts.flush();
  const storage=first.storage(); await first.close();
  const f=await boot(t,{indexedDB:db,storage}); assert.ok(pluginChip(f));
  const remove=pluginChip(f).children.find(row=>row.kind==='button');
  assert.ok(remove,'restored plugin remains removable through the native composer');
  await f.command({action:'click',id:remove.id}); await f.w.SoduWorkMobileDrafts.flush();
  assert.equal(pluginChip(f),undefined);
  const cleared=f.storage(); await f.close();
  const next=await boot(t,{indexedDB:db,storage:cleared});
  assert.equal(pluginChip(next),undefined);
  assert.equal((await next.w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','new')).value,null);
});

test('another identity and an explicit new conversation never restore the previous plugin',async t=>{
  const options=await stored(t);
  const other=await boot(t,{...options,info:{identity:'fixture:other:device',scope:'fixture:other'}});
  assert.equal(pluginChip(other),undefined); assert.equal(other.latest().text,''); await other.close();
  const cleared=await boot(t,{...options,info:{clearNewDraft:true,discardDraftId:'new'}});
  assert.equal(pluginChip(cleared),undefined); assert.equal(cleared.latest().text,'');
  assert.deepEqual(cleared.latest().chips,[]);
});

test('reconnected clients, disabled plugins and unavailable catalogs preserve the draft and can be retried safely',async t=>{
  const options=await stored(t); let mode='client';
  const f=await boot(t,{...options,respond(method){
    if(method==='plugins'){
      if(mode==='offline')throw Error('fixture catalog offline');
      return {items:[{...plugin,...(mode==='client'?{clientId:'another-client'}:mode==='disabled'?{enabled:false}:{})}]};
    }
    if(method==='send')return {ok:true,taskId:'retried-plugin-task'};
  }});
  for(const failure of ['client','disabled','offline']){
    mode=failure; await send(f);
    await f.until(()=>f.doc.querySelector('#conversationNotice').textContent.includes('插件'));
    assert.equal(f.calls.filter(row=>row.method==='send').length,0);
    assert.ok(pluginChip(f)); assert.equal(f.latest().text,'Keep the selected plugin');
    assert.ok(f.latest().chips.some(row=>row.title===file.name));
  }
  mode='ready'; await send(f); await f.until(()=>f.calls.some(row=>row.method==='send'));
  assert.equal(f.calls.find(row=>row.method==='send').args.plugins[0].pluginId,plugin.pluginId);
  await f.until(()=>!pluginChip(f)); await f.w.SoduWorkMobileDrafts.flush();
  const storage=f.storage(); await f.close();
  const next=await boot(t,{...options,storage,info:{taskId:'retried-plugin-task'},respond(method,args){
    if(method==='workflowPoll')return {ok:true,workflow:false,taskId:args.taskId};
    if(method==='poll')return {ok:true,items:[],status:'done',canSend:true};
  }});
  assert.equal(pluginChip(next),undefined); assert.equal(next.latest().text,'');
});

test('an uncertain plugin send keeps the same plugin, bytes and message ID after reload',async t=>{
  const options=await stored(t),first=await boot(t,{...options,respond(method){if(method==='send')throw Error('fixture lost response');}});
  await send(first); await first.until(()=>first.calls.some(row=>row.method==='send'));
  await first.until(()=>pluginChip(first)&&first.latest().text==='Keep the selected plugin');
  await first.w.SoduWorkMobileDrafts.flush();
  const original=first.calls.find(row=>row.method==='send').args,storage=first.storage(); await first.close();
  const f=await boot(t,{...options,storage,respond(method){if(method==='send')return {ok:true,taskId:'same-plugin-receipt'};}});
  await send(f); await f.until(()=>f.calls.some(row=>row.method==='send'));
  const retry=f.calls.find(row=>row.method==='send').args;
  assert.equal(retry.messageId,original.messageId); assert.deepEqual(retry.plugins,original.plugins);
  assert.deepEqual(retry.files,original.files); await f.until(()=>!pluginChip(f));
});

test('a partial catalog cannot silently drop one restored plugin, but explicit removal allows the remaining plugin',async t=>{
  const second={...plugin,pluginId:plugin.pluginId.replace('plugin-builder','skill-builder'),name:'Fixture skill builder'};
  const db=new IDBFactory(),first=await boot(t,{indexedDB:db,catalog:[plugin,second],info:{initialPlugin:seed}});
  await first.until(()=>pluginChip(first));
  await first.w.SoduWorkMobileComposerActions.usePlugin({...seed,pluginId:second.pluginId});
  await edit(first,'Both selected plugins'); await first.w.SoduWorkMobileDrafts.flush();
  const storage=first.storage(); await first.close();
  const f=await boot(t,{indexedDB:db,storage,catalog:[second],respond(method){if(method==='send')return {ok:true,taskId:'remaining-plugin'};}});
  await send(f);
  assert.ok(pluginChip(f)); assert.ok(f.latest().chips.some(row=>row.title===second.name));
  assert.equal(f.calls.filter(row=>row.method==='send').length,0);
  await f.command({action:'click',id:pluginChip(f).children.find(row=>row.kind==='button').id});
  await send(f); await f.until(()=>f.calls.some(row=>row.method==='send'));
  const selected=f.calls.find(row=>row.method==='send').args.plugins;
  assert.equal(selected.length,1); assert.equal(selected[0].pluginId,second.pluginId);
  await f.until(()=>!f.latest().chips.some(row=>row.icon==='plugin'));
});

test('removing and explicitly reselecting the same ID accepts the current reconnected client',async t=>{
  const options=await stored(t),current={...plugin,clientId:'new-client'};
  const f=await boot(t,{...options,catalog:[current],respond(method){if(method==='send')return {ok:true,taskId:'reselected-client'};}});
  await send(f); assert.equal(f.calls.filter(row=>row.method==='send').length,0);
  await f.command({action:'click',id:pluginChip(f).children.find(row=>row.kind==='button').id});
  await f.w.SoduWorkMobileComposerActions.usePlugin({...seed,clientId:current.clientId});
  await f.w.SoduWorkMobileDrafts.flush();
  const value=(await f.w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','new')).value;
  assert.equal(value.plugins[0].clientId,current.clientId);
  await send(f); await f.until(()=>f.calls.some(row=>row.method==='send'));
  await f.until(()=>!pluginChip(f));
});

test('a placeholder cannot skip required plugin parameters when the catalog recovers after reload',async t=>{
  const options=await stored(t); let offline=true;
  const current={...plugin,inputs:[{key:'destination',type:'text',label:'Destination',required:true}]};
  const f=await boot(t,{...options,respond(method){
    if(method==='plugins'){
      if(offline)throw Error('fixture offline');
      return {items:[current]};
    }
    if(method==='send')return {ok:true,taskId:'must-not-send-without-parameters'};
  }});
  await f.until(()=>pluginChip(f)); offline=false; await send(f);
  await new Promise(resolve=>setTimeout(resolve,150));
  assert.equal(f.calls.filter(row=>row.method==='send').length,0);
  assert.ok(pluginChip(f)); assert.equal(f.latest().text,'Keep the selected plugin');
  assert.match(f.doc.querySelector('#conversationNotice').textContent,/参数.*重新选择/);
});

test('an older accepted submission preserves a plugin selected for the next draft',async t=>{
  const db=new IDBFactory(); let accept;
  const f=await boot(t,{indexedDB:db,respond(method){if(method==='send')return new Promise(resolve=>{accept=resolve;});}});
  await edit(f,'Earlier ordinary submission'); await send(f); await f.until(()=>Boolean(accept));
  await f.w.SoduWorkMobileComposerActions.usePlugin(seed);
  await f.w.SoduWorkMobileDrafts.flush();
  assert.equal((await f.w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','new')).value.plugins[0].pluginId,plugin.pluginId);
  accept({ok:true,taskId:'older-submission'});
  await f.until(()=>f.w.SoduWorkMobileSession.taskId(f.w.NativeChat.sessionInfo().ref)==='older-submission');
  await f.w.SoduWorkMobileDrafts.flush(); const storage=f.storage(); await f.close();
  const next=await boot(t,{indexedDB:db,storage,info:{taskId:'older-submission'},respond(method,args){
    if(method==='workflowPoll')return {ok:true,workflow:false,taskId:args.taskId};
    if(method==='poll')return {ok:true,items:[],status:'done',canSend:true,engine:'pi',runnerId:'fixture-pc'};
  }});
  assert.ok(pluginChip(next)); assert.equal(next.latest().text,'');
});
