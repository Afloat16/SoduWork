'use strict';

const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  require('node:child_process').spawn(electron, [__filename, ...process.argv.slice(2)],
    { env, windowsHide: true, stdio: 'inherit' }).on('exit', code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow } = electron;
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const assert = require('node:assert/strict');
  const out = path.resolve(process.argv[2] || 'outputs/chat-model-picker-presentation');
  fs.mkdirSync(out, { recursive: true });
  app.disableHardwareAcceleration();
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-chat-picker-')));
  const report = { ok: false, checks: [], geometry: [],
    boundary: 'Isolated Electron, production chat composer and styles, synthetic model directories; no model execution.' };
  let win;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const js = code => win.webContents.executeJavaScript(code, true);
  async function until(code) {
    for (let i = 0; i < 100; i++) { if (await js(code)) return; await delay(30); }
    throw Error('Timeout: ' + code);
  }
  async function click(selector) {
    const point = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);if(!e.contains(document.elementFromPoint(x,y)))throw Error('Occluded: '+${JSON.stringify(selector)});return{x,y}})()`);
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    await delay(80);
  }
  async function key(keyCode) {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
    await delay(60);
  }
  async function search(text) {
    await js(`(()=>{const e=document.querySelector('.nmodel-search input');e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  }
  async function open() {
    await click('.nmodel-button');
    await until('document.querySelectorAll("[data-model-name]").length > 0 || document.querySelector(".cp-effort-card")');
  }
  async function benchmarkCachedMenu() {
    await win.loadFile(path.join(__dirname, 'fixtures/compact-chat-model.html'));
    await until('window.fixtureReady');
    await js(`
      window.catalogReads = 0;
      SoduWorkAPI.myModels = async () => { catalogReads++; return { usable: models, revision: 'fixture-v1' }; };
      window.menuSamples = [];
      const button = document.querySelector('.nmodel-button');
      button.addEventListener('click', () => {
        const start = performance.now();
        requestAnimationFrame(() => {
          const menu = document.querySelector('.nmodel-pop');
          const row = menu.querySelector('[data-model-name]');
          if (!menu.hidden && row?.getBoundingClientRect().height > 0) menuSamples.push(performance.now() - start);
        });
      }, true);
    `);
    await open();
    await click('[data-model-close]');
    await js('menuSamples.length = 0');
    const baseline = await js('catalogReads');
    assert.ok(baseline > 0);
    for (let i = 0; i < 20; i++) {
      await open();
      await until('menuSamples.length === ' + (i + 1));
      await click('[data-model-close]');
    }
    const samples = await js('menuSamples.slice().sort((a,b) => a - b)');
    const refreshes = await js('catalogReads') - baseline;
    assert.equal(refreshes, 0);
    report.cachedMenu = { samples: samples.length, catalogReads: refreshes,
      p95Ms: Number(samples[Math.ceil(samples.length * 0.95) - 1].toFixed(1)),
      boundary: 'Renderer click to the first animation frame with a laid-out model row in offscreen Electron.' };
  }
  async function geometry(label) {
    await delay(180);
    const result = await js(`(()=>{const rect=s=>{const r=document.querySelector(s).getBoundingClientRect();return{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}},list=document.querySelector('.nmodel-options');return{width:innerWidth,height:innerHeight,pop:rect('.nmodel-pop'),close:rect('[data-model-close]'),footer:rect('.nmodel-thinking'),list:{...rect('.nmodel-options'),scroll:list.scrollHeight,client:list.clientHeight},overflow:document.documentElement.scrollWidth>innerWidth}})()`);
    report.geometry.push({ label, ...result });
    assert.ok(result.pop.left >= 0 && result.pop.right <= result.width && result.pop.top >= 0 && result.pop.bottom <= result.height, JSON.stringify(result));
    assert.ok(result.close.top >= result.pop.top && result.footer.bottom <= result.pop.bottom, 'Header and thinking footer remain visible');
    assert.ok(result.list.height > 20, 'List remains scrollable');
    assert.equal(result.overflow, false);
    for (const selector of ['.nmodel-search input', '[data-model-close]', '[data-thinking-toggle]']) {
      assert.ok(await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))})()`), selector + ' is visible');
    }
    fs.writeFileSync(path.join(out, label + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  app.whenReady().then(async () => {
    win = new BrowserWindow({ show: false, width: 1160, height: 820, useContentSize: true,
      webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }));
    await win.loadFile(path.join(__dirname, 'fixtures/compact-chat-model.html'));
    await until('window.fixtureReady');
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js(`
      models=[{name:'qwen-max',label:'通义千问 Max',providerName:'阿里云百炼（通义）',keyFrom:'mine'},
        {name:'qwen-plus',label:'通义千问 Plus',providerName:'阿里云百炼（通义）',keyFrom:'enterprise'},
        ...Array.from({length:10},(_,i)=>({name:'other-'+i,label:'推理模型 '+i,providerName:'其他服务商'}))];
      state.selection={name:models[0].name,model:models[0]};state.thinking={supported:true,canDisable:true,enabled:false};
      window.thinkingCalls=[];soduWorkAPI.conversationSession.setThinking=async(ref,enabled)=>{thinkingCalls.push({ref,enabled});state.thinking.enabled=enabled;return{ok:true,thinking:state.thinking}};
      controls.render();void 0;
    `);
    await open();
    assert.equal(await js('document.querySelector(".nmodel-pop").getAttribute("aria-label")'), '切换模型');
    assert.equal(await js('document.querySelector(".nmodel-search input").getAttribute("aria-label")'), '搜索模型');
    assert.equal(await js('document.querySelector(".nmodel-header .model-count").innerText'), '12 个模型');
    assert.equal(await js('document.querySelector("[data-model-name=qwen-max] .nmodel-row-subtitle").innerText'), '阿里云百炼（通义）');
    assert.match(await js('document.querySelector("[data-model-name=qwen-max]").title'), /阿里云百炼（通义） · 自己的额度/);
    assert.equal(await js('document.querySelector("[data-model-name=qwen-plus] .nmodel-row-subtitle").textContent'), '阿里云百炼（通义）');
    assert.equal(await js('document.querySelectorAll(".nmodel-symbol .model-mark").length'), 12);
    assert.equal(await js('document.querySelector(".nmodel-pop>footer")'), null);
    await geometry('managed-1160');
    report.checks.push('Chat picker uses a searchable header, result count, provider labels, model icons and quota details on hover');
    for (const [width, height] of [[600, 700], [390, 600], [320, 480], [900, 400]]) {
      win.setContentSize(width, height); await delay(180);
      await geometry('managed-' + width + 'x' + height);
    }
    report.checks.push('Only model list scrolls; search, close and thinking switch stay reachable at narrow and short viewports');
    win.setContentSize(1160, 820); await delay(100);
    await search('无匹配的模型');
    assert.equal(await js('document.querySelector(".nmodel-header .model-count").innerText'), '0 个模型');
    assert.equal(await js('document.querySelector(".nmodel-options .nmodel-message").innerText'), '没有匹配的可用模型');
    await search('自己的额度');
    assert.equal(await js('document.querySelectorAll("[data-model-name]").length'), 1);
    assert.equal(await js('document.querySelector(".nmodel-header .model-count").innerText'), '1 个模型');
    assert.equal(await js('document.querySelector("[data-model-name]").dataset.modelName'), 'qwen-max');
    await search('qwen-plus');
    await js(`const searchInput=document.querySelector('.nmodel-search input');searchInput.focus();
      searchInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))`);
    assert.deepEqual(await js('selected'), [], 'IME confirmation must not activate the first model');
    await key('Enter');
    assert.deepEqual(await js('selected'), [{ ref: 'isolated-chat', name: 'qwen-plus' }]);
    assert.deepEqual(await js('sent'), []);
    assert.ok(await js('document.activeElement===document.querySelector(".nmodel-button")'));
    await open();
    await key('Up');
    assert.equal(await js('document.activeElement.dataset.modelName'), 'other-9');
    await key('Home');
    assert.equal(await js('document.activeElement.dataset.modelName'), 'qwen-max');
    await key('End');
    assert.equal(await js('document.activeElement.dataset.modelName'), 'other-9');
    await key('Down');
    assert.equal(await js('document.activeElement.dataset.modelName'), 'qwen-max');
    await key('Down');
    assert.equal(await js('document.activeElement.dataset.modelName'), 'qwen-plus');
    await key('Up');
    assert.equal(await js('document.activeElement.dataset.modelName'), 'qwen-max');
    await click('[data-thinking-toggle]');
    assert.deepEqual(await js('thinkingCalls'), [{ ref: 'isolated-chat', enabled: true }]);
    assert.equal(await js('document.querySelector("[data-thinking-toggle]").getAttribute("aria-checked")'), 'true');
    await js('state.thinking.canDisable=false;controls.render()');
    assert.equal(await js('document.querySelector("[data-thinking-toggle]").disabled'), true);
    assert.ok(await js('document.querySelector(".nmodel-pop").contains(document.activeElement)'), 'Disabling a focused toggle retains picker keyboard access');
    assert.match(await js('document.querySelector("[data-thinking-label]").textContent'), /固定思考/);
    await js('state.thinking.supported=false;controls.render()');
    assert.equal(await js('document.querySelector("[data-thinking-toggle]").disabled'), true);
    await key('Escape');
    await until('document.querySelector(".nmodel-pop").hidden');
    assert.ok(await js('document.querySelector(".nmodel-pop").hidden'));
    report.checks.push('Provider search, selection, focus restoration and thinking switch preserve existing next-message semantics; fixed/unsupported thinking cannot be toggled');
    await js(`state.adapterId='fixture-agent'; state.thinking={}; state.model=null;
      state.selection={name:'same-id',providerId:'org',model:{id:'same-id',label:'SoduWork model'}};
      fixtureRuntimes.push({id:state.adapterId,displayName:'Fixture',modelMode:'managed',vendorModels:true,
        managedReasoning:['low','medium','high']});
      const oldModels=SoduWorkAPI.myModels;
      window.restoreModels=()=>{SoduWorkAPI.myModels=oldModels;};
      SoduWorkAPI.myModels=async()=>({usable:[{name:'same-id',providerId:'org',label:'SoduWork model',
        thinkingLevels:['low','high'],reasoning:true}]});
      soduWorkAPI.conversationSession.runtimeModels=async(id,ref,compatible,model)=>({ok:true,catalogAvailable:true,
        nativeDefaultAvailable:true,models:[{id:'same-id',label:'Account model',reasoningLevels:model?['minimumcomputationbudget','auto','deep','maximumcomputationbudget']:[],
          defaultReasoning:'auto'}]});
      controls.render()`);
    await open();
    await until('document.querySelector("[data-native-list]")');
    await click('[data-native-list]');
    const account = '[data-model-name="vendor::fixture-agent::same-id"]';
    assert.ok(await js(`Boolean(document.querySelector('[data-model-name="same-id"][data-model-provider="org"]'))`));
    await click(account);
    await until('document.querySelector("[data-effort-slider]")?.max === "3" && document.querySelector("[data-effort-label]")?.textContent === "auto"');
    win.setContentSize(320, 480); await delay(150);
    await js('document.querySelector("[data-effort-slider]").focus()');
    await key('End');
    await until('thinkingCalls.at(-1)?.enabled === "maximumcomputationbudget"');
    assert.ok(await js(`(()=>{const [first,last]=document.querySelectorAll('.cp-effort-endpoints span');
      return first.scrollWidth<=first.clientWidth && last.scrollWidth<=last.clientWidth &&
        first.getBoundingClientRect().right+3<=last.getBoundingClientRect().left})()`),
      'Custom vendor effort labels fit on both ends of a narrow slider');
    win.setContentSize(1160, 820); await delay(150);
    assert.equal(await js('state.selection.name'), 'vendor::fixture-agent::same-id');
    await key('Escape'); await js('restoreModels()');
    report.checks.push('Identically named vendor and enterprise models retain separate identities; the active account model exposes its own custom effort levels.');
    await js(`state.adapterId='codex';state.model=null;state.selection={name:'',model:{id:''}};window.nativeCalls=0;
      soduWorkAPI.conversationSession.runtimeModels=async()=>++nativeCalls===1 ? new Promise(resolve=>window.finishCold=resolve)
        : nativeCalls===2 ? {ok:false,catalogAvailable:false,models:[]}
        : {ok:true,catalogAvailable:true,models:[{id:'account-model',label:'Account model'},{id:'second-model',label:'Second model'}]};
      SoduWorkAPI.myModels=async()=>{throw Error('Account models cannot use managed quota')};controls.render()`);
    await click('.nmodel-button'); await until('typeof finishCold==="function"');
    assert.match(await js('document.querySelector(".nmodel-options").textContent'), /正在加载/);
    assert.equal(await js('document.querySelector(".cp-effort-card")'), null);
    await js('finishCold({ok:false,catalogAvailable:false,models:[]});void 0');
    await until('document.querySelector(".cp-effort-card")');
    assert.ok(await js('document.querySelector("[data-effort-reset]") && document.querySelector("[data-effort-slider]").disabled'));
    assert.equal(await js('document.querySelector("[data-native-refresh], [data-native-catalog-note]")'), null);
    await click('[data-native-list]'); await until('nativeCalls===2');
    assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-model-name]"),e=>e.dataset.modelName)'), []);
    assert.match(await js('document.querySelector(".nmodel-button").title'), /暂时无法读取/);
    await click('[data-native-back]'); await click('[data-native-list]');
    await until(`document.querySelector('[data-model-name="account-model"]')`);
    assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-model-name]"),e=>e.dataset.modelName)'), ['account-model', 'second-model']);
    assert.equal(await js('state.selection.name'), 'account-model');
    assert.doesNotMatch(await js('document.querySelector(".nmodel-options").textContent'), /自己的额度/);
    await click('[data-model-name="second-model"]');
    assert.equal(await js('selected.at(-1).name'), 'second-model');
    await key('Escape');
    report.checks.push('A cold account catalog has no placeholder and selects its first model on recovery. A second model can be selected explicitly.');
    await js(`state.ref='old-cli-chat';state.selection={};state.model=null;
      window.upgradeReads=0;
      soduWorkAPI.conversationSession.runtimeModels=async(adapter,ref,ensureCompatible)=>{
        if (adapter!=='codex'||ref!=='old-cli-chat'||!ensureCompatible) throw Error('Expected a bound Codex update request');
        return ++upgradeReads===1 ? {ok:true,catalogAvailable:false,models:[],upgradeState:'updating',reason:'Updating Codex CLI'}
          : {ok:true,catalogAvailable:true,models:[{id:'account-model',label:'Account model'}]};
      };controls.render()`);
    await until('notices.includes("Updating Codex CLI")');
    await until('state.selection.name==="account-model"');
    assert.equal(await js('upgradeReads'), 2);
    assert.equal(await js('document.querySelector(".nmodel-button span").textContent'), 'Account model');
    await js('notices.splice(notices.indexOf("Updating Codex CLI"),1);soduWorkAPI.conversationSession.runtimeModels=async()=>({ok:true,catalogAvailable:true,models:[{id:"account-model",label:"Account model"}]});void 0');
    report.checks.push('An incompatible CLI triggers a visible update notice and the first model becomes selected after the automatic refresh');
    await js(`state.adapterId='pi';SoduWorkAPI.myModels=async()=>({usable:models,mediaUsable:{image:[{name:'paint',label:'Picture model',providerId:'image-provider',providerName:'Image provider',keyFrom:'mine'}]}});controls.render()`);
    await open(); await search('Image provider');
    assert.equal(await js('document.querySelector("[data-model-name]").dataset.modelName'), 'image::image-provider::paint');
    assert.match(await js('document.querySelector(".nmodel-options").textContent'), /生成图片/);
    await click('[data-model-name="image::image-provider::paint"]');
    assert.equal(await js('selected.at(-1).name'), 'image::image-provider::paint');
    report.checks.push('Image models keep their typed selection key and explicit image label');
    await js(`window.resolveCatalog=null;SoduWorkAPI.myModels=()=>new Promise(resolve=>{resolveCatalog=resolve});controls.render()`);
    await click('.nmodel-button'); await until('Boolean(resolveCatalog)');
    await js(`state.ref='another-chat';controls.render();resolveCatalog({usable:[{name:'stale',label:'Stale private model'}]});void 0`);
    await delay(100);
    await until('document.querySelector(".nmodel-pop").hidden');
    assert.ok(await js('document.querySelector(".nmodel-pop").hidden'));
    assert.doesNotMatch(await js('document.querySelector(".nmodel-options").textContent'), /Stale private model/);
    report.checks.push('Changing chat while catalog is loading closes the picker and rejects stale results');
    await js(fs.readFileSync(path.join(__dirname, '../components/panels/chat-composer-bindings.js'), 'utf8'));
    await js(`
      controls.destroy();
      window.previewAgents = [{id:'pi',displayName:'Pi',modelMode:'managed'}, {id:'codex',displayName:'Codex',modelMode:'account'}];
      window.coldRuntimes = previewAgents.slice(0,1);
      soduWorkAPI.conversationSession.runtimes = async () => ({ok:true,runtimes:previewAgents,availableRuntimes:coldRuntimes});
      SoduWorkAPI.myModels = async () => ({usable:[]});
      window.preview = {_ref:'local-history-preview-fixture',_sessionId:'original-chat',_viewEpoch:1,
        _sessionOptions:{adapterId:'codex',modelName:'saved-account-model'},
        _snap:{adapterId:'codex',displayName:'Codex',execution:{canContinueOnDevice:true},
          modelSelection:{name:'saved-account-model',model:{id:'saved-account-model',label:'Saved account model'}}},
        _paintBar(){ controls.render(); }};
      window.draft = ChatComposerBindings.createDraftControls(preview);
      controls=ChatComposerControls.create(document.querySelector('main'), {draft,
        state:()=>({ref:preview._ref,...draft.state()}),say:s=>notices.push(s),renderQueue(){},updateQueue(){},
        runtimeSelected(result){ preview._snap=result.snapshot; preview._sessionOptions={adapterId:result.adapterId,modelName:''}; controls.render(); },
        modelSelected(selection){ preview._snap.modelSelection=selection; preview._sessionOptions.modelName=selection.name; controls.render(); }});
      controls.render(); void 0;
    `);
    await js('draft.runtimes().then(()=>{controls.render()})');
    const badges = () => js('[document.querySelector("#nchatRuntimeName").textContent,document.querySelector(".nmodel-button span").textContent]');
    assert.deepEqual(await badges(), ['Codex', 'Saved account model']);
    await js('coldRuntimes=previewAgents; draft.runtimes(true).then(()=>{controls.render()})');
    assert.deepEqual(await badges(), ['Codex', 'Saved account model']);
    await js(`preview._viewEpoch++; preview._ref='local-history-preview-other-account';
      preview._sessionOptions={adapterId:'codex',modelName:''}; preview._snap.modelSelection={};
      coldRuntimes=previewAgents.slice(0,1); draft.runtimes(true).then(()=>{controls.render()})`);
    await until(`document.querySelector('.nmodel-button span').textContent === 'Account model'`);
    assert.deepEqual(await badges(), ['Codex', 'Account model']);
    await js('coldRuntimes=previewAgents; draft.runtimes(true).then(()=>{controls.render()})');
    await click('#nchatRuntime'); await until('document.querySelector("[data-runtime=pi]")');
    await click('[data-runtime=pi]');
    assert.equal(await js('preview._sessionOptions.adapterId'), 'pi');
    await js('draft.runtimes(true).then(()=>{controls.render()})');
    assert.equal((await badges())[0], 'Pi');
    assert.deepEqual(await js('sent'), []);
    report.checks.push('A restored device preview keeps its Codex model through cold discovery and honors an explicit runtime change');
    assert.deepEqual(await js('errors'), []); assert.deepEqual(await js('notices'), []);
    await win.loadFile(path.join(__dirname, 'fixtures/compact-chat-model.html'));
    await until('window.fixtureReady');
    report.runtimeMatrix = await require('./fixtures/active-model-matrix.cjs').verify({ js, click, until, key, search });
    if (process.argv.includes('--benchmark')) await benchmarkCachedMenu();
    report.ok = true;
  }).catch(async error => { report.error = error.stack; if (win) fs.writeFileSync(path.join(out, 'failure.png'), (await win.webContents.capturePage()).toPNG()); })
    .finally(() => { fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report)); win?.destroy(); app.exit(report.ok ? 0 : 1); });
}
