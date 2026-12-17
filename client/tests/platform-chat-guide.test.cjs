'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/panels/platform-chat-guide.js'), 'utf8');
const account = (state, values) => ({ ok: true, provider: 'dingtalk', state,
  installed: state !== 'needs_setup', connected: state === 'connected', ...values });
const challenge = account('awaiting_user', { authUrl: 'https://example.invalid/private-auth',
  userCode: 'ABCD-1234', message: 'private hint' });
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(state = account('needs_setup'), draftTarget) {
  const calls = [], events = [], disposals = [], history = [];
  let timer, owner = 'alice', active = true, view;
  const h = { state, calls, events, history };
  const methods = {
    refresh: () => h.state, status: () => h.state, prepare: () => (h.state = account('needs_auth')),
    connect: () => (h.state = account('connecting')), openAuth: () => ({ ok: true }),
    cancel: () => (h.state = account('needs_auth')), discard: () => ({ ok: true }),
  };
  const api = Object.fromEntries(Object.keys(methods).map(action => [action, async (...args) => {
    calls.push(action);
    assert.deepEqual(JSON.parse(JSON.stringify(args)), draftTarget ? ['dingtalk', draftTarget] : ['dingtalk']);
    const result = await methods[action]();
    return draftTarget ? { ...result, ...draftTarget } : result;
  }]));
  const window = { soduWorkAPI: { platformConnections: api }, SoduWorkAPI: { taskStorageKey: () => owner },
    dispatchEvent: event => events.push(event.type), CustomEvent: class { constructor(type) { this.type = type; } } };
  vm.runInNewContext(source, { window, clearTimeout: () => { timer = undefined; },
    setTimeout: fn => { timer = fn; return 1; } });
  const flow = {
    onDispose: fn => disposals.push(fn), current: () => active,
    ask: (title, detail, choices) => { view = { title, detail, choices }; },
    busy: title => { view = { title }; },
    finish: (title, detail, ok = true) => { h.close(); history.push({ title, detail, ok }); },
  };
  return Object.assign(h, { methods, start: (key = 'dingtalk', createdHere = false) =>
    window.SoduWorkPlatformChat.start(flow, key, draftTarget?.connectionId, createdHere, draftTarget?.draftToken),
    view: () => view, setOwner: value => { owner = value; },
    poll: async () => { const fn = timer; assert.ok(fn); timer = undefined; await fn(); },
    scheduled: () => !!timer,
    choose: id => {
      const choice = view.choices.find(item => item.id === id);
      assert.ok(choice); history.push(choice.label);
      return choice.run();
    },
    close() { active = false; view = null; for (const fn of disposals.splice(0)) fn(); },
  });
}

test('DingTalk prepares only after consent, opens the trusted page once and removes the code on verified completion', async () => {
  const h = fixture();
  await h.start();
  assert.deepEqual(h.calls, ['refresh']);
  await h.choose('start');
  assert.deepEqual(h.calls, ['refresh', 'status', 'prepare', 'connect']);
  h.state = challenge;
  await h.poll();
  assert.match(h.view().detail, /ABCD-1234/);
  assert.doesNotMatch(JSON.stringify(h.view()), /private/);
  await h.poll();
  assert.equal(h.calls.filter(action => action === 'openAuth').length, 1);
  await h.choose('open');
  assert.equal(h.calls.filter(action => action === 'openAuth').length, 2);
  h.state = account('connected');
  await h.poll();
  assert.equal(h.scheduled(), false);
  assert.equal(h.view(), null);
  assert.equal(h.history.at(-1).ok, true);
  assert.doesNotMatch(JSON.stringify(h.history), /ABCD|private/);
  assert.deepEqual(h.events, ['soduwork:plugins-changed']);
  assert.equal(h.calls.includes('cancel'), false);
});

test('only a matching authorized account completes setup and a preexisting login is never restarted or cancelled', async () => {
  const done = fixture(account('connected'));
  await done.start();
  assert.deepEqual(done.calls, ['refresh']);
  assert.equal(done.history.at(-1).ok, true);
  const previous = fixture(challenge);
  await previous.start();
  previous.close();
  await tick();
  assert.deepEqual(previous.calls, ['refresh']);
  for (const row of [account('connected', { provider: 'wecom' }), account('connected', { connected: false }),
    account('needs_auth', { recoveryRequired: true }), { ok: false, reason: 'private hint' }]) {
    const f = fixture(row);
    await f.start();
    assert.equal(f.view().choices[0].id, 'check');
    assert.doesNotMatch(JSON.stringify(f.view()), /private/);
    assert.deepEqual(f.history, []);
  }
  const wrong = fixture();
  await wrong.start('wecom');
  assert.deepEqual(wrong.calls, []);
  assert.equal(wrong.history.at(-1).ok, false);
});

test('closing the prompt only cancels its own pending device login, never another account or a completed login', async () => {
  for (const mode of ['ours', 'other account', 'new challenge', 'completed']) {
    const h = fixture(account('needs_auth'));
    await h.start();
    await h.choose('start');
    h.state = challenge;
    await h.poll();
    if (mode === 'other account') h.setOwner('bob');
    if (mode === 'new challenge') h.state = { ...challenge, authUrl: 'https://example.invalid/replacement' };
    if (mode === 'completed') h.state = account('connected');
    h.close();
    await tick();
    assert.equal(h.calls.includes('cancel'), mode === 'ours');
    assert.equal(h.scheduled(), false);
    assert.deepEqual(h.events, []);
  }
});

test('closing a viewer preserves an existing draft and only its creator cleans up with the original token', async () => {
  const target = { connectionId: 'default', draftToken: 'fixture-generation' };
  const viewer = fixture({ ...challenge, draft: true }, target);
  await viewer.start();
  viewer.close();
  await tick();
  assert.deepEqual(viewer.calls, ['refresh']);
  const owner = fixture(account('needs_auth', { draft: true }), target);
  await owner.start('dingtalk', true);
  await owner.choose('start');
  owner.close();
  await tick();
  assert.deepEqual(owner.calls, ['refresh', 'status', 'connect', 'status', 'cancel', 'discard']);
});

test('a late preparation or a stale poll cannot start authorization or replace a newer verified result', async () => {
  let resolve;
  const waiting = new Promise(done => { resolve = done; });
  const h = fixture();
  await h.start();
  h.methods.prepare = () => waiting;
  const pending = h.choose('start');
  await tick();
  h.close();
  resolve(account('needs_auth'));
  await pending;
  assert.equal(h.calls.includes('connect'), false);
  const checking = fixture(challenge);
  await checking.start();
  checking.methods.status = () => new Promise(done => { resolve = done; });
  const poll = checking.poll();
  checking.state = account('connected');
  await checking.choose('check');
  resolve(challenge);
  await poll;
  assert.equal(checking.history.at(-1).ok, true);
  assert.equal(checking.view(), null);
  assert.equal(checking.scheduled(), false);
});

test('failed authorization never echoes provider errors or malformed codes and can be checked again', async () => {
  const h = fixture(account('needs_auth'));
  h.methods.connect = () => (h.state = challenge);
  h.methods.openAuth = () => ({ ok: false, reason: 'private auth' });
  await h.start();
  await h.choose('start');
  assert.doesNotMatch(JSON.stringify(h.view()), /private|ABCD/);
  h.state = { ...challenge, userCode: 'private value' };
  await h.choose('check');
  assert.doesNotMatch(JSON.stringify(h.view()), /private/);
  h.state = account('needs_auth');
  await h.poll();
  assert.match(h.view().title, /组织授权/);
  assert.deepEqual(h.events, []);
});
