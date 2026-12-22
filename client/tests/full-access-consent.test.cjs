'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { create, content } = require('../main/access-control/full-access-consent');
const locale = require('../main/native-locale.cjs');
const DATA = 'soduwork-full-access-consent:data', ANSWER = 'soduwork-full-access-consent:answer';

function fixture(options = {}) {
  let id = 0;
  const windows = [], handlers = new Map();
  class Window extends EventEmitter {
    constructor(config = {}) {
      super(); this.options = config; this.destroyed = false; this.shown = false;
      const wc = this.webContents = new EventEmitter();
      wc.id = ++id; wc.destroyed = false; wc.url = 'file:///soduwork/chat.html'; wc.mainFrame = { url: wc.url };
      wc.getURL = () => wc.url; wc.isDestroyed = () => wc.destroyed;
      wc.setWindowOpenHandler = callback => { wc.openWindow = callback; };
      wc.session = Object.assign(new EventEmitter(), {
        setPermissionRequestHandler: callback => { wc.permissionRequest = callback; },
        setPermissionCheckHandler: callback => { wc.permissionCheck = callback; },
        webRequest: { onBeforeRequest: callback => { wc.request = callback; } },
      });
      windows.push(this);
    }
    getBounds() { return { x: 200, y: 100, width: 1000, height: 700 }; }
    getContentSize() { return [options.area?.width || 1000, options.area?.height || 700]; }
    setBounds(bounds) { this.bounds = bounds; }
    isDestroyed() { return this.destroyed; }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = this.webContents.destroyed = true;
      this.webContents.emit('destroyed'); this.emit('closed');
    }
    show() { this.shown = true; }
    focus() { this.focused = true; }
    async loadFile(file) {
      if (options.loadFailure) throw Error('fixture load failure');
      this.webContents.url = this.webContents.mainFrame.url = pathToFileURL(file).href;
      this.webContents.emit('did-start-navigation', {}, this.webContents.url, false, true);
      if (!options.skipFirstPaint) this.emit('ready-to-show');
    }
  }
  const parent = new Window();
  class TestView extends Window {
    constructor(config) {
      super(config);
      this.webContents.loadFile = file => this.loadFile(file);
      this.webContents.focus = () => this.focus();
      this.webContents.isFocused = () => this.focused;
      this.webContents.close = () => this.destroy();
    }
    setBackgroundColor() {}
  }
  if (options.withViews) parent.contentView = { children: [],
    addChildView(view) { this.children.push(view); },
    removeChildView(view) { this.children.splice(this.children.indexOf(view), 1); },
  };
  const confirm = create({ BrowserWindow: Window, WebContentsView: options.withViews ? TestView : undefined, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    screen: { getDisplayMatching: () => ({ workArea: options.area || { x: 0, y: 0, width: 1920, height: 1080 } }) },
    platform: options.platform || process.platform, linuxSession: options.linuxSession || 'wayland', timeoutMs: options.timeoutMs || 1000 });
  const event = window => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  return { windows, parent, confirm, event,
    data: (window, input = event(window)) => handlers.get(DATA)(input),
    size: (window, value) => handlers.get('soduwork-full-access-consent:size')(event(window), value),
    answer: (window, value, input = event(window)) => handlers.get(ANSWER)(input, value) };
}

test('Linux shows default and chat consent even without a first paint or global window coordinates', async () => {
  for (const scope of ['default', 'session']) {
    const f = fixture({ platform: 'linux', skipFirstPaint: true });
    f.parent.getBounds = () => { throw Error('global coordinates unavailable'); };
    const result = f.confirm(f.parent, { scope, source: scope === 'session' ? f.parent.webContents : undefined });
    const dialog = f.windows[1];
    assert.equal(dialog.shown, true);
    assert.equal(dialog.options.transparent, false);
    assert.equal(dialog.options.parent, f.parent);
    assert.equal(dialog.options.modal, true);
    assert.equal(dialog.options.x, undefined);
    const data = f.data(dialog);
    assert.equal(data.title, content(scope).title);
    f.answer(dialog, { requestId: data.requestId, decision: 'cancel' });
    assert.equal(await result, false);
  }
});

test('Linux X11 keeps the chat confirmation next to its trigger without waiting for first paint', async () => {
  const f = fixture({ platform: 'linux', linuxSession: 'x11', skipFirstPaint: true });
  const result = f.confirm(f.parent, { source: f.parent.webContents, anchor: { left: 450, top: 500, width: 80, height: 32 } });
  const dialog = f.windows[1];
  assert.equal(dialog.shown, true);
  assert.equal(dialog.options.x, 466);
  assert.equal(dialog.options.y, 644);
  const data = f.data(dialog);
  f.answer(dialog, { requestId: data.requestId, decision: 'cancel' });
  assert.equal(await result, false);
});

test('Windows and macOS keep the native confirmation and its original placement in settings and chat', async () => {
  for (const platform of ['win32', 'darwin']) {
    for (const scope of ['default', 'session']) {
      const f = fixture({ platform, withViews: true, skipFirstPaint: true });
      const anchor = { left: 850, top: 500, width: 80, height: 32 };
      const request = f.confirm(f.parent, { scope, anchor, source: f.parent.webContents });
      const dialog = f.windows.at(-1);
      assert.equal(f.parent.contentView.children.length, 0);
      assert.equal(dialog.options.parent, f.parent);
      assert.equal(dialog.options.modal, true);
      assert.equal(dialog.options.frame, false);
      assert.equal(dialog.options.transparent, true);
      assert.equal(dialog.shown, false);
      assert.deepEqual([dialog.options.x, dialog.options.y], scope === 'default' ? [476, 270] : [866, 644]);
      dialog.emit('ready-to-show');
      assert.equal(dialog.shown, true);
      assert.equal(f.data(dialog).bounds, undefined);
      dialog.emit('closed');
      assert.equal(await request, false);
    }
  }
});

test('chat consent keeps the visible permission menu corner through zoom and disclosure', () => {
  const { create } = require('../main/access-control/consent-position.cjs');
  const f = fixture();
  const source = f.parent.webContents;
  source.getZoomFactor = () => 1.25;
  const screen = { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) };
  const anchor = { left: 200, top: 400, height: 28, width: 84, menuEdge: 392 };
  const above = create(f.parent, { source, anchor }, screen);
  for (const height of [260, 360, 430]) {
    const card = above(height);
    assert.equal(card.x, 200 + 200 * 1.25);
    assert.equal(card.y + card.height, 100 + 392 * 1.25);
  }
  const below = create(f.parent, { source, anchor: { ...anchor, top: 50, menuEdge: 88 } }, screen);
  assert.equal(below(330).y, 100 + 88 * 1.25);
  const edge = create(f.parent, { source, anchor: { ...anchor, left: 695 } }, screen);
  assert.ok(edge(330).x + edge(330).width <= 1200);
});

test('Wayland anchors the isolated confirmation inside the owner and cancels when the view loses focus', async () => {
  const f = fixture({ platform: 'linux', withViews: true });
  f.parent.getBounds = () => { throw Error('Desktop coordinates unavailable'); };
  const opts = { source: f.parent.webContents, anchor: { left: 850, top: 500, width: 80, height: 32 } };
  const request = f.confirm(f.parent, opts);
  const view = f.parent.contentView.children.at(-1);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 1000, height: 700 });
  assert.deepEqual(f.data(view).bounds, { x: 552, y: 128, width: 448, height: 360 });
  assert.equal(f.size(view, 280).bounds.y, 208);
  assert.equal(view.options.webPreferences.sandbox, true);
  view.webContents.emit('blur');
  assert.equal(await request, false);
  assert.equal(f.parent.contentView.children.length, 0);
  assert.equal(view.isDestroyed(), true);

  const next = f.confirm(f.parent, opts), active = f.parent.contentView.children.at(-1), data = f.data(active);
  f.answer(active, { requestId: data.requestId, decision: 'allow', acknowledged: true });
  assert.equal(await next, true);
  assert.equal(f.parent.contentView.children.length, 0);
});

test('Wayland confines a zoomed embedded confirmation to its source and places it below a top-edge trigger', () => {
  const place = require('../main/access-control/consent-position.cjs');
  const source = { getZoomFactor: () => 1.25, isDestroyed: () => false };
  const owner = { getContentSize: () => [1000, 700], contentView: { children: [
    { webContents: source, getBounds: () => ({ x: 500, y: 45, width: 400, height: 600 }) },
  ] } };
  const position = place.create(owner, { source, anchor: { left: 10, top: 12, width: 24, height: 24 } }, null, true);
  assert.deepEqual(position(320), { x: 512, y: 102, width: 376, height: 320 });
});

test('embedded consent uses native view bounds, stays above its icon through height/size changes, and revokes on source navigation', async () => {
  for (const zoom of [1, 1.25]) {
    const f = fixture({ area: { x: -1920, y: 0, width: 1920, height: 1080 } });
    const content = { x: -1100, y: 50, width: 1000, height: 700 };
    const view = { x: 580, y: 30, width: 410, height: 660 };
    const source = new EventEmitter(); source.isDestroyed = () => false; source.getURL = () => 'file:///chatbar'; source.getZoomFactor = () => zoom;
    f.parent.getContentBounds = () => content;
    f.parent.contentView = { children: [{ webContents: source, getBounds: () => view }] };
    const anchor = { left: 24 / zoom, top: 610 / zoom, width: 28 / zoom, height: 28 / zoom, screenX: -9999, screenY: -9999 };
    const pending = f.confirm(f.parent, { source, anchor }), dialog = f.windows[1];
    const check = bounds => {
      assert.ok(bounds.x >= content.x + view.x && bounds.x + bounds.width <= content.x + view.x + view.width);
      assert.ok(bounds.y >= content.y + view.y && bounds.y + bounds.height <= content.y + view.y + 610 + view.height - 660 - 12);
    };
    check(dialog.options); f.size(dialog, 530); check(dialog.bounds);
    assert.equal(dialog.bounds.y + dialog.bounds.height, content.y + view.y + 610 - 12, 'expanded details remain anchored above the icon');
    content.x += 80; f.parent.emit('move'); check(dialog.bounds);
    view.width = 260; view.height = 560; f.parent.emit('resize'); check(dialog.bounds);
    assert.ok(dialog.bounds.width <= 236, 'narrow source view bounds the confirmation width');
    f.data(dialog); source.emit('did-start-navigation', {}, 'file:///other', false, true);
    assert.equal(await pending, false); assert.equal(source.listenerCount('destroyed'), 0);
    view.height = 200;
    const noAnchor = f.confirm(f.parent, {source}), fallback = f.windows.at(-1);
    assert.ok(fallback.options.y >= content.y + view.y && fallback.options.y + fallback.options.height <= content.y + view.y + view.height, 'legacy request without an icon still fits its source view');
    f.data(fallback); f.answer(fallback,{decision:'cancel'}); assert.equal(await noAnchor,false);
  }
});

test('only the dedicated top-level confirmation renderer can grant a displayed, acknowledged request', async () => {
  const f = fixture(); const result = f.confirm(f.parent), dialog = f.windows[1];
  const data = f.data(dialog);
  const value = { requestId: data.requestId, decision: 'allow', acknowledged: true };
  assert.equal(dialog.options.modal, true); assert.equal(dialog.options.parent, f.parent);
  assert.equal(dialog.options.webPreferences.sandbox, true); assert.equal(dialog.options.webPreferences.contextIsolation, true);
  assert.equal(dialog.options.webPreferences.nodeIntegration, false); assert.equal(dialog.options.webPreferences.webviewTag, false);
  assert.notEqual(dialog.options.webPreferences.preload, path.resolve(__dirname, '../preload.js'));
  assert.equal(f.data(f.parent), null);
  assert.equal(f.answer(f.parent, value).ok, false, 'parent renderer cannot self-authorize');
  assert.equal(f.answer(dialog, value, { ...f.event(dialog), senderFrame: { url: dialog.webContents.url } }).ok, false, 'subframes cannot authorize');
  assert.equal(f.answer(dialog, value, { ...f.event(dialog), sender: { id: dialog.webContents.id } }).ok, false, 'numeric ID is insufficient');
  assert.equal(f.answer(dialog, value).ok, true); assert.equal(await result, true);
  assert.equal(dialog.isDestroyed(), true); assert.equal(f.answer(dialog, value).ok, false, 'replayed answer is rejected');
  assert.equal(f.parent.listenerCount('closed'), 0); assert.equal(f.parent.webContents.listenerCount('did-start-navigation'), 0);
});

test('missing acknowledgement, wrong request, cancellation and a response before presentation fail closed', async t => {
  for (const kind of ['unchecked', 'wrong-request', 'cancel', 'not-presented']) await t.test(kind, async () => {
    const f = fixture(), result = f.confirm(f.parent), dialog = f.windows[1];
    const data = kind === 'not-presented' ? { requestId: 'forged' } : f.data(dialog);
    f.answer(dialog, { requestId: kind === 'wrong-request' ? 'old-request' : data.requestId,
      decision: kind === 'cancel' ? 'cancel' : 'allow', acknowledged: kind !== 'unchecked' });
    assert.equal(await result, false);
  });
});

test('owner closure, main-frame navigation, reload, renderer exit and dialog failure cancel authorization', async t => {
  for (const kind of ['owner-closed', 'owner-navigation', 'dialog-closed', 'renderer-gone', 'load-event', 'reload', 'redirect', 'escape']) await t.test(kind, async () => {
    const f = fixture(), result = f.confirm(f.parent), dialog = f.windows[1]; f.data(dialog);
    const ev = { preventDefault() {} };
    if (kind === 'owner-closed') f.parent.destroy();
    if (kind === 'owner-navigation') f.parent.webContents.emit('did-start-navigation', ev, 'file:///other', false, true);
    if (kind === 'dialog-closed') dialog.destroy();
    if (kind === 'renderer-gone') dialog.webContents.emit('render-process-gone');
    if (kind === 'load-event') dialog.webContents.emit('did-fail-load');
    if (kind === 'reload') dialog.webContents.emit('did-start-navigation', ev, dialog.webContents.url, false, true);
    if (kind === 'redirect') dialog.webContents.emit('will-redirect', ev);
    if (kind === 'escape') dialog.webContents.emit('before-input-event', ev, { key: 'Escape' });
    assert.equal(await result, false); assert.equal(dialog.isDestroyed(), true);
  });
});

test('duplicate requests cancel both instead of sharing consent; independent owners remain independent', async () => {
  const f = fixture(); const first = f.confirm(f.parent), firstDialog = f.windows[1];
  const old = f.data(firstDialog);
  assert.equal(await f.confirm(f.parent), false); assert.equal(await first, false); assert.equal(f.windows.length, 2);
  const next = f.confirm(f.parent), nextDialog = f.windows[2], fresh = f.data(nextDialog);
  assert.notEqual(fresh.requestId, old.requestId);
  f.answer(nextDialog, { requestId: old.requestId, decision: 'allow', acknowledged: true });
  assert.equal(await next, false);
  const other = new f.parent.constructor();
  const a = f.confirm(f.parent), aDialog = f.windows.at(-1), b = f.confirm(other), bDialog = f.windows.at(-1);
  f.answer(aDialog, { requestId: f.data(aDialog).requestId, decision: 'allow', acknowledged: true });
  bDialog.destroy(); assert.equal(await a, true); assert.equal(await b, false);
});

test('unavailable owners, load rejection and timeout never fall back to approval', async () => {
  const f = fixture({ timeoutMs: 20 });
  assert.equal(await f.confirm(null), false); f.parent.destroy(); assert.equal(await f.confirm(f.parent), false);
  const timed = fixture({ timeoutMs: 20 });
  assert.equal(await timed.confirm(timed.parent), false); assert.equal(timed.windows[1].isDestroyed(), true);
  const failed = fixture({ loadFailure: true });
  assert.equal(await failed.confirm(failed.parent), false);
});

test('isolated confirmation denies permissions, network, arbitrary local files, downloads and extra windows', async () => {
  const f = fixture({ area: { x: 0, y: 0, width: 340, height: 430 } });
  const result = f.confirm(f.parent), dialog = f.windows[1], wc = dialog.webContents;
  assert.ok(dialog.options.width <= 340); assert.ok(dialog.options.height <= 430);
  assert.equal(wc.permissionCheck(), false); let permitted = true; wc.permissionRequest(null, 'media', value => { permitted = value; }); assert.equal(permitted, false);
  let cancelled = false;
  wc.request({ url: wc.url }, value => { cancelled = value.cancel; }); assert.equal(cancelled, false);
  for (const url of ['https://example.com', 'file:///private.txt', wc.url + '?other=1']) {
    wc.request({ url }, value => { cancelled = value.cancel; }); assert.equal(cancelled, true);
  }
  let prevented = false; wc.session.emit('will-download', { preventDefault() { prevented = true; } }); assert.equal(prevented, true);
  assert.deepEqual(wc.openWindow({ url: 'https://example.com' }), { action: 'deny' }); assert.equal(await result, false);
});

test('confirmation content is localized through the native source dictionary', t => {
  t.after(() => locale.setLocale('zh-CN'));
  locale.setLocale('zh-CN'); const chinese = content(); assert.equal(chinese.title, '允许完全访问？'); assert.equal(chinese.lang, 'zh-CN');
  locale.setLocale('en-US'); const english = content(); assert.equal(english.lang, 'en-US'); assert.equal(english.cancel, 'Cancel');
  for (const [key, value] of Object.entries(english)) assert.ok(!/[\u3400-\u9fff]/.test(value), 'English translation missing: ' + key);
  for (const mode of ['execute', 'review']) {
    const bot = content('requirement-bot', { mode, adapterId: 'pi', pluginId: 'local:notes' });
    assert.notEqual(bot.title, english.title);
    assert.notEqual(bot.adjustment, english.adjustment);
    assert.equal(bot.scopeValue, 'pi · local:notes');
    for (const [key, value] of Object.entries(bot)) assert.ok(!/[\u3400-\u9fff]/.test(value), 'English translation missing: ' + key);
  }
});

test('confirmation content preserves the scope that controls session pre-acknowledgement', () => {
  assert.equal(content('session').scopeId, 'session');
  assert.equal(content('fork').scopeId, 'fork');
  assert.equal(content('default').scopeId, 'default');
  assert.equal(content('requirement-bot', { mode: 'execute' }).scopeId, 'requirement-bot');
});
