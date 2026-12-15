'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const modules = '../../main/conversation/';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// This function runs in Chromium. Use the same DOM observations on both sides of the restart.
async function visibleTurn() {
  const list = document.querySelector('#nchatList');
  const inspect = () => {
    const elements = selector => [...list.querySelectorAll(selector)];
    const cards = elements('[data-output-image], [data-acceptance-operation], [aria-label="验收分析结果"]');
    const input = document.querySelector('#nchatInput');
    return {
      operation: elements('[data-acceptance-operation]').map(el => el.textContent),
      analysis: elements('[aria-label="验收分析结果"] .nacceptance-result-body').map(el => el.textContent.trim()),
      deliveries: elements('.ndelivery [data-delivery-title]').map(el => el.textContent),
      image: elements('[data-output-image] img').some(img => img.complete && img.naturalWidth > 0),
      order: cards.map(node => {
        if (node.hasAttribute('data-output-image')) return 'image';
        if (node.hasAttribute('data-acceptance-operation')) return 'decision';
        return 'analysis';
      }),
      composer: Boolean(input && !input.disabled),
      start: Boolean(document.querySelector('[data-queue-action="start"], [data-queue-action="arrange"]')),
    };
  };
  for (let attempt = 0; attempt < 60; attempt++) {
    const current = inspect();
    if (current.operation.length && current.analysis.length && current.deliveries.length && current.image) return current;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  return {...inspect(), transcript:list.textContent, errors:window.errors};
}

// Runner artifact versions use their native turn ids, while the UI uses submission ids.
function undeclaredEvidence() {
  const messages = ['one', 'two', 'three'].flatMap(id => [
    {role:'user',submissionId:'ui-' + id,text:'核验页面'},
    {role:'assistant',done:true,blocks:[{kind:'text',text:'页面已核验。'}]},
  ]);
  const snapshot = {messages, localReplica:true, status:'idle',
    history:{messageIndices:[40,41,42,43,44,45], messageStart:40, totalMessages:60, truncated:true}};
  const html = messages.map((message, index) => message.role === 'user'
    ? '<article class="nmsg user" data-chat-node="message:' + index + '">核验页面</article>'
    : '<article class="nmsg ai" data-chat-node="message:' + index +
      '" data-delivery-final="true"><div class="ntext">页面已核验。</div></article>').join('');
  const evidence = {artifactId:'current-png', name:'hero.png', relative:'verify/hero.png',
    kind:'image', requirementScreenshot:true, processEvidence:true, primary:false};
  const version = (turnId, userMessageIndex, versionId) => ({
    ...evidence, artifactId:'version:' + versionId, originalArtifactId:evidence.artifactId, versionId,
    turnId, userMessageIndex,
  });
  const current = {...evidence,turnId:'runner-second',userMessageIndex:42};
  const recorded = [version('runner-first',40,'original'), version('runner-second',42,'updated')];
  const root = document.createElement('section');
  function render(files) {
    root.innerHTML = ChatOutputLinks.decorate(html, files, 'undeclared-evidence', snapshot);
    return [...root.querySelectorAll('[data-output-image]')].map(image => {
      const reply = image.closest('.nmsg.ai');
      return [reply.dataset.chatNode,reply.dataset.deliveryTurn,image.dataset.outputImage];
    });
  }
  return [render([current,...recorded]), render([...recorded,current]), render([current])];
}

module.exports = async function settledRequirement(app, win) {
  const profile = app.getPath('userData'), id = 'fixture-sky-run', taskId = 'fixture-sky-task', turnId = 'review-turn';
  const now = Date.now(), seconds = Math.floor(now / 1000);
  const claims = Buffer.from(JSON.stringify({typ:'device',uid:'owner',cid:'fixture',iat:seconds-60,exp:seconds+3600})).toString('base64url');
  const identity = {hub:'http://fixture.invalid',clientId:'fixture',session:claims + '.' + 'a'.repeat(64)};
  const owner = require('../../main/platform-connections/runtime.cjs').scope(identity);
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(profile,'workspace-')));
  const task = {id:taskId,title:'验证星空网页',status:'done',reviewerUserId:'owner',executorUserId:'owner',
    workRouting:{conversationTurn:{conversationId:id,state:'completed'}}};
  const trace = {task,approvals:[{id:'review-decision',action:'review',status:'approved',createdAt:now + 10,
    myDecision:{decision:'approve',note:'验收通过'},decisions:[{userId:'owner',decision:'approve'}]}]};
  const nativeMessages = [
    {id:id+':1',role:'user',text:'创建网页并核验截图',submissionId:'build-turn',sentAt:now},
    {id:id+':2',role:'assistant',blocks:[{kind:'text',text:'已生成网页和截图。'}],done:true},
    {id:id+':3',role:'user',text:'分析网页验收项',submissionId:turnId,sentAt:now+30},
    {id:id+':4',role:'assistant',blocks:[{kind:'text',text:'核验网页通过。'}],done:true},
  ];
  const row = {id,adapterId:'qwen',cwd,workOwner:owner,creator:{account:'owner',hub:identity.hub},
    historyProtection:'account',taskId,taskTitle:task.title,activeTaskId:taskId,nativeSessionStarted:true};
  const key = 'acceptance-analysis:v1:' + encodeURIComponent(JSON.stringify({taskId,approvalId:'review-decision',artifactVersionId:'v1',turnId}));
  const output = {kind:'message',role:'assistant',taskId,taskOutputKey:key,text:'核验网页通过。',completedAt:now+50};
  const journal = await require(modules+'task-output-journal').create(app,id);
  journal.append(4,output); journal.close();
  const screenshot = 'proof.png', html='index.html';
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/askAAAAASUVORK5CYII=','base64');
  const files = [[screenshot,data],[html,Buffer.from('<title>星空</title>')]].map(([relative,bytes]) => {
    fs.writeFileSync(path.join(cwd,relative),bytes);
    return {action:'created',path:relative,after:{path:relative,exists:true,size:bytes.length,hash:hash(bytes)}};
  });
  // Explicit output links exercise the same renderer lookup as an agent's file references.
  nativeMessages[1].blocks[0].text += '\n\n' + ['```soduwork-media', JSON.stringify({type:'image',items:[{url:screenshot}]}), '```'].join('\n') + '\n\n[打开网页](index.html)';
  const snapshot = {messages:nativeMessages, tools:[{id:id+':'+id+':2',name:'bash',after:0,state:'done',args:{command:'check page'},result:'OK'}]};
  const artifacts = require(modules+'device-history-artifacts.cjs');
  const collected = await artifacts.capture({row,journal:{cwd,turnId:'build-turn',userMessageIndex:0,files},verifiedTurn:true,
    snapshot:{messages:nativeMessages.slice(0,2),tools:snapshot.tools}});
  const archived = await require(modules+'device-artifact-archive.cjs').preserve(profile,id,collected,null,()=>{});
  const history = require(modules+'shared-history.cjs').create({app,session:{},identityOf:()=>identity});
  const runtime = require(modules+'artifact-runtime');
  const [registered] = await history.register([row]);
  const body = {snapshot,coverage:{complete:true,sources:[{id,adapterId:'qwen',revision:4}],unresolvedTools:[]},
    localArtifactHistory:archived,historyProtection:'account'};
  const js = source => win.webContents.executeJavaScript(source,true);
  let preview;
  try {
    const receipt = await history.store.saveDeviceHistory(id,body,{expectedRevision:registered.replicaRevision});
    assert.equal(receipt.ok,true);
    const live = {status:'idle',...snapshot,messages:[...nativeMessages,require(modules+'task-output-journal').message(output)],
      execution:{turnQueue:{tasks:[{taskId,status:'completed'}]}}};
    async function loadView(value,handle,localReplica) {
      await win.loadFile(path.join(__dirname,'workbench-annotations.html'));
      await js(fs.readFileSync(path.join(__dirname,'../../core/media-declaration.js'),'utf8')+'\nvoid 0');
      for (const script of ['chat-deliveries.js','task-trace-approval.js','chat-task-session.js']) {
        await js(fs.readFileSync(path.join(__dirname,'../../components/panels/',script),'utf8')+'\nvoid 0');
      }
      const index = await runtime.viewSnapshotAsync(handle);
      const listed = runtime.decorate(id,index,handle);
      const images = {};
      for (const item of listed.filter(item => item.name === screenshot))
        images[item.artifactId] = await runtime.action(handle,id,item.artifactId,'image',{});
      assert.ok(Object.values(images).some(image => image.ok && image.data), 'Screenshot must be readable from this handle');
      const projected = {ok:true,ref:id,sessionId:id,localReplica,taskId,taskTitle:task.title,snapshot:value};
      await js(`window.traceReads=0;window.detailReads=0;window.__teamCap={meId:'owner'};
        SoduWorkAPI.taskStorageKey=()=>'fixture-owner';SoduWorkAPI.getTask=async()=>{detailReads++;return ${JSON.stringify(task)}};
        SoduWorkAPI.taskTrace=async()=>{traceReads++;return ${JSON.stringify(trace)}};
        window.soduWorkAPI={conversationSession:{openApplication:async()=>({ok:true,handled:false}),
          workCards:async()=>({ok:true,cards:[],workOnly:false}),open:async()=>(${JSON.stringify(projected)}),
          onEvent:()=>()=>{},outputs:async()=>({ok:true,artifacts:${JSON.stringify(listed)}}),
          artifactAction:async(ref,id)=>(${JSON.stringify(images)})[id],release:async()=>({ok:true})}};
        void 0`);
      assert.equal(await js(`NativeChat.enter('',${JSON.stringify(id)},{passiveHistory:true})`),true);
      if (!localReplica) await js(`dispatchEvent(new CustomEvent('soduwork-work-task-change',{detail:{type:'task.updated',taskId:${JSON.stringify(taskId)}}}));void 0`);
      const controls = await js('(' + visibleTurn.toString() + ')()');
      assert.deepEqual(controls, {
        operation:['操作结果验证星空网页只读已确认验收验收通过'], analysis:['核验网页通过。'], deliveries:['星空'],
        order:['image','decision','analysis'], image:true, composer:true, start:false,
      });
      return controls;
    }
    const liveHandle={cwd,historyArtifacts:artifacts.view(cwd,collected,()=>{})};
    // Live sessions expose per-turn versions as well as the current workspace.
    runtime.bindTurnArchives(liveHandle, require(modules+'artifact-versions.cjs').createReaderProvider(
      profile, id, archived.archive, () => {}, () => {}));
    const expected = await loadView(live,liveHandle,false);
    fs.unlinkSync(path.join(cwd,screenshot)); // A cold read must resolve the verified archived image.
    preview = await history.openRequirementPreview(await history.store.get(id));
    const cold = preview.uiSnapshot();
    assert.ok(cold.messages.some(message=>message.taskOutputKey===key));
    assert.deepEqual(await loadView(cold,preview,true),expected);
    assert.equal(await js('[traceReads,detailReads].join(",")'),'1,0','Saved operations are displayed while the current review state is checked once');
    // Simulate an older profile that has no saved approval card and only an inferred todo.
    await js(`localStorage.clear();ChatCollaborationStore.upsertTask(${JSON.stringify(id)},
      {taskId:${JSON.stringify(taskId)},title:${JSON.stringify(task.title)},status:'todo'});void 0`);
    assert.deepEqual(await loadView(cold,preview,true),expected);
    assert.equal(await js('[traceReads,detailReads].join(",")'),'1,0','A missing personal receipt is restored by the same review check');
    const evidenceViews = await js('(' + undeclaredEvidence.toString() + ')()');
    const revisions = [['message:1','ui-one','version:original'], ['message:3','ui-two','version:updated']];
    assert.deepEqual(evidenceViews, [revisions, revisions, [['message:3','ui-two','current-png']]],
      'Receipted screenshots render once on the original user turn without any filename in the reply');
    console.log('PASS: undeclared same-name screenshots stay on their indexed user turns and prefer each archived version.');
    console.log('PASS: same completed turn restores its screenshot, site, approval and acceptance analysis in order. The composer is available; saved and legacy approvals share one current review check.');
  } finally {
    await preview?.close(); await history.close(); runtime.closeRef(id);
  }
};
