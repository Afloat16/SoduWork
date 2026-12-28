'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const publication = require('../main/pi-session/event-publication');
const grants = require('../main/pi-session/app-mcp-grant.cjs');
const source = fs.readFileSync(path.join(__dirname, '../main/pi-session/ipc.js'), 'utf8');

async function previewSession(t) {
  const catalog = require('../main/agent-runtime/runtime-catalog');
  const { scope } = require('../main/platform-connections/runtime.cjs');
  const f = await require('./fixture/conversation-send-auth.cjs').fixture(t, catalog.runtime('pi'));
  const id = 'detached-reader', identity = await f.identity(), history = f.installed.deviceHistory;
  const [row] = await history.register([{ id, adapterId: 'pi', count: 2, workOwner: scope(identity),
    creator: { account: 'fixture-account-a', hub: identity.hub } }]);
  const messages = [{ role: 'user', text: 'test' }, { role: 'assistant', text: 'done' }];
  assert.equal((await history.store.saveDeviceHistory(id, { snapshot: { messages, tools: [] },
    coverage: { complete: true } }, { expectedRevision: row.replicaRevision })).ok, true);
  async function open() {
    const reply = await f.openInstalled({ chatId: id, historyIntent: 'view' });
    assert.ok(reply.ok, reply.reason);
    const handle = f.bridge.get(reply.ref);
    assert.equal(handle.historyPreview, true);
    assert.equal(handle.readOnly, true);
    return handle;
  }
  const release = (handle, event = f.event) => f.handlers.get('pi-session-release')(event, handle.ref);
  return { f, open, release };
}

test('sidebar navigation bounds released history pages without retiring a live session or the current reader', async t => {
  const { f, open, release } = await previewSession(t);
  const live = await f.openInstalled({ adapterId: 'pi' });
  assert.ok(live.ok, live.reason);
  await release(live);
  const other = await open(), sender = { mainFrame: {} };
  other.attachedWindow.removeListener('closed', other.ownerClosed);
  other.attachedWindow = Object.assign(new EventEmitter(), { webContents: sender });
  await release(other, { sender, senderFrame: sender.mainFrame });
  const current = await open();
  await release(current, { ...f.event, senderFrame: {} });
  const released = [];
  for (let i = 0; i < 6; i++) {
    const reader = await open();
    await release(reader);
    released.push(reader.ref);
  }
  assert.deepEqual(released.filter(ref => f.bridge.get(ref)), released.slice(-2));
  assert.equal(f.bridge.get(current.ref), current);
  assert.equal(current.detached, false);
  assert.equal(other.detached, true);
  assert.equal(f.bridge.get(other.ref), other);
  assert.ok(f.bridge.get(live.ref));
  assert.deepEqual(f.controls, []);
});

test('eviction rechecks late HTML previews and active work before closing detached history', async t => {
  const { f, open, release } = await previewSession(t);
  const runtime = require('../main/conversation/artifact-runtime');
  const html = await open(), busy = await open();
  await release(html);
  await release(busy);
  busy.inFlight = () => true;
  const target = path.join(f.root, 'index.html');
  fs.writeFileSync(target, '<p>test</p>');
  const page = await runtime.previewInput({ cwd: f.root }, html.ref, target);
  assert.ok(page.ok, page.reason);
  t.after(() => runtime.closeRef(html.ref));
  for (let i = 0; i < 5; i++) await release(await open());
  assert.equal(f.bridge.get(html.ref), html);
  assert.equal(f.bridge.get(busy.ref), busy);
  assert.equal((await runtime.action({}, html.ref, page.artifactId, 'status')).status, 'running');
});

test('an artifact still resolving its version protects only its own history reader', async () => {
  const runtime = require('../main/conversation/artifact-runtime');
  const opening = runtime.preview({}, 'reader-a', 'version:unavailable');
  assert.equal(runtime.hasPreview('reader-a'), true);
  assert.equal(runtime.hasPreview('reader'), false);
  assert.equal((await opening).ok, false);
  assert.equal(runtime.hasPreview('reader-a'), false);
});

test('failed renderer finalization cancels pending frames, unwires, and releases ownership without scheduling a retry', () => {
  const scheduled = [], timers = new Map(), frames = [], listeners = new Set();
  let cleared = 0, reset = 0, artifacts = 0, previewOwner;
  const owner = new EventEmitter();
  const handle = { ref: 'failed-ref', sessionId: 'failed-id', attachedWindow: owner,
    detached: false, ownerClosed() {},
    on(callback) { listeners.add(callback); return () => listeners.delete(callback); } };
  owner.on('closed', handle.ownerClosed);
  grants.bind(handle, undefined, 'fixture-app');
  const queue = publication.create((...args) => frames.push(args), { schedule: fn => scheduled.push(fn) });
  const stream = publication.createStreamScheduler((...args) => frames.push(args), {
    setTimer(fn) { const id = {}; timers.set(id, fn); return id; },
    clearTimer(id) { timers.delete(id); },
  });
  const release = new Map([[handle.ref, { timer: 'release-timer' }]]);
  const context = vm.createContext({ _wired: new WeakMap(), _publicationQueue: queue, _sharedHistory: null,
    _streamTransport: stream, _releaseTimers: release,
    _uiWindow: { reset() { reset++; } }, artifactRuntime: { closeRef() { artifacts++; } },
    clearTimeout(timer) { assert.equal(timer, 'release-timer'); cleared++; }, _push() {}, _scheduleRelease() { throw Error('must not schedule release'); },
    require(name) {
      if (name === '../attachment-files') return { closeLocalPreview: owner => { previewOwner = owner; } };
      if (name === '../conversation/send-timing.cjs') return { enabled: false };
      assert.equal(name, './app-mcp-grant.cjs'); return grants;
    } });
  for (const [start, end] of [
    ['function _clearRelease(', 'function _scheduleRelease('],
    ['function _wire(', 'function _bindUsage('],
    ['function _unwatchOwner(', 'function _detach('],
  ]) vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end)), context);
  context._wire({}, handle);
  assert.equal(listeners.size, 1);
  queue.push(handle.ref, { kind: 'status' }, {}, { handle });
  stream.push(handle.ref, { kind: 'block' }, {}, { handle });
  context._discardRenderer(handle);
  scheduled.forEach(fn => fn());
  [...timers.values()].forEach(fn => fn());
  assert.equal(frames.length, 0);
  assert.equal(listeners.size, 0);
  assert.equal(owner.listenerCount('closed'), 0);
  assert.equal(handle.attachedWindow, null);
  assert.equal(handle.detached, true);
  assert.equal(handle.ownerClosed, null);
  assert.equal(release.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(cleared, 1);
  assert.equal(reset, 1);
  assert.equal(artifacts, 1);
  assert.equal(previewOwner, handle);
  assert.equal(grants.nativePluginId(handle), '');
  context._wire({}, handle);
  assert.equal(listeners.size, 1, 'a retained live runtime can be wired again after an authorized reopen');
});
