'use strict';

// Production homepage, picker and first-send controller with synthetic catalogs only.
const electron = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
if (typeof electron === 'string') {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-home-single-model-'));
  const env = { ...process.env, SODUWORK_HOME_MODEL_PROFILE: profile };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const result = require('node:child_process').spawnSync(electron, [__filename, ...process.argv.slice(2)],
    { env, stdio: 'inherit', timeout: 90000 });
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  process.exit(result.status ?? 1);
}

const { app, BrowserWindow } = electron;
const assert = require('node:assert/strict');
const client = path.resolve(__dirname, '..'), output = process.argv[2];
assert.ok(output && path.isAbsolute(output), 'Absolute evidence directory required');
fs.mkdirSync(output, { recursive: true });
const profile = process.env.SODUWORK_HOME_MODEL_PROFILE;
assert.ok(profile, 'Use the Node launcher to own the disposable Electron profile');
app.setPath('userData', profile); app.disableHardwareAcceleration();
const local = 'local:model-' + 'b'.repeat(32), missing = 'local:model-' + 'a'.repeat(32);
const report = { ok: false, cases: [], screenshots: [], network: [],
  boundary: 'Real Electron Chromium, production homepage shell/composer/model picker and first-send controller. Catalogs, runtime selection and NativeChat boundary are synthetic; HTTP(S) is blocked. Disposable profile only; no production profile, credentials, provider, native model process or full-product inference.' };
let win;
const js = async code => {
  try { return await win.webContents.executeJavaScript(code, true); }
  catch (error) { throw Error(error.message + '\nRenderer expression: ' + code); }
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(code) {
  for (let i = 0; i < 150; i++) { if (await js(code)) return; await delay(30); }
  throw Error('Timed out: ' + code);
}
async function click(selector) {
  const point = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'center'});
    const r=e.getBoundingClientRect(),x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);
    if(e.disabled||!e.contains(document.elementFromPoint(x,y)))throw Error('Control unavailable');return{x,y};})()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
  await delay(50);
}
async function shot(name) {
  await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const value = await win.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  const file = path.join(output, name + '.png'); fs.writeFileSync(file, Buffer.from(value.data, 'base64')); report.screenshots.push(file);
}
function mark(value) { report.cases.push(value); console.log('PASS ' + value); }
async function fresh(catalog, runtime = 'pi', location = 'local') {
  await js(`window.homeCatalog=${JSON.stringify(catalog)};window.homeRuntime=${JSON.stringify(runtime)};
    window.homeLocation=${JSON.stringify(location)};openComposePanel({newSession:true});void 0;`);
  return js('ComposeModelPicker.ready()');
}
const catalog = (name, label, localOnly = false) => ({ usable: [{ name, label, localOnly }],
  defaultModels: { pi: missing }, defaultModelErrors: { pi: 'Original local default was deleted' } });

async function codexRecovery() {
  await js(`window.nativeBridge = soduWorkAPI.conversationSession; window.originalListing = nativeBridge.runtimeModels;
    window.listings = 0; window.listingMode = 'offline';
    window.catalogFor = id => ({ok:true, catalogAvailable:!!id, retryable:!id, models:id ? [{id}] : []});
    nativeBridge.runtimeModels = async () => {
      listings++;
      if (listingMode === 'pending') return new Promise(resolve => { window.resolveListing = resolve; });
      return catalogFor(listingMode === 'offline' ? '' : listingMode);
    }; void 0;`);
  const draft = 'Restore the native Codex catalog for this draft.';
  for (const action of ['send', 'new-draft', 'new-account']) {
    await js("listingMode='offline';window.resolveListing=null;void 0;");
    assert.equal(await fresh({}, 'codex'), false);
    await js(`document.querySelector('#cpInput').value=${JSON.stringify(draft)};
      document.querySelector('#cpInput').dispatchEvent(new Event('input',{bubbles:true}));`);
    const sends = await js('homeSends.length'), initialReads = await js('listings');
    if (action === 'send') {
      await click('#cpGo');
      await until("document.querySelector('#cpGo').getAttribute('aria-busy') !== 'true'");
      assert.equal(await js('homeSends.length'), sends);
      assert.equal(await js('listings'), initialReads + 1);
      assert.equal(await js("document.querySelector('#cpInput').value"), draft);
    }
    const prior = await js('listings');
    await js("listingMode='pending'"); await click('#cpGo');
    await until('typeof resolveListing === "function"');
    await click('#cpGo');
    assert.equal(await js('listings'), prior + 1);
    if (action === 'send') {
      await js("resolveListing(catalogFor('restored-model'));void 0;");
      await until('homeSends.length === ' + (sends + 1));
      assert.equal(await js('homeSends.at(-1)[0]'), draft);
      assert.equal(await js('homeSends.at(-1)[2].modelName'), 'restored-model');
    } else {
      await js("listingMode='current-model';" + (action === 'new-draft'
        ? "openComposePanel({newSession:true});" : "homeOwner='fixture-replacement';dispatchEvent(new Event('soduwork-data-scope-changed'));") + 'void 0;');
      assert.equal(await js('ComposeModelPicker.ready()'), true);
      await js("resolveListing(catalogFor('stale-model'));void 0;");
      await until("document.querySelector('#cpGo').getAttribute('aria-busy') !== 'true'");
      assert.equal(await js('homeSends.length'), sends);
      assert.equal(await js('ComposeModelPicker.value().modelName'), 'current-model');
    }
  }
  await js("nativeBridge.runtimeModels=originalListing;homeOwner='fixture-owner-a';void 0;");
  mark('A native Codex draft retries a temporary outage once per submit, ignores duplicate clicks and discards stale account or draft results');
}

app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, width: 1440, height: 1000,
    webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, callback) => {
    report.network.push(request.url); callback({ cancel: true });
  });
  await win.loadFile(path.join(client, 'tests/composer-menu.html'));
  await until('!!window.ComposeModelPicker && !!document.querySelector("#cpModelName")');
  await js(fs.readFileSync(path.join(client, 'components/panels/panels-compose-work-actions.js'), 'utf8') + '\nvoid 0;');
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await js(`window.homeOwner='fixture-owner-a';window.homeRuntime='pi';window.homeLocation='local';window.homeSends=[];
    SoduWorkAPI.taskStorageKey=()=>homeOwner;
    SoduWorkAPI.myModels=async()=>structuredClone(homeCatalog);
    ComposeRuntime.value=()=>homeRuntime;ComposeRuntime.location=()=>homeLocation;
    ComposeRuntime.catalog=()=>[{id:'pi',modelMode:'managed'},{id:'qwen',modelMode:'managed'},
      {id:'codex',modelMode:'account'}];
    soduWorkAPI.conversationSession.runtimeModels=async id=>({ok:true,catalogAvailable:true,models:[
      {id:'account-'+id,label:'Account '+id},{id:'other-account-model',label:'Other account model'}]});
    NativeChat.enter=async(...args)=>{homeSends.push(args);return false;};void 0;`);
  await codexRecovery();
  await js(`window.readHomeCatalog=SoduWorkAPI.myModels;
    SoduWorkAPI.myModels=async options=>{
      if (options?.refreshManaged) return readHomeCatalog();
      throw Object.assign(Error('fixture Hub unavailable'), {status:503});
    };void 0;`);
  assert.equal(await fresh(catalog('recovered-hub', '已恢复的 Hub 模型')), false);
  await click('#cpInput');
  const draft = 'Keep my message while the Hub recovers.';
  await win.webContents.debugger.sendCommand('Input.insertText', { text: draft });
  await click('#cpModelBtn');
  assert.match(await js('document.querySelector("#cpModelPop").textContent'), /HTTP 503/);
  await click('[data-model-retry]');
  await until('!!document.querySelector(\'[data-model="recovered-hub"]\')');
  await click('[data-model="recovered-hub"]');
  assert.equal(await js('ComposeModelPicker.ready()'), true);
  assert.equal(await js('document.querySelector("#cpInput").value'), draft);
  const count = await js('homeSends.length'); await click('#cpGo'); await until('homeSends.length===' + (count + 1));
  assert.equal(await js('homeSends.at(-1)[2].modelName'), 'recovered-hub');
  await js('SoduWorkAPI.myModels=readHomeCatalog;void 0;');
  mark('The Pi model button survives a failed first catalog read and a click retries, preserves the draft and sends with the recovered Hub model');
  for (const source of ['local', 'Hub']) {
    const name = source === 'local' ? local : 'sole-hub-model', label = source === 'local' ? '本机唯一可用模型' : 'Hub 唯一可用模型';
    assert.equal(await fresh(catalog(name, label, source === 'local')), true);
    assert.equal(await js('ComposeModelPicker.value().modelName'), name);
    assert.equal(await js('document.querySelector("#cpModelName").textContent'), label);
    assert.equal(await js('document.querySelector("#cpModelName").textContent.includes("已删除")'), false);
    await shot('home-' + source.toLowerCase() + '-sole-model');
    await click('#cpInput');
    await win.webContents.debugger.sendCommand('Input.insertText', { text: 'Synthetic first message using the sole model.' });
    const count = await js('homeSends.length'); await click('#cpGo');
    await until('homeSends.length===' + (count + 1));
    assert.equal(await js('homeSends.at(-1)[2].modelName'), name);
    mark(source + ' sole model replaces an inherited invalid default on a genuinely new homepage and reaches first send explicitly');
  }
  const twins = ['a', 'b'].map(providerId => ({ name: 'shared', label: 'Account ' + providerId,
    providerName: 'Gateway', providerId }));
  assert.equal(await fresh({usable: twins}), true);
  await click('#cpModelBtn'); await click('[data-model-provider="b"]');
  await click('#cpModelBtn');
  assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-model][aria-pressed="true"]'), e => e.dataset.modelProvider)`), ['b']);
  await click('[data-model-close]');
  await click('#cpInput');
  await win.webContents.debugger.sendCommand('Input.insertText', {text: 'First turn with Account b.'});
  const sentBefore = await js('homeSends.length'); await click('#cpGo');
  await until('homeSends.length===' + (sentBefore + 1));
  assert.equal(await js('homeSends.at(-1)[2].modelName'), 'shared');
  assert.equal(await js('homeSends.at(-1)[2].modelProviderId'), 'b');
  mark('Selecting the second same-named model reaches first send with the exact provider');
  assert.equal(await fresh(catalog(local, '本机手动选择', true)), true);
  await click('#cpModelBtn'); await until('!!document.querySelector(' + JSON.stringify('[data-model="' + local + '"]') + ')');
  await click('[data-model="' + local + '"]');
  await js(`homeCatalog=${JSON.stringify(catalog('sole-replacement', '唯一替代模型'))};ComposeModelPicker.refresh(true);`);
  assert.equal(await js('ComposeModelPicker.ready()'), true);
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'sole-replacement');
  assert.equal(await js('document.querySelector("#cpModelName").textContent'), '唯一替代模型');
  await js('openComposePanel({});void 0;');
  assert.equal(await js('ComposeModelPicker.ready()'), true);
  await shot('same-draft-explicit-model-deleted');
  const before = await js('homeSends.length');
  await click('#cpInput'); await win.webContents.debugger.sendCommand('Input.insertText', { text: 'Send using the available replacement.' });
  await click('#cpGo'); await until('homeSends.length===' + (before + 1));
  assert.equal(await js('homeSends.at(-1)[2].modelName'), 'sole-replacement');
  mark('Deleting a manually selected model replaces it in the same draft and first send uses the displayed replacement');
  assert.equal(await fresh(catalog('sole-replacement', '唯一替代模型')), true);
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'sole-replacement');
  await shot('new-conversation-after-deleted-draft');
  mark('An explicit new-conversation action clears only the prior draft choice and selects the sole current model');

  const multiple = { usable: [{ name: 'hub-first', label: 'Hub 可用模型' },
    { name: local, label: '本机优先模型', localOnly: true },
    { name: 'local:second', label: '本机第二模型', localOnly: true }], defaultModels: { pi: 'hub-first' } };
  assert.equal(await fresh(multiple), true);
  assert.equal(await js('ComposeModelPicker.value().modelName'), local);
  assert.equal(await js('document.querySelector("#cpModelName").textContent'), '本机优先模型');
  await click('#cpModelBtn');
  assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-model]")).map(node=>node.dataset.model)'), [local, 'local:second', 'hub-first']);
  await shot('home-multiple-models-local-first');
  await click('[data-model="hub-first"]');
  await js('ComposeModelPicker.refresh(true)');
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'hub-first', 'A valid manual choice stays selected');
  await js('window.completeHomeCatalog=structuredClone(homeCatalog);homeCatalog={usable:homeCatalog.usable.filter(row=>row.localOnly),managedCatalogUnavailable:true};ComposeModelPicker.refresh(true)');
  assert.equal(await js('ComposeModelPicker.ready()'), false);
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'hub-first', 'A partial directory is not proof of Hub model deletion');
  await js('homeCatalog=completeHomeCatalog;ComposeModelPicker.refresh(true)');
  assert.equal(await js('ComposeModelPicker.ready()'), true);
  await js('homeCatalog.usable=homeCatalog.usable.filter(row=>row.name!=="hub-first");ComposeModelPicker.refresh(true)');
  assert.equal(await js('ComposeModelPicker.value().modelName'), local);
  assert.equal(await js('document.querySelector("#cpModelName").textContent'), '本机优先模型');
  mark('Multiple models choose local first; valid choices and Hub choices in partial catalogs are preserved; confirmed deletion selects a replacement');

  assert.equal(await fresh(catalog(local, 'Private model', true), 'codex'), true);
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'account-codex');
  assert.equal(await js('document.querySelector("#cpModelPop").innerHTML.includes(' + JSON.stringify(local) + ')'), false);
  await click('#cpModelBtn'); await click('[data-native-list]');
  assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-native-model]"),e=>e.dataset.nativeModel)'), ['account-codex', 'other-account-model']);
  await click('[data-native-model="other-account-model"]');
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'other-account-model');
  mark('Codex selects the first account model, allows switching to another listed model and excludes device-owned managed models');
  assert.equal(await fresh({ usable: [{ name: local, localOnly: true }, { name: 'cloud-hub', label: 'Cloud Hub' }] }, 'pi', 'cloud'), true);
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'cloud-hub');
  assert.equal(await js('document.querySelector("#cpModelPop").innerHTML.includes(' + JSON.stringify(local) + ')'), false);
  mark('Cloud new conversations filter device-owned models before choosing their sole Hub model');
  await js(`window.finishOldHomeCatalog=null;SoduWorkAPI.myModels=()=>new Promise(resolve=>finishOldHomeCatalog=resolve);
    homeLocation='local';ComposeModelPicker.resetNewDraft();void 0;`);
  await until('typeof finishOldHomeCatalog==="function"');
  await js(`homeOwner='fixture-owner-b';homeCatalog=${JSON.stringify(catalog('new-owner-model', 'New owner model'))};
    SoduWorkAPI.myModels=async()=>structuredClone(homeCatalog);dispatchEvent(new Event('soduwork-data-scope-changed'));void 0;`);
  assert.equal(await js('ComposeModelPicker.ready()'), true);
  await js(`finishOldHomeCatalog(${JSON.stringify(catalog(local, 'Previous owner private model', true))});void 0;`);
  await delay(50);
  assert.equal(await js('ComposeModelPicker.value().modelName'), 'new-owner-model');
  assert.equal(await js('document.querySelector("#cpModelName").textContent'), 'New owner model');
  mark('A late prior-account catalog cannot overwrite the new owner selection');
  assert.deepEqual(await js('fixtureErrors'), []); assert.deepEqual(report.network, []);
  report.ok = true;
}).catch(async error => {
  report.error = String(error.stack || error); console.error(report.error);
  report.diagnostics = await js('({errors:fixtureErrors,calls:fixtureCalls,sends:homeSends,body:document.body.innerText})').catch(() => null);
})
  .finally(() => {
    const cleanupErrors = [];
    try { win?.destroy(); } catch (error) { cleanupErrors.push(String(error.stack || error)); }
    report.cleanup = { ok: !cleanupErrors.length, errors: cleanupErrors };
    if (!report.cleanup.ok) report.ok = false;
    try { fs.writeFileSync(path.join(output, 'home-compose-single-model.json'), JSON.stringify(report, null, 2)); }
    catch (error) { console.error(error); app.exit(1); return; }
    console.log(JSON.stringify({ ok: report.ok, cases: report.cases.length, error: report.error || null }));
    app.exit(report.ok ? 0 : 1);
  });
