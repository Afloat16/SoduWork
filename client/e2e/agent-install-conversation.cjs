'use strict';
// Use the production management page, ordinary Pi composer and transcript with a fixture model and Runner.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const child = require('node:child_process').spawnSync(electron, [__filename], {
    env, windowsHide:true, timeout:60000, stdio:'inherit',
  });
  process.exit(child.status ?? 1);
}

const {app, BrowserWindow, session, net} = electron;
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), {fileURLToPath} = require('node:url');
const client = path.resolve(__dirname, '..'), desk = path.join(client, 'desk.html');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-setup-guide-'));
app.setPath('userData', directory);
app.disableHardwareAcceleration();
function configure() {
  const api = window.soduWorkAPI.conversationSession;
  const support = {supported:true, modes:['standard','readonly','full'], schema:'soduwork.access-policy/v1'};
  const runtime = {id:'pi', displayName:'Pi', modelMode:'managed', accessControl:support};
  const other = {...runtime, id:'qwen', displayName:'Qwen'};
  const model = {id:'fixture-model', name:'fixture-model', label:'Fixture model'};
  const rows = new Map();
  window.effects = {turns:[], installed:0, reserved:0, attached:[]};
  window.fixtureData.myModels = {usable:[model], defaultModel:model.name};
  Object.assign(api, {
    runtimes:async () => ({ok:true,runtimes:[other,runtime],availableRuntimes:[other,runtime]}),
    probe:async () => ({ok:true,accessControl:support}),
    firstSends:async () => ({ok:true,rows:[...rows.values()]}),
    openApplication:async () => ({ok:true,handled:false}),
    reserveWorkConversation:async () => { effects.reserved++; throw Error('Unexpected work-card reservation'); },
    startFirstSend:async request => {
      const sessionId = 'pi-conversation-' + (rows.size + 1);
      const row = {intentId:request.intentId, attemptId:request.intentId, sessionId, adapterId:request.open.adapterId,
        text:request.text, title:request.text.slice(0, 30), status:'accepted', at:Date.now()};
      rows.set(request.intentId,row);
      effects.turns.push({adapter:request.open.adapterId, text:request.text, sessionId});
      return {ok:true,row};
    },
    waitFirstSend:async id => ({ok:true,row:rows.get(id)}),
    attachFirstSend:async id => {
      const row = rows.get(id);
      const snapshot = {status:'idle',adapterId:'pi',tools:[], messages:[
        {role:'user',text:row.text,sentAt:row.at},
        {role:'assistant',done:true,blocks:[{kind:'text',text:'Received by the fixture Pi agent.',done:true}],completedAt:row.at + 1}],
        accessPolicy:{mode:'standard'},accessControl:support, modelSelection:{name:model.name,model}};
      effects.attached.push(row.sessionId);
      return {ok:true,ref:row.sessionId,sessionId:row.sessionId,title:row.title,
        adapterId:'pi',displayName:'Pi',mode:'full',accessControl:support,model,snapshot};
    },
  });
  Object.assign(SoduWorkAPI, {
    clientAuthSnapshot:() => ({state:'active',clientId:'fixture-device',user:{id:'fixture-user'}}),
    hubBase:() => 'https://workspace.invalid',
    localAgentSetup:async () => ({machines:[{runnerId:'fixture-runner',label:'West',scope:'current-instance',agents:[
      {key:'codebuddy',name:'CodeBuddy Code',installer:'npm',installed:false,state:'missing',setupState:'missing'},
    ]}]}),
    agentInstall:async () => { effects.installed++; throw Error('No vendor installation in this fixture'); },
  });
}

let win;
const js = source => win.webContents.executeJavaScript(source, true);
async function until(condition) {
  for (let i = 0; i < 140; i++) {
    if (await js(condition)) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  throw Error('Timed out waiting for ' + condition);
}
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},
    (_request, reply) => reply({cancel:true}));
  session.defaultSession.protocol.handle('file', request => {
    if (path.resolve(fileURLToPath(request.url.split('?')[0])) !== desk)
      return net.fetch(request.url,{bypassCustomProtocolHandlers:true});
    const html = fs.readFileSync(desk,'utf8').replace('<head>','<head><script>' +
      fs.readFileSync(path.join(client,'e2e/fixtures/page-audit-api.js'),'utf8') + '</script>')
      .replace('<script src="desk-boot.js"></script>','<script>fixtureInstallApi();(' + configure.toString() +
        ')()</script><script src="desk-boot.js"></script>');
    return new Response(html,{headers:{'Content-Type':'text/html;charset=utf-8'}});
  });
  win = new BrowserWindow({show:false, width:1360, height:900,
    webPreferences:{offscreen:true,backgroundThrottling:false,contextIsolation:true,nodeIntegration:false}});
  await win.loadFile(desk,{query:{panel:'workspace',view:'create'}});
  await until('window.fixtureReady && WorkspaceHost.view === "create"');
  const button = '[data-ainstall="fixture-runner~codebuddy"]';
  const openFromManagement = async () => {
    await js('WorkspaceHost.open("agents",{tab:"agents"})');
    await until('document.querySelector(' + JSON.stringify(button) + ')');
    await js('document.querySelector(' + JSON.stringify(button) + ').click()');
    await until('WorkspaceHost.view === "create" && document.querySelector("#cpInput")?.value.includes("fixture-runner")');
    return js('document.querySelector("#cpInput").value');
  };
  const submit = async (index, text) => {
    await until('document.querySelector("#cpGo")?.disabled === false');
    await js('document.querySelector("#cpGo").click()');
    await until('effects.attached.length === ' + index);
    assert.deepEqual(await js('effects.turns.at(-1)'), {adapter:'pi',text,sessionId:'pi-conversation-' + index});
    await until('document.getElementById("nchatList")?.textContent.includes("Received by the fixture Pi agent.")');
  };
  const original = await openFromManagement();
  for (const part of ['CodeBuddy Code','West','fixture-runner','codebuddy']) assert.ok(original.includes(part), part);
  assert.deepEqual(await js('effects'),{turns:[],installed:0,reserved:0,attached:[]});
  await submit(1, original);
  const second = await openFromManagement();
  assert.equal(second, original);
  const edited = 'Please explain how CodeBuddy signs in before installing anything.';
  await js(`(() => { const input=document.querySelector('#cpInput'); input.value=${JSON.stringify(edited)};
    input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await submit(2, edited);
  assert.equal(await js('effects.installed'),0);
  assert.equal(await js('effects.reserved'),0);
  assert.deepEqual(await js('fixtureErrors'),[]);
  console.log('PASS: management opens the ordinary Pi composer and both original and edited drafts reach Pi.');
  win.destroy(); app.exit(0);
}).catch(async error => {
  console.error(error, await js('({effects:window.effects,info:window.NativeChat?.sessionInfo(),errors:window.fixtureErrors,body:document.body.innerText.slice(-700)})').catch(() => null));
  win?.destroy(); app.exit(1);
});
