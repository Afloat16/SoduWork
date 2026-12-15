'use strict';
// Load the real desk.html, every production style/script, and production preload.
// Synthetic native replies and blocked networking isolate the visual feedback path.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const electron = require('electron');
if (typeof electron === 'string') {
  const output = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'soduwork-notification-workspace-'));
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const child = require('node:child_process').spawnSync(electron, [__filename, output], { env, stdio: 'inherit', timeout: 60000 });
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow, ipcMain, session } = electron;
const assert = require('node:assert/strict');
const output = process.argv[2], client = path.resolve(__dirname, '..');
app.setPath('userData', path.join(output, 'profile'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const hub = 'http://127.0.0.1:18989', uid = 'synthetic-workspace-owner', clientId = 'synthetic-workspace-device';
const scope = ['soduwork_work_notices_v1', hub, clientId, uid].map(encodeURIComponent).join('@');
const report = { ok: false, realDeskHTML: true, realPreload: true, electron: process.versions.electron,
  platform: process.platform, boundary: 'Real desk.html and all linked production styles/scripts; temporary profile, synthetic native identity/catalogs, HTTP/WS blocked. Auth gate is explicitly dismissed for fixture inspection after loading. Screenshots contain only this synthetic test window.',
  cases: [], scriptErrors: [], blockedNetwork: [], consoleErrors: [] };
let win, timeout, finished = false;
const js = source => win.webContents.executeJavaScript(source);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, name) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (await check()) return; await delay(30); }
  throw Error('Timed out: ' + name);
}
const nativeIdentity = () => ({ ok: true, stored: true, hub, clientId, authState: 'active', activationRequired: false,
  session: 'synthetic-session-no-authority', expiresIn: 1800, user: { id: uid, name: 'Synthetic user' } });
function reply(channel) {
  if (channel === 'hub-connection-info') return { hub, editable: true };
  if (channel === 'app-version') return 'fixture';
  if (channel === 'sys-info') return { platform: process.platform, username: 'fixture', hostname: 'synthetic-workspace' };
  if (channel === 'device-auth-status') return { ready: true, secure: true, hub, clientId, sessionReady: true };
  if (channel === 'device-auth-bootstrap') return nativeIdentity();
  if (channel === 'access-preferences-get') return { ok: true, mode: 'standard', revision: 0 };
  if (channel === 'client-update-status') return { state: 'idle' };
  if (/list|history|runtimes|projects|catalog/.test(channel)) return [];
  return { ok: true, items: [], value: [] };
}
async function inspect(name, invoke) {
  await js('fixtureDismissGate();document.getElementById("deskToast")?.remove();void 0');
  await js(invoke); await delay(300);
  const state = await js(`(()=>{const e=document.getElementById('deskToast');if(!e)return {exists:false};
    const c=getComputedStyle(e),r=e.getBoundingClientRect();return {exists:true,text:e.textContent,classes:e.className,
      visible:e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}),display:c.display,visibility:c.visibility,
      opacity:c.opacity,zIndex:c.zIndex,position:c.position,rect:r.toJSON(),viewport:{width:innerWidth,height:innerHeight},
      rootClass:document.documentElement.className,bodyClass:document.body.className,parent:e.parentElement.tagName,
      panel:document.documentElement.dataset.deskPanel,view:document.documentElement.dataset.workspaceView,
      stylesheets:document.styleSheets.length,petSay:String(window.petSay).slice(0,450)};})()`);
  assert.equal(state.exists, true, name + ': toast element');
  assert.equal(state.visible, true, name + ': CSS visibility');
  assert.ok(state.rect.width > 0 && state.rect.height > 0, name + ': layout size');
  assert.ok(state.rect.right <= state.viewport.width && state.rect.bottom <= state.viewport.height, name + ': viewport bounds');
  const screenshot = path.join(output, 'synthetic-' + report.cases.length + '.png');
  fs.writeFileSync(screenshot, (await win.webContents.capturePage()).toPNG());
  report.cases.push({ name, ...state, screenshot });
}
async function finish(error) {
  if (finished) return;
  finished = true; clearTimeout(timeout);
  if (error) report.error = error.stack || String(error);
  if (win && !win.isDestroyed()) {
    try { report.scriptErrors = await Promise.race([js('fixtureScriptErrors'), delay(1000).then(() => ['renderer did not answer diagnostics'])]); } catch (_) {}
    win.destroy();
  }
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, cases: report.cases.length, output: path.join(output, 'report.json'), error: report.error }));
  app.exit(report.ok ? 0 : 1);
}
app.whenReady().then(async () => {
  console.log('workspace-probe: app ready');
  timeout = setTimeout(() => finish(Error('Full workspace notification regression exceeded 45 seconds')), 45000);
  const preload = fs.readFileSync(path.join(client, 'preload.js'), 'utf8');
  const channels = new Set([...preload.matchAll(/(?:ipcRenderer\.invoke|timedPageInvoke)\(['"]([^'"]+)['"]/g)].map(match => match[1]));
  channels.add('personal-plugin-list');
  for (const channel of channels) ipcMain.handle(channel, () => reply(channel));
  ipcMain.on('runtime-form', event => { event.returnValue = 'local-code'; });
  ipcMain.on('client-distribution-info', event => { event.returnValue = require('../main/distribution.cjs').publicInfo(); });
  ipcMain.on('work-preview-suppress', event => { event.returnValue = true; });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (request, done) => {
    report.blockedNetwork.push(request.url); done({ cancel: true });
  });
  win = new BrowserWindow({ width: 1280, height: 850, show: false, title: 'Synthetic full workspace notification regression',
    webPreferences: { preload: path.join(client, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on('console-message', event => {
    if (event.level === 'error' || event.level >= 3) report.consoleErrors.push(String(event.message).slice(0,600));
  });
  await win.loadURL('about:blank');
  await win.webContents.debugger.attach('1.3');
  console.log('workspace-probe: debugger attached');
  await win.webContents.debugger.sendCommand('Page.enable');
  await win.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.fixtureScriptErrors=[];addEventListener('error',e=>fixtureScriptErrors.push(e.message));
    addEventListener('unhandledrejection',e=>fixtureScriptErrors.push(String(e.reason)));
    window.WebSocket=class{static OPEN=1;readyState=0;close(){this.readyState=3}send(){}};` });
  console.log('workspace-probe: document instrumentation installed');
  const router = require('../main/notice-router.cjs').create({ getWorkWindows: () => [win], scopeMatches: value => value === scope });
  ipcMain.removeHandler('notification-present');
  ipcMain.handle('notification-present', (event, packet) => router.present(event, packet));
  await win.loadFile(path.join(client, 'desk.html'), { query: { panel: 'workspace', view: 'create' } });
  console.log('workspace-probe: real desk loaded');
  await until(() => js('typeof petSay === "function" && typeof SoduWorkNotifications?.localToast === "function"'), 'production feedback helpers');
  await delay(600);
  report.beforeFixtureIdentity = await js('({auth:SoduWorkAPI.clientAuthSnapshot().state,rootClass:document.documentElement.className,bodyClass:document.body.className})');
  await js(`window.fixtureDismissGate=()=>{document.documentElement.classList.remove('soduwork-auth-pending');
    document.body.classList.remove('soduwork-client-auth-open');const g=document.getElementById('soduWorkClientAuthGate');if(g)g.hidden=true;};
    SoduWorkAPI.clientAuthSnapshot=()=>({state:'active',user:{id:${JSON.stringify(uid)}}});
    SoduWorkAPI.taskStorageKey=()=>${JSON.stringify(scope)};fixtureDismissGate();
    SoduWorkI18n?.setLocale?.('zh-CN',{persist:false,broadcast:false});void 0;`);
  win.showInactive(); await until(() => win.isVisible(), 'synthetic workspace mapped');
  await inspect('real desk petSay paints its toast', 'petSay("测试反馈：Synthetic petSay",10000);void 0');
  await inspect('direct shared localToast paints above the full workspace', 'SoduWorkNotifications.localToast("测试反馈：Synthetic localToast",10000);void 0');
  await inspect('business IPC paints through default source trust into full workspace',
    'SoduWorkNotifications.business("测试交付：Synthetic business",10000,{eventId:"full-workspace-business"})');
  await js('SoduWorkI18n?.setLocale?.("en-US",{persist:false,broadcast:false});void 0');
  await delay(300);
  assert.equal(await js('document.getElementById("deskToast").checkVisibility({checkOpacity:true,checkVisibilityCSS:true})'), true,
    'i18n update must not hide a visible feedback toast');
  report.cases.push({ name: 'live locale update preserves visible toast', visible: true });
  report.ok = true;
}).then(() => finish(), error => finish(error));
