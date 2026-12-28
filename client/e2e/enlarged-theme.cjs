// Actual workspace renderer, isolated profile and local source files only.
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const output = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-enlarged-theme-'));
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(output, 'profile-')));
app.disableHardwareAcceleration();
let win, overlay, server;
const results = [], errors = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = code => win.webContents.executeJavaScript(code, true).catch(error => {
  throw new Error('Workspace check failed: ' + code.slice(0, 180), { cause: error });
});
async function until(source, label) {
  for (let i = 0; i < 120; i++) { if (await js(source)) return; await sleep(50); }
  throw Error('Timed out: ' + label);
}
async function appearance() {
  await js(`document.querySelector('[data-rail-view="settings"]').click()`);
  await until(`!!document.querySelector('[data-view="skin"]')`, 'appearance navigation');
  await js(`document.querySelector('[data-view="skin"]').click()`);
  await until(`document.querySelectorAll('.skin-card').length===7`, 'seven appearance choices');
}
async function select(id) {
  await js(`document.querySelector('.skin-card[data-id="${id}"]').click()`);
  await until(`document.querySelector('.skin-card.active')?.dataset.id==='${id}'`, 'active theme');
}
async function sample() {
  return js(`(()=>{
    const css = getComputedStyle(document.documentElement), label = document.querySelector('.skin-label');
    const scopes = ['#cpChat','#composePanel','.requirements-board','.ncollab-picker','.tfd-shell','.wi-tools','.wi-brief','.wi-rail'];
    const values = Object.fromEntries(scopes.map(selector=>{let el=document.querySelector(selector),added=false;if(!el&&!selector.startsWith('#')){el=document.createElement('div');el.className=selector.slice(1);document.body.append(el);added=true}const value=el&&getComputedStyle(el).getPropertyValue('--font-min-readable').trim();if(added)el.remove();return[selector,value]}));
    return { theme:document.documentElement.dataset.theme, minimum:css.getPropertyValue('--font-min-readable').trim(), label:parseFloat(getComputedStyle(label).fontSize), values, cfg:JSON.parse(localStorage.getItem('soduwork_work_cfg_v5')), width:innerWidth, pageWidth:document.documentElement.scrollWidth };
  })()`);
}
app.whenReady().then(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const file = path.resolve(root, decodeURIComponent(url.pathname.slice(1)));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    const ext = path.extname(file), types = { '.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' }); res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const isolated = session.fromPartition('enlarged-theme-' + Date.now());
  isolated.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith(origin + '/') && !details.url.startsWith('data:') }));
  win = new BrowserWindow({ show:false, width:1280, height:900, webPreferences:{ session:isolated,offscreen:true,backgroundThrottling:false,contextIsolation:true,nodeIntegration:false } });
  win.webContents.on('console-message', event => { if (/Uncaught|SyntaxError/.test(event.message)) errors.push(event.message); });
  await win.loadURL(origin + '/desk.html?panel=workspace');
  await until(`!!document.querySelector('[data-rail-view="settings"]')`, 'workspace');
  await js(`dispatchEvent(new CustomEvent('soduwork-device-auth',{detail:{state:'active',user:{id:'fixture-user',displayName:'Fixture'}}})); cfg.fontScale='medium';cfg.uiScale='medium';saveCfg();applyFontScale();`);
  // Exercise the real startup event and timers in an isolated account. No Hub traffic.
  const debuggerAPI = win.webContents.debugger;
  debuggerAPI.attach();
  await debuggerAPI.sendCommand('Emulation.setFocusEmulationEnabled', { enabled:true });
  await debuggerAPI.sendCommand('Emulation.setEmulatedMedia', {
    features:[{name:'prefers-reduced-motion', value:'no-preference'}]
  });
  await js(`SoduWorkAPI.hubBase=()=> 'fixture';
    const onboarding = document.body.appendChild(document.createElement('dialog'));
    onboarding.showModal(); SkinFlow.sync();`);
  await sleep(1200);
  assert.equal(await js("!!document.querySelector('.skin-flow-guide')"), false);
  await js("onboarding.close()");
  await until("!!document.querySelector('.skin-flow-guide:not([hidden])')", 'first look after onboarding');
  assert.equal(await js("document.documentElement.dataset.flowSkin"), 'soduwork-logo');
  await sleep(300);
  const guide = await js(`(() => {
    const notice = document.querySelector('.skin-flow-guide');
    const rect = notice.getBoundingClientRect();
    return {height:rect.height, inset:innerWidth-rect.right, below:rect.top > document.querySelector('.window-menu').offsetHeight,
      singleRow:[...notice.querySelectorAll('button')].every(button => button.offsetTop === notice.querySelector('button').offsetTop)};
  })()`);
  assert.ok(guide.below && guide.singleRow && guide.height <= 36 && guide.inset >= 24, JSON.stringify(guide));
  fs.writeFileSync(path.join(output, 'upgrade-guide.png'), (await win.webContents.capturePage()).toPNG());
  await sleep(10500); // The idle timeout starts after the guide appears.
  await until("!document.querySelector('.skin-flow-guide')", 'idle timeout restores minimal');
  assert.equal(await js("JSON.parse(localStorage.getItem('soduwork_work_cfg_v5')).visualStyle"), 'minimal');
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-skin')"), false);
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-visible')"), false);
  await win.loadURL(origin + '/desk.html?panel=workspace');
  await js(`SoduWorkAPI.hubBase=()=> 'fixture';
    dispatchEvent(new CustomEvent('soduwork-device-auth',{detail:{state:'active',user:{id:'fixture-user',displayName:'Fixture'}}}))`);
  await sleep(1400);
  assert.equal(await js("!!document.querySelector('.skin-flow-guide')"), false, 'no replay on reload');
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-visible')"), false, 'timeout survives reload');
  await js(`delete cfg.visualStyle; SoduWorkAPI.hubBase=()=> 'second-fixture'; SkinFlow.sync()`);
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-visible')"), false, 'default style starts minimal');
  await until("!!document.querySelector('.skin-flow-guide:not([hidden])')", 'independent account');
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-visible')"), true, 'guide previews flow');
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-running')"), true, 'guide previews motion');
  await js("document.querySelector('.skin-flow-guide .sw-btn-primary').click()");
  assert.equal(await js("JSON.parse(localStorage.getItem('soduwork_work_cfg_v5')).visualStyle"), 'flow');
  assert.equal(await js("JSON.parse(localStorage.getItem('soduwork_work_cfg_v5')).titlebarMotion"), true);
  // The glow extends into the empty workspace, but must never intercept input
  // or move the shell down with it. Sample actual pixels below the caption.
  for (const width of [800, 1920, 1280]) {
    win.setContentSize(width, 900);
    await until('innerWidth === ' + width, 'workspace resize');
    await sleep(180);
    const strip = await js(`(() => {
      const menu = document.querySelector('.window-menu');
      return {
        height:menu.querySelector('.wm-flow').offsetHeight,
        caption:menu.offsetHeight,
        top:document.querySelector('.workspace-shell').getBoundingClientRect().top,
        intercepts:menu.contains(document.elementFromPoint(innerWidth / 2, 44))
      };
    })()`);
    assert.equal(strip.height, Math.round(Math.max(78, Math.min(width * .073, 112))));
    assert.equal(strip.caption, 34);
    assert.equal(strip.top, strip.caption);
    assert.equal(strip.intercepts, false);
    const pixel = (await win.webContents.capturePage({x:Math.round(width * .47), y:44, width:2, height:2})).toBitmap();
    assert.ok(Math.max(...pixel.slice(0,3)) - Math.min(...pixel.slice(0,3)) > 12, 'glow below the titlebar');
  }
  const chatFlowHeight = await js("document.querySelector('.wm-flow').offsetHeight");
  debuggerAPI.detach();
  results.push({name:'first look waits for onboarding and stays visible until a choice',ok:true});
  await appearance();
  const motion = 'document.getElementById("titlebarMotion")';
  await js("document.querySelector('#visualStyleSeg [data-style=minimal]').click()");
  assert.equal(await js("JSON.parse(localStorage.getItem('soduwork_work_cfg_v5')).visualStyle"), 'minimal');
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-visible')"), false);
  assert.ok(await js(motion + '.disabled'));
  assert.equal(await js(`getComputedStyle(${motion}).cursor`), 'default');
  await select('jade-orb');
  await win.loadURL(origin + '/desk.html?panel=workspace');
  await js(`dispatchEvent(new CustomEvent('soduwork-device-auth',{detail:{state:'active',user:{id:'fixture-user',displayName:'Fixture'}}}))`);
  await appearance();
  assert.equal(await js("currentVisualStyle()"), 'minimal', 'explicit minimal survives a skin change and reload');
  assert.equal(await js("document.documentElement.hasAttribute('data-flow-visible')"), false);
  await select('soduwork-logo');
  await js("document.querySelector('#visualStyleSeg [data-style=flow]').click()");
  assert.equal(await js("document.documentElement.dataset.flowSkin"), 'soduwork-logo');
  // Wait for the entry transition to finish before counting the two looping layers.
  await until("getComputedStyle(document.querySelector('.wm-flow')).opacity === '1'", 'flow ribbon fully visible');
  const before = await sample();
  assert.ok(before.label >= 12, 'standard label remains readable');
  assert.equal(await js("document.querySelector('.skin-card[data-id=soduwork-enlarged]') === null"),true);
  await js("cfg.fontScale='large';saveCfg();applyFontScale()");
  for (const id of await js("SkinRegistry.getSelectableSkins().map(s=>s.id)")) {
    await select(id);
    assert.deepEqual(await js(`[...document.querySelectorAll(
      '#skinBody :is(button,input):enabled, #skinBody .pref-switch'
    )].filter(el => getComputedStyle(el).cursor !== 'pointer').map(el => el.id || el.className)`),
      [], id + ' uses a pointer for appearance controls');
    const enlarged = await sample();
    assert.ok(enlarged.label > before.label, id + ' scales text');
    assert.equal(await js("document.documentElement.dataset.flowSkin"), id);
    assert.equal(await js("document.querySelector('.wm-flow').offsetHeight"), chatFlowHeight,
      id + ' keeps the chat glow height in settings');
    // Switching styles also briefly animates opacity. Count the steady-state
    // work after the transition finishes, including on fast renderers.
    await until("!document.querySelector('.wm-flow').getAnimations({subtree:true}).some(a => a instanceof CSSTransition)",
      id + ' finishes the titlebar transition');
    assert.equal(await js("document.querySelector('.wm-flow').getAnimations({subtree:true}).length"),
      await js("matchMedia('(prefers-reduced-motion:reduce)').matches ? 0 : 2"));
    assert.equal(enlarged.cfg.fontScale, 'large');
    assert.equal(enlarged.cfg.uiScale, 'medium');
    assert.equal(await js("document.querySelector('.skin-hero').dataset.id"),id);
    await js("document.querySelector('#skinBody').scrollTop=0;document.activeElement.blur()");
    await sleep(200);
    fs.writeFileSync(path.join(output, id + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  results.push({ name:'all skins respect font and view preferences', ok:true });
  // Jade has a bright band across the library actions at wide window sizes.
  await select('jade-orb');
  win.setContentSize(1920, 900);
  await until('innerWidth === 1920', 'wide workspace toolbar');
  for (const [view, selector] of Object.entries({
    agents:'#agPanel .ag-tabs', settings:'#settingsPanel .set-page-head',
    create:'#composePanel .nchat-head',
    library:'#libraryPanel .library-search', skills:'#capPanel .cap-toolbar',
    history:'#historyBoard .ws-page-head', schedules:'#schPanel .ws-page-head',
    apps:'#appsPanel .appsx-top', notices:'#noticePanel .ws-page-head'
  })) {
    const nav = ['agents','settings'].includes(view) ? 'data-view' : 'data-rail-view';
    await js(`document.querySelector('[${nav}="${view}"]').click()`);
    if (view === 'create') {
      await js(`document.querySelector('#composePanel').dataset.stage = 'chat';
        document.documentElement.dataset.composeStage = 'chat';
        NativeChat.enter('', 'flow-fixture', {chatTitle:'Toolbar fixture'}); void 0`);
    }
    await until(`document.querySelector('${selector}')?.checkVisibility()`, view + ' toolbar');
    const layer = await js(`(() => {
      const toolbar = document.querySelector('${selector}');
      const panel = document.querySelector('${selector.split(' ')[0]}');
      const z = selector => Number(getComputedStyle(document.querySelector(selector)).zIndex);
      const rect = toolbar.getBoundingClientRect();
      const surfaces = [panel, toolbar.closest('.ws-page-head') || toolbar];
      if (toolbar.matches('.cap-toolbar')) surfaces.push(toolbar);
      return {
        behindControls:getComputedStyle(document.querySelector('.workspace-shell')).zIndex === 'auto'
          && z('.window-menu') < Math.min(z('.ws-rail'), z('.ws-side'), Number(getComputedStyle(panel).zIndex)),
        transparent:surfaces.every(el => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)'),
        interactive:toolbar.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
        layers:document.querySelectorAll('.wm-flow').length
      };
    })()`);
    assert.deepEqual(layer, {behindControls:true, transparent:true, interactive:true, layers:1}, view);
    if (view === 'settings') {
      const scrolled = await js(`(async () => {
        const panel = document.querySelector('#settingsPanel');
        const body = panel.querySelector('.set-body') || panel;
        const head = panel.querySelector('.set-page-head');
        const top = head.getBoundingClientRect().top;
        body.scrollTop = 200;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const rect = head.getBoundingClientRect();
        const result = {
          moved: body.scrollTop > 0,
          fixed: rect.top === top,
          transparent: getComputedStyle(head).backgroundColor === 'rgba(0, 0, 0, 0)',
          clipped: body.getBoundingClientRect().top >= rect.bottom
        };
        body.scrollTop = 0;
        return result;
      })()`);
      assert.deepEqual(scrolled, { moved:true, fixed:true, transparent:true, clipped:true });
    }
  }
  results.push({ name:'workspace controls paint above a single shared titlebar animation', ok:true });
  win.setContentSize(1280, 900);
  await appearance();
  await select('bear-vivid');
  assert.ok(await js(`(() => {
    const hero = document.querySelector('.skin-hero[data-id="bear-vivid"]');
    const image = hero.querySelector('.skin-scene');
    const outer = hero.getBoundingClientRect(), inner = image.getBoundingClientRect();
    return !getComputedStyle(hero).backgroundImage.includes('url(') &&
      getComputedStyle(image).objectFit === 'cover' &&
      ['left','right','top','bottom'].every(edge => Math.abs(outer[edge]-inner[edge]) < 1);
  })()`), 'The glass hero uses one edge-to-edge image');
  const animated = "document.querySelector('.window-menu').getAnimations({subtree:true}).some(a=>a.animationName?.startsWith('wm-'))";
  assert.equal(await js(motion + '.checked'), true);
  await js(motion + '.click()');
  assert.equal(await js(animated), false);
  await select('box-biz');
  assert.equal(await js(animated), false);
  const point = await js(`(() => {
    const rect = ${motion}.getBoundingClientRect();
    return { x: Math.round(rect.right - rect.height / 2), y: Math.round(rect.top + rect.height / 2) };
  })()`);
  win.webContents.sendInputEvent({ type:'mouseMove', ...point });
  await until(motion + ".matches(':hover')", 'hover over motion switch');
  assert.equal(await js(`getComputedStyle(${motion}).cursor`), 'pointer');
  win.webContents.sendInputEvent({ type:'mouseDown', ...point, button:'left', clickCount:1 });
  await until(motion + ".matches(':active')", 'press motion switch');
  assert.equal(await js(`getComputedStyle(${motion}).cursor`), 'pointer');
  win.webContents.sendInputEvent({ type:'mouseUp', ...point, button:'left', clickCount:1 });
  await until(motion + '.checked', 'click enables motion');
  assert.equal(await js(`getComputedStyle(${motion}, '::before').cursor`), 'pointer');
  // Offscreen windows have no OS focus, so Chromium otherwise suppresses :focus-visible.
  win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", {enabled:true});
  await js("document.querySelector('#visualStyleSeg button:last-child').focus()");
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Tab'});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'Tab'});
  await until("document.activeElement === " + motion, 'switch reached by keyboard');
  assert.ok(await js("getComputedStyle(" + motion + ").backgroundImage.includes('gradient')"));
  assert.notEqual(await js("getComputedStyle(" + motion + ").outlineStyle"), "none");
  win.webContents.debugger.detach();
  await js(motion + '.click()');
  await select('jade-orb');
  // The desktop overlay reads the same persisted choice in its own renderer.
  overlay = new BrowserWindow({show:false,width:500,height:600,webPreferences:{session:isolated,offscreen:true,contextIsolation:true,nodeIntegration:false}});
  await overlay.loadURL(origin + '/index.html');
  for (let i=0;i<100;i++) {
    if (await overlay.webContents.executeJavaScript(`document.documentElement.dataset.theme==='jade'`)) break;
    await sleep(50);
  }
  assert.deepEqual(await overlay.webContents.executeJavaScript(`({theme:document.documentElement.dataset.theme,fontScale:cfg.fontScale})`),{theme:'jade',fontScale:'large'});
  results.push({name:'desktop overlay restores persisted jade and text size',ok:true});
  overlay.destroy();overlay=null;
  await select("soduwork-logo");
  for (const [width,height] of [[1920,1080],[1440,900],[1400,840],[1280,900],[1200,800],[1000,650],[800,600]]) {
    win.setSize(width,height);await sleep(150);
    await js("document.querySelector('#skinBody').scrollTop=0");
    await sleep(100);
    const preview = await js(`(()=>{
      const hero=document.querySelector('.skin-hero'), image=hero.querySelector('img');
      const bounds=hero.getBoundingClientRect(), badge=hero.querySelector('.skin-in-use').getBoundingClientRect();
      // The inline-size query uses the content box, excluding the scroll gutter and padding.
      const skinBody=document.querySelector('#skinPreview').getBoundingClientRect();
      const heading=document.querySelector('.skin-section-head .skin-section-title').getBoundingClientRect();
      const panel=hero.closest('#skinBody').getBoundingClientRect();
      const controls=document.querySelector('.skin-section-head #skinAppearanceControls').getBoundingClientRect();
      return {belowHero:controls.top >= bounds.bottom && controls.height > 0,
        controlsFit:controls.left>=panel.left && controls.right<=panel.right+1,
        besideHeading:controls.left >= heading.right && controls.top < heading.bottom && controls.bottom > heading.top,
        wrapped:controls.top >= heading.bottom, fit:getComputedStyle(image).objectFit, visible:badge.left>=bounds.left && badge.right<=bounds.right &&
        badge.top>=bounds.top && badge.bottom<=bounds.bottom, overflow:hero.closest("#skinBody").scrollWidth-hero.closest("#skinBody").clientWidth,
        skinBodyWidth:skinBody.width, heroRatio:bounds.width / bounds.height};
    })()`);
    assert.ok(preview.belowHero, 'style controls stay below the full-width banner at ' + width);
    assert.ok(preview.controlsFit, 'appearance controls fit inside the panel at ' + width);
    assert.ok(preview.skinBodyWidth > 920 ? preview.besideHeading : preview.wrapped, 'style controls follow the skin heading at ' + width);
    assert.equal(preview.fit, 'cover');
    assert.ok(preview.visible && preview.overflow<=1, JSON.stringify(preview));
    if (preview.skinBodyWidth > 920 && preview.skinBodyWidth <= 1200) {
      assert.ok(Math.abs(preview.heroRatio - 1303 / 306) < .08,
        'narrow hero must preserve artwork ratio: ' + JSON.stringify(preview));
    }
    fs.writeFileSync(path.join(output, 'preview-' + width + '.png'), (await win.webContents.capturePage()).toPNG());
    const geometry = await js(`(()=>{const els=[...document.querySelectorAll('.skin-card')];const bad=els.filter(el=>{const r=el.getBoundingClientRect();return r.left<0||r.right>innerWidth+1||el.scrollWidth>el.clientWidth+1});return {width:innerWidth,pageWidth:document.documentElement.scrollWidth,bad:bad.map(el=>el.dataset.id),bodyHeight:document.querySelector('#skinBody').clientHeight,scrollHeight:document.querySelector('#skinBody').scrollHeight};})()`);
    assert.ok(geometry.pageWidth <= geometry.width + 1, JSON.stringify(geometry));
    assert.deepEqual(geometry.bad, []);
    await js(`document.querySelector('.skin-card:last-child').scrollIntoView({block:'end'})`);
    assert.ok(await js(`(()=>{const e=document.querySelector('.skin-card:last-child .skin-label'),r=e.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight})()`), 'last theme remains reachable');
    results.push({ name:'theme grid fits and scrolls', width, height, geometry });
    fs.writeFileSync(path.join(output, 'enlarged-' + width + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  await select("jade-orb");
  await win.reload();
  await until(`document.documentElement.dataset.theme==='jade'`, 'persisted jade and text size');
  await js(`dispatchEvent(new CustomEvent('soduwork-device-auth',{detail:{state:'active',user:{id:'fixture-user',displayName:'Fixture'}}}))`);
  await appearance();
  assert.equal((await sample()).cfg.fontScale, 'large');
  assert.equal((await sample()).cfg.visualStyle, "flow");
  assert.equal(await js(motion + '.checked'), false);
  assert.equal(await js(animated), false);
  await js(motion + '.click()');
  assert.equal(await js(animated), await js("!matchMedia('(prefers-reduced-motion:reduce)').matches"));
  results.push({name:'titlebar motion persists and respects system motion preferences',ok:true});
  await select('soduwork-signature');
  for (const [locale, label, shell] of [
    ['en-US','Jade','Aurora Shell'], ['ja-JP','翡翠','オーロラシェル'], ['ko-KR','청옥','오로라 조개']
  ]) {
    await js(`SoduWorkI18n.setLocale('${locale}');renderSkinGrid()`);
    const currentLabel = `document.querySelector('.skin-card[data-id="jade-orb"] .skin-label').textContent`;
    await until(currentLabel + '===' + JSON.stringify(label), locale + ' translated theme name, observed ' + await js(currentLabel));
    await until(`document.querySelector('.skin-card.active .skin-label').textContent===${JSON.stringify(shell)} &&
      document.querySelector('.skin-hero strong').textContent===${JSON.stringify(shell)}`, locale + ' Aurora Shell name');
  }
  await select('soduwork-logo');
  const restored = await sample();
  assert.ok(restored.label > before.label);
  assert.equal(restored.cfg.fontScale, 'large');
  const saved = await js('localStorage.getItem("soduwork_work_cfg_v5")');
  await js('applySkin("unknown-theme-fixture")');
  assert.equal(await js('localStorage.getItem("soduwork_work_cfg_v5")'), saved, 'unknown theme must not alter settings');
  await win.reload();await until(`document.documentElement.dataset.theme==='vivid'`, 'restored theme persists');
  assert.deepEqual(errors, []);
  results.push({ name:'reload, localization, switch back and unknown selection', ok:true, restored });
  fs.writeFileSync(path.join(output,'browser-report.json'),JSON.stringify({ok:true,platform:process.platform,results,errors},null,2));
  console.log(JSON.stringify({ok:true,output,results}));
}).catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{overlay?.destroy();win?.destroy();server?.close();app.exit(process.exitCode||0);});
