'use strict';
// Production archive projection and both delivery decorators, with synthetic storage/Hub receipts.
const electron = require('electron');
if (typeof electron === 'string') {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const output = process.argv[2];
  if (!output || !path.isAbsolute(output)) throw Error('Absolute evidence directory required');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-output-dedup-'));
  const env = {...process.env,SODUWORK_OUTPUT_DEDUP_ROOT:temporary};
  for (const key of ['ELECTRON_RUN_AS_NODE','NODE_OPTIONS']) delete env[key];
  const child = require('node:child_process').spawnSync(electron,[__filename,...process.argv.slice(2)],
    {env,stdio:'inherit',windowsHide:true,timeout:120000});
  const file = path.join(output,'report.json');
  const report = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : null;
  try {fs.rmSync(temporary,{recursive:true,force:true,maxRetries:10,retryDelay:100});if(report)report.cleanup={ok:true};}
  catch(error) {if(report){report.cleanup={ok:false,error:String(error)};report.ok=false;}}
  if(report)fs.writeFileSync(file,JSON.stringify(report,null,2));
  process.exit(report?.cleanup?.ok === false ? 1 : child.status ?? 1);
} else {
  const {app,BrowserWindow}=electron;
  const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
  const crypto=require('node:crypto'),{pathToFileURL}=require('node:url');
  const client=path.resolve(__dirname,'..'),output=process.argv[2],temporary=process.env.SODUWORK_OUTPUT_DEDUP_ROOT;
  if(!temporary||!output||!path.isAbsolute(output))throw Error('Run through the Node launcher with an absolute evidence directory');
  fs.mkdirSync(output,{recursive:true});app.setPath('userData',path.join(temporary,'profile'));app.disableHardwareAcceleration();
  const read=file=>fs.readFileSync(path.join(client,file),'utf8'),baseline=process.argv.includes('--baseline');
  let runtime;
  if(baseline) {
    const Module=require('node:module'),filename=path.join(client,'main/conversation/artifact-runtime.js');
    const source=require('node:child_process').execFileSync('git',['show','HEAD:client/main/conversation/artifact-runtime.js'],{cwd:client,encoding:'utf8'});
    const module=new Module(filename);module.filename=filename;module.paths=Module._nodeModulePaths(path.dirname(filename));
    module._compile(source,filename);runtime=module.exports;
  } else runtime=require('../main/conversation/artifact-runtime');
  const report={ok:false,baseline,platform:process.platform,electron:process.versions.electron,checks:[],errors:[],network:[],
    boundary:'Real Electron DOM, artifact-runtime archive projection, ChatOutputLinks.load/decorate, ChatDeliveries and LibraryTransfer. Archived readers, Hub attachment metadata, open-location and library IPC responses are synthetic. No provider, Runner, real Hub, account or user files.',cleanup:{ok:false}};
  let win;
  const js=async code=>{
    const value=await win.webContents.executeJavaScript(`(async()=>{try{return await(0,eval)(${JSON.stringify(code)})}
      catch(error){return{fixtureError:error.stack||String(error)}}})()`,true);
    if(value?.fixtureError)throw Error(value.fixtureError);return value;
  };
  const hash=text=>crypto.createHash('sha256').update(text).digest('hex');
  function file(turnId,relative='冬天范文.md',text='Synthetic winter delivery',userMessageIndex=0) {
    return {artifactId:'workspace:'+relative,name:path.basename(relative),relative,kind:'document',path:path.join(temporary,relative),
      primary:true,size:Buffer.byteLength(text),at:100,versionId:hash(turnId+'\0'+relative+'\0'+text),versionHash:hash(text),turnId,userMessageIndex};
  }
  async function project(rows) {
    const handle={historyArtifacts:{snapshotAsync:async()=>({items:[]})}};
    runtime.bindTurnArchives(handle,()=>rows.map(row=>({turnId:row.turnId,userMessageIndex:row.userMessageIndex,
      reader:{authorize(){},verify:()=>true,snapshot:()=>({items:[row]})}})));
    return runtime.decorate('synthetic-ref',await runtime.viewSnapshotAsync(handle));
  }
  function attachment(row,index,overrides={}) {
    return {id:'attachment-'+index,filename:row.relative,role:'output',size:row.size,createdAt:100,
      sha256:row.versionHash,evidenceMeta:{conversationId:'synthetic-chat',identifier:row.turnId,sha256:row.versionHash},...overrides};
  }
  async function render(label,rows,receipts,{mutable=false}={}) {
    const files=mutable?runtime.decorate('synthetic-ref',{items:rows.map(row=>({...row,versionId:undefined,turnId:undefined,changedInTurn:true}))}):await project(rows);
    const messages=rows.flatMap(row=>[{role:'user',text:'Create this delivery',submissionId:row.turnId,sentAt:10},
      {role:'assistant',done:true,completedAt:100,blocks:[{kind:'text',text:'The delivery is ready.'}]}]);
    const snapshot={status:'idle',localReplica:!mutable,messages,execution:{running:false,readOnly:!mutable}};
    const html=messages.map((message,index)=>'<article class="nmsg '+(message.role==='user'?'user':'ai')+'" data-chat-node="message:'+index+
      '" data-message-owner="'+index+'" data-delivery-current="'+mutable+'" data-delivery-final="true"'+
      (message.role==='assistant'?' data-output-task="synthetic-task"':'')+'><div class="ntext">'+(message.role==='user'?'Synthetic requirement':'Delivery ready.')+'</div></article>').join('');
    await js(`(async()=>{dispatchEvent(new Event('soduwork-data-scope-changed'));window.calls=[];
      window.files=${JSON.stringify(files)};window.receipts=${JSON.stringify(receipts)};window.snapshot=${JSON.stringify(snapshot)};
      window.html=${JSON.stringify(html)};
      window.merged=await ChatOutputLinks.load({outputs:async()=>({artifacts:files})},'synthetic-ref',['synthetic-task'],[],
        {listAttachments:async()=>receipts},{conversationId:'synthetic-chat'});
      messages.innerHTML=ChatOutputLinks.decorate(html,merged,'synthetic-ref',snapshot);return true;})()`);
    const state=await js(`({local:document.querySelectorAll('.ndelivery').length,published:document.querySelectorAll('.noutput-library-row').length,
      location:document.querySelectorAll('.ndelivery [data-delivery-reveal]:not([hidden])').length,
      save:document.querySelectorAll('.ndelivery [data-delivery-retry]:not([hidden])').length,
      output:merged.map(file=>({id:file.artifactId,relative:file.relative,versionId:file.versionId,versionHash:file.versionHash,sha256:file.sha256,
        turnId:file.turnId,publishedTurnId:file.publishedTurnId})),body:document.body.innerText})`);
    report.checks.push({label,...state});return state;
  }
  async function click(selector) {
    const point=await js(`(async()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node||node.disabled)throw Error('Missing action');
      node.scrollIntoView({block:'center'});await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const r=node.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
    for(let i=0;i<100;i++){if(await js('Boolean(window.pendingAction)'))break;await new Promise(resolve=>setTimeout(resolve,10));}
    await js('Promise.resolve(window.pendingAction).then(()=>true)');
  }
  app.whenReady().then(async()=>{
    const html=path.join(temporary,'fixture.html');
    fs.writeFileSync(html,'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
      ['theme/variables.css','components/panels/chat-deliveries.css','components/panels/library-transfer.css'].map(file=>
        '<link rel="stylesheet" href="'+pathToFileURL(path.join(client,file)).href+'">').join('')+
      '<style>body{margin:30px;font:15px/1.6 sans-serif}main{max-width:850px;margin:auto}.nmsg{margin:20px 0}.noutput-library{margin-top:15px}</style></head><body><main id="messages"></main></body></html>');
    win=new BrowserWindow({show:false,width:1100,height:800,webPreferences:{contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});
    win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(request,done)=>{report.network.push(request.url);done({cancel:true});});
    await win.loadFile(html);
    await js(`window.errors=[];window.calls=[];window.notices=[];window.petSay=text=>notices.push(text);
      addEventListener('error',event=>errors.push(event.message));addEventListener('unhandledrejection',event=>errors.push(String(event.reason)));
      window.SoduWorkAPI={taskStorageKey:()=> 'synthetic-owner',saveLibraryDelivery:async payload=>{calls.push({kind:'save',payload});return{ok:true,delivery:{id:'saved-fixture'}}}};
      window.fixtureAPI={openLocalDelivery:async(ref,ids)=>{calls.push({kind:'location',ref,ids});return{ok:true}},
        prepareDelivery:async(ref,ids)=>({ok:true,manifest:{revision:'synthetic-revision',files:ids.map(id=>({path:id}))}})};void 0;`);
    for(const name of ['core/named-deliverables.js','components/panels/chat-output-links.js','components/panels/chat-deliveries.js','components/panels/library-transfer.js'])await js(read(name)+'\nvoid 0;');
    await js(`messages.addEventListener('click',event=>{const button=event.target.closest('[data-delivery-reveal],[data-delivery-retry]');
      if(button)window.pendingAction=ChatDeliveries.handle(button,fixtureAPI);});void 0;`);
    const ordinary=file('ui-synthetic-7'),local=await render('ordinary ui submission, matching frozen bytes',[ordinary],[attachment(ordinary,0)]);
    fs.writeFileSync(path.join(output,'matching-frozen.png'),(await win.webContents.capturePage()).toPNG());
    assert.equal(local.local+local.published,1,'One immutable delivery must have one card');
    assert.deepEqual([local.local,local.published,local.location,local.save],[1,0,1,1]);
    await click('[data-delivery-reveal]');assert.equal(await js('calls[0].kind'),'location');
    await js('window.pendingAction=null;void 0;');await click('[data-delivery-retry]');
    assert.deepEqual(await js('calls.map(call=>call.kind)'),['location','save']);
    assert.equal(await js('document.querySelector("[data-delivery-retry]").classList.contains("is-saved")'),true);
    for(const prefix of ['legacy-archive:','pi-archive:']) {
      const row=file(prefix+'synthetic');const state=await render(prefix+' compatible',[row],[attachment(row,0)]);
      assert.deepEqual([state.local,state.published],[1,0]);
    }
    for(const [label,override] of [['different hash',{sha256:hash('different bytes')}],['different path',{filename:'other/冬天范文.md'}]]) {
      const state=await render(label,[ordinary],[attachment(ordinary,0,override)]);assert.deepEqual([state.local,state.published],[1,1]);
    }
    const second=file('ui-synthetic-8','冬天范文.md','Synthetic winter delivery',2);
    const turns=await render('identical bytes in different submissions remain independent',[ordinary,second],[attachment(ordinary,0),attachment(second,1)]);
    assert.deepEqual([turns.local,turns.published],[2,0]);
    const mutable=await render('mutable local card gives way to pinned Hub receipt',[ordinary],[attachment(ordinary,0)],{mutable:true});
    assert.deepEqual([mutable.local,mutable.published],[0,1]);
    assert.deepEqual(await js('errors'),[]);assert.deepEqual(report.network,[]);report.ok=true;
  }).catch(async error=>{report.errors.push(error.stack||String(error));if(win)fs.writeFileSync(path.join(output,'failure.png'),(await win.webContents.capturePage()).toPNG());})
    .finally(()=>{runtime.closeAll();win?.destroy();fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));
      console.log(JSON.stringify({ok:report.ok,baseline,checks:report.checks.length,errors:report.errors,output}));app.exit(report.ok?0:1);});
}
