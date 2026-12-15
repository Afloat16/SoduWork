'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = ['store-lifecycle.js', 'store.js'].map(file =>
  fs.readFileSync(path.join(__dirname, '../core', file), 'utf8')).join('\n');
const flush = () => new Promise(resolve => setImmediate(resolve));
function shared() {
  const values = new Map(), shown = [], sounds = [];
  let tail = Promise.resolve();
  const locks = { request(name, operation) {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  } };
  return { values, shown, sounds, locks, hold(promise) { tail = promise; } };
}
function renderer(state) {
  let user = 'alice', broken = false;
  const context = { console, TaskSync: require('../core/task-sync.js'),
    navigator: { locks: state.locks },
    localStorage: { getItem: key => state.values.get(key) ?? null,
      setItem(key, value) { if (broken) throw Error('disk full'); state.values.set(key, value); } },
    document: { getElementById: () => null, querySelectorAll: () => [], documentElement: { setAttribute() {} } },
    CustomEvent: class {}, dispatchEvent() {},
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    SoduWorkAPI: { taskStorageKey: kind => user + ':' + kind },
    SoduWorkNotifications: { business: async (text, duration, options) => state.shown.push({ text, duration, ...options }) },
    playOpenBox: () => state.sounds.push(user),
  };
  context.window = context;
  vm.createContext(context); vm.runInContext(source, context);
  return { event(value) { context.event = value; vm.runInContext('Store.applyServerEvent(event)', context); },
    switchAccount(value) { user = value; }, failStorage() { broken = true; } };
}
const delivery = id => ({ type: 'notice', text: '成果已交付，等待验收', taskId: 'task-1', noticeEventId: 'review:' + id });
test('concurrent windows persist and present one delivery; new review requests remain distinct', async () => {
  const state = shared(), first = renderer(state), second = renderer(state);
  first.event(delivery('version-1')); second.event(delivery('version-1'));
  await flush();
  assert.equal(JSON.parse(state.values.get('alice:notices')).length, 1);
  assert.equal(state.shown.length, 1);
  assert.equal(state.sounds.length, 1);
  assert.equal(state.shown[0].eventId, 'review:version-1');
  second.event(delivery('version-1')); await flush();
  assert.equal(state.shown.length, 1, 'replayed delivery stays in the list without another popup');
  first.event(delivery('version-2')); second.event(delivery('version-2')); await flush();
  assert.equal(JSON.parse(state.values.get('alice:notices')).length, 2);
  assert.equal(state.shown.length, 2);
});
test('an account change while waiting for the notice lock discards the stale write and popup', async () => {
  const state = shared(); let release;
  state.hold(new Promise(resolve => { release = resolve; }));
  const view = renderer(state);
  view.event(delivery('old-account'));
  view.switchAccount('bob'); release(); await flush();
  assert.equal(state.values.has('alice:notices'), false);
  assert.equal(state.values.has('bob:notices'), false);
  assert.equal(state.shown.length, 0);
  assert.equal(state.sounds.length, 0);
});
test('failed notice persistence never starts presentation or sound', async () => {
  const state = shared(), view = renderer(state);
  view.failStorage(); view.event(delivery('disk-full')); await flush();
  assert.equal(state.shown.length, 0);
  assert.equal(state.sounds.length, 0);
});
