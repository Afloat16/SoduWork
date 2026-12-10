'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {IDBFactory} = require('fake-indexeddb');
const {createHarness} = require('./native-composer-harness.cjs');
const files = [
  {name:'one.txt',type:'text/plain',data:Buffer.from('first original bytes').toString('base64')},
  {name:'two.txt',type:'text/plain',data:Buffer.from('second original bytes').toString('base64')},
];
const flat = rows => (rows || []).flatMap(row => [row, ...flat(row.children)]);
const ready = (extra = {}) => ({scope:'fixture:owner',identity:'fixture:owner:device',taskId:'',nativeComposer:true,locale:'zh-CN',executionMode:'cloud',...extra});
async function boot(t, options = {}) {
  const external = options.respond;
  return createHarness(t, {...options, respond(method,args,w) {
    if (method === 'ready') return external?.(method,args,w) || ready();
    return external?.(method,args,w);
  }});
}
const edit = (f,text,version=1) => f.command({action:'edit',edit:version,text,start:text.length,end:text.length});
const click = (f,slot) => f.command({action:'click',id:f.latest().toolbar.find(row=>row.slot===slot).id});
async function cloud(f) {
  await click(f,'location');
  await f.until(()=>flat(f.latest().panels.at(-1)?.nodes).some(row=>row.label?.includes('fixture-cloud')));
  const choice=flat(f.latest().panels.at(-1).nodes).find(row=>row.kind==='button'&&row.label?.includes('fixture-cloud'));
  await f.command({action:'click',id:choice.id});
}
async function saved(f) {await f.w.SoduWorkMobileDrafts.flush();}

test('reload preserves ordinary file bytes, full text and the actual cloud menu choice', async t => {
  const db=new IDBFactory(), first=await boot(t,{indexedDB:db});
  await cloud(first); await first.command({action:'files',files}); await edit(first,'Unsent complete request'); await saved(first);
  assert.ok(first.calls.some(row=>row.method==='draft'&&row.args.hasAttachments===true));
  const storage=first.storage(); await first.close();
  const reloaded=await boot(t,{indexedDB:db,storage,respond(method){if(method==='send')return {ok:true,taskId:'restored-send'};}});
  await reloaded.until(()=>reloaded.latest().chips.length===2);
  assert.equal(reloaded.latest().text,'Unsent complete request');
  assert.equal(reloaded.w.SoduWorkMobileSession.draftTarget().runnerId,'fixture-cloud');
  await click(reloaded,'send'); await reloaded.until(()=>reloaded.calls.some(row=>row.method==='send'));
  const sent=reloaded.calls.find(row=>row.method==='send').args;
  assert.equal(sent.targetRunnerId,'fixture-cloud');
  assert.deepEqual(sent.files.map(row=>row.data),files.map(row=>row.data));
  assert.deepEqual(reloaded.errors,[]);
});

test('removed attachments and an explicitly emptied draft stay removed after reload', async t => {
  const db=new IDBFactory(), first=await boot(t,{indexedDB:db});
  await first.command({action:'files',files}); await edit(first,'Keep one file');
  await first.command({action:'click',id:first.latest().chips[1].children[0].id}); await saved(first);
  const storage=first.storage(); await first.close();
  const second=await boot(t,{indexedDB:db,storage});
  assert.equal(second.latest().chips.length,1); assert.equal(second.latest().chips[0].title,'one.txt');
  await second.command({action:'click',id:second.latest().chips[0].children[0].id}); await edit(second,''); await saved(second);
  assert.ok(second.calls.some(row=>row.method==='draft'&&row.args.hasAttachments===false));
  const cleared=second.storage(); await second.close();
  const third=await boot(t,{indexedDB:db,storage:cleared});
  assert.equal(third.latest().text,''); assert.deepEqual(third.latest().chips,[]);
});

test('another account and an explicit new conversation cannot recover the previous seed', async t => {
  const db=new IDBFactory(), first=await boot(t,{indexedDB:db});
  await first.command({action:'files',files:[files[0]]}); await edit(first,'Account A private draft'); await saved(first);
  const storage=first.storage(); await first.close();
  const other=await boot(t,{indexedDB:db,storage,respond(method){if(method==='ready')return ready({identity:'fixture:other:device',scope:'fixture:other'});}});
  assert.equal(other.latest().text,''); assert.deepEqual(other.latest().chips,[]); await other.close();
  const discarded=await boot(t,{indexedDB:db,storage,respond(method){if(method==='ready')return ready({clearNewDraft:true,discardDraftId:'new'});}});
  assert.equal(discarded.latest().text,''); assert.deepEqual(discarded.latest().chips,[]);
  await saved(discarded); const nextStorage=discarded.storage(); await discarded.close();
  const again=await boot(t,{indexedDB:db,storage:nextStorage});
  assert.equal(again.latest().text,''); assert.deepEqual(again.latest().chips,[]);
});

for (const execution of ['fixture-pc','fixture-cloud']) test(`an uncertain ${execution} send survives reload with its original message ID and exact bytes`, async t => {
  const db=new IDBFactory(), first=await boot(t,{indexedDB:db,respond(method){if(method==='send')throw Error('lost send response');}});
  if(execution==='fixture-cloud')await cloud(first);
  await first.command({action:'files',files}); await edit(first,'Retry this exact request');
  await click(first,'send'); await first.until(()=>first.calls.some(row=>row.method==='send'));
  await first.until(()=>first.latest().text==='Retry this exact request'&&first.latest().chips.length===2); await saved(first);
  const original=first.calls.find(row=>row.method==='send').args, storage=first.storage(); await first.close();
  const reloaded=await boot(t,{indexedDB:db,storage,respond(method){if(method==='send')return {ok:true,taskId:'same-receipt'};}});
  await click(reloaded,'send'); await reloaded.until(()=>reloaded.calls.some(row=>row.method==='send'));
  const retry=reloaded.calls.find(row=>row.method==='send').args;
  assert.equal(retry.messageId,original.messageId); assert.deepEqual(retry.files,original.files);
  assert.equal(retry.targetRunnerId,execution); assert.deepEqual(reloaded.errors,[]);
});

test('an authoritative tombstone defeats a stale tab text mirror even with a later timestamp', async t => {
  const db=new IDBFactory(), first=await boot(t,{indexedDB:db});
  await first.command({action:'files',files:[files[0]]}); await edit(first,'Old tab content'); await saved(first);
  const stale=first.storage(); await first.close();
  const clear=await boot(t,{indexedDB:db,storage:stale});
  await clear.command({action:'click',id:clear.latest().chips[0].children[0].id}); await edit(clear,''); await saved(clear);
  await clear.close();
  for(const key of Object.keys(stale)){
    if(!key.includes('conversation-drafts.v1:')&&!key.includes('draft-text.v1:'))continue;
    const value=JSON.parse(stale[key]);
    if(Array.isArray(value))for(const row of value)row.updatedAt=Date.now()+100000;
    else if(value&&typeof value==='object')value.updatedAt=Date.now()+100000;
    stale[key]=JSON.stringify(value);
  }
  const reload=await boot(t,{indexedDB:db,storage:stale});
  assert.equal(reload.latest().text,''); assert.deepEqual(reload.latest().chips,[]); await saved(reload);
  assert.equal((await reload.w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','new')).value,null);
});

test('a failed newer save keeps original file bytes and recovers only its matching text mirror', async t => {
  const db=new IDBFactory(); let failWrites=false;
  const first=await boot(t,{indexedDB:db,respond(method,args,w){
    if(method==='ready'){
      const create=w.SoduWorkMobileDraftStore.create;
      w.SoduWorkMobileDraftStore.create=()=>{const store=create();return {...store,write(...values){
        return failWrites?Promise.reject(Error('fixture quota exhausted')):store.write(...values);
      }};};
      return ready();
    }
  }});
  await first.command({action:'files',files:[files[0]]}); await edit(first,'Saved text'); await saved(first);
  failWrites=true; await edit(first,'New text after local save failure',2);
  await assert.rejects(saved(first),/quota/);
  assert.match(first.doc.querySelector('#conversationNotice').textContent,/尚未保存/);
  assert.equal(first.latest().chips.length,1);
  const storage=first.storage(); await first.close();
  const reloaded=await boot(t,{indexedDB:db,storage});
  assert.equal(reloaded.latest().text,'New text after local save failure');
  assert.equal(reloaded.latest().chips.length,1);
  const current=await reloaded.w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','new');
  assert.equal(Buffer.from(await current.value.files[0].blob.arrayBuffer()).toString('base64'),files[0].data);
});

test('initial library receipt is sent only after the whole seed is durable', async t => {
  const db=new IDBFactory(); let acknowledged=false;
  const first=await boot(t,{indexedDB:db,async respond(method,args,w){
    if(method==='ready')return ready({clearNewDraft:true,discardDraftId:'new',initialDraft:'Imported library request',initialLibraryCount:2});
    if(method==='initialLibraryFile')return {...files[args.index],contentType:files[args.index].type};
    if(method==='initialLibraryReady'){
      const row=await w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','new');
      assert.equal(row.value.text,'Imported library request'); assert.equal(row.value.files.length,2);
      assert.deepEqual(await Promise.all(row.value.files.map(async file=>Buffer.from(await file.blob.arrayBuffer()).toString('base64'))),files.map(file=>file.data));
      acknowledged=true; return {ok:true};
    }
  }});
  await first.until(()=>acknowledged&&first.doc.documentElement.dataset.conversationReady==='true');
  const storage=first.storage(); await first.close();
  const reload=await boot(t,{indexedDB:db,storage});
  assert.equal(reload.latest().text,'Imported library request'); assert.equal(reload.latest().chips.length,2);
});

test('an older accepted send cannot consume text and files entered while it was pending', async t => {
  const db=new IDBFactory(); let acknowledge;
  const first=await boot(t,{indexedDB:db,respond(method){if(method==='send')return new Promise(resolve=>{acknowledge=resolve;});}});
  await first.command({action:'files',files:[files[0]]}); await edit(first,'First submission');
  await click(first,'send'); await first.until(()=>Boolean(acknowledge));
  await edit(first,'New draft while waiting',2); await first.command({action:'files',files:[files[1]]});
  acknowledge({ok:true,taskId:'accepted-task'});
  await first.until(()=>first.w.SoduWorkMobileSession.taskId(first.w.NativeChat.sessionInfo().ref)==='accepted-task');
  await saved(first); const storage=first.storage(); await first.close();
  const reloaded=await boot(t,{indexedDB:db,storage,respond(method,args){
    if(method==='ready')return ready({taskId:'accepted-task'});
    if(method==='workflowPoll')return {ok:true,workflow:false,taskId:args.taskId};
    if(method==='poll')return {ok:true,items:[],status:'done',canSend:true};
  }});
  assert.equal(reloaded.latest().text,'New draft while waiting');
  assert.equal(reloaded.latest().chips.length,1); assert.equal(reloaded.latest().chips[0].title,'two.txt');
  const bytes=await reloaded.w.SoduWorkMobileDraftStore.create().read('fixture:owner:device','accepted-task');
  assert.equal(Buffer.from(await bytes.value.files[0].blob.arrayBuffer()).toString('base64'),files[1].data);
});
