'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path'), { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../main/work-preview.js'), 'utf8');
const deferred = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture({ artifact, recoverPreview, input, cleanup, location, app, capabilityContext } = {}) {
  let onViewMessage = () => {};
  const handlers = {}, views = [], states = [], immediates = [], windows = [], external = [], sender = new EventEmitter();
  sender.id = 11; sender.isDestroyed = () => !!sender.dead; sender.send = (...args) => states.push(args);
  const host = { focusOrder: [], isDestroyed: () => !!host.dead, getContentBounds: () => ({ width: 800, height: 600 }),
    contentView: { addChildView() {}, removeChildView() {} },
    focus: () => { host.hostFocused = true; host.focusOrder.push('host'); } };
  class View {
    constructor(options) {
      this.preferences = options.webPreferences;
      const wc = new EventEmitter(); this.originalContents = this.webContents = wc; views.push(this);
      Object.assign(wc, { navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
          webRequest: { onBeforeRequest(handler) { wc.request = handler; } },
          async closeAllConnections() {}, async clearAuthCache() {}, async clearData() { wc.cleaned = true; } },
        isDestroyed: () => !!wc.dead, getURL: () => wc.url || '', getTitle: () => 'Fixture', isLoading: () => false,
        focus: () => { host.webViewFocused = true; host.focusOrder.push('child'); },
        close: () => { wc.dead = true; this.webContents = undefined; wc.emit('destroyed'); },
        setWindowOpenHandler: fn => { wc.windowOpen = fn; },
        loadURL: url => { if (wc.dead) throw Error('Object has been destroyed'); wc.url = url; const d = deferred(); wc.loads.push(d); return d.promise; },
        loadFile: async file => { wc.file = file; }, send: (...args) => onViewMessage(wc, ...args),
        loads: [], executeJavaScriptInIsolatedWorld: () => wc.injection.promise });
      wc.mainFrame = {};
      wc.injection = deferred();
    }
    setBackgroundColor() {}
    setBorderRadius() {}
    #visible = false;
    #rect = { x: 0, y: 0, width: 0, height: 0 };
    setVisible(value) { (this.visibilityCalls ||= []).push(Boolean(value)); this.#visible = Boolean(value); }
    getVisible() { return this.#visible; }
    setBounds(rect) { this.#rect = { ...rect }; }
    getBounds() { return { ...this.#rect }; }
  }
  class Window extends EventEmitter {
    constructor() { super(); windows.push(this); this.contentView = { addChildView() {} }; }
    static fromWebContents() { return host; }
    setMenuBarVisibility() {}
    setBounds(bounds) { this.bounds = bounds; }
    getNativeWindowHandle() { throw Error('No native decoration in lifecycle fixture'); }
    isDestroyed() { return !!this.dead; }
    getContentBounds() { return { width: 1120, height: 780 }; }
    isVisible() { return !!this.visible; }
    isMinimized() { return false; }
    show() { this.visible = true; }
    focus() { this.focused = true; }
    destroy() { if (!this.dead) { this.dead = true; this.emit('closed'); } }
  }
  const module = { exports: {} };
  let session = { cwd: 'C:/fixture' };
  const requireModule = require('node:module').createRequire(path.join(__dirname, '../main/work-preview.js'));
  vm.runInNewContext(source, { module, exports: module.exports, URL, setTimeout, clearTimeout, setImmediate: fn => immediates.push(fn),
    require: name => name === './agent-runtime/pi-session-bridge' ? { get: () => session }
      : name === './conversation/artifact-runtime' ? { recoverPreview, preview: (...args) => typeof artifact === 'function' ? artifact(...args) : artifact.promise, previewInput: () => input.promise, previewLocation: (ref, url) => location?.(ref, url) || '' }
      : requireModule(name) });
  module.exports.install({ app, ...(capabilityContext ? { capabilityContext } : {}),
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; },
    on: (name, fn) => { handlers[name] = (event, payload) => { fn(event, payload); return event.returnValue; }; } }, WebContentsView: View,
    session: { fromPartition: () => ({ on: () => {}, closeAllConnections: async () => {}, clearData: async () => cleanup?.promise, clearAuthCache: async () => {} }) },
    BrowserWindow: Window, shell: { openExternal: async url => { external.push(url); } } });
  const call = (name, payload, source = sender) => handlers['work-preview-' + name]({ sender: source }, payload);
  const show = (patch = {}) => call('show', { tabId: 'tab', ref: 'session-a', url: 'https://fixture.test/a', bounds: { width: 400, height: 300 }, ...patch });
  const detached = (tabId, patch = {}) => call('show-detached', { tabId, url: 'https://fixture.test/app/' + tabId, label: tabId, ...patch });
  return { onViewMessage: fn => { onViewMessage = fn; }, preview: module.exports, handlers, call, show, detached, views, windows, states, sender, host, immediates, external, replaceSession(value) { session = value; }, changeCwd(value) { session.cwd = value; } };
}

test('canonical application entry focuses an existing composer and reopens a closed window with the same session', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-app-window-entry-'));
  const app = { getPath: () => root }, f = fixture({ app });
  assert.equal(f.handlers['work-preview-composer-state'], undefined, 'app session navigation is owned by the main process');
  const store = require('../main/app-settings-store.cjs');
  store.configure({ app, ownerOf: () => 'isolated-account' });
  t.after(() => { f.call('destroy', ''); store.configure(undefined); fs.rmSync(root, { recursive: true, force: true }); });
  const origin = { pluginId: 'local:app-entry', contributionId: 'main', origin: 'https://fixture.test' };
  const payload = { tabId: 'app-local-app-entry-main', url: origin.origin + '/app', label: 'Application',
    appBridge: { appId: 'plugin:' + origin.pluginId, contributionId: origin.contributionId,
      origin: origin.origin, version: 1, capabilities: [] } };
  const firstOpen = await f.detached(payload.tabId, payload); assert.equal(firstOpen.ok, true, JSON.stringify(firstOpen));
  const first = f.windows[0], composer = f.views.at(-1).webContents;
  const receipts = [];
  f.onViewMessage((sender, channel, message) => {
      if (channel !== 'app-composer-session') return;
      receipts.push(message);
      assert.equal(f.handlers['app-composer-navigation-result']({ sender: f.sender, senderFrame: {} },
        { id: message.navigationId, sessionId: message.sessionId, ok: true }).ok, false, 'another renderer cannot acknowledge');
      f.handlers['app-composer-navigation-result']({ sender, senderFrame: sender.mainFrame },
        { id: message.navigationId, sessionId: message.sessionId, ok: true });
  });
  await f.preview.openAppConversation({ sender: f.sender }, origin, 'same-session', payload, () => {});
  assert.equal(f.windows.length, 1); assert.equal(first.focused, true);
  assert.equal(f.views.at(-1).webContents, composer, 'existing composer and its draft remain intact');
  assert.deepEqual(receipts.map(row => row.sessionId), ['same-session']);
  first.destroy();
  // Observe the production reopen before acknowledging the newly created composer.
  const pending = f.preview.openAppConversation({ sender: f.sender }, origin, 'same-session', payload, () => {});
  await flush();
  const next = f.views.at(-1).webContents;
  assert.notEqual(next, composer);
  await pending;
  assert.equal(f.windows.length, 2); assert.deepEqual(receipts.map(row => row.sessionId), ['same-session', 'same-session']);
  await assert.rejects(f.preview.openAppConversation({ sender: f.sender }, origin, 'same-session', payload,
    () => {}, async () => { await Promise.resolve(); throw Error('indexed owner changed'); }), /indexed owner changed/);
  assert.equal(receipts.length, 2, 'failed asynchronous ownership check sends no composer session navigation');
});

test('installed application pages open, invoke their bridge and reject a changed account', async t => {
  const store = require('../main/app-settings-store.cjs');
  let account = 'preview-account-a';
  store.configure({ ownerOf: () => account });
  t.after(() => store.configure(undefined));
  const f = fixture(); t.after(() => f.call('destroy', ''));
  const appBridge = { appId: 'plugin:local:preview-fixture', contributionId: 'main',
    version: 1, origin: 'https://fixture.test', capabilities: ['context.read'] };
  const opened = await f.show({ appBridge });
  assert.equal(opened.ok, true, opened.reason);
  const contents = f.views[0].originalContents;
  const request = f.call('app-request', { id: 'context-1', method: 'context.get' }, contents);
  const forwarded = f.states.find(([name]) => name === 'work-preview-app-request');
  assert.equal(forwarded?.[1].appId, appBridge.appId);
  assert.equal(f.call('app-authorize', 'context-1').ok, true);
  f.call('app-response', { id: 'context-1', result: { ok: true, value: 'available' } });
  assert.equal((await request).value, 'available');
  account = 'preview-account-b';
  const denied = await f.call('app-request', { id: 'context-2', method: 'context.get' }, contents);
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /account changed/i);
  const reopened = await f.show({ appBridge });
  assert.equal(reopened.ok, true, reopened.reason);
  assert.equal(contents.dead, true, 'reopening must replace the previous account page');
  assert.equal(f.views.length, 2);
});

test('standalone preview hosts without Cordis keep v1 conversation open and send on Pi', async t => {
  const store = require('../main/app-settings-store.cjs');
  const { openOptions, sendInput } = require('../main/app-conversation-runtime.cjs');
  const f = fixture();
  store.configure({ ownerOf: () => 'legacy-owner' });
  t.after(() => { f.call('destroy', ''); store.configure(undefined); });
  const appBridge = { appId: 'plugin:local:legacy', contributionId: 'main', version: 1,
    origin: 'https://fixture.test', capabilities: ['conversation.open', 'conversation.send'] };
  assert.equal((await f.show({ appBridge })).ok, true);
  const page = f.views[0].originalContents;
  const opening = f.call('app-request', { id: 'open', method: 'conversation.open',
    params: { title: 'Report', adapterId: 'dsh' } }, page);
  const active = f.preview.appRequestContext({ sender: f.sender }, 'open');
  const handle = { adapterId: openOptions(active).adapterId };
  assert.equal(handle.adapterId, 'pi');
  require('../main/pi-session/app-mcp-grant.cjs').bind(handle, null, active.pluginId);
  f.call('app-response', { id: 'open', result: { ok: true, conversationId: 'report' } });
  assert.equal((await opening).conversationId, 'report');
  const sending = f.call('app-request', { id: 'send', method: 'conversation.send',
    params: { conversationId: 'report', text: 'Test message' } }, page);
  const message = sendInput(f.preview.appRequestContext({ sender: f.sender }, 'send'), handle);
  assert.equal(message.text, 'Test message');
  assert.equal(message.options.plugins[0].pluginId, 'local:legacy');
  f.call('app-response', { id: 'send', result: { ok: true } });
  assert.equal((await sending).ok, true);
});

async function desktopApp(t) {
  const { Context } = require('@cordisjs/core');
  const context = new Context();
  const plugins = require('../main/desktop-plugins/manager.cjs').createDesktopPlugins(context);
  const store = require('../main/app-settings-store.cjs');
  let account = 'work-preview-a';
  store.configure({ ownerOf: () => account });
  const f = fixture({ capabilityContext: context });
  t.after(async () => {
    f.call('destroy', '');
    await plugins.dispose();
    await context.stop();
    store.configure(undefined);
  });
  const adapters = new Map(['pi', 'dsh'].map(id => [id, { id, capabilities: [] }]));
  context.set('soduWorkAgentRuntime', { describe: id => adapters.get(id) });
  require('../main/desktop-plugins/jiyong-bridge.cjs').register(plugins, f.preview.dispatchAppRequest);
  const appBridge = { appId: 'plugin:ops', contributionId: 'main', version: 1,
    origin: 'https://fixture.test', capabilities: ['context.read', 'conversation.open', 'automation.create'] };
  const opened = await f.show({ appBridge });
  assert.equal(opened.ok, true, opened.reason);
  const sender = f.views[0].originalContents;
  const call = (id, input, senderFrame = sender.mainFrame) => f.handlers['work-preview-app-request'](
    { sender, senderFrame }, { id, method: 'context.get', ...input });
  const enable = async () => {
    require('../main/desktop-plugins/capability-service.cjs').register(plugins);
    await plugins.idle();
    return context.get('soduWorkCapabilities');
  };
  return { f, plugins, sender, call, enable, setAccount: value => { account = value; } };
}

test('the desktop app bridge denies missing services and releases pending requests on disable or provider reload', async t => {
  const { f, plugins, call, enable } = await desktopApp(t);
  assert.equal((await call('offline')).code, 'APP_BRIDGE_UNAVAILABLE');
  const service = await enable();
  const methods = require('../main/soduwork-app-bridge-contract.cjs').METHOD_CAPABILITY;
  const catalog = service.list({ source: 'jiyong' });
  assert.deepEqual(catalog.map(row => [row.id, row.permission]),
    Object.entries(methods).map(([method, permission]) => ['app.' + method, permission]));
  const fake = await service.invoke('app.context.get', { id: 'fake', method: 'context.get' },
    { source: 'jiyong', authorize: () => true });
  assert.equal(fake.code, 'APP_CAPABILITY_DENIED');
  assert.equal(f.states.some(([name]) => name === 'work-preview-app-request'), false);
  const pending = call('first');
  assert.equal(f.call('app-authorize', 'first').ok, true);
  assert.equal((await call('first')).code, 'APP_DUPLICATE_REQUEST');
  plugins.setEnabled('jiyong-bridge', false);
  assert.equal(f.call('app-authorize', 'first').ok, false);
  assert.equal((await pending).code, 'APP_BRIDGE_UNAVAILABLE');
  assert.equal(service.list({ source: 'jiyong' }).length, 0);
  const remove = service.register({ id: 'app.context.get', source: 'jiyong', permission: 'context.read' },
    () => assert.fail('a substitute provider must never receive app traffic'));
  assert.equal((await call('disabled')).code, 'APP_BRIDGE_UNAVAILABLE');
  remove();
  plugins.setEnabled('jiyong-bridge', true);
  await plugins.idle();
  const next = call('next');
  plugins.reload('capability-service');
  assert.equal((await next).code, 'APP_BRIDGE_UNAVAILABLE');
  await plugins.idle();
  const restored = call('restored');
  f.call('app-response', { id: 'restored', result: { ok: true, value: 'back' } });
  assert.equal((await restored).value, 'back');
});

test('app invocation revalidates the bound view, origin, declared permission and account across IPC', async t => {
  const { f, sender, call, enable, setAccount } = await desktopApp(t);
  await enable();
  assert.equal((await call('frame', {}, {})).code, 'APP_BRIDGE_UNAVAILABLE');
  assert.equal((await call('unknown', { method: 'dsh.exec' })).code, 'APP_REQUEST_INVALID');
  assert.equal((await call('denied', { method: 'directory.list', source: 'jiyong', authorize: true })).code, 'APP_CAPABILITY_DENIED');
  const pending = call('navigate');
  sender.url = 'https://other.test/page';
  assert.equal(f.call('app-authorize', 'navigate').ok, false);
  f.call('app-response', { id: 'navigate', result: { ok: true, private: 'not returned' } });
  assert.equal((await pending).code, 'APP_ORIGIN_DENIED');
  sender.url = 'https://fixture.test/app';
  const changed = call('account');
  setAccount('work-preview-b');
  f.call('app-response', { id: 'account', result: { ok: true } });
  assert.equal((await changed).code, 'APP_ACCOUNT_CHANGED');
});

test('only main-process configuration selects the app runtime and its grant expires with the IPC request', async t => {
  const { f, call, plugins, enable } = await desktopApp(t);
  await enable();
  plugins.configure('jiyong-bridge', { conversationRuntimes: { 'plugin:ops': 'dsh' } });
  await plugins.idle();
  const pending = call('open', { method: 'conversation.open', adapterId: 'forged', params: { title: 'Example', adapterId: 'forged' } });
  const active = f.preview.appRequestContext({ sender: f.sender }, 'open');
  assert.equal(active.method, 'conversation.open');
  assert.equal(active.appId, 'plugin:ops');
  assert.equal(active.adapterId, 'dsh');
  assert.equal(active.params.adapterId, undefined);
  const envelope = f.states.find(([name]) => name === 'work-preview-app-request')[1];
  assert.equal(envelope.adapterId, undefined);
  f.call('app-response', { id: 'open', result: { ok: true } });
  assert.equal((await pending).ok, true);
  assert.throws(active.assertActive, /unavailable/);
  plugins.configure('jiyong-bridge', { conversationRuntimes: { 'plugin:ops': 'not-installed' } });
  await plugins.idle();
  assert.equal((await call('invalid', { method: 'conversation.open' })).code, 'APP_RUNTIME_UNAVAILABLE');
  assert.equal(f.states.filter(([name]) => name === 'work-preview-app-request').length, 1);
});

test('reloading the app bridge cancels automation authorization without submitting a duplicate schedule', async t => {
  const { f, call, plugins, enable } = await desktopApp(t);
  await enable();
  const source = { type: 'external', url: 'https://fixture.test/app', bridge: { capabilities: ['automation.create'] } };
  const installed = { pluginId: 'ops', name: 'Test', jiyong: {}, ui: { contributions: [{ id: 'main', source }] } };
  t.mock.method(require('../main/work-preview-app-connection.cjs'), 'authorize',
    async () => ({ installed, assertCurrent() {} }));
  const input = { method: 'automation.create', params: { requestId: 'once', text: 'Test schedule' } };
  const pending = call('start', input);
  await flush();
  const forwarded = () => f.states.filter(([name]) => name === 'work-preview-app-request');
  const receipt = forwarded()[0][1].id;
  assert.equal(f.call('app-authorize', receipt).ok, true);
  plugins.reload('jiyong-bridge');
  assert.equal(f.call('app-authorize', receipt).ok, false);
  assert.equal((await pending).uncertain, true);
  await plugins.idle();
  assert.equal((await call('retry', input)).uncertain, true);
  assert.equal(forwarded().length, 1);
});

test('preview state distinguishes the displayed local file from its HTTP loading and external-browser URL', async t => {
  const artifact = deferred(), internal = 'http://127.0.0.1:9876/index.html';
  const f = fixture({ artifact, location: (ref, url) => ref === 'session-a' && url === internal ? 'file:///C:/fixture/index.html' : '' });
  t.after(() => f.call('destroy', ''));
  const pending = f.show({ kind: 'artifact', artifactId: 'site', url: undefined });
  artifact.resolve({ ok: true, url: internal });
  const result = await pending;
  assert.equal(result.state.url, internal);
  assert.equal(result.state.displayUrl, 'file:///C:/fixture/index.html');
  await f.call('command', { tabId: 'tab', action: 'external' });
  assert.deepEqual(f.external, [internal], 'system browser still opens the resource-compatible HTTP page');
  const navigated = await f.call('command', { tabId: 'tab', action: 'load', url: 'https://example.test/next' });
  assert.equal(navigated.state.url, 'https://example.test/next');
  assert.equal(navigated.state.displayUrl, '', 'external navigation cannot retain the previous local file label');
});

test('a URL-based running app never becomes a static file address merely because its origin has a known mapping', async t => {
  const url = 'http://127.0.0.1:9876/app/route?q=%23#section';
  const f = fixture({ location: () => 'file:///C:/fixture/index.html' });
  t.after(() => f.call('destroy', ''));
  const result = await f.show({ kind: 'url', url });
  assert.equal(result.state.url, url);
  assert.equal(result.state.displayUrl, '');
});

test('conversation cleanup preserves multiple detached apps and an individual close affects only that app', async t => {
  const f = fixture(); t.after(() => f.call('destroy', ''));
  await f.show(); const inline = f.views[0];
  assert.equal((await f.detached('one')).ok, true);
  assert.equal((await f.detached('two')).ok, true);
  const apps = f.views.filter(view => view.originalContents.getURL().includes('/app/'));
  f.call('reset-embedded');
  assert.equal(inline.originalContents.dead, true);
  assert.ok(f.windows.every(win => !win.isDestroyed()));
  assert.ok(apps.every(view => !view.originalContents.dead));
  for (let i = 0; i < 3; i++) {
    await f.show({ ref: 'conversation-' + i });
    f.call('hide'); f.call('reset-embedded');
    f.call('occlusion', { blocked: true }); f.call('occlusion', { blocked: false });
  }
  assert.ok(f.windows.every(win => !win.isDestroyed()));
  f.call('destroy', 'one');
  assert.equal(f.windows[0].isDestroyed(), true);
  assert.equal(f.windows[1].isDestroyed(), false);
  f.call('destroy', '');
  assert.equal(f.windows[1].isDestroyed(), true);
});

test('reopening the same app focuses its existing window without discarding page or composer', async t => {
  const f = fixture(); t.after(() => f.call('destroy', ''));
  await f.detached('one'); const originalViews = f.views.slice();
  f.views[0].originalContents.draft = 'unsaved app state';
  await f.detached('one');
  assert.equal(f.windows.length, 1);
  assert.deepEqual(f.views, originalViews);
  assert.equal(f.windows[0].focused, true);
  assert.equal(f.views[0].originalContents.draft, 'unsaved app state');
});

test('concurrent opens of the same app create only one window and retain the existing page', async t => {
  const f = fixture(); t.after(() => f.call('destroy', ''));
  const results = await Promise.all([f.detached('one'), f.detached('one'), f.detached('one')]);
  assert.equal(f.windows.length, 1);
  assert.equal(results.filter(result => result.reused).length, 2);
  assert.ok(results.every(result => result.ok));
});

test('a detached app awaiting session preparation survives inline cleanup but not owner teardown', async t => {
  for (const action of ['reset-embedded', 'destroy']) {
    const cleanup = deferred(), f = fixture({ cleanup }); t.after(() => f.call('destroy', ''));
    await f.show(); f.call('destroy', '');
    const pending = f.detached('pending');
    await flush(); f.call(action, ''); cleanup.resolve();
    const result = await pending;
    assert.equal(result.ok, action === 'reset-embedded');
    if (result.ok) assert.equal(f.windows[0].isDestroyed(), false);
  }
});

test('input HTTP preparation cannot revive a hidden view or continue under a replaced session', async () => {
  for (const mode of ['hide', 'session', 'cwd']) {
    const input = deferred(), f = fixture({ input });
    const opening = f.show({ kind: 'file', target: 'C:/fixture/input.html', url: undefined });
    await flush();
    if (mode === 'hide') f.call('hide'); else if (mode === 'session') f.replaceSession({ cwd: 'C:/fixture' });
    else f.changeCwd('C:/other');
    input.resolve({ ok: true, url: 'http://127.0.0.1:9999/input.html' });
    assert.equal((await opening).ok, false);
    assert.equal(f.views[0].getVisible(), false);
    assert.equal(f.views[0].originalContents.loads.length, 0);
  }
});
test('a removed preview never snapshots a missing WebContents after load rejects', async () => {
  const f = fixture(); assert.equal((await f.show()).ok, true); const old = f.views[0].originalContents;
  f.call('destroy', 'tab'); f.states.length = 0; old.loads[0].reject(Error('ERR_ABORTED fixture close'));
  await flush(); assert.equal(f.states.length, 0);
});
test('a closed item cannot publish state into a replacement with the same tab id', async () => {
  const f = fixture(); await f.show(); const old = f.views[0].originalContents;
  f.call('destroy', 'tab'); await f.show({ url: 'https://fixture.test/b' }); f.states.length = 0;
  old.emit('did-stop-loading'); old.emit('page-title-updated'); old.loads[0].reject(Error('old load failure'));
  await flush(); assert.equal(f.states.length, 0);
  f.views[1].originalContents.emit('page-title-updated'); assert.equal(f.states.length, 1);
});
test('restored website tabs own separate readers and discard stale recovery results', async () => {
  const artifactId = 'version:' + 'a'.repeat(64);
  for (const event of ['reload', 'reopen', 'close', 'replace', 'switch', 'denied', 'ordinary']) {
    const pending = deferred();
    let reads = 0, closes = 0;
    const f = fixture({
      artifact: async () => {
        if (event === 'denied') throw Error('Denied');
        if (event === 'reopen') throw Object.assign(Error('Expired'), { code: 'HISTORY_SCOPE_CHANGED' });
        return { ok: true, url: 'https://fixture.test/expired' };
      },
      recoverPreview: async (_source, ref, version) => {
        assert.equal(ref, 'session-a');
        assert.equal(version, artifactId);
        reads++;
        return pending.promise;
      },
    });
    const opening = f.show({ kind: 'artifact', artifactId, url: undefined });
    const reopen = ['reopen', 'denied'].includes(event);
    if (!reopen) assert.equal((await opening).ok, true);
    const wc = f.views[0].originalContents;
    let reloads = 0;
    wc.reload = () => { reloads++; };
    if (event === 'ordinary') wc.url = 'https://fixture.test/other';
    const result = reopen ? opening : f.call('command', { tabId: 'tab', action: 'reload' });
    await flush();
    if (event === 'close') f.call('destroy', 'tab');
    if (event === 'replace') f.replaceSession({});
    if (event === 'switch') await f.show({ tabId: 'other' });
    pending.resolve({ url: 'https://fixture.test/restored', close: () => { closes++; } });
    const ok = ['reload', 'reopen', 'ordinary'].includes(event);
    assert.equal((await result).ok, ok, event);
    assert.equal(reads, ['ordinary', 'denied'].includes(event) ? 0 : 1);
    assert.equal(reloads, event === 'ordinary' ? 1 : 0);
    assert.equal(wc.url === 'https://fixture.test/restored', ['reload', 'reopen'].includes(event));
    assert.equal(closes, ok ? 0 : reads);
    f.call('destroy', '');
    assert.equal(closes, reads);
  }
});

test('restoring a pinned page preserves page state across layout updates, but never follows another URL', async () => {
  const artifactId = 'version:' + 'b'.repeat(64);
  const original = 'http://127.0.0.1:8001/old/index.html';
  const restored = 'http://127.0.0.1:8002/fresh/index.html';
  for (const suffix of ['', '#section', '?page=2', '?next=https%3A%2F%2Fexample.test#part']) {
    const pending = deferred();
    let closes = 0;
    const f = fixture({ artifact: async () => ({ ok: true, url: original }), recoverPreview: () => pending.promise });
    await f.show({ kind: 'artifact', artifactId, url: undefined });
    const wc = f.views[0].originalContents;
    wc.url += suffix;
    wc.emit('did-navigate-in-page');
    wc.reload = () => assert.fail('must not reload the expired URL');
    const reload = f.call('command', { tabId: 'tab', action: 'reload' });
    await flush();
    for (const width of [510, 520]) {
      const resized = await f.show({ url: undefined, bounds: { width, height: 300 } });
      assert.equal(resized.bounds.width, width);
    }
    pending.resolve({ url: restored, close: () => { closes++; } });
    assert.equal((await reload).ok, true);
    assert.equal(wc.url, restored + suffix);
    assert.equal(closes, 0);
    f.call('destroy', '');
    assert.equal(closes, 1);
  }
  const f = fixture({ artifact: async () => ({ ok: true, url: original }),
    recoverPreview: () => assert.fail('another origin or path must not reopen the archive') });
  await f.show({ kind: 'artifact', artifactId, url: undefined });
  const wc = f.views[0].originalContents;
  let reloads = 0;
  wc.reload = () => { reloads++; };
  for (const url of ['http://127.0.0.1:8003/old/index.html#x', 'http://127.0.0.1:8001/old/other.html?x']) {
    wc.url = url;
    assert.equal((await f.call('command', { tabId: 'tab', action: 'reload' })).ok, true);
    assert.equal(wc.url, url);
  }
  assert.equal(reloads, 2);
  f.call('destroy', '');
});

test('a changing artifact source retries one read in the original session while its tab is still selected', async () => {
  const changed = () => Object.assign(Error('Source changed'), { code: 'ARTIFACT_SOURCE_CHANGED' });
  for (const interrupt of ['none', 'hide', 'replace', 'replace-before-success', 'denied']) {
    const first = deferred(), calls = [];
    const f = fixture({ artifact: (source, ref, id) => {
      calls.push([source, ref, id]);
      return calls.length === 1 ? first.promise : { ok: true, url: 'https://fixture.test/restored' };
    } });
    const opening = f.show({ kind: 'artifact', artifactId: 'page', url: undefined });
    await flush();
    if (interrupt === 'hide') f.call('hide');
    if (interrupt.startsWith('replace')) f.replaceSession({ cwd: 'another' });
    if (interrupt === 'replace-before-success') first.resolve({ ok: true, url: 'https://fixture.test/retired' });
    else first.reject(interrupt === 'denied' ? Error('Access denied') : changed());
    const result = await opening;
    assert.equal(result.ok, interrupt === 'none', interrupt);
    assert.equal(calls.length, interrupt === 'none' ? 2 : 1, interrupt);
    if (calls.length === 2) assert.deepEqual(calls[0], calls[1]);
    f.call('destroy', '');
  }
});

test('archive changes retry only a live versioned preview, once and with the same identity', async () => {
  const version = 'version:' + 'a'.repeat(64);
  const changed = () => Object.assign(Error('Archive changed'), { code: 'ARTIFACT_VERSION_CHANGED' });
  for (const scenario of ['success', 'twice', 'unversioned', 'history', 'replica', 'hide', 'replace', 'switch']) {
    const first = deferred(), calls = [];
    const f = fixture({ artifact: async (...args) => {
      calls.push(args);
      if (calls.length === 1) return first.promise;
      if (scenario === 'twice') throw changed();
      return { ok: true, url: 'https://fixture.test/restored' };
    } });
    if (scenario === 'history') f.replaceSession({ historyPreview: true });
    if (scenario === 'replica') f.replaceSession({ localReplica: true });
    const opening = f.show({ kind: 'artifact', artifactId: scenario === 'unversioned' ? 'page' : version, url: undefined });
    await flush();
    if (scenario === 'hide') f.call('hide');
    if (scenario === 'replace') f.replaceSession({ cwd: 'another' });
    if (scenario === 'switch') await f.show({ tabId: 'other' });
    first.reject(changed());
    const result = await opening;
    assert.equal(result.ok, scenario === 'success', scenario);
    assert.equal(calls.length, ['success', 'twice'].includes(scenario) ? 2 : 1, scenario);
    if (calls.length === 2) assert.deepEqual(calls[1], calls[0]);
    if (scenario === 'twice') assert.equal(result.reason, 'Archive changed');
    f.call('destroy', '');
  }
});

test('a Pi webpage finalized during preview reauthorizes the same archived version and loads once', async t => {
  const journal = require('../main/conversation/file-change-journal');
  const runtime = require('../main/conversation/artifact-runtime');
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'preview-turn-')));
  const ref = 'chat-abcdef-1234', id = 'pi-preview-test', cwd = path.join(root, 'temp', ref);
  const file = path.join(root, 'pi-agent/sessions', id + '.jsonl');
  const html = '<title>Test</title><h1>Preview OK</h1>', turnId = 'first';
  let history;
  t.after(async () => {
    runtime.closeRef(ref);
    await history?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = await journal.snapshot(cwd);
  fs.writeFileSync(path.join(cwd, 'index.html'), html);
  const changes = journal.compare(before, await journal.snapshot(cwd), { turnId });
  const entries = [{ type: 'session', id, cwd },
    { type: 'message', message: { role: 'user', content: 'make a webpage', submissionId: turnId } },
    { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'index.html', content: html } }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'write', toolName: 'write', isError: false, content: [] } },
    { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Completed index.html' }] } }];
  const start = Date.now() - 5000;
  fs.writeFileSync(file, entries.map((entry, i) => JSON.stringify({
    ...entry, timestamp: new Date(start + i * 500).toISOString(),
  })).join('\n'));
  const row = { id, sessionId: id, ref, cwd, adapterId: 'pi', path: file, count: entries.length - 1,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(identity), creator: { account: 'one', hub: identity.hub } };
  const session = { historyEntry: async () => ({ ok: true, entry: row }), archivedConversation: async () => null,
    findBySessionId: () => null };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(root, 'history.sqlite'));
  history = require('../main/conversation/shared-history.cjs').create({ app: { getPath: () => root },
    session, store, identityOf: () => identity, workRoot: () => root });
  await history.register([row]);
  await history.backfill(id);
  const initial = await store.deviceHistory(id);
  const version = initial.localArtifactHistory.archive.versions.find(item => item.relative === 'index.html');
  assert.equal(version.turnId, turnId);
  assert.equal(initial.localArtifactHistory.items[0].source.completedTurn, undefined);
  const artifactId = 'version:' + version.versionId;
  const handle = { sessionId: id, ref, cwd, adapterId: 'pi' };
  history.observe(handle, identity);
  handle.snapshot = () => initial.snapshot;
  handle.historyRow = () => row;

  // Finish the turn after the first read has selected its snapshot but before authorization.
  const read = store.deviceHistory.bind(store);
  t.mock.method(store, 'deviceHistory', async key => {
    const snapshot = await read(key);
    await handle.captureArtifactTurn(changes);
    return snapshot;
  }, { times: 1 });
  let attempts = 0;
  const errors = [];
  const f = fixture({ artifact: async (source, owner, target) => {
    attempts++;
    assert.equal(source, handle);
    assert.equal(owner, ref);
    assert.equal(target, artifactId);
    try { return await runtime.preview(source, owner, target); }
    catch (error) { errors.push(error.code); throw error; }
  } });
  t.after(() => f.call('destroy', ''));
  f.replaceSession(handle);
  const result = await f.show({ ref, kind: 'artifact', artifactId, url: undefined });
  assert.deepEqual(errors, ['ARTIFACT_VERSION_CHANGED']);
  assert.equal(result.ok, true, result.reason);
  assert.equal(attempts, 2);
  const finalized = (await store.deviceHistory(id)).localArtifactHistory;
  assert.equal(finalized.items[0].source.completedTurn, true);
  assert.equal(finalized.archive.generation, initial.localArtifactHistory.archive.generation);
  assert.deepEqual(finalized.items[0].stamp, initial.localArtifactHistory.items[0].stamp);
  assert.equal(f.views.length, 1);
  const wc = f.views[0].originalContents;
  assert.equal(wc.loads.length, 1);
  assert.equal(await (await fetch(wc.url)).text(), html);
});

test('artifact preparation completed after closing cannot revive or touch the old view', async () => {
  const artifact = deferred(), f = fixture({ artifact }); const opened = f.show({ kind: 'artifact', artifactId: 'a' });
  f.call('destroy', 'tab'); artifact.resolve({ ok: true, url: 'http://127.0.0.1:9999/artifact' });
  const result = await opened; assert.equal(result.ok, false); assert.match(result.reason, /关闭/);
  assert.equal(f.views[0].originalContents.loads.length, 0);
});
test('delayed window-open navigation is harmless after its owned view closes', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  assert.equal(wc.windowOpen({ url: 'https://fixture.test/next' }).action, 'deny');
  f.call('destroy', 'tab'); assert.doesNotThrow(() => f.immediates.forEach(fn => fn()));
  wc.loads[0].resolve(); await flush();
});
test('late annotation injection is reported as closed and emits nothing after owner destruction', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  const command = f.call('command', { tabId: 'tab', action: 'inspect', enabled: true });
  f.sender.dead = true; f.sender.emit('destroyed'); f.states.length = 0;
  wc.injection.reject(Error('Object has been destroyed')); wc.loads[0].reject(Error('aborted'));
  assert.equal((await command).ok, false); await flush(); assert.equal(f.states.length, 0);
});
test('entering inspector mode does not steal focus from the annotation editor', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  const command = f.call('command', { tabId: 'tab', action: 'inspect', enabled: true });
  wc.injection.resolve(true);
  assert.equal((await command).ok, true);
  assert.equal(f.host.webViewFocused, undefined);
  assert.deepEqual(f.host.focusOrder, []);
});

test('content versions explicitly reload the same URL while ordinary layout updates preserve the page', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  wc.loads[0].resolve(); await flush();
  for (let i = 0; i < 10; i++) await f.show();
  assert.equal(wc.loads.length, 1);
  assert.equal((await f.show({ reload: true })).ok, true);
  assert.equal(wc.loads.length, 2);
  wc.loads[1].resolve(); await flush();
  await f.show(); assert.equal(wc.loads.length, 2);
  assert.deepEqual(f.host.focusOrder, []);
});
test('a live preview still exposes genuine load errors and invalid navigation remains rejected', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  wc.loads[0].reject(Error('ERR_CONNECTION_REFUSED fixture')); await flush();
  assert.match(f.states.at(-1)[1].error, /ERR_CONNECTION_REFUSED/);
  const bad = await f.call('command', { tabId: 'tab', action: 'load', url: 'javascript:bad()' }); assert.equal(bad.ok, false);
});
test('an older navigation failure cannot overwrite a later successful navigation', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  await f.call('command', { tabId: 'tab', action: 'load', url: 'https://fixture.test/b' });
  wc.loads[1].resolve(); wc.emit('did-stop-loading'); f.states.length = 0;
  wc.loads[0].reject(Error('old navigation aborted')); await flush(); assert.equal(f.states.length, 0);
});
test('late artifact preparation cannot override a newer show for the same live tab', async () => {
  const artifact = deferred(), f = fixture({ artifact });
  const old = f.show({ kind: 'artifact', artifactId: 'a' });
  assert.equal((await f.show({ url: 'https://fixture.test/new' })).ok, true);
  artifact.resolve({ ok: true, url: 'http://127.0.0.1:9999/old' });
  const reply = await old; assert.equal(reply.ok, false); assert.match(reply.reason, /切换/);
  const wc = f.views[0].originalContents; assert.equal(wc.loads.length, 1); assert.equal(wc.url, 'https://fixture.test/new');
  wc.loads[0].resolve();
});
test('an inspector error from a live page is returned instead of being swallowed', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  const command = f.call('command', { tabId: 'tab', action: 'inspect', enabled: true });
  wc.injection.reject(Error('live isolated-world execution failed'));
  const reply = await command; assert.equal(reply.ok, false); assert.match(reply.reason, /live isolated-world execution failed/);
  wc.loads[0].resolve();
});
test('a destroyed WebContents still referenced by its view is rejected and may be recreated', async () => {
  const f = fixture(); await f.show(); const wc = f.views[0].originalContents;
  wc.dead = true;
  assert.equal((await f.call('command', { tabId: 'tab', action: 'inspect' })).ok, false);
  assert.equal((await f.show({ url: 'https://fixture.test/reopened' })).ok, true);
  assert.equal(f.views.length, 2); wc.loads[0].resolve(); f.views[1].originalContents.loads[0].resolve();
});

test('modal occlusion persists across show and bounds updates, restoring once without focus calls', async () => {
  const f = fixture(); await f.show(); const view = f.views[0];
  f.call('occlusion', { blocked: true });
  const hidden = view.visibilityCalls.length;
  for (let i = 0; i < 20; i++) {
    await f.show(); f.call('bounds', { tabId: 'tab', bounds: { x: i, width: 400, height: 300 } });
    f.call('occlusion', { blocked: true });
  }
  assert.equal(view.getVisible(), false); assert.equal(view.visibilityCalls.length, hidden);
  f.call('occlusion', { blocked: false });
  assert.equal(view.getVisible(), true); assert.equal(view.visibilityCalls.length, hidden + 1);
  assert.deepEqual(f.host.focusOrder, []);
  view.originalContents.loads[0].resolve();
});

test('an awaited artifact cannot reappear after hide and late bounds cannot revive it', async () => {
  const artifact = deferred(), f = fixture({ artifact });
  const pending = f.show({ kind: 'artifact', artifactId: 'slow' });
  f.call('hide'); artifact.resolve({ ok: true, url: 'http://127.0.0.1:9999/slow' });
  assert.equal((await pending).ok, false);
  f.call('bounds', { tabId: 'tab', bounds: { width: 400, height: 300 } });
  assert.equal(f.views[0].getVisible(), false);
  assert.equal(f.views[0].originalContents.loads.length, 0);
});

test('a modal that opens during artifact preparation still hides the completed view until it closes', async () => {
  const artifact = deferred(), f = fixture({ artifact });
  const pending = f.show({ kind: 'artifact', artifactId: 'slow' });
  f.call('occlusion', { blocked: true }); artifact.resolve({ ok: true, url: 'http://127.0.0.1:9999/slow' });
  assert.equal((await pending).ok, true); assert.equal(f.views[0].getVisible(), false);
  f.call('occlusion', { blocked: false }); assert.equal(f.views[0].getVisible(), true);
  f.views[0].originalContents.loads[0].resolve();
});

test('a native plugin dialog may own a browser while nested confirmation hides every child', async () => {
  const f = fixture(); await f.show();
  f.call('occlusion', { blocked: true, allowedTabs: ['plugin'] });
  await f.show({ tabId: 'plugin', url: 'https://fixture.test/plugin' });
  await f.show();
  assert.deepEqual(f.views.map(v => v.getVisible()), [false, true]);
  f.call('occlusion', { blocked: true }); assert.deepEqual(f.views.map(v => v.getVisible()), [false, false]);
  f.call('occlusion', { blocked: true, allowedTabs: ['plugin'] });
  assert.deepEqual(f.views.map(v => v.getVisible()), [false, true]);
  f.call('destroy', 'plugin'); f.call('occlusion', { blocked: false });
  assert.equal(f.views[0].getVisible(), true);
  f.views.forEach(v => v.originalContents.loads[0].resolve());
});

test('chat reset cannot clear document occlusion and closing while occluded cannot reopen the panel', async () => {
  const f = fixture(); await f.show(); f.call('occlusion', { blocked: true });
  f.call('destroy', ''); await f.show({ tabId: 'next' });
  assert.equal(f.views[1].getVisible(), false);
  f.call('hide'); f.call('occlusion', { blocked: false });
  assert.equal(f.views[1].getVisible(), false);
  f.views.forEach(v => v.originalContents.loads[0].resolve());
});

test('an older different-tab artifact preparation cannot steal the newly selected browser', async () => {
  const artifact = deferred(), f = fixture({ artifact });
  const pending = f.show({ kind: 'artifact', artifactId: 'slow' });
  await f.show({ tabId: 'chosen' });
  artifact.resolve({ ok: true, url: 'http://127.0.0.1:9999/slow' });
  assert.equal((await pending).ok, false);
  assert.deepEqual(f.views.map(v => v.getVisible()), [false, true]);
  f.views[1].originalContents.loads[0].resolve();
});

test('synchronous suppression and document occlusion must both clear before restoring a view', async () => {
  for (const first of ['suppress', 'occlusion']) {
    const f = fixture(); await f.show(); const view = f.views[0];
    assert.equal(f.call('suppress', true).ok, true);
    f.call('occlusion', { blocked: true });
    const calls = view.visibilityCalls.length;
    for (let i = 0; i < 10; i++) {
      f.call('suppress', true); await f.show();
      f.call('bounds', { tabId: 'tab', bounds: { width: 400, height: 300 } });
    }
    assert.equal(view.getVisible(), false);
    assert.equal(view.visibilityCalls.length, calls);
    f.call(first, first === 'suppress' ? false : { blocked: false });
    assert.equal(view.getVisible(), false);
    f.call(first === 'suppress' ? 'occlusion' : 'suppress', first === 'suppress' ? { blocked: false } : false);
    assert.equal(view.getVisible(), true);
    assert.equal(view.visibilityCalls.length, calls + 1);
    assert.deepEqual(f.host.focusOrder, []);
    view.originalContents.loads[0].resolve();
  }
});

test('suppression survives owner reset and clearing it cannot reopen a hidden or zero-size view', async () => {
  for (const mode of ['hide', 'empty-bounds']) {
    const f = fixture(); await f.show(); f.call('suppress', true);
    f.call('destroy', ''); await f.show({ tabId: 'next' });
    assert.equal(f.views[1].getVisible(), false);
    if (mode === 'hide') f.call('hide');
    else f.call('bounds', { tabId: 'next', bounds: { width: 0, height: 0 } });
    f.call('suppress', false);
    assert.equal(f.views[1].getVisible(), false);
    f.views.forEach(v => v.originalContents.loads[0].resolve());
  }
});

test('a synchronous confirmation also suppresses a browser otherwise allowed inside a plugin dialog', async () => {
  const f = fixture(); await f.show();
  f.call('occlusion', { blocked: true, allowedTabs: ['plugin'] });
  await f.show({ tabId: 'plugin', url: 'https://fixture.test/plugin' });
  f.call('suppress', true);
  f.call('occlusion', { blocked: true });
  await f.show();
  f.call('occlusion', { blocked: true, allowedTabs: ['plugin'] });
  assert.deepEqual(f.views.map(v => v.getVisible()), [false, false]);
  f.call('suppress', false);
  assert.deepEqual(f.views.map(v => v.getVisible()), [false, true]);
  f.call('destroy', 'plugin'); f.call('occlusion', { blocked: false });
  assert.equal(f.views[0].getVisible(), true);
  f.views.forEach(v => v.originalContents.loads[0].resolve());
});

const invalidateDocument = (f, reason) => reason === 'reload'
  ? f.sender.emit('did-start-navigation', {}, 'file:///fixture/desk.html', false, true)
  : f.sender.emit('render-process-gone', {}, { reason: 'crashed' });

for (const reason of ['reload', 'crash']) {
  test(`owner ${reason} destroys previews and menu closing cannot restore the previous document`, async () => {
    const f = fixture(); await f.show(); const view = f.views[0], wc = view.originalContents;
    f.call('occlusion', { blocked: true }); f.call('suppress', true);
    invalidateDocument(f, reason);
    assert.equal(wc.isDestroyed(), true);
    assert.equal(view.getVisible(), false);
    f.states.length = 0;
    wc.loads[0].reject(Error('aborted old document'));
    wc.emit('did-stop-loading'); await flush();
    assert.equal(f.states.length, 0);
    f.call('occlusion', { blocked: false });
    assert.equal(view.getVisible(), false);
    assert.equal((await f.show({ tabId: 'new-document' })).ok, true);
    assert.equal(f.views[1].getVisible(), true, 'new document does not inherit old suppression');
    f.views[1].originalContents.loads[0].resolve(); f.call('destroy', '');
  });

  test(`owner ${reason} invalidates pending artifact preparation`, async () => {
    const artifact = deferred(), f = fixture({ artifact });
    const pending = f.show({ kind: 'artifact', artifactId: 'pending' }); await flush();
    invalidateDocument(f, reason);
    artifact.resolve({ ok: true, url: 'https://fixture.test/late' });
    assert.equal((await pending).ok, false);
    assert.equal(f.views[0].originalContents.isDestroyed(), true);
    assert.equal(f.views[0].originalContents.loads.length, 0);
  });

  test(`owner ${reason} while waiting for a session lease cannot allocate a late child view`, async () => {
    const cleanup = deferred(), f = fixture({ cleanup }); await f.show();
    f.views[0].originalContents.loads[0].resolve();
    f.call('destroy', ''); await flush();
    const pending = f.show({ tabId: 'waiting' }); await flush();
    assert.equal(f.views.length, 1, 'session cleanup must finish before creating a new view');
    invalidateDocument(f, reason); cleanup.resolve();
    assert.equal((await pending).ok, false);
    assert.equal(f.views.length, 1);
    assert.equal((await f.show({ tabId: 'fresh' })).ok, true);
    assert.equal(f.views.length, 2);
    f.views[1].originalContents.loads[0].resolve(); f.call('destroy', '');
  });
}

test('subframe and same-document navigation preserve the live preview and current modal state', async () => {
  const f = fixture(); await f.show(); const view = f.views[0], wc = view.originalContents;
  f.call('occlusion', { blocked: true }); f.call('suppress', true);
  f.sender.emit('did-start-navigation', {}, 'https://fixture.test/frame', false, false);
  f.sender.emit('did-start-navigation', {}, 'file:///fixture/desk.html#section', true, true);
  assert.equal(wc.isDestroyed(), false); assert.equal(view.getVisible(), false);
  f.call('occlusion', { blocked: false }); assert.equal(view.getVisible(), false);
  f.call('suppress', false); assert.equal(view.getVisible(), true);
  assert.equal(wc.loads.length, 1);
  wc.loads[0].resolve(); f.call('destroy', '');
});

test('document invalidation clears modal state even between disposed and newly created chat owners', async () => {
  const f = fixture(); await f.show(); f.views[0].originalContents.loads[0].resolve();
  f.call('occlusion', { blocked: true }); f.call('suppress', true); f.call('destroy', '');
  invalidateDocument(f, 'reload');
  assert.equal((await f.show({ tabId: 'new-document' })).ok, true);
  assert.equal(f.views[1].getVisible(), true);
  f.views[1].originalContents.loads[0].resolve(); f.call('destroy', '');
});

test('repeated chat reset and document reload keep only one renderer lifecycle observer', async () => {
  const f = fixture();
  for (let i = 0; i < 6; i++) {
    await f.show(); f.views.at(-1).originalContents.loads[0].resolve();
    assert.equal(f.sender.listenerCount('did-start-navigation'), 1);
    assert.equal(f.sender.listenerCount('render-process-gone'), 1);
    if (i % 2) invalidateDocument(f, 'reload'); else f.call('destroy', '');
    assert.equal(f.sender.listenerCount('destroyed'), 0, 'disposed owners release their own cleanup listener');
  }
});


test('explicitly opening an upgraded app replaces old UI; reopening the same version preserves its live window',async t=>{
 const f=fixture();t.after(()=>f.call('destroy',''));
 assert.equal((await f.detached('versioned',{appVersion:'1.0.0'})).ok,true);const first=f.windows.at(-1);
 assert.equal((await f.detached('versioned',{appVersion:'1.0.0'})).reused,true);assert.equal(f.windows.at(-1),first);
 assert.equal((await f.detached('versioned',{appVersion:'1.0.1'})).reused,undefined);assert.equal(first.dead,true);assert.notEqual(f.windows.at(-1),first);
});

test('a website preview stops at the issuer and never publishes navigation parameters or website state', async t => {
  const f = fixture();
  t.after(() => f.call('destroy', ''));
  const url = 'https://fixture.test/login';
  assert.equal((await f.show({ connectorPreview: true, url: url + '?code=private' })).ok, false);
  const result = await f.show({ connectorPreview: true, url });
  assert.equal(result.ok, true);
  const { webContents: wc, preferences } = f.views.at(-1);
  assert.match(preferences.partition, /^connector-preview-/);
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.preload, undefined);
  assert.equal(preferences.nodeIntegration, false);
  const cancel = (url, method = 'GET', resourceType = 'mainFrame') => {
    let result;
    wc.request({ url, method, resourceType }, decision => { result = decision.cancel; });
    return result;
  };
  assert.equal(cancel(url), false);
  assert.equal(cancel(url, 'POST'), true);
  assert.equal(cancel('https://third.test/'), true);
  const target = 'https://login.fixture.test/realms/staff/protocol/openid-connect/auth?client_id=private-client&state=private';
  assert.equal(cancel(target, 'GET', 'subFrame'), true);
  assert.equal(f.states.some(([, state]) => state.loginIssuer), false);
  assert.equal(cancel(target), true);
  assert.equal(f.states.at(-1)[1].loginIssuer, 'https://login.fixture.test/realms/staff');
  wc.url = target;
  wc.emit('did-stop-loading');
  assert.doesNotMatch(JSON.stringify(f.states), /private|protocol\/openid-connect|client_id/);
  for (const action of ['inspect', 'external', 'load']) {
    assert.equal((await f.call('command', { tabId: 'tab', action, url })).ok, false);
  }
  f.call('destroy', 'tab');
  assert.equal(wc.cleaned, true);
  assert.equal(wc.request, null);
});
