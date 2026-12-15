'use strict';

// Real Electron, preload and NativeChat with production desktop script order.
// The desktop uses the real workflow continuation controller with a temporary
// journal and synthetic node outputs. No model or business service is used.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const result = require('node:child_process').spawnSync(electron,
    [__filename, ...process.argv.slice(2), '--disable-gpu'],
    { env, windowsHide: true, stdio: 'inherit', timeout: 60000 });
  if (result.error) console.error(result.error.message);
  process.exit(result.status ?? 1);
}

const { app, BrowserWindow, ipcMain } = electron;
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), { pathToFileURL } = require('node:url');
const client = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-debug-card-'));
const out = path.resolve(process.argv.slice(2).find(value => !value.startsWith('--')) ||
  path.join(client, '../outputs/plugin-debug-card-ownership'));
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(temp, 'profile'));
app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
const stream = require('../main/pi-session/event-stream');
const report = { ok: false, cases: [], network: [],
  boundary: 'Real NativeChat, preload, continuation controller and isolated workflow journal. Synthetic child outputs and controlled snapshots; no model, external network or live profile.' };
let win, page, acc, current, recoverable = false, visibleMessages = 80, viewStatus = 'idle';
let chatRef = 'fixture-chat';
let lastAction;
let nativeFlow;
const permissionAnswers = [];
let parentPermission = null;
const parentAnswers = [];
let delayNextGet = false, pendingGet = null, rejectPendingGet = null;
const js = code => win.webContents.executeJavaScript(code, true).catch(error => {
  throw new Error(code.slice(0, 320) + '\n' + error.message);
});
const clone = value => JSON.parse(JSON.stringify(value));
async function until(check, label) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('Timed out: ' + label);
}
function snapshot() {
  return require('../main/pi-session/snapshot-window').limitSnapshot({ ...acc.snapshot(), status: viewStatus, adapterId: 'pi',
    pendingPermissions: parentPermission ? [parentPermission] : [], pendingUi: parentPermission,
    execution: { running: viewStatus === 'streaming', turnQueue: { active: null, items: [], paused: false } } },
  { messageLimit: visibleMessages });
}
function addUser(text, key, at) {
  acc.push({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }],
    timestamp: at, sentAt: at, ...(key ? { taskOutputKey: key } : {}) } });
}
function addAssistant(text, key, at) {
  Object.assign(acc.appendAssistant(text, stream.SCOPES.NORMAL, at),
    { taskOutputKey: key, sourceAgent: { agentId: 'pi' } });
}
function publish() { win.webContents.send('pi-session-event', { ref: chatRef, kind: 'task-message', snapshot: snapshot() }); }
async function image(name) {
  await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  fs.writeFileSync(path.join(out, name + '.png'), (await win.webContents.capturePage()).toPNG());
}
async function runCase(name, action) {
  try {
    await action(); assert.deepEqual(await js('window.errors'), []);
    report.cases.push({ name, ok: true });
  }
  catch (error) {
    report.cases.push({ name, ok: false, error: error.stack || String(error),
      ui: await js('document.body.innerText').catch(() => ''), backend: clone(current) });
  } finally {
    delayNextGet = false; pendingGet?.(); pendingGet = null; rejectPendingGet = null;
    await js('PluginDebugCard.close();void 0;');
  }
}
function buildPage() {
  const desk = fs.readFileSync(path.join(client, 'desk.html'), 'utf8');
  const original = fs.readFileSync(path.join(__dirname, 'fixtures/workbench-annotations.html'), 'utf8');
  const required = new Set([...original.matchAll(/<script\b[^>]*src=["']([^"']+)["']/g)]
    .map(match => path.relative(client, path.resolve(__dirname, 'fixtures', match[1])).replace(/\\/g, '/')));
  for (const file of ['core/plugin-icon.js', 'components/panels/agent-brand.js',
    'components/panels/compose-candidate-navigation.js', 'components/panels/chat-plugin-mention-model.js',
    'components/panels/chat-plugin-mention.js', 'components/panels/chat-message-plugins.js',
    'components/panels/access-controls.js', 'components/panels/plugin-ui-host.js', 'components/panels/plugin-debug-card.js']) required.add(file);
  const scripts = [...desk.matchAll(/<script\b[^>]*src=["']([^"']+)["']/g)]
    .map(match => match[1]).filter(file => required.has(file));
  assert.equal(scripts.length, required.size);
  const styles = [...desk.matchAll(/<link\b[^>]*href=["']([^"']+\.css)["']/g)].map(match => match[1]);
  const url = file => pathToFileURL(path.join(client, file)).href;
  page = path.join(temp, 'chat.html');
  fs.writeFileSync(page, '<!doctype html><html data-theme="azure"><head><meta charset="utf-8">' +
    '<base href="' + pathToFileURL(client + path.sep).href + '">' +
    styles.map(file => '<link rel="stylesheet" href="' + url(file) + '">').join('') +
    '<style>body{margin:0;height:100vh}#cpChat{height:100vh}.nchat{height:100%}</style></head><body><div id="cpChat"></div>' +
    '<script>window.errors=[];addEventListener("error",event=>errors.push(event.message));' +
    'addEventListener("unhandledrejection",event=>errors.push(String(event.reason)));window.petSay=()=>{};' +
    'window.SoduWorkAPI={online:true,myModels:async()=>({usable:[{id:"fixture-model",label:"Fixture model"}]}),listTeammates:async()=>[],pluginCatalog:async()=>({items:[]})};</script>' +
    scripts.map(file => '<script src="' + url(file) + '"></script>').join('') + '</body></html>');
}
async function setup(options = {}) {
  chatRef = 'fixture-chat';
  parentPermission = null;
  lastAction = null;
  nativeFlow = null;
  acc = stream.create(); visibleMessages = 80; viewStatus = 'idle'; recoverable = options.recoverable === true;
  const now = Date.now() - 30000;
  addUser('制作网页：第一轮协作', 'workflow-one:start', now);
  addAssistant('协作暂停：节点未正常完成（failed）。', 'plugin-debug:workflow-one:work:1:failed', now + 1000);
  current = { id: 'workflow-one', conversationId: 'fixture-session', pluginId: 'local:fixture',
    name: 'Pi 与 Qwen 漂亮页面工坊', version: '1.0.0', checksum: 'fixture', mode: 'conversation',
    revision: 4, createdAt: now, updatedAt: now + 1000, status: 'failed', reason: '节点未正常完成（failed）', issues: [],
    nodes: [{ key: 'work', name: '页面设计', type: 'ai', status: 'failed', attempt: 1, maxAttempts: 1,
      canReconnect: true, pendingPermissions: [], agent: 'pi', model: 'fixture-model',
      reason: '节点未正常完成（failed）', outputs: [{ key: 'design', label: '设计说明', path: 'design.md' }] }] };
  if (options.status) { current.status = options.status; current.nodes[0].status = options.status; }
  if (options.status === 'waiting') current.nodes[0].type = 'human_review';
  if (options.canRetry) current.nodes[0].maxAttempts = 2;
  await win.loadFile(page);
  if (options.locale) {
    for (const name of JSON.parse(fs.readFileSync(path.join(client, 'core/locales/manifest.json'), 'utf8'))) {
      await js(fs.readFileSync(path.join(client, 'core/locales', name), 'utf8'));
    }
    for (const name of ['core/i18n-dom.js', 'core/i18n.js']) await js(fs.readFileSync(path.join(client, name), 'utf8'));
    await js(`SoduWorkI18n.setLocale(${JSON.stringify(options.locale)})`);
  }
  await js("NativeChat.enter('', 'fixture-session', {adapterId:'pi'}).then(()=>true)");
  await until(() => js("document.querySelector('#nchatList')?.textContent.includes('第一轮协作')"), 'workflow transcript');
  await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
  // enter() schedules the initial composer focus after opening the transcript.
  // Start interaction assertions only once that normal navigation has settled.
  await until(() => js("document.activeElement?.id === 'nchatInput'"), 'initial composer focus');
}
async function clickElement(expression) {
  const point = await js(`(() => {
    const node = ${expression};
    if (!node || node.disabled) throw Error('Missing action');
    node.scrollIntoView({block:'nearest'});const rect=node.getBoundingClientRect();
    const x=Math.round(rect.x+rect.width/2),y=Math.round(rect.y+rect.height/2);
    if (!node.contains(document.elementFromPoint(x,y))) throw Error('Action occluded');return{x,y};})()`);
  for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
}
const dockSelector = '.nchat-entry-dock [data-chat-workflow-actions] .pdebug';
async function assertDockAction(label) {
  const state = await js(`(() => {
    const cards = [...document.querySelectorAll(${JSON.stringify(dockSelector)})].filter(card => !card.hidden);
    const action = cards[0] && [...cards[0].querySelectorAll('button')].find(button => button.textContent === ${JSON.stringify(label)});
    const history = document.querySelector('#nchatList'), composer = document.querySelector('.nbox');
    const inHistory = history.querySelectorAll('.pdebug, .pdebug-history, [data-chat-workflow-actions]').length;
    return {cards: cards.length, inHistory, visible: Boolean(action?.checkVisibility() && !action.disabled),
      above: !!action && action.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top + 1};
  })()`);
  assert.deepEqual(state, {cards: 1, inHistory: 0, visible: true, above: true}, label);
}
const clickAction = label => clickElement(`[...document.querySelectorAll(${JSON.stringify(dockSelector + ' button')})].find(button => button.textContent === ${JSON.stringify(label)})`);
async function assertNoRecoveryControls() {
  assert.deepEqual(await js(`[...document.querySelectorAll('#cpChat button')].map(b=>b.textContent.trim()).filter(text=>
    ['恢复协作','核对执行状态','重试本步骤','重新检查','停止协作'].includes(text))`), []);
  assert.equal(await js("document.querySelectorAll('#nchatList .pdebug, #nchatList .pdebug-history').length"), 0);
}
async function typeAndSend(text, useArrow, capture) {
  await js("document.querySelector('#nchatInput').focus()");
  await win.webContents.insertText(text);
  assert.equal(await js("document.querySelector('#nchatInput').value"), text);
  if (capture) await image(capture);
  if (useArrow) await clickElement("document.querySelector('#nchatSend')");
  else for (const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({type, keyCode:'Enter'});
}
function installNativeFlow(status) {
  const core = require('../main/personal-plugin-debug');
  const iat=Math.floor(Date.now()/1000);
  const identity = {hub:'https://example.invalid',clientId:'fixture-device',session:
    Buffer.from(JSON.stringify({typ:'device',uid:'fixture-owner',cid:'fixture-device',iat,exp:iat+3600})).toString('base64url') + '.' + 'a'.repeat(64)};
  const plugin = require('../main/personal-plugins').create(app, {template:'workflow', key:'typed-continuation', name:'协作测试',
    description:'Synthetic E2E',version:'1.0.0',instructions:'Use synthetic outputs.'}).plugin;
  const record = core.createRecord(plugin, current.conversationId, 'Synthetic first request');
  Object.assign(record,{id:current.id, mode:'conversation', status, revision:4, requestId:'synthetic-request-0001',
    owner:require('../main/platform-connections/runtime.cjs').connectionScope(identity), announced:true});
  const first = record.nodes[0];
  record.nodes = [{...first,key:'work',inputs:[],outputs:[],dependsOn:[],attempt:1,
    status, ref:status==='running' ? undefined : 'local-fixture-child',dispatchId:'synthetic-attempt-1'}];
  if (status==='waiting') {
    record.nodes[0].type='human_review';
    record.nodes.push({...first,key:'publish',type:'publish',status:'pending',inputs:[],outputs:[],dependsOn:['work']});
  }
  const state = {journal:core.store(path.join(app.getPath('userData'),'plugin-debug-runs'),record.conversationId),
    replies:[], nodes:[], submissions:[], methods:new Map()};
  state.journal.write(record);
  const handle = {ref:chatRef,sessionId:record.conversationId,adapterId:'pi',cwd:temp,attachedWindow:win,snapshot,
    appendTaskMessage:async(role,text,_files,_task,key)=>{if(nativeFlow!==state)return;
      if (role==='user') addUser(text,key,Date.now()); else addAssistant(text,key,Date.now());publish();},
    pluginDebugChanged:async value=>{if(nativeFlow===state){current=clone(value);recoverable=false;publish();}},
    submit:(_text,_files,options)=>{state.submissions.push(options.submissionId);
      const completion=Promise.resolve().then(options.controlled.execute);completion.catch(()=>{});
      return {accepted:true,queued:false,completion};},
  };
  state.handle=handle;
  state.api=require('../main/personal-plugin-debug-ipc').install({app,ipcMain:{handle:(key,fn)=>state.methods.set(key,fn)},
    session:{get:ref=>ref===handle.ref?handle:null},identityOf:async()=>identity,
    skillDirs:()=>[],deviceGrants:()=>[],managedInputsRoot:()=>temp,
    createExecutor:()=>({executeNode:async node=>{state.nodes.push([node.key,node.attempt]);return [];},stopNode:async()=>{}})});
  current=core.view(record);recoverable=true;nativeFlow=state;
  return state;
}
async function stopInComposer() {
  viewStatus = 'streaming'; publish();
  await until(() => js("document.querySelector('#nchatSend')?.classList.contains('is-stop') || document.querySelector('#nchatSend')?.title.includes('停止')"), 'composer stop available');
  assert.equal(await js("[...document.querySelectorAll('#nchatList button')].some(b=>b.textContent==='停止协作')"), false);
  await clickElement("document.querySelector('#nchatSend')");
  await until(() => current.status === 'cancelled', 'parent session accepted stop');
  await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
}
async function stalePollCase() {
  await setup({status:'running'}); delayNextGet = true;
  await until(() => Boolean(pendingGet), 'captured old running snapshot');
  await stopInComposer();
  await until(() => current.status === 'cancelled', 'parent accepted stop');
  pendingGet(); pendingGet = null;
  await js('new Promise(resolve=>setTimeout(resolve,50))');
  assert.equal(current.status, 'cancelled');
  await assertNoRecoveryControls();
}

app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, width: 1100, height: 850, webPreferences: {
    preload: path.join(client, 'preload.js'), contextIsolation: true, sandbox: true,
    nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, callback) => {
    report.network.push(request.url); callback({ cancel: true });
  });
  ipcMain.handle('pi-session-cancel-request', (_event, ref) => {
    assert.equal(ref, chatRef); viewStatus = 'idle';
    current = { ...current, status: 'cancelled', revision: current.revision + 1 };
    publish(); return { ok: true, snapshot: snapshot() };
  });
  ipcMain.handle('pi-session-send', async (event,ref,text,files,options) => {
    assert.ok(nativeFlow);assert.equal(ref,nativeFlow.handle.ref);assert.equal(event.sender.id,win.webContents.id);
    assert.equal(text,'继续');assert.deepEqual(files,[]);assert.ok(options.submissionId);
    const state=nativeFlow;
    const result=await state.api.submitContinuation(state.handle,text,files,options,
      ()=>nativeFlow===state && ref===chatRef && event.sender.id===win.webContents.id);
    assert.ok(result,'typed continuation must reach the existing workflow');
    state.replies.push({ref,text,id:options.submissionId,runId:result.workflowRun.id,action:result.workflowContinuation.action});
    return { ok:true,accepted:result.accepted,queued:result.queued,workflowRun:result.workflowRun,
      workflowContinuation:result.workflowContinuation,snapshot:snapshot() };
  });
  ipcMain.handle('pi-session-answer-ui', (_event, ref, answer) => {
    assert.equal(ref, chatRef); assert.equal(answer.requestId, parentPermission?.requestId);
    assert.equal(answer.policyRevision, parentPermission.policyRevision);
    parentAnswers.push({ ref, ...answer }); parentPermission = null; publish();
    return { ok: true };
  });
  ipcMain.handle('personal-plugin-debug', async (_event, ref, options) => {
    assert.ok(['fixture-chat', 'other-chat'].includes(ref));
    if (options.command === 'get') {
      const result = { ok: true, run: clone(current), recoverable };
      if (delayNextGet) {
        delayNextGet = false;
        return new Promise((resolve, reject) => {
          pendingGet = () => resolve(result);
          rejectPendingGet = () => reject(Error('旧协作状态请求失败'));
        });
      }
      return result;
    }
    if (nativeFlow) {
      assert.equal(options.command,'approve');
      return nativeFlow.methods.get('personal-plugin-debug')(_event,ref,options);
    }
    assert.equal(options.runId, current.id); assert.equal(options.revision, current.revision);
    if (options.command === 'permission') {
      const node = current.nodes.find(item => item.key === options.nodeKey);
      const permission = node.pendingPermissions.find(item => item.requestId === options.requestId);
      assert.equal(ref, chatRef); assert.ok(permission);
      assert.equal(options.policyRevision, permission.policyRevision);
      if (permission.action === 'native.question') {
        assert.equal(options.allow, undefined); assert.ok(['answer', 'deny'].includes(options.decision));
        if (options.decision === 'answer') assert.ok(permission.options.some(item => item.optionId === options.optionId));
      } else {
        assert.equal(options.allow, options.decision === 'once'); assert.ok(['deny', 'once'].includes(options.decision));
      }
      permissionAnswers.push({ ref, run: options.runId, node: options.nodeKey, request: options.requestId, decision: options.decision });
      current = { ...current, revision: current.revision + 1, nodes: current.nodes.map(item =>
        item === node ? { ...item, pendingPermissions: item.pendingPermissions.filter(row => row !== permission) } : item) };
      return { ok: true, run: clone(current), recoverable };
    }
    assert.equal(ref, chatRef);
    assert.ok(['cancel', 'reconnect', 'approve'].includes(options.command));
    if (current.mode==='conversation') assert.equal(options.command,'approve','conversation recovery must use the native send channel');
    if (['reconnect', 'retry', 'approve'].includes(options.command)) assert.equal(options.nodeKey, current.nodes[0].key);
    lastAction = { ref, command: options.command, runId: options.runId, revision: options.revision };
    const nextStatus = options.command === 'cancel' ? 'cancelled' : 'running';
    current = { ...current, revision: current.revision + 1,
      status: nextStatus, reason: '',
      nodes: current.nodes.map(node => ({ ...node, status: nextStatus })) };
    return { ok: true, run: clone(current), recoverable };
  });
  ipcMain.handle('pi-session-open', () => ({ ok: true, ref: chatRef, sessionId: current.conversationId,
    adapterId: 'pi', cwd: temp, model: { id:'fixture-model',label: 'Fixture model' }, snapshot: snapshot() }));
  ipcMain.handle('pi-session-snapshot', () => ({ ok: true, snapshot: snapshot() }));
  ipcMain.handle('pi-session-select-model', (_event,ref,name) => {
    assert.equal(ref,chatRef);return { ok:true, selection:{ name,model:{ id:name,label:'Fixture model' } } };
  });
  for (const [channel, value] of Object.entries({ 'pi-session-open-application': { ok: true, handled: false }, 'pi-session-history': { ok: true, chats: [] },
    'pi-session-outputs': { ok: true, items: [] }, 'pi-session-release': { ok: true },
    'pi-session-runtimes': { ok: true, runtimes: [{ id: 'pi', displayName: 'Pi', modelMode: 'managed' }] },
    'access-preferences-get': { ok: true, mode: 'standard', revision: 0 },
    'pi-session-runtime-models': { ok: true, items: [{id:'fixture-model',name:'Fixture model'}], models:[{id:'fixture-model',name:'Fixture model'}] }, 'work-preview-hide': { ok: true },
    'work-preview-destroy': { ok: true }, 'work-preview-reset-embedded': { ok: true } })) ipcMain.handle(channel, () => value);
  buildPage();
  await runCase('a paused workflow leaves a status receipt and recovery is typed in the ordinary composer', async () => {
    await setup();
    addUser('第二轮：继续处理新的要求', '', Date.now());
    addAssistant('第二轮正在执行，与上一轮失败无关。', '', Date.now() + 1);
    publish();
    await until(() => js("document.querySelector('#nchatList').textContent.includes('第二轮正在执行')"), 'later message');
    await assertNoRecoveryControls();
    assert.match(await js("document.querySelector('#nchatList').textContent"), /协作暂停/);
    assert.equal(lastAction, null);
    await image('paused-without-recovery-button');
  });
  await runCase('delayed running poll cannot undo a native composer stop', stalePollCase);
  for (const [status, via] of [['failed','Enter'], ['running','arrow']]) {
    await runCase('typed continue via ' + via + ' resumes the original workflow exactly once', async () => {
      await setup({status,recoverable:true});
      const runtime=installNativeFlow(status);
      await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
      if (via==='arrow') { viewStatus='streaming';publish(); }
      await assertNoRecoveryControls();
      await typeAndSend('继续', via==='arrow', status==='failed' ? 'ordinary-continue-composer' : null);
      await until(() => runtime.replies.length===1 && runtime.journal.read().status==='completed', 'continued workflow completion');
      assert.equal(runtime.replies[0].runId, 'workflow-one');assert.equal(runtime.submissions.length,1);
      assert.equal(runtime.nodes.length,1);assert.equal(runtime.nodes[0][0],'work');
      assert.equal(lastAction,null,'no debug action button was invoked');
      await until(() => js("document.querySelector('#nchatInput').value === ''"),'accepted composer draft cleared');
      await assertNoRecoveryControls();
    });
  }
  await runCase('typing continue never approves a human gate, which advances only after the review click', async () => {
    await setup({status:'waiting'});
    const runtime=installNativeFlow('waiting');
    await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
    await assertNoRecoveryControls();
    await assertDockAction('确认通过并继续');
    await typeAndSend('继续',false);
    await until(()=>runtime.replies.length===1,'native continuation acknowledged at human gate');
    assert.equal(runtime.replies[0].action,'waiting-approval');
    assert.deepEqual(runtime.journal.read().nodes.map(n=>n.status),['waiting','pending']);
    await clickAction('确认通过并继续');
    await until(()=>runtime.journal.read().status==='completed','explicit approval released the final node');
    assert.equal(runtime.journal.read().id,'workflow-one');
  });
  await runCase('transcript rendering preserves focus on an explicit review gate', async () => {
    await setup({status:'waiting'});
    await js(`window.heldSurface=document.querySelector('.pdebug');
      window.heldAction=[...heldSurface.querySelectorAll('button')].find(button=>button.textContent==='确认通过并继续');
      heldAction.focus();void 0;`);
    addUser('下一轮消息', '', Date.now());publish();
    await until(() => js("document.querySelector('#nchatList').textContent.includes('下一轮消息')"),'structural render');
    assert.deepEqual(await js(`({same:document.querySelector('.pdebug')===heldSurface,
      focused:document.activeElement===heldAction})`),{same:true,focused:true});
  });
  await runCase('paging a receipt out of and back into history preserves a single explicit human gate', async () => {
    await setup({status:'waiting'});
    await js('window.heldSurface=document.querySelector(".pdebug");void 0;');
    addUser('窗口中的新用户消息', '', Date.now());addAssistant('窗口中的新回复', '', Date.now()+1);
    visibleMessages=2;publish();
    await until(() => js("document.querySelector('#nchatList').textContent.includes('窗口中的新回复') && !document.querySelector('#nchatList').textContent.includes('制作网页：第一轮')"),'sliding window');
    await assertDockAction('确认通过并继续');
    visibleMessages=80;publish();
    await until(() => js("document.querySelector('#nchatList').textContent.includes('制作网页：第一轮')"),'receipt visible');
    assert.equal(await js("document.querySelector('.pdebug')===heldSurface"),true);
    await assertNoRecoveryControls();
  });
  await runCase('same ref refresh adopts a new run and rejects the older run poll', async () => {
    await setup(); delayNextGet = true;
    await until(() => Boolean(pendingGet), 'old run poll pending');
    current = { ...current, id: 'workflow-two', revision: 1, createdAt: Date.now(), updatedAt: Date.now(),
      status: 'running', reason: '', nodes: current.nodes.map(node => ({ ...node, status: 'running', reason: '', outputs: [] })) };
    addUser('开始第二次协作', 'workflow-two:start', Date.now()); publish();
    await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
    await until(() => js("!document.querySelector('.pdebug') || document.querySelector('.pdebug').hidden"), 'new run refresh');
    pendingGet(); pendingGet = null;
    await js('new Promise(resolve=>setTimeout(resolve,50))');
    assert.equal(await js("!document.querySelector('.pdebug') || document.querySelector('.pdebug').hidden"), true,
      'old run failure must not replace the current run');
    assert.equal(await js("document.querySelector('.nchat-entry-dock [data-chat-workflow-actions]').childElementCount"), 0);
  });
  await runCase('late poll error cannot reopen cancelled controls', async () => {
    await setup({status:'running'}); delayNextGet = true;
    await until(() => Boolean(rejectPendingGet), 'old poll error pending');
    await stopInComposer();
    await until(() => current.status === 'cancelled' && js("!document.querySelector('.pdebug') || document.querySelector('.pdebug').hidden"), 'cancelled');
    rejectPendingGet(); pendingGet = null; rejectPendingGet = null;
    await js('new Promise(resolve=>setTimeout(resolve,50))');
    assert.equal(await js("!document.querySelector('.pdebug') || document.querySelector('.pdebug').hidden"), true,
      'stale request failure must not reactivate the card');
  });
  await runCase('recoverability can change without incrementing the run revision', async () => {
    await setup({ status: 'running', recoverable: true });
    await assertNoRecoveryControls();
    recoverable = false;
    await js("PluginDebugCard.open({ref:'fixture-chat'}).then(()=>true)");
    assert.equal(await js("!document.querySelector('.pdebug') || document.querySelector('.pdebug').hidden"), true,
      'fresh same-revision recovery information must be applied');
  });
  await runCase('closed surface rejects its pending error after the same conversation is reopened', async () => {
    await setup(); delayNextGet = true;
    await until(() => Boolean(rejectPendingGet), 'disposed poll pending');
    const releaseError = rejectPendingGet;
    current = { ...current, revision: 5, status: 'cancelled', reason: '',
      nodes: current.nodes.map(node => ({ ...node, status: 'cancelled' })) };
    await js("PluginDebugCard.close();PluginDebugCard.open({ref:'fixture-chat'}).then(()=>true)");
    releaseError(); pendingGet = null; rejectPendingGet = null;
    await js('new Promise(resolve=>setTimeout(resolve,50))');
    assert.equal(await js("!document.querySelector('.pdebug') || document.querySelector('.pdebug').hidden"), true);
    assert.deepEqual(await js('window.errors'), []);
  });
  await runCase('reopening a paused chat keeps recovery buttons out of both the dock and transcript', async () => {
    await setup();
    await js("PluginDebugCard.close();PluginDebugCard.open({ref:'fixture-chat'}).then(()=>true)");
    await assertNoRecoveryControls();
  });
  await runCase('debug mode preserves its inline host and detached-host modal fallback', async () => {
    await setup(); current.mode = 'debug';
    await js("PluginDebugCard.close();PluginDebugCard.open({ref:'fixture-chat'}).then(()=>true)");
    assert.equal(await js("Boolean(document.querySelector('.nchat-draft .pdebug:not([hidden])'))"), true,
      'explicit local debug stays in its existing composer surface');
    await js("PluginDebugCard.close();PluginDebugCard.open({ref:'fixture-chat',host:document.createElement('div')}).then(()=>true)");
    assert.equal(await js("Boolean(document.querySelector('body > .pui-layer.pdebug:not([hidden]) .pui-dialog'))"), true,
      'a detached optional host must retain the connected modal fallback');
  });
  for (const outcome of ['success', 'error']) {
    await runCase('a different conversation rejects the old pending poll ' + outcome, async () => {
      await setup({status:'waiting'}); delayNextGet = true;
      await until(() => Boolean(pendingGet), 'old conversation poll pending');
      const release = outcome === 'success' ? pendingGet : rejectPendingGet;
      chatRef = 'other-chat'; acc = stream.create();
      current = { ...current, id: 'workflow-other', conversationId: 'other-session', name: '另一条会话的协作' };
      addUser('另一条会话的需求', 'workflow-other:start', Date.now());
      addAssistant('另一条会话待处理', 'plugin-debug:workflow-other:work:1:failed', Date.now() + 1);
      await js("NativeChat.enter('', 'other-session', {adapterId:'pi'}).then(()=>true)");
      await until(() => js("document.querySelector('.pdebug-title strong')?.textContent === '另一条会话的协作'"), 'new conversation controls');
      await js("window.currentSurface=document.querySelector('.pdebug');void 0;");
      release(); pendingGet = null; rejectPendingGet = null;
      await js('new Promise(resolve=>setTimeout(resolve,50))');
      assert.deepEqual(await js(`({same:document.querySelector('.pdebug')===currentSurface,
        title:document.querySelector('.pdebug-title strong')?.textContent,
        error:document.querySelector('.pdebug-error:not([hidden])')?.textContent||''})`),
      { same: true, title: '另一条会话的协作', error: '' });
      await assertDockAction('确认通过并继续');
      await clickAction('确认通过并继续');
      await until(() => current.status === 'running', 'new conversation recovery action');
      assert.equal(lastAction.runId, 'workflow-other'); assert.equal(lastAction.ref, 'other-chat');
    });
  }
  await runCase('collaboration card localizes on first render, language changes and permission refresh', async () => {
    await setup({ status: 'waiting', locale: 'en-US' });
    await until(() => js("document.querySelector('.pdebug-actions .is-primary')?.textContent==='Approve and continue'"), 'English-first collaboration controls');
    await assertDockAction('Approve and continue');
    assert.equal(await js("document.querySelector('.pdebug-evidence summary').textContent"), 'Verified outputs · 1');
    assert.equal(await js("document.querySelector('.pdebug-evidence').open"), false);
    await clickElement("document.querySelector('[data-chat-workflow-actions] .pdebug-evidence summary')");
    await until(() => js("document.querySelector('.pdebug-evidence').open"), 'optional evidence expanded in dock');
    await clickElement("document.querySelector('[data-chat-workflow-actions] .pdebug-evidence summary')");
    await js("SoduWorkI18n.setLocale('zh-CN')");
    await until(() => js("document.querySelector('.pdebug-actions .is-primary')?.textContent==='确认通过并继续'"), 'translated review action');
    assert.equal(await js("document.querySelector('.pdebug-file-copy strong').textContent"), '设计说明');
    await js("SoduWorkI18n.setLocale('en-US')");
    current.revision++; current.status = current.nodes[0].status = 'running';
    const permission = {requestId:'permission-one', policyRevision:3, action:'file.read', summary:'读取文件', detail:'design.md', reviewable:true};
    current.nodes[0].pendingPermissions = [permission, {...permission, requestId:'permission-two', reviewable:false}];
    await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
    await until(() => js("document.querySelector('.access-request .access-target')?.textContent === 'design.md'"), 'workflow permission in shared dialog');
    assert.equal(await js("document.querySelectorAll('#nchatList .pdebug-confirm, #nchatList [data-ui-answer=permission]').length"), 0);
    assert.equal(await js("document.querySelector('.access-request [data-ui-value=session]')"), null);
    await image('english-collaboration-actions');
    await js("window.previousPrompt=PluginDebugCard.permissionPrompt('fixture-chat');void 0;");
    await clickElement("document.querySelector('.access-request [data-ui-value=once]')");
    await until(() => js("document.querySelector('.access-request button')?.dataset.permissionRequest === 'permission-two'"), 'next permission after allow');
    assert.equal(await js("document.querySelector('.access-request [data-ui-value=once]')"), null);
    await clickElement("document.querySelector('.access-request [data-ui-value=deny]')");
    await until(() => js("!document.querySelector('.access-request')"), 'modal dismissed after deny');
    assert.deepEqual(permissionAnswers, [
      {ref:'fixture-chat',run:'workflow-one',node:'work',request:'permission-one',decision:'once'},
      {ref:'fixture-chat',run:'workflow-one',node:'work',request:'permission-two',decision:'deny'},
    ]);
    current = { ...current, id:'workflow-two', revision:4,
      nodes:current.nodes.map(n=>({...n,pendingPermissions:[permission]})) };
    await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
    assert.equal(await js("previousPrompt.answerUi('fixture-chat',{requestId:'permission-one',policyRevision:3,decision:'once'}).then(r=>r.ok)"), false);
    assert.equal(permissionAnswers.length, 2);
  });
  await runCase('the shared dialog separates parent approvals and workflow questions even when identifiers are reused across chats', async () => {
    await setup();
    const start = permissionAnswers.length;
    const identity = { requestId: 'same-id', policyRevision: 1 };
    const question = { ...identity, action: 'native.question', summary: 'Question', detail: 'Choose a colour', reviewable: true,
      options: [{ optionId: 'opaque-blue', name: 'Blue', kind: 'allow_once' }] };
    current.status = current.nodes[0].status = 'running'; current.revision++;
    current.nodes[0].pendingPermissions = [question];
    parentPermission = { ...identity, method: 'permission', action: 'file.read', target: 'parent.txt' }; publish();
    await js("PluginDebugCard.open({ref:'fixture-chat',mode:'conversation'}).then(()=>true)");
    await until(() => js("document.querySelector('.access-target')?.textContent === 'parent.txt' && document.querySelector('.access-count')?.textContent === '+1'"), 'parent request takes priority');
    await clickElement("document.querySelector('.access-request [data-ui-value=deny]')");
    await until(() => js("document.querySelector('.access-question .access-target')?.textContent === 'Choose a colour'"), 'workflow question after parent decision');
    assert.deepEqual(parentAnswers, [{ ref:'fixture-chat', ...identity, decision:'deny' }]);
    assert.equal(permissionAnswers.length, start);
    await js("window.oldQuestion=PluginDebugCard.permissionPrompt('fixture-chat');void 0");
    chatRef = 'other-chat'; current = { ...current, id: 'workflow-other', conversationId: 'other-session' };
    await js("NativeChat.enter('', 'other-session', {adapterId:'pi'}).then(()=>true)");
    await until(() => js("document.querySelector('.access-question')?.dataset.permissionRef === 'other-chat'"), 'new chat question');
    assert.equal(await js("oldQuestion.answerUi('fixture-chat',{requestId:'same-id',policyRevision:1,decision:'answer',optionId:'opaque-blue'}).then(r=>r.ok)"), false);
    assert.equal(permissionAnswers.length, start);
    assert.equal(await js("document.querySelectorAll('.access-request').length"), 1);
    await clickElement("document.querySelector('.access-question [data-permission-option=opaque-blue]')");
    await until(() => js("!document.querySelector('.access-request')"), 'selected answer delivered');
    assert.deepEqual(permissionAnswers.slice(start), [{ ref:'other-chat',run:'workflow-other',node:'work',request:'same-id',decision:'answer' }]);
  });
  assert.deepEqual(report.network, []);
  report.ok = report.cases.every(item => item.ok);
}).catch(error => { report.error = error.stack || String(error); }).finally(() => {
  pendingGet?.(); win?.destroy();
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, cases: report.cases.map(({ name, ok, error }) =>
    ({ name, ok, ...(error ? { error: error.split('\n')[0] } : {}) })),
    error: report.error, report: path.join(out, 'report.json') }));
  app.exit(report.ok ? 0 : 1);
});
