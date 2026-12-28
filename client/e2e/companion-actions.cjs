'use strict';

// Real pet handlers and web contents, isolated inputs and navigation receipts.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[key];
  const result = require('node:child_process').spawnSync(electron, [__filename, ...process.argv.slice(2)],
    { env, windowsHide: true, stdio: 'inherit', timeout: 30000 });
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = electron;
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-companion-actions-'));
const client = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(client, file), 'utf8');
const index = read('index.html');
const settings = read('components/settings/settings.js');
const scripts = [...index.matchAll(/<script src="([^"]+)"><\/script>/g)]
  .filter(([, file]) => /^(components\/(pet|companion-3d)\/|core\/(electron|win-bridge|requirements|skin-registry)\.js|components\/(panels\/panels-misc|skin-manager\/skin-(?:art|model))\.js)/.test(file))
  .map(([tag]) => tag).join('\n');
app.setPath('userData', path.join(root, 'profile'));
const html = path.join(root, 'index.html');
fs.writeFileSync(html, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <base href="${pathToFileURL(client + path.sep).href}">
  ${index.match(/<link rel="stylesheet".*?>/g).join('\n')}
  <style>body { background: #f5f7fa; }</style></head><body>
  ${index.slice(index.indexOf('<div class="stage">'), index.indexOf('<!-- Load scripts in dependency order. -->'))}
  <script>
    const errors = [], routes = [], saved = [], pet = document.getElementById('pet');
    addEventListener('error', e => errors.push(e.message));
    const cfg = { petVisible:true, dockVisible:true, tasksOn:true, hubX:132, hubY:207, petStyleId:'office-hamster' };
    const tasks = [{id:'req-2',status:'doing',requirementStage:'reviewing',canReview:true}];
    const notices = [{id:'latest',taskId:'req-2'}, {id:'review:shown',taskId:'req-1'}];
    let refreshes = 0;
    const Store = { _cfg: cfg, refreshTasks: async () => { refreshes++; } };
    const noticeUnread = () => notices.length;
    const saveCfg = (...fields) => saved.push(fields);
    let priority = [], notify;
    window.soduWorkAPI = {
      openDeskWindow: route => routes.push(route),
      onCompanionActivity: callback => {notify=callback},
      setOverlayShape: (input, visual, targets) => {priority=targets},
      setIgnoreMouseEvents() {}, setAlwaysOnTop() {}
    };
    ${settings.slice(settings.indexOf('function applyPetVisible()'), settings.indexOf('/* Refresh dock visibility'))}
  </script>${scripts}</body></html>`);

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function run() {
  const win = new BrowserWindow({ width: 512, height: 340, useContentSize: true, show: false,
    webPreferences: { sandbox: true, offscreen: true, backgroundThrottling: false } });
  const wc = win.webContents;
  wc.on('paint', () => {});
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_, cb) => cb({ cancel: true }));
  const js = code => wc.executeJavaScript(code);
  async function click(selector, button = 'left', count = 1) {
    const point = await js(`(() => {
      const el = document.querySelector('${selector}');
      const r = el.getBoundingClientRect(), x = Math.round(r.left + r.width/2), y = Math.round(r.top + r.height/2);
      if (!el.contains(document.elementFromPoint(x,y))) throw Error('Hit test failed for ${selector}');
      if (!priority.some(t => x >= t.x && x < t.x + t.width && y >= t.y && y < t.y + t.height)) throw Error('Missing native target ${selector}');
      return { x, y };
    })()`);
    wc.sendInputEvent({ type:'mouseMove', ...point });
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, button, clickCount:count, ...point });
    await pause(180);
  }
  async function capture(name) {
    if (!process.argv[2]) return;
    fs.mkdirSync(process.argv[2], { recursive: true });
    fs.writeFileSync(path.join(process.argv[2], name + '.png'), (await wc.capturePage()).toPNG());
  }
  try {
    await win.loadFile(html);
    // Keep the offscreen keyboard check independent of the user's active window.
    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled:true });
    await js("applyPetVisible(); updatePet(); showPetNotice('需求已交付，请验收。', 15000, 'review:shown')");
    assert.ok(await js('petActionBadge.hidden && refreshes === 1'));
    await js("tasks.push({id:'req-1',status:'done',canReview:true,canViewExecution:false,reviewRequestId:'shown',reviewArtifactId:'v1'}); updatePet()");
    await pause(1300);
    assert.deepEqual(await js('errors'), []);
    await capture('badges');
    // Separate renderers share storage. Deliberately omit the usual IPC notification.
    const settingsPage = path.join(root, 'settings.html');
    fs.writeFileSync(settingsPage, `<!doctype html><base href="${pathToFileURL(client + path.sep).href}">
      <script>const cfg = {}; function saveCfg() { localStorage.setItem('soduwork_work_cfg_v5', JSON.stringify(cfg)); }</script>
      <script src="components/pet/companion-registry.js"></script>
      <script src="components/skin-manager/skin-model.js"></script>`);
    const picker = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true } });
    try {
      await picker.loadFile(settingsPage);
      for (const id of ['box-biz', 'office-hamster']) {
        assert.equal(await picker.webContents.executeJavaScript(`applyPetStyle(${JSON.stringify(id)})`), true);
        const mounted = () => js("cfg.petVisible && pet.dataset.companionId === cfg.petStyleId && " +
          "(CompanionHost.activeId || pet.dataset.companionId) === " + JSON.stringify(id));
        for (let attempt = 0; attempt < 80 && !await mounted(); attempt++) await pause(25);
        assert.ok(await mounted(), 'The active overlay must follow ' + id + ' without reopening');
        const dynamic = id === 'office-hamster';
        assert.equal(await js("pet.classList.contains('companion-active')"), dynamic);
        assert.equal(await js('CompanionHost.activeId'), dynamic ? id : null);
        // Let Chromium present the new companion before capturing the offscreen frame.
        await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
        await capture('live-' + id);
      }
      assert.deepEqual(await js('saved'), []);
    } finally { picker.destroy(); }
    await click('#petActionBadge');
    assert.deepEqual(await js('routes.splice(0)'), [{ panel:'workspace', view:'history', requirementId:'req-1',
      focusApproval:true, reviewRequestId:'shown', reviewArtifactId:'v1' }]);
    await click('#petUnreadBadge');
    assert.deepEqual(await js('routes.splice(0)'), [{ panel:'workspace', view:'notices' }]);
    await click('#pet', 'right');
    assert.deepEqual(await js('routes'), []);
    assert.deepEqual(await js('[...ctxMenu.children].map(el => el.innerText.trim())'), ['设置', '隐藏桌面伙伴']);
    await capture('menu');
    await js("Object.assign(document.documentElement.dataset, {theme:'vivid',character:'box',skin:'box'})");
    wc.sendInputEvent({ type:'keyDown', keyCode:'Down' });
    wc.sendInputEvent({ type:'keyUp', keyCode:'Down' });
    await pause(180);
    await capture('menu-focus');
    const theme = await js("getComputedStyle(ctxMenu).getPropertyValue('--action-primary')");
    assert.match(theme, /linear-gradient/);
    assert.equal(await js('document.activeElement?.dataset.companionAction'), 'settings');
    assert.equal(await js("document.activeElement.matches(':focus-visible')"), true);
    await click('[data-companion-action=settings]');
    assert.deepEqual(await js('routes.splice(0)'), [{ panel:'workspace', view:'companions' }]);
    await js("hidePetBubble(); tasks.splice(0,tasks.length,{id:'req-3',status:'done',requirementStage:'delivered',canReview:true,reviewedAt:null}); updatePet()");
    await click('#petActionBadge');
    assert.deepEqual(await js('routes.splice(0)'), [{ panel:'workspace', view:'history', requirementId:'req-3',
      focusApproval:true, reviewRequestId:'direct:req-3' }]);
    await js("tasks.length=0; notices.length=0; hidePetBubble(); updateNoticeBadge(); updatePet()");
    assert.ok(await js('petActionBadge.hidden && petUnreadBadge.hidden'));
    await js("notify({key:'local:runtime',state:'waiting',chatId:'chat-123'})");
    await pause(240);
    await click('#petActionBadge');
    assert.deepEqual(await js('routes.splice(0)'), [{ panel:'workspace', view:'create', tab:'chat', chatId:'chat-123' }]);
    await js("notify({key:'local:runtime',state:'complete'}); cfg.petStyleId='mint-mailbox'; updatePet()");
    await pause(600);
    await click('#pet'); await click('#pet', 'left', 2);
    assert.deepEqual(await js('routes'), []);
    await click('#pet', 'right');
    await click('[data-companion-action=hide]');
    assert.ok(await js("!cfg.petVisible && cfg.dockVisible && edgeDock.classList.contains('show') && !ctxMenu.classList.contains('show')"));
    assert.deepEqual(await js('saved'), [['petVisible']]);
    assert.equal(await js('refreshes'), 1);
    assert.deepEqual(await js('errors'), []);
    console.log('Companion menu, unread count, review, conversation and static orb passed.');
  } finally { win.destroy(); }
}
app.whenReady().then(run).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
