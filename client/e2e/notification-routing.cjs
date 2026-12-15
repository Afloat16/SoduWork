'use strict';
// Isolated real Electron, production preload/router/helper, pet speech functions,
// and overlay geometry. No production boot, account, Hub, model, or network calls.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
function option(name) {
  const prefix = '--' + name + '=';
  return process.argv.find(value => value.startsWith(prefix))?.slice(prefix.length);
}
const output = path.resolve(option('output') || path.join(fs.mkdtempSync(path.join(
  process.platform === 'win32' ? os.tmpdir() : '/tmp', 'soduwork-notification-routing-')), 'report.json'));
fs.mkdirSync(path.dirname(output), { recursive: true });
let electron;
try { electron = require('electron'); }
catch (error) {
  fs.writeFileSync(output, JSON.stringify({ ok: false, error: error.message, dependencyFailure: true }, null, 2));
  throw error;
}
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const child = require('node:child_process').spawnSync(electron, [__filename, '--output=' + output], {
    env, windowsHide: true, stdio: 'inherit', timeout: 60000 });
  if (!fs.existsSync(output)) fs.writeFileSync(output, JSON.stringify({ ok: false,
    error: child.error?.message || 'Electron exited without a report', status: child.status }, null, 2));
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow, ipcMain, screen, nativeImage, powerMonitor, session } = electron;
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const root = fs.mkdtempSync(path.join(path.dirname(output), 'fixture-'));
app.setPath('userData', path.join(root, 'profile'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const scope = 'soduwork_work_notices_v1@https%3A%2F%2Ffixture.invalid@synthetic-device@synthetic-account';
const report = { ok: false, isolated: true, realElectron: true, electron: process.versions.electron,
  platform: process.platform, production: ['preload.js', 'main/notice-router.cjs', 'core/notifications.js',
    'components/pet/pet-ui.js: speech functions', 'core/electron.js', 'main/desktop-overlay.cjs'],
  boundary: 'Trusted-source predicate permits only these synthetic local file main frames instead of production desk.html/index.html. Identity, pet setting and work-window registry are synthetic; no account/API boot is loaded. No screenshots or physical input.',
  cases: [], blockedNetworkRequests: [], rendererErrors: [] };
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let controller, overlay, workspace, other, timeout, finished = false, requestCount = 0;
const state = { petEnabled: true };
const js = (window, source) => window.webContents.executeJavaScript(source);
async function until(check, description) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  throw Error('Timed out: ' + description);
}
const asset = relative => pathToFileURL(path.resolve(__dirname, '..', relative)).href;
const petSource = fs.readFileSync(path.resolve(__dirname, '../components/pet/pet-ui.js'), 'utf8');
const speechStart = petSource.indexOf('/* Speech bubbles. */'), speechEnd = petSource.indexOf('/* Reaction animation. */');
assert.ok(speechStart >= 0 && speechEnd > speechStart, 'production pet speech section remains extractable');
const speech = petSource.slice(speechStart, speechEnd);
function html(isOverlay) {
  return `<!doctype html><html><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src file: 'unsafe-inline'; style-src file: 'unsafe-inline'">
  <link rel="stylesheet" href="${asset('components/pet/pet.css')}">
  <link rel="stylesheet" href="${asset('components/panels/feedback-toast.css')}">
  <style>:root{--font-ui:system-ui;--text-md:14px;--bg-0:#fff;--ink:#222;--r-lg:12px}
    html,body{margin:0;background:${isOverlay ? 'transparent' : '#f4f6fa'}}
    #pet{position:absolute;left:100px;top:150px;width:48px;height:48px;background:#7196c4;border-radius:50%;display:${isOverlay ? 'block' : 'none'}}</style>
  </head><body><div id="pet"></div><div id="petBubble" class="pet-bubble"></div>
  <script>window.fixtureErrors=[];addEventListener('error',e=>fixtureErrors.push(e.message));
    addEventListener('unhandledrejection',e=>fixtureErrors.push(String(e.reason)));
    window.__isDeskWindow=${!isOverlay};window.pet=document.getElementById('pet');
    window.cfg={petVisible:${isOverlay}};window.fixtureUndoCount=0;
    window.SoduWorkAPI={clientAuthSnapshot:()=>({state:'active',user:{id:'synthetic-account'}}),taskStorageKey:()=>${JSON.stringify(scope)}};
  </script>
  ${isOverlay ? `<script src="${asset('core/electron.js')}"></script>` : ''}
  <script src="${asset('core/notifications.js')}"></script><script>${speech}</script>
  <script>
    window.fixtureReceived=[];
    const originalReceive=SoduWorkNotifications.receive;
    SoduWorkNotifications.receive=(packet,channel)=>{
      const accepted=originalReceive(packet,channel);
      fixtureReceived.push({channel,accepted,text:packet?.text});return accepted;
    };
    window.fixtureReset=()=>{hidePetBubble();document.getElementById('deskToast')?.remove();fixtureReceived=[];};
    window.fixtureState=()=>({bubble:document.getElementById('petBubble').classList.contains('show'),
      toast:!!document.getElementById('deskToast')?.classList.contains('show'),
      bubbleText:document.getElementById('petBubble').textContent,
      toastText:document.getElementById('deskToast')?.textContent||'',received:fixtureReceived,errors:fixtureErrors});
    ${isOverlay ? 'soduWorkAPI.notifyReady();setInterval(()=>soduWorkAPI.sendHeartbeat(),2000);requestOverlayShapeSync(0,true);' : ''}
  </script></body></html>`;
}
async function snapshots() {
  const values = await Promise.all([overlay, workspace, other].map(window => js(window, 'fixtureState()')));
  return { overlay: values[0], workspace: values[1], other: values[2] };
}
async function reset() {
  await Promise.all([overlay, workspace, other].map(window => js(window, 'fixtureReset()')));
  await delay(80);
}
async function record(name, expectedWindow, expectedChannel) {
  const values = await snapshots();
  const accepted = Object.entries(values).flatMap(([name, value]) => value.received
    .filter(row => row.accepted).map(row => ({ window: name, channel: row.channel })));
  assert.deepEqual(accepted, expectedWindow ? [{ window: expectedWindow, channel: expectedChannel }] : [], name);
  for (const [window, value] of Object.entries(values)) {
    assert.equal(value.bubble, window === expectedWindow && expectedChannel === 'pet', name + ': bubble ' + window);
    assert.equal(value.toast, window === expectedWindow && expectedChannel === 'toast', name + ': toast ' + window);
    assert.deepEqual(value.errors, [], name + ': renderer errors');
  }
  report.cases.push({ name, accepted });
}
const business = (window, id) => js(window,
  'SoduWorkNotifications.business(' + JSON.stringify('Synthetic delivery ' + id) + ',5000,{eventId:' + JSON.stringify(id) + '})');
async function finish(error) {
  if (finished) return;
  finished = true; clearTimeout(timeout);
  if (error) report.error = error.stack || String(error);
  report.requestCount = requestCount;
  for (const window of [overlay, workspace, other]) {
    if (window && !window.isDestroyed()) {
      try { report.rendererErrors.push(...await js(window, 'fixtureErrors')); } catch (_) {}
    }
  }
  controller?.dispose();
  for (const window of [overlay, workspace, other]) if (window && !window.isDestroyed()) window.destroy();
  fs.writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, cases: report.cases.length, output, error: report.error }));
  app.exit(report.ok ? 0 : 1);
}

app.whenReady().then(async () => {
  timeout = setTimeout(() => finish(Error('Notification regression exceeded 45 seconds')), 45000);
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, done) => {
    report.blockedNetworkRequests.push(request.url); done({ cancel: true });
  });
  fs.copyFileSync(path.resolve(__dirname, '../preload.js'), path.join(root, 'preload.js'));
  const files = ['index.html', 'workspace.html', 'other.html'].map(name => path.join(root, name));
  files.forEach((file, index) => fs.writeFileSync(file, html(index === 0)));
  const allowedFiles = new Set(files.map(file => pathToFileURL(file).href));
  const trustedFixture = event => {
    try { return event.senderFrame === event.sender.mainFrame && !event.sender.isDestroyed() &&
      allowedFiles.has(event.sender.getURL()); } catch (_) { return false; }
  };
  const works = [];
  controller = require('../main/desktop-overlay.cjs').create({ app, BrowserWindow, ipcMain,
    screen, powerMonitor, globalShortcut: { register: () => true, unregister() {} },
    Notification: { isSupported: () => false }, getRendererRoot: () => root,
    getIcon: () => nativeImage.createEmpty(), translate: value => value, getWorkWindows: () => works });
  controller.start(); overlay = controller.createWindow();
  const router = require('../main/notice-router.cjs').create({ getOverlay: () => overlay, getWorkWindows: () => works,
    petEnabled: () => state.petEnabled, petAvailable: () => controller.noticeAvailable,
    overlayToastAvailable: () => controller.toastAvailable, scopeMatches: value => value === scope, isTrusted: trustedFixture });
  ipcMain.handle('notification-present', (event, packet) => { requestCount++; return router.present(event, packet); });
  function work(file) {
    const window = new BrowserWindow({ width: 600, height: 430, show: false, title: 'Synthetic notification regression',
      webPreferences: { preload: path.join(root, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    works.push(window); window.loadFile(file); return window;
  }
  workspace = work(files[1]); other = work(files[2]);
  for (const window of [overlay, workspace, other]) {
    await until(() => !window.webContents.isLoading(), 'fixture document load');
    await until(() => js(window, 'typeof fixtureState === "function"'), 'production renderer helper initialization');
  }
  await until(() => controller.noticeAvailable, 'ready visible pet overlay');
  workspace.showInactive(); await until(() => workspace.isVisible(), 'workspace visibility');

  await reset(); assert.equal(await business(workspace, 'pet-on'), true);
  await record('enabled available pet receives one business bubble', 'overlay', 'pet');

  await reset(); state.petEnabled = false;
  await js(overlay, 'cfg.petVisible=false;pet.style.display="none";requestOverlayShapeSync(0,true)');
  assert.equal(await business(workspace, 'pet-off'), true);
  await record('disabled pet receives only workspace toast', 'workspace', 'toast');

  await reset(); state.petEnabled = true;
  await js(overlay, 'cfg.petVisible=true;pet.style.display="block";requestOverlayShapeSync(0,true)');
  await until(() => controller.noticeAvailable, 'visible pet before DOM hiding');
  // Deliberately race native availability with actual DOM hiding. The renderer
  // must refuse the pet and let the router fall back to the workspace toast.
  await js(overlay, 'pet.style.visibility="hidden"');
  assert.equal(await business(workspace, 'pet-dom-hidden'), true);
  await record('hidden pet DOM cannot swallow a business notice', 'workspace', 'toast');

  await reset(); await js(overlay, 'pet.style.visibility="visible";requestOverlayShapeSync(0,true)');
  await until(() => controller.noticeAvailable, 'pet restoration'); controller.hide();
  assert.equal(await business(workspace, 'pet-native-hidden'), true);
  await record('explicitly hidden overlay uses workspace toast', 'workspace', 'toast');

  await reset(); controller.show(); await until(() => controller.noticeAvailable, 'pet before feedback');
  assert.equal(await js(overlay, 'petSay("Synthetic saved feedback",2800)'), true);
  await record('weak overlay feedback uses toast even with pet enabled', 'workspace', 'toast');

  await reset();
  const duplicates = await Promise.all([business(workspace, 'same-event'), business(other, 'same-event')]);
  assert.deepEqual(duplicates, [true, true]);
  await record('two real renderer processes present the same business ID once', 'overlay', 'pet');

  await reset();
  assert.equal(await js(workspace, 'soduWorkAPI.presentNotification(' + JSON.stringify({ kind: 'business',
    scope: scope + '-old', text: 'Stale private body', eventId: 'old-scope' }) + ')'), false);
  assert.equal(await js(workspace, 'SoduWorkNotifications.receive(' + JSON.stringify({ kind: 'business',
    scope: scope + '-old', text: 'Stale renderer body' }) + ',"toast")'), false);
  await record('main and renderer reject old account scope without presentation');

  await reset(); state.petEnabled = false;
  await js(overlay, 'cfg.petVisible=false;pet.style.display="none";requestOverlayShapeSync(0,true)');
  await until(() => controller.toastAvailable && !overlay.isVisible(), 'ready empty overlay is unmapped');
  workspace.minimize(); await until(() => workspace.isMinimized(), 'workspace minimization');
  assert.equal(await business(other, 'minimized-workspace'), true);
  await record('minimized workspace cannot consume notice; empty overlay renders toast', 'overlay', 'toast');
  await until(() => overlay.isVisible(), 'toast visual geometry reveals overlay');
  report.cases.at(-1).nativeOverlayVisible = true;

  await reset(); workspace.restore(); workspace.showInactive();
  const requestsBeforeUndo = requestCount;
  assert.equal(await js(workspace, 'petSayUndo("Synthetic undo",()=>fixtureUndoCount++,6000)'), true);
  assert.equal(await js(workspace, '(()=>{const b=document.querySelector("#deskToast button");b.click();b.click();return fixtureUndoCount})()'), 1);
  assert.equal(requestCount, requestsBeforeUndo, 'undo callback must remain in its renderer');
  assert.equal((await snapshots()).workspace.toast, false, 'undo consumes its own toast');
  report.cases.push({ name: 'undo callback survives shared toast routing and executes once with pet disabled', callbacks: 1 });
  assert.deepEqual(report.blockedNetworkRequests, [], 'the fixture must not make external requests');
  report.ok = true;
}).then(() => finish(), error => finish(error));
