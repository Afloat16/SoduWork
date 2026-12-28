'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { create } = require('../main/desktop-overlay.cjs');

class Clock {
  time = 0;
  pending = new Map();
  setTimeout(fn, delay) { return this.add(fn, delay, 0); }
  setInterval(fn, delay) { return this.add(fn, delay, delay); }
  clearTimeout(id) { this.pending.delete(id); }
  clearInterval(id) { this.pending.delete(id); }
  add(fn, delay, interval) {
    const id = { unref() {} };
    this.pending.set(id, { fn, at: this.time + delay, interval });
    return id;
  }
  tick(duration) {
    const end = this.time + duration;
    for (;;) {
      const next = [...this.pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [id, job] = next;
      this.time = job.at;
      if (job.interval) job.at += job.interval;
      else this.pending.delete(id);
      job.fn();
    }
    this.time = end;
  }
}

function harness(t, { readyDuringLoad = false, synchronousBlur = false, translate = value => value,
  platform, ozone, spawn, session = {} } = {}) {
  const timers = new Clock();
  const app = new EventEmitter();
  if (ozone) app.commandLine = { getSwitchValue: name => name === 'ozone-platform' ? ozone : '' };
  const screen = new EventEmitter();
  screen.display = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
  screen.cursor = { x: 10, y: 10 };
  screen.getPrimaryDisplay = () => screen.display;
  screen.getCursorScreenPoint = () => screen.cursor;
  const ipcMain = new EventEmitter();
  ipcMain.handlers = new Map();
  ipcMain.handle = (channel, fn) => {
    assert.equal(ipcMain.handlers.has(channel), false, 'IPC handler registered once');
    ipcMain.handlers.set(channel, fn);
  };
  ipcMain.removeHandler = (channel) => ipcMain.handlers.delete(channel);
  const powerMonitor = new EventEmitter();
  const shortcuts = new Map();
  const globalShortcut = {
    register(key, fn) { assert.equal(shortcuts.has(key), false); shortcuts.set(key, fn); return true; },
    unregister(key) { shortcuts.delete(key); },
  };
  const notices = [];
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; notices.push(this); }
    show() {}
  }
  const windows = [];
  const workWindows = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.visible = options.show !== false;
      this.destroyed = false;
      this.calls = [];
      if (spawn) this.getNativeWindowHandle = () => Buffer.from([123, 0, 0, 0]);
      this.reloads = 0;
      this.focusCount = 0;
      this.focusable = options.focusable !== false;
      const wc = this.webContents = new EventEmitter();
      wc.isDestroyed = () => this.destroyed;
      wc.isDevToolsOpened = () => false;
      wc.openDevTools = () => {};
      wc.send = (...args) => this.calls.push(['send', ...args]);
      wc.zoom = 1;
      wc.zoomReads = 0;
      wc.getZoomFactor = () => { wc.zoomReads++; return wc.zoom; };
      wc.setZoomFactor = (value) => { wc.zoom = value; };
      wc.executeJavaScript = () => Promise.resolve(1);
      wc.invalidate = () => this.calls.push(['invalidate']);
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    isFocused() { return false; }
    getContentBounds() { return this.bounds; }
    getBounds() { return this.bounds; }
    setBounds(value) { this.bounds = { ...value }; this.calls.push(['bounds', value]); }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }); }
    setShape(value) { this.calls.push(['shape', value]); }
    setIgnoreMouseEvents(value, options) { this.ignored = value; this.forwardMouse = !!options?.forward; this.calls.push(['ignore', value]); }
    setFocusable(value) { this.focusable = value; this.calls.push(['focusable', value]); }
    setVisibleOnAllWorkspaces(visible, options) { this.calls.push(['spaces', visible, options]); }
    blur() { this.calls.push(['blur']); if (synchronousBlur) this.emit('blur'); }
    setAlwaysOnTop(value, level) { this.calls.push(['top', value, level]); }
    setTitle() {}
    hide() { this.visible = false; this.calls.push(['hide']); this.emit('hide'); }
    show() { this.visible = true; this.calls.push(['show']); this.emit('show'); }
    showInactive() { if (ozone !== 'wayland') this.show(); }
    focus() { this.focusCount++; }
    loadFile(file) {
      this.file = file;
      this.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      this.webContents.emit('did-start-loading');
      if (readyDuringLoad) ready(this);
      return Promise.resolve();
    }
    reload() { this.reloads++; this.loadFile(this.file); }
    close() { this.destroyed = true; this.emit('closed'); }
  }
  class WebContentsView {
    constructor(options) {
      const win = windows.at(-1);
      this.webContents = Object.assign(new EventEmitter(), win.webContents);
      this.webContents.isDestroyed = () => !!this.closed;
      this.webContents.close = () => { this.closed = true; };
      this.options = options;
      win.contentView = { addChildView: view => { win.child = view; } };
    }
    setBackgroundColor(color) { this.color = color; }
    setBounds(bounds) { this.bounds = bounds; }
  }
  // Generic lifecycle tests must not inherit the developer's active X11 session.
  const controller = create({ app, screen, ipcMain, BrowserWindow, WebContentsView, globalShortcut, Notification, platform, spawn, env: session,
    powerMonitor, timers, now: () => timers.time, getRendererRoot: () => 'C:/SoduWork/client',
    getIcon: () => 'icon', translate,
    getWorkWindows: () => workWindows });
  t.after(() => controller.dispose());
  function send(channel, win, ...args) { ipcMain.emit(channel, { sender: win.webContents }, ...args); }
  function ready(win) {
    win.emit?.('ready-to-show');
    if (win.child) win.webContents.emit('did-finish-load');
    send('renderer-ready', win);
    const info = query('window-get-overlay-shape', win);
    send('window-set-overlay-shape', win, [{ x: 100, y: 100, width: 60, height: 180 }], info?.revision);
  }
  function query(channel, win) { return ipcMain.handlers.get(channel)({ sender: win.webContents }); }
  return { controller, timers, screen, ipcMain, powerMonitor, app, shortcuts, notices, windows,
    workWindows, send, ready, query };
}

function companionFixture(t, options) {
  const h = harness(t, options), win = h.controller.createWindow(), sender = win.webContents;
  const url = pathToFileURL(win.file).href;
  const frame = sender.mainFrame = { url };
  sender.getURL = () => url;
  const invoke = h.ipcMain.handlers.get('window-get-companion-input');
  const read = (extra = {}) => invoke({ sender, senderFrame: frame, ...extra });
  return { ...h, win, sender, frame, url, read };
}

for (const ozone of [undefined, 'auto']) test('X11 detects a desktop session with ozone ' + ozone, t => {
  const h = companionFixture(t, { platform: 'linux', ozone, session: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':1' } });
  h.ready(h.win);
  assert.ok(h.win.child, 'use the bounded X11 host even without an explicit backend');
  assert.ok(h.win.isVisible());
  assert.ok(h.win.bounds.width < h.screen.display.bounds.width);
  assert.deepEqual(h.query('window-get-bounds', h.win), h.screen.display.bounds);
});

test('X11 companion accepts entry without a fresh global cursor sample', t => {
  const h = companionFixture(t, { platform: 'linux', ozone: 'x11' });
  const { win, sender, frame } = h;
  h.ready(win);
  h.ipcMain.emit('window-companion-layer', { sender, senderFrame: frame }, true);
  const visual = [{ x: 1700, y: 900, width: 150, height: 150 }];
  const body = [{ x: 1710, y: 930, width: 50, height: 70 },
    { x: 1790, y: 970, width: 30, height: 30 }];
  const report = (revision = 0, paint = visual) =>
    h.send('window-set-overlay-shape', win, body, revision, paint, body);
  const shape = () => h.query('window-get-overlay-shape', win);
  report();
  h.timers.tick(120);
  assert.equal(win.ignored, false, 'the desktop cannot deliver a first event to a parked window');
  assert.deepEqual(shape().applied, body, 'keep the gap and surrounding desktop clickable');
  assert.deepEqual(win.calls.filter(call => call[0] === 'shape').at(-1)[1].map(r => ({
    ...r, x: r.x + win.bounds.x, y: r.y + win.bounds.y,
  })), body, 'the native targets land at their exact screen coordinates');
  assert.equal(win.focusable, false, 'waiting for a press must not capture keyboard focus');
  h.screen.getCursorScreenPoint = () => { throw Error('global cursor unavailable'); };
  h.timers.tick(80);
  assert.equal(win.ignored, false);
  h.send('window-set-overlay-dragging', win, true);
  report();
  assert.equal(win.ignored, false);
  h.send('window-set-overlay-dragging', win, false);
  report();
  assert.deepEqual(shape().applied, body);
  win.emit('blur');
  report();
  assert.equal(win.ignored, true, 'stale acknowledgement must not restore input');
  report(shape().revision);
  assert.equal(win.ignored, false);
  h.controller.hide();
  assert.equal(win.ignored, true);
  h.controller.show();
  assert.equal(win.ignored, false);
  const bubble = { x: 1400, y: 800, width: 180, height: 40 };
  report(shape().revision, [...visual, bubble]);
  assert.equal(win.ignored, true, 'passive feedback must not claim mouse input');
  assert.deepEqual(shape().applied, [...visual, bubble]);
  // Legacy reports without a keyboard map cannot identify a pointer-only group.
  const rail = { x: 1880, y: 200, width: 40, height: 250 };
  h.send('window-set-overlay-shape', win, [...body, rail], shape().revision,
    [...visual, rail], [...body, rail]);
  assert.equal(win.ignored, true);
  assert.deepEqual(shape().applied, [...visual, rail]);
  report(shape().revision);
  assert.equal(win.ignored, false);
  h.send('window-set-overlay-shape', win, [], shape().revision, [bubble], []);
  assert.equal(win.ignored, true);
});

test('X11 keeps the rail grip and buttons reachable with or without a pet and after release', t => {
  const h = companionFixture(t, { platform: 'linux', ozone: 'x11' });
  const { win, sender, frame } = h;
  h.ready(win);
  const layer = enabled => h.ipcMain.emit('window-companion-layer', { sender, senderFrame: frame }, enabled);
  const pet = { x: 1600, y: 900, width: 72, height: 72 };
  const shape = () => h.query('window-get-overlay-shape', win);
  const report = (x, pets, keyboard = []) => {
    const rail = { x, y: 200, width: 48, height: 208 };
    const controls = [...pets, { x: x + 6, y: 206, width: 36, height: 20 },
      { x: x + 8, y: 230, width: 32, height: 32 }];
    const surfaces = [...pets, rail, ...keyboard];
    h.send('window-set-overlay-shape', win, surfaces, shape().revision, surfaces, controls, keyboard);
    return controls;
  };
  const check = controls => {
    h.timers.tick(120);
    assert.equal(win.ignored, false);
    assert.equal(win.focusable, false);
    assert.deepEqual(shape().applied, controls, 'exclude gaps, outer padding and the old location');
  };
  layer(true);
  check(report(1872, [pet]));
  h.send('window-set-overlay-dragging', win, true);
  const moved = report(800, [pet]);
  h.send('window-set-overlay-dragging', win, false);
  check(moved);
  layer(false);
  check(report(800, []));
  h.controller.hide();
  assert.equal(win.ignored, true);
  h.controller.show();
  check(moved.slice(1));
  report(800, [], [{ x: 560, y: 200, width: 200, height: 100 }]);
  assert.equal(win.ignored, true, 'keyboard panels keep the original guard');
  check(report(800, []));
  h.send('window-set-overlay-shape', win, [], shape().revision, [], [], []);
  assert.equal(win.ignored, true);
});

test('X11 clips the native backing surface while retaining desktop coordinates and discarding old pet pixels', t => {
  const h = companionFixture(t, { platform: 'linux', ozone: 'x11' });
  const { win } = h;
  h.ready(win);
  const pet = { x: 1600, y: 800, width: 140, height: 180 };
  const rail = { x: 1872, y: 300, width: 48, height: 160 };
  const shape = () => h.query('window-get-overlay-shape', win);
  const send = (r, rev = shape().revision) => h.send('window-set-overlay-shape', win, r, rev, r, r, []);
  send([pet, rail]);
  assert.deepEqual(win.bounds, { x: 1600, y: 300, width: 320, height: 680 });
  assert.equal(win.options.frame, false);
  assert.equal(win.options.transparent, true);
  assert.equal(win.child.color, '#00000000');
  assert.equal(win.child.webContents, win.webContents);
  assert.equal(win.child.options.webPreferences.contextIsolation, true);
  assert.equal(win.child.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.preload, undefined, 'only the overlay view receives the bridge');
  send([rail]);
  assert.deepEqual(win.bounds, rail);
  h.send('window-move', win, 800, 700);
  assert.deepEqual(win.bounds, rail, 'the native surface cannot move independently of its hit targets');
  assert.deepEqual(win.child.bounds, { x: -1872, y: -300, width: 1920, height: 1080 });
  assert.deepEqual(win.calls.filter(c => c[0] === 'shape').at(-1)[1], [{ ...rail, x: 0, y: 0 }]);
  const count = win.calls.filter(c => c[0] === 'bounds').length;
  win.emit('resize');
  win.emit('move');
  send([rail]);
  h.timers.tick(3100);
  assert.equal(win.calls.filter(c => c[0] === 'bounds').length, count);
  assert.deepEqual(h.query('window-get-bounds', win), h.screen.display.bounds);
  assert.equal(shape().awaitingShape, false);
  h.screen.cursor = { x: 1900, y: 384 };
  h.powerMonitor.getSystemIdleTime = () => 2;
  assert.deepEqual(h.read(), { x: 1900, y: 384, idleSeconds: 2 });
  const rev = shape().revision;
  h.screen.display.bounds = { x: -1600, y: 30, width: 1600, height: 900 };
  h.screen.emit('display-metrics-changed');
  assert.equal(win.ignored, true);
  send([pet, rail], rev);
  assert.equal(win.ignored, true);
  const moved = { ...rail, x: 1552 };
  send([moved]);
  assert.deepEqual(win.bounds, { ...moved, x: -48, y: 330 });
  assert.deepEqual(win.child.bounds, { x: -1552, y: -300, width: 1600, height: 900 });
  assert.equal(win.ignored, false);
  win.close();
  assert.equal(win.child.closed, true);
});

for (const method of ['setShape', 'setBounds']) test('X11 recovers after display failure in ' + method, t => {
  const h = companionFixture(t, { platform: 'linux', ozone: 'x11' });
  const { win } = h;
  h.ready(win);
  assert.equal(win.isVisible(), true);
  const original = win[method];
  win[method] = () => { throw new Error('native geometry unavailable'); };
  h.screen.display.bounds = { x: 20, y: 40, width: 1600, height: 900 };
  h.screen.emit('display-metrics-changed');
  assert.equal(win.ignored, true);
  assert.equal(win.isVisible(), false);
  assert.equal(h.controller.emergency, true);
  win[method] = original;
  h.controller.recoverFromEmergency();
  h.ready(win);
  assert.equal(win.isVisible(), true);
  // The legacy single-region shape also contains a detached 1px anchor.
  assert.deepEqual(win.child.bounds, { x: -98, y: -100, width: 1600, height: 900 });
  assert.equal(win.bounds.x, 118);
  const native = win.calls.filter(c => c[0] === 'shape').at(-1)[1];
  assert.equal(native[0].x + win.bounds.x, 120);
  assert.equal(win.bounds.y, 140);
});

function composited(t) {
  const worker = new EventEmitter();
  worker.stdin = new EventEmitter();
  worker.stdout = new EventEmitter();
  const writes = [];
  worker.stdin.write = text => writes.push(JSON.parse(text));
  worker.kill = () => { worker.killed = true; };
  const fixture = companionFixture(t, { platform: 'linux', ozone: 'x11', spawn: (cmd, args) => {
    assert.equal(args.at(-1), '123');
    assert.deepEqual(args.slice(0, 4), ['-I', '-S', '-u', '-c']);
    return worker;
  } });
  const { win, send, query } = fixture;
  fixture.ready(win);
  const report = rects => send('window-set-overlay-shape', win, rects,
    query('window-get-overlay-shape', win).revision, rects, rects, []);
  const ack = (value = 'A') => worker.stdout.emit('data', Buffer.from(value));
  return { ...fixture, worker, writes, ack, report };
}

test('composited X11 paints through the gap, uses separate scaled targets and drops superseded shapes', t => {
  const { win, screen, worker, writes, ack, report, controller } = composited(t);
  const pet = { x: 1500, y: 800, width: 62, height: 62 };
  const rail = { x: 1560, y: 200, width: 33, height: 141 };
  screen.display.scaleFactor = 1.5;
  report([pet, rail]);
  assert.equal(win.isVisible(), false, 'wait for transparent input to be ready');
  ack('R');
  assert.equal(win.isVisible(), true);
  assert.equal(win.ignored, true, 'Chromium always defaults to passthrough');
  assert.deepEqual(writes, [[[0, 900, 93, 93], [90, 0, 50, 212]]]);
  report([pet]);
  report([pet, rail]);
  report([rail]);
  assert.equal(writes.length, 1);
  ack();
  assert.deepEqual(writes[1], [[0, 0, 50, 212]]);
  assert.equal(win.calls.some(c => c[0] === 'shape'), false, 'do not discard transparent backing pixels');
  ack();
  controller.hide();
  assert.deepEqual(writes[2], []);
  assert.equal(win.isVisible(), false);
  win.close();
  assert.equal(worker.killed, true);
  ack();
  assert.equal(writes.length, 3, 'late acknowledgement cannot restore a closed overlay');
});

test('X11 keeps the paint envelope stable as only the visible controls change', t => {
  const { win, writes, ack, send, query } = composited(t);
  const visual = [{ x: 1600, y: 800, width: 120, height: 120 }];
  const revision = query('window-get-overlay-shape', win).revision;
  const paint = x => send('window-set-overlay-shape', win, visual, revision, visual,
    [{ x, y: 806, width: 66, height: 66 }], []);
  paint(1606);
  ack('R');
  ack();
  const before = win.calls.filter(c => c[0] === 'bounds').length;
  paint(1611);
  assert.deepEqual(win.bounds, visual[0]);
  assert.equal(win.calls.filter(c => c[0] === 'bounds').length, before);
  assert.deepEqual(writes, [[[6, 6, 66, 66]], [[11, 6, 66, 66]]]);
});

test('X11 must release input across blur even when the same controls immediately reappear', t => {
  const { win, report, writes, ack } = composited(t);
  const targets = [{ x: 1420, y: 120, width: 40, height: 180 }];
  report(targets);
  ack('R');
  win.emit('blur');
  report(targets);
  ack();
  assert.deepEqual(writes[1], []);
  ack();
  assert.deepEqual(writes[2], writes[0]);
});

test('X11 input timeout returns to bounded native clipping without replaying stale targets', t => {
  const { win, worker, timers, ack, report, writes } = composited(t);
  const pet = { x: 1600, y: 840, width: 70, height: 70 };
  const rail = { x: 1770, y: 200, width: 36, height: 178 };
  report([pet, rail]);
  ack('R');
  report([pet]);
  timers.tick(1600);
  assert.equal(worker.killed, true);
  assert.equal(win.isVisible(), true);
  assert.deepEqual(win.bounds, pet);
  assert.deepEqual(win.calls.filter(c => c[0] === 'shape').at(-1)[1], [{ ...pet, x: 0, y: 0 }]);
  ack();
  worker.emit('exit', 1);
  assert.equal(writes.length, 1);
});

test('missing X11 input helper preserves startup, hidden state and shape recovery', t => {
  const { win, worker, report, controller, ack, writes } = composited(t);
  const rail = { x: 1800, y: 270, width: 37, height: 188 };
  report([rail]);
  controller.hide();
  worker.emit('error', new Error('unavailable'));
  ack('R');
  assert.equal(win.isVisible(), false);
  assert.equal(win.ignored, true);
  controller.show();
  assert.equal(win.isVisible(), true);
  assert.deepEqual(win.bounds, rail);
  assert.equal(win.ignored, false);
  assert.deepEqual(writes, []);
});

test('native Wayland bounds input to a visible panel without polling global coordinates', t => {
  const h = companionFixture(t, { platform: 'linux', ozone: 'wayland' });
  const { win } = h;
  h.screen.cursor = { x: 0, y: 0 };
  assert.equal(win.options.transparent, false);
  assert.equal(win.options.frame, true);
  assert.ok(win.bounds.width < 500 && win.bounds.height < 600);
  assert.equal(win.ignored, true);
  h.ready(win);
  const info = () => h.query('window-get-overlay-shape', win);
  const pet = { x: 48, y: 210, width: 72, height: 72 };
  const rail = { x: 270, y: 40, width: 48, height: 208 };
  const report = (rects, revision = info().revision, visual = rects) =>
    h.send('window-set-overlay-shape', win, rects, revision, visual, rects, []);
  for (const targets of [[pet], [rail], [pet, rail]]) {
    report(targets);
    h.timers.tick(80);
    assert.equal(win.ignored, false);
    assert.deepEqual(info().requested, targets);
    assert.equal(win.focusable, false);
    assert.equal(info().supported, false);
    assert.deepEqual(info().displays, [], 'keep desktop coordinates out of the panel');
  }
  assert.equal(h.read(), null, 'no fabricated global pointer');
  const bounds = { ...win.bounds };
  h.screen.emit('display-metrics-changed');
  h.timers.tick(3000);
  assert.deepEqual(win.bounds, bounds);
  const rev = info().revision;
  h.controller.notifyBlur();
  report([pet], rev);
  assert.equal(win.ignored, true);
  report([pet]);
  assert.equal(win.ignored, false);
  report([], info().revision, [pet]);
  assert.equal(win.ignored, true, 'feedback stays passive');
  report([{ x: 1200, y: 700, width: 72, height: 72 }]);
  assert.equal(win.ignored, true);
  assert.equal(win.visible, false);
  report([rail]);
  h.controller.hide();
  assert.equal(win.ignored, true);
  h.controller.show();
  assert.equal(win.ignored, false);
  h.controller.emergencyPassthrough('test');
  report([pet]);
  assert.equal(win.ignored, true);
  assert.equal(win.visible, false);
});

test('Wayland panel dismissals wait for an explicit enable and do not prevent quitting', t => {
  const h = harness(t, { platform: 'linux', ozone: 'wayland' });
  const { controller } = h;
  controller.start();
  const win = controller.createWindow();
  h.send('renderer-ready', win);
  assert.equal(win.visible, false);
  const report = () => h.send('window-set-overlay-shape', win, [{ x: 10, y: 10, width: 40, height: 40 }], 0);
  report();
  assert.equal(win.visible, true, 'map without ready-to-show or showInactive on Wayland');
  for (const action of ['close', 'minimize']) {
    let prevented = false;
    let minimized = action === 'minimize';
    win.isMinimized = () => minimized;
    win.restore = () => { minimized = false; };
    win.emit(action, { preventDefault() { prevented = true; } });
    assert.ok(prevented);
    report();
    assert.equal(win.visible, false, 'a renderer refresh must not undo dismissal');
    assert.equal(minimized, action === 'minimize');
    controller.restorePanel();
    controller.restorePanel();
    assert.equal(win.visible, true);
    assert.equal(minimized, false);
    assert.equal(h.windows.length, 1);
  }
  controller.hide();
  controller.restorePanel();
  assert.equal(win.visible, false, 'explicit tray hiding still wins');
  h.app.emit('before-quit');
  win.emit('close', { preventDefault() { assert.fail('quit must close the panel'); } });
  win.close();
  controller.restorePanel();
  assert.equal(controller.window, null);
});

test('panel recovery replaces a lost Wayland host once and respects workspace and emergency suppression', t => {
  for (const [platform, ozone] of [['linux', 'wayland'], ['linux', 'x11'], ['win32'], ['darwin']]) {
    const h = harness(t, { platform, ozone });
    const original = h.controller.createWindow();
    original.close();
    h.controller.setWorkspaceMaximized(true);
    h.controller.restorePanel();
    h.controller.restorePanel();
    if (ozone !== 'wayland') {
      assert.equal(h.controller.window, null);
      continue;
    }
    assert.equal(h.windows.length, 2);
    const win = h.controller.window;
    h.ready(win);
    assert.equal(win.visible, false);
    h.controller.setWorkspaceMaximized(false);
    assert.equal(win.visible, true);
    h.controller.emergencyPassthrough('test');
    h.controller.restorePanel();
    assert.equal(win.visible, false);
    assert.equal(h.controller.emergency, true);
  }
});

test('Windows and macOS retain polling for a companion or shared rail', t => {
  for (const [platform, ozone] of [['win32', 'x11'], ['darwin', 'x11']]) {
    const h = companionFixture(t, { platform, ozone });
    const { win, sender, frame } = h;
    h.ready(win);
    h.ipcMain.emit('window-companion-layer', { sender, senderFrame: frame }, true);
    const pet = [{ x: 1200, y: 700, width: 72, height: 72 }];
    h.send('window-set-overlay-shape', win, pet, 0, pet, pet);
    h.timers.tick(80);
    assert.equal(win.ignored, true, platform);
    h.screen.cursor = { x: 1230, y: 730 };
    h.timers.tick(80);
    assert.equal(win.ignored, false, platform);
    const rail = { x: 1872, y: 200, width: 48, height: 208 };
    const both = [...pet, rail];
    h.screen.cursor = { x: 900, y: 520 };
    h.send('window-set-overlay-shape', win, both, 0, both, both, []);
    h.timers.tick(80);
    assert.equal(win.ignored, true, platform);
    h.screen.cursor = { x: 1890, y: 212 };
    h.timers.tick(80);
    assert.equal(win.ignored, false, platform);
  }
});

test('companion samples cursor and system idle on demand in overlay coordinates without changing input', t => {
  const h = companionFixture(t);
  h.ready(h.win);
  h.win.setPosition(-1280, -40);
  h.screen.cursor = { x: -1240, y: 30 };
  let idle = 180, reads = 0;
  h.powerMonitor.getSystemIdleTime = () => { reads++; return idle; };
  const pending = h.timers.pending.size;
  h.win.calls.length = 0;
  assert.deepEqual(h.read(), { x: 40, y: 70, idleSeconds: 180 });
  idle = 0; // Keyboard activity resets system idle without moving the pointer.
  assert.deepEqual(h.read(), { x: 40, y: 70, idleSeconds: 0 });
  h.screen.cursor = { x: -1290, y: 40 };
  h.screen.dipToScreenRect = () => ({ x: -1920, y: -60,
    width: h.win.bounds.width * 1.5, height: h.win.bounds.height * 1.5 });
  h.screen.dipToScreenPoint = () => ({ x: -1950, y: 90 });
  const local = process.platform === 'win32' ? { x: -20, y: 100 } : { x: -10, y: 80 };
  assert.deepEqual(h.read(), { ...local, idleSeconds: 0 });
  assert.equal(reads, 3);
  assert.equal(h.timers.pending.size, pending);
  assert.deepEqual(h.win.calls, []);
});

test('companion rejects foreign windows, subframes, detached frames and navigated documents before sampling', t => {
  const h = companionFixture(t);
  h.ready(h.win);
  let reads = 0;
  h.powerMonitor.getSystemIdleTime = () => ++reads;
  h.screen.getCursorScreenPoint = () => { reads++; return h.screen.cursor; };
  assert.equal(h.read({ sender: { ...h.sender } }), null);
  assert.equal(h.read({ senderFrame: null }), null);
  assert.equal(h.read({ senderFrame: { url: h.url } }), null);
  h.frame.detached = true;
  assert.equal(h.read(), null);
  h.frame.detached = false;
  for (const url of [h.url.replace('index.html', 'desk.html'), 'file:///other/index.html', 'https://example.org/index.html']) {
    h.frame.url = url;
    assert.equal(h.read(), null);
    h.sender.getURL = () => url;
    assert.equal(h.read(), null);
    h.frame.url = h.url;
    assert.equal(h.read(), null);
    h.sender.getURL = () => h.url;
  }
  h.sender.isDestroyed = () => true;
  assert.equal(h.read(), null);
  assert.equal(reads, 0);
});

test('companion stops sampling while unready, hidden, minimized, awaiting a new shape or closed', t => {
  const h = companionFixture(t);
  let reads = 0;
  h.powerMonitor.getSystemIdleTime = () => ++reads;
  assert.equal(h.read(), null);
  h.ready(h.win);
  h.controller.hide();
  assert.equal(h.read(), null);
  h.controller.show();
  h.controller.setWorkspaceMaximized(true);
  assert.equal(h.read(), null);
  h.controller.setWorkspaceMaximized(false);
  h.win.isMinimized = () => true;
  assert.equal(h.read(), null);
  h.win.isMinimized = () => false;
  assert.equal(h.read().idleSeconds, 1);
  h.controller.notifyBlur();
  assert.equal(h.read(), null);
  h.win.close();
  assert.equal(h.read(), null);
  assert.equal(reads, 1);
});

test('native companion visibility waits for the first shape and follows workspace and tray transitions once', t => {
  const h = companionFixture(t), win = h.win;
  const updates = () => win.calls.filter(call => call[1] === 'overlay-companion-visibility').map(call => call[2]);
  h.controller.setWorkspaceMaximized(true);
  win.emit('ready-to-show');
  h.send('renderer-ready', win);
  assert.deepEqual(updates(), [], 'the renderer needs to mount before it can publish the initial shape');
  h.send('window-set-overlay-shape', win, [{ x: 40, y: 50, width: 60, height: 70 }], 0);
  assert.deepEqual(updates(), [false], 'initially hidden windows do not emit hide');
  h.controller.setWorkspaceMaximized(false);
  h.controller.show();
  h.controller.hide();
  h.controller.hide();
  h.controller.show();
  h.controller.setWorkspaceMaximized(true);
  assert.deepEqual(updates(), [false, true, false, true, false]);
  h.controller.reload();
  h.ready(win);
  assert.deepEqual(updates(), [false, true, false, true, false, false], 'a fresh document gets the current state');
  h.frame.url = 'file:///other/index.html';
  h.controller.setWorkspaceMaximized(false);
  assert.equal(updates().length, 6, 'foreign documents must not receive visibility updates');
});

test('a visible overlay resumes animated pets even when showInactive omits the show event', t => {
  const h = companionFixture(t), win = h.win;
  const updates = () => win.calls.filter(call => call[1] === 'overlay-companion-visibility').map(call => call[2]);
  h.controller.hide();
  h.ready(win);
  assert.deepEqual(updates(), [false]);
  win.showInactive = () => { win.visible = true; };
  h.controller.show();
  assert.deepEqual(updates(), [false, true]);
  win.emit('show');
  h.send('renderer-heartbeat', win);
  assert.deepEqual(updates(), [false, true], 'a late event must not restart the actor');
});

test('a delayed native show recovers on the existing heartbeat without waking a hidden pet', t => {
  const h = companionFixture(t), win = h.win;
  const updates = () => win.calls.filter(call => call[1] === 'overlay-companion-visibility').map(call => call[2]);
  h.controller.hide();
  h.ready(win);
  win.showInactive = () => {};
  h.controller.show();
  h.send('renderer-heartbeat', win);
  assert.deepEqual(updates(), [false]);
  win.visible = true;
  h.send('renderer-heartbeat', win);
  h.send('renderer-heartbeat', win);
  assert.deepEqual(updates(), [false, true]);
  h.controller.hide();
  h.send('renderer-heartbeat', win);
  assert.deepEqual(updates(), [false, true, false]);
});

test('a heartbeat repairs a missed visibility message using only the native window state', t => {
  const h = companionFixture(t), win = h.win;
  h.ready(win);
  win.calls.length = 0;
  const updates = () => win.calls.filter(call => call[1] === 'overlay-companion-visibility').map(call => call[2]);
  h.send('renderer-heartbeat', win, false);
  h.send('renderer-heartbeat', win, true);
  assert.deepEqual(updates(), [true]);
  h.controller.hide();
  win.calls.length = 0;
  h.send('renderer-heartbeat', win, true);
  h.send('renderer-heartbeat', win, false);
  assert.deepEqual(updates(), [false]);
  assert.equal(win.isVisible(), false);
});

test('companion returns null for missing, denied or invalid operating system samples', t => {
  const h = companionFixture(t);
  h.ready(h.win);
  assert.equal(h.read(), null);
  const denied = () => { throw new Error('denied'); };
  for (const fn of [denied, () => NaN, () => -1]) {
    h.powerMonitor.getSystemIdleTime = fn;
    assert.equal(h.read(), null);
  }
  h.powerMonitor.getSystemIdleTime = () => 0;
  for (const fn of [denied, () => undefined, () => ({ x: 0, y: Infinity })]) {
    h.screen.getCursorScreenPoint = fn;
    assert.equal(h.read(), null);
  }
  h.screen.getCursorScreenPoint = () => h.screen.cursor;
  h.win.getContentBounds = () => ({ x: NaN, y: 0 });
  assert.equal(h.read(), null);
});

test('preload offers the no-argument companion query only on the local overlay main frame', async t => {
  const h = companionFixture(t), calls = [];
  h.ready(h.win);
  h.powerMonitor.getSystemIdleTime = () => 5;
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = (...args) => { calls.push(args); return h.read(); };
  const preload = require('node:fs').readFileSync(path.resolve(__dirname, '../preload.js'), 'utf8');
  function bridge(url, isMainFrame) {
    const exposed = {};
    require('node:vm').runInNewContext(preload, {
      process: { isMainFrame }, location: new URL(url),
      require: () => ({ ipcRenderer, webUtils: {},
        contextBridge: { exposeInMainWorld(name, api) { exposed[name] = api; } } }),
    });
    return exposed.soduWorkAPI;
  }
  assert.equal(bridge(h.url, false).getCompanionInput, undefined);
  assert.equal(bridge(h.url, false).onCompanionVisibility, undefined);
  assert.equal(bridge(h.url, false).setCompanionLayer, undefined);
  assert.equal(bridge(h.url.replace('index.html', 'desk.html'), true).onDockSuppression, undefined);
  assert.equal(bridge(h.url.replace('index.html', 'desk.html'), true).setCompanionLayer, undefined);
  assert.equal(bridge(h.url.replace('index.html', 'desk.html'), true).getCompanionInput, undefined);
  assert.equal(bridge(h.url.replace('index.html', 'desk.html'), true).onCompanionVisibility, undefined);
  assert.equal(bridge('https://example.org/index.html', true).getCompanionInput, undefined);
  const api = bridge(h.url, true);
  const sent = [], dock = [];
  ipcRenderer.send = (...args) => sent.push(args);
  api.setCompanionLayer(true, false);
  api.setCompanionLayer(false);
  assert.deepEqual(sent, [['window-companion-layer', true], ['window-companion-layer', false]]);
  api.sendHeartbeat(false);
  assert.deepEqual(sent.pop(), ['renderer-heartbeat', false]);
  const offDock = api.onDockSuppression((...args) => dock.push(args));
  ipcRenderer.emit('overlay-dock-suppression', {}, true, true);
  ipcRenderer.emit('overlay-dock-suppression', {}, false);
  offDock();
  ipcRenderer.emit('overlay-dock-suppression', {}, true);
  assert.deepEqual(dock, [[true], [false]]);
  assert.equal(ipcRenderer.listenerCount('overlay-dock-suppression'), 0);
  const updates = [];
  const unsubscribe = api.onCompanionVisibility((...args) => updates.push(args));
  for (const value of [false, null, 'hidden', true]) ipcRenderer.emit('overlay-companion-visibility', {}, value);
  unsubscribe();
  ipcRenderer.emit('overlay-companion-visibility', {}, false);
  assert.deepEqual(updates, [[false], [true]]);
  assert.equal(ipcRenderer.listenerCount('overlay-companion-visibility'), 0);
  assert.deepEqual(await api.getCompanionInput('ignored'), { x: 10, y: 10, idleSeconds: 5 });
  assert.deepEqual(calls, [['window-get-companion-input']]);
  ipcRenderer.invoke = () => Promise.reject(new Error('gone'));
  assert.equal(await api.getCompanionInput(), null);
  ipcRenderer.invoke = () => { throw new Error('closed'); };
  assert.equal(await api.getCompanionInput(), null);
  assert.equal(api.pagePerformance.snapshot().events.length, 0);
});

test('startup timeout notifications identify the missing signal and reload action in each native locale', t => {
  const locale = require('../main/native-locale.cjs');
  const previous = locale.getLocale();
  t.after(() => locale.setLocale(previous));
  for (const [id, startup, region, retry] of [
    ['zh-CN', '启动就绪超时', '桌面组件区域', '点击托盘图标'],
    ['en-US', 'finish starting', 'clickable area', 'tray icon'],
    ['ja-JP', '起動が完了', 'クリックできる範囲', 'トレイアイコン'],
    ['ko-KR', '시작을 완료', '클릭할 수 있는 영역', '트레이 아이콘'],
  ]) {
    locale.setLocale(id);
    const h = harness(t, { translate: locale.translate });
    const win = h.controller.createWindow();
    h.timers.tick(120000);
    const first = h.notices[0];
    assert.ok(first.options.body.includes(startup) && first.options.body.includes(retry), first.options.body);
    first.emit('click');
    assert.equal(win.reloads, 1);
    h.send('renderer-ready', win);
    h.timers.tick(120000);
    const second = h.notices[1];
    assert.ok(second.options.body.includes(region) && second.options.body.includes(retry), second.options.body);
  }
});

test('blur keeps visible native regions while every input path waits for a fresh renderer revision', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  h.screen.cursor = { x: 110, y: 110 };
  h.ready(win);
  const before = h.query('window-get-overlay-shape', win);
  win.calls.length = 0;
  win.emit('blur');
  const pending = h.query('window-get-overlay-shape', win);
  assert.deepEqual(pending.applied, before.applied, 'blur never clips the visible dock');
  assert.equal(pending.awaitingShape, true);
  assert.equal(pending.revision, before.revision + 1);
  assert.equal(win.calls.some(call => call[0] === 'shape'), false, 'blur needs no native repaint');
  h.send('window-set-ignore-mouse-events', win, false);
  win.show();
  win.emit('ready-to-show');
  h.controller.setWorkspaceMaximized(true);
  h.controller.setWorkspaceMaximized(false);
  h.timers.tick(450);
  assert.equal(win.ignored, true, 'polling, show and delayed redraw cannot release input');
  assert.equal(win.focusable, false);
  assert.deepEqual(h.query('window-get-overlay-shape', win).applied, before.applied);
  const staleRects = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  h.send('window-set-overlay-shape', win, staleRects, before.revision);
  h.send('window-set-overlay-shape', win, staleRects);
  const foreign = { webContents: new EventEmitter() };
  h.send('window-set-overlay-shape', foreign, staleRects, pending.revision);
  assert.equal(win.ignored, true, 'stale and foreign shape reports do not release input');
  assert.deepEqual(h.query('window-get-overlay-shape', win).applied, before.applied);
  h.send('window-set-overlay-shape', win, before.requested, pending.revision);
  assert.equal(win.ignored, false);
  assert.equal(win.focusable, true);
  assert.equal(h.query('window-get-overlay-shape', win).awaitingShape, false);
});

test('synchronous and repeated blur preserve one pending revision and reject earlier acknowledgements', (t) => {
  const h = harness(t, { synchronousBlur: true });
  const win = h.controller.createWindow();
  h.screen.cursor = { x: 110, y: 110 };
  h.ready(win);
  win.calls.length = 0;
  win.emit('blur');
  const pending = h.query('window-get-overlay-shape', win);
  win.emit('blur');
  h.timers.tick(80);
  assert.equal(h.query('window-get-overlay-shape', win).revision, pending.revision);
  assert.equal(win.calls.filter(call => call[0] === 'send' && call[1] === 'overlay-window-blur').length, 1);
  h.send('window-set-overlay-shape', win, pending.requested, pending.revision);
  assert.equal(win.ignored, false);
  win.emit('blur');
  const next = h.query('window-get-overlay-shape', win);
  assert.equal(next.revision, pending.revision + 1);
  h.send('window-set-overlay-shape', win, pending.requested, pending.revision);
  assert.equal(win.ignored, true);
  h.send('window-set-overlay-shape', win, next.requested, next.revision);
  assert.equal(win.ignored, false);
});

test('reload invalidates blur acknowledgements and pending show callbacks keep the new page parked', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  h.ready(win);
  win.emit('blur');
  const pending = h.query('window-get-overlay-shape', win);
  win.show();
  h.controller.reload();
  const loading = h.query('window-get-overlay-shape', win);
  assert.ok(loading.revision > pending.revision);
  h.send('window-set-overlay-shape', win, pending.requested, pending.revision);
  h.timers.tick(0);
  assert.equal(win.ignored, true);
  assert.deepEqual(h.query('window-get-overlay-shape', win).requested, []);
  if (process.platform !== 'darwin') assert.equal(h.query('window-get-overlay-shape', win).applied[0].width, 1);
  h.ready(win);
  h.screen.cursor = { x: 110, y: 110 };
  h.timers.tick(40);
  assert.equal(win.ignored, false);
});

test('multi-component overlay stays passive through blur and emergency rejects even current renderer reports', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  const rects = [{ x: 100, y: 100, width: 60, height: 180 }, { x: 300, y: 100, width: 40, height: 40 }];
  h.send('renderer-ready', win);
  h.send('window-set-overlay-shape', win, rects);
  win.emit('blur');
  const pending = h.query('window-get-overlay-shape', win);
  win.show();
  h.timers.tick(120);
  h.send('window-set-ignore-mouse-events', win, false);
  assert.equal(win.ignored, true);
  assert.deepEqual(h.query('window-get-overlay-shape', win).requested, rects);
  h.controller.emergencyPassthrough('fixture');
  h.send('window-set-overlay-shape', win, rects, pending.revision);
  assert.deepEqual(h.query('window-get-overlay-shape', win).requested, []);
  assert.equal(win.ignored, true);
  assert.equal(win.visible, false);
});

test('controller owns one overlay and preserves renderer/preload paths', (t) => {
  const h = harness(t);
  h.controller.start();
  h.controller.start();
  const win = h.controller.createWindow();
  assert.equal(h.controller.createWindow(), win);
  assert.equal(h.windows.length, 1);
  assert.equal(h.shortcuts.size, 2);
  assert.equal(h.powerMonitor.listenerCount('resume'), 1);
  assert.equal(win.options.webPreferences.preload, path.join('C:/SoduWork/client', 'preload.js'));
  assert.equal(win.file, path.join('C:/SoduWork/client', 'index.html'));
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.backgroundColor, '#00000000');
  assert.equal(win.options.thickFrame, false);
  assert.equal(win.visible, false, 'startup waits for paint and clipped geometry');
  if (process.platform === 'win32' || process.platform === 'linux') assert.equal(win.options.type, 'toolbar');
  assert.equal(win.ignored, true, 'startup never intercepts the desktop');
  if (process.platform === 'win32' || process.platform === 'linux') {
    assert.equal(h.query('window-get-overlay-shape', win).applied[0].width, 1);
  } else {
    assert.equal(h.query('window-get-overlay-shape', win).applied.length, 0,
      'mac 没有原生裁剪，动态穿透不产生 applied 区域');
  }
  if (process.platform === 'darwin') {


    const spacePins = win.calls.filter(call => call[0] === 'spaces');
    assert.equal(spacePins.length, 0,
      '覆盖窗不得再跨 Space（全住第一个桌面，全屏时自然不可见）');
    const tops = win.calls.filter(call => call[0] === 'top');
    assert.deepEqual(tops[0], ['top', true, 'floating'],
      'mac 置顶级别用 floating：高于普通窗口，低于全屏窗口');
  }
  assert.throws(() => { h.controller.window = null; }, TypeError);
});

test('ready received inside loadFile survives startup and busy/GC heartbeat gaps', (t) => {
  const h = harness(t, { readyDuringLoad: true });
  h.controller.createWindow();
  h.timers.tick(45000);
  assert.equal(h.controller.emergency, false);
  assert.equal(h.notices.length, 0);
});

test('subframe loads and fragment navigation preserve the initialized overlay', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const shape = h.query('window-get-overlay-shape', win);
  for (const navigation of [
    { isMainFrame: false, isSameDocument: false },
    { isMainFrame: true, isSameDocument: true },
  ]) {
    win.webContents.emit('did-start-navigation', navigation);
    win.webContents.emit('did-start-loading');
    h.timers.tick(15000);
    assert.equal(h.controller.emergency, false);
    assert.deepEqual(h.query('window-get-overlay-shape', win), shape);
    assert.equal(win.visible, true);
  }
});

test('a slow document with regular heartbeats can finish rendering and reveal the overlay', t => {
  const h = harness(t), win = h.controller.createWindow();
  for (let i = 0; i < 10; i++) {
    h.timers.tick(2000);
    h.send('renderer-heartbeat', win);
  }
  assert.equal(h.controller.emergency, false);
  assert.equal(win.visible, false);
  assert.equal(win.ignored, true);
  win.webContents.emit('dom-ready');
  h.ready(win);
  h.timers.tick(60000);
  assert.equal(win.visible, true);
  assert.equal(h.controller.emergency, false);
});

test('heartbeats cannot keep an unfinished document or a failed initialization alive forever', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.send('renderer-heartbeat', win);
  for (let i = 0; i < 30; i++) {
    h.timers.tick(2000);
    h.send('renderer-heartbeat', win);
  }
  assert.equal(h.controller.emergency, true);
  h.controller.recoverFromEmergency();
  h.send('renderer-heartbeat', win);
  h.timers.tick(5000);
  win.webContents.emit('dom-ready');
  h.timers.tick(14999);
  h.send('renderer-heartbeat', win);
  assert.equal(h.controller.emergency, false);
  h.timers.tick(1);
  assert.equal(h.controller.emergency, true);
});

test('a loading document that stops sending heartbeats still times out', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.timers.tick(8000);
  h.send('renderer-heartbeat', win);
  h.timers.tick(14999);
  assert.equal(h.controller.emergency, false);
  h.timers.tick(1);
  assert.equal(h.controller.emergency, true);
});

test('other work windows cannot supply overlay ready, heartbeat or shape', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  const foreign = { webContents: new EventEmitter() };
  h.ready(foreign);
  h.send('renderer-heartbeat', foreign);
  assert.equal(h.query('window-get-overlay-shape', foreign), null);
  assert.equal(h.query('window-get-overlay-shape', win).reported, false);
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, true);
  assert.equal(win.visible, false);
  assert.equal(win.ignored, true);
});

test('a captured press keeps fast movement outside its last region, then restores passthrough', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.screen.cursor = { x: 120, y: 120 }; h.timers.tick(40);
  h.send('window-set-overlay-dragging', win, true);
  h.screen.cursor = { x: 1000, y: 700 };
  h.workWindows.push({ isDestroyed: () => false, getBounds: () => ({ x: 900, y: 600, width: 400, height: 300 }) });
  h.timers.tick(120);
  assert.equal(win.ignored, false);
  h.send('window-set-overlay-dragging', win, false);
  assert.equal(win.ignored, true);
});

test('idle input guard only reads work-window bounds where overlap changes the decision', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win); h.timers.tick(0);
  const work = new win.constructor({ x: 0, y: 0, width: 900, height: 800, show: true });
  let reads = 0;
  work.getBounds = () => { reads++; return work.bounds; };
  h.workWindows.push(work);
  h.timers.tick(1000);
  assert.equal(reads, 0, 'transparent desktop space already passes clicks through');
  h.screen.cursor = { x: 110, y: 110 };
  h.timers.tick(40);
  assert.ok(reads > 0);
  assert.equal(win.ignored, true, 'an overlapping workspace still wins');
  work.bounds.x = 500;
  h.timers.tick(40);
  assert.equal(win.ignored, false, 'moving a work window is detected even with a stationary cursor');
  const target = [{ x: 100, y: 100, width: 60, height: 180 }];
  work.bounds.x = 0;
  h.send('window-set-overlay-shape', win, target, h.query('window-get-overlay-shape', win).revision, target, target);
  reads = 0;
  h.timers.tick(1000);
  assert.equal(reads, 0);
  assert.equal(win.ignored, false, 'exact priority targets still receive input');
});

test('stationary Windows guard skips repeated DPI conversion only in transparent space', t => {
  const h = harness(t, { platform: 'win32' }), win = h.controller.createWindow();
  h.ready(win); h.timers.tick(3200);
  let samples = 0, points = 0, rects = 0;
  h.screen.getCursorScreenPoint = () => { samples++; return h.screen.cursor; };
  h.screen.dipToScreenPoint = p => { points++; return p; };
  h.screen.dipToScreenRect = (_, rect) => { rects++; return rect; };
  h.screen.cursor = { x: 250, y: 110 };
  for (let i = 0; i < 30; i++) {
    h.send('renderer-heartbeat', win, true);
    h.timers.tick(2000);
  }
  assert.equal(samples, 1500, 'keep the 40ms entry response');
  assert.deepEqual({ points, rects }, { points: 60, rects: 60 });
  assert.equal(win.ignored, true);
  // A window can move before the OS delivers its move event.
  win.bounds.x = 140;
  h.timers.tick(40);
  assert.equal(win.ignored, false);
  win.bounds.x = 0;
  h.timers.tick(120);
  assert.equal(win.ignored, true);
  h.screen.cursor.x = 110;
  h.timers.tick(40);
  assert.equal(win.ignored, false, 'moving into a target must not wait for another tick');
  h.screen.dipToScreenPoint = () => { throw Error('display unavailable'); };
  h.timers.tick(40);
  assert.equal(win.ignored, true, 'an interactive region fails open on a conversion error');
  h.screen.dipToScreenPoint = p => p;
  h.timers.tick(40);
  assert.equal(win.ignored, false, 'recover with the same cursor after a failed conversion');
});

test('stationary Windows guard reprojects on display, scale, region and visibility changes', t => {
  const h = harness(t, { platform: 'win32' }), win = h.controller.createWindow();
  h.ready(win); h.timers.tick(3200);
  let offset = 0;
  h.screen.cursor = { x: 310, y: 110 };
  h.screen.dipToScreenPoint = p => ({ x: p.x - offset, y: p.y });
  h.screen.dipToScreenRect = (_, rect) => rect;
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    offset = 0;
    h.timers.tick(160);
    assert.equal(win.ignored, true);
    offset = 200;
    h.screen.emit(event);
    h.timers.tick(40);
    assert.equal(win.ignored, false, event + ' invalidates an unchanged DIP position');
  }
  offset = 0;
  h.timers.tick(160);
  const moved = [{ x: 300, y: 100, width: 30, height: 40 }];
  h.send('window-set-overlay-shape', win, moved, h.query('window-get-overlay-shape', win).revision);
  assert.equal(win.ignored, false, 'renderer shape updates apply immediately');
  offset = 200;
  h.timers.tick(160);
  assert.equal(win.ignored, true);
  h.controller.hide();
  offset = 0;
  h.controller.show();
  assert.equal(win.ignored, false, 'recheck after an invisible display transition');
});

test('hidden and passive overlays stop polling and restore a single guard when interactive', t => {
  const h = harness(t), win = h.controller.createWindow();
  const guards = () => [...h.timers.pending.values()].filter(job => job.interval === 40).length;
  assert.equal(guards(), 0);
  h.ready(win); h.timers.tick(0);
  assert.equal(guards(), 1);
  h.controller.hide();
  assert.equal(guards(), 0);
  h.screen.cursor = { x: 110, y: 110 };
  h.controller.show();
  assert.equal(win.ignored, false);
  assert.equal(guards(), 1);
  h.timers.tick(0);
  const visible = [{ x: 100, y: 100, width: 60, height: 180 }];
  const revision = h.query('window-get-overlay-shape', win).revision;
  h.send('window-set-overlay-shape', win, [], revision, visible);
  assert.equal(win.visible, true);
  assert.equal(win.ignored, true);
  assert.equal(guards(), 0, 'visual feedback alone requires no input polling');
  h.send('window-set-overlay-shape', win, visible, revision);
  assert.equal(guards(), 1);
  assert.equal(win.ignored, false);
});

test('native capture skips cursor and DPI work on region reports and guard ticks until release', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const revision = h.query('window-get-overlay-shape', win).revision;
  let reads = 0, conversions = 0;
  h.screen.getCursorScreenPoint = () => { reads++; return { x: 830, y: 430 }; };
  h.screen.dipToScreenPoint = point => { conversions++; return point; };
  h.screen.dipToScreenRect = (_, rect) => rect;
  h.send('window-set-overlay-dragging', win, true);
  const tile = [{ x: 700, y: 260, width: 340, height: 420 }];
  const target = [{ x: 820, y: 420, width: 30, height: 100 }];
  h.send('window-set-overlay-shape', win, tile, revision, tile, target);
  h.send('window-set-ignore-mouse-events', win, false);
  h.timers.tick(120);
  assert.equal(reads, 0);
  assert.equal(conversions, 0);
  assert.equal(win.ignored, false);
  h.send('window-set-overlay-shape', win, target, revision, target, target);
  assert.equal(reads, 0);
  h.send('window-set-overlay-dragging', win, false);
  assert.equal(reads, 1, 'release immediately checks the current cursor');
  assert.equal(win.ignored, false);
  h.screen.getCursorScreenPoint = () => ({ x: 760, y: 400 });
  h.timers.tick(40);
  assert.equal(win.ignored, true, 'the old drag tile no longer captures input');
});

test('capture cannot outlive blur, reload, emergency or originate from a work window', t => {
  const h = harness(t), win = h.controller.createWindow(); h.ready(win);
  const foreign = { webContents: new EventEmitter() };
  h.send('window-set-overlay-dragging', foreign, true);
  assert.equal(win.ignored, true);
  for (const interrupt of [() => win.emit('blur'), () => win.reload(), () => h.controller.emergencyPassthrough('test')]) {
    h.send('window-set-overlay-dragging', win, true);
    assert.equal(win.ignored, false);
    interrupt();
    h.send('window-set-overlay-dragging', win, true);
    assert.equal(win.ignored, true);
    if (h.controller.emergency) h.controller.recoverFromEmergency();
    h.ready(win); h.timers.tick(40);
    assert.equal(win.ignored, true);
  }
});

test('single component keeps its visible shape and releases input before notifying renderer of blur', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  h.ready(win);
  assert.equal(win.ignored, true);
  h.screen.cursor = { x: 110, y: 110 };
  h.timers.tick(40);
  assert.equal(win.ignored, false);
  assert.equal(win.focusable, true, 'interactive overlay can receive pointer focus');
  win.calls.length = 0;
  win.emit('blur');
  const expected = ['darwin', 'win32'].includes(process.platform) ? ['ignore', 'focusable', 'send']
    : ['ignore', 'focusable', 'blur', 'send'];
  assert.deepEqual(win.calls.slice(0, expected.length).map(call => call[0]), expected);
  assert.equal(win.calls.some(call => call[0] === 'shape'), false);
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false, 'passive overlay is removed from the keyboard focus chain');
  h.timers.tick(40);
  assert.equal(win.ignored, true, 'passive overlay waits for the current region revision');
});

test('moving between the pet and shortcut rail avoids redundant blur on macOS and Windows', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.workWindows.push({ isDestroyed: () => false, isVisible: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1080 }) });
  const targets = [{ x: 1700, y: 200, width: 72, height: 72 },
    { x: 1860, y: 250, width: 44, height: 140 }];
  const revision = h.query('window-get-overlay-shape', win).revision;
  h.send('window-set-overlay-shape', win, targets, revision, targets, targets);
  h.timers.tick(40);
  win.calls.length = 0;
  for (let round = 0; round < 4; round++) {
    for (const [x, inside] of [[1730, true], [1820, false], [1880, true], [1820, false]]) {
      h.screen.cursor = { x, y: 260 };
      h.timers.tick(40);
      assert.equal(win.ignored, !inside);
      assert.equal(win.focusable, inside);
      assert.equal(win.visible, true);
    }
  }
  assert.equal(win.focusCount, 0);
  assert.equal(win.calls.some(([op]) => ['show', 'hide', 'top'].includes(op)), false);
  assert.equal(win.calls.filter(([op]) => op === 'blur').length, ['darwin', 'win32'].includes(process.platform) ? 0 : 8);
  assert.equal(h.query('window-get-overlay-shape', win).revision, revision);
});

test('macOS pet and rail drags never order the shared overlay out when the pointer leaves', t => {
  t.mock.property(process, 'platform', 'darwin');
  const h = harness(t, { synchronousBlur: true }), win = h.controller.createWindow();
  h.ready(win);
  const shape = () => h.query('window-get-overlay-shape', win);
  const revision = shape().revision;
  const pet = { x: 1400, y: 200, width: 80, height: 110 };
  const rail = { x: 1850, y: 200, width: 50, height: 200 };
  const grip = { x: 1860, y: 210, width: 28, height: 16 };
  const report = () => h.send('window-set-overlay-shape', win, [pet, rail], revision, [pet, rail], [pet, grip], []);
  const move = (x, ignored) => {
    h.screen.cursor = { x, y: 220 };
    h.timers.tick(80);
    assert.equal(win.ignored, ignored);
    assert.equal(win.visible, true);
    assert.equal(win.focusable, false, 'the next press must not take keyboard focus');
  };
  report();
  assert.equal(win.options.acceptFirstMouse, true);
  assert.equal(win.options.focusable, false);
  move(1420, false);
  h.send('window-set-overlay-dragging', win, true);
  move(1720, false);
  pet.x = 1700;
  report();
  h.send('window-set-overlay-dragging', win, false);
  win.calls.length = 0;
  // Even a stale native key-window flag must not turn passthrough into orderOut/orderBack.
  win.isFocused = () => true;
  for (let round = 0; round < 3; round++) {
    move(1820, true);
    move(1870, false);
    move(1853, false); // rail padding outside its priority grip
    move(1820, true);
    move(1720, false);
  }
  assert.deepEqual(win.calls.map(([op]) => op), Array(12).fill('ignore'));
  assert.equal(shape().revision, revision);
  h.send('window-set-overlay-dragging', win, true);
  win.emit('blur');
  assert.equal(shape().revision, revision + 1, 'real focus loss still cancels capture');
  assert.equal(shape().awaitingShape, true);
  assert.equal(win.ignored, true);
  assert.equal(win.calls.at(-1)[1], 'overlay-window-blur');
  assert.equal(win.calls.some(([op]) => op === 'blur'), false);
});

test('macOS panel focus changes independently of mouse passthrough', t => {
  t.mock.property(process, 'platform', 'darwin');
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const revision = h.query('window-get-overlay-shape', win).revision;
  const pet = { x: 100, y: 100, width: 60, height: 100 };
  const panel = { x: 160, y: 100, width: 160, height: 100 };
  const report = keyboard => h.send('window-set-overlay-shape', win, [pet, panel], revision, [pet, panel], [pet], keyboard);
  report([panel]);
  h.screen.cursor = { x: 180, y: 120 }; h.timers.tick(40);
  assert.equal(win.ignored, false);
  assert.equal(win.focusable, true);
  win.calls.length = 0;
  h.screen.cursor = { x: 120, y: 120 }; h.timers.tick(40);
  assert.equal(win.focusable, false);
  h.screen.cursor = { x: 180, y: 120 }; h.timers.tick(40);
  report([]);
  assert.equal(win.ignored, false);
  assert.deepEqual(win.calls, [['focusable', false], ['focusable', true], ['focusable', false]]);
});

test('parking an unfocused Windows overlay only restores the work window displaced by setFocusable', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const work = new win.constructor({ show: true });
  const other = new win.constructor({ show: true });
  h.workWindows.push(work);
  let focused = work, displacedBy = null;
  win.constructor.getFocusedWindow = () => focused;
  win.setFocusable = value => {
    win.focusable = value;
    if (!value) focused = displacedBy;
  };
  function leavePet() {
    h.screen.cursor = { x: 110, y: 110 };
    h.timers.tick(40);
    assert.equal(win.focusable, true);
    h.screen.cursor = { x: 10, y: 10 };
    h.timers.tick(40);
    assert.equal(win.ignored, true);
    assert.equal(win.focusable, false);
  }
  leavePet();
  const restored = process.platform === 'win32' ? 1 : 0;
  assert.equal(work.focusCount, restored);
  leavePet();
  assert.equal(work.focusCount, restored, 'no cached owner when another application has focus');
  focused = work;
  displacedBy = other;
  leavePet();
  assert.equal(work.focusCount, restored, 'a new focus owner wins');
  displacedBy = null;
  leavePet();
  assert.equal(other.focusCount, 0, 'only a registered work window may be restored');
  assert.equal(win.focusCount, 0);
});

test('a work window hidden, minimized or closed during the transition stays inactive', t => {
  for (const reason of ['hidden', 'minimized', 'closed']) {
    const h = harness(t), win = h.controller.createWindow();
    h.ready(win);
    const work = new win.constructor({ show: true });
    h.workWindows.push(work);
    let focused = work;
    win.constructor.getFocusedWindow = () => focused;
    win.setFocusable = value => {
      if (value) return;
      focused = null;
      if (reason === 'hidden') work.hide();
      if (reason === 'minimized') work.isMinimized = () => true;
      if (reason === 'closed') work.close();
    };
    h.screen.cursor = { x: 120, y: 120 };
    h.timers.tick(40);
    h.screen.cursor = { x: 10, y: 10 };
    h.timers.tick(40);
    assert.equal(focused, null);
    assert.equal(work.focusCount, 0, reason);
  }
});

test('a focused panel parks on exit and macOS waits for natural blur to dismiss it', t => {
  const h = harness(t, { synchronousBlur: true }), win = h.controller.createWindow();
  h.ready(win);
  h.screen.cursor = { x: 110, y: 110 };
  h.timers.tick(40);
  win.isFocused = () => true;
  win.calls.length = 0;
  h.screen.cursor = { x: 10, y: 10 };
  h.timers.tick(40);
  if (process.platform === 'darwin') {
    assert.deepEqual(win.calls.map(([op]) => op), ['ignore', 'focusable']);
    win.emit('blur');
    assert.deepEqual(win.calls.map(([op]) => op), ['ignore', 'focusable', 'send']);
  } else {
    assert.deepEqual(win.calls.map(([op]) => op), ['ignore', 'focusable', 'blur', 'send']);
  }
  assert.equal(win.calls.at(-1)[1], 'overlay-window-blur');
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false);
});

test('initial surface is revealed once after paint, readiness and geometry, without a hide/show rebuild', t => {
  const h = harness(t), win = h.controller.createWindow();
  win.emit('ready-to-show');
  assert.equal(win.visible, false);
  h.timers.tick(14000);
  h.send('renderer-ready', win);
  h.timers.tick(2000);
  assert.equal(h.controller.emergency, false);
  assert.equal(win.visible, false);
  assert.equal(win.ignored, true);
  h.send('window-set-overlay-shape', win, [{ x: 100, y: 100, width: 60, height: 180 }]);
  assert.equal(win.visible, true);
  assert.equal(win.focusCount, 0);
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, false);
  assert.equal(win.calls.filter(call => call[0] === 'show').length, 1);
  assert.equal(win.calls.filter(call => call[0] === 'hide').length, 0);
});

test('passive overlay avoids Windows cursor forwarding and recovers entry without renderer mouse events', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  h.ready(win);
  assert.equal(win.forwardMouse, process.platform !== 'win32');
  win.calls.length = 0;
  for (let x = 200; x < 300; x++) {
    h.screen.cursor = { x, y: 120 };
    h.timers.tick(40);
  }
  assert.equal(win.calls.filter(call => call[0] === 'ignore').length, 0,
    'movement over an underlying window never toggles native mouse handling');
  h.screen.cursor = { x: 120, y: 120 };
  h.timers.tick(40);
  assert.equal(win.ignored, false, 'main-process hit testing restores interaction without forwarded mousemove');
  assert.equal(win.focusable, true);
  h.screen.cursor = { x: 200, y: 120 };
  h.timers.tick(40);
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false);
  assert.equal(win.forwardMouse, process.platform !== 'win32');
});

test('a visible work window wins over widget bounds without exact overlap targets', (t) => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.workWindows.push({
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    getBounds: () => ({ x: 80, y: 80, width: 640, height: 480 }),
  });
  h.screen.cursor = { x: 110, y: 110 };
  h.timers.tick(40);
  assert.equal(win.ignored, true, 'a composer under an unregistered widget target must receive the first click');
  assert.equal(win.focusable, false, 'the overlay must leave the keyboard focus chain over work content');
  h.workWindows.length = 0;
  h.timers.tick(40);
  assert.equal(win.ignored, false, 'the desktop widget remains available outside work windows');
});

test('only exact pet and ring targets take input above a work window, never their drawing padding or bubble', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.workWindows.push({ isDestroyed: () => false, isVisible: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) });
  const input = [{ x: 100, y: 100, width: 80, height: 150 }, { x: 180, y: 60, width: 50, height: 40 }];
  const bubble = { x: 80, y: 20, width: 100, height: 60 };
  const targets = [{ x: 110.25, y: 120.5, width: 30.5, height: 60.5 }, { x: 190, y: 70, width: 20, height: 20 }];
  const revision = h.query('window-get-overlay-shape', win).revision;
  h.send('window-set-overlay-shape', win, input, revision, [...input, bubble], targets);
  for (const [x, y, ignored] of [[120, 130, false], [195, 75, false],
    [110.24, 130, true], [140.75, 130, true], [150, 200, true], [120, 40, true], [240, 120, true]]) {
    h.screen.cursor = { x, y }; h.timers.tick(40);
    assert.equal(win.ignored, ignored, JSON.stringify({ x, y, ignored }));
    assert.equal(win.focusable, !ignored, 'transparent areas cannot retain keyboard focus');
  }
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, targets);
  assert.equal(win.focusCount, 0, 'hover and geometry reports never activate the overlay');
  win.show(); h.timers.tick(1);
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, targets, 'show restores priority with its shape');
});

test('pet priority is bounded by input regions and stale, foreign or omitted reports cannot preserve an old exception', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const input = [{ x: 100, y: 100, width: 60, height: 180 }];
  const revision = h.query('window-get-overlay-shape', win).revision;
  h.send('window-set-overlay-shape', win, input, revision, input,
    [{ x: 120, y: 120, width: 200, height: 200 }, { x: 400, y: 400, width: 50, height: 50 },
      { x: NaN, y: 0, width: 100, height: 100 }]);
  const bounded = [{ x: 120, y: 120, width: 40, height: 160 }];
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, bounded);
  h.send('window-set-overlay-shape', { webContents: new EventEmitter() }, input, revision, input, input);
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, bounded);
  win.emit('blur');
  const pending = h.query('window-get-overlay-shape', win);
  h.send('window-set-overlay-shape', win, input, revision, input, input);
  assert.equal(win.ignored, true, 'a stale pet target cannot bypass blur parking');
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, bounded);
  h.send('window-set-overlay-shape', win, input, pending.revision, input);
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, [], 'legacy/hidden pet reports clear priority');
});

test('pet capture survives moving over work controls and releases to exact hit-testing', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.workWindows.push({ isDestroyed: () => false, isVisible: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) });
  const input = [{ x: 100, y: 100, width: 60, height: 180 }];
  h.send('window-set-overlay-shape', win, input, h.query('window-get-overlay-shape', win).revision, input,
    [{ x: 110, y: 120, width: 30, height: 60 }]);
  h.screen.cursor = { x: 120, y: 130 }; h.timers.tick(40);
  assert.equal(win.ignored, false);
  h.send('window-set-overlay-dragging', win, true);
  h.screen.cursor = { x: 650, y: 400 }; h.timers.tick(80);
  assert.equal(win.ignored, false, 'a captured gesture cannot click the work controls it crosses');
  h.send('window-set-overlay-dragging', win, false);
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false);
});

test('a rail dragged from outside a foreground workspace remains available for repeated drags above it', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.workWindows.push({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    getBounds: () => ({ x: 300, y: 80, width: 640, height: 700 }) });
  h.controller.setWorkWindowFocused(true);
  const rail = (x, y) => ({ x, y,
    input: [{ x: x - 6, y: y - 6, width: 48, height: 212 }],
    targets: [{ x: x + 4, y: y + 4, width: 28, height: 12 },
      ...Array.from({ length: 4 }, (_, index) => ({ x: x + 4, y: y + 28 + index * 40, width: 28, height: 32 }))],
  });
  const report = item => h.send('window-set-overlay-shape', win, item.input,
    h.query('window-get-overlay-shape', win).revision, item.input, item.targets);
  const hover = (x, y) => { h.screen.cursor = { x, y }; h.timers.tick(80); };
  let current = rail(100, 100);
  report(current); hover(current.x + 18, current.y + 10);
  assert.equal(win.ignored, false, 'the first press can reach the rail outside the workspace');
  for (const [x, y] of [[400, 120], [560, 220], [350, 300]]) {
    assert.equal(win.ignored, false, 'the next press must reach the rail without hiding the workspace');
    h.send('window-set-overlay-dragging', win, true);
    hover(x + 18, y + 10);
    assert.equal(win.ignored, false, 'capture protects the drag before its new geometry reaches the main process');
    const previous = current;
    current = rail(x, y); report(current);
    h.send('window-set-overlay-dragging', win, false);
    h.timers.tick(160);
    assert.equal(win.ignored, false, 'release on the grip must preserve the next pointerdown');
    assert.equal(win.focusable, true);
    assert.equal(h.query('window-get-overlay-shape', win).awaitingShape, false);
    assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, current.targets);
    const shapeCalls = win.calls.filter(call => call[0] === 'shape').length;
    for (const point of [{ x: x - 2, y: y + 10 }, { x: x + 1, y: y + 35 },
      { x: x + 18, y: y + 22 }, { x: previous.x + 18, y: previous.y + 10 }]) {
      hover(point.x, point.y);
      assert.equal(win.ignored, true, 'padding, rail gaps and its previous location stay pointer-transparent');
      assert.equal(win.focusable, false);
      h.send('window-set-ignore-mouse-events', win, false);
      assert.equal(win.ignored, true, 'renderer hover requests cannot promote empty rail areas');
    }
    hover(x + 18, y + 35);
    assert.equal(win.ignored, false, 'a visible rail button also remains interactive above the workspace');
    hover(x + 18, y + 10);
    assert.equal(win.ignored, false);
    assert.equal(win.calls.filter(call => call[0] === 'shape').length, shapeCalls,
      'guard polling and hover do not enlarge or repaint native regions');
  }
  assert.equal(win.focusCount, 0, 'restoring a hit target never activates the overlay');
});

test('rail priority clears on hiding and cannot return through stale or foreign blur acknowledgements', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.workWindows.push({ isDestroyed: () => false, isVisible: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) });
  const input = [{ x: 394, y: 94, width: 48, height: 212 }];
  const targets = [{ x: 404, y: 104, width: 28, height: 12 }, { x: 404, y: 128, width: 28, height: 32 }];
  const oldRevision = h.query('window-get-overlay-shape', win).revision;
  h.screen.cursor = { x: 418, y: 110 };
  h.send('window-set-overlay-shape', win, input, oldRevision, input, targets);
  assert.equal(win.ignored, false);
  win.emit('blur');
  const pending = h.query('window-get-overlay-shape', win);
  assert.equal(pending.awaitingShape, true);
  assert.equal(win.ignored, true);
  h.send('window-set-overlay-shape', win, input, oldRevision, input, targets);
  h.send('window-set-overlay-shape', { webContents: new EventEmitter() }, input, pending.revision, input, targets);
  h.send('window-set-overlay-dragging', win, true);
  h.timers.tick(80);
  assert.equal(h.query('window-get-overlay-shape', win).awaitingShape, true);
  assert.equal(win.ignored, true, 'old or foreign targets cannot bypass a pending blur revision');
  h.send('window-set-overlay-shape', win, [], pending.revision, [], []);
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, []);
  assert.equal(win.visible, false, 'hiding the last widget clears its native visual region');
  h.send('window-set-overlay-shape', win, input, oldRevision, input, targets);
  h.timers.tick(80);
  assert.equal(win.visible, false);
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false);
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, []);
  h.send('window-set-overlay-shape', win, input, pending.revision, input, targets);
  h.timers.tick(80);
  assert.equal(win.visible, true);
  assert.equal(win.ignored, false, 'freshly showing the rail restores its exact controls');
  h.send('window-set-overlay-shape', win, input, pending.revision, input);
  assert.deepEqual(h.query('window-get-overlay-shape', win).petPriorityRects, []);
  assert.equal(win.ignored, true, 'omitting exact targets cannot preserve a prior rail exception');
});

test('ordinary work-window focus keeps desktop widgets topmost while releasing input', (t) => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  win.calls.length = 0;
  h.controller.setWorkWindowFocused(true);
  assert.deepEqual(win.calls.at(-1), ['top', true, process.platform === 'darwin' ? 'floating' : 'screen-saver']);
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false);
  assert.equal(win.visible, true);
  assert.equal(win.focusCount, 0, 'displaying the pet must not activate the overlay');
  h.controller.setWorkWindowFocused(false);
  assert.deepEqual(win.calls.at(-1), ['top', true, process.platform === 'darwin' ? 'floating' : 'screen-saver']);
});

test('browser-window focus preserves topmost visuals and the revision/input safety guard', (t) => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.controller.start();
  const work = { isDestroyed: () => false, isVisible: () => true,
    getBounds: () => ({ x: 80, y: 80, width: 640, height: 480 }) };
  h.workWindows.push(work);
  h.screen.cursor = { x: 110, y: 110 };
  win.calls.length = 0;
  h.app.emit('browser-window-focus', {}, work);
  assert.equal(win.focusable, false);
  assert.ok(win.calls.some(call => call[0] === 'top' && call[1] === true));
  assert.equal(win.calls.some(call => call[0] === 'top' && call[1] === false), false);
  const pending = h.query('window-get-overlay-shape', win);
  assert.equal(pending.awaitingShape, true);
  h.send('window-set-overlay-shape', win, pending.requested, pending.revision);
  h.timers.tick(80);
  assert.equal(win.ignored, true, 'overlapping work controls retain mouse input after the fresh shape');
  assert.equal(win.focusable, false, 'the overlay cannot retain keyboard input over the work window');
  assert.equal(win.visible, true);
  assert.equal(win.focusCount, 0);
  h.app.emit('browser-window-blur', {}, work);
  assert.deepEqual(win.calls.at(-1), ['top', true, process.platform === 'darwin' ? 'floating' : 'screen-saver']);
});

test('focused work windows do not override explicit overlay-panel stacking requests', (t) => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  h.controller.setWorkWindowFocused(true);
  h.send('window-set-always-on-top', win, false);
  assert.equal(win.calls.at(-1)[1], false, 'overlay panels can retain their existing stacking policy');
  h.send('window-set-always-on-top', win, true);
  assert.equal(win.calls.at(-1)[1], true, 'restoring the pet layer works while the workspace remains focused');
  const count = win.calls.length;
  h.send('window-set-always-on-top', { webContents: new EventEmitter() }, false);
  assert.equal(win.calls.length, count, 'a foreign renderer cannot change desktop layering');
  assert.equal(win.focusCount, 0);
});

test('foreign windows cannot change overlay input before or after region registration', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  const foreign = { webContents: new EventEmitter() };
  h.send('window-set-ignore-mouse-events', foreign, false, { forward: true });
  assert.equal(win.ignored, true);
  h.ready(win);
  h.screen.cursor = { x: 120, y: 120 };
  h.send('window-set-ignore-mouse-events', foreign, false, { forward: true });
  assert.equal(win.ignored, true, 'foreign IPC does not trigger an input transition');
  h.timers.tick(40);
  assert.equal(win.ignored, false, 'legitimate position polling still works');
});

test('emergency recovery starts a fresh navigation, and missed ready is still detected', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  h.ready(win);
  h.controller.emergencyPassthrough('test');
  h.controller.recoverFromEmergency();
  assert.equal(win.reloads, 1);
  assert.equal(win.ignored, true);
  assert.equal(h.controller.emergency, false);
  assert.equal(h.query('window-get-overlay-shape', win).reported, false);
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, true);
  h.controller.recoverFromEmergency();
  h.ready(win);
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, false);
});

test('crash recovery releases emergency state without stealing focus', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  h.ready(win);
  win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(h.controller.emergency, true);
  h.timers.tick(800);
  assert.equal(win.reloads, 1);
  assert.equal(h.controller.emergency, false);
  assert.equal(win.focusCount, 0);
  h.ready(win);
  h.screen.cursor = { x: 110, y: 110 };
  h.timers.tick(40);
  assert.equal(win.ignored, false, 'recovered pet and dock can be interacted with');
});

test('manual recovery cancels the effect of a pending automatic crash retry', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  h.controller.reload();
  h.ready(win);
  h.timers.tick(800);
  assert.equal(win.reloads, 1);
  assert.equal(h.controller.emergency, false);
});

test('repeated renderer crashes stop automatic recovery after three attempts', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  for (let attempt = 1; attempt <= 4; attempt++) {
    h.ready(win);
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    h.timers.tick(800 * attempt);
  }
  assert.equal(win.reloads, 3);
  assert.equal(h.controller.emergency, true);
  assert.equal(win.ignored, true);
  h.controller.reload();
  h.ready(win);
  assert.equal(win.reloads, 4);
  assert.equal(h.controller.emergency, false, 'manual tray recovery remains available');
});

test('ready without native regions and failed region application stay safely hidden', (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  h.send('renderer-ready', win);
  h.timers.tick(14999);
  assert.equal(h.controller.emergency, false);
  h.send('renderer-ready', win);
  h.timers.tick(1);
  assert.equal(h.controller.emergency, true);
  assert.equal(win.visible, false);
  h.controller.recoverFromEmergency();
  if (process.platform === 'win32' || process.platform === 'linux') {
    /* Native clipping failures apply to supported platforms; macOS uses dynamic passthrough instead. */
    win.setShape = () => { throw new Error('simulated native failure'); };
    h.send('window-set-overlay-shape', win, [{ x: 10, y: 10, width: 60, height: 180 }],
      h.query('window-get-overlay-shape', win).revision);
    assert.equal(h.controller.emergency, true);
    assert.equal(win.ignored, true);
    assert.equal(h.query('window-get-overlay-shape', win).enabled, false);
  }
});

test('close clears all timers/display listeners and stale events cannot mutate replacement', async (t) => {
  const h = harness(t);
  const old = h.controller.createWindow();
  let resolveDpi;
  old.webContents.executeJavaScript = () => new Promise(resolve => { resolveDpi = resolve; });
  old.webContents.emit('dom-ready');
  old.emit('ready-to-show');
  h.ready(old);
  old.webContents.emit('unresponsive');
  old.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.ok(h.timers.pending.size > 4);
  old.close();
  assert.equal(h.controller.window, null);
  assert.equal(h.timers.pending.size, 0);
  for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
    assert.equal(h.screen.listenerCount(event), 0);
  }
  const replacement = h.controller.createWindow();
  h.ready(replacement);
  resolveDpi(2);
  await Promise.resolve();
  assert.equal(old.webContents.zoomReads, 0, 'late DPI response never touches destroyed contents');
  const calls = replacement.calls.length;
  old.emit('closed');
  old.emit('blur');
  old.emit('minimize', { preventDefault() {} });
  old.webContents.emit('dom-ready');
  h.notices[0].emit('click');
  assert.equal(replacement.calls.length, calls);
  assert.equal(h.controller.window, replacement);
  h.timers.tick(15000);
  assert.equal(replacement.reloads, 0);
  assert.equal(h.controller.emergency, false);
  assert.equal(h.screen.listenerCount('display-added'), 1);
});

test('receiving geometry first still requires renderer readiness for the current navigation', t => {
  const h = harness(t), win = h.controller.createWindow();
  win.emit('ready-to-show');
  const shape = [{ x: 10, y: 10, width: 60, height: 180 }];
  h.send('window-set-overlay-shape', win, shape);
  h.timers.tick(14999);
  assert.equal(win.visible, false);
  h.send('renderer-ready', win);
  h.timers.tick(15000);
  assert.equal(win.visible, true);
  assert.equal(h.controller.emergency, false);

  h.controller.reload();
  h.send('window-set-overlay-shape', win, shape, h.query('window-get-overlay-shape', win).revision);
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, true);
});

test('new navigation invalidates delayed shape checks and in-flight DPI correction', async (t) => {
  const h = harness(t);
  const win = h.controller.createWindow();
  let resolveDpi;
  win.webContents.executeJavaScript = () => new Promise(resolve => { resolveDpi = resolve; });
  win.webContents.emit('dom-ready');
  h.send('renderer-ready', win);
  h.timers.tick(14000);
  h.controller.reload();
  resolveDpi(2);
  await Promise.resolve();
  assert.equal(win.webContents.zoom, 1);
  h.timers.tick(2000);
  assert.equal(h.controller.emergency, false, 'old page shape grace period cannot pause a new page');
  h.ready(win);
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, false);
});

test('primary-host DPI correction uses its own display scale even with other monitors', async (t) => {
  const h = harness(t);
  h.screen.display.scaleFactor = 1.5;
  h.screen.getAllDisplays = () => [h.screen.display,
    { bounds: { x: -1280, y: 0, width: 1280, height: 1440 }, scaleFactor: 2 }];
  const win = h.controller.createWindow();
  win.webContents.executeJavaScript = () => Promise.resolve(3);
  win.webContents.emit('dom-ready');
  await Promise.resolve();
  assert.equal(win.webContents.zoom, 2);
});

test('responsive, heartbeat and power events cancel transient unresponsive timers', (t) => {
  const h = harness(t);
  h.controller.start();
  const win = h.controller.createWindow();
  h.ready(win);
  for (const recover of [() => win.webContents.emit('responsive'),
    () => h.send('renderer-heartbeat', win), () => h.powerMonitor.emit('resume')]) {
    win.webContents.emit('unresponsive');
    h.timers.tick(1000);
    recover();
    h.timers.tick(16000);
    assert.equal(h.controller.emergency, false);
  }
  win.webContents.emit('unresponsive');
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, true);
  h.timers.tick(30000);
  assert.equal(h.notices.length, 1, 'multiple watchdogs do not stack native notifications');
});

test('display changes follow primary monitor bounds and dispose releases every registration', (t) => {
  const h = harness(t);
  h.controller.start();
  const win = h.controller.createWindow();
  h.ready(win);
  h.screen.display.bounds = { x: -1280, y: 100, width: 1280, height: 720 };
  h.screen.emit('display-metrics-changed');
  assert.deepEqual(win.bounds, h.screen.display.bounds);
  h.controller.dispose();
  h.controller.dispose();
  assert.equal(h.timers.pending.size, 0);
  assert.equal(h.screen.eventNames().length, 0);
  assert.equal(h.powerMonitor.eventNames().length, 0);
  assert.equal(h.app.eventNames().length, 0);
  assert.equal(h.ipcMain.eventNames().length, 0);
  assert.equal(h.ipcMain.handlers.size, 0);
  assert.equal(h.shortcuts.size, 0);
  assert.equal(win.ignored, true);
  assert.throws(() => h.controller.createWindow(), /disposed/);
});

test('multi-display startup and delayed checks keep the desktop host on the primary display', t => {
  const h = harness(t);
  const primary = h.screen.display;
  primary.id = 1;
  const secondary = { id: 2, bounds: { x: -1280, y: -200, width: 1280, height: 1440 }, scaleFactor: 2 };
  h.screen.getAllDisplays = () => [secondary, primary];
  const win = h.controller.createWindow();
  const expected = primary.bounds;
  assert.deepEqual(win.bounds, expected);
  h.ready(win);
  h.timers.tick(3000);
  assert.deepEqual(win.bounds, expected, 'startup verification must not restore a spanning desktop window');
  const displays = h.query('window-get-overlay-shape', win).displays;
  assert.equal(displays.length, 2, 'off-host displays remain available for saved-position recovery');
  assert.equal(displays.find(display => display.primary).id, 1);
  assert.equal(win.focusCount, 0);
});

test('display hotplug and primary changes keep the desktop host aligned without activating it', t => {
  const h = harness(t), primary = h.screen.display;
  primary.id = 1;
  let displays = [primary];
  h.screen.getAllDisplays = () => displays;
  const win = h.controller.createWindow();
  h.ready(win);
  const secondary = { id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 };
  displays = [primary, secondary];
  h.screen.emit('display-added');
  assert.deepEqual(win.bounds, primary.bounds);
  h.screen.display = secondary;
  h.screen.emit('display-metrics-changed');
  assert.deepEqual(win.bounds, secondary.bounds);
  assert.equal(h.query('window-get-overlay-shape', win).displays.find(display => display.primary).id, 2);
  displays = [secondary];
  h.screen.emit('display-removed');
  assert.deepEqual(win.bounds, secondary.bounds);
  assert.equal(h.query('window-get-overlay-shape', win).displays.length, 1);
  assert.equal(win.focusCount, 0);
});

test('work-area changes reach the renderer even when desktop bounds stay unchanged', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const previous = h.query('window-get-overlay-shape', win);
  assert.equal(h.query('window-get-overlay-shape', win).displayRevision, previous.displayRevision,
    'queries alone do not invalidate display geometry');
  win.calls.length = 0;
  h.screen.display.workArea = { x: 0, y: 24, width: 1800, height: 1056 };
  h.screen.emit('display-metrics-changed');
  assert.equal(win.calls.some(call => call[0] === 'bounds'), false, 'work-area changes need no native resize');
  const update = win.calls.find(call => call[0] === 'send' && call[1] === 'overlay-displays-changed');
  assert.ok(update, 'the renderer cannot rely on a resize for Dock/taskbar changes');
  assert.deepEqual(update[2].displays[0].workArea, h.screen.display.workArea);
  assert.equal(update[2].displayRevision, previous.displayRevision + 1);
  assert.equal(h.query('window-get-overlay-shape', win).displayRevision, update[2].displayRevision,
    'push and query share the same ordering');
  assert.equal(win.visible, true);
  assert.equal(win.focusCount, 0);
});

test('a delayed native origin adjustment publishes actual display coordinates and parks stale input', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const before = h.query('window-get-overlay-shape', win);
  h.screen.cursor = { x: 110, y: 110 };
  h.timers.tick(40);
  assert.equal(win.ignored, false);
  // AppKit can move a shown multi-display window without emitting screen metrics.
  win.bounds = { ...win.bounds, x: 1512, y: 30 };
  win.calls.length = 0;
  win.emit('move');
  const after = h.query('window-get-overlay-shape', win);
  assert.equal(after.displays[0].x, -1512);
  assert.equal(after.displays[0].y, -30);
  assert.equal(after.displayRevision, before.displayRevision + 1);
  assert.equal(after.awaitingShape, true);
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false);
  assert.equal(win.calls.some(call => call[0] === 'bounds'), false, 'native constraints must not cause a setBounds loop');
  const pushed = win.calls.find(call => call[0] === 'send' && call[1] === 'overlay-displays-changed');
  assert.deepEqual(pushed[2].displays, after.displays);
  h.send('window-set-overlay-shape', win, before.requested, before.revision, before.visual,
    [{ x: 0, y: 0, width: 1000, height: 1000 }]);
  assert.equal(win.ignored, true, 'old geometry cannot regain input after a native move');
  h.send('window-set-overlay-shape', win, [], after.revision, []);
  assert.equal(h.query('window-get-overlay-shape', win).awaitingShape, false);
  assert.equal(win.ignored, true);
  win.calls.length = 0;
  win.emit('move'); win.emit('resize');
  const unchanged = h.query('window-get-overlay-shape', win);
  assert.equal(unchanged.revision, after.revision, 'duplicate geometry events cannot invalidate a fresh acknowledgement');
  assert.equal(unchanged.awaitingShape, false);
  assert.equal(win.calls.length, 0);
  assert.equal(win.focusCount, 0);
});

test('subframes and same-document navigation do not hide ready desktop content', t => {
  const h = harness(t), win = h.controller.createWindow();
  h.ready(win);
  const before = h.query('window-get-overlay-shape', win);
  for (const details of [{ isMainFrame: false, isSameDocument: false },
    { isMainFrame: true, isSameDocument: true }]) {
    win.webContents.emit('did-start-navigation', details);
    win.webContents.emit('did-start-loading');
    assert.equal(win.visible, true);
    assert.deepEqual(h.query('window-get-overlay-shape', win), before);
  }
  h.timers.tick(15000);
  assert.equal(h.controller.emergency, false, 'only replacing the main document requires readiness again');
});

test('workspace maximize hides a dock-only overlay and restores it without stealing focus', (t) => {
  const h = harness(t);
  h.controller.start();
  const win = h.controller.createWindow();
  h.ready(win);
  assert.equal(win.visible, true);
  h.controller.setWorkWindowFocused(true);

  h.controller.setWorkspaceMaximized(true);
  assert.equal(win.visible, false);
  // Repeated maximization reports are idempotent.
  h.controller.setWorkspaceMaximized(true);
  assert.equal(win.visible, false);

  h.controller.setWorkspaceMaximized(false);
  assert.equal(win.visible, true);
  assert.equal(win.focusCount, 0);
  assert.ok(win.calls.some(([kind]) => kind === 'top'), '层级重钉');

  // Restoring an overlay not hidden by this mechanism is a no-op.
  h.controller.setWorkspaceMaximized(false);
  h.controller.setWorkspaceMaximized(false);
  assert.equal(win.visible, true);
});

test('emergency passthrough keeps overlay ownership over workspace sync', (t) => {
  const h = harness(t);
  h.controller.start();
  const win = h.controller.createWindow();
  h.ready(win);
  h.controller.emergencyPassthrough('测试');
  assert.equal(win.visible, false);

  // Workspace state changes must not reveal an emergency-hidden overlay.
  h.controller.setWorkspaceMaximized(true);
  h.controller.setWorkspaceMaximized(false);
  assert.equal(win.visible, false);

  h.controller.recoverFromEmergency();
  assert.equal(win.visible, false, 'recovery waits for the replacement renderer and content');
  h.ready(win);
  assert.equal(win.visible, true);
});

test('empty content remains unmapped at startup and after widgets are disabled', t => {
  const h = harness(t), win = h.controller.createWindow();
  win.emit('ready-to-show');
  h.send('renderer-ready', win);
  const report = rects => h.send('window-set-overlay-shape', win, rects, h.query('window-get-overlay-shape', win).revision);
  report([]);
  assert.equal(win.visible, false, 'GNOME must not receive an empty mapped window');
  h.controller.show();
  h.timers.tick(3000);
  assert.equal(win.visible, false, 'tray restore and display checks cannot expose an empty surface');
  h.ready(win);
  assert.equal(win.visible, true);
  report([]);
  assert.equal(win.visible, false);
  assert.equal(win.ignored, true);
  assert.equal(win.focusable, false);
  assert.equal(win.focusCount, 0);
  h.controller.setWorkspaceMaximized(true);
  h.controller.setWorkspaceMaximized(false);
  assert.equal(win.visible, false, 'restoring the workspace does not resurrect an empty preview');
  h.ready(win);
  assert.equal(win.visible, true, 'enabling a widget restores its surface');
});

test('content reports respect explicit hide and workspace suppression even when already empty', t => {
  const h = harness(t), win = h.controller.createWindow();
  win.emit('ready-to-show'); h.send('renderer-ready', win);
  h.send('window-set-overlay-shape', win, []);
  h.controller.setWorkspaceMaximized(true);
  h.ready(win);
  assert.equal(win.visible, false, 'new content must not appear above a maximized workspace');
  h.controller.setWorkspaceMaximized(false);
  assert.equal(win.visible, true);
  h.controller.hide(); h.ready(win);
  h.controller.setWorkspaceMaximized(true); h.controller.setWorkspaceMaximized(false);
  assert.equal(win.visible, false, 'fresh reports and workspace restore preserve explicit hiding');
  h.controller.show();
  assert.equal(win.visible, true);
  h.controller.reload();
  assert.equal(win.visible, false, 'navigation hides the old native surface');
  h.send('renderer-ready', win);
  h.send('window-set-overlay-shape', win, [], h.query('window-get-overlay-shape', win).revision);
  assert.equal(win.visible, false, 'reload with disabled widgets stays hidden');
});

test('visual feedback stays visible without becoming an input target', t => {
  const h = harness(t), win = h.controller.createWindow();
  win.emit('ready-to-show'); h.send('renderer-ready', win);
  const bubble = [{ x: 100, y: 100, width: 180, height: 60 }];
  const report = (input, visual) => h.send('window-set-overlay-shape', win, input,
    h.query('window-get-overlay-shape', win).revision, visual);
  report([], bubble);
  assert.equal(win.visible, true);
  h.screen.cursor = { x: 110, y: 110 }; h.timers.tick(40);
  assert.equal(win.ignored, true, 'non-interactive feedback passes clicks through');
  assert.equal(win.focusable, false);
  h.controller.setWorkspaceMaximized(true); h.controller.setWorkspaceMaximized(false);
  h.timers.tick(3000);
  assert.deepEqual(h.query('window-get-overlay-shape', win).visual, bubble);
  if (process.platform !== 'darwin') assert.deepEqual(h.query('window-get-overlay-shape', win).applied,
    require('../main/overlay-shape').resolve(bubble, win.bounds));
  report(bubble, bubble);
  assert.equal(win.ignored, false, 'an undo action remains interactive');
  report([], []);
  assert.equal(win.visible, false);
});

// Pet + shortcut dock must be as passive as a single widget over the chat editor.
test('multiple widgets release mouse and keyboard focus in every gap, including after a blur acknowledgement', t => {
  const h = harness(t), win = h.controller.createWindow();
  const rects = [{ x: 100, y: 100, width: 60, height: 180 }, { x: 400, y: 400, width: 72, height: 72 }];
  h.ready(win);
  const report = () => h.send('window-set-overlay-shape', win, rects, h.query('window-get-overlay-shape', win).revision);
  report();
  assert.equal(win.ignored, true, 'empty desktop must not become active just because pet and dock coexist');
  assert.equal(win.focusable, false);
  for (const point of [{ x: 110, y: 110 }, { x: 420, y: 420 }]) {
    h.screen.cursor = point; h.timers.tick(40);
    assert.equal(win.ignored, false, 'each visible widget remains clickable');
    assert.equal(win.focusable, true);
    h.screen.cursor = { x: 300, y: 300 }; h.timers.tick(40);
    assert.equal(win.ignored, true, 'the gap between widgets belongs to the underlying chat');
    assert.equal(win.focusable, false);
    win.emit('blur'); report();
    assert.equal(win.ignored, true, 'fresh geometry must not reactivate the transparent area');
    h.send('window-set-ignore-mouse-events', win, false);
    assert.equal(win.ignored, true, 'renderer mouse requests cannot bypass the guard');
  }
  const shapeCalls = win.calls.filter(call => call[0] === 'shape').length;
  h.timers.tick(400);
  assert.equal(win.calls.filter(call => call[0] === 'shape').length, shapeCalls, 'input polling never repaints unchanged regions');
  h.screen.getCursorScreenPoint = () => { throw Error('display unavailable'); };
  report();
  assert.equal(win.ignored, true, 'missing cursor information fails open for underlying windows');
});

test('recreating a dock-only overlay preserves suppression by an unchanged maximized workspace', t => {
  const h = harness(t), original = h.controller.createWindow();
  h.ready(original);
  h.controller.setWorkspaceMaximized(true);
  assert.equal(original.visible, false);
  original.close();
  const replacement = h.controller.createWindow();
  h.ready(replacement);
  assert.equal(replacement.visible, false, 'Replacing the auxiliary window must not obscure the workspace');
  h.controller.show();
  assert.equal(replacement.visible, false, 'An explicit reveal still respects the maximized workspace');
  h.controller.setWorkspaceMaximized(false);
  assert.equal(replacement.visible, true);
});

for (const maximized of [true, false]) {
  test(`workspace changes to maximized=${maximized} are retained while the overlay is absent`, t => {
    const h = harness(t), original = h.controller.createWindow();
    h.ready(original);
    h.controller.setWorkspaceMaximized(!maximized);
    original.close();
    h.controller.setWorkspaceMaximized(maximized);
    const replacement = h.controller.createWindow();
    h.ready(replacement);
    assert.equal(replacement.visible, !maximized, 'The latest workspace state governs the replacement');
  });
}

test('only the trusted overlay can keep the companion above a maximized or fullscreen workspace', t => {
  const h = companionFixture(t);
  const layer = (enabled, frame = h.frame) => h.ipcMain.emit('window-companion-layer',
    { sender: h.sender, senderFrame: frame }, enabled);
  h.controller.setWorkspaceMaximized(true);
  h.ready(h.win);
  layer(true, { ...h.frame });
  assert.equal(h.win.visible, false, 'other frames cannot override visibility');
  layer('true');
  assert.equal(h.win.visible, false, 'malformed messages cannot override visibility');
  layer(true);
  assert.equal(h.win.visible, true);
  h.powerMonitor.getSystemIdleTime = () => 2;
  for (const focused of [true, false]) {
    h.controller.setWorkWindowFocused(focused);
    h.send('window-set-always-on-top', h.win, false);
    assert.deepEqual(h.win.calls.at(-1).slice(0, 2), ['top', true]);
    assert.equal(h.win.visible, true);
    assert.equal(h.read().idleSeconds, 2);
    assert.equal(h.controller.noticeAvailable, true);
    assert.equal(h.win.focusCount, 0);
  }
  layer(false);
  assert.equal(h.win.visible, false);
  h.controller.hide();
  layer(true);
  h.controller.setWorkspaceMaximized(false);
  assert.equal(h.win.visible, false, 'explicit hide takes precedence');
});

test('legacy opt-out cannot lower a visible companion, and only the dock yields to the workspace', t => {
  const h = companionFixture(t);
  const event = { sender: h.sender, senderFrame: h.frame };
  const dockChanges = () => h.win.calls.filter(row => row[1] === 'overlay-dock-suppression').map(row => row.slice(2));
  const spaceChanges = () => h.win.calls.filter(row => row[0] === 'spaces').map(row => row.slice(1));
  h.ready(h.win);
  h.ipcMain.emit('window-companion-layer', event, true, false);
  h.send('window-set-always-on-top', h.win, false);
  assert.deepEqual(h.win.calls.at(-1).slice(0, 2), ['top', true]);
  assert.deepEqual(dockChanges(), []);
  h.controller.setWorkWindowFocused(true);
  h.controller.setWorkspaceMaximized(true);
  h.controller.setWorkspaceMaximized(true);
  h.controller.setWorkWindowFocused(false);
  h.send('window-set-overlay-dragging', h.win, true);
  assert.equal(h.controller.noticeAvailable, true);
  h.send('window-set-overlay-dragging', h.win, false);
  assert.deepEqual(dockChanges(), [[true]]);
  assert.equal(h.win.visible, true);
  assert.equal(h.controller.noticeAvailable, true);
  h.controller.setWorkspaceMaximized(false);
  assert.deepEqual(dockChanges(), [[true], [false]]);
  assert.equal(h.win.focusCount, 0);
  h.ipcMain.emit('window-companion-layer', event, false);
  h.send('window-set-always-on-top', h.win, false);
  assert.deepEqual(h.win.calls.at(-1).slice(0, 2), ['top', false], 'dock alone retains its own stacking policy');
  assert.deepEqual(spaceChanges(), process.platform === 'darwin' ? [
    [true, { visibleOnFullScreen: true, skipTransformProcessType: true }],
    [false, { visibleOnFullScreen: false, skipTransformProcessType: true }],
  ] : []);
});

test('recreating the overlay retains explicit hiding until the user requests a reveal', t => {
  const h = harness(t), original = h.controller.createWindow();
  h.ready(original);
  h.controller.hide();
  original.close();
  const replacement = h.controller.createWindow();
  h.ready(replacement);
  assert.equal(replacement.visible, false);
  h.controller.setWorkspaceMaximized(true);
  h.controller.setWorkspaceMaximized(false);
  assert.equal(replacement.visible, false, 'Workspace changes do not undo an explicit hide');
  h.controller.show();
  assert.equal(replacement.visible, true);
  assert.equal(replacement.focusCount, 0);
});
