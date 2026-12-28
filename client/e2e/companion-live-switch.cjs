'use strict';

// Run with node e2e/companion-live-switch.cjs. Use the production overlay,
// preload and heartbeat with an isolated profile and a separate settings window.
const electron = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-live-pet-')));
  try {
    const child = require('node:child_process').spawnSync(electron, [__filename, root], {
      env, windowsHide: true, stdio: 'inherit', timeout: 60000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
} else {
  const { app, BrowserWindow, ipcMain, screen, session, nativeImage } = electron;
  const { pathToFileURL } = require('node:url');
  const assert = require('node:assert/strict');
  const root = path.join(process.argv[2], 'overlay'), client = path.resolve(__dirname, '..');
  fs.mkdirSync(root);
  app.setPath('userData', path.join(root, 'profile'));
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, label) {
    const end = Date.now() + 6000;
    while (Date.now() < end) { if (await check()) return; await delay(35); }
    throw Error('Timed out waiting for ' + label);
  }

  app.whenReady().then(async () => {
    app.dock?.hide();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_, done) => done({ cancel: true }));
    for (const channel of ['window-get-companion-activity', 'access-preferences-get', 'pi-session-workdir',
      'hub-connection-info', 'client-update-status', 'work-root-default', 'notification-present']) {
      ipcMain.handle(channel, () => null);
    }
    const preload = path.join(root, 'preload.js');
    fs.copyFileSync(path.join(client, 'preload.js'), preload);
    const base = `<base href="${pathToFileURL(client + path.sep).href}">`;
    const initial = { petStyleId: 'soduwork-logo', petVisible: false, dockVisible: false, hubX: 100, hubY: 100 };
    const seed = `<script>localStorage.setItem('soduwork_work_cfg_v5', JSON.stringify(${JSON.stringify(initial)}))</script>`;
    const index = fs.readFileSync(path.join(client, 'index.html'), 'utf8');
    fs.writeFileSync(path.join(root, 'index.html'), index.replace('<head>', '<head>' + base + seed));
    fs.writeFileSync(path.join(root, 'settings.html'), `<!doctype html>${base}
      <script>
        const cfg = JSON.parse(localStorage.getItem('soduwork_work_cfg_v5'));
        function saveCfg() {
          localStorage.setItem('soduwork_work_cfg_v5', JSON.stringify(cfg));
          soduWorkAPI.broadcast('cfg');
        }
      </script>
      <script src="components/pet/companion-registry.js"></script>
      <script src="components/skin-manager/skin-model.js"></script>`);
    const controller = require('../main/desktop-overlay.cjs').create({ app, BrowserWindow, ipcMain, screen,
      getRendererRoot: () => root, getIcon: () => nativeImage.createEmpty(), translate: value => value });
    const overlay = controller.createWindow(), wc = overlay.webContents;
    const picker = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true, preload } });
    const inspect = code => wc.executeJavaScript(code);
    const select = code => picker.webContents.executeJavaScript(code);
    ipcMain.on('soduwork-work-broadcast', (event, kind) => {
      if (event.sender === picker.webContents) wc.send('soduwork-work-broadcast', kind, null);
    });
    // Losing the first resume used to leave every subsequent character on the logo.
    const send = wc.send.bind(wc);
    let dropped = false;
    wc.send = (channel, ...args) => {
      if (!dropped && channel === 'overlay-companion-visibility' && args[0] === true) {
        dropped = true;
        return;
      }
      return send(channel, ...args);
    };
    try {
      await until(() => !wc.isLoading() && inspect('window.CompanionHost?.nativeVisible === false'), 'initial hidden overlay');
      await picker.loadFile(path.join(root, 'settings.html'));
      await select("cfg.petVisible = true; applyPetStyle('red-panda')");
      await until(() => dropped && overlay.isVisible(), 'lost resume notification');
      const ids = await select('CompanionRegistry.list().map(item => item.id)');
      assert.equal(ids.length, 16);
      for (const id of ['red-panda', ...ids]) {
        assert.equal(await select(`applyPetStyle(${JSON.stringify(id)})`), true);
        await until(() => inspect(`(() => {
          const item = CompanionRegistry.current(cfg);
          if (item.id !== ${JSON.stringify(id)} || pet.dataset.companionId !== item.id ||
              !CompanionHost.nativeVisible || !pet.getClientRects().length) return false;
          const visuals = pet.querySelectorAll('.companion-visual');
          const svg = document.getElementById('petSvg');
          if (item.renderer === 'static') return !visuals.length && getComputedStyle(svg).display !== 'none';
          const actor = visuals[0], image = actor?.querySelector('img');
          return CompanionHost.activeId === item.id && visuals.length === 1 && actor.dataset.characterId === item.id &&
            getComputedStyle(svg).display === 'none' && !svg.querySelector('.soduwork-shell') &&
            (actor.querySelector('canvas')?.width > 0 || (image?.naturalWidth > 0 &&
              [item.portrait, item.poses].includes(image.getAttribute('src'))));
        })()`), id);
      }
      controller.hide();
      await until(() => inspect('!CompanionHost.nativeVisible && !CompanionHost.activeId'), 'hidden actor disposal');
      await select("applyPetStyle('office-hamster')");
      await until(() => inspect("pet.dataset.companionId === 'office-hamster'"), 'hidden selection');
      assert.equal(await inspect('CompanionHost.activeId'), null);
      controller.show();
      await until(() => inspect("CompanionHost.activeId === 'office-hamster'"), 'latest actor after resume');
      console.log('PASS lost resume, all 16 live selections, hidden suspension and latest selection on show');
    } finally {
      controller.dispose();
      picker.destroy();
      if (!overlay.isDestroyed()) overlay.destroy();
    }
  }).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
}
