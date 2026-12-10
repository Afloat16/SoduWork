'use strict';
// Isolated integration fixture: real packaged JS, no Hub or network access.
const fs=require('node:fs'),path=require('node:path');
const {JSDOM,VirtualConsole}=require('jsdom');
const {IDBFactory}=require('fake-indexeddb');
const {Blob,File}=require('node:buffer');
const {buildSharedConversation}=require('./build-shared-conversation.cjs');
// Node runs test files in separate processes; do not let their builds overwrite
// one another while a different process reads the packaged scripts on Windows.
const target=path.resolve(__dirname,'../build/native-composer-test-'+process.pid);
let build;
const catalog={models:{usable:[{name:'model-a',label:'测试模型甲'},{name:'model-b',label:'测试模型乙'}],defaultModel:'model-a'},
  targets:{targets:[
    {type:'agent',agentId:'pi',runnerId:'fixture-pc',runnerKind:'work-computer',runnerName:'测试电脑',name:'Pi',modelMode:'company',modelPick:true,online:true,remote:true},
    {type:'agent',agentId:'pi',runnerId:'fixture-cloud',runnerKind:'cloud',name:'云端 Pi',modelMode:'company',modelPick:true,online:true,remote:true},
    {type:'agent',agentId:'codex',runnerId:'fixture-pc',runnerKind:'work-computer',name:'Codex',modelMode:'account',online:true,remote:true},
  ]}};
async function createHarness(t,{native=true,respond,indexedDB=new IDBFactory(),sharedDirectory=process.env.SODUWORK_TEST_SHARED_DIR,
  entryDocument=process.env.SODUWORK_TEST_ENTRY_DOCUMENT || 'index.html',storage}={}) {
  if (!['index.html','native-index.html'].includes(entryDocument)) throw Error('Unsupported fixture entry document');
  const assets=sharedDirectory ? path.resolve(sharedDirectory) : target;
  if (!sharedDirectory) await (build ||= buildSharedConversation(target));
  const vc=new VirtualConsole(),errors=[],calls=[],views=[];vc.on('jsdomError',error=>{if(error.type!=='css parsing')errors.push(error.message);});
  const dom=new JSDOM(fs.readFileSync(path.join(assets,entryDocument),'utf8'),{runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid/',virtualConsole:vc});
  const w=dom.window,doc=w.document;
  w.indexedDB=indexedDB;w.structuredClone=structuredClone;
  if(storage) for(const [key,value] of Object.entries(storage))w.localStorage.setItem(key,value);
  w.ResizeObserver=class{observe(){}disconnect(){}};
  w.IntersectionObserver=class{observe(){}disconnect(){}};
  w.HTMLElement.prototype.scrollIntoView=function(){};
  w.HTMLElement.prototype.scrollTo=function(){};
  w.HTMLElement.prototype.showPopover=function(){};
  w.HTMLElement.prototype.hidePopover=function(){};
  w.fetch=()=>{throw Error('Network is forbidden in the composer fixture');};
  w.XMLHttpRequest=class{constructor(){throw Error('Network is forbidden in the composer fixture');}};
  w.URL.createObjectURL=()=> 'blob:fixture';w.URL.revokeObjectURL=()=>{};
  // jsdom lacks the browser file transport APIs; keep the real attachment
  // controller and emulate only the File/DataTransfer boundary.
  // Node's structuredClone preserves these real Blob bytes for IndexedDB;
  // jsdom's Blob is an opaque wrapper to Node. Keep FileReader's DOM contract.
  w.Blob=Blob;w.File=File;
  w.FileReader=class extends w.EventTarget{
    read(blob,convert){this.readyState=1;Promise.resolve().then(()=>convert(blob)).then(value=>{
      if(this.readyState!==1)return;this.result=value;this.readyState=2;const event=new w.Event('load');
      this.onload?.(event);this.dispatchEvent(event);this.onloadend?.(new w.Event('loadend'));
    },error=>{this.error=error;this.readyState=2;const event=new w.Event('error');this.onerror?.(event);this.dispatchEvent(event);});}
    readAsArrayBuffer(blob){this.read(blob,value=>value.arrayBuffer());}
    readAsText(blob){this.read(blob,value=>value.text());}
    readAsDataURL(blob){this.read(blob,async value=>'data:'+value.type+';base64,'+Buffer.from(await value.arrayBuffer()).toString('base64'));}
    abort(){this.readyState=2;this.onabort?.(new w.Event('abort'));}
  };
  w.DataTransfer=class{constructor(){this.files=[];this.items={add:file=>this.files.push(file)};}};
  const originalFiles=Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'files');
  const selectedFiles=new WeakMap();
  Object.defineProperty(w.HTMLInputElement.prototype,'files',{get(){return selectedFiles.get(this)||originalFiles.get.call(this);},set(value){selectedFiles.set(this,value);}});
  for(const link of [...doc.querySelectorAll('link[rel=stylesheet]')]){
    const style=doc.createElement('style');style.textContent=fs.readFileSync(path.join(assets,link.getAttribute('href').split('?')[0]),'utf8');link.replaceWith(style);
  }
  const nonce='fixture-composer-instance-0123456789';
  w.SoduWorkNativeBridge={postMessage(raw){
    const message=JSON.parse(raw);calls.push(message);
    void (async()=>{
      const {method,args}=message;let result=await respond?.(method,args,w);
      if(result !== undefined) {}
      else if(method==='ready')result={scope:'fixture:owner',identity:'fixture:owner:device',initialDraft:'',taskId:'',title:'测试会话',nativeComposer:native,locale:'zh-CN',executionMode:'cloud'};
      else if(method==='catalog')result=catalog;
      else if(method==='models')result=catalog.models;
      else if(method==='composerView'){views.push(args);result={ok:true};}
      else if(method==='skills')result={ok:true,policyOk:true,skills:[{name:'测试技能',description:'仅供本地验证'}]};
      else if(method==='pluginCatalog')result={ok:true,items:[]};
      else if(method==='poll')result={ok:true,items:[],canSend:true,status:'idle'};
      result ??= {ok:true,items:[],usable:[]};
      w.soduWorkNativeReceive(JSON.stringify({channel:nonce,type:'soduwork-conversation-host',id:message.id,result}));
    })().catch(error=>w.soduWorkNativeReceive(JSON.stringify({channel:nonce,type:'soduwork-conversation-host',id:message.id,error:error.message})));
  }};
  for(const script of [...doc.querySelectorAll('script[src]')]){
    const file=script.getAttribute('src').split('?')[0];
    try{w.eval(fs.readFileSync(path.join(assets,file),'utf8')+'\n//# sourceURL='+file);}catch(error){throw Error(file+': '+error.stack);}
  }
  w.soduWorkNativeActivate(nonce);
  let closed=false;
  async function close(){
    if(closed)return;closed=true;
    w.dispatchEvent(new w.Event('pagehide'));
    // Let queued host acknowledgements settle before jsdom destroys document.
    await new Promise(resolve=>setImmediate(resolve));
    w.close();
  }
  t.after(close);
  async function until(predicate){for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20));}throw Error('Fixture timed out: '+doc.getElementById('conversationBoot')?.textContent+'; '+errors.join('; '));}
  await until(()=>native?views.length>0:doc.documentElement.dataset.conversationReady==='true');
  const command=async args=>{w.soduWorkNativeReceive(JSON.stringify({channel:nonce,type:'soduwork-conversation-host',event:'composer-command',...args}));await new Promise(r=>setTimeout(r,60));};
  return {w,doc,calls,views,errors,until,command,close,indexedDB,latest:()=>views.at(-1),
    storage:()=>Object.fromEntries(Object.keys(w.localStorage).map(key=>[key,w.localStorage.getItem(key)]))};
}
module.exports={createHarness,catalog};
