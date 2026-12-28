'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./renderer-source.cjs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { create: createWorkspaceState } = require('../main/workspace-state.cjs');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

test('inbox Escape preserves hosted and standalone pages while legacy overlays still close', () => {
  const source = read('components', 'team', 'inbox.js');
  const start = source.indexOf("document.addEventListener('keydown', (e) => {");
  const end = source.indexOf('\n    });', start) + '\n    });'.length;
  assert.ok(start >= 0 && end > start);
  for (const [page, hosted, prevented, expected] of [
    ['workspace', true, false, 0], ['inbox', false, false, 0],
    ['', false, false, 1], ['', false, true, 0],
  ]) {
    let handler, closed = 0;
    const panel = { classList: { contains: name => name === 'show' || (name === 'workspace-hosted' && hosted) } };
    vm.runInNewContext(source.slice(start, end), {
      document: { documentElement: { dataset: { deskPanel: page } },
        getElementById: () => panel, addEventListener: (_name, callback) => { handler = callback; } },
      closeInboxPanel: () => closed++,
    });
    handler({ key: 'Escape', defaultPrevented: prevented });
    assert.equal(closed, expected, `${page || 'pet'} hosted=${hosted} prevented=${prevented}`);
  }
});

test('tray double click: settings take effect permanently, no transient reveal', () => {
  const main = read('main.js');


  assert.doesNotMatch(main, /_flags\.merge\(\{ dock: true, pet: true \}\)/,
    '双击不得改写用户偏好');
  assert.doesNotMatch(main, /applyDeskFlags\(true, \{ dock: true, pet: true \}\)/,
    '双击不得临时唤回球/竖条');
  assert.doesNotMatch(main, /_deskTransient/, '主进程不得残留临时唤回状态');
  assert.match(main, /openDeskWindow\(\{ panel: 'workspace' \}, null\)/,
    '双击仍要能找回主窗口');
});

function autostartFixture(isPackaged) {
  const source = read('main.js');
  const start = source.indexOf('const AUTOSTART_ARGS');
  const end = source.indexOf('function rendererRoot(', start);
  assert.ok(start >= 0 && end > start);
  const calls = [], files = new Map();
  const context = {
    __dirname: path.resolve(__dirname, '..'), path,
    _installLayout: { launchPath: () => 'launcher' },
    app: {
      isPackaged, getPath: () => 'profile',
      setLoginItemSettings(options) { calls.push({ ...options, args: [...options.args] }); },
      getLoginItemSettings: () => calls.at(-1) || {},
    },
    fs: { existsSync: name => files.has(name), writeFileSync: (name, value) => files.set(name, value) },
    console: { error: (...args) => assert.fail(args.join(' ')) },
  };
  vm.runInNewContext(source.slice(start, end), context);
  return { ...context, calls, files };
}

test('source profiles never register login startup by default but can opt in and out', () => {
  const dev = autostartFixture(false);
  dev.ensureAutostartDefault();
  assert.deepEqual(dev.calls, []);
  assert.equal(dev.files.size, 0);
  dev.setAutostart(true);
  dev.ensureAutostartDefault();
  assert.equal(dev.isAutostartOn(), true);
  dev.setAutostart(false);
  assert.equal(dev.isAutostartOn(), false);
  assert.deepEqual(dev.calls, [true, false].map(openAtLogin => ({
    openAtLogin, path: 'launcher', args: [dev.__dirname],
  })));
});

test('packaged startup registers once and respects a later opt-out', () => {
  const installed = autostartFixture(true);
  installed.ensureAutostartDefault();
  assert.deepEqual(installed.calls, [{ openAtLogin: true, path: 'launcher', args: [] }]);
  assert.equal(installed.files.get(path.join('profile', 'autostart-initialized')), '1');
  installed.setAutostart(false);
  installed.ensureAutostartDefault();
  assert.equal(installed.isAutostartOn(), false);
  assert.equal(installed.calls.length, 2);
});

function trayRecoveryFixture(overlayState) {
  const source = read('main.js'), calls = [], errors = [], targets = [];
  const preferences = { dock: false, pet: false, tray: true };
  const auxiliary = {
    isDestroyed: () => false, isVisible: () => false,
    show: () => assert.fail('Tray actions must use the content-aware overlay controller'),
    showInactive: () => assert.fail('An empty overlay must not be revealed directly'),
    focus: () => assert.fail('An empty overlay must not receive focus'),
  };
  const overlay = {
    window: overlayState === 'missing' ? null : auxiliary,
    emergency: overlayState === 'emergency',
    createWindow() { calls.push('overlay.create'); this.window = auxiliary; },
    show() {
      calls.push('overlay.show');
      if (this.emergency) this.recoverFromEmergency();
      // Empty geometry stays hidden, including while recovery waits for a renderer.
    },
    hide() { calls.push('overlay.hide'); },
    recoverFromEmergency() { calls.push('overlay.recover'); this.emergency = false; },
  };
  class Tray extends EventEmitter {
    setToolTip() {}
    setContextMenu(menu) { this.menu = menu; }
  }
  const context = {
    _desktopOverlay: overlay, Tray, Menu: { buildFromTemplate: value => value },
    _flags: { all: () => ({ ...preferences }), merge: () => assert.fail('Reopening must preserve widget preferences') },
    _nativeText: value => value, isAutostartOn: () => false,
    openDeskWindow: (payload, owner) => targets.push({ ...payload, owner }),
    nativeImage: {}, __dirname: path.resolve(__dirname, '..'), path,
    console: { error: (...args) => errors.push(args) },
    require(name) {
      assert.equal(name, './main/tray-icon.cjs');
      return { createTrayIcon: () => ({}) };
    },
  };
  const revealStart = source.indexOf('function revealSoduWorkSuite(');
  const menuEnd = source.indexOf('const _quitRelaunch', revealStart);
  const trayStart = source.indexOf('function createTray(');
  const trayEnd = source.indexOf('// Use the single-instance lock', trayStart);
  assert.ok(revealStart >= 0 && menuEnd > revealStart && trayStart >= 0 && trayEnd > trayStart);
  vm.runInNewContext(source.slice(revealStart, menuEnd) + source.slice(trayStart, trayEnd), context);
  context.createTray();
  return { tray: context.tray, overlay, calls, errors, targets, preferences,
    menu(label) { context.tray.menu.find(item => item.label === label).click(); } };
}

for (const action of ['click', 'double-click', 'show-menu']) {
  test(`tray ${action} opens the workspace independently of an empty or recovering overlay`, () => {
    for (const state of ['empty', 'emergency', 'missing']) {
      const f = trayRecoveryFixture(state);
      if (action === 'show-menu') f.menu('显示 SoduWork');
      else f.tray.emit(action);
      assert.deepEqual(f.errors, [], state);
      assert.deepEqual(f.targets, [{ panel: 'workspace', owner: null }], state);
      assert.deepEqual(f.preferences, { dock: false, pet: false, tray: true });
      assert.equal(f.overlay.window?.isVisible() || false, false, 'Empty content remains hidden');
      assert.equal(f.calls.filter(call => call === 'overlay.recover').length, state === 'emergency' ? 1 : 0);
      assert.equal(f.calls.includes('overlay.show'), action !== 'click');
      assert.equal(f.calls.includes('overlay.create'), action !== 'click' && state === 'missing');
    }
  });
}

test('the tray and desktop settings use the same name for the companion switch', () => {
  const { tray, preferences } = trayRecoveryFixture('empty');
  const display = tray.menu.find(entry => entry.label === '桌面显示');
  const companion = display.submenu.find(entry => entry.label === '桌面伙伴');
  assert.equal(companion.type, 'checkbox');
  assert.equal(companion.checked, preferences.pet);
  assert.ok(read('desk.html').includes('id="petVisibleChk">' + companion.label + '</label>'));
});

test('tray hide delegates explicit hiding to the overlay controller', () => {
  const f = trayRecoveryFixture('empty');
  f.menu('隐藏 SoduWork');
  assert.deepEqual(f.calls, ['overlay.hide']);
  assert.deepEqual(f.targets, []);
  assert.deepEqual(f.errors, []);
});

test('only an explicit desktop widget enable from settings or tray requests panel recovery', () => {
  const source = read('main.js');
  const ipcMain = new EventEmitter(), sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  let restored = 0;
  const { flags } = deskFlagsFixture();
  const context = {
    ipcMain, _flags: flags, _nativeText: value => value, isAutostartOn: () => false,
    _desktopOverlay: { restorePanel() { restored++; } }, applyDeskFlags() {},
    _workWindows: new Map([['workspace', { webContents: sender }]]),
  };
  const ipc = source.indexOf("ipcMain.on('desk-flags',");
  vm.runInNewContext(source.slice(source.indexOf('function _trayMenu('), source.indexOf('const _quitRelaunch')) +
    source.slice(ipc, source.indexOf('\n});', ipc) + 4), context);
  for (const [index, key] of ['dock', 'pet'].entries()) {
    const enable = { [key]: true, enableWidget: key };
    ipcMain.emit('desk-flags', event, { [key]: true });
    ipcMain.emit('desk-flags', { ...event, senderFrame: {} }, enable);
    ipcMain.emit('desk-flags', { sender: { mainFrame: sender.mainFrame }, senderFrame: sender.mainFrame }, enable);
    ipcMain.emit('desk-flags', event, { [key]: false, enableWidget: key });
    const items = context._trayMenu().find(item => item.label === '桌面显示').submenu.filter(item => item.type === 'checkbox');
    items[index].click({ checked: false });
    items[2].click({ checked: true });
    assert.equal(restored, 2 * index);
    ipcMain.emit('desk-flags', event, enable);
    assert.equal(restored, 2 * index + 1);
    items[index].click({ checked: true });
    assert.equal(restored, 2 * index + 2);
  }
  for (const panel of ['console', 'settings', 'preferences']) {
    context._workWindows = new Map([[panel, { webContents: sender }]]);
    restored = 0;
    ipcMain.emit('desk-flags', event, { pet: true, enableWidget: 'pet' });
    assert.equal(restored, panel === 'console' ? 0 : 1, panel);
  }
});

test('renderer desk-flags receiver writes cfg directly, no transient channel', () => {
  const bridge = read('core', 'win-bridge.js');
  const start = bridge.indexOf('soduWorkAPI.onDeskFlags');
  const onFlags = bridge.slice(start, start + 900);
  assert.doesNotMatch(onFlags, /f\.transient|_deskTransient/,
    '临时唤回通道已退役，不得残留');
  assert.match(onFlags, /if \('dock' in f\) \{ Store\._cfg\.dockVisible = !!f\.dock;/,
    '托盘/设置页改动直接落 cfg 真值');
  assert.match(onFlags, /saveCfg\(\)/, '收到改动必须 saveCfg 持久化');
});

test('desk visibility follows the preference only', () => {
  const settings = read('components', 'settings', 'settings.js');
  const pet = settings.slice(settings.indexOf('function applyPetVisible'), settings.indexOf('function applyDockVisible'));
  /* Pet visibility follows the persisted preference. */
  assert.ok(pet.includes('cfg.petVisible === true'), '球显隐只认偏好');
  assert.doesNotMatch(pet, /_deskTransient/, '球显隐不得认会话覆盖');
  const dock = read('components', 'pet', 'pet-dock.js');
  assert.ok(dock.includes('cfg.dockVisible !== true || cfg.tasksOn === false'),
    '竖条显隐只认偏好');
  assert.doesNotMatch(dock, /_deskTransient/, '竖条显隐不得认会话覆盖');
});

test('transient reveal mechanism is fully retired across the client', () => {
  /* Prevent retired transient desktop visibility state from returning. */
  for (const source of [read('main.js'), read('core', 'win-bridge.js'),
                        read('components', 'settings', 'settings.js'),
                        read('components', 'pet', 'pet-dock.js')]) {
    assert.doesNotMatch(source, /_deskTransient/, '不得残留 _deskTransient');
  }
  const main = read('main.js');
  assert.ok(main.includes('applyDeskFlags(true)'), '托盘菜单仍走显式偏好广播');
});

test('mac dock icon click reveals a minimized workspace, but pet-driven activation does not', () => {
  const main = read('main.js');
  /*
   * On macOS activation, restore, show, and focus a minimized workspace.
   */
  assert.match(main, /app\.on\('activate'\,? ?\(\) => \{[\s\S]*?process\.platform === 'darwin'[\s\S]*?openDeskWindow\(\{ panel: 'workspace' \}, null\)/,
    'activate 必须在 mac 上唤回工作区');
  /*
   * Ignore activation immediately after overlay interaction so clicking the pet does not
   * force workspace navigation.
   */
  assert.match(main, /browser-window-focus/);
  assert.match(main, /_overlayFocusAt/);
  assert.match(main, /overlayEngaged/);





  assert.match(main, /function revealWorkWindow\(win\) \{[\s\S]*?restore\(\)[\s\S]*?show\(\)[\s\S]*?focus\(\)/,
    '已存在的工作区用 restore+show+focus 带回（不做跨 Space 召唤）');
  assert.match(main, /revealWorkWindow\(existing\)/,
    '已存在的工作区走 revealWorkWindow');
  assert.doesNotMatch(main, /\.setVisibleOnAllWorkspaces\(/,
    '主窗口不得再做任何跨 Space 集合行为（全住第一个桌面）');
  assert.match(main, /app\.on\('activate'[\s\S]*?return;[\s\S]*?BrowserWindow\.getAllWindows\(\)\.length === 0\) \{[\s\S]*?_desktopOverlay\.createWindow\(\);/,
    'Windows 上 activate 原行为必须保留（darwin 分支后不可提前改写）');
});

test('settings keeps an explicit quick dock visibility control', () => {
  const html = read('desk.html');
  const settings = read('components', 'settings', 'settings.js');
  assert.match(html, /id="dockVisibleChk"/);
  assert.match(html, /id="dockVisibleChk">屏幕右侧快捷栏/);
  assert.match(settings, /cfg\.dockVisible = dv\.checked/);
  assert.match(settings, /applyDockVisible\(\)/);
  for (const id of ['dockVisibleChk', 'petVisibleChk']) {
    const input = html.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'))?.[0];
    assert.ok(input);
    assert.doesNotMatch(input, /\bchecked\b/);
  }
  assert.match(html, /id="trayVisibleChk" checked/);
  assert.match(read('index.html'), /id="pet" style="display:none"/);
});

function deskFlagsFixture(raw, errorCode = 'ENOENT') {
  const writes = [], exported = { exports: {} };
  vm.runInNewContext(read('main', 'desk-flags.js'), {
    module: exported, console: { warn() {} },
    require: name => name === 'path' ? path : name === 'electron' ? { app: { getPath: () => '/isolated/profile' } } : {
      readFileSync: () => { if (raw !== undefined) return raw; throw Object.assign(Error('missing'), { code: errorCode }); },
      writeFileSync: (_file, value) => writes.push(JSON.parse(value)),
    },
  });
  return { flags: exported.exports, writes };
}

test('native startup hides missing widget flags and preserves saved visibility choices', () => {
  for (const raw of [undefined, '{}', '{invalid', 'null']) {
    const f = deskFlagsFixture(raw);
    assert.deepEqual(JSON.parse(JSON.stringify(f.flags.all())), { dock: false, pet: false, tray: true });
    assert.deepEqual(f.writes, [], 'reading defaults must not rewrite saved preferences');
  }
  for (const saved of [{ dock: true, pet: true, tray: false }, { dock: false, pet: true, tray: true },
    { dock: true, pet: false, tray: true }, { dock: false, pet: false, tray: false }]) {
    const f = deskFlagsFixture(JSON.stringify(saved));
    assert.deepEqual(JSON.parse(JSON.stringify(f.flags.all())), saved);
    assert.equal(f.flags.merge(saved).changed, false);
    assert.deepEqual(f.writes, []);
    const next = f.flags.merge({ pet: !saved.pet });
    assert.equal(next.flags.pet, !saved.pet);
    assert.equal(next.flags.dock, saved.dock);
    assert.equal(next.flags.tray, saved.tray);
  }
});

test('renderer reports hidden widget defaults and explicit saved choices to the native cache', () => {
  const bridge = read('core', 'win-bridge.js');
  const start = bridge.indexOf('function reportFlags(');
  const source = bridge.slice(start, bridge.indexOf('/* Apply tray preference broadcasts', start));
  for (const [cfg, expected] of [[{}, { dock: false, pet: false, tray: true }],
    [{ dockVisible: true, petVisible: true, trayVisible: false }, { dock: true, pet: true, tray: false }],
    [{ dockVisible: false, petVisible: false }, { dock: false, pet: false, tray: true }]]) {
    let reported;
    const context = { Store: { _cfg: cfg }, soduWorkAPI: { reportDeskFlags: flags => { reported = flags; } } };
    context.global = context;
    vm.runInNewContext(source, context);
    context.reportFlags();
    assert.deepEqual(JSON.parse(JSON.stringify(reported)), expected);
    for (const key of ['dock', 'pet', 'tray']) {
      context.reportFlags([key + 'Visible']);
      assert.equal(reported.enableWidget, key !== 'tray' && expected[key] ? key : undefined);
    }
  }
});

test('workspace loads recent chats on first mount without opening create', () => {
  const shell = read('components', 'workspace', 'workspace-shell.js');
  const chat = read('components', 'panels', 'panels-chat.js');
  assert.match(shell, /subscribeConversationPresence\(\);\s*refreshConversationHistory\(\);/);
  assert.match(shell, /function refreshConversationHistory\(\)/);
  assert.match(shell, /api\.history\(\)/);
  assert.match(chat, /WorkspaceShell\.refreshConversationHistory\(\)/);
  assert.match(shell, /正在加载聊天…/);
  assert.doesNotMatch(shell, /renderNav\(\);\s*setChats\(\[\]\)/);
});

test('workspace cold start opens the home page and remembers the last page for tray reopen', () => {
  const head = read('desk.html').match(/<script>([\s\S]*?)<\/script>/)[1];
  const state = createWorkspaceState();
  const boot = current => {
    const args = current.resolve({ panel: 'workspace' });
    const context = { URLSearchParams, location: { search: '?' + new URLSearchParams(args) },
      localStorage: { getItem: () => 'skills' }, window: {},
      document: { documentElement: { setAttribute() {} }, addEventListener() {} } };
    vm.runInNewContext(head, context);
    return context.window.__deskArgs;
  };
  assert.equal(boot(state).view, 'create');
  state.set('skills');
  assert.equal(boot(state).view, 'skills');
  assert.equal(boot(createWorkspaceState()).view, 'create');
});

test('workspace and settings accept the activating macOS click without opting in approval windows', () => {
  const main = read('main.js');
  const start = main.indexOf('function openDeskWindow(');
  const end = main.indexOf('  _workWindows.set(windowKey, win);', start);
  assert.ok(start >= 0 && end > start);
  const context = {
    __dirname, path, _appIcon() {}, rendererRoot: () => __dirname,
    _desktopOverlay: { notifyBlur() {} }, _workspaceTitlebar: { windowOptions: () => ({}) },
    _geom: { get() {}, restore: () => ({}), limits: () => ({}) },
    _WORK_SPEC: require('../main/window-specs'), _workWindows: new Map(), _workspaceState: createWorkspaceState(),
    BrowserWindow: function (options) { return options; },
  };
  vm.runInNewContext(main.slice(start, end) + 'return win; }', context);
  for (const panel of ['workspace', 'preferences', 'settings', 'approvals']) {
    assert.equal(context.openDeskWindow({ panel }, null).acceptFirstMouse, panel !== 'approvals', panel);
  }
});

test('tray reveal without a target does not navigate an already open workspace', () => {
  const main = read('main.js');
  const start = main.indexOf('function openDeskWindow(');
  const end = main.indexOf('function _appIcon(', start);
  const sent = [], revealed = [];
  const win = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
  const state = createWorkspaceState(); state.set('skills');
  const context = { _desktopOverlay: { notifyBlur() {} }, _WORK_SPEC: { workspace: {} },
    _workspaceState: state, _workWindows: new Map([['workspace', win]]),
    revealWorkWindow: value => revealed.push(value) };
  vm.runInNewContext(main.slice(start, end), context);
  context.openDeskWindow({ panel: 'workspace' }, null);
  assert.equal(revealed.length, 1);
  assert.deepEqual(sent, []);
  context.openDeskWindow({ panel: 'workspace', view: 'settings' }, null);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'desk-open');
  assert.equal(sent[0][1].view, 'settings');
  assert.equal(sent[0][1].workspaceRestore, undefined);
});

test('the task console opens its own native window with the selected issue', () => {
  const specs = require('../main/window-specs.js');
  assert.equal(specs.multi, undefined);
  assert.equal(specs.console.title, '控制台');
  const html = read('desk.html');
  assert.doesNotMatch(html, /console-multi\.(?:js|css)|\bmulti:/);
  assert.match(html, /components\/panels\/console\.js/);
  assert.match(html, /components\/panels\/console\.css/);
  const opened = [];
  const context = {
    __deskPanel: 'workspace', addEventListener() {},
    soduWorkAPI: { openDeskWindow(payload) { opened.push({ ...payload }); } },
    WorkspaceHost: { open() { assert.fail('task consoles require a native window'); } },
  };
  context.window = context;
  vm.runInNewContext(read('core', 'win-bridge.js'), context);
  vm.runInNewContext(read('components', 'panels', 'console.js'), context);
  assert.equal(context.openMultiEntry, undefined);
  context.openConsoleEntry('task-42');
  assert.deepEqual(opened, [{panel: 'console', taskId: 'task-42'}]);
});

test('task and AI execution details share the main workspace interaction model', () => {
  const bridge = read('core', 'win-bridge.js');
  const session = read('components', 'panels', 'task-execution-stream.js');
  const assignment = read('components', 'requirements', 'requirement-assignment.js');
  const requirement = read('components', 'requirements', 'requirements-detail.js');
  const detail = read('components', 'panels', 'panels-detail.js');
  const html = read('desk.html');
  const route = bridge.slice(bridge.indexOf('function routeToWorkWindow'),
    bridge.indexOf('global.openSettingsEntry'));
  const standalone = route.slice(route.indexOf('const standalone'),
    route.indexOf('if (!standalone'));

  assert.doesNotMatch(standalone, /panel === 'detail'/,
    'task detail stays in the main workspace instead of opening another window');
  assert.match(route, /WorkspaceHost\.open\(panel, extra \|\| \{\}\)/);
  assert.match(assignment, /openTaskConversation\?\.\(id, '', \{source: 'requirement', navigation: true, \.\.\.\(chatId \? \{chatId\} : \{\}\)\}\)/);
  assert.match(session, /class="nmsg user dks-message"/);
  assert.match(detail, /window\.openDetailEntry\?\.\(detailId\)/);
  assert.match(requirement, /returnFocus = previousFocus/);
  assert.doesNotMatch(html, /id="detailPanel"/);
});
