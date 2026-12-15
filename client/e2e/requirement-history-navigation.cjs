'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const electron = require('electron');

if (typeof electron === 'string') {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-requirement-navigation-'));
  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  try {
    const result = require('node:child_process').spawnSync(electron, [__filename, profile], {env, stdio:'inherit', timeout:60000});
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(profile, {recursive:true,force:true});
  }
} else {
  const {app, BrowserWindow} = electron;
  app.setPath('userData', process.argv[2]);
  app.on('window-all-closed', () => {});
  let win;
  const js = code => win.webContents.executeJavaScript(code, true);
  app.whenReady().then(async () => {
    win = new BrowserWindow({show:false,width:980,height:700,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
    const network = [];
    win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(request, done)=>{
      network.push(request.url); done({cancel:true});
    });
    await win.loadFile(path.join(__dirname,'fixtures/workbench-annotations.html'));
    await js(fs.readFileSync(path.join(__dirname,'../components/panels/task-trace-approval.js'),'utf8'));
    await js(`window.__teamCap={meId:'owner'};
      const reviewTrace={task:{id:'task',title:'已有需求',createdBy:'owner',assigneeUserId:'owner',status:'done',
        workRouting:{conversationTurn:{conversationId:'owner',state:'completed'}}},
        approvals:[{id:'pending-review',action:'review',status:'pending',assignment:{userId:'owner'}}]};
      SoduWorkAPI.taskTrace=()=>new Promise(resolve=>{window.finishReview=()=>resolve(reviewTrace);});
      SoduWorkAPI.taskStorageKey=()=>'owner';
      const textHistory = text => [{role:'user',text,submissionId:'turn'},{role:'assistant',blocks:[{kind:'text',text:'完成'}],done:true}];
      const ownerSnap = {status:'idle',localReplica:true,historyOutputTaskIds:['task'],
        messages:textHistory('主人历史'),tools:[],execution:{readOnly:true,requirementPreview:true,canContinueOnDevice:true},
        requirementDeliveryReceipts:{tasks:{},indexedTaskIds:[]}};
      const regular = {status:'idle',localReplica:true,messages:textHistory('普通会话'),tools:[],
        execution:{readOnly:true,canContinueOnDevice:true}};
      window.soduWorkAPI={conversationSession:{
        openApplication:async()=>({ok:true,handled:false}),
        workCards:async id=>({ok:true,sessionId:id,cards:[],workOnly:false}),
        open:async options=>options.chatId==='owner'
          ?{ok:true,ref:'owner-reader',sessionId:'owner',localReplica:true,taskId:'task',taskTitle:'已有需求',snapshot:ownerSnap}
          :{ok:true,ref:'ordinary-reader',sessionId:'ordinary',localReplica:true,snapshot:regular},
        onEvent:()=>()=>{}, outputs:async()=>({artifacts:[]}), release:async()=>({ok:true}),
        requirementDeliveryReceipts:()=>new Promise(resolve=>{window.finishReceipt=resolve;})}};
      void 0`);
    const ownerOpened = await js("NativeChat.enter('','owner',{passiveHistory:true})");
    assert.ok(ownerOpened, await js('JSON.stringify([errors,notices,document.body.innerText])'));
    // Chromium can skip layout for content-visibility:auto inside a hidden window.
    assert.match(await js("document.querySelector('#nchatList').textContent"), /主人历史/);
    assert.equal(await js('typeof window.finishReceipt'), 'function');
    const card = '[data-tfd-approval-id="pending-review"]';
    const afterReview = () => js(`new Promise(resolve=>requestAnimationFrame(()=>resolve(document.querySelector('#nchatList').textContent)))`);
    await js('finishReview()');
    await afterReview();
    assert.equal(await js(`document.querySelectorAll('${card} [data-tfd-approval-action="approve"]').length`),1);
    assert.equal(await js("NativeChat.enter('','ordinary',{passiveHistory:true})"),true);
    await js(`finishReceipt({ok:true,rows:[{id:'late',role:'output',filename:'late-owner.html',size:3,
      evidenceMeta:{conversationId:'owner',identifier:'turn'}}]});void 0`);
    // The transcript uses content-visibility:auto. Check the mounted history,
    // including rows Chromium may skip laying out inside this hidden window.
    const afterSwitch = await js("new Promise(resolve=>requestAnimationFrame(()=>resolve(document.querySelector('#nchatList').textContent)))");
    assert.match(afterSwitch,/普通会话/);
    assert.doesNotMatch(afterSwitch,/主人历史|late-owner/);
    assert.equal(await js("NativeChat.enter('','owner',{passiveHistory:true})"),true);
    assert.match(await js("document.querySelector('#nchatList').textContent"),/正在核对审批权限与证据/);
    assert.equal(await js(`document.querySelector('${card}')===null`),true);
    await js('window.lateReview=finishReview;void 0');
    assert.equal(await js("NativeChat.enter('','ordinary',{passiveHistory:true})"),true);
    await js('lateReview()');
    assert.doesNotMatch(await afterReview(),/验收交付结果/);
    assert.equal(await js("NativeChat.enter('','owner',{passiveHistory:true})"),true);
    await js(`SoduWorkAPI.approvalDetail=()=>new Promise(resolve=>{window.verifyReviewer=()=>resolve({
      item:{id:'pending-review', taskId:'task', action:'review', status:'pending', assignment:{userId:'owner'}}});});
      SoduWorkAPI.listApprovals=async()=>({items:reviewTrace.approvals});void 0`);
    await js('finishReview()');
    await afterReview();
    assert.equal(await js(`document.querySelector('.nreview-placeholder').checkVisibility()`),true);
    await js('verifyReviewer()');
    await afterReview();
    assert.equal(await js(`document.querySelector('${card}').checkVisibility()`),true);
    assert.equal(await js(`document.querySelectorAll('${card} [data-tfd-approval-action="approve"]').length`),1);
    await js(`SoduWorkAPI.decideApproval=async(id, decision, note)=>{
      Object.assign(reviewTrace.task,{status:'doing', reviewRejected:true, canContinueExecution:true});
      reviewTrace.task.workRouting.reworkPending={requestId:id,feedback:note};
      Object.assign(reviewTrace.approvals[0],{status:'rejected', myDecision:{decision:'reject',note}});
      return {ok:true,request:{status:'rejected'}};
    };
    SoduWorkAPI.getTask=async()=>reviewTrace.task;
    SoduWorkAPI.taskTrace=async()=>reviewTrace;
    document.querySelector('${card} [data-tfd-approval-note]').value='Expand the essay';
    document.querySelector('${card} [data-tfd-approval-action="reject"]').click();void 0`);
    await afterReview();
    assert.match(await js("document.querySelector('#nchatInput').value"), /Expand the essay/);
    assert.deepEqual(await js('errors'),[]);
    await require('./fixtures/settled-requirement-history.cjs')(app,win);
    assert.deepEqual(network,[]);
    console.log('PASS: owner history opens while older receipts are pending; late results stay out of the next chat.');
  }).then(()=>{win?.destroy();app.exit(0);},error=>{console.error(error);win?.destroy();app.exit(1);});
}
