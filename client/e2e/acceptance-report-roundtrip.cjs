'use strict';

// Real report files, production acceptance and Chromium controls cross a disposable HTTP Hub.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), {pathToFileURL} = require('node:url');
const electron = require('electron');
const output = process.argv[2];
if (!path.isAbsolute(output || '')) throw Error('Absolute evidence directory required');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const client = path.resolve(__dirname, '..'), backend = path.resolve(client, '../hub-backend');
const cleanEnvironment = () => Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'SystemRoot', 'WINDIR'].filter(key => process.env[key]).map(key => [key, process.env[key]]));

async function launch() {
  const {spawn, spawnSync} = require('node:child_process'), net = require('node:net');
  const python = process.argv[3] || process.env.SODUWORK_TEST_PYTHON || path.join(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-collab-e2e-'));
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const hub = 'http://127.0.0.1:' + port; fs.mkdirSync(output, {recursive: true});
  let logs = '', result;
  const server = spawn(python, ['-m', 'uvicorn', 'tests.acceptance_browser_server:app', '--host', '127.0.0.1', '--port', String(port)],
    {cwd: backend, env: {...cleanEnvironment(), SODUWORK_COLLAB_E2E_ROOT: root}, stdio: ['ignore', 'pipe', 'pipe']});
  server.on('error', error => { logs += String(error); });
  for (const stream of [server.stdout, server.stderr]) stream.on('data', data => { logs += data; });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 150; attempt++) {
      try { ready = (await (await fetch(hub + '/ready')).json()).isolated === true; } catch { /* Starting. */ }
      if (ready || server.exitCode !== null) break;
      await delay(100);
    }
    if (!ready) throw Error('Isolated Hub failed to start: ' + logs);
    // Windows Electron rejects extra arguments following a protocol URL.
    result = spawnSync(electron, [__filename, output, root, hub],
      {cwd: client, env: cleanEnvironment(), stdio: 'inherit', timeout: 120000});
    process.exitCode = result.status ?? 1;
  } finally {
    server.kill(); await Promise.race([new Promise(resolve => server.once('exit', resolve)), delay(3000)]);
    fs.writeFileSync(path.join(output, 'hub.log'), logs.replace(/([?&]session=)[^&\s"]+/g, '$1[redacted]'));
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  }
}

async function run() {
  const {app, BrowserWindow, ipcMain} = electron;
  const root = process.argv[3], hub = process.argv[4];
  assert.match(hub, /^http:\/\/127\.0\.0\.1:\d+$/); assert.ok(path.isAbsolute(root || ''));
  app.setPath('userData', path.join(root, 'profile')); app.disableHardwareAcceleration();
  const report = {ok: false, checks: [], errors: [], platform: process.platform,
    boundary: 'Production report parsing, acceptance preparation, turn queue, authenticated HTTP/SQLite Hub approval, NativeChat navigation and Chromium mouse clicks. Deterministic model writes a real JSON file; original native archive/IPC and unrelated shell services are fixture boundaries. No real provider, account, production profile or remote service.'};
  const read = file => fs.readFileSync(path.join(client, file), 'utf8');
  let win, identity, submittedVersion, messages = [], pendingMode = 'valid';
  const taskId = 'native-delivery-roundtrip', conversationId = taskId + '-chat';
  const js = async code => {
    const value = await win.webContents.executeJavaScript(`(async()=>{try{return await(0,eval)(${JSON.stringify(code)})}
      catch(error){return {fixtureError:error.stack||String(error)}}})()`, true);
    if (value?.fixtureError) throw Error(value.fixtureError); return value;
  };
  const until = async expression => {
    for (let attempt = 0; attempt < 160; attempt++) { if (await js(expression)) return; await delay(25); }
    throw Error('Timed out: ' + expression + '\n' + await js('document.body.innerText'));
  };
  const click = async selector => {
    const before = await js('clicks.length');
    const point = await js(`(async()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)throw Error('Unavailable control');
      e.scrollIntoView({block:'center',behavior:'instant'});await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const b=e.getBoundingClientRect(),p={x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)};
      if(!e.contains(document.elementFromPoint(p.x,p.y)))throw Error('Control obscured');return p;})()`);
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({type, ...point, button: 'left', clickCount: 1});
    await until('clicks.length>' + before);
  };
  const taskInput = require('../main/pi-session/task-input');
  const request = (route, body) => taskInput.request(identity, route, body);
  const call = async (route, actor = 'recipient', method = 'GET', body) => {
    const response = await fetch(hub + route, {method, headers: {'Content-Type': 'application/json', 'X-Soduwork-Device': 'e2e-' + actor},
      ...(body ? {body: JSON.stringify(body)} : {})});
    return {status: response.status, body: await response.json()};
  };
  const snapshot = () => ({status: 'idle', messages: structuredClone(messages), tools: [], adapterId: 'pi',
    execution: {running: false, taskExecutions: []}, modelSelection: {name: 'deterministic', model: {id: 'deterministic', label: 'Deterministic review'}}});
  async function execute(options) {
    const cwd = path.join(root, 'review'); fs.mkdirSync(cwd, {recursive: true});
    const handle = {cwd, sessionId: conversationId, taskRef: taskId, adapterId: 'pi',
      appendTaskMessage: async (role, text, _files, id, key) => messages.push({role, taskId: id, taskOutputKey: key,
        blocks: [{kind: 'text', text, done: true}], done: true})};
    const context = await request('/tasks/' + taskId + '/acceptance-context');
    const turn = await taskInput.prepare(identity, taskId, conversationId, options.submissionId, 'Review the fixed delivery',
      options.taskExecution, {handle, identityOf: async () => identity});
    await turn.beforeTurn();
    const content = {verdict: 'approve', summary: 'The delivered page includes its linked stylesheet.',
      checks: context.criteria.map(criterion => ({criterion: criterion.id, result: 'pass',
        evidence: 'index.html links style.css and the uploaded stylesheet contains body{color:purple}.',
        evidenceRefs: [pendingMode === 'valid' ? context.attachmentIds[0] : 'unknown-attachment-id']}))};
    fs.writeFileSync(turn.reportPath, JSON.stringify(content));
    messages.push({role: 'user', text: turn.displayText, submissionId: turn.submissionId},
      {role: 'assistant', blocks: [{kind: 'text', text: 'The fixed delivery was checked; the report is ready.', done: true}], done: true});
    const queue = require('../main/pi-session/turn-queue').createTurnQueue();
    queue.add({text: turn.displayText, options: {submissionId: turn.submissionId, afterTurn: turn.afterTurn}});
    const result = await queue.run(queue.take(), async () => ({ok: true, snapshot: snapshot()}));
    return {...result, snapshot: snapshot()};
  }
  await app.whenReady();
  try {
    await require('./task-delivery-roundtrip.cjs')(hub, call, report);
    const enrollment = await fetch(hub + '/api/v1/clients/enroll', {method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Device-Key': 'isolated-requirements-fixture-key-never-production'},
      body: JSON.stringify({device: 'e2e-recipient', name: 'Isolated acceptance roundtrip'})});
    assert.equal(enrollment.status, 200);
    identity = {hub, clientId: 'e2e-recipient', session: (await enrollment.json()).session};
    const initial = await request('/tasks/' + taskId);
    assert.equal(initial.createdBy, 'recipient'); assert.equal(initial.requirementStage, 'reviewing');
    const context = await request('/tasks/' + taskId + '/acceptance-context');
    assert.ok(context.evidenceRefOptions.length); assert.ok(context.attachmentIds.length);
    const options = {submissionId: 'invalid-reference-turn', taskExecution: {acceptanceOnly: true, acceptanceMode: 'auto',
      acceptanceExecutionSession: true, approvalId: context.approvalId}};
    pendingMode = 'invalid'; const failed = await execute(options);
    assert.equal(failed.ok, false); assert.match(failed.reason, /报告|引用|附件|evidence/i);
    const unchanged = await request('/tasks/' + taskId);
    assert.equal(unchanged.requirementStage, 'reviewing'); assert.ok(!unchanged.reviewedAt);
    report.checks.push('Unknown attachment string fails closed through the production queue and leaves the real Hub task pending review');
    pendingMode = 'valid'; messages = [{role: 'user', text: 'Build the page'},
      {role: 'assistant', blocks: [{kind: 'text', text: 'Original HTML and CSS were delivered.', done: true}], done: true}];
    const preload = path.join(root, 'preload.cjs');
    fs.writeFileSync(preload, "require('electron').contextBridge.exposeInMainWorld('acceptanceFixture',{request:(...args)=>require('electron').ipcRenderer.invoke('acceptance-roundtrip',...args)});");
    ipcMain.handle('acceptance-roundtrip', async (_event, action, value) => {
      if (action === 'submit') {
        submittedVersion = value.taskExecution.acceptanceArtifactVersionId;
        return execute(value);
      }
      if (action === 'task') return request('/tasks/' + taskId);
      if (action === 'context') return request('/tasks/' + taskId + '/acceptance-context');
      if (action === 'trace') return request('/tasks/' + taskId + '/trace');
      if (action === 'inbox') return request('/approvals');
      if (action === 'approval') return request('/approvals/' + encodeURIComponent(value));
      throw Error('Unsupported fixture operation');
    });
    const html = path.join(root, 'fixture.html');
    const styles = [...read('desk.html').matchAll(/<link\b[^>]*href=["']([^"']+\.css)["']/g)].map(match => match[1]);
    fs.writeFileSync(html, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' + styles.map(file =>
      '<link rel="stylesheet" href="' + pathToFileURL(path.join(client, file)).href + '">').join('') +
      '<style>body{margin:0;padding:20px}#composePanel{height:900px;display:block}#cpChat{display:block;height:100%}.nchat{height:100%}</style></head><body><main id="composePanel"><div id="cpChat"></div></main></body></html>');
    win = new BrowserWindow({show: false, width: 1360, height: 1020,
      webPreferences: {preload, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false}});
    win.webContents.session.webRequest.onBeforeRequest({urls: ['http://*/*', 'https://*/*']}, (_request, done) => done({cancel: true}));
    await win.loadFile(html);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled: true});
    await require('./lib/conversation-send-harness.cjs').install(win, read, ['chat-work-intent']);
    for (const file of ['core/task-conversation-navigation.js', 'core/requirements.js', 'components/panels/task-trace-approval.js',
      'components/panels/compose-surface.js', 'components/panels/panels-compose.js']) await js(read(file) + '\nvoid 0;');
    await js(`(async()=>{task=${JSON.stringify(initial)};model={id:'deterministic',label:'Deterministic review'};
      window.__deskPanel='workspace';window.WorkspaceHost={open:(_view,payload)=>openComposePanel(payload)};
      window.__teamCap={meId:'recipient'};window.liveMessages=${JSON.stringify(messages)};
      idle=()=>({status:'idle',messages:structuredClone(liveMessages),tools:[],adapterId:'pi',execution:{running:false,taskExecutions:[]},modelSelection:{name:model.id,model}});
      SoduWorkAPI.getTask=()=>acceptanceFixture.request('task');SoduWorkAPI.taskTrace=()=>acceptanceFixture.request('trace');
      SoduWorkAPI.getAcceptanceContext=()=>acceptanceFixture.request('context');SoduWorkAPI.approvalDetail=id=>acceptanceFixture.request('approval',id);
      SoduWorkAPI.listApprovals=()=>acceptanceFixture.request('inbox');
      low.history=async()=>({ok:true,chats:[]});low.open=async()=>({ok:true,ref:'roundtrip-ref',sessionId:${JSON.stringify(conversationId)},
        adapterId:'pi',model,taskIds:[task.id],snapshot:idle()});
      low.send=async(_ref,_text,_files,options)=>{window.sendResult=await acceptanceFixture.request('submit',options);
        liveMessages=sendResult.snapshot.messages;return sendResult;};
      fixtureContext._sessionOptions={adapterId:'pi',modelName:model.id};
      await openTaskConversation(task.id,task.title,{chatId:${JSON.stringify(conversationId)}});return true;})()`);
    await until('!!document.querySelector("[data-tfd-acceptance-mode][value=auto]:not([disabled])")');
    await click('[data-tfd-acceptance-mode][value="auto"]'); await click('[data-tfd-acceptance-session="auto"]');
    await until('fixtureContext._sessionOptions.acceptanceExecutionSession===true');
    await until('document.querySelectorAll("[data-tfd-approval-id]").length===0');
    report.checks.push('A real Chromium click opens automatic acceptance in the original same-person conversation and hides its pending decision card');
    await click('#nchatSend'); await until('!!window.sendResult');
    assert.equal(await js('sendResult.ok'), true, await js('sendResult.reason||""'));
    const accepted = await request('/tasks/' + taskId);
    assert.equal(accepted.status, 'done'); assert.ok(accepted.reviewedAt);
    const trace = await request('/tasks/' + taskId + '/trace');
    assert.equal(trace.timeline.filter(event => event.kind === 'artifact.auto_reviewed').length, 1);
    const recorded = trace.timeline.find(event => event.kind === 'artifact.auto_reviewed')?.detail?.report;
    assert.ok(recorded, 'Hub must retain the validated report');
    assert.deepEqual(recorded.checks[0].evidenceRefs, context.evidenceRefOptions.filter(ref => ref.ref === context.attachmentIds[0]),
      'Hub must retain the exact fingerprinted citation rather than dropping the legacy string');
    assert.equal(await js('liveMessages.some(row=>row.taskOutputKey?.startsWith("acceptance-result:"))'), true);
    const oldControls = 'document.querySelectorAll("[data-tfd-approval-action],[data-tfd-acceptance-session],[data-acceptance-reopen],[data-acceptance-operation]").length';
    const results = 'document.querySelectorAll(\'.nacceptance-result[aria-label="自动验收审核结果"]\').length';
    // No manual render, resize or navigation should be required after the send callback.
    await until(results + '===1');
    assert.equal(await js(oldControls), 0);
    await js('fixtureContext._loadCollabTask(task.id).then(()=>true)');
    await until('/验收通过|任务状态已更新/.test(document.body.innerText)');
    assert.equal(await js(oldControls), 0);
    assert.equal(await js(results), 1);
    assert.equal(submittedVersion, context.artifactVersionId);
    report.checks.push('An actual JSON report with a current attachment string passes production normalization and real Hub approval, emits the native confirmation receipt, and removes decision controls');
    await js(`(async()=>{NativeChat.reset();await openTaskConversation(task.id,task.title,{chatId:${JSON.stringify(conversationId)}});return true;})()`);
    await until('document.body.innerText.includes("任务状态已更新")');
    await until('document.querySelector(".nacceptance-result.is-confirmed")');
    assert.equal(await js(oldControls), 0);
    assert.equal(await js(results), 1);
    assert.deepEqual(await js('errors'), []);
    fs.writeFileSync(path.join(output, 'accepted-reopened.png'), (await win.webContents.capturePage()).toPNG());
    report.checks.push('Reopening the original archive against the approved Hub task retains the confirmation and cannot restore a pending acceptance card');
    report.ok = true;
  } catch (error) {
    report.errors.push(error.stack || String(error));
    if (win) report.failureState = await js('({errors,toasts,calls,session:fixtureContext?._sessionOptions,body:document.body.innerText})');
    if (win) fs.writeFileSync(path.join(output, 'failure.png'), (await win.webContents.capturePage()).toPNG());
  } finally {
    win?.destroy(); ipcMain.removeHandler('acceptance-roundtrip');
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report)); app.exit(report.ok ? 0 : 1);
  }
}

if (typeof electron === 'string') launch().catch(error => { console.error(error); process.exitCode = 1; });
else run().catch(error => { console.error(error); electron.app.exit(1); });
