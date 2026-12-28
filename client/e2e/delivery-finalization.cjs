'use strict';
// Production message renderer and card/DOM patching; synthetic snapshots, no account or model calls.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const child = require('node:child_process').spawn(electron, [__filename], { env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 45000);
  child.on('exit', code => { clearTimeout(timer); process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow } = electron;
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
  const client = path.resolve(__dirname, '..'), out = path.resolve(client, '../outputs/delivery-finalization-20261014');
  fs.mkdirSync(out, { recursive: true }); app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-delivery-final-')));
  const report = { ok: false, cases: [], errors: [] }; let win;
  const js = code => win.webContents.executeJavaScript(code, true);
  app.whenReady().then(async () => {
    win = new BrowserWindow({ show: false, width: 900, height: 650, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_r, cb) => cb({ cancel: true }));
    await win.loadURL('data:text/html;charset=utf-8,<main id="chat"><div id="nchatScroll"><div id="nchatList"></div></div></main>');
    const needed = new Set(['chat-dom-patch', 'chat-decorate-carry', 'panels-chat-tools', 'chat-plugin-draft-placement', 'chat-output-links', 'chat-deliveries', 'library-transfer', 'chat-context-meter', 'chat-scroll-follow', 'chat-markdown', 'chat-acceptance-results', 'chat-message-renderer']);
    const desktop = fs.readFileSync(path.join(client, 'desk.html'), 'utf8');
    const scripts = [...desktop.matchAll(/<script src="(components\/panels\/([^/]+)\.js)"><\/script>/g)]
      .filter(match => needed.has(match[2])).map(match => match[1]);
    assert.equal(scripts.length, needed.size);
    for (const file of ['core/named-deliverables.js', ...scripts]) {
      await js(fs.readFileSync(path.join(client, file), 'utf8') + '\nvoid 0;');
    }
    await js(`
      window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
      window.SoduWorkAPI={taskStorageKey:()=> 'delivery-fixture'};
      window.ctx={esc:ChatTools.esc,_ref:'delivery-final',_snap:{status:'idle',execution:{},messages:[],tools:[]},
        _liveTextKey:'',_openThink:new Set(),_closedThink:new Set(),_openTool:new Set(),_hotToolBodies:new Set(),_openToolGroup:new Set(),
        _pending:'',_pendingSentAt:0,_pendingAttachmentNames:[],_pendingPlugins:[],_sessionOptions:{},_messageWindowSize:80,
        _outs:[],_collabTasks:new Map(),_collabStarts:new Set(),_retryDraft:null,_messageAttachments:null,
        _mount:()=>chat,_api:()=>({}),_collabEntries:()=>[],_turnMetricsHtml:()=>'',_thinkingStatusHtml:()=>'',
        _syncThinkingClock:()=>{},_renderQueue:()=>{},_renderTaskStartPrompt:()=>{},_syncSlowStatusTicker:()=>{},
        _setCollabEntryStatus:()=>{},_collabEntryStatus:()=>'',_answerUi:()=>{},_goalAction:()=>{},_removeGoal:()=>{}};
      window.renderer=ChatMessageRenderer.create(ctx);
      window.user=text=>({role:'user',text,sentAt:Date.now()});
      window.answer=(text,done=true)=>({role:'assistant',done,blocks:[{kind:'text',text,done}]});
      window.file=(id,name,version=1)=>({artifactId:id,name,relative:name,kind:'website',primary:true,changedInTurn:true,at:version,size:100+version});
      window.count=()=>nchatList.querySelectorAll('.ndelivery,.noutput-library').length;
      window.render=()=>{renderer._render();return count();};
      ctx._snap.messages=[user('先介绍一下'),answer('可以，描述一下要做的网页。')];render();
      ctx._snap.messages.push(user('制作网页'),answer('页面文件正在生成',false));ctx._snap.status='streaming';ctx._snap.execution={running:true};
      ctx._outs=[file('page','index.html')];void 0;
    `);
    for (const state of [
      { status: 'streaming', execution: { running: true } },
      { status: 'idle', execution: { running: true } },
      { status: 'idle', execution: { quality: { phase: 'reviewing' } } },
      { status: 'idle', execution: { quality: { phase: 'repairing' } } },
      { status: 'waiting-user', execution: {}, pendingUi: { title: '确认' } },
      { status: 'idle', execution: { stopped: true } },
      { status: 'error', execution: {} },
    ]) {
      await js('Object.assign(ctx._snap,' + JSON.stringify({ pendingUi: null, ...state }) + ');ctx._snap.messages[3]=answer("index.html 已写入，继续验证",true);void 0;');
      assert.equal(await js('render()'), 0, JSON.stringify(state));
    }
    report.cases.push('A written/mentioned HTML file never creates a card during streaming, between tools, verification, repair, permission wait, stop or failure');
    await js(`ctx._snap={status:'idle',execution:{},tools:[],messages:[user('先介绍一下'),answer('可以'),user('制作网页'),answer('index.html 已完成') ]};void 0;`);
    assert.equal(await js('render()'), 1);
    assert.equal(await js('document.querySelector(".ndelivery").closest("[data-chat-node]").dataset.chatNode.startsWith("delivery:")'), true);
    await js(`window.originalCard=document.querySelector('.ndelivery');window.originalOwner=originalCard.parentElement;
      window.removals=0;window.observer=new MutationObserver(rows=>{for(const row of rows)for(const n of row.removedNodes)if(n===originalCard||n.contains?.(originalCard))removals++;});observer.observe(nchatList,{childList:true,subtree:true});
      ctx._pending='再改一下';ctx._pendingSentAt=Date.now()+1000;void 0;`);
    assert.equal(await js('render()'), 1, 'optimistic follow-up must retain the completed card before user echo');
    assert.equal(await js('document.querySelector(".ndelivery")===originalCard'), true);
    await js(`ctx._pending='';ctx._snap.messages.push(user('再改一下'),answer('正在修改',false));ctx._snap.status='streaming';ctx._snap.execution={running:true};void 0;`);
    for (let i = 0; i < 15; i++) {
      await js(`ctx._outs=[file('page','index.html',${i + 2}),file('notes','notes.pdf',${i + 2})];ctx._snap.messages[5].blocks[0].text+=' 新进展';ctx._snap.tools=[{id:'tool-${i}',name:'write',state:'done',after:5,args:{path:'index.html'}}];void 0;`);
      assert.equal(await js('render()'), 1);
      assert.equal(await js('document.querySelector(".ndelivery")===originalCard && originalCard.parentElement===originalOwner'), true);
    }
    await js(`ctx._snap.status='idle';ctx._snap.execution={};ctx._snap.tools=[];ctx._snap.messages[5]=answer('修改完成：index.html 和 notes.pdf');void 0;`);
    assert.equal(await js('render()'), 2);
    assert.equal(await js('originalCard.isConnected && originalCard.parentElement===originalOwner'), true);
    await js('new Promise(r=>setTimeout(r,0))');
    assert.equal(await js('removals'), 0);
    assert.equal(await js('document.querySelectorAll(".ndelivery")[1].querySelector("[data-delivery-format]").textContent'), 'ZIP 成果包');
    assert.equal(await js('document.querySelectorAll("[data-delivery-download]").length'), 0);
    report.cases.push('Optimistic send, 15 file/tool updates and completed follow-up preserve the exact old DOM card; the new ZIP result appears only once after completion');
    await js(`ctx._snap.messages.push(user('这两个文件怎么用'),answer('打开 index.html，说明见 notes.pdf'));ctx._snap.deliverySync={currentTurn:false};void 0;`);
    assert.equal(await js('render()'), 2, 'a textual follow-up mentioning unchanged results must not duplicate cards');
    assert.equal(await js('originalCard.isConnected && originalCard.parentElement===originalOwner'), true);
    report.cases.push('A text-only follow-up keeps prior cards without duplicating the unchanged files');
    await js(`observer.disconnect();renderer.reset();nchatList.innerHTML='';ctx._ref='sliding-delivery';
      ctx._outs=[file('slide-html','index.html'),file('slide-report','report.md'),file('slide-notes','notes.md')];
      window.oldPrompt=user('旧任务：写网页与说明');window.oldReply=answer('旧任务完成');
      ctx._snap={status:'idle',execution:{},tools:[],history:{messageStart:100,messageIndices:[100,101,103,105]},
        messages:[oldPrompt,answer('正在编写'),answer('正在验证'),oldReply]};void 0;`);
    assert.equal(await js('render()'), 1);
    assert.equal(await js('nchatList.querySelector(".ndelivery [data-delivery-files-count]").textContent'), '3 个文件');
    assert.equal(await js('nchatList.querySelector(".ndelivery").parentElement.dataset.messageOwner'), '105');
    await js(`ctx._outs=ctx._outs.map(f=>({...f,changedInTurn:false}));
      ctx._snap={status:'streaming',execution:{running:true},tools:[{id:'skill-read',name:'read',state:'running',after:3,args:{path:'SKILL.md'}}],
        deliverySync:{currentTurn:false},history:{messageStart:100,messageIndices:[100,105,106,108]},
        messages:[oldPrompt,oldReply,user('新任务：读取技能后整理方案'),{role:'assistant',done:false,blocks:[{kind:'thinking',text:'先阅读技能，尚未生成成果',done:false}]}]};void 0;`);
    assert.equal(await js('render()'), 1);
    assert.equal(await js('nchatList.querySelector(".ndelivery").parentElement.dataset.chatNode'), 'message:1');
    assert.equal(await js('nchatList.querySelector(".ndelivery").parentElement.dataset.messageOwner'), '105');
    assert.equal(await js('nchatList.querySelectorAll("[data-delivery-current=true] .ndelivery").length'), 0);
    report.cases.push('Noncontiguous history shifts a three-file result from local reply 3 to 1; the new thinking/skill-reading reply reusing local 3 has no result card');
    await js(`ctx._snap.messages=ctx._snap.messages.slice(1);ctx._snap.history={messageStart:105,messageIndices:[105,106,108]};
      ctx._snap.tools[0].after=2;void 0;`);
    assert.equal(await js('render()'), 1);
    assert.equal(await js('nchatList.querySelector(".ndelivery").parentElement.dataset.chatNode'), 'message:0');
    assert.equal(await js('nchatList.querySelector(".ndelivery").parentElement.dataset.messageOwner'), '105');
    assert.equal(await js('nchatList.querySelectorAll(".nmsg.user .ndelivery").length'), 0);
    assert.equal(await js('nchatList.querySelector(".nmsg.user").dataset.messageOwner'), '106');
    assert.equal(await js('nchatList.querySelectorAll(".nmsg.user[data-delivery-final],.nmsg.user[data-delivery-current]").length'), 0);
    assert.equal(await js('nchatList.querySelectorAll("[data-delivery-current=true] .ndelivery").length'), 0);
    report.cases.push('A one-message shift keeps the user own absolute identity, clears assistant delivery flags and retains the collection on the true preceding assistant');
    await js(`ctx._snap.status='idle';ctx._snap.execution={};ctx._snap.tools=[];ctx._snap.messages[2]=answer('技能读取完成，方案说明。');void 0;`);
    assert.equal(await js('render()'), 1);
    assert.equal(await js('nchatList.querySelector(".ndelivery").parentElement.dataset.messageOwner'), '105');
    assert.equal(await js('nchatList.querySelectorAll("[data-delivery-current=true] .ndelivery").length'), 0);
    report.cases.push('Settled rerender retains the old collection on its absolute reply without attributing it to an unrelated new answer');
    await js(`ctx._snap={status:'streaming',execution:{running:true},tools:[],deliverySync:{currentTurn:false},
      history:{messageStart:110,messageIndices:[110,111,112,115]},messages:[user('之后的问题'),answer('之后的回答'),user('再读技能'),
        {role:'assistant',done:false,blocks:[{kind:'thinking',text:'阅读中',done:false}]}]};void 0;`);
    assert.equal(await js('render()'), 0, 'an evicted owner must not attach its card to another historical row');
    await js(`ctx._snap.history={messageStart:210,messageIndices:[210,215,220,225]};void 0;`);
    assert.equal(await js('render()'), 0);
    assert.equal(await js('nchatList.querySelector("[data-chat-node=\\"message:3\\"]").dataset.messageOwner'), '225', 'history identity alone invalidates the streaming fast path');
    await js(`ctx._snap.status='idle';ctx._snap.execution={};ctx._snap.messages[3]=answer('技能已读完');void 0;`);
    assert.equal(await js('render()'), 0);
    report.cases.push('Evicting the original reply removes its collection; history identity changes invalidate token-only updates and never revive the collection at settlement');
    await js(`observer.disconnect();renderer.reset();nchatList.innerHTML='';ctx._ref='cloud-final';
      ctx._snap={status:'streaming',execution:{running:true,cloud:true},tools:[],cloudHandoff:{taskId:'cloud-task'},messages:[user('远端做网页'),{...answer('index.html 正在生成',false),taskId:'cloud-task'}]};
      ctx._outs=[{...file('remote','index.html'),taskId:'cloud-task',role:'output'}];void 0;`);
    assert.equal(await js('render()'), 0);
    await js(`ctx._snap.status='idle';ctx._snap.execution.running=false;ctx._snap.deliveryPending=true;ctx._snap.messages[1]={...answer('远端已完成，文件回流中'),taskId:'cloud-task'};void 0;`);
    assert.equal(await js('render()'),0,'cloud results wait for the entire local materialization');
    await js('ctx._snap.deliveryPending=false;void 0;');
    await js(`ctx._snap.status='idle';ctx._snap.execution.running=false;ctx._snap.messages[1]={...answer('远端完成'),taskId:'cloud-task'};void 0;`);
    assert.equal(await js('render()'), 1);
    await js(`window.cloudCard=document.querySelector('.ndelivery');ctx._snap.messages.push(user('继续修改'),{...answer('正在修改',false),taskId:'cloud-task'});ctx._snap.status='streaming';ctx._snap.execution.running=true;void 0;`);
    assert.equal(await js('render()'), 1);
    assert.equal(await js('document.querySelector(".ndelivery")===cloudCard'), true);
    report.cases.push('Cloud attachment arrival is gated by turn completion and a follow-up preserves the previous cloud card');
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='local-task';ctx._snap={status:'idle',execution:{},tools:[],messages:[user('本地需求'),{...answer('完成 index.html'),taskId:'local-task'}]};ctx._outs=[file('local-task-file','index.html')];void 0;`);
    assert.equal(await js('render()'), 1, 'local task binding must not be mistaken for a cloud output namespace');
    await js(`ctx._snap.deliveryPresentation='summary';ctx._snap.messages[1]=answer('工程已修改 README.md');ctx._outs=[file('source','README.md')];void 0;`);
    assert.equal(await js('render()'), 0, 'legacy library decorator must not revive code-summary cards');
    report.cases.push('Local task-associated outputs render normally; engineering summaries suppress both unified and legacy cards');
    await js(`ctx._snap.deliveryPresentation='';ctx._snap.messages[1]=answer('完成 index.html');ctx._outs=[file('scope','index.html')];render();ctx._snap.status='streaming';ctx._snap.execution={running:true};SoduWorkAPI.taskStorageKey=()=> 'different-account';void 0;`);
    assert.equal(await js('render()'), 0, 'never preserve prior-account result DOM after scope changes');
    report.cases.push('Changing account scope does not preserve another account\'s cards');
    await js(`
      renderer.reset();nchatList.innerHTML='<div class="nmsg user">写两份报告</div>';ctx._ref='library-revisions';
      SoduWorkAPI.taskStorageKey=()=> 'delivery-fixture';
      window.libraryFiles=[{artifactId:'md-a',name:'报告.md',kind:'document',at:1,size:10,changedInTurn:true},
        {artifactId:'md-b',name:'说明.md',kind:'document',at:1,size:20,changedInTurn:true}];
      window.libraryAnswer=()=>{const m=document.createElement('div');m.className='nmsg ai';
        m.dataset.deliveryFinal='true';m.dataset.deliveryCurrent='true';
        m.innerHTML='<div class="ntext"><button data-open-app="md-a">报告.md</button><button data-open-app="md-b">说明.md</button></div>';
        nchatList.appendChild(m);return m};
      window.decorateLibrary=()=>LibraryTransfer.decorateOutputs(nchatList,libraryFiles,ctx._ref,{status:'idle',execution:{}});
      libraryAnswer();decorateLibrary();void 0;
    `);
    for (let round = 2; round <= 5; round++) {
      await js(`libraryFiles=libraryFiles.map(f=>({...f,at:${round},size:f.size+1}));libraryAnswer();decorateLibrary();void 0;`);
      assert.equal(await js('nchatList.querySelectorAll(".noutput-library").length'), 1, 'self-review edits must update one group, round ' + round);
      assert.equal(await js('nchatList.querySelectorAll(".noutput-library-row").length'), 2);
    }
    assert.equal(await js('nchatList.lastElementChild.querySelector(".noutput-library")!==null'), true);
    await js('window.stableLibraryButton=nchatList.querySelector("[data-library-output]");decorateLibrary();void 0;');
    assert.equal(await js('nchatList.querySelector("[data-library-output]")===stableLibraryButton'), true, 'unchanged decoration must preserve the save button DOM');
    report.cases.push('Five automatic self-review edits update one two-file library card on the latest reply');
    await js(`nchatList.querySelectorAll('.nmsg.ai').forEach(m=>m.dataset.deliveryCurrent='false');
      nchatList.insertAdjacentHTML('beforeend','<div class="nmsg user">请修改报告</div>');
      libraryFiles=libraryFiles.map(f=>({...f,at:6,size:f.size+1}));libraryAnswer();decorateLibrary();void 0;`);
    assert.equal(await js('nchatList.querySelectorAll(".noutput-library").length'), 2);
    report.cases.push('A later user-requested revision creates a new version card and retains the previous turn');
    await js(`nchatList.querySelectorAll('.nmsg.ai').forEach(m=>m.dataset.deliveryCurrent='false');
      nchatList.insertAdjacentHTML('beforeend','<div class="nmsg user">解释这两个文件</div>');
      libraryFiles=libraryFiles.map(f=>({...f,changedInTurn:false}));libraryAnswer();decorateLibrary();decorateLibrary();void 0;`);
    assert.equal(await js('nchatList.querySelectorAll(".noutput-library").length'), 2);
    report.cases.push('Repeated decoration and a textual follow-up mentioning unchanged files do not append cards');
    await js(`nchatList.innerHTML='<div class="nmsg user">运行</div>';libraryAnswer();decorateLibrary();
      window.interim=nchatList.lastElementChild;interim.dataset.deliveryFinal='false';libraryAnswer();decorateLibrary();void 0;`);
    assert.equal(await js('interim.querySelector(".noutput-library")'), null);
    assert.equal(await js('nchatList.querySelectorAll(".noutput-library").length'), 1);
    await js('LibraryTransfer.decorateOutputs(nchatList,libraryFiles,ctx._ref,{status:"idle",execution:{running:true}});void 0;');
    assert.equal(await js('nchatList.querySelectorAll(".noutput-library").length'), 0);
    report.cases.push('Reclassified intermediate replies and idle-but-running snapshots cannot retain current-turn file cards');
    await js(`nchatList.innerHTML='<div class="nmsg user">展示新资料</div>';libraryAnswer();decorateLibrary();
      window.savedFiles=[];SoduWorkAPI.uploadLibraryOutput=async(ref,f)=>{savedFiles.push({ref,file:f});return{ok:true}};void 0;`);
    await js('LibraryTransfer.saveDecorated(nchatList.querySelector("[data-library-output]"))');
    assert.equal(await js('savedFiles[0].file.at'), 6);
    assert.equal(await js('nchatList.querySelectorAll(".noutput-library").length'), 1);
    report.cases.push('The reconciled card keeps its library save action and the newest file metadata');
    await js(`nchatList.innerHTML='<div class="nmsg user">执行两项需求</div>'+
      '<div data-task-stream="task-A" data-delivery-final="true"><div class="nmsg user">内部需求 A</div><div class="nmsg ai"><button data-open-app="task-file-A">报告.md</button></div></div>'+
      '<div data-task-stream="task-B" data-delivery-final="true"><div class="nmsg user">内部需求 B</div><div class="nmsg ai"><button data-open-app="task-file-B">报告.md</button></div></div>';
      libraryFiles=['A','B'].map(id=>({artifactId:'task-file-'+id,taskId:'task-'+id,name:'报告.md',at:1,size:10,changedInTurn:true}));
      decorateLibrary();libraryFiles=libraryFiles.map(f=>({...f,at:2}));decorateLibrary();void 0;`);
    assert.equal(await js('nchatList.querySelectorAll(".noutput-library").length'), 2);
    assert.equal(await js('nchatList.querySelectorAll("[data-task-stream]>.noutput-library").length'), 2);
    assert.equal(await js('nchatList.querySelector("[data-task-stream=task-A] [data-library-output]").dataset.libraryOutput'), 'task-file-A');
    assert.equal(await js('nchatList.querySelector("[data-task-stream=task-B] [data-library-output]").dataset.libraryOutput'), 'task-file-B');
    report.cases.push('Nested legacy task messages never split user turns or mix same-named outputs from different tasks');
    for (const pluginId of ['local:plugin-builder', 'local:skill-studio', 'local:app-developer']) {
      await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='authoring';
        ctx._snap={status:'idle',execution:{},tools:[],messages:[{...user('Create it'),sentAt:10,plugins:[{pluginId:`+
        JSON.stringify(pluginId)+`}]},{...answer('Open demo.html'),completedAt:30}]};
        ctx._outs=[file('demo','demo.html',20),{...file('package','soduwork-plugin-draft.json',20),pluginDraft:true,
          pluginIdentity:'fixture',pluginName:'Demo',pluginRevisionAt:20,pluginValidation:{state:'ready'}}];render();`);
      assert.equal(await js('count()'), 0);
      assert.equal(await js('nchatList.querySelectorAll("[data-install-plugin-draft]").length'), 1);
      assert.equal(await js('nchatList.querySelector(".ntext [data-open-app]")?.dataset.openApp'), 'demo');
      await js("ctx._snap.localReplica=true;render();");
      assert.equal(await js('count()'), 0);
      assert.equal(await js('nchatList.querySelectorAll("[data-install-plugin-draft]").length'), 1);
    }
    report.cases.push('Plugin, skill and quick-app authoring retain one install card and usable reply links live and on history reload');
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='nested-app';
      ctx._snap={status:'idle',execution:{},tools:[],messages:[{...user('Build calendar'),sentAt:100},
        {...answer('Calendar generated'),completedAt:200}]};
      const members=['index.html','app.js','app.css','data/schedule.js','icon.svg','theme.css','utils.js','model.js']
        .map(name=>'calendar/ui/'+name);
      const manifest={...file('draft','calendar/soduwork-plugin-draft.json',90),kind:'file',primary:false,
        pluginDraft:true,pluginIdentity:'key:calendar',pluginName:'Calendar',pluginRevision:'checked',
        pluginDeliveryPaths:members,pluginValidation:{state:'ready'}};
      const page={...file('page',members[0],95),pluginRelativePath:'ui/index.html',changedInTurn:false};
      ctx._outs=[];render();
      window.packageCounts=()=>[nchatList.querySelectorAll('.nplugin-draft').length,
        nchatList.querySelectorAll('[data-install-plugin-draft="draft"]').length,count()];void 0;`);
    await js(`(async()=>{
      const event={kind:'plugin-validation',snapshot:ctx._snap};
      if (ChatOutputLinks.shouldRefresh(event,ctx._snap)) {
        ctx._outs=await ChatOutputLinks.load({outputs:async()=>({ok:true,artifacts:[manifest,page]})},ctx._ref,[],ctx._outs);
        render();
      }
    })()`);
    assert.deepEqual(await js('packageCounts()'), [1, 1, 0]);
    for (const start of [300, 500]) {
      await js(`ctx._snap.messages.push({...user('Check again'),sentAt:${start}},
        {...answer('Use calendar/soduwork-plugin-draft.json'),completedAt:${start + 100}});render();`);
      assert.deepEqual(await js('packageCounts()'), [1, 1, 0]);
    }
    await js(`window.savedCalendar=ctx._snap;ctx._ref='other';ctx._outs=[];
      ctx._snap={status:'idle',messages:[user('Other'),answer('Other reply')]};renderer.reset();render();`);
    assert.deepEqual(await js('packageCounts()'), [0, 0, 0]);
    await js(`renderer.reset();ctx._ref='calendar-history';ctx._snap={...savedCalendar,localReplica:true};
      const backup=file=>({...file,versionId:file.artifactId,originalArtifactId:file.artifactId,artifactId:'version:'+file.artifactId,
        turnId:'pi-archive:'+file.artifactId,pluginDraft:false,pluginIdentity:undefined,matePlugin:file.pluginDraft});
      const savedApi=ctx._api;
      ctx._api=()=>({inspectDelivery:async()=>({ok:true,manifest:{title:'Calendar',
        files:members.map(relative=>({relative,name:relative.split('/').pop(),size:100}))}})});
      ctx._outs=[page,backup(page)];render();`);
    await js('new Promise(resolve=>setTimeout(resolve,0))');
    assert.equal(await js('nchatList.querySelector("[data-delivery-title]")?.textContent'), 'Calendar.zip');
    assert.match(await js('nchatList.querySelector("[data-delivery-files-count]")?.textContent'), /^8\s/);
    await js(`ctx._outs=[manifest,page,backup(page),backup(manifest)];render();ctx._api=savedApi;void 0;`);
    assert.deepEqual(await js('packageCounts()'), [1, 1, 0]);
    assert.deepEqual(await js('render();packageCounts()'), [1, 1, 0]);
    report.cases.push('A nested app keeps one install action through two checks and a history switch without a duplicate package');
    await js(`ctx._outs=[{...manifest,pluginInstalled:true},page,backup(page),backup(manifest)];render();`);
    assert.deepEqual(await js('packageCounts()'), [1, 0, 0]);
    assert.deepEqual(await js('render();packageCounts()'), [1, 0, 0]);
    assert.equal(await js('nchatList.querySelector(".nplugin-draft button:disabled")?.textContent'), '已安装');
    report.cases.push('An installed app keeps its disabled card without duplicating archived resources in deliveries');
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='delayed-calendar';
      ctx._snap={...savedCalendar,messages:savedCalendar.messages.slice(0,2)};
      ctx._outs=[{...page,changedInTurn:true,pluginRelativePath:undefined}];render();`);
    assert.deepEqual(await js('packageCounts()'), [0, 0, 1]);
    await js(`ctx._snap=savedCalendar;ctx._outs=[manifest,page];render();`);
    assert.deepEqual(await js('packageCounts()'), [1, 1, 0]);
    report.cases.push('A delayed install card replaces the same page carried from the generation turn');
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='previous-calendar';
      ctx._snap={...savedCalendar,messages:savedCalendar.messages.slice(0,2)};
      ctx._outs=[{...page,at:80,changedInTurn:true,pluginRelativePath:undefined}];render();`);
    assert.deepEqual(await js('packageCounts()'), [0, 0, 1]);
    await js(`ctx._snap=savedCalendar;ctx._outs=[manifest,page];render();`);
    assert.deepEqual(await js('packageCounts()'), [1, 1, 1]);
    report.cases.push('A delayed install card retains an earlier independent page revision');
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='clipped-authoring';
      ctx._snap={status:'idle',localReplica:true,execution:{},tools:[],history:{truncated:true,messageStart:80,
        messageEnd:81,totalMessages:81,messageIndices:[80],leadingUserSentAt:100,leadingUserSubmissionId:'create'},
        messages:[{...answer('Open demo.html'),completedAt:300}]};
      ctx._outs=[file('demo','demo.html',175),file('unlisted','gallery.png',180),{...file('draft','soduwork-plugin-draft.json',150),pluginDraft:true,
        pluginIdentity:'fixture',pluginName:'Demo',pluginRevisionAt:200,pluginValidation:{state:'ready'}}];render();`);
    assert.equal(await js('count()'), 0);
    assert.equal(await js('nchatList.querySelector(".nmsg.ai .nplugin-draft")?.dataset.pluginDraftOwner'), '80');
    assert.equal(await js('nchatList.querySelector(".ntext [data-open-app]")?.dataset.openApp'), 'demo');
    await js(`ctx._snap.history.leadingInstallOnly=true;ctx._outs=ctx._outs.slice(0,2);render();`);
    assert.equal(await js('nchatList.querySelector(".nmsg.ai")?.dataset.installOnly'), 'true');
    assert.equal(await js('count()'), 0);
    report.cases.push('An assistant-only page recognizes its installation turn with a verified draft or an omitted authoring user');
    for (const module of ['vendor/markdown/purify.min.js', 'vendor/markdown/marked.umd.js', 'core/markdown.js', 'core/media-declaration.js', 'components/panels/chat-media.js']) {
      await js(fs.readFileSync(path.join(client, module), 'utf8') + '\nvoid 0;');
    }
    const cat = electron.nativeImage.createFromBitmap(Buffer.alloc(1024 * 1024 * 4, 255),
      { width: 1024, height: 1024 }).toPNG().toString('base64');
    const catReply = '成品是 1024x1024 的 PNG 图片 [小猫.png](小猫.png)。\n\n' +
      ['\x60\x60\x60soduwork-media', JSON.stringify({ type: 'image', items: [{ url: '小猫.png' }] }), '\x60\x60\x60'].join('\n');
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='pi-local-drawing';ctx._pending='';
      // The preview queue sets src after Chromium reports viewport visibility.
      window.decodeDrawing=async photo=>{
        photo.closest('.nmedia-item').scrollIntoView({block:'center'});
        for(let i=0;i<120&&!photo.src;i++) await new Promise(requestAnimationFrame);
        if(!photo.src)throw Error('Drawing preview did not receive an image source');
        await photo.decode();
      };
      window.catFile={...file('original','小猫.png'),kind:'image'};
      window.catVersion={...catFile,artifactId:'version:cat',versionId:'cat',originalArtifactId:'original',turnId:'turn:cat',userMessageIndex:0};
      window.imageCalls=[];ctx._api=()=>({artifactAction:async(ref,id,mode)=>{
        imageCalls.push([ref,id,mode]);return id==='version:cat'?{ok:true,mimeType:'image/png',data:${JSON.stringify(cat)}}:{ok:false};
      }});
      ctx._outs=[catFile,catVersion];ctx._snap={status:'idle',execution:{},tools:[],
        messages:[{...user('画一只小猫'),submissionId:'cat'},answer(${JSON.stringify(catReply)})]};render();`);
    const imageState = () => js(`(async()=>{
      const photo=nchatList.querySelector('.nmsg.ai .ntext [data-output-image] img');
      if(photo)await decodeDrawing(photo);
      return [photo?.closest('[data-output-image]').dataset.outputImage,photo?.naturalWidth,
        !!nchatList.querySelector('.nmsg.ai .ntext [data-local-media-declaration]')];
    })()`);
    assert.deepEqual(await imageState(), ['version:cat', 1024, false]);
    await js(`window.firstPixels=nchatList.querySelector('.nmsg.ai .ntext img');ctx._snap.status='streaming';
      ctx._snap.execution={running:true};ctx._snap.messages.push(user('画一只小狗'),answer('正在绘图',false));
      ctx._outs=[{...catFile,at:2},catVersion];render();`);
    assert.deepEqual(await imageState(), ['version:cat', 1024, false], 'a new turn must preserve the preceding drawing');
    assert.equal(await js("nchatList.querySelector('.nmsg.ai .ntext img')===firstPixels"), true);
    await js("ctx._snap.status='incomplete';ctx._snap.execution={};render();");
    assert.deepEqual(await imageState(), ['version:cat', 1024, false]);
    await js(`window.catSnapshot=ctx._snap;renderer.reset();ctx._ref='other-chat';ctx._outs=[];
      ctx._snap={status:'idle',execution:{},tools:[],messages:[user('另一段对话'),answer('你好')]};render();`);
    assert.equal(await js("nchatList.querySelector('.nmedia-item')===null"), true);
    await js(`renderer.reset();ctx._snap=catSnapshot;ctx._ref='pi-local-drawing';ctx._outs=[catVersion];render();`);
    assert.deepEqual(await imageState(), ['version:cat', 1024, false], 'returning after a failed follow-up must resolve the earlier version');
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='pi-history-preview';
      ctx._snap={...catSnapshot,localReplica:true,status:'idle',execution:{readOnly:true}};render();`);
    assert.deepEqual(await imageState(), ['version:cat', 1024, false], 'a passive archive can use the pinned drawing without its live file');
    assert.deepEqual(await js('imageCalls'), [
      ['pi-local-drawing', 'version:cat', 'image'], ['pi-local-drawing', 'version:cat', 'image'],
      ['pi-history-preview', 'version:cat', 'image'],
    ]);
    const draft = '.soduwork-drafts/cat-chat/小猫.png';
    const draftReply = catReply.replace('"url":"小猫.png"', '"url":' + JSON.stringify(draft));
    await js(`ctx._outs=[{...catVersion,deliveryRelativePath:${JSON.stringify(draft)}}];
      ctx._snap={...ctx._snap,messages:[catSnapshot.messages[0],answer(${JSON.stringify(draftReply)}),...catSnapshot.messages.slice(2)]};render();`);
    assert.deepEqual(await imageState(), ['version:cat', 1024, false], 'a model may use the verified project-relative draft link on replay');
    await js(`ctx._snap.messages[1]=answer(${JSON.stringify(draftReply.replace(draft, draft.replace("cat-chat", "other-chat")))});render();`);
    assert.deepEqual(await imageState(), [undefined, undefined, false], 'another draft with the same basename cannot authorize a preview');
    const echo = '小猫.png\n\nsoduwork-media 代码围栏内写 ' + JSON.stringify({ type: 'image', items: [{ url: '小猫.png' }] });
    await js(`renderer.reset();nchatList.innerHTML='';ctx._ref='pi-local-drawing';ctx._outs=[catVersion];
      ctx._snap={...catSnapshot,messages:[catSnapshot.messages[0],answer(${JSON.stringify(echo)}),...catSnapshot.messages.slice(2)]};render();`);
    assert.equal(await js(`(async()=>{const photo=nchatList.querySelector('[data-output-image="version:cat"] img');
      if(!photo)return false;await decodeDrawing(photo);return photo.naturalWidth===1024&&!nchatList.textContent.includes('代码围栏内写')})()`), true);
    report.cases.push('A Chinese-named Pi PNG retains its inline preview through a running or incomplete follow-up, chat switching and archive replay');
    const device = await js(`(async () => {
      renderer.reset(); nchatList.innerHTML = '';
      const previous = ctx._api, requests = [], manual = [];
      const observer = new MutationObserver(changes => {
        for (const change of changes) for (const node of change.addedNodes) {
          if (node.matches?.('[data-device-details]') || node.querySelector?.('[data-device-details]'))
            manual.push(ctx._ref);
        }
      });
      observer.observe(nchatList, { childList: true, subtree: true });
      ctx._sessionId = 'synthetic'; ctx._ref = 'device-page-photo'; ctx._outAt = ''; ctx._outs = [];
      ctx._api = () => ({ ...previous(), outputs: () => {} });
      let retry = false;
      ctx._ensure = async (id, ref, intent, attempt, options) => {
        requests.push([id, ref, options?.previewOnly, intent, attempt]);
        if (ref === 'device-page-unavailable') return false;
        if (ref === 'device-page-retry' && !retry) {
          retry = true; options.onPreviewDeferred('retry'); return false;
        }
        ctx._ref = 'verified-preview'; ctx._snap = { ...ctx._snap, devicePage: false };
        if (ctx._snap.historyRecovery?.bodyMissing) {
          delete ctx._snap.historyRecovery;
          ctx._snap.messages = [user('Original request'), answer('Original reply')];
        }
        ctx._outAt = 'verified'; ctx._outs = [catVersion]; render(); return true;
      };
      ctx._snap = { localReplica:true, devicePage:true, status:'idle', tools:[],
        execution:{readOnly:true,canContinueOnDevice:true}, messages:[catSnapshot.messages[0],answer('plain text')] };
      const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      render(); await paint();
      const plain = requests.length;
      ctx._snap.messages[1] = answer(${JSON.stringify(catReply)});
      render(); render();
      const waiting = nchatList.querySelectorAll('[data-media-diagnostic="pending"]').length;
      await paint();
      const photo = nchatList.querySelector('[data-output-image] img');
      if (photo) await decodeDrawing(photo);
      const page = ref => {
        renderer.reset(); nchatList.innerHTML = '';
        ctx._outs = []; ctx._outAt = ''; ctx._ref = ref; ctx._snap.devicePage = true; render();
      };
      page('device-page-left');
      ctx._ref = 'another-page';
      await paint();
      document.documentElement.classList.add('soduwork-auth-pending');
      page('device-page-signed-out');
      await paint();
      const beforeSignIn = requests.length;
      document.documentElement.classList.remove('soduwork-auth-pending');
      await paint();
      const messages = ctx._snap.messages;
      ctx._snap.messages = []; ctx._snap.execution.canContinueOnDevice = false;
      ctx._snap.historyRecovery = { bodyMissing:true, mode:'metadata-only' };
      page('device-page-missing');
      await paint();
      const recovered = nchatList.innerText.includes('Original reply') && ctx._snap.execution.readOnly;
      ctx._snap.messages = messages; ctx._snap.execution.canContinueOnDevice = true;
      page('device-page-retry');
      for (let i = 0; i < 150 && ctx._snap.devicePage; i++) await new Promise(resolve => setTimeout(resolve, 20));
      const restored = !ctx._snap.devicePage && !!nchatList.querySelector('[data-output-image] img');
      page('device-page-unavailable');
      await paint(); await new Promise(resolve => setTimeout(resolve, 350));
      const refused = ctx._snap.devicePage && !nchatList.querySelector('[data-media-diagnostic="pending"]');
      observer.disconnect();
      const state = [plain, waiting, beforeSignIn, requests, photo?.naturalWidth, recovered, restored, refused, manual];
      ctx._api = previous; delete ctx._ensure; delete ctx._sessionId; delete ctx._outAt;
      return state;
    })()`);
    assert.deepEqual(device, [0, 1, 1, ['photo', 'signed-out', 'missing', 'retry', 'retry', 'unavailable']
      .map(key => ['synthetic', 'device-page-' + key, true, '', '']), 1024, true, true, true, []]);
    report.cases.push('Read-only previews restore title-only records, retry transient failures and stop on refusal without a manual action');
    const evidence = '.soduwork/evidence/tree.png';
    const deviceImage = async (text, relative = evidence) => js(`(async () => {
      renderer.reset(); nchatList.innerHTML = '';
      const previous = ctx._api, requests = [];
      ctx._sessionId = 'synthetic'; ctx._ref = 'device-page-tree'; ctx._outAt = ''; ctx._outs = [];
      ctx._api = () => ({ ...previous(), outputs: () => {} });
      ctx._ensure = async (id, ref) => {
        requests.push([id, ref]);
        ctx._ref = 'verified-tree'; ctx._snap = { ...ctx._snap, devicePage: false };
        ctx._outAt = 'verified';
        ctx._outs = [{...catVersion, relative:${JSON.stringify(relative)}, name:${JSON.stringify(path.basename(relative))}, processEvidence:true}];
        render(); return true;
      };
      ctx._snap = { localReplica:true, devicePage:true, status:'idle', tools:[],
        execution:{readOnly:true,canContinueOnDevice:true},
        messages:[{...user('Draw [tree](tree.png)'),submissionId:'cat'},answer(${JSON.stringify(text)})] };
      render(); render(); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const photo = nchatList.querySelector('[data-output-image] img');
      if (photo) await decodeDrawing(photo);
      ctx._api = previous; delete ctx._ensure; delete ctx._sessionId; delete ctx._outAt;
      return [requests, photo?.naturalWidth || 0];
    })()`);
    for (const reply of ['[tree.png](' + evidence + ')', '![](' + evidence + ')', '成品在 `' + evidence + '`。']) {
      assert.deepEqual(await deviceImage(reply), [[['synthetic', 'device-page-tree']], 1024], reply);
    }
    const spaced = '.soduwork/evidence/Spring Tree.png';
    assert.deepEqual(await deviceImage('`' + spaced + '`', spaced), [[['synthetic', 'device-page-tree']], 1024]);
    assert.deepEqual(await deviceImage('![](' + evidence + ')', 'assets/tree.png'), [[['synthetic', 'device-page-tree']], 0]);
    assert.deepEqual(await deviceImage([
      'tree.png', '`cat tree.png`', '![tree](https://example.invalid/tree.png)', '[tree](../tree.png)',
      '[`tree.png`](https://example.invalid/)', '[notes](notes.txt)', '```\ntree.png\n```',
    ].join('\n\n')), [[], 0]);
    report.cases.push('Explicit local Markdown images, links and inline paths load only verified evidence, ignoring prose, examples and remote links');
    const drawings = [
      { agent: 'deepseek', request: '画一只可爱的熊猫', name: 'panda.png', status: 'idle', wrapped: true },
      { agent: 'opencode', request: '画一个蜻蜓', name: 'art/蜻蜓_01.png', status: 'incomplete', wrapped: false },
    ];
    for (const row of drawings) {
      const payload = JSON.stringify({ type: 'image', items: [{ url: row.name }] });
      const line = row.wrapped ? '{soduwork-media} ' + payload + ' {/soduwork-media}' : payload;
      const response = ['这是[生成说明](guide.txt)。', line, '已生成的文件：', '- [打开绘图](' + row.name + ')'].join('\n');
      await js(`renderer.reset();ctx._ref=${JSON.stringify(row.agent + '-drawing')};ctx._outs=[
        {...file('picture',${JSON.stringify(row.name)}),kind:'image'},file('guide','guide.txt')];
        window.drawingSnap={status:${JSON.stringify(row.status)},adapterId:${JSON.stringify(row.agent)},execution:{},tools:[],
          messages:[{...user(${JSON.stringify(row.request)}),submissionId:'drawing-turn'},answer(${JSON.stringify(response)})]};
        ctx._snap=drawingSnap;
        ctx._api=()=>({artifactAction:async()=>({ok:true,mimeType:'image/png',data:${JSON.stringify(cat)}})});
        render();`);
      const state = () => js(`(async()=>{
        const photos=[...nchatList.querySelectorAll('.nmsg.ai [data-output-image]')];
        if(photos.length)await decodeDrawing(photos[0].querySelector('img'));
        return {ids:photos.map(n=>n.dataset.outputImage),w:photos[0]?.querySelector('img').naturalWidth,
          raw:nchatList.textContent.includes('"items"')||nchatList.textContent.includes('{soduwork-media}'),
          prose:nchatList.textContent.includes('已生成的文件')&&nchatList.textContent.includes('生成说明')&&nchatList.textContent.includes('打开绘图')};
      })()`);
      assert.deepEqual(await state(), {ids:['picture'],w:1024,raw:false,prose:true}, row.agent);
      await js(`renderer.reset();ctx._ref='different-conversation';ctx._outs=[];
        ctx._snap={status:'idle',execution:{},tools:[],messages:[user('Other conversation'),answer('Other reply')]};render();`);
      assert.deepEqual(await js('nchatList.querySelectorAll("[data-output-image]").length'), 0);
      await js(`renderer.reset();ctx._ref=${JSON.stringify(row.agent + '-history')};
        ctx._outs=[{...file('frozen',${JSON.stringify(row.name)}),kind:'image',originalArtifactId:'picture',
          changedInTurn:false,versionId:'frozen',turnId:'turn:frozen',userMessageIndex:0}];
        ctx._snap={...drawingSnap,status:'idle',localReplica:true,execution:{readOnly:true}};
        render();`);
      assert.deepEqual(await state(), {ids:['frozen'],w:1024,raw:false,prose:true}, row.agent + ' history');
      await js(`ctx._snap={...ctx._snap,status:'incomplete',messages:[...ctx._snap.messages,user('Follow-up'),answer('Interrupted',false)]};render();`);
      assert.deepEqual(await state(), {ids:['frozen'],w:1024,raw:false,prose:true}, row.agent + ' prior turn');
      await js(`ctx._outs=ctx._outs.map(f=>({...f,turnId:'turn:other',userMessageIndex:2})); render();`);
      assert.equal((await state()).raw, true, 'another turn cannot back this declaration');
    }
    report.cases.push('DeepSeek brace media and OpenCode bare JSON use verified pixels before and after switching conversations and replaying a later failed turn');
    await js(`window.renderMediaCase = (prompt,source,files,status='idle') => {
      renderer.reset();nchatList.innerHTML='';ctx._ref='media-case';ctx._pending='';ctx._outs=files;
      ctx._snap={status,execution:{},tools:[],messages:[{...user(prompt),submissionId:'case'},answer(source)]};
      render();const content=nchatList.querySelector('.nmsg.ai .ntext');
      return {text:content.textContent,images:[...content.querySelectorAll('[data-output-image]')].map(n=>n.dataset.outputImage),
        videos:[...content.querySelectorAll('[data-output-video]')].map(n=>n.dataset.outputVideo)};
    };void 0`);
    const frame = (type, ...paths) => JSON.stringify({ type, items: paths.map(url => ({ url })) });
    const source = frame('gallery', './作品/甲.gif', '作品/乙.JPEG');
    const files = ['作品/甲.gif', '作品/乙.JPEG', '影片/成品.mp4'].map((relative, i) =>
      ({ artifactId:'item-' + i, name:relative.split('/').pop(), relative, changedInTurn:true, primary:true }));
    const draw = (source, prompt = '制作一组媒体', inventory = files, status = 'incomplete') =>
      js('renderMediaCase(' + [prompt, source, inventory, status].map(value => JSON.stringify(value)).join(',') + ')');
    const design = source + '\n\n' + source + '\n\n' + frame('video', '影片/成品.mp4');
    const converted = await draw(design);
    assert.deepEqual(converted.images, ['item-0','item-1']);
    assert.deepEqual(converted.videos, ['item-2']);
    assert.ok(!converted.text.includes('"items"'));
    for (const [text, prompt, inventory] of [
      [source, 'Show a JSON example.'], [source, '请原样输出 JSON'],
      ['示例：\n' + source], ['> ' + source], ['\x60\x60\x60json\n' + source + '\n\x60\x60\x60', '解释 JSON 格式'],
      [frame('gallery', '作品/甲.gif', '别人的目录/乙.JPEG')], [frame('image','甲.gif')],
      [frame('image','影片/成品.mp4')], [frame('video','作品/甲.gif')], [frame('image','作品/甲.gif'), undefined,
        [{...files[0],processEvidence:true}]], [frame('image','作品/甲.gif'),undefined,[{...files[0],deleted:true}]],
      [frame('image','作品/甲.gif'),undefined,[{...files[0],changedInTurn:false}]],
    ]) {
      const display = await draw(text, prompt, inventory);
      assert.ok(display.text.includes('"items"'), JSON.stringify({text,prompt,display}));
      assert.deepEqual([display.images,display.videos],[[],[]],text);
    }
    await js(`renderer.reset();ctx._ref='streaming-drawing';ctx._outs=[file('incremental-image','drawing.png')];
      ctx._snap={status:'streaming',execution:{running:true},tools:[],messages:[user('画只熊猫'),answer('正在绘制',false)]};render();`);
    await js(`(async()=>{await new Promise(r=>setTimeout(r,410));ctx._snap.messages[1].blocks[0].text+='\\n\\n'+
      ${JSON.stringify(frame('image','drawing.png'))}; render();})()`);
    assert.equal(await js(`(async()=>{const photo=nchatList.querySelector('[data-output-image="incremental-image"] img');
      if(!photo)return false;await decodeDrawing(photo);return photo.naturalWidth===1024&&!nchatList.textContent.includes('"items"')})()`), true);
    report.cases.push('A growing assistant block resolves its complete media line against an already available output index');
    report.cases.push('Verified galleries and videos deduplicate repeated declarations while docs, partial galleries, missing files, and wrong media types remain text');
    report.errors = await js('errors'); assert.deepEqual(report.errors, []); report.ok = true;
  }).catch(error => { report.error = error?.stack || String(error); }).finally(() => {
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
    if (win) win.destroy(); app.exit(report.ok ? 0 : 1);
  });
}
