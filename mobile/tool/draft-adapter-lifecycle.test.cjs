'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {Blob,File}=require('node:buffer');
const {webcrypto}=require('node:crypto');
const {IDBFactory}=require('fake-indexeddb');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  const input={value:''},listeners=new Map(),storage=new Map(),reports=[];
  let files=[];
  const ctx={_ref:'',_messageAttachments:{files:()=>files,clear(){files=[];},add(value){files.push(...value);},submissionText:value=>value},_composerControls:{render(){}}};
  const g={indexedDB:new IDBFactory(),Blob,File,crypto:webcrypto,localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)},
    document:{getElementById:()=>input},petSay(){},
    SoduWorkMobileBridge:{call:async(method,args)=>{reports.push({method,args});return {ok:true};}},
    SoduWorkMobileSession:{taskId:()=>'',draftTarget:()=>null,setDraftTarget(){}},
    ChatDraftRecovery:{create(){return {_rememberConversationDraft(){},_flushConversationDrafts(){},_clearConversationDraft(){},
      _withConversationDraftRestore:fn=>fn(),_restoreConversationDraft(){},_restoreFailedDraft(){}};}},
    addEventListener:(name,fn)=>listeners.set(name,fn)};
  g.window=g;
  const context=vm.createContext(g);
  for(const file of ['draft-store.js','draft-adapter.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../shared-conversation',file),'utf8'),context);
  const methods=g.ChatDraftRecovery.create(ctx);
  g.NativeChat={clearDraft:id=>methods._clearConversationDraft(id)};
  return {g,input,methods,ctx,reports,files:()=>files,unload(){const event={prevented:false,preventDefault(){this.prevented=true;}};listeners.get('beforeunload')?.(event);return event.prevented;},close:()=>listeners.get('pagehide')?.()};
}
async function seeded(f){
  const store=f.g.SoduWorkMobileDraftStore.create();
  await store.write('owner','new',{text:'Old restored text',files:[{name:'old.txt',blob:new File(['old bytes'],'old.txt')}],filesVersion:'old'},0);
  return store;
}
function delayReads(f,store){
  let release,started=false;
  const barrier=new Promise(resolve=>{release=resolve;});
  f.g.SoduWorkMobileDraftStore.create=()=>({...store,async read(...args){started=true;await barrier;return store.read(...args);}});
  return {release,started:()=>started};
}
test('a late stored draft does not overwrite input edited during its read',async()=>{
  const f=fixture(),store=await seeded(f),gate=delayReads(f,store);
  const init=f.g.SoduWorkMobileDrafts.initialize({identity:'owner'}); await tick();assert.equal(gate.started(),true);
  f.input.value='New user text';f.methods._rememberConversationDraft();gate.release();await init;
  f.g.SoduWorkMobileDrafts.restore();
  assert.equal(f.input.value,'New user text');assert.deepEqual(f.files(),[]);f.close();
});
test('identity and view changes invalidate an earlier asynchronous restore',async()=>{
  for(const destination of [{identity:'other'},{identity:'owner',taskId:'another-task'}]){
    const f=fixture(),store=await seeded(f),gate=delayReads(f,store);
    const init=f.g.SoduWorkMobileDrafts.initialize({identity:'owner'});await tick();
    await assert.rejects(f.g.SoduWorkMobileDrafts.initialize(destination),/切换/);
    gate.release();await init;f.g.SoduWorkMobileDrafts.restore();
    assert.equal(f.input.value,'');assert.deepEqual(f.files(),[]);assert.deepEqual(f.reports,[]);f.close();
  }
});
test('two clicks during durable send preparation start only one submission',async()=>{
  const f=fixture(),store=f.g.SoduWorkMobileDraftStore.create();
  let release,started=false,actions=0;
  const barrier=new Promise(resolve=>{release=resolve;});
  f.g.SoduWorkMobileDraftStore.create=()=>({...store,async write(...args){started=true;await barrier;return store.write(...args);}});
  await f.g.SoduWorkMobileDrafts.initialize({identity:'owner'});f.g.SoduWorkMobileDrafts.restore();f.input.value='Send once';
  const action=async()=>{actions++;return false;};
  const first=f.g.SoduWorkMobileDrafts.withSubmission(action),second=f.g.SoduWorkMobileDrafts.withSubmission(action);
  assert.equal(await second,false);await tick();assert.equal(started,true);assert.equal(actions,0);
  release();await first;assert.equal(actions,1);f.close();
});


test('pending and failed saves guard reload including an empty removal until commit',async()=>{
  const f=fixture(),store=f.g.SoduWorkMobileDraftStore.create();
  let release,fail=false,hold=true;
  const barrier=new Promise(resolve=>{release=resolve;});
  f.g.SoduWorkMobileDraftStore.create=()=>({...store,async write(...args){if(hold)await barrier;if(fail)throw Error('Storage failure');return store.write(...args);}});
  await f.g.SoduWorkMobileDrafts.initialize({identity:'owner'});f.g.SoduWorkMobileDrafts.restore();
  f.ctx._messageAttachments.add([new File(['durable bytes'],'draft.txt')]);f.methods._rememberConversationDraft();
  assert.equal(f.unload(),true);
  release();hold=false;await f.g.SoduWorkMobileDrafts.flush();await tick();assert.equal(f.unload(),false);
  fail=true;f.ctx._messageAttachments.clear();f.methods._rememberConversationDraft();
  assert.equal(f.unload(),true);
  await assert.rejects(f.g.SoduWorkMobileDrafts.flush(),/Storage failure/);await tick();assert.equal(f.unload(),true);
  fail=false;await f.g.SoduWorkMobileDrafts.flush();await tick();assert.equal(f.unload(),false);
  assert.equal((await store.read('owner','new')).value,null);f.close();assert.equal(f.unload(),false);
});
