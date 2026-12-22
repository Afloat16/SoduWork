'use strict';
// Isolated Electron rendering of the production rail. No backend or user profile.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const output = process.argv[2];
if (!output || !path.isAbsolute(output)) throw Error('Absolute evidence directory required');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-rail-art-')));
const client = path.resolve(__dirname, '..');
const asset = p => pathToFileURL(path.join(client, p)).href;
const keys = ['home', 'apps', 'history', 'skills', 'schedules', 'library'];
let win;
const report = { ok: false, cases: [] };
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, width: 1280, height: 850, webPreferences: {
    offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false,
  } });
  const errors = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  const files = ['components/workspace/workspace-chat-history.js', 'components/workspace/workspace-chat-list.js', 'components/workspace/workspace-shell.js'];
  const html = '<!doctype html><html data-desk-panel="workspace" data-skin="flat"><head><meta charset="utf-8">' +
    '<base href="' + asset('desk.html') + '">' +
    ['theme/variables.css', 'theme/buttons.css', 'components/workspace/workspace-shell.css', 'theme/box-theme.css'].map(p => '<link rel="stylesheet" href="' + asset(p) + '">').join('') +
    '</head><body><script>window.errors=[];addEventListener("error",e=>errors.push(e.message));window.opens=[];window.WorkspaceHost={open:key=>{opens.push(key);WorkspaceShell.setActive(key)}};</script>' +
    files.map(p => '<script src="' + asset(p) + '"></script>').join('') +
    '<script>WorkspaceShell.mount();WorkspaceShell.setActive("apps");</script></body></html>';
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html), { baseURLForDataURL: asset('desk.html') });
  const js = (fn, arg) => win.webContents.executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(arg ?? null) + ')');
  await js(async () => { await Promise.all([...document.images].map(i => i.decode().catch(() => {}))); });
  assert.deepEqual(await js(() => errors), []);
  const home = await js(() => {
    const rail = document.querySelector('#wsRail').getBoundingClientRect();
    const chat = document.querySelector('[data-rail-view="create"]');
    const box = chat.getBoundingClientRect();
    const apps = document.querySelector('[data-rail-view="apps"]').getBoundingClientRect();
    const split = (box.bottom + apps.top) / 2;
    const xs = [rail.left + 1, box.left + box.width / 2, rail.right - 1];
    const ys = [rail.top + 1, box.top + box.height / 2, split - 1, split, apps.top];
    const hits = ys.map(y => xs.map(x => document.elementFromPoint(x, y).closest('[data-rail-view]')?.dataset.railView));
    // An async capability update can arrive while the mouse button is held.
    chat.addEventListener('mousedown', () => WorkspaceShell.refreshNav(), { once: true });
    return { hits, x: xs[1], y: ys[1] };
  });
  for (const type of ['mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, x: home.x, y: home.y, button: 'left', clickCount: 1 });
  }
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(await js(() => opens), ['create'], 'navigation refresh preserves a single click from Apps to chat');
  assert.deepEqual(home.hits, ['create', 'create', 'create', 'apps', 'apps'].map(view => [view, view, view]));
  report.cases.push('Chat and Apps share the gap evenly and a click survives navigation refresh');
  for (const skin of ['flat', 'box']) {
    for (const theme of ['light', 'dark']) {
      await js(({ skin, theme }) => { document.documentElement.dataset.skin = skin; document.documentElement.dataset.theme = theme; }, { skin, theme });
      for (const key of keys) {
        const view = key === 'home' ? 'create' : key;
        await js(() => WorkspaceShell.setActive('account'));
        const before = await js(key => {
          const i = document.querySelector('.ws-icon-solid[data-icon="' + key + '"]');
          const line = i.closest('button').querySelector('.ws-icon-line');
          const r = line.getBoundingClientRect(), b = i.closest('button').getBoundingClientRect();
          const loaded = i instanceof HTMLImageElement ? i.complete && i.naturalWidth > 0 : !!i.querySelector('path');
          const gradient = line.querySelector('linearGradient');
          const rim = line.querySelector('linearGradient[id$="-rim"]');
          const paint = getComputedStyle(line.querySelector('g'));
          const originalGift = line.querySelector('circle') && line.querySelector('rect[transform]') &&
            line.querySelectorAll('path').length === 3 && i.querySelectorAll('rect').length === 4;
          return { loaded, imageDisplay: getComputedStyle(i).display,
            lineDisplay: getComputedStyle(line).display,
            painted: key === 'apps' ? originalGift :
              gradient && paint.fill.includes('#' + gradient.id) &&
              new Set([...gradient.children].map(stop => getComputedStyle(stop).stopColor)).size === 2 &&
              [...gradient.children].every(stop => Number(getComputedStyle(stop).stopOpacity) < 0.5),
            raised: !!rim && paint.stroke.includes('#' + rim.id),
            width: r.width, height: r.height, inside: r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom };
        }, key);
        assert.equal(before.loaded, true, key + ' loads');
        assert.equal(before.imageDisplay, 'none'); assert.equal(before.lineDisplay, 'block');
        assert.equal(before.painted, true, key === 'apps' ? 'original apps gift' : key + ' has a translucent local gradient');
        assert.equal(before.raised, key !== 'apps' && key !== 'schedules', key + ' edge treatment');
        const size = key === 'apps' ? 20 : 22;
        assert.equal(before.width, size); assert.equal(before.height, size); assert.equal(before.inside, true);
        const pos = await js(view => {
          const r = document.querySelector('.ws-rail-top [data-rail-view="' + view + '"]').getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }, view);
        win.webContents.sendInputEvent({ type: 'mouseDown', ...pos, button: 'left', clickCount: 1 });
        win.webContents.sendInputEvent({ type: 'mouseUp', ...pos, button: 'left', clickCount: 1 });
        await new Promise(r => setTimeout(r, 30));
        const after = await js(key => {
          const i = document.querySelector('.ws-icon-solid[data-icon="' + key + '"]');
          const r = i.getBoundingClientRect();
          return { imageDisplay: getComputedStyle(i).display, width: r.width, height: r.height,
            lineDisplay: getComputedStyle(i.closest('button').querySelector('.ws-icon-line')).display,
            current: i.closest('button').getAttribute('aria-current'), opened: opens.at(-1) };
        }, key);
        assert.equal(after.imageDisplay, 'block'); assert.equal(after.lineDisplay, 'none');
        assert.equal(after.width, size); assert.equal(after.height, size);
        assert.equal(after.current, 'page'); assert.equal(after.opened, view);
      }
      report.cases.push(skin + '/' + theme + ': original gift, five outlines, selected artwork, 20/22px bounds and mouse navigation pass');
    }
  }
  await js(() => WorkspaceShell.setActive('account'));
  const settings = await js(() => [...document.querySelectorAll('#wsNav button[data-view]')].map(button => {
    const icon = button.querySelector('.ws-settings-icon[aria-hidden="true"][focusable="false"]');
    const r = icon.getBoundingClientRect(), b = button.getBoundingClientRect();
    const face = icon.querySelector('radialGradient, linearGradient');
    const rim = icon.querySelector('linearGradient[id$="-rim"]');
    const paint = getComputedStyle(icon.querySelector('g'));
    return { key: button.dataset.view, width: r.width, height: r.height,
      painted: face && rim && document.getElementById(face.id) === face && document.getElementById(rim.id) === rim &&
        paint.fill.includes('#' + face.id) && paint.stroke.includes('#' + rim.id) && icon.getBBox().width > 0,
      aligned: Math.abs(r.top + r.height / 2 - b.top - b.height / 2) < 1 && r.right < button.querySelector('span').getBoundingClientRect().left };
  }));
  assert.equal(settings.length, 12);
  assert.deepEqual(settings.slice(-4).map(item => item.key), ['settings', 'skin', 'companions', 'shortcuts']);
  for (const icon of settings) {
    assert.equal(icon.width, 18, icon.key);
    assert.equal(icon.height, 18, icon.key);
    assert.ok(icon.painted, icon.key);
    assert.ok(icon.aligned, icon.key);
    const selected = await js(key => {
      WorkspaceShell.setActive(key);
      return [...document.querySelectorAll('#wsNav .active, #wsNav [aria-current]')]
        .map(item => [item.dataset.view, item.classList.contains('active'), item.getAttribute('aria-current')]);
    }, icon.key);
    assert.deepEqual(selected, [[icon.key, true, 'page']]);
  }
  report.cases.push('Settings: all 12 icons align at 18px and expose the selected page');
  for (const [selector, expected] of [
    ['.ws-rail-settings', 'settings'], ['#wsRailMine', 'account'],
    ['#wsNav [data-view="models"]', 'settings'], ['#wsNav [data-view="account"]', 'account'],
    ['.ws-rail-notices', 'notices'], ['#wsRailMine', 'account'], ['.ws-rail-settings', 'settings'],
  ]) {
    const current = await js(selector => {
      document.querySelector(selector).click();
      WorkspaceShell.refreshNav();
      return [...document.querySelectorAll('#wsRail .active, #wsRail [aria-current]')]
        .map(item => [item.dataset.railView, item.classList.contains('active'), item.getAttribute('aria-current')]);
    }, selector);
    assert.deepEqual(current, [[expected, true, 'page']], selector);
  }
  report.cases.push('Avatar, settings and notifications each select only their own rail button');
  // Review sheet reuses the real mounted button DOM, SVG files and production CSS.
  await js(() => {
    const rail = [...document.querySelectorAll('.ws-rail-top > button[data-rail-view]')];
    const names = rail.map(b => b.getAttribute('aria-label'));
    const buttons = rail.map(b => b.outerHTML);
    const rows = (id, selected = false) => '<div class="samples">' + buttons.map((b, i) => {
      const markup = b.replaceAll('ws-art-', id + '-ws-art-')
        .replace('ws-rail-button', selected ? 'ws-rail-button active' : 'ws-rail-button');
      return '<div class="sample ws-rail-top">' + markup + '<label>' + names[i] + '</label></div>';
    }).join('') + '</div>';
    document.documentElement.removeAttribute('data-desk-panel');
    Object.assign(document.documentElement.dataset, { skin: 'box', character: 'box', theme: 'vivid' });
    document.body.innerHTML = '<main><small>SoduWork · 五彩盒子</small><h1>工作区导航</h1>' +
      '<section class="large"><h2>常态</h2>' + rows('rest') + '</section>' +
      '<section class="color"><h2>选中</h2>' + rows('active', true) + '</section>' +
      '<div class="pair"><section><h2>浅色背景 · 实际尺寸</h2>' + rows('light') + '</section>' +
      '<section class="dark"><h2>深色背景 · 实际尺寸</h2>' + rows('dark') + '</section></div></main>';
    const style = document.createElement('style');
    style.textContent = 'body{margin:0;background:#f4f5f7;color:#202633;font-family:"Microsoft YaHei",sans-serif}main{padding:38px 48px}small{color:#7a8390;font-size:14px}h1{margin:10px 0;font-size:34px}p{color:#737d8b;margin:0 0 26px}h2{font-size:16px;margin:0 0 18px;font-weight:500;color:#7a8390}section{background:#fff;border-radius:18px;padding:22px 28px;margin-bottom:18px}.samples{display:flex;justify-content:space-around;gap:24px}.sample{display:flex;flex-direction:column;align-items:center;gap:10px}label{font-size:14px;color:#747c89}html[data-skin] .samples .ws-rail-button{background:transparent;border:0;box-shadow:none;pointer-events:none}.large .ws-rail-button,.color .ws-rail-button{width:94px;height:80px}.large .ws-rail-button .ws-icon-line,.color .ws-rail-button .ws-icon-solid{width:70px;height:70px}.pair{display:grid;grid-template-columns:1fr 1fr;gap:20px}.pair section{padding:24px}.dark{background:#252a34}.dark h2,.dark label{color:#adb5c3}html[data-skin] .dark .ws-rail-button{color:#adb5c3}';
    document.head.append(style);
  });
  await js(async () => { await Promise.all([...document.images].map(i => i.decode())); });
  win.webContents.invalidate();
  await new Promise(r => setTimeout(r, 250));
  fs.writeFileSync(path.join(output, 'sidebar-outline-preview.png'), (await win.webContents.capturePage()).toPNG());
  assert.deepEqual(errors, []);
  report.ok = true;
}).catch(e => { report.error = e.stack; process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (win) win.destroy(); app.exit(report.ok ? 0 : 1);
});
