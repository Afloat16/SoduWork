'use strict';
// NativeChat, archive recovery, review metadata and composer submission stay production code.
const electron = require('electron');
if (typeof electron === 'string') {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  if (!process.argv[2] || !path.isAbsolute(process.argv[2])) throw Error('Absolute evidence directory required');
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[key];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-acceptance-reuse-'));
  env.SODUWORK_ACCEPTANCE_REUSE_ROOT = root;
  const child = require('node:child_process').spawnSync(electron, [__filename, ...process.argv.slice(2)],
    { env, windowsHide: true, stdio: 'inherit', timeout: 180000 });
  // Chromium still holds its profile on Windows until the Electron process exits.
  const reportFile = path.join(process.argv[2], 'report.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  if (report && child.status !== 0) {
    report.ok = false;
    report.errors.push(String(child.error || 'Electron exited with status ' + child.status));
  }
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (report) report.cleanup = { ok: true };
  } catch (error) {
    if (report) { report.cleanup = { ok: false, error: String(error) }; report.ok = false; }
    console.error(error); process.exitCode = 1;
  }
  if (report) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  if (process.exitCode) process.exit(process.exitCode);
  process.exit(child.status ?? 1);
}
const { app, BrowserWindow } = electron;
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict'), { pathToFileURL } = require('node:url');
const client = path.resolve(__dirname, '..'), output = process.argv[2];
assert.ok(output && path.isAbsolute(output), 'Absolute evidence directory required');
const read = file => fs.readFileSync(path.join(client, file), 'utf8');
const temporary = process.env.SODUWORK_ACCEPTANCE_REUSE_ROOT;
if (!temporary) throw Error('Run this fixture through its Node launcher');
fs.mkdirSync(output, { recursive: true }); app.setPath('userData', path.join(temporary, 'profile')); app.disableHardwareAcceleration();
const report = { ok: false, platform: process.platform, electron: process.versions.electron, chromium: process.versions.chrome,
  checks: [], errors: [], network: [], cleanup: { ok: false },
  boundary: 'Real Electron Chromium on the recorded platform, production TaskTraceApproval.openAcceptance, TaskConversationNavigation, ComposeSurface, openComposePanel, NativeChat, TaskController, SessionController, composer controls, DOM bindings and message renderer. WorkspaceHost forwards to the production composer; the rest of the shell is not loaded. Mouse/keyboard input is native Chromium input. Hub, model catalogs, archive snapshots, native conversation IPC, review submission failure and account identity are synthetic. Unrelated shell and collaboration surfaces use existing fixture doubles. No provider inference, real SDK/Runner, main-process archive synchronization, Hub approval persistence, remote executor or other-OS native validation.' };
let win;
const js = async code => {
  const value = await win.webContents.executeJavaScript(`(async()=>{try{return await(0,eval)(${JSON.stringify(code)})}
    catch(error){return {fixtureError:error.stack||String(error)}}})()`, true);
  if (value?.fixtureError) throw Error(value.fixtureError);
  return value;
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const state = () => js(`({calls,errors,toasts,info:NativeChat.sessionInfo(),session:fixtureContext?._sessionOptions,
  snapshot:fixtureContext?._snap,input:document.querySelector('#nchatInput')?.value,body:document.body.innerText,
  reviewHistory:Object.fromEntries(Object.keys(localStorage).filter(key=>key.includes(':review-history:')).map(key=>[key,localStorage.getItem(key)]))})`);
async function until(code, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await js(code)) return; await delay(20); }
  throw Error('Timed out: ' + code + '\nState: ' + JSON.stringify(await state()));
}
async function click(selector) {
  const previous = await js('clicks.length');
  const point = await js(`(async()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control: '+${JSON.stringify(selector)});
    for(let frame=0;frame<3;frame++){
      e.scrollIntoView({block:'center',behavior:'instant'});
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    }
    const r=e.getBoundingClientRect(),p={x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};
    if(e.disabled||!e.contains(document.elementFromPoint(p.x,p.y)))throw Error('Control unavailable');return p})()`);
  for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  await until('clicks.length>' + previous);
}
async function screenshot(name) {
  const shot = await win.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  fs.writeFileSync(path.join(output, name + '.png'), Buffer.from(shot.data, 'base64'));
}
app.whenReady().then(async () => {
  try {
    const css = [...read('desk.html').matchAll(/<link\b[^>]*href=["']([^"']+\.css)["'][^>]*>/g)].map(match => match[1]);
    const html = path.join(temporary, 'fixture.html');
    fs.writeFileSync(html, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' + css.map(file =>
      '<link rel="stylesheet" href="' + pathToFileURL(path.join(client, file)).href + '">').join('') +
      '<style>body{margin:0;padding:20px;background:#fafafa}#composePanel{height:900px;display:block}#cpChat{display:block;height:100%}.nchat{height:100%}</style>' +
      '</head><body><main id="composePanel"><div id="cpChat"></div></main></body></html>');
    win = new BrowserWindow({ show: false, width: 1360, height: 1020,
      webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (request, done) => { report.network.push(request.url); done({ cancel: true }); });
    await win.loadFile(html); win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await require('./lib/conversation-send-harness.cjs').install(win, read, ['chat-work-intent']);
    await js(read('core/task-conversation-navigation.js') + '\nvoid 0;');
    await js(read('core/requirements.js') + '\nvoid 0;');
    await js(read('components/panels/task-trace-approval.js') + '\nvoid 0;');
    await js(read('components/panels/compose-surface.js') + '\nvoid 0;');
    await js(read('components/panels/panels-compose.js') + '\nvoid 0;');
    await js(`window.__deskPanel='workspace';
      window.WorkspaceHost={open:(view,payload)=>{calls.push({kind:'workspace-open',view,payload:structuredClone(payload)});
        return openComposePanel(payload);}};void 0;`);
    const runtimes = ['pi', 'qwen', 'opencode', 'dsh', 'kimi', 'codex-harness', 'codex'];
    await js(`window.runtimeRows=${JSON.stringify(runtimes)}.map(id=>({id,displayName:id,
        modelMode:['codex'].includes(id)?'account':'managed'}));
      low.runtimes=async()=>({ok:true,runtimes:runtimeRows,availableRuntimes:runtimeRows});low.conversationRuntimes=low.runtimes;
      low.history=async()=>{calls.push({kind:'history'});return {ok:true,chats:[]};};
      window.liveId='';window.liveRef='';window.liveMessages=[];
      idle=()=>({status:'idle',messages:structuredClone(liveMessages),tools:[],adapterId:runtimeId,
        execution:{running:false,taskExecutions:[]},modelSelection:{name:model.id,model}});
      low.open=async options=>{calls.push({kind:'open',options:structuredClone(options)});
        if(options.chatId===originalId&&archiveState!=='exists')return {ok:false,notFound:archiveState==='missing',
          code:archiveState==='missing'?'SESSION_NOT_FOUND':'ACCOUNT_HISTORY_UNAVAILABLE',
          reason:archiveState==='missing'?'Original archive is missing':'Original archive temporarily unavailable'};
        liveId=options.chatId||'replacement-'+task.id;liveRef='ref-'+liveId;
        liveMessages=options.chatId===originalId?[{role:'user',text:'Original execution instruction'},
          {role:'assistant',blocks:[{kind:'text',text:'Original delivery evidence for '+task.id}],done:true}]:[];
        const snapshot=idle();
        if(window.previewReview && options.historyIntent==='view' && liveId===originalId){
          liveRef='preview-'+liveId;
          Object.assign(snapshot.execution,{canContinueOnDevice:true,requirementPreview:true});
          snapshot.localReplica=true;
        }
        return {ok:true,ref:liveRef,sessionId:liveId,adapterId:runtimeId,model,snapshot,taskIds:liveId==='other-chat'?[]:[task.id],
          ...(options.acceptanceSession?{acceptanceSession:{taskRef:task.id,approvalId:options.approvalId,acceptanceMode:options.acceptanceMode}}:{})};};
      low.send=async(ref,text,attachments,options)=>{calls.push({kind:'send',ref,sessionId:liveId,text,
          options:structuredClone(options),adapterId:runtimeId,model:model.id,history:structuredClone(liveMessages)});
        liveMessages.push({role:'user',text});return {ok:true,snapshot:idle()};};
      window.pendingReview=()=>({id:'approval-'+task.id,taskId:task.id,action:'review',status:'pending',
        artifactVersionId:'frozen-artifact-'+task.id,assignment:{userId:'fixture-owner'}});
      SoduWorkAPI.taskTrace=async()=>({trace:{task:structuredClone(task),approvals:[pendingReview()],timeline:[]}});
      SoduWorkAPI.listApprovals=async()=>({pendingTasks:[{id:'approval-'+task.id}],items:[]});
      SoduWorkAPI.approvalDetail=async id=>{calls.push({kind:'approval-detail',id});return {item:{...pendingReview(),id}};};
      SoduWorkAPI.getAcceptanceContext=async id=>{calls.push({kind:'acceptance-context',id});return {criteria:['Verify the saved delivery'],artifactVersionId:'frozen-artifact-'+id,
        requirementTimeline:{schemaVersion:1,rows:[{kind:'supplement',at:'2026-12-11T01:00:00Z',text:'Recorded review supplement'}]}};};
      window.openReview=()=>TaskTraceApproval.openAcceptance(task,{approvalId:'approval-'+task.id,acceptanceMode:reviewOptions.acceptanceMode,
        acceptanceInstruction:'Explicit reviewer note'})
        .then(()=>true,error=>{window.navigationError=String(error.message);return false;});
      window.__teamCap={meId:'fixture-owner'};void 0;`);
    async function setupTask(id, runtime, mode, availability) {
      const model = ['codex'].includes(runtime)
        ? { id: runtime + '-account-model', label: runtime + ' account model' }
        : { id: 'local:model-' + 'd'.repeat(32), label: 'Private review model', localOnly: true };
      await js(`NativeChat.reset();calls=[];toasts=[];errors=[];modelCalls=0;catalogMode='ok';
        window.runtimeId=${JSON.stringify(runtime)};window.archiveState=${JSON.stringify(availability)};model=${JSON.stringify(model)};
        task={id:${JSON.stringify(id)},title:'Review saved evidence',kind:'requirement',status:'done',requirementStage:'reviewing',canViewExecution:true,canReview:true,myRoles:['creator','executor'],
          createdBy:'fixture-owner',assigneeUserId:'fixture-owner',acceptanceCriteria:['Verify the saved delivery'],
          workRouting:{conversationTurn:{conversationId:'original-'+${JSON.stringify(id)},state:'completed',executor:'native'}}};
        window.originalId=task.workRouting.conversationTurn.conversationId;
        window.reviewOptions={source:'acceptance',chatId:originalId,acceptanceSession:false,reuseExecutionSession:true,
          acceptanceExecutionSession:true,acceptanceMode:${JSON.stringify(mode)},approvalId:'approval-'+task.id,
          sessionOptions:{adapterId:runtimeId,modelName:model.id}};void 0;`);
      await js('fixtureContext._sessionOptions={adapterId:runtimeId,modelName:model.id};void 0;');
      return model;
    }
    await js(read('components/requirements/requirement-fields.js') + '\nvoid 0;');
    await js(read('components/requirements/requirements-detail.js') + '\nvoid 0;');
    await js('window.RequirementsBoard={context:()=>({approvals:new Map([[task.id,pendingReview()]])})};void 0;');
    async function openDetails() {
      await js('RequirementsDetail.open(task.id)');
      await until('document.querySelector("[data-rq-approval-card] [data-tfd-approval-id]")?.getBoundingClientRect().height>0');
    }
    for (const route of ['pool', 'chat']) for (const scenario of ['empty', 'note', 'switch-chats']) {
      const note = scenario === 'empty' ? '' : 'Check the length';
      const id = 'switch-' + route + '-' + scenario;
      await setupTask(id, 'pi', 'manual', 'exists');
      if (route === 'chat') {
        assert.equal(await js('openTaskConversation(task.id,task.title,{chatId:originalId})'), true);
        await until('document.querySelector("[data-tfd-approval-id]")?.getBoundingClientRect().height>0');
      } else await openDetails();
      if (note) { await click('[data-tfd-approval-note]'); await win.webContents.insertText(note); }
      await click('[data-tfd-acceptance-session="1"]');
      await until('fixtureContext._sessionOptions.acceptanceExecutionSession && !document.querySelector("[data-rq-approval-card]")');
      assert.match((await state()).input, /^【验收分析】/);
      if (scenario === 'switch-chats') await js('openComposePanel({tab:"chat",chatId:"other-chat"})');
      await openDetails();
      await click('[data-rq-approval-card] [data-tfd-acceptance-mode][value="auto"]');
      if (note) { await click('[data-rq-approval-card] [data-tfd-approval-note]'); await win.webContents.insertText(note); }
      await click('[data-rq-approval-card] [data-tfd-acceptance-session="auto"]');
      await until('fixtureContext._sessionOptions.acceptanceMode==="auto" && !document.querySelector("[data-rq-approval-card]")');
      const switched = await state();
      assert.equal(switched.calls.filter(row => row.kind === 'send').length, 0);
      assert.match(switched.input, /^【自动验收】/);
      assert.doesNotMatch(switched.input, /最终由我确认/);
      assert.equal(switched.input.match(/本次验收补充说明/g)?.length || 0, note ? 1 : 0);
      if (note) assert.equal(switched.input.split(note).length, 2);
      if (scenario === 'switch-chats') {
        await js('openComposePanel({tab:"chat",chatId:"other-chat"})');
        await js('openComposePanel({tab:"chat",chatId:originalId})');
        await until('!!document.querySelector("[data-acceptance-reopen]")');
        await click('[data-acceptance-reopen]');
        await until('fixtureContext._sessionOptions.acceptanceMode==="auto" && !fixtureContext._reviewReopen');
        assert.equal((await state()).input, switched.input);
        assert.equal(await js('calls.filter(row=>row.kind==="send").length'), 0);
      }
      await click('#nchatSend');
      await until('calls.some(row=>row.kind==="send") && fixtureContext._sendState==="idle"');
      const sends = (await state()).calls.filter(row => row.kind === 'send');
      assert.equal(sends.length, 1);
      assert.equal(sends[0].sessionId, 'original-' + id);
      assert.equal(sends[0].text, switched.input);
      assert.equal(sends[0].options.taskExecution.acceptanceMode, 'auto');
      assert.equal(sends[0].options.taskExecution.acceptanceArtifactVersionId, 'frozen-artifact-' + id);
      assert.deepEqual(await js('errors'), []);
      report.checks.push({ id, ok: true });
    }
    for (const runtime of runtimes) for (const mode of ['manual', 'auto']) for (const route of ['pool', 'chat']) for (const availability of (route === 'chat' ? ['exists'] : ['exists', 'missing', 'unreadable'])) {
      const id = runtime + '-' + mode + '-' + route + '-' + availability;
      const model = await setupTask(id, runtime, mode, availability);
      let opened;
      if (route === 'chat') {
        assert.equal(await js('openTaskConversation(task.id,task.title,{chatId:originalId})'), true);
        await until(`document.querySelector('[data-tfd-approval-id]')?.getBoundingClientRect().height>0`);
        assert.equal(await js('document.querySelectorAll("[data-tfd-approval-id]").length'), 1,
          'Completed delivery must show one acceptance card before entering analysis');
        // Count navigation and preflight from this click, not the preceding normal archive open.
        await js('calls=[];void 0;');
        await js(`document.querySelector('[data-tfd-approval-note]').value='Explicit reviewer note';void 0;`);
        if (mode === 'auto') await click('[data-tfd-acceptance-mode][value="auto"]');
        if (runtime === 'pi') await screenshot('chat-' + mode + '-before-analysis');
        await click('[data-tfd-acceptance-session="' + (mode === 'auto' ? 'auto' : '1') + '"]');
        await until('fixtureContext._sessionOptions.acceptanceExecutionSession===true');
        opened = true;
      } else opened = await js('openReview()');
      if (opened && availability==='exists')
        await until(`document.body.innerText.includes(${JSON.stringify('Original delivery evidence for '+id)})`);
      const actual = await state(), opens = actual.calls.filter(row => row.kind === 'open');
      if (route === 'pool') assert.equal(opens[0].options.chatId, 'original-' + id, 'A paginated empty history must still open the exact original archive');
      assert.equal(actual.calls.filter(row => row.kind === 'send').length, 0);
      assert.ok(actual.calls.filter(row => row.kind === 'approval-detail').length >= 1);
      assert.equal(actual.calls.filter(row => row.kind === 'acceptance-context').length, 1,
        'Manual analysis and automatic acceptance both read the authoritative review context before navigation');
      if (availability === 'unreadable') {
        assert.equal(opened, false); assert.equal(opens.length, 1, 'A failed archive read must not create another conversation');
        assert.equal(actual.snapshot.sessionNotFound, false); assert.equal(actual.snapshot.sessionOpenCode, 'ACCOUNT_HISTORY_UNAVAILABLE');
        await click('#nchatInput'); await until("document.activeElement?.id==='nchatInput'");
        await win.webContents.insertText('Keep the review draft while the archive is unavailable');
        for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Return' });
        await delay(40);
        assert.equal(await js('calls.filter(row=>row.kind==="send").length'), 0);
        assert.equal(await js('calls.filter(row=>row.kind==="open").length'), 1);
        assert.match(await js('document.querySelector("#nchatInput").value'), /Keep the review draft/);
        await until(`document.querySelector('.nbad.show')?.textContent.includes('Original archive temporarily unavailable')`);
        assert.match(await js('document.body.innerText'), /Original archive temporarily unavailable/);
        assert.equal(await js('Boolean(document.querySelector("[data-session-retry]"))'), true);
        await js("archiveState='exists';void 0;");
        assert.equal(await js('openReview()'), true, 'A new explicit review attempt may reopen the original once it becomes readable');
        assert.equal(await js('NativeChat.sessionInfo().sessionId'), 'original-' + id);
        assert.equal(await js('calls.filter(row=>row.kind==="open").at(-1).options.chatId'), 'original-' + id);
        await click('#nchatSend');
        await until(`calls.filter(row=>row.kind==='send').length===1&&fixtureContext._sendState==='idle'`);
        const recovered = await js('calls.find(row=>row.kind==="send")');
        assert.equal(recovered.sessionId, 'original-' + id); assert.equal(recovered.options.taskId, id);
        assert.equal(recovered.options.taskExecution.acceptanceOnly, true);
        assert.equal(recovered.options.taskExecution.acceptanceMode, mode);
        assert.equal(recovered.options.taskExecution.approvalId, 'approval-' + id);
        assert.equal(recovered.history.length, 2);
      } else {
        assert.equal(opened, true); assert.equal(opens.length, route === 'chat' ? 0 : availability === 'exists' ? 1 : 2);
        const expectedId = availability === 'exists' ? 'original-' + id : 'replacement-' + id;
        assert.equal(actual.info.sessionId, expectedId); assert.equal(actual.info.adapterId, runtime); assert.equal(actual.info.model, model.id);
        if (availability === 'missing') assert.equal(opens[1].options.chatId, undefined);
        assert.equal(actual.session.acceptanceExecutionSession, availability === 'exists');
        assert.equal(actual.session.acceptanceSession, availability === 'missing');
        await until('document.querySelectorAll("[data-tfd-approval-id]").length===0');
        // A delayed task refresh must not restore the old decision controls during analysis.
        await js('fixtureContext._loadCollabTask(task.id).then(()=>true)');
        assert.equal(await js('document.querySelectorAll("[data-tfd-approval-id]").length'), 0);
        if (mode === 'auto') assert.equal(await js('document.querySelectorAll("[data-acceptance-operation],[data-acceptance-reopen]").length'), 0,
          'The active auto draft must not leave a second operation card above the composer');
        if (runtime === 'pi' && availability === 'exists') await screenshot(route + '-' + mode + '-analysis-open');
        assert.ok(actual.input.startsWith(mode === 'auto' ? '【自动验收】' : '【验收分析】'));
        assert.match(actual.input,/Explicit reviewer note/);
        assert.match(actual.input,/Recorded review supplement/);
        if (availability === 'exists') assert.match(actual.body, /Original delivery evidence/);
        const reopenDraft = ['pi','qwen','opencode'].includes(runtime) && mode === 'auto' && route === 'chat';
        const preview = reopenDraft && runtime !== 'qwen';
        const editDuringOpen = preview && runtime === 'opencode';
        if (reopenDraft) {
          await js(`const input=document.querySelector('#nchatInput');input.value+=' edited by reviewer';
            input.dispatchEvent(new Event('input',{bubbles:true}));void 0;`);
          if (preview) {
            await js('openComposePanel({tab:"chat",chatId:"other-chat"})');
            await js('window.previewReview=true;void 0;');
          } else await js('NativeChat.reset();void 0;');
          await js('openComposePanel({tab:"chat",chatId:originalId})');
          await js('window.previewReview=false;void 0;');
          await until('!!document.querySelector("[data-acceptance-reopen]")');
          assert.equal(await js('document.querySelectorAll("[data-acceptance-operation],[data-tfd-approval-id]").length'), 0);
          assert.match(await js('document.querySelector("#nchatInput").value'), /edited by reviewer/);
          if (preview) {
            assert.equal(await js('fixtureContext._snap.execution.requirementPreview'),true);
            await js(`window.deferReview=()=>{window.resumeReview=null;const read=SoduWorkAPI.getAcceptanceContext;
              SoduWorkAPI.getAcceptanceContext=async id=>{SoduWorkAPI.getAcceptanceContext=read;
                await new Promise(resolve=>window.resumeReview=resolve);return read(id)}};deferReview();`);
            await click('[data-acceptance-reopen]');
            await until('!!window.resumeReview');
            await click('#nchatSend');
            await until('!!fixtureContext._sendPreflight');
            await js('window.oldReview=fixtureContext._reviewReopen;openComposePanel({tab:"chat",chatId:"other-chat"})');
            await js('resumeReview();oldReview');
            assert.equal(await js('NativeChat.sessionInfo().sessionId'),'other-chat');
            assert.equal(await js('calls.filter(row=>row.kind==="send").length'),0);
            await js('window.previewReview=true;openComposePanel({tab:"chat",chatId:originalId})');
            await js('window.previewReview=false;deferReview()');
            await until('!!document.querySelector("[data-acceptance-reopen]")');
          } else {
            await click('#nchatSend');
            await until('toasts.some(text=>String(text).includes("重新打开验收草稿")) || calls.some(row=>row.kind==="send")');
            assert.equal(await js('calls.filter(row=>row.kind==="send").length'), 0, 'An unbound draft must not send as ordinary chat');
            await until('!!document.querySelector("[data-acceptance-reopen]")');
          }
          await click('[data-acceptance-reopen]');
          if (preview) {
            await until('!!window.resumeReview');
            await js('fixtureContext._bindCollaborationTask(task.id,task.title,{passive:true,preview:true,persist:false,taskMeta:task});void 0;');
            await click('#nchatSend');
            await until('!!fixtureContext._sendPreflight');
            if (editDuringOpen) await js(`const field=document.querySelector('#nchatInput');field.value+=' later edit';
              field.dispatchEvent(new Event('input',{bubbles:true}));void 0;`);
            assert.equal(await js('calls.filter(row=>row.kind==="send").length'),0);
            await js('resumeReview();void 0;');
          }
          await until('fixtureContext._sessionOptions.acceptanceExecutionSession===true');
          if (editDuringOpen) {
            await until('!fixtureContext._sendPreflight');
            assert.equal(await js('calls.filter(row=>row.kind==="send").length'),0);
            assert.match(await js('document.querySelector("#nchatInput").value'),/later edit/);
          }
          if (!preview) assert.equal(await js('calls.filter(row=>row.kind==="send").length'), 0);
          else assert.equal(await js('toasts.some(text=>String(text).includes("重新打开验收草稿"))'),false);
          assert.equal(await js('document.querySelectorAll("[data-acceptance-reopen]").length'), 0);
        }
        if (!preview || editDuringOpen) await click('#nchatSend');
        await until(`calls.filter(row=>row.kind==='send').length===1&&fixtureContext._sendState==='idle'`);
        const sent = await js('calls.find(row=>row.kind==="send")');
        assert.equal(sent.sessionId, expectedId); assert.equal(sent.ref, 'ref-' + expectedId);
        assert.equal(sent.adapterId, runtime); assert.equal(sent.model, model.id);
        assert.equal(sent.options.taskId, id); assert.equal(sent.options.taskExecution.acceptanceOnly, true);
        if (mode === 'auto') assert.equal(sent.options.taskExecution.acceptanceArtifactVersionId, 'frozen-artifact-' + id);
        if (reopenDraft) assert.match(sent.text, /edited by reviewer/);
        assert.equal(sent.options.taskExecution.acceptanceMode, mode); assert.equal(sent.options.taskExecution.approvalId, 'approval-' + id);
        assert.equal(sent.options.taskExecution.acceptanceExecutionSession === true, availability === 'exists');
        assert.equal(sent.history.length, availability === 'exists' ? 2 : 0);
        assert.equal(await js('modelCalls>0'), !['codex'].includes(runtime));
        assert.equal(await js('openTaskConversation(task.id,task.title,reviewOptions)'), true);
        assert.equal(await js('NativeChat.sessionInfo().sessionId'), expectedId, 'Repeated review opens must keep the confirmed archive');
        assert.equal(await js('calls.filter(row=>row.kind==="open").length'), opens.length + (preview ? 5 : Number(reopenDraft)));
        assert.equal(await js('calls.filter(row=>row.kind==="send").length'), 1, 'Reopening review never sends another turn automatically');
        if (reopenDraft) {
          await js(`NativeChat.reset();void 0;`);
          assert.equal(await js('openTaskConversation(task.id,task.title,{chatId:originalId})'), true);
          await js('fixtureContext._loadCollabTask(task.id).then(()=>true)');
          assert.equal(await js('document.querySelectorAll("[data-tfd-approval-id]").length'), 0,
            'Reopening the original archive while the review is still pending must keep the original form retired');
          await until(`Boolean(document.querySelector('[data-acceptance-reopen]'))`);
          // A sidebar reopen has only the chat ID. It must restore review controls without a task-page refresh.
          await js('NativeChat.reset();void 0;');
          await js('openComposePanel({tab:"chat",chatId:originalId})');
          await until('!!document.querySelector("[data-acceptance-reopen]")');
          await js("fixtureContext._snap={...fixtureContext._snap,status:'streaming'};fixtureContext._render();void 0;");
          assert.equal(await js('document.querySelectorAll("[data-acceptance-operation],[data-tfd-approval-id],[data-acceptance-reopen]").length'), 0);
          await js("fixtureContext._snap={...fixtureContext._snap,status:'idle'};fixtureContext._render();void 0;");
          assert.equal(await js('fixtureContext._collabTasks.get(task.id)?.passive'), true);
          assert.equal(await js('document.querySelectorAll("[data-tfd-approval-id]").length'), 0);
          assert.equal(await js('document.querySelectorAll("[data-acceptance-operation]").length'), 0);
          await js(`fixtureContext._snap={...fixtureContext._snap,status:'failed',statusText:'Synthetic review submission failed'};
            fixtureContext._render();void 0;`);
          assert.match(await js('document.querySelector("[data-acceptance-reopen]").closest(".nacceptance-result").textContent'), /本轮验收未完成/);
          assert.equal(await js('Boolean(document.querySelector("[data-acceptance-result-action=approve]"))'), false);
          assert.equal(await js('task.status'), 'done');
          assert.equal(await js('Boolean(task.reviewedAt)'), false);
          await js(`document.querySelector('[data-acceptance-reopen]').scrollIntoView({block:'center',behavior:'instant'});
            new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))`);
          await screenshot('pending-review-after-reopen');
          await click('[data-acceptance-reopen]');
          await until('fixtureContext._sessionOptions.acceptanceExecutionSession===true');
          assert.equal(await js('calls.filter(row=>row.kind==="send").length'), 1,
            'Retry navigation prepares a draft without resubmitting the review');
          assert.match(await js('document.querySelector("#nchatInput").value'), /^【自动验收】/);
          assert.equal(await js('document.querySelectorAll("[data-acceptance-operation],[data-acceptance-reopen]").length'), 0);
          // A replacement can arrive while an edited retry is parked in another chat.
          await js(`const input=document.querySelector('#nchatInput');input.value+=' old version note';
            input.dispatchEvent(new Event('input',{bubbles:true}));NativeChat.reset();
            window.previousReview=pendingReview;window.previousContext=SoduWorkAPI.getAcceptanceContext;
            window.pendingReview=()=>({...previousReview(),artifactVersionId:'replacement'});
            SoduWorkAPI.getAcceptanceContext=async id=>({...await previousContext(id),artifactVersionId:'replacement'});
            toasts=[];void 0;`);
          await js('openComposePanel({tab:"chat",chatId:originalId})');
          await until('!!document.querySelector("[data-tfd-approval-id]:not([hidden])")');
          await click('[data-tfd-acceptance-mode][value="auto"]');
          await click('[data-tfd-acceptance-session="auto"]');
          await until('toasts.some(text=>String(text).includes("清空输入框"))');
          assert.equal(await js('toasts.length'), 1, 'The draft remedy must not be replaced by a generic failure');
          assert.match(await js('document.querySelector("#nchatInput").value'), /old version note/);
          await js(`const input=document.querySelector('#nchatInput');input.value='';
            input.dispatchEvent(new Event('input',{bubbles:true}));void 0;`);
          await until(`document.querySelector('[data-tfd-acceptance-session="auto"]')?.disabled===false`);
          await click('[data-tfd-acceptance-session="auto"]');
          await until('fixtureContext._sessionOptions.acceptanceArtifactVersionId==="replacement"');
          assert.doesNotMatch(await js('document.querySelector("#nchatInput").value'), /old version note/);
          assert.equal(await js('calls.filter(row=>row.kind==="send").length'), 1);
          await js('window.pendingReview=previousReview;SoduWorkAPI.getAcceptanceContext=previousContext;void 0;');
        }
      }
      assert.deepEqual(await js('errors'), []);
      assert.equal(await js('document.querySelectorAll("[data-tfd-approval-id]").length'), 0,
        'Opening, sending, retrying or reopening acceptance must keep the old card hidden');
      report.checks.push({ runtime, mode, route, archive: availability, ok: true });
      console.log('PASS ' + id);
    }
    assert.deepEqual(report.network, []); await screenshot('final'); report.ok = true;
  } catch (error) {
    report.errors.push(error.stack || String(error));
    try { report.failureState = await state(); await screenshot('failure'); } catch (failure) { report.errors.push(String(failure)); }
  } finally {
    try { win?.destroy(); report.cleanup = { ok: false, deferredUntilProcessExit: true }; }
    catch (error) { report.cleanup.error = String(error); report.ok = false; }
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, output, errors: report.errors }));
    app.exit(report.ok ? 0 : 1);
  }
});
