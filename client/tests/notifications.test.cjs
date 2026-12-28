'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture({ desk = false, native = true } = {}) {
  const timers = new Map(), packets = [], petCalls = [], shapeCalls = [], listeners = new Map();
  const inbox = [{ id: 'existing', text: 'Already recorded', read: false }];
  const inboxBefore = JSON.stringify(inbox);
  let identity = { state: 'active', user: { id: 'alice' } }, hub = 'test-hub', nextTimer = 0;
  let petAvailable = true, petVisible = false;
  function element(tagName) {
    const classes = new Set(), events = new Map();
    return {
      tagName, id: '', children: [], _text: '', attributes: {},
      classList: { add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name),
        toggle(name, force) { const on = force === undefined ? !classes.has(name) : force;
          if (on) classes.add(name); else classes.delete(name); return on; } },
      setAttribute(name, value) { this.attributes[name] = value; },
      appendChild(child) { this.children.push(child); return child; },
      replaceChildren(...children) { this.children = children; this._text = ''; },
      set textContent(value) { this.children = []; this._text = String(value); },
      get textContent() { return this._text + this.children.map(child => child.textContent).join(''); },
      addEventListener(type, callback, options) { events.set(type, { callback, once: options?.once }); },
      click() { const listener = events.get('click'); if (!listener) return;
        if (listener.once) events.delete('click'); listener.callback({ type: 'click' }); },
    };
  }
  const body = element('body');
  function find(node, id) { return node.id === id ? node : node.children.map(child => find(child, id)).find(Boolean); }
  const key = () => identity?.user?.id ? `notices:${hub}:${identity.user.id}` : '';
  const scope = {
    __isDeskWindow: desk,
    document: { body, getElementById: id => find(body, id), createElement: element,
      createTextNode: value => ({ textContent: String(value), children: [] }) },
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    addEventListener: (type, callback) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
    showPetNotice: (...args) => { petCalls.push(args); petVisible = petAvailable; return petAvailable; },
    hidePetBubble: () => { petVisible = false; },
    requestOverlayShapeSync: (...args) => shapeCalls.push(args),
    SoduWorkAPI: { clientAuthSnapshot: () => identity, taskStorageKey: kind => {
      assert.equal(kind, 'notices'); return key(); } },
    SoduWorkI18n: { t: text => text === '撤销' ? 'Undo' : text },
    soduWorkAPI: native ? { presentNotification: packet => {
      packets.push(JSON.parse(JSON.stringify(packet))); return Promise.resolve(true); } } : undefined,
    notices: inbox,
    logNotice: () => assert.fail('Presentation must not create notice records'),
    localStorage: { setItem: () => assert.fail('Presentation must not write notice storage') },
  };
  scope.window = scope;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../core/notifications.js'), 'utf8'), scope);
  return { scope, notifications: scope.SoduWorkNotifications, timers, packets, petCalls, shapeCalls,
    key, get toast() { return scope.document.getElementById('deskToast'); },
    get petVisible() { return petVisible; },
    dispatch: type => { for (const callback of listeners.get(type) || []) callback({ type }); },
    setIdentity: value => { identity = value; }, setHub: value => { hub = value; },
    setPetAvailable: value => { petAvailable = value; },
    businessPacket: text => ({ kind: 'business', text, duration: 5000, scope: key(), eventId: 'message-1' }),
    assertInboxUnchanged() { assert.equal(JSON.stringify(inbox), inboxBefore); },
    expire() { const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback(); } };
}

test('business receive selects the requested surface without creating notice records', () => {
  const f = fixture(), packet = f.businessPacket('Ready to review');
  assert.equal(f.notifications.receive(packet, 'pet'), true);
  assert.deepEqual(f.petCalls, [['Ready to review', 5000, 'message-1']]);
  assert.equal(f.toast, undefined);
  assert.equal(f.notifications.receive(packet, 'toast'), true);
  assert.equal(f.toast.textContent, 'Ready to review');
  assert.equal(f.toast.classList.contains('show'), true);
  assert.equal(f.petCalls.length, 1);
  f.assertInboxUnchanged();
});

test('unavailable pet acknowledges failure so routing can choose another surface', () => {
  const f = fixture(); f.setPetAvailable(false);
  assert.equal(f.notifications.receive(f.businessPacket('Incoming message'), 'pet'), false);
  assert.equal(f.toast, undefined);
});

test('received business alerts from another account or Hub are rejected', () => {
  for (const change of [
    f => f.setIdentity({ state: 'active', user: { id: 'bob' } }),
    f => f.setHub('another-hub'),
  ]) {
    const f = fixture(), stale = f.businessPacket('Private to Alice'); change(f);
    for (const surface of ['pet', 'toast']) assert.equal(f.notifications.receive(stale, surface), false);
    assert.equal(f.petCalls.length, 0);
    assert.equal(f.toast, undefined);
    f.assertInboxUnchanged();
  }
});

test('pending, missing and inactive identities cannot send or receive business alerts', async () => {
  for (const identity of [
    { state: 'pending', user: { id: 'alice' } },
    { state: 'active', user: null },
    { state: 'active', user: { id: '' } },
    { state: 'inactive', user: { id: 'alice' } },
    { state: 'legacy', user: { id: 'alice' } },
    { user: { id: 'alice' } },
    null,
  ]) {
    const f = fixture(), packet = f.businessPacket('Private to Alice'); f.setIdentity(identity);
    assert.equal(await f.notifications.business('Private to Alice', 5000), false, JSON.stringify(identity));
    assert.equal(f.notifications.receive(packet, 'pet'), false, JSON.stringify(identity));
    assert.equal(f.notifications.receive(packet, 'toast'), false, JSON.stringify(identity));
    assert.equal(f.packets.length, 0);
    assert.equal(f.petCalls.length, 0);
    assert.equal(f.toast, undefined);
  }
});

test('quota-limited authenticated accounts can still receive business alerts', async () => {
  const f = fixture(); f.setIdentity({ state: 'quota', user: { id: 'alice' } });
  assert.equal(f.notifications.receive(f.businessPacket('Incoming message'), 'toast'), true);
  assert.equal(f.toast.textContent, 'Incoming message');
  assert.equal(await f.notifications.business('Another message', 5000), true);
  assert.equal(f.packets[0].scope, f.key());
  f.assertInboxUnchanged();
});

test('missing business scope cannot render and empty text does not send a native packet', async () => {
  const f = fixture();
  for (const packet of [{ kind: 'business', text: 'No owner' },
    { ...f.businessPacket('Empty owner'), scope: '' }]) {
    assert.equal(f.notifications.receive(packet, 'pet'), false);
    assert.equal(f.notifications.receive(packet, 'toast'), false);
  }
  assert.equal(await f.notifications.business('', 5000), false);
  assert.equal(f.packets.length, 0);
  assert.equal(f.petCalls.length, 0);
  assert.equal(f.toast, undefined);
});

test('native business and operation feedback packets retain distinct kinds and event identity', async () => {
  const f = fixture();
  assert.equal(await f.notifications.business('Ready to review', 6000, { eventId: 'delivery-9' }), true);
  assert.equal(await f.notifications.feedback('Copied', 2000), true);
  assert.deepEqual(f.packets, [
    { kind: 'business', text: 'Ready to review', duration: 6000, scope: f.key(), eventId: 'delivery-9' },
    { kind: 'feedback', text: 'Copied', duration: 2000, scope: f.key(), eventId: '' },
  ]);
  assert.equal(f.toast, undefined);
  assert.equal(f.petCalls.length, 0);
  f.assertInboxUnchanged();
});

test('workspace operation feedback uses a local toast even with an available pet', async () => {
  const f = fixture({ desk: true });
  assert.equal(await f.notifications.feedback('Saved', 2400), true);
  assert.equal(f.toast.textContent, 'Saved');
  assert.equal(f.packets.length, 0);
  assert.equal(f.petCalls.length, 0);
  f.assertInboxUnchanged();
});

test('browser fallback respects pet availability and uses a toast when it cannot present', async () => {
  const f = fixture({ native: false });
  assert.equal(await f.notifications.business('First alert', 5000), true);
  assert.equal(f.toast, undefined);
  f.setPetAvailable(false);
  assert.equal(await f.notifications.business('Second alert', 5000), true);
  assert.equal(f.toast.textContent, 'Second alert');
  assert.equal(f.packets.length, 0);
  assert.equal(f.petCalls.length, 2);
});

test('undo retains its callback locally and clears the action after one click', () => {
  const f = fixture(); let undone = 0;
  assert.equal(f.notifications.undo('Removed', () => undone++, 6000), true);
  const button = f.toast.children.find(child => child.tagName === 'button');
  assert.equal(button.textContent, 'Undo');
  assert.equal(f.toast.classList.contains('actionable'), true);
  button.click(); button.click();
  assert.equal(undone, 1);
  assert.equal(f.toast.classList.contains('show'), false);
  assert.equal(f.toast.children.length, 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.packets.length, 0);
  assert.equal(f.petCalls.length, 0);
  f.assertInboxUnchanged();
});

test('undo expiry removes the displayed action without invoking it or recording a notice', () => {
  const f = fixture(); let undone = 0;
  f.notifications.undo('Removed', () => undone++, 6000);
  assert.equal([...f.timers.values()][0].delay, 6000);
  f.expire();
  assert.equal(undone, 0);
  assert.equal(f.toast.children.length, 0);
  assert.equal(f.toast.classList.contains('show'), false);
  assert.equal(f.toast.classList.contains('actionable'), false);
  assert.equal(f.packets.length, 0);
  f.assertInboxUnchanged();
});

test('an undo action from an earlier account is dismissed without invoking its callback', () => {
  const f = fixture(); let undone = 0;
  f.notifications.undo('Removed by Alice', () => undone++, 6000);
  const button = f.toast.children.find(child => child.tagName === 'button');
  f.setIdentity({ state: 'active', user: { id: 'bob' } });
  button.click();
  assert.equal(undone, 0);
  assert.equal(f.toast.classList.contains('show'), false);
  assert.equal(f.toast.classList.contains('actionable'), false);
  assert.equal(f.toast.children.length, 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.packets.length, 0);
  f.assertInboxUnchanged();
});

for (const event of ['soduwork-data-scope-changed', 'soduwork-device-auth']) {
  for (const change of ['account', 'logout', 'hub']) {
    test(`${event} immediately clears visible business alerts after ${change} changes the scope`, () => {
      const f = fixture(), packet = f.businessPacket('Private to Alice');
      f.notifications.receive(packet, 'pet');
      f.notifications.receive(packet, 'toast');
      assert.equal(f.petVisible, true);
      if (change === 'account') f.setIdentity({ state: 'active', user: { id: 'bob' } });
      else if (change === 'logout') f.setIdentity({ state: 'pending', user: null });
      else f.setHub('another-hub');
      f.dispatch(event);
      assert.equal(f.petVisible, false);
      assert.equal(f.toast.classList.contains('show'), false);
      assert.equal(f.toast.classList.contains('actionable'), false);
      assert.equal(f.toast.textContent, '');
      assert.equal(f.timers.size, 0);
      assert.equal(f.packets.length, 0);
      assert.deepEqual(f.shapeCalls.at(-1), [0, true]);
      f.assertInboxUnchanged();
    });
  }
}

test('scope changes revoke an old undo callback even if its account returns', () => {
  const f = fixture(); let undone = 0;
  f.notifications.undo('Removed by Alice', () => undone++, 6000);
  const button = f.toast.children.find(child => child.tagName === 'button');
  f.setIdentity({ state: 'active', user: { id: 'bob' } });
  f.dispatch('soduwork-data-scope-changed');
  assert.equal(f.toast.children.length, 0);
  assert.equal(f.toast.classList.contains('actionable'), false);
  f.setIdentity({ state: 'active', user: { id: 'alice' } });
  f.dispatch('soduwork-device-auth');
  f.notifications.localToast('Current account feedback', 2800);
  button.click();
  assert.equal(undone, 0);
  assert.equal(f.toast.textContent, 'Current account feedback');
  assert.equal(f.toast.classList.contains('show'), true);
  assert.equal(f.timers.size, 1);
  f.assertInboxUnchanged();
});

test('same-scope authentication refreshes retain the bubble, feedback lifetime and undo', () => {
  const f = fixture(); let undone = 0;
  f.notifications.receive(f.businessPacket('Private to Alice'), 'pet');
  f.notifications.undo('Removed by Alice', () => undone++, 6000);
  const before = [...f.timers.entries()], calls = f.shapeCalls.length;
  f.setIdentity({ state: 'quota', user: { id: 'alice', name: 'Updated profile' } });
  for (const event of ['soduwork-device-auth', 'soduwork-data-scope-changed', 'soduwork-client-auth-required'])
    f.dispatch(event);
  assert.equal(f.petVisible, true);
  assert.equal(f.toast.textContent, 'Removed by AliceUndo');
  assert.equal(f.toast.classList.contains('show'), true);
  assert.equal(f.shapeCalls.length, calls);
  assert.deepEqual([...f.timers.entries()], before);
  f.toast.children.find(child => child.tagName === 'button').click();
  assert.equal(undone, 1);
  f.assertInboxUnchanged();
});

test('repeated pending-auth events do not dismiss feedback shown before login', () => {
  const f = fixture();
  f.setIdentity({ state: 'pending', user: null });
  f.dispatch('soduwork-data-scope-changed');
  f.notifications.localToast('Please check your password', 6000);
  const before = [...f.timers.entries()];
  for (const event of ['soduwork-device-auth', 'soduwork-data-scope-changed', 'soduwork-client-auth-required'])
    f.dispatch(event);
  assert.equal(f.toast.textContent, 'Please check your password');
  assert.equal(f.toast.classList.contains('show'), true);
  assert.deepEqual([...f.timers.entries()], before);
  f.assertInboxUnchanged();
});

test('authentication loss clears already displayed account content without a scope event', () => {
  const f = fixture();
  f.notifications.receive(f.businessPacket('Private to Alice'), 'toast');
  f.setIdentity({ state: 'pending', user: { id: 'alice' } });
  f.dispatch('soduwork-client-auth-required');
  assert.equal(f.toast.classList.contains('show'), false);
  assert.equal(f.toast.textContent, '');
  assert.equal(f.timers.size, 0);
  f.assertInboxUnchanged();
});

test('a later ordinary toast removes an earlier undo action and restarts expiry', async () => {
  const f = fixture({ desk: true }); let undone = 0;
  f.notifications.undo('Removed', () => undone++, 6000);
  await f.notifications.feedback('Saved', 2300);
  assert.equal(f.toast.textContent, 'Saved');
  assert.equal(f.toast.children.some(child => child.tagName === 'button'), false);
  assert.equal(f.toast.classList.contains('actionable'), false);
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 2300);
  f.expire();
  assert.equal(undone, 0);
  assert.equal(f.toast.children.length, 0);
});
