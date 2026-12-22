'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('./renderer-source.cjs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../api.js'),'utf8');
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const stale=e=>e.code==='STALE_TASK_SCOPE';
const file=()=>new File(['{"token":"private-fixture-secret"}'],'connection.json');
function harness(){
 let user='alice',now=Date.now();const values=new Map([['soduwork_work_hub_url','http://hub-a:8989']]),calls=[];
 const h={calls,fetch:async()=>new Response('{"ok":true}')};
 const bridge={deviceAuthBootstrap:async()=>({ok:true,stored:true,clientId:'device-1',user:{id:user},session:'session-'+user,expiresIn:1800})};
 const window={__SODUWORK_TEST_HUB_CONFIG__:{allowSwitch:true},soduWorkAPI:bridge,dispatchEvent(){},
   SoduWorkConnectorTags:require('../core/connector-tags'),ConnectorSecretFile:require('../core/connector-secret-file')};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../api-library-local.js'),'utf8'),{window});
 vm.runInNewContext(source,{window,User:{id:'device-1',name:'Fixture'},navigator:{platform:'test'},
  localStorage:{getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,String(v)),removeItem:k=>values.delete(k)},
  fetch:async(url,options)=>{calls.push({url,options});return h.fetch(url,options)},
  Date:class extends Date{static now(){return now}},URL,URLSearchParams,btoa,FormData,Blob,File,Response,AbortController,CustomEvent:class{},console:{log(){},error(){}},
  setTimeout:()=>0,clearTimeout(){},setInterval:()=>0});
 h.api=window.SoduWorkAPI;h.bridge=bridge;h.advanceClock=ms=>{now+=ms};
 h.signIn=async next=>{user=next;await h.api.registerClient()};
 h.switch=async kind=>kind==='account'?h.signIn('bob'):h.api.setHubEnvironment('development','http://hub-b:8989');
 return h;
}
test('credential templates and renamed copies are rejected before any upload request',async()=>{
 const h=harness();await h.signIn('alice');
 const {marker}=require('../core/connector-secret-file');
 const files=[new File(['sample'],'soduwork-connector-secret.txt'),new File([marker+' synthetic'],'notes.txt')];
 for(const input of files){
  await assert.rejects(h.api.previewMyMcpImport(input),/凭据文件/);
  await assert.rejects(h.api.uploadApprovalEvidence('approval',input),/凭据文件/);
  await assert.rejects(h.api.uploadLibraryFile(input),/凭据文件/);
  await assert.rejects(h.api.uploadLibraryFile(input,'','nfs'),/凭据文件/);
 }
 assert.equal(h.calls.length,0);
});
for(const kind of ['account','hub'])for(const operation of ['previewMyMcpImport','importMyMcp']){
 test(operation+' discards old '+kind+' response before retry or UI disclosure',async()=>{
  const h=harness(),wait=deferred();await h.signIn('alice');
  h.bridge.personalConnector=()=>wait.promise;const pending=h.api[operation](file());await tick();await h.switch(kind);
  wait.resolve({ok:true});await assert.rejects(pending,stale);
  assert.equal(h.calls.length,0);
 });
}
test('skill upload cannot retry original file with an account changed during authentication refresh',async()=>{
 const h=harness();await h.signIn('alice');
 h.fetch=async()=>new Response('{"detail":"expired"}',{status:401});
 h.bridge.deviceAuthBootstrap=async()=>({ok:true,stored:true,clientId:'device-1',user:{id:'bob'},session:'session-bob',expiresIn:1800});
 await assert.rejects(h.api.preflightMySkill(file()),stale);assert.equal(h.calls.length,1);
});
test('unchanged skill upload may refresh authentication and retries exact original bytes',async()=>{
 const h=harness();await h.signIn('alice');
 h.fetch=async()=>h.calls.length===1?new Response('{"detail":"expired"}',{status:401}):new Response('{"ok":true}');
 assert.equal((await h.api.preflightMySkill(file())).ok,true);assert.equal(h.calls.length,2);
 assert.equal(await h.calls[1].options.body.get('file').text(),await file().text());
});
test('connector credential mutations and probes refuse a different account discovered during bootstrap',async()=>{
 const operations=[a=>a.importMyMcp(file()),a=>a.previewMyMcpImport(file()),a=>a.saveMyMcpServer({id:'one'}),
  a=>a.probeMyMcpServer({headers:{Authorization:'private'}}),a=>a.preflightMyMcpServer({}),a=>a.probeCompanyMcp('one')];
 for(const operation of operations){const h=harness();await assert.rejects(operation(h.api),stale);assert.equal(h.calls.length,0);}
});

for(const next of ['alice','bob'])test('schedule creation fixes its account before authentication refresh: '+next,async()=>{
 const h=harness(),wait=deferred();await h.signIn('alice');h.advanceClock(31*60*1000);
 h.bridge.deviceAuthBootstrap=()=>wait.promise;
 const pending=h.api.createSchedule({title:'Synthetic schedule'});await tick();
 assert.equal(h.calls.length,0,'no write may precede completion of authentication');
 wait.resolve({ok:true,stored:true,clientId:'device-1',user:{id:next},session:'renewed-'+next,expiresIn:1800});
 if(next==='bob'){
  await assert.rejects(pending,stale);assert.equal(h.calls.length,0,'old input must never create a schedule in the new account');
 }else{
  assert.equal((await pending).ok,true);assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].options.headers.Authorization,'Device renewed-alice');
  assert.deepEqual(JSON.parse(h.calls[0].options.body),{title:'Synthetic schedule'});
 }
});

test('personal configuration, imports and credentials stay on the device across directory updates',async()=>{
 const h=harness(),actions=[];
 const server={id:'here',name:'Local',type:'http',headers:{Authorization:'private-fixture'}};
 const local={id:server.id,name:server.name,storage:'local'};
 const remote={company:[{id:'published'}],personal:[{id:'old'},{id:local.id}]};
 await h.signIn('alice');
 h.bridge.personalConnector=async(action,input,expected)=>{
  assert.equal(expected.uid,'alice');
  assert.equal(expected.clientId,'device-1');
  if(['save','probe','preflight'].includes(action))assert.equal(input.server,server);
  if(['preview','import'].includes(action))assert.equal(atob(input.data),await file().text());
  actions.push(action);
  return {ok:true,personal:[local]};
 };
 h.fetch=async()=>new Response(JSON.stringify(remote));
 const rows=await h.api.myMcpServers();
 assert.equal(rows.personal.length,2);
 assert.equal(rows.personal[1].storage,'hub');
 await h.api.preflightMyMcpServer(server);
 await h.api.probeMyMcpServer(server);
 assert.equal((await h.api.saveMyMcpServer(server)).company.length,1);
 await h.api.renameMyMcpServer('here','New','Local');
 await h.api.updateConnectorTags('here',['Tag'],[]);
 await h.api.selectMcpServers([{kind:'personal',id:'here',enabled:true}]);
 await h.api.previewMyMcpImport(file());
 await h.api.importMyMcp(file());
 await h.api.exportMyMcp(['here']);
 await assert.rejects(h.api.exportMyMcp(['old','here']));
 await h.api.deleteMyMcpServer('here');
 assert.deepEqual(actions,['list','preflight','probe','save','name','tags','selection','preview','import','export','delete']);
 assert.equal(h.calls.length,1);
 assert.equal(h.calls[0].options.body,undefined);
 const result=await h.api.selectMcpServers([{kind:'company',id:'published',enabled:true}]);
 assert.equal(result.personal[0].id,local.id);
 assert.equal(h.calls.length,2);
 assert.doesNotMatch(h.calls[1].options.body,/here|private-fixture/);
});

test('personal IPC failures, stale replies and protected credential files cannot trigger remote fallback',async()=>{
 const h=harness(),wait=deferred();
 await h.signIn('alice');
 h.bridge.personalConnector=async()=>{throw Error('locked')};
 await assert.rejects(h.api.saveMyMcpServer({id:'local'}),/locked/);
 await assert.rejects(h.api.probeMyMcpServer({templateKey:'managed:app',type:'http',headers:{key:'secret'}}));
 await assert.rejects(h.api.importMyMcp(new File(['test'],'soduwork-connector-secret.txt')),/凭据文件/);
 h.bridge.personalConnector=()=>wait.promise;
 const pending=h.api.probeMyMcpServer({id:'local'});
 await h.switch('account');wait.resolve({ok:true});
 await assert.rejects(pending,stale);
 assert.equal(h.calls.length,0);
});

test('a missing desktop bridge never downgrades private operations to a Hub request',async()=>{
 const h=harness();
 await h.signIn('alice');
 const spec={id:'here',type:'http',headers:{Authorization:'fixture'}};
 for(const operation of [()=>h.api.saveMyMcpServer(spec),()=>h.api.saveMyMcpServers([spec]),
  ()=>h.api.preflightMyMcpServer(spec),()=>h.api.probeMyMcpServer(spec),()=>h.api.startConnectorOAuth('api','here',spec),
  ()=>h.api.startConnectorOAuth('managed:inventory','here',spec),()=>h.api.discoverConnectorOAuth(spec),
  ()=>h.api.previewMyMcpImport(file()),()=>h.api.importMyMcp(file())])await assert.rejects(operation());
 assert.equal(h.calls.length,0);
});

test('published enterprise services retain the Hub flow while private grants never cross it',async()=>{
 const h=harness(),actions=[];
 await h.signIn('alice');
 const provider='managed:inventory',revision='a'.repeat(64);
 const spec={id:'entry',name:'Inventory',templateKey:provider,type:'http',url:'https://service.invalid/mcp',
  oauth:{provider,connectionId:'managed-id'},headers:{},env:{},keycloak:{}};
 h.bridge.personalConnector=async action=>{
  actions.push(action);
  return action==='providers'?{providers:[{id:'gmail',source:'local'}]}:{personal:[]};
 };
 h.fetch=async()=>Response.json({providers:[{id:provider,managed:true},{id:'managed:private',managed:true,personal:true}],
  personal:[spec],company:[],enabledCompany:[]});
 const catalog=await h.api.connectorOAuthProviders();
 assert.equal(catalog.providers.map(p=>p.id).join(','),'gmail,'+provider);
 await h.api.startConnectorOAuth('gmail','local-id');
 await h.api.connectorOAuthStatus('local-login');
 await h.api.cancelConnectorOAuth('local-login');
 await h.api.reviewConnectorOAuth('local-binding');
 assert.equal(h.calls.length,1);
 await h.api.startConnectorOAuth(provider,spec.id,{revision});
 await h.api.preflightMyMcpServer(spec);
 await h.api.probeMyMcpServer(spec);
 await h.api.saveMyMcpServer(spec);
 await assert.rejects(h.api.saveMyMcpServer(spec,{...spec,storage:'local'}));
 assert.equal(h.calls.length,5);
 assert.deepEqual(actions,['providers','start','status','cancel','review','list']);
 for(const {options} of h.calls)assert.doesNotMatch(options.body||'',/local-|gmail/);
});

test('self-service login, review and configuration stay on the desktop bridge',async()=>{
 const h=harness(),actions=[];
 await h.signIn('alice');
 const id='a'.repeat(32),provider='managed:self-'+id;
 const spec={id,name:'Catalog',templateKey:provider,type:'http',url:'https://service.invalid/mcp',
  oauth:{provider,connectionId:'local-grant'},headers:{},env:{},keycloak:{}};
 h.bridge.personalConnector=async action=>{
  actions.push(action);
  return {ok:true,personal:[spec]};
 };
 const request={url:spec.url};
 await h.api.discoverConnectorOAuth(request);
 await h.api.startConnectorOAuth(provider,id,{revision:'b'.repeat(64),personal:request,key:'synthetic-key'});
 await h.api.reviewConnectorOAuth(spec.oauth.connectionId);
 await h.api.preflightMyMcpServer(spec);
 await h.api.probeMyMcpServer(spec);
 await h.api.saveMyMcpServer(spec);
 await assert.rejects(h.api.saveMyMcpServer({...spec,oauth:{provider,connectionId:'legacy'}}));
 assert.deepEqual(actions,['discover','start','review','preflight','probe','save']);
 assert.equal(h.calls.length,0);
});
