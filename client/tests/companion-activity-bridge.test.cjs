'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const vm = require('node:vm');
const filename = require.resolve('../main/pi-session/ipc');
const source = fs.readFileSync(filename, 'utf8');
const preload = fs.readFileSync(require.resolve('../preload'), 'utf8');
const url = pathToFileURL(require.resolve('../index.html')).href;

// Exercise the production publication, scoped list, close and release paths
// without opening a conversation, attaching to Electron or starting the Hub.
function setup(handles = []) {
  const ipcMain = new EventEmitter(), ipcRenderer = new EventEmitter();
  const handlers = new Map(), received = [], ordinary = [];
  ipcMain.handle = (name, fn) => handlers.set(name, fn);
  ipcMain.removeHandler = name => handlers.delete(name);
  const frame = { url };
  const sender = { mainFrame: frame, isDestroyed: () => false, getURL: () => url,
    send(channel, payload) {
      if (channel === 'pi-session-event') ordinary.push(payload);
      ipcRenderer.emit(channel, {}, payload);
    } };
  const win = { webContents: sender, isDestroyed: () => false };
  const event = { sender, senderFrame: frame };
  const get = ref => handles.find(handle => handle.ref === ref);
  ipcRenderer.invoke = async (name, ...args) => handlers.get(name)(event, ...args);
  const context = {
    ipcMain, getOverlayWindow: () => win, require: createRequire(filename),
    _companionActivity: null, _app: {}, _sessionOwners: { canAccess: handle => !handle.denied },
    runtimeSession: { list: () => handles, get }, _discardRenderer() {},
    _cloudHandoff: { onSynchronized(fn) { context.cloud = fn; } },
    BrowserWindow: { getAllWindows: () => [win] },
    conversationTitles: { decorate: (_app, row) => row },
    _publicationQueue: { cancel() {} }, _streamTransport: { cancel() {} },
    _clearRelease() {}, _unwatchOwner() {}, artifactRuntime: { closeRef() {} },
    readableView: (_, ref) => get(ref), _isActive: () => true, _detach() {},
  };
  function run(from, to) {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    vm.runInNewContext(source.slice(start, end), context);
  }
  run('const guestHistory = new WeakMap()', 'function readableView(');
  run('_companionActivity = getOverlayWindow', '_deliverySync = require(');
  run('function _send(', 'function _publish(');
  run('_cloudHandoff.onSynchronized(', 'if (app.isReady');
  run("ipcMain.on('pi-session-close'", 'let accountingQuitReady');
  function expose(page = url, isMainFrame = true) {
    let api;
    const contextBridge = { exposeInMainWorld(_name, value) { api = value; } };
    vm.runInNewContext(preload, { location: new URL(page), process: { isMainFrame },
      require: () => ({ ipcRenderer, contextBridge, webUtils: {} }) });
    return api;
  }
  const api = expose();
  const off = api.onCompanionActivity(item => received.push(item));
  return { api, expose, received, ordinary, off, handlers, ipcRenderer, event, win,
    bootstrap: handlers.get('window-get-companion-activity'),
    publish: (handle, snapshot = {}, kind = 'changed') => context._send(win, handle, { kind }, snapshot, false),
    cloud: context.cloud, close: ref => ipcMain.emit('pi-session-close', event, ref),
    release: ref => handlers.get('pi-session-release')(event, ref),
    dispose: () => context._companionActivity.dispose(),
  };
}
function conversation(ref, state, extra) {
  return { ref, sessionId: 'chat-' + ref, row: { state }, historyRow() { return this.row; },
    close() { this.closed = true; }, ...extra };
}

test('only the current index main frame can request active, owner-filtered local handles', async () => {
  const running = conversation('pi', 'running', { taskRef: 'task-a' });
  const waiting = conversation('runner', 'streaming', { snapshot: () => ({ pendingPermissions: [{}] }) });
  const f = setup([running, waiting, conversation('old', 'idle'), conversation('other', 'running', { denied: true }),
    conversation('preview', 'running', { historyPreview: true }), conversation('worker', 'running', { row: null }),
    conversation('cloud', 'running', { row: { cloud: true, state: 'running' } }),
    conversation('account', 'running', { row: { accountConversation: true, state: 'running' } }),
    conversation('closing', 'running', { snapshot() { throw Error('gone'); } })]);
  for (const api of [f.expose(url, false), f.expose(url.replace('index.html', 'desk.html')), f.expose('https://example.test/index.html')]) {
    assert.equal(api.getCompanionActivity, undefined);
    assert.equal(api.onCompanionActivity, undefined);
  }
  assert.deepEqual(f.bootstrap({ ...f.event, sender: { ...f.event.sender } }), []);
  assert.deepEqual(f.bootstrap({ ...f.event, senderFrame: { url } }), []);
  f.event.senderFrame.detached = true;
  assert.deepEqual(f.bootstrap(f.event), []);
  f.event.senderFrame.detached = false;
  f.event.senderFrame.url = url + '?untrusted';
  assert.deepEqual(f.bootstrap(f.event), []);
  f.event.senderFrame.url = url;
  assert.deepEqual(await f.api.getCompanionActivity(), [
    { key: 'local:pi', state: 'working', taskId: 'task-a' },
    { key: 'local:runner', state: 'waiting', chatId: 'chat-runner' },
  ]);
  assert.deepEqual(f.received, []);
  running.denied = true;
  assert.deepEqual(await f.api.getCompanionActivity(), [{ key: 'local:runner', state: 'waiting', chatId: 'chat-runner' }]);
  f.publish(running);
  assert.deepEqual(f.received, []);
  f.dispose();
  assert.equal(f.handlers.has('window-get-companion-activity'), false);
});

test('Pi and Runner emit compact transitions, suppress text deltas and never use queue IDs as task IDs', () => {
  const f = setup();
  const h = conversation('pi', 'running');
  h.row = { title: 'not for the pet', state: 'running', status: 'idle', live: true };
  const snap = { execution: { turnQueue: { activeTaskId: 'queue-id' } },
    get messages() { throw Error('must not inspect the transcript'); } };
  f.publish(h, snap);
  f.publish(h, snap, 'block');
  h.activeTaskId = 'requirement';
  f.publish(h, snap);
  for (const state of [{ pendingUi: {} }, { pendingPermissions: [{}] }, { execution: { waitingPermission: true } }]) {
    f.publish(h, state);
    f.publish(h, snap);
  }
  h.row = { state: 'completed' };
  f.publish(h);
  f.publish(h);
  assert.deepEqual(f.received, [
    { key: 'local:pi', state: 'working' },
    ...['working', 'waiting', 'working', 'waiting', 'working', 'waiting', 'working', 'complete']
      .map(state => ({ key: 'local:pi', state, taskId: 'requirement' })),
  ]);
  assert.equal(f.ordinary.length, 11);
  assert.ok(f.ordinary.every(payload => payload.snapshot === null));
  const runner = conversation('runner', 'queued');
  for (const state of ['queued', 'streaming', 'waiting-user', 'streaming', 'unreachable', 'queued', 'aborted']) {
    runner.row = { state };
    f.publish(runner);
  }
  assert.deepEqual(f.received.slice(-6).map(item => item.state),
    ['working', 'waiting', 'working', 'failed', 'working', 'stopped']);
});

test('only waiting conversations without a bound task expose a public chat target', () => {
  const h = conversation('runtime', 'running', { sessionId: 'public:chat-1', nativeSessionId: 'private' });
  const f = setup([h]);
  const prompt = { pendingUi: { requestId: 'prompt', message: 'private' },
    get messages() { throw Error('must not read conversation content'); } };
  f.publish(h);
  f.publish(h, prompt);
  f.publish(h, { pendingPermissions: [{ requestId: 'permission' }] });
  h.taskRef = 'task-a';
  f.publish(h, prompt);
  h.taskRef = '';
  f.publish(h, prompt);
  f.close(h.ref);
  assert.deepEqual(f.received, [
    { key: 'local:runtime', state: 'working' },
    { key: 'local:runtime', state: 'waiting', chatId: 'public:chat-1' },
    { key: 'local:runtime', state: 'waiting', taskId: 'task-a' },
    { key: 'local:runtime', state: 'waiting', chatId: 'public:chat-1' },
    { key: 'local:runtime', state: 'stopped' },
  ]);
});

test('missing or invalid session IDs never fall back to refs, queue IDs or guessed targets', () => {
  const h = conversation('runtime', 'waiting', { sessionId: undefined });
  const f = setup([h]);
  const pending = { execution: { waitingPermission: true, turnQueue: { activeTaskId: 'queue-id' } } };
  h.row.id = 'history-id';
  for (const id of [undefined, '', {}, 'id/invalid', 'x'.repeat(201), 'chat-2', null]) {
    h.sessionId = id;
    f.publish(h, pending);
  }
  assert.deepEqual(f.received, [
    { key: 'local:runtime', state: 'waiting' },
    { key: 'local:runtime', state: 'waiting', chatId: 'chat-2' },
    { key: 'local:runtime', state: 'waiting' },
  ]);
});

test('unbound cloud prompts use the synchronized session ID and retire the target on resume', () => {
  const f = setup();
  for (const state of ['waiting', 'waiting', 'running', 'completed']) {
    f.cloud({ id: 'cloud-sync-123', state, ref: 'execution-ref', title: 'private', cloudApprovals: [{}] });
  }
  assert.deepEqual(f.received, [
    { key: 'cloud:cloud-sync-123', state: 'waiting', chatId: 'cloud-sync-123' },
    { key: 'cloud:cloud-sync-123', state: 'working' },
    { key: 'cloud:cloud-sync-123', state: 'complete' },
  ]);
});

test('a cloud approval links to its session even with a backing task, and disappears on archive or sync gaps', () => {
  const f = setup();
  const row = { id: 'session', taskId: 'backing', state: 'waiting' };
  const approval = { ...row, cloudApprovals: [{ text: 'private' }] };
  f.cloud(approval);
  f.cloud({ ...row, historyGap: { reason: 'local-cache-recovery' } });
  f.cloud({ ...row, outputPending: true });
  f.cloud(approval);
  f.cloud({ ...approval, archived: true });
  const waiting = { key: 'cloud:session', state: 'waiting', taskId: 'backing' };
  assert.deepEqual(f.received, [
    { ...waiting, chatId: 'session' }, waiting, { ...waiting, chatId: 'session' }, { ...waiting, state: 'stopped' },
  ]);
});

test('cloud sync has a distinct session key even when the ordinary event has an empty ref', async () => {
  const f = setup();
  f.publish(conversation('same', 'running'));
  for (const state of ['dispatching', 'running', 'waiting', 'completed', 'completed']) {
    f.cloud({ id: 'same', taskId: 'cloud-task', state, title: 'never forward' });
    if (state === 'waiting') assert.deepEqual(await f.api.getCompanionActivity(), []);
  }
  assert.deepEqual(f.received, [
    { key: 'local:same', state: 'working' },
    ...['working', 'waiting', 'complete'].map(state => ({ key: 'cloud:same', state, taskId: 'cloud-task' })),
  ]);
  assert.equal(f.ordinary.at(-1).ref, '');
  assert.equal(f.ordinary.at(-1).cloudSynchronized, true);
});

test('a paused Pi queue after a preflight failure cannot keep the companion working', () => {
  const f = setup(), h = conversation('pi', 'running');
  f.publish(h);
  const queue = { paused: true, activeQueueId: '', failure: { queueId: 'first' } };
  h.row.status = 'unreachable';
  f.publish(h, { status: 'unreachable', execution: { running: false, queued: 1, turnQueue: queue } });
  f.publish(h, { status: 'streaming', execution: { running: true, turnQueue: { ...queue, activeQueueId: 'next' } } });
  f.publish(h, { status: 'aborted', execution: { running: false, turnQueue: { paused: true } } });
  assert.deepEqual(f.received.map(item => item.state), ['working', 'failed', 'working', 'stopped']);
});

test('inactive snapshots are not requested, queued Pi is busy, and the companion cannot block ordinary publication', async () => {
  let reads = 0;
  const inactive = conversation('previous', 'idle', { snapshot() { reads++; return {}; } });
  const h = conversation('queued', 'waiting');
  h.row.status = 'queued';
  const f = setup([inactive, h]);
  assert.deepEqual(await f.api.getCompanionActivity(), [{ key: 'local:queued', state: 'working' }]);
  assert.equal(reads, 0);
  const send = f.event.sender.send;
  f.event.sender.send = (name, data) => {
    if (name === 'overlay-companion-activity') throw Error('overlay closed');
    send(name, data);
  };
  h.row = { state: 'failed' };
  f.publish(h);
  assert.equal(f.ordinary.length, 1);
  assert.equal(f.ordinary[0].presence.state, 'failed');
  f.event.sender.send = send;
  f.publish(h);
  assert.deepEqual(f.received, [{ key: 'local:queued', state: 'failed' }]);
});

test('release preserves background execution, explicit close stops it and unsubscribing detaches the listener', async () => {
  const h = conversation('a', 'running'), f = setup([h]);
  f.publish(h);
  await f.release(h.ref);
  assert.equal(f.received.length, 1);
  f.close(h.ref);
  assert.equal(h.closed, true);
  assert.deepEqual(f.received.at(-1), { key: 'local:a', state: 'stopped' });
  f.off();
  assert.equal(f.ipcRenderer.listenerCount('overlay-companion-activity'), 0);
  f.publish(conversation('b', 'streaming'));
  assert.equal(f.received.length, 2);
});
