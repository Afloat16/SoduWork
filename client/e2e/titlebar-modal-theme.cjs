'use strict';
// Real Chromium backdrops and production preload/titlebar IPC. History and
// directory access use isolated fixtures; no Hub, model or user profile is used.
const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const client = path.resolve(__dirname, '..'), output = process.argv[2];
if (!output || !path.isAbsolute(output)) throw Error('Absolute evidence path required');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-titlebar-modal-'));
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(temp, 'profile'));
app.disableHardwareAcceleration();
const report = { ok: false, platform: process.platform, boundary: `${process.platform} Electron, production project dialog/CSS and real native titlebar API; rendered backdrop pixels are compared with the colors sent to the native caption API.`, cases: [], colors: [], errors: [] };
const themes = [];
const mac = process.platform === 'darwin';
let win;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = code => win.webContents.executeJavaScript(code, true);
async function until(check, label, attempts = 120) {
  for (let i = 0; i < attempts; i++) { if (await check()) return; await delay(25); }
  throw Error('Timed out: ' + label);
}
async function click(selector) {
  const point = await js(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)}), r = el.getBoundingClientRect();
    const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
    if (!el.contains(document.elementFromPoint(x, y))) throw Error('Occluded control');
    return { x, y };
  })()`);
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  await delay(60);
}
async function matchesBar(label, expectedMacColor, retries = 15) {
  await delay(80);
  const point = await js(`(() => {const r = document.querySelector('.window-menu').getBoundingClientRect();
    return {x: r.left + r.width - 20, y: r.top + 10, width: innerWidth};})()`);
  const image = await win.webContents.capturePage(), size = image.getSize();
  const scale = size.width / point.width, x = Math.floor(point.x * scale), y = Math.floor(point.y * scale);
  const bitmap = image.toBitmap(), at = (y * size.width + x) * 4;
  const pixel = [bitmap[at + 2], bitmap[at + 1], bitmap[at]];
  if (mac) {
    // Compare the rendered strip beside the traffic lights with the far end of the bar.
    const start = (y * size.width + Math.floor(84 * scale)) * 4;
    const left = [bitmap[start + 2], bitmap[start + 1], bitmap[start]];
    // The macOS compositor can still return the previous Flow frame after
    // the DOM has switched to Minimal. Sample both edges from the same frame.
    if (expectedMacColor && retries > 0) {
      const target = Buffer.from(expectedMacColor.slice(1), 'hex');
      if (left.some((v, i) => v !== pixel[i] || Math.abs(v - target[i]) > 2)) {
        return matchesBar(label, expectedMacColor, retries - 1);
      }
    }
    assert.deepEqual(left, pixel, label + ' caption edges');
    const color = '#' + Buffer.from(pixel).toString('hex');
    report.colors.push({ label, color, pixel });
    return color;
  }
  const color = themes.at(-1).color, rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  report.colors.push({ label, color, pixel });
  assert.ok(rgb.every((value, i) => Math.abs(value - pixel[i]) <= 2), JSON.stringify(report.colors.at(-1)));
  assert.equal(themes.at(-1).height, 34);
  return color;
}
// Captured macOS colors can differ by a channel step after color conversion.
function assertColor(actual, expected, label, tolerance = mac ? 2 : 0) {
  if (!tolerance) return assert.equal(actual, expected, label);
  const rgb = hex => Buffer.from(hex.slice(1), 'hex');
  assert.ok(rgb(expected).every((v,i) => Math.abs(rgb(actual)[i]-v) <= tolerance), label + ': ' + actual + ' vs ' + expected);
}
function luminance(rgb) {
  const [r, g, b] = rgb.map(value => value / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}
async function verifyMenuContrast(sample) {
  const ink = await js("getComputedStyle(document.querySelector('#windowMenu-file')).color");
  const fg = luminance(ink.match(/\d+/g).map(Number)), bg = luminance(sample.pixel);
  sample.contrast = (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05);
  assert.ok(sample.contrast >= 4.5, sample.label + ' menu contrast: ' + sample.contrast);
}
async function verifyPalettes() {
  const initial = await matchesBar('before selecting a palette');
  for (const theme of ['vivid', 'ruby', 'azure']) {
    await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)};void 0;`);
    await matchesBar(theme + ' workspace titlebar');
    const sample = report.colors.at(-1);
    // This fixture keeps the flat material while switching palettes.
    const token = theme === 'azure' ? '--accent-hover' : '--accent';
    const expected = await js(`getComputedStyle(document.querySelector('.window-menu')).getPropertyValue(${JSON.stringify(token)}).trim()`);
    assertColor(sample.color, expected.toLowerCase(), theme + ' titlebar color');
    if (!mac) await verifyMenuContrast(sample);
  }
  await js('delete document.documentElement.dataset.theme;void 0;');
  assert.equal(await matchesBar('palette cleared'), initial);
}
async function shot(name) {
  fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
}
async function verifyGlassMotion() {
  const devtools = win.webContents.debugger;
  if (!devtools.isAttached()) devtools.attach('1.3');
  const motion = value => devtools.sendCommand('Emulation.setEmulatedMedia', {
    features: value ? [{ name: 'prefers-reduced-motion', value }] : []
  });
  async function verifyStill() {
    await motion('reduce');
    await until(() => js(`!document.documentElement.hasAttribute('data-flow-running') &&
      document.querySelector('.window-menu').getAnimations({subtree:true}).length === 0`), 'still titlebar');
    assert.ok(await js(`document.querySelector('.wm-flow').checkVisibility()`));
  }
  // Sample the actual strip at fixed times. A slow pan can have a running
  // animation but produce almost identical frames during the first second.
  async function frame(ms) {
    const names = await js(`(async () => {
      const animations = document.querySelector('.window-menu').getAnimations({subtree:true});
      for (const a of animations) { a.pause(); a.currentTime = ${ms}; }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return animations.map(a => a.animationName);
    })()`);
    for (const name of ['wm-float','wm-glide']) assert.ok(names.includes(name), name);
    return (await win.webContents.capturePage({x:300,y:0,width:600,height:34})).toBitmap();
  }
  try {
    // Exercise the transition even on hosts that allow motion by default.
    await verifyStill();
    await motion('no-preference');
    // DevTools can return before SkinFlow receives the media query change.
    await until(() => js("document.documentElement.hasAttribute('data-flow-running')"), 'titlebar resumes motion');
    const start = await frame(0), later = await frame(1000);
    assert.equal(start.length, later.length);
    let changed = 0;
    for (let i = 0; i < start.length; i += 4) {
      if (Math.abs(start[i+2] - later[i+2]) >= 10) changed++;
    }
    assert.ok(changed > start.length / 4 * .05, 'visible glass motion in the first second');
    await verifyStill();
  } finally {
    await motion('');
  }
  report.cases.push('Glass reflections move visibly in the first second and settle under reduced motion.');
}
async function verifyFlowLaunch() {
  const tools = win.webContents.debugger;
  if (!tools.isAttached()) tools.attach('1.3');
  await tools.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await tools.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
  });
  const guide = "!!document.querySelector('.skin-flow-guide:not([hidden])')";
  const openPlugins = async () => {
    await js("document.querySelector('[data-rail-view=skills]').click()");
    await until(() => js("document.documentElement.dataset.workspaceView === 'skills'"), 'open plugins');
    assert.equal(await js("!!document.querySelector('.skin-flow-guide')"), false, 'no guide over plugins');
    assert.equal(await js("document.documentElement.hasAttribute('data-flow-visible')"), false);
    assert.equal(await js("JSON.parse(localStorage.getItem('soduwork_work_cfg_v5')).visualStyle"), 'minimal');
  };
  const marker = "localStorage.getItem('soduwork.skin-flow.v2:' + JSON.stringify(['fixture', 'launch']))";
  async function launch(previewFlow, limited, setup = '') {
    // Same-URL navigation can briefly keep the previous document alive. Send
    // the preview state only after the new document has installed its listener.
    const prior = await js('performance.timeOrigin');
    await win.loadFile(path.join(client, 'desk.html'), { query: { panel: 'workspace' } });
    await until(() => js(`performance.timeOrigin !== ${prior} && document.readyState === 'complete'`), 'new workspace document');
    win.webContents.send('workspace-motion-state', { active: true, limited, previewFlow });
    await js(`SoduWorkAPI.hubBase=()=> 'fixture'; ${setup}
      dispatchEvent(new CustomEvent('soduwork-device-auth',{detail:{state:'active',user:{id:'launch'}}}));`);
  }
  await launch(true, false, "cfg.visualStyle='minimal'; cfg._lastSkinId='jade-orb';");
  await until(() => js(guide), 'forced preview with explicit style', 300);
  assert.equal(await js('document.documentElement.dataset.flowSkin'), 'jade-orb');
  assert.equal(await js(marker), null, 'preview does not consume the first look');
  assert.equal(await js('cfg.visualStyle'), 'minimal');
  await js(`const appearanceButton = document.querySelector('.skin-flow-guide button[aria-label] svg').parentElement;
    appearanceButton.focus(); appearanceButton.click();`);
  await until(() => js("document.documentElement.dataset.workspaceView === 'skin'"), 'guide opens appearance');
  assert.equal(await js(guide), false);
  assert.equal(await js('cfg.visualStyle'), 'minimal');
  await launch(false, true);
  await until(() => js("!!document.querySelector('.skin-flow-guide[hidden]')"), 'first look starts');
  win.webContents.send('workspace-motion-state', { active: false, limited: true });
  await until(() => js("!document.querySelector('.skin-flow-guide')"), 'background interrupts guide');
  assert.equal(await js(marker), null);
  win.webContents.send('workspace-motion-state', { active: true, limited: true });
  await until(() => js(guide), 'static first look with limited GPU', 300);
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-running')"), false);
  assert.equal(await js(marker), '1');
  win.webContents.send('workspace-motion-state', { active:false, limited:false });
  await until(() => js("document.documentElement.hasAttribute('data-flow-paused')"), 'workspace paused');
  win.webContents.send('workspace-motion-state', { active:true, limited:false });
  await until(() => js("!document.documentElement.hasAttribute('data-flow-paused')"), 'workspace resumed');
  assert.equal(await js(guide), true, 'prompt survives focus changes');
  await openPlugins();
  await js('sessionStorage.removeItem("soduwork.skin-flow.previewed")'); // Fresh source launch.
  await launch(true, false, "cfg._lastSkinId='bear-vivid'; cfg.visualStyle='minimal'; saveCfg();");
  await until(() => js(guide), 'forced preview after normal first look', 300);
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-running')"), true);
  await openPlugins();
  assert.equal(await js('document.documentElement.dataset.flowSkin'), undefined);
  await js("document.querySelector('[data-rail-view=create]').click()");
  await delay(1200);
  assert.equal(await js("!!document.querySelector('.skin-flow-guide')"), false, 'no replay on return');
  const reset = "localStorage.removeItem('soduwork.skin-flow.v2:' + JSON.stringify(['fixture','launch']));";
  await launch(false, false, reset + "cfg.visualStyle='minimal'; saveCfg();");
  await until(() => js("!!document.querySelector('.skin-flow-guide[hidden]')"), 'ribbon before prompt');
  await openPlugins();
  assert.equal(await js(marker), '1', 'leaving before the prompt completes the guide');
  await launch(false, false, "cfg.visualStyle='flow'; saveCfg();");
  await js("document.querySelector('[data-rail-view=skills]').click()");
  await until(() => js("document.documentElement.dataset.workspaceView === 'skills'"), 'quick return to plugins');
  await delay(1100);
  assert.equal(await js('cfg.visualStyle'), 'flow', 'quick navigation preserves a previously saved Flow choice');
  assert.equal(await js("JSON.parse(localStorage.getItem('soduwork_work_cfg_v5')).visualStyle"), 'flow');
  assert.equal(await js("!!document.querySelector('.skin-flow-guide')"), false);
  await launch(false, false, reset + `
    localStorage.setItem('soduwork.skin-flow.v1:' + JSON.stringify(['fixture','launch']), '1');
    cfg._lastSkinId='jade-orb'; cfg.visualStyle='minimal'; cfg.titlebarMotion=false; saveCfg();`);
  await until(() => js(guide), 'existing skin gets its own guide after upgrade', 300);
  assert.equal(await js('document.documentElement.dataset.flowSkin'), 'jade-orb');
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-running')"), true);
  assert.equal(await js('cfg.visualStyle'), 'minimal');
  await launch(false, false);
  await delay(1500);
  assert.equal(await js("!!document.querySelector('.skin-flow-guide')"), false);
  assert.equal(await js('document.documentElement.dataset.flowSkin'), undefined);
  assert.equal(await js('cfg.titlebarMotion'), false);
  await launch(false, false, reset + "cfg._lastSkinId='removed-skin';");
  await until(() => js(guide), 'unavailable skin gets default guide', 300);
  assert.equal(await js('document.documentElement.dataset.flowSkin'), 'soduwork-logo');
  await js("document.querySelector('.skin-flow-guide button[aria-label]').click()");
  await until(() => js("document.documentElement.dataset.workspaceView === 'skin'"), 'appearance retains flow');
  assert.equal(await js('cfg.visualStyle'), 'minimal');
  await js("const motion=document.getElementById('titlebarMotion'); motion.checked=true; motion.dispatchEvent(new Event('change',{bubbles:true}))");
  assert.equal(await js('cfg.titlebarMotion'), true, 're-enable motion for the animation checks');
  await tools.sendCommand('Emulation.setEmulatedMedia', { features: [] });
  report.cases.push('Navigation to plugins closes the prompt and restores Minimal. Focus changes leave the prompt open.');
  report.cases.push('Source preview is independent of first use, limited graphics display static art, and the guide follows the restored skin or falls back to SoduWork.');
}

async function verifyFlowRelogin() {
  const device = { ok: true, stored: true, clientId: 'theme-device' };
  const account = { ...device, session: 'synthetic-session', expiresIn: 600, user: { id: 'theme-user' } };
  let signedIn = false, preview = true;
  ipcMain.handle('hub-connection-info', () => ({ hub: 'https://theme.invalid', editable: true }));
  ipcMain.handle('device-auth-bootstrap', () => signedIn ? account : { ...device, activationRequired: true });
  ipcMain.handle('device-account-action', () => { signedIn = true; return account; });
  ipcMain.handle('device-auth-logout', () => { signedIn = false; return { ok: true }; });
  ipcMain.handle('runner-configure', () => ({ ok: true }));
  const motion = active => win.webContents.send('workspace-motion-state', {
    active, limited: false, previewFlow: preview, previewOnboarding: preview
  });
  win.webContents.on('did-finish-load', () => motion(true));
  async function navigate(action) {
    const prior = await js('performance.timeOrigin');
    const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    await js(action);
    await loaded;
    await until(() => js(`performance.timeOrigin !== ${prior} && document.readyState === 'complete'`), 'new account document');
  }
  async function login() {
    await until(() => js("SoduWorkAPI.clientAuthSnapshot().state === 'pending'"), 'sign-in form');
    await navigate("void SoduWorkAPI.clientAccountAction('emailCode', {email:'theme@example.test'})");
    await until(() => js("SoduWorkAPI.clientAuthSnapshot().state === 'active'"), 'authenticated workspace');
  }
  await js('sessionStorage.removeItem("soduwork.skin-flow.previewed")');
  await win.loadFile(path.join(client, 'desk.html'), { query: { panel: 'workspace' } });
  await login();
  const wizard = "!!document.querySelector('#soduworkFirstRun[open]')";
  await until(() => js(wizard), 'first signed-in onboarding preview');
  // The native window is shown inactive. Establish foreground state in the
  // authenticated document before testing the handoff between both guides.
  const tools = win.webContents.debugger;
  await tools.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await until(() => js('document.hasFocus() && !document.hidden'), 'foreground after sign-in');
  motion(true);
  await delay(1100);
  assert.equal(await js("!!document.querySelector('.skin-flow-guide')"), false);
  assert.equal(await js('sessionStorage.getItem("soduwork.skin-flow.previewed")'), null,
    'the pre-login document and onboarding must not consume the Flow preview');
  await js("document.querySelector('#soduworkFirstRun .sw-intro-top .sw-intro-quiet').click()");
  await until(() => js(`!(${wizard})`), 'onboarding dismissed');
  try {
    await until(() => js("!!document.querySelector('.skin-flow-guide')"), 'first signed-in preview');
  } catch (error) {
    const state = await js(`({
      focused: document.hasFocus(), hidden: document.hidden, view: document.documentElement.dataset.workspaceView,
      paused: document.documentElement.hasAttribute('data-flow-paused'),
      reserved: !!sessionStorage.getItem('soduwork.skin-flow.previewed'),
      dialogs: Array.from(document.querySelectorAll('dialog[open]'), dialog => dialog.id)
    })`);
    throw Error(error.message + ' ' + JSON.stringify(state));
  }
  assert.ok(await js('sessionStorage.getItem("soduwork.skin-flow.previewed")'),
    'the authenticated document consumes the preview when it starts');
  await js(`WorkspaceHost.open('skin');renderSkinGrid();
    document.querySelector('.skin-card[data-id="jade-orb"]').click();
    document.querySelector('#visualStyleSeg [data-style=minimal]').click();`);
  assert.deepEqual(await js('[currentSkinId(),currentVisualStyle()]'), ['jade-orb','minimal']);
  // Observe both navigations from their first paint. A final-state check alone
  // misses a temporary switch to Flow.
  await tools.sendCommand('Page.enable');
  await tools.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: `
    new MutationObserver(records => {
      for (const record of records) {
        if (record.target !== document.documentElement) continue;
        const name = record.attributeName;
        if (name !== 'data-theme' || (record.oldValue && record.oldValue !== 'jade') ||
            document.documentElement.dataset.theme !== 'jade') {
          sessionStorage.setItem('fixture.themeFlash', name);
        }
      }
    }).observe(document, {subtree:true, attributes:true, attributeOldValue:true, attributeFilter:[
      'data-theme','data-flow-intro','data-flow-visible','data-flow-skin']});` });
  for (const enabled of [true, false]) {
    preview = enabled;
    await navigate("void ClientAuth.logout();document.querySelector('[data-ac-confirm]').click()");
    await login();
    motion(false);
    motion(true);
    await delay(1600);
    assert.equal(await js(wizard), false);
    assert.equal(await js("sessionStorage.getItem('fixture.themeFlash')"), null, 'no flash on relogin');
    assert.deepEqual(await js(`[document.documentElement.dataset.theme, currentVisualStyle(),
      document.documentElement.hasAttribute('data-flow-visible'), !!document.querySelector('.skin-flow-guide')]`),
      ['jade', 'minimal', false, false]);
  }
  report.cases.push('Jade Minimal survives logout, login reload and focus changes with and without source preview.');
}

async function verifySkinPicker() {
  await verifyFlowLaunch();
  await win.loadFile(path.join(client, 'desk.html'), { query: { panel:'workspace', view:'skin' } });
  await js(`dispatchEvent(new CustomEvent('soduwork-device-auth', {detail:{state:'active',user:{id:'fixture',displayName:'Fixture'}}}));
    WorkspaceHost.open('skin');renderSkinGrid();void 0;`);
  await until(() => js(`document.querySelector('.skin-card.active')?.checkVisibility() &&
    document.documentElement.dataset.windowTitlebar === ${JSON.stringify(mac ? 'hidden-inset' : 'overlay')}`), 'appearance and titlebar ready');
  const skins = await js('SkinRegistry.getSelectableSkins().map(({id,character,palette,material}) => ({id,character,palette,material}))');
  const flowColors = {
    'soduwork-logo':'#ffffff',
    'bear-vivid':'#e1edfd', 'box-biz':'#fef4f7', 'diamond-ice':'#deeefd',
    'bear-ruby':'#fbe9e4',
    'jade-orb':'#e4f2ea', 'soduwork-signature':'#dfebfd'
  };
  const minimalColors = {
    ...flowColors, 'bear-vivid':'#daf1fd', 'diamond-ice':'#eee8fc', 'soduwork-signature':'#edf4fe'
  };
  assert.deepEqual(skins.map(s => s.id).sort(), Object.keys(flowColors).sort());
  function selectSkin(id) {
    const selector = '.skin-card[data-id="' + id + '"]';
    return js('document.querySelector(' + JSON.stringify(selector) + ').click()');
  }
  await js("document.querySelector('#visualStyleSeg [data-style=minimal]').click()");
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-skin')"), false);
  // Native dragging intercepts input before DOM hit testing, even at opacity zero.
  async function checkDragRegion() {
    const regions = await js(`(() => {
      const bar = document.querySelector('.window-menu'), layer = bar.querySelector('.wm-flow');
      return [getComputedStyle(bar), getComputedStyle(layer), getComputedStyle(layer.querySelector('i')),
        getComputedStyle(layer, '::before'), getComputedStyle(layer, '::after')].map(style => style.webkitAppRegion);
    })()`);
    assert.deepEqual(regions, ['drag', 'none', 'none', 'none', 'none'], 'only the title bar drags above the chat button');
  }
  await checkDragRegion();
  for (const { id } of [...skins, skins[0]]) {
    await selectSkin(id);
    const color = await matchesBar(id + ' minimal', minimalColors[id]);
    assertColor(color, minimalColors[id], id + ' minimal caption');
    if (!mac) {
      await verifyMenuContrast(report.colors.at(-1));
      const menu = await win.webContents.capturePage({ x:0, y:0, width:360, height:34 });
      fs.writeFileSync(path.join(output, id + '-minimal.png'), menu.toPNG());
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode:'F10' });
      await until(() => js("!!document.querySelector('#windowMenu-file:focus-visible')"), id + ' keyboard menu focus');
      assert.notEqual(await js("getComputedStyle(document.activeElement).outlineStyle"), 'none');
      await js("document.activeElement.blur()");
    }
  }
  await js("document.querySelector('#visualStyleSeg [data-style=flow]').click()");
  for (const skin of [...skins, skins[0]]) {
    await selectSkin(skin.id);
    const state = await js(`(() => {
      const menu = document.querySelector('.window-menu'), rect = menu.getBoundingClientRect();
      const {character,theme,skin} = document.documentElement.dataset;
      return {character,theme,skin,active:document.querySelector('.skin-card.active').dataset.id,
        saved:cfg._lastSkinId, width:innerWidth, left:rect.left, barWidth:rect.width,
        ink:getComputedStyle(menu).color, font:parseFloat(getComputedStyle(menu.querySelector('nav button')).fontSize)};
    })()`);
    assert.deepEqual([state.active,state.saved,state.character,state.theme,state.skin],
      [skin.id,skin.id,skin.character,skin.palette,skin.material]);
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    // The native compositor may still hold the previous frame after a renderer paint.
    await delay(180);
    const image = await win.webContents.capturePage(), size = image.getSize(), bitmap = image.toBitmap();
    const scale = size.width / state.width;
    const viewportPixel = (x, y) => {
      const offset = (Math.floor(y * scale) * size.width + Math.floor(x * scale)) * 4;
      return '#' + Buffer.from([bitmap[offset+2], bitmap[offset+1], bitmap[offset]]).toString('hex');
    };
    const pixel = (fraction, y) => viewportPixel(state.left + state.barWidth * fraction, y);
    const samples = [.24,.4,.52,.87].map(fraction => pixel(fraction, 24));
    const edge = viewportPixel(state.width - 2, 24);
    // Compositing the artwork fade can round color channels by 1–2 levels.
    assertColor(edge, flowColors[skin.id], skin.id + ' native edge', 2);
    const wave = await js(`(() => {
      const layer = document.querySelector('.wm-flow');
      const art = getComputedStyle(layer,'::before'), detail = getComputedStyle(layer,'::after');
      const {left,right} = layer.getBoundingClientRect();
      return { left,right,background:art.backgroundImage, animation:art.animationName,
        pointerEvents:getComputedStyle(layer).pointerEvents, detail:detail.backgroundImage,
        reduced:matchMedia('(prefers-reduced-motion:reduce)').matches };
    })() `);
    assert.equal(wave.pointerEvents, 'none');
    assert.deepEqual([wave.left,wave.right], [0,state.width], skin.id + ' spans the viewport');
    await checkDragRegion();
    assert.equal(wave.detail.includes('bear-vivid-pet.png'), skin.id === 'bear-vivid');
    assert.ok(wave.background.includes(skin.id + '.webp'), skin.id + ' artwork');
    assert.equal(wave.animation, wave.reduced ? 'none' : 'wm-glide');
    assert.ok(new Set([...samples, pixel(.64, 3)]).size > 2, skin.id + ' material');
    assert.ok([.32,.43,.61,.82].some(x => pixel(x,3) !== pixel(x,26)), skin.id + ' vertical relief');
    {
      const fullSurface = await js(`(() => {
        const bar = document.querySelector('.window-menu'), layer = getComputedStyle(bar,'::before');
        return Math.abs(parseFloat(layer.width)-bar.getBoundingClientRect().width)<1 &&
          layer.clipPath==='none' && layer.borderRadius==='0px' && layer.pointerEvents==='none';
      })()`);
      assert.ok(fullSurface, skin.id + ' material covers the menu without a separate ornament');
    }
    if (!mac) {
      assert.equal(themes.at(-1).color, '#00000000', skin.id + ' native caption reveals artwork');
      assertColor(viewportPixel(state.width - 2, 1),
        flowColors[skin.id], skin.id + ' background behind the native controls', 2);
    }
    const ink = luminance(state.ink.match(/\d+/g).map(Number));
    for (const hex of samples) {
      const bg = luminance([...Buffer.from(hex.slice(1),'hex')]);
      assert.ok((Math.max(bg,ink)+.05)/(Math.min(bg,ink)+.05) >= 4.5, skin.id + ' contrast');
    }
    fs.writeFileSync(path.join(output, skin.id + '.png'), image.crop({x:0,y:0,width:size.width,height:Math.round(74*scale)}).toPNG());
    report.colors.push({label:skin.id,samples,edge});
    if (skin.id === 'bear-vivid') await verifyGlassMotion();
  }
  if (!mac) {
    await js(`applyFontScale('large');
      SoduWorkI18n.setLocale('ja-JP');void 0`);
    // At 175% Windows scaling the offscreen frame can round 360 DIPs up to
    // 362 CSS pixels. Keep the fixture inside the same compact breakpoint.
    win.setContentSize(358, 760);
    await until(() => js('innerWidth <= 361'), 'compact window');
    assert.equal(await js("document.querySelector('.wm-flow').getBoundingClientRect().width === innerWidth"), true);
    await js("document.querySelector('#visualStyleSeg [data-style=minimal]').click()");
    await until(() => Promise.resolve(themes.at(-1).color === minimalColors[skins[0].id]), 'minimal restores opaque caption');
    assert.ok(await js(`document.querySelector('[data-window-menu="help"]').getBoundingClientRect().right <=
      document.querySelector('.window-menu').getBoundingClientRect().right`), 'enlarged menus fit before caption buttons');
  }
  await verifyFlowRelogin();
  assert.deepEqual(report.errors, []);
}
// Allow for the real guide timers and the sign-in and sign-out reloads.
const deadline = setTimeout(() => { console.error('Titlebar modal verification timed out'); app.exit(1); }, 90000);
app.whenReady().then(async () => {
  ipcMain.handle('pi-session-history', require('./fixtures/history-ipc.cjs').create(() => ({ ok: true, chats: [] })));
  ipcMain.handle('recent-workspace-get', () => ({ ok: true, dir: '' }));
  ipcMain.handle('work-preview-reset-embedded', () => ({ ok: true }));
  ipcMain.handle('work-preview-hide', () => ({ ok: true }));
  ipcMain.handle('work-preview-destroy', () => ({ ok: true }));
  ipcMain.handle('app-info', () => ({ version: 'fixture', website: '', releaseHistory: [] }));
  const fixture = path.join(__dirname, 'fixtures/sidebar-projects.html');
  const html = fs.readFileSync(fixture, 'utf8').replace('<head>', '<head><base href="' + pathToFileURL(path.dirname(fixture) + path.sep).href + '">')
    .replace('</head>', '<link rel="stylesheet" href="../../components/workspace/window-menu.css">' +
      '<link rel="stylesheet" href="../../components/panels/library-preview-pane.css"></head>')
    .replace('</body>', '<script src="../../components/workspace/window-menu.js"></script></body>');
  fs.writeFileSync(path.join(temp, 'desk.html'), html);
  const titlebar = require('../main/workspace-titlebar.cjs').create({
    app: { getAppPath: () => temp }, getRendererRoot: () => client, ipcMain, BrowserWindow, Menu,
  });
  const options = titlebar.windowOptions(client, 'workspace');
  win = new BrowserWindow({ width: 1200, height: 850, show: false, ...options,
    webPreferences: { preload: path.join(client, 'preload.js'), offscreen: !mac, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false } });
  titlebar.attach(win, options);
  if (!mac) {
    const nativeTheme = win.setTitleBarOverlay.bind(win);
    win.setTitleBarOverlay = value => { themes.push(value); return nativeTheme(value); };
  }
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_request, callback) => callback({ cancel: true }));
  win.webContents.on('console-message', event => { if (event.level === 'error') report.errors.push(event.message); });
  await win.loadFile(path.join(temp, 'desk.html'));
  if (mac) {
    win.showInactive();
    await until(() => js('document.documentElement.dataset.windowTitlebar === "hidden-inset"'), 'macOS titlebar');
    assert.equal(await js('document.querySelector(".window-menu nav").hidden'), true);
    await verifyPalettes();
    assert.deepEqual(await js('errors'), []); assert.deepEqual(report.errors, []);
    await verifySkinPicker();
    report.boundary = 'macOS hiddenInset window with native menus; compares rendered backgrounds beside the traffic lights and at the far end of the titlebar.';
    report.ok = true;
    return;
  }
  await until(() => Promise.resolve(themes.length > 0), 'native titlebar initialized');
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const initial = await matchesBar('initial');
  await click('#wsProjectAdd');
  await until(() => js('!!document.querySelector(".ws-project-dialog:modal")'), 'project dialog');
  await until(() => Promise.resolve(themes.at(-1).color !== initial), 'project backdrop synchronized');
  await matchesBar('create project'); await shot('project-modal');
  win.webContents.insertText('遮罩回归项目');
  await click('.ws-project-save');
  await until(() => Promise.resolve(themes.at(-1).color === initial), 'saved dialog restores titlebar');
  await click('.ws-project-edit');
  await until(() => Promise.resolve(themes.at(-1).color !== initial), 'edit project backdrop synchronized');
  await matchesBar('edit project');
  assert.equal(await js('document.querySelector("#wsProjectName").value'), '遮罩回归项目');
  await click('.ws-project-dialog-close');
  await until(() => Promise.resolve(themes.at(-1).color === initial), 'close restores titlebar');
  report.cases.push('Real pointer input opens create/edit project dialogs; their rendered backdrop matches native caption colors, and save/close restores the original theme.');

  await click('#wsProjectAdd');
  await js(`document.documentElement.style.setProperty('--ws-side','#17191f');
    document.documentElement.style.setProperty('--ink','#eef0f4');
    document.documentElement.style.setProperty('--ink-3','#dadde4');void 0;`);
  await matchesBar('theme change during modal'); await shot('project-modal-dark');
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
  await until(() => Promise.resolve(themes.at(-1).color === '#17191f'), 'Escape restores current theme');
  await matchesBar('dark theme restored');
  await js(`for (const key of ['--ws-side','--ink','--ink-3']) document.documentElement.style.removeProperty(key);void 0;`);
  await until(() => Promise.resolve(themes.at(-1).color === initial), 'original skin restored');
  report.cases.push('Theme changes while a modal is open update the composition; Escape restores the new theme and normal keyboard close behavior.');

  await js(`window.extraDialog = document.createElement('dialog');
    extraDialog.textContent = 'Nested modal';extraDialog.style='padding:24px';
    const style=document.createElement('style');style.textContent='dialog.fixture-tint::backdrop{background:rgb(80 20 180 / 35%)}';document.head.append(style);
    extraDialog.className='fixture-tint';document.body.prepend(extraDialog);void 0;`);
  await click('#wsProjectAdd');
  const single = await matchesBar('single backdrop');
  await js('extraDialog.showModal();void 0;');
  const nested = await matchesBar('nested reverse DOM order'); assert.notEqual(nested, single);
  await js('extraDialog.close();void 0;');
  await until(() => Promise.resolve(themes.at(-1).color === single), 'underlying backdrop retained');
  await js('document.querySelector(".ws-project-dialog").remove();void 0;');
  await until(() => Promise.resolve(themes.at(-1).color === initial), 'removed modal restores theme');
  await js('extraDialog.showModal();void 0;');
  await matchesBar('reopened dialog');
  await js('extraDialog.remove();void 0;');
  await until(() => Promise.resolve(themes.at(-1).color === initial), 'removed reopened modal restores theme');
  report.cases.push('Nested dialogs compose in opening order even when DOM order differs; closing one keeps the remaining shade, and removal/reopening cannot leave a stale color.');

  await js(`window.transparentDialog=document.createElement('dialog');transparentDialog.className='app-chat-history-dialog';
    const transparentStyle=document.createElement('style');transparentStyle.textContent='.app-chat-history-dialog::backdrop{background:transparent}';document.head.append(transparentStyle);
    transparentDialog.textContent='Transparent backdrop';document.body.append(transparentDialog);transparentDialog.showModal();void 0;`);
  await matchesBar('transparent backdrop'); assert.equal(themes.at(-1).color, initial);
  await js('transparentDialog.remove();void 0;');
  await js(`window.previewDialog=document.createElement('dialog');previewDialog.className='library-preview-dialog';
    previewDialog.textContent='Preview below titlebar';document.body.append(previewDialog);previewDialog.showModal();void 0;`);
  assert.equal(await js('getComputedStyle(previewDialog,"::backdrop").top'), '34px');
  await matchesBar('preview leaves titlebar uncovered'); assert.equal(themes.at(-1).color, initial);
  await js('previewDialog.remove();void 0;');
  await js(`window.nonModal=document.createElement('dialog');nonModal.className='ws-project-dialog';
    nonModal.textContent='Non-modal';document.body.append(nonModal);nonModal.show();void 0;`);
  await matchesBar('non-modal dialog'); assert.equal(themes.at(-1).color, initial);
  await js('nonModal.remove();void 0;');
  report.cases.push('Transparent, non-modal and production library-preview backdrops do not darken an uncovered titlebar.');

  await js("document.documentElement.classList.add('soduwork-auth-pending')");
  await until(() => Promise.resolve(themes.at(-1).color === '#ffffff'), 'white sign-in caption');
  await js("document.documentElement.classList.remove('soduwork-auth-pending')");
  await until(() => Promise.resolve(themes.at(-1).color === initial), 'restored workspace caption');
  const count = themes.length;
  await js(`const text=document.createElement('div');document.body.append(text);
    for(let i=0;i<100;i++){text.textContent='Streaming output '+i;text.className='row-'+i;}void 0;`);
  await delay(120); assert.equal(themes.length, count);
  await js(`document.documentElement.dataset.workspaceView='history';void 0;`);
  await until(() => Promise.resolve(themes.at(-1).color === '#f9f9f9'), 'page-specific titlebar theme');
  await matchesBar('page-specific background');
  report.cases.push('Unrelated DOM updates do not send duplicate native themes; page-specific titlebar colors remain synchronized.');
  await verifyPalettes();
  assert.deepEqual(await js('errors'), []); assert.deepEqual(report.errors, []);
  await verifySkinPicker();
  report.ok = true;
}).catch(async error => { report.error = error.stack; if (win) await shot('failure').catch(() => {}); }).finally(() => {
  clearTimeout(deadline);
  win?.destroy();
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch (_) {}
  app.exit(report.ok ? 0 : 1);
});
