'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function bridgeHarness() {
  const ipcRenderer = new EventEmitter();
  const sent = [];
  const replies = [];
  ipcRenderer.send = (...args) => sent.push(args);
  ipcRenderer.invoke = () => new Promise(resolve => replies.push(resolve));
  let bridge;
  const electron = { ipcRenderer, webUtils: {}, contextBridge: {
    exposeInMainWorld(name, value) { if (name === 'soduWorkAPI') bridge = value; },
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), {
    require(name) { assert.equal(name, 'electron'); return electron; }, console, process,
  });
  return { bridge, ipcRenderer, sent, replies };
}

test('preload acknowledges the latest blur revision and stale events or query replies cannot roll it back', async () => {
  const h = bridgeHarness();
  const rects = [{ x: 100, y: 100, width: 60, height: 180 }];
  h.bridge.setOverlayShape(rects);
  assert.equal(h.sent.at(-1)[2], 0, 'first report stays compatible with revision zero');
  const pendingQuery = h.bridge.getOverlayShape();
  h.bridge.onOverlayWindowBlur(() => h.bridge.setOverlayShape(rects));
  h.ipcRenderer.emit('overlay-window-blur', {}, 2);
  assert.equal(h.sent.at(-1)[2], 2, 'acknowledge before invoking renderer callback');
  h.replies.shift()({ revision: 1, supported: true, awaitingShape: true });
  await pendingQuery;
  h.ipcRenderer.emit('overlay-window-blur', {}, 1);
  h.ipcRenderer.emit('overlay-window-blur', {}, -1);
  h.ipcRenderer.emit('overlay-window-blur', {}, '3');
  h.bridge.setOverlayShape(rects);
  assert.equal(h.sent.at(-1)[2], 2, 'older or malformed revisions never replace the current revision');
  const reloadedQuery = h.bridge.getOverlayShape();
  h.replies.shift()({ revision: 5, supported: true, awaitingShape: true });
  await reloadedQuery;
  h.bridge.setOverlayShape(rects);
  assert.equal(h.sent.at(-1)[2], 5, 'query bootstraps a freshly loaded renderer');
});

test('blur before DOMContentLoaded is retained and replayed when the renderer consumer binds', async () => {
  const h = bridgeHarness();
  const rects = [{ x: 100, y: 100, width: 60, height: 180 }];
  const firstQuery = h.bridge.getOverlayShape();
  h.replies.shift()({ revision: 0, supported: true });
  await firstQuery;
  h.bridge.setOverlayShape(rects);
  h.ipcRenderer.emit('overlay-window-blur', {}, 1);
  let callbacks = 0;
  h.bridge.onOverlayWindowBlur(() => { callbacks++; h.bridge.setOverlayShape(rects); });
  assert.equal(callbacks, 1, 'binding consumes the blur that arrived after query but before DOM ready');
  assert.equal(h.sent.at(-1)[2], 1);
  h.ipcRenderer.emit('overlay-window-blur', {}, 2);
  assert.equal(callbacks, 2, 'subsequent live blur still has one callback');
  assert.equal(h.sent.at(-1)[2], 2);
});

test('querying a pending revision does not swallow its subsequent blur event', async () => {
  const h = bridgeHarness();
  const query = h.bridge.getOverlayShape();
  h.replies.shift()({ revision: 3, supported: true, awaitingShape: true });
  await query;
  let callbacks = 0;
  h.bridge.onOverlayWindowBlur(() => { callbacks++; });
  h.ipcRenderer.emit('overlay-window-blur', {}, 3);
  h.ipcRenderer.emit('overlay-window-blur', {}, 3);
  assert.equal(callbacks, 1, 'the current blur must dismiss panels exactly once even when its query arrived first');
});

test('display updates have an isolated, removable preload subscription', () => {
  const h = bridgeHarness(), received = [];
  const unsubscribe = h.bridge.onOverlayDisplaysChanged(info => received.push(info));
  const state = { displays: [{ id: 1, x: 0, y: 0, width: 1920, height: 1080,
    workArea: { x: 0, y: 24, width: 1920, height: 996 }, primary: true }] };
  h.ipcRenderer.emit('overlay-displays-changed', {}, state);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], state);
  unsubscribe();
  h.ipcRenderer.emit('overlay-displays-changed', {}, state);
  assert.equal(received.length, 1);
  const stopThrowing = h.bridge.onOverlayDisplaysChanged(() => { throw Error('consumer'); });
  assert.doesNotThrow(() => h.ipcRenderer.emit('overlay-displays-changed', {}, state));
  stopThrowing();
});

test('visual-only regions survive revision replay without becoming input regions', async () => {
  const h = bridgeHarness();
  const input = [], visual = [{ x: 8, y: 12, width: 220, height: 72 }];
  h.bridge.setOverlayShape(input, visual);
  const first = h.sent.at(-1);
  assert.equal(first[0], 'window-set-overlay-shape');
  assert.equal(first[1].length, 0);
  assert.equal(first[2], 0);
  assert.deepEqual({ ...first[3][0] }, visual[0]);

  visual[0].width = 900;
  visual.push({ x: 0, y: 0, width: 10, height: 10 });
  const query = h.bridge.getOverlayShape();
  h.replies.shift()({ revision: 4, supported: true, awaitingShape: false });
  await query;
  const replay = h.sent.at(-1);
  assert.equal(replay[1].length, 0, 'replay keeps visual and input regions separate');
  assert.equal(replay[2], 4, 'the preload owns the new navigation revision');
  assert.equal(replay[3].length, 1, 'renderer mutation does not change the cached report');
  assert.equal(replay[3][0].width, 220);

  h.bridge.setOverlayShape([]);
  assert.equal(h.sent.at(-1)[3], undefined, 'a legacy report cannot reuse stale visual regions');
});

test('keyboard regions survive navigation replay and distinguish pointer-only from legacy reports', async () => {
  const h = bridgeHarness();
  const input = [{ x: 10, y: 10, width: 40, height: 90 }];
  const menu = { x: 150, y: 60, width: 200, height: 300 };
  h.bridge.setOverlayShape([...input, menu], undefined, input, [menu]);
  menu.width = 900;
  const query = h.bridge.getOverlayShape();
  h.replies.shift()({ revision: 2, awaitingShape: false });
  await query;
  assert.equal(h.sent.at(-1)[5][0].width, 200);
  h.bridge.setOverlayShape(input, input, input, []);
  assert.equal(h.sent.at(-1)[5].length, 0);
  h.bridge.setOverlayShape(input);
  assert.equal(h.sent.at(-1)[5], undefined);
});

test('exact pet priority is independently cached through navigation revision replay and cleared by legacy reports', async () => {
  const h = bridgeHarness();
  const input = [{ x: 10, y: 10, width: 300, height: 300 }], visual = [...input];
  const priority = [{ x: 100.25, y: 100.5, width: 72.5, height: 71.75 }];
  h.bridge.setOverlayShape(input, visual, priority);
  assert.deepEqual({ ...h.sent.at(-1)[4][0] }, priority[0]);
  priority[0].width = 900;
  priority.push({ x: 0, y: 0, width: 2000, height: 2000 });
  const query = h.bridge.getOverlayShape();
  h.replies.shift()({ revision: 7, supported: true, awaitingShape: false });
  await query;
  const replay = h.sent.at(-1);
  assert.equal(replay[2], 7);
  assert.equal(replay[1][0].width, 300, 'priority must not replace the existing input/visual envelope');
  assert.equal(replay[4].length, 1);
  assert.equal(replay[4][0].width, 72.5, 'mutating the renderer array cannot enlarge cached overlap targets');
  h.bridge.setOverlayShape(input);
  assert.equal(h.sent.at(-1)[4].length, 0, 'an old caller cannot retain stale pet priority');
  const nextQuery = h.bridge.getOverlayShape();
  h.replies.shift()({ revision: 8, supported: true, awaitingShape: false });
  await nextQuery;
  assert.equal(h.sent.at(-1)[4].length, 0);
});

test('blur acknowledgement preserves supplied pet priority and rejects stale revisions without rolling it back', async () => {
  const h = bridgeHarness(), input = [{ x: 10, y: 10, width: 250, height: 250 }];
  const priority = [{ x: 80, y: 90, width: 72, height: 72 }];
  h.bridge.setOverlayShape(input, input, priority);
  h.ipcRenderer.emit('overlay-window-blur', {}, 3);
  let callbacks = 0;
  h.bridge.onOverlayWindowBlur(() => { callbacks++; h.bridge.setOverlayShape(input, input, priority); });
  assert.equal(callbacks, 1);
  assert.equal(h.sent.at(-1)[2], 3);
  assert.deepEqual({ ...h.sent.at(-1)[4][0] }, priority[0]);
  const count = h.sent.length;
  h.ipcRenderer.emit('overlay-window-blur', {}, 2);
  h.ipcRenderer.emit('overlay-window-blur', {}, 3);
  assert.equal(callbacks, 1); assert.equal(h.sent.length, count);
});
