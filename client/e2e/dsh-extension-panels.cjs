'use strict';

// Offline renderer fixture. No user profile, external bundles or Agent calls.
const electron = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const tempRoot = path.resolve(require('node:os').tmpdir());
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const scratch = fs.mkdtempSync(path.join(tempRoot, 'sw-extension-panel-'));
  try {
    env.SODUWORK_EXTENSION_PANEL_FIXTURE = scratch;
    const result = require('node:child_process').spawnSync(electron, [__filename, ...process.argv.slice(2)], {
      env, stdio: 'inherit', timeout: 60000, windowsHide: true,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (path.dirname(scratch) === tempRoot) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 });
  }
  return;
}

const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { Context } = require('@cordisjs/core');
const { app, BrowserWindow } = electron;
const temp = process.env.SODUWORK_EXTENSION_PANEL_FIXTURE;
assert.ok(temp && path.dirname(temp) === tempRoot && /^sw-extension-panel-[\w-]+$/.test(path.basename(temp)));
const root = path.resolve(__dirname, '..');
app.setPath('userData', path.join(temp, 'profile'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
async function exercise() {
  const ctx = new Context();
  const plugins = require('../main/desktop-plugins/manager.cjs').createDesktopPlugins(ctx);
  ctx.set('soduWorkDshPlugins', {});
  require('../main/desktop-plugins/ui-extensions.cjs').register(plugins);
  require('../main/desktop-plugins/dsh-ui.cjs').register(plugins);
  await plugins.idle();
  const pluginName = '@example/dsh-plugin-notes', pluginId = 'local:soduwork-dsh-scope-demo';
  const status = {
    available: true, running: true, version: '0.3.0', installed: [
      { name: pluginName, version: '1.0.0', enabled: true },
      { name: '@example/dsh-calendar', version: '1.1.0', enabled: false },
    ],
    tools: ['列出便签，查看标题与置顶状态。', '根据编号阅读一条便签。', '新建便签，可填写标题和正文。', '修改指定便签的标题、正文或颜色。']
      .map((description, i) => ({ pluginName, name: 'extension.notes_' + ['list', 'get', 'create', 'update'][i], description })),
  };
  status.panels = ctx.get('soduWorkUiExtensions').panels('dsh', { ...status, selections: [{ pluginName, pluginId }] });
  const css = ['theme/variables.css', 'theme/buttons.css', 'components/panels/panels-capabilities.css',
    'components/panels/capability-hub.css', 'components/panels/panels-chat.css', 'components/panels/chat-plugin-mention.css',
    'theme/box-theme.css', 'theme/enlarged-theme.css'];
  const scripts = ['core/skin-registry.js', 'components/panels/extension-panel.js',
    'components/panels/dsh-market-panel.js', 'components/panels/dsh-extensions.js', 'components/panels/panels-capabilities.js',
    ...['chat-dom-patch', 'panels-chat-tools', 'chat-output-links', 'chat-workspace-info', 'chat-workspace-split',
      'chat-workspace-controls', 'panels-chat-workspace', 'compose-candidate-navigation', 'chat-plugin-mention-model',
      'chat-plugin-mention'].map(name => 'components/panels/' + name + '.js')];
  const fixture = path.join(temp, 'index.html');
  fs.writeFileSync(fixture, '<!doctype html><html lang="zh-CN" data-desk-panel="workspace"><meta charset="utf-8">' +
    '<base href="' + pathToFileURL(root + path.sep).href + '">' +
    css.map(file => '<link rel="stylesheet" href="' + file + '">').join('') +
    '<style>*{box-sizing:border-box}body{margin:0;background:var(--bg-1);font-family:var(--font-ui)}</style><body>' +
    scripts.map(file => '<script src="' + file + '"></script>').join(''));
  const win = new BrowserWindow({ width: 960, height: 800, show: false, useContentSize: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  const run = js => win.webContents.executeJavaScript(js);
  const shot = async name => {
    if (!process.argv[2]) return;
    await new Promise(resolve => setTimeout(resolve, 160));
    fs.mkdirSync(process.argv[2], { recursive: true });
    fs.writeFileSync(path.join(process.argv[2], name + '.png'), (await win.webContents.capturePage()).toPNG());
  };
  try {
    await win.loadFile(fixture);
    // Simulate window focus in the hidden fixture without stealing desktop focus.
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    const skins = await run(`(async () => {
      window.soduWorkAPI = { dshExtensions: { request: async action =>
        action === 'status' ? {ok: true, data: ${JSON.stringify(status)}} : {ok:false} } };
      window.WorkspaceHost = {open: (...args) => window.opened = args};
      window.pick = name => document.querySelector('[data-dsh="' + name + '"]');
      window.skin = s => Object.assign(document.documentElement.dataset,
        {theme:s.palette, skin:s.material, character:s.character});
      const skins = SkinRegistry.BUILTIN_SKINS.filter(s => !s.legacy);
      skin(skins[0]);
      await SoduWorkCapabilities.openDshExtensions();
      return skins;
    })()`);
    assert.ok(skins.some(s => s.id === 'box-biz'));
    assert.equal(await run("document.querySelector('#capModalTitle .cap-dsh-labs')?.textContent"), '实验室');
    if (process.env.SODUWORK_TEST_DSH_MARKET_UI === '1') {
      await require('./dsh-market-ui.cjs')({ win, run, shot, skins, temp });
      return;
    }
    await shot('installed');
    await run("pick('details').focus();pick('details').click()");
    assert.equal(await run("document.activeElement.dataset.dsh"), 'back');
    for (const type of ['keyDown', 'keyUp']) {
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    }
    assert.equal(await run("document.activeElement.dataset.dsh"), 'retry');
    assert.equal(await run("document.querySelectorAll('.sw-extension-view li').length"), 4);
    for (const s of [...skins, skins[0]]) {
      const metrics = await run(`(() => {
        skin(${JSON.stringify(s)});
        const btn = pick('compose'), style = getComputedStyle(btn);
        const pane = document.querySelector('.cap-modal'), body = document.querySelector('.dsh-scroll');
        const rect = btn.getBoundingClientRect();
        const badge = document.querySelector('#capModalTitle .cap-dsh-labs').getBoundingClientRect();
        return { gradient: style.backgroundImage.includes('gradient'),
          labs: badge.width > 0 && badge.right <= document.querySelector('#capModalClose').getBoundingClientRect().left,
          fits: pane.scrollWidth <= pane.clientWidth && body.scrollWidth <= body.clientWidth &&
            rect.width > 0 && rect.bottom <= innerHeight && rect.right <= innerWidth &&
            Math.abs(innerWidth - pane.getBoundingClientRect().right) < 2,
          focus: getComputedStyle(document.activeElement).outlineStyle !== 'none' };
      })()`);
      assert.ok(metrics.fits && metrics.focus && metrics.labs, s.id + JSON.stringify(metrics));
      if (s.id === 'box-biz') { assert.ok(metrics.gradient); await shot('multicolor'); }
    }
    await shot('details');
    win.setContentSize(380, 550);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(await run("document.querySelector('.cap-modal').scrollWidth <= innerWidth && pick('compose').getBoundingClientRect().bottom <= innerHeight"), true);
    await run("pick('compose').click()");
    assert.deepEqual(await run('window.opened'), ['create', { newSession: true, pluginTrial: true, pluginId }]);
    assert.ok(await run("document.querySelector('#capModalLayer').hidden"));
    // Exercise the existing conversation picker and workbench with that exact selection.
    win.setContentSize(1200, 720);
    await run(`(async () => {
      const root = document.createElement('div');
      root.className = 'nchat';
      root.innerHTML = '<div class="nchat-stage"><main class="nchat-main"><textarea>draft</textarea></main></div>';
      document.body.appendChild(root);
      ChatWorkbench.bind(root, () => ({ ref: 'sample' }));
      const input = root.querySelector('textarea');
      const item = { pluginId: window.opened[1].pluginId, name: 'DSH · Notes', builtIn: true, personal: true };
      const picker = ChatPluginMention.create({ input, host: input.parentNode, catalog: () => ({ items: [item] }) });
      await picker.select(item.pluginId, () => true, { keepText: true });
      root.querySelector('.nplugin-extension').click();
    })()`);
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.ok(await run(`(() => {
      const body = document.querySelector('.ncw-extension-panel');
      return body?.querySelectorAll('li').length === 4 && body.clientHeight > 0 &&
        body.getBoundingClientRect().left > innerWidth / 4 && body.scrollWidth <= body.clientWidth &&
        document.querySelector('.nchat textarea').value === 'draft';
    })()`));
    await run("dispatchEvent(new CustomEvent('soduwork:plugins-changed', { detail: { dshChanged: true } }))");
    assert.equal(await run("ChatWorkbench.state().has"), false);
    console.log('DSH drawer, focus, narrow layout, draft action and chat side panel passed:', skins.map(s => s.id));
  } finally {
    win.destroy();
    await plugins.dispose();
    await ctx.stop();
  }
}
app.whenReady().then(exercise).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
