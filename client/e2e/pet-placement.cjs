'use strict';
// Real native controller/preload/renderer placement with synthetic cursor/input and
// display changes. This does not prove physical click or keyboard passthrough.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const hostOnly = process.argv.includes('--host-only');
const pointerOnly = process.platform === 'darwin';
function outputFile() {
  const value = process.argv.find(arg => arg.startsWith('--output='))?.slice(9) ||
    process.argv.slice(2).find(arg => !arg.startsWith('-')) ||
    path.resolve(__dirname, '../../outputs/pet-placement');
  return path.resolve(value.endsWith('.json') ? value : path.join(value, 'report.json'));
}
const output = outputFile();
fs.mkdirSync(path.dirname(output), { recursive: true });
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  fs.rmSync(output, { force: true });
  // This fixture needs a visible native workspace. On Windows, SW_HIDE can
  // leave it focused but invisible, so the overlap guard correctly ignores it.
  const child = require('node:child_process').spawnSync(electron,
    [__filename, '--output=' + output, ...(hostOnly ? ['--host-only'] : [])], {
    env, stdio: 'inherit', timeout: 60000 });
  if (!fs.existsSync(output)) fs.writeFileSync(output, JSON.stringify({ ok: false,
    error: child.error?.message || 'Electron exited without a report', status: child.status }, null, 2));
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow, ipcMain, screen, session, powerMonitor, nativeImage } = electron;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-pet-placement-'));
app.setPath('userData', path.join(root, 'profile'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const report = { ok: false, platform: process.platform, electron: process.versions.electron,
  testSelection: hostOnly ? 'host-placement-only; pointer capture and native focus scenarios are excluded' : 'full',
  skipped: hostOnly ? ['Existing captured pointer-drag placement scenario',
    'Existing native workspace focus, overlap, capture-cancellation and maximized-window scenarios'] : [],
  isolated: true, production: ['main/desktop-overlay.cjs', 'main/overlay-geometry.cjs', 'preload.js',
    'core/electron.js', 'components/pet/pet-ui.js', 'components/pet/pet-dock.js', 'components/pet/pet.css'], cases: [],
  boundary: 'Real native window focus/topmost/passthrough state; Chromium sendInputEvent and a synthetic cursor drive production pointer handlers. Display changes use synthetic metadata derived from the native primary display, with a primary-only host on every platform. Legacy secondary-screen coordinates and out-of-bounds positions are seeded into the isolated configuration to verify primary-screen recovery. Physical OS click passthrough, first-click delivery, cross-Spaces painting, and physical keyboard ownership are not asserted. No accounts, HTTP, WebSocket, Hub, models, or production boot.',
  blockedNetworkRequests: [], rendererErrors: [] };
const sourceHashes = () => Object.fromEntries(report.production.map(relative => [relative,
  require('node:crypto').createHash('sha256').update(fs.readFileSync(path.resolve(__dirname, '..', relative))).digest('hex')]));
report.sourceHashesAtStartup = sourceHashes();
report.nativeFocusEvents = [];
for (const name of ['browser-window-focus', 'browser-window-blur', 'activate', 'did-become-active', 'did-resign-active']) {
  app.on(name, (_event, window) => report.nativeFocusEvents.push({ event: name,
    windowId: typeof window?.id === 'number' ? window.id : null, at: Date.now() }));
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function nativeGuiSession() {
  if (process.platform !== 'darwin') return { applicable: false };
  // Read only two session booleans; do not query account details or other apps,
  // and never try to unlock/alter the user's desktop session.
  const program = 'ObjC.import("CoreGraphics");' +
    'const state=ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary()));' +
    'function flag(key){return state[key]===undefined?null:Boolean(state[key])}' +
    'JSON.stringify({available:true,onConsole:flag("kCGSSessionOnConsoleKey"),' +
    'screenLocked:flag("CGSSessionScreenIsLocked")})';
  try {
    const result = require('node:child_process').spawnSync('/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', program], { encoding: 'utf8', timeout: 1500 });
    return result.status === 0 ? JSON.parse(result.stdout) : { available: false };
  } catch (_) { return { available: false }; }
}
let controller, overlay, workspace, timeout, finished = false, ignored = true;
let cursor = { x: -100000, y: -100000 };
const workWindows = [], screenListeners = new Map();
const js = source => overlay.webContents.executeJavaScript(source);
function nativeWindowState(window) {
  if (!window || window.isDestroyed()) return null;
  return { id: window.id, bounds: window.getBounds(), contentBounds: window.getContentBounds(),
    isFocused: window.isFocused(), isVisible: window.isVisible(), isMinimized: window.isMinimized(),
    isAlwaysOnTop: window.isAlwaysOnTop(), isFocusable: window.isFocusable?.() };
}
async function nativeState() {
  let shape;
  if (overlay && !overlay.isDestroyed()) {
    try { shape = await Promise.race([js('soduWorkAPI.getOverlayShape()'), delay(200).then(() => null)]); } catch (_) {}
  }
  return { overlay: nativeWindowState(overlay), workspace: nativeWindowState(workspace),
    focusedWindowId: BrowserWindow.getFocusedWindow()?.id || null,
    appHidden: app.isHidden?.(), ignored, cursor: { ...cursor }, shape };
}
async function until(check, description) {
  const end = Date.now() + 4500;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  if (description.includes('focused work window')) report.focusFailure = await nativeState();
  throw Error('Timed out: ' + description);
}
const asset = relative => pathToFileURL(path.resolve(__dirname, '..', relative)).href;
function html() {
  return `<!doctype html><html><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src file: 'unsafe-inline'; style-src file: 'unsafe-inline'">
  <link rel="stylesheet" href="${asset('theme/variables.css')}">
  <link rel="stylesheet" href="${asset('components/pet/pet.css')}">
  <style>html,body{margin:0;background:transparent;overflow:hidden}#pet{background:#5173aa;border-radius:50%}</style>
  </head><body><div id="pet" class="pet awake"></div><div id="petBubble" class="pet-bubble"></div>
  <div id="edgeDock" class="edge-dock"></div>
  <script>
    window.fixtureErrors=[];window.fixtureKeys=[];window.fixturePointer=[];window.fixtureSaved=[];
    addEventListener('error',e=>fixtureErrors.push(e.message));
    addEventListener('unhandledrejection',e=>fixtureErrors.push(String(e.reason)));
    addEventListener('keydown',e=>fixtureKeys.push(e.key));
    window.pet=document.getElementById('pet');window.tasks=[];
    window.cfg={petVisible:true,hubX:null,hubY:null,mute:true,dockVisible:false,tasksOn:true,dockX:null,dockY:null,gender:'boy'};
    window.saveCfg=()=>fixtureSaved.push(JSON.parse(JSON.stringify(cfg)));
    window._syncSidebar=()=>{};window.closeDockMore=()=>{};window.renderPetSVG=()=>{};
    window.getPetShadowColor=()=>'';window.armGrabCursor=()=>{};window.disarmGrabCursor=()=>{};
    window.AudioContext=class{constructor(){this.state='running'}};
    for(const name of ['pointerdown','pointermove','pointerup']) document.addEventListener(name,
      e=>fixturePointer.push({type:name,x:e.clientX,y:e.clientY,pointerId:e.pointerId,buttons:e.buttons,
        target:e.target.closest?.('.ed-grip,.ed-view')?.getAttribute('class')||e.target.id||''}));
  </script>
  <script src="${asset('core/electron.js')}"></script>
  <script src="${asset('components/pet/pet-ui.js')}"></script>
  <script src="${asset('components/pet/pet-dock.js')}"></script>
  <script>
    window.fixtureState=()=>({pet:pet.getBoundingClientRect().toJSON(),
      bubble:document.getElementById('petBubble').getBoundingClientRect().toJSON(),
      bubbleVisible:document.getElementById('petBubble').classList.contains('show'),
      dock:document.getElementById('edgeDock').getBoundingClientRect().toJSON(),
      dockVisible:document.getElementById('edgeDock').classList.contains('show'),
      cfg:JSON.parse(JSON.stringify(cfg)),display:getOverlayDisplay(0,0,0,0,true),
      selected:getOverlayDisplay(pet.offsetLeft,pet.offsetTop,pet.offsetWidth,pet.offsetHeight),
      metadataReady:hasOverlayDisplayInfo(),isMainFrame:window.top===window,viewport:{width:innerWidth,height:innerHeight},
      dragging,petPointerId,pointerCaptured:petPointerId!==null&&pet.hasPointerCapture(petPointerId),
      dragMode:_dragMode,captureOwners:_overlayPointerCancels.size,
      passthrough:window.__ptState(),pointerEvents:fixturePointer.slice(-30),keys:fixtureKeys.slice(),errors:fixtureErrors.slice()});
    soduWorkAPI.notifyReady();requestOverlayShapeSync(0,true);
    setInterval(()=>soduWorkAPI.sendHeartbeat(),2000);
  </script></body></html>`;
}
function inside(rect, area, message) {
  const tolerance = 1.5;
  assert.ok(rect.width > 0 && rect.height > 0, message + ': dimensions');
  assert.ok(rect.x >= area.x - tolerance && rect.y >= area.y - tolerance &&
    rect.right <= area.x + area.width + tolerance && rect.bottom <= area.y + area.height + tolerance,
  message + ': ' + JSON.stringify({ rect, area }));
}
async function placement(name, expectBubble = true) {
  const state = await js('fixtureState()');
  assert.deepEqual(state.errors, [], name + ': renderer errors');
  assert.equal(state.isMainFrame, true, name + ': production renderer runs in the main frame');
  assert.equal(state.selected.primary, true, name + ': the pet remains on the primary display');
  inside(state.pet, state.selected.workArea, name + ': pet remains in work area');
  inside(state.pet, { x: 0, y: 0, ...state.viewport }, name + ': pet remains inside actual native viewport');
  if (expectBubble) {
    assert.equal(state.bubbleVisible, true, name + ': bubble visible');
    inside(state.bubble, state.selected.workArea, name + ': bubble remains in work area');
    inside(state.bubble, { x: 0, y: 0, ...state.viewport }, name + ': bubble remains inside actual native viewport');
  }
  report.cases.push({ name, pet: state.pet, bubble: expectBubble ? state.bubble : null,
    displayId: state.selected.id, workArea: state.selected.workArea });
  return state;
}
function petDefault(state, name) {
  const area = state.display.workArea;
  assert.ok(Math.abs(area.x + area.width - state.pet.right - 24) <= 1.5,
    name + ': pet leaves 24 px at the primary work-area right edge');
  assert.ok(Math.abs(area.y + area.height - state.pet.bottom - 24) <= 1.5,
    name + ': pet leaves 24 px at the primary work-area bottom edge');
}
async function dockDefault(name) {
  const state = await js('fixtureState()'), area = state.display.workArea;
  assert.deepEqual(state.errors, [], name + ': renderer errors');
  assert.equal(state.dockVisible, true, name + ': dock visible');
  inside(state.dock, area, name + ': dock remains in primary work area');
  inside(state.dock, { x: 0, y: 0, ...state.viewport }, name + ': dock remains inside native viewport');
  assert.ok(Math.abs(area.x + area.width - state.dock.right) <= 1.5,
    name + ': dock sits at the primary work-area right edge');
  assert.ok(Math.abs(state.dock.y + state.dock.height / 2 - area.y - area.height / 2) <= 1.5,
    name + ': dock is vertically centered');
  report.cases.push({ name, dock: state.dock, displayId: state.display.id, workArea: area });
  return state;
}
function boundsMatch(actual, expected) {
  return ['x', 'y', 'width', 'height'].every(field => Math.abs(actual[field] - expected[field]) <= 1.5);
}
async function hostMetadata(name, displays, primaryId, expectedBounds) {
  if (expectedBounds) await until(() => boundsMatch(overlay.getContentBounds(), expectedBounds), name + ': native host bounds');
  const shape = await js('soduWorkAPI.getOverlayShape()');
  assert.deepEqual(shape.displays.map(display => display.id), displays.map(display => display.id),
    name + ': every display remains available to the renderer');
  assert.deepEqual(shape.displays.filter(display => display.primary).map(display => display.id), [primaryId],
    name + ': native primary identity is retained');
  for (const display of shape.displays) {
    assert.ok(display.workArea.width > 0 && display.workArea.height > 0,
      name + ': display work areas are retained');
  }
  report.cases.push({ name, nativeBounds: overlay.getContentBounds(), displays: shape.displays,
    mainFrameUrl: overlay.webContents.mainFrame.url });
  return shape;
}
function globalPoint(window, x, y) {
  const bounds = window.getContentBounds();
  if (process.platform === 'win32') {
    const pixels = screen.dipToScreenRect(window, bounds);
    return screen.screenToDipPoint({ x: Math.round(pixels.x + x * pixels.width / bounds.width),
      y: Math.round(pixels.y + y * pixels.height / bounds.height) });
  }
  return { x: bounds.x + x, y: bounds.y + y };
}
function setCursor(x, y) {
  cursor = globalPoint(overlay, x, y);
}
async function pointer(type, x, y, pressed = false) {
  setCursor(x, y);
  overlay.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left',
    clickCount: 1, modifiers: pressed ? ['leftButtonDown'] : [] });
  await delay(40);
}
async function finish(error) {
  if (finished) return;
  finished = true; clearTimeout(timeout);
  if (error) report.error = error.stack || String(error);
  if (overlay && !overlay.isDestroyed()) {
    try { report.finalState = await Promise.race([js('fixtureState()'), delay(200).then(() => null)]); } catch (_) {}
  }
  report.nativeState = await nativeState();
  report.sourceHashesAtFinish = sourceHashes();
  report.sourcesStableDuringRun = JSON.stringify(report.sourceHashesAtStartup) === JSON.stringify(report.sourceHashesAtFinish);
  report.rendererErrors = report.finalState?.errors || [];
  report.guiSession = nativeGuiSession();
  if (report.focusFailure && report.guiSession.screenLocked === true) {
    report.environmentBlocker = { reason: 'The macOS GUI session is locked; a native key window cannot be established.',
      completedCases: report.cases.length, failedAssertion: 'focused work window retains input beneath topmost overlay',
      unverified: ['native focus/input ownership assertion', 'subsequent maximized-workspace hide and restore case'],
      nextStep: 'Unlock the desktop normally and rerun the same command. No unlock is attempted by this fixture.' };
  }
  controller?.dispose();
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.destroy();
  report.remainingWindows = BrowserWindow.getAllWindows().length;
  try { fs.rmSync(root, { recursive: true, force: true }); report.profileRemoved = true; }
  catch (cleanupError) { report.profileRemoved = false; report.cleanupError = cleanupError.message; }
  fs.writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, cases: report.cases.length, output, error: report.error }));
  app.exit(report.ok ? 0 : 1);
}

app.whenReady().then(async () => {
  timeout = setTimeout(() => finish(Error('Pet placement regression exceeded 50 seconds')), 50000);
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (request, done) => { report.blockedNetworkRequests.push(request.url); done({ cancel: true }); });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  const originalDisplays = screen.getAllDisplays().map(display => ({ id: display.id, bounds: { ...display.bounds },
    workArea: { ...display.workArea }, scaleFactor: display.scaleFactor }));
  const primaryId = screen.getPrimaryDisplay().id;
  const displayState = { displays: originalDisplays, primaryId };
  report.nativeDisplays = originalDisplays;
  const fixtureScreen = {
    getAllDisplays: () => displayState.displays,
    getPrimaryDisplay: () => displayState.displays.find(display => display.id === displayState.primaryId) || displayState.displays[0],
    getCursorScreenPoint: () => cursor,
    on(name, listener) { if (!screenListeners.has(name)) screenListeners.set(name, new Set()); screenListeners.get(name).add(listener); },
    removeListener(name, listener) { screenListeners.get(name)?.delete(listener); },
    ...(process.platform === 'win32' ? { dipToScreenPoint: point => screen.dipToScreenPoint(point),
      dipToScreenRect: (window, rect) => screen.dipToScreenRect(window, rect) } : {}),
  };
  const metricsChanged = () => { for (const listener of screenListeners.get('display-metrics-changed') || []) listener(); };
  fs.copyFileSync(path.resolve(__dirname, '../preload.js'), path.join(root, 'preload.js'));
  fs.writeFileSync(path.join(root, 'index.html'), html());
  controller = require('../main/desktop-overlay.cjs').create({ app, BrowserWindow, ipcMain, screen: fixtureScreen,
    powerMonitor, getWorkWindows: () => workWindows,
    globalShortcut: { register: () => true, unregister() {} }, Notification: { isSupported: () => false },
    getRendererRoot: () => root, getIcon: () => nativeImage.createEmpty(), translate: value => value });
  controller.start(); overlay = controller.createWindow();
  const setIgnored = overlay.setIgnoreMouseEvents.bind(overlay);
  overlay.setIgnoreMouseEvents = (value, ...args) => { ignored = value; return setIgnored(value, ...args); };
  await until(() => !overlay.webContents.isLoading(), 'overlay load');
  await until(() => js('typeof fixtureState === "function" && hasOverlayDisplayInfo()'), 'production display metadata');
  await until(() => controller.noticeAvailable, 'visible native pet');
  await delay(1700);
  await hostMetadata('the native host retains all display metadata in the local main frame', originalDisplays, primaryId,
    fixtureScreen.getPrimaryDisplay().bounds);
  await js(`cfg.hubX=null;cfg.hubY=null;delete cfg.petAnchor;
    fixtureSaved.length=0;localStorage.setItem('soduwork_work_cfg_v5',JSON.stringify({theme:'newer-local-theme',remind:'strong'}));
    restorePetPos()`);
  const first = await placement('native primary work area provides a bottom-right default', false);
  petDefault(first, 'first pet placement');
  assert.equal(await js('fixtureSaved.length'), 0, 'automatic first placement does not publish configuration');
  assert.deepEqual(await js(`(()=>{const saved=JSON.parse(localStorage.getItem('soduwork_work_cfg_v5'));
    return {theme:saved.theme,remind:saved.remind}})()`), {theme:'newer-local-theme',remind:'strong'},
    'automatic first placement preserves newer unrelated local preferences');
  await js('cfg.dockVisible=true;cfg.dockX=null;cfg.dockY=null;_syncSidebar()');
  await dockDefault('first shortcut dock placement uses the primary right edge and vertical center');
  assert.equal(await js('fixtureSaved.length'), 0, 'automatic dock placement does not publish configuration');
  await js('cfg.dockVisible=false;_syncSidebar()');

  const area = first.display.workArea;
  const edges = [
    ['top left', area.x, area.y], ['top right', area.x + area.width - first.pet.width, area.y],
    ['bottom left', area.x, area.y + area.height - first.pet.height],
    ['bottom right', area.x + area.width - first.pet.width, area.y + area.height - first.pet.height],
  ];
  for (const [edge, x, y] of edges) {
    await js('setPetPos(' + x + ',' + y + ');showPetNotice("Synthetic result ready for review. This bubble stays inside the usable work area.",10000)');
    await delay(50); await placement('bubble clamps at ' + edge);
  }
  let state = await js('fixtureState()');
  const before = state.bubble;
  await js('setPetPos(' + (area.x + area.width / 3) + ',' + (area.y + area.height / 2) + ')');
  await delay(50); state = await placement('an open bubble follows setPetPos without another notice');
  assert.ok(Math.abs(state.bubble.x - before.x) > 20 || Math.abs(state.bubble.y - before.y) > 20);

  let pet = state.pet;
  if (!hostOnly) {
    const bubbleBeforeDrag = state.bubble;
    await pointer('mouseMove', pet.x + pet.width / 2, pet.y + pet.height / 2);
    if (!pointerOnly) overlay.focus();
    await delay(80);
    await pointer('mouseDown', pet.x + pet.width / 2, pet.y + pet.height / 2, true);
    assert.equal(await js('petPointerId !== null && pet.hasPointerCapture(petPointerId)'), true);
    await pointer('mouseMove', pet.x + pet.width / 2 + 130, pet.y + pet.height / 2 - 80, true);
    state = await placement('an open bubble follows a captured Chromium pointer drag');
    assert.equal(state.dragging, true);
    assert.ok(state.pet.x > pet.x + 100);
    assert.ok(Math.abs(state.bubble.x - bubbleBeforeDrag.x) > 70 ||
      Math.abs(state.bubble.y - bubbleBeforeDrag.y) > 40, 'the existing bubble moves during the drag');
    await pointer('mouseUp', pet.x + pet.width / 2 + 130, pet.y + pet.height / 2 - 80);
    await until(() => js('petPointerId === null'), 'pointer capture release');
  }

  const primary = originalDisplays.find(display => display.id === primaryId);
  const bounds = { ...primary.bounds, width: Math.max(600, primary.bounds.width - 160),
    height: Math.max(420, primary.bounds.height - 120) };
  displayState.displays = [{ id: 'synthetic-resized-primary', bounds, scaleFactor: primary.scaleFactor,
    workArea: { x: bounds.x + 20, y: bounds.y + 36, width: bounds.width - 40, height: bounds.height - 72 } }];
  displayState.primaryId = 'synthetic-resized-primary';
  metricsChanged();
  await until(() => js('getOverlayDisplay(0,0,0,0,true).id === "synthetic-resized-primary"'), 'native resize refreshes display metadata');
  await placement('native resize and new work-area metadata restore pet and open bubble');
  displayState.displays = originalDisplays; displayState.primaryId = primaryId; metricsChanged();
  await until(() => js('getOverlayDisplay(0,0,0,0,true).id === ' + JSON.stringify(primaryId)), 'original display metadata restored');
  await placement('restored native display metadata retains visible pet and bubble');

  // Deliberately put the primary second in the list. Every platform hosts only
  // this display, while retaining secondary metadata to recognize legacy saved
  // positions. Seed those positions directly instead of moving the native host
  // onto a secondary display, which is no longer a supported resting place.
  const split = Math.floor(primary.bounds.width / 2);
  const leftDisplay = { id: 'synthetic-left-secondary', scaleFactor: primary.scaleFactor,
    bounds: { ...primary.bounds, width: split },
    workArea: { x: primary.bounds.x + 12, y: primary.bounds.y + 36,
      width: split - 24, height: primary.bounds.height - 72 } };
  const rightDisplay = { id: 'synthetic-right-primary', scaleFactor: primary.scaleFactor,
    bounds: { ...primary.bounds, x: primary.bounds.x + split, width: primary.bounds.width - split },
    workArea: { x: primary.bounds.x + split + 12, y: primary.bounds.y + 36,
      width: primary.bounds.width - split - 24, height: primary.bounds.height - 72 } };
  displayState.displays = [leftDisplay, rightDisplay]; displayState.primaryId = rightDisplay.id; metricsChanged();
  await until(() => js('getOverlayDisplay(0,0,0,0,true).id === "synthetic-right-primary"'), 'non-first synthetic primary metadata');
  const restoredHostBounds = rightDisplay.bounds;
  await hostMetadata('a non-first primary determines the host on every platform without hiding secondary metadata',
    displayState.displays, rightDisplay.id, restoredHostBounds);
  await js('cfg.hubX=null;cfg.hubY=null;delete cfg.petAnchor;restorePetPos();showPetNotice("Synthetic multi-display primary.",10000)');
  const splitPrimary = await placement('a non-first synthetic primary supplies the default on the native host');
  assert.equal(splitPrimary.selected.id, rightDisplay.id);
  petDefault(splitPrimary, 'non-first primary default');
  await js(`(()=>{const display=getOverlayDisplayById(${JSON.stringify(leftDisplay.id)}),area=display.workArea;
    cfg.hubX=area.x+40;cfg.hubY=area.y+80;
    cfg.petAnchor={displayId:display.id,offsetX:40,offsetY:80,displayX:display.x,displayY:display.y,
      scaleX:display.scaleX,scaleY:display.scaleY,savedX:cfg.hubX,savedY:cfg.hubY};
    fixtureSaved.length=0;restorePetPos();showPetNotice('Synthetic legacy secondary position recovered.',10000)})()`);
  const primaryFallback = await placement('a legacy saved secondary anchor recovers to the primary bottom-right on every platform');
  petDefault(primaryFallback, 'legacy secondary pet recovery');
  assert.equal(primaryFallback.cfg.petAnchor.displayId, rightDisplay.id,
    'recovered placement records the primary display');
  assert.equal(await js('fixtureSaved.length'), 0, 'automatic legacy pet recovery does not publish configuration');
  assert.deepEqual(await js(`(()=>{const saved=JSON.parse(localStorage.getItem('soduwork_work_cfg_v5'));
    return {theme:saved.theme,remind:saved.remind}})()`), {theme:'newer-local-theme',remind:'strong'},
    'automatic legacy recovery preserves unrelated local preferences');
  report.cases.at(-1).recoveredPrimaryAnchor = primaryFallback.cfg.petAnchor;

  await js(`(()=>{const area=getOverlayDisplay(0,0,0,0,true).workArea;
    cfg.hubX=area.x+area.width+1000;cfg.hubY=area.y-1000;delete cfg.petAnchor;
    restorePetPos();showPetNotice('Synthetic out-of-bounds position recovered.',10000)})()`);
  const offscreenFallback = await placement('an out-of-bounds pet position recovers to the primary bottom-right');
  petDefault(offscreenFallback, 'out-of-bounds pet recovery');
  assert.equal(await js('fixtureSaved.length'), 0, 'automatic out-of-bounds recovery does not publish configuration');

  await js(`(()=>{const area=getOverlayDisplay(0,0,0,0,true).workArea;
    setPetPos(area.x+60,area.y+80);fixtureSaved.length=0;restorePetPos()})()`);
  const validPrimary = await placement('a valid saved primary pet position survives restoration');
  assert.ok(Math.abs(validPrimary.pet.x - validPrimary.display.workArea.x - 60) <= 1.5);
  assert.ok(Math.abs(validPrimary.pet.y - validPrimary.display.workArea.y - 80) <= 1.5);
  assert.equal(await js('fixtureSaved.length'), 0, 'restoring a valid saved pet point does not republish configuration');

  await js(`cfg.dockVisible=true;cfg.dockX=null;cfg.dockY=null;_syncSidebar()`);
  await dockDefault('a non-first primary supplies the shortcut dock default');
  for (const [name, point] of [
    ['legacy secondary', await js(`(()=>{const area=getOverlayDisplayById(${JSON.stringify(leftDisplay.id)}).workArea;
      return {x:area.x+40,y:area.y+80}})()`)],
    ['out-of-bounds', { x: 100000, y: -100000 }],
  ]) {
    await js(`cfg.dockX=${point.x};cfg.dockY=${point.y};fixtureSaved.length=0;
      window.dockCfgBeforeAutomatic=JSON.stringify(cfg);_syncSidebar()`);
    await dockDefault('a ' + name + ' shortcut dock position recovers to the primary right-center');
    assert.equal(await js('JSON.stringify(cfg) === dockCfgBeforeAutomatic'), true,
      'automatic dock recovery leaves configuration intact');
    assert.equal(await js('fixtureSaved.length'), 0, 'automatic dock recovery does not publish configuration');
  }
  await js('cfg.dockVisible=false;_syncSidebar()');
  displayState.displays = originalDisplays; displayState.primaryId = primaryId; metricsChanged();
  await until(() => js('getOverlayDisplay(0,0,0,0,true).id === ' + JSON.stringify(primaryId)), 'native display metadata after primary-only recovery');

  await js(`document.documentElement.style.setProperty('--ui-scale','1.22');
    hidePetBubble();pet.style.display='none';pet.classList.add('awake');
    cfg.hubX=${area.x + area.width};cfg.hubY=${area.y + area.height};delete cfg.petAnchor;
    restorePetPos();pet.style.display='';
    showPetNotice('Synthetic scaled pet restored after being hidden.',10000)`);
  await delay(450);
  const scaledAwake = await placement('a hidden restored pet reserves its full awake CSS size at scale 1.22');
  assert.ok(Math.abs(scaledAwake.pet.width - 72 * 1.22) < 1, 'actual awake transform uses UI scale');
  await js("pet.classList.remove('awake','ring-open');positionPetBubble()");
  await delay(450);
  await js('positionPetBubble()');
  const scaledIdle = await placement('the actual idle CSS size stays inside the same work area at scale 1.22');
  assert.ok(scaledIdle.pet.width < scaledAwake.pet.width - 3, 'idle and awake have different rendered CSS sizes');

  const smallBounds = { ...primary.bounds, width: Math.min(primary.bounds.width, 420),
    height: Math.min(primary.bounds.height, 300) };
  displayState.displays = [{ id: 'synthetic-small-work-area', bounds: smallBounds, scaleFactor: primary.scaleFactor,
    workArea: { x: smallBounds.x + 20, y: smallBounds.y + 24,
      width: smallBounds.width - 40, height: smallBounds.height - 48 } }];
  displayState.primaryId = 'synthetic-small-work-area'; metricsChanged();
  await until(() => js('getOverlayDisplay(0,0,0,0,true).id === "synthetic-small-work-area"'), 'small work-area metadata');
  await js(`pet.classList.add('awake');const small=getOverlayDisplay(0,0,0,0,true).workArea;
    setPetPos(small.x+20,small.y);showPetNotice('X'.repeat(10000),10000)`);
  await delay(450); await js('positionPetBubble()');
  const long = await placement('10000 unbroken characters remain clipped within a small native work area');
  const content = await js(`(()=>{const bubble=document.getElementById('petBubble');
    const text=bubble.querySelector('.pet-bubble-text'),style=getComputedStyle(text),arrow=getComputedStyle(bubble,'::after');
    const matrix=new DOMMatrix(arrow.transform==='none'?undefined:arrow.transform);
    return {rect:text.getBoundingClientRect().toJSON(),length:text.textContent.length,
      clientWidth:text.clientWidth,scrollWidth:text.scrollWidth,clientHeight:text.clientHeight,scrollHeight:text.scrollHeight,
      overflowX:style.overflowX,overflowY:style.overflowY,placement:bubble.dataset.placement,
      arrow:{top:arrow.top,bottom:arrow.bottom,transform:arrow.transform,pointsUp:matrix.a<-.99&&matrix.d<-.99}}})()`);
  inside(content.rect, { x: long.bubble.x, y: long.bubble.y, width: long.bubble.width, height: long.bubble.height }, 'text content box remains inside bubble');
  assert.equal(content.length, 10000);
  assert.ok(content.scrollWidth <= content.clientWidth + 1, 'unbroken content wraps within its painted width');
  assert.ok(content.scrollHeight > content.clientHeight, 'the long text exercises vertical clipping');
  assert.ok(['hidden', 'clip'].includes(content.overflowY), 'excess text is clipped inside the content box');
  assert.equal(content.placement, 'below');
  report.cases.at(-1).content = content;
  // CSSOM can resolve an authored bottom:auto to a used pixel value. The top
  // offset and actual rotation independently establish the upward arrow here.
  assert.ok(parseFloat(content.arrow.top) < 0 && content.arrow.pointsUp,
    'a below bubble renders its upward arrow: ' + JSON.stringify(content.arrow));
  displayState.displays = originalDisplays; displayState.primaryId = primaryId; metricsChanged();
  await until(() => js('getOverlayDisplay(0,0,0,0,true).id === ' + JSON.stringify(primaryId)), 'native display metadata after text stress');
  await js("document.documentElement.style.setProperty('--ui-scale','1');restorePetPos();showPetNotice('Synthetic placement restored.',10000)");
  await delay(450);
  if (hostOnly) {
    assert.deepEqual(report.blockedNetworkRequests, []);
    assert.deepEqual(await js('fixtureErrors'), []);
    report.ok = true;
    return;
  }

  // Focus ownership is a native application precondition, separate from the
  // preceding edge-placement stress. Keep this overlap away from OS edge clamps.
  await js(`(()=>{const work=getOverlayDisplay(0,0,0,0,true).workArea;
    pet.classList.add('awake');setPetPos(work.x+work.width/2-36,work.y+work.height/2-36)})()`);
  await delay(80);
  state = await js('fixtureState()'); pet = state.pet;
  report.guiSessionBeforeFocus = nativeGuiSession();
  if (report.guiSessionBeforeFocus.screenLocked === true) {
    report.focusFailure = await nativeState();
    throw Error('Native focus preflight blocked: the macOS GUI session is locked');
  }
  const origin = globalPoint(overlay, pet.x - 220, pet.y - 190);
  workspace = new BrowserWindow({ x: Math.round(origin.x), y: Math.round(origin.y),
    width: 620, height: 440, show: false, title: 'Synthetic pet placement work window',
    webPreferences: { contextIsolation: true, nodeIntegration: false } });
  workWindows.push(workspace);
  await workspace.loadURL('data:text/html,' + encodeURIComponent('<meta charset="utf-8"><input autofocus id="field">' +
    '<button id="underlying" style="position:absolute;left:440px;top:190px;width:120px;height:80px">Synthetic work action</button>' +
    '<script>window.fixtureKeys=[];window.fixtureClicks=0;window.fixtureWorkClicks=[];' +
    'addEventListener("keydown",e=>fixtureKeys.push(e.key));' +
    'document.addEventListener("click",e=>fixtureWorkClicks.push({x:e.clientX,y:e.clientY,target:e.target.id}));' +
    'document.getElementById("underlying").addEventListener("click",()=>fixtureClicks++)</script>'));
  workspace.show();
  // On macOS a background Electron app can show a window without obtaining a
  // key window. The standalone test loads no production application/Dock boot,
  // so establish a regular native application before asserting key-window focus.
  if (process.platform === 'darwin') {
    app.setActivationPolicy('regular');
    await app.dock.show();
  }
  cursor = globalPoint(workspace, 30, 340);
  app.focus({ steal: true });
  await delay(80); workspace.focus();
  const workBounds = workspace.getBounds();
  assert.ok(cursor.x >= workBounds.x && cursor.x < workBounds.x + workBounds.width &&
    cursor.y >= workBounds.y && cursor.y < workBounds.y + workBounds.height,
  'the synthetic cursor must overlap the actual OS-clamped work-window bounds');
  report.focusPreparation = { appActivationRequested: true, cursorOverlapsWorkWindow: true,
    workspaceBounds: workBounds, overlayBounds: overlay.getBounds(), cursor: { ...cursor } };
  await until(() => workspace.isVisible() && workspace.isFocused() && ignored && overlay.isAlwaysOnTop(),
    'focused work window retains input beneath topmost overlay');
  assert.equal(overlay.isFocused(), false);
  const beforeKeys = await js('fixtureKeys.length');
  workspace.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A' });
  workspace.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A' });
  await delay(60);
  assert.ok(await workspace.webContents.executeJavaScript('fixtureKeys.length > 0'));
  assert.equal(await js('fixtureKeys.length'), beforeKeys);
  assert.equal(ignored, true);
  report.cases.push({ name: 'ordinary focused work window preserves overlay topmost and guarded input',
    overlayAlwaysOnTop: overlay.isAlwaysOnTop(), workspaceFocused: workspace.isFocused(),
    overlayFocused: overlay.isFocused(), nativeIgnoreMouseEvents: ignored,
    injectedKeyboardBoundary: 'The key was explicitly injected into the work WebContents; physical routing is not claimed.' });

  const geometry = require('../main/overlay-geometry.cjs');
  state = await js('fixtureState()'); pet = state.pet;
  const petPoint = { x: pet.x + pet.width / 2, y: pet.y + pet.height / 2 };
  await until(async () => (await js('soduWorkAPI.getOverlayShape()')).petPriorityRects?.length > 0, 'renderer publishes exact pet priority');
  const priority = (await js('soduWorkAPI.getOverlayShape()')).petPriorityRects;
  assert.equal(priority.length, 1, 'the fixture has one pet body and no ring buttons');
  for (const field of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(priority[0][field] - pet[field]) <= 1.5,
    'pet priority follows the actual body without hit padding: ' + field);
  setCursor(petPoint.x, petPoint.y);
  await until(() => !ignored && overlay.isFocusable() === !pointerOnly, 'the exact pet body accepts input over the ordinary work window');
  assert.equal(workspace.isFocused(), true, 'changing mouse hit priority does not steal workspace keyboard focus');
  report.cases.push({ name: 'the exact pet body overrides work-window mouse priority without stealing keyboard focus',
    petPriorityRects: priority, nativeIgnoreMouseEvents: ignored, workspaceFocused: workspace.isFocused() });

  setCursor(pet.right + 3, pet.y + pet.height / 2);
  await until(() => ignored && !overlay.isFocusable(), 'three pixels outside the body remain work-window passthrough');
  report.cases.push({ name: 'adjacent work-window space outside the pet body remains pointer-transparent',
    distanceOutsidePet: 3, nativeIgnoreMouseEvents: ignored });
  state = await js('fixtureState()');
  const bubblePoint = { x: state.bubble.x + state.bubble.width / 2, y: state.bubble.y + state.bubble.height / 2 };
  setCursor(bubblePoint.x, bubblePoint.y);
  assert.ok(cursor.x >= workBounds.x && cursor.x < workBounds.x + workBounds.width &&
    cursor.y >= workBounds.y && cursor.y < workBounds.y + workBounds.height, 'the pure bubble overlaps the work window');
  await until(() => ignored && !overlay.isFocusable(), 'the pure notification bubble remains work-window passthrough');
  report.cases.push({ name: 'a pure notification bubble over the work window remains pointer-transparent',
    bubble: state.bubble, nativeIgnoreMouseEvents: ignored });

  await pointer('mouseMove', petPoint.x, petPoint.y);
  await until(() => !ignored, 'pet drag can start above the work window');
  const dragFocusStart = report.nativeFocusEvents.length;
  if (pointerOnly) {
    assert.equal(overlay.isFocusable(), false, 'macOS mouse capture must not require a key window');
  } else {
    overlay.focus();
    await until(() => overlay.isFocused(), 'native overlay focus for a captured pet drag');
  }
  await pointer('mouseDown', petPoint.x, petPoint.y, true);
  assert.equal(await js('petPointerId !== null && pet.hasPointerCapture(petPointerId)'), true);
  const button = await workspace.webContents.executeJavaScript('document.getElementById("underlying").getBoundingClientRect().toJSON()');
  const buttonGlobal = globalPoint(workspace, button.x + button.width / 2, button.y + button.height / 2);
  const dragPoint = geometry.localPoint(screen, overlay, buttonGlobal);
  await pointer('mouseMove', dragPoint.x, dragPoint.y, true);
  await until(async () => !ignored && (await js('fixtureState()')).dragging, 'capture holds input while dragging over a work-window button');
  assert.equal(await js('petPointerId !== null && pet.hasPointerCapture(petPointerId)'), true);
  assert.equal(await workspace.webContents.executeJavaScript('fixtureClicks'), 0);
  report.cases.push({ name: 'a captured pet drag crosses an underlying work action without releasing input',
    nativeIgnoreMouseEvents: ignored, underlyingButtonClicks: 0,
    injectedPointerBoundary: 'Chromium injects only into overlay WebContents; native capture state and underlying event counts are inspected, not physical OS routing.' });
  await pointer('mouseUp', dragPoint.x, dragPoint.y);
  await until(() => js('!dragging && petPointerId === null && __ptState().overlayDepth === 0'), 'captured pet drag releases all renderer capture state');
  cursor = globalPoint(workspace, 30, 340);
  await until(() => ignored && !overlay.isFocusable(), 'released capture restores blank-area native passthrough');
  if (pointerOnly) {
    assert.equal(workspace.isFocused(), true, 'macOS keeps the keyboard in the workspace through release');
    assert.equal(overlay.isVisible(), true);
    assert.deepEqual(report.nativeFocusEvents.slice(dragFocusStart).filter(event => event.windowId === overlay.id), []);
  }
  workspace.focus();
  await until(() => workspace.isFocused() && !overlay.isFocused(), 'focused work window restores keyboard input after drag release');
  assert.equal(await workspace.webContents.executeJavaScript('fixtureClicks'), 0);
  report.cases.push({ name: 'drag release restores blank-area passthrough and ordinary work-window focus',
    nativeIgnoreMouseEvents: ignored, overlayFocusable: overlay.isFocusable(),
    workspaceFocused: workspace.isFocused(), underlyingButtonClicks: 0 });

  // A mouse gesture can belong to the overlay while the ordinary work window
  // retains keyboard focus. A native move must cancel it even without a native
  // blur event, then acknowledge fresh hit regions for the new coordinate frame.
  state = await js('fixtureState()'); pet = state.pet;
  const unfocusedStart = { x: pet.x + pet.width / 2, y: pet.y + pet.height / 2 };
  const geometryFocusEventStart = report.nativeFocusEvents.length;
  await pointer('mouseMove', unfocusedStart.x, unfocusedStart.y);
  await until(() => !ignored && workspace.isFocused() && !overlay.isFocused(), 'unfocused overlay accepts a pet gesture while the work window owns keyboard focus');
  await pointer('mouseDown', unfocusedStart.x, unfocusedStart.y, true);
  await pointer('mouseMove', unfocusedStart.x + 32, unfocusedStart.y - 20, true);
  const capturing = await js('fixtureState()');
  assert.equal(capturing.pointerCaptured, true);
  assert.equal(capturing.dragging, true);
  assert.equal(capturing.dragMode, true);
  assert.equal(capturing.captureOwners, 1);
  assert.equal(overlay.isFocused(), false, 'the capture began without overlay keyboard focus');
  assert.equal(workspace.isFocused(), true);
  const heldPointerId = capturing.petPointerId;
  const beforeGeometry = await js('soduWorkAPI.getOverlayShape()');
  const beforeMove = overlay.getContentBounds();
  report.geometryCapturePreparation = { renderer: capturing, shape: beforeGeometry,
    overlay: nativeWindowState(overlay), workspace: nativeWindowState(workspace) };
  const stalePoint = { x: capturing.pet.x + capturing.pet.width / 2, y: capturing.pet.y + capturing.pet.height / 2 };
  const contains = (rect, point) => point.x >= rect.x && point.x < rect.x + rect.width &&
    point.y >= rect.y && point.y < rect.y + rect.height;
  overlay.setBounds({ ...beforeMove, x: beforeMove.x + 160, y: beforeMove.y + 120 });
  await until(async () => {
    const current = await js('soduWorkAPI.getOverlayShape()');
    // Blur can acknowledge cancellation before the renderer applies the moved
    // display coordinates. Wait for the old hit target to leave the native shape.
    return current.revision > beforeGeometry.revision && !current.awaitingShape &&
      current.displayRevision > beforeGeometry.displayRevision && current.petPriorityRects.length === 1 &&
      !contains(current.petPriorityRects[0], stalePoint) &&
      await js('!dragging && petPointerId === null && !_dragMode && _overlayPointerCancels.size === 0 && __ptState().overlayDepth === 0');
  }, 'native geometry revision cancels unfocused pointer capture and acknowledges fresh regions');
  assert.equal(await js('pet.hasPointerCapture(' + heldPointerId + ')'), false);
  assert.equal(overlay.isFocused(), false, 'a native geometry change must not give the overlay keyboard focus');
  assert.equal(workspace.isFocused(), true, 'the ordinary work window retains focus during geometry cancellation');
  const afterGeometry = await js('soduWorkAPI.getOverlayShape()');
  const afterCancel = await placement('native geometry cancels an unfocused captured pet gesture and restores work input');
  // placement() owns this single case; append the gesture/native evidence to it.
  assert.equal(afterGeometry.petPriorityRects.length, 1);
  for (const field of ['x', 'y', 'width', 'height']) assert.ok(
    Math.abs(afterGeometry.petPriorityRects[0][field] - afterCancel.pet[field]) <= 1.5,
    'the acknowledged priority uses current pet geometry: ' + field);
  assert.equal(afterGeometry.petPriorityRects.some(rect => contains(rect, stalePoint)), false,
    'the moved coordinate frame does not revive the old priority');
  assert.equal(afterGeometry.requested.some(rect => contains(rect, stalePoint)), false,
    'the captured drag tile is replaced by current ordinary input geometry');
  setCursor(stalePoint.x, stalePoint.y);
  await until(() => ignored && !overlay.isFocusable(), 'stale pet coordinates remain native passthrough after cancellation');
  const releasedLocal = geometry.localPoint(screen, overlay, globalPoint(workspace, 30, 340));
  await pointer('mouseUp', releasedLocal.x, releasedLocal.y);
  workspace.focus();
  await until(() => workspace.isFocused() && !overlay.isFocused() && ignored, 'focused work window remains usable after native geometry cancellation');
  const keyCount = await workspace.webContents.executeJavaScript('fixtureKeys.length');
  const overlayKeyCount = await js('fixtureKeys.length');
  workspace.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'B' });
  workspace.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'B' });
  await until(async () => await workspace.webContents.executeJavaScript('fixtureKeys.length') > keyCount,
    'ordinary work input after capture cancellation');
  assert.equal(await js('fixtureKeys.length'), overlayKeyCount);
  report.cases.at(-1).captureCancellation = { pointerId: heldPointerId,
    revisionBefore: beforeGeometry.revision, revisionAfter: afterGeometry.revision,
    nativeBoundsBefore: beforeMove, nativeBoundsAfter: overlay.getContentBounds(),
    awaitingShape: afterGeometry.awaitingShape, pointerCaptured: false,
    dragging: afterCancel.dragging, dragMode: afterCancel.dragMode, captureOwners: afterCancel.captureOwners,
    overlayFocused: overlay.isFocused(), workspaceFocused: workspace.isFocused(),
    nativeFocusEvents: report.nativeFocusEvents.slice(geometryFocusEventStart),
    injectedInputBoundary: 'The gesture and verification key use Chromium injection; native focus and geometry events are real.' };
  metricsChanged();
  await until(() => {
    const current = overlay.getContentBounds();
    return Math.abs(current.x - beforeMove.x) <= 1 && Math.abs(current.y - beforeMove.y) <= 1;
  }, 'native desktop bounds restored after capture cancellation');
  await until(async () => !(await js('soduWorkAPI.getOverlayShape()')).awaitingShape,
    'restored native geometry acknowledges ordinary regions');

  // Run the dock without the pet so its exact targets must independently win
  // native hit-testing. Every new press waits for the main-process guard first;
  // injecting directly into WebContents without that precondition masks this bug.
  const dockFocusStart = report.nativeFocusEvents.length;
  const dockOrigin = geometry.localPoint(screen, overlay, globalPoint(workspace, 120, 70));
  await js(`cfg.petVisible=false;pet.style.display='none';hidePetBubble();
    cfg.dockVisible=true;cfg.dockX=${dockOrigin.x};cfg.dockY=${dockOrigin.y};_syncSidebar();
    window.fixtureDockActions=0;window.openNoticeEntry=()=>fixtureDockActions++;void 0`);
  workspace.focus();
  await until(() => workspace.isFocused() && !overlay.isFocused(), 'focused work window before consecutive dock drags');
  const dockTargets = () => js(`Array.from(document.querySelectorAll('#edgeDock .ed-grip,#edgeDock .ed-view'),
    el=>({name:el.className,...el.getBoundingClientRect().toJSON()}))`);
  const sameRect = (a, b) => ['x', 'y', 'width', 'height'].every(field => Math.abs(a[field] - b[field]) < 0.1);
  const exactDockPriority = async () => {
    const targets = await dockTargets(), current = await js('soduWorkAPI.getOverlayShape()');
    return targets.length === 5 && current.petPriorityRects?.length === targets.length &&
      targets.every(target => current.petPriorityRects.some(rect => sameRect(rect, target)));
  };
  await until(exactDockPriority, 'the pet-hidden dock publishes only its exact grip and four buttons');
  const consecutiveDrags = [];
  for (const [index, delta] of [[50, 18], [-28, 24], [40, -12]].entries()) {
    const targets = await dockTargets(), grip = targets.find(target => target.name.includes('ed-grip'));
    const start = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
    setCursor(start.x, start.y);
    const actualWorkBounds = workspace.getBounds();
    assert.ok(cursor.x >= actualWorkBounds.x && cursor.x < actualWorkBounds.x + actualWorkBounds.width &&
      cursor.y >= actualWorkBounds.y && cursor.y < actualWorkBounds.y + actualWorkBounds.height,
    'dock press ' + (index + 1) + ' is inside the visible work window');
    await until(() => !ignored && overlay.isFocusable() === !pointerOnly, 'native guard allows dock press ' + (index + 1));
    assert.equal(workspace.isFocused(), true, 'hovering the grip keeps workspace keyboard focus');
    assert.equal(overlay.isFocused(), false);
    await pointer('mouseMove', start.x, start.y);
    const downCount = await js('fixturePointer.filter(event=>event.type==="pointerdown").length');
    await pointer('mouseDown', start.x, start.y, true);
    await until(() => js('_overlayPointerCancels.size === 1'), 'dock press owns pointer capture');
    const captured = await js(`(()=>{const event=fixturePointer.filter(event=>event.type==='pointerdown').at(-1);
      return {event,count:fixturePointer.filter(event=>event.type==='pointerdown').length,
        captured:document.querySelector('#edgeDock .ed-grip').hasPointerCapture(event.pointerId)}})()`);
    assert.equal(captured.count, downCount + 1, 'each native-eligible press reaches the production dock handler');
    assert.ok(captured.event.target.includes('ed-grip'));
    assert.equal(captured.captured, true);
    const end = { x: start.x + delta[0], y: start.y + delta[1] };
    await pointer('mouseMove', end.x, end.y, true);
    await until(() => js('_dragMode && _overlayPointerCancels.size === 1'), 'dock movement retains capture');
    await pointer('mouseUp', end.x, end.y);
    // Four native guard cycles and the renderer's release cleanup must elapse at
    // this same grip position before the next press is eligible to be injected.
    await delay(160);
    await until(async () => !ignored && await js('!_dragMode && _overlayPointerCancels.size === 0 && __ptState().overlayDepth === 0'),
      'released dock remains native-interactive for consecutive press ' + (index + 2));
    await until(exactDockPriority, 'released dock priority follows its current exact controls');
    const after = await js('fixtureState()'), afterGrip = (await dockTargets()).find(target => target.name.includes('ed-grip'));
    assert.ok(Math.abs(afterGrip.x - grip.x - delta[0]) <= 1 && Math.abs(afterGrip.y - grip.y - delta[1]) <= 1,
      'each consecutive drag moves the dock by the requested amount');
    assert.ok(contains(afterGrip, end), 'the released cursor remains at the current grip');
    assert.equal(workspace.isFocused(), true, 'dock drag release keeps workspace keyboard focus');
    assert.equal(overlay.isFocused(), false);
    consecutiveDrags.push({ attempt: index + 1, before: grip, after: afterGrip,
      downEvent: captured.event, nativeIgnoreMouseEventsAfterRelease: ignored,
      dragMode: after.dragMode, captureOwners: after.captureOwners, guardWaitMs: 160 });
  }
  report.cases.push({ name: 'a pet-hidden dock supports three consecutive captured drags over the focused workspace',
    attempts: consecutiveDrags, workspaceFocused: workspace.isFocused(), overlayFocused: overlay.isFocused(),
    petPriorityRects: (await js('soduWorkAPI.getOverlayShape()')).petPriorityRects });

  // Check a real rail button after the intentional post-drag click suppression
  // expires. Pointer injection still follows a successful native guard decision.
  await delay(400);
  const noticeButton = (await dockTargets()).find(target => target.name.includes('ed-notice'));
  const noticePoint = { x: noticeButton.x + noticeButton.width / 2, y: noticeButton.y + noticeButton.height / 2 };
  setCursor(noticePoint.x, noticePoint.y);
  await until(() => !ignored, 'native guard permits a dock navigation button above the work window');
  await pointer('mouseMove', noticePoint.x, noticePoint.y);
  await pointer('mouseDown', noticePoint.x, noticePoint.y, true);
  await pointer('mouseUp', noticePoint.x, noticePoint.y);
  await until(() => js('fixtureDockActions === 1 && _overlayPointerCancels.size === 0'), 'dock button action and capture cleanup');
  assert.equal(workspace.isFocused(), true);
  assert.equal(overlay.isFocused(), false);
  report.cases.push({ name: 'a dock navigation button receives one action over the focused workspace without taking keyboard focus',
    actionCount: await js('fixtureDockActions'), nativeIgnoreMouseEvents: ignored });

  const targetsAfterDrag = await dockTargets(), buttonsAfterDrag = targetsAfterDrag.filter(target => target.name.includes('ed-view'));
  const dockAfterDrag = (await js('fixtureState()')).dock;
  assert.ok(buttonsAfterDrag[1].y - buttonsAfterDrag[0].bottom >= 2, 'the fixture exercises a real gap between dock buttons');
  const passivePoints = [
    { name: 'gap between rail buttons', x: dockAfterDrag.x + dockAfterDrag.width / 2,
      y: buttonsAfterDrag[0].bottom + 1 },
    { name: 'three pixels beside the rail', x: dockAfterDrag.right + 3,
      y: targetsAfterDrag[0].y + targetsAfterDrag[0].height / 2 },
  ];
  for (const point of passivePoints) {
    const currentPriority = (await js('soduWorkAPI.getOverlayShape()')).petPriorityRects;
    assert.equal(currentPriority.some(rect => contains(rect, point)), false, point.name + ' has no priority padding');
    setCursor(point.x, point.y);
    await until(() => ignored && !overlay.isFocusable(), point.name + ' passes through the native overlay');
    const workPoint = geometry.localPoint(screen, workspace, cursor);
    const clicks = await workspace.webContents.executeJavaScript('fixtureWorkClicks.length');
    const overlayEvents = await js('fixturePointer.length');
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) workspace.webContents.sendInputEvent({ type,
      x: Math.round(workPoint.x), y: Math.round(workPoint.y), button: 'left', clickCount: 1,
      modifiers: type === 'mouseDown' ? ['leftButtonDown'] : [] });
    await until(async () => await workspace.webContents.executeJavaScript('fixtureWorkClicks.length') === clicks + 1,
      point.name + ' leaves the underlying work surface usable');
    assert.equal(await js('fixturePointer.length'), overlayEvents);
    assert.equal(workspace.isFocused(), true);
    assert.equal(overlay.isFocused(), false);
    report.cases.push({ name: point.name + ' preserves native passthrough and workspace click handling',
      point, nativeIgnoreMouseEvents: ignored, overlayFocusable: overlay.isFocusable(),
      injectedPointerBoundary: 'Native ignore/focus state is verified before explicit injection into workspace WebContents; physical OS click routing is not asserted.' });
  }
  assert.equal(report.nativeFocusEvents.slice(dockFocusStart).some(event =>
    event.event === 'browser-window-focus' && event.windowId === overlay.id), false,
  'idle dock targets and injected gestures never activate the overlay');
  await js("cfg.dockVisible=false;_syncSidebar();cfg.petVisible=true;pet.style.display='';restorePetPos();requestOverlayShapeSync(0,true)");
  await until(() => controller.noticeAvailable, 'pet restored after consecutive dock regression');

  controller.setWorkspaceMaximized(true);
  await until(() => js("document.documentElement.hasAttribute('data-dock-covered')"), 'dock yields on maximize');
  assert.equal(overlay.isVisible(), true);
  assert.equal(overlay.isAlwaysOnTop(), true);
  assert.equal(await js('pet.getBoundingClientRect().width > 0'), true);
  controller.setWorkWindowFocused(false);
  await js('soduWorkAPI.setAlwaysOnTop(false)');
  assert.equal(overlay.isVisible(), true);
  assert.equal(overlay.isFocused(), false);
  controller.setWorkspaceMaximized(false);
  await until(() => js("!document.documentElement.hasAttribute('data-dock-covered')"), 'dock returns on restore');
  await until(() => overlay.isVisible(), 'ordinary workspace policy restores overlay');
  assert.equal(overlay.isAlwaysOnTop(), true);
  report.cases.push({ name: 'the pet stays topmost without focus on workspace maximize, focus loss and restore' });
  assert.deepEqual(report.blockedNetworkRequests, []);
  assert.deepEqual(await js('fixtureErrors'), []);
  report.ok = true;
}).then(() => finish(), error => finish(error));
